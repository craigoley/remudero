# Duplicate-key shard bypass of lint-plan

Root cause identified: independently valid plan edits merged into duplicate YAML keys after their checks ran.

Investigation for W1-T9378, verified on 2026-10-26 against checkout
`550128607f3bd5c860e0dcaa25c06ac3e84b8605`. The task record declares this document
and asks for the root cause; it does not authorize a linter or merge-policy change. Its
rationale cites PR #8886 and the `every-shard-on-main-is-lintable` ratchet, without any
file:line citations. The ratchet still exists in this checkout. Before this change,
`docs/investigation.md` was absent both locally and from GitHub's main branch, so the
task's grep proof could not already pass.

## Historical evidence

The malformed shard was `plan/tasks.d/w1-t5431-selector-shadow-miss.yaml`.
GitHub's PR API reports both contributing PRs as merged, with the same base commit
`a92ce44653eb9201ba6a1003c03c6e09a18a61bd`:

| PR | Edit to W1-T5431 | Merge time on 2026-10-03 (UTC) | Merge commit |
| --- | --- | --- | --- |
| [#8872](https://github.com/craigoley/remudero/pull/8872) | Gardener adds `priority: 4` after `risk: low` | 09:13:36 | `48dc661681aa5b052101b90068621de775f6b1af` |
| [#8871](https://github.com/craigoley/remudero/pull/8871) | Judge changes `verify: human` to `auto`, adds `priority: 2.5` before `risk: low`, and adds a ruling | 09:14:04 | `231b7673bc3caf103e1118edf51eb9a03eaf0a3a` |

The additions occupy different textual positions. Git accepted their combination even
though both additions belong to the same YAML mapping. The
[stored shard at the second merge](https://github.com/craigoley/remudero/blob/231b7673bc3caf103e1118edf51eb9a03eaf0a3a/plan/tasks.d/w1-t5431-selector-shadow-miss.yaml)
contains `priority: 2.5` at line 7 and `priority: 4` at line 9.

Both PRs have successful CI runs associated with their checked heads:

| PR | Checked head | CI run | Observed steps in `commitlint` |
| --- | --- | --- | --- |
| #8871 | `ea03a18ddc440a4084167a09f72283d0a4762760` | [37111228576](https://github.com/craigoley/remudero/actions/runs/37111228576) | `rule-checks population` and `lint-plan` both success |
| #8872 | `d292a389f780b927eeece5cabaa8c789be83e23c` | [37111445927](https://github.com/craigoley/remudero/actions/runs/37111445927) | `rule-checks population` and `lint-plan` both success |

These are job/step API results, rather than an inference from a green aggregate.
The historical workflow runs the real lint as a step of `commitlint`; the separately
named `lint-plan` job is permanently skipped. That placeholder is not evidence that
the actual lint was skipped. See the
[workflow at the common base](https://github.com/craigoley/remudero/blob/a92ce44653eb9201ba6a1003c03c6e09a18a61bd/.github/workflows/ci.yml),
whose lint step invokes `npm run --silent lint-plan -- --base HEAD^1`.

[PR #8877](https://github.com/craigoley/remudero/pull/8877) reports the resulting
`PlanError: Map keys must be unique` and daemon crash loop. It removes the gardener's
priority and comment, preserving the judge's priority and ruling. GitHub records its
repair merge as `f267479ffc28a406e983753d55f993537f7e0df0` at 14:50:41 UTC.
The incident therefore predates its repair; the duplicate's absence today does not
disprove the original report.

[PR #8886](https://github.com/craigoley/remudero/pull/8886) is an analytics cash-accounting
change. Its diff does not introduce this shard defect. The task's citation is a
follow-up context link; the shard blobs, contributing PRs and repair above establish
the cause independently.

## Why the ratchet did not prevent the merge

The [historical parser](https://github.com/craigoley/remudero/blob/a92ce44653eb9201ba6a1003c03c6e09a18a61bd/src/lib/plan.ts)
already calls `parseYaml(text)` in `parseTasksFromYaml` and wraps parsing errors in
`PlanError`. The installed `yaml` parser rejects duplicate mapping keys by default.
Replaying the historical bad blob through both `yaml.parse` with no options and the
current repository parser raises `Map keys must be unique`. Removing either priority
line makes the YAML parse, a positive control for the duplicate-key diagnosis.

The [historical ratchet](https://github.com/craigoley/remudero/blob/a92ce44653eb9201ba6a1003c03c6e09a18a61bd/test/every-shard-on-main-is-lintable.test.ts)
calls `loadPlan` before calculating lint violations or consulting its debt baseline.
A duplicate key in the tree it examines would throw at that load. It is not excused
by the lint-debt baseline, and an unchanged shard is not omitted from this scan.
The current `lintPlanCommand` likewise loads the checkout's whole plan before
deriving the changed-task lint scope.

The failure was the validity of the combined landing tree after main advanced.
Each branch supplied only one priority key when checked. Successful checks of those
earlier trees did not establish that their later composition would parse. The actual
second merge blob proves the composition was invalid; the repair PR and current
merge-preflight comments identify the behind-branch landing race. This conclusion
does not require claiming that CI always checks only the branch head: even a PR's
synthetic merge ref is evidence for its then-current base, not for a later base.

Duplicate YAML keys within one mapping also differ from duplicate task IDs across
shards. The former fail during YAML parsing; `loadPlan` separately rejects colliding
task IDs while combining records. A new key detector alone would not fix this race:
it must examine the combined tree that is about to land.

## Current controls and reproduction

The checkout's existing tests pass for both clean plan data and the unhealthy arm:

- `test/no-plan-shard-carries-a-duplicate-key.test.ts` parses the current shard
  population with `uniqueKeys: true` and reports no malformed shards.
- `test/every-plan-shard-parses-with-unique-keys.test.ts` tests the current plan and
  fixtures containing duplicate priority, risk and files keys. Its scanner carries
  the failing path and parser diagnostic.
- `test/a-behind-plan-pr-merges-when-its-merged-plan-is-safe.test.ts` includes
  `the real reader merges the PR head into main with git and loads the merged plan`.
  It reproduces the competing-priority shape and observes a quarantined merged plan.
  Its decision test requires an unsafe overlapping plan PR to refresh rather than merge.

Run these existing suites in one invocation:

```sh
node --test --test-reporter=tap --import tsx --import ./test/setup/tmp-hygiene.ts \
  test/no-plan-shard-carries-a-duplicate-key.test.ts \
  test/every-plan-shard-parses-with-unique-keys.test.ts \
  test/a-behind-plan-pr-merges-when-its-merged-plan-is-safe.test.ts
```

The investigation run passed all 15 tests with zero failures. Current production
controls are `readPlanMergeSafetySteps` and `decidePlanPrMergeSafety` in
`src/lib/plan-pr-merge-safety.ts`, wired through `src/lib/arm-auto-merge.ts`.
They inspect the merged plan for behind plan PRs, and unsafe or unreadable results
refresh or escalate. The plan-touching arm path also avoids enabling auto-merge,
whose later execution could otherwise outlive the checked base. These are existing
controls, not changes made by this investigation; their tests do not constitute an
audit of every historical or live merge route.

Acceptance proof for this document:

```sh
grep -arn -- 'Root cause identified' docs/investigation.md
```

## Shifted shard budget measurement (W1-T15969)

slow-tier shard measurement: Clock Sweep run 49219909002, shard 6/10, has the longest observed sweep step: 29 min 07 s, against a 27-minute script budget; its manifest-based serial estimate is 26.5478 min (1,592,868 ms).

27 min budget result: FAIL. Shard 6/10 was still running when cancelled, approximately 29 min 03.3 s into its run loop, already more than 2 min 03 s over budget. Its eventual completion duration is unknown.

Measured on 2026-12-16 from the latest scheduled
[Clock Sweep run](https://github.com/craigoley/remudero/actions/runs/49219909002),
started 2026-12-14 at 05:30:28 UTC, attempt 1, source commit
`9533f3a2fb6b3e9229989c1b9fc606e9614ef844`.

### Population and measurement boundaries

The installed workflow that shifts shard clocks is `.github/workflows/clock-sweep.yml`:
ten name-sliced shards, each running suites serially at +400 days. Its list step reports
2,346 candidates. This is a mixed-tier sweep containing slow-tier files, rather than
the ordinary CI `test-slow-shard` matrix. Ordinary slow-tier CI has a 35-minute job
ceiling and a manifest planning target of 21 minutes (60% of that ceiling), not 27.
The comparison here uses the requested 27-minute Clock Sweep budget, defined by
`SWEEP_BUDGET_MS` in `scripts/clock-sweep.mjs:47`; its separate workflow backstop is
30 minutes (`.github/workflows/clock-sweep.yml:49-50`). These controls are unchanged.

The [jobs API](https://api.github.com/repos/craigoley/remudero/actions/runs/49219909002/jobs?per_page=100)
supplies every shard's step timestamps. The
[aggregate job log](https://github.com/craigoley/remudero/actions/runs/49219909002/job/151430988832)
supplies serialized `elapsedMs` values rounded to one decimal minute:

| Shard | Sweep step duration | Recorded script elapsed | Sweep step conclusion |
| --- | --- | --- | --- |
| 1/10 | 27:06 | 27.0 min | failure |
| 2/10 | 27:37 | 27.6 min | failure |
| 3/10 | 22:08 | 22.1 min | success |
| 4/10 | 17:57 | 17.9 min | success |
| 5/10 | 28:56 | 28.9 min | cancelled |
| 6/10 | 29:07 | absent; interrupted | cancelled |
| 7/10 | 23:02 | 23.0 min | success |
| 8/10 | 21:16 | 21.2 min | success |
| 9/10 | 28:39 | 28.6 min | failure |
| 10/10 | 27:15 | 27.2 min | failure |

This census covers all ten shards, including the missing JSON result, rather than
selecting only successful jobs. Shard 6 is the longest observed step; cancellation
prevents ranking eventual completion times. Its
[log](https://github.com/craigoley/remudero/actions/runs/49219909002/job/151418916745)
places `order: newest-touched first` at 05:31:40.2948718 UTC and cancellation at
06:00:43.6155856 UTC: 1,743.321 seconds apart. The loop starts immediately after
that log line. The last finished suite was 211/235 at 05:58:40.5366554 UTC; the
aggregate explicitly reports missing shard 6. This is an interrupted lower bound,
not a complete passing run. The API step interval, 05:31:36–06:00:43, includes
startup and candidate ordering, so it is reported separately from the loop bound.

### Manifest estimate and comparison

Use the [manifest at the run's source commit](https://github.com/craigoley/remudero/blob/9533f3a2fb6b3e9229989c1b9fc606e9614ef844/scripts/test-tier-manifest.json),
not today's manifest. Read the 235 suite IDs from shard 6's `--list` log, map each
to `test/<suite>.test.ts`, and sum recorded positive milliseconds. Exact paths cover
233 files and total 1,589,868 ms. No unique-basename match supplies either missing row:
`a-pr-held-only-by-a-superseded-failed-run-gets-a-branch-refresh` and
`ledger/a-truncated-ledger-archive-read-names-its-lost-rows`. Use the manifest's
1,500 ms positive-duration median for each, following `weightedDurationMs`, giving
1,592,868 ms, or 26 min 32.868 s. Of the recorded files, 41 meet the manifest's
5,000 ms slow threshold and contribute 1,306,900 ms. The clock-drift suite alone
contributes 360,000 ms, confirming slow-tier coverage in this shard.

The estimate leaves only 27.132 seconds below 1,620,000 ms. Observed execution
instead exceeds that budget by at least 123.3 seconds and the estimate by at least
150.4 seconds (about 9.4%). This sum estimates one serial pass from recorded durations;
it does not predict shifted failures, fuse-bisection reruns, or runner contention.
Clock Sweep does not consume the manifest to allocate shards or enforce its budget.
Its loop checks the budget between suites, and drift diagnosis runs afterward, so
the 27-minute constant is not a hard process deadline.

As an independent recorded-duration control, shard 5's JSON reached the aggregate:
28.9 minutes, the largest serialized duration, already 1.9 minutes over budget.
Its log reports 153/235 suites run and 82 unreached. Thus excluding cancelled shard
6 would still yield FAIL; neither measurement establishes full shard completion.
The aggregate's separate drift failures do not change this timing verdict.

Acceptance proofs:

```sh
grep -arn -- 'slow-tier shard measurement' docs/investigation.md
grep -arn -- '27 min budget result' docs/investigation.md
```


## Light sweep open-PR read delays (W1-T19648, 2026-12-28)

OPEN_PR_VIEWS_MEASUREMENT: OBSERVED from the supplied seven-day extraction, not a fresh host-ledger scan. Window: 2026-12-21T09:13:21.630Z inclusive to 2026-12-28T09:13:21.630Z exclusive. All 9,515 rows parsed: 5,275 `sweep_light.pre_review_timing` and 4,240 `sweep_light.views_fallback`. Latest row is 2026-12-28T09:11:38.234Z. The extraction summary attests one live source, zero plain sources, 256 gzip sources and no unread archives; archive completeness was not independently re-extracted. Positive controls are both nonempty step populations and their agreement with the summary.

For `phase_ms.open_pr_views`, nearest-rank median is **28.357 s**, p90 **65.884 s**, maximum **771.666 s** (5,275 observations); 1,644 phases exceed 60 s. Percentiles sort milliseconds and select rank ceil(p × n), without imputing missing stages as zero. These are logged completed timing rows, not every attempted read. `views_source` populations are own_read 1,731, fallback 1,457, last_good 1,783 and tick_read 304.

Available stage timings (seconds; each stage has its own observed population):

| Stage | n | Median | p90 |
|---|---:|---:|---:|
| base_tip | 2013 | 1.264 | 3.829 |
| ci_failures | 1682 | 2.677 | 26.714 |
| codeql_alerts | 1780 | 0.024 | 0.113 |
| dependency_identities | 2005 | 0.000 | 0.001 |
| ledger_read | 2013 | 0.124 | 0.321 |
| merge_conflicts | 1971 | 0.000 | 0.002 |
| merge_states | 1972 | 8.467 | 19.777 |
| open_pr_list | 2019 | 17.996 | 40.936 |
| plan_filing_files | 2005 | 0.510 | 5.825 |
| plan_read | 2012 | 0.052 | 0.150 |
| required_contexts | 2012 | 0.966 | 3.240 |
| review_metadata_recovery | 1651 | 0.004 | 0.009 |
| review_queue_holds | 1780 | 0.007 | 5.616 |
| review_reuse | 1838 | 2.299 | 8.391 |
| review_status_history | 1651 | 1.923 | 6.386 |
| scanner_blockers | 1787 | 6.705 | 17.445 |
| supersession | 1854 | 0.000 | 0.001 |
| views | 1651 | 0.414 | 1.060 |
| workflow_runs | 1855 | 14.981 | 55.690 |

Fallback reasons: slow_read **4,237**, read_failed **3**; rate_limited, no_snapshot and snapshot_too_old each have zero events in this supplied step corpus. These zeros describe recorded reasons only. The three read_failed errors name `UND_ERR_SOCKET other side closed` on the open-pulls request. Fallback events and timing rows are separate populations without an exact per-pass join; 4,237 is not a count of unique transport timeouts.

The union of supplied row fields contains no pacer gap, per-stage paced-call counts, prefetch-use counters or transport timeout outcomes. Those measurements are **unobserved**, not zero. Gap arithmetic is **unverified**. At source HEAD `8d341128ba1e88553336d050a2849a855a4877ff` (0 commits behind local origin/main), the slow staged pass at 2026-12-22T02:12:44.192Z, tick `861a8a86-1423-4350-827f-7b436a03a609`, has own_read phase 742.774 s, open_pr_list 107.114 s, workflow_runs 361.357 s, merge_states 65.483 s and ci_failures 60.400 s (OBSERVED). For each stage the requested comparison is N_stage × gap versus that duration; both operands on the pacing side are missing, so no numeric pacing share can be established. Even a known fixed gap would give a scheduling approximation rather than an additive stage cost: first slots, overlapping requests, retries and other users of the pacer matter (INFERRED). The maximum phase has no stage timings.

Stage totals need not equal phase time: `src/cli/commands/sweep.ts` readViews includes `withoutMergedPrs`; stage timings come from view building and can belong to an older or continuing read when fallback is selected. Durations alone cannot separate network, queue, event-loop delay or merged-PR filtering.

PREFETCH_AND_TIMEOUT: Source inspection of `rollupPrefetchRead` in `src/lib/tick-read-worker.ts` shows two first-page prefetches per eligible own-repository head with a nonempty SHA: check-runs and combined status. Gate-kept answers create resolved entries without pacing; otherwise each starts through `paceGhEntryAsync`. The list walk (`fetchOpenPrsRestSteps` in `src/lib/open-prs-rest.ts`) uses the same own-head filter and consumes map entries on demand. A check-run read or pagination failure can skip that head's combined-status read because `openPrWithRollupSteps` catches the rollup error; its already-started status prefetch is then unused. Duplicate heads can overwrite map entries and later require reads again. Thus two reads per eligible row are scheduled in the ungated ordinary case, not two guaranteed consumed reads. Additional check-run pages are demand reads.

The historical number of prefetched check-run/status reads whose heads the walk did not consume is **unobserved**: these rows contain neither list heads nor consumed keys nor prefetch outcomes. Source formulas cannot supply a historical count. In `createGhCallPacer.waitAsync` (`src/lib/github-transport.ts`), lastCallAt reserves the future slot before sleeping. An unused prefetch that entered that wait retains its queued slot; map deletion or abandonment does not cancel or refund it. It may delay later stage calls even if its result is never consumed (INFERRED); wasted slots and their time cost are unobserved. Gate-kept reads do not spend these slots.

There are two distinct uses of 60 s. `DEFAULT_GH_CALL_TIMEOUT_MS` in `github-transport.ts` defaults an individual transport operation's budget. The real asynchronous child executor uses loop-available time, with SIGTERM then a 5 s SIGKILL grace; synchronous calls use their configured child timeout. HTTP reads receive timeoutMs and broker/cadence/admission paths may add waiting before execution, so this is not a universal 60 s end-to-end phase bound. `LIGHT_PASS_VIEWS_DEADLINE_MS` in `light-pass-open-pr-list.ts` reuses the constant for a plain setTimeout race against the whole views promise. When it wins and a snapshot no older than 15 minutes exists, the caller returns slow_read fallback. Without a usable snapshot it continues awaiting the read. Timer delivery may itself be delayed.

The fallback deadline does not abort the underlying read. The own-read inFlight slot clears only when its promise resolves or rejects; subsequent passes share that promise while it runs, and successful completion refreshes lastGood. A served tick read follows its separate producer. A transport timeout that eventually rejects an entire own read clears that slot on settlement; a per-PR error caught by rollup hydration can instead let the overall read continue. Therefore a fallback-timed-out own read continues holding the slot, whereas a settled failed read does not. The ledger establishes recorded slow_read fallback choices, not that individual calls reached a transport deadline; timeout-ended call counts, continued-slot durations and causal linkage are unobserved.

TEST_GAP_AND_RECOMMENDATION: `test/sweep/the-open-pr-views-phase-finishes-in-under-a-minute.test.ts`, W1-T12530 criterion 4, explicitly constructs `createGhCallPacer({ minGapMs: 5 })` on a fake 25-PR board with 200 ms read delays. It asserts more than four overlapping reads and that per-PR reads wait on the pacer. It establishes concurrency and pacing participation under a **5 ms** test gap, not a production under-one-minute guarantee or savings at the production gap. Production pacing reads its normal gap dynamically and may widen on rate pressure; this extraction records none of those values.

Recommend one bounded observation change for one seven-day window: record per-stage effective gap and paced-call/wait totals, prefetch started/consumed/unused totals, and transport timeout outcomes under a read identifier joining fallback and timing rows. Preserve pacing and timeout policy. Expected direct phase-time reduction is **none**: this is measurement, with overhead not yet measured. It would make a later unused-prefetch or pacing proposal quantifiable; no seconds-saved claim or timeout/pacer reduction is supported by this window.
