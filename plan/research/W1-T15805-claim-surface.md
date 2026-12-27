# W1-T15805 claim surface, mapped against origin/main

Recon only. Every line number below was read at origin/main `45ce74b2d19ec08580b2cfd6d23abab997f44c15`.

## Plan-record status

W1-T15805 has no plan record: it is absent from `plan/tasks.yaml` and `plan/tasks.d/`, so the shipped surface cannot be
credited to a task. The only plan mention is a name in a list in `plan/proposals.d/P68-recon-dispatched-without-record.yaml`
(line 17). The code carries `W1-T15805` comments (for example `src/lib/review.ts` ~16004 and ~16055), so the surface is shipped
but unfiled.

The test `test/review/a-second-review-of-a-head-whose-claiming-run-ended-with-a-throw-takes-th.test.ts` is present in this checkout.

## 1. Claim takeover (`src/lib/review.ts`)

- `reviewRunThrew` (line 13749): true when a `review.run_threw` row exists with the same `run_id` and `head_sha`. `pr_url` and
  `review_input_digest` must agree where both sides carry one. It reads no GitHub state. Another run's row, or the same run's
  row at another head, releases nothing.
- `reviewClaimTakenOverBy` (line 13761): returns the run that took over `runId`'s claim at a head. It walks
  `review.pending_posted` rows and reads `took_over_run_id` (line 13769).
- `postReviewPending` (line 15896): the claim writer. When the prior pending claim is at the same head, `ownerThrew` is set
  from `reviewRunThrew` (call at line 16006) and feeds `ownerProvenDead`. A second call at line 16056 covers a claim read only
  from the commit status (a foreign run). A dead or throwing owner releases the claim at any age. Only an unreadable age holds.
- `took_over_run_id` is written at lines 16148 and 16162.
- `REVIEW_LOCK_TTL_MS = 14 * 180_000` (42 min, line 15652) is the in-process TTL for a pending claim in `postReviewPending`.

## 2. Stale-reclaim window

- `reviewPendingIsStale` (`src/lib/sweep.ts` line 15599): a capped-pass hold or a fresh heartbeat returns false. Otherwise a
  claim is stale when its age is undefined (undated reads stale) or at least `reviewPendingLimitMinutes` (line 15590). That
  limit is `policy.pendingCeilingMinutes`, or less for a claim unseen on this machine
  (`UNSEEN_REVIEW_CLAIM_SILENCE_MS`, `src/lib/review.ts` line 15659). Callers are at sweep.ts lines 16174, 16793, 22103, 30980
  and 38708.
- The 60-minute ceiling is held twice:
  - `REVIEW_PENDING_CEILING_MINUTES = 60` (`src/lib/review.ts` line 8162), used at line 8171.
  - `pendingCeilingMinutes: 60` in `DEFAULT_SWEEP_POLICY` (`src/lib/sweep.ts` line 10354). The field is declared at line 10137.
- `REVIEW_PENDING_CEILING_MINUTES` is NOT referenced in `src/lib/sweep.ts`. The two 60s are independent literals. The only
  test naming the review.ts constant is
  `test/ci/suites/a-review-proofs-test-slot-wait-never-outlasts-its-reviews-reclaim-ceiling.test.ts`. I did not check whether
  any test asserts that the two values are equal, so drift is possible.

## 3. Run-ended-with-a-throw writer (`src/cli/commands/review.ts`)

- `REVIEW_RUN_THREW_STEP = "review.run_threw"` (line 5702).
- `endClaimOnThrow` (line 5711): when the claim posted and this `(runId, headSha)` was not yet ended, it appends one row
  (`error_class` is the constructor name only). It then rethrows the original error. Callers are at lines 3944 and 5688.
- The append failure is caught, logged with `console.error` and swallowed (line 5728). The row is then absent.

Is the fallback reachable on origin/main? Yes, in principle. `appendLedger` can throw (for example a full disk or EACCES;
`appendLedgerWhole` in `src/lib/ledger.ts` line 362 also has a guard in the test actor). When it does, no `review.run_threw` row
exists. `reviewRunThrew` is then false and the claim is released only by the other proofs of death (`assessOwner` dead,
orphaned owner), the 42-minute lock TTL in `postReviewPending`, or the sweep's 60-minute `reviewPendingIsStale`.

One more gap: `runsEndedByThrow` (line 5705) records the key BEFORE the append, so a failed append is not retried when the
second claim site sees the same throw. I did not exercise this path with a failing append.
