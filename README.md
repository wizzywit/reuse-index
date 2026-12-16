# reuse-index

A local, reuse-first code index for coding agents working on TypeScript, JavaScript, and React.

Coding agents search with grep and guessed names, so they miss existing utilities that have a different
name or shape, and write duplicates. `reuse-index` indexes every function, component, hook, class, and
type by what it does, and answers one question before new code is written: **does something here already
do this?**

> **Status:** early development. The index, search, MCP server, summaries, and fragments work; agent hooks
> are next. The package is not published to npm, so install it from source.

## Contents

- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [CLI](#cli)
- [MCP server](#mcp-server)
- [Summaries](#summaries)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Evaluation](#evaluation)
- [Development](#development)
- [Roadmap](#roadmap)
- [License](#license)

## Features

- **Search by intent or by code:** describe what you need, or pass the draft you are about to write.
- **Actionable verdicts:** each result says whether to import the code, export it first, extract it, or move
  it to a shared package, and gives the import path to use.
- **Finds parts of large units:** a useful block inside a long function or component is indexed on its own.
- **Knows your dependencies:** packages you allowlist are indexed from their type declarations.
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
    "importName": "slugify",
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
| `summaries pending` | List units without a summary |
| `summaries apply` | Store written summaries |
| `mcp` | Run the MCP server on stdio |

Options for `query` (`--intent`, `--code-file`, or both are required):

| Option | Description |
| --- | --- |
| `--intent <text>` | What the new code should do |
| `--code-file <path>` | File with the code you are about to write |
| `--file <path>` | Where the new code will live, relative to the repository root; used for the verdict |
| `--k <1-10>` | Number of results (default: `maxCandidates`) |

Options for `summaries`:

| Option | Description |
| --- | --- |
| `--limit <n>` | `pending`: list at most this many units |
| `--path <prefix>` | `pending`: list only units in files that start with this path |
| `--input <file>` | `apply`: JSON list of `{ id, bodyHash, summary }` |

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

## Summaries

Search compares your intent with a description of each unit. JSDoc is used when there is some; for the rest,
your coding agent writes the descriptions. This makes a large difference on code without JSDoc (see
[Evaluation](#evaluation)).

The [`index-summaries`](skills/index-summaries/SKILL.md) skill tells the agent how. To install it for Claude
Code, copy its folder:

```sh
cp -r skills/index-summaries ~/.claude/skills/
```

Then ask Claude Code to write the missing summaries for your repository. A summary is stored in the index and
belongs to one version of the code: it survives rebuilds, and is dropped when the code changes. `status` shows
how many units have none.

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
| `fragments` | `{ "minLines": 30, "minComplexity": 8 }` | A unit that reaches either limit is also indexed in parts |
| `allowlistDeps` | `[]` | Dependencies to index from their `.d.ts` files, e.g. `["lodash", "date-fns"]` |
| `gateScore` | `0.85` | Reserved, not used yet |

## How it works

1. **Extract:** ts-morph finds functions, arrow functions (including `memo` and `forwardRef`), classes,
   public methods, types, and interfaces. Hooks are named `use*`. Components are PascalCase units that
   return or contain JSX.
2. **Split:** units with 30 or more lines, or a cyclomatic complexity of 8 or more, are also indexed in parts:
   blocks of 5 or more statements, groups of React hooks that share state, and JSX subtrees of 3 or more
   elements.
3. **Fingerprint:** parameter and return types are normalized, with names dropped and members sorted. For
   example, `(ms: number, opts?: { short: boolean }) => string` becomes `(number, ?{boolean}) -> string`,
   so renamed code with the same shape still matches.
4. **Store:** one SQLite file holds the units, with FTS5 for keyword search (BM25) and sqlite-vec for
   vector search (cosine).
5. **Search:** vector, keyword, and fingerprint matches form the candidate pool. Each candidate is scored
   `0.6 × semantic + 0.25 × fingerprint + 0.15 × keyword`. When the query has no code to fingerprint, that
   weight is spread over the other two. A unit and its parts share one result.
6. **Verdict:** each result gets one of the verdicts below. Deprecated units are never returned.

| Verdict | Meaning |
| --- | --- |
| `reuse` | Import it |
| `export-and-reuse` | It is private, or its package does not expose it; export it first |
| `extract` | It is part of a larger unit; move it into its own function first. `fragment` lists the variables it uses |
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

Results with Qwen3-Embedding-0.6B (q8, 256 dims):

| Code | Index | Recall@3 | Recall@3 above floor |
| --- | --- | --- | --- |
| This repository at `41a5320`, 26 queries | Milestone 1 | 0.58 | 0.27 |
| This repository at `41a5320`, 26 queries | Current, without generated summaries | 0.73 | 0.35 |
| This repository at `41a5320`, 26 queries | Current, with generated summaries | 0.85 | 0.69 |
| Sample fixture, 8 queries | Current, without generated summaries | 1.0 | 0.88 |

The queries for this repository ([`eval/queries.self.json`](eval/queries.self.json)) were written before the
summaries, and the agent that wrote the summaries did not see them.

"Above floor" counts only hits that also reach the default `floorScore` of 0.6. The gap shows that the floor
drops correct results. It is not tuned yet: both code bases are small, and an eval on a production repository
is planned for that.

## Development

```sh
npm run check   # typecheck, lint, and tests
npm test        # tests only; uses the lexical embedder, no download
REUSE_INDEX_E2E=1 npx vitest run test/embedder.test.ts   # real-model test
```

The code is strict TypeScript. ESLint bans `any`, and external data is validated with zod.

## Roadmap

- [x] Index, hybrid search, CLI, and MCP server
- [x] Generated summaries, fragments of large units, and allowlisted dependencies
- [ ] Agent hooks, and an eval on a production repository
- [ ] Reuse gate and extraction

## License

[MIT](LICENSE)
