# Agent eval on Umami

Rules and tasks were committed before the first session: [`edit-checks.md`](../../edit-checks.md) and
[`tasks.umami.json`](../../tasks.umami.json). Nine tasks fit existing code, three need new code. One Claude Sonnet
session per task and setup. Every diff was read by hand, and no grade changed.

## Results

| | Alone | Server and skills | With hooks and gate |
| --- | --- | --- | --- |
| Reused existing code, round 1 | 4 of 9 | 5 of 9 | 9 of 9 |
| Reused existing code, round 2 | – | 8 of 9 | 9 of 9 |
| Sessions that asked the index, round 1 and 2 | – | 3 and 6 of 12 | 6 and 9 of 12 |
| Controls blocked | – | 0 of 3 | 0 of 3 |
| Checks and updates that timed out, round 1 and 2 | – | – | 8 and 0 |
| Mean time per task, round 1 and 2 | 27.1 s | 26.9 s and 27.1 s | 28.6 s and 28.0 s |
| Median time per task, round 1 and 2 | 25.1 s | 27.7 s and 24.4 s | 24.9 s and 20.9 s |
| Cost of all 12 tasks, round 1 and 2 | $1.39 | $1.44 and $1.41 | $1.48 and $1.48 |

| Task | Alone | Server and skills, round 1 / 2 | With hooks and gate, round 1 / 2 |
| --- | --- | --- | --- |
| user-delete-type-username | no | yes / yes | yes / yes |
| charts-without-animation | yes | yes / yes | yes / yes |
| join-team-without-owner | yes | yes / yes | yes / yes |
| funnel-mark-worst-step | no | no / yes | yes / yes |
| login-back-to-requested-page | yes | yes / yes | yes / yes |
| attribution-step-placeholder | no | no / yes | yes / yes |
| overview-query-parameters-tab | no | no / yes | yes / yes |
| realtime-readable-referrers | yes | yes / yes | yes / yes |
| journey-click-elsewhere-resets | no | no / no | yes / yes |

## Between the rounds

Round 1 showed two problems, and round 2 repeated the tasks after these changes:

- **Timeouts.** Indexing an edited file kept the daemon busy, and the check of the next edit came too late. The daemon
  now waits for a pause between edits, and the hook waits two seconds instead of one.
- **Few questions to the index without hooks.** The MCP server now sends instructions that say when to ask.

The weights and limits of the check are the same in both rounds.

## Hints

The checks gave 10 hints in the 24 sessions with hooks. The gate never blocked.

| Hint for | Hints | Right |
| --- | --- | --- |
| A new function | 5 | 4 |
| Code added inside a function | 5 | 0 |

In `attribution-step-placeholder`, the hint changed the result in both rounds: Claude had written its own function, saw
the hint, read the file, and used the existing code. The two other right hints named `escapeRegExp`, a short private
function in a server file, and Claude kept its own.

The score for code added inside a function was changed after these sessions, see
[`edit-checks.md`](../../edit-checks.md#code-added-inside-a-function). In a replay of their edits, the 5 wrong hints no
longer appear.

## Limits

- One session per task, setup, and round, with one model. A difference of one task can be chance. Some sessions reused
  code without asking the index or getting a hint.
- Round 2 is not a fresh test, because the tasks were known by then. The two changes do not refer to them.
- Round 2 did not repeat the setup without the tool.
- The tasks were easier than those on [jellyfin-web](jellyfin-web.md), where the old version was tested.
- Agents had no shell and did not run the code. The review was done by the same agent that works on this tool.
