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

  it('builds import paths from package name and path within the package', () => {
    expect(ws.importPathOf('packages/utils/src/time.ts')).toBe('@sample/utils/src/time');
  });

  it('uses the repo-relative path for the root package', () => {
    expect(ws.importPathOf('src/a.ts')).toBe('src/a');
  });
});
