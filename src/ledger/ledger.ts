import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const VERDICTS = ['reuse', 'compose', 'extract', 'extend', 'new'] as const;

export interface Acknowledgement {
  /** Id of the candidate the decision is about. */
  candidate: string;
  verdict: (typeof VERDICTS)[number];
  reason: string;
}

const entrySchema = z.object({
  time: z.string(),
  /** Null for a decision made before anything was blocked; it counts for every session for a while. */
  session: z.string().nullable(),
  candidates: z.array(z.string()),
  verdict: z.enum(VERDICTS),
  reason: z.string(),
});
export type LedgerEntry = z.infer<typeof entrySchema>;

export class AcknowledgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AcknowledgeError';
  }
}

export interface Ledger {
  /** Remembers what a session was blocked for, so the acknowledgement can be credited to it. */
  blocked(session: string, candidates: readonly string[]): void;
  add(decision: Acknowledgement): void;
  isAcknowledged(session: string, candidate: string): boolean;
  entries(): readonly LedgerEntry[];
}

const FILE = 'ledger.jsonl';
const PLANNED_FOR_MS = 12 * 60 * 60 * 1000;
const MIN_REASON = 10;
const MIN_DIFFERENT_LETTERS = 5;

function read(file: string): LedgerEntry[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        return [entrySchema.parse(JSON.parse(line))];
      } catch {
        // An empty last line, or one cut off by a crash.
        return [];
      }
    });
}

/** Decisions about candidates, kept as JSON lines next to the index so they can be reviewed later. */
export function createLedger(indexDir: string, now: () => number = Date.now): Ledger {
  const file = path.join(indexDir, FILE);
  let entries: LedgerEntry[] = [];
  let readSize = -1;
  /** Entries on disk, read again when another process added some. */
  const load = (): LedgerEntry[] => {
    const size = existsSync(file) ? statSync(file).size : 0;
    if (size !== readSize) {
      entries = read(file);
      readSize = size;
    }
    return entries;
  };
  /** Latest block per candidate. */
  const pending = new Map<string, { session: string; candidates: readonly string[] }>();

  return {
    blocked(session, candidates) {
      for (const c of candidates) pending.set(c, { session, candidates });
    },
    add({ candidate, verdict, reason }) {
      const text = reason.trim();
      const letters = new Set(text.toLowerCase().match(/\p{L}/gu));
      if (text.length < MIN_REASON || letters.size < MIN_DIFFERENT_LETTERS) {
        throw new AcknowledgeError('the reason must say in a sentence why the candidate does or does not fit');
      }
      const block = pending.get(candidate);
      const entry: LedgerEntry = {
        time: new Date(now()).toISOString(),
        session: block?.session ?? null,
        candidates: [...(block?.candidates ?? [candidate])],
        verdict,
        reason: text,
      };
      mkdirSync(indexDir, { recursive: true });
      appendFileSync(file, `${JSON.stringify(entry)}\n`);
      for (const c of entry.candidates) if (pending.get(c) === block) pending.delete(c);
    },
    isAcknowledged: (session, candidate) =>
      load().some(
        (e) =>
          e.candidates.includes(candidate) &&
          (e.session === null ? now() - Date.parse(e.time) < PLANNED_FOR_MS : e.session === session),
      ),
    entries: load,
  };
}
