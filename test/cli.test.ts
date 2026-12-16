import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { sampleRepo } from './helpers/repo.js';

const capture = () => {
  const lines: string[] = [];
  return { out: (s: string) => lines.push(s), text: () => lines.join('\n') };
};

describe('cli', () => {
  it('build prints a JSON report and status prints stats', async () => {
    const { root } = sampleRepo();
    const b = capture();
    expect(await runCli(['build', '--root', root], b.out)).toBe(0);
    const report: unknown = JSON.parse(b.text());
    expect(report).toHaveProperty('unitsWritten');
    expect(report).toHaveProperty('errors');
    const s = capture();
    expect(await runCli(['status', '--root', root], s.out)).toBe(0);
    const status: unknown = JSON.parse(s.text());
    expect(status).toHaveProperty('dims', 64);
    expect(status).toHaveProperty('units');
  });

  it('returns 2 and usage for an unknown command', async () => {
    const c = capture();
    expect(await runCli(['nope'], c.out)).toBe(2);
    expect(c.text()).toMatch(/usage/i);
  });

  it('query prints candidates as JSON', async () => {
    const { root } = sampleRepo();
    await runCli(['build', '--root', root], () => undefined);
    const q = capture();
    const code = await runCli(['query', '--root', root, '--intent', 'humanize duration milliseconds', '--k', '2'], q.out);
    expect(code).toBe(0);
    const result: unknown = JSON.parse(q.text());
    expect(Array.isArray(result)).toBe(true);
    expect(result).toHaveProperty([0, 'name'], 'humanizeMs');
  });

  it('query takes the intent as plain words', async () => {
    const { root } = sampleRepo();
    await runCli(['build', '--root', root], () => undefined);
    const q = capture();
    expect(await runCli(['query', 'humanize duration', 'milliseconds', '--root', root], q.out)).toBe(0);
    expect(JSON.parse(q.text())).toHaveProperty([0, 'name'], 'humanizeMs');
  });

  it('answers --help and --version', async () => {
    for (const args of [['--help'], ['help'], []]) {
      const c = capture();
      expect(await runCli(args, c.out)).toBe(0);
      expect(c.text()).toContain('npx reuse-index init');
    }
    const v = capture();
    expect(await runCli(['--version'], v.out)).toBe(0);
    expect(v.text()).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('query without intent or code exits 2 with the validation message', async () => {
    const { root } = sampleRepo();
    await runCli(['build', '--root', root], () => undefined);
    const q = capture();
    expect(await runCli(['query', '--root', root], q.out)).toBe(2);
    expect(q.text()).toMatch(/intent or code/);
  });

  it('prints one line and exits 1 for an invalid config', async () => {
    const { root } = sampleRepo();
    writeFileSync(path.join(root, 'reuse-index.config.json'), '{ "dims": 0 }');
    const c = capture();
    expect(await runCli(['build', '--root', root], c.out)).toBe(1);
    expect(c.text()).toMatch(/^reuse-index\.config\.json: dims: .+$/);
  });
});
