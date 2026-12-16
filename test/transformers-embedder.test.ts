import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { downloadProgress, modelCacheDir, TransformersEmbedder, type ExtractorLike } from '../src/embed/transformers-embedder.js';

function fakeExtractor(width: number): ExtractorLike & { calls: string[][] } {
  const calls: string[][] = [];
  const fn = (texts: string[]) => {
    calls.push(texts);
    const data = new Float32Array(texts.length * width);
    texts.forEach((t, row) => {
      for (let i = 0; i < width; i++) data[row * width + i] = t.length + i;
    });
    return Promise.resolve({ dims: [texts.length, width], data });
  };
  return Object.assign(fn, { calls });
}

describe('TransformersEmbedder', () => {
  it('embeds one text at a time, because the quantized model mixes the texts of a batch', async () => {
    const extractor = fakeExtractor(8);
    await new TransformersEmbedder(extractor, 4).embedDocuments(['a', 'bb', 'ccc']);
    expect(extractor.calls).toEqual([['a'], ['bb'], ['ccc']]);
  });

  it('returns one truncated, normalized vector per text', async () => {
    const extractor = fakeExtractor(8);
    const e = new TransformersEmbedder(extractor, 4);
    const [a, b] = await e.embedDocuments(['x', 'yyy']);
    expect(a?.length).toBe(4);
    expect(b?.length).toBe(4);
    expect(a).not.toEqual(b);
    expect(Math.hypot(...(a ?? []))).toBeCloseTo(1, 5);
  });

  it('prefixes queries with the retrieval instruction and documents without it', async () => {
    const extractor = fakeExtractor(8);
    const e = new TransformersEmbedder(extractor, 4);
    await e.embedQuery('format a duration');
    await e.embedDocuments(['doc']);
    expect(extractor.calls[0]?.[0]).toMatch(/^Instruct: .*\nQuery: format a duration$/s);
    expect(extractor.calls[1]).toEqual(['doc']);
  });
});

describe('model files', () => {
  it('are kept outside node_modules, so reinstalling does not download them again', () => {
    expect(modelCacheDir({ XDG_CACHE_HOME: '/cache' }, 'linux', '/home/me')).toBe(path.normalize('/cache/reuse-index/models'));
    expect(modelCacheDir({}, 'linux', '/home/me')).toBe(path.normalize('/home/me/.cache/reuse-index/models'));
    expect(modelCacheDir({}, 'darwin', '/Users/me')).toBe(path.normalize('/Users/me/Library/Caches/reuse-index/models'));
    expect(modelCacheDir({ REUSE_INDEX_MODELS: '/models' }, 'darwin', '/Users/me')).toBe(path.resolve('/models'));
  });

  it('report a download in steps of 10%, and nothing when they are already there', () => {
    const lines: string[] = [];
    const report = downloadProgress((line) => lines.push(line));
    const total = 600_000_000;
    for (let loaded = 0; loaded <= total; loaded += total / 100) report({ status: 'progress_total', loaded, total });
    expect(lines).toHaveLength(11);
    expect(lines[0]).toBe('Downloading the embedding model, once per computer (600 MB): 0%');
    expect(lines.at(-1)).toContain('100%');

    const cached: string[] = [];
    const again = downloadProgress((line) => cached.push(line));
    again({ status: 'progress_total', loaded: total, total });
    again({ status: 'done' });
    expect(cached).toEqual([]);
  });
});
