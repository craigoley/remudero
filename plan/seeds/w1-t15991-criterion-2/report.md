# W1-T15991 criterion 2: record location and merge-base proof result

## No plan/ file holds the W1-T15991 record

`grep -rIl T15991 plan MASTER-PLAN.md` returns nothing at this HEAD (cc63799633, which is the merge base with origin/main).
The only tracked mentions are `src/lib/review-inline-notes.ts` (a comment) and
`test/review/only-a-blocking-defect-fails-a-review.test.ts` (the criterion 2 test). The task record
itself lives in the ops catalog, not in this tree. Its original criterion wording is therefore unconfirmed here.
Introducing commit: 3c5a4a3a3d (#21651); a later touch: 36c3fe7ace (#21654).

## criterion 2 verdict

Proof text (the unit test title, as it appears in the test file at line 54):
`W1-T15991 criterion 2: removing the rule leaves the contract and prompt as before; a blocking FAIL still binds and a polish note never fails`

Merge-base result: it PASSES at the merge base. The test asserts unchanged behaviour (the contract and prompt
carry the rule once; a blocking FAIL still binds; a polish note never fails). It therefore cannot fail
before the change, so `certainStaleUnitTestProofs` in `src/lib/proof-base-stale.ts` grades it executed_stale.
Running `node --test --import tsx --import ./test/setup/tmp-hygiene.ts test/review/only-a-blocking-defect-fails-a-review.test.ts`
gave 2 pass, 0 fail. No permitted code change can make it discriminate.

## Owner edit

kind: guard on criterion 2 of W1-T15991 (add `kind: guard` to that criterion in its record).

Both stale checks in `src/lib/proof-base-stale.ts` (`certainStaleProofs` and `certainStaleUnitTestProofs`)
skip a criterion declared `kind: guard` (line 212 and line 270). Review still runs a guard, and it must still pass at head.

The owner applies this edit, not this task. This task changes no plan, source or test file beyond this report.
