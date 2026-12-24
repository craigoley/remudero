# Why `automerge.direct_merge_update_failed` rose from 2 rows to 17 (W1-T18298)

Read-only investigation. No code and no plan record changed.

**Answer.** Most of the rise is one defect. A light pass that decides from a `fallback` or `tick_read` open-PR list replaces
the arm of a kept review verdict. The replacement drops the review's own run IDs, so the update waits on the review's own hold.
13 of the 23 rows in the last seven days are that case. They began on the day the kept-verdict arm landed (W1-T17759, 12-22).

## Sources and window

- **OBSERVED.** 714 extracted host ledger rows: 69 `automerge.direct_merge_update_failed` and 645 `automerge.direct_merge_updated`.
- **OBSERVED.** Window 2026-12-09T18:25:54Z (inclusive) to 2026-12-23T18:25:54Z (exclusive). No archive was unread.
- **OBSERVED.** Newest row of either step, and newest failure row: 2026-12-23T17:49:56.743Z (pull request #23471).
- **OBSERVED.** To name the holder and the pass behind each daemon hold, I also read the host ledger's 12-22 to 12-24 files.
  Those rows (`head_write.deferred_review_in_flight`, `sweep.post_review.*`, `sweep.review_started`, `review.posted`,
  `sweep_light.pre_review_timing`) are not in the extract.
- **OBSERVED.** Merge states came from `GET /repos/craigoley/remudero/pulls/<n>` on 2026-12-23, after the window's last row.
  47 pull requests had a failure: 43 merged, 3 closed unmerged, 1 open.

### Where "2 to 17" comes from

The two numbers are not two weeks. The scout reads a seven-day window and counts each half of it (`src/lib/scout-gardener.ts:417`,
`:439`). **OBSERVED:** a window ending 2026-12-23 09:30Z holds 2 rows in its older half and 17 in its newer half.
**INFERRED:** that is the scout run that reported the rise. Its 17 rows are not the 17 daemon holds below; the equal count is a
coincidence.

**OBSERVED.** By whole weeks, split at 12-16 18:25Z, failures fell from 46 to 23 while successful updates rose from 264 to 381.

## Rows by error

Every row has `remedy=update-branch`. The reason column is the row's `reason`.

| Error (`remedy_error`) | Reason | Rows | Pull requests | Newest row |
|---|---|---|---|---|
| a live review holds the head | `main_changed_own_files` | 54 | 35 | 12-23 17:49 |
| a live review holds the head | `ratchet_collision` | 4 | 4 | 12-11 12:48 |
| merge conflict between base and head (HTTP 422) | `main_changed_own_files` | 9 | 9 | 12-23 02:15 |
| expected head sha did not match (HTTP 422) | `main_changed_own_files` | 1 | 1 | 12-14 23:57 |
| Server Error (HTTP 502) | `main_changed_own_files` | 1 | 1 | 12-20 22:52 |

The 58 hold rows split by who held the head. Errors other than a hold are groups E to G.

| Group | What it is | Rows | Reason | First to newest | Later merged |
|---|---|---|---|---|---|
| A | holds, 12-09 to 12-11 | 41 | 37 own files, 4 ratchet | 12-09 19:08 to 12-11 13:56 | 23 of 23 |
| B | daemon's own attempt, lane `review` | 13 | own files | 12-22 14:51 to 12-23 17:49 | 10 of 11, 1 open |
| C | another process's live review | 3 | own files | 12-22 20:53 to 12-23 00:54 | 2 of 2 |
| D | daemon's own attempt, lane `sweep` | 1 | own files | 12-23 08:55 | 1 of 1 |
| E | merge conflict | 9 | own files | 12-13 05:05 to 12-23 02:15 | 6 of 9, 3 closed |
| F | expected head moved | 1 | own files | 12-14 23:57 | 1 of 1 |
| G | GitHub 502 | 1 | own files | 12-20 22:52 | 1 of 1 |

### By pull request

"Rows" is the failure rows of that group. Times are the merge time, UTC.

| Group | Pull request (rows): outcome |
|---|---|
| A | #21949 (1): 12-09 22:58; #21952 (1): 12-09 20:56; #21956 (3): 12-10 04:55; #21957 (1): 12-10 04:09 |
| A | #21959 (3): 12-10 07:38; #21960 (1): 12-10 06:43; #21962 (1): 12-10 06:25; #21963 (1): 12-10 07:41 |
| A | #21978 (1): 12-10 13:00; #21980 (1): 12-10 17:30; #21981 (1): 12-10 14:35; #21982 (4): 12-10 22:03 |
| A | #21983 (1): 12-10 14:26; #21984 (3): 12-10 17:29; #21985 (3): 12-10 17:19; #21986 (1): 12-10 15:39 |
| A | #21989 (2): 12-10 16:04; #21991 (1): 12-10 17:26; #21992 (1): 12-10 20:13; #21993 (3): 12-10 21:50 |
| A | #22005 (2): 12-11 03:16; #22013 (2): 12-11 21:20; #22031 (3): 12-11 14:49 |
| B | #23165 (1): 12-22 16:45; #23220 (3): 12-23 00:04; #23244 (1): 12-22 22:37; #23266 (1): 12-22 22:23 |
| B | #23290 (1): 12-23 01:56; #23326 (1): 12-23 08:09; #23374 (1): 12-23 09:44; #23399 (1): 12-23 12:35 |
| B | #23442 (1): 12-23 16:21; #23445 (1): 12-23 16:20; #23471 (1): open |
| C | #23254 (2): 12-23 01:22; #23290 (1): 12-23 01:56 |
| D | #23369 (1): 12-23 09:47 |
| E | #22130 (1): 12-13 08:02; #22189 (1): 12-14 22:23; #22327 (1): 12-15 20:37; #22402 (1): 12-16 05:14 |
| E | #22866 (1): 12-19 19:38; #23321 (1): 12-23 05:07; #22579, #23145, #23153 (1 each): closed unmerged |
| F | #22193 (1): 12-15 02:41 |
| G | #22977 (1): 12-21 06:20 |

**OBSERVED.** Of the 17 rows in groups B to D, 9 have a later `direct_merge_updated` row on the same head (7 of B, 1 of C, D).
The other 8 have no later update row, and all but the open #23471 merged.

## Failure or wait

### The code that writes the row

- `updateBranchSteps` (`src/lib/arm-auto-merge.ts:446`) asks `headWriteHeldByReview` before any GitHub call. A hold whose run ID
  is not in `ownReviewRunIds` returns `ok: false` with `heldByReview: true`.
- The preflight (`src/lib/arm-auto-merge.ts:1732` to `:1751`) turns any `ok: false` into `direct-merge-update-failed`. It does not
  read `heldByReview`, so a wait and a GitHub refusal get the same step name.
- `logArmAttribution` writes the row (`src/lib/arm-auto-merge.ts:3397` to `:3411`).

### Verdict per group

| Group | Verdict | Why |
|---|---|---|
| A | real failure, already fixed | The review's own post-verdict update waited on its own hold. W1-T16615 (`9941661999`, 12-11 18:22Z) fixed it; no row of this kind until 12-22. |
| B | **real failure, open** | The verdict was already posted, and the holder was the attempt doing the arm. |
| C | expected wait | A different live review process held the head. |
| D | expected wait | The sweep's own arm is not the holding review, and the attempt had not settled. |
| E | real failure | GitHub cannot update a conflicted branch. Waiting does not clear it. |
| F | expected race | The head moved between the read and the write, and the guard refused. |
| G | real failure, transient | GitHub server error. |

### Why group B blocks itself

1. **OBSERVED.** The sweep holds the head under the attempt ID for the whole attempt (`src/lib/sweep.ts:4626`).
2. **OBSERVED.** In all 13 rows the holder is that attempt, in the daemon's own process. Its `review.posted` row came first, the
   failure followed, and `sweep.post_review.done` closed a `discriminate-only` attempt.
3. **OBSERVED.** After a kept verdict, `armKeptPass` (`src/cli/commands/sweep.ts:416`) builds a context with the attempt ID. When
   `deps.armImpl` is set, it calls `deps.armImpl(prUrl, taskId)` instead of the default arm (`:422`).
4. **OBSERVED.** A light pass sets `deps.armImpl` to `mergeAtListHead` whenever its list is a fallback, or a `tick_read` outside a
   boot pass (`src/cli/commands/sweep.ts:1754`, `:1771`).
5. **OBSERVED.** Given no third argument, that `armImpl` uses `realArmDepsAsync()` (`src/lib/light-pass-open-pr-list.ts:166`).
   Its `updateBranch` passes no `ownReviewRunIds` (`src/lib/arm-auto-merge.ts:897`). The IDs are lost here.
6. **OBSERVED.** In the files read, 392 of 526 light-pass timing rows had `views_source` `fallback` or `tick_read`.
   **INFERRED:** the 13 failing attempts ran in such passes. The rows share no ID that ties an attempt to its pass.
   I did not reproduce the path in a test.

**INFERRED.** The same call also drops `requireSweepLedger: true`, which the default arm sets
(`src/lib/arm-auto-merge.ts:3569` to `:3570`). I did not measure an effect.

## Recommendation

**Fix the kept-verdict arm so a replaced arm keeps the review's own dependencies.**

- **Cause:** `armKeptPass` calls `deps.armImpl` with no dependencies, so the arm loses `ownReviewRunIds` and waits on its own hold.
- **Files:** `src/cli/commands/sweep.ts` (pass `{ ...verdictArmDeps(ctx), requireSweepLedger: true }` and the draft flag as the
  third and fourth arguments of `deps.armImpl`), and `test/github/a-kept-verdict-merges-its-pr-at-once.test.ts` (a case where the
  attempt holds the head and `armImpl` is `mergeAtListHead`'s).
- **Keep:** `mergeAtListHead` overrides only `mergeDirect`, so the merge stays pinned to the list's head.
- **Expected effect (INFERRED):** group B stops. Groups C and D still write the row, because those waits are correct.
