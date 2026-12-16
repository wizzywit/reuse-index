import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createEmbedder, cosine, documentText, truncateNormalize } from '../src/embed/embedder.js';
import { HashEmbedder } from '../src/embed/hash-embedder.js';
import { makeUnit } from './helpers/units.js';

const norm = (v: Float32Array): number => Math.sqrt(v.reduce((s, x) => s + x * x, 0));

describe('truncateNormalize', () => {
  it('keeps the first dims and re-normalizes', () => {
    expect(Array.from(truncateNormalize(Float32Array.from([3, 4, 12, 0]), 2))).toEqual([
      expect.closeTo(0.6, 6),
      expect.closeTo(0.8, 6),
    ]);
  });

  it('rejects a vector shorter than dims', () => {
    expect(() => truncateNormalize(Float32Array.from([1]), 2)).toThrow(/shorter/);
  });
});

describe('HashEmbedder', () => {
  const e = new HashEmbedder(64);

  it('is deterministic and normalized', async () => {
    const [a, b] = await e.embedDocuments(['format duration ms', 'format duration ms']);
    expect(a).toEqual(b);
    expect(a?.length).toBe(64);
    expect(a ? norm(a) : 0).toBeCloseTo(1, 5);
  });

  it('is lexical: shared tokens raise similarity', async () => {
    const q = await e.embedQuery('formatDuration ms');
    const [near, far] = await e.embedDocuments(['humanize duration ms', 'slugify string title']);
    if (!near || !far) throw new Error('missing vectors');
    expect(cosine(q, near)).toBeGreaterThan(cosine(q, far));
  });

  it('returns a zero-safe vector for empty text', async () => {
    const v = await e.embedQuery('');
    expect(v.length).toBe(64);
    expect(v.every((x) => Number.isFinite(x))).toBe(true);
  });
});

describe('documentText', () => {
  it('joins name, summary, signature and code, capping code at 2000 chars', () => {
    const u = makeUnit({ id: 'a#f', name: 'f', file: 'a', summary: 'Does f.', code: 'x'.repeat(5000) });
    const text = documentText(u);
    expect(text.startsWith('f\nDoes f.\nfunction f()\n')).toBe(true);
    expect(text.length).toBe('f\nDoes f.\nfunction f()\n'.length + 2000);
  });
});

describe('createEmbedder', () => {
  it('returns the hash embedder for model "hash"', async () => {
    const config = { ...loadConfig('/tmp'), model: 'hash', dims: 32 };
    const e = await createEmbedder(config);
    expect(e).toBeInstanceOf(HashEmbedder);
    expect(e.dims).toBe(32);
  });
});

describe.runIf(process.env.REUSE_INDEX_E2E === '1')('real model', () => {
  it('ranks the matching unit above an unrelated one', async () => {
    const e = await createEmbedder(loadConfig('/tmp'));
    expect(e.dims).toBe(256);
    const q = await e.embedQuery('format a duration in milliseconds as text');
    const humanize = makeUnit({ id: 't#h', name: 'humanizeMs', file: 't', summary: "Formats a millisecond duration as '2h 5m'.", signature: 'function humanizeMs(ms: number): string' });
    const slug = makeUnit({ id: 's#s', name: 'slugify', file: 's', summary: 'Turns a title into a lowercase, url-safe string.', signature: 'function slugify(input: string): string' });
    const [h, s] = await e.embedDocuments([documentText(humanize), documentText(slug)]);
    if (!h || !s) throw new Error('missing vectors');
    expect(cosine(q, h)).toBeGreaterThan(cosine(q, s));
    const [alone] = await e.embedDocuments([documentText(humanize)]);
    expect(alone).toEqual(h);
  }, 600_000);
});
