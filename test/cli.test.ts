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
});
