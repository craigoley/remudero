# Census the scout's trailing-window failure rows and task-citation coverage through the authorized ledger reader

The daemon's authorized ledger export yielded **19,053 scout-eligible rows across 120 steps**.
Of those steps, 59 had rows in both halves and 32 met the scout's recurrence rule.
Those 32 accounted for 14,238 rows. `github.wake.unavailable` alone rose from 61 to
10,425. The checked-out core plan had no eligible task citation for any step in the census.

## Reader and window

| Interval | UTC start, inclusive | UTC end, exclusive |
| --- | --- | --- |
| Full window | `2026-12-09T14:18:55.935Z` | `2026-12-16T14:18:55.935Z` |
| older-half | `2026-12-09T14:18:55.935Z` | `2026-12-13T02:18:55.935Z` |
| newer-half | `2026-12-13T02:18:55.935Z` | `2026-12-16T14:18:55.935Z` |

The daemon staged the selected rows from the live ledger and rotations using
`stageLedgerEvidence` and `openLedgerUnion`. Its manifest reports one live file, zero plain
rotations, 202 gzip rotations and an empty unread-archive list. The newest selected row was
`2026-12-16T14:16:23.373Z`. On that evidence the staged union was complete for the selected window.
[Daemon export](../../src/lib/ledger-evidence.ts) · [Union reader](../../src/lib/ledger-union.ts)

The worker could read the staged export. A direct host read was unavailable under the
worker's filesystem policy, which excludes `/home/node/Remudero/state` and therefore
`ledger.ndjson`, `ledger.*.ndjson` and `ledger.*.ndjson.gz` there. The manifest is the
source of the archive coverage claim.

I replayed the staged rows as a temporary `ledger.ndjson` through the installed
scout reader with the scout's raw-line selector and seven-day lower bound.
The filed `refuseIncomplete(` grep refers to the reader's `refuseIncomplete: true` option.
The replay returned `ok: true`, with no unread paths or torn rows. All 19,105
distinct rows matched `FAILURE_ROW`, fell inside the export window and agreed
with the manifest's per-step counts. [Scout reader and filters](../../src/lib/scout-gardener.ts)

```ts
readLedgerUnionRecordsSync(stateDir, { sinceTs, pattern: FAILURE_ROW, refuseIncomplete: true })
```

I applied `isFailureShapedStep`, excluded rows stamped `gardener_origin.name === "scout"`,
and split at the midpoint before applying recurrence. The only exclusions were 52
`inbox.draft_escalated` recovery rows. Running `scoutSymptoms` itself returned the same
32 recurrent steps and the same splits. The census also shows one-sided and declining steps,
plus measured zeros for the two explicitly selected draft-error steps.

## Filed-count comparison

The **positive control** is `plan_pr.preflight_refused`. Its queued scout
filing W1-T9263 recorded 1,273 rows in its own trailing window. The December
live-union export has 212 rows, **1,061 fewer**. Each pair below is older half / newer half.
The change compares two trailing windows. The original filing dates predate this export.
The other queued scout records with a published filed count for a measured step give these comparisons.

| Step | Filed split | December split | Change in total | Public filing |
| --- | ---: | ---: | ---: | --- |
| `plan_pr.preflight_refused` | 352 / 921 | 182 / 30 | −1061 | [W1-T9263](https://github.com/craigoley/remudero/blob/f7a12719bbe07ef5f874cc79a05710f1d9451239/plan/tasks.d/W1-T9263-scout-plan-pr-preflight-refused.yaml) |
| `verify_human.release_escalated` | 10 / 13 | 62 / 70 | +109 | [W1-T9268](https://github.com/craigoley/remudero/blob/f7a12719bbe07ef5f874cc79a05710f1d9451239/plan/tasks.d/W1-T9268-scout-verify-human-release-escalated.yaml) |
| `main.health.escalated` | 3 / 28 | 0 / 10 | −21 | [W1-T9939](https://github.com/craigoley/remudero/blob/1697ab4947d3d59de8b7bbf92a401ae14f373cc8/plan/tasks.d/W1-T9939-scout-main-health-escalated.yaml) |
| `board_review.check_failed` | 1 / 10 | 5 / 4 | −2 | [W1-T9941](https://github.com/craigoley/remudero/blob/1697ab4947d3d59de8b7bbf92a401ae14f373cc8/plan/tasks.d/W1-T9941-scout-board-review-check-failed.yaml) |
| `sweep.fix.dispatch_failed` | 1 / 2 | 6 / 20 | +23 | [W1-T9946](https://github.com/craigoley/remudero/blob/1697ab4947d3d59de8b7bbf92a401ae14f373cc8/plan/tasks.d/W1-T9946-scout-sweep-fix-dispatch-failed.yaml) |
| `read_model.consistency_failed` | 1 / 11 | 0 / 1 | −11 | [W1-T10143](https://github.com/craigoley/remudero/blob/1697ab4947d3d59de8b7bbf92a401ae14f373cc8/plan/tasks.d/W1-T10143-scout-read-model-consistency-failed.yaml) |
| `automerge.direct_merge_preflight_refused` | 3 / 15 | 9 / 1 | −8 | [W1-T13113](https://github.com/craigoley/remudero/blob/86cdfd8ae6abf0312122083de9abe4a37b930262/plan/tasks.d/W1-T13113-scout-automerge-direct-merge-preflight-refused.yaml) |

`gardener_overseer.escalated`, the step behind the original follow-up, went from
7 / 15 (22) in W1-T12435's filing window to 3 / 2 (5) here, a difference of −17.
[Original window reconstruction](../forensics/gardener-overseer-escalations.md)

## Task citations and step counts

Coverage below is scoped to the core checkout at `7363141eb35aac9a05ef780781055c77f5f175f9`,
the plan population read by `scoutGardenSpec`'s default `planInventory` call.
A fixed-string grep of the measured step names over `plan/tasks.yaml` and
`plan/tasks.d/` found 312 candidate files, including the monolith. I parsed all 5,621
task records and applied `backlogCitedSteps` to titles and rationales, including the
scout's explicit `scout:<step>` origin check. A separate positive control on
W1-T2264 recovered `dispatch.circuit_broken` and `dispatch.lifetime_capped` from its rationale.
[Citation matcher](../../src/lib/backlog-gardener.ts) · [W1-T2264](../../plan/tasks.d/W1-T2264-the-latch-block-can-only-see-latches-that-are-files.yaml)

For the merged column I joined the core plan against GitHub's merge timestamps,
taking task IDs from exact `Remudero-Task:` lines or `run-<taskId>-*` head branches.
The API listed 571 PRs merged to `main` in the window, yielding 423 distinct task IDs.
An independent GitHub merge search returned the same 571 PR numbers. None of the
423 IDs joined to a core record that cited a measured step. The queued column uses
unretired records declared queued in the core plan. The host merge-credit store
is outside the worker's read scope. The filed-count comparison uses published records
since moved to the ops catalog, outside the core plan citation columns.

**Recurrent** means the older-half count is positive and the newer-half count is at least
as high. Each citation column reports whether the step is cited by a task in that core population.

| Step | older-half | newer-half | Recurrent | Cited by queued task | Cited by in-window merged task |
| --- | ---: | ---: | :---: | :---: | :---: |
| `acceptance.fallback.diff_anchor_unavailable` | 0 | 1 | No | No | No |
| `approve.id_reservation_failed` | 0 | 1 | No | No | No |
| `author_preflight.failed` | 0 | 2 | No | No | No |
| `author_preflight.refused` | 0 | 3 | No | No | No |
| `auto_triage.repair_priority_unavailable` | 141 | 193 | Yes | No | No |
| `auto_triage.repair_snapshot_unavailable` | 4 | 3 | No | No | No |
| `automerge.arm_failed` | 47 | 15 | No | No | No |
| `automerge.direct_merge_preflight_refused` | 9 | 1 | No | No | No |
| `automerge.direct_merge_update_failed` | 42 | 5 | No | No | No |
| `automerge.shared_commits_refused` | 0 | 1 | No | No | No |
| `backlog.garden_filing_failed` | 4 | 0 | No | No | No |
| `backlog.gardener_failed` | 0 | 1 | No | No | No |
| `board_gateway.fetch_failed` | 11 | 1 | No | No | No |
| `board_gateway.issue_fetch_failed` | 6 | 0 | No | No | No |
| `board_review.check_failed` | 5 | 4 | No | No | No |
| `board_snapshot.observation_refused` | 104 | 181 | Yes | No | No |
| `census_push.refused` | 5 | 0 | No | No | No |
| `changed_files_cache.fetch_failed` | 1 | 0 | No | No | No |
| `ci-friction.garden_filing_escalated` | 1 | 0 | No | No | No |
| `ci-friction.garden_filing_failed` | 10 | 4 | No | No | No |
| `ci-friction.garden_landing_preflight_refused` | 7 | 0 | No | No | No |
| `ci-friction.remedy_escalated` | 0 | 10 | No | No | No |
| `ci_judge.failed` | 1 | 0 | No | No | No |
| `ci_learning_cadence.run_failed` | 0 | 10 | No | No | No |
| `config.gardener_failed` | 0 | 3 | No | No | No |
| `config.landing_refused` | 63 | 52 | No | No | No |
| `coverage_improvement.refused` | 7 | 5 | No | No | No |
| `daemon.escalation.failed` | 9 | 5 | No | No | No |
| `daemon.heap_profile_failed` | 0 | 2 | No | No | No |
| `daemon.lane_failed` | 0 | 2 | No | No | No |
| `daemon.retro_trigger.run_failed` | 2 | 0 | No | No | No |
| `daemon.sweep.failed` | 2 | 9 | Yes | No | No |
| `dep-review.hold_escalated` | 2 | 0 | No | No | No |
| `dep-review.retitle_refused` | 0 | 1 | No | No | No |
| `deploy.restart_refused` | 4 | 0 | No | No | No |
| `deploy.serve_policy_failed` | 0 | 2 | No | No | No |
| `dispatch.claim_renew_failed` | 1 | 0 | No | No | No |
| `dispatch.cost_of_delay.ops_filing_refused` | 37 | 45 | Yes | No | No |
| `dispatch.host_headroom.escalated` | 2 | 1 | No | No | No |
| `dispatch.no_start.escalated` | 8 | 1 | No | No | No |
| `dispatch.refused_already_merged` | 0 | 8 | No | No | No |
| `dispatch.run_branch_read_failed` | 1 | 28 | Yes | No | No |
| `dispatch.starvation.escalated` | 24 | 3 | No | No | No |
| `engine.build_failed` | 0 | 1 | No | No | No |
| `evidence_coverage.filing_failed` | 0 | 5 | No | No | No |
| `feedback.landing_review.failed` | 7 | 16 | Yes | No | No |
| `fix-lane.garden_filing_failed` | 6 | 3 | No | No | No |
| `fix-lane.gardener_failed` | 1 | 1 | Yes | No | No |
| `fix.commit_refused` | 16 | 13 | No | No | No |
| `fix.economy_escalated` | 0 | 6 | No | No | No |
| `fix.push_failed` | 2 | 7 | Yes | No | No |
| `fix.round_reapply_refused` | 0 | 1 | No | No | No |
| `fleet_lane.sameness_unavailable` | 2 | 0 | No | No | No |
| `flow-remedy.garden_landing_preflight_refused` | 1 | 0 | No | No | No |
| `flow-remedy.gardener_failed` | 0 | 1 | No | No | No |
| `followup.file_refused` | 465 | 49 | No | No | No |
| `gardener_overseer.churn_escalated` | 0 | 1 | No | No | No |
| `gardener_overseer.escalated` | 3 | 2 | No | No | No |
| `gate.garden_filing_failed` | 5 | 1 | No | No | No |
| `gate.gardener_failed` | 4 | 0 | No | No | No |
| `gate.repair_evidence_unavailable` | 707 | 1581 | Yes | No | No |
| `github.delivery.read_failed` | 7 | 5 | No | No | No |
| `github.wake.check_run_callback_failed` | 0 | 5 | No | No | No |
| `github.wake.unavailable` | 61 | 10425 | Yes | No | No |
| `github_app.token_refresh_failed` | 1 | 0 | No | No | No |
| `host_resource.escalated` | 0 | 2 | No | No | No |
| `hot-file.garden_filing_failed` | 0 | 1 | No | No | No |
| `implement.harness_commit_refused` | 12 | 12 | Yes | No | No |
| `improvement_effects.repository_unavailable` | 128 | 104 | No | No | No |
| `inbox.draft_error` | 0 | 0 | No | No | No |
| `inbox.draft_escalation_error` | 0 | 0 | No | No | No |
| `inbox.recommendation_failed` | 9 | 36 | Yes | No | No |
| `inbox.recommendation_refused` | 3 | 11 | Yes | No | No |
| `issue_revalidation.failed` | 1 | 1 | Yes | No | No |
| `ledger_compaction.run_failed` | 7 | 9 | Yes | No | No |
| `main.health.escalated` | 0 | 10 | No | No | No |
| `main.repair.fix_refused` | 0 | 1 | No | No | No |
| `measurement_cadence.run_failed` | 1 | 1 | Yes | No | No |
| `plan_pr.preflight_refused` | 182 | 30 | No | No | No |
| `pr.identity_trailer.refused` | 2 | 0 | No | No | No |
| `pr.open_refused` | 13 | 2 | No | No | No |
| `pr.open_refused.escalated` | 10 | 0 | No | No | No |
| `primary_shadow.alert_failed` | 10 | 14 | Yes | No | No |
| `ratify.approve_refused` | 14 | 0 | No | No | No |
| `read_model.consistency_failed` | 0 | 1 | No | No | No |
| `read_plane.open_failed` | 1 | 0 | No | No | No |
| `redesign.gardener_failed` | 8 | 2 | No | No | No |
| `retro.preflight_failed` | 4 | 2 | No | No | No |
| `review.cannot_evaluate_escalated` | 1 | 3 | Yes | No | No |
| `review.hosted_ci.unavailable` | 1 | 2 | Yes | No | No |
| `review.post_refused` | 22 | 41 | Yes | No | No |
| `review.record_write_failed` | 1 | 2 | Yes | No | No |
| `review.refused_after_finished_review` | 3 | 10 | Yes | No | No |
| `review_reasons.mirror_failed` | 1 | 6 | Yes | No | No |
| `reviewer.health_unavailable` | 0 | 2 | No | No | No |
| `risk_judge.escalated` | 0 | 2 | No | No | No |
| `selector-shadow.cache_failed` | 3 | 0 | No | No | No |
| `selector-shadow.gardener_failed` | 0 | 5 | No | No | No |
| `self_sync.refused` | 2 | 0 | No | No | No |
| `serve.cold_start_failed` | 0 | 514 | No | No | No |
| `serve.instance_unavailable` | 0 | 3 | No | No | No |
| `shadow.review.hosted_ci.unavailable` | 0 | 14 | No | No | No |
| `shadow.review.semantic_setup_refused` | 7 | 9 | Yes | No | No |
| `skill_eval.refused` | 0 | 1 | No | No | No |
| `sre_lane.template_refused` | 68 | 104 | Yes | No | No |
| `sweep.action_failed` | 4 | 6 | Yes | No | No |
| `sweep.escalation_auto_resolve.failed` | 46 | 0 | No | No | No |
| `sweep.escalation_reconcile.list_failed` | 1 | 5 | Yes | No | No |
| `sweep.fix.admission_release_failed` | 3 | 17 | Yes | No | No |
| `sweep.fix.child_refused` | 3 | 17 | Yes | No | No |
| `sweep.fix.dispatch_failed` | 6 | 20 | Yes | No | No |
| `sweep.owned_conflict.ownership_escalated` | 0 | 2 | No | No | No |
| `sweep.plan_round.refused` | 0 | 2 | No | No | No |
| `sweep.post_review.failed` | 0 | 1 | No | No | No |
| `sweep.repeat_escalated` | 13 | 54 | Yes | No | No |
| `sweep.risk_judge_unavailable` | 0 | 3 | No | No | No |
| `tick_read.stale_refused` | 246 | 212 | No | No | No |
| `triage.relint_plan_lint_unavailable` | 4 | 0 | No | No | No |
| `triage.relint_refused` | 3 | 0 | No | No | No |
| `usage.probe_failed` | 1234 | 833 | No | No | No |
| `verify_human.release_escalated` | 62 | 70 | Yes | No | No |
| `worktree.typecheck_entry_failed` | 80 | 61 | No | No | No |
| **Total** | **4,067** | **14,986** | **32 steps** | **0 steps** | **0 steps** |
