import type { Unit } from '../../src/types.js';

export function makeUnit(overrides: Partial<Unit> & Pick<Unit, 'id' | 'name' | 'file'>): Unit {
  return {
    kind: 'function',
    startLine: 1,
    endLine: 3,
    exported: true,
    pkg: '@sample/utils',
    signature: `function ${overrides.name}()`,
    typeFingerprint: '() -> void',
    summary: '',
    summarySource: 'none',
    deprecated: false,
    replacement: null,
    code: `function ${overrides.name}() {}`,
    bodyHash: 'h',
    fragment: null,
    origin: 'source',
    reactShape: null,
    ...overrides,
  };
}

export function vec(...values: number[]): Float32Array {
  return Float32Array.from(values);
}
