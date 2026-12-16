import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CONFIG_FILE } from '../../src/config.js';

/**
 * - `baseline`: the agent alone
 * - `skill`: plus the MCP server and the skills
 * - `full`: plus the hooks, with the gate on
 */
export const CONDITIONS = ['baseline', 'skill', 'full'] as const;
export type Condition = (typeof CONDITIONS)[number];

const INDEX_DIR = '.reuse-index';

/** Copies the indexed repo for one session. Installed packages stay out, so agents cannot search in them. */
export function prepareWorkspace(template: string, dest: string, condition: Condition): void {
  if (existsSync(dest)) throw new Error(`${dest} exists already`);
  const skipped = new Set(['node_modules', '.git', ...(condition === 'baseline' ? [INDEX_DIR, CONFIG_FILE] : [])]);
  cpSync(template, dest, { recursive: true, filter: (src) => !skipped.has(path.basename(src)) });
  if (condition !== 'full') return;
  const file = path.join(dest, CONFIG_FILE);
  const config = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as object) : {};
  writeFileSync(file, `${JSON.stringify({ ...config, hooks: { mode: 'gate' } }, null, 2)}\n`);
}
