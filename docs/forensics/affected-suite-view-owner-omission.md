# Find why the affected-suite selector omitted the view-owner shadow comparison suite

**OBSERVED.** PR #21260's floor selected the view-owner suite. The narrow and impact shadows omitted it.

## Changed files and arm selection

**OBSERVED.** PR #21260's head was `ac71afd292bbe86bd976946f18726870a7753e41` and its merge base was `c416a6c41e07bf3c9176d7b106180c2ee77bc94a`. The three-dot comparison and PR file list agree. [PR #21260](https://github.com/craigoley/remudero/pull/21260) · [Merge-base comparison](https://github.com/craigoley/remudero/compare/c416a6c41e07bf3c9176d7b106180c2ee77bc94a...ac71afd292bbe86bd976946f18726870a7753e41)

| Evidence | Status | Changed file |
| --- | --- | --- |
| OBSERVED | Modified | `src/lib/scout-gardener.ts` |
| OBSERVED | Added | `test/scout-scout-garden-filing-failed.test.ts` |

**NOT OBSERVED.** The worktree for `work-fix-dispatch-W1-T9267-1795920454904-4840` was absent on this host, and the host ledger was outside this worker's read authority. GitHub returned no workflow runs under that exact branch name, and the branch ref was unavailable. The branch-filtered workflow query returned CI for the original PR branch as a positive control. The link between the named fix-lane run and the hosted shadow row is unverified. [PR branch CI](https://github.com/craigoley/remudero/actions/runs/46215416916)

**OBSERVED.** The first attempt of hosted CI run `46215416916`, coverage shard 9/16, ran with `COVERAGE-SELECTION: all`. It tested merge commit `ec99e0a4233b93d430e60d64d71110cf7d1b2e6d`, with the PR head merged onto `5de568d277b9d61018b586f91feeb477767ab52a`. At `02:37:45Z` on November 29, 2026, its `AFFECTED-SUITES-SHADOW` row recorded `retry=recovered` for `test/shadow-comparisons-follow-the-view-owner.test.ts` and gave the three verdicts below. The second hosted attempt passed the suite and had an empty shadow failure list. The shadow reports membership only for suites named in its failure input. [First attempt, shard 9](https://github.com/craigoley/remudero/actions/runs/46215416916/job/141198364302) · [Second attempt, shard 9](https://github.com/craigoley/remudero/actions/runs/46215416916/job/141210238518) · [Historical shadow reporter](https://github.com/craigoley/remudero/blob/ac71afd292bbe86bd976946f18726870a7753e41/scripts/select-affected-suites.mjs)

| Arm | Hosted first attempt (OBSERVED) | Local replay of PR head and hosted merge tree (OBSERVED) |
| --- | --- | --- |
| Floor | `selected` | Selected on both trees. The reason was `reaches src/lib/scout-gardener.ts`. |
| Narrow | `missed` | Omitted on both trees. `changedSymbols` found `scoutGardenSpec`, and the symbol and caller lookup selected 23 paths on each tree, excluding the view-owner suite. |
| Impact | `missed` | The mapped result was **NOT OBSERVED** locally. With no impact input, the arm was absent. An explicit missing-map input fell back to narrow and omitted the suite on both trees. |

**OBSERVED.** The replay called `selectAffectedSuites` from `src/lib/affected-suites.ts` at checkout revision `30e65fd4f2388be989decd525d9bd2263ef5aef5` with the two changed paths. It used 6,673 tracked code files from the PR head and 6,677 from the hosted merge tree. Applying the two PR blobs to the logged base reproduced GitHub's merge tree hash `944af51f93e51351e4ce164987a5e4bb0b149481`. The replay used each tree's package aliases and reconstructed zero-context diff. It called `changedSymbols` and `callerReachableSuites`, with the latter's whole-word source and test searches supplied from those tracked blobs. Path readers came from the checkout's `readAffectedListings` and excluded the target. The changed scout test selected itself in both the floor and narrow. Changing `src/lib/read-model-worker.ts` as a control selected the view-owner suite in the floor. [Selector used for replay](https://github.com/craigoley/remudero/blob/30e65fd4f2388be989decd525d9bd2263ef5aef5/src/lib/affected-suites.ts)

**NOT OBSERVED.** The replay did not recover the historical path-reader listing or any recent-failure input for the named host run. The hosted workflow invocation supplied no recent-failure file. The hosted job fetched the impact map from nightly run `46109777825` and reported a distance of 47 commits. GitHub's artifact listing for that nightly run returned no artifacts during this investigation. Without the map contents, the replay could not inspect the specific coverage entries behind the impact result. [Historical coverage workflow](https://github.com/craigoley/remudero/blob/ac71afd292bbe86bd976946f18726870a7753e41/.github/workflows/ci.yml#L2370-L2379) · [Nightly run](https://github.com/craigoley/remudero/actions/runs/46109777825)

**OBSERVED.** The suite imports `src/lib/read-model-worker.ts`, `src/lib/view-shadow.ts`, `src/lib/view-shadow-store.ts` and `src/lib/worker-heaps.ts`. Both changed paths differ from those imports. On both replay trees, a static import chain runs from the suite through `read-model-worker.ts` → `now-view.ts` → `status-board.ts` → `daemon.ts` → `garden-registry.ts` → `scout-gardener.ts`. The floor follows that chain in reverse from the changed module. The suite had no named-path edge to either changed file and no dependency path to the changed scout test. [View-owner suite imports](https://github.com/craigoley/remudero/blob/ac71afd292bbe86bd976946f18726870a7753e41/test/shadow-comparisons-follow-the-view-owner.test.ts#L7-L11)

**OBSERVED.** In the other direction, both changed files reach `worker-heaps.ts` in the combined import and named-path graph. The scout module reaches it through `plan-gardener.ts`, `ops-catalog-source.ts`, `daemon-memory-policy.ts` and `daemon-memory-telemetry.ts`. The scout test reaches it through `gardener.ts`, `escalate.ts`, `worker.ts`, `host-memory-shadow.ts` and `daemon-memory-telemetry.ts`. The graph found no forward path from either changed file to the other three direct dependencies. Sharing a dependency does not make one suite an importer of the other.

## Verdict

**INFERRED.** `narrow-only-by-design`. The floor kept the suite through the transitive module import. The narrow shadow replaced that broad reach with changed-symbol and caller reach, and the suite had no matching symbol or changed path. The impact omission is directly recorded in the hosted shadow. The full shard separately logged a SQLite `database is locked` error while connecting to the shadow store, followed by the expected-receipt assertion failure and a successful isolated retry. That evidence describes the test failure, while the selector row describes which arms would have included the failing suite. [Failing coverage shard](https://github.com/craigoley/remudero/actions/runs/46215416916/job/141198364302)

## Recommendation

**INFERRED.** No selector change. The floor preserved the import-graph dependency, and the narrow and impact omissions were captured by the full shard's shadow comparison. Adding a selector edge for this scout change would require evidence that the view-owner suite calls the changed scout code or otherwise depends on the change at runtime.
