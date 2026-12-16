import type { Config } from '../config.js';
import { splitIdentifiers } from '../text.js';
import type { Candidate, Query } from '../types.js';
import { declaredNames, newDeclarations, usesCandidate, type FileEdit, type NewDeclaration } from './declarations.js';
import { renderAdvice, renderBlock, type Match } from './render.js';

export interface CheckResult {
  decision: 'silent' | 'inject' | 'block';
  /** What to tell the agent; empty when silent. */
  text: string;
}

export interface CheckDeps {
  /** `embedText` replaces the query's own text as what is embedded and matched by keyword. */
  find(query: Query, embedText: string): Promise<Candidate[]>;
  isAcknowledged(candidate: string): boolean;
  /** Called with every candidate a block names, so an acknowledgement can be credited to the session. */
  onBlock(candidates: readonly string[]): void;
}

export const SILENT: CheckResult = { decision: 'silent', text: '' };

const MAX_LOOKUPS = 5;
const MAX_SHOWN = 3;
const BLOCK_CODE = 300;
const GATED = new Set(['function', 'component', 'hook']);

/** Short on purpose: embedding costs about 1 ms per token, and the body adds most of the tokens. */
function lookupText(d: NewDeclaration): string {
  if (d.kind === 'block') return [d.summary, d.signature, d.code.slice(0, BLOCK_CODE)].join('\n');
  return [splitIdentifiers(d.name), d.summary, d.signature.slice(0, BLOCK_CODE)].join('\n');
}

/** Candidates the declaration could be a copy of: not itself, and not what the same edit removes. */
function isOther(c: Candidate, d: NewDeclaration, edit: FileEdit, declared: ReadonlySet<string>): boolean {
  if (c.file !== edit.file) return true;
  const owner = c.id.slice(c.id.indexOf('#') + 1).split(/[.>]/)[0] ?? '';
  return owner !== d.name && declared.has(owner);
}

export async function checkEdit(edit: FileEdit, config: Config, deps: CheckDeps): Promise<CheckResult> {
  const isGated = (d: NewDeclaration): boolean => d.exported && GATED.has(d.kind);
  const all = newDeclarations(edit);
  const gated = all.filter(isGated);
  // Lookups cost time, so the rest fills up what the units the gate is about leave free.
  const others = all.filter((d) => !isGated(d)).sort((a, b) => Number(a.kind === 'type') - Number(b.kind === 'type'));
  const declarations = [
    ...(config.hooks.mode === 'gate' ? gated : gated.slice(0, MAX_LOOKUPS)),
    ...others.slice(0, Math.max(0, MAX_LOOKUPS - gated.length)),
  ];
  if (declarations.length === 0) return SILENT;

  const declared = declaredNames(edit);
  const matches: Match[] = [];
  for (const declaration of declarations) {
    const found = await deps.find({ intent: declaration.name, code: declaration.code, file: edit.file }, lookupText(declaration));
    for (const candidate of found) {
      if (isOther(candidate, declaration, edit, declared) && !usesCandidate(edit, declaration, candidate)) matches.push({ declaration, candidate });
    }
  }
  matches.sort((a, b) => b.candidate.score - a.candidate.score);
  if (matches.length === 0) return SILENT;

  if (config.hooks.mode === 'gate') {
    const blocking = matches.filter(
      ({ declaration: d, candidate: c }) =>
        isGated(d) &&
        c.score >= config.gateScore &&
        // A match the package cannot import is a suggestion for a person.
        c.verdict !== 'promote' &&
        !deps.isAcknowledged(c.id),
    );
    if (blocking.length > 0) {
      const shown = blocking.slice(0, MAX_SHOWN);
      deps.onBlock(shown.map((m) => m.candidate.id));
      return { decision: 'block', text: renderBlock(shown, config.root) };
    }
  }
  return { decision: 'inject', text: renderAdvice(matches.slice(0, MAX_SHOWN)) };
}
