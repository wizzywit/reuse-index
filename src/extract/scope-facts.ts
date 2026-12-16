import { Node, SyntaxKind, type Identifier, type Symbol as MorphSymbol } from 'ts-morph';

/** A use of a variable that is declared in the same file. */
export interface VariableRef {
  id: Identifier;
  declaration: Node;
  write: boolean;
}

export interface ScopeFacts {
  /** Variables of the enclosing function the nodes use, in order of first use. Module-level names are not listed. */
  free: VariableRef[];
  /** Variables declared inside the nodes and used after them. */
  results: VariableRef[];
  writesOuter: boolean;
  usesThis: boolean;
}

function isFunctionLike(node: Node): boolean {
  return (
    Node.isFunctionDeclaration(node) ||
    Node.isFunctionExpression(node) ||
    Node.isArrowFunction(node) ||
    Node.isMethodDeclaration(node) ||
    Node.isConstructorDeclaration(node) ||
    Node.isGetAccessorDeclaration(node) ||
    Node.isSetAccessorDeclaration(node)
  );
}

function isAssignment(node: Node): boolean {
  const operator = Node.isBinaryExpression(node) ? node.getOperatorToken().getKind() : undefined;
  return operator !== undefined && operator >= SyntaxKind.FirstAssignment && operator <= SyntaxKind.LastAssignment;
}

/** True when the identifier is assigned to, directly or inside a destructuring pattern. */
function isWrite(id: Identifier): boolean {
  let target: Node = id;
  for (let parent = id.getParent() as Node | undefined; parent; parent = target.getParent()) {
    if (Node.isPrefixUnaryExpression(parent) || Node.isPostfixUnaryExpression(parent)) {
      const operator = parent.getOperatorToken();
      return operator === SyntaxKind.PlusPlusToken || operator === SyntaxKind.MinusMinusToken;
    }
    if (Node.isBinaryExpression(parent)) return isAssignment(parent) && parent.getLeft() === target;
    if (Node.isForOfStatement(parent) || Node.isForInStatement(parent)) return parent.getInitializer() === target;
    const partOfPattern =
      Node.isArrayLiteralExpression(parent) ||
      Node.isObjectLiteralExpression(parent) ||
      Node.isShorthandPropertyAssignment(parent) ||
      Node.isSpreadElement(parent) ||
      Node.isSpreadAssignment(parent) ||
      Node.isParenthesizedExpression(parent) ||
      (Node.isPropertyAssignment(parent) && parent.getInitializer() === target);
    if (!partOfPattern) return false;
    target = parent;
  }
  return false;
}

function symbolOf(id: Identifier): MorphSymbol | undefined {
  const parent = id.getParent();
  return Node.isShorthandPropertyAssignment(parent) ? parent.getValueSymbol() : id.getSymbol();
}

/** Every variable use inside `root`, in source order. */
export function variableRefs(root: Node): VariableRef[] {
  const file = root.getSourceFile();
  return root.getDescendantsOfKind(SyntaxKind.Identifier).flatMap((id) => {
    const declaration = symbolOf(id)?.getValueDeclaration();
    if (declaration?.getSourceFile() !== file) return [];
    const isVariable =
      Node.isVariableDeclaration(declaration) ||
      Node.isParameterDeclaration(declaration) ||
      Node.isBindingElement(declaration) ||
      Node.isFunctionDeclaration(declaration) ||
      Node.isClassDeclaration(declaration);
    return isVariable ? [{ id, declaration, write: isWrite(id) }] : [];
  });
}

const contains = (outer: Node, inner: Node): boolean => outer.getPos() <= inner.getPos() && inner.getEnd() <= outer.getEnd();

function uniqueByDeclaration(refs: readonly VariableRef[]): VariableRef[] {
  const seen = new Set<Node>();
  return refs.filter((r) => !seen.has(r.declaration) && seen.add(r.declaration));
}

function refersToThis(node: Node): boolean {
  if (Node.isThisExpression(node) || Node.isSuperExpression(node)) return true;
  if ((isFunctionLike(node) && !Node.isArrowFunction(node)) || Node.isClassDeclaration(node) || Node.isClassExpression(node)) {
    return false;
  }
  return node.forEachChild((child) => refersToThis(child) || undefined) ?? false;
}

/** What moving `nodes` into a function of their own would involve. `refs` are all variable uses of the parent unit. */
export function scopeFacts(nodes: readonly Node[], refs: readonly VariableRef[]): ScopeFacts {
  const isInside = (n: Node): boolean => nodes.some((outer) => contains(outer, n));
  const inside = refs.filter((r) => isInside(r.id));
  const outer = inside.filter((r) => !isInside(r.declaration));
  const end = Math.max(...nodes.map((n) => n.getEnd()));
  return {
    free: uniqueByDeclaration(outer.filter((r) => r.declaration.getFirstAncestor(isFunctionLike) !== undefined)),
    results: uniqueByDeclaration(refs.filter((r) => r.id.getPos() >= end && isInside(r.declaration))),
    writesOuter: outer.some((r) => r.write),
    usesThis: nodes.some(refersToThis),
  };
}
