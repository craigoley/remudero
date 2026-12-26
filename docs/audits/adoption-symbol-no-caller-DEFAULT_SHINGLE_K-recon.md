# Recon: why the adoption scan reports `DEFAULT_SHINGLE_K` as `symbol-no-caller`

Task W1-T19245. Read-only trace. No `src` file, detector or constant was changed.

## Premise

The adoption report's shape-1 finding says `DEFAULT_SHINGLE_K` (`src/lib/knowledge-dedup.ts:72`,
`export const DEFAULT_SHINGLE_K = 3;`) has no reference outside its own definition. That is false at
this HEAD.

## The importer the scan misses

`src/lib/task-linter.ts:34` imports it, inside the multi-line import block at lines 31-36:

```ts
import {
  bestNearDuplicate,
  DEFAULT_DUPLICATE_CUTOFF,
  DEFAULT_SHINGLE_K,          // src/lib/task-linter.ts:34
  type DuplicateCorpusEntry,
} from "./knowledge-dedup.js";
```

It reads the value at `src/lib/task-linter.ts:3195` and `src/lib/task-linter.ts:3320`, both
`opts.duplicateShingleK ?? DEFAULT_SHINGLE_K`. Line 3187 is a doc comment. No other file imports it.

## The function that decides it is unreached

`scanUnadoptedSymbols` (`src/lib/measurement-cadence.ts:808`). For each `export const` in
`src/lib/**` it classifies the const as a plain value (`FUNCTION_VALUE_RE` does not match) or a
function. `DEFAULT_SHINGLE_K = 3` is a plain value, so the adoption test is: some reachable file
imports it, **and** its local name appears as a read in that file's `executableTextWithoutImports`
(`reachableAdoptionSources`, `src/lib/measurement-cadence.ts:586-613`). When no reachable file
satisfies both, the finding is emitted with reach `own-file` (the name appears more than once in its
own file, `knowledge-dedup.ts:178` and `:216`).

## Which step drops the importer

Not the reachable set and not the import parser. I ran a copy of the scan logic against this tree:

- `task-linter.ts` is reachable from `src/run-task.ts`.
- `importsInAdoptionSource` parses the import correctly: `localNames` contains `DEFAULT_SHINGLE_K`.
- The read check then fails. In `task-linter.ts`'s `executableTextWithoutImports`, `DEFAULT_SHINGLE_K`
  appears **0** times, against 4 in the source (lines 34, 3187, 3195, 3320). Line 3195 comes out as
  all spaces.

The step that drops it is `stripAdoptionText(text, true)` (`src/lib/measurement-cadence.ts:498`),
the string-erasing pass at the end of the `executableTextWithoutImports` build (line 600). It treats
every `'`, `"` and `` ` `` as the start of a string and scans to the next matching quote, including
across newlines. It does not know about regex literals.

`src/lib/task-linter.ts:241` is:

```ts
for (const m of kept.matchAll(/\b(import|export)(\s+type\b)?\s*([^'"`;]*?)\bfrom\s*["']([^"']+)["']/g)) {
```

The quotes inside the character classes and the `["']` pairs flip the tracker's quote parity. The line
ends with a string the tracker believes is still open, so it runs on and erases real code. The first
wrongly blanked code line is **242**. Further regex literals that carry quote characters, at lines
253, 604, 2003, 2104, 2107 and 2835, repeat the desync. The reproduction shows 294 runs of
real-code lines erased in this file. Line 3195 sits inside one of them, so the read of
`DEFAULT_SHINGLE_K` is erased and the plain-value test finds no evidence.

Because the string tracker is global and stateful, the outcome at line 3195 depends on the whole
prefix of the file, not on one line. In an earlier trial, blanking only lines 241 and 253 in an
in-memory copy did not make line 3195 survive. Blanking all seven regex lines did. I did not test the
other subsets, so I do not claim line 241 is the sole necessary cause.

## What I did not establish

- I did not read the live `adoption-latest` report. I reproduced the scan logic on this tree, so
  timing and ship-date fields may differ, but the symbol logic does not.
- The earlier trial reported that `normalizeTokens`, `shingle`, `apartReason` and `mergeOrKeep` from
  the same file also come out as `symbol-no-caller` with reach `own-file`. I did not re-run that
  here, and I did not check each of those against its importers.
- I did not run the repository's tests.

## Recommendation

Make `stripAdoptionText` in `src/lib/measurement-cadence.ts` aware of regex literals, so that quote
characters inside a regex literal do not open a string, with a regression test whose fixture imports
a plain-value const and reads it after a `/["']/` regex literal and asserts no `symbol-no-caller`
finding. Do not change `DEFAULT_SHINGLE_K` or its importer: the constant is genuinely adopted and the
finding is a false positive of the detector.

## Follow-ups (not part of this change)

- research: re-run the adoption scan with a fixed stripper and count how many existing
  `symbol-no-caller` findings disappear (candidates are `own-file` findings whose importer has
  quote-bearing regex literals), to learn whether minted `adoption:symbol-no-caller:*` proposals were
  false.
- action: check whether a proposal for `DEFAULT_SHINGLE_K` was already minted or ratified, and if so
  close it as a false positive.
