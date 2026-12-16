import { z } from 'zod';
import type { Condition } from './workspace.js';

export interface SessionOptions {
  condition: Condition;
  prompt: string;
  workspace: string;
  /** This package, with its hooks; needs a build. */
  packageDir: string;
  /** A copy of the plugin without hooks. */
  skillPlugin: string;
  model: string;
  maxUsd: number;
}

// No shell in any condition: an unattended agent stays inside its copy of the repo.
const TOOLS = 'Read,Edit,Write,Glob,Grep,Skill,ToolSearch';

/** Arguments for `claude`. `--restricted` also keeps the user's own settings and plugins out. */
export function sessionArgs(o: SessionOptions): string[] {
  const args = ['-p', o.prompt, '--restricted', '--strict-mcp-config', '--tools', TOOLS];
  args.push('--allowedTools', o.condition === 'baseline' ? TOOLS : `${TOOLS},mcp__reuse-index`);
  args.push('--permission-mode', 'acceptEdits', '--no-session-persistence', '--model', o.model);
  args.push('--max-budget-usd', String(o.maxUsd));
  args.push('--output-format', 'stream-json', '--verbose', '--include-hook-events');
  if (o.condition === 'baseline') return args;
  const server = { command: 'node', args: [`${o.packageDir}/dist/bin.js`, 'mcp', '--root', o.workspace] };
  args.push('--mcp-config', JSON.stringify({ mcpServers: { 'reuse-index': server } }));
  args.push('--plugin-dir', o.condition === 'full' ? o.packageDir : o.skillPlugin);
  return args;
}

export interface SessionResult {
  /** Why the session does not count; undefined when it finished. */
  error: string | undefined;
  durationMs: number;
  turns: number;
  costUsd: number;
  /** Calls per tool. */
  tools: Record<string, number>;
  /** Edits the hook commented on. */
  advised: number;
  /** Edits the hook refused. */
  blocked: number;
}

const assistantSchema = z.object({
  type: z.literal('assistant'),
  message: z.object({ content: z.array(z.looseObject({ type: z.string(), name: z.string().optional() })) }),
});
const hookSchema = z.object({
  subtype: z.literal('hook_response'),
  hook_event: z.literal('PreToolUse'),
  stdout: z.string(),
});
const hookOutputSchema = z.object({
  hookSpecificOutput: z.object({ additionalContext: z.string().optional(), permissionDecision: z.string().optional() }),
});
const resultSchema = z.object({
  type: z.literal('result'),
  subtype: z.string(),
  is_error: z.boolean(),
  duration_ms: z.number(),
  num_turns: z.number(),
  total_cost_usd: z.number(),
  result: z.string().optional(),
});

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** Reads what `claude --output-format stream-json` printed. */
export function parseTranscript(text: string): SessionResult {
  const session: SessionResult = { error: 'no result', durationMs: 0, turns: 0, costUsd: 0, tools: {}, advised: 0, blocked: 0 };
  for (const line of text.split('\n')) {
    const event = parseJson(line);
    const assistant = assistantSchema.safeParse(event);
    if (assistant.success) {
      for (const { type, name } of assistant.data.message.content) {
        if (type === 'tool_use' && name !== undefined) session.tools[name] = (session.tools[name] ?? 0) + 1;
      }
    }
    const hook = hookSchema.safeParse(event);
    const output = hook.success ? hookOutputSchema.safeParse(parseJson(hook.data.stdout)) : undefined;
    if (output?.success) {
      const { additionalContext, permissionDecision } = output.data.hookSpecificOutput;
      if (permissionDecision === 'deny') session.blocked++;
      else if (additionalContext !== undefined) session.advised++;
    }
    const result = resultSchema.safeParse(event);
    if (result.success) {
      const r = result.data;
      session.error = !r.is_error && r.subtype === 'success' ? undefined : (r.result ?? r.subtype);
      session.durationMs = r.duration_ms;
      session.turns = r.num_turns;
      session.costUsd = r.total_cost_usd;
    }
  }
  return session;
}
