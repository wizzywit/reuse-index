import { Node, SyntaxKind, type Type } from 'ts-morph';
import { jaccard, normalizeType } from './fingerprint.js';
import type { FunctionLike } from './fragments.js';

/** What makes two components or two hooks alike apart from their names. Lists are sorted. */
export type ReactShape =
  | {
      kind: 'component';
      /** Normalized prop types, optional ones marked with `?`. */
      props: string[];
      /** First element it returns. */
      root: string | null;
      /** Components it renders, such as design-system primitives. */
      renders: string[];
    }
  | { kind: 'hook'; state: string[]; effects: number; returns: string[] };

function memberTypes(type: Type, at: Node): string[] {
  return type
    .getProperties()
    .map((p) => {
      const optional = p.isOptional();
      return (optional ? '?' : '') + normalizeType(p.getTypeAtLocation(at), 1, { dropUndefined: optional });
    })
    .sort();
}

const calls = (fn: Node, name: RegExp): Node[] =>
  fn.getDescendantsOfKind(SyntaxKind.CallExpression).filter((c) => name.test(c.getExpression().getText()));

function componentShape(fn: FunctionLike): ReactShape {
  const [props] = fn.getParameters();
  const tags = fn
    .getDescendants()
    .flatMap((n) => (Node.isJsxOpeningElement(n) || Node.isJsxSelfClosingElement(n) ? [n.getTagNameNode().getText()] : []));
  return {
    kind: 'component',
    props: props ? memberTypes(props.getType(), props) : [],
    root: tags[0] ?? null,
    renders: [...new Set(tags.filter((t) => /^[A-Z]/.test(t)))].sort(),
  };
}

function hookShape(fn: FunctionLike): ReactShape {
  const state = calls(fn, /^(?:React\.)?use(?:State|Reducer)$/).map((call) => {
    const declaration = call.getParent();
    const binding = Node.isVariableDeclaration(declaration) ? declaration.getNameNode() : undefined;
    const first = Node.isArrayBindingPattern(binding) ? binding.getElements()[0] : undefined;
    return first && Node.isBindingElement(first) ? normalizeType(first.getType()) : 'unknown';
  });
  const type = fn.getReturnType();
  let returns = [normalizeType(type)];
  if (type.isTuple()) returns = type.getTupleElements().map((t) => normalizeType(t));
  else if (type.isObject() && !type.isArray() && type.getCallSignatures().length === 0) returns = memberTypes(type, fn);
  return {
    kind: 'hook',
    state: state.sort(),
    effects: calls(fn, /^(?:React\.)?use(?:Layout|Insertion)?Effect$/).length,
    returns: returns.sort(),
  };
}

export function reactShape(kind: string, fn: FunctionLike): ReactShape | null {
  if (kind === 'component') return componentShape(fn);
  return kind === 'hook' ? hookShape(fn) : null;
}

/** 0..1 similarity of two shapes; 0 for a component and a hook. */
export function reactCompat(a: ReactShape, b: ReactShape): number {
  if (a.kind === 'component' && b.kind === 'component') {
    return 0.5 * jaccard(a.props, b.props) + 0.2 * Number(a.root === b.root) + 0.3 * jaccard(a.renders, b.renders);
  }
  if (a.kind === 'hook' && b.kind === 'hook') {
    const sameEffects = a.effects > 0 === b.effects > 0;
    return 0.35 * jaccard(a.state, b.state) + 0.15 * Number(sameEffects) + 0.5 * jaccard(a.returns, b.returns);
  }
  return 0;
}
