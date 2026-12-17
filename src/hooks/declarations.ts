import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ts } from 'ts-morph';
import { z } from 'zod';
import { unitsOfSnippet } from '../extract/snippet.js';
import { repoRelative } from '../root.js';
import { importsIn, topLevelName } from '../scope/imports.js';
import type { Candidate, UnitKind } from '../types.js';

/** What an edit would turn a file into. `before` is empty for a new file. */
export interface FileEdit {
  /** Repo-relative path. */
  file: string;
  before: string;
  after: string;
}

export interface NewDeclaration {
  /** Name of the declaration; for a block, of the function it is in. */
  name: string;
  /** `block` is code added inside an existing function; it has no summary or signature. */
  kind: UnitKind | 'block';
  exported: boolean;
  summary: string;
  signature: string;
  code: string;
}

const MIN_BLOCK_LINES = 5;
const MAX_OLD_LINES = 2;

const toolSchema = z.object({
  tool_name: z.string(),
  tool_input: z.object({
    file_path: z.string(),
    content: z.string().optional(),
    old_string: z.string().optional(),
    new_string: z.string().optional(),
    replace_all: z.boolean().optional(),
  }),
});

/** Claude Code matches edits with plain line feeds, whatever the file uses. */
const withLf = (text: string): string => text.replaceAll('\r\n', '\n');

/** The file before and after a Write or Edit, or null when there is nothing to check. */
export function editOf(root: string, hookInput: unknown): FileEdit | null {
  const parsed = toolSchema.safeParse(hookInput);
  if (!parsed.success) return null;
  const { tool_name: tool, tool_input: input } = parsed.data;
  const file = repoRelative(root, input.file_path);
  if (file === undefined) return null;

  let before = '';
  try {
    before = withLf(readFileSync(path.join(root, file), 'utf8'));
  } catch {
    // A new file.
  }
  if (tool === 'Write' && input.content !== undefined) return { file, before, after: withLf(input.content) };
  if (tool !== 'Edit' || input.old_string === undefined || input.new_string === undefined) return null;
  const from = withLf(input.old_string);
  const to = withLf(input.new_string);
  if (!before.includes(from)) return null;
  // A function, because a string replacement would read `$&` in the new code as a pattern.
  return { file, before, after: from === '' || input.replace_all ? before.replaceAll(from, () => to) : before.replace(from, () => to) };
}

interface TopLevel {
  text: string;
  isType: boolean;
}

/** Top-level declarations by name. Reads syntax only, so it costs about a millisecond. */
function topLevel(file: string, code: string): Map<string, TopLevel> {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const result = new Map<string, TopLevel>();
  for (const s of source.statements) {
    const text = code.slice(s.pos, s.end);
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) result.set(d.name.text, { text, isType: false });
    } else if (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) {
      result.set(s.name?.text ?? 'default', { text, isType: false });
    } else if (ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) {
      result.set(s.name.text, { text, isType: true });
    }
  }
  return result;
}

/** Names an export list or default export makes public. */
function listedExports(file: string, code: string): Set<string> {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest);
  const names = new Set<string>();
  for (const s of source.statements) {
    if (ts.isExportAssignment(s) && ts.isIdentifier(s.expression)) names.add(s.expression.text);
    if (!ts.isExportDeclaration(s) || s.moduleSpecifier || !s.exportClause || !ts.isNamedExports(s.exportClause)) continue;
    for (const e of s.exportClause.elements) names.add((e.propertyName ?? e.name).text);
  }
  return names;
}

/** A line worth comparing: not empty, and more than closing brackets. */
const hasCode = (line: string): boolean => !/^\s*[)\]};,]*\s*$/.test(line);

/** Runs of lines that were not in the file before. A long run is split at blank lines, when each part is large enough. */
function addedBlocks(code: string, known: ReadonlySet<string>): string[] {
  const runs: { lines: string[]; added: number }[] = [];
  let run: { lines: string[]; added: number } | undefined;
  /** Lines since the last new one; a few old ones, such as a `return;`, do not end a run. */
  let old = 0;
  for (const line of code.split('\n')) {
    const isBlank = line.trim() === '';
    const isNew = hasCode(line) && !known.has(line.trim());
    if (isNew) {
      if (!run || old > MAX_OLD_LINES) runs.push((run = { lines: [], added: 0 }));
      run.added++;
      old = 0;
    } else if (hasCode(line)) {
      old++;
    }
    if (isBlank && run && run.added >= MIN_BLOCK_LINES) {
      runs.push((run = { lines: [], added: 0 }));
    } else {
      run?.lines.push(line);
    }
  }
  return runs.flatMap((r, i) => {
    if (r.added < MIN_BLOCK_LINES) return [];
    // What follows a blank line and is too small on its own stays with the part before it.
    const next = runs[i + 1];
    const tail = next && next.added > 0 && next.added < MIN_BLOCK_LINES ? ['', ...next.lines] : [];
    return [[...r.lines, ...tail].join('\n').trim()];
  });
}

/** What an edit adds that might already exist: new declarations, and new logic inside existing functions. */
export function newDeclarations({ file, before, after }: FileEdit): NewDeclaration[] {
  const old = topLevel(file, before);
  const now = topLevel(file, after);
  const added = [...now].filter(([name]) => !old.has(name));
  const changed = [...now].filter(([name, d]) => !d.isType && old.has(name) && old.get(name)?.text !== d.text);
  const found: NewDeclaration[] = [];

  if (added.length > 0) {
    const listed = listedExports(file, after);
    const names = new Set(added.map(([name]) => name));
    for (const u of unitsOfSnippet([...new Set(added.map(([, d]) => d.text))].join('\n'), file)) {
      if (u.kind === 'method' || !names.has(u.name)) continue;
      const exported = u.exported || listed.has(u.name);
      // Local types are part of the code next to them, such as the props of a component.
      if (u.kind === 'type' && !exported) continue;
      found.push({ name: u.name, kind: u.kind, exported, summary: u.summary, signature: u.signature, code: u.code });
    }
  }

  if (changed.length > 0) {
    const known = new Set(before.split('\n').map((l) => l.trim()));
    for (const [name, d] of changed) {
      for (const code of addedBlocks(d.text, known)) found.push({ name, kind: 'block', exported: false, summary: '', signature: '', code });
    }
  }
  const order = [...now.keys()];
  return found.sort((a, b) => order.indexOf(a.name) - order.indexOf(b.name));
}

/** Names the file declares at the top level after the edit. */
export function declaredNames({ file, after }: FileEdit): Set<string> {
  return new Set(topLevel(file, after).keys());
}

/** Whether a new declaration already uses a unit, such as a wrapper around it. */
export function usesCandidate({ file, after }: FileEdit, { code }: NewDeclaration, c: Candidate): boolean {
  const last = (specifier: string): string => path.posix.basename(specifier).replace(/\.[cm]?[jt]sx?$/, '');
  const names = c.file === file ? [topLevelName(c.id)] : [];
  for (const [local, { specifier, name }] of importsIn(ts.createSourceFile(file, after, ts.ScriptTarget.Latest))) {
    if (c.importName === null) continue;
    if (name === '*') names.push(`${local}.${c.importName}`);
    // Every module can have a default export, so that name alone says nothing.
    else if (name === c.importName && (name !== 'default' || last(specifier) === last(c.importPath))) names.push(local);
  }
  return names.some((n) => new RegExp(`(?<![\\w$.])${n.replace(/[$.]/g, '\\$&')}(?![\\w$])`).test(code));
}
