import { describe, expect, it } from 'vitest';
import { extractUnits, type ExtractedUnit } from '../src/extract/units.js';
import { memoryFile } from './helpers/project.js';

const ALWAYS = { minLines: 1, minComplexity: 1 };
const split = (code: string, limits = ALWAYS): ExtractedUnit[] =>
  extractUnits(memoryFile(code), '/', limits).filter((u) => u.kind === 'fragment');

const only = (units: readonly ExtractedUnit[]): ExtractedUnit => {
  expect(units.map((u) => u.name)).toHaveLength(1);
  const [u] = units;
  if (!u) throw new Error('no fragment');
  return u;
};

const NORMALIZER = `
export function report(rows: string[], title: string): string {
  const header = title.toUpperCase();

  // Removes duplicate rows, ignoring case.
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const row of rows) {
    const key = row.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(row);
  }

  return header + clean.join();
}`;

describe('when a unit is split', () => {
  const lines = (n: number): string =>
    `export function f(a: number): number {\n  let x = a;\n\n  const p = 1;\n  const q = 2;\n  const r = 3;\n  const s = 4;\n  x = p + q + r + s;\n\n${'  x += 1;\n\n'.repeat((n - 12) / 2)}  return x;\n\n}`;

  it('splits at 30 lines by default and not below', () => {
    expect(extractUnits(memoryFile(lines(28)), '/').filter((u) => u.kind === 'fragment')).toHaveLength(0);
    expect(extractUnits(memoryFile(lines(30)), '/').filter((u) => u.kind === 'fragment')).toHaveLength(1);
  });

  it('splits a short unit with complexity 8', () => {
    const code = (ifs: number): string =>
      `export function f(a: number): number {\n  const p = a;\n\n${'  if (p > 1) return p;\n'.repeat(ifs)}\n  return 0;\n}`;
    expect(split(code(6), { minLines: 99, minComplexity: 8 })).toHaveLength(0);
    expect(split(code(7), { minLines: 99, minComplexity: 8 })).toHaveLength(1);
  });

  it('does not split when limits are null', () => {
    expect(extractUnits(memoryFile(NORMALIZER), '/', null).map((u) => u.kind)).toEqual(['function']);
  });
});

describe('statement groups', () => {
  it('describes the group by what it reads and what is used after it', () => {
    const f = only(split(NORMALIZER));
    expect(f.id).toBe('src/mem.tsx#report>L6-13');
    expect(f.name).toBe('report > lines 6-13');
    expect(f.typeFingerprint).toBe('(string[]) -> string[]');
    expect(f.signature).toBe('(rows: string[]) => string[]');
    expect(f.summary).toBe('Removes duplicate rows, ignoring case.');
    expect(f.summarySource).toBe('comment');
    expect(f.code.startsWith('const seen')).toBe(true);
    expect(f.fragment).toEqual({
      parentId: 'src/mem.tsx#report',
      shape: 'statements',
      freeVars: ['rows'],
      writesOuter: false,
      usesThis: false,
    });
  });

  it('skips a group that is the whole body apart from its return', () => {
    expect(
      split(`export function f(a: number) {
  const b = a + 1;
  const c = b + 1;
  const d = c + 1;
  const e = d + 1;
  const g = e + 1;

  return g;
}`),
    ).toHaveLength(0);
  });

  it('skips groups under 5 statements', () => {
    expect(split(`export function f(a: number) {\n  const b = a;\n\n  const c = b;\n  const d = c;\n\n  return d;\n}`)).toHaveLength(0);
  });

  it('counts a guard clause as one statement', () => {
    expect(
      split(`export function f(a: number) {
  if (a > 1) return 1;
  const b = a;
  if (b > 2) return 2;

  const c = b;

  return c;
}`),
    ).toHaveLength(0);
  });

  it('shows type names without their module path', () => {
    const f = only(split(NORMALIZER.replace('rows: string[],', 'rows: import("./row").Row[],')));
    expect(f.signature).not.toContain('import(');
  });

  it('leaves tool directives out of the summary', () => {
    const f = only(split(NORMALIZER.replace('// Removes duplicate rows, ignoring case.', '// eslint-disable-next-line no-x')));
    expect(f.summary).toBe('');
    expect(f.summarySource).toBe('none');
  });
});

describe('scope facts', () => {
  const body = (statements: string, before = 'let total = 0;'): ExtractedUnit =>
    only(
      split(`const LIMIT = 3;
export function f(this: { k: number }, a: number, opts: { a: number }) {
  ${before}

${statements}

  return total;
}`),
    );
  const PAD = '  const p1 = 1;\n  const p2 = 2;\n  const p3 = 3;\n  const p4 = p1 + p2 + p3;\n';

  it('does not count module-level names, property names or its own variables', () => {
    const f = body(`${PAD}  console.log(LIMIT, opts.a, p4);`);
    expect(f.fragment?.freeVars).toEqual(['opts']);
  });

  it('counts shorthand properties and names used in nested functions', () => {
    const f = body(`${PAD}  console.log({ a }, () => opts);`);
    expect(f.fragment?.freeVars).toEqual(['a', 'opts']);
  });

  it.each([
    ['assignment', 'total = p4;'],
    ['compound assignment', 'total += p4;'],
    ['increment', 'total++;'],
    ['array destructuring', '[total] = [p4];'],
    ['object destructuring', '({ x: total } = { x: p4 });'],
    ['shorthand destructuring', '({ total } = { total: p4 });'],
    ['for-of target', 'for (total of [p4]) {}'],
  ])('detects a write to an outer variable by %s', (_name, statement) => {
    expect(body(`${PAD}  ${statement}`).fragment?.writesOuter).toBe(true);
  });

  it('does not call reads, property writes or local writes an outer write', () => {
    const f = body(`${PAD}  let own = total;\n  own += p4;\n  opts.a = own;`);
    expect(f.fragment?.writesOuter).toBe(false);
  });

  it('detects this, but not the this of an inner function', () => {
    expect(body(`${PAD}  console.log(() => this.k);`).fragment?.usesThis).toBe(true);
    expect(body(`${PAD}  console.log(function (this: { k: number }) { return this.k; });`).fragment?.usesThis).toBe(false);
  });
});

describe('React fragments', () => {
  it('clusters hooks that share state and leaves unrelated hooks out', () => {
    const units = split(`
declare function useState<T>(v: T): [T, (v: T) => void];
declare function useEffect(f: () => void, deps: unknown[]): void;
export function Panel({ query }: { query: string }) {
  const [page, setPage] = useState(0);
  const [theme] = useState('dark');
  useEffect(() => { setPage(0); }, [query]);
  return <p className={theme}>{page}</p>;
}`);
    const f = only(units);
    expect(f.fragment?.shape).toBe('hooks');
    expect(f.fragment?.freeVars).toEqual(['query']);
    expect(f.code).toContain('setPage(0)');
    expect(f.code).not.toContain('theme');
    expect(f.typeFingerprint).toBe('(string) -> number');
  });

  it('takes JSX subtrees of 3 elements, skipping the root and plain wrappers', () => {
    const units = split(`
export function Page({ user, items }: { user: { name: string }; items: string[] }) {
  return (
    <main>
      <div>
        <header>
          <h1>{user.name}</h1>
          <img />
        </header>
      </div>
      <ul>
        {items.map((item) => (
          <li>{item}</li>
        ))}
      </ul>
    </main>
  );
}`);
    const f = only(units);
    expect(f.fragment?.shape).toBe('jsx');
    expect(f.code.startsWith('<header>')).toBe(true);
    expect(f.fragment?.freeVars).toEqual(['user']);
    expect(f.typeFingerprint).toBe('({{string}}) -> jsx');
  });
});

describe('functions inside a function', () => {
  const DEFAULTS = undefined;
  const nested = (code: string): ExtractedUnit[] => split(code, DEFAULTS).filter((u) => u.fragment?.shape === 'function');

  it('are indexed on their own, also in a small unit', () => {
    const f = only(
      nested(`export function report(rows: string[]): string[] {
  /** Trims a label and cuts it to 20 characters. */
  const shorten = (label: string): string => label.trim().slice(0, 20);
  return rows.map(shorten);
}`),
    );
    expect(f.id).toBe('src/mem.tsx#report>shorten');
    expect(f.name).toBe('report > shorten');
    expect(f.signature).toBe('const shorten = (label: string): string');
    expect(f.typeFingerprint).toBe('(string) -> string');
    expect(f.summary).toBe('Trims a label and cuts it to 20 characters.');
    expect(f.code).toBe('const shorten = (label: string): string => label.trim().slice(0, 20);');
    expect(f.fragment).toEqual({ parentId: 'src/mem.tsx#report', shape: 'function', freeVars: [], writesOuter: false, usesThis: false });
  });

  it('covers declarations, deeper levels and methods', () => {
    const ids = nested(`export function outer(a: string) {
  function first(x: string) { return x.trim(); }
  if (a) { const second = function (x: string) { return first(x); }; second(a); }
}
export class Box {
  run(a: string) { const third = (x: number) => x * 2; return third(a.length); }
}`).map((u) => u.id);
    expect(ids).toContain('src/mem.tsx#outer>first');
    expect(ids).toContain('src/mem.tsx#Box.run>third');
  });

  it('lists what it uses from the function around it', () => {
    const f = only(
      nested(`export function outer(limit: number) {
  const check = (n: number) => {
    const a = n + 1;
    const b = a * 2;
    const c = b - 3;
    const d = c / 4;
    return d > limit;
  };
  return check;
}`),
    );
    expect(f.fragment?.freeVars).toEqual(['limit']);
  });

  it('leaves out small handlers that only make sense where they are', () => {
    expect(
      nested(`export function Panel() {
  const [open, setOpen] = useState(false);
  const toggle = () => setOpen(!open);
  const close = () => { window.close(); };
  const pick = (id: string) => setOpen(id === 'x');
  return <button onClick={toggle} onBlur={close} onFocus={() => pick('x')} />;
}
declare function useState<T>(v: T): [T, (v: T) => void];`),
    ).toEqual([]);
  });
});

describe('a body without blank lines', () => {
  const dense = NORMALIZER.replace(/\n\n/g, '\n');

  it('is split at its comments', () => {
    const f = only(split(dense));
    expect(f.code.startsWith('const seen')).toBe(true);
    expect(f.code.trimEnd().endsWith('}')).toBe(true);
    expect(f.signature).toBe('(rows: string[]) => string[]');
  });

  it('is split around a loop and the variables it fills when it has no comments', () => {
    const f = only(split(dense.replace('  // Removes duplicate rows, ignoring case.\n', '')));
    expect(f.code.startsWith('const seen')).toBe(true);
    expect(f.code).not.toContain('header');
    expect(f.signature).toBe('(rows: string[]) => string[]');
  });

  it('yields nothing when the loop and its variables are all there is', () => {
    expect(
      split(`export function unique(rows: string[]): string[] {
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const row of rows) {
    const key = row.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(row);
  }
  return clean;
}`),
    ).toEqual([]);
  });
});
