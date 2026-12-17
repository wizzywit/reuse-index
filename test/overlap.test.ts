import { describe, expect, it } from 'vitest';
import { codeWords, createOverlap } from '../src/search/overlap.js';

describe('codeWords', () => {
  it('takes identifiers and short strings, and leaves out keywords, comments and long texts', () => {
    const code = `/* note */ export function show(Item) { // todo
  return translate('EndsAt', "a sentence for people that is much longer than any name in the code would be") + Item.RunTime;
}`;
    expect([...codeWords(code)].sort()).toEqual(["'endsat", 'item', 'runtime', 'show', 'translate']);
  });

  it('copes with code that does not parse', () => {
    expect(() => codeWords("const a = `${; 'x")).not.toThrow();
    expect(codeWords('')).toEqual(new Set());
  });
});

describe('createOverlap', () => {
  const overlap = createOverlap([
    { id: 'box', code: 'const box = (text) => sanitize(markdown(text));' },
    { id: 'copy', code: 'const other = (value) => sanitize(markdown(value));' },
    { id: 'a', code: 'const a = (text) => upper(text);' },
    { id: 'b', code: 'const b = (text) => lower(text);' },
    { id: 'c', code: 'const c = (text) => trim(text);' },
  ]);

  it('is 1 for the same names and absent without a shared one', () => {
    const scores = overlap.scores('const box = (text) => sanitize(markdown(text));');
    expect(scores.get('box')).toBeCloseTo(1);
    expect(overlap.scores('const z = q(w);').size).toBe(0);
  });

  it('counts a rare name more than a common one', () => {
    const scores = overlap.scores('const note = (text) => sanitize(markdown(text));');
    expect(scores.get('copy') ?? 0).toBeGreaterThan(0.2);
    expect(scores.get('a') ?? 0).toBeLessThan(0.1);
  });

  it('lowers the score for names the code has and the unit does not', () => {
    const near = overlap.scores('const n = (text) => sanitize(markdown(text));').get('box') ?? 0;
    const far = overlap.scores('const n = (text) => sanitize(markdown(text), parse(links), open(tab));').get('box') ?? 0;
    expect(far).toBeLessThan(near);
  });
});
