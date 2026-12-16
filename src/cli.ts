import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildKeyOf, ConfigError, loadConfig } from './config.js';
import { buildIndex, META_LAST_REPORT } from './index/build.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer } from './mcp/server.js';
import { createSearcher, IndexMissingError, QueryValidationError } from './search/search.js';
import type { Query } from './types.js';
import { openStore, storeExists, StoreMismatchError, type Store } from './store/store.js';

export type Writer = (text: string) => void;

const USAGE = `usage: reuse-index <command> [--root <dir>]

commands:
  build    index the repo (incremental)
  status   show index stats and files that failed to parse
  query    find reusable code: --intent <text> and/or --code-file <path>,
           optional --file <path the new code goes in> and --k <1-10>
  mcp      run the MCP server on stdio`;

const json = (value: unknown): string => JSON.stringify(value, null, 2);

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
    },
  });
  const [command] = positionals;
  const root = path.resolve(typeof values.root === 'string' ? values.root : process.cwd());

  switch (command) {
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
      const str = (v: string | boolean | undefined): string | undefined => (typeof v === 'string' ? v : undefined);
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
    case 'mcp': {
      const mcp = createServer(loadConfig(root));
      const transport = new StdioServerTransport();
      transport.onclose = () => {
        mcp.dispose();
      };
      await mcp.server.connect(transport);
      return 0;
    }
    default:
      out(USAGE);
      return 2;
  }
}
