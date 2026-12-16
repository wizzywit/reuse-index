# reuse-index M1: Index and Search — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a local index of every TS/JS/React unit in a repo (signature, type fingerprint, JSDoc summary, embedding) and expose intent-based reuse search through a CLI and an MCP server.

**Architecture:** ts-morph extracts units and type fingerprints; a workspace scanner decides which package owns a file and what it may import; units are stored in one SQLite file with FTS5 (BM25) and sqlite-vec (vectors). Search merges vector similarity, BM25 and fingerprint compatibility into one score, filters by the 0.6 floor, and returns at most 3 candidates with a verdict. Fragments, generated summaries, hooks, the gate and extraction are later milestones (M2–M5).

**Tech Stack:** Node ≥ 22, TypeScript 6 (ESM), ts-morph 28, better-sqlite3 13, sqlite-vec 0.1.9, @huggingface/transformers 4 (ONNX), @modelcontextprotocol/sdk 1.x, zod 4, vitest 5.

**Spec:** https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3 ("Reuse-first code index for coding agents: design spec"), sections Index schema, Matching and the decision ladder, Agent integration (MCP tools), Freshness, performance and models, Packaging (milestone 1).

## Global Constraints

- Package name (working): `reuse-index`; CLI binary `reuse-index`.
- Index folder: `.reuse-index/` at repo root, gitignored; one SQLite file `.reuse-index/index.db`.
- Fully local by default: no network calls except the one-time model download by transformers.js.
- Default embedding model: `onnx-community/Qwen3-Embedding-0.6B-ONNX`, last-token pooling, L2-normalized, truncated (Matryoshka) to **256** dimensions, then re-normalized.
- Query side uses the Qwen3 instruction prefix: `Instruct: Given a description or code of a function, component or hook, retrieve existing code that does the same job\nQuery: <text>`; documents get no prefix.
- At most **3** candidates per lookup; candidates below score **0.6** are dropped. `gateScore` **0.85** is stored in config now and used in M4.
- Score = `0.6 * semantic + 0.25 * fingerprint + 0.15 * keyword` (all in 0..1). Weights live in config.
- Index scope: own source plus workspace packages. Excluded always: `node_modules`, `dist`, `build`, `coverage`, `.next`, `*.min.js`, `*.d.ts` under own source, test/story/mock files (`*.test.*`, `*.spec.*`, `*.stories.*`, `__mocks__/`, `__fixtures__/`). Allowlisted dependency `.d.ts` indexing is config-ready but implemented in M2.
- `@deprecated` units are stored with `deprecated=true` and never returned as candidates.
- Verdicts in M1: `reuse` (exported, importable), `export-and-reuse` (not exported, same package), `promote` (owning package not importable from the query file). Never auto-applied.
- No `typescript@7` (native port lacks the JS API ts-morph needs).

## Review Focus

- A file with syntax errors or an unresolvable import: the build skips nothing else, indexes what ts-morph can parse, and records the file in `status.errors` instead of throwing. → Task 6 test `build survives a broken file`.
- A file deleted or renamed between builds: its old units disappear from search. → Task 6 test `removes units of deleted files`.
- `find_reusable` called before any index exists: a clear `IndexMissingError("run reuse-index build")`, not a SQLite error. → Task 7 test `throws IndexMissingError without index`.
- Config `dims` changed after a build: the store detects the mismatch and rebuilds from scratch instead of failing on vector insert. → Task 4 test `recreates store on dims change`.
- Query with neither `intent` nor `code`: a validation error naming both fields, in CLI and MCP. → Task 7 test `rejects empty query`, Task 8 test `find_reusable validates input`.

---

### Task 1: Scaffold, config and shared types

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `.gitignore`, `src/types.ts`, `src/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**
- Produces:
  - `src/types.ts`:
    ```ts
    export type UnitKind = 'function' | 'component' | 'hook' | 'type' | 'class' | 'method';
    export interface Unit {
      id: string;              // `${file}#${qualifiedName}`, e.g. "packages/utils/src/time.ts#humanizeMs"
      name: string; kind: UnitKind;
      file: string;            // repo-relative, posix separators
      startLine: number; endLine: number;
      exported: boolean;
      pkg: string;             // name from the owning package.json ("<root>" if unnamed)
      importPath: string;      // see Task 3
      signature: string; typeFingerprint: string;
      summary: string; summarySource: 'jsdoc' | 'none';
      deprecated: boolean; replacement: string | null;
      code: string; bodyHash: string;
    }
    export type Verdict = 'reuse' | 'export-and-reuse' | 'promote';
    export interface Candidate {
      id: string; name: string; kind: UnitKind; file: string; startLine: number;
      importPath: string; signature: string; summary: string;
      score: number; verdict: Verdict;
      parts: { semantic: number; fingerprint: number; keyword: number };
    }
    export interface Query { intent?: string; code?: string; file?: string; k?: number }
    ```
  - `src/config.ts`: `export interface Config { root: string; indexDir: string; include: string[]; exclude: string[]; allowlistDeps: string[]; model: string; dims: number; floorScore: number; gateScore: number; maxCandidates: number; weights: { semantic: number; fingerprint: number; keyword: number } }` and `export function loadConfig(root: string): Config` — reads optional `reuse-index.config.json` at `root`, shallow-merges over defaults, resolves `indexDir` to an absolute path.

- [ ] **Step 1: Scaffold.** `package.json` with `"type":"module"`, `"bin": {"reuse-index": "dist/cli.js"}`, `"engines": {"node": ">=22"}`, scripts `build` (`tsc -p .`), `test` (`vitest run`); deps `ts-morph@^28`, `better-sqlite3@^13`, `sqlite-vec@^0.1.9`, `@huggingface/transformers@^4`, `@modelcontextprotocol/sdk@^1`, `zod@^4`, `fast-glob@^3`; devDeps `typescript@~6.0`, `vitest@^5`, `@types/better-sqlite3`, `@types/node@^22`. tsconfig: `module`/`moduleResolution` `NodeNext`, `target` `ES2023`, `strict`, `outDir` `dist`, `rootDir` `src`. `.gitignore`: `node_modules`, `dist`, `.reuse-index`. Run `npm install`.

- [ ] **Step 2: Write the failing test** `test/config.test.ts`:
  - `defaults`: `loadConfig(tmp)` → `dims === 256`, `floorScore === 0.6`, `gateScore === 0.85`, `maxCandidates === 3`, `weights` deep-equals `{semantic:0.6, fingerprint:0.25, keyword:0.15}`, `model === 'onnx-community/Qwen3-Embedding-0.6B-ONNX'`, `indexDir === path.join(tmp, '.reuse-index')`, `exclude` contains `'**/node_modules/**'` and `'**/*.test.*'`.
  - `file overrides`: write `{"dims":128,"floorScore":0.5}` to `reuse-index.config.json` → those two change, `gateScore` stays `0.85`.

- [ ] **Step 3: Run** `npx vitest run test/config.test.ts` — expect FAIL (module not found).

- [ ] **Step 4: Implement** `src/types.ts` and `src/config.ts` as in Interfaces. Default `include`: `['**/*.{ts,tsx,js,jsx,mts,cts}']`; default `exclude`: every pattern listed in Global Constraints.

- [ ] **Step 5: Run** `npx vitest run test/config.test.ts && npx tsc --noEmit` — expect PASS, no type errors.

- [ ] **Step 6: Commit** `git add -A && git commit -m "scaffold reuse-index with config and shared types"`

---

### Task 2: Unit extraction and type fingerprints

**Files:**
- Create: `src/extract/units.ts`, `src/extract/fingerprint.ts`, `src/extract/hash.ts`
- Create fixture: `test/fixtures/sample-repo/` (see Step 1)
- Test: `test/extract.test.ts`, `test/fingerprint.test.ts`

**Interfaces:**
- Consumes: `Unit`, `UnitKind` from `src/types.ts`.
- Produces:
  - `export function typeFingerprint(params: {type: string; optional: boolean}[], returnType: string): string` — operates on type text already normalized by `normalizeType`.
  - `export function normalizeType(t: import('ts-morph').Type, depth?: number): string`
  - `export function fingerprintCompat(a: string, b: string): number` — 0..1.
  - `export function bodyHash(code: string): string` — sha1 hex of code with comments and all whitespace removed.
  - `export function extractUnits(sourceFile: import('ts-morph').SourceFile, root: string): Omit<Unit, 'pkg' | 'importPath'>[]`

- [ ] **Step 1: Create the fixture repo** `test/fixtures/sample-repo/`: root `package.json` `{"name":"sample","private":true,"workspaces":["packages/*","apps/*"]}`; `packages/utils/package.json` `{"name":"@sample/utils"}` with `src/time.ts` (exported `humanizeMs(ms: number, opts?: {short: boolean}): string` with JSDoc "Formats a millisecond duration as '2h 5m'.", plus non-exported `pad2(n: number): string`), `src/strings.ts` (exported `slugify(input: string): string`, exported `/** @deprecated use slugify */ toSlug(s: string): string`); `packages/ui/package.json` `{"name":"@sample/ui","dependencies":{"@sample/utils":"*"}}` with `src/Avatar.tsx` (exported `Avatar({label, src}: {label: string; src?: string})` returning JSX, JSDoc "Round user image with initials fallback.") and `src/useToggle.ts` (exported `useToggle(initial?: boolean): [boolean, () => void]`); `apps/web/package.json` `{"name":"@sample/web","dependencies":{"@sample/ui":"*"}}` with `src/pages/Report.tsx` (exported `ReportPage` component) and `src/broken.ts` containing a syntax error (`export function (`); plus `packages/utils/src/time.test.ts` (must be excluded). Add a `tsconfig.json` at fixture root with `"jsx":"react-jsx"`, `"allowJs":true`.

- [ ] **Step 2: Write failing tests** `test/fingerprint.test.ts`:
  - `spec example`: source `export function f(ms: number, opts?: {short: boolean}): string { return '' }` → fingerprint `'(number, ?{boolean}) -> string'`.
  - `names dropped, members sorted`: `(a: {z: string; a: number}) => void` → `'({number, string}) -> void'`.
  - `promise and jsx`: `async (id: string): Promise<number[]>` → `'(string) -> async number[]'`; a component returning JSX → return part `'jsx'`.
  - `unions sorted, depth limit`: `(x: 'a' | 'b' | null)` → param `'null|string'`; nested object 3 levels deep → innermost rendered `'obj'`.
  - `compat`: `fingerprintCompat(x, x) === 1`; `fingerprintCompat('(number) -> string', '(number, ?{boolean}) -> string')` is `>= 0.6` and `< 1`; `fingerprintCompat('(string) -> void', '(number) -> number') === 0`.

  `test/extract.test.ts` (load fixture with ts-morph `Project`):
  - `extracts kinds`: `humanizeMs` → kind `function`, `exported true`, `summary` equals the JSDoc text, `summarySource 'jsdoc'`; `Avatar` → `component`; `useToggle` → `hook`; `pad2` → `exported false`.
  - `deprecated`: `toSlug` → `deprecated true`, `replacement 'slugify'`.
  - `ids and lines`: `humanizeMs.id === 'packages/utils/src/time.ts#humanizeMs'`, `startLine` equals the line of the declaration.
  - `bodyHash ignores comments and whitespace`: same code with added comments/newlines → equal hash; changed literal → different hash.

- [ ] **Step 3: Run** `npx vitest run test/fingerprint.test.ts test/extract.test.ts` — expect FAIL.

- [ ] **Step 4: Implement `normalizeType`.** Rules, applied recursively with `depth` starting at 0, max 2: primitives and literal types → their base primitive (`'a'` → `string`); `Date`, `RegExp`, `Map`, `Set` keep their name; arrays/readonly arrays → `<elem>[]`; tuples → `[a, b]`; unions → member strings deduped, sorted, joined by `|`; `Promise<T>` → `async <T>`; `JSX.Element`, `ReactElement`, `ReactNode` → `jsx`; function types → `fn`; type parameters → `T`; `any`/`unknown` → `unknown`; object/interface types → `{` + property types (names dropped, optional marked `?`) sorted and joined by `, ` + `}`, and `obj` once `depth > 2`.

- [ ] **Step 5: Implement `typeFingerprint`** → `'(' + params.map(p => (p.optional ? '?' : '') + p.type).join(', ') + ') -> ' + returnType`. **`fingerprintCompat`**: parse both strings into param list + return; `1` if equal; else `0.5 * jaccard(required-param multiset) + 0.2 * jaccard(all-param multiset) + 0.3 * (returns equal ? 1 : 0)`, and `0` when both the required-param jaccard and the return match are 0.

- [ ] **Step 6: Implement `extractUnits`.** Collect top-level function declarations, exported/non-exported `const x = (…) => …` and `function` expressions, classes and their public methods (kind `method`, id `file#Class.method`), type aliases and interfaces (kind `type`, fingerprint `''`). Kind rules: name matches `/^use[A-Z]/` → `hook`; PascalCase name whose return type normalizes to `jsx` → `component`. Summary = JSDoc description (all paragraphs joined by a space, trimmed); `replacement` = first identifier after `@deprecated` that is word-like and followed by nothing or a sentence (e.g. `use slugify` → `slugify`), else `null`. `code` = full declaration text.

- [ ] **Step 7: Run** the two test files — expect PASS.

- [ ] **Step 8: Commit** `git commit -am "extract units and type fingerprints"` (add new files first).

---

### Task 3: Workspace packages and importability

**Files:**
- Create: `src/scope/workspace.ts`
- Test: `test/workspace.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface PackageInfo { name: string; dir: string /* repo-relative */; deps: Set<string> }
  export interface Workspace {
    packageOf(file: string): PackageInfo;                 // deepest package.json dir containing file
    canImport(fromFile: string, targetPkg: string): boolean; // same package, or targetPkg in fromFile's package deps/devDeps/peerDeps
    importPathOf(file: string, name: string): string;    // see Step 3
  }
  export function loadWorkspace(root: string): Workspace
  ```

- [ ] **Step 1: Write failing tests** against the Task 2 fixture:
  - `packageOf`: `packages/ui/src/Avatar.tsx` → `@sample/ui`; a file at fixture root → `sample`.
  - `canImport`: from `apps/web/src/pages/Report.tsx`: `@sample/ui` true, `@sample/web` true, `@sample/utils` false (not a direct dep).
  - `importPathOf`: `('packages/utils/src/time.ts','humanizeMs')` → `'@sample/utils/src/time'`; for a root-package file `src/a.ts` → `'src/a'`.

- [ ] **Step 2: Run** `npx vitest run test/workspace.test.ts` — expect FAIL.

- [ ] **Step 3: Implement.** Discover package.json files with fast-glob (excluding node_modules). `importPathOf`: for the root package, the repo-relative path without extension; for a named workspace package, `<name>/<path within package dir without extension>`. (Barrel/`exports` resolution is deferred to M2.)

- [ ] **Step 4: Run** — expect PASS. **Commit** `git commit -m "workspace package graph and importability"`.

---

### Task 4: Store (SQLite + FTS5 + sqlite-vec)

**Files:**
- Create: `src/store/store.ts`
- Test: `test/store.test.ts`

**Interfaces:**
- Consumes: `Unit` (Task 1).
- Produces:
  ```ts
  export interface Store {
    upsert(unit: Unit, embedding: Float32Array): void;
    deleteFile(file: string): void;                 // removes all units of that file
    fileHashes(): Map<string, string>;              // file -> content sha1 recorded at last build
    setFileHash(file: string, hash: string): void;
    get(id: string): Unit | undefined;
    vectorSearch(q: Float32Array, limit: number): { id: string; similarity: number }[]; // cosine, 0..1
    keywordSearch(text: string, limit: number): { id: string; score: number }[];        // normalized 0..1, best = 1
    fingerprintIndex(): { id: string; typeFingerprint: string }[];
    stats(): { units: number; files: number; builtAt: string | null; dims: number };
    setMeta(key: string, value: string): void;
    close(): void;
  }
  export function openStore(indexDir: string, dims: number): Store
  export function storeExists(indexDir: string): boolean
  ```

- [ ] **Step 1: Write failing tests** with 3 hand-made units and 4-dim fixed vectors (`openStore(tmp, 4)`):
  - `round trip`: `upsert` then `get` returns an equal `Unit`.
  - `vector search orders by cosine`: query vector equal to unit A's → A first with similarity ≈ 1 (±1e-4).
  - `keyword search`: query `'millisecond duration'` ranks the unit whose summary contains those words first with score 1.
  - `deleteFile removes from all three tables`: after `deleteFile`, `get`, vector and keyword search no longer return its units.
  - `recreates store on dims change`: open with 4, insert, close, `openStore(tmp, 8)` → `stats().units === 0`, `stats().dims === 8`, and an 8-dim upsert succeeds.

- [ ] **Step 2: Run** — expect FAIL.

- [ ] **Step 3: Implement.** Tables: `units(id TEXT PRIMARY KEY, file TEXT, json TEXT, deprecated INTEGER)`, `units_fts` (FTS5 over `id UNINDEXED, name, summary, signature, idents`, where `idents` = identifiers split on camelCase/snake_case and lowercased), `units_vec` (`vec0(id TEXT PRIMARY KEY, embedding float[<dims>] distance_metric=cosine)`), `files(file TEXT PRIMARY KEY, hash TEXT)`, `meta(key TEXT PRIMARY KEY, value TEXT)`. Load the extension with `sqliteVec.load(db)`. Store `dims` in `meta`; on mismatch, delete the db file and recreate. Similarity = `1 - distance`. Keyword score = BM25 rank normalized by dividing by the best rank in the result set (FTS5 `bm25()` is negative: use `-bm25()`). Use WAL mode.

- [ ] **Step 4: Run** — expect PASS. **Commit** `git commit -m "sqlite store with fts5 and sqlite-vec"`.

---

### Task 5: Embedders

**Files:**
- Create: `src/embed/embedder.ts`, `src/embed/hash-embedder.ts`, `src/embed/transformers-embedder.ts`
- Test: `test/embedder.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface Embedder {
    readonly dims: number;
    embedDocuments(texts: string[]): Promise<Float32Array[]>;
    embedQuery(text: string): Promise<Float32Array>;
  }
  export function createEmbedder(config: Config): Promise<Embedder>; // model === 'hash' → HashEmbedder, else TransformersEmbedder
  export function documentText(u: Unit): string; // `${u.name}\n${u.summary}\n${u.signature}\n${u.code.slice(0, 2000)}`
  ```

- [ ] **Step 1: Write failing tests:**
  - `hash embedder is deterministic and normalized`: same text → identical vectors; L2 norm ≈ 1; `dims` honored.
  - `hash embedder is lexical`: cosine("format duration ms", "humanize duration milliseconds") > cosine("format duration ms", "slugify string").
  - `matryoshka truncation`: `truncateNormalize(Float32Array.from([3,4,12,0]), 2)` → `[0.6, 0.8]`.
  - `real model` (skipped unless `REUSE_INDEX_E2E=1`): `dims === 256`; cosine(query "format a duration in milliseconds as text", doc for `humanizeMs`) > cosine(same query, doc for `slugify`).

- [ ] **Step 2: Run** — expect FAIL.

- [ ] **Step 3: Implement.** `HashEmbedder`: lowercase, split identifiers on camelCase and non-alphanumerics, hash each token and each token bigram with FNV-1a into `dims` buckets, L2-normalize (tests and CI only). `TransformersEmbedder`: `pipeline('feature-extraction', config.model, { dtype: 'q8' })`; take the last non-padding token's hidden state (use `pooling: 'last_token'` if the installed transformers.js accepts it, else select it from the output tensor via the attention mask), then `truncateNormalize(vec, config.dims)`; batch documents 16 at a time; prefix queries with the instruction from Global Constraints. Export `truncateNormalize(v: Float32Array, dims: number): Float32Array` from `embedder.ts`.

- [ ] **Step 4: Run** `npx vitest run test/embedder.test.ts` — PASS; then `REUSE_INDEX_E2E=1 npx vitest run test/embedder.test.ts -t "real model"` — PASS (downloads the model once). **Commit** `git commit -m "hash and transformers embedders"`.

---

### Task 6: Incremental build + CLI `build` and `status`

**Files:**
- Create: `src/index/build.ts`, `src/cli.ts`
- Test: `test/build.test.ts`

**Interfaces:**
- Consumes: `loadConfig`, `extractUnits`, `loadWorkspace`, `openStore`, `createEmbedder`, `documentText`.
- Produces:
  ```ts
  export interface BuildReport { filesScanned: number; filesChanged: number; filesRemoved: number; unitsWritten: number; errors: { file: string; message: string }[]; ms: number }
  export function buildIndex(config: Config, opts?: { paths?: string[]; embedder?: Embedder }): Promise<BuildReport>
  ```
  CLI: `reuse-index build [--root <dir>]`, `reuse-index status [--root <dir>]` (prints `stats()` and last report's errors as JSON).

- [ ] **Step 1: Write failing tests** (copy the fixture to a temp dir; config `model: 'hash'`, `dims: 64`):
  - `first build`: `unitsWritten > 0`; units for `humanizeMs`, `Avatar`, `useToggle`, `ReportPage` present with correct `pkg` and `importPath`; no unit from `time.test.ts`.
  - `build survives a broken file`: `errors` contains `apps/web/src/broken.ts`; other files in that package still indexed.
  - `second build is a no-op`: `filesChanged === 0`, `unitsWritten === 0`.
  - `only changed files re-embedded`: edit `strings.ts` → `filesChanged === 1`.
  - `removes units of deleted files`: delete `useToggle.ts`, rebuild → `filesRemoved === 1`, `get('packages/ui/src/useToggle.ts#useToggle')` undefined.
  - `paths option`: `buildIndex(config, { paths: ['packages/utils/src/time.ts'] })` scans exactly 1 file.

- [ ] **Step 2: Run** — expect FAIL.

- [ ] **Step 3: Implement.** Glob `include` minus `exclude`; compare each file's content sha1 with `fileHashes()`; for changed files: `deleteFile`, parse with one shared ts-morph `Project` (`skipAddingFilesFromTsConfig: true`, use the repo's `tsconfig.json` compiler options when present), `extractUnits`, fill `pkg`/`importPath` from the workspace, embed in batches, `upsert`, `setFileHash`. A file whose parse or extraction throws, or whose ts-morph source has syntactic diagnostics, goes to `errors` and keeps its previous units. Files in `fileHashes()` but no longer on disk → `deleteFile`. Write `builtAt` and the JSON report to `meta`. The CLI uses `node:util` `parseArgs` and prints the report as JSON.

- [ ] **Step 4: Run** — PASS. **Commit** `git commit -m "incremental build and cli build/status"`.

---

### Task 7: Search, scoring, verdicts + CLI `query`

**Files:**
- Create: `src/search/search.ts`
- Modify: `src/cli.ts` (add `query`)
- Test: `test/search.test.ts`

**Interfaces:**
- Consumes: `Store`, `Embedder`, `Workspace`, `fingerprintCompat`, `Config`.
- Produces:
  ```ts
  export class IndexMissingError extends Error {}
  export class QueryValidationError extends Error {}
  export function createSearcher(config: Config, deps?: { embedder?: Embedder }): Promise<{ findReusable(q: Query): Promise<Candidate[]>; close(): void }>
  ```
  CLI: `reuse-index query --intent "<text>" [--code-file <path>] [--file <path>] [--k 3]` → JSON array of `Candidate`.

- [ ] **Step 1: Write failing tests** (fixture built with the hash embedder, `dims: 64`):
  - `rejects empty query`: `findReusable({})` rejects with `QueryValidationError` whose message mentions `intent` and `code`.
  - `throws IndexMissingError without index`: `createSearcher` on an unbuilt temp dir rejects with `IndexMissingError` whose message contains `reuse-index build`.
  - `finds by intent`: `{ intent: 'humanize duration milliseconds', file: 'packages/ui/src/Avatar.tsx' }` → first candidate `humanizeMs`, verdict `reuse` (`@sample/ui` depends on `@sample/utils`).
  - `promote when not importable`: same intent with `file: 'apps/web/src/pages/Report.tsx'` → `humanizeMs` verdict `promote`.
  - `export-and-reuse for private units`: intent `'pad number two digits'`, `file` in `@sample/utils` → `pad2` verdict `export-and-reuse`; from another package → not returned at all.
  - `fingerprint lifts a renamed twin`: `{ code: 'export function formatDur(ms: number): string { return "" }' }` → `humanizeMs` in results with `parts.fingerprint >= 0.6`.
  - `deprecated never returned`: intent `'slug'` → no candidate named `toSlug`.
  - `floor and cap`: every candidate `score >= 0.6`; `length <= 3`; intent `'quantum entanglement'` → `[]`.

- [ ] **Step 2: Run** — expect FAIL.

- [ ] **Step 3: Implement.** Query text = `[intent, code].filter(Boolean).join('\n')`. When `code` is given, extract its units with ts-morph (in-memory file) and use the first unit's fingerprint; otherwise the fingerprint part is 0 and its weight is redistributed proportionally to the other two. Candidate pool = union of `vectorSearch(q, 20)` and `keywordSearch(text, 20)`; drop deprecated; score each with the weights from config; drop `< floorScore`; verdict per Global Constraints; non-exported units from a different package than `file` are dropped. Without `file`, every unit counts as importable. Sort by score, take `k ?? maxCandidates`.

- [ ] **Step 4: Run** — PASS. **Commit** `git commit -m "hybrid search with verdicts and cli query"`.

---

### Task 8: MCP server

**Files:**
- Create: `src/mcp/server.ts`
- Modify: `src/cli.ts` (add `mcp` subcommand: starts stdio server)
- Test: `test/mcp.test.ts`

**Interfaces:**
- Consumes: `createSearcher`, `buildIndex`, `openStore`, `loadConfig`.
- Produces: `export function createServer(config: Config): import('@modelcontextprotocol/sdk/server/mcp.js').McpServer` with tools:
  - `find_reusable` — input `{ intent?: string; code?: string; file?: string; k?: number (1..10) }` → text content: JSON `Candidate[]`.
  - `get_symbol` — input `{ id: string }` → JSON of the full `Unit`; `isError` result when unknown.
  - `index_status` — no input → JSON `{ ...stats(), lastReport }`.
  - `reindex` — input `{ paths?: string[] }` → JSON `BuildReport`.

- [ ] **Step 1: Write failing tests** using the SDK's `InMemoryTransport.createLinkedPair()` and a `Client`:
  - `lists four tools` with exactly the names above.
  - `find_reusable validates input`: call with `{}` → result `isError: true`, text mentions `intent` and `code`.
  - `find_reusable returns candidates`: on the built fixture → parsed JSON first item `name === 'humanizeMs'`.
  - `get_symbol unknown id` → `isError: true`.
  - `reindex then status`: `reindex` returns a report; `index_status.units > 0`.

- [ ] **Step 2: Run** — expect FAIL.

- [ ] **Step 3: Implement** with `McpServer.registerTool` and zod schemas; keep one searcher open for the server's lifetime and reopen it after `reindex`. Map `QueryValidationError`/`IndexMissingError` to `isError` results with the error message.

- [ ] **Step 4: Run** — PASS. Manually: `npm run build && node dist/cli.js mcp --root test/fixtures/sample-repo` starts and waits on stdio. **Commit** `git commit -m "mcp server with find_reusable, get_symbol, index_status, reindex"`.

---

### Task 9: Recall eval script and README

**Files:**
- Create: `eval/recall.ts`, `eval/queries.sample.json`, `README.md`
- Test: `test/recall.test.ts`

**Interfaces:**
- Consumes: `buildIndex`, `createSearcher`.
- Produces: `export function runRecall(root: string, queries: { intent?: string; code?: string; file?: string; expected: string }[], config?: Partial<Config>): Promise<{ recallAt3: number; misses: { query: string; got: string[] }[] }>`; CLI `npx tsx eval/recall.ts <repoRoot> <queries.json>` prints the result as JSON.

- [ ] **Step 1: Write `eval/queries.sample.json`** with 8 fixture queries phrased without the target's name (e.g. `"show how long something took in a readable way"` → `packages/utils/src/time.ts#humanizeMs`; `"user picture circle with fallback letters"` → `packages/ui/src/Avatar.tsx#Avatar`; `"boolean state you can flip"` → `packages/ui/src/useToggle.ts#useToggle`; `"turn a title into a url-safe string"` → `packages/utils/src/strings.ts#slugify`; plus 4 more you write over the same fixture).

- [ ] **Step 2: Write failing test** `test/recall.test.ts`: `runRecall(fixture, queries, { model: 'hash', dims: 64 })` returns `recallAt3` between 0 and 1 and one `misses` entry per miss (plumbing only; the hash embedder is not expected to score well).

- [ ] **Step 3: Implement** `runRecall`, then **run against the real model**: `REUSE_INDEX_E2E=1 npx tsx eval/recall.ts test/fixtures/sample-repo eval/queries.sample.json`. Record the number in the README. If recall@3 is below 0.75 on the fixture, report it to your human partner before continuing; do not tune weights to the 8 sample queries.

- [ ] **Step 4: README** — install, `reuse-index build`, `query`, the MCP config for Claude Code (`claude mcp add reuse-index -- npx reuse-index mcp --root .`), the config file fields with defaults, and the model license note (default Qwen3-Embedding-0.6B, Apache 2.0; jina-code-embeddings is CC BY-NC 4.0 and not shipped).

- [ ] **Step 5: Full check** `npx vitest run && npx tsc --noEmit` — all PASS. **Commit** `git commit -m "recall eval and readme"`.
