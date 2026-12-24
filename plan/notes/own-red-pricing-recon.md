# Own-red pricing recon over origin/flow-remedy-garden-* branches (W1-T18603)

Method: `git for-each-ref --sort=-committerdate refs/remotes/origin/flow-remedy-garden-*`
(refs as already fetched in the worktree at HEAD c32f61cd7b). For each branch the delta
against `git merge-base <branch> origin/main` was searched for `own-red`, `own_red`,
`ownRed`, `economics-restructure` and `PR-hours`.

## Branches inspected (17, newest first)

| branch | head sha | date |
|---|---|---|
| flow-remedy-garden-1793481565019 | 2f776a1cc3 | 2026-10-31 |
| flow-remedy-garden-1793393245633 | 6a1a65d89d | 2026-10-30 |
| flow-remedy-garden-1793355731072 | 7de510c550 | 2026-10-30 |
| flow-remedy-garden-1793220068179 | 06a70f3bc3 | 2026-10-28 |
| flow-remedy-garden-1793008761515 | f0bc01ff81 | 2026-10-26 |
| flow-remedy-garden-1792978865075 | 43986531ac | 2026-10-26 |
| flow-remedy-garden-1792965274479 | beb902b722 | 2026-10-25 |
| flow-remedy-garden-1792933320757 | 3dc3ce85b8 | 2026-10-25 |
| flow-remedy-garden-1792886672941 | 69082d7c2f | 2026-10-25 |
| flow-remedy-garden-1792464625398 | 913044e771 | 2026-10-20 |
| flow-remedy-garden-1792295573918 | 4d691f52d7 | 2026-10-18 |
| flow-remedy-garden-1792173436863 | 7269048188 | 2026-10-16 |
| flow-remedy-garden-1792011718427 | 22ed128c3a | 2026-10-14 |
| flow-remedy-garden-1792001095983 | c019ec87be | 2026-10-14 |
| flow-remedy-garden-1791649352765 | 73c89af2bc | 2026-10-10 |
| flow-remedy-garden-1791635177048 | d8a4fca6dc (+ bc80bbf06b) | 2026-10-10 |
| flow-remedy-garden-1791549344778 | 48c1e60a36 | 2026-10-09 |

Count inspected: 17.

## Own-red pricing artifacts

Result: no branch carries an own-red pricing artifact. Every branch adds exactly one
`plan/tasks.d/W1-T*-flow-*.yaml` remedy-draft record (one commit each; the 1791635177048
branch has two commits), and across all 17 added diffs the count of `own-red`, `own_red`,
`ownRed` and `economics-restructure` hits is 0.

The only searched term that hits is `PR-hours`, and only as the generic "THE FLOW
GARDENER'S COSTLIEST UNOWNED BLOCKER — <cause> cost N PR-hours" title of each draft. That
prices a blocker cause, not the own-red state, so it is not counted as an own-red artifact.
For completeness, each such record, with its introducing commit:

- introduced-by plan/tasks.d/W1-T11062-flow-conflict-merge-conflict-mergestate-dirty.yaml — 2f776a1cc3 (1793481565019)
- introduced-by plan/tasks.d/W1-T11037-flow-review-failed-n-unmet-criteria.yaml — 6a1a65d89d (1793393245633)
- introduced-by plan/tasks.d/W1-T11013-flow-review-failed-terminal-design-handoff-context-unavailable.yaml — 7de510c550 (1793355731072)
- introduced-by plan/tasks.d/W1-T10943-flow-escalated-fix-stood-down-at-rung-instrument-scope-and-nothing-it-read-has-change.yaml — 06a70f3bc3 (1793220068179)
- introduced-by plan/tasks.d/W1-T10709-flow-escalated-merge-conflict-mergestate-dirty.yaml — f0bc01ff81 (1793008761515)
- introduced-by plan/tasks.d/W1-T10667-flow-plan-proof-unrunnable-plan-only-pr-is-red-on-ci-shard-n-n-lint-plan-remudero-rev.yaml — 43986531ac (1792978865075)
- introduced-by plan/tasks.d/W1-T10653-flow-review-failed-n-unmet-criterion.yaml — beb902b722 (1792965274479)
- introduced-by plan/tasks.d/W1-T10620-flow-armed-idle-review-success-required-checks-green.yaml — 3dc3ce85b8 (1792933320757)
- introduced-by plan/tasks.d/W1-T10591-flow-escalated-fix-needs-design-at-this-exact-head.yaml — 69082d7c2f (1792886672941)
- introduced-by plan/tasks.d/W1-T10226-flow-plan-proof-unrunnable-plan-only-pr-is-red-on-lint-plan-ci-shard-n-n.yaml — 913044e771 (1792464625398)
- introduced-by plan/tasks.d/W1-T10122-flow-plan-proof-unrunnable-required-checks-red.yaml — 4d691f52d7 (1792295573918)
- introduced-by plan/tasks.d/W1-T9904-flow-awaiting-review-checks-green-review-never-posted.yaml — 7269048188 (1792173436863)
- introduced-by plan/tasks.d/W1-T9533-flow-base-red-required-checks-red.yaml — 22ed128c3a (1792011718427)
- introduced-by plan/tasks.d/W1-T9510-flow-awaiting-review-own-diff-unchanged-since-head-sha-but-the-merge-base-moved.yaml — c019ec87be (1792001095983)
- introduced-by plan/tasks.d/W1-T7730-flow-plan-proof-unrunnable-plan-only-pr-is-red-on-ci-shard-n-n.yaml — 73c89af2bc (1791649352765)
- introduced-by plan/tasks.d/W1-T7698-flow-plan-proof-unrunnable-plan-only-pr-is-red-on-task-id-existence-remudero-review.yaml — d8a4fca6dc / bc80bbf06b (1791635177048)
- introduced-by plan/tasks.d/W1-T7155-flow-plan-proof-unrunnable-every-required-check-is-green-and-remudero-review-reports-.yaml — 48c1e60a36 (1791549344778)

The nearest own-red pricing reference lives on main, not on any of these branches:
`test/daemon/the-loop-decision-prices-the-sweeps-own-red.test.ts` (W1-T15761).

## Run W1-T15130-1797681202905 at head cc6379963361215ed31a6eecc8b5965b3ef3cef0

- Among the artifact-carrying branches: no. No flow-remedy-garden-* branch carries an own-red
  artifact, and `git branch -r --contains cc63799633…` lists no flow-remedy-garden-* branch.
- reachable-from-origin-main: yes. `git merge-base --is-ancestor cc63799633… origin/main`
  exits 0. Note that this sha is the merged commit "feat: retrieve the authoritative task and
  proposal declarations named by the w1-t17204… (W1-T17442) (#22849)" (2026-12-19), so it
  does not itself identify a W1-T15130 run head. No `run-W1-T15130-*` branch exists on origin.
