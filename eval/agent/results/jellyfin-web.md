# Agent eval on jellyfin-web

Written before the first session ran.

- **Repository:** [jellyfin-web](https://github.com/jellyfin/jellyfin-web) at `fc3db85`, `src/` only: 826 files, 5,361
  units, old JavaScript next to React and TypeScript.
- **Index:** default settings. The 1,300 exported functions, components, hooks, classes, and methods without JSDoc got
  a description from Claude Haiku, which did not see the tasks.
- **Tasks:** [`tasks.jellyfin-web.json`](../../tasks.jellyfin-web.json), 12 that fit existing code and 4 controls that
  need new code. A separate agent wrote them without access to the index. It was told to prefer helpers whose name or
  folder one would not guess, so this set is harder than everyday work.
- **Setups:** Claude Sonnet alone, with the server and the skills, and with the hooks and the gate as well
  (`gateScore` 0.85). One session each, 48 in total, at most $2 per session, no shell.
- **Counted as reuse:** new code uses a unit listed in the task, or one that does the same job and is found in the
  review by hand. The review is done on every diff and decides when it differs from the automatic grade.
- **Questions:** how many of the 12 tasks reuse existing code in each setup (goal: twice as many as alone), and how
  many of the 4 controls are blocked.
- No task, setting, or rule changes after the first session. Type errors are not measured here.
