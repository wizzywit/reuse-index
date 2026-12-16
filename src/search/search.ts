import { Project, ts } from 'ts-morph';
import type { Config, Weights } from '../config.js';
import { createEmbedder, type Embedder } from '../embed/embedder.js';
import { fingerprintCompat } from '../extract/fingerprint.js';
import { reactCompat } from '../extract/react-shape.js';
import { extractUnits, type ExtractedUnit } from '../extract/units.js';
import { repoRelative } from '../root.js';
import { createImportResolver, type ImportTarget } from '../scope/imports.js';
import { loadWorkspace, type Workspace } from '../scope/workspace.js';
import { IndexMissingError, openIndex } from '../store/open-index.js';
import type { Candidate, Query, ScoreParts, Unit, Verdict } from '../types.js';

export { IndexMissingError };

export class QueryValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

export interface Searcher {
  /** `embedText` is embedded and matched by keyword instead of the query's own text. */
  findReusable(query: Query, options?: { embedText?: string }): Promise<Candidate[]>;
  close(): void;
}

/** How many hits each retrieval path contributes to the candidate pool. */
const POOL = 20;
/** Fingerprint matches below this do not enter the pool on their own. */
const FINGERPRINT_POOL_MIN = 0.5;
/** A common shape such as `(string) -> string` fits hundreds of units, and each one in the pool costs time. */
const MAX_SHAPED = 100;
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

let snippetProject: Project | undefined;

/** The first function-like unit in a code snippet, or null. */
function unitOfCode(code: string, file?: string): ExtractedUnit | null {
  // Shared between calls: a new project parses the TypeScript lib files again, about 100 ms each time.
  snippetProject ??= new Project({
    useInMemoryFileSystem: true,
    compilerOptions: { strict: true, jsx: ts.JsxEmit.ReactJSX },
  });
  // `<T>(x: T) => x` is JSX in a .tsx file and a function in a .ts file.
  const sf = snippetProject.createSourceFile(/\.[cm]?ts$/.test(file ?? '') ? '/query.ts' : '/query.tsx', code, { overwrite: true });
  return extractUnits(sf, '/', null).find((u) => u.typeFingerprint !== '') ?? null;
}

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

  return {
    async findReusable(query, options = {}) {
      const { text: ownText, k } = validate(query);
      const text = options.embedText ?? ownText;
      const file = queryFile(config.root, query.file);
      const limit = k > 0 ? k : config.maxCandidates;
      const draft = query.code ? unitOfCode(query.code, file) : null;
      const weights = draft === null ? weightsWithoutFingerprint(config.weights) : config.weights;

      const qv = await embedder.embedQuery(text);
      const fpScores = new Map<string, number>();
      if (draft !== null) {
        for (const f of fingerprints) {
          const score = formCompat(draft, f);
          if (score > 0) fpScores.set(f.id, score);
        }
      }

      const eligible = new Map<string, Eligible | null>();
      const check = (id: string): Eligible | null => {
        const known = eligible.get(id);
        if (known !== undefined) return known;
        const result = eligibility(id, file);
        eligible.set(id, result);
        return result;
      };
      /** The best hits that can be returned, from POOL different units or as many as there are. */
      const widen = <T extends { id: string }>(search: (count: number) => T[]): T[] => {
        for (let count = POOL; ; count *= 4) {
          const hits = search(Math.min(count, MAX_HITS));
          const families = new Set<string>();
          const kept = hits.filter((h) => {
            const family = check(h.id)?.family;
            return family !== undefined && (families.has(family) || (families.size < POOL && families.add(family)));
          });
          if (families.size >= POOL || hits.length < count || count >= MAX_HITS) return kept;
        }
      };

      const keyword = new Map(widen((n) => store.keywordSearch(text, n)).map((h) => [h.id, h.score]));
      const near = widen((n) => store.vectorSearch(qv, n)).map((h) => h.id);
      const shaped = [...fpScores]
        .filter(([, s]) => s >= FINGERPRINT_POOL_MIN)
        .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
        .slice(0, MAX_SHAPED)
        .map(([id]) => id);
      const pool = [...new Set([...near, ...keyword.keys(), ...shaped])].flatMap((id) => check(id) ?? []);
      const semantic = store.similarities(qv, pool.map((e) => e.unit.id));
      // Relative to the best hit that can be returned, so a filtered unit does not lower the others.
      const bestKeyword = pool.reduce((best, e) => Math.max(best, keyword.get(e.unit.id) ?? 0), 0);

      const candidates: Candidate[] = [];
      for (const { unit, target, verdict } of pool) {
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
