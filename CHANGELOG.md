# Changelog

## 0.1.3

No change to the tool. The README now shows the results of a test on a large app: Claude reused existing code in 11 of
12 tasks with the server and the skills, and in 5 of 12 without them. It also says what did not work yet.

## 0.1.2

- `init` adds the two skills for Codex as well, and for VS Code with the new option `--vscode`. Cursor already reads
  the ones of Claude Code.

## 0.1.1

No change to the tool. The README says more clearly what works and what is still being measured, and the automated
tests now also run on Linux and Windows. First version published by GitHub Actions.

## 0.1.0

First release.

- Index of functions, components, hooks, classes, and types, with search by intent or by code
- MCP server with `find_reusable`, `get_symbol`, `acknowledge`, `index_status`, and `reindex`
- Setup with `reuse-index init` for Claude Code, VS Code, Cursor, and Codex, and a Claude Code plugin
- Hooks that point to existing code when something similar is written, and can block it
- Extraction of parts of larger functions with TypeScript's own refactoring
