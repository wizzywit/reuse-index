# reuse-index M3–M6: Agent Integration, Gate, Extraction, Packaging — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the reuse check happen by itself: at planning time through a skill, and at every write through hooks backed by a warm daemon; then let the agent extract fragments safely, and package all of it.

**Architecture:** One daemon per repo keeps the model and index open and answers newline-delimited JSON on a local socket. Hooks are a small script without dependencies that forwards the hook input and prints the daemon's answer, so a slow or dead daemon can only ever mean "no advice". All decisions (what is new, what matches, block or not) live in the daemon.

**Tech Stack:** unchanged. No tree-sitter: see Decisions.

**Spec:** https://claude.ai/artifact/VBY2zQzXugJDZtZ3NX5Jm3, sections Agent integration, Freshness, Fragments and extraction, React matching, Packaging.

## Global Constraints

- All M1 and M2 constraints hold.
- Hook lookup with a warm daemon: under **150 ms** p95. Edit without new declarations: under **20 ms** in the daemon.
- The hook fails open: a timeout, a crash or a missing daemon lets the edit through and is logged.
- Injected context: at most **3** candidates, about **400 tokens**.
- Only a new **exported** function, component or hook at **0.85** or more without an acknowledgement is blocked. Inline logic never is.
- The MCP surface is exactly: `find_reusable`, `get_symbol`, `acknowledge`, `index_status`, `reindex`.
- Extraction on the agent's own account needs: at most **3** free variables, no write to an outer variable, no `this`, tests that cover the parent.

## Decisions

- **TypeScript's parser instead of tree-sitter in the hook.** It tolerates edit fragments and takes under 1 ms once warm (measured), and it runs in the daemon, so the hook itself stays a plain Node script.
- **The hook embeds name, doc comment and signature, not the body.** Embedding costs about 1 ms per token (measured on an M1 Pro), so a body would blow the budget. The full code still goes into the type fingerprint.
- **Blocking is off by default** (`hooks.mode: "advise"`); `"gate"` turns it on. The spec ships the gate only once an eval shows under 5% wrongful blocks, and that eval has not run.
- **`acknowledge` carries no session id**, because MCP tools do not get one. The daemon remembers which session a block was issued to and credits that session; an acknowledgement made before any block counts for every session for 12 hours.
- **`compose`, `extend` and `new` are the agent's verdicts**, given in the skill and in `acknowledge`. The index cannot tell whether two units together do a job.

## Review Focus

- Two hooks start a daemon at the same time: one wins, the other exits. → M3 `a second daemon for the same repo exits`.
- The repo path is long: the socket still opens (macOS allows 104 bytes). → M3 `keeps the socket path short`.
- A Write that replaces a file reports the file's own units as duplicates of themselves. → M3 `does not match a unit against itself`.
- The daemon runs an older version than the hook after an update: it is replaced. → M3 `replaces a daemon of another version`.
- An extraction changes a file that was edited after indexing: refused. → M5 `refuses when the file changed since indexing`.

---

### M3: Daemon, skill, advisory hooks

**Files:** create `src/daemon/{protocol,server,client}.ts`, `src/hooks/{declarations,check,render}.ts`, `src/hook.ts`, `skills/reuse-first/SKILL.md`; modify `src/cli.ts`, `src/config.ts`, `src/mcp/server.ts`, `src/search/search.ts`.

**Interfaces — produces:**
- `socketPath(root: string): string`; `request(socket, message, timeoutMs): Promise<Response>` using only Node built-ins
- `startDaemon(config, deps?): Promise<Daemon | null>`, null when one is already running
- `newDeclarations(edit: { file, before: string | null, after: string }): NewDeclaration[]` with `{ name, kind, exported, summary, signature, code }`, kind `'block'` for inline logic
- `checkEdit(...)`: `{ decision: 'silent' | 'inject' | 'block', text: string }`
- CLI `daemon`, `daemon stop`; `dist/hook.js pre-tool-use | post-tool-use | session-start`
- `Config.hooks: { mode: 'off' | 'advise' | 'gate' }`; `staleFiles` in `index_status`

### M4: Gate and ledger

**Files:** create `src/ledger/ledger.ts`; modify `src/hooks/check.ts`, `src/mcp/server.ts`.

**Interfaces — produces:** `acknowledge(candidate, verdict, reason)`, stored as JSON lines in `.reuse-index/ledger.jsonl`. A reason needs at least 10 characters and an existing candidate.

### M5: Extraction and React matching

**Files:** create `src/refs/references.ts`, `src/extract/react-shape.ts`, `src/refactor/extract.ts`; modify `src/index/build.ts`, `src/store/store.ts`, `src/search/search.ts`, `src/mcp/server.ts`.

**Interfaces — produces:**
- `Unit.reactShape`: props with normalized types, root element, capitalized elements rendered; for hooks the state, effect and return shape. `reactCompat(a, b): number` replaces the fingerprint score between two components or two hooks.
- `get_symbol` gains `callers` and `testedBy`, from an import graph that also covers test files.
- CLI `extract <fragment id> --name <name> [--apply]`: TypeScript's own refactor. Without `--apply` it prints the gate result and the diff.

### M6: Packaging

**Files:** create `.claude-plugin/{plugin,marketplace}.json`, `hooks/hooks.json`, `.mcp.json`, `src/init.ts`.

**Interfaces — produces:** CLI `init`: adds the `.gitignore` entry, an AGENTS.md snippet, the MCP server and the hooks to a repo, idempotently and without touching other settings; `--git-hooks` adds post-checkout and post-merge. README section on a CI job that caches the index.

Publishing to npm is left to the owner.

### Eval

- Recall on an open-source React app, so the floor is judged on code this project did not write.
- The agent eval (about 40 tasks, 3 conditions, 3 runs each, so about 360 agent sessions) is prepared as a runner and needs the owner's go-ahead because of its cost.
