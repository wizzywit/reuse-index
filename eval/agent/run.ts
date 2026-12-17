import { spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { request } from '../../src/daemon/client.js';
import { socketPath } from '../../src/daemon/protocol.js';
import { gradeRun } from './grade.js';
import { summarise, type RunRecord } from './report.js';
import { parseTranscript, sessionArgs } from './session.js';
import { parseTasks } from './tasks.js';
import { CONDITIONS, prepareWorkspace, readHookErrors } from './workspace.js';

const USAGE = `usage: npx tsx eval/agent/run.ts --repo <indexed repo> --tasks <tasks.json> --out <folder>
  [--runs 1] [--model sonnet] [--max-usd 2] [--node-modules <folder>] [--only <task id>] [--condition <name>]... [--package <folder>] [--report]

Runs one Claude Code session per task, condition and run, and writes results.jsonl, transcripts and workspaces to
--out. Run it again to continue. --package tests an installed version instead of this checkout. --report only prints the summary of what is there.
`;

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    tasks: { type: 'string' },
    out: { type: 'string' },
    runs: { type: 'string', default: '1' },
    model: { type: 'string', default: 'sonnet' },
    'max-usd': { type: 'string', default: '2' },
    'node-modules': { type: 'string' },
    only: { type: 'string' },
    condition: { type: 'string', multiple: true },
    package: { type: 'string' },
    report: { type: 'boolean', default: false },
  },
});
if (values.out === undefined || (!values.report && (values.repo === undefined || values.tasks === undefined))) {
  process.stderr.write(USAGE);
  process.exit(2);
}

mkdirSync(values.out, { recursive: true });
const out = realpathSync(values.out);
const resultsFile = path.join(out, 'results.jsonl');
const readRecords = (): RunRecord[] =>
  existsSync(resultsFile)
    ? readFileSync(resultsFile, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as RunRecord)
    : [];
const keyOf = (r: Pick<RunRecord, 'task' | 'condition' | 'run'>): string => `${r.task}-${r.condition}-${r.run}`;

/** The plugin without its hooks. */
function skillPlugin(packageDir: string): string {
  const dir = path.join(out, 'skill-plugin');
  mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(dir, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'reuse-index', version: '0.0.0', description: 'Skills only' }));
  cpSync(path.join(packageDir, 'skills'), path.join(dir, 'skills'), { recursive: true });
  return dir;
}

/** A folder no earlier attempt has used. */
function freshWorkspace(key: string): string {
  const base = path.join(out, 'workspaces', key);
  let dir = base;
  for (let n = 2; existsSync(dir); n++) dir = `${base}-attempt-${n}`;
  return dir;
}

/** Runs `claude` and returns what it printed. Started from another session, it must not take that one's settings. */
const runClaude = (args: readonly string[], cwd: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CLAUDE(CODE|_)/.test(name)));
    const child = spawn('claude', args, { cwd, env, stdio: ['ignore', 'pipe', 'inherit'], timeout: 15 * 60_000 });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.on('error', reject).on('close', () => {
      resolve(stdout);
    });
  });

async function runAll(repo: string, tasksFile: string): Promise<void> {
  const packageDir = path.resolve(values.package ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '../..'));
  if (!existsSync(path.join(packageDir, 'dist/hook.js'))) throw new Error('run npm run build first');
  if (!existsSync(path.join(repo, '.reuse-index/index.db'))) throw new Error(`${repo} has no index`);
  const nodeModules = values['node-modules'] === undefined ? undefined : path.resolve(values['node-modules']);
  const tasks = parseTasks(JSON.parse(readFileSync(tasksFile, 'utf8'))).filter((t) => values.only === undefined || t.id === values.only);
  const plugin = skillPlugin(packageDir);
  const done = new Set(readRecords().filter((r) => r.session.error === undefined).map(keyOf));
  mkdirSync(path.join(out, 'transcripts'), { recursive: true });

  for (let run = 1; run <= Number(values.runs); run++) {
    for (const [i, task] of tasks.entries()) {
      // Another condition goes first each time, so time of day does not favour one.
      const order = CONDITIONS.map((_, j) => CONDITIONS[(i + run + j) % CONDITIONS.length] ?? 'baseline');
      for (const condition of order) {
        const key = keyOf({ task: task.id, condition, run });
        if (done.has(key) || (values.condition && !values.condition.includes(condition))) continue;
        const workspace = freshWorkspace(key);
        prepareWorkspace(repo, workspace, condition);
        const transcript = await runClaude(
          sessionArgs({
            condition,
            prompt: task.prompt,
            workspace,
            packageDir,
            skillPlugin: plugin,
            model: values.model,
            maxUsd: Number(values['max-usd']),
          }),
          workspace,
        );
        await request(socketPath(workspace), { op: 'stop' }, 5000).catch(() => undefined);
        writeFileSync(path.join(out, 'transcripts', `${path.basename(workspace)}.jsonl`), transcript);
        const session = parseTranscript(transcript);
        // Nothing was done, so there is nothing to grade, and the next session would fail the same way.
        if (session.error !== undefined && session.costUsd === 0) throw new Error(`${key}: ${session.error}`);
        const grade = await gradeRun({ before: repo, after: workspace, task, nodeModules });
        const hookErrors = readHookErrors(workspace);
        const record: RunRecord = { task: task.id, kind: task.kind, condition, run, session, grade, hookErrors };
        appendFileSync(resultsFile, `${JSON.stringify(record)}\n`);
        process.stderr.write(
          `${key}: ${session.error ?? 'finished'}, reused ${grade.reused.length}, blocked ${session.blocked}, ` +
            `${Math.round(session.durationMs / 1000)} s, $${session.costUsd.toFixed(2)}` +
            `${hookErrors.length > 0 ? `, failed checks: ${hookErrors.join('; ')}` : ''}\n`,
        );
      }
    }
  }
}

if (!values.report && values.repo !== undefined && values.tasks !== undefined) await runAll(realpathSync(values.repo), values.tasks);
// A session that was repeated counts once, with its last result.
const latest = new Map(readRecords().map((r) => [keyOf(r), r]));
process.stdout.write(`${JSON.stringify(summarise([...latest.values()]), null, 2)}\n`);
