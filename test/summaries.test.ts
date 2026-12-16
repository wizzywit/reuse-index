import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import type { Config } from '../src/config.js';
import { HashEmbedder } from '../src/embed/hash-embedder.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher } from '../src/search/search.js';
import { openIndex } from '../src/store/open-index.js';
import { applySummaries, pendingSummaries, SummaryInputError } from '../src/summaries/summaries.js';
import { isTrivialSummary } from '../src/summaries/trivial.js';
import { sampleRepo } from './helpers/repo.js';

const CLOCK = 'packages/utils/src/time.ts#clock';

const built = async (): Promise<{ root: string; config: Config }> => {
  const repo = sampleRepo();
  await buildIndex(repo.config);
  return repo;
};
const pendingUnit = (config: Config, id: string) => {
  const unit = pendingSummaries(config).units.find((u) => u.id === id);
  if (!unit) throw new Error(`${id} is not pending`);
  return unit;
};
const top = async (config: Config, intent: string) => {
  const s = await createSearcher({ ...config, floorScore: 0 });
  try {
    return (await s.findReusable({ intent }))[0];
  } finally {
    s.close();
  }
};

describe('isTrivialSummary', () => {
  it.each([
    ['', 'x'],
    ['Avatar component.', 'Avatar'],
    ['Gets the user name.', 'getUserName'],
    ['The report page', 'ReportPage'],
  ])('%j says nothing beyond %s', (summary, name) => {
    expect(isTrivialSummary(summary, name)).toBe(true);
  });

  it.each([
    ['Round user image with initials fallback.', 'Avatar'],
    ['Gets the user name from the session cookie.', 'getUserName'],
    ['日付を和暦の文字列に変換する。', 'toWareki'],
    ['Avatar コンポーネント、イニシャル付き', 'Avatar'],
  ])('%j adds something to %s', (summary, name) => {
    expect(isTrivialSummary(summary, name)).toBe(false);
  });
});

describe('pendingSummaries', () => {
  it('lists units without a useful summary, exported code first and types last', async () => {
    const { config } = await built();
    const { remaining, units } = pendingSummaries(config);
    const ids = units.map((u) => u.id);
    expect(remaining).toBe(ids.length);
    const store = openIndex(config);
    expect(store.stats().withoutSummary).toBe(remaining);
    store.close();
    expect(ids).toContain(CLOCK);
    expect(ids).not.toContain('packages/utils/src/time.ts#humanizeMs');
    expect(ids).not.toContain('packages/utils/src/strings.ts#toSlug');
    expect(ids.indexOf(CLOCK)).toBeLessThan(ids.indexOf('packages/utils/src/time.ts#pad2'));
    expect(ids.at(-1)).toBe('apps/web/src/pages/Report.tsx#ReportRow');
    expect(pendingUnit(config, CLOCK).code).toContain('getHours');
  });

  it('counts JSDoc that only repeats the name as missing', async () => {
    const { root, config } = sampleRepo();
    writeFileSync(path.join(root, 'packages/ui/src/Card.tsx'), '/** Card component. */\nexport function Card() { return <div />; }\n');
    await buildIndex(config);
    expect(pendingSummaries(config).units.map((u) => u.id)).toContain('packages/ui/src/Card.tsx#Card');
  });

  it('limits the batch, filters by path, and reports what remains', async () => {
    const { config } = await built();
    const all = pendingSummaries(config).remaining;
    const batch = pendingSummaries(config, { limit: 1 });
    expect(batch.units).toHaveLength(1);
    expect(batch.remaining).toBe(all);
    const apps = pendingSummaries(config, { path: 'apps/web' });
    expect(apps.units.every((u) => u.id.startsWith('apps/web/'))).toBe(true);
    expect(apps.remaining).toBeLessThan(all);
  });
});

describe('applySummaries', () => {
  const SUMMARY = 'Shows the wall time of a date as zero-padded hours and minutes.';

  it('makes the unit findable by its summary and no longer pending', async () => {
    const { config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const report = await applySummaries(config, [{ id, bodyHash, summary: SUMMARY }]);
    expect(report).toEqual({ applied: 1, rejected: [] });
    const found = await top(config, 'zero-padded wall time');
    expect(found?.id).toBe(CLOCK);
    expect(found?.summary).toBe(SUMMARY);
    expect(pendingSummaries(config).units.map((u) => u.id)).not.toContain(CLOCK);
  });

  it('keeps the summary when the file is indexed again and drops it when the body changes', async () => {
    const { root, config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    await applySummaries(config, [{ id, bodyHash, summary: SUMMARY }]);
    const file = path.join(root, 'packages/utils/src/time.ts');

    writeFileSync(file, `// touched\n${readFileSync(file, 'utf8')}`);
    const report = await buildIndex(config);
    expect(report.unitsEmbedded).toBe(0);
    expect((await top(config, 'zero-padded wall time'))?.summary).toBe(SUMMARY);

    writeFileSync(file, readFileSync(file, 'utf8').replace('d.getMinutes()', 'd.getSeconds()'));
    await buildIndex(config);
    expect(pendingSummaries(config).units.map((u) => u.id)).toContain(CLOCK);
  });

  it('gives a hash short enough to copy, and says when it does not match', async () => {
    const { config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    expect(bodyHash).toMatch(/^[0-9a-f]{10}$/);
    const wrong = await applySummaries(config, [{ id, bodyHash: bodyHash.slice(0, 3), summary: SUMMARY }]);
    expect(wrong.rejected).toEqual([{ id, reason: 'bodyHash does not match: it was copied wrong, or the code changed; list pending units again' }]);
  });

  it('rejects stale and unknown entries and applies the rest', async () => {
    const { config } = await built();
    const clock = pendingUnit(config, CLOCK);
    const store = pendingUnit(config, 'apps/web/src/pages/Report.tsx#ReportStore');
    const report = await applySummaries(config, [
      { id: clock.id, bodyHash: 'old', summary: SUMMARY },
      { id: 'nope#nope', bodyHash: 'x', summary: 'Does something useful.' },
      { id: store.id, bodyHash: store.bodyHash, summary: 'Collects report rows in memory.' },
    ]);
    expect(report.applied).toBe(1);
    expect(report.rejected).toEqual([
      { id: clock.id, reason: 'bodyHash does not match: it was copied wrong, or the code changed; list pending units again' },
      { id: 'nope#nope', reason: 'no such unit' },
    ]);
  });

  it.each([
    ['empty', '  ', /empty/],
    ['over 3 sentences', 'One thing. Two things. Three things. Four things.', /3 sentences/],
    ['over 600 characters', `Long ${'x'.repeat(600)}`, /600 characters/],
    ['a repeated name', 'The clock function.', /repeats the name/],
  ])('rejects a summary that is %s', async (_name, summary, reason) => {
    const { config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const report = await applySummaries(config, [{ id, bodyHash, summary }]);
    expect(report.applied).toBe(0);
    expect(report.rejected[0]?.reason).toMatch(reason);
  });

  it('does not bring back a unit that was removed while it was embedding', async () => {
    const { root, config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const inner = new HashEmbedder(config.dims);
    const embedder = {
      dims: inner.dims,
      embedQuery: (t: string) => inner.embedQuery(t),
      embedDocuments: async (t: readonly string[]) => {
        writeFileSync(path.join(root, 'packages/utils/src/time.ts'), 'export const other = (): number => 1;\n');
        await buildIndex(config);
        return inner.embedDocuments(t);
      },
    };
    const report = await applySummaries(config, [{ id, bodyHash, summary: SUMMARY }], { embedder });
    expect(report).toEqual({ applied: 0, rejected: [{ id, reason: 'bodyHash does not match: it was copied wrong, or the code changed; list pending units again' }] });
    const store = openIndex(config);
    expect(store.get(CLOCK)).toBeUndefined();
    store.close();
  });

  it('keeps a summary that was applied while a build was embedding', async () => {
    const { root, config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const file = path.join(root, 'packages/utils/src/time.ts');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\nexport const added = (): number => 1;\n`);
    const inner = new HashEmbedder(config.dims);
    let applied = false;
    const embedder = {
      dims: inner.dims,
      embedQuery: (t: string) => inner.embedQuery(t),
      embedDocuments: async (t: readonly string[]) => {
        if (!applied) {
          applied = true;
          await applySummaries(config, [{ id, bodyHash, summary: SUMMARY }]);
        }
        return inner.embedDocuments(t);
      },
    };
    await buildIndex(config, { embedder });
    const store = openIndex(config);
    expect(store.get(CLOCK)?.summary).toBe(SUMMARY);
    store.close();
  });

  it('does not count abbreviations or decimals as sentences', async () => {
    const { config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const summary = 'Formats a date, e.g. as 09:05. Rounds at 0.5 seconds, i.e. to the nearest one. Keeps local time.';
    expect((await applySummaries(config, [{ id, bodyHash, summary }])).applied).toBe(1);
  });

  it('refuses input that is not a list of entries', async () => {
    const { config } = await built();
    await expect(applySummaries(config, { id: 'x' })).rejects.toThrow(SummaryInputError);
  });

  it('embeds only the units it changes', async () => {
    const { config } = await built();
    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const texts: string[] = [];
    const inner = new HashEmbedder(config.dims);
    const embedder = {
      dims: inner.dims,
      embedQuery: (t: string) => inner.embedQuery(t),
      embedDocuments: (t: readonly string[]) => {
        texts.push(...t);
        return inner.embedDocuments(t);
      },
    };
    await applySummaries(config, [{ id, bodyHash, summary: SUMMARY }], { embedder });
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(SUMMARY);
  });
});

describe('summaries command', () => {
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const code = await runCli(args, (s) => lines.push(s));
    return { code, text: lines.join('\n') };
  };

  it('lists pending units and applies a file', async () => {
    const { root, config } = await built();
    const pending = await run('summaries', 'pending', '--root', root, '--limit', '2');
    expect(pending.code).toBe(0);
    expect(JSON.parse(pending.text)).toHaveProperty('units.length', 2);

    const { id, bodyHash } = pendingUnit(config, CLOCK);
    const input = path.join(root, 'batch.json');
    writeFileSync(input, JSON.stringify([{ id, bodyHash, summary: 'Wall time of a date.' }]));
    const applied = await run('summaries', 'apply', '--root', root, '--input', input);
    expect(applied.code).toBe(0);
    expect(JSON.parse(applied.text)).toEqual({ applied: 1, rejected: [] });
  });

  it('explains bad usage and bad input in one line', async () => {
    const { root } = await built();
    expect(await run('summaries', 'nope', '--root', root)).toMatchObject({ code: 2 });
    expect((await run('summaries', 'apply', '--root', root)).text).toMatch(/--input/);
    expect(await run('summaries', 'pending', '--root', root, '--limit', 'x')).toMatchObject({ code: 2 });
    const input = path.join(root, 'bad.json');
    writeFileSync(input, '{oops');
    const bad = await run('summaries', 'apply', '--root', root, '--input', input);
    expect(bad.code).toBe(2);
    expect(bad.text).not.toContain('\n');
  });

  it('asks for a build when there is no index', async () => {
    const { root } = sampleRepo();
    const r = await run('summaries', 'pending', '--root', root);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/reuse-index build/);
  });
});
