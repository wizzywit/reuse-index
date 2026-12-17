# reuse-index — agent notes

Local, reuse-first code index for coding agents (TS/JS/React). Milestones 1 to 6 of the spec
are implemented; tuning the hook thresholds is open. Spec: https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3.
Plans: `docs/superpowers/plans/`.

## Conventions

- Strict TypeScript, ESM, Node >= 22. No `any`: ESLint `strictTypeChecked` with `no-explicit-any` and
  `no-unsafe-*` as errors. Validate external data (JSON files, DB rows) with zod.
- Test-first: write the failing test, watch it fail, then implement. Tests use the lexical `hash`
  embedder (no download); real-model tests run only with `REUSE_INDEX_E2E=1`.
- Before every commit: `npm run check` (typecheck + lint + tests) must pass.
- Conventional, descriptive commits (`feat(scope): …`, `fix: …`) with a body explaining why.
  Author: Wisdom Emmanuel Praise <wisdompraise968@gmail.com>.
- Use current library versions; no `typescript@7` (ts-morph needs the JS compiler API).

## Layout

- `src/extract` units, fragments, scope facts, type fingerprints, body hash
- `src/scope` workspace packages, import resolution · `src/deps` allowlisted dependency types
- `src/summaries` pending/apply generated summaries · `skills/` agent skills
- `src/store` SQLite + FTS5 + sqlite-vec · `src/embed` embedders · `src/index` incremental build
- `src/search` hybrid search + verdicts · `src/mcp` MCP server · `src/cli.ts`, `src/bin.ts` CLI
- `src/service` one repo's index, shared by CLI, MCP and daemon · `src/daemon` socket server and client
- `src/hook.ts` hook script (Node built-ins only, must stay fast) · `src/hooks` edit checks, scored by `findSimilar`
- `src/ledger` acknowledgements · `src/refs` callers and tests · `src/refactor` extraction · `src/init.ts`
- `.claude-plugin/`, `hooks/` Claude Code plugin · `scripts/package.ts` builds the folder to publish
- `eval/` recall@3 runner, `eval/agent` agent eval · `test/fixtures/sample-repo` sample monorepo

## Next steps (open)

1. Checks on edits. How they are scored and tested: `eval/edit-checks.md`. Agent evals: runner `eval/agent/run.ts`,
   results in `eval/agent/results/`. On Umami (2026-12-17, 9 tasks) Claude reused code in 4 alone, 8 with server and
   skills, 9 with hooks and gate; time +3%. On Mastodon (9 tasks)
   4 alone and 9 with 0.1.4 as well as 0.1.5; no hints in any session, time +10%. Hints are right in about two of three cases on unseen
   code (whole functions 70%, code added inside a function 65%); raising that is open. Data from six repositories is
   used up for tuning (jellyfin-web, Umami, Excalidraw, Documenso, Outline, Mastodon), so test on others. `hooks.mode`
   stays `advise` and the limits stay at 0.6 and 0.85.
   Two known weak spots: 0.1.5 misses copies of very short functions (few names in common), and an index update after
   1.5 s can still delay the check of the next edit.
   Code without a name is compared by its names only: meaning says which feature it belongs to, not what it copies.
   Equal names are no reason to block: in jellyfin-web many functions called `showEditor` do different jobs.
   The hook keeps errors to itself, so look at `hookErrors` in an eval before judging the hints.
   Recall on a real React app is 0.89 with summaries (target 0.80), 0.78 above the floor.
2. npm release: `.github/workflows/release.yml` publishes from `main` when the version is new. 0.1.0 was
   published by hand on 2026-12-17. Connecting npmjs.com to the workflow is the owner's step (README, "Connect npm
   once"). Never raise the version unasked.
   `.claude-plugin/marketplace.json` points at the npm package, because the GitHub repo has no `dist/`. Do not
   publish the root: Claude Code installs a plugin's packages only when package.json and the bundled lockfile list
   the same dependencies, and npm installs development packages that such a lockfile lists.
3. Known limits:
   - small handlers inside a component are not indexed on their own, on purpose
   - `callers` and `testedBy` follow imports and other names at the top level of a file; uses through a function's
     result, such as `debounce(save)`, are missed
   - extraction of hook clusters whose statements are not adjacent, and of functions inside a function, is left to
     a person
   - no macOS x64: onnxruntime-node ships no binary for it. CI tests Linux and Windows with the `hash` embedder only;
     Cursor, Codex and VS Code are untested
