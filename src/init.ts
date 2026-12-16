import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export interface InitOptions {
  /** Where this package is installed. */
  packageDir: string;
  /** Also refresh the index after checkouts and merges. */
  gitHooks?: boolean;
}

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

const HOOK_SCRIPT = /reuse-index[^"]*[\\/]dist[\\/]hook\.js/;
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
    return schema.parse(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {});
  } catch {
    throw new InitError(`${rel} is not a file this command can edit safely; nothing was changed`);
  }
}

/** Text with the marked block replaced, or added at the end. */
function withBlock(text: string, body: string, open: string, close: string): string {
  const block = `${open}\n${body}\n${close}\n`;
  const start = text.indexOf(open);
  const end = text.indexOf(close, start);
  if (start >= 0 && end >= 0) return text.slice(0, start) + block + text.slice(end + close.length).replace(/^\n/, '');
  const gap = text === '' ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return text + gap + block;
}

/** Sets a repo up for Claude Code and other agents. Keeps what is there, and can be run again at any time. */
export function initRepo(root: string, options: InitOptions): InitReport {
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
  for (const [event, entry] of Object.entries(ours)) {
    const others = (hooks[event] ?? []).filter((e) => !e.hooks.some((h) => HOOK_SCRIPT.test(h.command ?? '')));
    hooks[event] = [...others, entry];
  }
  const merged = { ...settings, hooks };
  if (JSON.stringify(merged) !== JSON.stringify(settings)) files.set(settingsFile, `${JSON.stringify(merged, null, 2)}\n`);

  const next: string[] = [];
  if (isShared) {
    const mcp = readJson(root, '.mcp.json', mcpSchema);
    const server = { command: 'node', args: ['node_modules/reuse-index/dist/bin.js', 'mcp', '--root', '.'] };
    const withServer = { ...mcp, mcpServers: { ...mcp.mcpServers, 'reuse-index': server } };
    if (JSON.stringify(withServer) !== JSON.stringify(mcp)) files.set('.mcp.json', `${JSON.stringify(withServer, null, 2)}\n`);
  } else {
    next.push(`Add the MCP server: claude mcp add reuse-index -- node "${options.packageDir}/dist/bin.js" mcp --root .`);
  }
  next.push('Build the index: it also happens by itself when the next Claude Code session starts.');

  files.set('AGENTS.md', withBlock(current('AGENTS.md'), AGENTS, `<!-- ${START} -->`, `<!-- ${END} -->`));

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

  for (const skill of ['reuse-first', 'index-summaries']) {
    const from = path.join(options.packageDir, 'skills', skill);
    const rel = `.claude/skills/${skill}/SKILL.md`;
    if (!existsSync(from) || current(rel) === readFileSync(path.join(from, 'SKILL.md'), 'utf8')) continue;
    cpSync(from, path.join(root, '.claude/skills', skill), { recursive: true });
    changed.push(rel);
  }

  if (options.gitHooks) {
    let dir: string;
    try {
      dir = execFileSync('git', ['rev-parse', '--git-path', 'hooks'], { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim();
    } catch {
      throw new InitError('git hooks need a git repository; the rest of the setup is done');
    }
    for (const name of ['post-checkout', 'post-merge']) {
      const rel = path.relative(root, path.resolve(root, dir, name));
      const text = current(rel) || '#!/bin/sh\n';
      const body = `printf '{}' | node "${options.packageDir}/dist/hook.js" refresh || true`;
      write(rel, withBlock(text, body, `# ${START}`, `# ${END}`));
      chmodSync(path.join(root, rel), 0o755);
    }
  }
  return { changed, next };
}
