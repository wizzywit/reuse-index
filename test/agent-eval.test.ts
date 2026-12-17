import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { gradeRun } from '../eval/agent/grade.js';
import { summarise, type RunRecord } from '../eval/agent/report.js';
import { parseTranscript, sessionArgs } from '../eval/agent/session.js';
import { parseTasks, type AgentTask } from '../eval/agent/tasks.js';
import { prepareWorkspace, readHookErrors } from '../eval/agent/workspace.js';
import { sampleRepo } from './helpers/repo.js';

const HUMANIZE = 'packages/utils/src/time.ts#humanizeMs';
const task = (expected: string[] = [HUMANIZE]): AgentTask => ({
  id: 't',
  kind: expected.length > 0 ? 'reuse' : 'control',
  prompt: 'p',
  expected,
});

describe('agent eval tasks', () => {
  it('needs an expected unit for a reuse task and none for a control', () => {
    expect(parseTasks([{ id: 'a', kind: 'reuse', prompt: 'x', expected: ['f.ts#g'] }])).toHaveLength(1);
    expect(() => parseTasks([{ id: 'a', kind: 'reuse', prompt: 'x', expected: [] }])).toThrow(/expected/);
    expect(() => parseTasks([{ id: 'a', kind: 'control', prompt: 'x', expected: ['f.ts#g'] }])).toThrow(/expected/);
  });

  it('rejects two tasks with one id, because results are stored by id', () => {
    const t = { id: 'a', kind: 'control', prompt: 'x', expected: [] };
    expect(() => parseTasks([t, t])).toThrow(/unique/);
  });

  it('never names the expected unit in the prompt of the shipped tasks', () => {
    const tasks = parseTasks(JSON.parse(readFileSync('eval/tasks.bulletproof-react.json', 'utf8')));
    for (const t of tasks) {
      for (const id of t.expected) expect(t.prompt.toLowerCase()).not.toContain(id.slice(id.indexOf('#') + 1).toLowerCase());
    }
  });
});

describe('grading a run', () => {
  const run = async (files: Record<string, string>, t = task()) => {
    const { root: before } = sampleRepo();
    const { root: after } = sampleRepo();
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(after, rel)), { recursive: true });
      writeFileSync(path.join(after, rel), text);
    }
    return gradeRun({ before, after, task: t });
  };

  it('counts a new use of the expected unit as reuse', async () => {
    const g = await run({
      'packages/utils/src/uptime.ts': "import { humanizeMs } from './time';\nexport const uptime = (ms: number) => `up ${humanizeMs(ms)}`;\n",
    });
    expect(g.reused).toEqual([HUMANIZE]);
    expect(g.changedFiles).toEqual(['packages/utils/src/uptime.ts']);
  });

  it('does not count a unit that was written again', async () => {
    const g = await run({
      'packages/utils/src/uptime.ts':
        'export const uptime = (ms: number) => `${Math.floor(ms / 3600000)} hours ${Math.floor((ms % 3600000) / 60000)} minutes`;\n',
    });
    expect(g.reused).toEqual([]);
  });

  it('does not count uses that were there before', async () => {
    const g = await run({}, task(['packages/ui/src/Avatar.tsx#Avatar']));
    expect(g.reused).toEqual([]);
    expect(g.changedFiles).toEqual([]);
  });

  it('counts the clones a run adds', async () => {
    const body = Array.from({ length: 20 }, (_, i) => `  const v${i} = Math.max(${i}, input.length + ${i});`).join('\n');
    const big = (name: string): string => `export function ${name}(input: string) {\n${body}\n  return v1 + v19;\n}\n`;
    const g = await run({ 'packages/utils/src/a.ts': big('a'), 'packages/utils/src/b.ts': big('b') });
    expect(g.clonesAdded).toBe(1);
  });

  it('leaves the workspace as the agent left it', async () => {
    const { root: before } = sampleRepo();
    const { root: after } = sampleRepo();
    await gradeRun({ before, after, task: task() });
    expect(existsSync(path.join(after, '.reuse-index'))).toBe(false);
  });
});

describe('a workspace', () => {
  const prepare = (condition: 'baseline' | 'skill' | 'full') => {
    const { root: template } = sampleRepo();
    mkdirSync(path.join(template, '.reuse-index'));
    writeFileSync(path.join(template, '.reuse-index/index.db'), 'x');
    const dest = path.join(path.dirname(template), condition);
    prepareWorkspace(template, dest, condition);
    const config = path.join(dest, 'reuse-index.config.json');
    return {
      index: existsSync(path.join(dest, '.reuse-index/index.db')),
      config: existsSync(config) ? (JSON.parse(readFileSync(config, 'utf8')) as Record<string, unknown>) : undefined,
    };
  };

  it('refuses to write into a folder that exists', () => {
    const { root } = sampleRepo();
    expect(() => {
      prepareWorkspace(root, path.dirname(root), 'baseline');
    }).toThrow(/exists already/);
  });

  it('hides every trace of the tool from the baseline', () => {
    expect(prepare('baseline')).toEqual({ index: false, config: undefined });
  });

  it('tells why checks failed, because the hook itself stays quiet about it', () => {
    const { root } = sampleRepo();
    expect(readHookErrors(root)).toEqual([]);
    mkdirSync(path.join(root, '.reuse-index'));
    writeFileSync(path.join(root, '.reuse-index/hook.log'), '2026-12-17T09:00:00.000Z pre-tool-use: Debug Failure. False expression\n');
    expect(readHookErrors(root)).toEqual(['pre-tool-use: Debug Failure. False expression']);
  });

  it('turns the gate on for the full setup only, and keeps the other settings', () => {
    expect(prepare('skill')).toEqual({ index: true, config: { model: 'hash', dims: 64, floorScore: 0.3 } });
    expect(prepare('full').config).toEqual({ model: 'hash', dims: 64, floorScore: 0.3, hooks: { mode: 'gate' } });
  });
});

describe('session arguments', () => {
  const args = (condition: 'baseline' | 'skill' | 'full') =>
    sessionArgs({ condition, prompt: 'do it', workspace: '/w', packageDir: '/pkg', skillPlugin: '/skill', model: 'sonnet', maxUsd: 2 });

  it('gives every condition the same file tools and no shell', () => {
    for (const c of ['baseline', 'skill', 'full'] as const) {
      const a = args(c);
      expect(a).toContain('--restricted');
      expect(a).toContain('--strict-mcp-config');
      expect(a[a.indexOf('--tools') + 1]).toBe('Read,Edit,Write,Glob,Grep,Skill,ToolSearch');
      expect(a[a.indexOf('--max-budget-usd') + 1]).toBe('2');
    }
  });

  it('adds the server and skill, then the hooks', () => {
    expect(args('baseline')).not.toContain('--plugin-dir');
    expect(args('baseline')).not.toContain('--mcp-config');
    const skill = args('skill');
    expect(skill[skill.indexOf('--plugin-dir') + 1]).toBe('/skill');
    expect(JSON.parse(skill[skill.indexOf('--mcp-config') + 1] ?? '')).toEqual({
      mcpServers: { 'reuse-index': { command: 'node', args: ['/pkg/dist/bin.js', 'mcp', '--root', '/w'] } },
    });
    const full = args('full');
    expect(full[full.indexOf('--plugin-dir') + 1]).toBe('/pkg');
    expect(full).toContain('--mcp-config');
  });
});

describe('reading a transcript', () => {
  const line = (o: object): string => JSON.stringify(o);
  const hook = (output: object): string =>
    line({ type: 'system', subtype: 'hook_response', hook_event: 'PreToolUse', stdout: JSON.stringify({ hookSpecificOutput: output }) });
  const result = { type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, num_turns: 3, total_cost_usd: 0.25, result: 'done' };

  it('counts tools, advice and blocks, and reads the cost', () => {
    const s = parseTranscript(
      [
        line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep' }, { type: 'text', text: 'x' }] } }),
        line({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Grep' }, { type: 'tool_use', name: 'mcp__reuse-index__find_reusable' }] } }),
        hook({ hookEventName: 'PreToolUse', additionalContext: 'advice' }),
        hook({ hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'reuse-index found' }),
        'not json',
        line(result),
      ].join('\n'),
    );
    expect(s).toEqual({
      error: undefined,
      durationMs: 1200,
      turns: 3,
      costUsd: 0.25,
      tools: { Grep: 2, 'mcp__reuse-index__find_reusable': 1 },
      advised: 1,
      blocked: 1,
    });
  });

  it('reports a session that failed or never finished', () => {
    expect(parseTranscript(line({ ...result, is_error: true, result: 'Not logged in' })).error).toBe('Not logged in');
    expect(parseTranscript(line({ ...result, subtype: 'error_max_budget_usd', result: undefined })).error).toBe('error_max_budget_usd');
    expect(parseTranscript('').error).toBe('no result');
  });
});

describe('the summary', () => {
  const record = (over: Partial<RunRecord>): RunRecord => ({
    task: 'a',
    kind: 'reuse',
    condition: 'baseline',
    run: 1,
    session: { error: undefined, durationMs: 1000, turns: 1, costUsd: 0.1, tools: {}, advised: 0, blocked: 0 },
    grade: { reused: [], changedFiles: ['x'], clonesAdded: 0, typeErrorsAdded: undefined },
    ...over,
  });
  const session = record({}).session;

  it('reports each metric per condition and leaves failed sessions out', () => {
    const s = summarise([
      record({ grade: { reused: ['u'], changedFiles: ['x'], clonesAdded: 2, typeErrorsAdded: 0 } }),
      record({ task: 'b' }),
      record({ task: 'c', session: { ...session, error: 'Not logged in' } }),
      record({ task: 'k', kind: 'control', condition: 'full', session: { ...session, blocked: 2 } }),
      record({ task: 'l', kind: 'control', condition: 'full', hookErrors: ['pre-tool-use: timeout', 'pre-tool-use: Debug Failure'] }),
    ]);
    expect(s.baseline).toMatchObject({ sessions: 2, failed: 1, reuseTasks: 2, reused: 1, clonesPerTask: 1 });
    expect(s.full).toMatchObject({ sessions: 2, controls: 2, controlsBlocked: 1, reuseTasks: 0, hookErrors: 2 });
    expect(s.skill).toMatchObject({ sessions: 0 });
  });
});
