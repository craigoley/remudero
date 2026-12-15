# Fix-lane fixture clocks and the 14-day abandonment rule

Two November 14 literals supply PR activity on this snapshot. Both sweeps use an injected clock set to the same instant as the activity.

## November 14 fixtures

`rg -n --no-ignore '2026-11-14' test/fix-lane` found three files that stamp that date in executable code.

| File under `test/fix-lane/` | Where the literal goes | Which clock the sweep reads |
| --- | --- | --- |
| [fix-rounds-with-no-progress-on-one-criterion-get-a-different-remedy.test.ts](../../test/fix-lane/fix-rounds-with-no-progress-on-one-criterion-get-a-different-remedy.test.ts#L17) | `2026-11-14T12:00:00Z` sets `NOW` and `lastActivityAt`. | Injected through `now: () => NOW`. The activity age is zero. |
| [rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts](../../test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts#L220) | Criterion 5 sets `lastActivityAt` to `at`, which is `2026-11-14T16:54:00.000Z`. | Injected through `now: () => Date.parse(at)`. The activity age is zero. The separate `rmd fix` cases use the system clock and activity stamped one hour earlier. |
| [a-needs-design-outcome-is-sorted-by-kind-and-gets-its-remedy.test.ts](../../test/fix-lane/a-needs-design-outcome-is-sorted-by-kind-and-gets-its-remedy.test.ts#L207) | `nowIso` returns `2026-11-14T00:00:00.000Z` for the refusal amendment's [shard comment](../../src/lib/refusal-amendment.ts#L464). | The sweep reads `now: () => NOW`, injected from a single system-clock sample (`const NOW = Date.now()`). The PR's `lastActivityAt` uses that same sample. [Sweep fixture](../../test/fix-lane/a-needs-design-outcome-is-sorted-by-kind-and-gets-its-remedy.test.ts#L257) |

[The harness-verdict fixture](../../test/fix-lane/a-harness-verdict-without-off-host-proof-never-holds-a-pull-request.test.ts#L12) now derives `NOW` from yesterday's UTC midnight. It passes `now: () => NOW` and stamps activity one day earlier. The remaining November 14 mention in the [run-branch fixture](../../test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts#L1) is an incident comment. Its `rmd fix` path uses the system clock and a PR `updated_at` set one hour earlier.

The [manual-fix evidence fixture](../../test/fix-lane/manual-fix-collects-independent-red-evidence.test.ts#L38) supplies an older October 25 `updated_at`. Its injected `route` captures the view and returns before disposition selection.

The [November 28 incident report](../fix-lane-abandonment-at-main.md) records abandonment failures in the progress-judgment and run-branch files in PR #21229. The current system-clock cases in those files use relative activity timestamps, following `40f1f4755f9a4dde63ce61b02cde97d048bcf772`.

## Abandonment rule

The [abandonment row in `DISPOSITION_RULES`](../../src/lib/sweep.ts#L15309) returns `stale` with blocker `other`.

```ts
{
  disposition: "stale",
  when: (_pr, policy, ageDays) => ageDays >= policy.staleDays,
  blocker: "other",
  reason: (_pr, policy, ageDays) =>
    `abandoned — no activity in ${Math.floor(ageDays)}d (>= ${policy.staleDays}d threshold)`,
},
```

[`sweep.staleDays.value`](../../plan/policy.yaml#L291) is `14`. `loadDefaultPolicy().values.sweep.staleDays` supplies [`DEFAULT_SWEEP_POLICY.staleDays`](../../src/lib/sweep.ts#L9822). The first matching rule wins. [`selectDispositionRule`](../../src/lib/sweep.ts#L16161) measures time since `lastActivityAt` in 24-hour days and clamps it to the PR's lifetime when `createdAt` parses. A missing or invalid `createdAt` leaves the activity age uncapped.

[`runSweep` uses `deps.now()` or falls back to `Date.now()`](../../src/lib/sweep.ts#L27210). A refreshed PR view can receive a fresh reading from the same clock source. The sweep [passes that time to `deriveDisposition`](../../src/lib/sweep.ts#L30005). In the verb path, the [REST adapter](../../src/lib/open-prs-rest.ts#L327) maps GitHub's `updated_at` and, when present, `created_at`. The [fix view](../../src/cli/commands/fix.ts#L8437) uses them as `lastActivityAt` and `createdAt`. [`routeFix`](../../src/cli/commands/fix.ts#L2232) then calls `deriveDisposition(pr, policy)`, which defaults to `Date.now()`.

A read-only call to `deriveDisposition` using the criterion 5 activity stamp confirmed the boundary. With the fixture's injected time and at one millisecond before the cutoff, the call selected `blocked-ambiguous`. At `2026-11-28T16:54:00.000Z`, it selected `stale` with `abandoned — no activity in 14d (>= 14d threshold)`. Omitting `now` selected `stale` with a 30-day age on December 15. Supplying a `createdAt` one day before the call selected `blocked-ambiguous` and reported that the lifetime clamp suppressed abandonment. These calls checked the rule independently of the fixture runs.

## Real-clock run

The real-clock run covered 99 files and 733 tests on December 15, 2026, from 12:08:12 to 12:40:21 UTC. The runner exited 1 with 732 passes, one failure, and zero cancellations, skips or todos. No fixture reached the abandonment row through the system clock in this run. The TAP output contained zero instances of the row's `abandoned — no activity in` message.

The sole failure was the case `W1-T15270 criterion 1: a writable Codex census turn is a provider-fresh-only handoff at the provider boundary`. The assertion `the Codex adapter built a real argv` failed on line 302 because the fixture's spawn callback had captured no arguments. This case calls `runFixRung` directly and does not evaluate a PR disposition row. An isolated real-clock retry reproduced the same assertion failure with one test and one failure. [Shell-less fix-round fixture](../../test/fix-lane/a-shell-less-fix-round-repairs-its-precheck-refusal-in-the-same-round.test.ts#L296)

The run used the pinned Node `24.23.0` at `07000e6e4edd8d7ef6ef99fa4139bff29ee28bc2`, which matched the local `origin/main` at the start. During the run that ref advanced one commit to `dd392a9bc70d7e6b27ea935361c13e6fd99696c4`. A tree comparison found changes only to a research note and the docs index. The fixture files, runner and abandonment policy were identical across the two revisions.

`ls` verified all 99 paths before execution, and their contents matched the indexed fixture blobs. One Node runner executed the files serially with the host clock and retained each fixture's own clock injection. The per-file `test:summary` events matched the verified file list and summed to the TAP totals.

```bash
files=(test/fix-lane/*.test.ts)
ls -1 -- "${files[@]}" || exit
env -u RMD_SELF_SYNC_DONE TMPDIR="$run_dir/tmp" \
  GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null \
  node --test --test-concurrency=1 --import tsx --import ./test/setup/tmp-hygiene.ts \
  --test-reporter=tap --test-reporter-destination="$run_dir/tap.log" \
  --test-reporter="$run_dir/per-file.mjs" \
  --test-reporter-destination="$run_dir/per-file.jsonl" "${files[@]}"
```

`run_dir` was a private scratch directory. The custom reporter yielded `JSON.stringify(data) + '\n'` for each event of type `test:summary`.

### Per-file results

| File under `test/fix-lane/` | Passed | Failed | Skipped / todo |
| --- | ---: | ---: | ---: |
| `a-blocked-fix-round-keeps-its-in-scope-diff.test.ts` | 5 | 0 | 0 |
| `a-ci-wait-reads-a-policy-status-that-awaits-codeql-as-pending.test.ts` | 6 | 0 | 0 |
| `a-codex-fix-round-starts-on-the-economy-model-and-escalates-after-a-failed-round.test.ts` | 14 | 0 | 0 |
| `a-comment-budget-pin-red-is-repaired-by-trimming-comments.test.ts` | 3 | 0 | 0 |
| `a-conflict-round-never-empties-the-pr.test.ts` | 6 | 0 | 0 |
| `a-delivered-workflow-scope-question-holds-the-fix-lane-at-its-head.test.ts` | 4 | 0 | 0 |
| `a-failed-review-fix-replays-in-sealed-lineage-arms.test.ts` | 9 | 0 | 0 |
| `a-fix-child-derives-only-its-own-task.test.ts` | 5 | 0 | 0 |
| `a-fix-child-refused-for-memory-is-retried-when-memory-frees.test.ts` | 9 | 0 | 0 |
| `a-fix-child-rereads-the-fleet-hold-at-its-claim-and-its-worker-start.test.ts` | 7 | 0 | 0 |
| `a-fix-child-waiting-on-ci-exits-and-its-round-resumes-when-ci-settles.test.ts` | 19 | 0 | 0 |
| `a-fix-child-writes-how-long-each-step-before-its-admission-took.test.ts` | 4 | 0 | 0 |
| `a-fix-round-answering-a-semantic-downgrade-pushes-only-on-red-then-green.test.ts` | 10 | 0 | 0 |
| `a-fix-round-closes-the-class-of-its-finding.test.ts` | 4 | 0 | 0 |
| `a-fix-round-drops-unchanged-scope-paths-before-it-asks-for-an-amendment.test.ts` | 1 | 0 | 0 |
| `a-fix-round-may-drop-write-only-entries-named-stale.test.ts` | 23 | 0 | 0 |
| `a-fix-round-never-edits-source-to-answer-a-base-inherited-red-step.test.ts` | 10 | 0 | 0 |
| `a-fix-round-refreshes-when-main-already-fixes-the-red.test.ts` | 4 | 0 | 0 |
| `a-fix-round-self-check-runs-to-a-measured-bound-while-it-makes-progress.test.ts` | 3 | 0 | 0 |
| `a-fix-round-that-changes-a-main-held-assertion-is-refused.test.ts` | 9 | 0 | 0 |
| `a-fix-round-that-deletes-a-proof-tests-assertions-is-refused-before-push.test.ts` | 9 | 0 | 0 |
| `a-fix-round-that-drops-a-main-held-invariant-is-refused-before-push.test.ts` | 5 | 0 | 0 |
| `a-fix-round-that-finds-its-pr-closed-before-push-pushes-nothing.test.ts` | 1 | 0 | 0 |
| `a-fix-round-that-loses-a-passing-grep-proof-is-refused.test.ts` | 7 | 0 | 0 |
| `a-fix-round-that-needs-scope-keeps-its-in-scope-repairs.test.ts` | 7 | 0 | 0 |
| `a-fix-round-that-renames-a-regex-matched-symbol-is-refused-before-push.test.ts` | 65 | 0 | 0 |
| `a-fix-round-the-economics-cannot-price-says-why.test.ts` | 3 | 0 | 0 |
| `a-fix-round-traces-its-held-head-without-blocking-the-loop.test.ts` | 3 | 0 | 0 |
| `a-fix-round-typechecks-and-runs-its-affected-suites-before-push.test.ts` | 9 | 0 | 0 |
| `a-fix-rounds-commit-preflight-runs-the-suites-its-diff-reaches-directly.test.ts` | 4 | 0 | 0 |
| `a-fix-rounds-preflight-ends-when-ci-would-have-answered.test.ts` | 3 | 0 | 0 |
| `a-fix-rounds-preflight-runs-its-likeliest-suites-first.test.ts` | 5 | 0 | 0 |
| `a-fix-worker-answers-a-census-rename-dodge-refusal-in-the-same-session.test.ts` | 2 | 0 | 0 |
| `a-function-local-rename-passes-the-rename-dodge-gate.test.ts` | 37 | 0 | 0 |
| `a-generator-recovery-commit-stages-only-the-generators-own-paths.test.ts` | 6 | 0 | 0 |
| `a-harness-verdict-without-off-host-proof-never-holds-a-pull-request.test.ts` | 6 | 0 | 0 |
| `a-held-fix-dispatch-lifts-when-its-recorded-cause-clears.test.ts` | 10 | 0 | 0 |
| `a-live-fix-child-stays-charged-to-the-host-memory-budget.test.ts` | 1 | 0 | 0 |
| `a-live-round-handed-failure-continues-on-its-own-pushed-head.test.ts` | 7 | 0 | 0 |
| `a-merge-conflict-round-never-asks-the-ci-progress-judge.test.ts` | 5 | 0 | 0 |
| `a-needs-design-hand-back-is-escalated-past-a-queued-split.test.ts` | 3 | 0 | 0 |
| `a-needs-design-outcome-is-sorted-by-kind-and-gets-its-remedy.test.ts` | 12 | 0 | 0 |
| `a-needs-design-rounds-proof-amendment-reaches-its-writer.test.ts` | 3 | 0 | 0 |
| `a-needs-scope-for-an-unedited-path-is-judged-on-the-request.test.ts` | 4 | 0 | 0 |
| `a-needs-scope-outcome-opens-its-scope-amendment-before-it-asks-a-human.test.ts` | 5 | 0 | 0 |
| `a-needs-scope-round-told-to-make-the-edit-saves-it.test.ts` | 5 | 0 | 0 |
| `a-needs-scope-round-with-in-scope-edits-is-never-rerouted-as-a-flake.test.ts` | 4 | 0 | 0 |
| `a-needs-scope-ruling-for-declared-paths-holds-nothing.test.ts` | 2 | 0 | 0 |
| `a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts` | 13 | 0 | 0 |
| `a-partial-scope-repair-is-pushed-only-when-its-own-tree-typechecks.test.ts` | 6 | 0 | 0 |
| `a-plan-filing-with-no-acceptance-block-gets-one-derived-from-its-shards.test.ts` | 7 | 0 | 0 |
| `a-plan-only-filing-with-no-acceptance-block-gets-its-derived-block-on-any-branch.test.ts` | 6 | 0 | 0 |
| `a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert.test.ts` | 10 | 0 | 0 |
| `a-refusal-amendment-and-a-plan-repair-open-in-the-repository-that-holds-the-task.test.ts` | 9 | 0 | 0 |
| `a-refused-fix-strike-judgment-is-re-asked-in-the-same-pass.test.ts` | 4 | 0 | 0 |
| `a-removed-proof-assertion-earns-the-next-strike.test.ts` | 3 | 0 | 0 |
| `a-review-finding-at-a-known-anchor-is-a-repeat.test.ts` | 2 | 0 | 0 |
| `a-review-only-failure-that-passes-off-host-is-a-harness-signal.test.ts` | 13 | 0 | 0 |
| `a-scope-amendment-of-an-ops-record-lands-through-the-ops-plan-landing.test.ts` | 16 | 0 | 0 |
| `a-scope-escalation-is-judged-against-the-record-at-catalog-main.test.ts` | 7 | 0 | 0 |
| `a-scope-recovery-replays-the-rounds-edits-onto-the-merged-file.test.ts` | 10 | 0 | 0 |
| `a-shard-proof-with-escapes-is-found-and-replaced.test.ts` | 2 | 0 | 0 |
| `a-shell-less-fix-round-repairs-its-precheck-refusal-in-the-same-round.test.ts` | 7 | 1 | 0 |
| `a-split-follow-up-that-overlaps-its-parent-pr-closes-and-rebuilds-it.test.ts` | 4 | 0 | 0 |
| `a-stale-fix-dispatch-recovery-holds-on-any-doubt.test.ts` | 4 | 0 | 0 |
| `a-suite-whose-tree-walk-lives-in-the-script-it-imports-is-attributed-by-that-walk.test.ts` | 3 | 0 | 0 |
| `a-sweep-fix-round-holds-a-run-lock-beside-its-worktree.test.ts` | 5 | 0 | 0 |
| `a-sweep-judged-fix-round-is-priced.test.ts` | 3 | 0 | 0 |
| `a-weakening-guard-reads-a-test-with-a-parameter-property.test.ts` | 3 | 0 | 0 |
| `an-implement-build-runs-the-reviewer-self-check-before-its-pr-opens.test.ts` | 3 | 0 | 0 |
| `an-instrument-scope-need-escalates-once-and-holds.test.ts` | 6 | 0 | 0 |
| `an-operator-recovers-a-stale-fix-dispatch-once.test.ts` | 11 | 0 | 0 |
| `an-ops-fix-rung-escalation-keeps-each-options-public-meaning.test.ts` | 3 | 0 | 0 |
| `an-ops-task-in-round-review-reads-no-core-task-source.test.ts` | 4 | 0 | 0 |
| `an-ops-task-refusal-amendment-reads-the-ops-record-at-main.test.ts` | 9 | 0 | 0 |
| `an-ops-task-refusal-hold-matches-the-daemons-revision.test.ts` | 2 | 0 | 0 |
| `an-unavailable-measurement-does-not-invent-growth.test.ts` | 1 | 0 | 0 |
| `an-unfiled-scope-question-is-asked-once-and-granted-by-its-owner.test.ts` | 13 | 0 | 0 |
| `another-fix-round-is-weighed-against-a-rebuild-in-worker-time.test.ts` | 27 | 0 | 0 |
| `compress-src-lib-main-health-rung-ts.test.ts` | 1 | 0 | 0 |
| `criterion-1-proof.test.ts` | 4 | 0 | 0 |
| `criterion-2-proof.test.ts` | 4 | 0 | 0 |
| `criterion-3-proof.test.ts` | 3 | 0 | 0 |
| `criterion-4-proof.test.ts` | 4 | 0 | 0 |
| `dirty-fix-owner-ignored-additions.test.ts` | 18 | 0 | 0 |
| `fix-arms-learn-by-kind-of-red-round-and-pr.test.ts` | 25 | 0 | 0 |
| `fix-lane-stood-down-rung-strike-branch-moved-by-a-non-rung-push.test.ts` | 9 | 0 | 0 |
| `fix-rounds-with-no-progress-on-one-criterion-get-a-different-remedy.test.ts` | 7 | 0 | 0 |
| `fix-routing-evidence-is-read-from-rotation-digests.test.ts` | 4 | 0 | 0 |
| `manual-fix-collects-independent-red-evidence.test.ts` | 8 | 0 | 0 |
| `pr-owner-clears-only-the-recovered-dispatch.test.ts` | 2 | 0 | 0 |
| `rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts` | 7 | 0 | 0 |
| `rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts` | 10 | 0 | 0 |
| `scope-declared-at-catalog-main.test.ts` | 1 | 0 | 0 |
| `scout-fix-round-reapply-refused.test.ts` | 4 | 0 | 0 |
| `the-fix-lane-learner-never-moves-a-round-down-the-codex-row.test.ts` | 7 | 0 | 0 |
| `the-fix-rung-clears-stale-ci-failures-once-ci-goes-green.test.ts` | 2 | 0 | 0 |
| `the-metadata-repair-derives-a-plan-filing-acceptance-block-from-its-shards.test.ts` | 3 | 0 | 0 |
| `unfiled-scope-supervision.test.ts` | 5 | 0 | 0 |
