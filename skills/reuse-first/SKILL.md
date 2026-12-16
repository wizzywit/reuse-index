---
name: reuse-first
description: Check what already exists before writing a new function, component, hook or class in a TypeScript, JavaScript or React repo that has a reuse index. Use at the start of any implementation task that will add such units, while planning and before editing.
---

# Reuse first

Search finds names you guess. The reuse index finds code by what it does, so ask it before you write.

## Before you write

1. List the units you plan to add: each function, component, hook and class, with one sentence on what it does. Leave out code that only wires existing parts together.
2. Call `find_reusable` once per unit, with that sentence as `intent` and the `file` the unit will go in. If you have a draft, pass it as `code`.
3. Read the best candidates before you decide. `get_symbol` gives the full source.
4. Choose a verdict per unit and write it into your plan.

## Verdicts, in order of preference

| Verdict | When | What to do |
| --- | --- | --- |
| reuse | A unit does the job as it is | Import `importName` from `importPath` and call it. For `export-and-reuse`, export it first |
| compose | Two or more units together do the job | Combine them in a thin new unit |
| extract | Part of a larger unit does the job (`fragment` is set) | Move the part into its own function, then reuse it |
| extend | A unit almost fits | Add an optional parameter or prop that keeps every existing call working |
| new | Nothing fits | Write it, and say in one line why nothing fits |

- **No boolean mode flags.** Do not extend a unit with a boolean that switches what it does. Compose, or write a new unit.
- **`promote` is for a person to decide.** The match lives in a package yours does not depend on. Mention it; do not move it or add the dependency on your own.
- **A high score is not proof.** Check edge cases, types and side effects. A wrong reuse costs more than a duplicate.

## Extracting part of a unit

1. Preview it. Nothing is written, and `gate` says whether you may do it on your own:

   ```sh
   reuse-index extract "<fragment id>" --name <newName> --export
   ```

2. If `gate.passed` is true, run it again with `--apply`, then run the tests listed in `testedBy`. If one fails, undo the change.
3. Commit the extraction on its own, if you are making commits, before you write the new feature.
4. If `gate.passed` is false, do not extract. Mention it as a suggestion with the reasons given, and write your own code.

If `reuse-index` is not on the PATH, run `node <reuse-index install>/dist/bin.js` instead.

## While you write

A hook may show existing code for something you are adding. Compare it with your draft before you go on. If you keep your own version, say why.

An edit can also be blocked as a very likely duplicate. Compare first. If the existing unit really does not fit, call `acknowledge(candidate, verdict, reason)` with the concrete difference, then retry the edit. Do not rename or split your code to get around the block.

If the tools report that there is no index, call `reindex` once, then ask again. If they are not available at all, search the repo as usual.
