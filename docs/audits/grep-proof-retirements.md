# Grep-proof retirements — which commit closed each task

A read-only replay over origin/main at `828e86e7cb6f2301d470634e1f4adaeaa17f50a7`.
The method is a first-parent replay over origin/main, oldest-first, using task records and proof
results from git history rather than `plan/tasks.d` retirement stamps. This is a reconstruction of
when the grep-only closure condition first became true, not evidence that a gardener ran then.

## Method and population

- Read the 212 first-parent versions of `plan/tasks.yaml` with
  `git log --first-parent --reverse --format=%H origin/main -- plan/tasks.yaml` and
  `git show <commit>:plan/tasks.yaml`. They contain 274 distinct task IDs. None was originally filed
  there with exclusively `grep:` proofs; 25 later acquired grep-only acceptance sets. Those later
  conversions are not new grep-only filings or additional gardener closures. In particular, the
  pre-dialect retirements' new proofs of their own plan text are not implementation evidence.
- Include the sharded records loaded alongside `plan/tasks.yaml`: at this base, 32 grep-only records
  have `retirement: closed` and 19 have `status: done`. Also retain W1-T6153 from the previous report:
  its later retirement changed to `retired`, but its historical proof landing remains auditable.
  These 52 settled records define this audit's population; this is not a census of merged builds.
- Apply the `retirementCandidates` proof guards in `src/lib/plan-gardener.ts`: require nonempty,
  entirely grep-only acceptance, at least one proof outside the task's own shard, and at least one
  such proof false at filing. Eight records only grep their own shard and are excluded.
- Find each shard's filing commit with
  `git log --first-parent --reverse --diff-filter=A --format=%H origin/main -- <shard>` and read
  its tree with `git show <filing>:<shard>`. Evaluate the audited proof list at that filing tree.
  W1-T3941, W1-T3943 and W1-T3981 already satisfy every audited proof at filing and are excluded.
- For each remaining record, walk `git log --first-parent --reverse --format=%H <filing>..origin/main`.
  Read each proof target with `git show <commit>:<path>` and evaluate the executor's basic regex
  with `git grep -q -G --text -e '<pattern>' <commit> -- <path>`, as `grepProofHeldAt` does.
  Exit 0 means held, 1 means absent (including a missing path); other statuses are unreadable,
  never a guessed match. Commits whose first-parent diff changes none of the proof paths may be
  skipped because their proof results are identical to the preceding tree.
- Record the first later commit where **all** proofs hold together. This uses the gardener's filing
  and matching guards, with the requested oldest-first landing rule. It does not substitute the
  start of the latest unbroken passing run, which `proofLandingCommit` searches backwards for.
  Subsequent removal or relocation of a matched line does not erase its historical first landing.
- Eight records have no jointly passing tree after filing: W1-T3393, W1-T3572, W1-T3712, W1-T3801,
  W1-T4568, W1-T6173, W1-T8917 and W1-T12233. Their landing is **none recorded**, not an inferred
  implementation commit. They are excluded from the closure count. The remaining 33 closures
  each have a row below. Every landing reproduced for the previous report's 18 rows is unchanged.

Reading the columns:

- Landing commit: the first ten characters of the first jointly passing commit. If unavailable,
  record `none recorded`, names-the-task `n/a`, and mark `-`; do not infer a landing from files.
- Commit's own task: read only the landing commit's subject and its `Remudero-Task:` lines using
  `git show -s --format=%B <landing>`. Read the entire stored message: Git's `%(trailers)` alone
  can omit task trailers separated from final coauthor trailers by blank paragraphs. The pull
  request number comes from the subject. Other body prose and touched files do not supply task IDs.
- Names the task: `yes` when that subject or a `Remudero-Task:` trailer names the closed task ID,
  `no` when neither does. A `no` is a SIBLING closure, including an unattributed landing.
- Proofs: the basic-regex `pattern` in `path`, in acceptance order. `subject` means the matched
  text directly names the claim; `token near it` means only an identifier or fragment is shown.
  A grep of a test title shows that the test exists, not that it passes.

## Grep-only closures

| Task | Landing commit | Commit's own task | Names the task | Mark | Proofs |
| --- | --- | --- | --- | --- | --- |
| W1-T326 | d6a4f55818 | W1-T326 (#1302) | yes | - | `daemon parallelism` in `DECISIONS.md` (token near it); `reopens this ruling` in `DECISIONS.md` (token near it) |
| W1-T426 | 76f2e33b23 | W1-T426 (#1621) | yes | - | `priority: 1` in `plan/tasks.d/W1-T418-repeat-incident-rate-rule-efficacy.yaml` (token near it); `priority: 1` in `plan/tasks.d/W1-T419-learnings-citation-loop.yaml` (token near it); `priority: 1` in `plan/tasks.d/W1-T420-duplicate-closure-at-knowledge-intake.yaml` (token near it) |
| W1-T2313 | 5570afbd5c | W1-T65, W1-T2313 (#2971) | yes | - | `node_modules is a symlink to the canonical tree` in `plan/tasks.yaml` (token near it); `Test proofs run with no install step at all` in `plan/tasks.yaml` (token near it) |
| W1-T2611 | e2b9c01250 | W1-T2611 (#3614) | yes | - | `scripts/claude-md-budget-ratchet.mjs` in `plan/tasks.d/W1-T2457-two-rule-namespaces-share-one-integer-range.yaml` (token near it); `W1-T2507` in `plan/tasks.d/W1-T2457-two-rule-namespaces-share-one-integer-range.yaml` (token near it); `scripts/claude-md-budget-baseline.json` in `plan/tasks.d/W1-T2282-docs-is-the-uncovered-knowledge-corpus.yaml` (token near it); `a colliding integer that carries no namespace word` in `plan/tasks.d/W1-T2457-two-rule-namespaces-share-one-integer-range.yaml` (token near it); `the index excludes itself, so generating it does not create an entry` in `plan/tasks.d/W1-T2282-docs-is-the-uncovered-knowledge-corpus.yaml` (token near it) |
| W1-T2615 | a0f56cae81 | no task named (no PR named) | no | SIBLING | `DR-8` in `plan/tasks.d/W1-T2399-one-unreadable-protection-read-escalates-every-green-pr.yaml` (token near it); `DR-17` in `plan/tasks.d/W1-T2416-a-rejected-recurrence-refiles-every-window.yaml` (token near it); `DR-19` in `plan/tasks.d/W1-T2457-two-rule-namespaces-share-one-integer-range.yaml` (token near it); `means DR-19` in `plan/tasks.d/W1-T2457-two-rule-namespaces-share-one-integer-range.yaml` (token near it) |
| W1-T2648 | 584de248c3 | W1-T2648 (#3896) | yes | - | `CITATION RE-ANCHORED` in `plan/tasks.d/W1-T2481-a-scope-rule-fires-on-records-dispatch-can-never-reach.yaml` (token near it); `MEASUREMENT STATUS:` in `plan/tasks.d/W1-T2481-a-scope-rule-fires-on-records-dispatch-can-never-reach.yaml` (token near it); `13 failing` in `plan/tasks.d/W1-T2481-a-scope-rule-fires-on-records-dispatch-can-never-reach.yaml` (token near it); `a blocked task with no declared scope emits no declared-scope violation` in `plan/tasks.d/W1-T2481-a-scope-rule-fires-on-records-dispatch-can-never-reach.yaml` (token near it) |
| W1-T3102 | 3fc92de319 | W1-T3102, W1-T3103 (#6561) | yes | - | `proposals.d` in `DECISIONS.md` (token near it); `executable falsifier` in `DECISIONS.md` (token near it); `proposal registry is the docket` in `DECISIONS.md` (token near it) |
| W1-T3103 | 3fc92de319 | W1-T3102, W1-T3103 (#6561) | yes | - | `network namespace` in `DECISIONS.md` (token near it); `allowlist proxy` in `DECISIONS.md` (token near it); `two-phase worktree` in `DECISIONS.md` (token near it) |
| W1-T3547 | ed12f0674a | W1-T3547 (#8199) | yes | - | `test("W1-T3547: a cash triage run is counted apart from a Claude one"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a triage run with no terminal row is censored, never scored"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: a missing cost is unknown, never zero"` in `test/triage-lane-outcomes.test.ts` (subject); `test("W1-T3547: fewer than 20 terminal runs is an insufficient sample, never a verdict"` in `test/triage-lane-outcomes.test.ts` (subject); `refuseIncomplete: true` in `src/lib/triage-lane-outcomes.ts` (token near it); `foldTriageLaneOutcomes(` in `src/run-task.ts` (subject); `rmd triage-outcomes` in `docs/cli-reference.md` (subject) |
| W1-T3728 | 66aab9f2ea | no task named (#6311) | no | SIBLING | `RMD_OPENWEIGHT_API_KEY_PATH` in `deploy/runtime-env-vars.sh` (token near it); `unspendable` in `test/the-cash-lane-reports-whether-it-can-spend.test.ts` (token near it); `key is absent` in `test/the-cash-lane-reports-whether-it-can-spend.test.ts` (token near it) |
| W1-T3759 | 2d82ea51d3 | W1-T3759 (#8192) | yes | - | `unknown running head` in `src/lib/status-board.ts` (token near it); `cannot clear this` in `src/lib/status-board.ts` (token near it) |
| W1-T3760 | 265ab3ef3d | W1-T3760 (#7615) | yes | - | `writer is not running` in `src/lib/status-board.ts` (token near it); `unsensed is not stopped` in `src/lib/status-board.ts` (token near it); `names no writer` in `src/lib/status-board.ts` (token near it) |
| W1-T3992 | 556afcc945 | W1-T3990 (#6492) | no | SIBLING | `auto-merge is NOT armed when this call cannot determine whether the head is the complete pending union` in `test/feedback-landing-union-writer.test.ts` (token near it); `a second root's disjoint batch reuses the SAME already-open PR` in `test/feedback-landing-union-writer.test.ts` (token near it); `unchanged content still pushes nothing` in `test/feedback-landing-union-writer.test.ts` (token near it); `requestLandingReview` in `src/run-task.ts` (token near it) |
| W1-T4084 | bd0bb4e63c | W1-T4084 (#6696) | yes | - | `test("W1-T4084: the local command reads its flags from the CI workflow"` in `test/local-diff-coverage-matches-ci.test.ts` (subject); `test("W1-T4084: the diff is taken from the merge base"` in `test/local-diff-coverage-matches-ci.test.ts` (subject) |
| W1-T4097 | 685ceb78e4 | W1-T4097 (#7050) | yes | - | `test("W1-T4097: a doctrine body may be reworded when its meaning hash is updated with a reason"` in `test/a-rule-that-keeps-failing-becomes-an-instrument.test.ts` (subject); `test("W1-T4097: a rule whose recurrences keep rising becomes a plan task"` in `test/a-rule-that-keeps-failing-becomes-an-instrument.test.ts` (subject); `test("W1-T4097: a merged rule keeps every old id resolving"` in `test/a-rule-that-keeps-failing-becomes-an-instrument.test.ts` (subject); `promoteRecurringRules(` in `src/lib/rule-efficacy.ts` (token near it) |
| W1-T4114 | c6356861c9 | W1-T4114 (#7117) | yes | - | `test("W1-T4114: a worker.s SKILLS_USED report is ledgered"` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject); `test("W1-T4114: near-duplicate doctrine rules are merged with every id still resolving"` in `test/the-knowledge-gardener-tends-rules-and-skills.test.ts` (subject) |
| W1-T4430 | 2aa9927f3e | W1-T4430 (#6975) | yes | - | `test("W1-T4430: a new test file is fast tier with no manifest row"` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject); `test("W1-T4430: the pre-commit hook no longer writes the manifest"` in `test/a-new-test-file-needs-no-tier-row.test.ts` (subject) |
| W1-T4432 | 57a886ee1b | no task named (#7238) | no | SIBLING | `test("W1-T4432: readers derive and cache the plan index from MASTER-PLAN\.md with the shared parser"` in `test/the-plan-index-is-derived-not-committed.test.ts` (subject); `test("W1-T4432: plan commit flows and capability snapshot do not write a committed plan index"` in `test/the-plan-index-is-derived-not-committed.test.ts` (subject); `test("W1-T4432: the console receives a generated plan-index artifact from CI"` in `test/the-plan-index-is-derived-not-committed.test.ts` (subject); `test("W1-T4432: no plan-index path registry or gate requires a committed index"` in `test/the-plan-index-is-derived-not-committed.test.ts` (subject) |
| W1-T4550 | 10c7fbb565 | W1-T4550 (trailer), W1-T3529 (subject) (#7882) | yes | - | `unit test: W1-T3529: runReview passes its owner/repo target through to judgeReview evidence` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: the fix-rung path still relies on its existing runReview owner/repo forwarding` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: every pre-existing judgeReview evidence field remains in the runReview call` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject); `unit test: W1-T3529: runReview does not re-derive the target from a bare repo name` in `plan/tasks.d/W1-T3529-run-review-evidence-target.yaml` (subject) |
| W1-T4666 | 1306a1ef12 | W1-T4666 (#7705) | yes | - | `test("W1-T4666: a reverse-applied merged change is kept only when its own proof goes red"` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `test("W1-T4666: a candidate whose proof stays green is discarded"` in `test/synthetic-tasks-are-mined-from-merged-history.test.ts` (subject); `mineSyntheticTasks(` in `src/lib/golden-corpus.ts` (subject) |
| W1-T4671 | 3878725349 | W1-T4671 (#7716) | yes | - | `test("W1-T4671: a shape whose cheap strikes rarely pass steps up sooner"` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `test("W1-T4671: a shape without evidence keeps the cheap-first schedule"` in `test/the-strike-schedule-follows-measured-pass-rates.test.ts` (subject); `strikeScheduleFor(` in `src/lib/sweep.ts` (subject) |
| W1-T4676 | 7924ea6525 | W1-T4676 (#7747) | yes | - | `test("W1-T4676: the owner's thumbs-up accepts the recommended option"` in `test/a-reaction-answers-an-escalation.test.ts` (subject); `test("W1-T4676: the fleet's own reaction is never read as an answer"` in `test/a-reaction-answers-an-escalation.test.ts` (subject) |
| W1-T4683 | 5ac962d1a2 | W1-T4683 (#7762) | yes | - | `test("W1-T4683: matching evidence strengthens the existing fact instead of minting a duplicate"` in `test/new-evidence-strengthens-the-fact-it-matches.test.ts` (subject); `test("W1-T4683: a changed number keeps the two facts apart"` in `test/new-evidence-strengthens-the-fact-it-matches.test.ts` (subject) |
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
the first jointly passing commit in the replay. Its message names W1-T9300 and does not name
W1-T9302, so the closure is SIBLING: W1-T9302 was closed on another task's work.

## The other SIBLING closures

- W1-T2615: `a0f56cae81` names no task or PR; the proof list greps corrected citation tokens
  in three other task records.
- W1-T3728: `66aab9f2ea` (#6311) names no task; it first satisfies the cash-key and spendability greps.
- W1-T3992: `556afcc945` (W1-T3990, #6492) supplies the missing `requestLandingReview` token;
  the three test-text proofs already held at filing.
- W1-T4432: `57a886ee1b` (#7238) names no task; the proof list greps test titles about deriving the plan index.
- W1-T5400: `f812ef9753` (#10001) names no task. It added the learnings entry the proof greps, and the
  claim is about that entry, so the closure rests on the right line from an unattributed commit.
- W1-T5973: `2065b13004` (W1-T5972, #9690) wrote `#6029` into `plan/tasks.yaml` while recording a
  different assessment. The claim is that W1-T3764's scope reflects that change, which the bare number
  does not show.
- W1-T6153: `5a504c313d` (W1-T6152, #10084) added the learnings entry the proof greps. The claim is
  about that entry.

## Filing controls

The numbered proof is the first false proof at filing, using the order in the closure table.
Every row's complete proof list passes at its landing; the walk stopped at the first such tree.
These filing SHAs make the negative control reproducible without a retirement stamp.

| Task | Filing commit | First false proof |
| --- | --- | --- |
| W1-T326 | ae0dce7212 | 1 |
| W1-T426 | 1908d6b8d9 | 1 |
| W1-T2313 | d619b9739c | 1 |
| W1-T2611 | 42b13f6c50 | 1 |
| W1-T2615 | 42b13f6c50 | 1 |
| W1-T2648 | 42b13f6c50 | 1 |
| W1-T3102 | ef0de61c6a | 1 |
| W1-T3103 | ef0de61c6a | 1 |
| W1-T3547 | 89524ec923 | 1 |
| W1-T3728 | cd53d42a66 | 1 |
| W1-T3759 | a07b08c670 | 1 |
| W1-T3760 | c35a6804b5 | 1 |
| W1-T3992 | a8eb8bca45 | 4 |
| W1-T4084 | 4abff7b4dd | 1 |
| W1-T4097 | 3d3c61590a | 1 |
| W1-T4114 | 1a342dc258 | 1 |
| W1-T4430 | 593df4e46d | 1 |
| W1-T4432 | 593df4e46d | 1 |
| W1-T4550 | 765225f71c | 1 |
| W1-T4666 | 4a8c843892 | 1 |
| W1-T4671 | 4a8c843892 | 1 |
| W1-T4676 | 820aabedf0 | 1 |
| W1-T4683 | 3813d8397f | 1 |
| W1-T4691 | cd3737ed59 | 1 |
| W1-T4739 | ba590e31d0 | 1 |
| W1-T4797 | 73f7e6d295 | 1 |
| W1-T4818 | a3de3b7fa1 | 1 |
| W1-T5030 | a468f3511d | 1 |
| W1-T5400 | 9b697dc9db | 1 |
| W1-T5973 | b672213a68 | 1 |
| W1-T6153 | 3ed4b769cf | 1 |
| W1-T9030 | 07f49f8875 | 1 |
| W1-T9302 | 2228dbce6e | 1 |

## Counts

- Closures: 33
- SIBLING closures: 8
- Share SIBLING: 24.2%
