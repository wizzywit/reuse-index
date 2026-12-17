import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { ConfigError } from '../config.js';
import type { RemoteService } from '../daemon/remote.js';
import { AcknowledgeError, VERDICTS } from '../ledger/ledger.js';
import { IndexMissingError, QueryValidationError } from '../search/search.js';
import type { Service } from '../service/service.js';
import type { Query } from '../types.js';
import { VERSION } from '../version.js';

function ok(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

/** Expected errors become tool errors the agent can read; anything else is rethrown. */
async function answer(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (err) {
    const expected = [QueryValidationError, IndexMissingError, ConfigError, AcknowledgeError];
    if (err instanceof Error && expected.some((type) => err instanceof type)) return fail(err.message);
    throw err;
  }
}

const INSTRUCTIONS = `This repository has an index of its functions, components, hooks, classes, and types that finds code by what it does.

Before you write a new one, also a small helper next to the code that needs it, call find_reusable with one sentence on what it should do and the file it goes in. Ask once for each unit. Searching by name finds only the names you can guess; the code may exist under another one.

When a result fits, import it. get_symbol shows its source.`;

export function createServer(service: RemoteService | Service): McpServer {
  const server = new McpServer({ name: 'reuse-index', version: VERSION }, { instructions: INSTRUCTIONS });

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
      // Claude Code otherwise loads a tool only when asked, which costs one more request in every session.
      _meta: { 'anthropic/alwaysLoad': true },
    },
    ({ intent, code, file, k }) =>
      answer(async () => {
        const query: Query = {};
        if (intent !== undefined) query.intent = intent;
        if (code !== undefined) query.code = code;
        if (file !== undefined) query.file = file;
        if (k !== undefined) query.k = k;
        return ok(await service.find(query));
      }),
  );

  server.registerTool(
    'get_symbol',
    {
      title: 'Get an indexed unit',
      description: 
        'Full record of one indexed unit by its id: source code, signature, summary, location, ' +
        'the units that use it (callers) and the test files that import it (testedBy).',
      inputSchema: { id: z.string().describe('Unit id as returned by find_reusable, e.g. src/time.ts#humanizeMs') },
      annotations: { readOnlyHint: true },
    },
    ({ id }) =>
      answer(async () => {
        const unit = await service.symbol(id);
        return unit ? ok(unit) : fail(`no unit with id ${id}`);
      }),
  );

  server.registerTool(
    'acknowledge',
    {
      title: 'Record a reuse decision',
      description:
        'Record what you decided about a candidate, after you compared it with what you need. ' +
        'Lets an edit through that was blocked because of this candidate; retry the edit afterwards. ' +
        'People review these reasons, so name the concrete difference.',
      inputSchema: {
        candidate: z.string().describe('Id of the candidate, as given in the block or by find_reusable'),
        verdict: z.enum(VERDICTS).describe('reuse, compose, extract, extend, or new when nothing fits'),
        reason: z.string().describe('One sentence on why, e.g. "Needs seconds, which humanizeMs drops."'),
      },
    },
    ({ candidate, verdict, reason }) =>
      answer(async () => {
        await service.acknowledge({ candidate, verdict, reason });
        return ok({ recorded: true });
      }),
  );

  server.registerTool(
    'index_status',
    {
      title: 'Index status',
      description:
        'Number of indexed units and files, units without a summary, files changed since the last build, ' +
        'when the index was built, and files that failed to parse.',
      annotations: { readOnlyHint: true },
    },
    () => answer(async () => ok(await service.status())),
  );

  server.registerTool(
    'reindex',
    {
      title: 'Rebuild the index',
      description: 'Re-index changed files. Pass repo-relative paths to rebuild only those files.',
      inputSchema: { paths: z.array(z.string()).optional().describe('Repo-relative paths; omit to scan the repo') },
    },
    ({ paths }) => answer(async () => ok(await service.reindex(paths))),
  );

  return server;
}
