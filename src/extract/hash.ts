import { createHash } from 'node:crypto';
import { ts } from 'ts-morph';

/** sha1 of the code's tokens, so comments and formatting do not change it. */
export function bodyHash(code: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.JSX, code);
  const tokens: string[] = [];
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push(scanner.getTokenText());
  }
  return createHash('sha1').update(tokens.join('\u0000')).digest('hex');
}
