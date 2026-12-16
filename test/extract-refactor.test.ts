import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { extractFragment, ExtractError } from '../src/refactor/extract.js';
import { createService } from '../src/service/service.js';
import { sampleRepo } from './helpers/repo.js';

const REL = 'packages/utils/src/report.ts';
const ID = `${REL}#buildReport>L5-12`;
const SOURCE = `export function buildReport(rows: string[], title: string): string {
  const header = title.toUpperCase();

  // Removes duplicate rows, ignoring letter case.
  const seen = new Set<string>();
  const clean: string[] = [];
  for (const row of rows) {
    const key = row.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    clean.push(row);
  }

  return header + clean.join();
}
`;
const TEST = "import { buildReport } from './report';\nexport const t = buildReport([], '');\n";

async function repo(source = SOURCE, test: string | null = TEST) {
  const { root, config } = sampleRepo();
  const file = path.join(root, REL);
  writeFileSync(file, source);
  if (test !== null) writeFileSync(path.join(root, 'packages/utils/src/report.test.ts'), test);
  const cfg = { ...config, fragments: { minLines: 10, minComplexity: 8 } };
  writeFileSync(path.join(root, 'reuse-index.config.json'), JSON.stringify({ model: 'hash', dims: 64, fragments: cfg.fragments }));
  const s = createService(cfg);
  await s.reindex();
  s.dispose();
  return { root, config: cfg, file, text: () => readFileSync(file, 'utf8') };
}

describe('extractFragment', () => {
  it('previews without changing the file', async () => {
    const { config, text } = await repo();
    const r = extractFragment(config, ID, { name: 'uniqueRows' });
    expect(r.applied).toBe(false);
    expect(r.gate).toEqual({ passed: true, reasons: [] });
    expect(r.result).toContain('const clean: string[] = uniqueRows(rows)');
    expect(r.result).toContain('function uniqueRows(rows: string[])');
    expect(r.testedBy).toEqual(['packages/utils/src/report.test.ts']);
    expect(text()).toBe(SOURCE);
  });

  it('applies the refactor and can export the new function', async () => {
    const { config, text } = await repo();
    const r = extractFragment(config, ID, { name: 'uniqueRows', apply: true, export: true });
    expect(r.applied).toBe(true);
    expect(text()).toBe(r.result);
    expect(text()).toContain('export function uniqueRows(rows: string[])');
    expect(text()).not.toContain('newFunction');
  });

  it.each([
    ['no test covers the parent', SOURCE, null, /no test/],
    ['it writes an outer variable', SOURCE.replace('const header', 'let count = 0;\n  const header').replace('clean.push(row);', 'count++;'), TEST, /assigns/],
    [
      'it reads more than 3 variables',
      SOURCE.replace('title: string)', 'title: string, b: string, c: string, d: string)').replace('clean.push(row);', 'clean.push(row + b + c + d);'),
      TEST,
      /more than 3/,
    ],
    [
      'the result has new type errors',
      SOURCE.replace('const header = title.toUpperCase();', 'interface Local { key: string }\n  const header = title.toUpperCase();\n  const wrap = (key: string): Local => ({ key });').replace(
        'clean.push(row);',
        'clean.push(wrap(row).key);',
      ),
      TEST,
      /type error.*Local/,
    ],
  ])('refuses to apply when %s, and still shows the result', async (_name, source, test, reason) => {
    const { config, text, root } = await repo(source, test);
    const service = createService({ ...config, floorScore: 0 });
    const found = (await service.find({ intent: 'removes duplicate rows ignoring letter case' })).find((c) => c.fragment);
    service.dispose();
    expect(root).not.toBe('');
    const r = extractFragment(config, found?.id ?? '', { name: 'uniqueRows', apply: true });
    expect(r.applied).toBe(false);
    expect(r.gate.passed).toBe(false);
    expect(r.gate.reasons.join()).toMatch(reason);
    expect(r.result).toContain('uniqueRows(');
    expect(text()).toBe(source);
  });

  it('changes nothing but the extracted code', async () => {
    const { config, text } = await repo(`${SOURCE}\n// newFunction stays\nexport const KIND = 'newFunction';\n`);
    expect(extractFragment(config, ID, { name: 'uniqueRows', apply: true }).applied).toBe(true);
    expect(text()).toContain("// newFunction stays\nexport const KIND = 'newFunction';");
    expect(text()).toContain('function uniqueRows(');
  });

  it('refuses when the file changed since indexing', async () => {
    const { config, file } = await repo();
    writeFileSync(file, `// new line\n${SOURCE}`);
    expect(() => extractFragment(config, ID, { name: 'x' })).toThrow(/changed since/);
  });

  it('refuses unknown ids, whole units and unusable names', async () => {
    const { config } = await repo();
    expect(() => extractFragment(config, 'nope', { name: 'x' })).toThrow(ExtractError);
    expect(() => extractFragment(config, `${REL}#buildReport`, { name: 'x' })).toThrow(/whole unit/);
    for (const name of ['1x', 'a b', 'class', 'buildReport', 'seen']) {
      expect(() => extractFragment(config, ID, { name }), name).toThrow(/name/);
    }
  });

  it('leaves moving a function out of another one to a person', async () => {
    const { config, text } = await repo('export function outer(a: string): string {\n  const tidy = (s: string): string => s.trim();\n  return tidy(a);\n}\n');
    const before = text();
    expect(() => extractFragment(config, `${REL}#outer>tidy`, { name: 'tidyText', apply: true })).toThrow(/move "tidy" to the top level by hand/);
    expect(text()).toBe(before);
  });

  it('runs from the command line', async () => {
    const { root, text } = await repo();
    const lines: string[] = [];
    expect(await runCli(['extract', ID, '--name', 'uniqueRows', '--root', root, '--apply'], (t) => lines.push(t))).toBe(0);
    expect(JSON.parse(lines.join(''))).toMatchObject({ applied: true });
    expect(text()).toContain('function uniqueRows');
    expect(await runCli(['extract', ID, '--root', root], (t) => lines.push(t))).toBe(2);
  });
});
