import path from 'node:path';
import { Project, ts } from 'ts-morph';
import { buildKeyOf, type Config, type Weights } from '../config.js';
import { createEmbedder, type Embedder } from '../embed/embedder.js';
import { fingerprintCompat } from '../extract/fingerprint.js';
import { extractUnits } from '../extract/units.js';
import { createImportResolver } from '../scope/imports.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { openStore, storeExists, StoreMismatchError, type Store } from '../store/store.js';
import type { Candidate, Query, ScoreParts, Unit, Verdict } from '../types.js';

export class IndexMissingError extends Error {
  constructor(indexDir: string, reason?: string) {
    super(reason ?? `no index at ${indexDir}: run reuse-index build`);
    this.name = 'IndexMissingError';
  }
}

export class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

export interface Searcher {
  findReusable(query: Query): Promise<Candidate[]>;
  close(): void;
}

/** How many hits each retrieval path contributes to the candidate pool. */
const POOL = 20;
/** Fingerprint matches below this do not enter the pool on their own. */
const FINGERPRINT_POOL_MIN = 0.5;
const MAX_K = 10;

let snippetProject: Project | undefined;

/** Fingerprint of the first function-like unit in a code snippet, or null. */
export function fingerprintOfCode(code: string): string | null {
  // Shared between calls: a new project parses the TypeScript lib files again, about 100 ms each time.
  snippetProject ??= new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true, jsx: ts.JsxEmit.ReactJSX },
  });
  const sf = snippetProject.createSourceFile('/query.tsx', code, { overwrite: true });
  return extractUnits(sf, '/', null).find((u) => u.typeFingerprint !== '')?.typeFingerprint ?? null;
}

/** Weights without the fingerprint term, rescaled to keep the same total. */
function weightsWithoutFingerprint(w: Weights): Weights {
  const rest = w.semantic + w.keyword;
  const total = rest + w.fingerprint;
  if (rest === 0) return { semantic: 0, fingerprint: 0, keyword: 0 };
  return { semantic: (w.semantic / rest) * total, fingerprint: 0, keyword: (w.keyword / rest) * total };
}

function verdictFor(unit: Unit, file: string | undefined, workspace: Workspace, reachable: boolean): Verdict | null {
  if (unit.fragment) return file === undefined || workspace.canImport(file, unit.pkg) ? 'extract' : 'promote';
  if (file === undefined) return unit.exported ? 'reuse' : 'export-and-reuse';
  if (!unit.exported) return workspace.packageOf(file).name === unit.pkg ? 'export-and-reuse' : null;
  if (!workspace.canImport(file, unit.pkg)) return 'promote';
  return reachable ? 'reuse' : 'export-and-reuse';
}

/** Repo-relative posix path of the query's file, which may be absolute or start with `./`. */
function queryFile(root: string, file: string | undefined): string | undefined {
  if (file === undefined || file.trim() === '') return undefined;
  return path.relative(root, path.resolve(root, file)).split(path.sep).join('/');
}

function validate(query: Query): { text: string; k: number } {
  const intent = query.intent?.trim() ?? '';
  const code = query.code?.trim() ?? '';
  if (intent === '' && code === '') throw new QueryValidationError('provide intent or code (both are empty)');
  const k = query.k ?? 0;
  if (query.k !== undefined && (!Number.isInteger(k) || k < 1 || k > MAX_K)) {
    throw new QueryValidationError(`k must be an integer from 1 to ${MAX_K}`);
  }
  return { text: [intent, code].filter((s) => s !== '').join('\n'), k };
}

export async function createSearcher(config: Config, deps: { embedder?: Embedder } = {}): Promise<Searcher> {
  if (!storeExists(config.indexDir)) throw new IndexMissingError(config.indexDir);
  const embedder = deps.embedder ?? (await createEmbedder(config));
  let store: Store;
  try {
    store = openStore(config.indexDir, config.dims, { mode: 'read', buildKey: buildKeyOf(config) });
  } catch (err) {
    if (err instanceof StoreMismatchError) throw new IndexMissingError(config.indexDir, err.message);
    throw err;
  }
  const workspace = loadWorkspace(config.root, config.exclude);
  const imports = createImportResolver(config.root, workspace);
  const fingerprints = store.fingerprints();

  return {
    async findReusable(query) {
      const { text, k } = validate(query);
      const file = queryFile(config.root, query.file);
      const limit = k > 0 ? k : config.maxCandidates;
      const queryFp = query.code ? fingerprintOfCode(query.code) : null;
      const weights = queryFp === null ? weightsWithoutFingerprint(config.weights) : config.weights;

      const qv = await embedder.embedQuery(text);
      const keyword = new Map(store.keywordSearch(text, POOL).map((h) => [h.id, h.score]));
      const fpScores = new Map<string, number>();
      if (queryFp !== null) {
        for (const f of fingerprints) {
          const score = fingerprintCompat(queryFp, f.typeFingerprint);
          if (score > 0) fpScores.set(f.id, score);
        }
      }

      const pool = new Set<string>([
        ...store.vectorSearch(qv, POOL).map((h) => h.id),
        ...keyword.keys(),
        ...[...fpScores].filter(([, s]) => s >= FINGERPRINT_POOL_MIN).map(([id]) => id),
      ]);
      const semantic = store.similarities(qv, [...pool]);

      const eligible = [...pool].flatMap((id) => {
        const unit = store.get(id);
        if (!unit || unit.deprecated) return [];
        const target = imports.resolve(unit, file);
        const verdict = verdictFor(unit, file, workspace, target.reachable);
        return verdict === null ? [] : [{ unit, target, verdict }];
      });
      // Relative to the best hit that can be returned, so a filtered unit does not lower the others.
      const bestKeyword = Math.max(0, ...eligible.map((e) => keyword.get(e.unit.id) ?? 0));

      const candidates: Candidate[] = [];
      for (const { unit, target, verdict } of eligible) {
        const { id } = unit;
        const parts: ScoreParts = {
          semantic: Math.max(0, semantic.get(id) ?? 0),
          fingerprint: fpScores.get(id) ?? 0,
          keyword: bestKeyword === 0 ? 0 : (keyword.get(id) ?? 0) / bestKeyword,
        };
        const score =
          weights.semantic * parts.semantic + weights.fingerprint * parts.fingerprint + weights.keyword * parts.keyword;
        if (score < config.floorScore) continue;
        candidates.push({
          id: unit.id,
          name: unit.name,
          kind: unit.kind,
          file: unit.file,
          startLine: unit.startLine,
          endLine: unit.endLine,
          importPath: target.importPath,
          importName: unit.fragment ? null : target.importName,
          signature: unit.signature,
          summary: unit.summary,
          score: Math.round(score * 1000) / 1000,
          verdict,
          parts,
          fragment: unit.fragment,
        });
      }
      // A large unit and its parts often match together; the best of them speaks for all, the whole unit on a tie.
      const families = new Set<string>();
      return candidates
        .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
        .filter((c) => {
          const family = c.fragment?.parentId ?? c.id;
          return !families.has(family) && families.add(family);
        })
        .slice(0, limit);
    },
    close() {
      store.close();
    },
  };
}
