import { Project, ts } from 'ts-morph';
import type { Config, Weights } from '../config.js';
import { createEmbedder, type Embedder } from '../embed/embedder.js';
import { fingerprintCompat } from '../extract/fingerprint.js';
import { extractUnits } from '../extract/units.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { openStore, storeExists, StoreDimsMismatchError, type Store } from '../store/store.js';
import type { Candidate, Query, ScoreParts, Unit, Verdict } from '../types.js';

export class IndexMissingError extends Error {
  constructor(indexDir: string, reason = 'no index') {
    super(`${reason} at ${indexDir}: run reuse-index build`);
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

/** Fingerprint of the first function-like unit in a code snippet, or null. */
export function fingerprintOfCode(code: string): string | null {
  const project = new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true, jsx: ts.JsxEmit.ReactJSX },
  });
  const sf = project.createSourceFile('/query.tsx', code);
  return extractUnits(sf, '/').find((u) => u.typeFingerprint !== '')?.typeFingerprint ?? null;
}

/** Weights without the fingerprint term, rescaled to keep the same total. */
function weightsWithoutFingerprint(w: Weights): Weights {
  const rest = w.semantic + w.keyword;
  const total = rest + w.fingerprint;
  if (rest === 0) return { semantic: 0, fingerprint: 0, keyword: 0 };
  return { semantic: (w.semantic / rest) * total, fingerprint: 0, keyword: (w.keyword / rest) * total };
}

function verdictFor(unit: Unit, file: string | undefined, workspace: Workspace): Verdict | null {
  if (file === undefined) return unit.exported ? 'reuse' : 'export-and-reuse';
  if (!unit.exported) return workspace.packageOf(file).name === unit.pkg ? 'export-and-reuse' : null;
  return workspace.canImport(file, unit.pkg) ? 'reuse' : 'promote';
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
    store = openStore(config.indexDir, config.dims, { mode: 'read' });
  } catch (err) {
    if (err instanceof StoreDimsMismatchError) {
      throw new IndexMissingError(config.indexDir, `index built with ${err.storedDims} dims, config says ${err.configDims},`);
    }
    throw err;
  }
  const workspace = loadWorkspace(config.root);
  const fingerprints = store.fingerprints();

  return {
    async findReusable(query) {
      const { text, k } = validate(query);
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

      const candidates: Candidate[] = [];
      for (const id of pool) {
        const unit = store.get(id);
        if (!unit || unit.deprecated) continue;
        const verdict = verdictFor(unit, query.file, workspace);
        if (verdict === null) continue;
        const parts: ScoreParts = {
          semantic: Math.max(0, semantic.get(id) ?? 0),
          fingerprint: fpScores.get(id) ?? 0,
          keyword: keyword.get(id) ?? 0,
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
          importPath: unit.importPath,
          signature: unit.signature,
          summary: unit.summary,
          score: Math.round(score * 1000) / 1000,
          verdict,
          parts,
        });
      }
      return candidates.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)).slice(0, limit);
    },
    close() {
      store.close();
    },
  };
}
