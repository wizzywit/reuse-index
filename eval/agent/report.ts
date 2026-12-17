import type { Grade } from './grade.js';
import type { SessionResult } from './session.js';
import type { AgentTask } from './tasks.js';
import { CONDITIONS, type Condition } from './workspace.js';

export interface RunRecord {
  task: string;
  kind: AgentTask['kind'];
  condition: Condition;
  run: number;
  session: SessionResult;
  grade: Grade;
  /** Why checks on edits did not happen; older records do not have it. */
  hookErrors?: string[];
}

export interface ConditionSummary {
  /** Sessions that finished; every other number is about these. */
  sessions: number;
  failed: number;
  reuseTasks: number;
  reused: number;
  clonesPerTask: number;
  controls: number;
  /** Controls in which at least one edit was refused. */
  controlsBlocked: number;
  /** Runs that left new type errors. */
  withTypeErrors: number;
  askedIndex: number;
  /** Failed checks. Without this number a broken check looks like one that found nothing. */
  hookErrors: number;
  medianSeconds: number;
  costUsd: number;
}

const mean = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);

function median(xs: readonly number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return mean(sorted.length % 2 === 1 ? sorted.slice(half, half + 1) : sorted.slice(Math.max(0, half - 1), half + 1));
}

function summariseOne(all: readonly RunRecord[]): ConditionSummary {
  const done = all.filter((r) => r.session.error === undefined);
  const reuse = done.filter((r) => r.kind === 'reuse');
  const controls = done.filter((r) => r.kind === 'control');
  return {
    sessions: done.length,
    failed: all.length - done.length,
    reuseTasks: reuse.length,
    reused: reuse.filter((r) => r.grade.reused.length > 0).length,
    clonesPerTask: mean(done.map((r) => r.grade.clonesAdded)),
    controls: controls.length,
    controlsBlocked: controls.filter((r) => r.session.blocked > 0).length,
    withTypeErrors: done.filter((r) => (r.grade.typeErrorsAdded ?? 0) > 0).length,
    askedIndex: done.filter((r) => (r.session.tools['mcp__reuse-index__find_reusable'] ?? 0) > 0).length,
    hookErrors: done.reduce((sum, r) => sum + (r.hookErrors?.length ?? 0), 0),
    medianSeconds: median(done.map((r) => r.session.durationMs / 1000)),
    costUsd: all.reduce((sum, r) => sum + r.session.costUsd, 0),
  };
}

export function summarise(records: readonly RunRecord[]): Record<Condition, ConditionSummary> {
  const of = (c: Condition): ConditionSummary => summariseOne(records.filter((r) => r.condition === c));
  return Object.fromEntries(CONDITIONS.map((c) => [c, of(c)])) as Record<Condition, ConditionSummary>;
}
