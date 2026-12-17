import path from 'node:path';
import type { Config } from '../config.js';
import { createEmbedder, type Embedder } from '../embed/embedder.js';
import { checkEdit, SILENT, type CheckResult } from '../hooks/check.js';
import { editOf } from '../hooks/declarations.js';
import { buildIndex, isIndexed, META_LAST_REPORT, staleFiles, type BuildReport } from '../index/build.js';
import { AcknowledgeError, createLedger, type Acknowledgement } from '../ledger/ledger.js';
import { referencesTo, type References } from '../refs/references.js';
import { repoRelative } from '../root.js';
import { createSearcher, type Searcher } from '../search/search.js';
import { openIndex } from '../store/open-index.js';
import { storeExists, type StoreStats } from '../store/store.js';
import type { Candidate, Query, Unit } from '../types.js';

export type IndexStatus =
  | { indexed: false; hint: string }
  | ({ indexed: true; staleFiles: number; lastReport: unknown } & StoreStats);

export type UnitDetail = Unit & References;

/** Everything the CLI, the MCP server and the hooks ask of one repo's index. */
export interface Service {
  find(query: Query): Promise<Candidate[]>;
  /** A unit with who uses and who tests it. */
  symbol(id: string): UnitDetail | undefined;
  status(): IndexStatus;
  reindex(paths?: readonly string[]): Promise<BuildReport>;
  /** Reindexes files, given by any path; leaves out those the index does not cover. */
  reindexFiles(files: readonly string[]): Promise<void>;
  /** Checks a Write or Edit before it happens; takes the PreToolUse hook's input. */
  check(hookInput: unknown): Promise<CheckResult>;
  /** Records a decision about a candidate, which lets a blocked edit through. Throws AcknowledgeError. */
  acknowledge(decision: Acknowledgement): void;
  dispose(): void;
}

/** A searcher stays open until its last query is done, also when a build replaced it. */
interface OpenSearcher {
  searcher: Searcher;
  users: number;
  retired: boolean;
}

const sessionOf = (hookInput: unknown): string =>
  typeof hookInput === 'object' && hookInput !== null && 'session_id' in hookInput && typeof hookInput.session_id === 'string'
    ? hookInput.session_id
    : '';

export function createService(config: Config, deps: { embedder?: Embedder } = {}): Service {
  let embedder: Promise<Embedder> | undefined = deps.embedder && Promise.resolve(deps.embedder);
  let current: Promise<OpenSearcher> | undefined;
  let builds: Promise<unknown> = Promise.resolve();
  const shown = new Set<string>();
  const ledger = createLedger(config.indexDir);

  const getEmbedder = (): Promise<Embedder> => {
    embedder ??= createEmbedder(config).catch((err: unknown) => {
      embedder = undefined;
      throw err;
    });
    return embedder;
  };

  const closeIfDone = (s: OpenSearcher): void => {
    if (s.retired && s.users === 0) s.searcher.close();
  };
  const retire = (): void => {
    const old = current;
    current = undefined;
    old?.then(
      (s) => {
        s.retired = true;
        closeIfDone(s);
      },
      () => undefined,
    );
  };
  const withSearcher = async <T>(use: (s: Searcher) => Promise<T>): Promise<T> => {
    current ??= getEmbedder()
      .then((e) => createSearcher(config, { embedder: e }))
      .then((searcher) => ({ searcher, users: 0, retired: false }));
    const opening = current;
    let open: OpenSearcher;
    try {
      open = await opening;
    } catch (err) {
      if (current === opening) current = undefined;
      throw err;
    }
    open.users++;
    try {
      return await use(open.searcher);
    } finally {
      open.users--;
      closeIfDone(open);
    }
  };

  const symbol = (id: string): UnitDetail | undefined => {
    const store = openIndex(config);
    try {
      const unit = store.get(id);
      return unit && { ...unit, ...referencesTo(config, store, unit) };
    } finally {
      store.close();
    }
  };

  const reindex = (paths?: readonly string[]): Promise<BuildReport> => {
    // One at a time: two builds of the same file would embed it twice.
    const build = builds.then(async () => {
      const report = await buildIndex(config, { embedder: await getEmbedder(), ...(paths && { paths }) });
      retire();
      return report;
    });
    builds = build.catch(() => undefined);
    return build;
  };

  return {
    find: (query) => withSearcher((s) => s.findReusable(query)),

    symbol,

    status() {
      if (!storeExists(config.indexDir)) return { indexed: false, hint: 'run npx reuse-index build' };
      const store = openIndex(config);
      try {
        const last = store.getMeta(META_LAST_REPORT);
        return {
          indexed: true,
          ...store.stats(),
          staleFiles: staleFiles(config, store),
          lastReport: last === null ? null : (JSON.parse(last) as unknown),
        };
      } finally {
        store.close();
      }
    },

    reindex,

    async reindexFiles(files) {
      const covered = files.flatMap((f) => repoRelative(config.root, f) ?? []).filter((f) => isIndexed(config, f));
      if (covered.length > 0) await reindex(covered);
    },

    async check(hookInput) {
      if (config.hooks.mode === 'off') return SILENT;
      const edit = editOf(config.root, hookInput);
      if (!edit || !isIndexed(config, edit.file)) return SILENT;
      const session = sessionOf(hookInput);

      const result = await checkEdit(edit, config, {
        find: (draft) => withSearcher((s) => s.findSimilar(draft)),
        isAcknowledged: (candidate) => ledger.isAcknowledged(session, candidate),
        onBlock: (candidates) => {
          ledger.blocked(session, candidates);
        },
      });
      if (result.decision !== 'inject') return result;
      // Retrying or extending an edit would repeat the same advice.
      const key = `${session}\n${path.posix.normalize(edit.file)}\n${result.text}`;
      if (shown.has(key)) return SILENT;
      shown.add(key);
      return result;
    },

    acknowledge(decision) {
      if (!symbol(decision.candidate)) throw new AcknowledgeError(`no unit with id ${decision.candidate}`);
      ledger.add(decision);
    },

    dispose: retire,
  };
}
