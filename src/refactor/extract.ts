import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Project, ts, type SourceFile } from 'ts-morph';
import type { Config } from '../config.js';
import { referencesTo } from '../refs/references.js';
import { openIndex } from '../store/open-index.js';
import type { FragmentInfo } from '../types.js';

export interface ExtractOptions {
  /** Name of the new function. */
  name: string;
  /** Export it, so other files can use it. */
  export?: boolean;
  /** Write the file. Only happens when the gate passes. */
  apply?: boolean;
}

export interface ExtractReport {
  applied: boolean;
  /** Whether an agent may do this on its own account; when not, it is a suggestion for a person. */
  gate: { passed: boolean; reasons: string[] };
  file: string;
  /** Tests that import the unit the code is taken from; run them after applying. */
  testedBy: string[];
  /** The whole file after the refactor. */
  result: string;
}

export class ExtractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExtractError';
  }
}

const MAX_FREE_VARIABLES = 3;
const REFACTOR = 'Extract Symbol';
/** The name TypeScript gives the new function. */
const PLACEHOLDER = /\bnewFunction(?:_\d+)?\b/g;

function gate(fragment: FragmentInfo, testedBy: readonly string[], newErrors: readonly string[]): ExtractReport['gate'] {
  const reasons = [
    ...(fragment.freeVars.length > MAX_FREE_VARIABLES
      ? [`it uses ${fragment.freeVars.length} variables of the function around it, more than ${MAX_FREE_VARIABLES}`]
      : []),
    ...(fragment.writesOuter ? ['it assigns to a variable declared outside it'] : []),
    ...(fragment.usesThis ? ['it uses this'] : []),
    ...(testedBy.length === 0 ? ['no test imports the code it is taken from'] : []),
    ...(newErrors.length > 0 ? [`the result has a new type error: ${newErrors[0] ?? ''}`] : []),
  ];
  return { passed: reasons.length === 0, reasons };
}

function openProject(root: string, file: string): Project {
  const tsConfigFilePath = ts.findConfigFile(path.dirname(path.join(root, file)), (f) => existsSync(f));
  const compilerOptions: ts.CompilerOptions = { allowJs: true };
  if (tsConfigFilePath !== undefined) return new Project({ tsConfigFilePath, skipAddingFilesFromTsConfig: true, compilerOptions });
  return new Project({ compilerOptions: { ...compilerOptions, strict: true, jsx: ts.JsxEmit.ReactJSX } });
}

function formatOf(text: string): ts.FormatCodeSettings {
  const indent = /^(?:\t| +)(?=\S)/m.exec(text)?.[0] ?? '  ';
  const settings = ts.getDefaultFormatCodeSettings(text.includes('\r\n') ? '\r\n' : '\n');
  return { ...settings, indentSize: indent === '\t' ? 4 : indent.length, tabSize: 4, convertTabsToSpaces: indent !== '\t' };
}

/** Messages of the type and syntax errors in one file. */
function errorsIn(project: Project, file: SourceFile): string[] {
  const program = project.getProgram();
  return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
    .filter((d) => d.getCategory() === ts.DiagnosticCategory.Error)
    .map((d) => ts.flattenDiagnosticMessageText(d.compilerObject.messageText, ' '));
}

/** Moves `[pos, end)` into a function at the top level of the file, with TypeScript's own refactor. */
function refactor(project: Project, sourceFile: SourceFile, text: string, range: ts.TextRange, name: string): string {
  const target = sourceFile.getFilePath();
  const service = project.getLanguageService().compilerObject;
  const actions = service
    .getApplicableRefactors(target, range, {}, 'invoked')
    .filter((r) => r.name === REFACTOR)
    .flatMap((r) => r.actions)
    .filter((a) => a.name.startsWith('function_scope_') && a.notApplicableReason === undefined);
  // Scopes are listed from the inside out; the last one is the file.
  const action = actions.at(-1);
  const edits = action && service.getEditsForRefactor(target, formatOf(text), range, REFACTOR, action.name, {})?.edits;
  const changes = edits?.find((e) => e.fileName === target)?.textChanges;
  if (!changes) throw new ExtractError('TypeScript cannot extract this part, for example because it returns or breaks out halfway');
  return [...changes]
    .sort((a, b) => b.span.start - a.span.start)
    .reduce((out, c) => out.slice(0, c.span.start) + c.newText.replace(PLACEHOLDER, () => name) + out.slice(c.span.start + c.span.length), text);
}

function checkName(name: string, text: string): void {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, name);
  const isIdentifier = scanner.scan() === ts.SyntaxKind.Identifier && scanner.getTokenEnd() === name.length;
  if (!isIdentifier) throw new ExtractError(`"${name}" is not a usable name`);
  if (new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).test(text)) throw new ExtractError(`the name "${name}" is already used in the file`);
}

/** Moves a fragment into its own function. Without `apply`, or when the gate does not pass, nothing is written. */
export function extractFragment(config: Config, id: string, options: ExtractOptions): ExtractReport {
  const store = openIndex(config);
  try {
    const unit = store.get(id);
    if (!unit) throw new ExtractError(`no unit with id ${id}`);
    if (!unit.fragment) throw new ExtractError(`${id} is a whole unit; import it instead`);
    if (unit.fragment.shape === 'function') {
      const uses = unit.fragment.freeVars.length > 0 ? `, and pass it ${unit.fragment.freeVars.join(', ')}` : '';
      throw new ExtractError(`this is a function already: move "${id.slice(id.lastIndexOf('>') + 1)}" to the top level by hand${uses}`);
    }
    const parent = store.get(unit.fragment.parentId);
    if (!parent) throw new ExtractError(`no unit with id ${unit.fragment.parentId}`);

    const target = path.join(config.root, unit.file);
    const text = existsSync(target) ? readFileSync(target, 'utf8') : '';
    if (createHash('sha1').update(text).digest('hex') !== store.fileHashes().get(unit.file)) {
      throw new ExtractError(`${unit.file} changed since it was indexed; reindex and look the fragment up again`);
    }
    checkName(options.name, text);

    const lineStart = text.split('\n').slice(0, unit.startLine - 1).reduce((n, line) => n + line.length + 1, 0);
    const start = text.indexOf(unit.code, lineStart);
    // The statements of a hook cluster can have other code between them.
    if (start < 0) throw new ExtractError('the parts of this fragment are not next to each other; move them by hand');

    const { testedBy } = referencesTo(config, store, parent);
    const project = openProject(config.root, unit.file);
    const sourceFile = project.addSourceFileAtPath(target);
    const errorsBefore = new Set(errorsIn(project, sourceFile));
    if (unit.code.includes('newFunction')) throw new ExtractError('the code uses the name newFunction, which TypeScript needs for the refactor; rename it first');
    const named = refactor(project, sourceFile, text, { pos: start, end: start + unit.code.length }, options.name);
    const declaration = new RegExp(`^((?:async )?function\\*? ${options.name.replace(/\$/g, '\\$')}\\b)`, 'm');
    const result = options.export ? named.replace(declaration, 'export $1') : named;

    // The refactor can move code out of reach of a local type, or above a variable it needs.
    const checked = project.createSourceFile(target, result, { overwrite: true });
    const newErrors = errorsIn(project, checked).filter((e) => !errorsBefore.has(e));
    const verdict = gate(unit.fragment, testedBy, newErrors);

    const applied = options.apply === true && verdict.passed;
    if (applied) writeFileSync(target, result);
    return { applied, gate: verdict, file: unit.file, testedBy, result };
  } finally {
    store.close();
  }
}
