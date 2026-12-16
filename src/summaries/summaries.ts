import { z } from 'zod';
import type { Config } from '../config.js';
import { createEmbedder, documentText, type Embedder } from '../embed/embedder.js';
import { openIndex } from '../store/open-index.js';
import type { Unit, UnitKind } from '../types.js';
import { isTrivialSummary } from './trivial.js';

/** What a summary writer needs to describe one unit. */
export interface PendingUnit {
  id: string;
  /** Send it back with the summary; it ties the summary to this version of the code. */
  bodyHash: string;
  kind: UnitKind;
  signature: string;
  code: string;
}

export interface PendingReport {
  /** Units without a summary, before `limit`. */
  remaining: number;
  units: PendingUnit[];
}

export interface PendingOptions {
  limit?: number;
  /** Only units whose file starts with this path. */
  path?: string;
}

export interface ApplyReport {
  applied: number;
  rejected: { id: string; reason: string }[];
}

/** The input as a whole cannot be read; nothing was applied. */
export class SummaryInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SummaryInputError';
  }
}

const CODE_LIMIT = 6000;
const MAX_LENGTH = 600;
const MAX_SENTENCES = 3;

const entriesSchema = z.array(z.object({ id: z.string(), bodyHash: z.string(), summary: z.string() }));

/** Units most likely to be reused come first, so a partial run helps most. */
function priority(u: Unit): number {
  if (u.kind === 'type') return 3;
  if (u.fragment) return 2;
  return u.exported ? 0 : 1;
}

const acceptsGenerated = (u: Unit): boolean => u.origin === 'source' && u.summarySource !== 'jsdoc';

export function pendingSummaries(config: Config, options: PendingOptions = {}): PendingReport {
  const store = openIndex(config);
  try {
    const pending = store
      .allUnits()
      .filter((u) => u.summarySource === 'none' && acceptsGenerated(u) && !u.deprecated && u.file.startsWith(options.path ?? ''))
      .sort((a, b) => priority(a) - priority(b) || a.id.localeCompare(b.id));
    return {
      remaining: pending.length,
      units: pending.slice(0, options.limit ?? pending.length).map((u) => ({
        id: u.id,
        bodyHash: u.bodyHash,
        kind: u.kind,
        signature: u.signature,
        code: u.code.slice(0, CODE_LIMIT),
      })),
    };
  } finally {
    store.close();
  }
}

/** Counts sentence ends, so `e.g.`, `i.e.` and `0.5` do not count. */
function sentences(text: string): number {
  return text.replace(/\b(?:e\.g|i\.e|etc|vs)\./gi, '').match(/[.!?](?=\s+\S|$)|[^.!?\s]$/g)?.length ?? 0;
}

function problemWith(summary: string, unit: Unit): string | null {
  if (summary === '') return 'the summary is empty';
  if (summary.length > MAX_LENGTH) return `the summary is over ${MAX_LENGTH} characters`;
  if (sentences(summary) > MAX_SENTENCES) return `the summary has more than ${MAX_SENTENCES} sentences`;
  if (isTrivialSummary(summary, unit.name)) return 'the summary only repeats the name';
  return null;
}

/** Stores summaries written for `pendingSummaries` units and updates search right away. */
export async function applySummaries(
  config: Config,
  entries: unknown,
  deps: { embedder?: Embedder } = {},
): Promise<ApplyReport> {
  const parsed = entriesSchema.safeParse(entries);
  if (!parsed.success) throw new SummaryInputError('expected a JSON list of { id, bodyHash, summary }');

  const store = openIndex(config);
  try {
    const rejected: ApplyReport['rejected'] = [];
    const accepted = new Map<string, string>();
    for (const { id, bodyHash, summary } of parsed.data) {
      const unit = store.get(id);
      const text = summary.replace(/\s+/g, ' ').trim();
      let reason: string | null = null;
      if (!unit) reason = 'no such unit';
      else if (unit.bodyHash !== bodyHash) reason = 'the code changed; list pending units again';
      else if (!acceptsGenerated(unit)) reason = 'the unit is described by its own docs';
      else reason = problemWith(text, unit);
      if (reason === null) accepted.set(bodyHash, text);
      else rejected.push({ id, reason });
    }

    // Copies of the same code share the summary.
    const updated = store.allUnits().flatMap((u): Unit[] => {
      const summary = accepted.get(u.bodyHash);
      return summary === undefined || !acceptsGenerated(u) ? [] : [{ ...u, summary, summarySource: 'generated' }];
    });
    if (updated.length > 0) {
      const embedder = deps.embedder ?? (await createEmbedder(config));
      const vectors = await embedder.embedDocuments(updated.map(documentText));
      store.transaction(() => {
        for (const [hash, summary] of accepted) store.putSummary(hash, summary);
        updated.forEach((u, i) => {
          const vector = vectors[i];
          if (!vector) throw new Error(`no embedding for ${u.id}`);
          store.upsert(u, vector);
        });
      });
    }
    return { applied: accepted.size, rejected };
  } finally {
    store.close();
  }
}
