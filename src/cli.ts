import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildKeyOf, ConfigError, loadConfig } from './config.js';
import { buildIndex, META_LAST_REPORT } from './index/build.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './mcp/server.js';
import { createSearcher, IndexMissingError, QueryValidationError } from './search/search.js';
import { applySummaries, pendingSummaries, SummaryInputError, type PendingOptions } from './summaries/summaries.js';
import { request } from './daemon/client.js';
import { socketPath } from './daemon/protocol.js';
import { connectedService } from './daemon/remote.js';
import { startDaemon } from './daemon/server.js';
import { initRepo, InitError } from './init.js';
import { AcknowledgeError, createLedger, VERDICTS } from './ledger/ledger.js';
import { ExtractError, extractFragment } from './refactor/extract.js';
import { findRoot } from './root.js';
import { createService } from './service/service.js';
import type { Query } from './types.js';
import { openStore, storeExists, StoreMismatchError, type Store } from './store/store.js';

export type Writer = (text: string) => void;

const USAGE = `usage: reuse-index <command> [--root <dir>]

commands:
  init     set a repo up for Claude Code and other agents: [--git-hooks]
  build    index the repo (incremental)
  status   show index stats and files that failed to parse
  query    find reusable code: --intent <text> and/or --code-file <path>,
           optional --file <path the new code goes in> and --k <1-10>
  summaries pending   list units without a summary: [--limit <n>] [--path <prefix>]
  summaries apply     store written summaries: --input <file>
  acknowledge  record a reuse decision: <candidate id> --verdict <v> --reason <text>
  ledger   list recorded reuse decisions
  extract  move a fragment into its own function: <fragment id> --name <name> [--export]
           [--apply]; prints the result and only writes the file with --apply
  daemon   keep the index open for hooks and the MCP server; daemon stop ends it
  mcp      run the MCP server on stdio`;

const json = (value: unknown): string => JSON.stringify(value, null, 2);

function readJson(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new SummaryInputError(`cannot read ${file}: ${err instanceof Error ? err.message.replace(/\s+/g, ' ') : String(err)}`);
  }
}

export async function runCli(argv: readonly string[], out: Writer): Promise<number> {
  try {
    return await run(argv, out);
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    out(err.message);
    return 1;
  }
}

async function run(argv: readonly string[], out: Writer): Promise<number> {
  const { positionals, values } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: false,
    options: {
      root: { type: 'string' },
      intent: { type: 'string' },
      'code-file': { type: 'string' },
      file: { type: 'string' },
      k: { type: 'string' },
      limit: { type: 'string' },
      path: { type: 'string' },
      input: { type: 'string' },
      verdict: { type: 'string' },
      reason: { type: 'string' },
      name: { type: 'string' },
      export: { type: 'boolean' },
      apply: { type: 'boolean' },
      'git-hooks': { type: 'boolean' },
    },
  });
  const [command, action] = positionals;
  const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
  const root = path.resolve(typeof values.root === 'string' ? values.root : process.cwd());

  switch (command) {
    case 'init': {
      try {
        const packageDir = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]$/, '');
        out(json(initRepo(root, { packageDir, gitHooks: values['git-hooks'] === true })));
        return 0;
      } catch (err) {
        if (!(err instanceof InitError)) throw err;
        out(err.message);
        return 1;
      }
    }
    case 'build': {
      out(json(await buildIndex(loadConfig(root))));
      return 0;
    }
    case 'status': {
      const config = loadConfig(root);
      if (!storeExists(config.indexDir)) {
        out(json({ indexed: false, hint: 'run reuse-index build' }));
        return 1;
      }
      let store: Store;
      try {
        store = openStore(config.indexDir, config.dims, { mode: 'read', buildKey: buildKeyOf(config) });
      } catch (err) {
        if (err instanceof StoreMismatchError) {
          out(err.message);
          return 1;
        }
        throw err;
      }
      try {
        const last = store.getMeta(META_LAST_REPORT);
        out(json({ ...store.stats(), lastReport: last === null ? null : (JSON.parse(last) as unknown) }));
      } finally {
        store.close();
      }
      return 0;
    }
    case 'query': {
      const codeFile = str(values['code-file']);
      const kText = str(values.k);
      const query: Query = {};
      const intent = str(values.intent);
      const file = str(values.file);
      if (intent !== undefined) query.intent = intent;
      if (codeFile !== undefined) query.code = readFileSync(path.resolve(codeFile), 'utf8');
      if (file !== undefined) query.file = file;
      if (kText !== undefined) query.k = Number(kText);
      try {
        const searcher = await createSearcher(loadConfig(root));
        try {
          out(json(await searcher.findReusable(query)));
        } finally {
          searcher.close();
        }
        return 0;
      } catch (err) {
        if (err instanceof QueryValidationError || err instanceof IndexMissingError) {
          out(err.message);
          return err instanceof QueryValidationError ? 2 : 1;
        }
        throw err;
      }
    }
    case 'summaries': {
      try {
        if (action === 'pending') {
          const limit = str(values.limit);
          const prefix = str(values.path);
          if (limit !== undefined && !/^[1-9]\d*$/.test(limit)) throw new SummaryInputError('--limit must be a positive integer');
          const options: PendingOptions = {};
          if (limit !== undefined) options.limit = Number(limit);
          if (prefix !== undefined) options.path = prefix;
          out(json(pendingSummaries(loadConfig(root), options)));
          return 0;
        }
        if (action === 'apply') {
          const input = str(values.input);
          if (input === undefined) throw new SummaryInputError('summaries apply needs --input <file>');
          out(json(await applySummaries(loadConfig(root), readJson(path.resolve(input)))));
          return 0;
        }
      } catch (err) {
        if (err instanceof SummaryInputError || err instanceof IndexMissingError) {
          out(err.message);
          return err instanceof SummaryInputError ? 2 : 1;
        }
        throw err;
      }
      out(USAGE);
      return 2;
    }
    case 'extract': {
      const name = str(values.name);
      if (action === undefined || name === undefined) {
        out('extract needs a fragment id and --name <name>');
        return 2;
      }
      try {
        const report = extractFragment(loadConfig(root), action, { name, apply: values.apply === true, export: values.export === true });
        out(json(report));
        return values.apply === true && !report.applied ? 1 : 0;
      } catch (err) {
        if (!(err instanceof ExtractError || err instanceof IndexMissingError)) throw err;
        out(err.message);
        return 1;
      }
    }
    case 'acknowledge': {
      const verdict = VERDICTS.find((v) => v === str(values.verdict));
      const reason = str(values.reason);
      if (action === undefined || verdict === undefined || reason === undefined) {
        out(`acknowledge needs a candidate id, --verdict <${VERDICTS.join('|')}> and --reason <text>`);
        return 2;
      }
      const service = createService(loadConfig(root));
      try {
        service.acknowledge({ candidate: action, verdict, reason });
        out('recorded');
        return 0;
      } catch (err) {
        if (!(err instanceof AcknowledgeError || err instanceof IndexMissingError)) throw err;
        out(err.message);
        return 1;
      } finally {
        service.dispose();
      }
    }
    case 'ledger': {
      out(json(createLedger(loadConfig(root).indexDir).entries()));
      return 0;
    }
    case 'daemon': {
      if (action === 'stop') {
        const reply = await request(socketPath(root), { op: 'stop' }, 5000).catch(() => undefined);
        out(reply?.ok ? 'stopped' : 'no daemon is running');
        return 0;
      }
      loadConfig(root);
      const daemon = await startDaemon(root, { refresh: true });
      if (!daemon) {
        out('a daemon is already running');
        return 0;
      }
      await daemon.stopped;
      return 0;
    }
    case 'mcp': {
      // The same repo the hooks work on, also when Claude Code was started in a subfolder.
      const repo = findRoot(root) ?? root;
      const config = loadConfig(repo);
      await createServer(connectedService(repo, () => createService(config))).connect(new StdioServerTransport());
      return 0;
    }
    default:
      out(USAGE);
      return 2;
  }
}
