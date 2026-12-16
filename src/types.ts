export type UnitKind = 'function' | 'component' | 'hook' | 'type' | 'class' | 'method';

/** One indexed unit of code: a function, component, hook, class, method or type. */
export interface Unit {
  /** `${file}#${qualifiedName}`, e.g. "packages/utils/src/time.ts#humanizeMs". */
  id: string;
  name: string;
  kind: UnitKind;
  /** Repo-relative path with posix separators. */
  file: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  /** Name from the owning package.json, or "<root>" when it has none. */
  pkg: string;
  importPath: string;
  signature: string;
  typeFingerprint: string;
  summary: string;
  summarySource: 'jsdoc' | 'none';
  deprecated: boolean;
  replacement: string | null;
  code: string;
  bodyHash: string;
}

export type Verdict = 'reuse' | 'export-and-reuse' | 'promote';

export interface ScoreParts {
  semantic: number;
  fingerprint: number;
  keyword: number;
}

export interface Candidate {
  id: string;
  name: string;
  kind: UnitKind;
  file: string;
  startLine: number;
  importPath: string;
  signature: string;
  summary: string;
  score: number;
  verdict: Verdict;
  parts: ScoreParts;
}

export interface Query {
  intent?: string;
  code?: string;
  /** File the new code will live in; decides what is importable. */
  file?: string;
  k?: number;
}
