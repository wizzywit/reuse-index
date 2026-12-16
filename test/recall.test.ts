import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseQueries, runRecall } from '../eval/recall.js';
import { sampleRepo } from './helpers/repo.js';

const sample = parseQueries(JSON.parse(readFileSync(path.resolve('eval/queries.sample.json'), 'utf8')));

describe('runRecall', () => {
  it('reports recall@3 and one miss per failed query', async () => {
    const { root } = sampleRepo();
    const r = await runRecall(root, sample);
    expect(r.total).toBe(8);
    expect(r.recallAt3).toBeGreaterThanOrEqual(0);
    expect(r.recallAt3).toBeLessThanOrEqual(1);
    expect(r.misses.length).toBe(r.total - r.hits);
    expect(r.recallAt3).toBeCloseTo(r.hits / r.total, 6);
  });

  it('scores 1 when queries repeat the summaries word for word', async () => {
    const { root } = sampleRepo();
    const r = await runRecall(root, [
      { intent: "Formats a millisecond duration as '2h 5m'.", expected: 'packages/utils/src/time.ts#humanizeMs' },
      { intent: 'Round user image with initials fallback.', expected: 'packages/ui/src/Avatar.tsx#Avatar' },
    ]);
    expect(r.recallAt3).toBe(1);
    expect(r.misses).toEqual([]);
  });
});

describe('fragments in recall', () => {
  it('counts a fragment as a hit for the unit it belongs to', async () => {
    const { root } = sampleRepo();
    writeFileSync(
      path.join(root, 'packages/utils/src/report.ts'),
      `export function build(rows: string[]): string {
  const title = 'x';

  // Removes duplicate rows ignoring case.
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const row of rows) {
    if (seen.has(row)) continue;
    seen.add(row);
    clean.push(row);
  }

  return title + clean.join();
}
`,
    );
    const r = await runRecall(
      root,
      [{ intent: 'removes duplicate rows ignoring case', expected: 'packages/utils/src/report.ts#build' }],
      { fragments: { minLines: 5, minComplexity: 8 } },
    );
    expect(r.hits).toBe(1);
    expect(r.hitsByFragment).toBe(1);
  });
});

describe('controls in recall', () => {
  it('counts queries that should find nothing separately', async () => {
    const { root } = sampleRepo();
    const r = await runRecall(root, [
      { intent: "Formats a millisecond duration as '2h 5m'.", expected: 'packages/utils/src/time.ts#humanizeMs' },
      { intent: 'quantum entanglement', expected: null },
      { intent: 'humanize duration milliseconds', expected: null },
    ]);
    expect(r).toMatchObject({ total: 1, hits: 1, recallAt3: 1, controls: 2, controlsAboveFloor: 1 });
  });
});

describe('parseQueries', () => {
  it('rejects entries without expected or without intent and code', () => {
    expect(() => parseQueries([{ intent: 'x' }])).toThrow();
    expect(() => parseQueries([{ expected: 'a#b' }])).toThrow(/intent or code/);
  });
});
