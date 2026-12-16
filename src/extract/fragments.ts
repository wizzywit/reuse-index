import {
  Node,
  SyntaxKind,
  type ArrowFunction,
  type FunctionDeclaration,
  type FunctionExpression,
  type MethodDeclaration,
  type Statement,
} from 'ts-morph';
import { isTrivialSummary } from '../summaries/trivial.js';
import type { FragmentShape, Unit } from '../types.js';
import { normalizeType, typeFingerprint } from './fingerprint.js';
import { bodyHash } from './hash.js';
import { scopeFacts, variableRefs, type VariableRef } from './scope-facts.js';

export type FunctionLike = FunctionDeclaration | FunctionExpression | ArrowFunction | MethodDeclaration;

/** A unit that reaches either limit is split into fragments. */
export interface FragmentLimits {
  minLines: number;
  minComplexity: number;
}

export const DEFAULT_FRAGMENT_LIMITS: FragmentLimits = { minLines: 30, minComplexity: 8 };

const MIN_STATEMENTS = 5;
const MIN_ELEMENTS = 3;
const MAX_TYPE_TEXT = 80;

const BRANCHES = new Set([
  SyntaxKind.IfStatement,
  SyntaxKind.ConditionalExpression,
  SyntaxKind.ForStatement,
  SyntaxKind.ForInStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.CaseClause,
  SyntaxKind.CatchClause,
  SyntaxKind.AmpersandAmpersandToken,
  SyntaxKind.BarBarToken,
  SyntaxKind.QuestionQuestionToken,
]);

/** Cyclomatic complexity, nested functions included. */
function complexity(fn: Node): number {
  return 1 + fn.getDescendants().filter((n) => BRANCHES.has(n.getKind())).length;
}

/** Statements in a node. A body without braces belongs to its statement, so a guard clause counts once. */
function countStatements(node: Node): number {
  const counts = (n: Node): boolean => {
    if (!Node.isStatement(n) || Node.isBlock(n)) return false;
    const parent = n.getParent();
    return n === node || !Node.isStatement(parent) || Node.isBlock(parent);
  };
  return [node, ...node.getDescendants()].filter(counts).length;
}

function isHookCall(node: Node | undefined): boolean {
  if (!node || !Node.isCallExpression(node)) return false;
  return /^(?:\w+\.)?use[A-Z]\w*$/.test(node.getExpression().getText());
}

function isHookStatement(s: Statement): boolean {
  if (Node.isExpressionStatement(s)) return isHookCall(s.getExpression());
  return Node.isVariableStatement(s) && s.getDeclarations().some((d) => isHookCall(d.getInitializer()));
}

/** Runs of statements with no blank line and no hook call between them. */
function statementGroups(statements: readonly Statement[]): Statement[][] {
  const groups: Statement[][] = [];
  let previous: Statement | undefined;
  for (const s of statements) {
    if (isHookStatement(s)) {
      previous = undefined;
      continue;
    }
    const gap = previous && s.getSourceFile().getFullText().slice(previous.getEnd(), s.getStart());
    const current = groups.at(-1);
    if (current && gap !== undefined && !/\n[ \t]*\r?\n/.test(gap)) current.push(s);
    else groups.push([s]);
    previous = s;
  }
  return groups;
}

/** Hook statements connected through the variables they declare and use. */
function hookClusters(statements: readonly Statement[], refs: readonly VariableRef[]): Statement[][] {
  let clusters: Statement[][] = [];
  for (const s of statements.filter(isHookStatement)) {
    const used = refs.filter((r) => r.id.getFirstAncestor((a) => a === s)).map((r) => r.declaration);
    const linked = clusters.filter((c) => c.some((member) => used.some((d) => d.getFirstAncestor((a) => a === member))));
    clusters = [...clusters.filter((c) => !linked.includes(c)), [...linked.flat(), s]];
  }
  return clusters.filter((c) => c.length > 1).map((c) => c.sort((a, b) => a.getPos() - b.getPos()));
}

const isElement = (n: Node): boolean => Node.isJsxElement(n) || Node.isJsxSelfClosingElement(n) || Node.isJsxFragment(n);

const countElements = (n: Node): number => (isElement(n) ? 1 : 0) + n.getDescendants().filter(isElement).length;

function jsxSubtrees(fn: Node): Node[] {
  return fn.getDescendants().filter((n) => {
    if (!isElement(n) || !n.getFirstAncestor((a) => isElement(a) || a === fn) || countElements(n) < MIN_ELEMENTS) return false;
    const isRoot = n.getFirstAncestor((a) => isElement(a) || a === fn) === fn;
    // An element around a single smaller subtree adds nothing to it.
    const isWrapper = n.getDescendants().some((d) => isElement(d) && countElements(d) === countElements(n) - 1 && countElements(d) >= MIN_ELEMENTS);
    return !isRoot && !isWrapper;
  });
}

/** Text of the comment right above a node, without markers or tool directives. */
function leadingComment(node: Node): string {
  const text = node
    .getLeadingCommentRanges()
    .map((r) => r.getText())
    .join('\n')
    .replace(/^\s*(?:\/\*+|\*+\/|\/\/+|\*)/gm, '')
    .replace(/\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return /^(?:eslint|@ts-|prettier|biome|istanbul|v8 |c8 |#region)/.test(text) ? '' : text;
}

/** `import("./row").Row` → `Row`. */
const withoutModulePaths = (type: string): string => type.replace(/import\("[^"]*"\)\./g, '');

function typeText(ref: VariableRef): string {
  const text = withoutModulePaths(ref.declaration.getType().getText(ref.id));
  return text.length > MAX_TYPE_TEXT ? `${text.slice(0, MAX_TYPE_TEXT)}…` : text;
}

/** The return statement that leaves the parent from inside the nodes, ignoring nested functions. */
function returnsFromParent(nodes: readonly Node[], fn: FunctionLike): boolean {
  const isFunction = (a: Node): boolean => Node.isFunctionLikeDeclaration(a) || Node.isFunctionExpression(a) || Node.isArrowFunction(a);
  return nodes.some((n) =>
    [n, ...n.getDescendantsOfKind(SyntaxKind.ReturnStatement)].some(
      (r) => Node.isReturnStatement(r) && r.getFirstAncestor(isFunction) === fn,
    ),
  );
}

type Parent = Omit<Unit, 'pkg'>;

function fragment(nodes: readonly Node[], shape: FragmentShape, fn: FunctionLike, refs: readonly VariableRef[], parent: Parent): Parent {
  const first = nodes[0] ?? fn;
  const last = nodes.at(-1) ?? first;
  const facts = scopeFacts(nodes, refs);
  const startLine = first.getStartLineNumber();
  const endLine = last.getEndLineNumber();

  const inputs = facts.free.map((r) => normalizeType(r.declaration.getType()));
  const params = facts.free.map((r) => `${r.id.getText()}: ${typeText(r)}`);
  const outputs = facts.results.map((r) => normalizeType(r.declaration.getType()));
  let returns = 'void';
  let returnText = 'void';
  if (shape === 'jsx') {
    returns = returnText = 'jsx';
  } else if (facts.results.length === 1) {
    returns = outputs[0] ?? 'void';
    returnText = facts.results.map(typeText).join('');
  } else if (facts.results.length > 1) {
    returns = `{${[...outputs].sort().join(', ')}}`;
    returnText = `{ ${facts.results.map((r) => `${r.id.getText()}: ${typeText(r)}`).join('; ')} }`;
  } else if (returnsFromParent(nodes, fn)) {
    returns = normalizeType(fn.getReturnType());
    returnText = withoutModulePaths(fn.getReturnType().getText(fn));
  }
  // Props are one object, as they are in a component's own fingerprint.
  const types = shape === 'jsx' && inputs.length > 0 ? [`{${inputs.sort().join(', ')}}`] : inputs;

  const summary = shape === 'jsx' ? '' : leadingComment(first);
  const code = shape === 'hooks' ? nodes.map((n) => n.getText()).join('\n') : first.getSourceFile().getFullText().slice(first.getStart(), last.getEnd());
  return {
    ...parent,
    id: `${parent.id}>L${startLine}-${endLine}`,
    name: `${parent.name} > lines ${startLine}-${endLine}`,
    kind: 'fragment',
    startLine,
    endLine,
    signature: `(${params.join(', ')}) => ${returnText}`,
    typeFingerprint: typeFingerprint(types.map((type) => ({ type, optional: false })), returns),
    summary,
    summarySource: isTrivialSummary(summary, '') ? 'none' : 'comment',
    code,
    bodyHash: bodyHash(code),
    reactShape: null,
    fragment: {
      parentId: parent.id,
      shape,
      freeVars: facts.free.map((r) => r.id.getText()),
      writesOuter: facts.writesOuter,
      usesThis: facts.usesThis,
    },
  };
}

/** The parts of a large unit that could stand on their own; none when it is below both limits. */
export function splitUnit(fn: FunctionLike, parent: Parent, limits: FragmentLimits): Parent[] {
  if (parent.endLine - parent.startLine + 1 < limits.minLines && complexity(fn) < limits.minComplexity) return [];
  const body = fn.getBody();
  if (!body) return [];

  const refs = variableRefs(fn);
  const statements = Node.isBlock(body) ? body.getStatements() : [];
  const work = statements.filter((s) => !Node.isReturnStatement(s));
  // A part that holds all the work is the unit itself.
  const isPart = (nodes: readonly Statement[]): boolean => !work.every((s) => nodes.includes(s));

  const groups = statementGroups(statements)
    .filter((g) => g.some((s) => !Node.isReturnStatement(s)) && isPart(g))
    .filter((g) => g.reduce((n, s) => n + countStatements(s), 0) >= MIN_STATEMENTS);
  const parts = [
    ...groups.map((nodes) => fragment(nodes, 'statements', fn, refs, parent)),
    ...hookClusters(statements, refs)
      .filter((c) => parent.kind !== 'hook' || isPart(c))
      .map((nodes) => fragment(nodes, 'hooks', fn, refs, parent)),
    ...jsxSubtrees(fn).map((node) => fragment([node], 'jsx', fn, refs, parent)),
  ];
  // Nested elements can share a line range; the outermost comes first and wins.
  const seen = new Set<string>();
  return parts.filter((p) => !seen.has(p.id) && seen.add(p.id));
}
