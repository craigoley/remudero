# PR #20794 flow gardener stage timing

GitHub timestamps give 117.5 minutes open to merge. The reported 300-minute total is UNVERIFIED from the daemon ledger.

PR #20794 opened at `2026-11-25T00:47:15Z` and merged at `2026-11-25T02:44:44Z`, an interval of 1 hour, 57 minutes, and 29 seconds. The GitHub interval falls 182.5 minutes short of the reported 300 minutes. [GitHub PR #20794][pr]

The flow gardener uses the `pr.opened` row's `ts` and the merged `pr.terminal` row's `merged_at`. The active and rotated daemon ledger files were unavailable in this checkout, so the row timestamps and the exact gardener total remain unknown. [`flowPrs`][flow-prs]

## Stage readings

`flowPrs` assembles the ledger inputs to `flowSamples`, which rounds durations to one decimal minute. The table covers the eight requested members of `FLOW_STAGES`. The current implementation also defines `ci_green_to_review_eligible`. That reading is UNKNOWN because it requires a matching `sweep.review_eligible` row at or after the successful GitHub `ci-gate` completion on the same head. [`FLOW_STAGES`][flow-stages] · [`flowSamples`][flow-samples]

| Stage | Unit | Gardener reading | Evidence for PR #20794 |
| --- | --- | --- | --- |
| `time_to_merge` | minutes | UNKNOWN | Needs `pr.opened.ts` and merged `pr.terminal.merged_at`. GitHub independently gives 117.5 minutes. |
| `ci_wall_clock` | minutes | UNKNOWN | Needs merged `pr.terminal` and the last `head_sha` at or before merge among the PR's ledger rows to identify the head for `flowCiReader`. The successful `ci.yml` run on GitHub's final PR head `053f2b679297e521f0a76a304ef38a52a65ad290` started at `00:47:21Z` and was updated at `01:22:51Z` on November 25, for 35.5 minutes. [`flowCiReader`][flow-ci] · [GitHub Actions run][ci] |
| `review_queue_wait` | minutes | UNKNOWN per surface | Needs `sweep.review_eligible` and the first subsequent `sweep.review_admitted` with the same `review_key`. The gardener sums those elapsed times by surface. |
| `ready_to_merged` | minutes | UNKNOWN on the arm surface | Needs merged `pr.terminal`, successful `review.posted` and the head's green CI `doneMs` where available. The interval starts at the later available pre-merge time, with `automerge.armed.ts` as the fallback. The `sweep.disposed` evidence that can carry `arm_surface` is also unavailable. |
| `pushes` | count | UNKNOWN | Needs merged `pr.terminal` and PR-linked rows carrying `head_sha` through merge, including `sweep.review_eligible` and `review.posted`. The sample counts distinct recorded heads. |
| `branch_updates` | count | UNKNOWN | Needs the PR's `sweep.update_branch.updated` rows. |
| `fix_rounds` | count | UNKNOWN | Needs `pr.opened` for `task_id` and the lower time bound, `pr.terminal` for the upper bound, and `fix.dispatch` rows joined by task ID within that interval. |
| `idle_reviews` | count | UNKNOWN overall and by `via` | Needs `review.posted` head and digest history through the merged `pr.terminal`, `sweep.update_branch.updated` or `branch.update_requested` where applicable, and `fix.dispatch` and `fix.done` to check for intervening fix activity. |

## Attribution

The unattributed remainder is the open-to-merge total less the elapsed time covered by the measured components. `time_to_merge` is the total, and the four count rows contribute no minutes. The other duration samples can overlap. The sum of their rounded durations is therefore a valid subtraction only after checking their intervals for overlap.

Using GitHub alone, the final head's CI run accounts for 35.5 of 117.5 minutes. The other **82.0 minutes are unattributed** in that partial accounting. The full ledger-based stage sum and its unattributed remainder are **UNKNOWN**.

The largest stage observable from the available component evidence is `ci_wall_clock` on GitHub's final PR head, at **35.5 minutes**, or **30.2%** of the GitHub open-to-merge total. The largest stage across the gardener readings and its share are **UNKNOWN** because the ledger-backed intervals are unavailable.

[pr]: https://github.com/craigoley/remudero/pull/20794
[ci]: https://github.com/craigoley/remudero/actions/runs/45520801318
[flow-stages]: ../../src/lib/flow-gardener.ts#L47
[flow-ci]: ../../src/lib/flow-gardener.ts#L413
[flow-prs]: ../../src/lib/flow-gardener.ts#L591
[flow-samples]: ../../src/lib/flow-gardener.ts#L662
