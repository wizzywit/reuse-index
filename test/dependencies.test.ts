import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher } from '../src/search/search.js';
import { openIndex } from '../src/store/open-index.js';
import { pendingSummaries } from '../src/summaries/summaries.js';
import type { Unit } from '../src/types.js';
import { sampleRepo } from './helpers/repo.js';

type Files = Record<string, string>;

const DATES: Files = {
  'node_modules/dates/package.json': JSON.stringify({
    name: 'dates',
    version: '1.0.0',
    exports: { '.': { import: { types: './index.d.ts', default: './index.js' } } },
  }),
  'node_modules/dates/index.d.ts': 'export * from "./add.js";\nexport { default as ago } from "./ago.js";\nexport type Unit = "day";\nexport declare const version: string;\n',
  'node_modules/dates/add.d.ts': `/**
 * @name addDays
 * @summary Add the specified number of days to a date.
 *
 * @description
 * Long text.
 */
export declare function addDays(date: Date, amount: number): Date;
/** @deprecated use addDays */
export declare function plusDays(date: Date, amount: number): Date;
`,
  'node_modules/dates/ago.d.ts': '/** Describes how long ago a date was. */\nexport default function ago(date: Date): string;\n',
};

const LODASH: Files = {
  'node_modules/lodash/package.json': JSON.stringify({ name: 'lodash', version: '4.0.0', main: 'lodash.js' }),
  'node_modules/@types/lodash/package.json': JSON.stringify({ name: '@types/lodash', version: '4.1.0', types: 'index.d.ts' }),
  'node_modules/@types/lodash/index.d.ts':
    'export = _;\nexport as namespace _;\ndeclare const _: _.Static;\ndeclare namespace _ {\n  interface Static {\n    /**\n     * Splits an array into groups of the given size.\n     *\n     * @param array The array.\n     */\n    chunk<T>(array: T[], size?: number): T[][];\n    chunk(array: null): never[];\n    VERSION: string;\n  }\n}\n',
};

function repo(files: Files, allowlistDeps: string[]): { root: string; config: Config } {
  const { root, config } = sampleRepo();
  const all: Files = {
    'packages/utils/package.json': JSON.stringify({ name: '@sample/utils', dependencies: { dates: '1', lodash: '4' } }),
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return { root, config: { ...config, allowlistDeps } };
}

const dependencyUnits = (config: Config): Unit[] => {
  const store = openIndex(config);
  try {
    return store.allUnits().filter((u) => u.origin === 'dependency');
  } finally {
    store.close();
  }
};
const get = (config: Config, id: string): Unit => {
  const unit = dependencyUnits(config).find((u) => u.id === id);
  if (!unit) throw new Error(`${id} not indexed`);
  return unit;
};

describe('allowlisted dependencies', () => {
  it('indexes callable exports of an ES module, following re-exports', async () => {
    const { config } = repo(DATES, ['dates']);
    const report = await buildIndex(config);
    expect(report.errors.map((e) => e.file)).toEqual(['apps/web/src/broken.ts']);
    expect(dependencyUnits(config).map((u) => u.id).sort()).toEqual(['dates#addDays', 'dates#ago', 'dates#plusDays']);
    const add = get(config, 'dates#addDays');
    expect(add.summary).toBe('Add the specified number of days to a date.');
    expect(add.typeFingerprint).toBe('(Date, number) -> Date');
    expect(add.file).toBe('node_modules/dates/add.d.ts');
    expect(add.startLine).toBe(8);
    expect(add.pkg).toBe('dates');
    expect(get(config, 'dates#plusDays').deprecated).toBe(true);
  });

  it('reads `export =` from @types, using the first overload', async () => {
    const { config } = repo(LODASH, ['lodash']);
    await buildIndex(config);
    expect(dependencyUnits(config).map((u) => u.id)).toEqual(['lodash#chunk']);
    const chunk = get(config, 'lodash#chunk');
    expect(chunk.summary).toBe('Splits an array into groups of the given size.');
    expect(chunk.typeFingerprint).toBe('(T[], ?number) -> T[][]');
    expect(chunk.signature).toBe('chunk<T>(array: T[], size?: number): T[][]');
  });

  it('includes an `export =` function itself as the default import', async () => {
    const { config } = repo(
      {
        'node_modules/glob/package.json': JSON.stringify({ name: 'glob', version: '1.0.0', types: 'index.d.ts' }),
        'node_modules/glob/index.d.ts':
          '/** Finds files that match a pattern. */\ndeclare function glob(pattern: string): string[];\ndeclare namespace glob {\n  function sync(pattern: string): string[];\n}\nexport = glob;\n',
      },
      ['glob'],
    );
    await buildIndex(config);
    expect(dependencyUnits(config).map((u) => u.id).sort()).toEqual(['glob#default', 'glob#sync']);
    expect(get(config, 'glob#default')).toMatchObject({ name: 'glob', summary: 'Finds files that match a pattern.' });
  });

  it('follows re-exports between packages in a pnpm layout', async () => {
    const { root, config } = repo(
      {
        'node_modules/.pnpm/q@1/node_modules/q/package.json': JSON.stringify({ name: 'q', version: '1.0.0', types: 'index.d.ts' }),
        'node_modules/.pnpm/q@1/node_modules/q/index.d.ts': 'export * from "core";\nexport declare function useQ(key: import("core").Key): string;\n',
        'node_modules/.pnpm/q@1/node_modules/core/package.json': JSON.stringify({ name: 'core', version: '1.0.0', types: 'index.d.ts' }),
        'node_modules/.pnpm/q@1/node_modules/core/index.d.ts': 'export interface Key { n: number }\nexport declare function hashKey(k: Key): string;\n',
      },
      ['q'],
    );
    symlinkSync(path.join(root, 'node_modules/.pnpm/q@1/node_modules/q'), path.join(root, 'node_modules/q'));
    await buildIndex(config);
    expect(dependencyUnits(config).map((u) => u.id).sort()).toEqual(['q#hashKey', 'q#useQ']);
    expect(get(config, 'q#useQ').typeFingerprint).toBe('({number}) -> string');
  });

  it('finds declarations beside the entry file that exports names', async () => {
    const { config } = repo(
      {
        'node_modules/v/package.json': JSON.stringify({ name: 'v', version: '1.0.0', exports: { '.': './dist/node/index.js' } }),
        'node_modules/v/dist/node/index.d.ts': 'export declare function build(): void;\n',
      },
      ['v'],
    );
    await buildIndex(config);
    expect(dependencyUnits(config).map((u) => u.id)).toEqual(['v#build']);
  });

  it('is offered only to packages that declare it', async () => {
    const { config } = repo(DATES, ['dates']);
    await buildIndex(config);
    const s = await createSearcher({ ...config, floorScore: 0 });
    try {
      const intent = 'add the specified number of days to a date';
      const [top] = await s.findReusable({ intent, file: 'packages/utils/src/new.ts' });
      expect(top).toMatchObject({ id: 'dates#addDays', importPath: 'dates', importName: 'addDays', verdict: 'reuse' });
      const elsewhere = await s.findReusable({ intent, file: 'packages/ui/src/new.ts', k: 10 });
      expect(elsewhere.filter((c) => c.id.startsWith('dates#'))).toEqual([]);
    } finally {
      s.close();
    }
  });

  it('costs nothing while the installed version stays the same', async () => {
    const { root, config } = repo(DATES, ['dates']);
    await buildIndex(config);
    const again = await buildIndex(config);
    expect(again.unitsWritten).toBe(0);
    expect(again.filesRemoved).toBe(0);
    expect(dependencyUnits(config)).toHaveLength(3);

    writeFileSync(path.join(root, 'node_modules/dates/package.json'), (DATES['node_modules/dates/package.json'] ?? '').replace('1.0.0', '1.1.0'));
    expect((await buildIndex(config)).unitsWritten).toBe(3);
  });

  it('survives a build of given paths only', async () => {
    const { config } = repo(DATES, ['dates']);
    await buildIndex(config);
    await buildIndex(config, { paths: ['packages/utils/src/time.ts'] });
    expect(dependencyUnits(config)).toHaveLength(3);
  });

  it('drops a dependency that leaves the allowlist', async () => {
    const { config } = repo(DATES, ['dates']);
    await buildIndex(config);
    const none = { ...config, allowlistDeps: [] };
    await buildIndex(none);
    expect(dependencyUnits(none)).toEqual([]);
  });

  it('reports a missing dependency and one without types, and goes on', async () => {
    const { root, config } = repo({ 'node_modules/untyped/package.json': '{"name":"untyped","version":"1.0.0"}' }, ['ghost', 'untyped']);
    const report = await buildIndex(config);
    expect(report.errors).toContainEqual({ file: 'dep:ghost', message: 'not installed' });
    expect(report.errors).toContainEqual({ file: 'dep:untyped', message: 'has no type declarations' });
    expect(report.unitsWritten).toBeGreaterThan(0);
    rmSync(path.join(root, 'node_modules'), { recursive: true });
    const cleared = await buildIndex({ ...config, allowlistDeps: [] });
    expect(cleared.errors.map((e) => e.file)).toEqual(['apps/web/src/broken.ts']);
  });

  it('does not ask for summaries of dependency code', async () => {
    const { config } = repo(DATES, ['dates']);
    await buildIndex(config);
    expect(pendingSummaries(config).units.filter((u) => u.id.startsWith('dates#'))).toEqual([]);
  });
});
