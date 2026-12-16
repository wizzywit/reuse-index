import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { buildKeyOf, type Config } from '../config.js';
import { buildIndex, META_LAST_REPORT } from '../index/build.js';
import { createSearcher, IndexMissingError, QueryValidationError, type Searcher } from '../search/search.js';
import { openStore, storeExists, StoreMismatchError, type Store } from '../store/store.js';
import type { Query } from '../types.js';

export interface ReuseIndexServer {
  server: McpServer;
  /** Closes the open index; call when the transport closes. */
  dispose(): void;
}

const VERSION = '0.1.0';

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Expected errors become tool errors the agent can read; anything else is rethrown. */
function asToolError(err: unknown): CallToolResult {
  if (
    err instanceof QueryValidationError ||
    err instanceof IndexMissingError ||
    err instanceof StoreMismatchError
  ) {
    return fail(err.message);
  }
  throw err;
}

export function createServer(config: Config): ReuseIndexServer {
  const server = new McpServer({ name: 'reuse-index', version: VERSION });
  let searcher: Searcher | null = null;

  const getSearcher = async (): Promise<Searcher> => {
    searcher ??= await createSearcher(config);
    return searcher;
  };
  const resetSearcher = (): void => {
    searcher?.close();
    searcher = null;
  };

  server.registerTool(
    'find_reusable',
    {
      title: 'Find reusable code',
      description:
        'Before writing a new function, component or hook, find existing code that already does the job. ' +
        'Pass the intent (one sentence) and/or the code you are about to write, and the file it will go in. ' +
        'Returns up to k candidates with a verdict: reuse (import it), export-and-reuse (export it first), ' +
        'extract (part of a larger unit, at the given lines; move it into its own function first) ' +
        'or promote (lives in a package yours cannot import; suggest moving it to a shared package).',
      inputSchema: {
        intent: z.string().optional().describe('What the new code should do, in one sentence'),
        code: z.string().optional().describe('The code you are about to write'),
        file: z.string().optional().describe('Repo-relative path of the file the new code goes in'),
        k: z.number().int().min(1).max(10).optional().describe('How many candidates to return (default 3)'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ intent, code, file, k }) => {
      const query: Query = {};
      if (intent !== undefined) query.intent = intent;
      if (code !== undefined) query.code = code;
      if (file !== undefined) query.file = file;
      if (k !== undefined) query.k = k;
      try {
        return ok(await (await getSearcher()).findReusable(query));
      } catch (err) {
        return asToolError(err);
      }
    },
  );

  server.registerTool(
    'get_symbol',
    {
      title: 'Get an indexed unit',
      description: 'Full record of one indexed unit (source code, signature, summary, location) by its id.',
      inputSchema: { id: z.string().describe('Unit id as returned by find_reusable, e.g. src/time.ts#humanizeMs') },
      annotations: { readOnlyHint: true },
    },
    ({ id }) => {
      if (!storeExists(config.indexDir)) return fail(new IndexMissingError(config.indexDir).message);
      let store: Store;
      try {
        store = openStore(config.indexDir, config.dims, { mode: 'read', buildKey: buildKeyOf(config) });
      } catch (err) {
        return asToolError(err);
      }
      try {
        const unit = store.get(id);
        return unit ? ok(unit) : fail(`no unit with id ${id}`);
      } finally {
        store.close();
      }
    },
  );

  server.registerTool(
    'index_status',
    {
      title: 'Index status',
      description: 'Number of indexed units, units without a summary, and files; when the index was built, and files that failed to parse.',
      annotations: { readOnlyHint: true },
    },
    () => {
      if (!storeExists(config.indexDir)) return ok({ indexed: false, hint: 'call reindex' });
      let store: Store;
      try {
        store = openStore(config.indexDir, config.dims, { mode: 'read', buildKey: buildKeyOf(config) });
      } catch (err) {
        return asToolError(err);
      }
      try {
        const last = store.getMeta(META_LAST_REPORT);
        return ok({ indexed: true, ...store.stats(), lastReport: last === null ? null : (JSON.parse(last) as unknown) });
      } finally {
        store.close();
      }
    },
  );

  server.registerTool(
    'reindex',
    {
      title: 'Rebuild the index',
      description: 'Re-index changed files. Pass repo-relative paths to rebuild only those files.',
      inputSchema: { paths: z.array(z.string()).optional().describe('Repo-relative paths; omit to scan the repo') },
    },
    async ({ paths }) => {
      resetSearcher();
      return ok(await buildIndex(config, paths === undefined ? {} : { paths }));
    },
  );

  return { server, dispose: resetSearcher };
}
