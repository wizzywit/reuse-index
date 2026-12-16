import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findRoot } from '../src/root.js';

const tree = (...files: string[]): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'reuse-root-'));
  for (const f of files) {
    mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    writeFileSync(path.join(root, f), '{}');
  }
  return root;
};

describe('findRoot', () => {
  it('prefers the folder with the config file', () => {
    const root = tree('.git/HEAD', 'package.json', 'app/reuse-index.config.json', 'app/src/a.ts');
    expect(findRoot(path.join(root, 'app/src'))).toBe(path.join(root, 'app'));
  });

  it('uses the git root of a JavaScript project, from any package in it', () => {
    const root = tree('.git/HEAD', 'packages/ui/package.json', 'packages/ui/src/a.ts');
    expect(findRoot(path.join(root, 'packages/ui/src'))).toBe(root);
  });

  it('finds nothing outside a JavaScript project', () => {
    expect(findRoot(tree('.git/HEAD', 'main.py'))).toBeUndefined();
    expect(findRoot(tree('notes.txt'))).toBeUndefined();
  });
});
