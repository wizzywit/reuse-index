import { tokens } from '../text.js';
import type { Embedder } from './embedder.js';
import { l2normalize } from './vector.js';

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/**
 * Lexical stand-in for a real model: hashes tokens and token bigrams into buckets.
 * Used by tests and CI, where downloading a model is not possible. Not meant for real use.
 */
export class HashEmbedder implements Embedder {
  constructor(readonly dims: number) {}

  private embed(text: string): Float32Array {
    const v = new Float32Array(this.dims);
    const words = tokens(text);
    const grams = [...words, ...words.slice(1).map((w, i) => `${words[i] ?? ''} ${w}`)];
    for (const g of grams) {
      const h = fnv1a(g);
      const bucket = h % this.dims;
      v[bucket] = (v[bucket] ?? 0) + (h & 0x80000000 ? -1 : 1);
    }
    return l2normalize(v);
  }

  embedDocuments(texts: readonly string[]): Promise<Float32Array[]> {
    return Promise.resolve(texts.map((t) => this.embed(t)));
  }

  embedQuery(text: string): Promise<Float32Array> {
    return Promise.resolve(this.embed(text));
  }
}
