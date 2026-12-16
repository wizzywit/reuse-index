import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { Config } from '../src/config.js';
import { AcknowledgeError, createLedger } from '../src/ledger/ledger.js';
import { createService, type Service } from '../src/service/service.js';
import { sampleRepo } from './helpers/repo.js';

const HUMANIZE = 'packages/utils/src/time.ts#humanizeMs';
const REASON = 'Needs seconds, which humanizeMs drops.';
const HOUR = 60 * 60 * 1000;

describe('ledger', () => {
  const fresh = (now = { ms: 0 }) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'reuse-ledger-'));
    return { dir, now, open: () => createLedger(dir, () => now.ms) };
  };

  it('credits the session that was blocked, for every candidate of that block', () => {
    const ledger = fresh().open();
    ledger.blocked('s1', ['a', 'b']);
    ledger.add({ candidate: 'a', verdict: 'new', reason: REASON });
    expect(ledger.isAcknowledged('s1', 'a')).toBe(true);
    expect(ledger.isAcknowledged('s1', 'b')).toBe(true);
    expect(ledger.isAcknowledged('s1', 'c')).toBe(false);
    expect(ledger.isAcknowledged('s2', 'a')).toBe(false);
  });

  it('counts a decision made while planning for every session, for 12 hours', () => {
    const { open, now } = fresh();
    const ledger = open();
    ledger.add({ candidate: 'a', verdict: 'extend', reason: REASON });
    expect(ledger.isAcknowledged('s1', 'a')).toBe(true);
    now.ms = 11 * HOUR;
    expect(ledger.isAcknowledged('s1', 'a')).toBe(true);
    now.ms = 13 * HOUR;
    expect(ledger.isAcknowledged('s1', 'a')).toBe(false);
  });

  it('sees decisions another process recorded', () => {
    const { open } = fresh();
    const [mine, other] = [open(), open()];
    expect(mine.isAcknowledged('s1', 'a')).toBe(false);
    other.add({ candidate: 'a', verdict: 'new', reason: REASON });
    expect(mine.isAcknowledged('s1', 'a')).toBe(true);
    mine.blocked('s1', ['b']);
    mine.add({ candidate: 'b', verdict: 'new', reason: REASON });
    expect(other.entries()).toHaveLength(2);
  });

  it('survives a restart and a damaged line', () => {
    const { dir, open } = fresh();
    const first = open();
    first.blocked('s1', ['a']);
    first.add({ candidate: 'a', verdict: 'new', reason: REASON });
    const file = path.join(dir, 'ledger.jsonl');
    writeFileSync(file, `${readFileSync(file, 'utf8')}{"half\n`);
    const again = open();
    expect(again.isAcknowledged('s1', 'a')).toBe(true);
    expect(again.entries()).toEqual([expect.objectContaining({ session: 's1', candidates: ['a'], verdict: 'new', reason: REASON })]);
  });
});

describe('gate', () => {
  const TWIN = (name: string, exported = true): string =>
    `/** Humanize a duration in milliseconds as text. */\n${exported ? 'export ' : ''}function ${name}(ms: number, opts?: { short: boolean }): string {\n  return String(ms) + String(opts);\n}\n`;
  const gated = async (run: (s: Service, root: string) => Promise<void>, overrides: Partial<Config> = {}): Promise<void> => {
    const { root, config } = sampleRepo();
    const s = createService({ ...config, gateScore: 0.4, hooks: { mode: 'gate' }, ...overrides });
    await s.reindex();
    try {
      await run(s, root);
    } finally {
      s.dispose();
    }
  };
  const write = (root: string, rel: string, content: string, session = 's1') => ({
    session_id: session,
    tool_name: 'Write',
    tool_input: { file_path: path.join(root, rel), content },
  });

  it('blocks a likely duplicate until it is acknowledged', async () => {
    await gated(async (s, root) => {
      const input = write(root, 'packages/ui/src/fmt.ts', TWIN('humanizeDuration'));
      const blocked = await s.check(input);
      expect(blocked.decision).toBe('block');
      expect(blocked.text).toContain(HUMANIZE);
      expect(blocked.text).toContain('acknowledge');
      expect((await s.check(input)).decision).toBe('block');

      s.acknowledge({ candidate: HUMANIZE, verdict: 'new', reason: REASON });
      expect((await s.check(input)).decision).not.toBe('block');
      expect((await s.check({ ...input, session_id: 's2' })).decision).toBe('block');
    });
  });

  it('does not block private code, weak matches, or matches the package cannot import', async () => {
    await gated(async (s, root) => {
      expect((await s.check(write(root, 'packages/ui/src/a.ts', TWIN('humanizeDuration', false)))).decision).toBe('inject');
      expect((await s.check(write(root, 'apps/web/src/b.ts', TWIN('humanizeDuration')))).decision).toBe('inject');
    });
    await gated(
      async (s, root) => {
        expect((await s.check(write(root, 'packages/ui/src/a.ts', TWIN('humanizeDuration')))).decision).toBe('inject');
      },
      { gateScore: 0.99 },
    );
  });

  it('rejects an acknowledgement that says nothing or names no unit', async () => {
    await gated((s) => {
      expect(() => { s.acknowledge({ candidate: 'nope#x', verdict: 'new', reason: REASON }); }).toThrow(AcknowledgeError);
      for (const reason of ['', 'ok', 'n/a', '..............', 'aaaaaaaaaaaaaaa']) {
        expect(() => { s.acknowledge({ candidate: HUMANIZE, verdict: 'new', reason }); }).toThrow(/reason/);
      }
      return Promise.resolve();
    });
  });

  it('can be cleared from the command line, as the block explains', async () => {
    await gated(async (s, root) => {
      const input = write(root, 'packages/ui/src/fmt.ts', TWIN('humanizeDuration'));
      const { text } = await s.check(input);
      expect(text).toContain(`--root "${root}"`);
      const lines: string[] = [];
      const out = (t: string): number => lines.push(t);
      expect(await runCli(['acknowledge', HUMANIZE, '--verdict', 'nonsense', '--reason', REASON, '--root', root], out)).toBe(2);
      expect(await runCli(['acknowledge', HUMANIZE, '--verdict', 'new', '--reason', 'ok', '--root', root], out)).toBe(1);
      expect(await runCli(['acknowledge', HUMANIZE, '--verdict', 'new', '--reason', REASON, '--root', root], out)).toBe(0);
      expect((await s.check(input)).decision).not.toBe('block');
    });
  });

  it('checks every function, however many types or functions come before it', async () => {
    await gated(async (s, root) => {
      const types = Array.from({ length: 8 }, (_, i) => `export interface T${i} { a${i}: string }\n`).join('');
      const others = Array.from({ length: 6 }, (_, i) => `export const z${i} = (q: symbol): symbol => q;\n`).join('');
      expect((await s.check(write(root, 'packages/ui/src/a.ts', types + others + TWIN('humanizeDuration')))).decision).toBe('block');
    });
  });

  it('lists recorded decisions', async () => {
    await gated(async (s, root) => {
      s.acknowledge({ candidate: HUMANIZE, verdict: 'extend', reason: REASON });
      const lines: string[] = [];
      expect(await runCli(['ledger', '--root', root], (t) => lines.push(t))).toBe(0);
      expect(JSON.parse(lines.join(''))).toEqual([expect.objectContaining({ candidates: [HUMANIZE], verdict: 'extend', reason: REASON })]);
    });
  });
});
