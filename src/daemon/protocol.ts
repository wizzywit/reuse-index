import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// Used by the hook script, which runs on every edit: Node built-ins only.

export type Message =
  | { op: 'ping' | 'status' | 'refresh' | 'stop' }
  | { op: 'find'; query: unknown }
  | { op: 'symbol'; id: string }
  | { op: 'reindex'; paths?: readonly string[] }
  /** Reindexes one file in the background. */
  | { op: 'changed'; file: string }
  | { op: 'check'; input: unknown }
  | { op: 'acknowledge'; decision: unknown };

export type Reply = { ok: true; result: unknown } | { ok: false; error: { name: string; message: string } };

/** macOS allows 104 bytes for a socket path, including the terminating zero. */
const MAX_SOCKET_PATH = 103;

function canonical(root: string): string {
  try {
    return realpathSync(root);
  } catch {
    return path.resolve(root);
  }
}

/** Where the daemon of a repo listens: one socket per repo, in a folder only this user can open. */
export function socketPath(root: string, env: { TMPDIR?: string | undefined } = { TMPDIR: tmpdir() }): string {
  const id = createHash('sha1').update(canonical(root)).digest('hex').slice(0, 16);
  if (process.platform === 'win32') return `\\\\.\\pipe\\reuse-index-${id}`;
  const inside = (base: string): string => path.join(base, `reuse-index-${process.getuid?.() ?? 0}`, `${id}.sock`);
  const preferred = inside(env.TMPDIR ?? '/tmp');
  return Buffer.byteLength(preferred) <= MAX_SOCKET_PATH ? preferred : inside('/tmp');
}
