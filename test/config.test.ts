import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const tmp = () => mkdtempSync(path.join(tmpdir(), 'reuse-config-'));

describe('loadConfig', () => {
  it('defaults', () => {
    const root = tmp();
    const c = loadConfig(root);
    expect(c.root).toBe(root);
    expect(c.dims).toBe(256);
    expect(c.floorScore).toBe(0.6);
    expect(c.gateScore).toBe(0.85);
    expect(c.maxCandidates).toBe(3);
    expect(c.weights).toEqual({ semantic: 0.6, fingerprint: 0.25, keyword: 0.15 });
    expect(c.model).toBe('onnx-community/Qwen3-Embedding-0.6B-ONNX');
    expect(c.indexDir).toBe(path.join(root, '.reuse-index'));
    expect(c.exclude).toContain('**/node_modules/**');
    expect(c.exclude).toContain('**/*.test.*');
  });

  it('file overrides', () => {
    const root = tmp();
    writeFileSync(path.join(root, 'reuse-index.config.json'), JSON.stringify({ dims: 128, floorScore: 0.5 }));
    const c = loadConfig(root);
    expect(c.dims).toBe(128);
    expect(c.floorScore).toBe(0.5);
    expect(c.gateScore).toBe(0.85);
  });
});
