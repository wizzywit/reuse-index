import type { Config } from '../config.js';
import { splitIdentifiers } from '../text.js';
import type { Draft } from '../search/search.js';
import type { Candidate } from '../types.js';
import { declaredNames, newDeclarations, usesCandidate, type FileEdit, type NewDeclaration } from './declarations.js';
import { renderAdvice, renderBlock, type Match } from './render.js';

export interface CheckResult {
  decision: 'silent' | 'inject' | 'block';
  /** What to tell the agent; empty when silent. */
  text: string;
}

export interface CheckDeps {
  find(draft: Draft): Promise<Candidate[]>;
  isAcknowledged(candidate: string): boolean;
  /** Called with every candidate a block names, so an acknowledgement can be credited to the session. */
  onBlock(candidates: readonly string[]): void;
}

export const SILENT: CheckResult = { decision: 'silent', text: '' };

const MAX_LOOKUPS = 5;
/** No new lookup after this long: the edit waits for the answer, and when the hook gives up, even what was found is lost. */
const MAX_MS = 600;
const MAX_SHOWN = 3;
const MAX_SIGNATURE = 300;
const MAX_BODY = 300;
const GATED = new Set(['function', 'component', 'hook']);

/** The start of the body says enough: more of it costs time and did not find more. Null for code without a name. */
function lookupText(d: NewDeclaration): string | null {
  if (d.kind === 'block') return null;
  const body = d.code.startsWith(d.signature) ? d.code.slice(d.signature.length) : d.code.slice(Math.max(0, d.code.indexOf('{')));
  const start = body.replace(/\s+/g, ' ').trim().slice(0, MAX_BODY);
  return [splitIdentifiers(d.name), d.summary, d.signature.slice(0, MAX_SIGNATURE), start].filter((t) => t !== '').join('\n');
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
  const started = performance.now();
  for (const declaration of declarations) {
    if (performance.now() - started > MAX_MS) break;
    const found = await deps.find({
      text: lookupText(declaration),
      code: declaration.code,
      file: edit.file,
      isType: declaration.kind === 'type',
    });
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
