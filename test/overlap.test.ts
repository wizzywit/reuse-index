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

describe('createOverlap, for code without a name of its own', () => {
  const overlap = createOverlap([
    { id: 'copy', code: 'function flag(user) { const size = window.devicePixelRatio * WIDTH; return images.getUrl(user, { size, tag: user.imageTag }); }' },
    { id: 'huge', code: `function page() { window.devicePixelRatio; images.getUrl(); WIDTH; ${Array.from({ length: 60 }, (_, i) => `step${i}();`).join(' ')} }` },
    { id: 'other', code: 'function list(user) { return user.items; }' },
  ]);
  const added = 'const size = window.devicePixelRatio * WIDTH; setUrl(images.getUrl(user, { size, tag: user.imageTag }));';

  it('prefers a unit with the same names over a large one that has them among many others', () => {
    const { copy = 0, huge = 0, other = 0 } = Object.fromEntries(overlap.contained(added));
    expect(copy).toBeGreaterThan(0.5);
    expect(huge).toBeLessThan(0.4);
    expect(other).toBeLessThan(0.1);
  });

  it('trusts a match more the more names it rests on', () => {
    const names = (n: number): string => Array.from({ length: n }, (_, i) => `name${i}`).join(' + ');
    const units = createOverlap([{ id: 'small', code: names(2) }, { id: 'large', code: `${names(40)} + large` }, { id: 'x', code: 'x' }]);
    const same = (code: string, id: string): number => units.contained(code).get(id) ?? 0;
    expect(same(names(2), 'small')).toBeCloseTo(2 / 3);
    expect(same(`${names(40)} + large`, 'large')).toBeCloseTo(41 / 42);
    expect(same('x', 'x')).toBeCloseTo(1 / 2);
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
