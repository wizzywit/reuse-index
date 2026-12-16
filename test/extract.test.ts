import { describe, expect, it } from 'vitest';
import { bodyHash } from '../src/extract/hash.js';
import { extractUnits } from '../src/extract/units.js';
import { FIXTURE, fixtureFile, memoryFile } from './helpers/project.js';

const unitsOf = (rel: string) => extractUnits(fixtureFile(rel), FIXTURE);
const byName = (rel: string, name: string) => {
  const u = unitsOf(rel).find((x) => x.name === name);
  if (!u) throw new Error(`${name} not found in ${rel}`);
  return u;
};

describe('extractUnits', () => {
  it('extracts kinds, export state and JSDoc summaries', () => {
    const h = byName('packages/utils/src/time.ts', 'humanizeMs');
    expect(h.kind).toBe('function');
    expect(h.exported).toBe(true);
    expect(h.summary).toBe("Formats a millisecond duration as '2h 5m'.");
    expect(h.summarySource).toBe('jsdoc');
    expect(byName('packages/ui/src/Avatar.tsx', 'Avatar').kind).toBe('component');
    expect(byName('packages/ui/src/useToggle.ts', 'useToggle').kind).toBe('hook');
    const pad = byName('packages/utils/src/time.ts', 'pad2');
    expect(pad.exported).toBe(false);
    expect(pad.summarySource).toBe('none');
    expect(byName('packages/utils/src/time.ts', 'clock').kind).toBe('function');
  });

  it('marks deprecated units and their replacement', () => {
    const t = byName('packages/utils/src/strings.ts', 'toSlug');
    expect(t.deprecated).toBe(true);
    expect(t.replacement).toBe('slugify');
    expect(byName('packages/utils/src/strings.ts', 'slugify').deprecated).toBe(false);
  });

  it('builds ids and line ranges', () => {
    const h = byName('packages/utils/src/time.ts', 'humanizeMs');
    expect(h.id).toBe('packages/utils/src/time.ts#humanizeMs');
    expect(h.file).toBe('packages/utils/src/time.ts');
    expect(h.startLine).toBe(2);
    expect(h.endLine).toBe(6);
  });

  it('extracts classes, methods and types', () => {
    const units = unitsOf('apps/web/src/pages/Report.tsx');
    expect(units.find((u) => u.name === 'ReportStore')?.kind).toBe('class');
    expect(units.find((u) => u.id.endsWith('#ReportStore.add'))?.kind).toBe('method');
    expect(units.find((u) => u.name === 'ReportRow')?.kind).toBe('type');
    expect(units.find((u) => u.name === 'ReportPage')?.kind).toBe('component');
  });
});

describe('export state', () => {
  it.each([
    ['an export list', 'const a = () => 1;\nexport { a };', true],
    ['a default export', 'const a = () => 1;\nexport default a;', true],
    ['no export', 'const a = () => 1;', false],
  ])('sees %s', (_name, code, exported) => {
    const [unit] = extractUnits(memoryFile(code), '/');
    expect(unit?.exported).toBe(exported);
  });
});

describe('recursive types', () => {
  it('extracts a unit whose parameter type contains itself through arrays and unions', () => {
    const units = extractUnits(
      memoryFile(
        'type Json = string | null | Json[] | [Json] | { [k: string]: Json };\nexport function walk(j: Json): number { return j === null ? 0 : 1; }',
      ),
      '/',
    );
    expect(units.find((u) => u.name === 'walk')?.typeFingerprint).toMatch(/^\(.+\) -> number$/);
  });
});

describe('bodyHash', () => {
  it.each([
    ['after a regex with an escaped slash', "s.replace(/\\//g, '-')", "s.replace(/\\//g, '-').slice(0, 3)"],
    ['after a regex class with slashes', 'x = /[//]/.test(a)', 'x = /[//]/.test(b)'],
    ['after a template substitution', '`${P}://x.com/users/${id}`', '`${P}://x.com/orders/${id}`'],
    ['in JSX text with slashes', 'const a = <p>http://a.com</p>', 'const a = <p>http://b.com</p>'],
  ])('sees a change %s', (_name, a, b) => {
    expect(bodyHash(a)).not.toBe(bodyHash(b));
  });

  it('ignores comments and whitespace but not content', () => {
    const a = 'function f(a) { return a + 1; }';
    const b = 'function f(a) {\n  // add one\n  return a + 1; /* done */\n}';
    expect(bodyHash(a)).toBe(bodyHash(b));
    expect(bodyHash(a)).not.toBe(bodyHash('function f(a) { return a + 2; }'));
  });
});
