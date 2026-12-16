import path from 'node:path';
import {
  Node,
  Scope,
  SyntaxKind,
  type ArrowFunction,
  type FunctionExpression,
  type JSDoc,
  type SourceFile,
} from 'ts-morph';
import { isTrivialSummary } from '../summaries/trivial.js';
import type { Unit, UnitKind } from '../types.js';
import { normalizeType, typeFingerprint } from './fingerprint.js';
import { DEFAULT_FRAGMENT_LIMITS, splitUnit, type FragmentLimits, type FunctionLike } from './fragments.js';
import { reactShape } from './react-shape.js';
import { bodyHash } from './hash.js';

export type ExtractedUnit = Omit<Unit, 'pkg'>;

interface DocInfo {
  summary: string;
  deprecated: boolean;
  replacement: string | null;
}

const IDENTIFIER_AFTER_DEPRECATED = /^(?:use|see|replaced by|prefer)?\s*`?([A-Za-z_$][\w$.]*)`?/i;

function readDocs(docs: readonly JSDoc[]): DocInfo {
  const summary = docs
    .map((d) => d.getDescription().trim())
    .filter((s) => s !== '')
    .join(' ');
  const tag = docs.flatMap((d) => d.getTags()).find((t) => t.getTagName() === 'deprecated');
  const replacement = tag ? (IDENTIFIER_AFTER_DEPRECATED.exec(tag.getCommentText()?.trim() ?? '')?.[1] ?? null) : null;
  return { summary, deprecated: tag !== undefined, replacement };
}

function containsJsx(node: Node): boolean {
  return (
    node.getFirstDescendantByKind(SyntaxKind.JsxElement) !== undefined ||
    node.getFirstDescendantByKind(SyntaxKind.JsxSelfClosingElement) !== undefined ||
    node.getFirstDescendantByKind(SyntaxKind.JsxFragment) !== undefined
  );
}

function functionKind(name: string, returns: string, fn: FunctionLike, fallback: 'function' | 'method'): UnitKind {
  if (/^use[A-Z]/.test(name)) return 'hook';
  if (/^[A-Z]/.test(name) && (returns === 'jsx' || containsJsx(fn))) return 'component';
  return fallback;
}

/** The declaration text up to its body, e.g. `function f(a: number): string`. */
function headerText(outer: Node, fn: FunctionLike): string {
  const body = fn.getBody();
  const text = outer.getText();
  if (!body) return text.trim();
  return text.slice(0, body.getStart() - outer.getStart()).replace(/\s*=>\s*$/, '').trim();
}

function fingerprintOf(fn: FunctionLike, name: string): { fingerprint: string; kind: UnitKind; returns: string } {
  const params = fn.getParameters().map((p) => {
    const optional = p.isOptional();
    return { type: normalizeType(p.getType(), 0, { dropUndefined: optional }), optional };
  });
  let returns = normalizeType(fn.getReturnType());
  const kind = functionKind(name, returns, fn, Node.isMethodDeclaration(fn) ? 'method' : 'function');
  if (kind === 'component' && returns === 'unknown') returns = 'jsx';
  return { fingerprint: typeFingerprint(params, returns), kind, returns };
}

/** Unwraps `memo(() => …)`, `forwardRef(function …)` and similar wrappers. */
function functionOfInitializer(init: Node | undefined): ArrowFunction | FunctionExpression | undefined {
  if (!init) return undefined;
  if (Node.isArrowFunction(init) || Node.isFunctionExpression(init)) return init;
  if (Node.isCallExpression(init)) {
    const [first] = init.getArguments();
    if (first && (Node.isArrowFunction(first) || Node.isFunctionExpression(first))) return first;
  }
  return undefined;
}

/** Every unit of a file, followed by its fragments when it is large. Pass null limits to leave fragments out. */
export function extractUnits(
  sourceFile: SourceFile,
  root: string,
  limits: FragmentLimits | null = DEFAULT_FRAGMENT_LIMITS,
): ExtractedUnit[] {
  const file = path.relative(root, sourceFile.getFilePath()).split(path.sep).join('/');
  const units: ExtractedUnit[] = [];

  const push = (
    outer: Node,
    name: string,
    qualified: string,
    kind: UnitKind,
    exported: boolean,
    docs: readonly JSDoc[],
    signature: string,
    fingerprint: string,
    fn?: FunctionLike,
  ): void => {
    const code = outer.getText();
    const doc = readDocs(docs);
    const unit: ExtractedUnit = {
      id: `${file}#${qualified}`,
      name,
      kind,
      file,
      startLine: outer.getStartLineNumber(),
      endLine: outer.getEndLineNumber(),
      exported,
      signature,
      typeFingerprint: fingerprint,
      summary: doc.summary,
      summarySource: isTrivialSummary(doc.summary, name) ? 'none' : 'jsdoc',
      deprecated: doc.deprecated,
      replacement: doc.replacement,
      code,
      bodyHash: bodyHash(code),
      fragment: null,
      origin: 'source',
      reactShape: fn ? reactShape(kind, fn) : null,
    };
    units.push(unit);
    if (fn && limits) units.push(...splitUnit(fn, unit, limits));
  };

  for (const fn of sourceFile.getFunctions()) {
    const name = fn.getName() ?? 'default';
    const { fingerprint, kind } = fingerprintOf(fn, name);
    push(fn, name, name, kind, fn.isExported(), fn.getJsDocs(), headerText(fn, fn), fingerprint, fn);
  }

  for (const statement of sourceFile.getVariableStatements()) {
    for (const decl of statement.getDeclarations()) {
      const fn = functionOfInitializer(decl.getInitializer());
      if (!fn) continue;
      const name = decl.getName();
      const { fingerprint, kind } = fingerprintOf(fn, name);
      const signature = `const ${name} = ${headerText(fn, fn)}`;
      push(statement, name, name, kind, decl.isExported(), statement.getJsDocs(), signature, fingerprint, fn);
    }
  }

  for (const cls of sourceFile.getClasses()) {
    const className = cls.getName() ?? 'default';
    push(cls, className, className, 'class', cls.isExported(), cls.getJsDocs(), `class ${className}`, '');
    for (const method of cls.getMethods()) {
      const scope = method.getScope();
      const methodName = method.getName();
      if (scope === Scope.Private || scope === Scope.Protected || methodName.startsWith('#')) continue;
      const { fingerprint, kind } = fingerprintOf(method, methodName);
      push(
        method,
        methodName,
        `${className}.${methodName}`,
        kind,
        cls.isExported(),
        method.getJsDocs(),
        headerText(method, method),
        fingerprint,
        method,
      );
    }
  }

  for (const alias of sourceFile.getTypeAliases()) {
    const name = alias.getName();
    push(alias, name, name, 'type', alias.isExported(), alias.getJsDocs(), alias.getText().slice(0, 300), '');
  }
  for (const iface of sourceFile.getInterfaces()) {
    const name = iface.getName();
    push(iface, name, name, 'type', iface.isExported(), iface.getJsDocs(), `interface ${name}`, '');
  }

  return units;
}
