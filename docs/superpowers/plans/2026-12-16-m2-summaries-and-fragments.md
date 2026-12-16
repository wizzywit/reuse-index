# reuse-index M2: Summaries, Fragments and Dependencies — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clear the deferred M1 minors, then let search match code that has no JSDoc (generated summaries), code inside large units (fragments) and allowlisted dependencies (`.d.ts`).

**Architecture:** Import paths move from index time to query time, because the right specifier depends on the importing file and on barrels that change without the unit changing. Fragments are ordinary `Unit` records with a `fragment` field, so store, embedding and search handle them without a second path. Summaries are written by the coding agent: the CLI lists units without one and applies the answers; they are cached by `bodyHash`.

**Tech Stack:** unchanged from M1 (no new dependencies).

**Spec:** https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3, sections Index schema, Fragments and extraction, Matching and the decision ladder, milestone 2.

## Global Constraints

- All M1 constraints hold: local only, at most 3 candidates, floor 0.6, gate 0.85 stored but unused, `any` banned, zod for external data.
- A function or component is split at **30** or more lines or cyclomatic complexity **8** or more; both configurable per repo.
- Fragment kinds: statement group of **5** or more statements; cluster of React hooks that share state; JSX subtree of **3** or more elements.
- A summary is **1 to 3 sentences**. Priority: non-trivial JSDoc, then generated, then a leading comment (fragments), then none.
- Embeddings are recomputed only for units whose embedded text changed.
- The MCP surface does not grow: summaries are CLI only.

## Out of scope (later milestones)

`reactShape`, `testedBy`, `callers`, the extract refactor and its gate (M5); hooks, daemon, staleness (M3); `acknowledge` (M4). Fragments report the scope facts the M5 gate needs, and nothing acts on them yet. `compose` and `extend` verdicts need the planning skill (M3).

## Review Focus

- An index built by M1, or with another model or other fragment limits, is opened: search refuses with "run reuse-index build", and build starts over but keeps generated summaries. → Task 2 `keeps generated summaries when the index is recreated`.
- Generated summaries arrive after the code changed: rejected and reported, the rest of the batch still applies. → Task 4 `rejects stale and unknown entries`.
- A large unit and its fragments all match: one slot, not three. → Task 3 `returns one candidate per unit family`.
- `export *` cycles between barrels: resolution terminates. → Task 1 `survives re-export cycles`.
- An allowlisted dependency that is not installed: reported in `errors`, the build continues. → Task 5 `reports a missing dependency`.

---

### Task 1: Deferred M1 minors

**Files:** create `src/scope/imports.ts`; modify `src/config.ts`, `src/cli.ts`, `src/scope/workspace.ts`, `src/search/search.ts`, `src/index/build.ts`, `src/types.ts`; test `test/imports.test.ts` and the existing suites.

**Interfaces — produces:**
- `class ConfigError extends Error`, thrown by `loadConfig` with a one-line message; `runCli` prints it and returns 1.
- `loadWorkspace(root: string, exclude?: readonly string[]): Workspace`; `importPathOf` is removed.
- `createImportResolver(root: string, workspace: Workspace): ImportResolver` with `resolve(unit, fromFile?): { importPath: string; importName: string | null; reachable: boolean }`.
- `Unit.importPath` is removed; `Candidate` gains `importName: string | null`.

Rules for `resolve`: same package gives a relative specifier from `fromFile` (with a `.js` extension under NodeNext); another package gives the entry point or `exports` subpath that re-exports the unit, under its exported name; without an `exports` field the deep path is the fallback; with one, an unexposed unit is not reachable and its verdict is `export-and-reuse`. Entry points that name build output (`dist/index.js`) map to source (`src/index.ts`).

- [ ] Config: invalid JSON, wrong type and unknown key each give one line naming the file and field
- [ ] Workspace: a `package.json` under an excluded path is not a package
- [ ] Search: keyword scores are normalized by the best hit that can be returned, so a deprecated unit no longer lowers the rest
- [ ] Search: `fingerprintOfCode` shares one ts-morph project (measured: ~100 ms to 2-6 ms)
- [ ] Imports: relative, barrel, alias, default, `exports` subpath and pattern, unreachable, cycle

### Task 2: Index identity and embedding reuse

**Files:** modify `src/store/store.ts`, `src/index/build.ts`, `src/mcp/server.ts`, `src/cli.ts`.

**Interfaces — produces:**
- `openStore(indexDir, dims, { mode?, buildKey? })`; `buildKeyOf(config: Config): string` covers schema version, model and fragment limits.
- `class StoreMismatchError extends Error`, parent of `StoreDimsMismatchError` and `StoreOutdatedError`.
- `Store.getSummary(bodyHash)`, `putSummary(bodyHash, summary)`, `vectorOf(id)`, `allUnits()`; `upsert(unit, embedding, owner?)`.
- `BuildReport.unitsEmbedded`.

- [ ] A changed build key refuses reads and recreates on write, keeping summaries
- [ ] Editing one unit in a file embeds one unit

### Task 3: Fragments

**Files:** create `src/extract/scope-facts.ts`, `src/extract/fragments.ts`; modify `src/extract/units.ts`, `src/types.ts`, `src/config.ts`, `src/embed/embedder.ts`, `src/store/store.ts`, `src/search/search.ts`.

**Interfaces — produces:**
- `UnitKind` gains `'fragment'`; `Unit.fragment: FragmentInfo | null` with `{ parentId, shape: 'statements' | 'hooks' | 'jsx', freeVars: string[], writesOuter: boolean, usesThis: boolean }`.
- `Config.fragments: { minLines: number; minComplexity: number }`.
- `Verdict` gains `'extract'`; `Candidate` gains `endLine` and `fragment`.

Decisions the spec leaves open: a statement group is a run of top-level statements without a blank line between them, counted with nested statements; a wrapper element whose only content is another qualifying subtree is skipped; a free variable is one declared in an enclosing function, not at module level; the fingerprint is built from free variables and the variables used after the fragment. Fragment ids are `<parent>>L<start>-<end>`; embedded text leaves the line range out so moving code costs nothing.

- [ ] Scope facts: reads, writes (assignment, update, destructuring), `this`, shorthand properties
- [ ] Splitting: small units give none; each shape; thresholds from config
- [ ] Search: verdict `extract`; one candidate per unit family

### Task 4: Generated summaries

**Files:** create `src/summaries/summaries.ts`, `src/summaries/trivial.ts`, `skills/index-summaries/SKILL.md`; modify `src/cli.ts`, `src/index/build.ts`, `src/extract/units.ts`.

**Interfaces — produces:**
- `isTrivialSummary(summary: string, name: string): boolean`
- `pendingSummaries(config, { limit?, path? }): { remaining: number; units: PendingUnit[] }`
- `applySummaries(config, entries: unknown, { embedder? }): Promise<{ applied: number; rejected: { id: string; reason: string }[] }>`
- CLI `summaries pending [--limit n] [--path prefix]` and `summaries apply --input <file>`

- [ ] JSDoc that only repeats the name counts as missing
- [ ] Pending lists exported units first and skips deprecated ones
- [ ] Apply updates search, survives a rebuild, and is dropped when the body changes

### Task 5: Allowlisted dependencies

**Files:** create `src/deps/dependencies.ts`; modify `src/index/build.ts`, `src/search/search.ts`.

**Interfaces — produces:** `loadDependency(root, workspace, name): DependencyTypes`; `Unit.origin: 'source' | 'dependency'`. Dependency units have ids like `lodash#debounce`, are callable exports only, and are keyed by package version so an unchanged install costs nothing. They are offered only to packages that declare the dependency.

- [ ] `export function`, `export *`, `export =` with an interface (lodash), `@types/*`
- [ ] Removed from the allowlist: units disappear. Missing: reported

### Task 6: Recall and docs

- [ ] `eval/queries.self.json`: queries against this repo's own source, pinned to the M1 commit; run M1, M2 without summaries, M2 with summaries
- [ ] README, CLAUDE.md
