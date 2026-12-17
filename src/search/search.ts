import type { Config, Weights } from '../config.js';
import { createEmbedder, type Embedder } from '../embed/embedder.js';
import { fingerprintCompat } from '../extract/fingerprint.js';
import { reactCompat } from '../extract/react-shape.js';
import { unitsOfSnippet } from '../extract/snippet.js';
import type { ExtractedUnit } from '../extract/units.js';
import { repoRelative } from '../root.js';
import { createImportResolver, type ImportTarget } from '../scope/imports.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { IndexMissingError, openIndex } from '../store/open-index.js';
import type { Candidate, Query, ScoreParts, Unit, Verdict } from '../types.js';
import { createOverlap, type Overlap } from './overlap.js';

export { IndexMissingError };

export class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

export interface Searcher {
  findReusable(query: Query): Promise<Candidate[]>;
  /** Existing code that does the job of code someone just wrote; up to 10, because the caller leaves some out. */
  findSimilar(draft: Draft): Promise<Candidate[]>;
  close(): void;
}

export interface Draft {
  /**
   * What is embedded and matched by keyword; short, because it costs about 1 ms per token. Null for code without a name
   * or signature, such as a few lines inside a function: for those, only the names they use tell a copy from code that
   * merely belongs to the same feature.
   */
  text: string | null;
  /** All of it; its names are compared with those of every unit. */
  code: string;
  file: string;
  /** A type is compared with types only, anything else with everything but types. */
  isType: boolean;
}

/**
 * How a draft is scored. Measured on rewritten and on ordinary functions of a large app, where a score of 0.6 was right
 * in 9 of 10 cases; a type fingerprint added nothing there. See eval/edit-checks.md.
 */
const DRAFT_WEIGHTS = { semantic: 0.625, overlap: 0.3125, keyword: 0.0625 };

/** How many hits each retrieval path contributes to the candidate pool. */
const POOL = 20;
/** Fingerprint matches below this do not enter the pool on their own. */
const FINGERPRINT_POOL_MIN = 0.5;
/** A common shape such as `(string) -> string` fits hundreds of units, and each one in the pool costs time. */
const MAX_ALIKE = 100;
/** Sharing fewer names than this does not bring a unit into the pool on its own. */
const OVERLAP_POOL_MIN = 0.2;
/** Most hits one path looks through; sqlite-vec accepts no more than 4096. */
const MAX_HITS = 4096;
const MAX_K = 10;

/** An indexed unit the query may get back. */
interface Eligible {
  unit: Unit;
  target: ImportTarget;
  verdict: Verdict;
  /** The whole unit this belongs to; its parts share it. */
  family: string;
}

/** One search: what to look for, and how its three signals make a score. */
interface Plan {
  /** Null to leave out meaning and keywords. */
  text: string | null;
  file: string | undefined;
  limit: number;
  /** Likeness that can be computed for every unit at once: the type fingerprint, or the names in the code. */
  form: { scores: ReadonlyMap<string, number>; poolMin: number };
  accepts: (unit: Unit) => boolean;
  score: (semantic: number, form: number, keyword: number) => { score: number; parts: ScoreParts };
}

/** The first function-like unit in a code snippet, or null. */
const unitOfCode = (code: string, file?: string): ExtractedUnit | null =>
  unitsOfSnippet(code, file).find((u) => u.typeFingerprint !== '') ?? null;

/** Fingerprint of the first function-like unit in a code snippet, or null. */
export const fingerprintOfCode = (code: string): string | null => unitOfCode(code)?.typeFingerprint ?? null;

/** How alike two units are in form: by React shape between components or hooks, else by type fingerprint. */
function formCompat(a: FormOf, b: FormOf): number {
  if (a.reactShape && b.reactShape) return reactCompat(a.reactShape, b.reactShape);
  return fingerprintCompat(a.typeFingerprint, b.typeFingerprint);
}
type FormOf = Pick<Unit, 'typeFingerprint' | 'reactShape'>;

/** Weights without the fingerprint term, rescaled to keep the same total. */
function weightsWithoutFingerprint(w: Weights): Weights {
  const rest = w.semantic + w.keyword;
  const total = rest + w.fingerprint;
  if (rest === 0) return { semantic: 0, fingerprint: 0, keyword: 0 };
  return { semantic: (w.semantic / rest) * total, fingerprint: 0, keyword: (w.keyword / rest) * total };
}

function verdictFor(unit: Unit, file: string | undefined, workspace: Workspace, reachable: boolean): Verdict | null {
  if (unit.origin === 'dependency') return file === undefined || workspace.canImport(file, unit.pkg) ? 'reuse' : null;
  if (unit.fragment) return file === undefined || workspace.canImport(file, unit.pkg) ? 'extract' : 'promote';
  if (file === undefined) return unit.exported ? 'reuse' : 'export-and-reuse';
  if (!unit.exported) return workspace.packageOf(file).name === unit.pkg ? 'export-and-reuse' : null;
  if (!workspace.canImport(file, unit.pkg)) return 'promote';
  return reachable ? 'reuse' : 'export-and-reuse';
}

/** A dependency exports the unit from its entry point, under the name in its id. */
function dependencyImport(unit: Unit): ImportTarget {
  return { importPath: unit.pkg, importName: unit.id.slice(unit.pkg.length + 1), reachable: true };
}

/** Repo-relative path of the query's file, which may be absolute or start with `./`. */
function queryFile(root: string, file: string | undefined): string | undefined {
  return file === undefined || file.trim() === '' ? undefined : repoRelative(root, file);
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
  const store = openIndex(config);
  let embedder: Embedder;
  try {
    embedder = deps.embedder ?? (await createEmbedder(config));
  } catch (err) {
    store.close();
    throw err;
  }
  const workspace = loadWorkspace(config.root, config.exclude);
  const imports = createImportResolver(config.root, workspace);
  const fingerprints = store.fingerprints();

  const eligibility = (id: string, file: string | undefined): Eligible | null => {
    const stored = store.get(id);
    if (!stored || stored.deprecated) return null;
    const isSource = stored.origin === 'source';
    const target = isSource ? imports.resolve(stored, file) : dependencyImport(stored);
    // Both can change without the unit's own file changing.
    const unit = isSource
      ? { ...stored, pkg: workspace.packageOf(stored.file).name, exported: stored.exported || target.reachable }
      : stored;
    const verdict = verdictFor(unit, file, workspace, target.reachable);
    return verdict === null ? null : { unit, target, verdict, family: unit.fragment?.parentId ?? id };
  };

  // Built with the first draft; plain searches do not need it.
  let overlap: Overlap | undefined;

  const search = async ({ text, file, limit, form, accepts, score: scoreOf }: Plan): Promise<Candidate[]> => {
    const qv = text === null ? null : await embedder.embedQuery(text);
    const eligible = new Map<string, Eligible | null>();
    const check = (id: string): Eligible | null => {
      const known = eligible.get(id);
      if (known !== undefined) return known;
      const found = eligibility(id, file);
      const result = found && accepts(found.unit) ? found : null;
      eligible.set(id, result);
      return result;
    };
    /** The best hits that can be returned, from POOL different units or as many as there are. */
    const widen = <T extends { id: string }>(hitsOf: (count: number) => T[]): T[] => {
      for (let count = POOL; ; count *= 4) {
        const hits = hitsOf(Math.min(count, MAX_HITS));
        const families = new Set<string>();
        const kept = hits.filter((h) => {
          const family = check(h.id)?.family;
          return family !== undefined && (families.has(family) || (families.size < POOL && families.add(family)));
        });
        if (families.size >= POOL || hits.length < count || count >= MAX_HITS) return kept;
      }
    };

    const keyword = new Map(text === null ? [] : widen((n) => store.keywordSearch(text, n)).map((h) => [h.id, h.score]));
    const near = qv === null ? [] : widen((n) => store.vectorSearch(qv, n)).map((h) => h.id);
    const alike = [...form.scores]
      .filter(([, s]) => s >= form.poolMin)
      .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
      .slice(0, MAX_ALIKE)
      .map(([id]) => id);
    const pool = [...new Set([...near, ...keyword.keys(), ...alike])].flatMap((id) => check(id) ?? []);
    const semantic = qv === null ? new Map<string, number>() : store.similarities(qv, pool.map((e) => e.unit.id));
    // Relative to the best hit that can be returned, so a filtered unit does not lower the others.
    const bestKeyword = pool.reduce((best, e) => Math.max(best, keyword.get(e.unit.id) ?? 0), 0);

    const candidates: Candidate[] = [];
    for (const { unit, target, verdict } of pool) {
      const { id } = unit;
      const { score, parts } = scoreOf(
        Math.max(0, semantic.get(id) ?? 0),
        form.scores.get(id) ?? 0,
        bestKeyword === 0 ? 0 : (keyword.get(id) ?? 0) / bestKeyword,
      );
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
  };

  return {
    async findReusable(query) {
      const { text, k } = validate(query);
      const file = queryFile(config.root, query.file);
      const draft = query.code ? unitOfCode(query.code, file) : null;
      const weights = draft === null ? weightsWithoutFingerprint(config.weights) : config.weights;
      const scores = new Map<string, number>();
      if (draft !== null) {
        for (const f of fingerprints) {
          const score = formCompat(draft, f);
          if (score > 0) scores.set(f.id, score);
        }
      }
      return search({
        text,
        file,
        limit: k > 0 ? k : config.maxCandidates,
        form: { scores, poolMin: FINGERPRINT_POOL_MIN },
        accepts: () => true,
        score: (semantic, fingerprint, keyword) => ({
          score: weights.semantic * semantic + weights.fingerprint * fingerprint + weights.keyword * keyword,
          parts: { semantic, fingerprint, keyword },
        }),
      });
    },
    async findSimilar({ text, code, file, isType }) {
      overlap ??= createOverlap(store.allUnits().map((u) => ({ id: u.id, code: u.code, isPart: u.fragment !== null })));
      return search({
        text,
        file: queryFile(config.root, file),
        limit: MAX_K,
        form: { scores: text === null ? overlap.contained(code) : overlap.scores(code), poolMin: OVERLAP_POOL_MIN },
        accepts: (unit) => (unit.kind === 'type') === isType,
        score: (semantic, shared, keyword) => ({
          score:
            text === null
              ? shared
              : DRAFT_WEIGHTS.semantic * semantic + DRAFT_WEIGHTS.overlap * shared + DRAFT_WEIGHTS.keyword * keyword,
          parts: { semantic, fingerprint: 0, keyword, overlap: shared },
        }),
      });
    },
    close() {
      store.close();
    },
  };
}
