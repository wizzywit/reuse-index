# reuse-index

A local, reuse-first code index for coding agents working on TypeScript, JavaScript, and React.

Coding agents search with grep and guessed names, so they miss existing utilities that have a different
name or shape, and write duplicates. `reuse-index` indexes every function, component, hook, class, and
type by what it does, and answers one question before new code is written: **does something here already
do this?**

> **Status:** early release. In [tests on three real apps](#effect-on-agents), Claude reused existing code in 28 of 30
> tasks with reuse-index and its hooks, and in 13 of 30 without it. On a small, tidy app it made no difference.

## Contents

- [Set up your project](#set-up-your-project)
- [Features](#features)
- [Everyday commands](#everyday-commands)
- [What your agent sees](#what-your-agent-sees)
- [Troubleshooting](#troubleshooting)
- [Summaries](#summaries)
- [Configuration](#configuration)
- [Reference](#reference)
- [How it works](#how-it-works)
- [Evaluation](#evaluation)
- [Development](#development)
- [Roadmap](#roadmap)
- [License](#license)

## Set up your project

You need Node.js 22 or newer and an existing TypeScript or JavaScript project. It is used on macOS with Apple
silicon. The automated tests also pass on Linux and Windows, but nobody has tried it with an agent or the real model
there yet. Intel Macs do not work, because the model runtime has no build for them.

In the root folder of your project:

```sh
npm install --save-dev reuse-index
npx reuse-index init
```

With pnpm or Yarn, use `pnpm add -D reuse-index` or `yarn add -D reuse-index` for the first step. Yarn has to use
`node_modules`, not Plug'n'Play.

`init` writes the settings for your agents and indexes your code. The first time, it also downloads the embedding
model (625 MB, once per computer). Indexing uses most of your CPU, so the fan may get loud: an app with 109 files
took about a minute on an M1 Pro. Later runs only index what changed. The package and its dependencies take up
about 800 MB in `node_modules`.

Then finish the setup for your agent:

| Agent | What to do |
| --- | --- |
| Claude Code | Start `claude` in the project and approve the `reuse-index` server when it asks |
| VS Code (Copilot) | Run `npx reuse-index init --vscode`; it reads the same `.mcp.json` file |
| Cursor | Run `npx reuse-index init --cursor`, then enable the server in the MCP settings |
| Codex | Run `npx reuse-index init --codex`, and trust the project when Codex asks |
| Other MCP clients | Add a stdio server with the command `npx reuse-index mcp`, started in the project folder |

Each agent gets the MCP server, a section in `AGENTS.md`, and two skills: `reuse-first` for planning and
`index-summaries` for missing descriptions. `init` puts the skills in `.claude/skills`, which Cursor reads too, and
for Codex in `.agents/skills` and for VS Code in `.github/skills`.

`--cursor` and `--codex` are only needed when the project has no `.cursor` or `.codex` folder yet. The checks before
each edit work in Claude Code only; other agents search when they follow the section in `AGENTS.md`. The setups for
VS Code, Cursor, and Codex follow the documentation of those tools and have not been tried in them yet.

Two more steps are worth it:

1. **Let your agent describe your code.** Ask Claude Code to "write the missing index summaries". On one React
   app, this raised the share of searches that find the right code from 53% to 89% (see [Search](#search)).
2. **Commit the files that `init` wrote.** Your team then only needs `npm install` and `npx reuse-index build`.

### Claude Code plugin, for all your projects

To use it everywhere without changing any repository, install the plugin instead. In Claude Code:

```text
/plugin marketplace add wizzywit/reuse-index
/plugin install reuse-index@reuse-index
/reload-plugins
```

The next session in a TypeScript or JavaScript project builds its index in the background. Until that and the first
model download are done, searches do not work yet. Use either the plugin or `init` in a project, not both, or
every check runs twice.

### Remove it

```sh
npx reuse-index daemon stop
npm uninstall reuse-index
```

Then delete `.reuse-index`, the two skills in `.claude/skills` and, if you have them, `.agents/skills` and
`.github/skills`, and the `reuse-index` entries in `.claude/settings.json`, `.mcp.json`, `AGENTS.md`, and the Cursor
and Codex settings. The model is in `~/Library/Caches/reuse-index` on macOS, `~/.cache/reuse-index` on Linux, and `%LOCALAPPDATA%\reuse-index` on Windows.

## Features

- **Checks edits as they happen:** hooks point your agent to existing code when it writes something similar, and can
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

## Everyday commands

Run these in your project. Your agent does the same through the MCP server, so you rarely need them.

```sh
npx reuse-index query "turn a title into a url-safe string"   # find code by what it does
npx reuse-index status                                        # what is indexed, and files with errors
npx reuse-index build                                         # index what changed
npx reuse-index --help                                        # all commands
```

Claude Code keeps the index current while it works. With another agent, run `build` after larger changes.

A result names the existing code and says how to reuse it (shortened):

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

## What your agent sees

When Claude Code writes a new function that looks like an existing one, it gets a hint like this one together with the
result of the edit, and can still switch to the existing code:

```text
reuse-index found existing code that may already do this:
1. for splitWords: splitIdentifiers from "../text.js" (src/text.ts:2)
   export function splitIdentifiers(text: string): string
   score 0.72  verdict: reuse  id: src/text.ts#splitIdentifiers
```

If the check fails or takes longer than two seconds, the edit goes through. Reasons are logged in
`.reuse-index/hook.log`.

### Block likely duplicates

By default the hooks only advise. With `"hooks": { "mode": "gate" }` in the [configuration](#configuration), a
new exported function, component, or hook that scores `gateScore` or higher is blocked. The agent has to
reuse the existing code, or record why it does not fit with the `acknowledge` tool. List these decisions with
`npx reuse-index ledger`.

Code that already calls the match, such as a wrapper, is never blocked.

The default `gateScore` of 0.85 is strict. In a trial, Claude was told to write a `slugify` function in a repository
that has one with the same name, signature, and purpose. It scored 0.83 and went through. With `"gateScore": 0.8` it
was blocked, and Claude exported the existing function instead. A lower value also blocks more edits that should go
through: in a [test on another app](eval/edit-checks.md), 8 of 9 matches at 0.85 or more were right, and 20 of 24 at
0.8 or more.

## Troubleshooting

| Problem | What to do |
| --- | --- |
| `Install reuse-index in this project first` | Run `npm install --save-dev reuse-index`, then `npx reuse-index init` again |
| Searches return `[]` | Nothing scored high enough. Describe what the code does rather than its name, and write the [summaries](#summaries) |
| `no index at …` | Run `npx reuse-index build` |
| A file is missing from the results | `npx reuse-index status` lists files that could not be read. Tests, stories, and build output are skipped |
| Claude Code does not list the server | Start it in the folder that holds `.mcp.json`, and check `/mcp` |
| The model cannot be downloaded | It comes from huggingface.co. Copy the cache folder from another computer, or set `REUSE_INDEX_MODELS` to a shared one |

## Summaries

Search compares your intent with a description of each unit. JSDoc is used when there is some; for the rest,
your coding agent writes the descriptions. This makes a large difference on code without JSDoc (see
[Evaluation](#evaluation)).

The [`index-summaries`](skills/index-summaries/SKILL.md) skill, which `init` and the plugin install, tells the agent
how. Ask Claude Code to "write the missing index summaries". A summary is stored in the index and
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
| `weights` | `{ "semantic": 0.6, "fingerprint": 0.25, "keyword": 0.15 }` | Score weights of searches; checks on edits have their own |
| `include` | `["**/*.{ts,tsx,js,jsx,mts,cts}"]` | Files to index |
| `exclude` | Dependencies, build output, `*.d.ts`, tests, stories, mocks, fixtures | Files to skip; replaces the default list ([`src/config.ts`](src/config.ts)) |
| `indexDir` | `.reuse-index` | Location of the index |
| `fragments` | `{ "minLines": 30, "minComplexity": 8 }` | A unit that reaches either limit is also indexed in parts |
| `allowlistDeps` | `[]` | Dependencies to index from their `.d.ts` files, e.g. `["lodash", "date-fns"]` |
| `hooks` | `{ "mode": "advise" }` | `advise` shows matches before a write, `gate` also blocks likely duplicates, `off` does neither |
| `gateScore` | `0.85` | Score at which `gate` blocks |

## Reference

### CLI

```text
npx reuse-index <command> [--root <dir>]
```

`--root` defaults to the current directory.

| Command | Description |
| --- | --- |
| `init` | Set up a project and index it |
| `build` | Index the repository (incremental) |
| `status` | Show index statistics and files that failed to parse |
| `query "<intent>"` | Find reusable code |
| `summaries pending` | List units without a summary |
| `summaries apply` | Store written summaries |
| `extract <fragment id>` | Move part of a larger unit into its own function |
| `acknowledge <candidate id>` | Record a reuse decision, with `--verdict` and `--reason` |
| `ledger` | List recorded reuse decisions |
| `daemon` | Keep the index open for the hooks and the MCP server; `daemon stop` ends it |
| `mcp` | Run the MCP server on stdio |

Options for `init`:

| Option | Description |
| --- | --- |
| `--cursor`, `--codex`, `--vscode` | Also set up that agent; for Cursor and Codex this happens by itself when `.cursor` or `.codex` exists |
| `--git-hooks` | Refresh the index after `git checkout` and `git merge`, while a daemon runs |
| `--no-build` | Do not index yet |

`init` keeps everything else in the files it edits and can be run again at any time, for example after an update.

Options for `query` (an intent, `--code-file`, or both are required):

| Option | Description |
| --- | --- |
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

### MCP server

`npx reuse-index mcp` runs the server on stdio. It uses the daemon and starts it when needed.

| Tool | Description |
| --- | --- |
| `find_reusable(intent?, code?, file?, k?)` | Find existing code that already does the job |
| `get_symbol(id)` | Get the full record of one indexed unit, with its source, callers, and tests |
| `acknowledge(candidate, verdict, reason)` | Record a decision, which lets a blocked edit through |
| `index_status()` | Show index statistics and files that failed to parse |
| `reindex(paths?)` | Index changed files, or only the given paths |

### Keep a warm index in CI

The index is one folder and the model another, so a CI cache is enough to start large repositories warm. For GitHub
Actions on Linux:

```yaml
- uses: actions/cache@v4
  with:
    path: |
      .reuse-index
      ~/.cache/reuse-index
    key: reuse-index-${{ github.sha }}
    restore-keys: reuse-index-
- run: npx reuse-index build
```

## How it works

1. **Extract:** ts-morph finds functions, arrow functions (including `memo` and `forwardRef`), classes,
   public methods, types, and interfaces. Hooks are named `use*`. Components are PascalCase units that
   return or contain JSX.
2. **Split:** units with 30 or more lines, or a cyclomatic complexity of 8 or more, are also indexed in parts:
   blocks of 5 or more statements, groups of React hooks that share state, and JSX subtrees of 3 or more
   elements. Blocks end at blank lines; code without any is divided at its comments or around its loops and
   conditions. Named functions inside a unit of any size are indexed too, except small handlers that depend on it.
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

Only 1 of the 36 React app queries finds its target with a score of 0.85 or more. These scores are for searches; checks
on edits have their own. How it works and how it was tested is described in
[`eval/edit-checks.md`](eval/edit-checks.md).

### Hook latency

Measured on an M1 Pro with the real model, including the start of Node: about 160 to 180 ms for an edit that adds a
function and 45 ms for one that adds none. The first check after the daemon starts takes 0.5 to 1 second, depending on
the size of the repository.

In recorded agent sessions, played again at their pace, a check took 110 ms on average and none timed out.

While a large repository is indexed for the first time, a check can take up to two seconds and then lets the edit
through.

### Effect on agents

Claude Sonnet got the same tasks in three setups, with one session each. In most tasks the app already has fitting code;
the others are controls that need new code. Tasks and rules were fixed before the first session, and every result was
checked by hand.

| Reused existing code | Claude alone | With server and skills | With hooks and gate as well |
| --- | --- | --- | --- |
| [Mastodon](eval/agent/results/mastodon.md), 9 tasks | 4 | not tested | **9** |
| [Umami](eval/agent/results/umami.md), 9 tasks | 4 | 8 | **9** |
| [jellyfin-web](eval/agent/results/jellyfin-web.md), 12 hard tasks | 5 | **11** | **10** |
| [Small, tidy app](eval/agent/results/pilot.jsonl), 6 tasks, pilot | 5 | 5 | 5 |

| On Umami | Claude alone | With server and skills | With hooks and gate as well |
| --- | --- | --- | --- |
| Controls blocked by mistake | – | – | 0 of 3 |
| Mean time per task | 27.1 s | 27.1 s | 28.0 s |
| Cost of all 12 tasks | $1.39 | $1.41 | $1.48 |

Keep in mind:

- The tasks were chosen because fitting code exists. Expect a smaller gap in everyday work.
- It is one session per task, with one model, so the exact numbers would vary.
- The Umami tasks were run twice with reuse-index, and the table shows the second run. In the first run, the server and
  skills reached 5 of 9, and the hooks and gate 9 of 9.
- Most of the gain comes from searching before writing, not from the hints. On Umami, the checks on edits gave 10 hints
  in 24 sessions: 4 of the 5 for new functions were right, and none of the 5 for code added inside a function. They
  changed the result of one task, in both runs. On Mastodon there were no hints, because Claude had searched before it
  wrote. The gate did not block anything.
- In larger [tests of the checks alone](eval/edit-checks.md), on code they had not seen, about two of three hints were
  right.
- On Mastodon, a task took 22.4 s instead of 20.3 s on average, and the cost rose by 10%.

To run it on an indexed repository:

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

To run a source checkout on another project, use `node <checkout>/dist/bin.js` after `npm install` and
`npm run build`. `node <checkout>/dist/bin.js init --root <project>` sets a project up with it, for you alone.

### Publish a release

Merging to `main` publishes to npm when the version is new. In the pull request:

1. Set the new version in `package.json`, `.claude-plugin/plugin.json`, and `src/version.ts`, and run
   `npm install --package-lock-only`. A test checks that the versions match.
2. Describe the changes in `CHANGELOG.md`.

After the merge, the [Release](.github/workflows/release.yml) workflow runs all checks, publishes, and creates the Git
tag. The plugin marketplace in this repository points to the npm package, so it needs no extra step.

#### Connect npm once

The workflow uses npm's [trusted publishing](https://docs.npmjs.com/trusted-publishers), so no npm token is stored on
GitHub. The owner of the package sets it up in the package settings on npmjs.com, under "Trusted publisher":

1. Choose GitHub Actions and enter the user `wizzywit`, the repository `reuse-index`, and the workflow `release.yml`.
   Leave the environment empty, and allow `npm publish`.
2. Release a new version within 2 days. npm drops a connection that has not published by then.

To publish by hand instead, run `npm login`, `npm run package`, and `npm publish ./package`. The root folder is
private and cannot be published.

## Roadmap

- [x] Index, hybrid search, CLI, and MCP server
- [x] Generated summaries, fragments of large units, and allowlisted dependencies
- [x] Agent hooks, reuse gate, and extraction
- [x] Eval with agents on a real repository
- [x] Checks on edits compare what the code does, tested on a second repository
- [x] Better hints for code added inside a function
- [ ] Higher share of right hints: about two of three on code the checks have not seen
- [x] One-command setup, npm package, and Claude Code plugin

## License

[MIT](LICENSE)
