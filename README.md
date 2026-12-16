# reuse-index

A local, reuse-first code index for coding agents working on TypeScript, JavaScript, and React.

Coding agents search with grep and guessed names, so they miss existing utilities that have a different
name or shape, and write duplicates. `reuse-index` indexes every function, component, hook, class, and
type by what it does, and answers one question before new code is written: **does something here already
do this?**

> **Status:** early development. Milestone 1 (index, search, and MCP server) is implemented. The package
> is not published to npm, so install it from source.

## Contents

- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [CLI](#cli)
- [MCP server](#mcp-server)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Evaluation](#evaluation)
- [Development](#development)
- [Roadmap](#roadmap)
- [License](#license)

## Features

- **Search by intent or by code:** describe what you need, or pass the draft you are about to write.
- **Actionable verdicts:** each result says whether to import the code, export it first, or move it to a
  shared package.
- **Monorepo aware:** verdicts follow the dependencies between workspace packages.
- **Local:** the index is one SQLite file and the embedding model runs on your machine. The only network
  access is a one-time model download.
- **Incremental:** only files whose content changed are parsed and embedded again.

## Installation

Requires Node.js 22 or newer.

```sh
git clone https://github.com/wizzywit/reuse-index.git
cd reuse-index
npm install
npm run build
```

The first index build downloads the embedding model (about 600 MB). It is cached inside `node_modules`,
so reinstalling the dependencies downloads it again.

## Quick start

Index a repository, then ask for code that turns a title into a URL-safe string:

```sh
node dist/bin.js build --root /path/to/repo
node dist/bin.js query --root /path/to/repo \
  --intent "turn a title into a url-safe string" \
  --file packages/ui/src/NewThing.tsx
```

Each result names the existing code and says how to reuse it (shortened):

```json
[
  {
    "id": "packages/utils/src/strings.ts#slugify",
    "importPath": "@sample/utils/src/strings",
    "signature": "export function slugify(input: string): string",
    "summary": "Turns a title into a lowercase, url-safe string.",
    "score": 0.604,
    "verdict": "reuse"
  }
]
```

The index is written to `.reuse-index` in the indexed repository. Add that folder to its `.gitignore`.

## CLI

```text
reuse-index <command> [--root <dir>]
```

`--root` defaults to the current directory. From a source checkout, run `node dist/bin.js` in place of
`reuse-index`.

| Command | Description |
| --- | --- |
| `build` | Index the repository (incremental) |
| `status` | Show index statistics and files that failed to parse |
| `query` | Find reusable code |
| `mcp` | Run the MCP server on stdio |

Options for `query` (`--intent`, `--code-file`, or both are required):

| Option | Description |
| --- | --- |
| `--intent <text>` | What the new code should do |
| `--code-file <path>` | File with the code you are about to write |
| `--file <path>` | Where the new code will live, relative to the repository root; used for the verdict |
| `--k <1-10>` | Number of results (default: `maxCandidates`) |

## MCP server

Add the server to Claude Code from the repository you want to search:

```sh
claude mcp add reuse-index -- node /absolute/path/to/reuse-index/dist/bin.js mcp --root .
```

| Tool | Description |
| --- | --- |
| `find_reusable(intent?, code?, file?, k?)` | Find existing code that already does the job |
| `get_symbol(id)` | Get the full record of one indexed unit, including its source |
| `index_status()` | Show index statistics and files that failed to parse |
| `reindex(paths?)` | Index changed files, or only the given paths |

## Configuration

To change the defaults, add a `reuse-index.config.json` file to the root of the indexed repository. Every
field is optional.

| Field | Default | Description |
| --- | --- | --- |
| `model` | `onnx-community/Qwen3-Embedding-0.6B-ONNX` | Embedding model (transformers.js); `hash` selects the lexical test embedder |
| `dims` | `256` | Size of the truncated vectors; changing it rebuilds the index |
| `floorScore` | `0.6` | Results below this score are dropped |
| `maxCandidates` | `3` | Default number of results |
| `weights` | `{ "semantic": 0.6, "fingerprint": 0.25, "keyword": 0.15 }` | Score weights |
| `include` | `["**/*.{ts,tsx,js,jsx,mts,cts}"]` | Files to index |
| `exclude` | Dependencies, build output, `*.d.ts`, tests, stories, mocks, fixtures | Files to skip; replaces the default list ([`src/config.ts`](src/config.ts)) |
| `indexDir` | `.reuse-index` | Location of the index |
| `gateScore` | `0.85` | Reserved, not used yet |
| `allowlistDeps` | `[]` | Reserved, not used yet |

## How it works

1. **Extract:** ts-morph finds functions, arrow functions (including `memo` and `forwardRef`), classes,
   public methods, types, and interfaces. Hooks are named `use*`. Components are PascalCase units that
   return or contain JSX.
2. **Fingerprint:** parameter and return types are normalized, with names dropped and members sorted. For
   example, `(ms: number, opts?: { short: boolean }) => string` becomes `(number, ?{boolean}) -> string`,
   so renamed code with the same shape still matches.
3. **Store:** one SQLite file holds the units, with FTS5 for keyword search (BM25) and sqlite-vec for
   vector search (cosine).
4. **Search:** vector, keyword, and fingerprint matches form the candidate pool. Each candidate is scored
   `0.6 × semantic + 0.25 × fingerprint + 0.15 × keyword`. When the query has no code to fingerprint, that
   weight is spread over the other two.
5. **Verdict:** each result gets one of the verdicts below. Deprecated units are never returned.

| Verdict | Meaning |
| --- | --- |
| `reuse` | Import it |
| `export-and-reuse` | It is private; export it first |
| `promote` | It lives in a package that yours does not depend on; consider moving it to a shared package |

### Embedding model

The default model is Qwen3-Embedding-0.6B (Apache 2.0), run through its ONNX build with q8 weights and
last-token pooling. `jina-code-embeddings` scores higher on code retrieval, but it is licensed
CC BY-NC 4.0 (non-commercial) and ships only as GGUF, so it is not used.

## Evaluation

The recall eval asks for known units without using their names, and counts how often the expected unit is
in the top 3:

```sh
npx tsx eval/run-recall.ts <repoRoot> eval/queries.sample.json
```

Results on the sample fixture (8 queries):

| Embedder | Recall@3 | Recall@3 above floor |
| --- | --- | --- |
| hash (lexical, tests only) | 0.875 | 0 |
| Qwen3-Embedding-0.6B (q8, 256 dims) | 1.0 | 0.75 |

"Above floor" counts only hits that also reach the default `floorScore` of 0.6. With the real model, two
expected units rank in the top 3 but score below it, so a normal query would drop them: `humanizeMs`
(0.513) and `ReportStore` (0.599).

The fixture has only 11 units, so these numbers say little about a real codebase. An eval on a production
repository is planned for milestone 3.

## Development

```sh
npm run check   # typecheck, lint, and tests
npm test        # tests only; uses the lexical embedder, no download
REUSE_INDEX_E2E=1 npx vitest run test/embedder.test.ts   # real-model test
```

The code is strict TypeScript. ESLint bans `any`, and external data is validated with zod.

## Roadmap

- [x] Index, hybrid search, CLI, and MCP server
- [ ] Generated summaries, and splitting large functions into fragments
- [ ] Agent hooks, and an eval on a production repository
- [ ] Reuse gate and extraction

## License

[MIT](LICENSE)
