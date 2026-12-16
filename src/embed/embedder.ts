import type { Config } from '../config.js';
import type { Unit } from '../types.js';
import { HashEmbedder } from './hash-embedder.js';

export { cosine, l2normalize, truncateNormalize } from './vector.js';

export interface Embedder {
  readonly dims: number;
  embedDocuments(texts: readonly string[]): Promise<Float32Array[]>;
  embedQuery(text: string): Promise<Float32Array>;
}

/** Model id that selects the lexical HashEmbedder (tests and CI only). */
export const HASH_MODEL = 'hash';
const CODE_LIMIT = 2000;

export function documentText(u: Unit): string {
  // A fragment's name is its line range, which changes whenever code above it does.
  if (u.fragment) return `${u.summary}\n${u.signature}\n${u.code.slice(0, CODE_LIMIT)}`;
  return `${u.name}\n${u.summary}\n${u.signature}\n${u.code.slice(0, CODE_LIMIT)}`;
}

/** `onProgress` gets a line of text now and then while the model is downloaded. */
export async function createEmbedder(config: Config, onProgress?: (line: string) => void): Promise<Embedder> {
  if (config.model === HASH_MODEL) return new HashEmbedder(config.dims);
  const { TransformersEmbedder } = await import('./transformers-embedder.js');
  return TransformersEmbedder.load(config.model, config.dims, onProgress);
}
