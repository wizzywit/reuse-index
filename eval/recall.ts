import { z } from 'zod';
import { loadConfig, type Config } from '../src/config.js';
import { buildIndex } from '../src/index/build.js';
import { createSearcher } from '../src/search/search.js';

const querySchema = z
  .object({
    intent: z.string().optional(),
    code: z.string().optional(),
    file: z.string().optional(),
    /** Id of the unit to find; null for a control, where nothing in the repo fits. */
    expected: z.string().nullable(),
  })
  .refine((q) => (q.intent ?? '') !== '' || (q.code ?? '') !== '', { error: 'each query needs intent or code' });

export type RecallQuery = z.infer<typeof querySchema>;

export interface RecallMiss {
  query: string;
  expected: string;
  got: string[];
}

export interface RecallResult {
  /** Queries with an expected unit. */
  total: number;
  hits: number;
  /** Hits where the result was a part of the expected unit. */
  hitsByFragment: number;
  /** Share of queries whose expected unit is in the top 3, ignoring the score floor. */
  recallAt3: number;
  /** Same, but counting a hit only if it also clears the configured floor. */
  recallAt3AboveFloor: number;
  /** Queries nothing fits, and how many of them still get a result above the floor. */
  controls: number;
  controlsAboveFloor: number;
  misses: RecallMiss[];
}

export function parseQueries(input: unknown): RecallQuery[] {
  return z.array(querySchema).parse(input);
}

/** Builds the index for `root` and measures recall@3 for the given queries. */
export async function runRecall(
  root: string,
  queries: readonly RecallQuery[],
  overrides: Partial<Config> = {},
): Promise<RecallResult> {
  const config = { ...loadConfig(root), ...overrides };
  await buildIndex(config);
  const searcher = await createSearcher({ ...config, floorScore: 0 });
  try {
    let hits = 0;
    let aboveFloor = 0;
    let hitsByFragment = 0;
    let controlsAboveFloor = 0;
    const misses: RecallMiss[] = [];
    for (const q of queries) {
      const top = await searcher.findReusable({
        ...(q.intent !== undefined && { intent: q.intent }),
        ...(q.code !== undefined && { code: q.code }),
        ...(q.file !== undefined && { file: q.file }),
        k: 3,
      });
      if (q.expected === null) {
        if (top.some((c) => c.score >= config.floorScore)) controlsAboveFloor++;
        continue;
      }
      const hit = top.find((c) => (c.fragment?.parentId ?? c.id) === q.expected);
      if (hit) {
        hits++;
        if (hit.fragment) hitsByFragment++;
        if (hit.score >= config.floorScore) aboveFloor++;
      } else {
        misses.push({ query: q.intent ?? q.code ?? '', expected: q.expected, got: top.map((c) => c.id) });
      }
    }
    const total = queries.filter((q) => q.expected !== null).length;
    return {
      total,
      hits,
      hitsByFragment,
      recallAt3: total === 0 ? 0 : hits / total,
      recallAt3AboveFloor: total === 0 ? 0 : aboveFloor / total,
      controls: queries.length - total,
      controlsAboveFloor,
      misses,
    };
  } finally {
    searcher.close();
  }
}
