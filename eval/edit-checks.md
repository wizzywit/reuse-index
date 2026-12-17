# Checks on edits

When an agent adds code, the hook looks for existing code that does the same job. This page says how the score behind
that check was chosen, and how it is tested. The rules of the test were committed before it ran.

## What was wrong

All 191 edits of the [48 sessions on jellyfin-web](agent/results/jellyfin-web.md) were replayed through the check:

- **It crashed** on 18 edits in 3 of the 16 tasks, and the hook keeps errors to itself. TypeScript fails on JSX next to
  `import()` in code without its imports, which is how the check reads an edit.
- **It missed most added code.** Code added inside a callback, and added elements, never counted as new logic.
- **It compared names and signatures only.** A copy under another name scored low, and ordinary code with a similar
  name scored high.
- **Matches in the edited function itself** took the places of others.

## How the score was chosen

On code from jellyfin-web that is not part of the 16 tasks:

- **60 rewrites.** Claude Haiku turned the description of an existing unit into a need in other words. A second call saw
  only the need and wrote the code.
- **200 ordinary functions** of the app, each treated as if it had just been written.

Claude Sonnet judged 834 pairs of new and existing code without seeing a score: same job, a substantial part of it, or
neither. A hint is right if one of the units it shows does the same job or a substantial part of it.

| Score, at 0.6 | Hints | Right | Share |
| --- | --- | --- | --- |
| Before: name, signature, type fingerprint | 230 | 130 | 57% |
| Now: the start of the body and the names in the code as well | 139 | 125 | 90% |

The new score is 0.625 × meaning + 0.3125 × shared names + 0.0625 × keywords. A name counts more the fewer units use
it. Tried and left out, because they did not help: the type fingerprint, more than 300 characters of the body, how far
a match stands out from the next ones, and blocking equal names. In this app many functions called `showEditor` do
different jobs.

## Test on another repository

Rules, fixed before the first number:

- **Repository:** [Umami](https://github.com/umami-software/umami) at `71b7be5`, `src/` only, with descriptions from
  Claude Haiku for exported code without JSDoc.
- **Pairs:** 60 rewrites and 200 ordinary functions, made and judged in the same way.
- **Reported:** hints, right hints, and matches found, for the old and the new score at 0.6, and what reaches the gate
  at 0.85.
- **Agents:** 12 new tasks (9 that fit existing code, 3 that do not), written by an agent without access to the index.
  One Claude Sonnet session per task alone, with server and skills, and with the hooks and the gate as well.
- Weights and limits do not change after the first number.

## Results

| On Umami | Before | Now |
| --- | --- | --- |
| Hints at 0.6 | 218 | 177 |
| Right | 120 (55%) | 124 (70%) |
| Of these, for the 60 rewrites: hints, right | 58, 54 | 48, 48 |
| Of these, for the 200 ordinary functions: hints, right | 160, 66 | 129, 76 |
| At or above 0.85, where the gate blocks | 28 | 9 |
| Right | 18 (64%) | 8 (89%) |
| At or above 0.8 | 56 | 24 |
| Right | 33 (59%) | 20 (83%) |

- The gain is real but smaller than on the data the score was chosen with, where 90% were right. Umami has many pages
  and routes built to one pattern, and a hint for one of them often names its neighbor.
- 187 of the 260 had a match among the best three of either score.
- A rewrite that gets a hint got a right one every time. 12 of the 60 got none.
- Only the best two units of each score were judged. A third one counts as wrong.

The agent sessions are in [`agent/results/umami.md`](agent/results/umami.md). There, hints for a new function were right
in 4 of 5 cases, and hints for code added inside a function in 0 of 5. The weights and limits have not been changed
since. Better hints for code added inside a function are the next thing to work on, with other tasks.

## Code added inside a function

The test above used whole functions. In the agent sessions, the hints for code added inside an existing function were the
weak part, so this kind was looked at on its own.

**Data:** 300 additions of 5 or more new lines that people made inside existing functions, 150 from the Git history of
each of jellyfin-web and Umami. Claude Sonnet judged the best matches without seeing a score: 599 pairs in all.

**What was wrong:** such code has no name, signature, or description. Its meaning then says what feature it belongs to, and
everything around it belongs to the same one. How well each signal tells right from wrong matches, where 0.5 is chance:

| Signal | Value |
| --- | --- |
| Meaning | 0.57 |
| Keywords | 0.42 |
| Shared names | 0.82 |

**Now:** only names count. The score is the mean of two shares: how alike the names of both pieces are, and how much of the
names in the added code the existing code has. It needs at least two names in common. Tried and worse: each share alone,
and two ways to weigh them.

| At 0.6 | Hints | Right |
| --- | --- | --- |
| Before | 60 | 44 (73%) |
| Now | 45 | 41 (91%) |

### Test on two more repositories

Rules, fixed before the first number:

- **Repositories:** [Excalidraw](https://github.com/excalidraw/excalidraw) and
  [Documenso](https://github.com/documenso/documenso) at their latest commit on 2026-12-17 (`0d01218` and `3dc2e13`).
- **Data:** additions from their Git history of the last 12 months, made in the same way, at most 500 per repository,
  picked at random.
- **Judged:** every match at 0.6 or more, at most two per addition, with the same question.
- **Reported:** hints, and those where the first match is right. The limit and the score do not change after the first number.
