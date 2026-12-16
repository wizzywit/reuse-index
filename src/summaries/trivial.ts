import { tokens } from '../text.js';

const FILLER = new Set(
  (
    'an the this that is are of to for and or in on by with from it its get gets set sets return returns render renders ' +
    'function component hook class method type interface object value helper util utility'
  ).split(' '),
);

const stem = (word: string): string => (word.length > 3 ? word.replace(/s$/, '') : word);

/** True when a summary says nothing the name does not, e.g. "Avatar component." for `Avatar`. */
export function isTrivialSummary(summary: string, name: string): boolean {
  // `tokens` reads ASCII only, so it cannot judge text in other scripts.
  if (/[^\p{ASCII}]/u.test(summary) && /\p{L}/u.test(summary.replace(/\p{ASCII}/gu, ''))) return false;
  const known = new Set(tokens(name).map(stem));
  return tokens(summary).every((word) => FILLER.has(word) || known.has(stem(word)));
}
