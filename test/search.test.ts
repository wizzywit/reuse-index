import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher, IndexMissingError, QueryValidationError, type Searcher } from '../src/search/search.js';
import { sampleRepo } from './helpers/repo.js';

/** The hash embedder is lexical, so tests use a lower floor than the real model's 0.6. */
const TEST_FLOOR = 0.3;

let config: Config;
let searcher: Searcher;

beforeAll(async () => {
  const repo = sampleRepo();
  config = { ...repo.config, floorScore: TEST_FLOOR };
  await buildIndex(config);
  searcher = await createSearcher(config);
  return () => {
    searcher.close();
  };
});

const names = (cs: readonly { name: string }[]): string[] => cs.map((c) => c.name);

describe('findReusable', () => {
  it('rejects empty query', async () => {
    await expect(searcher.findReusable({})).rejects.toThrow(QueryValidationError);
    await expect(searcher.findReusable({ intent: '  ' })).rejects.toThrow(/intent.*code/);
  });

  it('throws IndexMissingError without index', async () => {
    const empty = loadConfig(mkdtempSync(path.join(tmpdir(), 'reuse-empty-')));
    await expect(createSearcher(empty)).rejects.toThrow(IndexMissingError);
    await expect(createSearcher(empty)).rejects.toThrow(/reuse-index build/);
  });

  it('finds by intent with verdict reuse when importable', async () => {
    const [top] = await searcher.findReusable({
      intent: 'humanize duration milliseconds',
      file: 'packages/ui/src/Avatar.tsx',
    });
    expect(top?.name).toBe('humanizeMs');
    expect(top?.verdict).toBe('reuse');
    expect(top?.importPath).toBe('@sample/utils/src/time');
  });

  it('suggests promote when the package cannot import the match', async () => {
    const [top] = await searcher.findReusable({
      intent: 'humanize duration milliseconds',
      file: 'apps/web/src/pages/Report.tsx',
    });
    expect(top?.name).toBe('humanizeMs');
    expect(top?.verdict).toBe('promote');
  });

  it('offers private units as export-and-reuse only inside their package', async () => {
    const inside = await searcher.findReusable({ intent: 'pad a number', file: 'packages/utils/src/new.ts', k: 5 });
    expect(inside.find((c) => c.name === 'pad2')?.verdict).toBe('export-and-reuse');
    const outside = await searcher.findReusable({ intent: 'pad a number', file: 'packages/ui/src/new.ts', k: 5 });
    expect(names(outside)).not.toContain('pad2');
  });

  it('lifts a renamed twin through its type fingerprint', async () => {
    const results = await searcher.findReusable({
      code: 'export function formatDur(ms: number, opts?: { short: boolean }): string { return ""; }',
      k: 5,
    });
    const h = results.find((c) => c.name === 'humanizeMs');
    expect(h).toBeDefined();
    expect(h?.parts.fingerprint).toBeGreaterThanOrEqual(0.6);
  });

  it('never returns deprecated units', async () => {
    const open = await createSearcher({ ...config, floorScore: 0 });
    try {
      const results = await open.findReusable({ intent: 'to slug', k: 10 });
      expect(names(results)).toContain('slugify');
      expect(names(results)).not.toContain('toSlug');
    } finally {
      open.close();
    }
  });

  it('applies the floor and the candidate cap', async () => {
    const results = await searcher.findReusable({ intent: 'format time duration string' });
    expect(results.length).toBeLessThanOrEqual(config.maxCandidates);
    for (const c of results) expect(c.score).toBeGreaterThanOrEqual(TEST_FLOOR);
    expect(await searcher.findReusable({ intent: 'quantum entanglement' })).toEqual([]);
  });

  it('orders candidates by score', async () => {
    const results = await searcher.findReusable({ intent: 'format duration', k: 5 });
    const scores = results.map((c) => c.score);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
  });

  it('reports a dims change as a missing index without deleting it', async () => {
    await expect(createSearcher({ ...config, dims: 32 })).rejects.toThrow(IndexMissingError);
    await expect(createSearcher({ ...config, dims: 32 })).rejects.toThrow(/reuse-index build/);
    const again = await createSearcher(config);
    try {
      expect((await again.findReusable({ intent: 'humanize duration milliseconds' }))[0]?.name).toBe('humanizeMs');
    } finally {
      again.close();
    }
  });
});
