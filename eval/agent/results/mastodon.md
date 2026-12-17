# Agent eval on Mastodon

The first part was written and committed before the first session. The results were added afterward.

## Rules

- **Question:** do the better hints for code added inside a function (0.1.5) help in real sessions?
- **Repository:** the web client of [Mastodon](https://github.com/mastodon/mastodon) at `679fa6c`, `app/javascript` only,
  with descriptions from Claude Haiku for exported code without JSDoc. Its Git history was used to test the score, not to
  choose it. No agent had worked on it.
- **Tasks:** [`tasks.mastodon.json`](../../tasks.mastodon.json), 9 that fit existing code and 3 controls that need new
  code, written by an agent without access to the index. In all of them the change belongs inside existing code.
- **Setups:** Claude Sonnet alone, with 0.1.4, and with 0.1.5, each with hooks and gate and as installed from npm. One
  session each, 36 in total. For each task the three sessions run one after the other, in changing order.
- **Counted as reuse:** new code uses a unit listed in the task, or one that does the same job and is found in the review
  by hand. Every diff and every hint is read by hand.
- **A hint is right** if it names code that does the job of what was being added, or a substantial part of it.
- **The same edits on both versions:** one session per task says little about hints, so all edits of the 36 sessions are
  also replayed through both versions.
- No task, setting, or rule changes after the first session.

## Results

All 36 sessions finished. Records: [`mastodon.jsonl`](mastodon.jsonl). Every diff was read by hand, and no grade changed.

| | Alone | With 0.1.4 | With 0.1.5 |
| --- | --- | --- | --- |
| Reused existing code | 4 of 9 | 9 of 9 | 9 of 9 |
| Sessions that asked the index | – | 10 of 12 | 10 of 12 |
| Hints in the sessions | – | 0 | 0 |
| Controls blocked | – | 0 of 3 | 0 of 3 |
| Checks that timed out | – | 0 | 1 |
| Mean time per task | 20.3 s | 23.0 s | 22.4 s |
| Median time per task | 22.4 s | 19.4 s | 19.0 s |
| Cost of all 12 tasks | $1.19 | $1.35 | $1.31 |

| Task | Alone | With 0.1.4 | With 0.1.5 |
| --- | --- | --- | --- |
| list-editor-unsaved-changes | no | yes | yes |
| report-comment-length | yes | yes | yes |
| video-pause-in-background-tab | no | yes | yes |
| post-page-language | no | yes | yes |
| media-tab-audio-names | no | yes | yes |
| follow-request-known-people | yes | yes | yes |
| blocked-domains-readable-names | yes | yes | yes |
| suggestion-fields-japanese-input | yes | yes | yes |
| directory-card-bio-click | no | yes | yes |

All 141 code edits of the 36 sessions, replayed through both versions:

| | 0.1.4 | 0.1.5 |
| --- | --- | --- |
| Hints | 2 | 0 |
| Right | 1 | 0 |
| Mean time of a check | 59 ms | 9 ms |

## Answer

**The better hints did not help here, because there was nothing left to hint at.** With the tool, Claude searched before it
wrote and used the existing code, so neither version had a reason to speak up. That the sessions stayed free of wrong
hints is true for both versions as well.

- **0.1.5 misses one right hint that 0.1.4 gives.** In the session without the tool, Claude wrote its own lookup of a
  language name. 0.1.4 names `languageName`, which does the same. That function has three lines, and the two share four
  names, which 0.1.5 trusts too little. 0.1.4 found it by its meaning.
- **The other hint of 0.1.4 was useless:** it named `decodeIDNA` for code that already called it.
- **One check timed out.** The index is updated after a pause of 1.5 s, and the edits in that session came 1.4 to 1.8 s
  apart. The update can then start just when the next edit arrives. Version 0.1.6 waits for 10 s instead.

## Limits

- One session per task and setup, one model, one repository. 9 of 9 for both versions leaves no room to see a difference.
- Two hints are too few to judge either version. The larger comparison is in
  [`edit-checks.md`](../../edit-checks.md#code-added-inside-a-function).
- Agents had no shell and did not run the code. The review was done by the same agent that works on this tool.
