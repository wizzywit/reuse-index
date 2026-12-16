import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { z } from 'zod';
import { splitIdentifiers, tokens } from '../text.js';
import type { Unit } from '../types.js';

export const DB_FILE = 'index.db';

export interface VectorHit {
  id: string;
  /** Cosine similarity, 1 = same direction. */
  similarity: number;
}

export interface KeywordHit {
  id: string;
  /** BM25 relevance normalized so the best hit is 1. */
  score: number;
}

export interface StoreStats {
  units: number;
  files: number;
  builtAt: string | null;
  dims: number;
}

export interface Store {
  upsert(unit: Unit, embedding: Float32Array): void;
  deleteFile(file: string): void;
  fileHashes(): Map<string, string>;
  setFileHash(file: string, hash: string): void;
  get(id: string): Unit | undefined;
  unitsOfFile(file: string): Unit[];
  /** Type fingerprints of every non-deprecated unit that has one. */
  fingerprints(): { id: string; typeFingerprint: string }[];
  /** Cosine similarity between the query and each stored id; unknown ids are absent. */
  similarities(query: Float32Array, ids: readonly string[]): Map<string, number>;
  vectorSearch(query: Float32Array, limit: number): VectorHit[];
  keywordSearch(text: string, limit: number): KeywordHit[];
  stats(): StoreStats;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  transaction(fn: () => void): void;
  close(): void;
}

const unitSchema = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(['function', 'component', 'hook', 'type', 'class', 'method']),
  file: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  exported: z.boolean(),
  pkg: z.string(),
  importPath: z.string(),
  signature: z.string(),
  typeFingerprint: z.string(),
  summary: z.string(),
  summarySource: z.enum(['jsdoc', 'none']),
  deprecated: z.boolean(),
  replacement: z.string().nullable(),
  code: z.string(),
  bodyHash: z.string(),
}) satisfies z.ZodType<Unit>;

/** Every token quoted, prefix-matched and OR-ed, so user text can never be read as FTS5 syntax. */
function ftsQuery(text: string): string | null {
  const words = tokens(text);
  if (words.length === 0) return null;
  return [...new Set(words)].map((t) => `"${t}"*`).join(' OR ');
}

function toBlob(v: Float32Array): Buffer {
  return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
}

export class StoreDimsMismatchError extends Error {
  constructor(
    readonly storedDims: number,
    readonly configDims: number,
  ) {
    super(`index was built with ${storedDims} dims but the config says ${configDims}: run reuse-index build`);
    this.name = 'StoreDimsMismatchError';
  }
}

export interface OpenOptions {
  /** `write` (default) recreates the index on a dims change; `read` throws instead and changes nothing. */
  mode?: 'read' | 'write';
}

export function storeExists(indexDir: string): boolean {
  return existsSync(path.join(indexDir, DB_FILE));
}

function removeDb(file: string): void {
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
}

function connect(file: string): Database.Database {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  sqliteVec.load(db);
  return db;
}

function storedDims(db: Database.Database): number | null {
  const hasMeta = db.prepare<[], { n: number }>("select count(*) n from sqlite_master where name = 'meta'").get();
  if (!hasMeta || hasMeta.n === 0) return null;
  const row = db.prepare<[], { value: string }>("select value from meta where key = 'dims'").get();
  return row ? Number(row.value) : null;
}

function createSchema(db: Database.Database, dims: number): void {
  db.exec(`
    create table if not exists meta (key text primary key, value text not null);
    create table if not exists files (file text primary key, hash text not null);
    create table if not exists units (id text primary key, file text not null, json text not null);
    create index if not exists units_file on units(file);
    create virtual table if not exists units_fts using fts5(
      id unindexed, name, summary, signature, idents, tokenize = 'porter unicode61'
    );
    create virtual table if not exists units_vec using vec0(
      id text primary key, embedding float[${dims}] distance_metric=cosine
    );
  `);
  db.prepare("insert or replace into meta(key, value) values ('dims', ?)").run(String(dims));
}

export function openStore(indexDir: string, dims: number, options: OpenOptions = {}): Store {
  if (!Number.isInteger(dims) || dims <= 0) throw new Error(`dims must be a positive integer, got ${dims}`);
  mkdirSync(indexDir, { recursive: true });
  const file = path.join(indexDir, DB_FILE);

  let db = connect(file);
  const existing = storedDims(db);
  if (existing !== null && existing !== dims) {
    db.close();
    if (options.mode === 'read') throw new StoreDimsMismatchError(existing, dims);
    removeDb(file);
    db = connect(file);
  }
  createSchema(db, dims);

  const q = {
    insertUnit: db.prepare<[string, string, string]>('insert or replace into units(id, file, json) values (?, ?, ?)'),
    deleteUnitFts: db.prepare<[string]>('delete from units_fts where id = ?'),
    insertFts: db.prepare<[string, string, string, string, string]>(
      'insert into units_fts(id, name, summary, signature, idents) values (?, ?, ?, ?, ?)',
    ),
    deleteVec: db.prepare<[string]>('delete from units_vec where id = ?'),
    insertVec: db.prepare<[string, Buffer]>('insert into units_vec(id, embedding) values (?, ?)'),
    idsOfFile: db.prepare<[string], { id: string }>('select id from units where file = ?'),
    jsonOfFile: db.prepare<[string], { json: string }>('select json from units where file = ? order by id'),
    deleteUnitsOfFile: db.prepare<[string]>('delete from units where file = ?'),
    deleteFileHash: db.prepare<[string]>('delete from files where file = ?'),
    fileHashes: db.prepare<[], { file: string; hash: string }>('select file, hash from files'),
    setFileHash: db.prepare<[string, string]>('insert or replace into files(file, hash) values (?, ?)'),
    get: db.prepare<[string], { json: string }>('select json from units where id = ?'),
    knn: db.prepare<[Buffer, number], { id: string; distance: number }>(
      'select id, distance from units_vec where embedding match ? and k = ? order by distance',
    ),
    fts: db.prepare<[string, number], { id: string; rank: number }>(
      'select id, bm25(units_fts) as rank from units_fts where units_fts match ? order by rank limit ?',
    ),
    allJson: db.prepare<[], { json: string }>('select json from units'),
    distanceTo: db.prepare<[Buffer, string], { distance: number }>(
      'select vec_distance_cosine(embedding, ?) as distance from units_vec where id = ?',
    ),
    countUnits: db.prepare<[], { n: number }>('select count(*) n from units'),
    countFiles: db.prepare<[], { n: number }>('select count(*) n from files'),
    getMeta: db.prepare<[string], { value: string }>('select value from meta where key = ?'),
    setMeta: db.prepare<[string, string]>('insert or replace into meta(key, value) values (?, ?)'),
  };

  const parseUnit = (json: string): Unit => unitSchema.parse(JSON.parse(json));

  const removeIds = (ids: readonly string[]): void => {
    for (const id of ids) {
      q.deleteUnitFts.run(id);
      q.deleteVec.run(id);
    }
  };

  return {
    upsert(unit, embedding) {
      if (embedding.length !== dims) throw new Error(`embedding has ${embedding.length} dims, store expects ${dims}`);
      db.transaction(() => {
        removeIds([unit.id]);
        q.insertUnit.run(unit.id, unit.file, JSON.stringify(unit));
        q.insertFts.run(unit.id, unit.name, unit.summary, unit.signature, splitIdentifiers(`${unit.name} ${unit.file}`));
        q.insertVec.run(unit.id, toBlob(embedding));
      })();
    },
    deleteFile(file) {
      db.transaction(() => {
        removeIds(q.idsOfFile.all(file).map((r) => r.id));
        q.deleteUnitsOfFile.run(file);
        q.deleteFileHash.run(file);
      })();
    },
    fileHashes() {
      return new Map(q.fileHashes.all().map((r) => [r.file, r.hash]));
    },
    setFileHash(file, hash) {
      q.setFileHash.run(file, hash);
    },
    get(id) {
      const row = q.get.get(id);
      return row ? parseUnit(row.json) : undefined;
    },
    unitsOfFile(file) {
      return q.jsonOfFile.all(file).map((r) => parseUnit(r.json));
    },
    fingerprints() {
      return q.allJson
        .all()
        .map((r) => parseUnit(r.json))
        .filter((u) => !u.deprecated && u.typeFingerprint !== '')
        .map((u) => ({ id: u.id, typeFingerprint: u.typeFingerprint }));
    },
    similarities(query, ids) {
      if (query.length !== dims) throw new Error(`query has ${query.length} dims, store expects ${dims}`);
      const blob = toBlob(query);
      const result = new Map<string, number>();
      for (const id of ids) {
        const row = q.distanceTo.get(blob, id);
        if (row) result.set(id, 1 - row.distance);
      }
      return result;
    },
    vectorSearch(query, limit) {
      if (query.length !== dims) throw new Error(`query has ${query.length} dims, store expects ${dims}`);
      return q.knn.all(toBlob(query), limit).map((r) => ({ id: r.id, similarity: 1 - r.distance }));
    },
    keywordSearch(text, limit) {
      const match = ftsQuery(text);
      if (match === null) return [];
      const rows = q.fts.all(match, limit);
      const best = rows.reduce((m, r) => Math.max(m, -r.rank), 0);
      if (best <= 0) return rows.map((r) => ({ id: r.id, score: 0 }));
      return rows.map((r) => ({ id: r.id, score: -r.rank / best }));
    },
    stats() {
      return {
        units: q.countUnits.get()?.n ?? 0,
        files: q.countFiles.get()?.n ?? 0,
        builtAt: q.getMeta.get('builtAt')?.value ?? null,
        dims,
      };
    },
    getMeta(key) {
      return q.getMeta.get(key)?.value ?? null;
    },
    setMeta(key, value) {
      q.setMeta.run(key, value);
    },
    transaction(fn) {
      db.transaction(fn)();
    },
    close() {
      if (db.open) db.close();
    },
  };
}
