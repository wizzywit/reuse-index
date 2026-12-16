import { buildKeyOf, type Config } from '../config.js';
import { openStore, storeExists, StoreMismatchError, type Store } from './store.js';

export class IndexMissingError extends Error {
  constructor(indexDir: string, reason?: string) {
    super(reason ?? `no index at ${indexDir}: run npx reuse-index build`);
    this.name = 'IndexMissingError';
  }
}

/** Opens an existing index that fits the config; never creates or resets one. */
export function openIndex(config: Config): Store {
  if (!storeExists(config.indexDir)) throw new IndexMissingError(config.indexDir);
  try {
    return openStore(config.indexDir, config.dims, { mode: 'read', buildKey: buildKeyOf(config) });
  } catch (err) {
    if (err instanceof StoreMismatchError) throw new IndexMissingError(config.indexDir, err.message);
    throw err;
  }
}
