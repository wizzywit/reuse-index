import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writePackage } from '../scripts/package.js';

describe('the published package', () => {
  const pack = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'reuse-pack-'));
    const put = (rel: string, value: unknown): void => {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), typeof value === 'string' ? value : JSON.stringify(value));
    };
    const dependencies = { zod: '^4' };
    put('package.json', { name: 'x', private: true, files: ['dist', 'README.md'], scripts: { test: 'x' }, dependencies, devDependencies: { eslint: '^10' } });
    put('package-lock.json', {
      lockfileVersion: 3,
      packages: {
        '': { name: 'x', dependencies, devDependencies: { eslint: '^10' } },
        'node_modules/zod': { version: '4.0.0' },
        'node_modules/eslint': { version: '10.0.0', dev: true },
        'node_modules/shared': { version: '1.0.0', devOptional: true },
      },
    });
    put('README.md', 'read me');
    put('dist/bin.js', 'run');
    put('dist/bin.js.map', '{}');
    put('dist/bin.d.ts', 'export {}');
    const out = path.join(dir, 'package');
    put('package/stale.txt', 'from an earlier build');
    writePackage(dir, out);
    return { out, json: (rel: string): unknown => JSON.parse(readFileSync(path.join(out, rel), 'utf8')) };
  };

  it('lists the same dependencies in both files, without development packages', () => {
    const { json } = pack();
    expect(json('package.json')).toEqual({ name: 'x', dependencies: { zod: '^4' } });
    expect(json('npm-shrinkwrap.json')).toEqual({
      lockfileVersion: 3,
      packages: {
        '': { name: 'x', dependencies: { zod: '^4' } },
        'node_modules/zod': { version: '4.0.0' },
        'node_modules/shared': { version: '1.0.0', devOptional: true },
      },
    });
  });

  it('holds the listed files, without source maps, types or leftovers', () => {
    const { out } = pack();
    const has = (rel: string): boolean => existsSync(path.join(out, rel));
    expect(['README.md', 'dist/bin.js'].every(has)).toBe(true);
    expect(['dist/bin.js.map', 'dist/bin.d.ts', 'stale.txt'].some(has)).toBe(false);
  });
});
