import { createHash } from 'node:crypto';
import { ts } from 'ts-morph';

function leaves(node: ts.Node, file: ts.SourceFile, out: string[]): void {
  if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
  const children = node.getChildren(file);
  if (children.length > 0) {
    for (const child of children) leaves(child, file, out);
    return;
  }
  const text = ts.isJsxText(node) ? node.text.replace(/\s+/g, ' ').trim() : node.getText(file);
  if (text !== '') out.push(text);
}

/**
 * sha1 of the code's tokens, so comments and formatting do not change it. The tokens come from a parse:
 * a scanner alone takes the `//` in a regex or after a template substitution for a comment.
 */
export function bodyHash(code: string): string {
  const tokens: string[] = [];
  const file = ts.createSourceFile('unit.tsx', code, ts.ScriptTarget.Latest, true);
  leaves(file, file, tokens);
  return createHash('sha1').update(tokens.join('\u0000')).digest('hex');
}
