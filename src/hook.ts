import { appendFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { isAbsent, request, spawnDaemon } from './daemon/client.js';
import { socketPath } from './daemon/protocol.js';
import { findRoot } from './root.js';
import { VERSION } from './version.js';

// Runs on every edit, so it starts fast and only forwards: no dependencies, no decisions. Whatever goes wrong
// here, the edit goes through.

const CHECK_TIMEOUT_MS = 1000;
const INDEX_DIR = '.reuse-index';

interface HookInput {
  cwd?: unknown;
  tool_input?: { file_path?: unknown };
}

const readInput = async (): Promise<HookInput> => {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  return JSON.parse(text) as HookInput;
};

const print = (hookEventName: string, fields: object): void => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName, ...fields } }));
};

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;

async function preToolUse(root: string, input: HookInput): Promise<void> {
  const reply = await request(socketPath(root), { op: 'check', input }, CHECK_TIMEOUT_MS);
  if (!reply.ok) throw new Error(reply.error.message);
  const text = field(reply.result, 'text');
  const decision = field(reply.result, 'decision');
  if (decision === 'inject') print('PreToolUse', { additionalContext: text });
  if (decision === 'block') print('PreToolUse', { permissionDecision: 'deny', permissionDecisionReason: text });
}

async function postToolUse(root: string, input: HookInput): Promise<void> {
  const file = input.tool_input?.file_path;
  if (typeof file === 'string') await request(socketPath(root), { op: 'changed', file }, CHECK_TIMEOUT_MS);
}

async function sessionStart(root: string): Promise<void> {
  const socket = socketPath(root);
  try {
    const ping = await request(socket, { op: 'ping' }, CHECK_TIMEOUT_MS);
    if (ping.ok && field(ping.result, 'version') === VERSION) {
      await request(socket, { op: 'refresh' }, CHECK_TIMEOUT_MS);
    } else {
      await request(socket, { op: 'stop' }, CHECK_TIMEOUT_MS);
      spawnDaemon(root);
    }
  } catch (err) {
    // One that is too busy to answer is indexing already.
    if (isAbsent(err)) spawnDaemon(root);
  }
  const state = existsSync(path.join(root, INDEX_DIR, 'index.db')) ? 'has' : 'is getting';
  print('SessionStart', {
    additionalContext: `This repository ${state} a reuse index of its functions, components, hooks and types. Call find_reusable (reuse-index MCP server) with what new code should do before adding a unit; the reuse-first skill describes how.`,
  });
}

/** Notes why a check did not happen, in the index folder and kept short. */
function log(root: string, event: string, err: unknown): void {
  const file = path.join(root, INDEX_DIR, 'hook.log');
  if (!existsSync(path.dirname(file)) || (existsSync(file) && statSync(file).size > 100_000)) return;
  appendFileSync(file, `${new Date().toISOString()} ${event}: ${err instanceof Error ? err.message : String(err)}\n`);
}

const event = process.argv[2] ?? '';
let root: string | undefined;
try {
  const input = await readInput();
  root = findRoot(typeof input.cwd === 'string' ? input.cwd : process.cwd());
  if (root !== undefined) {
    if (event === 'pre-tool-use') await preToolUse(root, input);
    if (event === 'post-tool-use') await postToolUse(root, input);
    if (event === 'session-start') await sessionStart(root);
    // From a git hook. Without a daemon the next session start catches up.
    if (event === 'refresh') await request(socketPath(root), { op: 'refresh' }, CHECK_TIMEOUT_MS).catch(() => undefined);
  }
} catch (err) {
  try {
    if (root !== undefined) {
      log(root, event, err);
      // For the next edit; this one goes through.
      if (isAbsent(err) && existsSync(path.join(root, INDEX_DIR, 'index.db'))) spawnDaemon(root);
    }
  } catch {
    // Not being able to log must not matter either.
  }
}
