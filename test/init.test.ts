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
/** Windows has no permission bits. */
const HAS_MODES = process.platform !== 'win32';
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
    if (HAS_MODES) expect(statSync(path.join(root, '.git/hooks/post-merge')).mode & 0o777).toBe(0o644);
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

  const INSTALLED = { 'node_modules/reuse-index/package.json': '{}' };
  const installed = (root: string) => ({ packageDir: path.join(root, 'node_modules/reuse-index') });

  it('adds the server for Cursor and Codex when the repo uses them', () => {
    const root = repo({ ...INSTALLED, '.cursor/mcp.json': '{"mcpServers":{"other":{"command":"x"}}}', '.codex/config.toml': 'model = "x"\n' });
    initRepo(root, installed(root));
    expect(json(root, '.cursor/mcp.json')).toEqual({
      mcpServers: {
        other: { command: 'x' },
        'reuse-index': { command: 'node', args: ['${workspaceFolder}/node_modules/reuse-index/dist/bin.js', 'mcp', '--root', '${workspaceFolder}'] },
      },
    });
    const toml = read(root, '.codex/config.toml');
    expect(toml.startsWith('model = "x"\n')).toBe(true);
    expect(toml).toContain('[mcp_servers.reuse-index]\ncommand = "node"\nargs = ["node_modules/reuse-index/dist/bin.js", "mcp", "--root", "."]');
    expect(initRepo(root, installed(root)).changed).toEqual([]);
  });

  it('adds them on request, and otherwise leaves no files for agents the repo does not use', () => {
    const plain = repo(INSTALLED);
    initRepo(plain, installed(plain));
    expect(existsSync(path.join(plain, '.cursor')) || existsSync(path.join(plain, '.codex'))).toBe(false);
    const asked = repo(INSTALLED);
    initRepo(asked, { ...installed(asked), agents: ['cursor', 'codex'] });
    expect(existsSync(path.join(asked, '.cursor/mcp.json')) && existsSync(path.join(asked, '.codex/config.toml'))).toBe(true);
  });

  const WITH_SKILLS = {
    ...INSTALLED,
    ...Object.fromEntries(['reuse-first', 'index-summaries'].map((s) => [`node_modules/reuse-index/skills/${s}/SKILL.md`, read(PACKAGE, `skills/${s}/SKILL.md`)])),
  };

  it('adds the skills where each agent looks for them', () => {
    const skills = (dir: string): string[] => ['reuse-first', 'index-summaries'].map((name) => `${dir}/${name}/SKILL.md`);
    for (const [agent, dir] of [['codex', '.agents/skills'], ['vscode', '.github/skills']] as const) {
      const root = repo(WITH_SKILLS);
      expect(initRepo(root, { ...installed(root), agents: [agent] }).changed).toEqual(expect.arrayContaining([...skills('.claude/skills'), ...skills(dir)]));
      expect(read(root, `${dir}/reuse-first/SKILL.md`)).toBe(read(PACKAGE, 'skills/reuse-first/SKILL.md'));
      expect(initRepo(root, { ...installed(root), agents: [agent] }).changed).toEqual([]);
    }
    // Cursor reads .claude/skills as well, and would list a second copy twice.
    const cursor = repo({ ...WITH_SKILLS, '.vscode/settings.json': '{}' });
    initRepo(cursor, { ...installed(cursor), agents: ['cursor'] });
    expect(existsSync(path.join(cursor, '.agents')) || existsSync(path.join(cursor, '.github'))).toBe(false);
  });

  it('updates a skill in every place after an update of the package', () => {
    const old = { '.claude/skills/reuse-first/SKILL.md': 'old', '.agents/skills/reuse-first/SKILL.md': 'old' };
    const root = repo({ ...WITH_SKILLS, ...old, '.codex/config.toml': '' });
    initRepo(root, installed(root));
    for (const rel of Object.keys(old)) expect(read(root, rel)).toBe(read(PACKAGE, 'skills/reuse-first/SKILL.md'));
  });

  it('keeps a Codex server of that name the user added', () => {
    const mine = '[mcp_servers.reuse-index]\ncommand = "mine"\n';
    const root = repo({ ...INSTALLED, '.codex/config.toml': mine });
    initRepo(root, installed(root));
    expect(read(root, '.codex/config.toml')).toBe(mine);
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
    if (HAS_MODES) expect(statSync(checkout).mode & 0o111).not.toBe(0);
    // Git brings its own shell on Windows, which starts hooks the same way.
    expect(() => execFileSync('sh', [checkout], { cwd: root, env: { ...process.env, REUSE_INDEX_NO_SPAWN: '1' } })).not.toThrow();
  });

  it('runs from the command line', async () => {
    const root = repo({ 'reuse-index.config.json': '{"model":"hash"}', 'src/a.ts': 'export function trim(a: string): string { return a.trim(); }\n' });
    const lines: string[] = [];
    expect(await runCli(['init', '--root', root], (t) => lines.push(t), () => undefined)).toBe(0);
    const text = lines.join('\n');
    expect(text).toContain('AGENTS.md');
    expect(text).toContain('1 functions, components, hooks and types');
    expect(text).not.toContain('{');
    expect(existsSync(path.join(root, '.reuse-index/index.db'))).toBe(true);
  });

  it('can leave building the index for later', async () => {
    const root = repo();
    const lines: string[] = [];
    expect(await runCli(['init', '--no-build', '--root', root], (t) => lines.push(t))).toBe(0);
    expect(lines.join('\n')).toContain('reuse-index build');
    expect(existsSync(path.join(root, '.reuse-index/index.db'))).toBe(false);
  });

  it('asks to be installed first when it runs from the temporary npx folder', () => {
    const root = repo();
    expect(() => initRepo(root, { packageDir: '/home/me/.npm/_npx/0a1b/node_modules/reuse-index' })).toThrow(/npm install --save-dev reuse-index/);
    expect(existsSync(path.join(root, SETTINGS))).toBe(false);
  });

  it('says that Claude Code asks for approval of the shared server', () => {
    const root = repo({ 'node_modules/reuse-index/package.json': '{}' });
    expect(initRepo(root, { packageDir: path.join(root, 'node_modules/reuse-index') }).next.join('\n')).toMatch(/approve/);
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
