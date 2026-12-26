# Literal `updated_at` stamps, the 14-day stale rule, and the dates the census cannot read

Task W1-T15756. Measured on 2026-12-26 at commit `135383b124`. This is a record of what is in the tree. It names no
time bomb: a file is refused as one only on a measured crossing, and no test here was run with a shifted clock.

## The rule and the census

`plan/policy.yaml` sets `sweep.staleDays` to 14. `deriveDisposition` in `src/lib/sweep.ts` ages
`OpenPrView.lastActivityAt` against `policy.staleDays` (`DEFAULT_SWEEP_POLICY` when the caller passes none). REST
`updated_at` reaches it as `updatedAt` (`src/lib/open-prs-rest.ts`) and then as `lastActivityAt`. **Expiry day** below
is the UTC date of stamp + 14 days.

`node scripts/expiring-fixture-census.mjs` at 2026-12-26T11:25Z printed `CLEAR`: 18 crossings reported as inherited,
86 rows exempt and 515 already past, counting every aged field. The **Census** column below comes from the census's own
`censusExpiringFixtures` with an unlimited warning margin, so that every future stamp appears:

- `judged`: a future expiry that the census measures. It only reports one within 7 days.
- `exempt`: carries an `expiring-fixture: exempt` marker.
- `already past`: expired, counted in the total only.
- `not counted`: the census does not read it.

## How "reaches" was measured

A temporary probe, not committed, logged every `lastActivityAt` that `selectDispositionRule` (the stale row's age
computation) read, and whether that call's `now` was within 60 seconds of `Date.now()`. The listed test files were then
run one at a time. **Rule read it** is:

- `yes, wall clock`: the rule read an instant equal to this stamp, aged against the real clock.
- `yes, injected clock`: it read that instant, aged against another `now`.
- `no`: the probe never saw that instant.

Limits of this measurement:

- The match is by instant. A `lastActivityAt` written separately with the same instant would also count.
- A process started without the test's environment is not probed.
- `test/run-task.test.ts` was too long to probe whole. Only the three tests holding its `updated_at` literals that
  were selected by name ran (they cover lines 8091, 8097, 8755 and 8840).
- In this sandbox, some tests failed with the probe removed too: one each in `daily-progress-projection`,
  `escalation-correspondence`, `close-and-escalate-external-prs` and `feedback-origin-admission`. A read that would
  have followed a failing assertion is not seen.

## (a) Stamps that reach a sweep staleness path

A file is here if it names `staleDays`, `DEFAULT_SWEEP_POLICY` or `lastActivityAt` (the **Names** column), or if the
probe saw the rule read one of its stamps. Naming a token does not show that the rule reads the stamp. Stamps held in a
named constant are included, because the census reads them. `updatedAt` rows are listed beside `updated_at` ones.
`the-defuse-lane-sees-a-wire-name-stamp` and
`ci/gates/an-activity-stamp-held-in-a-named-constant-is-measured-by-the-census` hold some of their stamps as source text
for the census's own tests.
A literal passed to the field through a default parameter or an argument is not listed in (a) or in the next section.

Three stamps are read against the wall clock, all already past: `plan-resequence-pr-invalidation-wiring`,
`plan/a-daemon-judges-pull-requests-by-the-plan-it-holds` and `run-task`. **No stamp that is still in the future was
seen being read by the rule against the wall clock.** That covers the runs above only.

| Test (under `test/`, `.test.ts` omitted) | Lines | Field | Stamp | Expiry day | Census | Rule read it | Names |
|---|---|---|---|---|---|---|---|
| `a-fixed-main-re-runs-what-it-was-blocking` | 112 | `updated_at` | `2026-09-12T09:30:00Z` | 2026-09-26 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `a-human-changes-requested-hold-is-escalated-not-waited-on` | 53 | `updated_at` | `2026-10-25T11:00:00.000Z` | 2026-11-08 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `a-human-changes-requested-hold-is-escalated-not-waited-on` | 61 | `updated_at` | `2026-10-25T10:10:00Z` | 2026-11-08 | exempt | no | `DEFAULT_SWEEP_POLICY` |
| `a-pr-held-only-by-a-superseded-failed-run-gets-a-branch-refresh` | 193 | `updated_at` | `2026-11-20T14:40:00Z` | 2026-12-04 | already past | no | `lastActivityAt` |
| `a-remedy-that-changed-nothing-is-dispatched-again` | 125 | `updated_at` | `2026-09-10T11:59:00.000Z` | 2026-09-24 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `a-resequence-close-needs-a-corroborated-unmet-dependency` | 53 | `updated_at` | `2026-09-26T20:40:00.000Z` | 2026-10-10 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `a-resequence-close-reads-fresh-merge-credit` | 65 | `updated_at` | `2026-09-27T15:11:00.000Z` | 2026-10-11 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `a-security-policy-block-reaches-a-red-prs-fix-round` | 60, 62 | `updated_at` | `2026-10-25T17:10:00.000Z` | 2026-11-08 | already past | yes, injected clock | — |
| `an-aggregator-red-is-attributed-to-its-failing-shard` | 45 | `updated_at` | `2026-09-29T09:00:00Z` | 2026-10-13 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `auto-merge-blocked-codeql-review-thread` | 103 | `updated_at` | `2026-09-27T11:00:00.000Z` | 2026-10-11 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `auto-merge-blocked-codeql-review-thread` | 119 | `updated_at` | `2026-09-27T10:10:00Z` | 2026-10-11 | exempt | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `build-sweep-effects-takes-one-deps-object` | 79 | `updated_at` | `2026-09-09T00:00:00Z` | 2026-09-23 | already past | no | `DEFAULT_SWEEP_POLICY` |
| `cancelled-check-arm-can-see-it` | 252 | `updated_at` | `2026-08-25T02:20:28Z` | 2026-09-08 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `cancelled-required-check-requeue` | 380 | `updated_at` | `2026-08-22T20:15:54Z` | 2026-09-05 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `ci/gates/an-activity-stamp-held-in-a-named-constant-is-measured-by-the-census` | 59 | `updated_at` | `2026-11-14T16:41:24Z` | 2026-11-28 | already past | no | `lastActivityAt` |
| `close-and-escalate-external-prs` | 99, 353, 404 | `updated_at` | `2026-10-11T12:00:00.000Z` | 2026-10-25 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `close-and-escalate-external-prs` | 448 | `updated_at` | `2026-10-11T11:59:59.000Z` | 2026-10-25 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `daemon/review-admission-is-ordered-by-measured-cost-and-value-in-shadow` | 96 | `updated_at` | `2026-11-02T21:00:00Z` | 2026-11-16 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `entanglement-split-sweep-reachability` | 118 | `updated_at` | `2026-09-08T13:24:00.000Z` | 2026-09-22 | already past | yes, injected clock | `staleDays`, `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `every-production-fix-entrypoint-asks-the-progress-judge` | 82 | `updated_at` | `2026-10-09T00:00:00Z` | 2026-10-23 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `feedback-origin-admission` | 658 | `updated_at` | `2026-10-11T11:59:59.000Z` | 2026-10-25 | already past | no | `lastActivityAt` |
| `feedback-origin-admission` | 775, 895 | `updatedAt` | `2026-10-11T11:59:59.000Z` | 2026-10-25 | already past | no | `lastActivityAt` |
| `feedback-origin-admission` | 910, 925 | `updatedAt` | `2026-10-11T12:00:00.000Z` | 2026-10-25 | already past | no | `lastActivityAt` |
| `filing-forward-reference` | 214 | `updated_at` | `2026-08-13T18:00:00.000Z` | 2026-08-27 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `github/an-unarmed-plan-pr-held-by-changes-requested-is-escalated` | 65 | `updated_at` | `2026-10-27T00:30:00.000Z` | 2026-11-10 | exempt | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `github/an-unarmed-plan-pr-held-by-changes-requested-is-escalated` | 73 | `updated_at` | `2026-10-27T00:10:00Z` | 2026-11-10 | exempt | no | `DEFAULT_SWEEP_POLICY` |
| `inbox/a-fleet-escalation-files-into-the-private-ops-repo` | 602, 707, 745, 766 | `updated_at` | `2026-11-27T08:00:00Z` | 2026-12-11 | already past | no | `staleDays` |
| `inbox/escalation-conversation-index` | 24 | `updated_at` | `2026-11-02T12:00:00.000Z` | 2026-11-16 | already past | no | `lastActivityAt` |
| `now-view` | 269 | `updatedAt` | `2026-09-30T11:00:00Z` | 2026-10-14 | exempt | no | `lastActivityAt` |
| `now-view` | 1415 | `updated_at` | `2026-09-30T11:00:00Z` | 2026-10-14 | already past | no | `lastActivityAt` |
| `open-prs-rest` | 124, 235, 334 | `updated_at` | `2026-07-28T18:26:35Z` | 2026-08-11 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `open-prs-rest` | 253 | `updatedAt` | `2026-07-28T18:26:35Z` | 2026-08-11 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `open-prs-rest` | 1540, 1549 | `updated_at` | `2026-08-18T00:00:00.000Z` | 2026-09-01 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `open-prs-rest` | 2029 | `updatedAt` | `2026-09-09T00:00:00Z` | 2026-09-23 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `operator-agent` | 264 | `updatedAt` | `2026-09-19T10:00:00.000Z` | 2026-10-03 | already past | no | `lastActivityAt` |
| `plan-filing-admission-bound` | 222 | `updated_at` | `2026-09-05T04:00:00.000Z` | 2026-09-19 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `plan-resequence-pr-invalidation-wiring` | 70 | `updated_at` | `2026-09-14T00:00:00Z` | 2026-09-28 | already past | yes, wall clock | — |
| `plan-resequence-pr-invalidation` | 80 | `updated_at` | `2026-09-14T14:59:00.000Z` | 2026-09-28 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `plan/a-daemon-judges-pull-requests-by-the-plan-it-holds` | 30 | `updated_at` | `2026-12-01T00:00:00Z` | 2026-12-15 | already past | yes, wall clock | — |
| `red-quality-gate-producer` | 27 | `updated_at` | `2026-09-01T22:53:12Z` | 2026-09-15 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY` |
| `retired-task-open-pr-disposition` | 60 | `updated_at` | `2026-09-12T16:59:00.000Z` | 2026-09-26 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `review-body-edit-reoffer` | 261 | `updated_at` | `2026-08-25T12:00:00.000Z` | 2026-09-08 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `review-orphan-wiring` | 233 | `updated_at` | `2026-08-01T18:00:00.000Z` | 2026-08-15 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `review-status-pending` | 876 | `updated_at` | `2026-09-04T20:31:00.000Z` | 2026-09-18 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `review/a-review-run-renews-its-github-credential-before-it-posts` | 856 | `updated_at` | `2026-11-27T00:00:00Z` | 2026-12-11 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `run-task` | 8091, 8097, 8840 | `updated_at` | `2026-07-30T00:00:00Z` | 2026-08-13 | already past | no | `staleDays`, `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `run-task` | 8755 | `updated_at` | `2026-09-22T00:00:00Z` | 2026-10-06 | already past | yes, wall clock | `staleDays`, `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep-absent-repush` | 383 | `updated_at` | `2026-07-30T00:00:00Z` | 2026-08-13 | already past | no | `staleDays`, `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep-conflicted-disposition` | 186 | `updated_at` | `2026-08-01T15:55:00.000Z` | 2026-08-15 | already past | yes, injected clock | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep/a-head-main-must-refresh-is-updated-when-it-turns-review-eligible` | 52 | `updated_at` | `2026-12-21T10:41:00Z` | 2027-01-04 | judged | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep/a-pr-closed-for-an-unmerged-dependency-is-reopened-when-the-dependency-merges` | 567, 650 | `updated_at` | `2026-11-15T00:00:00Z` | 2026-11-29 | already past | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep/a-pull-request-next-in-line-takes-main-in-before-its-review` | 48 | `updated_at` | `2026-12-21T10:41:00Z` | 2027-01-04 | judged | no | `DEFAULT_SWEEP_POLICY`, `lastActivityAt` |
| `sweep/a-refreshed-head-whose-ci-is-running-has-started` | 89 | `updated_at` | `2026-12-14T19:12:00Z` | 2026-12-28 | judged | no | `lastActivityAt` |
| `sweep/a-security-policy-status-left-pending-after-codeql-completed-re-runs-the-producer` | 90 | `updated_at` | `2026-12-19T21:48:04.000Z` | 2027-01-02 | judged | no | `lastActivityAt` |
| `sweep/a-security-policy-status-left-pending-after-codeql-completed-re-runs-the-producer` | 214 | `updated_at` | `2026-12-19T23:10:00Z` | 2027-01-02 | judged | no | `lastActivityAt` |
| `sweep/one-stalled-pr-keeps-one-stall-question-across-heads-and-blockers` | 141 | `updatedAt` | `2026-10-29T21:20:00.000Z` | 2026-11-12 | already past | no | `lastActivityAt` |
| `sweep/sweep-summary-counts-the-heads-in-view` | 27 | `updated_at` | `2026-11-25T00:00:00.000Z` | 2026-12-09 | already past | no | `lastActivityAt` |
| `sweep/the-queue-governor-counts-an-operator-hand-build-as-foreign` | 42 | `updated_at` | `2026-11-27T15:50:00Z` | 2026-12-11 | already past | no | `DEFAULT_SWEEP_POLICY` |
| `the-defuse-lane-sees-a-wire-name-stamp` | 42, 71, 73 | `updated_at` | `2026-09-22T12:00:00Z` | 2026-10-06 | already past | no | `staleDays`, `lastActivityAt` |
| `the-defuse-lane-sees-a-wire-name-stamp` | 74 | `updatedAt` | `2026-09-22T12:00:00Z` | 2026-10-06 | already past | no | `staleDays`, `lastActivityAt` |

## Every other literal stamp

These files name none of the three tokens and the probe saw no read of their stamps. They are listed so that the
population is complete.

| Test (under `test/`, `.test.ts` omitted) | Lines | Field | Stamp | Expiry day | Census | Rule read it | Names |
|---|---|---|---|---|---|---|---|
| `a-batched-pr-carries-its-merge-time` | 19 | `updated_at` | `2026-10-05T03:00:01.000Z` | 2026-10-19 | already past | no | — |
| `a-commit-status-is-not-a-check-run` | 58 | `updated_at` | `2026-09-07T10:05:00Z` | 2026-09-21 | already past | no | — |
| `a-fired-ci-learning-must-not-hold-queue-reconciliation` | 176 | `updated_at` | `2000-01-01T00:00:00.000Z` | 2000-01-15 | already past | no | — |
| `a-fired-ci-learning-must-not-hold-queue-reconciliation` | 177, 178, 179 | `updated_at` | `2999-01-01T00:00:00.000Z` | 2999-01-15 | judged | no | — |
| `a-fired-ci-learning-must-not-hold-queue-reconciliation` | 215, 232, 247, 329, 352 | `updated_at` | `2999-01-01T00:00:00Z` | 2999-01-15 | judged | no | — |
| `a-fired-ci-learning-must-not-hold-queue-reconciliation` | 248 | `updated_at` | `2000-01-01T00:00:00Z` | 2000-01-15 | already past | no | — |
| `a-garden-pass-spawns-only-when-its-inputs-changed` | 170 | `updated_at` | `2026-01-10T23:59:00.000Z` | 2026-01-24 | already past | no | — |
| `a-pending-garden-pr-is-due-only-when-it-could-have-moved` | 129 | `updatedAt` | `2026-10-09T12:00:00Z` | 2026-10-23 | already past | no | — |
| `a-posted-gate-check-stays-rerunnable` | 123, 143 | `updated_at` | `2026-10-22T02:36:53Z` | 2026-11-05 | already past | no | — |
| `a-reviewer-only-proof-failure-reaches-the-fix-worker` | 135 | `updated_at` | `2026-10-10T05:00:00.000Z` | 2026-10-24 | already past | no | — |
| `a-task-with-an-open-pull-request-never-gets-a-second-one` | 108 | `updated_at` | `2026-10-02T22:32:31Z` | 2026-10-16 | exempt | no | — |
| `analytics-route` | 238 | `updatedAt` | `2026-08-14T00:00:00.000Z` | 2026-08-28 | already past | no | — |
| `board-gateway-truncation` | 54 | `updated_at` | `2020-01-01T00:00:00Z` | 2020-01-15 | already past | no | — |
| `board-gateway-truncation` | 68 | `updated_at` | `2026-08-01T00:00:00Z` | 2026-08-15 | already past | no | — |
| `board-github-off-loop` | 28 | `updated_at` | `2026-09-24T00:00:00Z` | 2026-10-08 | already past | no | — |
| `board-github-off-loop` | 45 | `updated_at` | `2026-09-30T00:00:00Z` | 2026-10-14 | exempt | no | — |
| `board-pr-head-identity` | 17 | `updated_at` | `2026-09-02T19:30:00Z` | 2026-09-16 | already past | no | — |
| `board-prewarm-does-not-block` | 55, 94, 101 | `updated_at` | `2026-08-01T00:00:00Z` | 2026-08-15 | already past | no | — |
| `board-prewarm-refreshes-ahead` | 38 | `updated_at` | `2026-09-24T00:00:00Z` | 2026-10-08 | already past | no | — |
| `board-prs-rest` | 51 | `updated_at` | `2026-07-31T13:39:15Z` | 2026-08-14 | already past | no | — |
| `board-prs-rest` | 63 | `updated_at` | `2026-07-30T20:40:41Z` | 2026-08-13 | already past | no | — |
| `board-prs-rest` | 76 | `updated_at` | `2026-07-31T13:42:40Z` | 2026-08-14 | already past | no | — |
| `board-prs-rest` | 88 | `updated_at` | `2026-07-31T13:41:00Z` | 2026-08-14 | already past | no | — |
| `board-prs-rest` | 275 | `updated_at` | `2026-07-31T14:00:00Z` | 2026-08-14 | already past | no | — |
| `board-refresh-rollup` | 30 | `updated_at` | `2026-09-05T00:00:00Z` | 2026-09-19 | already past | no | — |
| `board-refresh-rollup` | 42 | `updatedAt` | `2026-09-05T00:00:00Z` | 2026-09-19 | already past | no | — |
| `board-refresh-rollup` | 159 | `updatedAt` | `2026-09-06T00:00:00Z` | 2026-09-20 | already past | no | — |
| `board-snapshot-cache` | 476, 477 | `updated_at` | `2026-09-05T00:00:00Z` | 2026-09-19 | already past | no | — |
| `board-terminal-review-state` | 118, 135, 150 | `updated_at` | `2026-08-17T00:00:00.000Z` | 2026-08-31 | already past | no | — |
| `ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor` | 121 | `updatedAt` | `2026-10-28T12:01:00.000Z` | 2026-11-11 | already past | no | — |
| `ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor` | 153, 165 | `updatedAt` | `2026-10-28T12:00:00.000Z` | 2026-11-11 | already past | no | — |
| `ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor` | 237 | `updatedAt` | `2026-10-28T11:30:00.000Z` | 2026-11-11 | already past | no | — |
| `console-api/read-model/a-dead-writers-board-stage-files-are-removed` | 36 | `updatedAt` | `2026-12-24T00:00:00Z` | 2027-01-07 | judged | no | — |
| `console-api/read-model/daily-progress-projection` | 213 | `updatedAt` | `2026-11-02T05:00:00.000Z` | 2026-11-16 | already past | no | — |
| `console-api/read-model/daily-progress-projection` | 238, 272 | `updated_at` | `2026-11-02T05:00:00Z` | 2026-11-16 | already past | no | — |
| `console-api/views/daily-progress-worker` | 83 | `updatedAt` | `2026-11-02T05:30:00.000Z` | 2026-11-16 | already past | no | — |
| `console-api/views/daily-progress-worker` | 87 | `updated_at` | `2026-11-02T05:30:00Z` | 2026-11-16 | already past | no | — |
| `console-review-three-state` | 213 | `updated_at` | `2026-08-17T00:00:00.000Z` | 2026-08-31 | already past | no | — |
| `daemon-gateway-injection` | 70, 203 | `updated_at` | `2026-07-24T00:00:00Z` | 2026-08-07 | already past | no | — |
| `dep-review` | 762 | `updated_at` | `2026-10-15T11:01:00Z` | 2026-10-29 | already past | no | — |
| `deploy/every-product-files-its-alerts-in-the-private-repository` | 70 | `updated_at` | `2026-12-01T00:00:00Z` | 2026-12-15 | already past | no | — |
| `dispatch/a-tick-read-names-where-its-read-time-goes` | 31 | `updated_at` | `2026-11-25T00:00:00.000Z` | 2026-12-09 | already past | no | — |
| `fix-lane/a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert` | 92 | `updated_at` | `2026-11-28T15:55:00Z` | 2026-12-12 | already past | no | — |
| `fix-lane/a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert` | 93 | `updated_at` | `2026-11-28T15:54:00Z` | 2026-12-12 | already past | no | — |
| `fix-lane/a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert` | 94 | `updated_at` | `2026-11-28T15:52:48.000Z` | 2026-12-12 | already past | no | — |
| `fix-lane/a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert` | 95 | `updated_at` | `2026-11-28T15:45:00Z` | 2026-12-12 | already past | no | — |
| `fix-lane/manual-fix-collects-independent-red-evidence` | 45 | `updated_at` | `2026-10-25T19:18:10.000Z` | 2026-11-08 | already past | no | — |
| `gardeners/a-right-censored-open-queue-flow-report-recommends-producer-slowdown-in-shadow` | 339, 368 | `updatedAt` | `2026-11-01T11:00:00.000Z` | 2026-11-15 | already past | no | — |
| `gardeners/an-agents-signed-comment-does-not-hold-an-issue-open` | 60 | `updatedAt` | `2026-12-21T10:00:00.000Z` | 2027-01-04 | judged | no | — |
| `gardeners/scout-board-snapshot-observation-refused` | 17 | `updatedAt` | `2026-09-05T00:00:00Z` | 2026-09-19 | already past | no | — |
| `gardeners/scout-read-plane-open-failed` | 20 | `updatedAt` | `2026-11-17T00:00:00.000Z` | 2026-12-01 | already past | no | — |
| `gardeners/with-no-operator-list-an-admin-is-the-operator-and-fleet-text-is-not` | 80 | `updated_at` | `2026-11-01T12:00:00.000Z` | 2026-11-15 | already past | no | — |
| `gh-call-timeout` | 174 | `updatedAt` | `2026-08-01T00:00:00Z` | 2026-08-15 | already past | no | — |
| `green-pr-awaiting-merge` | 61 | `updated_at` | `2026-09-02T14:14:23Z` | 2026-09-16 | already past | no | — |
| `inbox/escalation-conversation-serving` | 35 | `updated_at` | `2026-11-02T12:00:00.000Z` | 2026-11-16 | already past | no | — |
| `inbox/escalation-conversation` | 26 | `updated_at` | `2026-11-02T12:00:00.000Z` | 2026-11-16 | already past | no | — |
| `inbox/escalation-correspondence-serving` | 44 | `updated_at` | `2026-11-02T12:00:00Z` | 2026-11-16 | already past | no | — |
| `inbox/escalation-correspondence` | 138, 160 | `updated_at` | `2026-11-02T12:10:00Z` | 2026-11-16 | already past | no | — |
| `infra/the-plan-reconcile-reads-credited-merges-by-sha` | 30 | `updated_at` | `2026-09-01T00:00:00Z` | 2026-09-15 | already past | no | — |
| `learning/retro-backoff-same-unit-count` | 35 | `updated_at` | `2026-10-02T10:00:00.000Z` | 2026-10-16 | already past | no | — |
| `learning/retro-backoff-same-unit-count` | 112, 123, 186 | `updated_at` | `2026-10-02T12:15:00.000Z` | 2026-10-16 | already past | no | — |
| `live-write-guard-command-sites` | 260 | `updated_at` | `2026-08-16T00:00:00Z` | 2026-08-30 | already past | no | — |
| `now-view-parses-the-board-snapshot-once` | 53, 58 | `updatedAt` | `2026-09-30T11:00:00Z` | 2026-10-14 | exempt | no | — |
| `now-view-rederives-only-dirtied-tasks` | 29 | `updatedAt` | `2026-10-01T07:00:00Z` | 2026-10-15 | exempt | no | — |
| `open-pr-views-read-github-and-git-off-the-loop` | 26 | `updated_at` | `2026-10-08T00:00:00Z` | 2026-10-22 | already past | no | — |
| `openpr-taskid-resolver` | 38 | `updated_at` | `2026-08-13T18:00:00.000Z` | 2026-08-27 | already past | no | — |
| `plan-reconcile-names-the-shards-its-scan-window-cannot-judge` | 162 | `updated_at` | `2026-09-01T00:00:00Z` | 2026-09-15 | already past | no | — |
| `report-commands-case-file` | 140 | `updatedAt` | `2026-09-05T00:01:00Z` | 2026-09-19 | already past | no | — |
| `report-commands` | 83, 94 | `updated_at` | `2026-01-01T00:00:00Z` | 2026-01-15 | already past | no | — |
| `review-command-closed-pr-preflight` | 33 | `updated_at` | `2026-10-01T00:00:00Z` | 2026-10-15 | exempt | no | — |
| `review-rest-transport` | 43 | `updated_at` | `2026-08-05T12:00:00Z` | 2026-08-19 | already past | no | — |
| `review/a-landing-review-reads-only-archives-since-its-pr-opened` | 125 | `updated_at` | `2026-12-13T19:31:06Z` | 2026-12-27 | judged | no | — |
| `review/reviewer-health-judges-fail-rates-per-evaluator-model` | 744, 794, 857, 919, 1244 | `updated_at` | `2026-11-19T12:00:00.000Z` | 2026-12-03 | already past | no | — |
| `review/reviewer-health-judges-fail-rates-per-evaluator-model` | 805, 806 | `updated_at` | `2026-11-19T13:00:00.000Z` | 2026-12-03 | already past | no | — |
| `routing/the-case-file-build-links-prs-from-one-listing` | 108 | `updated_at` | `2026-11-24T20:00:00.000Z` | 2026-12-08 | already past | no | — |
| `routing/the-case-file-build-links-prs-from-one-listing` | 110 | `updatedAt` | `2026-11-24T20:00:00.000Z` | 2026-12-08 | already past | no | — |
| `routing/the-daily-case-file-snapshot-covers-every-task-with-a-call` | 104 | `updatedAt` | `2026-11-24T04:00:00.000Z` | 2026-12-08 | already past | no | — |
| `serve-keeps-github-facts-warm` | 31 | `updated_at` | `2026-09-24T00:00:00Z` | 2026-10-08 | already past | no | — |
| `status-answers-within-budget-under-a-hung-gh` | 25 | `updated_at` | `2026-09-24T00:00:00Z` | 2026-10-08 | already past | no | — |
| `status-json-deadline` | 210 | `updatedAt` | `2026-09-05T00:00:00Z` | 2026-09-19 | already past | no | — |
| `status` | 2253 | `updated_at` | `2026-07-24T00:00:00Z` | 2026-08-07 | already past | no | — |
| `sweep/a-sweep-skips-check-reads-for-a-head-no-webhook-named` | 61 | `updated_at` | `2026-11-25T00:00:00Z` | 2026-12-09 | already past | no | — |
| `sweep/finished-workflow-runs-with-no-unfinished-job-are-not-read` | 35 | `updated_at` | `2026-12-24T07:00:00.000Z` | 2027-01-07 | judged | no | — |
| `sweep/the-reconciler-closes-an-escalation-whose-condition-cleared` | 273 | `updated_at` | `2026-11-24T00:00:00Z` | 2026-12-08 | already past | no | — |
| `the-beat-publishes-each-daemons-memory-high` | 54 | `updated_at` | `2026-10-09T23:34:01Z` | 2026-10-23 | already past | no | — |
| `the-beat-publishes-each-daemons-memory-high` | 65 | `updated_at` | `2026-10-10T02:12:41Z` | 2026-10-24 | already past | no | — |
| `the-daemon-loop-lag-stays-bounded-through-a-cadence-phase` | 52 | `updated_at` | `2026-10-03T17:00:00.000Z` | 2026-10-17 | already past | no | — |
| `the-flow-gardener-files-a-stage-that-slows-down` | 415 | `updated_at` | `2026-10-06T10:22:00Z` | 2026-10-20 | already past | no | — |
| `the-flow-gardener-files-a-stage-that-slows-down` | 416 | `updated_at` | `2026-10-06T09:30:00Z` | 2026-10-20 | already past | no | — |
| `the-inbox-slow-lane-is-not-a-second-github-fetcher` | 74 | `updatedAt` | `2026-10-01T00:00:00.000Z` | 2026-10-15 | exempt | no | — |
| `the-now-view-snapshot-indexes-the-ledger-once-per-generation` | 43, 48 | `updatedAt` | `2026-10-07T11:00:00Z` | 2026-10-21 | already past | no | — |
| `the-read-plane-worker-starts-from-a-narrow-entry` | 33 | `updated_at` | `2026-10-01T00:00:00.000Z` | 2026-10-15 | already past | no | — |
| `two-readers-cannot-disagree-about-one-sha` | 90 | `updated_at` | `2026-09-03T18:52:59Z` | 2026-09-17 | already past | no | — |
| `unfiled-prs-do-not-supersede-each-other` | 40 | `updated_at` | `2026-09-15T12:00:00.000Z` | 2026-09-29 | already past | no | — |

## (b) The JSON fixture population

`test/fixtures/rest-pulls-list/pulls-state-closed.json` holds six `updated_at` stamps. Its consumer is
`test/rest-list-merged-at.test.ts`, which tests `prStateFromRest` on the captured rows. The census counts all six and
classes all six as already past. The probe saw no stale-rule read from that suite.

| Line | Stamp | Expiry day | Census |
|---|---|---|---|
| 37 | `2026-07-31T15:28:03Z` | 2026-08-14 | already past |
| 145 | `2026-07-31T15:32:35Z` | 2026-08-14 | already past |
| 280 | `2026-07-31T15:32:35Z` | 2026-08-14 | already past |
| 413 | `2026-07-30T10:56:44Z` | 2026-08-13 | already past |
| 521 | `2026-07-31T15:32:35Z` | 2026-08-14 | already past |
| 656 | `2026-07-31T15:32:35Z` | 2026-08-14 | already past |

## (c) Template-literal (interpolated) fixed dates

These are the template literals that build a fixed date ending up in `updated_at`, `updatedAt` or `lastActivityAt`,
whether it is written beside the field or passed to it through a default parameter, an argument or an `at()` helper.
They were found by parsing every file under `test/` that names one of the three fields, then following each template to
where its value goes. There are 32 lines: 14 written beside the field (first table) and 18 passed to it (second table).

The census judges none of the 32. It counts 6 of them and then skips them, because `${...}` does not parse as a date.
It does not count the other 26.

Left out: templates whose value only reaches another field (`createdAt`, `merged_at`, a ledger `ts`, check-run times)
or log text, and `u-${head}` values, which are not dates. Dates built by string concatenation or from
`Date` arithmetic are not template literals and were not searched.

A **wall-clock aging path** is code that subtracts the value from the real clock. The mark comes from the probe where the
rule was reached, and otherwise from reading the code the test calls.

### Written beside the field

| File (under `test/`, `.test.ts` omitted) | Line | Template starts | Census | What reads the value | Mark |
|---|---|---|---|---|---|
| `a-board-commit-carries-the-lines-it-already-holds` | 27 | `2026-11-1` | not counted | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `a-board-commit-checks-only-the-rows-that-changed` | 18 | `2026-11-1` | not counted | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `a-light-pass-names-a-review-already-in-flight` | 102 | `2026-10-0` | not counted | stale rule, with the test's fixed `NOW` | does-not |
| `board-prs-rest` | 107 | `2026-07-0` | not counted | `open-prs-rest.ts` board walk: string comparison | does-not |
| `console-api/read-model/a-closed-board-fetch-reuses-each-unchanged-row` | 18 | `2026-12-1` | not counted | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `gateway-lives-across-ticks` | 54 | `2026-07-` | not counted | board delta walk: string comparison | does-not |
| `review-clock-new-green-backlog` | 67 | `2026-09-` | not counted | stale rule, with the test's fixed `NOW` | does-not |
| `sweep-review-admission` | 172 | `2026-07-` | not counted | stale rule, with the test's fixed `NOW` | does-not |
| `an-open-pr-does-not-rot-while-it-waits` | 352 | `2026-09-09T0` | counted, not judged | stale rule, with the test's fixed `NOW` | does-not |
| `board-cap-covers-the-closed-history` | 16 | `2026-08-01T00:00:` | counted, not judged | `fetchBoardPrsRest`: no date arithmetic | does-not |
| `console-api/read-model/board-snapshot-commits-write-off-the-loop` | 21 | `2026-11-17T0` | counted, not judged | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `console-api/read-model/board-snapshot-commits-write-off-the-loop` | 25 | `2026-11-17T0` | counted, not judged | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `github/every-ready-pr-has-its-distance-read-each-light-pass` | 14 | `2026-11-04T00:00:0` | counted, not judged | `distanceRefreshProbeTargets`: string ordering only | does-not |
| `the-retro-shipped-since-read-runs-off-the-loop` | 44 | `2026-10-05T0` | counted, not judged | retro shipped-since read through the board gateway | does-not |

### Passed to the field

| File (under `test/`, `.test.ts` omitted) | Line | Template starts | How it arrives | Census | What reads the value | Mark |
|---|---|---|---|---|---|---|
| `board-snapshot-cache` | 25 | `2026-09-05T00:` | `closed()` default, to `updatedAt` | not counted | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `board-snapshot-cache` | 39 | `2026-09-05T01:` | `issue()` default, to `updatedAt` | not counted | `board-snapshot-cache.ts`: version equality, size check | does-not |
| `board-index-open-and-merged-clocks` | 81 | `2026-08-2` | `mergedRow()` argument, to `updated_at` | not counted | board walk through `buildBatchedGithub`: string comparison | does-not |
| `review-admission-dedup` | 146 | `2026-08-` | `reviewPr()` argument, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `review-admission-dedup` | 173 | `2026-08-` | `reviewPr()` argument, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `a-stalled-escalated-pr-names-its-original-escalation` | 22 | `2026-10-26T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `a-stalled-pr-reads-back-another-lanes-escalation-at-its-head` | 21 | `2026-11-01T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `ledger/a-head-refreshed-before-its-review-keeps-its-place-in-the-review-line` | 17 | `2026-12-` | `at()`, `view()` argument, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `ledger/a-hold-posted-after-a-delivered-verdict-never-hides-it` | 25 | `2026-11-20T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `ledger/rotation-keeps-the-earliest-eligibility-row-of-an-open-pr` | 18 | `2026-11-21T` | `at()`, `pr()` argument, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `review/a-build-waiting-longer-than-a-green-heads-review-outranks-it-for-the-next-free-worker` | 42 | `2026-11-28T` | `at()`, `iso(NOW)`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `review/a-sweep-branch-update-keeps-the-review-queue-place` | 19 | `2026-11-27T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/a-delivered-review-failure-settles-a-view-that-reads-no-review` | 27 | `2026-11-17T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/a-head-minted-by-absent-repush-is-queued-by-its-ci-green-time` | 19 | `2026-11-13T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/a-load-held-review-whose-re-review-failed-to-start-is-released` | 16 | `2026-11-29T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/a-review-recorded-delivered-behind-a-pending-status-is-acted-on` | 27 | `2026-11-15T` | `at()`, three hours earlier, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/a-view-reads-the-review-state-github-holds-for-its-head` | 7 | `2026-11-15T` | `at()`, a status's `created_at`, to `updated_at` | not counted | stale rule, with an injected `now` | does-not |
| `sweep/an-older-pr-on-a-new-head-queues-behind-an-earlier-eligible-input` | 16 | `2026-11-20T` | `at()`, to `lastActivityAt` | not counted | stale rule, with an injected `now` | does-not |

No line in either table is marked **reaches-aging-path**. The stale rule reads the value from 19 of the 32 lines, and
the probe saw an injected `now` on each of those reads, never the real clock.
