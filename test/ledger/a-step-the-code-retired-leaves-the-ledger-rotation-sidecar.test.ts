/**
 * W1-T17095: a step the code retired leaves the ledger rotation sidecar.
 *
 * W1-T5041's sidecar keeps the union of every rotator's retained steps, and a rotator that lacks one of them is not
 * current: below the 16 MiB backstop it defers, and at the backstop its rotation never advances lastFullRotationMs.
 * 84bbbbe73 (2026-10-15, W1-T9055) removed pr.rehome.started and pr.rehomed from DECISION_RELEVANT_LEDGER_STEPS, so from
 * then on no rotation was current (OBSERVED on the host 2026-12-16: 127 rotation_deferred rows in 7 days, all naming
 * those two steps; every rotation at the backstop; lastFullRotationMs frozen at 2026-10-15T15:29Z).
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  DECISION_RELEVANT_LEDGER_STEPS, LEDGER_ROTATION_BACKSTOP_MULTIPLIER, ledgerRetainedStepsPath,
  RETIRED_LEDGER_STEPS, rotateLedger,
} from "#src/lib/ledger.js";
import { makeTempDir } from "#src/lib/tmp.js";

const CEILING = 20_000;
const NEWER = "a.step.only.newer.code.knows";

function fixture(t: TestContext, steps: string[], lastFullRotationMs: number) {
  const dir = makeTempDir("retired-steps");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.ndjson");
  writeFileSync(ledgerRetainedStepsPath(ledger), JSON.stringify({ steps, lastFullRotationMs }));
  const grow = (factor: number, keep: string[] = []) => {
    const lines = [...keep];
    let n = 0;
    while (Buffer.byteLength(lines.join("\n") + "\n", "utf8") <= CEILING * factor) {
      lines.push(JSON.stringify({ ts: new Date().toISOString(), run_id: `r${n}`, task_id: "W1-T1", step: "noise.row", n: n++, pad: "x".repeat(120) }));
    }
    writeFileSync(ledger, lines.join("\n") + "\n");
  };
  const sidecar = () => JSON.parse(readFileSync(ledgerRetainedStepsPath(ledger), "utf8")) as { steps: string[]; lastFullRotationMs?: number };
  return { dir, ledger, grow, sidecar };
}

test("W1-T17095: a sidecar naming only retired steps beyond the rotator's own leaves the rotation current", (t) => {
  const lastFull = Date.now() - 3_600_000;
  const f = fixture(t, [...DECISION_RELEVANT_LEDGER_STEPS, ...RETIRED_LEDGER_STEPS], lastFull);
  f.grow(2);
  const result = rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0 });
  assert.equal(result.rotated, true, "below the backstop the rotation runs instead of deferring");
  assert.equal(result.deferredMissingSteps, undefined);
  assert.ok(!readFileSync(f.ledger, "utf8").includes('"step":"ledger.rotation_deferred"'), "no deferral is ledgered");
  const after = f.sidecar();
  assert.ok(after.lastFullRotationMs! > lastFull, "a current rotation advances lastFullRotationMs");
  assert.deepEqual(after.steps.filter((step) => RETIRED_LEDGER_STEPS.has(step)), [], "the retired steps leave the record");
  assert.ok([...DECISION_RELEVANT_LEDGER_STEPS].every((step) => after.steps.includes(step)), "every live step stays");
});

test("W1-T17095: a sidecar step the rotator neither retains nor tombstones still defers, and at the backstop re-carries nothing", (t) => {
  const lastFull = Date.now() - 3_600_000;
  const f = fixture(t, [...DECISION_RELEVANT_LEDGER_STEPS, ...RETIRED_LEDGER_STEPS, NEWER], lastFull);
  const newerRow = JSON.stringify({ ts: new Date().toISOString(), run_id: "r-newer", task_id: "W1-T1", step: NEWER });
  f.grow(2, [newerRow]);
  const deferred = rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0 });
  assert.equal(deferred.rotated, false, "skew stays protected: the stale rotator leaves rotation to newer code");
  assert.deepEqual(deferred.deferredMissingSteps, [NEWER], "only the unknown live step is missing, never a retired one");
  f.grow(LEDGER_ROTATION_BACKSTOP_MULTIPLIER + 1, [newerRow]);
  const backstop = rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0 });
  assert.equal(backstop.rotated, true, "the backstop still bounds growth");
  assert.equal(backstop.recarriedLineCount ?? 0, 0, "a rotation that is not current re-carries nothing");
  assert.ok(readFileSync(f.ledger, "utf8").includes(newerRow), "the newer code's step is retained anyway");
  const after = f.sidecar();
  assert.equal(after.lastFullRotationMs, lastFull, "a rotation that is not current leaves lastFullRotationMs where it was");
  assert.ok(after.steps.includes(NEWER), "the newer step stays named");
  assert.ok(readdirSync(f.dir).some((name) => /^ledger\.\d/.test(name)), "positive control: an archive was written");
});

/** An archive written after `lastFull`, holding a decision row a pre-feature checkout failed to keep (W1-T5041's case). */
function damagedArchive(dir: string, at: Date, task: string): string {
  const released = JSON.stringify({ ts: at.toISOString(), run_id: `r-${task}`, task_id: task, step: "dispatch.breaker_released", task });
  const path = join(dir, `ledger.${at.toISOString().replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(path, gzipSync(Buffer.from(released + "\n")));
  utimesSync(path, at, at);
  return released;
}

test("W1-T17095: the first rotation current only through a tombstone advances lastFull without re-carrying, and ledgers the skip", (t) => {
  const lastFull = Date.now() - 3_600_000;
  const f = fixture(t, [...DECISION_RELEVANT_LEDGER_STEPS, ...RETIRED_LEDGER_STEPS], lastFull);
  const damage = damagedArchive(f.dir, new Date(lastFull + 60_000), "W1-T-BACKLOG");
  f.grow(2);
  const result = rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0 });
  assert.equal(result.rotated, true);
  assert.equal(result.recarriedLineCount ?? 0, 0, "the backlog since the frozen lastFull is not read");
  const live = readFileSync(f.ledger, "utf8");
  assert.ok(!live.includes(damage), "the backlog row stays archived");
  const skipped = live.split("\n").filter((line) => line.includes('"step":"ledger.recarry_skipped"')).map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(skipped.length, 1, "the skip is ledgered once");
  assert.deepEqual(skipped[0]!.retired_steps, [...RETIRED_LEDGER_STEPS].sort());
  assert.equal(skipped[0]!.last_full_rotation_ms, lastFull, "the skip names the lastFull it moved past");
  assert.ok(f.sidecar().lastFullRotationMs! > lastFull, "lastFull advances");
});

test("W1-T17095: once the tombstoned steps leave the sidecar, a current rotation re-carries pre-feature damage again", (t) => {
  const lastFull = Date.now() - 3_600_000;
  const f = fixture(t, [...DECISION_RELEVANT_LEDGER_STEPS, ...RETIRED_LEDGER_STEPS], lastFull);
  f.grow(2);
  assert.equal(rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0 }).rotated, true, "the one-time skip");
  const afterSkip = f.sidecar().lastFullRotationMs!;
  const damage = damagedArchive(f.dir, new Date(afterSkip + 60_000), "W1-T-AFTER");
  f.grow(2, readFileSync(f.ledger, "utf8").trim().split("\n"));
  const next = rotateLedger(f.ledger, { ceilingBytes: CEILING, smoothingWindowMs: 0, now: () => new Date(afterSkip + 120_000) });
  assert.equal(next.rotated, true);
  assert.equal(next.recarriedLineCount, 1, "W1-T5041's repair resumes");
  const live = readFileSync(f.ledger, "utf8");
  assert.ok(live.includes(damage), "the damaged decision row is live again");
  assert.equal(live.split('"step":"ledger.recarry_skipped"').length - 1, 0, "no second skip: the first one's row was archived and none was written again");
});

/**
 * Every step a host's rotation sidecar may name when W1-T17095 was filed: DECISION_RELEVANT_LEDGER_STEPS then, plus the two
 * steps 84bbbbe73 removed. OBSERVED 2026-12-16: the host sidecar named 338 steps, own 336 plus these two.
 */
const RETAINED_AT_FILING = [
  "pr.rehome.started", "pr.rehomed",
  "approve.id_materialized", "approve.id_reservation_failed", "auto_triage.run_failed", "automerge.arm_failed",
  "automerge.arm_skipped", "automerge.armed", "automerge.capped_override_granted",
  "automerge.clean_status_direct_merge", "automerge.direct_merge_updated", "automerge.disarmed",
  "automerge.hold_engaged", "automerge.hold_released", "automerge.merge_refusal_escalated",
  "automerge.rate_limit_refused", "automerge.rearm_exhausted", "automerge.rearmed_after_disarm",
  "automerge.refresh_lap_settled", "automerge.risk_override_observed", "automerge.shared_commits_refused",
  "automerge.stale_check_rerun", "automerge.stale_rollup_refresh_exhausted", "automerge.stale_rollup_refreshed",
  "code_scanning.fix_dispatch", "code_scanning.judged_false_positive", "code_scanning.judged_fix",
  "correction.provenance", "cost.anomaly", "coverage.improvement.filed", "daemon.admission_held",
  "daemon.blocked_on_loaded_code", "daemon.boot", "daemon.boot_phases", "daemon.clean_exit.observed",
  "daemon.crash.abnormal_exit", "daemon.crashloop.cleared", "daemon.crashloop.escalated",
  "daemon.detached_action_abandoned", "daemon.disk_headroom.escalated", "daemon.freshness_decision",
  "daemon.freshness_drain.completed", "daemon.freshness_exit", "daemon.handoff_yielded", "daemon.headroom",
  "daemon.headroom.park_ceiling.escalated", "daemon.headroom_reserve.escalated", "daemon.headroom_reserve.retired",
  "daemon.idle_reasons", "daemon.in_flight_review_abandoned", "daemon.memory_drain.completed", "daemon.memory_exit",
  "daemon.quota_exhausted.delivered_late", "daemon.quota_exhausted.escalated", "daemon.restart_cycle",
  "daemon.signal_drain.completed", "daemon.signal_drain.started", "daemon.signal_exit", "daemon.spawn_infra_blocked",
  "daemon.standby_promoted", "daemon.stop", "daemon.stop_drain.completed", "daemon.summary",
  "daemon.usage_reset_unrecognised", "daemon_selfrestart_for_freshness", "dep-review.decided",
  "dep-review.migrate.completed", "dispatch", "dispatch.blocked_independent", "dispatch.breaker_judged",
  "dispatch.breaker_released", "dispatch.circuit_broken", "dispatch.circuit_broken.escalated",
  "dispatch.circuit_broken.verified", "dispatch.claim", "dispatch.cost_of_delay.fallback",
  "dispatch.cost_of_delay.ready", "dispatch.harness_commit_retry", "dispatch.independent_block_released",
  "dispatch.lifetime_capped.escalated", "dispatch.lifetime_pressure.infra_only", "dispatch.pick_scored",
  "dispatch.starvation.cleared", "dispatch.starvation.escalated", "dispatch_memory_observed",
  "escalation.auto_resolve_attempted", "escalation.auto_resolve_handed_off",
  "escalation.auto_resolve_handoff_commented", "escalation.auto_resolve_started", "escalation.demoted",
  "escalation.issue_opened", "escalation.judged", "escalation.rejudged", "fix.base_refreshed", "fix.ci_not_green",
  "fix.ci_wait_handoff", "fix.commit_refused", "fix.contract_hold", "fix.dispatch", "fix.done", "fix.exhausted",
  "fix.hold_engaged", "fix.hold_released", "fix.instrument_entangled", "fix.learnings_outcome",
  "fix.learnings_shadow", "fix.live_round_resumed", "fix.needs_design", "fix.prerequisite_dispatch_failed",
  "fix.prerequisite_opened", "fix.progress_judged", "fix.progress_rerun", "fix.progress_reused", "fix.rebased",
  "fix.resolved", "fix.retrigger", "fix.review", "fix.scope_amendment", "fix.self_check", "fix.spawn_abandoned",
  "fix.stall_remedy", "fix.stood_down", "fix.strike_refunded", "fix.superseded", "fix.superseded_unknown",
  "followup.deduped", "followup.harvested", "hand_run.census_proposed", "host_resource.janitor_pass",
  "implement.checkpoint_dropped", "implement.checkpoint_kept", "implement.harness_commit_refused",
  "implement.preopen_gate", "implement.preopen_gate.alert", "inbox.draft_account", "inbox.draft_batch",
  "inbox.draft_batch.deferred", "inbox.draft_batch.skipped", "inbox.draft_cache_missing", "inbox.draft_rung.error",
  "inbox.draft_shortlist_recall", "inbox.drafted", "incident.event", "incident.sampled", "lane.idle_summary",
  "ledger_compaction.fired", "main.health.observed", "main.repair.bisecting", "main.repair.fix_dispatched",
  "main.repair.fix_opened", "main.repair.fix_refused", "main.repair.inherited", "main.repair.located",
  "main.repair.probe_concluded", "main.repair.progress_judged", "main.repair.proof_pending", "main.repair.rerouted",
  "main.repair.resolved", "main.repair.revert_opened", "main.repair.revert_refused", "main.repair.revert_withheld",
  "main.rule_checks.observed", "main.run_gap.dispatched", "manual.completed", "memory_read.recovered",
  "mutation.ratchet_verdict", "operator.intervention", "operator_feedback", "ops.alert_inbox", "ops.alert_poll",
  "ops.feedback_reconciled", "panel.context_deleted", "panel.context_item", "panel.context_revoked",
  "panel.emergency_stop_cleared", "panel.emergency_stop_issued", "panel.follow_up_candidate",
  "panel.follow_up_control", "panel.follow_up_policy", "panel.follow_up_receipt", "panel.follow_up_state",
  "panel.human_handoff", "panel.operator_preference_event", "panel.operator_preference_proposed",
  "panel.proposal_declined", "panel.proposal_restored", "panel.question_answered", "panel.risk_override_recorded",
  "parked_pr.remedy", "plan.id_reservation_failed", "plan.move.janitor_step", "plan.move.stand_down",
  "plan.move.step", "plan.move.tick_in_flight", "plan_move.stalled", "plan_repair.dispatch", "pr.head_provider",
  "pr.identity_trailer.started", "pr.identity_trailered", "pr.open_satisfied_by_main", "pr.opened", "pr.stuck",
  "pr.stuck.resolved", "pr.terminal", "pr_owner.recovery_authorized", "pr_owner.recovery_receipt",
  "primary_shadow.issue_published", "queue_judge.scorecard", "queue_judge.unavailable", "ratify.approved",
  "ratify.reframed", "redesign.judged", "refresh.clearance", "refusal_amendment.drafted", "repair.lease_posted",
  "report.followups", "retro.publication.escalated", "retro_triggered", "review.cannot_evaluate_escalated",
  "review.capped_pass_held", "review.claim_repeated", "review.finding", "review.pending_posted",
  "review.plan_only_reviewed", "review.post_refused", "review.posted", "review.provider_provenance",
  "review.ran_from_healed_tree", "review.recorded", "review.replay_input", "review.reviewer",
  "review.reviewer.skipped", "review.reviewer.tail_stopped", "review.run_threw", "review.semantic_incomplete",
  "review.semantic_setup_refused", "review.skipped_closed_lifecycle", "review.skipped_stale_reviewer_code",
  "review.stood_down", "review.task_metadata_recovered", "review.unwired_advisory", "risk_judge.decision",
  "risk_judge.escalated", "ruling.judged", "run.awaiting_external", "run.freshness_handoff", "run.start",
  "run_child.adopted", "run_child.adoption_misidentified", "run_child.adoption_pass",
  "run_child.adoption_unreadable", "run_child.settled", "security.codeql_configuration_warning_captured",
  "security.codeql_configuration_warning_escalated", "security.producer_redispatched", "selector-shadow.observation",
  "shadow.review.reviewer", "shadow.review.reviewer.tail_stopped", "shadow.review.semantic_incomplete",
  "source_size.followup.filed", "sre.governor", "sweep.absent_repush", "sweep.actions_incident_hold",
  "sweep.actions_incident_hold.escalated", "sweep.base_fixed.refresh", "sweep.base_red.refresh",
  "sweep.base_red.refresh_admission", "sweep.base_red.stood_down", "sweep.base_reproduction",
  "sweep.blocker_cleared", "sweep.blocker_open", "sweep.capped_host_gap_rereview", "sweep.check_requeue.deferred",
  "sweep.check_requeued", "sweep.ci_gate_reaggregated", "sweep.ci_timeout_refresh.attempted",
  "sweep.ci_timeout_refresh.escalated", "sweep.ci_timeout_refresh.outcome", "sweep.codeql_blocker.dispatch",
  "sweep.conflict_regenerated", "sweep.contract_amended.refresh", "sweep.coverage_ledger_cancel.claimed",
  "sweep.coverage_shard_rerun.claimed", "sweep.disposed", "sweep.fix.checkout_claim_declined",
  "sweep.fix.checkout_refused", "sweep.fix.dispatch_failed", "sweep.fix.error", "sweep.fix.owner_residue_preserved",
  "sweep.fix.prepare_timing", "sweep.fix_deferred_review_in_flight", "sweep.fold_debt_pull.dropped",
  "sweep.fold_debt_pull.ingested", "sweep.head_contract_refresh.attempted", "sweep.merge_probe",
  "sweep.missing_task_trailer_repaired", "sweep.own_task_record.refresh", "sweep.pass", "sweep.plan_repair",
  "sweep.plan_round.pushed", "sweep.plan_round.refused", "sweep.plan_round.worker", "sweep.post_fix_redriven",
  "sweep.post_review.attempt", "sweep.post_review.done", "sweep.post_review.failed",
  "sweep.post_review.stalled.escalated", "sweep.ratchet_judge.decided", "sweep.refresh.decided",
  "sweep.refresh.outcome", "sweep.refresh.requested", "sweep.review_admitted", "sweep.review_eligible",
  "sweep.review_host_gap_rereview", "sweep.review_requeued", "sweep.reviewer_freshness_probe",
  "sweep.stale_red_redrive.released", "sweep.strike_ladder.digest_appended", "sweep.strike_ladder.digest_opened",
  "sweep.strike_ladder.held", "sweep.strike_ladder.refreshed", "sweep.strike_ladder.requeued", "sweep.summary",
  "sweep.update_branch.attempted", "sweep.update_branch.conflict", "sweep.update_branch.error",
  "sweep.update_branch.head-moved", "sweep.update_branch.pending_guard", "sweep.update_branch.skipped_not_open",
  "sweep.update_branch.skipped_queue", "sweep.update_branch.up-to-date", "sweep.update_branch.updated",
  "triage.id_reservation_failed", "unstick.answered", "verdict", "verdict.merged", "verify_human.judged",
  "verify_human.mechanical_ruling",
];

test("W1-T17095 census: a step removed from DECISION_RELEVANT_LEDGER_STEPS is tombstoned in RETIRED_LEDGER_STEPS", () => {
  assert.equal(new Set(RETAINED_AT_FILING).size, 338, "positive control: the filing-time population is complete");
  const orphaned = RETAINED_AT_FILING.filter((step) => !DECISION_RELEVANT_LEDGER_STEPS.has(step) && !RETIRED_LEDGER_STEPS.has(step));
  assert.deepEqual(orphaned, [], "a step a sidecar may still name is neither retained nor tombstoned, so no rotation would be current");
  const both = [...RETIRED_LEDGER_STEPS].filter((step) => DECISION_RELEVANT_LEDGER_STEPS.has(step));
  assert.deepEqual(both, [], "a tombstoned step is not also retained");
});
