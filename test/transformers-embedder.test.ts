import { describe, expect, it } from 'vitest';
import { TransformersEmbedder, type ExtractorLike } from '../src/embed/transformers-embedder.js';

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
  return Object.assign(fn, { tokenizer: { padding_side: 'right' }, calls });
}

describe('TransformersEmbedder', () => {
  it('pads on the left so last-token pooling never lands on padding', () => {
    const extractor = fakeExtractor(8);
    new TransformersEmbedder(extractor, 4);
    expect(extractor.tokenizer.padding_side).toBe('left');
  });

  it('splits batch output into one truncated, normalized vector per text', async () => {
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
