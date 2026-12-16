import { describe, expect, it } from 'vitest';
import { loadWorkspace } from '../src/scope/workspace.js';
import { FIXTURE } from './helpers/project.js';

describe('loadWorkspace', () => {
  const ws = loadWorkspace(FIXTURE);

  it('finds the deepest owning package', () => {
    expect(ws.packageOf('packages/ui/src/Avatar.tsx').name).toBe('@sample/ui');
    expect(ws.packageOf('packages/ui/src/Avatar.tsx').dir).toBe('packages/ui');
    expect(ws.packageOf('tsconfig.json').name).toBe('sample');
  });

  it('allows imports from the same package and declared dependencies only', () => {
    const from = 'apps/web/src/pages/Report.tsx';
    expect(ws.canImport(from, '@sample/ui')).toBe(true);
    expect(ws.canImport(from, '@sample/web')).toBe(true);
    expect(ws.canImport(from, '@sample/utils')).toBe(false);
  });

  it('ignores package.json files under excluded paths', () => {
    const limited = loadWorkspace(FIXTURE, ['packages/ui/**']);
    expect(limited.packages.map((p) => p.name)).not.toContain('@sample/ui');
    expect(limited.packageOf('packages/ui/src/Avatar.tsx').name).toBe('sample');
  });
});
