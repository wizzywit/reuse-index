import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { request } from '../src/daemon/client.js';
import { socketPath } from '../src/daemon/protocol.js';
import { connectedService, remoteService } from '../src/daemon/remote.js';
import { startDaemon, type Daemon } from '../src/daemon/server.js';
import { IndexMissingError, QueryValidationError } from '../src/search/search.js';
import { HashEmbedder } from '../src/embed/hash-embedder.js';
import { createService } from '../src/service/service.js';
import { sampleRepo } from './helpers/repo.js';

let running: Daemon[] = [];
afterEach(async () => {
  for (const d of running) await d.stop();
  running = [];
});
const start = async (root: string, options: Parameters<typeof startDaemon>[1] = {}): Promise<Daemon> => {
  const daemon = await startDaemon(root, options);
  if (!daemon) throw new Error('daemon did not start');
  running.push(daemon);
  return daemon;
};
const TWIN = '/** Humanize a duration in milliseconds. */\nexport function humanizeDuration(ms: number, opts?: { short: boolean }): string { return ""; }\n';
const writeInput = (root: string) => ({
  session_id: 's',
  cwd: root,
  tool_name: 'Write',
  tool_input: { file_path: path.join(root, 'packages/ui/src/fmt.ts'), content: TWIN },
});

describe('socketPath', () => {
  it('is the same for a repo however it is reached, and differs between repos', () => {
    const { root } = sampleRepo();
    expect(socketPath(root)).toBe(socketPath(`${root}/packages/..`));
    expect(socketPath(root)).not.toBe(socketPath(path.join(root, 'packages')));
  });

  it('keeps the socket path short', () => {
    const deep = path.join('/tmp', 'x'.repeat(300));
    expect(socketPath(deep, { TMPDIR: `/tmp/${'y'.repeat(200)}` }).length).toBeLessThan(104);
  });
});

describe('daemon', () => {
  it('answers queries, status and edit checks', async () => {
    const { root } = sampleRepo();
    await start(root);
    const service = remoteService(root);
    expect((await service.reindex()).unitsWritten).toBeGreaterThan(0);
    expect((await service.find({ intent: 'humanize duration milliseconds' }))[0]?.name).toBe('humanizeMs');
    expect(await service.status()).toMatchObject({ indexed: true, staleFiles: 0 });
    expect((await service.symbol('packages/utils/src/time.ts#humanizeMs'))?.name).toBe('humanizeMs');
    expect(await service.symbol('nope')).toBeUndefined();
    expect((await service.check(writeInput(root))).decision).toBe('inject');
  });

  it('passes expected errors on with their type', async () => {
    const { root } = sampleRepo();
    await start(root);
    const service = remoteService(root);
    await expect(service.find({ intent: 'x' })).rejects.toThrow(IndexMissingError);
    await service.reindex();
    await expect(service.find({})).rejects.toThrow(QueryValidationError);
  });

  it('a second daemon for the same repo exits', async () => {
    const { root } = sampleRepo();
    const results = await Promise.all([startDaemon(root), startDaemon(root), startDaemon(root)]);
    const started = results.filter((d) => d !== null);
    running.push(...started);
    expect(started).toHaveLength(1);
    expect((await request(socketPath(root), { op: 'ping' }, 1000)).ok).toBe(true);
  });

  it('takes over the socket of a daemon that died', async () => {
    const { root } = sampleRepo();
    const first = await start(root);
    await first.stop();
    if (process.platform !== 'win32') writeFileSync(socketPath(root), '');
    await start(root);
    expect((await request(socketPath(root), { op: 'ping' }, 1000)).ok).toBe(true);
  });

  it('stops on request and when idle, and removes its socket', async () => {
    const { root } = sampleRepo();
    const asked = await start(root);
    await request(socketPath(root), { op: 'stop' }, 1000);
    await asked.stopped;
    expect(existsSync(socketPath(root))).toBe(false);
    const idle = await start(root, { idleMs: 50 });
    await idle.stopped;
    expect(existsSync(socketPath(root))).toBe(false);
  });

  it('survives garbage and a client that hangs up', async () => {
    const { root } = sampleRepo();
    await start(root);
    const socket = connect(socketPath(root));
    const reply = await new Promise<string>((resolve) => {
      socket.once('data', (d) => {
        resolve(d.toString());
      });
      socket.write('{nope\n');
    });
    expect(JSON.parse(reply)).toMatchObject({ ok: false });
    socket.write('{"op":"find","query":{"intent":"x"}}\n');
    socket.destroy();
    expect((await request(socketPath(root), { op: 'ping' }, 1000)).ok).toBe(true);
  });

  it('a request without a daemon fails at once, and a slow one times out', async () => {
    const { root } = sampleRepo();
    await expect(request(socketPath(root), { op: 'ping' }, 1000)).rejects.toThrow();
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    await start(root, {
      embedder: {
        dims: 64,
        embedQuery: () => blocked.then(() => new Float32Array(64)),
        embedDocuments: (t) => Promise.resolve(t.map(() => new Float32Array(64).fill(0.125))),
      },
    });
    await remoteService(root).reindex();
    await expect(request(socketPath(root), { op: 'find', query: { intent: 'x' } }, 50)).rejects.toThrow(/timed out/);
    release();
  });
});

describe('connectedService', () => {
  it('works in this process when no daemon can be started, and uses one once it runs', async () => {
    const { root, config } = sampleRepo();
    process.env.REUSE_INDEX_NO_SPAWN = '1';
    try {
      const service = connectedService(root, () => createService(config));
      expect((await service.reindex()).unitsWritten).toBeGreaterThan(0);
      expect((await service.find({ intent: 'humanize duration milliseconds' }))[0]?.name).toBe('humanizeMs');
      await expect(service.find({})).rejects.toThrow(QueryValidationError);

      let queries = 0;
      const inner = new HashEmbedder(64);
      await start(root, {
        embedder: {
          dims: 64,
          embedDocuments: (t) => inner.embedDocuments(t),
          embedQuery: (t) => {
            queries++;
            return inner.embedQuery(t);
          },
        },
      });
      await service.find({ intent: 'humanize duration milliseconds' });
      expect(queries).toBe(1);
    } finally {
      delete process.env.REUSE_INDEX_NO_SPAWN;
    }
  });
});

describe('hook script', () => {
  const hook = async (event: string, input: object): Promise<string> => {
    const child = promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve('src/hook.ts'), event], {
      env: { ...process.env, REUSE_INDEX_NO_SPAWN: '1' },
    });
    child.child.stdin?.end(JSON.stringify(input));
    return (await child).stdout;
  };
  const output = z.object({
    hookSpecificOutput: z.object({
      hookEventName: z.string(),
      additionalContext: z.string().optional(),
      permissionDecision: z.string().optional(),
      permissionDecisionReason: z.string().optional(),
    }),
  });

  it('adds context before a write', async () => {
    const { root } = sampleRepo();
    await start(root);
    await remoteService(root).reindex();
    const { hookSpecificOutput: out } = output.parse(JSON.parse(await hook('pre-tool-use', writeInput(root))));
    expect(out.hookEventName).toBe('PreToolUse');
    expect(out.additionalContext).toContain('humanizeMs');
    expect(out.permissionDecision).toBeUndefined();
  });

  it('denies a blocked write with the reason, and allows it once acknowledged', async () => {
    const { root } = sampleRepo();
    writeFileSync(
      path.join(root, 'reuse-index.config.json'),
      JSON.stringify({ model: 'hash', dims: 64, floorScore: 0.3, gateScore: 0.4, hooks: { mode: 'gate' } }),
    );
    await start(root);
    const service = remoteService(root);
    await service.reindex();
    const { hookSpecificOutput: out } = output.parse(JSON.parse(await hook('pre-tool-use', writeInput(root))));
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toContain('humanizeMs');
    await service.acknowledge({ candidate: 'packages/utils/src/time.ts#humanizeMs', verdict: 'new', reason: 'Needs seconds, which it drops.' });
    expect(await hook('pre-tool-use', writeInput(root))).not.toContain('deny');
  });

  it('lets the edit through when there is no daemon or the input is broken', async () => {
    const { root } = sampleRepo();
    expect(await hook('pre-tool-use', writeInput(root))).toBe('');
    expect(await hook('pre-tool-use', { nonsense: true })).toBe('');
  });

  it('reindexes a file after it was written', async () => {
    const { root } = sampleRepo();
    await start(root);
    const service = remoteService(root);
    await service.reindex();
    const file = path.join(root, 'packages/ui/src/flag.ts');
    writeFileSync(file, '/** Country flag emoji. */\nexport function flagEmoji(iso: string): string { return iso; }\n');
    await hook('post-tool-use', { session_id: 's', cwd: root, tool_name: 'Write', tool_input: { file_path: file } });
    await expect.poll(async () => (await service.find({ intent: 'country flag emoji' }))[0]?.name).toBe('flagEmoji');
  });

  it('tells a new session about the index, and says nothing outside a JavaScript project', async () => {
    const { root } = sampleRepo();
    await start(root);
    await remoteService(root).reindex();
    const { hookSpecificOutput: out } = output.parse(JSON.parse(await hook('session-start', { cwd: path.join(root, 'packages/ui'), source: 'startup' })));
    expect(out.additionalContext).toMatch(/find_reusable/);
    expect(out.additionalContext).not.toContain('\n');
    const empty = mkdtempSync('/tmp/reuse-none-');
    expect(await hook('session-start', { cwd: empty, source: 'startup' })).toBe('');
    rmSync(empty, { recursive: true });
  });
});
