# Agent eval on jellyfin-web

The first part was written and committed before the first session ran. The results were added afterward.

## Rules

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

## Results

All 48 sessions finished. Records: [`jellyfin-web.jsonl`](jellyfin-web.jsonl).

| | Alone | Server and skills | With hooks and gate |
| --- | --- | --- | --- |
| Reused existing code | 5 of 12 | 11 of 12 | 10 of 12 |
| Sessions that asked the index | – | 12 of 16 | 16 of 16 |
| Controls blocked | – | – | 0 of 4 |
| Median time per task | 22.1 s | 26.5 s | 26.3 s |
| Cost of all 16 tasks | $1.75 | $1.89 | $1.87 |

| Task | Alone | Server and skills | With hooks and gate |
| --- | --- | --- | --- |
| device-card-finish-time | no | yes | yes |
| cast-menu-now-playing | no | yes | no |
| saved-installations-url | yes | yes | yes |
| task-progress-locale | yes | yes | yes |
| users-online-dot | yes | yes | yes |
| slash-opens-search | no | yes | yes |
| join-group-feedback | no | no | no |
| pagination-arrow-keys | yes | yes | yes |
| task-list-schedule | yes | yes | yes |
| task-category-filter | no | yes | yes |
| disclaimer-preview | no | yes | yes |
| book-reader-heart | no | yes | yes |

Every diff was read by hand, and no grade changed. No task was solved by reuse alone and not with the tool.

## What else the sessions show

- **The search does the work, not the checks on edits.** The checks gave 3 hints in 16 sessions. None named the right
  unit, and the gate never blocked. What the hooks added is the reminder at the start: every session asked the index.
- **Where it failed:** for `join-group-feedback`, one session asked how to wait for the event and the index did not
  return `waitForEventOnce`, whose JSDoc is more general than the question. The other session did not ask for that
  part. For `cast-menu-now-playing`, the session with hooks did not get `getItemTextLines` among its results.
- **Without the tool**, the agent wrote its own copies. One repeated the filter settings that keep scripts out of the
  login page, which would then have to be maintained in two places.
- **Time** went up by about 20%, over the goal of 10%. Cost went up by about 8%.

## Limits

- One session per task and setup, one model, one repository.
- The tasks are harder than everyday work on purpose, so the gap is larger than it would be there. In the
  [pilot](pilot.jsonl) on a small, tidy app there was none.
- Only exported code had generated descriptions. Agents had no shell and did not run the code.
- The review was done by the same agent that works on this tool.
