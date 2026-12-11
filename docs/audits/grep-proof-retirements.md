# Grep-proof retirements — which commit closed each task

A read-only report over origin/main at `3cc9c5a1c5` (W1-T15610). It covers every task that
`retirementCandidates` (`src/lib/plan-gardener.ts`) closed as `closed`: every acceptance proof is a
`grep:` that held on main at the closure and did not hold when the task was filed.

How the rows were gathered:

- The closures are the `# plan gardener: retire <id> ... Every acceptance proof now holds on main, and
  did not when it was filed.` stamps in `plan/tasks.d`. No task still queued in the public plan would
  close this way today.
- The landing commit is worked out from git history by the rule `proofLandingCommit` uses: walk main
  back from just before the closure, and take the first commit of the unbroken run on which every
  proof holds. Five closures carry a commit in their stamp, and the walk gives the same commit for all
  five. The other thirteen were stamped before the commit was recorded.
- W1-T3943 is left out. Its stamp reads "already holds", and all three of its proofs already held at
  the commit that filed it, so `retirementCandidates` would not close it today.

Reading the columns:

- Landing commit: the first ten characters of that commit.
- Commit's own task: the task its `Remudero-Task` trailer or subject names, and its pull request.
- Names the task: `yes` when the commit's subject or `Remudero-Task` trailer names the closed task's
  id, `no` when neither does. A `no` is a SIBLING closure.
- Proofs: each proof as `pattern` in `path`, then whether the grepped line is the claim's own
  subject (`subject`) or only a token near it (`token near it`). A `test("<title>")` grep is
  `subject` because the test is titled for the claim, but it shows the test exists, not that it
  passes. A grep of a message string or bare identifier is `token near it`.

## Grep-only closures

| Task | Landing commit | Commit's own task | Names the task | Mark | Proofs |
| --- | --- | --- | --- | --- | --- |
| W1-T3547 | ed12f0674a | W1-T3547 (#8199) | yes | - | `test("W1-T3547: a cash triage run is counted apart from a Claude one"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a triage run with no terminal row is censored, never scored"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a missing cost is unknown, never zero"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: fewer than 20 terminal runs is an insufficient sample, never a verdict"` in `test/triage-lane-outcomes.test.ts` (subject); `refuseIncomplete: true` in `src/lib/triage-lane-outcomes.ts` (token near it); `foldTriageLaneOutcomes(` in `src/run-task.ts` (subject); `rmd triage-outcomes` in `docs/cli-reference.md` (subject) |
| W1-T3759 | 2d82ea51d3 | W1-T3759 (#8192) | yes | - | `unknown running head` in `src/lib/status-board.ts` (token near it); `cannot clear this` in `src/lib/status-board.ts` (token near it) |
| W1-T3760 | 265ab3ef3d | W1-T3760 (#7615) | yes | - | `writer is not running` in `src/lib/status-board.ts` (token near it); `unsensed is not stopped` in `src/lib/status-board.ts` (token near it); `names no writer` in `src/lib/status-board.ts` (token near it) |
| W1-T4114 | c6356861c9 | W1-T4114 (#7117) | yes | - | `test("W1-T4114: a worker.s SKILLS_USED report is ledgered"` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject); `test("W1-T4114: near-duplicate doctrine rules are merged with every id still resolving"` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject) |
| W1-T4430 | 2aa9927f3e | W1-T4430 (#6975) | yes | - | `test("W1-T4430: a new test file is fast tier with no manifest row"` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject); `test("W1-T4430: the pre-commit hook no longer writes the manifest"` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject) |
| W1-T4550 | 10c7fbb565 | W1-T4550 (#7882) | yes | - | `unit test: W1-T3529: runReview passes its owner/repo target through to judgeReview evidence` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: the fix-rung path still relies on its existing runReview owner/repo forwarding` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: every pre-existing judgeReview evidence field remains in the runReview call` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: runReview does not re-derive the target from a bare repo name` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject) |
| W1-T4666 | 1306a1ef12 | W1-T4666 (#7705) | yes | - | `test("W1-T4666: a reverse-applied merged change is kept only when its own proof goes red"` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `test("W1-T4666: a candidate whose proof stays green is discarded"` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `mineSyntheticTasks(` in `src/lib/golden-corpus.ts` (subject) |
| W1-T4671 | 3878725349 | W1-T4671 (#7716) | yes | - | `test("W1-T4671: a shape whose cheap strikes rarely pass steps up sooner"` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `test("W1-T4671: a shape without evidence keeps the cheap-first schedule"` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `strikeScheduleFor(` in `src/lib/sweep.ts` (subject) |
| W1-T4691 | 469abc53fb | W1-T4691 (#7827) | yes | - | `test("W1-T4691: a released task is dispatchable on the next tick"` in `test/an-operator-can-release-a-halted-task.test.ts` (subject); `test("W1-T4691: a release is a recorded operator row and never an inference"` in `test/an-operator-can-release-a-halted-task.test.ts` (subject) |
| W1-T4739 | e769e19adf | W1-T4739 (#7737) | yes | - | `expiring-fixture: exempt -- evaluate pins now to 2026-09-21; no wall-clock read` in `test/follow-up-policy-stale.test.ts` (subject); `expiring-fixture: exempt -- fixedClock pins policy evaluation to 2026-09-21` in `test/follow-up-policy-stops.test.ts` (subject); `expiring-fixture: exempt -- direct postReview adapterFixture bypasses stale-days disposition` in `test/review-reuse-discrimination-outcome.test.ts` (subject); `expiring-fixture: exempt -- direct postReview run-task adapter fixture bypasses stale-days disposition` in `test/review-reuse-discrimination-outcome.test.ts` (subject) |
| W1-T4797 | 817a133b7b | W1-T4797 (#8194) | yes | - | `test("W1-T4797: a commit that drops diff coverage is returned to the worker before any push"` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject); `test("W1-T4797: a covered commit pushes with no extra round"` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject); `test("W1-T4797: a precheck that cannot run pushes anyway and ledgers why"` in `test/a-worker-catches-its-own-diff-coverage-drop-before-pushing.test.ts` (subject) |
| W1-T4818 | 4a34edfb71 | W1-T4818 (#8057) | yes | - | `test("W1-T4818: a task whose every proof greps its own shard is routed to the judge, never to a worker"` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject); `test("W1-T4818: the plan lint warns on that shape and never refuses it"` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject); `test("W1-T4818: a task with one proof outside its shard is dispatched as before"` in `test/a-record-task-is-never-dispatched-to-a-worker.test.ts` (subject) |
| W1-T5030 | 431d717627 | W1-T5030 (#8236) | yes | - | `test("W1-T5030: a pass closes at most the cap of stale-proof superseded PRs"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a PR over the cap carries with a named reason and never reaches the fix worker"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a carried PR is closed on the next pass"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a pass at the cap still closes every stale-proof superseded PR"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: a stale-proof PR with a non-empty diff spends no close slot"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `test("W1-T5030: the deferral rides the disposed row and mints no new step"` in `test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts` (subject); `MAX_STALE_PROOF_CLOSES_PER_PASS` in `src/lib/sweep.ts` (token near it: it also matches the declaration, so it does not show the arm reads it) |
| W1-T5400 | f812ef9753 | no task named (#10001) | no | SIBLING | `ci-learning:8551:ci` in `learnings/ci.yaml` (subject) |
| W1-T5973 | 2065b13004 | W1-T5972 (#9690) | no | SIBLING | `#6029` in `plan/tasks.yaml` (token near it: a bare number that matches anywhere in the file, not the scope of W1-T3764) |
| W1-T6153 | 5a504c313d | W1-T6152 (#10084) | no | SIBLING | `ci-learning:9362:test-slow` in `learnings/ci.yaml` (subject) |
| W1-T9030 | 9ea9dd6711 | W1-T9030 (#11357) | yes | - | `test("W1-T9030: a round that ends on the harness restore-merge tip with its completion line is not resumed"` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject); `test("W1-T9030: a checkpoint commit the round itself made still resumes"` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject); `test("W1-T9030: the unfinished row names the tip author and whether HEAD moved"` in `test/a-build-is-not-resumed-for-a-tip-the-harness-wrote.test.ts` (subject) |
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

## The other SIBLING closures

- W1-T5400: `f812ef9753` (#10001) names no task. It added the learnings entry the proof greps, and the
  claim is about that entry, so the closure rests on the right line from an unattributed commit.
- W1-T5973: `2065b13004` (W1-T5972, #9690) wrote `#6029` into `plan/tasks.yaml` while recording a
  different assessment. The claim is that W1-T3764's scope reflects that change, which the bare number
  does not show.
- W1-T6153: `5a504c313d` (W1-T6152, #10084) added the learnings entry the proof greps. The claim is
  about that entry.

## Counts

- Closures: 18
- SIBLING closures: 4
- Share SIBLING: 22.2%
