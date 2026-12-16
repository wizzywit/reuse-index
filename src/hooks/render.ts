import type { Candidate } from '../types.js';
import type { NewDeclaration } from './declarations.js';

export interface Match {
  declaration: NewDeclaration;
  candidate: Candidate;
}

const LINE = 160;

const short = (text: string): string => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > LINE ? `${line.slice(0, LINE - 1)}…` : line;
};

function renderCandidate({ declaration, candidate: c }: Match, index: number): string {
  const subject = declaration.kind === 'block' ? `logic added to ${declaration.name}` : declaration.name;
  const name = c.id.slice(c.id.indexOf('#') + 1);
  const source =
    c.fragment === null
      ? `${c.importName === 'default' ? `${name} (default export)` : name} from "${c.importPath}" (${c.file}:${c.startLine})`
      : `${c.name} (${c.file}), uses: ${c.fragment.freeVars.join(', ') || 'nothing from outside'}`;
  return [
    `${index + 1}. for ${subject}: ${source}`,
    `   ${short(c.signature)}`,
    ...(c.summary === '' ? [] : [`   "${short(c.summary)}"`]),
    `   score ${c.score.toFixed(2)}  verdict: ${c.verdict}  id: ${c.id}`,
  ].join('\n');
}

const list = (matches: readonly Match[]): string => matches.map(renderCandidate).join('\n');

export function renderAdvice(matches: readonly Match[]): string {
  return `reuse-index found existing code that may already do this:\n${list(matches)}\nThe edit was not blocked. A close match is better imported than written again.`;
}

export function renderBlock(matches: readonly Match[], root: string): string {
  return (
    `reuse-index found existing code that very likely does this already:\n${list(matches)}\n` +
    'Reuse it, or, if it does not fit, call acknowledge(candidate, verdict, reason) with the id above and retry the edit. ' +
    'If the edit is still blocked after that, the tool works on another checkout; run instead:\n' +
    `npx reuse-index acknowledge "${matches[0]?.candidate.id ?? ''}" --verdict new --reason "<why it does not fit>" --root "${root}"`
  );
}
