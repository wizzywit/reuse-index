import { ts } from 'ts-morph';

/** Longer strings are text for people, not names the code depends on. */
const MAX_STRING = 60;
const MIN_STRING = 3;

/** The identifiers and short strings in a piece of code, lowercase; strings start with a quote. */
export function codeWords(code: string): Set<string> {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.JSX, code);
  const words = new Set<string>();
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    if (kind === ts.SyntaxKind.Identifier) {
      words.add(scanner.getTokenText().toLowerCase());
    } else if (kind === ts.SyntaxKind.StringLiteral || kind === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
      const value = scanner.getTokenValue();
      if (value.length >= MIN_STRING && value.length < MAX_STRING) words.add(`'${value.toLowerCase()}`);
    }
  }
  return words;
}

export interface Overlap {
  /** How much of the names in `code` and in a unit are the same, from 0 to 1; a rare name counts more. Units without a shared one are absent. */
  scores(code: string): Map<string, number>;
}

/** `isPart` marks a part of another unit in the list. Its code is there twice, which must not make its names look common. */
export function createOverlap(units: readonly { id: string; code: string; isPart?: boolean }[]): Overlap {
  const byWord = new Map<string, number[]>();
  const uses = new Map<string, number>();
  const wordsOf = units.map((unit, i) => {
    const words = codeWords(unit.code);
    for (const w of words) {
      const list = byWord.get(w);
      if (list) list.push(i);
      else byWord.set(w, [i]);
      if (!unit.isPart) uses.set(w, (uses.get(w) ?? 0) + 1);
    }
    return words;
  });
  const wholes = units.filter((u) => !u.isPart).length;
  /** Squared inverse document frequency: close to 0 for a name that is everywhere. */
  const weight = (word: string): number => Math.log((wholes + 1) / ((uses.get(word) ?? 0) + 1)) ** 2;
  const total = (words: ReadonlySet<string>): number => [...words].reduce((sum, w) => sum + weight(w), 0);
  const totals = wordsOf.map(total);

  return {
    scores(code) {
      const words = codeWords(code);
      const shared = new Map<number, number>();
      for (const w of words) for (const i of byWord.get(w) ?? []) shared.set(i, (shared.get(i) ?? 0) + weight(w));
      const own = total(words);
      const result = new Map<string, number>();
      for (const [i, sum] of shared) {
        const unit = units[i];
        const size = Math.sqrt(own * (totals[i] ?? 0));
        if (unit && size > 0) result.set(unit.id, sum / size);
      }
      return result;
    },
  };
}
