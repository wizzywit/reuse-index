import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { openStore, storeExists, StoreDimsMismatchError, StoreOutdatedError, type Store } from '../src/store/store.js';
import { makeUnit, vec } from './helpers/units.js';

const a = makeUnit({
  id: 'packages/utils/src/time.ts#humanizeMs',
  name: 'humanizeMs',
  file: 'packages/utils/src/time.ts',
  summary: 'Formats a millisecond duration as text.',
});
const b = makeUnit({ id: 'packages/utils/src/strings.ts#slugify', name: 'slugify', file: 'packages/utils/src/strings.ts', summary: 'Url-safe string from a title.' });
const c = makeUnit({ id: 'packages/utils/src/strings.ts#toSlug', name: 'toSlug', file: 'packages/utils/src/strings.ts', deprecated: true });

let open: Store[] = [];
const fresh = (dims = 4): { dir: string; store: Store } => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reuse-store-'));
  const store = openStore(dir, dims);
  open.push(store);
  return { dir, store };
};
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

const seed = (store: Store): void => {
  store.upsert(a, vec(1, 0, 0, 0));
  store.upsert(b, vec(0, 1, 0, 0));
  store.upsert(c, vec(0, 0, 1, 0));
};

describe('store', () => {
  it('round-trips a unit', () => {
    const { store } = fresh();
    seed(store);
    expect(store.get(a.id)).toEqual(a);
    expect(store.get('nope')).toBeUndefined();
  });

  it('orders vector search by cosine similarity', () => {
    const { store } = fresh();
    seed(store);
    const [top] = store.vectorSearch(vec(1, 0.1, 0, 0), 2);
    expect(top?.id).toBe(a.id);
    expect(top?.similarity).toBeGreaterThan(0.99);
  });

  it('ranks keyword matches with the best normalized to 1', () => {
    const { store } = fresh();
    seed(store);
    const [top] = store.keywordSearch('millisecond duration', 5);
    expect(top).toEqual({ id: a.id, score: 1 });
  });

  it('matches split identifiers in keyword search', () => {
    const { store } = fresh();
    seed(store);
    expect(store.keywordSearch('humanize', 5)[0]?.id).toBe(a.id);
  });

  it('treats punctuation in keyword queries as plain text', () => {
    const { store } = fresh();
    seed(store);
    expect(() => store.keywordSearch('a "quoted" (thing) OR -x*', 5)).not.toThrow();
  });

  it('deleteFile removes units from every table', () => {
    const { store } = fresh();
    seed(store);
    store.setFileHash(b.file, 'abc');
    store.deleteFile(b.file);
    expect(store.get(b.id)).toBeUndefined();
    expect(store.vectorSearch(vec(0, 1, 0, 0), 5).map((r) => r.id)).not.toContain(b.id);
    expect(store.keywordSearch('title', 5)).toEqual([]);
    expect(store.fileHashes().has(b.file)).toBe(false);
  });

  it('upsert replaces an existing unit', () => {
    const { store } = fresh();
    seed(store);
    store.upsert({ ...a, summary: 'changed' }, vec(0, 0, 0, 1));
    expect(store.get(a.id)?.summary).toBe('changed');
    expect(store.stats().units).toBe(3);
  });

  it('reports stats and existence', () => {
    const { dir, store } = fresh();
    seed(store);
    store.upsert({ ...a, summarySource: 'jsdoc' }, vec(1, 0, 0, 0));
    store.upsert({ ...b, summarySource: 'jsdoc' }, vec(0, 1, 0, 0));
    store.setFileHash(a.file, 'x');
    store.setFileHash(b.file, 'y');
    store.setMeta('builtAt', '2026-12-16T00:00:00Z');
    expect(store.stats()).toEqual({ units: 3, withoutSummary: 0, files: 2, builtAt: '2026-12-16T00:00:00Z', dims: 4 });
    expect(storeExists(dir)).toBe(true);
    expect(storeExists(path.join(dir, 'missing'))).toBe(false);
  });

  it('recreates store on dims change', () => {
    const { dir, store } = fresh(4);
    seed(store);
    store.close();
    open = [];
    const bigger = openStore(dir, 8);
    open.push(bigger);
    expect(bigger.stats().units).toBe(0);
    expect(bigger.stats().dims).toBe(8);
    expect(() => {
      bigger.upsert(a, new Float32Array(8).fill(0.5));
    }).not.toThrow();
  });

  it('lists fingerprints of non-deprecated units', () => {
    const { store } = fresh();
    store.upsert({ ...a, typeFingerprint: '(number) -> string' }, vec(1, 0, 0, 0));
    store.upsert(c, vec(0, 0, 1, 0));
    expect(store.fingerprints()).toEqual([{ id: a.id, typeFingerprint: '(number) -> string', reactShape: null }]);
  });

  it('computes similarity for given ids', () => {
    const { store } = fresh();
    seed(store);
    const sims = store.similarities(vec(1, 0, 0, 0), [a.id, b.id, 'missing']);
    expect(sims.get(a.id)).toBeCloseTo(1, 5);
    expect(sims.get(b.id)).toBeCloseTo(0, 5);
    expect(sims.has('missing')).toBe(false);
  });

  it('writes thousands of units in linear time', () => {
    const { store } = fresh();
    let next = 0;
    const write = (count: number): number => {
      const started = performance.now();
      store.transaction(() => {
        for (const end = next + count; next < end; next++) {
          store.upsert({ ...a, id: `f${next}#x`, file: `f${next}`, summary: `Number ${next}` }, vec(1, 0, 0, 0));
        }
      });
      return performance.now() - started;
    };
    // The fastest of several runs, so a busy machine does not decide the result.
    const fastest = (): number => Math.min(...Array.from({ length: 5 }, () => write(100)));
    write(100);
    const early = fastest();
    write(12_000);
    expect(fastest()).toBeLessThan(early * 5);
    store.upsert({ ...a, id: 'f7#x', file: 'f7', summary: 'replaced' }, vec(1, 0, 0, 0));
    expect(store.keywordSearch('replaced', 5).map((h) => h.id)).toEqual(['f7#x']);
    store.deleteFile('f7');
    expect(store.keywordSearch('replaced', 5)).toEqual([]);
  });

  it('matches word prefixes in keyword search', () => {
    const { store } = fresh();
    seed(store);
    expect(store.keywordSearch('slug', 5).map((h) => h.id)).toContain(b.id);
  });

  it('opens for reading while another process is writing', () => {
    const { dir, store } = fresh(4);
    store.close();
    open = [];
    const writer = new Database(path.join(dir, 'index.db'));
    writer.exec('begin immediate');
    try {
      openStore(dir, 4, { mode: 'read' }).close();
    } finally {
      writer.exec('rollback');
      writer.close();
    }
  });

  it('refuses another build key in read mode', () => {
    const { dir, store } = fresh(4);
    store.close();
    open = [];
    openStore(dir, 4, { buildKey: 'model-a' }).close();
    expect(() => openStore(dir, 4, { mode: 'read', buildKey: 'model-b' })).toThrow(StoreOutdatedError);
    expect(() => openStore(dir, 4, { mode: 'read', buildKey: 'model-b' })).toThrow(/run npx reuse-index build/);
    openStore(dir, 4, { mode: 'read', buildKey: 'model-a' }).close();
  });

  it('treats an index without a build key as outdated', () => {
    const { dir, store } = fresh(4);
    seed(store);
    expect(() => openStore(dir, 4, { mode: 'read', buildKey: 'k' })).toThrow(StoreOutdatedError);
  });

  it('keeps generated summaries when the index is recreated', () => {
    const { dir, store } = fresh(4);
    seed(store);
    store.putSummary('hash1', 'Does a thing.');
    store.close();
    open = [];
    const next = openStore(dir, 8, { buildKey: 'other' });
    open.push(next);
    expect(next.stats().units).toBe(0);
    expect(next.getSummary('hash1')).toBe('Does a thing.');
    expect(next.getSummary('nope')).toBeUndefined();
  });

  it('returns stored vectors and deletes units by owner', () => {
    const { store } = fresh();
    store.upsert(a, vec(1, 0, 0, 0), 'dep:x');
    expect(Array.from(store.vectorOf(a.id) ?? [])).toEqual([1, 0, 0, 0]);
    expect(store.vectorOf('nope')).toBeUndefined();
    store.deleteFile(a.file);
    expect(store.get(a.id)).toBeDefined();
    store.deleteFile('dep:x');
    expect(store.get(a.id)).toBeUndefined();
  });

  it('refuses a dims mismatch in read mode and leaves the index intact', () => {
    const { dir, store } = fresh(4);
    seed(store);
    store.close();
    open = [];
    expect(() => openStore(dir, 8, { mode: 'read' })).toThrow(StoreDimsMismatchError);
    expect(() => openStore(dir, 8, { mode: 'read' })).toThrow(/built with 4 dims.*8/);
    const again = openStore(dir, 4);
    open.push(again);
    expect(again.stats().units).toBe(3);
  });
});
