# reuse-index — agent notes

Local, reuse-first code index for coding agents (TS/JS/React). Milestone 1 (index + search + MCP) is
on branch `m1-index-and-search`, milestone 2 (summaries, fragments, dependencies) on
`m2-summaries-and-fragments`. Spec: https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3.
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
- `eval/` recall@3 runner · `test/fixtures/sample-repo` sample monorepo

## Next steps (open)

1. Report, do not tune: the 0.6 floor drops correct hits (recall@3 0.85, above floor 0.69 on this repo's
   own source, see README). The spec tunes thresholds on half the tasks of a real repo and reports on the
   other half.
2. Milestone 3 (skill, SessionStart and PreToolUse hooks in inject-only mode, daemon) is gated on that eval.
   Open question in the spec: which repo seeds it, a private production codebase (needs approval) or an
   open-source React app.
3. Known limits of milestone 2:
   - functions nested in another function are reachable only as fragments of it
   - a body without blank lines is one statement group, so it yields no fragment
   - a fragment can cover almost all of its parent (one big `switch`), which costs a second summary
   - import resolution follows relative re-exports only, not one workspace package re-exporting another
   - fingerprints of types with many members are long (up to ~16k characters for ts-morph's own types)
