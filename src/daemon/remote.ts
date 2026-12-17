import { setTimeout as sleep } from 'node:timers/promises';
import { ConfigError } from '../config.js';
import { AcknowledgeError } from '../ledger/ledger.js';
import { IndexMissingError, QueryValidationError } from '../search/search.js';
import type { Service } from '../service/service.js';
import { VERSION } from '../version.js';
import { DaemonError, isAbsent, request, spawnDaemon } from './client.js';
import { socketPath, type Message } from './protocol.js';

type Async<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;

/** A service in another process: the same calls, all of them asynchronous. */
export type RemoteService = { [K in Exclude<keyof Service, 'dispose' | 'reindexFiles'>]: Async<Service[K]> };

/** Loading the model takes a second or two, downloading it once takes longer. */
const FIND_TIMEOUT_MS = 60_000;
const START_TIMEOUT_MS = 10_000;

function errorFrom({ name, message }: { name: string; message: string }): Error {
  if (name === 'IndexMissingError') return new IndexMissingError('', message);
  if (name === 'QueryValidationError') return new QueryValidationError(message);
  if (name === 'AcknowledgeError') return new AcknowledgeError(message);
  if (name === 'ConfigError') return Object.assign(new ConfigError(''), { message });
  return new Error(message);
}

export function remoteService(root: string): RemoteService {
  const socket = socketPath(root);
  // The daemon runs the same version, so its answers have the types of the service.
  const call = async <T>(message: Message, timeoutMs = FIND_TIMEOUT_MS): Promise<T> => {
    const reply = await request(socket, message, timeoutMs);
    if (!reply.ok) throw errorFrom(reply.error);
    return reply.result as T;
  };
  return {
    find: (query) => call({ op: 'find', query }),
    symbol: async (id) => (await call<Awaited<ReturnType<Service['symbol']>> | null>({ op: 'symbol', id })) ?? undefined,
    status: () => call({ op: 'status' }),
    reindex: (paths) => call({ op: 'reindex', ...(paths && { paths }) }, 0),
    check: (input) => call({ op: 'check', input }),
    acknowledge: async (decision) => {
      await call({ op: 'acknowledge', decision });
    },
  };
}

/** Version of the running daemon; `busy` when it is there but does not answer, undefined when there is none. */
async function runningVersion(root: string): Promise<string | undefined> {
  try {
    const reply = await request(socketPath(root), { op: 'ping' }, 2000);
    if (!reply.ok || typeof reply.result !== 'object' || reply.result === null) return 'unknown';
    return 'version' in reply.result ? String(reply.result.version) : 'unknown';
  } catch (err) {
    return isAbsent(err) ? undefined : 'busy';
  }
}

/** Makes sure a daemon of this version runs. False when none could be started. */
export async function ensureDaemon(root: string): Promise<boolean> {
  const version = await runningVersion(root);
  if (version === VERSION || version === 'busy') return true;
  if (version !== undefined) await request(socketPath(root), { op: 'stop' }, 2000).catch(() => undefined);
  spawnDaemon(root);
  for (const deadline = Date.now() + START_TIMEOUT_MS; Date.now() < deadline; ) {
    if ((await runningVersion(root)) === VERSION) return true;
    if (process.env.REUSE_INDEX_NO_SPAWN) return false;
    await sleep(100);
  }
  return false;
}

/** The daemon's service, started when needed. Works in this process when there can be no daemon. */
export function connectedService(root: string, createLocal: () => Service): RemoteService {
  const remote = remoteService(root);
  let local: Service | undefined;
  const call = async <T>(use: (s: RemoteService | Service) => T | Promise<T>): Promise<T> => {
    try {
      return await use(remote);
    } catch (err) {
      // Asked again only when nothing can have happened yet; a daemon that stops mid-call is started again.
      if (!(err instanceof DaemonError) || err.kind === 'timeout') throw err;
    }
    if (await ensureDaemon(root)) return use(remote);
    local ??= createLocal();
    return use(local);
  };
  return {
    find: (query) => call((s) => s.find(query)),
    symbol: (id) => call((s) => s.symbol(id)),
    status: () => call((s) => s.status()),
    reindex: (paths) => call((s) => s.reindex(paths)),
    check: (input) => call((s) => s.check(input)),
    acknowledge: (decision) => call((s) => s.acknowledge(decision)),
  };
}
