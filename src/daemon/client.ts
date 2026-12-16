import { spawn } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Message, Reply } from './protocol.js';

// Used by the hook script, which runs on every edit: Node built-ins only.

/** True when the socket's folder belongs to this user alone, so nobody else can answer in the daemon's place. */
export function isPrivate(socket: string): boolean {
  if (process.platform === 'win32') return true;
  const stat = lstatSync(path.dirname(socket));
  return stat.isDirectory() && stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;
}

/** No answer from the daemon, as opposed to an error it answered with. Only `absent` means there is none. */
export class DaemonError extends Error {
  constructor(
    readonly kind: 'absent' | 'timeout' | 'closed',
    message: string,
  ) {
    super(message);
    this.name = 'DaemonError';
  }
}

export const isAbsent = (err: unknown): boolean => err instanceof DaemonError && err.kind === 'absent';

/** Sends one message to the daemon. Rejects when there is none; `timeoutMs` 0 waits without limit. */
export function request(socket: string, message: Message, timeoutMs: number): Promise<Reply> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32' && (!existsSync(socket) || !isPrivate(socket))) {
      reject(new DaemonError('absent', 'the daemon is not running'));
      return;
    }
    const connection = connect(socket);
    let received = '';
    const timer =
      timeoutMs > 0 &&
      setTimeout(() => {
        connection.destroy(new DaemonError('timeout', `the daemon timed out after ${timeoutMs} ms`));
      }, timeoutMs);
    connection.setEncoding('utf8');
    connection.on('connect', () => connection.write(`${JSON.stringify(message)}\n`));
    connection.on('data', (chunk: string) => {
      received += chunk;
      if (!received.endsWith('\n')) return;
      connection.end();
      resolve(JSON.parse(received) as Reply);
    });
    connection.on('error', (err: NodeJS.ErrnoException) => {
      const gone = ['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(err.code ?? '');
      reject(err instanceof DaemonError ? err : new DaemonError(gone ? 'absent' : 'closed', err.message));
    });
    connection.on('close', () => {
      if (timer) clearTimeout(timer);
      reject(new DaemonError('closed', 'the daemon closed the connection'));
    });
  });
}

/** Starts a daemon that outlives this process. It exits by itself when one is already running. */
export function spawnDaemon(root: string): void {
  if (process.env.REUSE_INDEX_NO_SPAWN) return;
  const bin = fileURLToPath(new URL('../bin.js', import.meta.url));
  if (!existsSync(bin)) return;
  spawn(process.execPath, [bin, 'daemon', '--root', root], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
