# Changelog

## 0.1.6

- **Checks on edits no longer wait for index updates.** Edited files are indexed once the agent has paused for 10 s,
  not after 1.5 s, when its next edit often arrives. In recorded sessions played again at their pace, no check timed out,
  and the mean time went from 372 to 110 ms.
- **A search finds code written a moment ago.** It indexes edited files first, for at most 3 s.

## 0.1.5

- **Better hints for code added inside an existing function.** A check now compares only the names such code uses. On 500
  additions from the history of Excalidraw, 64% of the hints were right instead of 46%, with 10 wrong ones instead of 32.
  It also gives fewer right ones, 18 instead of 27.
- **Faster.** A check of such code takes about 1 ms instead of 130 ms.

## 0.1.4

- **Checks on edits no longer fail on some React code.** They did so without notice for components that load code with
  `import()`.
- **Better hints.** A check now compares the code itself and the names it uses, also for code added inside an existing
  function. In a test on another app, 70% of the hints were right instead of 55%, and 8 of 9 matches that the gate
  would block instead of 18 of 28.
- **Fewer missed checks.** Edited files are indexed once the agent pauses, so checks no longer time out when edits come
  quickly.
- **Less waiting in Claude Code.** `find_reusable` is loaded at the start, which saves one request per session.
- **Agents without hooks ask more often.** The MCP server now tells every agent when to search.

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
