# W1-T11119 and W1-T14432 ops catalog records

`findTaskInCatalogs` found both records in `craigoley/remudero-ops` at
`ea659b1589ff9fdf5650d2eeaa743479c22ee723` (the ops checkout’s `origin/main`). The lookup
used plans loaded from the two pinned Git trees. The public `origin/main` plan at
`83cd539d80b9dffdf007d159c780adca8386958b` contained neither task ID. Git tree reads
at the ops commit gave the following blob SHAs, which also matched GitHub’s file
reads at the earlier ops snapshot `e1a9c1b69ed0b0cf9428c228381aca8ba00c24d5`.

| Task | Ops catalog path | Blob SHA |
| --- | --- | --- |
| W1-T11119 | `plan/tasks.d/W1-T11119-controlled-canaries-compare-clustered-evidence-with-field-trials.yaml` | `944332ccd6df23e9986fa1d09a695fb78bdab19a` |
| W1-T14432 | `plan/tasks.d/W1-T14432-repoint-the-fourteen-path-absent-grep-proofs-of-w1-t11119-at-the-unit-te.yaml` | `e2fab8e3d88772db39f242f64c1fe212ef6bb01a` |

## What the move covered

- **W1-T11119 was moved.** Core commit `1ee8b2fdae` deleted its `plan/tasks.d` shard
  and named the same path in ops commit `66ccd9718a668145de7a5cd01657d183d5e4a657`.
  The trailer’s `blob=` value `1aee12a34e23838bd8b1b66efd71a2f411d905f4` is the core
  parent blob. The ops landing blob `83c4d38a35fe6f555f5460479cbf8dc7a9244423`
  matches it byte for byte after removing the added `moved_from` line.
  [`src/lib/worker.ts`](../../src/lib/worker.ts#L4753) still names W1-T11119 in
  the receipt code. The paired deletion and landing establish why its public
  shard is absent.
- **W1-T14432 was outside the move.** The core commit’s deletion list and move
  trailers omit its shard. In ops, the shard already existed in the parent of
  `66ccd9718a668145de7a5cd01657d183d5e4a657` and held the same blob
  `608924577954b61b10206e7472732e26c64aae64` on both sides of that commit.

The 14 core deletions match the 14 trailer paths. For each path, the trailer
SHA matches the core parent blob and the corresponding ops landing blob
matches the parent bytes after removing its added `moved_from` line.

## `git show 1ee8b2fdae --stat`

```text
 ...gs-request-carries-standing-human-findings.yaml | 170 -------------
 ...mpare-clustered-evidence-with-field-trials.yaml | 271 ---------------------
 ...-promotes-only-the-bounded-plan-merge-lane.yaml |  43 ----
 ...-ledgers-why-its-light-pass-ran-or-did-not.yaml |  97 --------
 ...ys-the-actual-production-selector-decision.yaml |  90 -------
 ...opment-selected-from-native-owner-receipts.yaml |  77 ------
 ...ts-in-one-checkout-keep-their-own-receipts.yaml |  79 ------
 ...ob-batch-sizes-its-buffer-from-the-catalog.yaml |  75 ------
 ...paid-spend-per-merged-pr-is-recorded-daily.yaml |  74 ------
 ...ht-gate-is-posted-as-cancelled-not-failure.yaml |  68 ------
 ...nance-alignment-ratification-candidate-gro.yaml |  34 ---
 ...n-tasks-yaml-for-p25-ratification-approval.yaml |  36 ---
 ...1-T9876-every-test-sits-in-a-mapped-folder.yaml |  62 -----
 ...ootprint-does-not-hide-a-calibration-error.yaml |  55 -----
 14 files changed, 1231 deletions(-)
```

## `Remudero-Moved-To` trailers

From `git show -s --format=%B 1ee8b2fdae`.

```text
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T10846 path=plan/tasks.d/W1-T10846-an-address-review-findings-request-carries-standing-human-findings.yaml blob=87f10c0a1f9d9fdb9e2cb30f3d92a7adc9bc7316
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11119 path=plan/tasks.d/W1-T11119-controlled-canaries-compare-clustered-evidence-with-field-trials.yaml blob=1aee12a34e23838bd8b1b66efd71a2f411d905f4
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11434 path=plan/tasks.d/W1-T11434-shadow-core-promotes-only-the-bounded-plan-merge-lane.yaml blob=a344c8abf6e1d07c76ee1db3f3426bbe1631fa98
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11515 path=plan/tasks.d/W1-T11515-an-idle-sleep-ledgers-why-its-light-pass-ran-or-did-not.yaml blob=bf27c279d74bd050d488b612d643b62d53f47a42
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11598 path=plan/tasks.d/W1-T11598-canary-router-value-replays-the-actual-production-selector-decision.yaml blob=fd25f18072a12cbf28335b3b5abf91cffb64131c
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11599 path=plan/tasks.d/W1-T11599-canary-comparator-is-development-selected-from-native-owner-receipts.yaml blob=142f44b88e5f6983915a751fb92ca0590be8da5b
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T11849 path=plan/tasks.d/W1-T11849-two-author-preflights-in-one-checkout-keep-their-own-receipts.yaml blob=c950d3b2cf6e6f0ad63ade15d9f204acb74ce585
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T13824 path=plan/tasks.d/W1-T13824-a-plan-blob-batch-sizes-its-buffer-from-the-catalog.yaml blob=8b16d9eaf4ba6d6c13c29647ab29b54c44beb51d
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T13862 path=plan/tasks.d/W1-T13862-paid-spend-per-merged-pr-is-recorded-daily.yaml blob=6ab4ea64924584faefea5c03c76566fce74c3788
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T8946 path=plan/tasks.d/W1-T8946-a-cancelled-light-gate-is-posted-as-cancelled-not-failure.yaml blob=6bbbea27069202ad1428a55a8cff5f2700207160
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T9391 path=plan/tasks.d/W1-T9391-prepare-p25-briefing-and-governance-alignment-ratification-candidate-gro.yaml blob=b65c51fcf3be85798b344dcfa03865df34cb2e69
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T9392 path=plan/tasks.d/W1-T9392-publish-delta-of-plan-tasks-yaml-for-p25-ratification-approval.yaml blob=fb43300f966b23101f5a5674eb8638de6103f044
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T9876 path=plan/tasks.d/W1-T9876-every-test-sits-in-a-mapped-folder.yaml blob=48485810b3a5e65fe42b42d78f1e4adc75991815
Remudero-Moved-To: craigoley/remudero-ops@66ccd9718a668145de7a5cd01657d183d5e4a657 W1-T9984 path=plan/tasks.d/W1-T9984-a-persisted-footprint-does-not-hide-a-calibration-error.yaml blob=0a9e81774ff1dec240de26431302076f5091e649
```
