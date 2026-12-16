import { z } from 'zod';

const taskSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    /** A control is a task where writing new code is right. */
    kind: z.enum(['reuse', 'control']),
    prompt: z.string().min(1),
    /** Ids of the units that count as reuse; using any one of them is enough. Empty for a control. */
    expected: z.array(z.string()),
  })
  .refine((t) => (t.kind === 'reuse') === t.expected.length > 0, {
    error: 'a reuse task needs expected units, a control has none',
  });

export type AgentTask = z.infer<typeof taskSchema>;

const tasksSchema = z
  .array(taskSchema)
  .refine((tasks) => new Set(tasks.map((t) => t.id)).size === tasks.length, { error: 'task ids must be unique' });

export function parseTasks(input: unknown): AgentTask[] {
  return tasksSchema.parse(input);
}
