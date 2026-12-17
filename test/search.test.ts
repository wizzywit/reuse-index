import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher, fingerprintOfCode, IndexMissingError, QueryValidationError, type Searcher } from '../src/search/search.js';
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
    expect(top?.importName).toBe('humanizeMs');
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

  it('gives a relative import path inside the same package, also for an absolute query file', async () => {
    for (const file of ['packages/utils/src/fmt/new.ts', path.join(config.root, 'packages/utils/src/fmt/new.ts')]) {
      const [top] = await searcher.findReusable({ intent: 'humanize duration milliseconds', file });
      expect(top?.importPath).toBe('../time');
      expect(top?.verdict).toBe('reuse');
    }
  });

  it('normalizes keyword scores by the best unit it can return, not by a deprecated one', async () => {
    const repo = sampleRepo();
    appendFileSync(
      path.join(repo.root, 'packages/utils/src/strings.ts'),
      '\n/** @deprecated use slugify */\nexport function zebra(): void {}\n' +
        '\n/** Counts things, one of which may be a zebra. */\nexport function tally(n: number, m: number): number { return n + m; }\n',
    );
    await buildIndex(repo.config);
    const s = await createSearcher({ ...repo.config, floorScore: 0 });
    try {
      const results = await s.findReusable({ intent: 'zebra' });
      expect(names(results)).not.toContain('zebra');
      expect(results.find((c) => c.name === 'tally')?.parts.keyword).toBe(1);
    } finally {
      s.close();
    }
  });

  it('fingerprints each snippet on its own when the project is shared', () => {
    expect(fingerprintOfCode('export const a = (n: number): string => String(n);')).toBe('(number) -> string');
    expect(fingerprintOfCode('export const b = (s: string): boolean => s === "";')).toBe('(string) -> boolean');
    expect(fingerprintOfCode('const notAFunction = 1;')).toBeNull();
  });

  it('fingerprints a component that loads code on demand', () => {
    expect(fingerprintOfCode("const Menu = () => { const open = () => import('./lib'); return <div>{open}</div>; };")).not.toBeNull();
  });

  it('looks past matches it cannot return', async () => {
    const repo = sampleRepo();
    const file = (rel: string, text: string): void => {
      mkdirSync(path.dirname(path.join(repo.root, rel)), { recursive: true });
      writeFileSync(path.join(repo.root, rel), text);
    };
    file('packages/utils/package.json', '{"name":"@sample/utils","dependencies":{"days":"1"}}');
    file('node_modules/days/package.json', '{"name":"days","version":"1.0.0","types":"index.d.ts"}');
    const many = Array.from({ length: 60 }, (_, i) => `/** Add days to a date. */\nexport declare function addDays${i}(d: Date): Date;`);
    file('node_modules/days/index.d.ts', many.join('\n'));
    file('packages/ui/src/shift.ts', '/** Shifts a date by some days. */\nexport function shift(d: Date): Date { return d; }\n');
    const cfg = { ...repo.config, floorScore: 0, allowlistDeps: ['days'] };
    await buildIndex(cfg);
    const s = await createSearcher(cfg);
    try {
      const found = await s.findReusable({ intent: 'add days to a date', file: 'packages/ui/src/new.ts' });
      expect(names(found)).toContain('shift');
    } finally {
      s.close();
    }
  });

  it('uses the current package name after a rename', async () => {
    const repo = sampleRepo();
    await buildIndex(repo.config);
    writeFileSync(path.join(repo.root, 'packages/utils/package.json'), '{"name":"@sample/renamed"}');
    await buildIndex(repo.config);
    const s = await createSearcher(repo.config);
    try {
      const [top] = await s.findReusable({ intent: 'humanize duration milliseconds', file: 'packages/utils/src/new.ts' });
      expect(top).toMatchObject({ name: 'humanizeMs', verdict: 'reuse', importPath: './time' });
    } finally {
      s.close();
    }
  });

  describe('fragments', () => {
    const LONG = `export function buildReport(rows: string[], title: string): string {
  const header = title.toUpperCase();

  // Removes duplicate rows, ignoring letter case.
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const row of rows) {
    const key = row.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(row);
  }

  return header + clean.join();
}
`;
    const withFragments = async (): Promise<Searcher> => {
      const repo = sampleRepo();
      writeFileSync(path.join(repo.root, 'packages/utils/src/report.ts'), LONG);
      const cfg = { ...repo.config, floorScore: 0, fragments: { minLines: 10, minComplexity: 8 } };
      await buildIndex(cfg);
      return createSearcher(cfg);
    };

    it('returns the matching part of a larger unit with verdict extract', async () => {
      const s = await withFragments();
      try {
        const [top] = await s.findReusable({ intent: 'removes duplicate rows ignoring case', file: 'packages/ui/src/a.ts' });
        expect(top?.verdict).toBe('extract');
        expect(top?.name).toBe('buildReport > lines 5-12');
        expect([top?.startLine, top?.endLine]).toEqual([5, 12]);
        expect(top?.importName).toBeNull();
        expect(top?.fragment?.freeVars).toEqual(['rows']);
      } finally {
        s.close();
      }
    });

    it('suggests promote for a fragment the package cannot import', async () => {
      const s = await withFragments();
      try {
        const [top] = await s.findReusable({ intent: 'removes duplicate rows ignoring case', file: 'apps/web/src/a.ts' });
        expect(top?.verdict).toBe('promote');
      } finally {
        s.close();
      }
    });

    it('returns one candidate per unit family', async () => {
      const s = await withFragments();
      try {
        const found = await s.findReusable({ intent: 'build report header, remove duplicate rows', k: 10 });
        expect(found.filter((c) => c.id.includes('#buildReport'))).toHaveLength(1);
      } finally {
        s.close();
      }
    });
  });

  it('applies the floor and the candidate cap', async () => {
    const results = await searcher.findReusable({ intent: 'format time duration string' });
    expect(results.length).toBeLessThanOrEqual(config.maxCandidates);
    for (const c of results) expect(c.score).toBeGreaterThanOrEqual(TEST_FLOOR);
    expect(await searcher.findReusable({ intent: 'quantum entanglement' })).toEqual([]);
  });

  it('compares code without a name by the names it uses, without asking the model', async () => {
    const { root, config } = sampleRepo();
    writeFileSync(path.join(root, 'packages/utils/src/avatar.ts'), 'export function avatarUrl(user: User): string {\n  const size = window.devicePixelRatio * WIDTH;\n  return images.getUrl(user.id, { size, tag: user.imageTag });\n}\n');
    await buildIndex(config);
    const silent = { dims: 64, embedDocuments: () => Promise.reject(new Error('asked')), embedQuery: () => Promise.reject(new Error('asked')) };
    const searcher = await createSearcher({ ...config, floorScore: 0.6 }, { embedder: silent });
    const draft = { text: null, file: 'packages/utils/src/card.ts', isType: false };
    const same = await searcher.findSimilar({ ...draft, code: 'const size = window.devicePixelRatio * WIDTH;\nconst url = images.getUrl(user.id, { size, tag: user.imageTag });' });
    expect(same.map((c) => c.name)).toEqual(['avatarUrl']);
    expect(await searcher.findSimilar({ ...draft, code: 'const open = useState(false);\nconst toggle = () => setOpen(!open);' })).toEqual([]);
    searcher.close();
  });

  it('gives an edit check more than it shows, so what it leaves out does not hide the rest', async () => {
    const { config } = sampleRepo();
    await buildIndex(config);
    const searcher = await createSearcher({ ...config, floorScore: 0, maxCandidates: 1 });
    const draft = { text: 'format a duration', code: 'const f = (ms) => ms;', file: 'packages/ui/src/a.ts', isType: false };
    expect((await searcher.findSimilar(draft)).length).toBeGreaterThan(1);
    searcher.close();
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
