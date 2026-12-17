import type { ReactShape } from './extract/react-shape.js';

export type UnitKind = 'function' | 'component' | 'hook' | 'type' | 'class' | 'method' | 'fragment';

/** `statements`: a block of logic. `hooks`: a candidate custom hook. `jsx`: a candidate sub-component. `function`: a named function inside another one. */
export type FragmentShape = 'statements' | 'hooks' | 'jsx' | 'function';

/** What extracting a part of a larger unit would involve. */
export interface FragmentInfo {
  parentId: string;
  shape: FragmentShape;
  /** Variables of the parent it uses; they would become parameters. */
  freeVars: string[];
  /** Assigns to a variable declared outside the fragment. */
  writesOuter: boolean;
  usesThis: boolean;
}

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
  signature: string;
  typeFingerprint: string;
  summary: string;
  /** `none` also covers JSDoc that only repeats the name. */
  summarySource: 'jsdoc' | 'generated' | 'comment' | 'none';
  deprecated: boolean;
  replacement: string | null;
  code: string;
  bodyHash: string;
  /** Set when the unit is a part of a larger one. */
  fragment: FragmentInfo | null;
  /** `dependency` units come from the type declarations of an allowlisted package. */
  origin: 'source' | 'dependency';
  /** Props, elements, state and the like, for components and hooks. */
  reactShape: ReactShape | null;
}

export type Verdict = 'reuse' | 'export-and-reuse' | 'extract' | 'promote';

export interface ScoreParts {
  semantic: number;
  fingerprint: number;
  keyword: number;
  /** Names shared with the code; only when a draft is checked. */
  overlap?: number;
}

export interface Candidate {
  id: string;
  name: string;
  kind: UnitKind;
  file: string;
  startLine: number;
  endLine: number;
  /** Specifier to import it from, as seen from the query's `file`. */
  importPath: string;
  /** Name to import, `default` for a default export; null when it has to be exported first. */
  importName: string | null;
  signature: string;
  summary: string;
  score: number;
  verdict: Verdict;
  parts: ScoreParts;
  fragment: FragmentInfo | null;
}

export interface Query {
  intent?: string;
  code?: string;
  /** File the new code will live in; decides what is importable. */
  file?: string;
  k?: number;
}
