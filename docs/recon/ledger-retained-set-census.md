# Ledger retained-set census: step reads the falsifier cannot see

A read-only census (W1-T18819) taken at `bda6cd5430`. No source or test file changed.

## Scope and method

- **Falsifier.** `test/ledger-rotation.test.ts` scans the files in its `consumerFiles` list. The list holds **12** files at this head, although the task text says thirteen.
- **Literal scan.** Every tracked `src/**/*.ts` outside that list, with the test's own `equalityRead` and `switchOnStep` patterns and its `typeof` guard filter.
- **Retention.** A step is *retained* when it is in `DECISION_RELEVANT_LEDGER_STEPS` or `RENDER_RELEVANT_LEDGER_STEPS`. Everything else is *residue*. `rotateLedger` keeps a few residue rows by other rules: the `deploy.` prefix for 15 minutes, the newest row of `daemon.memory`, `daemon.memory_policy` and `dispatch.ops_catalog_held` per surviving boot run, and the child-admission form of `sweep.fix.claim_yielded`.
- **Read source.** *live* means the reader sees only the live ledger, so rotation removes the row from it. *union* means it also reads the archives. *mixed* means different callers differ. *not traced* means the census did not follow the rows back to a producer; treat these as unproven, not safe.
- **Deciding** means the read changes an action, gate, bound, dedup, clock or score. **Display-only** means it feeds a render or report.

| Measure | Count |
|---|---|
| Files with a literal step read, outside the list | 211 |
| Literal step reads in them | 1237 |
| Residue reads | 421 |
| Residue matches (distinct strings) | 185 |
| of which deciding | 153 |
| of which display-only | 24 |
| of which not a ledger read | 8 |
| Deciding, live-only | 23 |
| Deciding, mixed | 10 |
| Deciding, union | 99 |
| Deciding, source not traced | 21 |

**Limits.** The classification and read source rest on reading each reader's lines and grepping its callers, not on a full data-flow trace. Union readers that pass a `since` window or a rotation cap were not checked for whether that window covers what they need. No live ledger was read, so this census says nothing about how often a row has actually been lost. The literal patterns do not see a destructured `step === "x"`, a `.has(row.step)` or a raw `"step":"x"` match.

## Highest risk: deciding and live-only

| Step | Reader | Consequence of rotating the row away |
|---|---|---|
| `alert-lane.dispatched` | `lib/alert-lane.ts:279` | The same alert is dispatched to a second fix run. |
| `automerge.direct_merge_preflight_refused` | `lib/arm-auto-merge.ts:1699` `lib/flow-gardener.ts:890,895` | The refusal is recorded and said again for the same head. |
| `automerge.plan_pr_held` | `lib/arm-auto-merge.ts:2915,2948` | The sweep no longer sees the PR as held, and the unknown-mergeability clock restarts at zero so the operator escalation is deferred. |
| `automerge.plan_pr_mergeability_unknown_escalated` | `lib/arm-auto-merge.ts:2957` | The same head is escalated to the operator again. |
| `daemon.lane_failed` | `lib/daemon.ts:1089` | Parks are forgotten and the consecutive-failure count restarts. |
| `daemon.memory` | `lib/escalation-catalogue.ts:404` | A lifetime whose boot aged out loses its heap evidence. |
| `daemon.memory_policy` | `lib/escalation-catalogue.ts:405` | A lifetime whose boot aged out loses its policy evidence. |
| `daemon.process.exit` | `lib/escalation-catalogue.ts:393` | An ended process is classified as abnormal for lack of its exit row. |
| `dispatch.claim_unrenewed` | `lib/daemon.ts:1537` `lib/dispatch-claim.ts:1470` | The report is repeated and the stall age loses its last sign of life. |
| `dispatch.refused_already_merged` | `lib/daemon.ts:8833` `lib/dispatch-value.ts:678,682,683` | A refused already-merged result is not recognised. |
| `dispatch.settled_set` | `lib/daemon.ts:1083` | Parks are forgotten and an undeliverable lane is dispatched again without delay. |
| `fix.economy_escalated` | `cli/commands/fix.ts:6223` | The same failed round can be escalated again. |
| `fix.partial_repair_refused` | `lib/fix-progress-judge.ts:550,555` | The round looks incomplete and the refusal signal is lost. |
| `fix.round_skipped` | `cli/commands/fix.ts:6055` | A base-inherited red on the same head is recorded as skipped a second time. |
| `fix.scope_needed` | `lib/fix-progress-judge.ts:943` | A scope request is not matched to its round. |
| `loop.decision` | `lib/loop-decision.ts:67` | The loop outcome is decided a second time. |
| `retro.preflight_failed` | `lib/gardener-overseer.ts:450` `lib/retro.ts:4766,4825` | Strikes restart, so the publication escalation is delayed. |
| `review.capacity` | `lib/fix-progress-judge.ts:496` `lib/review-precedence.ts:144` | The fix rung judges progress without the last capacity row. |
| `review.stale_reviewer_restart_requested` | `lib/daemon.ts:976` `lib/human-gate.ts:472` | The daemon forgets it already requested a restart for that sha and can request another. |
| `review.start_phases` | `lib/reviewer-health.ts:3235` | None: a changed inode or smaller size already answers "started". |
| `sweep.fix.claim_yielded` | `lib/ledger.ts:462` | None for the child-admission surface, which rotation retains. |
| `typecheck.peak` | `lib/typecheck-buildinfo.ts:75` `lib/worker-provider.ts:7783` | Admission falls back to the cold peak until a warm run is recorded again. |
| `worktree.add` | `lib/bakeoff-trigger.ts:271,276` `lib/worker.ts:6989` | The unreadable streak restarts, so the warning threshold is reached later. |

## Unlisted deciding readers

Every `src` file with a literal step read that is absent from the falsifier list (paths are under `src/`). *Deciding residue* counts the reads of unretained steps classified deciding. The last column lists each step with its lines; `*` marks a residue step.

| File | Reads | Residue | Deciding residue | Steps and lines |
|---|---|---|---|---|
| `lib/field-trials-flow.ts` | 46 | 17 | 16 | `worker.attempt`\*:223,296,770,863,926,929,983,1163; `inbox.drafted`:297,937,1012; `review.finding`:318,325,329,1097,1128,1135; `review.posted`:327,329,1097,1135,1145; `fix.dispatch`:331,806,852,1135; `run.start`:764; `worker.assignment`\*:764,769,814,858,966,1168; `verdict`:770,779,783,863; `pr.opened`:772,1219; `escalation.issue_opened`:806; `fix.exhausted`:1024; `evidence_coverage.filed`\*:1043; `review.reviewer`:1097; `fix.finding_disposition`\*:1098; `daemon.boot`:1157 |
| `lib/gardener-overseer.ts` | 15 | 15 | 14 | `garden.pass`\*:407,429,458,467,584,811; `garden.due_failed`\*:407,411,428; `retro.preflight_failed`\*:450; `string`\*:656; `fixlane.report`\*:663; `plan_pr.preflight_refused`\*:717; `ci-friction.scorecard`\*:1087 |
| `lib/bakeoff-trigger.ts` | 19 | 13 | 13 | `worktree.add`\*:271,276; `cli.invoked`\*:289,309; `measurement_cadence.child`\*:303,338,398,400,404; `daemon.boot`:305,309,356,359,381,398; `inbox.bakeoff`\*:320,424,517,570 |
| `lib/ci-friction-gardener.ts` | 23 | 13 | 13 | `ci-friction.scorecard`\*:75,2211,2696; `fix.dispatch`:451,1357; `sweep.disposed`:494,1245; `gate.fire_rate`\*:623; `pr.opened`:878,889,1353,2526; `test.flake_retry`\*:1258; `fix.commit_refused`:1374; `fix.base_refreshed`:1382; `ci-friction.remedy_escalated`\*:1925,2094,2111,2662; `ci-friction.remedy_released`\*:1926,2111; `ci-friction.remedy_below_ladder`\*:2110; `ci-friction.remedy_in_ladder`\*:2111 |
| `lib/daemon.ts` | 46 | 13 | 12 | `dispatch.claim`:332,1525,1551,8623; `run.start`:527,673,787,2984,7408,7422; `verdict`:528,680,700,763,765,767,786,787; `sweep.review_started`\*:560; `review.posted`:561; `fix.dispatch`:600; `fix.done`:601; `run.phase`\*:681; `recon.done`\*:682; `implement.done`:683; `implement.unfinished`\*:684; `fallback_push.cause`\*:685; `pr.opened`:691,8837; `implement.checkpoint_dropped`:753; `implement.checkpoint_kept`:758; `daemon.usage_reset_unrecognised`:957; `review.stale_reviewer_restart_requested`\*:976; `review.post_refused`:1035; `dispatch.settled_set`\*:1083; `daemon.lane_failed`\*:1089; `dispatch.claim_unrenewed`\*:1537; `sweep.strike_ladder.requeued`:2804; `daemon.iteration`\*:2977; `settled`\*:4083; `daemon.boot`:6513,6605; `daemon.restart_cycle`:6516,6517; `dispatch.refused_already_merged`\*:8833; `pr.merged`\*:8838 |
| `lib/product-plan-operation.ts` | 12 | 10 | 10 | `ratify.cli_started`\*:439,1395; `ratify.cli_exited`\*:441,1385,1387; `ratify.handoff_failed`\*:442,1385; `plan.start`\*:443,448; `pr.opened`:453,1391; `product_plan.drained_queue`\*:1440 |
| `lib/escalation-catalogue.ts` | 30 | 9 | 9 | `dispatch.circuit_broken.escalated`:50; `dispatch.lifetime_capped.escalated`:112; `daemon.process.exit`\*:393; `daemon.summary`:394; `daemon.memory`\*:404; `daemon.memory_policy`\*:405; `daemon.boot`:408; `daemon.crashloop.escalated`:841; `sweep.owner_merge_wait.escalated`:919; `sweep.post_review.stalled.escalated`:948; `daemon.headroom_reserve.escalated`:1016; `daemon.disk_headroom.escalated`:1098; `daemon.headroom`:1170; `daemon.headroom.park_ceiling.escalated`:1171; `daemon.quota_exhausted.escalated`:1265,1358; `daemon.quota_exhausted.delivered_late`:1361; `dispatch.starvation.escalated`:1484,1566; `run.start`:1485,1686; `dispatch.starvation.cleared`:1568; `daemon.target`\*:1703; `dispatch.lane_target`\*:1710; `dispatch.lane_target_held`\*:1714; `daemon.memory_governor`\*:1715; `daemon.queue_governor`:1716; `lane.idle_changed`\*:1717; `daemon.iteration`\*:1725; `dispatch.claim`:1998 |
| `lib/human-gate.ts` | 14 | 9 | 9 | `triage.start`:103,164,176; `triage.grill_opened`\*:167; `rung.unratified`\*:433; `daemon.boot`:454; `daemon.freshness_not_stale`\*:457,462,475; `review.post_refused`:458; `review.stale_reviewer_needs_human`\*:471,474; `review.stale_reviewer_held`\*:472; `review.stale_reviewer_restart_requested`\*:472 |
| `lib/progress-watchdog.ts` | 19 | 9 | 9 | `daemon.boot`:137,181,209,215,319,343,368,491; `sweep.pass`:157; `daemon.paths`\*:182,216,259,319; `daemon.sweep.started`\*:309; `daemon.sweep.settled`\*:320; `daemon.sweep.abandoned`\*:320; `daemon.pulse`\*:321,495; `daemon.freshness_exit`:390 |
| `lib/gardener-spend.ts` | 8 | 8 | 8 | `worker.assignment`\*:88,299; `garden.lifecycle`\*:219,300; `garden.pass`\*:219,240,300; `worker.attempt`\*:299 |
| `lib/judge-calibration.ts` | 14 | 8 | 8 | `shadow_judge.paired`\*:63,330; `judge_shadow.unavailable`\*:226; `decision.answered`\*:258,329; `judge_shadow.skipped`\*:278,292; `worker.assignment`\*:443; `implement.done`:445; `pr.opened`:445; `review.posted`:450,451,452; `risk_judge.decision`:451 |
| `lib/retro.ts` | 25 | 9 | 8 | `correction.provenance`:277; `verdict.merged`:302; `run.start`:348,1028; `verdict`:350,1020,1022; `pr.opened`:373; `implement.done`:1024,1026; `goal.moved`\*:1828; `review.posted`:2225; `review.finding`:2263; `fix.remeasured`\*:2710,2757,2760; `fix.unmeasured`\*:2760; `followup.harvested`:2856; `followup.deduped`:2856; `report.followups`:2867; `learnings.injected`\*:3710; `learnings.used`\*:3716; `retro.publication.escalated`:4765; `retro.preflight_failed`\*:4766,4825 |
| `lib/routing-experiments.ts` | 19 | 8 | 8 | `pr.opened`:277,832; `verdict.merged`:277,700,832; `pr.terminal`:279,859; `codex_experiment.assignment`\*:685,841; `codex_experiment.receipt`\*:686,840; `routing.experiment.result`\*:799; `verdict`:833; `run.start`:834; `codex_experiment.excluded`\*:835,837; `worker.assignment`\*:885; `fix.dispatch`:901; `fix.retrigger`:901 |
| `lib/analytics-route.ts` | 14 | 9 | 7 | `worker.assignment`\*:1326,1474,1481,1500; `implement.step_up`\*:1393; `fix.step_up`\*:1393; `run.start`:1464,1701; `worker.attempt`\*:1474,1502; `verdict`:1475,1522,1697; `cli.invoked`\*:1659 |
| `lib/config-gardener.ts` | 8 | 7 | 7 | `learnings.injected`\*:401; `run.start`:670; `judge_shadow.refused`\*:1309; `judge_shadow.skipped`\*:1320; `judge_shadow.unavailable`\*:1320; `judge_shadow.compared`\*:1340,1398; `judge_shadow.paired`\*:1342 |
| `lib/spend-per-merged.ts` | 7 | 7 | 7 | `worker.assignment`\*:22; `worker.attempt`\*:32,73,79,87,104,122 |
| `lib/benchmark-cohort.ts` | 11 | 6 | 6 | `worker.assignment`\*:501,506,731,779; `worker.attempt`\*:501,738; `verdict`:501,743; `implement.done`:502,522,904 |
| `lib/cash-trial.ts` | 10 | 6 | 6 | `cash_trial.decided`\*:189; `worker.assignment`\*:190,232; `verdict`:194,237; `pr.merged`\*:196; `implement.done`:198,240; `implement.resumed`\*:198,240 |
| `lib/escalation-answers.ts` | 7 | 6 | 6 | `panel.question_answered`:657; `escalation_answer.refusal_alarm`\*:665,673; `escalation_answer.ignored`\*:680,699,765,880 |
| `lib/field-trials-cohorts.ts` | 6 | 6 | 6 | `worker.assignment`\*:63,65,68,72,74; `worker.attempt`\*:63 |
| `lib/benchmark-aa-readiness.ts` | 5 | 5 | 5 | `aa_prospective.pair`\*:278; `aa_prospective.decision`\*:279,290,304; `worker.attempt`\*:314 |
| `lib/digest.ts` | 19 | 14 | 5 | `run.start`:138,1359; `learnings.injected`\*:218,274; `prompt.manifest`\*:496,514; `learnings.used`\*:581,621; `knowledge.measured`\*:647; `review.downgrade_suppressed`\*:740; `verdict`:741,1297; `escalation.issue_opened`:749; `ops.alerts_polled`\*:752; `issues.polled`\*:755; `inbox.polled`\*:758; `board_review.ran`\*:762; `sweep.repeat_escalated`\*:772; `sweep.repair_filing_suppressed`\*:785 |
| `lib/draft-routing.ts` | 7 | 5 | 5 | `draft.routing.outcome`\*:198,203; `inbox.draft_synthesized`\*:223; `inbox.drafted`:234,236; `inbox.draft_error`\*:234,237 |
| `lib/escalate.ts` | 12 | 5 | 5 | `primary_shadow.observation`\*:435; `panel.escalation_marked_handled`\*:435,469; `panel.manual_approved`\*:435,469; `escalation.issue_opened`:436,462; `primary_shadow.issue_published`:436,462; `escalation.auto_resolve_started`:2399,2432,2440 |
| `lib/flow-gardener.ts` | 31 | 7 | 5 | `contributor_disposition.shadow`\*:178,266; `daemon.target`\*:302,306; `review.posted`:553,630,894,903; `sweep.update_branch.updated`:554,640; `branch.update_requested`\*:554; `fix.dispatch`:596,597,829,846,849; `fix.done`:597,829,849; `pr.terminal`:605; `pr.opened`:608; `review.plan_only_reviewed`:610; `sweep.review_eligible`:617,892; `sweep.review_admitted`:624,893; `automerge.armed`:631; `automerge.hold_engaged`:887; `automerge.hold_released`:887; `automerge.direct_merge_preflight_refused`\*:890,895 |
| `lib/judge-shadow.ts` | 5 | 5 | 5 | `judge_shadow.compared`\*:779; `judge_shadow.paired`\*:781; `judge_shadow.refused`\*:797; `judge_shadow.skipped`\*:798; `judge_shadow.unavailable`\*:798 |
| `lib/repair-cost-evidence.ts` | 5 | 5 | 5 | `worker.assignment`\*:53,72; `worker.attempt`\*:53,56,73 |
| `lib/state-reconciler.ts` | 6 | 5 | 5 | `reconcile.repaired`\*:23,83; `reconcile.repair_failed`\*:23; `reconcile.escalated`\*:24; `main.run_gap.dispatched`:84; `deploy.ok`\*:153 |
| `lib/arm-auto-merge.ts` | 10 | 4 | 4 | `automerge.direct_merge_preflight_refused`\*:1699; `automerge.direct_merge_updated`:1749,3638,3653; `sweep.disposed`:2153; `sweep.summary`:2153; `automerge.arm_skipped`:2912; `automerge.plan_pr_held`\*:2915,2948; `automerge.plan_pr_mergeability_unknown_escalated`\*:2957 |
| `lib/doctor.ts` | 4 | 4 | 4 | `daemon.alive`\*:787,816; `feedback_docket.empty`\*:1070; `feedback_docket.published`\*:1070 |
| `lib/fix-progress-judge.ts` | 37 | 4 | 4 | `fix.scope_amendment`:382,436,516,918,943,973; `panel.question_answered`:396,411; `fix.done`:410,550,774,925,942,1094; `review.capacity`\*:496; `fix.dispatch`:502,507,763,1093; `fix.retrigger`:507,1093; `sweep.contract_amended.refresh`:525; `review.finding`:530; `review.posted`:543; `fix.commit_refused`:550,554,768,772; `fix.partial_repair_refused`\*:550,555; `fix.progress_rerun`:661; `fix.progress_judged`:879,1024; `fix.scope_needed`\*:943; `sweep.disposed`:1017; `fix.progress_reused`:1024; `fix.stall_remedy`:1158 |
| `lib/goals.ts` | 6 | 4 | 4 | `ci-friction.scorecard`\*:57; `worker.assignment`\*:63; `verdict`:64; `worker.attempt`\*:64; `pr.opened`:72; `goal.unmeasured`\*:172 |
| `lib/measurement-cadence.ts` | 5 | 4 | 4 | `verdict`:2216; `learnings.used`\*:2402; `measurement_cadence.ran`\*:3300,3348,3371 |
| `lib/review-replay-sample.ts` | 8 | 4 | 4 | `review.posted`:113; `review.reviewer.skipped`:114; `review.reviewer.untasked_defaults`\*:116; `reviewer.regression_opened`\*:141; `reviewer.regression_extended`\*:141,142; `review.replay_input`:151,163 |
| `lib/auto-triage.ts` | 5 | 3 | 3 | `auto_triage.fired`:751; `auto_triage.run_failed`:753; `triage.relint_refused`\*:762,767; `triage.error`\*:762 |
| `lib/benchmark-run.ts` | 6 | 3 | 3 | `run.start`:306; `fix.dispatch`:307; `worker.attempt`\*:642,1084; `verdict`:658; `worker.assignment`\*:1085 |
| `lib/dispatch-value.ts` | 9 | 3 | 3 | `run.start`:351,678; `verdict.merged`:353; `verdict`:355,682,687; `dispatch.refused_already_merged`\*:678,682,683 |
| `lib/efficiency-gardener.ts` | 7 | 3 | 3 | `review.reviewer`:102; `review.reviewer.rerun`\*:103; `review.semantic_incomplete`:104; `review.posted`:105; `daemon.admission_held`:137; `daemon.pause`\*:140; `daemon.tick`\*:207 |
| `lib/evidence-coverage-gardener.ts` | 5 | 3 | 3 | `run.start`:174; `worker.assignment`\*:196; `worker.attempt`\*:207,212; `verdict`:207 |
| `lib/luna-build-canary.ts` | 4 | 3 | 3 | `implement.luna_canary`\*:82; `retry.success`\*:83; `implement.luna_canary_escalated`\*:84; `verdict`:85 |
| `lib/model-trial.ts` | 5 | 3 | 3 | `worker.attempt`\*:429; `worker.assignment`\*:434,450; `fix.dispatch`:454; `fix.retrigger`:454 |
| `lib/operator-interventions.ts` | 9 | 4 | 3 | `sweep.disposed`:194,205; `dispatch.circuit_broken.verified`:252; `dispatch.circuit_broken`:254; `fleet.pause`\*:264; `dispatch.breaker_released`:294; `cli.invoked`\*:295,296; `cli.completed`\*:305 |
| `lib/prevention-source-evidence.ts` | 3 | 3 | 3 | `ci-friction.scorecard`\*:91; `worker.assignment`\*:100; `worker.attempt`\*:106 |
| `lib/queue-judge-gardener.ts` | 16 | 3 | 3 | `verdict`:228,276; `verdict.merged`:228,276; `run.start`:232,275,314,616; `escalation.auto_resolved`\*:241; `escalation.superseded`\*:242; `escalation.issue_opened`:243,277; `dispatch.cost_of_delay.ready`:278; `sweep.disposed`:279; `review.posted`:580; `backlog.scorecard`\*:610 |
| `lib/quiet-worker-watchdog.ts` | 3 | 3 | 3 | `worker.state`\*:70; `worker.assignment`\*:70,84 |
| `lib/refusal-clusters.ts` | 15 | 3 | 3 | `verdict.merged`:60,127; `verdict`:60,127,298; `measurement_cadence.ran`\*:128,134,293; `dispatch.blocked_independent`:129; `dispatch.independent_block_released`:129,223; `dispatch.circuit_broken`:130; `run.start`:130,212,223 |
| `lib/repo-dashboard-route.ts` | 9 | 3 | 3 | `cost.anomaly`:239; `verdict`:239,316,319; `run.start`:284,285; `worker.attempt`\*:293,339; `worker.assignment`\*:323 |
| `lib/routing-experiment-result.ts` | 10 | 3 | 3 | `verdict.merged`:109,157; `verdict`:109,110; `fix.done`:111; `review.posted`:114; `worker.assignment`\*:139; `pr.opened`:146; `routing.experiment.result`\*:239,249 |
| `lib/shadow-judge.ts` | 3 | 3 | 3 | `shadow_judge.paired`\*:102,103; `shadow_judge.unavailable`\*:102 |
| `lib/work-integrity.ts` | 10 | 3 | 3 | `run.start`:161; `worker.assignment`\*:162; `implement.done`:172,173,179; `fix.done`:172; `pr.opened`:179; `review.posted`:183; `scope_guard.overrun`\*:192,237 |
| `cli/commands/fix.ts` | 26 | 2 | 2 | `fix.prerequisite_opened`:1495; `fix.rebased`:1618; `review.finding`:2149,2844; `fix.commit_refused`:2254,4934; `fix.done`:2258; `fix.stood_down`:2363,4324,4618; `sweep.disposed`:2364; `escalation.issue_opened`:2731; `pr.terminal`:2750; `fix.scope_amendment`:3410,5930,7854,8000; `fix.needs_design`:4397,4606; `fix.dispatch`:4652,4830; `fix.retrigger`:4830; `fix.progress_judged`:4921; `fix.prerequisite_dispatch_failed`:5441; `fix.round_skipped`\*:6055; `fix.economy_escalated`\*:6223 |
| `lib/approval-jobs.ts` | 7 | 2 | 2 | `ratify.approved`:167,217; `ratify.cli_exited`\*:170; `approve.release_refused`\*:174; `ratify.approve_refused`:177,179; `approve.id_materialized`:181 |
| `lib/benchmark-aa.ts` | 3 | 2 | 2 | `worker.assignment`\*:298,409; `verdict`:415 |
| `lib/benchmark-paid-pilot.ts` | 2 | 2 | 2 | `worker.assignment`\*:575; `worker.attempt`\*:582 |
| `lib/ci-remedy-execution.ts` | 2 | 2 | 2 | `worker.assignment`\*:134; `worker.attempt`\*:140 |
| `lib/daily-progress-collector.ts` | 2 | 2 | 2 | `opportunity_outcome.effect_observed`\*:76,123 |
| `lib/dispatch-claim.ts` | 10 | 4 | 2 | `dispatch.claim`:904,1306; `dispatch.rerun_override`\*:936; `string`\*:1021,1025; `run.start`:1022; `verdict`:1023,1306; `pr.opened`:1024; `dispatch.claim_unrenewed`\*:1470 |
| `lib/escalation-precision.ts` | 2 | 2 | 2 | `panel.escalation_marked_handled`\*:78,105 |
| `lib/expiring-budget.ts` | 6 | 2 | 2 | `worker.assignment`\*:191,194; `implement.done`:191,218; `dispatch.claim`:191,216 |
| `lib/field-trials-case-files.ts` | 3 | 2 | 2 | `worker.assignment`\*:281,350; `pr.opened`:289 |
| `lib/fix-round-economics.ts` | 13 | 2 | 2 | `sweep.plan_round.worker`:209; `fix.dispatch`:216,244; `fix.done`:219,234,335; `fix.commit_refused`:222; `fix.retrigger`:241; `sweep.resequence_close_reversed`\*:262; `sweep.resequence_close.dropped`\*:263; `sweep.disposed`:264; `review.reviewer`:336; `verdict`:339 |
| `lib/fleet-liveness.ts` | 6 | 2 | 2 | `daemon.start`:93,107; `cli.invoked`\*:93,107; `sweep.summary`:142; `daemon.stop`:144 |
| `lib/garden-registry.ts` | 2 | 2 | 2 | `efficiency.filed`\*:342; `efficiency.sample`\*:343 |
| `lib/idle-capacity-detector.ts` | 3 | 2 | 2 | `lane.idle_changed`\*:65,270; `lane.idle_summary`:243 |
| `lib/idle-lane-accounting.ts` | 3 | 2 | 2 | `lane.idle_summary`:286; `lane.idle_changed`\*:292; `lane.idle_checkpoint`\*:292 |
| `lib/inbox-replay.ts` | 8 | 2 | 2 | `approve.error`:177,192,217,230; `approve.shards_written`\*:177,186; `ratify.approve_refused`:215; `inbox.drafted`:232 |
| `lib/knowledge-outcome.ts` | 4 | 2 | 2 | `learnings.injected`\*:197,251; `verdict`:231; `fix.dispatch`:234 |
| `lib/now-view.ts` | 11 | 2 | 2 | `sweep.disposed`:321,399; `automerge.hold_engaged`:400; `pr.opened`:426; `verdict`:427; `verdict.merged`:427; `rung.unratified`\*:1228; `daemon.boot`:1228,1319; `daemon.freshness_not_stale`\*:1229; `review.post_refused`:1229 |
| `lib/product-case.ts` | 3 | 2 | 2 | `local.qualification`\*:481,485; `pr.opened`:493 |
| `lib/reader-agreement.ts` | 9 | 2 | 2 | `dispatch.circuit_broken`:53; `deploy.ok`\*:307,403; `verdict`:343,350; `pr.opened`:349; `dispatch.breaker_released`:349; `verdict.merged`:349; `run.start`:351 |
| `lib/run-child.ts` | 6 | 2 | 2 | `run_child.settled`:148; `daemon.freshness_drain.started`\*:1868; `daemon.memory_drain.started`\*:1868; `daemon.detached_action_abandoned`:1869; `daemon.freshness_drain.completed`:1873; `daemon.memory_drain.completed`:1873 |
| `lib/stuck-state-gardener.ts` | 5 | 2 | 2 | `sweep.fix.dispatch_failed`:122; `dispatch.ops_catalog_held`\*:137; `daemon.boot`:232,243; `daemon.memory_pressure`\*:244 |
| `lib/task-case-file.ts` | 6 | 2 | 2 | `run.start`:296; `worker.assignment`\*:297; `pr.opened`:306; `verdict`:307,311; `worker.attempt`\*:311 |
| `lib/adaptive-wip.ts` | 5 | 1 | 1 | `sweep.disposed`:71; `sweep.fix.dispatch_failed`:195,238; `sweep.fix_capacity`\*:221; `fix.done`:240 |
| `lib/alert-lane.ts` | 1 | 1 | 1 | `alert-lane.dispatched`\*:279 |
| `lib/autonomy.ts` | 8 | 1 | 1 | `review.posted`:260; `fix.resolved`:272; `fix.exhausted`:272; `automerge.armed`:285; `ratify.reframed`:295; `panel.operator_note_added`\*:300; `automerge.capped_override_granted`:305; `fix.stood_down`:311 |
| `lib/benchmark-aa-prospective.ts` | 1 | 1 | 1 | `worker.attempt`\*:398 |
| `lib/field-trials-decision-models.ts` | 1 | 1 | 1 | `decision.answered`\*:185 |
| `lib/field-trials-site-aggregates.ts` | 1 | 1 | 1 | `worker.assignment`\*:160 |
| `lib/fix-lane-gardener.ts` | 20 | 1 | 1 | `sweep.disposed`:144,397,481,539; `fix.dispatch`:377,400,409,426,900; `fix.done`:406,453; `fix.update_merge_adopted`\*:422; `fix.commit_refused`:470,788; `fix.stood_down`:475; `automerge.arm_skipped`:490; `pr.terminal`:537; `verdict`:665; `verdict.merged`:665,667 |
| `lib/fix-routing-learner.ts` | 5 | 1 | 1 | `worker.attempt`\*:190; `fix.ci_not_green`:194; `fix.dispatch`:215,620; `fix.done`:266 |
| `lib/flake-incident-gardener.ts` | 1 | 1 | 1 | `flake_incident.filed`\*:598 |
| `lib/fleet-lane.ts` | 4 | 1 | 1 | `ratify.approved`:566,574,650; `fleet_lane.decided`\*:897 |
| `lib/flow-snapshot.ts` | 7 | 1 | 1 | `fix.done`:162,227; `pr.opened`:168,250; `review.posted`:169; `fix.dispatch`:223; `lane.idle_changed`\*:285 |
| `lib/foreign-pause-detector.ts` | 1 | 1 | 1 | `lane.idle_changed`\*:163 |
| `lib/gate-fire-rate.ts` | 2 | 2 | 1 | `gate.fire_rates`\*:215; `gate.fire_rate`\*:217 |
| `lib/inbox-view.ts` | 2 | 1 | 1 | `fleet_lane.decided`\*:98; `ratify.approved`:98 |
| `lib/isolation.ts` | 1 | 1 | 1 | `isolation.probe`\*:490 |
| `lib/issue-revalidation-garden.ts` | 2 | 1 | 1 | `read_model.consistency`\*:1317; `run.start`:1632 |
| `lib/judge-replay-batch.ts` | 1 | 1 | 1 | `judge_replay.corpus_grown`\*:895 |
| `lib/knowledge-gaps.ts` | 3 | 1 | 1 | `verdict`:92; `learnings.injected`\*:93; `fix.dispatch`:96 |
| `lib/knowledge-gardener.ts` | 1 | 1 | 1 | `skills.used`\*:401 |
| `lib/knowledge-value.ts` | 1 | 1 | 1 | `learnings.used`\*:55 |
| `lib/ledger.ts` | 20 | 1 | 1 | `sweep.fix.claim_yielded`\*:462; `dispatch.blocked_independent`:796; `review.posted`:1674,1677; `sweep.disposed`:1720,1727,1729,1852,2595,2750; `daemon.boot`:2518,2532,2556,2760; `daemon.restart_cycle`:2524; `daemon.freshness_exit`:2533; `review.recorded`:2643; `correction.provenance`:2749; `run.start`:3187; `dispatch.claim`:3199 |
| `lib/local-qualification-receipt.ts` | 1 | 1 | 1 | `local.qualification`\*:208 |
| `lib/loop-decision.ts` | 10 | 1 | 1 | `loop.decision`\*:67; `sweep.disposed`:68; `fix.done`:71,107; `review.posted`:88; `fix.dispatch`:100,175; `fix.progress_judged`:110; `fix.scope_amendment`:124; `review.finding`:143 |
| `lib/onboarding-golive.ts` | 2 | 1 | 1 | `shadow.verdict`\*:118; `verdict`:130 |
| `lib/opportunity-outcomes.ts` | 2 | 1 | 1 | `ratify.approved`:479; `gardener_overseer.effect_verdict`\*:497 |
| `lib/panel-graph.ts` | 8 | 1 | 1 | `panel.proposal_declined`:2182; `ratify.approved`:3216,3250,3267; `verify_human.judged`:3216,3253,3268; `inbox.thread_replied`\*:3952 |
| `lib/product-notes.ts` | 1 | 1 | 1 | `plan.start`\*:277 |
| `lib/remedy-effect.ts` | 5 | 1 | 1 | `verdict.merged`:38; `pr.terminal`:38,199; `verdict`:38; `test.flake_retry`\*:194 |
| `lib/repo-ledger-index.ts` | 1 | 1 | 1 | `worker.assignment`\*:103 |
| `lib/review-finding-outcomes.ts` | 6 | 1 | 1 | `review.finding`:16,191; `fix.finding_disposition`\*:17; `review.posted`:26,181; `review.reviewer`:250 |
| `lib/review-precedence.ts` | 1 | 1 | 1 | `review.capacity`\*:144 |
| `lib/reviewer-calibration.ts` | 2 | 1 | 1 | `review.semantic_mode`\*:248; `review.posted`:259 |
| `lib/reviewer-health.ts` | 1 | 1 | 1 | `review.start_phases`\*:3235 |
| `lib/routing-policy-estimate.ts` | 8 | 1 | 1 | `verdict.merged`:217,455; `verdict`:217,218; `fix.done`:219; `review.posted`:222; `worker.assignment`\*:435; `pr.opened`:450 |
| `lib/routing-quarantine-resolution.ts` | 1 | 1 | 1 | `cli.invoked`\*:42 |
| `lib/skill-workshop.ts` | 6 | 1 | 1 | `skills.selection`\*:1243; `fix.done`:1292,1338; `verdict`:1309; `panel.proposal_restored`:2049; `panel.proposal_declined`:2071 |
| `lib/test-gardener.ts` | 1 | 1 | 1 | `flake_incident.filed`\*:312 |
| `lib/typecheck-buildinfo.ts` | 1 | 1 | 1 | `typecheck.peak`\*:75 |
| `lib/verify-human-release.ts` | 3 | 1 | 1 | `verdict`:142; `verify_human.release_escalated`\*:169; `ratify.approved`:170 |
| `lib/worker-provider.ts` | 1 | 1 | 1 | `typecheck.peak`\*:7783 |
| `lib/worker.ts` | 1 | 1 | 1 | `worktree.add`\*:6989 |
| `cli/commands/daemon.ts` | 2 | 0 | 0 | `run.start`:941; `daemon.boot`:2729 |
| `cli/commands/review.ts` | 6 | 0 | 0 | `review.pending_posted`:313,314,5170; `review.posted`:953,1921,5146 |
| `cli/commands/run-task-verb.ts` | 3 | 0 | 0 | `automerge.armed`:2117; `verdict`:6567,8445 |
| `lib/account-usage.ts` | 4 | 0 | 0 | `daemon.headroom`:373; `daemon.cost_governor`:394; `daemon.queue_governor`:418; `console.ceiling_override_written`:457 |
| `lib/action-results.ts` | 2 | 2 | 0 | `external_effect.reconciled`\*:196,313 |
| `lib/analytics-breakdowns.ts` | 2 | 0 | 0 | `run.start`:149; `verdict`:161 |
| `lib/base-reproduction.ts` | 12 | 0 | 0 | `sweep.base_reproduction`:141,166,179,191; `main.health.observed`:157,175; `fix.strike_refunded`:198; `fix.dispatch`:210; `fix.base_refreshed`:373; `sweep.base_fixed.refresh`:375,376; `sweep.base_red.refresh`:375 |
| `lib/board-projection.ts` | 20 | 0 | 0 | `pr.opened`:146,643,840,1517; `verdict`:600,612,644; `verdict.merged`:600; `sweep.disposed`:628,629,632,1205,1340; `escalation.issue_opened`:639,640; `primary_shadow.issue_published`:639,640; `triage.start`:641; `run.start`:1140,1350 |
| `lib/board.ts` | 3 | 0 | 0 | `fix.dispatch`:375; `sweep.disposed`:379; `pr.opened`:1057 |
| `lib/breaker-release.ts` | 4 | 0 | 0 | `dispatch.circuit_broken.escalated`:65; `dispatch.breaker_released`:69; `verdict`:142; `run.start`:147 |
| `lib/campaign-progress.ts` | 2 | 2 | 0 | `campaign.shadow_pass`\*:56; `campaign.shard`\*:58 |
| `lib/ci-failure-corpus.ts` | 1 | 0 | 0 | `review.posted`:370 |
| `lib/conflict-gardener.ts` | 5 | 0 | 0 | `sweep.merge_probe`:52,178; `sweep.disposed`:53,187; `pr.terminal`:54 |
| `lib/cost-anomaly.ts` | 3 | 0 | 0 | `verdict`:192,417; `run.start`:413 |
| `lib/dep-review.ts` | 1 | 0 | 0 | `dep-review.decided`:351 |
| `lib/deploy-judge.ts` | 1 | 0 | 0 | `daemon.restart_cycle`:824 |
| `lib/deployer.ts` | 1 | 0 | 0 | `fix.done`:443 |
| `lib/dispatch-starvation.ts` | 2 | 0 | 0 | `verdict.merged`:114; `verdict`:114 |
| `lib/eval-card.ts` | 1 | 0 | 0 | `review.posted`:261 |
| `lib/experiment-promotion.ts` | 3 | 0 | 0 | `fix.done`:819; `fix.learnings_outcome`:820; `fix.commit_refused`:821 |
| `lib/feedback-docket.ts` | 2 | 0 | 0 | `ratify.reframed`:136; `operator_feedback`:146 |
| `lib/field-trials-cross-lab-review.ts` | 3 | 0 | 0 | `review.posted`:91; `review.reviewer`:131,138 |
| `lib/fix-learnings-shadow.ts` | 9 | 0 | 0 | `fix.dispatch`:81; `fix.retrigger`:81; `fix.done`:82; `fix.learnings_shadow`:99,144,188; `fix.learnings_outcome`:101,154,187 |
| `lib/fix-lineage-replay.ts` | 3 | 0 | 0 | `implement.done`:67; `review.posted`:77; `fix.done`:81 |
| `lib/fix-outcome.ts` | 1 | 0 | 0 | `sweep.base_reproduction`:220 |
| `lib/fix-scope-history.ts` | 2 | 0 | 0 | `fix.scope_amendment`:30; `panel.question_answered`:30 |
| `lib/flow-remedy-gardener.ts` | 4 | 0 | 0 | `sweep.disposed`:253,422,564; `review.posted`:397 |
| `lib/glance.ts` | 1 | 0 | 0 | `verdict`:102 |
| `lib/golden-corpus.ts` | 1 | 0 | 0 | `review.posted`:155 |
| `lib/held-task-comment.ts` | 3 | 0 | 0 | `review.pending_posted`:84; `review.dispatch_hold_held`:84,86 |
| `lib/host-memory-shadow.ts` | 1 | 1 | 0 | `serve.stop`\*:2092 |
| `lib/hot-file-gardener.ts` | 2 | 0 | 0 | `pr.opened`:89; `fix.dispatch`:92 |
| `lib/inbox-dismissal-audit.ts` | 3 | 0 | 0 | `panel.proposal_declined`:98; `panel.proposal_restored`:98; `ratify.approved`:98 |
| `lib/inbox-gardener.ts` | 1 | 0 | 0 | `ratify.approved`:527 |
| `lib/learning-chain.ts` | 1 | 0 | 0 | `review.finding`:160 |
| `lib/ledger-carry.ts` | 12 | 0 | 0 | `automerge.direct_merge_updated`:71; `sweep.update_branch.updated`:72; `verdict.merged`:97; `verdict`:97; `fix.ci_wait_handoff`:149,197; `fix.live_round_resumed`:150; `sweep.disposed`:203,207,256; `review.posted`:203,221 |
| `lib/ledger-day-rows.ts` | 1 | 0 | 0 | `verdict`:48 |
| `lib/ledger-projector.ts` | 1 | 0 | 0 | `sweep.disposed`:221 |
| `lib/lifetime-identity-index.ts` | 4 | 0 | 0 | `daemon.spawn_infra_blocked`:136; `run.start`:144,167; `verdict`:149 |
| `lib/live-analytics-snapshot-cache.ts` | 1 | 0 | 0 | `daemon.headroom`:107 |
| `lib/log-request.ts` | 2 | 1 | 0 | `fix.done`:462; `dispatch_hold.release`\*:468 |
| `lib/mechanical-rulings.ts` | 4 | 0 | 0 | `pr.opened`:234; `verdict`:237; `run.start`:238; `dispatch.claim`:239 |
| `lib/merged-ratchet-verdict.ts` | 4 | 0 | 0 | `automerge.direct_merge_updated`:169; `sweep.update_branch.attempted`:188; `sweep.ci_timeout_refresh.attempted`:188; `sweep.disposed`:220 |
| `lib/model-trial-reviews.ts` | 1 | 0 | 0 | `review.posted`:73 |
| `lib/non-worker-verdict.ts` | 3 | 0 | 0 | `run.start`:136,218; `verdict`:145 |
| `lib/now-decisions.ts` | 2 | 0 | 0 | `escalation.issue_opened`:147; `primary_shadow.issue_published`:147 |
| `lib/operator-agent-proof.ts` | 1 | 0 | 0 | `review.posted`:96 |
| `lib/operator-release.ts` | 1 | 0 | 0 | `ratify.approved`:106 |
| `lib/own-files-hold.ts` | 2 | 0 | 0 | `automerge.armed`:75; `review.posted`:82 |
| `lib/plan-pr-merge-safety.ts` | 2 | 0 | 0 | `automerge.direct_merge_updated`:257,268 |
| `lib/plan-task-move-janitor.ts` | 2 | 2 | 0 | `none`\*:257; `complete`\*:257 |
| `lib/plan-task-move.ts` | 3 | 3 | 0 | `rollback`\*:453; `copy`\*:517,542 |
| `lib/pr-blocker.ts` | 3 | 0 | 0 | `automerge.arm_failed`:85; `pr.terminal`:178; `sweep.disposed`:182 |
| `lib/pr-open.ts` | 1 | 0 | 0 | `pr.open_refused`:305 |
| `lib/pr-state.ts` | 7 | 0 | 0 | `sweep.merge_probe`:72; `review.posted`:83; `automerge.armed`:85,92; `pr.terminal`:87; `sweep.disposed`:89; `sweep.pass`:220 |
| `lib/producer-audit.ts` | 2 | 0 | 0 | `implement.preopen_gate`:243; `review.finding`:250 |
| `lib/prompt-evolution.ts` | 2 | 0 | 0 | `fix.done`:130; `fix.commit_refused`:137 |
| `lib/prompt-render.ts` | 1 | 0 | 0 | `review.posted`:239 |
| `lib/read-model-worker.ts` | 2 | 2 | 0 | `read_model.stopped`\*:3209,4069 |
| `lib/recap.ts` | 4 | 1 | 0 | `verdict`:73; `escalation.issue_opened`:79; `panel.question_answered`:81; `retro.marker.advanced`\*:89 |
| `lib/recent-projection.ts` | 14 | 1 | 0 | `pr.opened`:260; `verdict`:135; `verdict.merged`:141; `run.start`:143; `review.posted`:145; `automerge.armed`:147; `fix.dispatch`:149; `fix.done`:151; `fix.exhausted`:153; `escalation.issue_opened`:155; `implement.done`:157; `worker.activity`\*:159; `console.kick_refused`:201; `console.kick_dispatched`:203 |
| `lib/redesign-gardener.ts` | 2 | 0 | 0 | `sweep.disposed`:379,398 |
| `lib/refresh-value.ts` | 1 | 0 | 0 | `main.repair.bisecting`:193 |
| `lib/refusal-amendment.ts` | 9 | 0 | 0 | `verdict`:406,502; `fix.needs_design`:408; `fix.done`:410; `run.start`:503; `dispatch.blocked_independent`:531; `dispatch.harness_commit_retry`:544; `fix.scope_amendment`:878,894 |
| `lib/refused-build-head.ts` | 3 | 0 | 0 | `implement.checkpoint_dropped`:64; `pr.opened`:66; `verdict`:66 |
| `lib/report-commands.ts` | 2 | 0 | 0 | `verdict`:476; `automerge.rate_limit_refused`:1032 |
| `lib/repository-flow.ts` | 1 | 0 | 0 | `fix.dispatch`:176 |
| `lib/retro-preflight.ts` | 1 | 1 | 0 | `test_slot.waiting`\*:818 |
| `lib/review-capacity.ts` | 4 | 0 | 0 | `sweep.post_review.attempt`:911; `review.posted`:914; `sweep.post_review.done`:927; `sweep.post_review.failed`:937 |
| `lib/review-cross-lab.ts` | 1 | 0 | 0 | `pr.head_provider`:43 |
| `lib/review-earlier-findings.ts` | 1 | 0 | 0 | `review.posted`:28 |
| `lib/review-finding-evidence.ts` | 1 | 0 | 0 | `review.finding`:180 |
| `lib/review-provider-provenance.ts` | 1 | 0 | 0 | `pr.head_provider`:44 |
| `lib/review-reasons-mirror.ts` | 1 | 0 | 0 | `review.posted`:95 |
| `lib/review-shadow-pairs.ts` | 3 | 0 | 0 | `review.posted`:93,115,524 |
| `lib/review-sticky-provider.ts` | 2 | 0 | 0 | `review.posted`:30; `review.reviewer`:126 |
| `lib/reviewer-duration-tail.ts` | 1 | 0 | 0 | `review.semantic_incomplete`:163 |
| `lib/run-child-mode.ts` | 2 | 0 | 0 | `run_child.settled`:273; `daemon.start`:297 |
| `lib/shared-run-failure.ts` | 3 | 0 | 0 | `verdict`:45; `daemon.boot`:66; `daemon.shared_run_failure.escalated`:94 |
| `lib/sre-governor.ts` | 2 | 0 | 0 | `incident.event`:352; `incident.sampled`:352 |
| `lib/sre-lane.ts` | 3 | 0 | 0 | `incident.event`:783,1116; `incident.sampled`:783 |
| `lib/stale-fix-dispatch-recovery-apply.ts` | 4 | 0 | 0 | `fix.dispatch`:180,279,767; `fix.done`:291 |
| `lib/status-board.ts` | 13 | 3 | 0 | `daemon.summary`:843,896,2132,2171; `daemon.boot`:847,2157; `dispatch.indeterminate`\*:1608; `sweep.disposed`:1633; `daemon.headroom`:2063; `daemon.headroom.degraded`:2090; `daemon.boot_first_dispatch`\*:2169,2175; `lane.idle_summary`:2206 |
| `lib/status-stream-publisher.ts` | 4 | 0 | 0 | `run.start`:88; `verdict`:93; `implement.done`:98; `fix.done`:98 |
| `lib/stranded-task-detector.ts` | 1 | 0 | 0 | `dispatch.circuit_broken`:91 |
| `lib/strike-ladder.ts` | 8 | 0 | 0 | `fix.dispatch`:74,86; `sweep.strike_ladder.refreshed`:75,83,105; `sweep.strike_ladder.requeued`:107; `sweep.strike_ladder.digest_opened`:109; `sweep.strike_ladder.digest_appended`:109 |
| `lib/task-card.ts` | 3 | 0 | 0 | `verdict`:90,93; `pr.opened`:94 |
| `lib/tick-read-worker.ts` | 25 | 0 | 0 | `review.posted`:734,800,905,1914,1956,1973,1993,2053,2583; `review.pending_posted`:735,800; `review.post_refused`:760; `review.ran_from_healed_tree`:797; `review.semantic_setup_refused`:815,2608; `sweep.update_branch.attempted`:932; `sweep.update_branch.updated`:933,939; `sweep.update_branch.conflict`:934; `sweep.update_branch.error`:935; `sweep.update_branch.head-moved`:936; `sweep.update_branch.up-to-date`:937; `fix.instrument_entangled`:2028; `fix.dispatch`:2095; `fix.review`:2106 |
| `lib/tick-steps.ts` | 1 | 0 | 0 | `daemon.boot`:78 |
| `lib/trace.ts` | 2 | 0 | 0 | `verdict`:129; `pr.opened`:130 |
| `lib/triage-lane-outcomes.ts` | 1 | 0 | 0 | `pr.opened`:69 |
| `lib/untasked-review.ts` | 1 | 0 | 0 | `pr.opened`:72 |
| `lib/verdict-calibration.ts` | 2 | 0 | 0 | `automerge.armed`:164; `review.posted`:166 |
| `lib/wipe-test.ts` | 2 | 0 | 0 | `fix.dispatch`:641; `review.posted`:645 |
| `lib/worker-home.ts` | 1 | 0 | 0 | `verdict`:1124 |
| `lib/workflow-mining.ts` | 2 | 0 | 0 | `run.start`:47; `fix.dispatch`:56 |
| `lib/workstreams-projection-reuse.ts` | 2 | 0 | 0 | `daemon.boot`:114; `run.start`:127 |

## Residue

Every literal string the scan found that is in neither retention set, with its readers and what rotating the row away costs.

| Step | Reader file:line | Consequence of rotating it away |
|---|---|---|
| `aa_prospective.decision` | `lib/benchmark-aa-readiness.ts:279,290,304` | An admitted task reads as not yet run. |
| `aa_prospective.pair` | `lib/benchmark-aa-readiness.ts:278` | A paired task looks orphaned or unrun to the readiness report. |
| `alert-lane.dispatched` | `lib/alert-lane.ts:279` | The same alert is dispatched to a second fix run. |
| `approve.release_refused` | `lib/approval-jobs.ts:174` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `approve.shards_written` | `lib/inbox-replay.ts:177,186` | A filed proposal is counted as never filed. |
| `automerge.direct_merge_preflight_refused` | `lib/arm-auto-merge.ts:1699` `lib/flow-gardener.ts:890,895` | The refusal is recorded and said again for the same head. |
| `automerge.plan_pr_held` | `lib/arm-auto-merge.ts:2915,2948` | The sweep no longer sees the PR as held, and the unknown-mergeability clock restarts at zero so the operator escalation is deferred. |
| `automerge.plan_pr_mergeability_unknown_escalated` | `lib/arm-auto-merge.ts:2957` | The same head is escalated to the operator again. |
| `backlog.scorecard` | `lib/queue-judge-gardener.ts:610` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `board_review.ran` | `lib/digest.ts:762` | The view or report can lose the row; no decision changes. |
| `branch.update_requested` | `lib/flow-gardener.ts:554` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `campaign.shadow_pass` | `lib/campaign-progress.ts:56` | The view or report can lose the row; no decision changes. |
| `campaign.shard` | `lib/campaign-progress.ts:58` | The view or report can lose the row; no decision changes. |
| `cash_trial.decided` | `lib/cash-trial.ts:189` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ci-friction.remedy_below_ladder` | `lib/ci-friction-gardener.ts:2110` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ci-friction.remedy_escalated` | `lib/ci-friction-gardener.ts:1925,2094,2111,2662` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ci-friction.remedy_in_ladder` | `lib/ci-friction-gardener.ts:2111` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ci-friction.remedy_released` | `lib/ci-friction-gardener.ts:1926,2111` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ci-friction.scorecard` | `lib/ci-friction-gardener.ts:75,2211,2696` `lib/gardener-overseer.ts:1087` `lib/goals.ts:57` `lib/prevention-source-evidence.ts:91` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `cli.completed` | `lib/operator-interventions.ts:305` | The view or report can lose the row; no decision changes. |
| `cli.invoked` | `lib/analytics-route.ts:1659` `lib/bakeoff-trigger.ts:289,309` `lib/fleet-liveness.ts:93,107` `lib/operator-interventions.ts:295,296` `lib/routing-quarantine-resolution.ts:42` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `codex_experiment.assignment` | `lib/routing-experiments.ts:685,841` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `codex_experiment.excluded` | `lib/routing-experiments.ts:835,837` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `codex_experiment.receipt` | `lib/routing-experiments.ts:686,840` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `complete` | `lib/plan-task-move-janitor.ts:257` | None: no ledger row is read. |
| `contributor_disposition.shadow` | `lib/flow-gardener.ts:178,266` | None: the view reads the archives. |
| `copy` | `lib/plan-task-move.ts:517,542` | None: no ledger row is read. |
| `daemon.alive` | `lib/doctor.ts:787,816` | Doctor judges the phase history without the rotated beats. |
| `daemon.boot_first_dispatch` | `lib/status-board.ts:2169,2175` | None: the view reads the archives. |
| `daemon.freshness_drain.started` | `lib/run-child.ts:1868` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.freshness_not_stale` | `lib/human-gate.ts:457,462,475` `lib/now-view.ts:1229` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.iteration` | `lib/daemon.ts:2977` `lib/escalation-catalogue.ts:1725` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.lane_failed` | `lib/daemon.ts:1089` | Parks are forgotten and the consecutive-failure count restarts. |
| `daemon.memory` | `lib/escalation-catalogue.ts:404` | A lifetime whose boot aged out loses its heap evidence. |
| `daemon.memory_drain.started` | `lib/run-child.ts:1868` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.memory_governor` | `lib/escalation-catalogue.ts:1715` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.memory_policy` | `lib/escalation-catalogue.ts:405` | A lifetime whose boot aged out loses its policy evidence. |
| `daemon.memory_pressure` | `lib/stuck-state-gardener.ts:244` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.paths` | `lib/progress-watchdog.ts:182,216,259,319` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.pause` | `lib/efficiency-gardener.ts:140` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.process.exit` | `lib/escalation-catalogue.ts:393` | An ended process is classified as abnormal for lack of its exit row. |
| `daemon.pulse` | `lib/progress-watchdog.ts:321,495` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.sweep.abandoned` | `lib/progress-watchdog.ts:320` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.sweep.settled` | `lib/progress-watchdog.ts:320` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.sweep.started` | `lib/progress-watchdog.ts:309` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.target` | `lib/escalation-catalogue.ts:1703` `lib/flow-gardener.ts:302,306` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `daemon.tick` | `lib/efficiency-gardener.ts:207` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `decision.answered` | `lib/field-trials-decision-models.ts:185` `lib/judge-calibration.ts:258,329` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `deploy.ok` | `lib/reader-agreement.ts:307,403` `lib/state-reconciler.ts:153` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `dispatch.claim_unrenewed` | `lib/daemon.ts:1537` `lib/dispatch-claim.ts:1470` | The report is repeated and the stall age loses its last sign of life. |
| `dispatch.indeterminate` | `lib/status-board.ts:1608` | None: the view reads the archives. |
| `dispatch.lane_target` | `lib/escalation-catalogue.ts:1710` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `dispatch.lane_target_held` | `lib/escalation-catalogue.ts:1714` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `dispatch.ops_catalog_held` | `lib/stuck-state-gardener.ts:137` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `dispatch.refused_already_merged` | `lib/daemon.ts:8833` `lib/dispatch-value.ts:678,682,683` | A refused already-merged result is not recognised. |
| `dispatch.rerun_override` | `lib/dispatch-claim.ts:936` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `dispatch.settled_set` | `lib/daemon.ts:1083` | Parks are forgotten and an undeliverable lane is dispatched again without delay. |
| `dispatch_hold.release` | `lib/log-request.ts:468` | The view or report can lose the row; no decision changes. |
| `draft.routing.outcome` | `lib/draft-routing.ts:198,203` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `efficiency.filed` | `lib/garden-registry.ts:342` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `efficiency.sample` | `lib/garden-registry.ts:343` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `escalation.auto_resolved` | `lib/queue-judge-gardener.ts:241` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `escalation.superseded` | `lib/queue-judge-gardener.ts:242` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `escalation_answer.ignored` | `lib/escalation-answers.ts:680,699,765,880` | A refused answer is not counted, or an ignored comment is examined again. |
| `escalation_answer.refusal_alarm` | `lib/escalation-answers.ts:665,673` | The same refused login or issue is alarmed again. |
| `evidence_coverage.filed` | `lib/field-trials-flow.ts:1043` | None: the view reads the archives. |
| `external_effect.reconciled` | `lib/action-results.ts:196,313` | None: the view reads the archives. |
| `fallback_push.cause` | `lib/daemon.ts:685` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `feedback_docket.empty` | `lib/doctor.ts:1070` | The capture surface can be judged silent. |
| `feedback_docket.published` | `lib/doctor.ts:1070` | The capture surface can be judged silent. |
| `fix.economy_escalated` | `cli/commands/fix.ts:6223` | The same failed round can be escalated again. |
| `fix.finding_disposition` | `lib/field-trials-flow.ts:1098` `lib/review-finding-outcomes.ts:17` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `fix.partial_repair_refused` | `lib/fix-progress-judge.ts:550,555` | The round looks incomplete and the refusal signal is lost. |
| `fix.remeasured` | `lib/retro.ts:2710,2757,2760` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `fix.round_skipped` | `cli/commands/fix.ts:6055` | A base-inherited red on the same head is recorded as skipped a second time. |
| `fix.scope_needed` | `lib/fix-progress-judge.ts:943` | A scope request is not matched to its round. |
| `fix.step_up` | `lib/analytics-route.ts:1393` | The view or report can lose the row; no decision changes. |
| `fix.unmeasured` | `lib/retro.ts:2760` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `fix.update_merge_adopted` | `lib/fix-lane-gardener.ts:422` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `fixlane.report` | `lib/gardener-overseer.ts:663` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `flake_incident.filed` | `lib/flake-incident-gardener.ts:598` `lib/test-gardener.ts:312` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `fleet.pause` | `lib/operator-interventions.ts:264` | The hold ending is labelled unrecorded-hold. |
| `fleet_lane.decided` | `lib/fleet-lane.ts:897` `lib/inbox-view.ts:98` | A decision rotated out of a live-only caller reappears as undecided. |
| `garden.due_failed` | `lib/gardener-overseer.ts:407,411,428` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `garden.lifecycle` | `lib/gardener-spend.ts:219,300` | Spend is attributed to no gardener pass. |
| `garden.pass` | `lib/gardener-overseer.ts:407,429,458,467,584,811` `lib/gardener-spend.ts:219,240,300` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `gardener_overseer.effect_verdict` | `lib/opportunity-outcomes.ts:497` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `gate.fire_rate` | `lib/ci-friction-gardener.ts:623` `lib/gate-fire-rate.ts:217` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `gate.fire_rates` | `lib/gate-fire-rate.ts:215` | The view or report can lose the row; no decision changes. |
| `goal.moved` | `lib/retro.ts:1828` | The view or report can lose the row; no decision changes. |
| `goal.unmeasured` | `lib/goals.ts:172` | The observation is dropped from the goal series. |
| `implement.luna_canary` | `lib/luna-build-canary.ts:82` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `implement.luna_canary_escalated` | `lib/luna-build-canary.ts:84` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `implement.resumed` | `lib/cash-trial.ts:198,240` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `implement.step_up` | `lib/analytics-route.ts:1393` | The view or report can lose the row; no decision changes. |
| `implement.unfinished` | `lib/daemon.ts:684` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `inbox.bakeoff` | `lib/bakeoff-trigger.ts:320,424,517,570` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `inbox.draft_error` | `lib/draft-routing.ts:234,237` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `inbox.draft_synthesized` | `lib/draft-routing.ts:223` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `inbox.polled` | `lib/digest.ts:758` | The view or report can lose the row; no decision changes. |
| `inbox.thread_replied` | `lib/panel-graph.ts:3952` | None found. |
| `isolation.probe` | `lib/isolation.ts:490` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `issues.polled` | `lib/digest.ts:755` | The view or report can lose the row; no decision changes. |
| `judge_replay.corpus_grown` | `lib/judge-replay-batch.ts:895` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `judge_shadow.compared` | `lib/config-gardener.ts:1340,1398` `lib/judge-shadow.ts:779` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `judge_shadow.paired` | `lib/config-gardener.ts:1342` `lib/judge-shadow.ts:781` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `judge_shadow.refused` | `lib/config-gardener.ts:1309` `lib/judge-shadow.ts:797` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `judge_shadow.skipped` | `lib/config-gardener.ts:1320` `lib/judge-calibration.ts:278,292` `lib/judge-shadow.ts:798` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `judge_shadow.unavailable` | `lib/config-gardener.ts:1320` `lib/judge-calibration.ts:226` `lib/judge-shadow.ts:798` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `knowledge.measured` | `lib/digest.ts:647` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `lane.idle_changed` | `lib/escalation-catalogue.ts:1717` `lib/flow-snapshot.ts:285` `lib/foreign-pause-detector.ts:163` `lib/idle-capacity-detector.ts:65,270` `lib/idle-lane-accounting.ts:292` | Idle-lane accounting can restart from an empty last record. |
| `lane.idle_checkpoint` | `lib/idle-lane-accounting.ts:292` | Idle-lane accounting restarts from an empty last record. |
| `learnings.injected` | `lib/config-gardener.ts:401` `lib/digest.ts:218,274` `lib/knowledge-gaps.ts:93` `lib/knowledge-outcome.ts:197,251` `lib/retro.ts:3710` | A fold handed only live rows would undercount exposure. |
| `learnings.used` | `lib/digest.ts:581,621` `lib/knowledge-value.ts:55` `lib/measurement-cadence.ts:2402` `lib/retro.ts:3716` | A fold handed only live rows would undercount use. |
| `local.qualification` | `lib/local-qualification-receipt.ts:208` `lib/product-case.ts:481,485` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `loop.decision` | `lib/loop-decision.ts:67` | The loop outcome is decided a second time. |
| `measurement_cadence.child` | `lib/bakeoff-trigger.ts:303,338,398,400,404` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `measurement_cadence.ran` | `lib/measurement-cadence.ts:3300,3348,3371` `lib/refusal-clusters.ts:128,134,293` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `none` | `lib/plan-task-move-janitor.ts:257` | None: no ledger row is read. |
| `opportunity_outcome.effect_observed` | `lib/daily-progress-collector.ts:76,123` | An observed effect drops from the daily progress record. |
| `ops.alerts_polled` | `lib/digest.ts:752` | The view or report can lose the row; no decision changes. |
| `panel.escalation_marked_handled` | `lib/escalate.ts:435,469` `lib/escalation-precision.ts:78,105` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `panel.manual_approved` | `lib/escalate.ts:435,469` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `panel.operator_note_added` | `lib/autonomy.ts:300` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `plan.start` | `lib/product-notes.ts:277` `lib/product-plan-operation.ts:443,448` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `plan_pr.preflight_refused` | `lib/gardener-overseer.ts:717` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `pr.merged` | `lib/cash-trial.ts:196` `lib/daemon.ts:8838` | The daemon misses the owning run's merge time when judging a refused-already-merged dispatch. |
| `primary_shadow.observation` | `lib/escalate.ts:435` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `product_plan.drained_queue` | `lib/product-plan-operation.ts:1440` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `prompt.manifest` | `lib/digest.ts:496,514` | The view or report can lose the row; no decision changes. |
| `ratify.cli_exited` | `lib/approval-jobs.ts:170` `lib/product-plan-operation.ts:441,1385,1387` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ratify.cli_started` | `lib/product-plan-operation.ts:439,1395` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `ratify.handoff_failed` | `lib/product-plan-operation.ts:442,1385` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `read_model.consistency` | `lib/issue-revalidation-garden.ts:1317` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `read_model.stopped` | `lib/read-model-worker.ts:3209,4069` | None: no ledger row is read. |
| `recon.done` | `lib/daemon.ts:682` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `reconcile.escalated` | `lib/state-reconciler.ts:24` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `reconcile.repair_failed` | `lib/state-reconciler.ts:23` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `reconcile.repaired` | `lib/state-reconciler.ts:23,83` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `retro.marker.advanced` | `lib/recap.ts:89` | The view or report can lose the row; no decision changes. |
| `retro.preflight_failed` | `lib/gardener-overseer.ts:450` `lib/retro.ts:4766,4825` | Strikes restart, so the publication escalation is delayed. |
| `retry.success` | `lib/luna-build-canary.ts:83` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `review.capacity` | `lib/fix-progress-judge.ts:496` `lib/review-precedence.ts:144` | The fix rung judges progress without the last capacity row. |
| `review.downgrade_suppressed` | `lib/digest.ts:740` | The view or report can lose the row; no decision changes. |
| `review.reviewer.rerun` | `lib/efficiency-gardener.ts:103` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `review.reviewer.untasked_defaults` | `lib/review-replay-sample.ts:116` | The legacy row is dropped from the sample. |
| `review.semantic_mode` | `lib/reviewer-calibration.ts:248` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `review.stale_reviewer_held` | `lib/human-gate.ts:472` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `review.stale_reviewer_needs_human` | `lib/human-gate.ts:471,474` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `review.stale_reviewer_restart_requested` | `lib/daemon.ts:976` `lib/human-gate.ts:472` | The daemon forgets it already requested a restart for that sha and can request another. |
| `review.start_phases` | `lib/reviewer-health.ts:3235` | None: a changed inode or smaller size already answers "started". |
| `reviewer.regression_extended` | `lib/review-replay-sample.ts:141,142` | A regressed build re-enters the sample. |
| `reviewer.regression_opened` | `lib/review-replay-sample.ts:141` | A regressed build re-enters the sample. |
| `rollback` | `lib/plan-task-move.ts:453` | None: no ledger row is read. |
| `routing.experiment.result` | `lib/routing-experiment-result.ts:239,249` `lib/routing-experiments.ts:799` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `run.phase` | `lib/daemon.ts:681` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `rung.unratified` | `lib/human-gate.ts:433` `lib/now-view.ts:1228` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `scope_guard.overrun` | `lib/work-integrity.ts:192,237` | Overruns are undercounted. |
| `serve.stop` | `lib/host-memory-shadow.ts:2092` | The label or count changes; no decision does. |
| `settled` | `lib/daemon.ts:4083` | None: no ledger row is read. |
| `shadow.verdict` | `lib/onboarding-golive.ts:118` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `shadow_judge.paired` | `lib/judge-calibration.ts:63,330` `lib/shadow-judge.ts:102,103` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `shadow_judge.unavailable` | `lib/shadow-judge.ts:102` | The unavailable share is understated. |
| `skills.selection` | `lib/skill-workshop.ts:1243` | None found. |
| `skills.used` | `lib/knowledge-gardener.ts:401` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `string` | `lib/dispatch-claim.ts:1021,1025` `lib/gardener-overseer.ts:656` | None: no ledger row is read. |
| `sweep.fix.claim_yielded` | `lib/ledger.ts:462` | None for the child-admission surface, which rotation retains. |
| `sweep.fix_capacity` | `lib/adaptive-wip.ts:221` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `sweep.repair_filing_suppressed` | `lib/digest.ts:785` | The view or report can lose the row; no decision changes. |
| `sweep.repeat_escalated` | `lib/digest.ts:772` | The view or report can lose the row; no decision changes. |
| `sweep.resequence_close.dropped` | `lib/fix-round-economics.ts:263` | A dropped close stays counted as closed. |
| `sweep.resequence_close_reversed` | `lib/fix-round-economics.ts:262` | A reversed close stays counted as closed. |
| `sweep.review_started` | `lib/daemon.ts:560` | Review length estimates lose old pairs and fall back to unmeasured. |
| `test.flake_retry` | `lib/ci-friction-gardener.ts:1258` `lib/remedy-effect.ts:194` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `test_slot.waiting` | `lib/retro-preflight.ts:818` | None: no ledger row is read. |
| `triage.error` | `lib/auto-triage.ts:762` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `triage.grill_opened` | `lib/human-gate.ts:167` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `triage.relint_refused` | `lib/auto-triage.ts:762,767` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `typecheck.peak` | `lib/typecheck-buildinfo.ts:75` `lib/worker-provider.ts:7783` | Admission falls back to the cold peak until a warm run is recorded again. |
| `verify_human.release_escalated` | `lib/verify-human-release.ts:169` | No decision changes: the reader opens the archives, at a rotation-read cost. |
| `worker.activity` | `lib/recent-projection.ts:159` | The view or report can lose the row; no decision changes. |
| `worker.assignment` | `lib/analytics-route.ts:1326,1474,1481,1500` `lib/benchmark-aa.ts:298,409` `lib/benchmark-cohort.ts:501,506,731,779` `lib/benchmark-paid-pilot.ts:575` `lib/benchmark-run.ts:1085` `lib/cash-trial.ts:190,232` `lib/ci-remedy-execution.ts:134` `lib/evidence-coverage-gardener.ts:196` `lib/expiring-budget.ts:191,194` `lib/field-trials-case-files.ts:281,350` `lib/field-trials-cohorts.ts:63,65,68,72,74` `lib/field-trials-flow.ts:764,769,814,858,966,1168` `lib/field-trials-site-aggregates.ts:160` `lib/gardener-spend.ts:88,299` `lib/goals.ts:63` `lib/judge-calibration.ts:443` `lib/model-trial.ts:434,450` `lib/prevention-source-evidence.ts:100` `lib/quiet-worker-watchdog.ts:70,84` `lib/repair-cost-evidence.ts:53,72` `lib/repo-dashboard-route.ts:323` `lib/repo-ledger-index.ts:103` `lib/routing-experiment-result.ts:139` `lib/routing-experiments.ts:885` `lib/routing-policy-estimate.ts:435` `lib/spend-per-merged.ts:22` `lib/task-case-file.ts:297` `lib/work-integrity.ts:162` | Expiring-budget admission can undercount assignments when it falls back to the live lines. |
| `worker.attempt` | `lib/analytics-route.ts:1474,1502` `lib/benchmark-aa-prospective.ts:398` `lib/benchmark-aa-readiness.ts:314` `lib/benchmark-cohort.ts:501,738` `lib/benchmark-paid-pilot.ts:582` `lib/benchmark-run.ts:642,1084` `lib/ci-remedy-execution.ts:140` `lib/evidence-coverage-gardener.ts:207,212` `lib/field-trials-cohorts.ts:63` `lib/field-trials-flow.ts:223,296,770,863,926,929,983,1163` `lib/fix-routing-learner.ts:190` `lib/gardener-spend.ts:299` `lib/goals.ts:64` `lib/model-trial.ts:429` `lib/prevention-source-evidence.ts:106` `lib/repair-cost-evidence.ts:53,56,73` `lib/repo-dashboard-route.ts:293,339` `lib/spend-per-merged.ts:32,73,79,87,104,122` `lib/task-case-file.ts:311` | A fold handed only live rows would count an assignment as unterminated or unpriced. |
| `worker.state` | `lib/quiet-worker-watchdog.ts:70` | The bound is learned from fewer gaps. |
| `worktree.add` | `lib/bakeoff-trigger.ts:271,276` `lib/worker.ts:6989` | The unreadable streak restarts, so the warning threshold is reached later. |

## Classification

| Step | Class | Read source | Reason |
|---|---|---|---|
| `aa_prospective.decision` | deciding | not traced | A/A progress and missingness per admitted task |
| `aa_prospective.pair` | deciding | not traced | A/A progress: which tasks are already paired |
| `alert-lane.dispatched` | deciding | live | dedup: an alert already dispatched is never dispatched again |
| `approve.release_refused` | deciding | union | ends the approve job as fleet retries exhausted |
| `approve.shards_written` | deciding | not traced | inbox replay: which proposals were already filed |
| `automerge.direct_merge_preflight_refused` | deciding | live | dedup of the unread-merged-tree refusal per head; the flow gardener's queue shadow also reads it (union) |
| `automerge.plan_pr_held` | deciding | live | rebuilds the held plan PR, its trigger and the age of its unknown-mergeability hold |
| `automerge.plan_pr_mergeability_unknown_escalated` | deciding | live | dedup of the operator escalation per head |
| `backlog.scorecard` | deciding | union | PR samples for the backlog measure |
| `board_review.ran` | display-only | not traced | digest summary |
| `branch.update_requested` | deciding | union | idle-review detection in the flow gardener |
| `campaign.shadow_pass` | display-only | not traced | campaign progress projection |
| `campaign.shard` | display-only | not traced | campaign progress projection |
| `cash_trial.decided` | deciding | union | assigns a drawn model to each cash-trial run |
| `ci-friction.remedy_below_ladder` | deciding | union | starts the below-ladder clock that releases an escalation |
| `ci-friction.remedy_escalated` | deciding | union | holds escalated origins so they are not drafted again |
| `ci-friction.remedy_in_ladder` | deciding | union | resets the below-ladder clock |
| `ci-friction.remedy_released` | deciding | union | releases a held origin |
| `ci-friction.scorecard` | deciding | union | cost reading, landed origins, ladder ownership, goal measure and remedy effect |
| `cli.completed` | display-only | not traced | joins completed CLI invocations |
| `cli.invoked` | deciding | union | pairs a CLI start with its daemon boot, bakeoff worktree, control target and quarantine resolution |
| `codex_experiment.assignment` | deciding | union | experiment arm assignments |
| `codex_experiment.excluded` | deciding | union | excluded-assignment counts |
| `codex_experiment.receipt` | deciding | union | experiment receipts |
| `complete` | not a ledger read | n/a | `dry.out.step` is the plan-task move result, not a ledger row |
| `contributor_disposition.shadow` | display-only | union | shadow admission report |
| `copy` | not a ledger read | n/a | `planned.step` is a planned move step in memory |
| `daemon.alive` | deciding | not traced | doctor liveness phases |
| `daemon.boot_first_dispatch` | display-only | union | status board restart cost |
| `daemon.freshness_drain.started` | deciding | union | resets the abandoned-work sample in drain cost |
| `daemon.freshness_not_stale` | deciding | union | clears the stale-reviewer human gate |
| `daemon.iteration` | deciding | union | whether the previous start was expedited, and legacy headroom samples |
| `daemon.lane_failed` | deciding | live | boot state: rebuilds lane delivery parks |
| `daemon.memory` | deciding | live | crash sentinel heap evidence; rotation keeps the newest row of each surviving boot run |
| `daemon.memory_drain.started` | deciding | union | resets the abandoned-work sample in drain cost |
| `daemon.memory_governor` | deciding | union | legacy headroom samples |
| `daemon.memory_policy` | deciding | live | crash sentinel memory policy; newest row per surviving boot run is kept |
| `daemon.memory_pressure` | deciding | union | stuck-state progress stamps |
| `daemon.paths` | deciding | union | watchdog boot and crash-loop counting |
| `daemon.pause` | deciding | union | efficiency recycle readings |
| `daemon.process.exit` | deciding | live | classifies an ended daemon process for the crash sentinel |
| `daemon.pulse` | deciding | union | watchdog: the loop is alive |
| `daemon.sweep.abandoned` | deciding | union | watchdog: the in-flight pass ended |
| `daemon.sweep.settled` | deciding | union | watchdog: the in-flight pass ended |
| `daemon.sweep.started` | deciding | union | watchdog: is a sweep pass in flight |
| `daemon.target` | deciding | union | attributes runs to the repository for headroom history and flow reads |
| `daemon.tick` | deciding | union | observed hours for the efficiency baseline |
| `decision.answered` | deciding | union | judge replay requests and typed answers |
| `deploy.ok` | deciding | union | newest healthy deploy, for reader agreement and fleet reconciliation |
| `dispatch.claim_unrenewed` | deciding | live | claim-stall last sign of life, and dedup of the silent-claim report |
| `dispatch.indeterminate` | display-only | union | status board blockers |
| `dispatch.lane_target` | deciding | union | legacy headroom samples |
| `dispatch.lane_target_held` | deciding | union | legacy headroom samples |
| `dispatch.ops_catalog_held` | deciding | union | stuck-state signature; newest row per surviving boot run is kept |
| `dispatch.refused_already_merged` | deciding | live | daemon handling of a refused dispatch (live); cost-of-delay treats it as a stale start |
| `dispatch.rerun_override` | deciding | union | recognises a claim minted by an operator rerun (reads the ledger files itself) |
| `dispatch.settled_set` | deciding | live | boot state: rebuilds lane delivery parks |
| `dispatch_hold.release` | display-only | not traced | log-request reports a refused hold release |
| `draft.routing.outcome` | deciding | union | draft deployment statistics that choose the drafting model |
| `efficiency.filed` | deciding | union | remembers which source already has a filing |
| `efficiency.sample` | deciding | union | waste samples behind the efficiency filing |
| `escalation.auto_resolved` | deciding | union | removes settled escalations from the queue judge's open set |
| `escalation.superseded` | deciding | union | removes superseded escalations from the open set |
| `escalation_answer.ignored` | deciding | not traced | feeds the refusal alarm and remembers ignored bot answers |
| `escalation_answer.refusal_alarm` | deciding | not traced | refusal alarm grouping and its dedup |
| `evidence_coverage.filed` | display-only | union | field-trials learning units |
| `external_effect.reconciled` | display-only | union | folds reconciled external effects into the action-results view |
| `fallback_push.cause` | deciding | union | restart work history phase |
| `feedback_docket.empty` | deciding | not traced | doctor capture-surface liveness |
| `feedback_docket.published` | deciding | not traced | doctor capture-surface liveness |
| `fix.economy_escalated` | deciding | live | stops the same failed round from being escalated to a stronger mount twice |
| `fix.finding_disposition` | deciding | union | finding answer facts and field-trials finding rows |
| `fix.partial_repair_refused` | deciding | live | completes a fix round with its typecheck refusal |
| `fix.remeasured` | deciding | union | a fix already remeasured is skipped |
| `fix.round_skipped` | deciding | live | suppresses a second round-skipped record for the same task, head and job set |
| `fix.scope_needed` | deciding | live | whether a ruling asks only declared paths |
| `fix.step_up` | display-only | not traced | analytics step-up counter |
| `fix.unmeasured` | deciding | union | excluded from before and after counts |
| `fix.update_merge_adopted` | deciding | union | fix-lane defect events |
| `fixlane.report` | deciding | union | prices the classes behind a stalled gardener |
| `flake_incident.filed` | deciding | union | maps a test file to its filed incident |
| `fleet.pause` | deciding | not traced | cause class of an operator hold ending |
| `fleet_lane.decided` | deciding | mixed | the inbox and panel show fleet-lane decisions and use them to mark inbox items |
| `garden.due_failed` | deciding | union | gardener failure streaks |
| `garden.lifecycle` | deciding | not traced | gardener spend attribution and totals |
| `garden.pass` | deciding | union | gardener health, failure streaks and spend per pass |
| `gardener_overseer.effect_verdict` | deciding | union | credit or debit verdict on an opportunity outcome |
| `gate.fire_rate` | deciding | union | gate payback minutes; the rows are also shown in the gate report |
| `gate.fire_rates` | display-only | not traced | gate fire-rate report header |
| `goal.moved` | display-only | not traced | retro gather lists unmoved goals |
| `goal.unmeasured` | deciding | not traced | accepts a goal observation row |
| `implement.luna_canary` | deciding | union | canary arm summary |
| `implement.luna_canary_escalated` | deciding | union | canary escalation count |
| `implement.resumed` | deciding | union | adds resumed-build cost to the cash trial |
| `implement.step_up` | display-only | not traced | analytics step-up counter |
| `implement.unfinished` | deciding | union | restart work history phase |
| `inbox.bakeoff` | deciding | union | decides which candidates are already trialed and scored |
| `inbox.draft_error` | deciding | union | scores a failed draft in the routing statistics |
| `inbox.draft_synthesized` | deciding | union | closes a pending draft attempt in the routing statistics |
| `inbox.polled` | display-only | not traced | digest summary |
| `inbox.thread_replied` | deciding | mixed | idempotence of a thread reply: live first, then a bounded union |
| `isolation.probe` | deciding | union | probe history behind the isolation alert |
| `issues.polled` | display-only | not traced | digest summary |
| `judge_replay.corpus_grown` | deciding | union | newest settled corpus growth, which gates another replay |
| `judge_shadow.compared` | deciding | union | judge shadow agreement and decision-model thresholds |
| `judge_shadow.paired` | deciding | union | judge shadow primary-unanswered tally and scoring |
| `judge_shadow.refused` | deciding | union | excluded from judge shadow scoring and tallied as refused |
| `judge_shadow.skipped` | deciding | union | scored as a no-answer in judge shadow and calibration |
| `judge_shadow.unavailable` | deciding | union | scored as a no-answer in judge shadow and calibration |
| `knowledge.measured` | deciding | union | newest knowledge measurement (the digest render); constant readers are listed apart |
| `lane.idle_changed` | deciding | mixed | idle intervals for the pause and capacity detectors (union), idle accounting seed, flow snapshot count |
| `lane.idle_checkpoint` | deciding | mixed | seeds idle-lane accounting at boot |
| `learnings.injected` | deciding | mixed | knowledge outcome, gap and config-gardener folds; also digest and retro reports |
| `learnings.used` | deciding | mixed | learning usage, wipe-test claimed use and retro citations; also the digest |
| `local.qualification` | deciding | union | selects the qualification for the built head |
| `loop.decision` | deciding | live | a PR already decided is not decided again |
| `measurement_cadence.child` | deciding | union | attributes legacy bakeoff worktrees to their cadence child |
| `measurement_cadence.ran` | deciding | union | last pass results, which pace the next measurement and refusal clustering |
| `none` | not a ledger read | n/a | `dry.out.step` is the plan-task move result, not a ledger row |
| `opportunity_outcome.effect_observed` | deciding | not traced | chooses the improvement activity kept for daily progress |
| `ops.alerts_polled` | display-only | not traced | digest summary |
| `panel.escalation_marked_handled` | deciding | union | retires handled alerts and derives escalation precision classes |
| `panel.manual_approved` | deciding | union | retires handled primary-shadow alerts |
| `panel.operator_note_added` | deciding | union | counts operator notes when classifying a merge for autonomy |
| `plan.start` | deciding | union | finds the plan run that answers a product request |
| `plan_pr.preflight_refused` | deciding | union | counts refusals by check to raise a filing |
| `pr.merged` | deciding | mixed | credits cash-trial merges (union) and tells the daemon a refused dispatch had already merged (live) |
| `primary_shadow.observation` | deciding | union | primary-shadow operator alert episodes |
| `product_plan.drained_queue` | deciding | union | dedup of the drained-queue report |
| `prompt.manifest` | display-only | not traced | digest prompt-part summary |
| `ratify.cli_exited` | deciding | union | judges whether an approve run filed, and whether a plan run is still live |
| `ratify.cli_started` | deciding | union | pid of the plan run, used to judge whether it is live |
| `ratify.handoff_failed` | deciding | union | marks a plan run failed |
| `read_model.consistency` | deciding | union | read-model verdict for issue revalidation |
| `read_model.stopped` | not a ledger read | n/a | the message is a child-process log relayed over IPC, not a ledger row read |
| `recon.done` | deciding | union | restart work history phase |
| `reconcile.escalated` | deciding | union | a gap already escalated is not escalated again |
| `reconcile.repair_failed` | deciding | union | a gap already attempted is not retried |
| `reconcile.repaired` | deciding | union | a gap already repaired is not dispatched again |
| `retro.marker.advanced` | display-only | not traced | recap line |
| `retro.preflight_failed` | deciding | live | strike count and newest failure for retro publication escalation; the gardener overseer reads it from the union |
| `retry.success` | deciding | union | canary first-attempt success |
| `review.capacity` | deciding | live | fix progress input; the width reason is also reported |
| `review.downgrade_suppressed` | display-only | not traced | digest counter |
| `review.reviewer.rerun` | deciding | union | efficiency waste minutes |
| `review.reviewer.untasked_defaults` | deciding | not traced | rebuilds a legacy replay sample row |
| `review.semantic_mode` | deciding | union | task risk per run for reviewer calibration |
| `review.stale_reviewer_held` | deciding | union | stale-reviewer gate state |
| `review.stale_reviewer_needs_human` | deciding | union | raises the stale-reviewer human gate |
| `review.stale_reviewer_restart_requested` | deciding | live | boot state: the code sha a restart was already requested for; the pin projection also reads it (union) |
| `review.start_phases` | deciding | live | did the healed reviewer child start judging; reads only the live tail after a mark and treats a rotated file as started |
| `reviewer.regression_extended` | deciding | not traced | excludes regressed reviewer builds from the replay sample |
| `reviewer.regression_opened` | deciding | not traced | excludes regressed reviewer builds from the replay sample |
| `rollback` | not a ledger read | n/a | `step.step` is a planned move step in memory |
| `routing.experiment.result` | deciding | union | daily dedup and the terminal result that ends an experiment |
| `run.phase` | deciding | union | restart work history: phase of work cut by a restart, which sizes abort teardown |
| `rung.unratified` | deciding | union | pin-reviewer gate projection shown to the operator as a human gate |
| `scope_guard.overrun` | deciding | not traced | work-integrity overrun signal |
| `serve.stop` | display-only | live | host-memory shadow scenario label |
| `settled` | not a ledger read | n/a | `event.step` is an in-memory lane event |
| `shadow.verdict` | deciding | union | shadow evidence gating go-live |
| `shadow_judge.paired` | deciding | union | judge agreement and private-risk replay growth |
| `shadow_judge.unavailable` | deciding | not traced | counted in shadow judge agreement |
| `skills.selection` | deciding | mixed | selection history behind skill proposals |
| `skills.used` | deciding | union | skill usage fold |
| `string` | not a ledger read | n/a | a `typeof ... .step === "string"` shape guard the falsifier's guard filter misses on a two-dot member |
| `sweep.fix.claim_yielded` | deciding | live | rotation itself keeps the child-admission form of this row through isChildAdmissionYield |
| `sweep.fix_capacity` | deciding | union | feeds the adaptive WIP bound with refused fix rounds |
| `sweep.repair_filing_suppressed` | display-only | not traced | digest counter |
| `sweep.repeat_escalated` | display-only | not traced | digest counter |
| `sweep.resequence_close.dropped` | deciding | not traced | reopens a PR round in fix economics |
| `sweep.resequence_close_reversed` | deciding | not traced | reopens a PR round in fix economics |
| `sweep.review_started` | deciding | not traced | median review run length used for drain and wait estimates |
| `test.flake_retry` | deciding | union | retry evidence per PR head and the flake remedy metric |
| `test_slot.waiting` | not a ledger read | n/a | the row is inspected by the retro preflight's own in-process log hook, not read back |
| `triage.error` | deciding | union | builds the failed-fire backoff |
| `triage.grill_opened` | deciding | union | finds the open grill issue for a task |
| `triage.relint_refused` | deciding | union | builds the failed-fire backoff and the repeated-check set |
| `typecheck.peak` | deciding | live | learned warm typecheck peak used for memory admission (the live file only) |
| `verify_human.release_escalated` | deciding | union | dedup keys for the machine release audit |
| `worker.activity` | display-only | not traced | recent-activity projection |
| `worker.assignment` | deciding | mixed | assignment joins for trials, routing, spend, benchmark and budget admission; most readers are union folds, the expiring-budget admission falls back to live lines |
| `worker.attempt` | deciding | mixed | terminal cost and outcome joins for trials, routing learner, benchmark receipts and spend; also the analytics views |
| `worker.state` | deciding | not traced | quiet-gap sample that sets the quiet-worker bound |
| `worktree.add` | deciding | live | the dispatch path counts consecutive unreadable-base worktrees (live); bakeoff attribution reads it from the union |

## Named-constant reads

`.step === SOME_CONST` comparisons, which the literal patterns cannot match, in the listed files as well as outside them. The scan found 540: 270 on retained steps, 237 on unretained steps (first table) and 33 whose value did not resolve to a string constant (second list). These rows are **listed, not classified**: their readers were not examined, so none is claimed deciding or display-only. A constant declared under one name in several files resolves to the reader's own file first.

| Step | Constant reads (file:line) |
|---|---|
| `account.credit_state` | `lib/account-usage.ts:130` `CREDIT_STATE_STEP` |
| `admission_flow.shadow` | `lib/flow-remedy-gardener.ts:157` `ADMISSION_FLOW_STEP` |
| `approve.release_refused` | `lib/stuck-state-gardener.ts:101` `APPROVE_RELEASE_REFUSED_STEP` |
| `auto_triage.refusal_repeated` | `lib/auto-triage.ts:756` `AUTO_TRIAGE_REFUSAL_REPEATED_STEP`; `run-task.ts:21224` `AUTO_TRIAGE_REFUSAL_REPEATED_STEP` |
| `cash.invoice.reconcile_failed` | `lib/cash-invoice-reconcile.ts:363` `CASH_INVOICE_RECONCILE_FAILED_STEP`; `lib/cash-invoice-reconcile.ts:394` `CASH_INVOICE_RECONCILE_FAILED_STEP` |
| `cli.invoked` | `lib/hand-run-census.ts:109` `CLI_INVOKED_STEP`; `lib/hand-run-census.ts:147` `CLI_INVOKED_STEP` |
| `conflict_garden.act` | `lib/conflict-gardener-governor.ts:18` `CONFLICT_GARDEN_ACT`; `lib/conflict-gardener.ts:98` `CONFLICT_GARDEN_ACT` |
| `conflict_garden.escalated` | `lib/conflict-gardener.ts:103` `CONFLICT_GARDEN_ESCALATED` |
| `conflict_garden.judged` | `lib/conflict-gardener.ts:102` `CONFLICT_GARDEN_JUDGED` |
| `conflict_garden.report` | `lib/garden-registry.ts:1237` `CONFLICT_GARDEN_REPORT` |
| `conflict_garden.verified` | `lib/conflict-gardener-governor.ts:21` `CONFLICT_GARDEN_VERIFIED`; `lib/conflict-gardener.ts:99` `CONFLICT_GARDEN_VERIFIED`; `lib/conflict-gardener.ts:205` `CONFLICT_GARDEN_VERIFIED` |
| `daemon.crashloop.updated` | `lib/escalation-catalogue.ts:718` `DAEMON_CRASHLOOP_UPDATED_STEP` |
| `daemon.idle_starved.enter` | `lib/escalation-catalogue.ts:400` `DAEMON_PARK_STEP` |
| `daemon.image_drift` | `lib/status-board.ts:2394` `IMAGE_DRIFT_STEP` |
| `daemon.inflight_host_lock_silent` | `lib/benchmark-run.ts:1170` `HOST_LOCK_SILENT_STEP`; `lib/inflight-lock.ts:334` `HOST_LOCK_SILENT_STEP` |
| `daemon.loop_lag` | `lib/progress-watchdog.ts:349` `LOOP_RESUME_STEP`; `lib/progress-watchdog.ts:368` `LOOP_RESUME_STEP`; `lib/progress-watchdog.ts:495` `LOOP_RESUME_STEP` |
| `daemon.memory` | `lib/daemon-memory-census.ts:1023` `DAEMON_MEMORY_STEP` |
| `daemon.pause` | `lib/incident-invariants.ts:208` `DAEMON_PAUSE_STEP` |
| `daemon.sweep.settled` | `lib/daemon.ts:493` `SWEEP_SETTLED_STEP` |
| `daemon.tick_step.settled` | `lib/tick-steps.ts:81` `TICK_STEP_SETTLED` |
| `daemon.tick_step.slow` | `lib/tick-steps.ts:82` `TICK_STEP_SLOW` |
| `decision.answered` | `lib/review-triage.ts:254` `DECISION_ANSWERED_STEP`; `lib/review-triage.ts:314` `DECISION_ANSWERED_STEP`; `lib/typed-answer-scores.ts:145` `DECISION_ANSWERED_STEP` |
| `dep-review.refused_ask.retired` | `lib/sweep.ts:31969` `DEP_REVIEW_REFUSED_ASK_RETIRED_STEP` |
| `dispatch.claim_stall.cleared` | `lib/escalation-catalogue.ts:2137` `CLAIM_STALL_CLEARED_STEP` |
| `dispatch.claim_stall.escalated` | `lib/escalation-catalogue.ts:1997` `CLAIM_STALL_ESCALATED_STEP`; `lib/escalation-catalogue.ts:2136` `CLAIM_STALL_ESCALATED_STEP` |
| `dispatch.expedite_past_wip` | `lib/sweep.ts:41569` `EXPEDITE_PAST_WIP`; `lib/sweep.ts:41607` `EXPEDITE_PAST_WIP` |
| `dispatch.expedite_past_wip_settled` | `lib/sweep.ts:41572` `EXPEDITE_PAST_WIP_SETTLED` |
| `dispatch.expedited` | `lib/daemon.ts:2994` `EXPEDITED_STEP` |
| `dispatch.frontier_summary` | `lib/dispatch-frontier-summary.ts:96` `DISPATCH_FRONTIER_SUMMARY_STEP` |
| `dispatch.host_headroom.cleared` | `lib/escalation-catalogue.ts:1835` `HOST_HEADROOM_CLEARED` |
| `dispatch.host_headroom.escalated` | `lib/escalation-catalogue.ts:1833` `HOST_HEADROOM_ESCALATED`; `lib/escalation-catalogue.ts:1844` `HOST_HEADROOM_ESCALATED` |
| `dispatch.host_headroom.recovered` | `lib/escalation-catalogue.ts:1831` `HOST_HEADROOM_RECOVERED`; `lib/escalation-catalogue.ts:1844` `HOST_HEADROOM_RECOVERED` |
| `dispatch.lane_refill_held` | `lib/incident-invariants.ts:209` `LANE_REFILL_HELD_STEP` |
| `dispatch.no_start.cleared` | `lib/escalation-catalogue.ts:2260` `NO_START_CLEARED_STEP` |
| `dispatch.no_start.escalated` | `lib/escalation-catalogue.ts:2184` `NO_START_ESCALATED_STEP`; `lib/escalation-catalogue.ts:2259` `NO_START_ESCALATED_STEP` |
| `dispatch.ops_catalog_held` | `lib/ledger.ts:2488` `OPS_CATALOG_HOLD_STEP`; `lib/ledger.ts:2748` `OPS_CATALOG_HOLD_STEP`; `lib/ledger.ts:2749` `OPS_CATALOG_HOLD_STEP`; `lib/ops-pending-wait.ts:15` `OPS_CATALOG_HELD_STEP` |
| `dispatch.ops_catalog_hold_cleared` | `lib/ops-pending-wait.ts:16` `OPS_CATALOG_HOLD_CLEARED_STEP` |
| `dispatch.ops_catalog_refreshed` | `cli/commands/daemon.ts:1411` `OPS_CATALOG_REFRESHED_STEP` |
| `dispatch.settled_set` | `lib/incident-invariants.ts:217` `DISPATCH_SETTLED_SET_STEP` |
| `dispatch.starved` | `lib/dispatch-starvation.ts:117` `DISPATCH_STARVED_STEP` |
| `dispatch.value.calibrated` | `lib/backlog-gardener.ts:271` `BACKLOG_CLASS_VALUE_STEP` |
| `escalation.answered_by_link` | `lib/presence.ts:133` `STEP_ANSWERED_BY_LINK` |
| `external_effect.reconciled` | `lib/actions-view.ts:142` `EXTERNAL_EFFECT_RECONCILED_STEP`; `lib/actions-view.ts:150` `EXTERNAL_EFFECT_RECONCILED_STEP` |
| `fix.prompt_lesson_assignment` | `lib/experiment-promotion.ts:822` `FIX_PROMPT_LESSON_ASSIGNMENT` |
| `flake_incident.main_inherited` | `lib/main-health-rung.ts:1576` `FLAKE_INCIDENT_MAIN_INHERITED_STEP` |
| `flow.would_file` | `lib/flow-gardener.ts:1158` `FLOW_WOULD_FILE_STEP` |
| `gate.fire_rates` | `lib/field-trials-flow.ts:333` `LEARNING_CHECKS_STEP`; `lib/field-trials-flow.ts:1086` `LEARNING_CHECKS_STEP` |
| `github_app.token_refresh_failed` | `lib/now-view.ts:1139` `TOKEN_REFRESH_FAILED_STEP`; `lib/now-view.ts:1147` `TOKEN_REFRESH_FAILED_STEP`; `lib/status-board.ts:2409` `TOKEN_REFRESH_FAILED_STEP` |
| `github_app.token_refreshed` | `lib/now-view.ts:1139` `TOKEN_REFRESHED_STEP`; `lib/now-view.ts:1143` `TOKEN_REFRESHED_STEP`; `lib/now-view.ts:1147` `TOKEN_REFRESHED_STEP`; `lib/status-board.ts:2412` `TOKEN_REFRESHED_STEP` |
| `inbox.replay_escalated` | `lib/escalation-catalogue.ts:2526` `REPLAY_ESCALATED_STEP` |
| `issue_revalidation.verdict` | `lib/issue-revalidation-garden.ts:1283` `ISSUE_REVALIDATION_VERDICT_STEP` |
| `judge_primary.answered` | `lib/judge-calibration.ts:194` `JUDGE_PRIMARY_ANSWERED_STEP` |
| `judge_replay.answered` | `lib/bakeoff-trigger.ts:420` `JUDGE_REPLAY_ANSWERED_STEP`; `lib/field-trials-judges.ts:95` `JUDGE_REPLAY_ANSWERED_STEP` |
| `judge_replay.finished` | `lib/bakeoff-trigger.ts:421` `JUDGE_REPLAY_FINISHED_STEP`; `lib/bakeoff-trigger.ts:486` `JUDGE_REPLAY_FINISHED_STEP`; `lib/field-trials-judges.ts:95` `JUDGE_REPLAY_FINISHED_STEP`; `lib/field-trials-judges.ts:96` `JUDGE_REPLAY_FINISHED_STEP` |
| `judge_shadow.refused` | `lib/field-trials-judges.ts:101` `JUDGE_SHADOW_REFUSED_STEP`; `lib/judge-calibration.ts:223` `JUDGE_SHADOW_REFUSED_STEP` |
| `knowledge.measured` | `lib/bakeoff-trigger.ts:422` `KNOWLEDGE_MEASURED_STEP`; `lib/knowledge-outcome.ts:323` `KNOWLEDGE_MEASURED_STEP` |
| `ledger.future_stamp` | `lib/fleet-liveness.ts:128` `LEDGER_FUTURE_STAMP_STEP` |
| `memory_budget.shadow` | `lib/validation-memory-shadow.ts:43` `SHADOW_STEP` |
| `model_trial.build_pair` | `lib/model-trial.ts:388` `MODEL_TRIAL_BUILD_STEP` |
| `model_trial.result` | `lib/field-trials-model-trials.ts:53` `MODEL_TRIAL_RESULT_STEP`; `lib/model-adoption-gardener.ts:296` `MODEL_TRIAL_RESULT_STEP`; `lib/model-trial.ts:551` `MODEL_TRIAL_RESULT_STEP`; `lib/model-trial.ts:623` `MODEL_TRIAL_RESULT_STEP` |
| `model_trial.review_pair` | `lib/model-trial-reviews.ts:80` `MODEL_TRIAL_REVIEW_STEP` |
| `ops.alert_inbox_retired` | `lib/daemon.ts:1698` `ALERT_INBOX_RETIRED_STEP`; `lib/daemon.ts:1714` `ALERT_INBOX_RETIRED_STEP` |
| `panel.escalation_replied` | `lib/presence.ts:133` `STEP_ESCALATION_REPLIED` |
| `panel.operator_agent_action` | `lib/operator-agent.ts:3378` `OPERATOR_AGENT_ACTION_STEP` |
| `panel.operator_agent_action_decision` | `lib/operator-agent.ts:3366` `OPERATOR_AGENT_ACTION_DECISION_STEP` |
| `panel.operator_agent_action_receipt` | `lib/operator-agent.ts:3384` `OPERATOR_AGENT_ACTION_RECEIPT_STEP` |
| `panel.operator_agent_consequence_decision` | `lib/operator-agent.ts:2429` `OPERATOR_AGENT_CONSEQUENCE_DECISION_STEP` |
| `panel.operator_agent_consequence_preflight` | `lib/operator-agent.ts:2425` `OPERATOR_AGENT_CONSEQUENCE_PREFLIGHT_STEP` |
| `panel.operator_agent_decision` | `lib/operator-agent.ts:1321` `OPERATOR_AGENT_DECISION_STEP` |
| `panel.operator_agent_delegation_decision` | `lib/delegation-profile.ts:428` `DELEGATION_DECISION_LEDGER_STEP` |
| `panel.operator_agent_delegation_profile` | `lib/delegation-profile.ts:418` `DELEGATION_PROFILE_LEDGER_STEP` |
| `panel.operator_agent_experiment` | `lib/operator-agent.ts:1466` `OPERATOR_AGENT_EXPERIMENT_STEP` |
| `panel.operator_agent_experiment_decision` | `lib/operator-agent.ts:1470` `OPERATOR_AGENT_EXPERIMENT_DECISION_STEP` |
| `panel.operator_agent_experiment_outcome` | `lib/operator-agent.ts:1485` `OPERATOR_AGENT_EXPERIMENT_OUTCOME_STEP` |
| `panel.operator_agent_experiment_rollback` | `lib/operator-agent.ts:1492` `OPERATOR_AGENT_EXPERIMENT_ROLLBACK_STEP` |
| `panel.operator_agent_intent_plan` | `lib/intent-plan.ts:477` `INTENT_PLAN_LEDGER_STEP`; `lib/operator-agent.ts:3925` `INTENT_PLAN_LEDGER_STEP` |
| `panel.operator_agent_intent_plan_event` | `lib/intent-plan.ts:480` `INTENT_PLAN_EVENT_LEDGER_STEP` |
| `panel.operator_agent_outcome` | `lib/operator-agent.ts:1328` `OPERATOR_AGENT_OUTCOME_STEP` |
| `panel.operator_agent_promotion` | `lib/operator-agent.ts:1541` `OPERATOR_AGENT_PROMOTION_STEP` |
| `panel.operator_agent_promotion_advance` | `lib/operator-agent.ts:1557` `OPERATOR_AGENT_PROMOTION_ADVANCE_STEP` |
| `panel.operator_agent_promotion_decision` | `lib/operator-agent.ts:1553` `OPERATOR_AGENT_PROMOTION_DECISION_STEP` |
| `panel.operator_agent_promotion_replay` | `lib/operator-agent.ts:1549` `OPERATOR_AGENT_PROMOTION_REPLAY_STEP` |
| `panel.operator_agent_promotion_rollback` | `lib/operator-agent.ts:1578` `OPERATOR_AGENT_PROMOTION_ROLLBACK_STEP` |
| `panel.operator_agent_proposal` | `lib/operator-agent.ts:1317` `OPERATOR_AGENT_PROPOSAL_STEP` |
| `panel.operator_agent_settings` | `lib/operator-agent.ts:1287` `OPERATOR_AGENT_SETTINGS_STEP` |
| `pr.merged` | `lib/incident-invariants.ts:293` `MERGE_STEP` |
| `pr.open_stale_proof_amendment` | `lib/refusal-amendment.ts:211` `STALE_PROOF_AMENDMENT_STEP`; `lib/refusal-amendment.ts:263` `STALE_PROOF_AMENDMENT_STEP` |
| `queue_judge.escalated` | `lib/queue-judge-gardener.ts:504` `ESCALATED_STEP`; `lib/queue-judge-gardener.ts:1049` `ESCALATED_STEP` |
| `queue_judge.escalation_closed` | `lib/queue-judge-gardener.ts:501` `ESCALATION_CLOSED_STEP` |
| `queue_judge.outcome` | `lib/queue-judge-gardener.ts:939` `QUEUE_JUDGE_OUTCOME_STEP` |
| `queue_judge.prediction` | `lib/queue-judge-gardener.ts:938` `QUEUE_JUDGE_PREDICTION_STEP` |
| `read_model.consistency` | `lib/read-model-consistency.ts:599` `READ_MODEL_CONSISTENCY_STEP` |
| `read_model.consistency_cleared` | `lib/read-model-consistency.ts:601` `READ_MODEL_CONSISTENCY_CLEARED_STEP` |
| `replay.result` | `lib/replay-harness.ts:300` `REPLAY_RESULT_STEP`; `lib/retro.ts:1666` `REPLAY_RESULT_STEP` |
| `review.calibration.case` | `run-task.ts:22208` `REVIEW_CALIBRATION_CASE_STEP` |
| `review.calibration.result` | `run-task.ts:22209` `REVIEW_CALIBRATION_RESULT_STEP` |
| `review.cross_lab_reviewer` | `lib/field-trials-cross-lab-review.ts:120` `CROSS_LAB_REVIEWER_STEP` |
| `review.heartbeat` | `lib/review.ts:16164` `REVIEW_HEARTBEAT_STEP` |
| `review.in_process_reclaimed` | `lib/sweep.ts:8601` `REVIEW_IN_PROCESS_RECLAIMED_STEP` |
| `review.lane_aborted` | `lib/board.ts:373` `REVIEW_LANE_ABORTED_STEP`; `lib/sweep.ts:8610` `REVIEW_LANE_ABORTED_STEP` |
| `review.plan_lint_retry` | `lib/parked-pr-remedy.ts:1135` `PLAN_LINT_RETRY_ROW_STEP` |
| `review.shadow_pair` | `lib/review-shadow-pairs.ts:292` `REVIEW_SHADOW_PAIR_STEP`; `lib/review-shadow-pairs.ts:461` `REVIEW_SHADOW_PAIR_STEP` |
| `review.shadow_pair.scored` | `lib/review-shadow-pairs.ts:368` `REVIEW_SHADOW_PAIR_SCORED_STEP`; `lib/review-shadow-pairs.ts:392` `REVIEW_SHADOW_PAIR_SCORED_STEP` |
| `review.status_restored` | `lib/sweep.ts:8826` `REVIEW_STATUS_RESTORED_STEP`; `lib/sweep.ts:8945` `REVIEW_STATUS_RESTORED_STEP`; `lib/sweep.ts:36874` `REVIEW_STATUS_RESTORED_STEP` |
| `review.verdict_conflict` | `lib/review-triage.ts:214` `REVIEW_VERDICT_CONFLICT_STEP`; `lib/review-triage.ts:316` `REVIEW_VERDICT_CONFLICT_STEP` |
| `review.verdict_settled` | `lib/digest.ts:1359` `REVIEW_VERDICT_SETTLED_STEP`; `lib/digest.ts:1365` `REVIEW_VERDICT_SETTLED_STEP` |
| `review.withheld_exhausted` | `lib/sweep.ts:8387` `REVIEW_WITHHELD_EXHAUSTED_STEP` |
| `review_reasons.mirror_failed` | `lib/review-reasons-mirror.ts:174` `REVIEW_REASONS_MIRROR_FAILED_STEP` |
| `review_reasons.mirrored` | `lib/review-reasons-mirror.ts:125` `REVIEW_REASONS_MIRRORED_STEP` |
| `routing.policy.estimate` | `lib/routing-policy-estimate.ts:530` `ROUTING_POLICY_ESTIMATE_STEP` |
| `run.running_long` | `lib/cost-anomaly.ts:515` `RUNNING_LONG_STEP` |
| `run_child.abort` | `lib/daemon.ts:7202` `RUN_CHILD_ABORT_STEP` |
| `run_child.lost` | `lib/run-child.ts:148` `RUN_CHILD_LOST_STEP` |
| `run_child.shadow` | `lib/run-child.ts:148` `RUN_CHILD_SHADOW_STEP` |
| `run_child.spawned` | `lib/daemon.ts:7201` `RUN_CHILD_SPAWNED_STEP` |
| `runtime.loop_lag` | `lib/incident-invariants.ts:259` `RUNTIME_LOOP_LAG_STEP`; `lib/incident-invariants.ts:331` `RUNTIME_LOOP_LAG_STEP` |
| `runtime.loop_stall_profile` | `lib/incident-invariants.ts:162` `RUNTIME_LOOP_STALL_PROFILE_STEP` |
| `scout.repeats_read` | `lib/scout-repeats.ts:124` `REPEATS_READ_STEP`; `lib/scout-repeats.ts:139` `REPEATS_READ_STEP` |
| `selector-shadow.edge_unreplayable` | `lib/status.ts:1147` `SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP` |
| `serve.cpu_budget` | `lib/incident-invariants.ts:345` `SERVE_CPU_BUDGET_STEP` |
| `serve.memory` | `lib/incident-invariants.ts:193` `SERVE_MEMORY_STEP`; `lib/incident-invariants.ts:310` `SERVE_MEMORY_STEP` |
| `serve.memory_relieved` | `lib/incident-invariants.ts:309` `SERVE_MEMORY_RELIEVED_STEP` |
| `serve.thread_profile` | `lib/incident-invariants.ts:368` `SERVE_THREAD_PROFILE_STEP` |
| `spend.per_merged_daily` | `lib/measurement-cadence.ts:2657` `SPEND_PER_MERGED_DAILY_STEP`; `lib/spend-per-merged.ts:32` `SPEND_PER_MERGED_DAILY_STEP`; `lib/spend-per-merged.ts:148` `SPEND_PER_MERGED_DAILY_STEP` |
| `sre.runbook` | `lib/sre-runbooks.ts:235` `SRE_RUNBOOK_STEP` |
| `sre_lane.unresolved_cleared` | `lib/escalation-catalogue.ts:2593` `SRE_LANE_UNRESOLVED_CLEARED_STEP` |
| `stuck_state.cleared` | `lib/stuck-state-gardener.ts:184` `STUCK_STATE_CLEARED_STEP` |
| `stuck_state.escalated` | `lib/stuck-state-gardener.ts:189` `STUCK_STATE_ESCALATED_STEP` |
| `sweep.base_fixed.inherited` | `lib/sweep.ts:30038` `BASE_FIXED_INHERITED_STEP` |
| `sweep.ci_shard_unowned_red.stood_down` | `lib/sweep.ts:35324` `CI_SHARD_UNOWNED_RED_STEP` |
| `sweep.fix.claim_yielded` | `lib/adaptive-wip.ts:219` `FIX_CLAIM_YIELDED_STEP`; `lib/sweep.ts:20296` `FIX_CLAIM_YIELDED_STEP` |
| `sweep.fix.context_unbound` | `cli/commands/sweep.ts:1465` `FIX_CONTEXT_DEFERRED_STEP` |
| `sweep.fix.seed_orphaned` | `lib/sweep.ts:24254` `FIX_SEED_ORPHANED_STEP` |
| `sweep.fix.uncreditable_head` | `lib/sweep.ts:1287` `TERMINAL_UNCREDITABLE_HEAD_STEP` |
| `sweep.fix.uncreditable_head_escalated` | `lib/sweep.ts:1309` `TERMINAL_UNCREDITABLE_HEAD_ESCALATED_STEP` |
| `sweep.full_prelude` | `lib/sweep-stage-regression-detector.ts:71` `SWEEP_FULL_PRELUDE_STEP` |
| `sweep.owned_conflict.escalated` | `lib/sweep.ts:35762` `OWNED_CONFLICT_ESCALATED_STEP` |
| `sweep.owned_conflict.ownership_escalated` | `lib/sweep.ts:32639` `OWNED_CONFLICT_OWNERSHIP_ESCALATED_STEP` |
| `sweep.owned_conflict.round` | `lib/sweep.ts:35767` `OWNED_CONFLICT_ROUND_STEP` |
| `sweep.owned_conflict.session_push` | `lib/sweep.ts:35851` `OWNED_SESSION_PUSH_STEP` |
| `sweep.plan_lint_repair` | `lib/plan-filing-lint-repair.ts:25` `PLAN_LINT_REPAIR_STEP` |
| `sweep.review_rerun_contradiction` | `lib/sweep.ts:30835` `REVIEW_RERUN_CONTRADICTION_STEP` |
| `sweep.review_setup_refused.escalated` | `lib/sweep.ts:8404` `REVIEW_SETUP_REFUSAL_ESCALATED_STEP` |
| `sweep.stage.failed` | `lib/escalation-catalogue.ts:2353` `SWEEP_STAGE_FAILED_STEP` |
| `sweep.stage.recovered` | `lib/escalation-catalogue.ts:2360` `SWEEP_STAGE_RECOVERED_STEP` |
| `sweep.stage_failing.cleared` | `lib/escalation-catalogue.ts:2364` `SWEEP_STAGE_CLEARED_STEP` |
| `sweep.stage_failing.escalated` | `lib/escalation-catalogue.ts:2357` `SWEEP_STAGE_ESCALATED_STEP` |
| `sweep.stale_body_rereview` | `lib/sweep.ts:19851` `STALE_BODY_REREVIEW_STEP` |
| `sweep.task_hold_comment` | `lib/held-task-comment.ts:115` `TASK_HOLD_COMMENT_STEP` |
| `sweep.update_branch.dependabot_deferred` | `lib/sweep.ts:37610` `DEPENDABOT_UPDATE_BRANCH_DEFERRED_STEP` |
| `sweep.update_branch.skipped_fix_round` | `lib/sweep.ts:37818` `FIX_ROUND_REFRESH_HOLD_STEP` |
| `target_job.stall_escalated` | `lib/escalation-catalogue.ts:2075` `TARGET_JOB_STALL_ESCALATED_STEP` |
| `task_files_landing.opened` | `lib/papercuts.ts:192` `ACCEPTED_FILING_STEP` |
| `task_id.reservation_reap_pending` | `run-task.ts:17371` `RESERVATION_REAP_PENDING` |
| `test.flake_retry` | `lib/flake-incident-gardener.ts:604` `FLAKE_RETRY_STEP` |
| `triage.commit_refused` | `lib/triage.ts:1086` `TRIAGE_COMMIT_REFUSED_STEP`; `lib/triage.ts:1090` `TRIAGE_COMMIT_REFUSED_STEP`; `run-task.ts:21222` `TRIAGE_COMMIT_REFUSED_STEP` |
| `triage.refusal_cleared` | `lib/triage.ts:1086` `TRIAGE_REFUSAL_CLEARED_STEP`; `run-task.ts:21223` `TRIAGE_REFUSAL_CLEARED_STEP` |
| `verdict_calibration.outcome` | `lib/judge-calibration.ts:63` `VERDICT_OUTCOME_STEP`; `lib/judge-calibration.ts:342` `VERDICT_OUTCOME_STEP`; `lib/judge-calibration.ts:429` `VERDICT_OUTCOME_STEP`; `lib/model-trial-reviews.ts:75` `VERDICT_OUTCOME_STEP`; `lib/review-shadow-pairs.ts:396` `VERDICT_OUTCOME_STEP`; `lib/reviewer-calibration.ts:255` `VERDICT_OUTCOME_STEP`; `lib/verdict-calibration.ts:731` `VERDICT_OUTCOME_STEP` |
| `verify_human.release_escalated` | `lib/verify-human-judge.ts:578` `VERIFY_HUMAN_RELEASE_ESCALATED_STEP` |
| `watchdog.restart_requested` | `lib/progress-watchdog.ts:136` `RESTART_REQUESTED_STEP` |
| `wipetest.pair` | `lib/measurement-cadence.ts:2259` `WIPE_TEST_PAIR_STEP`; `lib/wipe-test.ts:335` `WIPE_TEST_PAIR_STEP`; `lib/wipe-test.ts:864` `WIPE_TEST_PAIR_STEP` |
| `worker.activity` | `lib/procedure-census.ts:78` `WORKER_ACTIVITY_STEP`; `lib/workflow-mining.ts:102` `WORKER_ACTIVITY_STEP`; `lib/workflow-mining.ts:181` `WORKER_ACTIVITY_STEP`; `lib/workflow-mining.ts:260` `WORKER_ACTIVITY_STEP` |
| `worker.assignment` | `lib/adaptive-wip.ts:181` `FIX_WORKER_START_STEP`; `lib/adaptive-wip.ts:215` `FIX_WORKER_START_STEP`; `lib/expiring-budget.ts:316` `ASSIGNMENT_STEP`; `lib/flow-snapshot.ts:153` `FIX_WORKER_START_STEP` |
| `worker.descendant_memory_killed` | `lib/descendant-memory-bound.ts:72` `DESCENDANT_MEMORY_KILLED_STEP` |
| `worker.papercut` | `lib/papercuts.ts:163` `WORKER_PAPERCUT_STEP` |
| `worker.stalled` | `run-task.ts:33913` `WORKER_STALLED_LEDGER_STEP` |
| `worker.state` | `run-task.ts:33909` `WORKER_STATE_LEDGER_STEP` |

Unresolved:

- `lib/benchmark-aa-prospective.ts:356` `STEPS.decision`
- `lib/benchmark-paid-pilot.ts:448` `PAIRED_TRIAL_STEPS.spawn`
- `lib/benchmark-paid-pilot.ts:449` `PAIRED_TRIAL_STEPS.attempt`
- `lib/benchmark-paid-pilot.ts:549` `REVIEWER_REPLAY_STEPS.reserve`
- `lib/benchmark-paid-pilot.ts:549` `REVIEWER_REPLAY_STEPS.receipt`
- `lib/benchmark-paid-pilot.ts:575` `PAIRED_TRIAL_STEPS.spawn`
- `lib/benchmark-paid-pilot.ts:582` `PAIRED_TRIAL_STEPS.attempt`
- `lib/benchmark-paid-pilot.ts:607` `PAIRED_TRIAL_STEPS.spawn`
- `lib/benchmark-paid-pilot.ts:607` `PAIRED_TRIAL_STEPS.attempt`
- `lib/benchmark-paid-pilot.ts:638` `REVIEWER_REPLAY_STEPS.reserve`
- `lib/benchmark-paid-pilot.ts:639` `REVIEWER_REPLAY_STEPS.receipt`
- `lib/config-gardener.ts:810` `RANDOMISED_FINDING_STEP`
- `lib/host-resource-gardener.ts:1256` `JANITOR_PASS_STEP`
- `lib/own-files-hold.ts:81` `OWN_FILES_HOLD_STEP`
- `lib/own-files-hold.ts:87` `OWN_FILES_HOLD_STEP`
- `lib/own-files-hold.ts:106` `OWN_FILES_HOLD_STEP`
- `lib/paired-trial.ts:256` `PAIRED_TRIAL_STEPS.decision`
- `lib/paired-trial.ts:768` `PAIRED_TRIAL_STEPS.attempt`
- `lib/paired-trial.ts:769` `PAIRED_TRIAL_STEPS.spawn`
- `lib/redesign-gardener.ts:304` `REDESIGN_OPS_LANDING_RESULT_STEP`
- `lib/redesign-gardener.ts:309` `REDESIGN_OPS_LANDING_STEP`
- `lib/redesign-gardener.ts:313` `REDESIGN_OPS_LANDING_RESULT_STEP`
- `lib/replay-harness.ts:888` `REVIEWER_REPLAY_STEPS.reserve`
- `lib/replay-harness.ts:890` `REVIEWER_REPLAY_STEPS.receipt`
- `lib/review-shadow-pairs.ts:188` `SHADOW_HEAD_MOVED_STEP`
- `lib/review-shadow-pairs.ts:195` `SHADOW_VERDICT_STEP`
- `lib/review-shadow-pairs.ts:603` `SHADOW_REVIEWER_ERROR_STEP`
- `lib/reviewer-calibration.ts:287` `SHADOW_VERDICT_STEP`
- `lib/reviewer-calibration.ts:293` `SHADOW_REVIEWER_STEP`
- `lib/stale-fix-dispatch-recovery-apply.ts:239` `PR_OWNER_RECOVERY_RECEIPT_STEP`
- `lib/stale-fix-dispatch-recovery-apply.ts:247` `PR_OWNER_RECOVERY_RECEIPT_STEP`
- `lib/stale-fix-dispatch-recovery-apply.ts:475` `PR_OWNER_RECOVERY_RECEIPT_STEP`
- `lib/stale-fix-dispatch-recovery-apply.ts:582` `PR_OWNER_RECOVERY_RECEIPT_STEP`

## What this census suggests

- Start with the live-only table. Each row needs a retention entry with its named consequence, or an archive fallback in the reader.
- Trace the *not traced* rows before deciding whether they need either.
- Examine the named-constant reads in `lib/sweep.ts` next. That file defaults to `readLiveLedgerRows`, and its constant reads were not classified here.
- The falsifier's file list and literal-only patterns are why these reads go unseen; a scan of all of `src/` that resolves constants would close that gap.
