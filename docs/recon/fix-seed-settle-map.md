# Taskless fix-seed settlement and boot confirmation

## Seed reader and orphan receipt

- [`fixSeedRead`](../../src/lib/sweep.ts#L24086) starts at the newest acted
  `sweep.disposed` row for the PR and head with disposition `blocked-fixable`
  or `conflicted` and no progress escalation key. It reads the associated
  `fix.*` rung rows in the window after the previous disposition for that PR.
  A taskless PR uses a synthetic `PR-<number>` ledger identity. Before
  `fix.dispatch`, the hosted child's `fix.stood_down` must match the seed's
  identity and head. A later `run_child.settled` with verdict `no_pr` must name
  that same child and task to confirm it has ended.
- [`settleOrphanedFixSeed`](../../src/lib/sweep.ts#L31482) appends
  `FIX_SEED_ORPHANED_STEP` (`sweep.fix.seed_orphaned`) when the reader reports
  an orphan, writes are enabled, and no matching receipt exists.
  [`fixSeedSettlementAt`](../../src/lib/sweep.ts#L24074) matches the receipt by
  PR number, head SHA, and seed timestamp. The reader can reuse it across boots
  until a later dispatch for the same task and head supersedes it. Redispatch
  still goes through the ordinary checkout claim.

## Boot readers

- [`continuationEndedAtTaskBoot`](../../src/lib/sweep.ts#L24042) is the
  cross-boot reader used by `fixSeedRead` for a taskless child that left no
  rung rows and for a started rung owned by a dead daemon. A later
  `daemon.boot` from a different run needs a preceding
  `run_child.adoption_pass` from that boot's run. Its counts must agree with the
  child census. Rows of type `run_child.adopted`,
  `run_child.adoption_unreadable`, or `run_child.adoption_misidentified` for
  the target task veto recovery, including evidence after the pass. Other
  tasks' children can account for a nonempty census.
- [`continuationEndedAtEmptyBoot`](../../src/lib/sweep.ts#L24028) is the
  boot-confirmation reader used by `riskStopFixSpent` and
  `codeScanningDispatchRead`. The latest `daemon.boot` must follow the
  continuation and belong to the current run, which must differ from the
  owner. The current run's preceding `run_child.adoption_pass` must have zero
  `live`, `adopted`, `unreadable`, and `misidentified` counts, with no
  subsequent adoption evidence for the task after boot.

## Covering tests

| Test file | Assertion |
| --- | --- |
| [a-taskless-fix-seed-releases-its-deferred-requeue](../../test/sweep/a-taskless-fix-seed-releases-its-deferred-requeue.test.ts) | Reads the synthetic rung for the matching PR, head, and child. Once its parent settles, the deferred FLAKE gets one requeue through the normal sweep path. |
| [a-fix-that-stood-down-without-a-pr-answer-releases-its-head](../../test/sweep/a-fix-that-stood-down-without-a-pr-answer-releases-its-head.test.ts) | W1-T13950 covers pre-dispatch settlement and isolation between successive children. W1-T15837 covers redispatch after a complete boot census for a child that left no rows, and continued deduplication when that census is missing or the child's adoption is recorded or uncertain. |
| [a-started-fix-seed-is-reconciled-after-a-clean-boot](../../test/sweep/a-started-fix-seed-is-reconciled-after-a-clean-boot.test.ts) | Exercises the started-rung path through `fixSeedRead` and `continuationEndedAtTaskBoot`. A clean boot reconciles the orphan, incomplete or uncertain evidence keeps the rung live, and ledger rotation preserves the evidence. |
| [a-dead-daemons-fix-seed-stays-settled-across-later-boots](../../test/sweep/a-dead-daemons-fix-seed-stays-settled-across-later-boots.test.ts) | W1-T11169 covers a nonempty census for other tasks, settlement scoped to the seed and head across later boots, and a single receipt from the real sweep path while checkout claims still gate redispatch. |
| [a-pull-request-the-risk-judge-stopped-gets-one-fix-round](../../test/github/a-pull-request-the-risk-judge-stopped-gets-one-fix-round.test.ts) and [a-new-codeql-alert-is-judged-and-never-holds-the-pr](../../test/a-new-codeql-alert-is-judged-and-never-holds-the-pr.test.ts) | Cover `continuationEndedAtEmptyBoot` through retry decisions for a risk-stopped fix and an interrupted scanner preparation. |

`plan/seeds` holds no fix-seed settlement or boot-confirmation code.
