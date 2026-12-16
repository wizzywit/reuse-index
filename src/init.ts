import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface InitOptions {
  /** Where this package is installed. */
  packageDir: string;
  /** Also refresh the index after checkouts and merges. */
  gitHooks?: boolean;
  /** Agents to set up even when the repo has no folder for them yet. */
  agents?: readonly OtherAgent[];
}

/** Agents that need something Claude Code does not. All but VS Code have a server file of their own. */
export type OtherAgent = 'cursor' | 'codex' | 'vscode';

export interface InitReport {
  /** Files written, relative to the repo; empty when everything was in place. */
  changed: string[];
  /** Steps left for the person. */
  next: string[];
}

export class InitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InitError';
  }
}

/** Our hook commands, wherever the package is or was installed. */
const HOOK_COMMAND = /[\\/]dist[\\/]hook\.js"? (?:session-start|pre-tool-use|post-tool-use)$/;
const START = 'reuse-index:start';
const END = 'reuse-index:end';

const AGENTS = `## Reuse before writing

This repository has a reuse index. Before you add a function, component, hook or class:

1. Call \`find_reusable\` (MCP server \`reuse-index\`) with one sentence on what it should do and the file it will go in.
2. Prefer, in this order: reuse, compose, extract, extend, write new code.
3. Do not extend a unit with a boolean that switches what it does.
4. When nothing fits, say in one line why.`;

const settingsSchema = z.looseObject({
  hooks: z.record(z.string(), z.array(z.looseObject({ hooks: z.array(z.looseObject({ command: z.string().optional() })) }))).optional(),
});
const mcpSchema = z.looseObject({ mcpServers: z.record(z.string(), z.unknown()).optional() });

function readJson<T>(root: string, rel: string, schema: z.ZodType<T>): T {
  const file = path.join(root, rel);
  try {
    const value: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    schema.parse(value);
    // Not the parsed copy, which has its keys in another order.
    return value as T;
  } catch {
    throw new InitError(`${rel} is not a file this command can edit safely; nothing was changed`);
  }
}

/** Text with the marked block replaced, or added where `insert` puts it. */
function withBlock(rel: string, text: string, body: string, [open, close]: [string, string], insert: (block: string) => string): string {
  const block = `${open}\n${body}\n${close}\n`;
  const start = text.indexOf(open);
  if (start < 0) return insert(block);
  const end = text.indexOf(close, start);
  const next = text.indexOf(open, start + open.length);
  if (end < 0 || (next >= 0 && next < end)) {
    throw new InitError(`${rel} has "${open}" without "${close}", so it is unclear where that section ends; restore the line or remove the section`);
  }
  return text.slice(0, start) + block + text.slice(end + close.length).replace(/^\n/, '');
}

function atEnd(text: string, block: string): string {
  const gap = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return text + gap + block;
}

/** The repo's own hooks folder, or undefined when git uses one outside it. */
function ownHooksDir(root: string): string | undefined {
  const git = (...args: string[]): string => execFileSync('git', ['rev-parse', ...args], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
  try {
    const hooks = path.resolve(root, git('--git-path', 'hooks'));
    const common = path.resolve(root, git('--git-common-dir'));
    return path.relative(common, hooks) === 'hooks' ? hooks : undefined;
  } catch {
    throw new InitError('git hooks need a git repository; the rest of the setup is done');
  }
}

/** Sets a repo up for Claude Code and other agents. Keeps what is there, and can be run again at any time. */
export function initRepo(root: string, options: InitOptions): InitReport {
  // npx deletes that folder at some point, and the hooks with it.
  if (/[\\/]_npx[\\/]/.test(options.packageDir)) {
    throw new InitError('Install reuse-index in this project first: npm install --save-dev reuse-index\nThen run npx reuse-index init again.');
  }
  const real = (p: string): string => (existsSync(p) ? realpathSync(p) : p);
  // A dependency of the repo is at the same place for everyone, so its setup can be shared.
  const isShared = real(options.packageDir) === real(path.join(root, 'node_modules/reuse-index'));
  const script = (name: string): string =>
    isShared ? `"$CLAUDE_PROJECT_DIR"/node_modules/reuse-index/dist/${name}` : `"${options.packageDir}/dist/${name}"`;
  const settingsFile = isShared ? '.claude/settings.json' : '.claude/settings.local.json';

  // Everything is worked out before anything is written, so an unreadable file leaves the repo as it was.
  const files = new Map<string, string>();
  const current = (rel: string): string => {
    const file = path.join(root, rel);
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
  };

  const settings = readJson(root, settingsFile, settingsSchema);
  const hooks = { ...settings.hooks };
  const command = (event: string, timeout: number, extra: object = {}) => ({
    type: 'command',
    command: `node ${script('hook.js')} ${event}`,
    timeout,
    ...extra,
  });
  const ours: Record<string, NonNullable<typeof settings.hooks>[string][number]> = {
    SessionStart: { hooks: [command('session-start', 10)] },
    PreToolUse: { matcher: 'Write|Edit', hooks: [command('pre-tool-use', 5)] },
    PostToolUse: { matcher: 'Write|Edit', hooks: [command('post-tool-use', 10, { async: true })] },
  };
  const placed = new Set<string>();
  for (const [event, entry] of Object.entries(ours)) {
    const isOurs = (h: { command?: string | undefined }): boolean => HOOK_COMMAND.test(h.command ?? '');
    // Replaced in place, so hooks the user added to the same group stay.
    const groups = (hooks[event] ?? []).map((group) => {
      const at = group.hooks.findIndex(isOurs);
      if (at < 0) return group;
      const rest = group.hooks.filter((h) => !isOurs(h));
      return { ...group, hooks: placed.has(event) ? rest : (placed.add(event), [...rest.slice(0, at), ...entry.hooks, ...rest.slice(at)]) };
    });
    hooks[event] = [...groups.filter((g) => g.hooks.length > 0), ...(placed.has(event) ? [] : [entry])];
  }
  const merged = { ...settings, hooks };
  if (JSON.stringify(merged) !== JSON.stringify(settings)) files.set(settingsFile, `${JSON.stringify(merged, null, 2)}\n`);

  // A .vscode folder says little: many repos have one for its settings alone.
  const uses = (agent: OtherAgent): boolean =>
    options.agents?.includes(agent) === true || (agent !== 'vscode' && existsSync(path.join(root, `.${agent}`)));
  const next: string[] = [];
  if (isShared) {
    next.push('Start Claude Code in this folder and approve the reuse-index server when it asks.');
    next.push('Commit the files above, so your team gets the same setup.');
    const mcp = readJson(root, '.mcp.json', mcpSchema);
    const server = { command: 'node', args: ['node_modules/reuse-index/dist/bin.js', 'mcp', '--root', '.'] };
    const withServer = { ...mcp, mcpServers: { ...mcp.mcpServers, 'reuse-index': server } };
    if (JSON.stringify(withServer) !== JSON.stringify(mcp)) files.set('.mcp.json', `${JSON.stringify(withServer, null, 2)}\n`);

    if (uses('cursor')) {
      const cursor = readJson(root, '.cursor/mcp.json', mcpSchema);
      const forCursor = { command: 'node', args: ['${workspaceFolder}/node_modules/reuse-index/dist/bin.js', 'mcp', '--root', '${workspaceFolder}'] };
      const withCursor = { ...cursor, mcpServers: { ...cursor.mcpServers, 'reuse-index': forCursor } };
      if (JSON.stringify(withCursor) !== JSON.stringify(cursor)) files.set('.cursor/mcp.json', `${JSON.stringify(withCursor, null, 2)}\n`);
    }
    if (uses('codex')) {
      const rel = '.codex/config.toml';
      const toml = current(rel);
      const table = '[mcp_servers.reuse-index]';
      // A table of that name outside our section is the user's, and TOML allows only one.
      if (toml.includes(`# ${START}`) || !toml.includes(table)) {
        const body = `${table}\ncommand = "node"\nargs = ${JSON.stringify(server.args).replaceAll(',', ', ')}`;
        files.set(rel, withBlock(rel, toml, body, [`# ${START}`, `# ${END}`], (b) => atEnd(toml, b)));
      }
    }
  } else {
    next.push(`Add the server to Claude Code: claude mcp add reuse-index -- node "${options.packageDir}/dist/bin.js" mcp --root .`);
    if (options.agents?.length) next.push(`Add the same command as an MCP server in ${options.agents.join(' and ')}: node "${options.packageDir}/dist/bin.js" mcp --root .`);
  }

  const agents = current('AGENTS.md');
  files.set('AGENTS.md', withBlock('AGENTS.md', agents, AGENTS, [`<!-- ${START} -->`, `<!-- ${END} -->`], (b) => atEnd(agents, b)));

  const ignored = current('.gitignore');
  if (!ignored.split(/\r?\n/).some((line) => /^\/?\.reuse-index\/?$/.test(line.trim()))) {
    files.set('.gitignore', `${ignored}${ignored === '' || ignored.endsWith('\n') ? '' : '\n'}.reuse-index/\n`);
  }

  const changed: string[] = [];
  const write = (rel: string, text: string): void => {
    if (current(rel) === text && existsSync(path.join(root, rel))) return;
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
    changed.push(rel);
  };
  for (const [rel, text] of files) write(rel, text);

  // Cursor reads .claude/skills too.
  const skillDirs = ['.claude/skills', ...(uses('codex') ? ['.agents/skills'] : []), ...(uses('vscode') ? ['.github/skills'] : [])];
  for (const dir of skillDirs) {
    for (const skill of ['reuse-first', 'index-summaries']) {
      const from = path.join(options.packageDir, 'skills', skill);
      const rel = `${dir}/${skill}/SKILL.md`;
      if (!existsSync(from) || current(rel) === readFileSync(path.join(from, 'SKILL.md'), 'utf8')) continue;
      cpSync(from, path.join(root, dir, skill), { recursive: true });
      changed.push(rel);
    }
  }

  if (options.gitHooks) {
    const command = `printf '{}' | node "${options.packageDir}/dist/hook.js" refresh || true`;
    const dir = ownHooksDir(root);
    for (const name of ['post-checkout', 'post-merge']) {
      const file = dir && path.join(dir, name);
      const text = file && existsSync(file) ? readFileSync(file, 'utf8') : undefined;
      const shebang = text === undefined ? '#!/bin/sh\n' : /^#![^\n]*\b(?:ba|z|da)?sh\b[^\n]*\n/.exec(text)?.[0];
      if (file === undefined || shebang === undefined) {
        next.push(`Add this to your ${name} git hook, which this command does not edit: ${command}`);
        continue;
      }
      // At the top, because the hook may exit before its end.
      const before = text ?? shebang;
      const after = withBlock(name, before, command, [`# ${START}`, `# ${END}`], (b) => shebang + b + before.slice(shebang.length));
      if (after === text) continue;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, after, text === undefined ? { mode: 0o755 } : {});
      changed.push(path.relative(root, file));
    }
  }
  return { changed, next };
}
