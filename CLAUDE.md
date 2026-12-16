# reuse-index — agent notes

Local, reuse-first code index for coding agents (TS/JS/React). Milestone 1 (index + search + MCP) is
implemented on branch `m1-index-and-search`. Spec: https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3.
Plan: `docs/superpowers/plans/2026-12-16-m1-index-and-search.md`.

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

- `src/extract` units, type fingerprints, body hash · `src/scope` workspace packages
- `src/store` SQLite + FTS5 + sqlite-vec · `src/embed` embedders · `src/index` incremental build
- `src/search` hybrid search + verdicts · `src/mcp` MCP server · `src/cli.ts`, `src/bin.ts` CLI
- `eval/` recall@3 runner · `test/fixtures/sample-repo` sample monorepo

## Next steps (open)

1. Verify the real model (never run so far: huggingface.co was blocked in the build environment):
   `REUSE_INDEX_E2E=1 npx vitest run test/embedder.test.ts` and
   `npx tsx eval/run-recall.ts test/fixtures/sample-repo eval/queries.sample.json`.
   Record the numbers in README's eval table. If recall@3 < 0.75, report before tuning anything.
2. Publish: `gh repo create reuse-index --private --source . --push`, push the branch, open a PR
   from `m1-index-and-search` to `main` listing the deferred minors below.
3. Deferred minors from the M1 review:
   - code-snippet queries build a fresh ts-morph Project per call (~200 ms); M3 hook budget is 150 ms
   - keyword scores are normalized by the top hit even when it is deprecated or filtered out
   - workspace scan ignores `config.exclude`, so fixture package.json files count as packages
   - root-package importPath (e.g. `src/a`) is not a valid specifier; barrel/exports resolution is M2
   - invalid `reuse-index.config.json` prints a stack trace instead of a one-line error
4. Then plan Milestone 2 (generated summaries, fragments, allowlisted dependency .d.ts) from the spec.
