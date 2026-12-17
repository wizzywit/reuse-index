import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { checkEdit } from '../src/hooks/check.js';
import { editOf, newDeclarations } from '../src/hooks/declarations.js';
import { createService, type Service } from '../src/service/service.js';
import type { Candidate } from '../src/types.js';
import { sampleRepo } from './helpers/repo.js';
import { makeUnit } from './helpers/units.js';

const names = (before: string, after: string, file = 'src/a.tsx'): string[] =>
  newDeclarations({ file, before, after }).map((d) => `${d.kind} ${d.name}${d.exported ? ' exported' : ''}`);

describe('newDeclarations', () => {
  it('lists functions, components, hooks, classes and exported types that were not there before', () => {
    expect(
      names(
        'export function old() { return 1; }',
        `export function old() { return 2; }
export const fmt = (n: number) => String(n);
function helper() {}
export function Card() { return <div />; }
export function useThing() { return 1; }
export class Store {}
export interface Row { id: string }
interface CardProps { a: string }
const LIMIT = 3;`,
      ),
    ).toEqual(['function fmt exported', 'function helper', 'component Card exported', 'hook useThing exported', 'class Store exported', 'type Row exported']);
  });

  it('sees exports made by an export list', () => {
    expect(names('', 'const a = () => 1;\nexport { a };')).toEqual(['function a exported']);
  });

  it('keeps the doc comment, signature and code', () => {
    const [d] = newDeclarations({ file: 'a.ts', before: '', after: '/** Adds one. */\nexport function inc(n: number): number {\n  return n + 1;\n}' });
    expect(d).toMatchObject({ summary: 'Adds one.', signature: 'export function inc(n: number): number' });
    expect(d?.code).toContain('return n + 1');
  });

  const BLOCK = `  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of rows) {
    if (seen.has(r)) continue;
    seen.add(r);
    out.push(r);
  }
`;
  it('reports a new block of logic inside an existing function', () => {
    const before = 'export function f(rows: string[]) {\n  const a = 1;\n\n  return rows;\n}';
    const after = `export function f(rows: string[]) {\n  const a = 1;\n\n${BLOCK}\n  return out;\n}`;
    const [d, ...rest] = newDeclarations({ file: 'a.ts', before, after });
    expect(rest).toEqual([]);
    expect(d).toMatchObject({ kind: 'block', name: 'f', exported: false });
    expect(d?.code).toContain('seen.add');
  });

  it('reports logic added inside a callback, and elements added to a component', () => {
    const before = `export function Osd({ item }: Props) {
  const ref = useRef(null);
  return (
    <div>
      <Title item={item} />
    </div>
  );
}`;
    const logic = `  const onFavorite = useCallback(() => {
    setPending(true);
    api.updateFavoriteStatus(userId, item.Id, !isFavorite)
      .then((data) => setFavorite(data.IsFavorite))
      .catch((err) => console.error(err))
      .finally(() => setPending(false));
  }, [item.Id]);
`;
    const elements = `      <IconButton
        icon="favorite"
        onClick={onFavorite}
        disabled={isPending}
        title={translate('Favorite')}
      />
`;
    const after = before.replace('  return (', `${logic}  return (`).replace('    </div>', `${elements}    </div>`);
    const found = newDeclarations({ file: 'a.tsx', before, after });
    expect(found.map((d) => `${d.kind} ${d.name}`)).toEqual(['block Osd', 'block Osd']);
    expect(found[0]?.code).toContain('updateFavoriteStatus');
    expect(found[1]?.code).toContain('<IconButton');
    expect(found[0]?.code).not.toContain('useRef');
  });

  it('splits a long addition at blank lines, when each part is large enough', () => {
    const part = (n: string): string => [1, 2, 3, 4, 5].map((i) => `  step${n}${i}();`).join('\n');
    const before = 'export function f() {\n  start();\n}';
    const codes = (added: string): string[] =>
      newDeclarations({ file: 'a.ts', before, after: before.replace('  start();', `  start();\n${added}`) }).map((d) => d.code);
    expect(codes(`${part('A')}\n\n${part('B')}`)).toEqual([expect.stringMatching(/stepA5/), expect.stringMatching(/stepB5/)]);
    expect(codes(`${part('A')}\n\n  last();`)).toEqual([expect.stringContaining('last()')]);
  });

  it('reads a component that loads code on demand', () => {
    // Without its imports the code is no module, and TypeScript then fails on JSX next to import().
    const before = "const Menu = () => {\n  const lib = useMemo(async () => (await import('./lib')).default, []);\n  return <div>{lib}</div>;\n};";
    expect(names('', before)).toEqual(['component Menu']);
    expect(names(before, before.replace('  return', '  const a = one();\n  const b = two(a);\n  const c = three(b);\n  const d = four(c);\n  five(d);\n  return'))).toEqual(['block Menu']);
  });

  it('does not report a block for a small change to existing logic', () => {
    const before = `export function f(rows: string[]) {\n  const a = 1;\n\n${BLOCK}\n  return out;\n}`;
    expect(names(before, before.replace('out.push(r)', 'out.push(r.trim())'))).toEqual([]);
  });

  it('reads .ts code that would not parse as .tsx', () => {
    const after = 'export const id = <T>(x: T): T => x;\nexport const g = <any>globalThis;\nexport function real(n: number): number { return n; }\n';
    expect(names('', after, 'src/a.ts')).toEqual(['function id exported', 'function real exported']);
  });

  it('copes with code that does not parse', () => {
    expect(() => names('', 'export function (')).not.toThrow();
  });
});

describe('editOf', () => {
  const { root } = sampleRepo();
  const file = path.join(root, 'packages/utils/src/strings.ts');

  it('applies an Edit to the file on disk', () => {
    const edit = editOf(root, { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'export function slugify', new_string: 'export function makeSlug' } });
    expect(edit?.file).toBe('packages/utils/src/strings.ts');
    expect(edit?.after).toContain('makeSlug(input');
    expect(edit?.before).toContain('slugify(input');
  });

  it('applies a multi-line Edit to a file with Windows line endings', () => {
    const crlf = path.join(root, 'packages/utils/src/crlf.ts');
    writeFileSync(crlf, 'export const a = 1;\r\nexport const b = 2;\r\n');
    const edit = editOf(root, { tool_name: 'Edit', tool_input: { file_path: crlf, old_string: 'a = 1;\nexport const b', new_string: 'a = 1;\nexport const c' } });
    expect(edit).toMatchObject({ before: 'export const a = 1;\nexport const b = 2;\n', after: 'export const a = 1;\nexport const c = 2;\n' });
  });

  it('replaces literally and everywhere with replace_all', () => {
    const edit = editOf(root, { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'string', new_string: '$&', replace_all: true } });
    expect(edit?.after).not.toContain('string');
    expect(edit?.after).toContain('$&');
  });

  it('treats a Write to a new file as all new', () => {
    const edit = editOf(root, { tool_name: 'Write', tool_input: { file_path: path.join(root, 'packages/ui/src/New.tsx'), content: 'x' } });
    expect(edit).toEqual({ file: 'packages/ui/src/New.tsx', before: '', after: 'x' });
  });

  it('ignores other tools, files outside the repo and edits that cannot apply', () => {
    expect(editOf(root, { tool_name: 'Bash', tool_input: { command: 'ls' } })).toBeNull();
    expect(editOf(root, { tool_name: 'Write', tool_input: { file_path: '/elsewhere/a.ts', content: 'x' } })).toBeNull();
    expect(editOf(root, { tool_name: 'Edit', tool_input: { file_path: file, old_string: 'not there', new_string: 'x' } })).toBeNull();
  });
});

const candidate: Candidate = {
  ...makeUnit({ id: 'src/old.ts#aOld', name: 'aOld', file: 'src/old.ts' }),
  importPath: './old',
  importName: 'aOld',
  score: 0.7,
  verdict: 'reuse',
  parts: { semantic: 0.7, fingerprint: 0, keyword: 0 },
};

describe('checkEdit', () => {
  const TWIN = `/** Humanize a duration in milliseconds as text. */
export function humanizeDuration(ms: number, opts?: { short: boolean }): string {
  return String(ms) + String(opts);
}
`;
  const withService = async (overrides: Partial<Config>, run: (s: Service, root: string) => Promise<void>): Promise<void> => {
    const { root, config } = sampleRepo();
    const service = createService({ ...config, ...overrides });
    await service.reindex();
    try {
      await run(service, root);
    } finally {
      service.dispose();
    }
  };
  const write = (root: string, rel: string, content: string, session = 's1') => ({
    session_id: session,
    tool_name: 'Write',
    tool_input: { file_path: path.join(root, rel), content },
  });

  it('gives existing candidates for a new declaration', async () => {
    await withService({}, async (s, root) => {
      const r = await s.check(write(root, 'packages/ui/src/fmt.ts', TWIN));
      expect(r.decision).toBe('inject');
      expect(r.text).toContain('humanizeDuration');
      expect(r.text).toContain('humanizeMs');
      expect(r.text).toContain('@sample/utils/src/time');
      expect(r.text).toContain('verdict: reuse');
      expect(r.text.length).toBeLessThan(1800);
    });
  });

  it('is silent without new declarations, without matches, for excluded files and for other languages', async () => {
    await withService({ floorScore: 0.5 }, async (s, root) => {
      const silent = { decision: 'silent', text: '' };
      const strings = readFileSync(path.join(root, 'packages/utils/src/strings.ts'), 'utf8');
      expect(await s.check(write(root, 'packages/utils/src/strings.ts', `${strings}\nconst x = 1;\n`))).toEqual(silent);
      expect(await s.check(write(root, 'packages/ui/src/q.ts', 'export function quantumEntanglement(): void {}'))).toEqual(silent);
      expect(await s.check(write(root, 'packages/ui/src/fmt.test.ts', TWIN))).toEqual(silent);
      expect(await s.check(write(root, 'packages/ui/fmt.py', TWIN))).toEqual(silent);
    });
  });

  it('does not match a unit against itself', async () => {
    await withService({}, async (s, root) => {
      const time = readFileSync(path.join(root, 'packages/utils/src/time.ts'), 'utf8');
      const renamed = await s.check(write(root, 'packages/utils/src/time.ts', time.replaceAll('humanizeMs', 'humanizeDuration')));
      expect(renamed.text).not.toContain('humanizeMs');
    });
  });

  it('lets code through that already uses the match', async () => {
    await withService({ hooks: { mode: 'gate' }, gateScore: 0.3 }, async (s, root) => {
      const body = (call: string): string => TWIN.replace('String(ms) + String(opts)', call);
      const check = async (text: string): Promise<string> => (await s.check(write(root, 'packages/ui/src/fmt.ts', text))).text;
      const path = "'@sample/utils/src/time'";
      expect(await check(TWIN)).toContain('time.ts#humanizeMs');
      for (const wrapper of [
        `import { humanizeMs } from ${path};\n${body('humanizeMs(ms, opts)')}`,
        `import { humanizeMs as base } from ${path};\n${body('base(ms, opts)')}`,
        `import * as time from ${path};\n${body('time.humanizeMs(ms, opts)')}`,
      ]) {
        expect(await check(wrapper)).not.toContain('time.ts#humanizeMs');
      }
      // Importing it is not enough.
      expect(await check(`import { humanizeMs } from ${path};\n${TWIN}`)).toContain('time.ts#humanizeMs');
    });
  });

  it('recognizes existing code by the names it uses, under another name and signature', async () => {
    // The test embedder knows nothing of meaning, so the names alone have to reach the floor.
    await withService({ floorScore: 0.15 }, async (s, root) => {
      const body = 'DOMPurify.sanitize(markdownIt({ html: true }).render(text))';
      writeFileSync(path.join(root, 'packages/ui/src/RichText.tsx'), `export const RichText = ({ text }: { text: string }) => <div dangerouslySetInnerHTML={{ __html: ${body} }} />;\n`);
      await s.reindex();
      const code = `export function loginNotice(source: string | null): string {\n  return ${body.replace('text', "source ?? ''")};\n}\n`;
      const r = await s.check(write(root, 'packages/ui/src/notice.ts', code));
      expect(r.text.split('\n')[1]).toContain('RichText from "./RichText"');
    });
  });

  it('compares types with types only', async () => {
    await withService({ floorScore: 0.01 }, async (s, root) => {
      writeFileSync(path.join(root, 'packages/ui/src/money.ts'), 'export interface Money { cents: number; currency: string }\nexport function showMoney(m: Money): string { return m.currency + m.cents; }\n');
      await s.reindex();
      const type = await s.check(write(root, 'packages/ui/src/price.ts', 'export interface Price { cents: number; currency: string }'));
      expect(type.text).toContain('#Money');
      expect(type.text).not.toContain('#showMoney');
      const fn = await s.check(write(root, 'packages/ui/src/price.ts', 'export function price(m: { cents: number; currency: string }): string { return m.currency + m.cents; }'));
      expect(fn.text).toContain('#showMoney');
      expect(fn.text).not.toMatch(/#Money\b/);
    });
  });

  it('answers with what it found so far when time runs out', async () => {
    const { config } = sampleRepo();
    const after = ['a', 'b', 'c', 'd', 'e'].map((n) => `export function ${n}One() { return ${n}; }`).join('\n');
    const asked: string[] = [];
    const r = await checkEdit({ file: 'src/new.ts', before: '', after }, config, {
      find: async ({ text }) => {
        asked.push(text);
        await new Promise((done) => setTimeout(done, 300));
        return asked.length === 1 ? [candidate] : [];
      },
      isAcknowledged: () => false,
      onBlock: () => undefined,
    });
    // The hook gives up after a second, and then nothing would be shown.
    expect(asked.length).toBeLessThan(5);
    expect(r.text).toContain('old.ts#aOld');
  });

  it('shows the same advice once per session', async () => {
    await withService({}, async (s, root) => {
      const input = write(root, 'packages/ui/src/fmt.ts', TWIN);
      expect((await s.check(input)).decision).toBe('inject');
      expect((await s.check(input)).decision).toBe('silent');
      expect((await s.check({ ...input, session_id: 's2' })).decision).toBe('inject');
    });
  });

  it('is off when configured', async () => {
    await withService({ hooks: { mode: 'off' } }, async (s, root) => {
      expect((await s.check(write(root, 'packages/ui/src/fmt.ts', TWIN))).decision).toBe('silent');
    });
  });

  it('never blocks in advise mode', async () => {
    await withService({ gateScore: 0.3 }, async (s, root) => {
      expect((await s.check(write(root, 'packages/ui/src/fmt.ts', TWIN))).decision).toBe('inject');
    });
  });

  it('finds a unit the agent just wrote once it was reindexed', async () => {
    await withService({}, async (s, root) => {
      mkdirSync(path.join(root, 'packages/ui/src'), { recursive: true });
      writeFileSync(path.join(root, 'packages/ui/src/flag.ts'), '/** Country flag emoji from an iso code. */\nexport function flagEmoji(iso: string): string { return iso; }\n');
      await s.reindex(['packages/ui/src/flag.ts']);
      const [top] = await s.find({ intent: 'country flag emoji from iso code' });
      expect(top?.name).toBe('flagEmoji');
    });
  });
});

describe('service status', () => {
  it('counts files that changed since the last build', async () => {
    const { root, config } = sampleRepo();
    const s = createService(config);
    expect(s.status()).toEqual({ indexed: false, hint: 'run npx reuse-index build' });
    await s.reindex();
    expect(s.status()).toMatchObject({ indexed: true, staleFiles: 0 });
    writeFileSync(path.join(root, 'packages/utils/src/strings.ts'), 'export const a = () => 1;\n');
    writeFileSync(path.join(root, 'packages/utils/src/extra.ts'), 'export const b = () => 1;\n');
    expect(s.status()).toMatchObject({ staleFiles: 2 });
    s.dispose();
  });

  it('does not index files outside the repo', async () => {
    const { config } = sampleRepo();
    const other = sampleRepo();
    const s = createService(config);
    await s.reindex();
    const outside = path.join(other.root, 'packages/utils/src/time.ts');
    expect((await s.reindex([path.relative(config.root, outside), outside])).filesScanned).toBe(0);
    s.dispose();
  });

  it('keeps the index folder out of git', async () => {
    const { root, config } = sampleRepo();
    const s = createService(config);
    await s.reindex();
    expect(readFileSync(path.join(root, '.reuse-index/.gitignore'), 'utf8')).toBe('*\n');
    s.dispose();
  });
});
