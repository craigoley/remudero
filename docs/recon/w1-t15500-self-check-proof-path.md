# Why the self-check reviewer re-ran cited proofs literally (W1-T15500)

Read at HEAD 497b147d93. Line numbers drift.

## Cause in code

Two self-check prompt builders in `src/lib/fix-self-check.ts` call `buildReviewPrompt`
without `proofEvidencePath`:

- `buildFixSelfCheckPrompt` (line 104; call at line 108)
- `buildImplementSelfCheckPrompt` (line 228; call at line 233)

In `src/lib/review.ts`, `buildReviewPrompt` branches on
`input.proofEvidencePath === undefined` (line 10199). With no path it emits step 4,
"RUN that check against the checked-out PR head and verdict on the OBSERVED result".
With a path it emits "Read the preliminary proof execution JSON" and judges the
orchestrator's recorded head/base observations instead.

The posted review does supply the path. `src/cli/commands/review.ts` writes
`.git/rmd-review-proofs.json` (line 2784) and passes `proofEvidencePath` (line 2808).

## Moved test paths

`rmd check-proof` resolves a moved test path through `resolveProofTestPath`
(defined `src/lib/review.ts:2338`, applied in `src/lib/check-proof.ts` lines 205, 728
and 1055). The self-check reviewer never invokes it. It runs the cited command
literally, so a proof naming a path that moved is run as written.

## The run's self-check rows

Run `W1-T15500-1798143159030` has two `implement.self_check` rows (lane `run-task`,
same head_sha `951a4eb457e0`):

| attempt | ts | criteria_total | state | cleared | uncleared_indices | duration_ms |
|---|---|---|---|---|---|---|
| 1 | 2026-12-25T02:22:31Z | 3 | uncleared | 0 | 1, 2, 3 | 75899 |
| 2 | 2026-12-25T02:27:41Z | 3 | clear | 3 | none | 97220 |

So yes: on attempt 1 every criterion (1, 2, 3) went uncleared. Attempt 2, at the
same head_sha, cleared all three. The rows carry counts and indices only, not the
reason per criterion, so they do not show which proof failed or why. They are
consistent with the literal-run branch above, but do not prove it was the cause.
