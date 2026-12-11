# Grep-proof retirements — which commit closed each task

A read-only report over origin/main (W1-T15610). It covers every queued task that
`retirementCandidates` (`src/lib/plan-gardener.ts`) closes as `closed` because every acceptance
proof is a `grep:` that now holds on main and did not hold when the task was filed. The commit the
report names is the one `proofLandingCommit` returns: the start of the current run of main commits
on which every proof holds.

How the rows were gathered: from the `# plan gardener: retire <id> ... Every acceptance proof now
holds on main, and did not when it was filed.` stamps in the plan shards. A stamp written before the
landing commit was recorded carries no commit, and the row says `none recorded`. W1-T3943 is left
out on purpose: its stamp reads "already holds", the older wording from before the filing-commit
check, so `retirementCandidates` would not close it today.

Reading the columns:

- Landing commit: the first ten characters of the commit the stamp names, or `none recorded`.
- Names the task: `yes` when that commit's subject or `Remudero-Task` trailer names the task id,
  `no` when it does not (a SIBLING closure), `n/a` when this report could not check it.
- Proofs: each proof as `pattern` in `path`, then whether the grepped line is the claim's own
  subject (`subject`) or only a token near it (`token near it`). A `test("<title>")` grep is
  `subject` because the test is titled for the claim, but it shows the test exists, not that it
  passes. A grep of a message string or bare identifier is `token near it`.

## Grep-only closures

| Task | Landing commit | Commit author task | Names the task | Mark | Proofs |
| --- | --- | --- | --- | --- | --- |
| W1-T3547 | none recorded | - | n/a | - | `test("W1-T3547: a cash triage run is counted apart from a Claude one` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a triage run with no terminal row is censored, never scored` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a missing cost is unknown, never zero` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: fewer than 20 terminal runs is an insufficient sample, never a verdict` in `test/triage-lane-outcomes.test.ts` (subject); `refuseIncomplete: true` in `src/lib/triage-lane-outcomes.ts` (token near it); `foldTriageLaneOutcomes(` in `src/run-task.ts` (subject); `rmd triage-outcomes` in `docs/cli-reference.md` (subject) |
| W1-T3759 | none recorded | - | n/a | - | `unknown running head` in `src/lib/status-board.ts` (token near it); `cannot clear this` in `src/lib/status-board.ts` (token near it) |
| W1-T3760 | none recorded | - | n/a | - | `writer is not running` in `src/lib/status-board.ts` (token near it); `unsensed is not stopped` in `src/lib/status-board.ts` (token near it); `names no writer` in `src/lib/status-board.ts` (token near it) |
| W1-T4114 | none recorded | - | n/a | - | `test("W1-T4114: a worker.s SKILLS_USED report is ledgered` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject); `test("W1-T4114: near-duplicate doctrine rules are merged with every id still resolving` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject) |
| W1-T4430 | none recorded | - | n/a | - | `test("W1-T4430: a new test file is fast tier with no manifest row` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject); `test("W1-T4430: the pre-commit hook no longer writes the manifest` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject) |
| W1-T4550 | none recorded | - | n/a | - | `unit test: W1-T3529: runReview passes its owner/repo target through to judgeReview evidence` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: the fix-rung path still relies on its existing runReview owner/repo forwarding` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: every pre-existing judgeReview evidence field remains in the runReview call` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: runReview does not re-derive the target from a bare repo name` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject) |
| W1-T4666 | none recorded | - | n/a | - | `test("W1-T4666: a reverse-applied merged change is kept only when its own proof goes red` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `test("W1-T4666: a candidate whose proof stays green is discarded` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `mineSyntheticTasks(` in `src/lib/golden-corpus.ts` (subject) |
| W1-T4671 | none recorded | - | n/a | - | `test("W1-T4671: a shape whose cheap strikes rarely pass steps up sooner` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `test("W1-T4671: a shape without evidence keeps the cheap-first schedule` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `strikeScheduleFor(` in `src/lib/sweep.ts` (subject) |
| W1-T4691 | none recorded | - | n/a | - | `test("W1-T4691: a released task is dispatchable on the next tick` in `test/an-operator-can-release-a-halted-task.test.ts` (subject); `test("W1-T4691: a release is a recorded operator row and never an inference` in `test/an-operator-can-release-a-halted-task.test.ts` (subject) |
| W1-T4739 | none recorded | - | n/a | - | `expiring-fixture: exempt -- evaluate pins now to 2026-09-21; no wall-clock read` in `test/follow-up-policy-stale.test.ts` (subject); `expiring-fixture: exempt -- fixedClock pins policy evaluation to 2026-09-21` in `test/follow-up-policy-stops.test.ts` (subject); `expiring-fixture: exempt -- direct postReview adapterFixture bypasses stale-days disposition` in `test/review-reuse-discrimination-outcome.test.ts` (subject); `expiring-fixture: exempt -- direct postReview run-task adapter fixture bypasses stale-days disposition` in `test/review-reuse-discrimination-outcome.test.ts` (subject) |
| W1-T4797 | none recorded | - | n/a | - | `test("W1-T4797: a commit that drops diff coverage is returned to the worker before any push` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject); `test("W1-T4797: a covered commit pushes with no extra round` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject); `test("W1-T4797: a precheck that cannot run pushes anyway and ledgers why` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject) |
| W1-T4818 | none recorded | - | n/a | - | `test("W1-T4818: a task whose every proof greps its own shard is routed to the judge, never to a worker` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject); `test("W1-T4818: the plan lint warns on that shape and never refuses it` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject); `test("W1-T4818: a task with one proof outside its shard is dispatched as before` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject) |
| W1-T5030 | none recorded | - | n/a | - | `test("W1-T5030: a pass closes at most the cap of stale-proof superseded PRs` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a PR over the cap carries with a named reason and never reaches the fix worker` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a carried PR is closed on the next pass` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a pass at the cap still closes every stale-proof superseded PR` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a stale-proof PR with a non-empty diff spends no close slot` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: the deferral rides the disposed row and mints no new step` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `MAX_STALE_PROOF_CLOSES_PER_PASS` in `src/lib/sweep.ts` (token near it: it also matches the declaration, so it does not show the arm reads it) |
| W1-T5400 | f812ef9753 | - | n/a | - | `ci-learning:8551:ci` in `learnings/ci.yaml` (subject). Commit message not checked in this round: no git read was available, so the names-the-task cell is unverified |
| W1-T5973 | 2065b13004 | - | n/a | - | `#6029` in `plan/tasks.yaml` (token near it: a bare number that matches anywhere in the file, not the scope of W1-T3764). Commit message not checked in this round: no git read was available, so the names-the-task cell is unverified |
| W1-T6153 | 5a504c313d | - | n/a | - | `ci-learning:9362:test-slow` in `learnings/ci.yaml` (subject). Commit message not checked in this round: no git read was available, so the names-the-task cell is unverified |
| W1-T9030 | 9ea9dd6711 | - | n/a | - | `test("W1-T9030: a round that ends on the harness restore-merge tip with its completion line is not resumed` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject); `test("W1-T9030: a checkpoint commit the round itself made still resumes` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject); `test("W1-T9030: the unfinished row names the tip author and whether HEAD moved` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject). Commit message not checked in this round: no git read was available, so the names-the-task cell is unverified |
| W1-T9302 | fabd54324e | W1-T9300 (#11757) | no | SIBLING | `failureTail` in `src/lib/review.ts` (token near it) |

## W1-T9302: the worked case

The claim is about the `review.posted` row: it carries the failure tail for each failed criterion and
nothing for a pass. Its only proof greps the token `failureTail` in `src/lib/review.ts`. That is a
token near the claim, not the claim's own subject. It shows an identifier exists in the file. It does
not show that a `review.posted` row carries it, or that a passing criterion carries nothing.

The token's pinning test, `test/proof-failure-tail-recorded-on-verdict.test.ts`, belongs to W1-T9300,
not to W1-T9302. The commit that first added the token is `fabd54324e` (W1-T9300, #11757). It is also
the landing commit `proofLandingCommit` returned. Its message names W1-T9300 and does not name
W1-T9302, so the closure is SIBLING: W1-T9302 was closed on another task's work.

## Counts

These counts are a lower bound on SIBLING closures. Only the W1-T9302 landing commit was read; the
four other stamped commits and the thirteen closures with no recorded commit were not checked, and
their names-the-task cell is `n/a`.

- Closures: 18
- SIBLING closures: 1
- Share SIBLING: 5.6%
