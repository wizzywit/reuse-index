import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';
import { CONFIG_FILE, loadConfig } from '../../src/config.js';
import { buildIndex } from '../../src/index/build.js';
import { referencesTo } from '../../src/refs/references.js';
import { openIndex } from '../../src/store/open-index.js';
import type { AgentTask } from './tasks.js';

export interface Grade {
  /** Expected units that something new uses. */
  reused: string[];
  changedFiles: string[];
  /** jscpd clones after the session minus before. */
  clonesAdded: number;
  /** Type errors after minus before; undefined without installed packages. */
  typeErrorsAdded: number | undefined;
}

export interface GradeInput {
  /** The repo as the agent got it, and as the agent left it. */
  before: string;
  after: string;
  task: AgentTask;
  /** The repo's installed `node_modules`, for the type check. */
  nodeModules?: string | undefined;
}

const IGNORED = ['**/node_modules/**', '.git/**', '.reuse-index/**', CONFIG_FILE];

function withTempDir<T>(use: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(tmpdir(), 'reuse-grade-'));
  const done = (): void => {
    rmSync(dir, { recursive: true, force: true });
  };
  let result: T;
  try {
    result = use(dir);
  } catch (err) {
    done();
    throw err;
  }
  if (result instanceof Promise) return result.finally(done) as T;
  done();
  return result;
}

/** Who uses each expected unit. Reads the repo with an index of its own, so the workspace stays as it is. */
const usersOf = (root: string, ids: readonly string[]): Promise<Map<string, Set<string>>> =>
  withTempDir(async (indexDir) => {
    const config = { ...loadConfig(root), indexDir, model: 'hash', dims: 64 };
    await buildIndex(config);
    const store = openIndex(config);
    try {
      return new Map(
        ids.map((id) => {
          const unit = store.get(id);
          return [id, new Set(unit ? referencesTo(config, store, unit).callers : [])];
        }),
      );
    } finally {
      store.close();
    }
  });

function changedFiles(before: string, after: string): string[] {
  const read = (root: string): Map<string, string> =>
    new Map(fg.sync('**', { cwd: root, ignore: IGNORED, dot: true }).map((f) => [f, readFileSync(path.join(root, f), 'latin1')]));
  const [old, now] = [read(before), read(after)];
  return [...new Set([...old.keys(), ...now.keys()])].filter((f) => old.get(f) !== now.get(f)).sort();
}

const reportSchema = z.object({ statistics: z.object({ total: z.object({ clones: z.number() }) }) });

const countClones = (root: string): number =>
  withTempDir((output) => {
    const manifest = createRequire(import.meta.url).resolve('jscpd/package.json');
    const { bin } = z.object({ bin: z.union([z.string(), z.record(z.string(), z.string())]) }).parse(JSON.parse(readFileSync(manifest, 'utf8')));
    const script = path.join(path.dirname(manifest), typeof bin === 'string' ? bin : (bin['jscpd'] ?? ''));
    const ignore = [...IGNORED, '**/*.{test,spec,stories}.*', '**/__tests__/**'].join(',');
    execFileSync(process.execPath, [script, '.', '--format', 'typescript,tsx,javascript,jsx', '--ignore', ignore, '--reporters', 'json', '--output', output, '--silent'], {
      cwd: root,
      stdio: 'pipe',
    });
    const report = path.join(output, 'jscpd-report.json');
    return reportSchema.parse(JSON.parse(readFileSync(report, 'utf8'))).statistics.total.clones;
  });

function countTypeErrors(root: string, nodeModules: string): number {
  const link = path.join(root, 'node_modules');
  symlinkSync(nodeModules, link);
  try {
    execFileSync(process.execPath, [path.join(nodeModules, 'typescript/bin/tsc'), '--noEmit', '--pretty', 'false'], { cwd: root, stdio: 'pipe' });
    return 0;
  } catch (err) {
    const { stdout } = z.object({ stdout: z.instanceof(Buffer) }).parse(err);
    const errors = stdout.toString().match(/error TS\d+/g);
    if (!errors) throw err;
    return errors.length;
  } finally {
    unlinkSync(link);
  }
}

export async function gradeRun({ before, after, task, nodeModules }: GradeInput): Promise<Grade> {
  const [old, now] = [await usersOf(before, task.expected), await usersOf(after, task.expected)];
  return {
    reused: task.expected.filter((id) => [...(now.get(id) ?? [])].some((user) => !old.get(id)?.has(user))),
    changedFiles: changedFiles(before, after),
    clonesAdded: countClones(after) - countClones(before),
    typeErrorsAdded: nodeModules === undefined ? undefined : countTypeErrors(after, nodeModules) - countTypeErrors(before, nodeModules),
  };
}
