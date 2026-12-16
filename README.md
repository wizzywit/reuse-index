# reuse-index

A local, reuse-first code index for coding agents working on TypeScript, JavaScript, and React.

Coding agents search with grep and guessed names, so they miss existing utilities that have a different
name or shape, and write duplicates. `reuse-index` indexes every function, component, hook, class, and
type by what it does, and answers one question before new code is written: **does something here already
do this?**

> **Status:** early development. Everything below works, but a first pilot with agents showed no effect yet
> (see [Evaluation](#effect-on-agents)). The package is not published to npm, so install it from source.

## Contents

- [Features](#features)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Use with Claude Code](#use-with-claude-code)
- [CLI](#cli)
- [MCP server](#mcp-server)
- [Summaries](#summaries)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [Evaluation](#evaluation)
- [Development](#development)
- [Roadmap](#roadmap)
- [Keep a warm index in CI](#keep-a-warm-index-in-ci)
- [License](#license)

## Features

- **Checks edits as they happen:** hooks show your agent existing code before it writes a duplicate, and can
  block the edit if you want.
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

The index is written to `.reuse-index` in the indexed repository. Git ignores that folder by itself.

## Use with Claude Code

Set up a repository with one command:

```sh
node /path/to/reuse-index/dist/bin.js init --root /path/to/repo
```

It adds the following, keeps everything else in those files, and can be run again at any time:

- **Hooks** in `.claude/settings.local.json` that check each write, keep the index current, and tell new
  sessions about it
- **Skills** in `.claude/skills`: `reuse-first` for planning and `index-summaries` for missing descriptions
- **A section in `AGENTS.md`** for other agents, and a `.gitignore` entry

Then run the `claude mcp add` command it prints. To refresh the index after checkouts and merges as well, add
`--git-hooks`.

When your agent writes a new function that looks like an existing one, it sees this before the edit goes
through:

```text
reuse-index found existing code that may already do this:
1. for splitWords: splitIdentifiers from "../text.js" (src/text.ts:2)
   export function splitIdentifiers(text: string): string
   score 0.72  verdict: reuse  id: src/text.ts#splitIdentifiers
```

If the check fails or takes longer than a second, the edit goes through. Reasons are logged in
`.reuse-index/hook.log`.

### Block likely duplicates

By default the hooks only advise. With `"hooks": { "mode": "gate" }` in the [configuration](#configuration), a
new exported function, component, or hook that scores `gateScore` or higher is blocked. The agent has to
reuse the existing code, or record why it does not fit with the `acknowledge` tool. List these decisions with
`reuse-index ledger`.

How often this blocks an edit that should go through has not been measured, so try it before you rely on it.

## CLI

```text
reuse-index <command> [--root <dir>]
```

`--root` defaults to the current directory. From a source checkout, run `node dist/bin.js` in place of
`reuse-index`.

| Command | Description |
| --- | --- |
| `init` | Set up a repository for Claude Code and other agents; `--git-hooks` adds git hooks |
| `build` | Index the repository (incremental) |
| `status` | Show index statistics and files that failed to parse |
| `query` | Find reusable code |
| `summaries pending` | List units without a summary |
| `summaries apply` | Store written summaries |
| `extract <fragment id>` | Move part of a larger unit into its own function |
| `acknowledge <candidate id>` | Record a reuse decision, with `--verdict` and `--reason` |
| `ledger` | List recorded reuse decisions |
| `daemon` | Keep the index open for the hooks and the MCP server; `daemon stop` ends it |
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

Options for `extract`:

| Option | Description |
| --- | --- |
| `--name <name>` | Name of the new function (required) |
| `--export` | Export the new function |
| `--apply` | Write the file; without it the result is only printed |

`extract` uses TypeScript's own refactoring. It writes only when the part uses at most 3 variables of the
function around it, assigns none of them, does not use `this`, a test file imports the code it is taken from,
and the result has no new type errors. Run those tests afterward; the command does not.

## MCP server

Add the server to Claude Code from the repository you want to search. It uses the daemon and starts it when
needed:

```sh
claude mcp add reuse-index -- node /absolute/path/to/reuse-index/dist/bin.js mcp --root .
```

| Tool | Description |
| --- | --- |
| `find_reusable(intent?, code?, file?, k?)` | Find existing code that already does the job |
| `get_symbol(id)` | Get the full record of one indexed unit, with its source, callers, and tests |
| `acknowledge(candidate, verdict, reason)` | Record a decision, which lets a blocked edit through |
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
| `hooks` | `{ "mode": "advise" }` | `advise` shows matches before a write, `gate` also blocks likely duplicates, `off` does neither |
| `gateScore` | `0.85` | Score at which `gate` blocks |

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
   weight is spread over the other two. Between two components or two hooks, props, elements, state, and
   effects are compared instead of the fingerprint. A unit and its parts share one result.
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

### Search

The recall eval asks for known units without using their names, and counts how often the expected unit is
in the top 3:

```sh
npx tsx eval/run-recall.ts <repoRoot> eval/queries.bulletproof-react.json
```

Results with Qwen3-Embedding-0.6B (q8, 256 dims). "Above floor" counts only results that also reach the
default `floorScore` of 0.6, which is what an agent gets to see:

| Code | Generated summaries | Recall@3 | Recall@3 above floor |
| --- | --- | --- | --- |
| [bulletproof-react](https://github.com/alan2207/bulletproof-react) React app at `9506629`, 36 queries | No | 0.53 | 0.19 |
| | Yes | 0.89 | 0.78 |
| This repository at `41a5320`, 26 queries | No | 0.73 | 0.35 |
| | Yes | 0.85 | 0.69 |
| Sample fixture, 8 queries | No | 1.0 | 0.88 |

The React app set also has 10 control queries for things the app does not have. With summaries, 3 of them
still get a suggestion above the floor; without, none do.

Queries and summaries were written by separate agents that did not see each other's work (for this repository,
the queries were written before the summaries). The query files are in [`eval/`](eval).

Only 1 of the 36 React app queries finds its target with a score of 0.85 or more. At the default `gateScore`,
the gate therefore blocks only near copies. Both thresholds are still first guesses.

### Hook latency

Measured on an M1 Pro with the real model, including the start of Node: about 110 ms for an edit that adds a
function and 40 ms for one that does not. The first check after the daemon starts takes about 450 ms. In an
index of 15,000 units, the search itself takes about 25 ms on top of the embedding.

While a large repository is indexed for the first time, a check can take up to a second and then lets the edit
through.

### Effect on agents

A pilot found no effect yet. Claude Sonnet got 8 tasks in the React app above, once in each of three setups: alone,
with the MCP server and the skills, and with the hooks and the gate as well. In 6 tasks the app already has code
for part of the work; the other 2 are controls that need new code.

| | Alone | Server and skills | With hooks and gate |
| --- | --- | --- | --- |
| Tasks that reused the existing code | 5 of 6 | 5 of 6 | 5 of 6 |
| Sessions that asked the index | – | 3 of 8 | 8 of 8 |
| Edits blocked | – | – | 0 |
| Sessions that added type errors or copied code | 0 | 0 | 0 |
| Median time per task | 14.5 s | 19.8 s | 15.7 s |
| Cost of all 8 tasks | $0.56 | $0.66 | $0.65 |

Every result was checked against the code by hand. What this does and does not show:

- The app is small and tidy, so Claude finds most existing code by itself. Reusing twice as often, the goal of this
  project, is not possible when the starting point is 5 of 6. A larger or less tidy repository is needed to see a
  difference.
- In the one task where nothing was reused, the index did not return the expected hook either.
- With one run per task, the differences in time and cost can be chance.
- Agents had no shell, so extraction was not tested.

The runner and the tasks are in [`eval/agent`](eval/agent) and
[`eval/tasks.bulletproof-react.json`](eval/tasks.bulletproof-react.json), the results in
[`eval/agent/results/pilot.jsonl`](eval/agent/results/pilot.jsonl). To run it on an indexed repository:

```sh
npx tsx eval/agent/run.ts --repo <indexed repo> --tasks <tasks.json> --out <folder>
```

Each task starts three Claude Code sessions that use your account, with at most $2 per session by default.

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
- [x] Agent hooks, reuse gate, and extraction
- [ ] Eval with agents on a real repository, and tuned thresholds
- [ ] npm release and plugin marketplace

## Keep a warm index in CI

The index is one folder, so a CI cache is enough to start large repositories warm. For GitHub Actions:

```yaml
- uses: actions/cache@v4
  with:
    path: .reuse-index
    key: reuse-index-${{ github.sha }}
    restore-keys: reuse-index-
- run: node /path/to/reuse-index/dist/bin.js build
```

## License

[MIT](LICENSE)
