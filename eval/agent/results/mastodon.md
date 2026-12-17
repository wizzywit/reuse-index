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
