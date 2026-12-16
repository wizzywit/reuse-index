import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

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
}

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
  })
  .partial()
  .strict();

export function loadConfig(root: string): Config {
  const file = path.join(root, CONFIG_FILE);
  const overrides = existsSync(file) ? fileSchema.parse(JSON.parse(readFileSync(file, 'utf8'))) : {};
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
  };
}
