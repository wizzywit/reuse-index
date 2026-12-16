import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DEFAULT_FRAGMENT_LIMITS, type FragmentLimits } from './extract/fragments.js';

export interface Weights {
  semantic: number;
  fingerprint: number;
  keyword: number;
}

export interface Config {
  root: string;
  indexDir: string;
  include: string[];
  exclude: string[];
  allowlistDeps: string[];
  model: string;
  dims: number;
  floorScore: number;
  gateScore: number;
  maxCandidates: number;
  weights: Weights;
  fragments: FragmentLimits;
  hooks: { mode: HookMode };
}

/** `advise` shows existing code before a write; `gate` also blocks very likely duplicates. */
export type HookMode = 'off' | 'advise' | 'gate';

export const CONFIG_FILE = 'reuse-index.config.json';

export const DEFAULT_EXCLUDE: readonly string[] = [
  '**/node_modules/**',
  '**/dist/**',
  '**/build/**',
  '**/coverage/**',
  '**/.next/**',
  '**/.reuse-index/**',
  '**/*.min.js',
  '**/*.d.ts',
  '**/*.test.*',
  '**/*.spec.*',
  '**/*.stories.*',
  '**/__mocks__/**',
  '**/__fixtures__/**',
];

const fileSchema = z
  .object({
    indexDir: z.string(),
    include: z.array(z.string()),
    exclude: z.array(z.string()),
    allowlistDeps: z.array(z.string()),
    model: z.string().min(1),
    dims: z.number().int().positive(),
    floorScore: z.number().min(0).max(1),
    gateScore: z.number().min(0).max(1),
    maxCandidates: z.number().int().positive(),
    weights: z.object({
      semantic: z.number().min(0),
      fingerprint: z.number().min(0),
      keyword: z.number().min(0),
    }),
    fragments: z
      .object({ minLines: z.number().int().positive(), minComplexity: z.number().int().positive() })
      .partial()
      .strict(),
    hooks: z.object({ mode: z.enum(['off', 'advise', 'gate']) }).strict(),
  })
  .partial()
  .strict();

/** An unreadable or invalid config file, described in one line. */
export class ConfigError extends Error {
  constructor(reason: string) {
    super(`${CONFIG_FILE}: ${reason}`);
    this.name = 'ConfigError';
  }
}

/** Raise when stored units or their vectors change, so older indexes are rebuilt. */
const INDEX_VERSION = 5;

/** Identifies every setting that changes what the index stores, apart from `dims`. */
export function buildKeyOf(config: Config): string {
  return JSON.stringify({ version: INDEX_VERSION, model: config.model, fragments: config.fragments });
}

function readOverrides(file: string): z.infer<typeof fileSchema> {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new ConfigError(err instanceof SyntaxError ? `invalid JSON: ${err.message.replace(/\s+/g, ' ')}` : String(err));
  }
  const parsed = fileSchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message));
  throw new ConfigError(issues.join('; '));
}

export function loadConfig(root: string): Config {
  const file = path.join(root, CONFIG_FILE);
  const overrides = existsSync(file) ? readOverrides(file) : {};
  return {
    root,
    indexDir: path.resolve(root, overrides.indexDir ?? '.reuse-index'),
    include: overrides.include ?? ['**/*.{ts,tsx,js,jsx,mts,cts}'],
    exclude: overrides.exclude ?? [...DEFAULT_EXCLUDE],
    allowlistDeps: overrides.allowlistDeps ?? [],
    model: overrides.model ?? 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    dims: overrides.dims ?? 256,
    floorScore: overrides.floorScore ?? 0.6,
    gateScore: overrides.gateScore ?? 0.85,
    maxCandidates: overrides.maxCandidates ?? 3,
    weights: overrides.weights ?? { semantic: 0.6, fingerprint: 0.25, keyword: 0.15 },
    fragments: {
      minLines: overrides.fragments?.minLines ?? DEFAULT_FRAGMENT_LIMITS.minLines,
      minComplexity: overrides.fragments?.minComplexity ?? DEFAULT_FRAGMENT_LIMITS.minComplexity,
    },
    hooks: { mode: overrides.hooks?.mode ?? 'advise' },
  };
}
