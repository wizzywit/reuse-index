import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createImportResolver } from '../src/scope/imports.js';
import { loadWorkspace } from '../src/scope/workspace.js';
import { makeUnit } from './helpers/units.js';

function repo(files: Record<string, string | object>) {
  const root = mkdtempSync(path.join(tmpdir(), 'reuse-imports-'));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  }
  const workspace = loadWorkspace(root);
  const resolver = createImportResolver(root, workspace);
  return (id: string, from?: string) => {
    const [file = '', name = ''] = id.split('#');
    const unit = makeUnit({ id, name, file, pkg: workspace.packageOf(file).name });
    return resolver.resolve(unit, from);
  };
}

const APP = 'apps/web/src/page.ts';
const base = { 'package.json': { name: 'mono' }, 'apps/web/package.json': { name: 'web' } };

describe('createImportResolver', () => {
  it('uses a relative path inside the same package', () => {
    const resolve = repo({ ...base, 'src/a.ts': 'export const a = 1;', 'src/lib/index.ts': 'export const b = 1;' });
    expect(resolve('src/a.ts#a', 'src/b/c.ts')).toEqual({ importPath: '../a', importName: 'a', reachable: true });
    expect(resolve('src/lib/index.ts#b', 'src/a.ts').importPath).toBe('./lib');
  });

  it('gives a specifier relative to the repo root when no file is known', () => {
    const resolve = repo({ ...base, 'src/a.ts': 'export const a = 1;' });
    expect(resolve('src/a.ts#a').importPath).toBe('./src/a');
  });

  it('adds the .js extension to relative paths under NodeNext', () => {
    const resolve = repo({
      ...base,
      'tsconfig.base.json': { compilerOptions: { module: 'NodeNext' } },
      'tsconfig.json': { extends: './tsconfig.base.json' },
      'src/a.ts': 'export const a = 1;',
      'src/lib/index.ts': 'export const b = 1;',
    });
    expect(resolve('src/a.ts#a', 'src/b.ts').importPath).toBe('./a.js');
    expect(resolve('src/lib/index.ts#b', 'src/b.ts').importPath).toBe('./lib/index.js');
  });

  it('imports through the barrel of another package, following renames', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u', main: 'dist/index.js' },
      'packages/u/src/index.ts':
        "export * from './time.js';\nexport { slug as slugify } from './strings';\nimport Box from './Box';\nexport { Box };\n",
      'packages/u/src/time.ts': 'export function ago() {}',
      'packages/u/src/strings.ts': 'export function slug() {}\nexport function hidden() {}',
      'packages/u/src/Box.tsx': 'function Box() { return null }\nexport default Box;',
    });
    expect(resolve('packages/u/src/time.ts#ago', APP)).toEqual({ importPath: '@m/u', importName: 'ago', reachable: true });
    expect(resolve('packages/u/src/strings.ts#slug', APP).importName).toBe('slugify');
    expect(resolve('packages/u/src/Box.tsx#Box', APP)).toEqual({ importPath: '@m/u', importName: 'Box', reachable: true });
  });

  it('falls back to the deep path when the package has no exports field', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u' },
      'packages/u/src/Box.tsx': 'export default function Box() { return null }',
    });
    expect(resolve('packages/u/src/Box.tsx#Box', APP)).toEqual({
      importPath: '@m/u/src/Box',
      importName: 'default',
      reachable: true,
    });
  });

  it('follows exports subpaths, conditions and patterns', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': {
        name: '@m/u',
        exports: {
          '.': { types: './dist/index.d.ts', import: './dist/index.js' },
          './dates': './src/dates.ts',
          './ui/*': './src/ui/*.tsx',
          './ui/internal/*': null,
        },
      },
      'packages/u/src/index.ts': "export { a } from './a';",
      'packages/u/src/a.ts': 'export const a = () => 1;',
      'packages/u/src/dates.ts': 'export const d = () => 1;',
      'packages/u/src/ui/Card.tsx': 'export const Card = () => null;',
      'packages/u/src/ui/internal/X.tsx': 'export const X = () => null;',
      'packages/u/src/secret.ts': 'export const s = () => 1;',
    });
    expect(resolve('packages/u/src/a.ts#a', APP).importPath).toBe('@m/u');
    expect(resolve('packages/u/src/dates.ts#d', APP).importPath).toBe('@m/u/dates');
    expect(resolve('packages/u/src/ui/Card.tsx#Card', APP).importPath).toBe('@m/u/ui/Card');
    expect(resolve('packages/u/src/ui/internal/X.tsx#X', APP).reachable).toBe(false);
    expect(resolve('packages/u/src/secret.ts#s', APP)).toEqual({ importPath: '@m/u', importName: null, reachable: false });
  });

  it.each([
    ['an object', 'function a() {}\nmodule.exports = { a };', 'a'],
    ['an object with a new name', 'function a() {}\nmodule.exports = { b: a };', 'b'],
    ['a property', 'function a() {}\nexports.a = a;', 'a'],
    ['a module.exports property', 'function a() {}\nmodule.exports.a = a;', 'a'],
    ['the module itself', 'function a() {}\nmodule.exports = a;', 'default'],
  ])('reads CommonJS exports: %s', (_name, code, importName) => {
    const resolve = repo({ ...base, 'packages/u/package.json': { name: '@m/u', main: './index.js' }, 'packages/u/index.js': code });
    expect(resolve('packages/u/index.js#a', APP)).toEqual({ importPath: '@m/u', importName, reachable: true });
  });

  it('follows tsconfig path aliases in a barrel', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u', exports: './src/index.ts' },
      'packages/u/tsconfig.json': { compilerOptions: { module: 'ESNext', moduleResolution: 'Bundler', paths: { '~/*': ['./src/*'] } } },
      'packages/u/src/index.ts': 'export * from "~/date";',
      'packages/u/src/date.ts': 'export const d = () => 1;',
    });
    expect(resolve('packages/u/src/date.ts#d', APP)).toEqual({ importPath: '@m/u', importName: 'd', reachable: true });
  });

  it('gives the benefit of the doubt when a barrel cannot be followed', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u', exports: './src/index.ts' },
      'packages/u/src/index.ts': 'export * from "virtual:everything";',
      'packages/u/src/date.ts': 'export const d = () => 1;',
    });
    expect(resolve('packages/u/src/date.ts#d', APP)).toEqual({ importPath: '@m/u', importName: 'd', reachable: true });
  });

  it('keeps the file extension when the exports pattern has none', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u', exports: { './*': './*' } },
      'packages/u/src/button.ts': 'export const b = () => 1;',
      'packages/v/package.json': { name: '@m/v', exports: { './*': './dist/*' } },
      'packages/v/src/button.ts': 'export const b = () => 1;',
    });
    expect(resolve('packages/u/src/button.ts#b', APP).importPath).toBe('@m/u/src/button.ts');
    expect(resolve('packages/v/src/button.ts#b', APP).importPath).toBe('@m/v/button.js');
  });

  it('resolves thousands of units of a package with many subpaths quickly', () => {
    const files: Record<string, string | object> = { ...base };
    const exports: Record<string, string> = {};
    for (let i = 0; i < 200; i++) {
      files[`packages/u/src/m${i}.ts`] = `export const f${i} = () => ${i};`;
      exports[`./m${i}`] = `./dist/m${i}.js`;
    }
    files['packages/u/package.json'] = { name: '@m/u', exports };
    const resolve = repo(files);
    const started = performance.now();
    for (let round = 0; round < 10; round++) {
      for (let i = 0; i < 200; i++) expect(resolve(`packages/u/src/m${i}.ts#f${i}`, APP).importPath).toBe(`@m/u/m${i}`);
    }
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('survives re-export cycles', () => {
    const resolve = repo({
      ...base,
      'packages/u/package.json': { name: '@m/u', main: './src/index.ts' },
      'packages/u/src/index.ts': "export * from './b';\nexport const top = () => 1;",
      'packages/u/src/b.ts': "export * from './index';\nexport const b = () => 1;",
    });
    expect(resolve('packages/u/src/b.ts#b', APP).importPath).toBe('@m/u');
    expect(resolve('packages/u/src/index.ts#top', APP).importPath).toBe('@m/u');
  });

  it('imports a method through its class', () => {
    const resolve = repo({ ...base, 'src/s.ts': 'export class Store { add() {} }' });
    expect(resolve('src/s.ts#Store.add', 'src/a.ts')).toEqual({ importPath: './s', importName: 'Store', reachable: true });
  });
});
