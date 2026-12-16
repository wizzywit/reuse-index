# reuse-index — agent notes

Local, reuse-first code index for coding agents (TS/JS/React). Milestones 1 to 6 of the spec
are implemented; the full agent eval is open. Spec: https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3.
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
- `src/hook.ts` hook script (Node built-ins only, must stay fast) · `src/hooks` edit checks
- `src/ledger` acknowledgements · `src/refs` callers and tests · `src/refactor` extraction · `src/init.ts`
- `.claude-plugin/`, `hooks/` Claude Code plugin
- `eval/` recall@3 runner, `eval/agent` agent eval · `test/fixtures/sample-repo` sample monorepo

## Next steps (open)

1. Agent eval (spec, "Eval plan"): the runner is `eval/agent/run.ts`. The pilot (24 sessions, 2026-12-16, results in
   `eval/agent/results/pilot.jsonl`) showed no difference: 5 of 6 tasks reused in every condition. Do not run the
   full eval (about 360 sessions, needs the owner's go-ahead) on bulletproof-react: the baseline leaves no room for
   the 2x target. It needs a larger or messier repo first. Until it has run, `hooks.mode` stays `advise` and the
   thresholds stay as they are: report, do not tune.
   Recall on a real React app is 0.89 with summaries (target 0.80), 0.78 above the floor; only 1 of 36 hits
   reaches the 0.85 gate.
2. npm release: `npm publish` is the owner's step. `.claude-plugin/marketplace.json` points at the npm
   package, because the GitHub repo has no `dist/`.
3. Known limits:
   - functions nested in another function are reachable only as fragments of it
   - a body without blank lines is one statement group, so it yields no fragment
   - `callers` and `testedBy` follow imports by name; uses through variables are missed
   - extraction of hook clusters whose statements are not adjacent is left to a person
