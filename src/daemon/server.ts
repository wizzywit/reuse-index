import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { loadConfig, type Config } from '../config.js';
import type { Embedder } from '../embed/embedder.js';
import { VERDICTS } from '../ledger/ledger.js';
import { createService, type Service } from '../service/service.js';
import { storeExists } from '../store/store.js';
import { VERSION } from '../version.js';
import { isAbsent, isPrivate, request } from './client.js';
import { socketPath, type Reply } from './protocol.js';

export interface Daemon {
  stop(): Promise<void>;
  /** Resolves once the daemon has stopped for any reason. */
  stopped: Promise<void>;
}

export interface DaemonOptions {
  embedder?: Embedder;
  /** Stops after this long without a request. */
  idleMs?: number;
  /** Indexes edited files after this long without another edit. */
  settleMs?: number;
  /** Brings the index up to date right after the start. */
  refresh?: boolean;
}

const IDLE_MS = 60 * 60 * 1000;
/**
 * Indexing keeps the daemon busy for up to two seconds, and a check that comes in meanwhile would be late. In 144
 * recorded sessions, an agent's next edit came within this time in 99% of the cases, and 22% came 1.5 to 3.5 s later.
 */
const SETTLE_MS = 10_000;
/** A search waits this long for edited files to be indexed, then takes the index as it is. */
const UPDATE_WAIT_MS = 3000;
const STALE_LOCK_MS = 10_000;

const querySchema = z.object({
  intent: z.string().optional(),
  code: z.string().optional(),
  file: z.string().optional(),
  k: z.number().optional(),
});
const messageSchema = z.discriminatedUnion('op', [
  z.object({ op: z.enum(['ping', 'status', 'refresh', 'stop']) }),
  z.object({ op: z.literal('find'), query: querySchema }),
  z.object({ op: z.literal('symbol'), id: z.string() }),
  z.object({ op: z.literal('reindex'), paths: z.array(z.string()).optional() }),
  z.object({ op: z.literal('changed'), file: z.string() }),
  z.object({ op: z.literal('check'), input: z.unknown() }),
  z.object({
    op: z.literal('acknowledge'),
    decision: z.object({ candidate: z.string(), verdict: z.enum(VERDICTS), reason: z.string() }),
  }),
]);

/** Drops keys that are undefined, which the query type does not allow. */
const defined = <T extends object>(value: T): { [K in keyof T]: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as { [K in keyof T]: Exclude<T[K], undefined> };

const listen = (server: Server, socket: string): Promise<void> =>
  new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socket, () => {
      server.off('error', reject);
      resolve();
    });
  });

/** True when a daemon holds the socket, also while it is too busy to answer. */
const isAlive = (socket: string): Promise<boolean> => request(socket, { op: 'ping' }, 2000).then(() => true, (err: unknown) => !isAbsent(err));

/** Binds the socket unless a living daemon holds it. A lock file keeps two starts from removing each other's socket. */
async function bind(server: Server, socket: string): Promise<boolean> {
  if (process.platform === 'win32') {
    return listen(server, socket).then(
      () => true,
      () => false,
    );
  }
  mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  if (!isPrivate(socket)) throw new Error(`${path.dirname(socket)} is open to other users`);
  const lock = `${socket}.lock`;
  for (const deadline = Date.now() + 2 * STALE_LOCK_MS; ; ) {
    try {
      closeSync(openSync(lock, 'wx'));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || Date.now() > deadline) throw err;
      const age = existsSync(lock) ? Date.now() - statSync(lock).mtimeMs : 0;
      if (age > STALE_LOCK_MS) rmSync(lock, { force: true });
      else await sleep(20);
    }
  }
  try {
    if (existsSync(socket)) {
      if (await isAlive(socket)) return false;
      rmSync(socket, { force: true });
    }
    await listen(server, socket);
    return true;
  } finally {
    rmSync(lock, { force: true });
  }
}

/** Serves one repo's index on its socket. Null when another daemon already does. */
export async function startDaemon(root: string, options: DaemonOptions = {}): Promise<Daemon | null> {
  const socket = socketPath(root);
  const connections = new Set<Socket>();
  let active: { key: string; service: Service } | undefined;
  let idle: NodeJS.Timeout | undefined;
  let settle: NodeJS.Timeout | undefined;
  const edited = new Set<string>();
  let updating: Promise<void> = Promise.resolve();
  let finish = (): void => undefined;
  const stopped = new Promise<void>((resolve) => {
    finish = resolve;
  });

  const inBackground = (work: Promise<unknown>): void => {
    work.then(touch, touch);
  };

  /** The service for the config as it is now, so editing the config file needs no restart. */
  const service = (): Service => {
    const config: Config = loadConfig(path.resolve(root));
    const key = JSON.stringify(config);
    if (active?.key !== key) {
      const isChange = active !== undefined;
      active?.service.dispose();
      active = { key, service: createService(config, options.embedder ? { embedder: options.embedder } : {}) };
      // Another exclude list or model means another index.
      if (isChange && storeExists(config.indexDir)) inBackground(active.service.reindex());
    }
    return active.service;
  };

  /** Indexes the edited files now. Resolves when that is done or failed, or after a while. */
  const indexEdited = async (): Promise<void> => {
    clearTimeout(settle);
    if (edited.size > 0) {
      const files = [...edited];
      edited.clear();
      updating = Promise.resolve().then(() => service().reindexFiles(files));
      inBackground(updating);
    }
    await Promise.race([updating.catch(() => undefined), sleep(UPDATE_WAIT_MS, undefined, { ref: false })]);
  };
  /** Indexes the edited files once no edit came for a while. */
  const indexWhenSettled = (): void => {
    clearTimeout(settle);
    if (edited.size > 0) settle = setTimeout(() => void indexEdited(), options.settleMs ?? SETTLE_MS);
  };

  const stop = (): Promise<void> => {
    clearTimeout(idle);
    clearTimeout(settle);
    server.close(() => {
      finish();
    });
    for (const c of connections) c.destroy();
    active?.service.dispose();
    active = undefined;
    return stopped;
  };
  const touch = (): void => {
    clearTimeout(idle);
    if (server.listening) idle = setTimeout(() => void stop(), options.idleMs ?? IDLE_MS);
  };

  const handle = async (line: string): Promise<unknown> => {
    const message = messageSchema.parse(JSON.parse(line));
    switch (message.op) {
      case 'ping':
        return { version: VERSION, pid: process.pid };
      case 'find':
        // So that code written a moment ago is found.
        await indexEdited();
        return service().find(defined(message.query));
      case 'symbol':
        return service().symbol(message.id) ?? null;
      case 'status':
        return service().status();
      case 'reindex':
        return service().reindex(message.paths);
      case 'check':
        indexWhenSettled();
        return service().check(message.input);
      case 'acknowledge':
        service().acknowledge(message.decision);
        return null;
      case 'changed':
        edited.add(message.file);
        indexWhenSettled();
        return null;
      case 'refresh':
        inBackground(service().reindex());
        return null;
      case 'stop':
        // After the reply is out.
        setTimeout(() => void stop(), 10);
        return null;
    }
  };

  const server = createServer((connection) => {
    connections.add(connection);
    connection.on('close', () => connections.delete(connection));
    // A client that hangs up early is not an error.
    connection.on('error', () => undefined);
    connection.setEncoding('utf8');
    let received = '';
    connection.on('data', (chunk: string) => {
      received += chunk;
      const lines = received.split('\n');
      received = lines.pop() ?? '';
      for (const line of lines) {
        touch();
        handle(line)
          .then(
            (result): Reply => ({ ok: true, result }),
            (err: unknown): Reply => ({
              ok: false,
              error: err instanceof Error ? { name: err.name, message: err.message } : { name: 'Error', message: String(err) },
            }),
          )
          .then((reply) => {
            if (connection.writable) connection.write(`${JSON.stringify(reply)}\n`);
          })
          .catch(() => undefined);
      }
    });
  });

  if (!(await bind(server, socket))) return null;
  touch();
  if (options.refresh) inBackground(Promise.resolve().then(() => service().reindex()));
  return { stop, stopped };
}
