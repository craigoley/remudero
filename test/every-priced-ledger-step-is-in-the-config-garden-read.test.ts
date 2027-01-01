// @census-reads: src/ test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts
// @source-text-subject: this census's subject is the ledger writes in src/ — it reads each source file's text
// to find every step written with `pr_url` or `cost_usd`, the way the spend-role census finds cost rows.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CONFIG_GARDEN_LEDGER_STEPS, readConfigGardenLedgerRows } from "#src/lib/config-gardener.js";
import { gatherRuns, type LedgerRecord } from "#src/lib/retro.js";

/**
 * W1-T5527 — EVERY PRICED LEDGER STEP IS IN THE CONFIG GARDEN'S READ.
 *
 * W1-T5474 (#8933) bounded the config gardener's 60-day ledger read to `CONFIG_GARDEN_LEDGER_STEPS`, a
 * hand-written list. With no verdict line, `gatherRuns` takes a run's FIRST `pr_url` row of any step, and
 * since W1-T5526 (#9008) prices the run from its DONE_STEPS worker rows. A new step that writes `pr_url`
 * or `cost_usd` under a worker's run_id and is not listed would be dropped by the filtered read, and the
 * gardener would credit or price that run differently from an unfiltered read with no test noticing.
 *
 * This census walks src/ for every ledger write whose payload names `pr_url` or `cost_usd` and requires
 * each step to be listed or to carry a reason below. THREE WRITE IDIOMS are read, because one alone misses
 * real steps: `log*("<step>", {…})`, `log*(STEP_CONST, {…})`, and any object literal holding
 * `step: "<step>"` or `step: STEP_CONST` (the `appendLedger(…, {…})` payloads and the pure line builders
 * such as `costAnomalyLine`). A constant resolves through its `const NAME = "<step>"` declaration in src/.
 *
 * MEASURED 2026-10-04 on the live 60-day union (290,466 rows of the scanned and listed steps, 2,825 runs
 * with a `run.start`): ZERO runs reach `gatherRuns`' pr_url fallback (no `pr.opened`, no `verdict`, some
 * `pr_url` row), and of the steps exempted below only the five W1-T5526 cost steps and
 * `fix.instrument_entangled` ever appeared inside a run that has a `run.start`.
 */

const DONE_STEPS_PRICE_THE_RUN =
  "cost_usd only, outside DONE_STEPS: not read by gatherRuns since W1-T5526, which prices an unverdicted run from its worker rows";
const A_LANE_RUN_ID =
  "written under a lane's own run_id (SWEEP-, DAEMON-, DRAIN-, GARDEN-, FIX-, review-PR, dep-review-PR, APPROVE-, INBOX-, " +
  "ALERT-FIX-, ONBOARDING-, worker-smoke-, a CI run): only runTask, retro and triage ledger run.start, and gatherRuns skips a run without one";
const BEFORE_RUN_START =
  "written on a path that returns before its run ledgers run.start (a refused dispatch, a skipped retro), so gatherRuns skips that run";
const AFTER_PR_OPENED =
  "inside a worker run it is written only after that run's pr.opened row (review, fix rung, arming, hand-off, shadow, " +
  "follow-ups with a PR), and gatherRuns reads pr.opened before any fallback row";
const ANOTHER_RUNS_PR =
  "its pr_url names an earlier, already-merged PR, never this run's own: reading it would credit the run with a merge it did not make";
/** Each step the scan finds that the gardener deliberately does not read, and why. */
const EXEMPT: Readonly<Record<string, string>> = {
  // The five W1-T5526 removed from the read, and the other cost-only rows.
  "cost.anomaly": DONE_STEPS_PRICE_THE_RUN,
  "containment.probe": DONE_STEPS_PRICE_THE_RUN,
  "isolation.probe": DONE_STEPS_PRICE_THE_RUN,
  "risk_judge.decision": DONE_STEPS_PRICE_THE_RUN,
  "risk_judge.stop_checked": A_LANE_RUN_ID, // W1-T19073: a stop checked after its merge, under the sweep's run_id
  "risk_stop.rebuilt": A_LANE_RUN_ID, // W1-T19179: a confirmed stop sent back to be built again, under the sweep's run_id
  "risk_stop.drop_asked": A_LANE_RUN_ID, // W1-T19179: a task to withdraw after two rebuilds, under the sweep's run_id
  "risk_stop.overdue": A_LANE_RUN_ID, // W1-T19179: a stop that stood for two hours, under the sweep's run_id
  "risk_judge.exam_result": A_LANE_RUN_ID, // W1-T19189: what an exam round spent, under a RISK-JUDGE-EXAM- run_id
  "risk_judge.learned_checked": A_LANE_RUN_ID, // W1-T19191: the weekly questions to a learned judge, under the same kind of run_id
  "ci_judge.spend": DONE_STEPS_PRICE_THE_RUN,
  "budget.warning": DONE_STEPS_PRICE_THE_RUN,
  "pr.open_deferred_to_existing": DONE_STEPS_PRICE_THE_RUN, // W1-T5520: the run's restated total, its verdict row follows
  "fix.spawn_infra_blocked": DONE_STEPS_PRICE_THE_RUN,
  worker_smoke: DONE_STEPS_PRICE_THE_RUN,
  "sweep.plan_round.worker": DONE_STEPS_PRICE_THE_RUN,
  // W1-T12417: a judge shadow's decision request, under a `decision-<uuid>` run id; its pr_url names the judged PR.
  "decision.answered": A_LANE_RUN_ID,
  "queue_judge.prediction": A_LANE_RUN_ID, // W1-T17743: the queue-judge garden's row, under the daemon's run_id; its pr_url names the re-rank's landing
  "pr.left_to_person": A_LANE_RUN_ID, // W1-T18901: a PR the fleet leaves to a person, under its own run_id
  // The sweep.
  "main.repair.pr_unreadable": A_LANE_RUN_ID,
  "main-repair.pr_opened": A_LANE_RUN_ID,
  "main-repair.revert_pr_opened": A_LANE_RUN_ID,
  // W1-T10269: a reviewer-health shadow's would-be terminal, under the review's review-PR run id and renamed shadow.*.
  "review.shadow_verdict": A_LANE_RUN_ID,
  // W1-T12145 (operator ruling 2026-11-22): a calibration case and its scored result, under REVIEWER-CALIBRATION-<ts>.
  "review.calibration.case": A_LANE_RUN_ID,
  "wipetest.arm_pr_closed": A_LANE_RUN_ID, // W1-T16999: written under the wipe-test pair's WIPETEST-<ts> run_id, which ledgers no run.start
  "review.calibration.result": A_LANE_RUN_ID,
  "review.shadow_pair": A_LANE_RUN_ID, // W1-T15448: written under the sweep lane's run_id after a settled full review
  "review.shadow_pair.scored": A_LANE_RUN_ID, // W1-T15448: written under the sweep lane's run_id
  "model_trial.review_pair": A_LANE_RUN_ID, // W1-T17699: written under the sweep lane's run_id after a settled full review
  "review.status_restored": A_LANE_RUN_ID, // W1-T11729: written under the review lane run_id, after the status post succeeded
  "review.lane_aborted": A_LANE_RUN_ID, // W1-T13151: written under the review lane's own run_id when its signal aborted
  "main-repair.ratchet_pr_opened": A_LANE_RUN_ID,
  "main-repair.ratchet_pr_superseded": A_LANE_RUN_ID,
  "main-repair.ratchet_standing": A_LANE_RUN_ID,
  "sweep.absent_repush": A_LANE_RUN_ID,
  "sweep.action_failed": A_LANE_RUN_ID,
  "sweep.capped_host_gap_rereview": A_LANE_RUN_ID, // W1-T7837: a sweep-lane row; its run_id is the sweep pass
  "sweep.review_host_gap_rereview": A_LANE_RUN_ID, // W1-T7850: a sweep-lane row; its run_id is the sweep pass
  "sweep.stale_body_rereview": A_LANE_RUN_ID, // W1-T9124: queued under the sweep pass's run_id
  "sweep.own_task_record.refresh": A_LANE_RUN_ID, // W1-T9232: the once-per-PR branch refresh, under the sweep pass's run_id
  "sweep.armed_body_guarded": A_LANE_RUN_ID, // a sweep-lane row: an armed PR's edited body re-guarded
  "sweep.armed_stalled": A_LANE_RUN_ID,
  "sweep.check_requeued": A_LANE_RUN_ID,
  "sweep.coverage_ledger_cancel.claimed": A_LANE_RUN_ID, // W1-T17017: the once-per-head claim receipt, under the sweep pass's run_id
  "sweep.coverage_shard_rerun.claimed": A_LANE_RUN_ID, // W1-T17009: the once-per-head claim receipt, under the sweep pass's run_id
  "sweep.check_requeue.deferred": A_LANE_RUN_ID,
  "sweep.ci_gate_reaggregated": A_LANE_RUN_ID,
  "sweep.codeql_blocker.dispatch": A_LANE_RUN_ID,
  "code_scanning.fix_dispatch": A_LANE_RUN_ID, // W1-T5633: the code-scanning fix hand-off, under the sweep's deps.runId
  "sweep.credit_backfill": A_LANE_RUN_ID,
  "sweep.disposed": A_LANE_RUN_ID,
  "pr.terminal": A_LANE_RUN_ID, // W1-T5318: the sweep's terminal-row rung, under SWEEP-/DAEMON- run ids
  "sweep.escalation_closed": A_LANE_RUN_ID,
  "pr.closing_reference_defused": A_LANE_RUN_ID, // the arm path's body rewrite, under run_id closing-reference-guard
  "sweep.head_moved": A_LANE_RUN_ID, // W1-T5749: the act-time head guard, under SWEEP-/DAEMON- run ids
  "sweep.missing_task_trailer_repaired": A_LANE_RUN_ID,
  "sweep.post_fix_redriven": A_LANE_RUN_ID,
  "sweep.post_review.attempt": A_LANE_RUN_ID,
  "sweep.red_base_refresh.attempted": A_LANE_RUN_ID,
  "sweep.red_base_refresh.error": A_LANE_RUN_ID,
  "sweep.review_admitted": A_LANE_RUN_ID,
  "sweep.review_eligible": A_LANE_RUN_ID,
  "sweep.review_requeued": A_LANE_RUN_ID, // W1-T11847: the reviewer-code requeue names pr_url, under the sweep pass's run_id
  "sweep.review_setup_refused.escalated": A_LANE_RUN_ID, // W1-T13193: the held setup refusal's one escalation, under the sweep pass's run_id
  "sweep.owner_merge_wait.escalated": A_LANE_RUN_ID, // W1-T16846: the owner-wait issue marker, under the sweep pass's run_id
  "review.withheld_exhausted": A_LANE_RUN_ID, // W1-T13945: the rung-4 hold row, written under the sweep pass's run_id
  "sweep.review_rerun_contradiction": A_LANE_RUN_ID, // W1-T12994: a review the disposition asked for and its dedup refused, under the sweep pass's run_id
  "sweep.review_reuse_unreadable": A_LANE_RUN_ID, // the hydration receipt's own sweep-review-reuse- run id has no run.start
  "sweep.reviewer_freshness_probe": A_LANE_RUN_ID, // W1-T5771: the freshness re-probe, under SWEEP-/DAEMON- run ids
  "sweep.stale_red_redrive.attempted": A_LANE_RUN_ID,
  "sweep.stale_red_redrive.local_route": A_LANE_RUN_ID,
  "sweep.stale_red_redrive.released": A_LANE_RUN_ID,
  "sweep.update_branch.attempted": A_LANE_RUN_ID,
  "sweep.update_branch.pending_guard": A_LANE_RUN_ID,
  "sweep.update_branch.error": A_LANE_RUN_ID,
  "sweep.update_branch.skipped_not_open": A_LANE_RUN_ID, // W1-T15400: the full sweep slot's stand-down, under the sweep pass's run_id
  "automerge.hold_withdrawal": A_LANE_RUN_ID,
  "automerge.shadow_refused": A_LANE_RUN_ID,
  "refusal_amendment.drafted": A_LANE_RUN_ID,
  "plan_repair.dispatch": A_LANE_RUN_ID,
  // The daemon and drain.
  "daemon.block.awaiting_merge": A_LANE_RUN_ID,
  "daemon.block.independent_failure": A_LANE_RUN_ID,
  "daemon.block.parked": A_LANE_RUN_ID,
  "daemon.block.rearmed": A_LANE_RUN_ID,
  "daemon.blocked": A_LANE_RUN_ID,
  // W1-T11503: the freshness exit's unresolved direct-merge receipt, written by the daemon's own emitLog under its
  // DAEMON- lane run_id (never a worker run's), so no worker run's pricing or credit can read it.
  "daemon.direct_merge_unresolved": A_LANE_RUN_ID,
  "feedback.landing_review.failed": A_LANE_RUN_ID,
  "drain.blocked": A_LANE_RUN_ID,
  "drain.continued": A_LANE_RUN_ID,
  // Gardeners.
  "feedback.landing_sweep": A_LANE_RUN_ID,
  "machine_judge.landed": A_LANE_RUN_ID,
  "machine_judge.waiting": A_LANE_RUN_ID,
  "machine_judge.withdrawn": A_LANE_RUN_ID,
  "selector-shadow.miss_filed": A_LANE_RUN_ID,
  "selector-shadow.structural_filed": A_LANE_RUN_ID,
  "flake_incident.filed": A_LANE_RUN_ID, // W1-T6406: the flake-incident gardener's filing, under the garden's own run id
  "plan.shard_repair_opened": A_LANE_RUN_ID,
  "plan.shard_repair_skipped": A_LANE_RUN_ID,
  // W1-T14642: the plan gardener's ops plan landing receipt, under the garden pass's GARDEN-plan- run id; its pr_url names
  // the remudero-ops plan PR, never a worker run's own.
  "plan.ops_landing": A_LANE_RUN_ID,
  "test.pass": A_LANE_RUN_ID,
  // Command lanes: review, dep-review, approve/inbox, alert-fix, onboarding, the CI mutation ratchet.
  "manual.completed": "rebuild credit uses its own rebuild-credit run_id with no run.start, so gatherRuns skips it",
  "automerge.capped_override_granted": A_LANE_RUN_ID,
  "automerge.risk_override_observed": A_LANE_RUN_ID,
  "dep-review.arm_unreachable": A_LANE_RUN_ID,
  "dep-review.decided": A_LANE_RUN_ID,
  "dep-review.hold_reconcile_failed": A_LANE_RUN_ID,
  "dep-review.node_pin_refused": A_LANE_RUN_ID,
  "dep-review.node_pin_synced": A_LANE_RUN_ID,
  "dep-review.migrate.capture_failed": A_LANE_RUN_ID,
  "dep-review.migrate.closed": A_LANE_RUN_ID,
  "dep-review.migrate.completed": A_LANE_RUN_ID,
  "dep-review.migrate.feedback_captured": A_LANE_RUN_ID,
  "dep-review.migrate.ignore_commented": A_LANE_RUN_ID,
  "dep-review.migrate.incomplete": A_LANE_RUN_ID,
  "approve.join_body_refreshed": A_LANE_RUN_ID,
  "approve.join_body_stale": A_LANE_RUN_ID,
  "approve.join_skipped": A_LANE_RUN_ID, // W1-T9161: names the PR it did not join, under the APPROVE- run id
  "ratify.approved": A_LANE_RUN_ID,
  "alert-fix.acceptance_check_error": A_LANE_RUN_ID,
  "alert-fix.acceptance_defect": A_LANE_RUN_ID,
  "alert-fix.pr_opened": A_LANE_RUN_ID,
  "onboarding.go_live_requested": A_LANE_RUN_ID,
  "mutation.ratchet_verdict": A_LANE_RUN_ID,
  // Returns before run.start.
  "dispatch.refused_already_merged": BEFORE_RUN_START,
  "daemon.merge_credit_correction": BEFORE_RUN_START,
  "retro.skipped_open_pr": BEFORE_RUN_START,
  // After the run's own pr.opened.
  "automerge.rate_limit_refused": AFTER_PR_OPENED,
  "fix.instrument_entangled": AFTER_PR_OPENED,
  "fix.prerequisite_opened": AFTER_PR_OPENED,
  "followup_write_suppressed": AFTER_PR_OPENED,
  "review.cannot_evaluate_escalated": AFTER_PR_OPENED,
  "review.reviewer_freshness_unreadable_at_start": A_LANE_RUN_ID, // rmd review's own review-PR run id
  "review.cross_lab_reviewer": A_LANE_RUN_ID, // rmd review's own review-PR run id: the reviewer's lab preference
  "review.skipped_closed_before_review": A_LANE_RUN_ID, // rmd review's own review-PR run id
  "review.reviewer.skipped": A_LANE_RUN_ID, // W1-T9232: the own-task-record-missing skip, under rmd review's review-PR run id
  "review.proof_execution": A_LANE_RUN_ID, // W1-T18395: written under rmd review's own review-PR run id
  "review.proof_phase": A_LANE_RUN_ID, // W1-T18395: written under rmd review's own review-PR run id
  "review.diff_local_fallback": AFTER_PR_OPENED,
  "review.diff_unreadable": AFTER_PR_OPENED,
  "review.finding": AFTER_PR_OPENED,
  "review.plan_lint_retry": AFTER_PR_OPENED, // W1-T11390: an explicit retry of a review that already ran
  "review.reviewer.rerun": AFTER_PR_OPENED, // signal retry spend is read by review calibration, after the review's PR opened
  "review.post_failed": AFTER_PR_OPENED,
  "review.posted_reappended": AFTER_PR_OPENED,
  "review.skipped_closed_lifecycle": AFTER_PR_OPENED,
  "review.run_threw": AFTER_PR_OPENED, // W1-T15804: the ending row of a review that threw after its claim; the PR is already open
  "review.verdict_conflict": AFTER_PR_OPENED,
  "review.verdict_settled": AFTER_PR_OPENED, // W1-T15413: a failing semantic sample re-asked inside a review
  "run.handoff_declined": AFTER_PR_OPENED,
  "shadow.verdict": AFTER_PR_OPENED,
  // Another run's PR.
  "dispatch.rerun_override": ANOTHER_RUNS_PR,
};

const PRICED = /\b(?:pr_url|cost_usd)\b/;
const STEP_NAME = "[A-Za-z0-9_.:-]+";
const CONST_NAME = "[A-Z][A-Z0-9_]*";

/** The text from `open` (an opening `(` or `{`) through its matching close, matched by depth. */
function balanced(text: string, open: number): string {
  const [up, down] = text[open] === "(" ? ["(", ")"] : ["{", "}"];
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === up) depth++;
    else if (text[i] === down && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** The innermost object literal enclosing `at`: walk back to its unmatched `{`, then forward to its `}`. */
function enclosingObject(text: string, at: number): string {
  let depth = 0;
  for (let i = at; i >= 0; i--) {
    if (text[i] === "}") depth++;
    else if (text[i] === "{" && depth-- === 0) return balanced(text, i);
  }
  return "";
}

/** Every step a source tree writes to the ledger with `pr_url` or `cost_usd` in the same payload, mapped
 *  to the files that write it. `sources` maps a path to its text. */
export function stepsWrittenWithAPrice(sources: ReadonlyMap<string, string>): Map<string, Set<string>> {
  const constants = new Map<string, Set<string>>();
  for (const text of sources.values()) {
    for (const m of text.matchAll(new RegExp(`\\bconst (${CONST_NAME})\\s*(?::\\s*string\\s*)?=\\s*(["'])(${STEP_NAME})\\2`, "g"))) {
      constants.set(m[1], (constants.get(m[1]) ?? new Set()).add(m[3]));
    }
  }
  const found = new Map<string, Set<string>>();
  const add = (steps: Iterable<string>, file: string) => {
    for (const step of steps) found.set(step, (found.get(step) ?? new Set()).add(file));
  };
  const resolve = (literal: string | undefined, name: string | undefined): Iterable<string> =>
    literal !== undefined ? [literal] : (constants.get(name!) ?? []);
  for (const [file, text] of sources) {
    // These exact adapters forward to the same ledger sink. Do not treat arbitrary
    // business/report methods elsewhere as ledger writes or drop their old exemptions.
    const adapters = file === "src/lib/daemon.ts" ? "|(?<![\\w$.])(?:report|reporting\\.report)"
      : file === "src/lib/drain.ts" ? "|(?<![\\w$.])settledLog" : "";
    const logCall = new RegExp(`(?:\\blog\\w*${adapters})\\(\\s*(?:(["'])(${STEP_NAME})\\1|(${CONST_NAME}))\\s*,`, "g");
    for (const m of text.matchAll(logCall)) {
      if (PRICED.test(balanced(text, text.indexOf("(", m.index)))) add(resolve(m[2], m[3]), file);
    }
    const stepKey = new RegExp(`\\bstep:\\s*(?:(["'])(${STEP_NAME})\\1|(${CONST_NAME})\\b)`, "g");
    for (const m of text.matchAll(stepKey)) {
      if (PRICED.test(enclosingObject(text, m.index))) add(resolve(m[2], m[3]), file);
    }
  }
  return found;
}

function srcTree(dir: string, out = new Map<string, string>()): Map<string, string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) srcTree(path, out);
    else if (path.endsWith(".ts")) out.set(path, readFileSync(path, "utf8"));
  }
  return out;
}

let scanned: Map<string, Set<string>> | undefined;
const srcPricedSteps = (): Map<string, Set<string>> => (scanned ??= stepsWrittenWithAPrice(srcTree("src")));

test("W1-T11503 criterion 3: the priced-step census accounts for the direct-merge receipt", () => {
  const found = srcPricedSteps();
  assert.ok(found.has("daemon.direct_merge_unresolved"), "the census finds the freshness exit's direct-merge receipt");
  assert.equal(EXEMPT["daemon.direct_merge_unresolved"], A_LANE_RUN_ID,
    "the daemon's direct-merge receipt has its reasoned lane-run exemption");
  // Positive control: the known members, and one step per idiom, so a scanner that finds nothing fails.
  for (const known of ["pr.opened", "implement.done", "cost.anomaly", "verdict.merged", "refusal_amendment.drafted"]) {
    assert.ok(found.has(known), `the census reads ${known} out of src`);
  }
  const listed = new Set(CONFIG_GARDEN_LEDGER_STEPS);
  const unaccounted = [...found]
    .filter(([step]) => !listed.has(step) && !Object.hasOwn(EXEMPT, step))
    .map(([step, files]) => `${step} (${[...files].sort().join(", ")})`);
  assert.deepEqual(
    unaccounted,
    [],
    "a step written with pr_url or cost_usd is dropped by the config gardener's filtered read unless it is in " +
      "CONFIG_GARDEN_LEDGER_STEPS (src/lib/config-gardener.ts) or exempted with a reason in this census",
  );
});

test("every exemption names a step the census still finds and the gardener does not read", () => {
  const found = srcPricedSteps();
  const listed = new Set(CONFIG_GARDEN_LEDGER_STEPS);
  assert.deepEqual(Object.keys(EXEMPT).filter((step) => !found.has(step)), [], "a stale exemption: the scan no longer finds the step");
  assert.deepEqual(Object.keys(EXEMPT).filter((step) => listed.has(step)), [], "an exemption for a step the gardener reads");
  assert.ok(Object.values(EXEMPT).every((reason) => reason.length > 40), "every exemption gives its reason");
});

test("sweep review telemetry does not change the config gardener's gathered runs", () => {
  const worker: LedgerRecord[] = [
    { run_id: "worker", task_id: "T-1", step: "run.start", type: "implement" },
    { run_id: "worker", step: "implement.done", cost_usd: 2, num_turns: 3 },
    { run_id: "worker", step: "pr.opened", pr_url: "https://github.com/fixture/repo/pull/1" },
  ];
  const telemetry: LedgerRecord[] = [
    "sweep.review_eligible", "sweep.review_admitted", "sweep.post_review.attempt",
    "sweep.update_branch.pending_guard", "sweep.stale_body_rereview",
  ].map(step => ({
    run_id: "SWEEP-1", task_id: "T-1", step, pr_url: "https://github.com/fixture/repo/pull/2",
  }));
  telemetry.unshift({
    run_id: "sweep-review-reuse-1", task_id: "SWEEP", lane: "sweep",
    step: "sweep.review_reuse_unreadable", pr_number: 2,
    pr_url: "https://github.com/fixture/repo/pull/2", head_sha: "head", reason: "compare denied",
  });
  const rows = [...worker, ...telemetry];
  const filtered = rows.filter(row => CONFIG_GARDEN_LEDGER_STEPS.includes(String(row.step)));
  assert.equal(filtered.length, worker.length, "sweep receipts stay outside the worker pricing read");
  const unfilteredRuns = gatherRuns(rows);
  assert.equal(unfilteredRuns.length, 1, "positive control: the worker run is still gathered");
  assert.equal(unfilteredRuns[0]!.prUrl, worker[2]!.pr_url);
  assert.equal(unfilteredRuns[0]!.costUsd, 2);
  assert.deepEqual(gatherRuns(filtered), unfilteredRuns);
  assert.equal(gatherRuns([
    { run_id: telemetry[0]!.run_id, task_id: "SWEEP", step: "run.start" }, ...telemetry,
  ])[0]!.prUrl, telemetry[0]!.pr_url, "a lane with run.start would make the exemption unsafe");
});

test("closed review skips preserve the config gardener's gathered runs", () => {
  const prUrl = "https://github.com/fixture/repo/pull/1";
  const worker: LedgerRecord[] = [
    { run_id: "worker", task_id: "T-1", step: "run.start", type: "implement" },
    { run_id: "worker", step: "implement.done", cost_usd: 2, num_turns: 3 },
    { run_id: "worker", step: "pr.opened", pr_url: prUrl },
  ];
  for (const reason of ["pr_merged", "pr_closed"]) {
    const rows: LedgerRecord[] = [...worker,
      { run_id: "worker", step: "review.skipped_closed_lifecycle", pr_url: prUrl, reason },
      { run_id: "review-PR1", step: "review.skipped_closed_lifecycle", pr_url: prUrl, reason },
    ];
    const gathered = gatherRuns(rows);
    assert.equal(gathered.length, 1, "the independent review lane has no run.start");
    assert.equal(gathered[0]!.prUrl, prUrl, "the worker's pr.opened remains its credit source");
    assert.equal(gathered[0]!.costUsd, 2);
    assert.deepEqual(gatherRuns(rows.filter(row => CONFIG_GARDEN_LEDGER_STEPS.includes(String(row.step)))), gathered);
  }
});

test("the census reads each write idiom and ignores an unpriced or total-only row", () => {
  const found = stepsWrittenWithAPrice(new Map([
    ["a.ts", [
      `log("a.literal_log", { pr_url: url, n: f(1, (2)) });`,
      `deps.log("a.unpriced", { reason: "x" });`,
      `log("a.total_only", { total_cost_usd: 3 });`,
      `appendLedger(p, { run_id: id, step: "a.appended", nested: { k: 1 }, cost_usd: 0 });`,
      `appendLedger(p, { run_id: id, step: "a.appended_unpriced" }); const row = { pr_url: url };`,
    ].join("\n")],
    ["b.ts", [
      `export const B_STEP = "b.constant_object";`,
      `const B_LOG_STEP: string = "b.constant_log";`,
      `export function line(f) { return { run_id: f.runId, step: B_STEP, ...(f.url ? { pr_url: f.url } : {}) }; }`,
      `log(B_LOG_STEP, { cost_usd: 0.1 });`,
    ].join("\n")],
  ]));
  assert.deepEqual([...found.keys()].sort(), ["a.appended", "a.literal_log", "b.constant_log", "b.constant_object"]);
  assert.deepEqual([...found.get("b.constant_object")!], ["b.ts"]);
});

test("the priced-step census sees owned settlement adapters but not unrelated reporters", () => {
  const found = stepsWrittenWithAPrice(new Map([
    ["src/lib/daemon.ts", `report("daemon.blocked", { pr_url: url }); reporting.report("daemon.block.parked", { pr_url: url }); other.report("business.not.ledger", { cost_usd: 1 }); other.reporting.report("nested.not.ledger", { pr_url: url });`],
    ["src/lib/drain.ts", `settledLog("drain.continued", { pr_url: url }); settledLog("drain.blocked", { reason: "unpriced" });`],
    ["src/lib/unrelated.ts", `report("not.a.ledger", { cost_usd: 1 }); reporting.report("also.not.a.ledger", { pr_url: url });`],
  ]));
  assert.deepEqual([...found.keys()].sort(), ["daemon.block.parked", "daemon.blocked", "drain.continued"]);
  assert.deepEqual([...found.get("daemon.blocked")!], ["src/lib/daemon.ts"]);
});

test("W1-T11756 criterion 1: the config garden's bounded ledger read requests the history-guard receipt step", () => {
  const requested: Array<string | readonly string[] | undefined> = [];
  const rows = readConfigGardenLedgerRows("state", ((_dir: string, opts: { step?: string | readonly string[] }) => {
    requested.push(opts.step);
    return { ok: true, rows: [{ step: "review.history_guarded" }], unread: [] };
  }) as never);
  assert.equal(requested.length, 1, "the adapter reads the union once");
  assert.ok(Array.isArray(requested[0]) && (requested[0] as string[]).includes("review.history_guarded"), "the receipt step is in the requested step set");
  assert.deepEqual(rows, [{ step: "review.history_guarded" }], "the adapter returns the rows the reader gave");
  assert.ok(!Object.hasOwn(EXEMPT, "review.history_guarded"), "the listed step carries no census exemption");
});
