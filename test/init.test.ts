import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { initRepo, InitError } from '../src/init.js';

const PACKAGE = path.resolve('.');
const repo = (files: Record<string, string> = {}): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'reuse-init-'));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
};
const read = (root: string, rel: string): string => readFileSync(path.join(root, rel), 'utf8');
const json = (root: string, rel: string): unknown => JSON.parse(read(root, rel));
const SETTINGS = '.claude/settings.local.json';

describe('initRepo', () => {
  it('sets up hooks, skills, AGENTS.md and .gitignore', () => {
    const root = repo({ '.gitignore': 'node_modules\n' });
    const report = initRepo(root, { packageDir: PACKAGE });
    const settings = json(root, SETTINGS);
    expect(settings).toHaveProperty(['hooks', 'PreToolUse', 0, 'matcher'], 'Write|Edit');
    expect(settings).toHaveProperty(['hooks', 'PreToolUse', 0, 'hooks', 0, 'command'], `node "${PACKAGE}/dist/hook.js" pre-tool-use`);
    expect(settings).toHaveProperty(['hooks', 'PostToolUse', 0, 'hooks', 0, 'async'], true);
    expect(settings).toHaveProperty(['hooks', 'SessionStart', 0]);
    expect(read(root, '.gitignore')).toBe('node_modules\n.reuse-index/\n');
    expect(read(root, 'AGENTS.md')).toContain('find_reusable');
    expect(existsSync(path.join(root, '.claude/skills/reuse-first/SKILL.md'))).toBe(true);
    expect(existsSync(path.join(root, '.claude/skills/index-summaries/SKILL.md'))).toBe(true);
    expect(report.next.join('\n')).toContain('claude mcp add reuse-index');
  });

  it('changes nothing the second time', () => {
    const root = repo({ '.gitignore': '' });
    expect(initRepo(root, { packageDir: PACKAGE }).changed.length).toBeGreaterThan(0);
    const before = [SETTINGS, 'AGENTS.md', '.gitignore'].map((f) => read(root, f));
    expect(initRepo(root, { packageDir: PACKAGE }).changed).toEqual([]);
    expect([SETTINGS, 'AGENTS.md', '.gitignore'].map((f) => read(root, f))).toEqual(before);
  });

  it('keeps other settings, hooks and text, and replaces its own after a move', () => {
    const other = { matcher: 'Write', hooks: [{ type: 'command', command: 'lint' }] };
    const root = repo({
      [SETTINGS]: JSON.stringify({ model: 'opus', hooks: { PreToolUse: [other] } }),
      'AGENTS.md': '# Agents\n\nBe kind.\n',
    });
    initRepo(root, { packageDir: '/old/place/reuse-index' });
    initRepo(root, { packageDir: PACKAGE });
    const settings = json(root, SETTINGS);
    expect(settings).toHaveProperty('model', 'opus');
    expect(settings).toHaveProperty(['hooks', 'PreToolUse', 0], other);
    expect(settings).toHaveProperty(['hooks', 'PreToolUse', 'length'], 2);
    expect(read(root, SETTINGS)).not.toContain('/old/place');
    expect(read(root, 'AGENTS.md').startsWith('# Agents\n\nBe kind.\n')).toBe(true);
    expect(read(root, 'AGENTS.md').match(/reuse-index:start/g)).toHaveLength(1);
  });

  it('keeps hooks the user added next to ours', () => {
    const root = repo();
    initRepo(root, { packageDir: PACKAGE });
    const settings = JSON.parse(read(root, SETTINGS)) as { hooks: { PreToolUse: { hooks: object[] }[] } };
    settings.hooks.PreToolUse[0]?.hooks.push({ type: 'command', command: './my-lint.sh' });
    writeFileSync(path.join(root, SETTINGS), JSON.stringify(settings));
    initRepo(root, { packageDir: PACKAGE });
    expect(read(root, SETTINGS)).toContain('./my-lint.sh');
    expect(read(root, SETTINGS).match(/pre-tool-use/g)).toHaveLength(1);
  });

  it('can be run again when installed in a folder with another name', () => {
    const root = repo();
    for (let i = 0; i < 3; i++) initRepo(root, { packageDir: '/opt/ri' });
    expect(read(root, SETTINGS).match(/pre-tool-use/g)).toHaveLength(1);
  });

  it('does not guess where its AGENTS.md section ends', () => {
    const root = repo({ 'AGENTS.md': '<!-- reuse-index:start -->\nold\n\n## Mine\n\nKeep this.\n' });
    expect(() => initRepo(root, { packageDir: PACKAGE })).toThrow(/reuse-index:end/);
    expect(read(root, 'AGENTS.md')).toContain('Keep this.');
    expect(existsSync(path.join(root, SETTINGS))).toBe(false);
  });

  it('only edits git hooks it can extend safely', () => {
    const root = repo();
    execFileSync('git', ['init', '-q'], { cwd: root });
    const python = '#!/usr/bin/env python3\nprint("mine")\n';
    writeFileSync(path.join(root, '.git/hooks/post-checkout'), python, { mode: 0o755 });
    writeFileSync(path.join(root, '.git/hooks/post-merge'), '#!/bin/sh\necho mine\nexit 0\n', { mode: 0o644 });
    const report = initRepo(root, { packageDir: PACKAGE, gitHooks: true });
    expect(read(root, '.git/hooks/post-checkout')).toBe(python);
    expect(report.next.join('\n')).toMatch(/post-checkout/);
    const merge = read(root, '.git/hooks/post-merge');
    expect(merge.indexOf('reuse-index:start')).toBeLessThan(merge.indexOf('exit 0'));
    expect(statSync(path.join(root, '.git/hooks/post-merge')).mode & 0o777).toBe(0o644);
  });

  it('stays out of a shared git hooks folder', () => {
    const root = repo();
    const shared = repo();
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['config', 'core.hooksPath', shared], { cwd: root });
    const report = initRepo(root, { packageDir: PACKAGE, gitHooks: true });
    expect(existsSync(path.join(shared, 'post-checkout'))).toBe(false);
    expect(report.next.join('\n')).toMatch(/post-checkout/);
  });

  it('uses shared files and relative paths when the repo depends on the package', () => {
    const root = repo({ 'node_modules/reuse-index/package.json': '{}', '.mcp.json': '{"mcpServers":{"other":{"command":"x"}}}' });
    const report = initRepo(root, { packageDir: path.join(root, 'node_modules/reuse-index') });
    expect(existsSync(path.join(root, SETTINGS))).toBe(false);
    expect(read(root, '.claude/settings.json')).toContain('$CLAUDE_PROJECT_DIR\\"/node_modules/reuse-index/dist/hook.js');
    expect(json(root, '.mcp.json')).toEqual({
      mcpServers: { other: { command: 'x' }, 'reuse-index': { command: 'node', args: ['node_modules/reuse-index/dist/bin.js', 'mcp', '--root', '.'] } },
    });
    expect(report.next.join('\n')).not.toContain('claude mcp add');
  });

  it('leaves a settings file it cannot read alone', () => {
    const root = repo({ [SETTINGS]: '{ // comment\n}' });
    expect(() => initRepo(root, { packageDir: PACKAGE })).toThrow(InitError);
    expect(read(root, SETTINGS)).toBe('{ // comment\n}');
    expect(existsSync(path.join(root, 'AGENTS.md'))).toBe(false);
  });

  it('adds git hooks next to existing ones on request', () => {
    const root = repo();
    execFileSync('git', ['init', '-q'], { cwd: root });
    const hook = path.join(root, '.git/hooks/post-merge');
    writeFileSync(hook, '#!/bin/sh\necho mine\n', { mode: 0o755 });
    initRepo(root, { packageDir: PACKAGE, gitHooks: true });
    initRepo(root, { packageDir: PACKAGE, gitHooks: true });
    expect(readFileSync(hook, 'utf8')).toMatch(/^#!\/bin\/sh\n# reuse-index:start\n[^]*\necho mine\n$/);
    expect(readFileSync(hook, 'utf8').match(/reuse-index:start/g)).toHaveLength(1);
    const checkout = path.join(root, '.git/hooks/post-checkout');
    expect(statSync(checkout).mode & 0o111).not.toBe(0);
    expect(() => execFileSync(checkout, { cwd: root, env: { ...process.env, REUSE_INDEX_NO_SPAWN: '1' } })).not.toThrow();
  });

  it('runs from the command line', async () => {
    const root = repo();
    const lines: string[] = [];
    expect(await runCli(['init', '--root', root], (t) => lines.push(t))).toBe(0);
    expect(lines.join('\n')).toContain('AGENTS.md');
  });
});

describe('plugin files', () => {
  it('point at files that exist and carry the package version', () => {
    const pkg = json(PACKAGE, 'package.json');
    expect(json(PACKAGE, '.claude-plugin/plugin.json')).toMatchObject({ name: 'reuse-index', version: (pkg as { version: string }).version });
    expect(read(PACKAGE, 'src/version.ts')).toContain(`'${(pkg as { version: string }).version}'`);
    for (const event of ['pre-tool-use', 'post-tool-use', 'session-start']) {
      expect(read(PACKAGE, 'hooks/hooks.json')).toContain(`dist/hook.js\\" ${event}`);
    }
    expect(read(PACKAGE, '.claude-plugin/plugin.json')).toContain('${CLAUDE_PLUGIN_ROOT}/dist/bin.js');
  });
});
