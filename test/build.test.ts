import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HashEmbedder } from '../src/embed/hash-embedder.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher } from '../src/search/search.js';
import { openStore } from '../src/store/store.js';
import { sampleRepo } from './helpers/repo.js';

const unit = (root: string, dims: number, id: string) => {
  const store = openStore(path.join(root, '.reuse-index'), dims);
  try {
    return store.get(id);
  } finally {
    store.close();
  }
};

const vector = (root: string, id: string): number[] => {
  const store = openStore(path.join(root, '.reuse-index'), 64);
  try {
    return Array.from(store.vectorOf(id) ?? []);
  } finally {
    store.close();
  }
};

describe('buildIndex', () => {
  it('indexes the repo on first build with its package', async () => {
    const { root, config } = sampleRepo();
    const report = await buildIndex(config);
    expect(report.unitsWritten).toBeGreaterThan(0);
    const h = unit(root, 64, 'packages/utils/src/time.ts#humanizeMs');
    expect(h?.pkg).toBe('@sample/utils');
    expect(unit(root, 64, 'packages/ui/src/Avatar.tsx#Avatar')?.kind).toBe('component');
    expect(unit(root, 64, 'packages/ui/src/useToggle.ts#useToggle')?.kind).toBe('hook');
    expect(unit(root, 64, 'apps/web/src/pages/Report.tsx#ReportPage')).toBeDefined();
    expect(unit(root, 64, 'packages/utils/src/time.test.ts#check')).toBeUndefined();
  });

  it('indexes a component without imports that loads code on demand', async () => {
    const { root, config } = sampleRepo();
    writeFileSync(path.join(root, 'packages/ui/src/menu.tsx'), "const Menu = () => {\n  const lib = useMemo(async () => (await import('./lib')).default, []);\n  return <div>{lib}</div>;\n};\n");
    const report = await buildIndex(config);
    expect(report.errors.map((e) => e.file)).not.toContain('packages/ui/src/menu.tsx');
    expect(unit(root, 64, 'packages/ui/src/menu.tsx#Menu')?.kind).toBe('component');
  });

  it('build survives a broken file', async () => {
    const { root, config } = sampleRepo();
    const report = await buildIndex(config);
    expect(report.errors.map((e) => e.file)).toContain('apps/web/src/broken.ts');
    expect(unit(root, 64, 'apps/web/src/pages/Report.tsx#ReportPage')).toBeDefined();
  });

  it('second build is a no-op', async () => {
    const { config } = sampleRepo();
    await buildIndex(config);
    const again = await buildIndex(config);
    expect(again.filesChanged).toBe(0);
    expect(again.unitsWritten).toBe(0);
  });

  it('re-embeds only changed files', async () => {
    const { root, config } = sampleRepo();
    await buildIndex(config);
    appendFileSync(path.join(root, 'packages/utils/src/strings.ts'), '\nexport const upper = (s: string): string => s.toUpperCase();\n');
    const report = await buildIndex(config);
    expect(report.filesChanged).toBe(1);
    expect(unit(root, 64, 'packages/utils/src/strings.ts#upper')).toBeDefined();
  });

  it('embeds only the units whose text changed', async () => {
    const { root, config } = sampleRepo();
    const first = await buildIndex(config);
    expect(first.unitsEmbedded).toBe(first.unitsWritten);
    const before = vector(root, 'packages/utils/src/strings.ts#slugify');
    const file = path.join(root, 'packages/utils/src/strings.ts');
    writeFileSync(file, `// moved down\n${readFileSync(file, 'utf8')}\nexport const upper = (s: string): string => s.toUpperCase();\n`);
    const report = await buildIndex(config);
    expect(report.unitsWritten).toBe(3);
    expect(report.unitsEmbedded).toBe(1);
    expect(unit(root, 64, 'packages/utils/src/strings.ts#slugify')?.startLine).toBe(3);
    expect(vector(root, 'packages/utils/src/strings.ts#slugify')).toEqual(before);
  });

  it('rebuilds everything when the model changes', async () => {
    const { config } = sampleRepo();
    const first = await buildIndex(config);
    const other = { ...config, model: 'other' };
    const embedder = new HashEmbedder(config.dims);
    await expect(createSearcher(other, { embedder })).rejects.toThrow(/reuse-index build/);
    const again = await buildIndex(other, { embedder });
    expect(again.unitsEmbedded).toBe(first.unitsEmbedded);
  });

  it('indexes everything when asked for some paths of an outdated index', async () => {
    const { config } = sampleRepo();
    const first = await buildIndex(config);
    const changed = { ...config, fragments: { minLines: 3, minComplexity: 8 } };
    const report = await buildIndex(changed, { paths: ['packages/utils/src/time.ts'] });
    expect(report.filesScanned).toBe(first.filesScanned);
  });

  it('removes units of deleted files', async () => {
    const { root, config } = sampleRepo();
    await buildIndex(config);
    rmSync(path.join(root, 'packages/ui/src/useToggle.ts'));
    const report = await buildIndex(config);
    expect(report.filesRemoved).toBe(1);
    expect(unit(root, 64, 'packages/ui/src/useToggle.ts#useToggle')).toBeUndefined();
  });

  it('keeps previous units of a file that becomes broken', async () => {
    const { root, config } = sampleRepo();
    await buildIndex(config);
    writeFileSync(path.join(root, 'packages/utils/src/time.ts'), 'export function humanizeMs(');
    const report = await buildIndex(config);
    expect(report.errors.map((e) => e.file)).toContain('packages/utils/src/time.ts');
    expect(unit(root, 64, 'packages/utils/src/time.ts#humanizeMs')).toBeDefined();
  });

  it('scans only the given paths', async () => {
    const { config } = sampleRepo();
    await buildIndex(config);
    const report = await buildIndex(config, { paths: ['packages/utils/src/time.ts'] });
    expect(report.filesScanned).toBe(1);
    expect(report.filesRemoved).toBe(0);
  });

  it('rebuilds a path containing glob characters without deleting it', async () => {
    const { root, config } = sampleRepo();
    const route = 'apps/web/src/pages/(marketing)/[...slug].tsx';
    mkdirSync(path.dirname(path.join(root, route)), { recursive: true });
    writeFileSync(path.join(root, route), 'export function RoutePage() { return <main />; }\n');
    await buildIndex(config);
    expect(unit(root, 64, `${route}#RoutePage`)).toBeDefined();
    const report = await buildIndex(config, { paths: [route] });
    expect(report.filesRemoved).toBe(0);
    expect(report.filesScanned).toBe(1);
    expect(unit(root, 64, `${route}#RoutePage`)).toBeDefined();
  });
});
