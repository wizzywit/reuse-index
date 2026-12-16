# reuse-index

A local, reuse-first code index for coding agents working on TypeScript, JavaScript and React.

Agents search code with grep and guessed names, so they miss existing utilities that have a different
name or shape and write duplicates. `reuse-index` indexes every function, component, hook, class and
type by what it does (JSDoc summary, normalized type signature, embedding) and answers one question
before new code is written: **does something here already do this?**

This is milestone 1 (index and search). Generated summaries, splitting large functions into
fragments, agent hooks, the reuse gate and extraction come in later milestones.

## How it works

- **Extraction** (ts-morph): functions, arrow/function consts (including `memo`/`forwardRef`),
  classes, public methods, types and interfaces. Hooks are `use*`; components are PascalCase units
  that return or contain JSX.
- **Type fingerprints**: parameter and return types with names dropped and members sorted, e.g.
  `(ms: number, opts?: { short: boolean }) => string` becomes `(number, ?{boolean}) -> string`.
  Renamed twins with the same shape are found even when nothing else matches.
- **Store**: one SQLite file at `.reuse-index/index.db` with FTS5 (BM25) and sqlite-vec (cosine).
- **Search**: the candidate pool comes from vector, keyword and fingerprint matches; each candidate is scored
  `0.6 × semantic + 0.25 × fingerprint + 0.15 × keyword`. Candidates below 0.6 are dropped and at most 3
  are returned.
- **Verdicts**: `reuse` (import it), `export-and-reuse` (private unit in the same package),
  `promote` (lives in a package the current one does not depend on). Deprecated units are never returned.
- **Incremental**: only files whose content changed are re-parsed and re-embedded.

Everything runs locally. The only network access is the one-time model download.

## Usage

Requires Node 22 or newer.

```sh
npm install
npm run build

node dist/bin.js build  --root /path/to/repo   # index (incremental)
node dist/bin.js status --root /path/to/repo   # stats and files that failed to parse
node dist/bin.js query  --root /path/to/repo --intent "format a duration as text" \
  --file packages/ui/src/NewThing.tsx           # where the new code will live
node dist/bin.js query  --root /path/to/repo --code-file draft.ts
```

### As an MCP server for Claude Code

```sh
claude mcp add reuse-index -- node /absolute/path/to/reuse-index/dist/bin.js mcp --root .
```

Tools: `find_reusable(intent?, code?, file?, k?)`, `get_symbol(id)`, `index_status()`, `reindex(paths?)`.

## Configuration

Optional `reuse-index.config.json` at the repo root. Every field is optional.

| Field | Default | Meaning |
| --- | --- | --- |
| `model` | `onnx-community/Qwen3-Embedding-0.6B-ONNX` | Embedding model (transformers.js). `hash` = lexical test embedder |
| `dims` | `256` | Matryoshka-truncated vector size; changing it rebuilds the index |
| `floorScore` | `0.6` | Candidates below this score are dropped |
| `gateScore` | `0.85` | Reserved for the reuse gate (milestone 4) |
| `maxCandidates` | `3` | Default number of candidates |
| `weights` | `{ "semantic": 0.6, "fingerprint": 0.25, "keyword": 0.15 }` | Score weights |
| `include` | `["**/*.{ts,tsx,js,jsx,mts,cts}"]` | Files to index |
| `exclude` | node_modules, dist, build, coverage, .next, `*.d.ts`, tests, stories, mocks | Files to skip |
| `indexDir` | `.reuse-index` | Where the index lives (add it to `.gitignore`) |

### Model and license

The default model is **Qwen3-Embedding-0.6B** (Apache 2.0), run locally through its ONNX build with
q8 weights and last-token pooling. `jina-code-embeddings` scores higher on code retrieval, but it is
licensed CC BY-NC 4.0 (non-commercial) and ships only as GGUF, so it is not used.

## Development

```sh
npm run check        # typecheck + lint + tests
npm test             # tests use the lexical hash embedder; no download needed
REUSE_INDEX_E2E=1 npx vitest run test/embedder.test.ts   # real model (downloads ~600 MB once)
```

The code is strict TypeScript: `any` is banned by ESLint (`no-explicit-any` and the `no-unsafe-*` rules,
`strictTypeChecked`), and external data (config, package.json, stored units) is validated with zod.

### Recall eval

```sh
npx tsx eval/run-recall.ts <repoRoot> eval/queries.sample.json
```

Queries are phrased without the target's name. `recallAt3` ignores the score floor and
`recallAt3AboveFloor` counts only hits that also clear it.

| Embedder | Repo | recall@3 | above floor |
| --- | --- | --- | --- |
| hash (lexical, tests only) | sample fixture, 8 queries | 0.875 | 0 |
| Qwen3-Embedding-0.6B (q8, 256 dims) | sample fixture, 8 queries | 1.0 | 0.75 |

With the real model, two expected units are in the top 3 but score below the default `floorScore` of
0.6, so a normal query would drop them: `humanizeMs` (0.513) and `ReportStore` (0.599).

The fixture has about 10 units, so top-3 recall there says little. The real measure is a seeded
eval on a production repo (milestone 3).
