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
  /** Units a summary should still be written for; deprecated ones and dependencies do not count. */
  withoutSummary: number;
  files: number;
  builtAt: string | null;
  dims: number;
}

export interface Store {
  /** `owner` is the key `deleteFile` removes the unit by; the unit's own file unless given. */
  upsert(unit: Unit, embedding: Float32Array, owner?: string): void;
  deleteFile(file: string): void;
  fileHashes(): Map<string, string>;
  setFileHash(file: string, hash: string): void;
  get(id: string): Unit | undefined;
  unitsOfFile(file: string): Unit[];
  allUnits(): Unit[];
  vectorOf(id: string): Float32Array | undefined;
  /** Generated summary cached for a body hash. */
  getSummary(bodyHash: string): string | undefined;
  putSummary(bodyHash: string, summary: string): void;
  /** Type fingerprints and React shapes of every non-deprecated unit that has one. */
  fingerprints(): Pick<Unit, 'id' | 'typeFingerprint' | 'reactShape'>[];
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
  kind: z.enum(['function', 'component', 'hook', 'type', 'class', 'method', 'fragment']),
  file: z.string(),
  startLine: z.number(),
  endLine: z.number(),
  exported: z.boolean(),
  pkg: z.string(),
  signature: z.string(),
  typeFingerprint: z.string(),
  summary: z.string(),
  summarySource: z.enum(['jsdoc', 'generated', 'comment', 'none']),
  deprecated: z.boolean(),
  replacement: z.string().nullable(),
  code: z.string(),
  bodyHash: z.string(),
  fragment: z
    .object({
      parentId: z.string(),
      shape: z.enum(['statements', 'hooks', 'jsx', 'function']),
      freeVars: z.array(z.string()),
      writesOuter: z.boolean(),
      usesThis: z.boolean(),
    })
    .nullable(),
  origin: z.enum(['source', 'dependency']),
  reactShape: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('component'), props: z.array(z.string()), root: z.string().nullable(), renders: z.array(z.string()) }),
      z.object({ kind: z.literal('hook'), state: z.array(z.string()), effects: z.number(), returns: z.array(z.string()) }),
    ])
    .nullable(),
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

/** The index on disk does not fit the current config and has to be rebuilt. */
export class StoreMismatchError extends Error {}

/** Built by another version, model or fragment setting. */
export class StoreOutdatedError extends StoreMismatchError {
  constructor() {
    super('index was built by another version or with other settings: run npx reuse-index build');
    this.name = 'StoreOutdatedError';
  }
}

export class StoreDimsMismatchError extends StoreMismatchError {
  constructor(
    readonly storedDims: number,
    readonly configDims: number,
  ) {
    super(`index was built with ${storedDims} dims but the config says ${configDims}: run npx reuse-index build`);
    this.name = 'StoreDimsMismatchError';
  }
}

export interface OpenOptions {
  /** `write` (default) recreates an index that does not fit; `read` throws instead and changes nothing. */
  mode?: 'read' | 'write';
  /** Identifies how units are extracted and embedded; a stored index with another key does not fit. */
  buildKey?: string;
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

function hasTable(db: Database.Database, name: string): boolean {
  return db.prepare<[string], { name: string }>('select name from sqlite_master where name = ?').get(name) !== undefined;
}

function readMeta(db: Database.Database, key: string): string | null {
  if (!hasTable(db, 'meta')) return null;
  return db.prepare<[string], { value: string }>('select value from meta where key = ?').get(key)?.value ?? null;
}

/** Why the open index does not fit the config, or null when it does or is new. */
function mismatch(db: Database.Database, dims: number, buildKey: string | undefined): StoreMismatchError | null {
  const stored = readMeta(db, 'dims');
  if (stored === null) return null;
  if (Number(stored) !== dims) return new StoreDimsMismatchError(Number(stored), dims);
  return buildKey !== undefined && readMeta(db, 'buildKey') !== buildKey ? new StoreOutdatedError() : null;
}

interface SummaryRow {
  hash: string;
  summary: string;
}

function createSchema(db: Database.Database, dims: number): void {
  db.exec(`
    create table if not exists meta (key text primary key, value text not null);
    create table if not exists files (file text primary key, hash text not null);
    create table if not exists summaries (hash text primary key, summary text not null);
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
  const problem = mismatch(db, dims, options.buildKey);
  // Summaries cost model calls and depend only on the code, so they outlive the index they were made for.
  let summaries: SummaryRow[] = [];
  if (problem) {
    if (options.mode !== 'read' && hasTable(db, 'summaries')) {
      summaries = db.prepare<[], SummaryRow>('select hash, summary from summaries').all();
    }
    db.close();
    if (options.mode === 'read') throw problem;
    removeDb(file);
    db = connect(file);
  }
  // An index that fits already has its schema, and writing it again would wait for a running build.
  const isReady = options.mode === 'read' && readMeta(db, 'dims') !== null;
  if (!isReady) createSchema(db, dims);

  const q = {
    insertUnit: db.prepare<[string, string, string]>('insert or replace into units(id, file, json) values (?, ?, ?)'),
    // By rowid, which units_fts shares with units: its id column has no index.
    deleteUnitFts: db.prepare<[string]>('delete from units_fts where rowid = (select rowid from units where id = ?)'),
    insertFts: db.prepare<[number | bigint, string, string, string, string, string]>(
      'insert into units_fts(rowid, id, name, summary, signature, idents) values (?, ?, ?, ?, ?, ?)',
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
    vector: db.prepare<[string], { embedding: Buffer }>('select embedding from units_vec where id = ?'),
    getSummary: db.prepare<[string], { summary: string }>('select summary from summaries where hash = ?'),
    putSummary: db.prepare<[string, string]>('insert or replace into summaries(hash, summary) values (?, ?)'),
    countUnits: db.prepare<[], { n: number }>('select count(*) n from units'),
    countWithoutSummary: db.prepare<[], { n: number }>(
      `select count(*) n from units where json ->> 'summarySource' = 'none'
       and json ->> 'origin' = 'source' and not json ->> 'deprecated'`,
    ),
    countFiles: db.prepare<[], { n: number }>("select count(*) n from files where file not like 'dep:%'"),
    getMeta: db.prepare<[string], { value: string }>('select value from meta where key = ?'),
    setMeta: db.prepare<[string, string]>('insert or replace into meta(key, value) values (?, ?)'),
  };

  if (!isReady) {
    db.transaction(() => {
      if (options.buildKey !== undefined) q.setMeta.run('buildKey', options.buildKey);
      for (const s of summaries) q.putSummary.run(s.hash, s.summary);
    })();
  }

  const parseUnit = (json: string): Unit => unitSchema.parse(JSON.parse(json));

  const removeIds = (ids: readonly string[]): void => {
    for (const id of ids) {
      q.deleteUnitFts.run(id);
      q.deleteVec.run(id);
    }
  };

  return {
    upsert(unit, embedding, owner = unit.file) {
      if (embedding.length !== dims) throw new Error(`embedding has ${embedding.length} dims, store expects ${dims}`);
      db.transaction(() => {
        removeIds([unit.id]);
        const { lastInsertRowid } = q.insertUnit.run(unit.id, owner, JSON.stringify(unit));
        // A fragment is found by its own content; its parent's name would match everything the parent does.
        const name = unit.fragment ? '' : unit.name;
        const idents = splitIdentifiers(unit.fragment ? unit.signature : `${unit.name} ${unit.file}`);
        q.insertFts.run(lastInsertRowid, unit.id, name, unit.summary, unit.signature, idents);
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
    allUnits() {
      return q.allJson.all().map((r) => parseUnit(r.json));
    },
    vectorOf(id) {
      const blob = q.vector.get(id)?.embedding;
      // Copied, because a Buffer may start at an offset Float32Array cannot use.
      return blob && new Float32Array(Uint8Array.from(blob).buffer);
    },
    getSummary(bodyHash) {
      return q.getSummary.get(bodyHash)?.summary;
    },
    putSummary(bodyHash, summary) {
      q.putSummary.run(bodyHash, summary);
    },
    fingerprints() {
      return q.allJson
        .all()
        .map((r) => parseUnit(r.json))
        .filter((u) => !u.deprecated && u.typeFingerprint !== '')
        .map((u) => ({ id: u.id, typeFingerprint: u.typeFingerprint, reactShape: u.reactShape }));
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
        withoutSummary: q.countWithoutSummary.get()?.n ?? 0,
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
      // Takes the write lock first, so what `fn` reads cannot change before it writes.
      db.transaction(fn).immediate();
    },
    close() {
      if (db.open) db.close();
    },
  };
}
