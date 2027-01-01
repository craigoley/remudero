// @census-reads: src/ test/ledger-rotation.test.ts — all literal step readers, the ledger source it copies and mutates, and its own text.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  copyFileSync,
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import {
  DECISION_RELEVANT_LEDGER_STEPS,
  DISPATCH_PICK_SCORED_STEP,
  LedgerLine,
  MAX_RETAINED_LINES_PER_STEP,
  appendLedger,
  ledgerExceedsRotationCeiling,
  rotateLedger,
} from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { dispatchClaimRef, reclaimSilentDispatchClaim, type DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { settleRunChildBacklog } from "#src/lib/run-child.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildQueueJudgeSources, queueJudgeInventory } from "#src/lib/queue-judge-gardener.js";
import { OPENWEIGHT_MAX_COMPLETION_TOKENS } from "#src/lib/worker-provider.js";
import { dispatchesWithoutNewOwnedPr, isDispatchBreakerTripped, readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runCreditBackfill, runSweep, type OpenPrView } from "#test/helpers/sweep-test.js";
import * as sweepModule from "#test/helpers/sweep-test.js";
import { escalateCircuitBreak, deriveStrikeHistory } from "#src/run-task.js";
import type { Task } from "#src/lib/plan.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { isRatifiedInLedger } from "#src/lib/inbox.js";
import { priorEscalatedAlertIds } from "#src/lib/ops.js";
import { alreadyFiledForSignature } from "#src/lib/coverage-improvement.js";
import { parseWhitelistedProof, narrowNameFilteredArgs, REVIEW_CLAIM_SETTLING_STEPS } from "#src/lib/review.js";
import { pendingClaimHeldByAnotherRun } from "#src/cli/commands/review.js";
import { verifyStalledTask, type StallEvidence } from "#src/lib/stall-verifier.js";
import { affectedSelectionOrFull, readAffectedSuitesInput } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { aggregateByClass, gatherRuns, parseLedger, readRetroLedgerNdjson } from "#src/lib/retro.js";

// ── W1-T209: "the ledger grows unbounded with no archival, and any rotation that hides a
// decision-relevant line silently zeroes the dispatch breaker it also backs" (RECON R-9,
// coupled to R-16). rotateLedger (src/lib/ledger.ts) is the fix: archive the full history to
// a dated roll, verbatim, then keep ONLY the decision-relevant tail live — the lines the
// dispatch breaker, sweep dedup, and credit-backfill actually consult. THE ACCEPTANCE TEST IS
// THE BREAKER, NOT THE FILE SIZE — see test/breaker-survives-rotation.test.ts for the load-
// bearing before/after invariant; this file covers the ceiling detection, the decision-
// relevant-step survival, and sweep's own dedup surviving a rotation. ─────────────────────

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "rmd-ledger-rotation-"));
}

/** Reads a `rotateLedger` archive back as text regardless of which form it landed in (W1-T2482:
 *  a rotation now gzips its archive by default, so `result.archivePath` ends `.ndjson.gz`) —
 *  every assertion below is about which lines survived rotation, not which bytes are on disk. */
function readArchiveContent(path: string): string {
  const buf = readFileSync(path);
  return (path.endsWith(".gz") ? gunzipSync(buf) : buf).toString("utf8");
}

function noiseLine(n: number): string {
  // Realistic high-frequency, no-decision-consequence traffic (ci.polling/pr.polling —
  // exactly what plan/tasks.yaml's design note calls "everything else... archivable"),
  // padded so a handful of these alone can cross a small test ceiling.
  return JSON.stringify({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) });
}

/** Pad with enough noise to force a real rotation. The count comes from `ceiling` and the noise line's own size, never a fixed
 *  number: a core line carries the machine's name and the process id, so its size differs between machines (W1-T2697). */
function padPastCeiling(ledgerPath: string, ceiling: number): void {
  const paddingIterations = Math.ceil(ceiling / (noiseLine(0).length + 1)) + 50;
  writeFileSync(ledgerPath, Array.from({ length: paddingIterations }, (_, n) => noiseLine(n) + "\n").join(""), { flag: "a" });
}

test("W1-T20574 criterion 1: rotation preserves retro turn and output-token inputs", async (t) => {
  const dir = ownedFixtureDir(t, "retro-completion-retention").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const runCount = Math.floor(MAX_RETAINED_LINES_PER_STEP / 2) + 1;
  const ts = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
  for (let i = 0; i < runCount; i++) {
    const identity = { run_id: `run-${i}`, task_id: `W1-ROTATION-${i}`, ts };
    const rows = [
      { step: "run.start", type: "implement", task_class: "docs" },
      { step: "recon.done", attempt: 1, num_turns: 2, tokens: { output: 20 } },
      { step: "recon.done", attempt: 2, num_turns: 3, tokens: { output: 30 } },
      { step: "implement.done", num_turns: 5, tokens: { output: 50 } },
      { step: "implement.resumed", num_turns: 7, tokens: { output: 70 } },
      { step: "verdict", verdict: "merged", cost_usd: 4 },
    ];
    for (const row of rows) appendLedger(ledgerPath, { ...identity, ...row }, { ceilingBytes: Number.MAX_SAFE_INTEGER });
  }
  const before = aggregateByClass(gatherRuns(parseLedger(readFileSync(ledgerPath, "utf8"))));
  assert.equal(before[0].avgTurns, 17);
  assert.equal(before[0].totalOutputTokens, runCount * 170);
  const ceiling = statSync(ledgerPath).size * 2;
  padPastCeiling(ledgerPath, ceiling);
  for (let rotation = 0; rotation < 2; rotation++) {
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: ceiling, smoothingWindowMs: 0 }).rotated, true);
    const live = readFileSync(ledgerPath, "utf8");
    assert.ok(!parseLedger(live).some((row) => row.step === "ci.polling"));
    assert.deepEqual(aggregateByClass(gatherRuns(parseLedger(live))), before);
    const read = await readRetroLedgerNdjson(dir, { maxRows: parseLedger(live).length });
    assert.deepEqual(aggregateByClass(gatherRuns(parseLedger(read.ndjson))), before);
    if (rotation === 0) padPastCeiling(ledgerPath, ceiling);
  }
});

test("the padding passes a ceiling measured on a machine with a long name", (t) => {
  const ledgerPath = join(ownedFixtureDir(t, "long-machine-name").dir, "ledger.ndjson");
  for (let i = 0; i < 60; i++) {
    appendLedger(ledgerPath, { run_id: `p${i}`, task_id: "W1-LONG-NAME", step: "run.start", marker: i } as LedgerLine,
      { ceilingBytes: Number.MAX_SAFE_INTEGER, identity: () => "h".repeat(63) });
  }
  const ceiling = statSync(ledgerPath).size * 4;
  assert.equal(ledgerExceedsRotationCeiling(ledgerPath, ceiling), false);
  padPastCeiling(ledgerPath, ceiling);
  assert.equal(ledgerExceedsRotationCeiling(ledgerPath, ceiling), true);
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: ceiling }).rotated, true);
  assert.equal(readLedgerLines(ledgerPath).filter((line) => line.step === "run.start").length, 60);
});

test("rotation keeps the newest dispatch.claim_unrenewed row for a held sha", (t) => {
  const dir = ownedFixtureDir(t, "claim-unrenewed-retained").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const ref = dispatchClaimRef("W1-HELD");
  const rows = ["older", "newest"].map((reason, i) => ({
    run_id: `judge-${i}`, task_id: "W1-HELD", step: "dispatch.claim_unrenewed", ref, sha: "held-sha",
    ts: new Date(Date.now() - (2 - i) * 60_000).toISOString(), reason,
  }));
  writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n" + noiseBlock(300));

  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 4_000 }).rotated, true);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("dispatch.claim_unrenewed"));
  const live = readLedgerLines(ledgerPath);
  assert.equal(live.findLast((row) => row.step === "dispatch.claim_unrenewed" && row.ref === ref && row.sha === "held-sha")?.reason, "newest");
  assert.ok(!live.some((row) => row.step === "ci.polling"), "positive control: ordinary rows were archived");
});

test("a silent claim is ledgered unrenewed once per sha across a rotation", async (t) => {
  const dir = ownedFixtureDir(t, "claim-unrenewed-dedup").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const taskId = "W1-SILENT";
  const now = Date.now();
  const hour = 60 * 60_000;
  writeFileSync(ledgerPath, [
    { run_id: "measured", task_id: "W1-MEASURED", step: "dispatch.claim", outcome: "created", ts: new Date(now - 3 * hour).toISOString() },
    { run_id: "measured", task_id: "W1-MEASURED", step: "verdict", verdict: "merged", ts: new Date(now - 2 * hour).toISOString() },
  ].map((row) => JSON.stringify(row)).join("\n") + "\n");
  let sha = "a".repeat(40);
  const reserver: DispatchClaimReserverAsync = {
    holder: () => sha,
    anchorMessage: () => `rmd-dispatch claim 4242@foreign-holder ${new Date(now - 1.5 * hour).toISOString()}`,
    mintAnchor: () => assert.fail("an unrenewed claim is kept"),
    attempt: () => assert.fail("an unrenewed claim is kept"),
    drop: () => assert.fail("an unrenewed claim is kept"),
  };
  const reports: Record<string, unknown>[] = [];
  const deps = {
    stateDir: dir, clock: fixedClock(now), localHost: "judging-host",
    run: async (args: string[]) => {
      assert.deepEqual(args, ["ls-remote", "origin", `refs/heads/run-${taskId}-*`]);
      return { status: 0, stdout: "", stderr: "" };
    },
    log: (step: string, fields: Record<string, unknown>) => {
      reports.push({ step, ...fields });
      appendLedger(ledgerPath, { run_id: "judge", task_id: taskId, step, ...fields });
    },
  };
  assert.equal((await reclaimSilentDispatchClaim(taskId, reserver, deps)).verdict, "unrenewed");
  assert.equal(reports.length, 1, "positive control: the producer logged the silent claim");
  assert.equal(reports[0]?.step, "dispatch.claim_unrenewed");
  assert.equal(reports[0]?.sha, sha);
  writeFileSync(ledgerPath, noiseBlock(300), { flag: "a" });
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 4_000 }).rotated, true);
  assert.equal(readLedgerLines(ledgerPath).filter((row) => row.step === "dispatch.claim_unrenewed" && row.sha === sha).length, 1,
    "the producer's dedup receipt survives in the live core");

  assert.equal((await reclaimSilentDispatchClaim(taskId, reserver, deps)).verdict, "unrenewed");
  assert.equal(reports.length, 1, "the default union reader suppresses a second report for the same sha");
  sha = "b".repeat(40);
  assert.equal((await reclaimSilentDispatchClaim(taskId, reserver, deps)).verdict, "unrenewed");
  assert.equal(reports.length, 2, "a different holder sha still gets its own report");
  assert.equal(reports[1]?.sha, sha);
});

test("dispatch.claim_unrenewed retention is capped at the newest MAX_RETAINED_LINES_PER_STEP rows", (t) => {
  const dir = ownedFixtureDir(t, "claim-unrenewed-cap").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 50 }, (_, i) => ({
    run_id: `judge-${i}`, task_id: `W1-HELD-${i}`, step: "dispatch.claim_unrenewed",
    ref: dispatchClaimRef(`W1-HELD-${i}`), sha: i.toString(16).padStart(40, "0"),
    ts: new Date(Date.UTC(2020, 0, 1) + i * 60_000).toISOString(),
  }));
  const core = rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
  const ceilingBytes = Buffer.byteLength(core) + 1;
  writeFileSync(ledgerPath, core + noiseBlock(1_000));
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes }).rotated, true);

  const retained = readLedgerLines(ledgerPath).filter((row) => row.step === "dispatch.claim_unrenewed");
  assert.equal(retained.length, MAX_RETAINED_LINES_PER_STEP);
  assert.deepEqual(retained.map((row) => row.sha), rows.slice(-MAX_RETAINED_LINES_PER_STEP).map((row) => row.sha),
    "only the oldest excess rows are dropped, with no age window on the retained rows");
});

// The old "thirteen-file" census actually lists twelve (also recorded by W1-T18819).
// Keep every one as a floor; the falsifier below now discovers all src/**/*.ts readers.
const consumerFiles = [
  "src/lib/status.ts",
  "src/run-task.ts",
  "src/lib/sweep.ts",
  "src/lib/inbox.ts",
  "src/lib/ops.ts",
  "src/lib/drain.ts",
  "src/lib/review.ts",
  "src/lib/stall-verifier.ts",
  "src/lib/restart-cycle.ts",
  "src/lib/headroom-recovery.ts", // W1-T14450: buildHeadroomRecoveryCandidates skips escalations a daemon.headroom_reserve.retired row closed.
  "src/lib/plan.ts", // W1-T13940: newestLedgerTaskAnswer releases a needs_input task from a panel.question_answered row.
  "src/lib/main-health-rung.ts",
];

const verifiedDisplayOnly = new Set(["recon.done", "implement.resumed", "implement.done"]);

// W1-T18819 residue, rechecked against this tree. Render-only retention and later literal
// readers are named too: this falsifier requires DECISION_RELEVANT_LEDGER_STEPS membership.
// Shrink this baseline when a membership decision lands or a reader disappears. Never
// regenerate it to accept growth: a new exception needs an explicit operator-reviewed diff.
const LEDGER_RESIDUE_BASELINE: Readonly<Record<string, {
  readers: readonly string[];
  reason: string;
  membershipDecision: string;
}>> = {
  "aa_prospective.decision": {
    readers: ["src/lib/benchmark-aa-readiness.ts"],
    reason: "An admitted task reads as not yet run.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "aa_prospective.pair": {
    readers: ["src/lib/benchmark-aa-readiness.ts"],
    reason: "A paired task looks orphaned or unrun to the readiness report.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "alert-lane.dispatched": {
    readers: ["src/lib/alert-lane.ts"],
    reason: "The same alert is dispatched to a second fix run.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "approve.release_refused": {
    readers: ["src/lib/approval-jobs.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "approve.shards_written": {
    readers: ["src/lib/inbox-replay.ts"],
    reason: "A filed proposal is counted as never filed.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "automerge.direct_merge_preflight_refused": {
    readers: ["src/lib/arm-auto-merge.ts", "src/lib/flow-gardener.ts"],
    reason: "The refusal is recorded and said again for the same head.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "automerge.plan_pr_held": {
    readers: ["src/lib/arm-auto-merge.ts"],
    reason: "The sweep no longer sees the PR as held, and the unknown-mergeability clock restarts at zero so the operator escalation is deferred.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "automerge.plan_pr_mergeability_unknown_escalated": {
    readers: ["src/lib/arm-auto-merge.ts"],
    reason: "The same head is escalated to the operator again.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "backlog.scorecard": {
    readers: ["src/lib/queue-judge-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "board_review.ran": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "branch.update_requested": {
    readers: ["src/lib/flow-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "campaign.promoted": {
    readers: ["src/lib/campaign-progress.ts", "src/lib/campaigns.ts"],
    reason: "Campaign progress and promotion dedup read the promotion receipt.",
    membershipDecision: "decide decision retention versus archive coverage for promotion dedup",
  },
  "campaign.shadow_pass": {
    readers: ["src/lib/campaign-progress.ts", "src/lib/campaigns.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "campaign.shard": {
    readers: ["src/lib/campaign-progress.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "cash_trial.decided": {
    readers: ["src/lib/cash-trial.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ci-friction.remedy_below_ladder": {
    readers: ["src/lib/ci-friction-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ci-friction.remedy_escalated": {
    readers: ["src/lib/ci-friction-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ci-friction.remedy_in_ladder": {
    readers: ["src/lib/ci-friction-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ci-friction.remedy_released": {
    readers: ["src/lib/ci-friction-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ci-friction.scorecard": {
    readers: ["src/lib/ci-friction-gardener.ts", "src/lib/gardener-overseer.ts", "src/lib/goals.ts", "src/lib/prevention-source-evidence.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "cli.completed": {
    readers: ["src/lib/operator-interventions.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "cli.invoked": {
    readers: ["src/lib/analytics-route.ts", "src/lib/bakeoff-trigger.ts", "src/lib/fleet-liveness.ts", "src/lib/operator-interventions.ts", "src/lib/routing-quarantine-resolution.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "codex_experiment.assignment": {
    readers: ["src/lib/routing-experiments.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "codex_experiment.excluded": {
    readers: ["src/lib/routing-experiments.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "codex_experiment.receipt": {
    readers: ["src/lib/routing-experiments.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "complete": {
    readers: ["src/lib/plan-task-move-janitor.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "console.ceiling_override_written": {
    readers: ["src/lib/account-usage.ts"],
    reason: "Usage view reads override history; current policy comes from the override file.",
    membershipDecision: "confirm render retention suffices",
  },
  "console.kick_dispatched": {
    readers: ["src/lib/recent-projection.ts"],
    reason: "Recent projection labels a dispatched operator kick, currently render-retained.",
    membershipDecision: "confirm render retention suffices",
  },
  "console.kick_refused": {
    readers: ["src/lib/recent-projection.ts"],
    reason: "Recent projection labels a refused operator kick, currently render-retained.",
    membershipDecision: "confirm render retention suffices",
  },
  "contributor_disposition.shadow": {
    readers: ["src/lib/flow-gardener.ts"],
    reason: "None: the view reads the archives.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "copy": {
    readers: ["src/lib/plan-task-move.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "daemon.alive": {
    readers: ["src/lib/doctor.ts"],
    reason: "Doctor judges the phase history without the rotated beats.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "daemon.boot_first_dispatch": {
    readers: ["src/lib/status-board.ts"],
    reason: "None: the view reads the archives.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "daemon.cost_governor": {
    readers: ["src/lib/account-usage.ts"],
    reason: "Usage view reads the cost governor heartbeat, retained only for rendering.",
    membershipDecision: "confirm render retention suffices",
  },
  "daemon.freshness_drain.started": {
    readers: ["src/lib/run-child.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.freshness_not_stale": {
    readers: ["src/lib/human-gate.ts", "src/lib/now-view.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.headroom.degraded": {
    readers: ["src/lib/status-board.ts"],
    reason: "Status board reads degraded headroom samples, currently render-retained.",
    membershipDecision: "confirm render retention suffices",
  },
  "daemon.iteration": {
    readers: ["src/lib/daemon.ts", "src/lib/escalation-catalogue.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.lane_failed": {
    readers: ["src/lib/daemon.ts"],
    reason: "Parks are forgotten and the consecutive-failure count restarts.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "daemon.memory": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "A lifetime whose boot aged out loses its heap evidence.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "daemon.memory_drain.started": {
    readers: ["src/lib/run-child.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.memory_governor": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.memory_policy": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "A lifetime whose boot aged out loses its policy evidence.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "daemon.memory_pressure": {
    readers: ["src/lib/stuck-state-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.paths": {
    readers: ["src/lib/progress-watchdog.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.pause": {
    readers: ["src/lib/efficiency-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.process.exit": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "An ended process is classified as abnormal for lack of its exit row.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "daemon.pulse": {
    readers: ["src/lib/progress-watchdog.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.queue_governor": {
    readers: ["src/lib/account-usage.ts", "src/lib/escalation-catalogue.ts"],
    reason: "Usage and escalation views read the queue governor heartbeat, retained only for rendering.",
    membershipDecision: "decide whether the escalation reader needs decision retention",
  },
  "daemon.start": {
    readers: ["src/lib/fleet-liveness.ts", "src/lib/run-child-mode.ts"],
    reason: "Fleet liveness and run-child evidence read daemon starts, currently render-retained.",
    membershipDecision: "decide whether these liveness readers need decision retention",
  },
  "daemon.sweep.abandoned": {
    readers: ["src/lib/progress-watchdog.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.sweep.settled": {
    readers: ["src/lib/progress-watchdog.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.sweep.started": {
    readers: ["src/lib/progress-watchdog.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.target": {
    readers: ["src/lib/escalation-catalogue.ts", "src/lib/flow-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "daemon.tick": {
    readers: ["src/lib/efficiency-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "decision.answered": {
    readers: ["src/lib/field-trials-decision-models.ts", "src/lib/judge-calibration.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "deploy.ok": {
    readers: ["src/lib/reader-agreement.ts", "src/lib/state-reconciler.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "dispatch.expedite_past_wip_settled": {
    readers: ["src/lib/retro.ts"],
    reason: "Retro groups the settlement receipt with its build run.",
    membershipDecision: "decide decision retention versus archive coverage for settlement grouping",
  },
  "dispatch.indeterminate": {
    readers: ["src/lib/status-board.ts"],
    reason: "None: the view reads the archives.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "dispatch.lane_target": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "dispatch.lane_target_held": {
    readers: ["src/lib/escalation-catalogue.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "dispatch.ops_catalog_held": {
    readers: ["src/lib/stuck-state-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "dispatch.refused_already_merged": {
    readers: ["src/lib/daemon.ts", "src/lib/dispatch-value.ts"],
    reason: "A refused already-merged result is not recognised.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "dispatch.rerun_override": {
    readers: ["src/lib/dispatch-claim.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "dispatch.settled_set": {
    readers: ["src/lib/daemon.ts"],
    reason: "Parks are forgotten and an undeliverable lane is dispatched again without delay.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "dispatch.task_record": {
    readers: ["src/lib/retro.ts"],
    reason: "Retro measures task-record visibility for in-scope runs.",
    membershipDecision: "decide decision retention versus archive coverage for visibility measurements",
  },
  "dispatch_hold.release": {
    readers: ["src/lib/log-request.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "draft.routing.outcome": {
    readers: ["src/lib/draft-routing.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "efficiency.filed": {
    readers: ["src/lib/garden-registry.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "efficiency.sample": {
    readers: ["src/lib/garden-registry.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "escalation.auto_resolved": {
    readers: ["src/lib/queue-judge-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "escalation.superseded": {
    readers: ["src/lib/queue-judge-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "escalation_answer.ignored": {
    readers: ["src/lib/escalation-answers.ts"],
    reason: "A refused answer is not counted, or an ignored comment is examined again.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "escalation_answer.refusal_alarm": {
    readers: ["src/lib/escalation-answers.ts"],
    reason: "The same refused login or issue is alarmed again.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "evidence_coverage.filed": {
    readers: ["src/lib/field-trials-flow.ts"],
    reason: "None: the view reads the archives.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "external_effect.reconciled": {
    readers: ["src/lib/action-results.ts"],
    reason: "None: the view reads the archives.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "fallback_push.cause": {
    readers: ["src/lib/daemon.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "feedback_docket.empty": {
    readers: ["src/lib/doctor.ts"],
    reason: "The capture surface can be judged silent.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "feedback_docket.published": {
    readers: ["src/lib/doctor.ts"],
    reason: "The capture surface can be judged silent.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "fix.economy_escalated": {
    readers: ["src/cli/commands/fix.ts"],
    reason: "The same failed round can be escalated again.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "fix.finding_disposition": {
    readers: ["src/lib/field-trials-flow.ts", "src/lib/review-finding-outcomes.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "fix.partial_repair_refused": {
    readers: ["src/lib/fix-progress-judge.ts"],
    reason: "The round looks incomplete and the refusal signal is lost.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "fix.round_skipped": {
    readers: ["src/cli/commands/fix.ts"],
    reason: "A base-inherited red on the same head is recorded as skipped a second time.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "fix.scope_needed": {
    readers: ["src/lib/fix-progress-judge.ts"],
    reason: "A scope request is not matched to its round.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "fix.step_up": {
    readers: ["src/lib/analytics-route.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "fix.update_merge_adopted": {
    readers: ["src/lib/fix-lane-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "fixlane.report": {
    readers: ["src/lib/gardener-overseer.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "flake_incident.filed": {
    readers: ["src/lib/flake-incident-gardener.ts", "src/lib/test-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "fleet.pause": {
    readers: ["src/lib/operator-interventions.ts"],
    reason: "The hold ending is labelled unrecorded-hold.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "fleet_lane.decided": {
    readers: ["src/lib/fleet-lane.ts", "src/lib/inbox-view.ts"],
    reason: "A decision rotated out of a live-only caller reappears as undecided.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "garden.due_failed": {
    readers: ["src/lib/gardener-overseer.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "garden.lifecycle": {
    readers: ["src/lib/gardener-spend.ts"],
    reason: "Spend is attributed to no gardener pass.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "garden.pass": {
    readers: ["src/lib/gardener-overseer.ts", "src/lib/gardener-spend.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "gardener_overseer.effect_verdict": {
    readers: ["src/lib/digest.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "gate.fire_rate": {
    readers: ["src/lib/ci-friction-gardener.ts", "src/lib/gate-fire-rate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "gate.fire_rates": {
    readers: ["src/lib/gate-fire-rate.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "goal.moved": {
    readers: ["src/lib/retro.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "goal.unmeasured": {
    readers: ["src/lib/goal-observation.ts"],
    reason: "The observation is dropped from the goal series.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "implement.kimi_canary": {
    readers: ["src/lib/kimi-build-canary.ts"],
    reason: "Kimi canary outcome folding reads the assigned arm for each run.",
    membershipDecision: "decide decision retention versus archive coverage for canary arms",
  },
  "implement.kimi_canary_escalated": {
    readers: ["src/lib/kimi-build-canary.ts"],
    reason: "Kimi canary outcome folding deduplicates prior escalations.",
    membershipDecision: "decide decision retention versus archive coverage for canary dedup",
  },
  "implement.luna_canary": {
    readers: ["src/lib/luna-build-canary.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "implement.luna_canary_escalated": {
    readers: ["src/lib/luna-build-canary.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "implement.preopen_continued": {
    readers: ["src/lib/ci-friction-gardener.ts"],
    reason: "CI friction pairs failed preopen gates with their later continuation receipts.",
    membershipDecision: "decide decision retention versus archive coverage for gate remedies",
  },
  "implement.step_up": {
    readers: ["src/lib/analytics-route.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "implement.unfinished": {
    readers: ["src/lib/daemon.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "inbox.bakeoff": {
    readers: ["src/lib/bakeoff-trigger.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "inbox.draft_error": {
    readers: ["src/lib/draft-routing.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "inbox.draft_synthesized": {
    readers: ["src/lib/draft-routing.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "inbox.polled": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "inbox.thread_replied": {
    readers: ["src/lib/panel-graph.ts"],
    reason: "None found.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "isolation.probe": {
    readers: ["src/lib/isolation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "issues.polled": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "judge_replay.corpus_grown": {
    readers: ["src/lib/judge-replay-batch.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "judge_shadow.compared": {
    readers: ["src/lib/config-gardener.ts", "src/lib/judge-shadow.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "judge_shadow.paired": {
    readers: ["src/lib/config-gardener.ts", "src/lib/judge-shadow.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "judge_shadow.refused": {
    readers: ["src/lib/config-gardener.ts", "src/lib/judge-shadow.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "judge_shadow.skipped": {
    readers: ["src/lib/config-gardener.ts", "src/lib/judge-calibration.ts", "src/lib/judge-shadow.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "judge_shadow.unavailable": {
    readers: ["src/lib/config-gardener.ts", "src/lib/judge-calibration.ts", "src/lib/judge-shadow.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "knowledge.measured": {
    readers: ["src/lib/digest.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "lane.idle_changed": {
    readers: ["src/lib/escalation-catalogue.ts", "src/lib/flow-snapshot.ts", "src/lib/foreign-pause-detector.ts", "src/lib/idle-capacity-detector.ts", "src/lib/idle-lane-accounting.ts"],
    reason: "Idle-lane accounting can restart from an empty last record.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "lane.idle_checkpoint": {
    readers: ["src/lib/idle-lane-accounting.ts"],
    reason: "Idle-lane accounting restarts from an empty last record.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "learnings.injected": {
    readers: ["src/lib/config-gardener.ts", "src/lib/digest.ts", "src/lib/knowledge-gaps.ts", "src/lib/knowledge-outcome.ts", "src/lib/retro.ts"],
    reason: "A fold handed only live rows would undercount exposure.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "learnings.used": {
    readers: ["src/lib/digest.ts", "src/lib/knowledge-value.ts", "src/lib/measurement-cadence.ts", "src/lib/retro.ts"],
    reason: "A fold handed only live rows would undercount use.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "local.qualification": {
    readers: ["src/lib/local-qualification-receipt.ts", "src/lib/product-case.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "loop.decision": {
    readers: ["src/lib/loop-decision.ts"],
    reason: "The loop outcome is decided a second time.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "main.health.escalated": {
    readers: ["src/lib/escalation-debounce.ts"],
    reason: "Escalation debounce reconstructs the current main-health episode.",
    membershipDecision: "decide decision retention versus archive coverage for health episodes",
  },
  "main.health.resolved": {
    readers: ["src/lib/escalation-debounce.ts"],
    reason: "Escalation debounce closes the main-health episode from its resolution.",
    membershipDecision: "decide decision retention versus archive coverage for health resolutions",
  },
  "measurement_cadence.child": {
    readers: ["src/lib/bakeoff-trigger.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "measurement_cadence.ran": {
    readers: ["src/lib/measurement-cadence.ts", "src/lib/refusal-clusters.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "none": {
    readers: ["src/lib/plan-task-move-janitor.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "opportunity_outcome.effect_observed": {
    readers: ["src/lib/daily-progress-collector.ts"],
    reason: "An observed effect drops from the daily progress record.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "ops.alerts_polled": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "panel.escalation_marked_handled": {
    readers: ["src/lib/escalate.ts", "src/lib/escalation-precision.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "panel.manual_approved": {
    readers: ["src/lib/escalate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "panel.operator_note_added": {
    readers: ["src/lib/autonomy.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "plan.start": {
    readers: ["src/lib/product-notes.ts", "src/lib/product-plan-operation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "plan.verdict": {
    readers: ["src/lib/product-plan-operation.ts"],
    reason: "Product-plan retry context reads the grill verdict for the opened plan run.",
    membershipDecision: "decide decision retention versus archive coverage for plan retries",
  },
  "plan_pr.preflight_refused": {
    readers: ["src/lib/gardener-overseer.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "pr.merged": {
    readers: ["src/lib/cash-trial.ts", "src/lib/daemon.ts"],
    reason: "The daemon misses the owning run's merge time when judging a refused-already-merged dispatch.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "primary_shadow.observation": {
    readers: ["src/lib/escalate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "product_plan.drained_queue": {
    readers: ["src/lib/product-plan-operation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "prompt.manifest": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "ratify.cli_exited": {
    readers: ["src/lib/approval-jobs.ts", "src/lib/product-plan-operation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ratify.cli_started": {
    readers: ["src/lib/product-plan-operation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "ratify.handoff_failed": {
    readers: ["src/lib/product-plan-operation.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "read_model.consistency": {
    readers: ["src/lib/issue-revalidation-garden.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "read_model.stopped": {
    readers: ["src/lib/read-model-worker.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "read_model.switch": {
    readers: ["src/lib/view-retirement-gate.ts"],
    reason: "View retirement gate reconstructs serving intervals from switch receipts.",
    membershipDecision: "decide decision retention versus archive coverage for serving intervals",
  },
  "read_model.switch_absent": {
    readers: ["src/lib/view-retirement-gate.ts"],
    reason: "View retirement gate ends a serving interval when the switch is absent.",
    membershipDecision: "decide decision retention versus archive coverage for serving intervals",
  },
  "read_model.switch_unreadable": {
    readers: ["src/lib/view-retirement-gate.ts"],
    reason: "View retirement gate ends a serving interval when the switch is unreadable.",
    membershipDecision: "decide decision retention versus archive coverage for serving intervals",
  },
  "reconcile.escalated": {
    readers: ["src/lib/state-reconciler.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "reconcile.repair_failed": {
    readers: ["src/lib/state-reconciler.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "reconcile.repaired": {
    readers: ["src/lib/state-reconciler.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "retro.marker.advanced": {
    readers: ["src/lib/recap.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "retro.preflight_failed": {
    readers: ["src/lib/gardener-overseer.ts", "src/lib/retro.ts"],
    reason: "Strikes restart, so the publication escalation is delayed.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "retry.success": {
    readers: ["src/lib/kimi-build-canary.ts", "src/lib/luna-build-canary.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "review.capacity": {
    readers: ["src/lib/fix-progress-judge.ts", "src/lib/review-precedence.ts"],
    reason: "The fix rung judges progress without the last capacity row.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "review.downgrade_suppressed": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "review.reviewer.rerun": {
    readers: ["src/lib/efficiency-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "review.reviewer.untasked_defaults": {
    readers: ["src/lib/review-replay-sample.ts"],
    reason: "The legacy row is dropped from the sample.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "review.semantic_mode": {
    readers: ["src/lib/reviewer-accuracy-preference.ts", "src/lib/reviewer-calibration.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "review.stale_reviewer_held": {
    readers: ["src/lib/human-gate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "review.stale_reviewer_needs_human": {
    readers: ["src/lib/human-gate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "review.stale_reviewer_restart_requested": {
    readers: ["src/lib/daemon.ts", "src/lib/human-gate.ts"],
    reason: "The daemon forgets it already requested a restart for that sha and can request another.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "review.start_phases": {
    readers: ["src/lib/reviewer-health.ts"],
    reason: "None: a changed inode or smaller size already answers \"started\".",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "reviewer.regression_extended": {
    readers: ["src/lib/review-replay-sample.ts"],
    reason: "A regressed build re-enters the sample.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "reviewer.regression_opened": {
    readers: ["src/lib/review-replay-sample.ts"],
    reason: "A regressed build re-enters the sample.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "risk_judge.exam_result": {
    readers: ["src/lib/risk-judge-week.ts"],
    reason: "Weekly risk-judge report reads the latest exam result.",
    membershipDecision: "confirm report-only archive coverage or render retention",
  },
  "risk_judge.exam_waits": {
    readers: ["src/lib/risk-judge-week.ts"],
    reason: "Weekly risk-judge report reads the latest exam deferral.",
    membershipDecision: "confirm report-only archive coverage or render retention",
  },
  "risk_judge.learned_changed": {
    readers: ["src/lib/risk-judge-week.ts"],
    reason: "Weekly risk-judge report reads learned-policy changes.",
    membershipDecision: "confirm report-only archive coverage or render retention",
  },
  "rollback": {
    readers: ["src/lib/plan-task-move.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "routing.experiment.result": {
    readers: ["src/lib/routing-experiment-result.ts", "src/lib/routing-experiments.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "run.phase": {
    readers: ["src/lib/daemon.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "rung.unratified": {
    readers: ["src/lib/human-gate.ts", "src/lib/now-view.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "scope_guard.overrun": {
    readers: ["src/lib/work-integrity.ts"],
    reason: "Overruns are undercounted.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "serve.stop": {
    readers: ["src/lib/host-memory-shadow.ts"],
    reason: "The label or count changes; no decision does.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "settled": {
    readers: ["src/lib/daemon.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "shadow.verdict": {
    readers: ["src/lib/onboarding-golive.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "shadow_judge.paired": {
    readers: ["src/lib/judge-calibration.ts", "src/lib/risk-judge-cases.ts", "src/lib/shadow-judge.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "shadow_judge.unavailable": {
    readers: ["src/lib/shadow-judge.ts"],
    reason: "The unavailable share is understated.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "skills.selection": {
    readers: ["src/lib/skill-workshop.ts"],
    reason: "None found.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "skills.used": {
    readers: ["src/lib/knowledge-gardener.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "sweep.fix.claim_yielded": {
    readers: ["src/lib/ledger.ts"],
    reason: "None for the child-admission surface, which rotation retains.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "sweep.fix_capacity": {
    readers: ["src/lib/adaptive-wip.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "sweep.repair_filing_suppressed": {
    readers: ["src/lib/digest.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "sweep.resequence_close.dropped": {
    readers: ["src/lib/fix-round-economics.ts"],
    reason: "A dropped close stays counted as closed.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "sweep.resequence_close_reversed": {
    readers: ["src/lib/fix-round-economics.ts"],
    reason: "A reversed close stays counted as closed.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "sweep.review_started": {
    readers: ["src/lib/daemon.ts"],
    reason: "Review length estimates lose old pairs and fall back to unmeasured.",
    membershipDecision: "trace the reader source, then decide live retention or archive coverage",
  },
  "test.flake_retry": {
    readers: ["src/lib/ci-friction-gardener.ts", "src/lib/remedy-effect.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "test_slot.waiting": {
    readers: ["src/lib/retro-preflight.ts"],
    reason: "None: no ledger row is read.",
    membershipDecision: "confirm exclusion of this non-ledger step property",
  },
  "triage.error": {
    readers: ["src/lib/auto-triage.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "triage.grill_opened": {
    readers: ["src/lib/human-gate.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "triage.relint_refused": {
    readers: ["src/lib/auto-triage.ts"],
    reason: "No decision changes: the reader opens the archives, at a rotation-read cost.",
    membershipDecision: "decide whether archive coverage suffices or decision retention is required",
  },
  "triage.start": {
    readers: ["src/lib/board-projection.ts", "src/lib/human-gate.ts"],
    reason: "Human gate and board projection read triage claim timestamps, currently render-retained.",
    membershipDecision: "decide whether triage claims need decision retention",
  },
  "typecheck.peak": {
    readers: ["src/lib/typecheck-buildinfo.ts", "src/lib/worker-provider.ts"],
    reason: "Admission falls back to the cold peak until a warm run is recorded again.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "view.auto_promoted": {
    readers: ["src/lib/view-retirement-gate.ts"],
    reason: "View retirement gate starts a serving interval from the promotion receipt.",
    membershipDecision: "decide decision retention versus archive coverage for serving intervals",
  },
  "worker.activity": {
    readers: ["src/lib/recent-projection.ts"],
    reason: "The view or report can lose the row; no decision changes.",
    membershipDecision: "confirm display-only exemption or render retention",
  },
  "worker.assignment": {
    readers: ["src/lib/analytics-route.ts", "src/lib/benchmark-aa.ts", "src/lib/benchmark-cohort.ts", "src/lib/benchmark-paid-pilot.ts", "src/lib/benchmark-run.ts", "src/lib/cash-trial.ts", "src/lib/ci-remedy-execution.ts", "src/lib/evidence-coverage-gardener.ts", "src/lib/expiring-budget.ts", "src/lib/field-trials-case-files.ts", "src/lib/field-trials-cohorts.ts", "src/lib/field-trials-flow.ts", "src/lib/field-trials-site-aggregates.ts", "src/lib/gardener-spend.ts", "src/lib/goals.ts", "src/lib/judge-calibration.ts", "src/lib/model-trial.ts", "src/lib/prevention-source-evidence.ts", "src/lib/quiet-worker-watchdog.ts", "src/lib/repair-cost-evidence.ts", "src/lib/repo-dashboard-route.ts", "src/lib/repo-ledger-index.ts", "src/lib/routing-experiment-result.ts", "src/lib/routing-experiments.ts", "src/lib/routing-policy-estimate.ts", "src/lib/spend-per-merged.ts", "src/lib/task-case-file.ts", "src/lib/work-integrity.ts"],
    reason: "Expiring-budget admission can undercount assignments when it falls back to the live lines.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "worker.attempt": {
    readers: ["src/lib/analytics-route.ts", "src/lib/benchmark-aa-prospective.ts", "src/lib/benchmark-aa-readiness.ts", "src/lib/benchmark-cohort.ts", "src/lib/benchmark-paid-pilot.ts", "src/lib/benchmark-run.ts", "src/lib/ci-remedy-execution.ts", "src/lib/evidence-coverage-gardener.ts", "src/lib/field-trials-cohorts.ts", "src/lib/field-trials-flow.ts", "src/lib/fix-routing-learner.ts", "src/lib/gardener-spend.ts", "src/lib/goals.ts", "src/lib/model-trial.ts", "src/lib/prevention-source-evidence.ts", "src/lib/repair-cost-evidence.ts", "src/lib/repo-dashboard-route.ts", "src/lib/spend-per-merged.ts", "src/lib/task-case-file.ts"],
    reason: "A fold handed only live rows would count an assignment as unterminated or unpriced.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
  "worktree.add": {
    readers: ["src/lib/bakeoff-trigger.ts", "src/lib/worker.ts"],
    reason: "The unreadable streak restarts, so the warning threshold is reached later.",
    membershipDecision: "decide decision retention versus an archive fallback for live readers",
  },
};

function literalStepReads(src: string): Set<string> {
  const equalityRead = /\.step\s*(?:===|!==)\s*["']([^"']+)["']/g;
  const switchOnStep = /switch\s*\(\s*(?:line|l|record)\.step\s*\)\s*\{([\s\S]*?)\n\}/g;
  const caseLiteral = /case\s*["']([^"']+)["']\s*:/g;
  const discovered = new Set<string>();
  for (const m of src.matchAll(equalityRead)) {
    // Shape guards are not step literals, including nested parsed.row.step guards.
    const member = m[0].split(/\s/, 1)[0];
    const prefix = src.slice(0, (m.index ?? 0) + member.length);
    if (/typeof\s+[A-Za-z_$][\w$]*(?:\?\.[A-Za-z_$][\w$]*|\.[A-Za-z_$][\w$]*)*\s*$/.test(prefix)) continue;
    discovered.add(m[1]);
  }
  for (const sw of src.matchAll(switchOnStep)) {
    for (const m of sw[1].matchAll(caseLiteral)) discovered.add(m[1]);
  }
  return discovered;
}

function sourceStepCensus(root: string): Map<string, Set<string>> {
  const files = globSync("src/**/*.ts", { cwd: root }).map((rel) => rel.replaceAll("\\", "/")).sort();
  return new Map(files.map((rel) =>
    [rel, literalStepReads(readFileSync(join(root, rel), "utf8"))]));
}

function assertRetainedStepReads(census: ReadonlyMap<string, ReadonlySet<string>>): void {
  const missing: string[] = [];
  for (const [file, steps] of census) {
    for (const step of steps) {
      if (verifiedDisplayOnly.has(step) || DECISION_RELEVANT_LEDGER_STEPS.has(step)) continue;
      if (Object.hasOwn(LEDGER_RESIDUE_BASELINE, step)) continue;
      missing.push(`${file}: ${step}`);
    }
  }
  assert.deepEqual(missing, [], `unretained literal step reads absent from LEDGER_RESIDUE_BASELINE: ${missing.join(", ")}`);
}

test("W1-T15081 criterion 2: every folded repair step is retained — DECISION_RELEVANT_LEDGER_STEPS is derived from consumers", () => {
  const census = sourceStepCensus(REPO_ROOT);
  assertRetainedStepReads(census);
  const discovered = new Set([...census.values()].flatMap((steps) => [...steps]));
  assert.ok(discovered.size > 10, "positive control: the scan actually found reads");
  assert.ok(discovered.has("main.repair.revert_opened"), "the scan found the repair fold's revert PR step");
  // This named constant is not visible to the literal patterns.
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(sweepModule.MAIN_INHERITED_RED_STEP));
});

test("W1-T18820 criterion 1: an unlisted src file with an unretained deciding read fails the census", (t) => {
  const root = ownedFixtureDir(t, "retained-step-census").dir;
  const file = "src/new-consumer/nested/decision.ts";
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), 'export const decide = (row) => row.step === "run.start";\n');
  assert.ok(!consumerFiles.includes(file), "the fixture reader is outside the old floor");
  assertRetainedStepReads(sourceStepCensus(root));

  const step = "unretained.new_deciding_read";
  assert.ok(!DECISION_RELEVANT_LEDGER_STEPS.has(step));
  assert.ok(!Object.hasOwn(LEDGER_RESIDUE_BASELINE, step));
  writeFileSync(join(root, file), `export const decide = (row) => row.step === "${step}";\n`);
  assert.throws(() => assertRetainedStepReads(sourceStepCensus(root)), (error: unknown) => {
    assert.ok(error instanceof assert.AssertionError);
    assert.ok(error.message.includes(`${file}: ${step}`));
    return true;
  });
  // A switch read in a second, newly discovered file must also fail.
  writeFileSync(join(root, "src", "switch-reader.ts"), `switch (record.step) {\ncase "${step}": break;\n}\n`);
  assert.throws(() => assertRetainedStepReads(sourceStepCensus(root)), /src\/switch-reader\.ts: unretained\.new_deciding_read/);
});

test("W1-T18820 criterion 2: the widened census passes on the current tree with the baseline", () => {
  const census = sourceStepCensus(REPO_ROOT);
  assert.ok(census.size > consumerFiles.length, "positive control: scan beyond the old list");
  assert.ok(census.get("src/lib/alert-lane.ts")?.has("alert-lane.dispatched"), "see a real unlisted deciding reader");
  assertRetainedStepReads(census);
  for (const [step, entry] of Object.entries(LEDGER_RESIDUE_BASELINE)) {
    assert.ok(!DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step}: now retained; remove its baseline entry`);
    assert.ok(!verifiedDisplayOnly.has(step), `${step}: exempt; remove its baseline entry`);
    assert.ok(entry.readers.length > 0, `${step}: name its readers`);
    assert.ok(entry.reason.trim(), `${step}: explain the residue`);
    assert.ok(entry.membershipDecision.trim(), `${step}: name the membership decision it awaits`);
    for (const file of entry.readers) {
      assert.ok(census.get(file)?.has(step), `${step}: ${file} no longer reads it; shrink the baseline`);
    }
  }
  // Positive control: a real deciding residue is covered by a named baseline entry.
  assert.ok(Object.hasOwn(LEDGER_RESIDUE_BASELINE, "alert-lane.dispatched"));
  assert.ok(!DECISION_RELEVANT_LEDGER_STEPS.has("alert-lane.dispatched"));
});

test("W1-T18820 criterion 3: every step the thirteen listed consumer files yield is still found and retained", () => {
  const census = sourceStepCensus(REPO_ROOT);
  const floor = new Set<string>([sweepModule.MAIN_INHERITED_RED_STEP]);
  for (const file of consumerFiles) {
    assert.ok(census.has(file), `${file}: keep every old consumer in the widened census`);
    const oldReads = literalStepReads(readFileSync(join(REPO_ROOT, file), "utf8"));
    for (const step of oldReads) {
      assert.ok(census.get(file)?.has(step), `${file}: still discover ${step}`);
      if (!verifiedDisplayOnly.has(step)) floor.add(step);
    }
  }
  assert.ok(floor.size > 10, "positive control: the old floor still finds deciding reads");
  for (const step of floor) {
    assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step}: the old floor must stay retained without a baseline waiver`);
  }
});

test("W1-T18820 criterion 4: recon.done, implement.resumed and implement.done stay exempt from the census", () => {
  const reads = literalStepReads([
    'row.step === "recon.done";', 'row.step !== "implement.resumed";',
    'switch (line.step) {\ncase "implement.done": break;\n}',
  ].join("\n"));
  assert.deepEqual([...reads].sort(), ["implement.done", "implement.resumed", "recon.done"]);
  for (const step of reads) {
    assert.ok(verifiedDisplayOnly.has(step));
    assert.ok(!DECISION_RELEVANT_LEDGER_STEPS.has(step));
    assert.ok(!Object.hasOwn(LEDGER_RESIDUE_BASELINE, step), "exemption must not depend on a baseline entry");
  }
  assertRetainedStepReads(new Map([["src/display.ts", reads]]));
});

test("W1-T18820 criterion 5: a typeof guard on a step property is never counted as a step literal", () => {
  const reads = literalStepReads([
    'typeof row.step === "string";', 'typeof row.step !== "undefined";',
    'typeof parsed.row.step === "string";', 'typeof event.payload.record.step !== "undefined";',
    'typeof row?.step === "string";', 'typeof row.step\n  === "string";',
    'typeof aVeryLongRowIdentifierThatExceedsTheOldPrefixWindow.step === "string";',
    'row.step === "run.start";', 'row.step !== "verdict";',
    'switch (record.step) {\ncase "pr.opened": break;\n}',
  ].join("\n"));
  assert.deepEqual([...reads].sort(), ["pr.opened", "run.start", "verdict"], "keep genuine equality and switch reads");
});

// The census above reads its consumers as text. The affected-suite selector finds such a read by a repository path in
// quotes, so the list holds plain paths: as "../src/..." it was not found, and a new step read skipped this suite.
test("W1-T18544 criterion 1: a change to any one file the retained-step check reads selects this suite in the short run", () => {
  // The real tree's input, cut to this suite and its consumers: the whole graph costs 2 s for each file.
  const suite = "test/ledger-rotation.test.ts";
  const tree = readAffectedSuitesInput(REPO_ROOT, consumerFiles, { symbolSuites: [] });
  const files = new Map([...tree.files].filter(([path]) => path === suite || consumerFiles.includes(path)));
  const input = { ...tree, files, selectorEdges: new Map<string, string>() };
  for (const file of consumerFiles) {
    const selection = affectedSelectionOrFull([file], () => input);
    assert.equal(selection.fullRun, false, `${file}: ${selection.reasons[0]}`);
    assert.ok(selection.narrow?.includes(suite), `a change to ${file} must select this suite`);
  }
});

// The literal census above cannot see named step constants. Inspect the consumer's
// exported receipt population at runtime; the real rotation tests exercise its decisions.
test("security decision receipts exported by the consumer belong to the live retention core", () => {
  const declared = Object.entries(sweepModule).filter(([name]) => /^CODE_SCANNING_[A-Z_]+_STEP$/.test(name));
  assert.ok(declared.length >= 3, "positive control: discover the security ruling and dispatch receipts");
  for (const [name, step] of declared) {
    assert.equal(typeof step, "string", `${name} names a ledger receipt`);
    assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step as string), `${step} is consumed by the live-only sweep and must survive rotation`);
  }
});

// W1-T15361: the queue judge reads its carry marker through the non-exported constant PACKS_LEFT_OUT_STEP, so the
// literal census above cannot see it. Drive a pass whose prompt bound leaves packs out and take the step it WRITES, and
// the step its carry read asks the ledger for: a rename of the constant then moves both, and this test with them.
async function queueJudgePacksLeftOutStep(t: TestContext): Promise<string> {
  const root = ownedFixtureDir(t, "queue-judge-carry").dir;
  const shard = ["A", "B"].map((n) => [
    `- id: W1-TCARRY${n}`, `  title: "task ${n}"`, "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
    "  files:", `    - src/${n}.ts`, "  status: queued", "  attempts: 0", "",
  ].join("\n")).join("");
  const rel = "plan/tasks.d/carry.yaml";
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, rel), shard);
  const all = parseTasksFromYaml(shard, rel);
  const now = Date.parse("2026-10-26T12:00:00.000Z");
  const clock: Clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const logged: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const asked: string[][] = [];
  const deps: GardenerDeps = {
    stateDir: join(root, "state"), repoRoot: root, clock, seed: 1,
    log: (step, extra = {}) => { logged.push({ step, extra }); },
    escalate: () => "https://example.test/issues/1",
    openWorkspace: () => { throw new Error("no checkout is opened by an inventory"); },
  };
  const sources = buildQueueJudgeSources(deps, {
    clock, plan: () => ({ open: all, all, shards: new Map(all.map((t) => [t.id, rel])) }), readShard: (r) => readFileSync(join(root, r), "utf8"),
    ledger: (steps) => { asked.push([...steps]); return []; },
    incidents: () => [], openPrNumbers: () => new Set(), filingDates: () => new Map(), history: () => [],
    churn: () => 99, credited: () => 0,
    promptWindow: () => ({ tokens: OPENWEIGHT_MAX_COMPLETION_TOKENS + 1, model: "test-model" }),
    judgeText: async () => '{"moves":[]}',
  });
  // The bound is so tight that no pack fits, so the pass also reports itself unavailable; what it recorded first is the subject.
  await assert.rejects(queueJudgeInventory(sources, deps), (error: unknown) => /no evidence pack fits the prompt bound/.test(String((error as Error).message)));
  const written = logged.filter((l) => Array.isArray(l.extra.task_ids) && typeof l.extra.left_out === "number");
  assert.equal(written.length, 1, "positive control: the pass left packs out and recorded them under one step");
  const step = written[0]!.step;
  assert.ok(asked.some((steps) => steps.length === 1 && steps[0] === step), "the carry read asks the ledger for the very step the pass writes");
  return step;
}

test("the queue judge named packs-left-out step is retained", async (t) => {
  const step = await queueJudgePacksLeftOutStep(t);
  assert.equal(step, "queue_judge.packs_left_out", "the constant still names the carry marker");
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step} is read by the queue judge's carry and must survive rotation`);
});

test("the newest queue-judge packs-left-out row survives ledger rotation", async (t) => {
  const step = await queueJudgePacksLeftOutStep(t);
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const row = (ts: string, ids: string[]) => ({ run_id: `queue-judge-${ts}`, task_id: "queue-judge", step, ts, task_ids: ids });
    writeFileSync(
      ledgerPath,
      [row("2026-01-01T00:00:00.000Z", ["W1-OLD"]), row("2026-01-02T00:00:00.000Z", ["W1-NEWEST"])].map((r) => JSON.stringify(r)).join("\n") + "\n" +
        noiseBlock(300),
    );

    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, 4_000), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: 4_000 });
    assert.equal(result.rotated, true);

    const live = readLedgerLines(ledgerPath).filter((l) => l.step === step);
    assert.ok(live.some((l) => (l.task_ids as string[])[0] === "W1-NEWEST"), "the newest carry row must remain in the live ledger");
    assert.ok(!readLedgerLines(ledgerPath).some((l) => l.step === "ci.polling"), "the rotation really removed ordinary rows");

    // The queue judge's own read: the ledger union, newest row by ts.
    const read = readLedgerUnionRecordsSync(dir, { step: [step], refuseIncomplete: true });
    assert.equal(read.ok, true);
    const newest = read.rows.reduce<Record<string, unknown> | undefined>(
      (a, r) => (a === undefined || String(r.ts) >= String(a.ts) ? r : a),
      undefined,
    );
    assert.deepEqual(newest?.task_ids, ["W1-NEWEST"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const reviewSettlements = [
  { step: "review.stood_down", runId: "review-PR42-1" },
  { step: "review.replay_input", runId: "review-PR42-2" },
  { step: "review.skipped_closed_lifecycle", runId: "review-PR42-3" },
] as const;
const stillReviewing = "review-PR42-4";
const reviewHead = "a".repeat(40);

function rotateReviewClaims(t: TestContext) {
  const ledgerPath = join(ownedFixtureDir(t, "review-claim-rotation").dir, "ledger.ndjson");
  const notice = { task_id: "PR-42", head_sha: reviewHead };
  const pending = [...reviewSettlements.map(({ runId }) => runId), stillReviewing]
    .map(runId => ({ ...notice, step: "review.pending_posted", run_id: runId }));
  const settlements = reviewSettlements.map(({ step, runId }) => ({ ...notice, step, run_id: runId }));
  const noise = Array.from({ length: 250 }, (_, index) => noiseLine(index));
  writeFileSync(ledgerPath, [...pending.map(row => JSON.stringify(row)), ...settlements.map(row => JSON.stringify(row)), ...noise].join("\n") + "\n");

  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000 }).rotated, true);
  return readLedgerLines(ledgerPath);
}

test("review settlement rows survive rotation when noise rows are evicted", (t) => {
  const live = rotateReviewClaims(t);
  assert.ok(live.some(row => row.step === "review.pending_posted" && row.run_id === stillReviewing));
  assert.ok(!live.some(row => row.step === "ci.polling"), "the rotation must remove ordinary poll rows");
  for (const { step, runId } of reviewSettlements) {
    assert.ok(live.some(row => row.step === step && row.run_id === runId), `${step} must remain in the live ledger`);
  }
});

test("a review run settled before rotation is not held by pendingClaimHeldByAnotherRun after rotation", (t) => {
  const live = rotateReviewClaims(t);
  const heldBy = (owner: string) => pendingClaimHeldByAnotherRun(
    { posted: false, reason: `already pending (owned by run ${owner})` }, "review-PR42-5", live, reviewHead,
  );
  for (const { step, runId } of reviewSettlements) {
    assert.equal(heldBy(runId), undefined, `${step} must settle the claim at this head`);
  }
  assert.match(heldBy(stillReviewing) ?? "", /holds this head's remudero-review claim/);
});

test("DECISION_RELEVANT_LEDGER_STEPS: derived from consumers for review claim settlement", () => {
  const required = new Set(["review.pending_posted", ...REVIEW_CLAIM_SETTLING_STEPS, ...sweepModule.REVIEW_RUN_SETTLED_STEPS]);
  assert.ok(required.has("review.replay_input"), "the deciding readers must expose the replay settlement step");
  assert.deepEqual([...required].filter(step => !DECISION_RELEVANT_LEDGER_STEPS.has(step)), []);
});

// ── W1-T1017: `review.unwired_advisory` (W1-T322's SHIPS-UNWIRED advisory floor) was absent
// from DECISION_RELEVANT_LEDGER_STEPS, so rotation dropped it like any other analytical-only
// step — measured live 4 rows against 83 rotations, 4.6% survival, against a `review.posted`
// control of live 219 / rotations 390. UNLIKE the derived-from-consumers test above, this step's
// deciding reader is a HUMAN (the operator adjudicating W1-T323's advisory-versus-blocking flip
// against this exact corpus), so it can never appear in that test's source-scanned consumer set
// — it has to be proven directly, here. ─────────────────────────────────────────────────────
test("W1-T1017: an advisory row survives a rotation that would have evicted it", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-ADVISORY-SURVIVES";

    appendLedger(
      ledgerPath,
      { run_id: "r0", task_id: taskId, step: "review.unwired_advisory", reason_code: "scope_violation" } as LedgerLine,
      { ceilingBytes: Number.MAX_SAFE_INTEGER },
    );
    // The counterfactual: an ANALOGOUS step of identical shape, minted only for this test, that
    // is NOT in DECISION_RELEVANT_LEDGER_STEPS — exactly what review.unwired_advisory itself
    // looked like before this task. Proves registration, not the line's shape or size, is what
    // preserves the real advisory row.
    appendLedger(
      ledgerPath,
      { run_id: "r1", task_id: taskId, step: "review.still_unregistered_test_step", reason_code: "scope_violation" } as LedgerLine,
      { ceilingBytes: Number.MAX_SAFE_INTEGER },
    );
    for (let n = 0; n < 250; n++) {
      writeFileSync(ledgerPath, noiseLine(n) + "\n", { flag: "a" });
    }

    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const linesAfter = readLedgerLines(ledgerPath);
    assert.ok(
      linesAfter.some((l) => l.task_id === taskId && l.step === "review.unwired_advisory"),
      "review.unwired_advisory must survive rotation now that it is decision-relevant",
    );
    assert.ok(
      !linesAfter.some((l) => l.task_id === taskId && l.step === "review.still_unregistered_test_step"),
      "FALSIFIER: an unregistered step of the identical shape is evicted by the same rotation — " +
        "proving registration, not the line's shape, is what kept the advisory row alive",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T1017: the registered advisory step is still bounded by the per step cap", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-ADVISORY-CAPPED";
    const total = MAX_RETAINED_LINES_PER_STEP + 50;

    // Measure the byte size right at the cap boundary (the first MAX_RETAINED_LINES_PER_STEP
    // rows) and at the full uncapped count, then pick a ceiling strictly between the two —
    // derived from measurement, not a hardcoded guess (this file's own doctrine, see the
    // "rotateLedger: every decision-relevant step survives" test above) — so the capped-to-200
    // core comfortably fits under the ceiling (no further shedding by the convergence invariant)
    // while the full 250-row core does not (a real rotation is actually forced).
    let cappedCoreBytes = 0;
    for (let i = 0; i < total; i++) {
      appendLedger(
        ledgerPath,
        { run_id: `r${i}`, task_id: taskId, step: "review.unwired_advisory", marker: i } as LedgerLine,
        { ceilingBytes: Number.MAX_SAFE_INTEGER },
      );
      if (i === MAX_RETAINED_LINES_PER_STEP - 1) cappedCoreBytes = statSync(ledgerPath).size;
    }
    const fullCoreBytes = statSync(ledgerPath).size;
    const ceiling = cappedCoreBytes + Math.floor((fullCoreBytes - cappedCoreBytes) / 2);

    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const linesAfter = readLedgerLines(ledgerPath);
    const advisoryLines = linesAfter.filter((l) => l.task_id === taskId && l.step === "review.unwired_advisory");
    assert.equal(
      advisoryLines.length,
      MAX_RETAINED_LINES_PER_STEP,
      `registration must not create an unbounded core — the per-step cap (${MAX_RETAINED_LINES_PER_STEP}) still bites`,
    );

    const markers = advisoryLines.map((l) => l.marker as number).sort((a, b) => a - b);
    assert.equal(markers[0], total - MAX_RETAINED_LINES_PER_STEP, "the cap drops the OLDEST excess rows, not the newest");
    assert.equal(markers[markers.length - 1], total - 1, "the newest row must always survive the cap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T1017: previously decision relevant steps keep their retention unchanged", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-PRIOR-STEP-UNCHANGED";
    const priorStep = "run.start";
    assert.ok(
      DECISION_RELEVANT_LEDGER_STEPS.has(priorStep),
      "sanity: run.start was already decision-relevant before this task",
    );

    const priorCount = 30;
    for (let i = 0; i < priorCount; i++) {
      appendLedger(
        ledgerPath,
        { run_id: `p${i}`, task_id: taskId, step: priorStep, marker: i } as LedgerLine,
        { ceilingBytes: Number.MAX_SAFE_INTEGER },
      );
    }
    const advisoryCount = 30;
    for (let i = 0; i < advisoryCount; i++) {
      appendLedger(
        ledgerPath,
        { run_id: `a${i}`, task_id: taskId, step: "review.unwired_advisory", marker: i } as LedgerLine,
        { ceilingBytes: Number.MAX_SAFE_INTEGER },
      );
    }

    // Same derived-ceiling discipline as the sibling test above: comfortably larger than this
    // core's own measured size so padding past it forces a real rotation without the
    // convergence invariant shedding any of this core's own (well-under-cap) rows.
    const coreBytes = statSync(ledgerPath).size;
    const ceiling = coreBytes * 4;
    padPastCeiling(ledgerPath, ceiling);

    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const linesAfter = readLedgerLines(ledgerPath);
    const priorLines = linesAfter.filter((l) => l.task_id === taskId && l.step === priorStep);
    const advisoryLines = linesAfter.filter((l) => l.task_id === taskId && l.step === "review.unwired_advisory");

    assert.equal(
      priorLines.length,
      priorCount,
      "run.start (already decision-relevant before this task) retains every row exactly as before — " +
        "registering review.unwired_advisory changes nothing about its retention",
    );
    assert.equal(
      advisoryLines.length,
      advisoryCount,
      "review.unwired_advisory now survives too, in the very same rotation, without displacing run.start's rows",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledgerExceedsRotationCeiling: a ledger over the ceiling with no archived roll present reports true (FAILS the check)", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const ceiling = 500;
    writeFileSync(ledgerPath, Array.from({ length: 20 }, (_, i) => noiseLine(i)).join("\n") + "\n");

    assert.equal(
      ledgerExceedsRotationCeiling(ledgerPath, ceiling),
      true,
      "an oversized ledger with no rotation ever having run must be flagged, not silently accepted",
    );
    const archivesBefore = readdirSync(dir).filter((f) => f !== "ledger.ndjson");
    assert.deepEqual(archivesBefore, [], "no archived roll exists yet — rotation has not run");

    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    assert.ok(result.archivePath, "a rotation that fires must name the archive it wrote");
    const archiveContent = readArchiveContent(result.archivePath as string);
    assert.equal(archiveContent.trim().split("\n").length, 20, "the archive holds every pre-rotation line verbatim");

    assert.equal(
      ledgerExceedsRotationCeiling(ledgerPath, ceiling),
      false,
      "after archiving pure noise, the live ledger is back under the ceiling",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledgerExceedsRotationCeiling: an absent ledger never exceeds anything — nothing to rotate", () => {
  const dir = tmpDir();
  try {
    assert.equal(ledgerExceedsRotationCeiling(join(dir, "never-created.ndjson"), 10), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotateLedger: every decision-relevant step survives into the live view, derived from the exported consumer-sourced set (not a stale hardcoded list)", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-DECISIONS";

    // One genuine line per decision-relevant step this task's own DECISION_RELEVANT_LEDGER_STEPS
    // constant names — built FROM the export itself, so if a future edit trims that set, this
    // test still proves whatever remains in it survives; the breaker/sweep tests below prove the
    // set is not missing anything a real consumer needs.
    let i = 0;
    for (const step of DECISION_RELEVANT_LEDGER_STEPS) {
      // Of the shadow reviewer's rows a rotation carries only a record-only judge's (W1-T19708).
      const fields = step === DISPATCH_PICK_SCORED_STEP ? { ready_wait_ms: 0 } : step === "shadow.review.reviewer" ? { record_only: true } : {};
      appendLedger(ledgerPath, { run_id: `r${i}`, task_id: taskId, step, marker: i, ...fields } as LedgerLine, {
        ceilingBytes: Number.MAX_SAFE_INTEGER, // don't let appendLedger's own opportunistic rotation fire mid-setup
      });
      i++;
    }
    const expectedCount = DECISION_RELEVANT_LEDGER_STEPS.size;

    // The ceiling must comfortably exceed the decision-relevant core's OWN byte size, or the
    // shed-to-converge pass (rotateLedger's "THE CONVERGENCE INVARIANT" below) starts evicting
    // the oldest decision-relevant lines to make room — exactly the bug this test exists to
    // catch, just self-inflicted by the test instead of by a consumer. A hardcoded byte number
    // here is the SAME "stale hardcoded list" trap this file's own doctrine warns against for
    // the steps themselves (a future step added to DECISION_RELEVANT_LEDGER_STEPS grows this
    // core and silently starts failing this test) — so it's derived from the core's measured
    // size, with a generous multiple of headroom, rather than a fixed guess.
    const coreBytes = statSync(ledgerPath).size;
    const ceiling = coreBytes * 4;

    padPastCeiling(ledgerPath, ceiling);

    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const linesAfter = readLedgerLines(ledgerPath);
    assert.equal(linesAfter.torn, 0, "rotation must not tear any surviving line");

    const survivingSteps = new Set(
      linesAfter.filter((l) => l.task_id === taskId).map((l) => l.step as string),
    );
    for (const step of DECISION_RELEVANT_LEDGER_STEPS) {
      assert.ok(survivingSteps.has(step), `decision-relevant step "${step}" was dropped by rotation`);
    }
    assert.equal(survivingSteps.size, expectedCount, "no decision-relevant line was lost or duplicated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T4581 criterion 5: a stack-parent arm refusal survives a real ledger rotation", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const refusal = {
      run_id: "run-stack-order",
      task_id: "W1-T4581",
      step: "automerge.arm_skipped",
      outcome: "stack-parent-refused",
      pr_number: 1766,
      head_sha: "child-head",
    } as LedgerLine;
    appendLedger(ledgerPath, refusal, { ceilingBytes: Number.MAX_SAFE_INTEGER });
    writeFileSync(ledgerPath, noiseBlock(300), { flag: "a" });

    assert.equal(ledgerExceedsRotationCeiling(ledgerPath, 2_000), true, "test setup exceeds the rotation ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: 2_000 });

    assert.equal(result.rotated, true);
    assert.ok(
      readLedgerLines(ledgerPath).some(
        (line) => line.step === "automerge.arm_skipped" && line.outcome === "stack-parent-refused" && line.pr_number === 1766,
      ),
      "the guard's dedup-reset event must remain live after rotation",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("run_child.boot_settlement survives rotation before the next sweep", (t) => {
  const root = tmpDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "ledger.ndjson");
  // The real producer writes the receipt, as the daemon's boot does before its first sweep.
  settleRunChildBacklog(root, (step, extra) => appendLedger(path, { step, run_id: "DAEMON-boot", task_id: "daemon", ...extra }));
  const noise = Array.from({ length: 40 }, (_, n) => noiseLine(n)).join("\n");
  writeFileSync(path, `${readFileSync(path, "utf8")}${noise}\n`);

  assert.equal(rotateLedger(path, { ceilingBytes: 4_000 }).rotated, true);

  const live = readLedgerLines(path);
  assert.equal(live.filter((line) => line.step === "ci.polling").length, 0, "control: this rotation evicts unretained rows");
  const receipts = live.filter((line) => line.step === "run_child.boot_settlement");
  assert.equal(receipts.length, 1);
  assert.deepEqual(
    { settled: receipts[0]!.settled, unsettled: receipts[0]!.unsettled, unread: receipts[0]!.unread },
    { settled: 0, unsettled: 0, unread: 0 },
  );
});

test("rotateLedger: the dispatch breaker's own predicates read identically for a task's history before and after rotation", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-BREAKER-ROT";

    for (let i = 0; i < 6; i++) {
      appendLedger(
        ledgerPath,
        { run_id: `r${i}`, task_id: taskId, step: "run.start" } as LedgerLine,
        { ceilingBytes: Number.MAX_SAFE_INTEGER },
      );
    }
    for (let n = 0; n < 300; n++) {
      writeFileSync(ledgerPath, noiseLine(n) + "\n", { flag: "a" });
    }

    const before = readLedgerLines(ledgerPath);
    const countBefore = dispatchesWithoutNewOwnedPr(before, taskId);
    const trippedBefore = isDispatchBreakerTripped(before, taskId, 5);

    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling));
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const after = readLedgerLines(ledgerPath);
    const countAfter = dispatchesWithoutNewOwnedPr(after, taskId);
    const trippedAfter = isDispatchBreakerTripped(after, taskId, 5);

    assert.equal(countAfter, countBefore, "dispatch count must be identical across rotation");
    assert.equal(trippedAfter, trippedBefore, "breaker verdict must be identical across rotation");
    assert.equal(trippedAfter, true, "sanity: 6 dispatches >= maxDispatches(5) really was tripped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotateLedger: sweep's credit-backfill dedup still suppresses a duplicate correction after rotation (no re-credit of an already-credited merge)", async () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-CREDITED";
    const prUrl = "https://github.com/acme/widgets/pull/42";

    // The ledger already carries merge credit for this task — runCreditBackfill's own
    // idempotence contract (hasMergeCredit) says a repeat pass must append nothing further.
    appendLedger(
      ledgerPath,
      { run_id: "r0", task_id: taskId, step: "verdict.merged", pr_url: prUrl } as LedgerLine,
      { ceilingBytes: Number.MAX_SAFE_INTEGER },
    );
    for (let n = 0; n < 250; n++) {
      writeFileSync(ledgerPath, noiseLine(n) + "\n", { flag: "a" });
    }

    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling));
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const summary = await runCreditBackfill(
      [{ taskId, prNumber: 42, prUrl, merged: true }],
      { ledgerPath, runId: "post-rotation-run", dryRun: false },
    );

    assert.equal(summary.corrected, 0, "a rotation must not cause an already-credited merge to be re-credited");
    assert.equal(summary.results[0]?.alreadyCredited, true, "credit dedup must still see the credit after rotation");
    assert.equal(summary.results[0]?.corrected, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rotateLedger: a malformed (non-JSON) line is archived, never retained live and never thrown on", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const taskId = "W1-MALFORMED";

    // A genuinely unparseable line -- e.g. a torn append this or a prior crash mid-write left
    // behind (see appendLedger's own doc). isDecisionRelevantRawLine must treat this as
    // non-decision-relevant (JSON.parse throws, caught, false) rather than letting the parse
    // error escape and abort the whole rotation.
    writeFileSync(ledgerPath, "{not valid json at all\n", { flag: "a" });
    appendLedger(ledgerPath, { run_id: "r0", task_id: taskId, step: "run.start" } as LedgerLine, {
      ceilingBytes: Number.MAX_SAFE_INTEGER,
    });
    for (let n = 0; n < 250; n++) {
      writeFileSync(ledgerPath, noiseLine(n) + "\n", { flag: "a" });
    }

    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, ceiling), "test setup sanity: padded past the ceiling");
    const result = rotateLedger(ledgerPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);

    const archiveContent = readArchiveContent(result.archivePath as string);
    assert.ok(archiveContent.includes("{not valid json at all"), "the malformed line survives verbatim in the archive");

    const liveContent = readFileSync(ledgerPath, "utf8");
    assert.ok(!liveContent.includes("{not valid json at all"), "a malformed line is never retained in the live view");

    const linesAfter = readLedgerLines(ledgerPath);
    assert.ok(
      linesAfter.some((l) => l.task_id === taskId && l.step === "run.start"),
      "the decision-relevant line right next to the malformed one still survives",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── THE FALSIFIER (review round 1's unmet criterion): the tests above prove rotateLedger's
// OUTPUT matches a self-referential expectation, which is non-responsive to "a rotation that
// drops a decision-relevant line FAILS" — that claim needs an observed FAILURE when a line is
// dropped, not merely a survival check against the same constant the code already filters by.
//
// Each test below runs the SAME real production consumer three times against three ledgers
// built from ONE original (decision line + realistic noise, exceeding the ceiling):
//   1. GROUND TRUTH  — the untouched original: what the consumer should answer.
//   2. LINE DROPPED  — the original with ONLY the one decision-relevant line under test
//      removed (everything else, including all noise, identical) — simulating exactly what
//      "a rotation that drops a decision-relevant line" looks like from the consumer's side.
//      Asserts the consumer's answer is WRONG (differs from ground truth) — the FAILURE the
//      claim names, observed for real, not merely asserted never to happen.
//   3. REAL ROTATION — rotateLedger's actual output on the SAME original. Asserts the
//      consumer's answer MATCHES ground truth — proving THIS specific step is retained
//      because a real consumer needs it (derived from consumers), not because it happens to
//      appear in a list this test could not have caught being wrong. ─────────────────────────

function noiseBlock(count: number, offset = 0): string {
  return Array.from({ length: count }, (_, i) => noiseLine(offset + i)).join("\n") + "\n";
}

/** Raw (unparsed) trimmed, non-empty lines of a ledger file — the shape
 *  `alreadyFiledForSignature` consumes (a `resolveLedgerUnion` match set is raw text, never
 *  pre-parsed objects), matching the discipline every FALSIFIER below already applies. */
function rawLines(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
}

/** The counterfactual ledger content: `original` with every line whose `step` is
 *  `droppedStep` removed, all else byte-identical — "a rotation that drops a
 *  decision-relevant line from the reader's view", isolated to exactly one step. */
function withoutStep(original: string, droppedStep: string): string {
  return original
    .split("\n")
    .filter((raw) => {
      const t = raw.trim();
      if (!t) return true;
      try {
        return (JSON.parse(t) as { step?: unknown }).step !== droppedStep;
      } catch {
        return true;
      }
    })
    .join("\n");
}

test("FALSIFIER — dispatch breaker: dropping run.start lines un-trips an actually-tripped breaker; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const taskId = "W1-FALSIFY-BREAKER";
    const original =
      Array.from({ length: 6 }, (_, i) => JSON.stringify({ run_id: `r${i}`, task_id: taskId, step: "run.start" })).join(
        "\n",
      ) +
      "\n" +
      noiseBlock(300);

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    const groundTruth = readLedgerLines(groundTruthPath);
    const trippedGroundTruth = isDispatchBreakerTripped(groundTruth, taskId, 5);
    assert.equal(trippedGroundTruth, true, "sanity: 6 dispatches >= maxDispatches(5) really is tripped");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "run.start"));
    const dropped = readLedgerLines(droppedPath);
    const trippedAfterDrop = isDispatchBreakerTripped(dropped, taskId, 5);
    assert.equal(
      trippedAfterDrop,
      false,
      "FALSIFIER: dropping run.start lines silently un-trips the breaker — this is the exact bug this task fixes",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    const rotated = readLedgerLines(rotatedPath);
    const trippedAfterRealRotation = isDispatchBreakerTripped(rotated, taskId, 5);
    assert.equal(
      trippedAfterRealRotation,
      trippedGroundTruth,
      "the REAL rotation retains run.start — it must read identically to ground truth, unlike the naive drop above",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — escalation dedup: dropping the dispatch.circuit_broken.escalated line re-opens a duplicate escalation issue; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const taskId = "W1-FALSIFY-ESCALATION";
    const task: Task = {
      id: taskId,
      title: "falsifier fixture",
      repo: "acme/widgets",
      depends_on: [],
      type: "implement",
      verify: "auto",
      risk: "medium",
      status: "blocked",
      attempts: 5,
    };
    const original =
      JSON.stringify({ run_id: "r0", task_id: taskId, step: "dispatch.circuit_broken.escalated", issue_url: "https://github.com/acme/widgets/issues/1", delivered: true }) +
      "\n" +
      noiseBlock(300);

    function issuesCreatingFake(): { calls: number; issues: IssueGateway } {
      const fake = {
        calls: 0,
        issues: {
          create: (_title: string, _body: string, _labels: string[]) => {
            fake.calls++;
            return `https://github.com/acme/widgets/issues/${100 + fake.calls}`;
          },
        },
      };
      return fake;
    }

    // Ground truth: the dedup line is present -> escalateCircuitBreak must be a no-op.
    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    const gtFake = issuesCreatingFake();
    escalateCircuitBreak(task, { owner: "acme", repo: "widgets", ledgerPath: groundTruthPath, runId: "run-gt", issues: gtFake.issues });
    assert.equal(gtFake.calls, 0, "sanity: already-escalated must not create a second issue");

    // Line dropped: the SAME dedup line removed -> escalateCircuitBreak (wrongly) fires again.
    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "dispatch.circuit_broken.escalated"));
    const dropFake = issuesCreatingFake();
    escalateCircuitBreak(task, { owner: "acme", repo: "widgets", ledgerPath: droppedPath, runId: "run-drop", issues: dropFake.issues });
    assert.equal(
      dropFake.calls,
      1,
      "FALSIFIER: dropping the escalation-dedup line causes a DUPLICATE escalation issue to be opened",
    );

    // Real rotation retains the dedup line -> still a no-op.
    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    const rotFake = issuesCreatingFake();
    escalateCircuitBreak(task, { owner: "acme", repo: "widgets", ledgerPath: rotatedPath, runId: "run-rot", issues: rotFake.issues });
    assert.equal(rotFake.calls, 0, "the REAL rotation retains the dedup line — no duplicate escalation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T4678: the verified fingerprint survives ledger rotation", () => {
  const dir = tmpDir();
  try {
    const ledgerPath = join(dir, "verified.ndjson");
    const evidence: StallEvidence = {
      freshCount: 3,
      excludedByReason: {},
      hasNewOwnedPr: false,
      prStates: [],
      shardHash: "unchanged-shard",
    };
    const ctx = { repo: "acme/widgets", ledgerPath, runId: "first" };
    const first = verifyStalledTask("W1-T4678", evidence, ctx);
    assert.equal(first.alreadyVerified, false);
    const original = readFileSync(ledgerPath, "utf8");

    // Positive falsifier: losing the marker really does make an unchanged fingerprint
    // look unverified. This is the behavior the real rotation must prevent.
    const droppedPath = join(dir, "dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "dispatch.circuit_broken.verified"));
    const lost = verifyStalledTask("W1-T4678", evidence, { ...ctx, ledgerPath: droppedPath });
    assert.equal(lost.alreadyVerified, false);

    writeFileSync(ledgerPath, noiseBlock(300), { flag: "a" });
    assert.ok(ledgerExceedsRotationCeiling(ledgerPath, 2_000));
    const rotation = rotateLedger(ledgerPath, { ceilingBytes: 2_000 });
    assert.equal(rotation.rotated, true);
    const after = verifyStalledTask("W1-T4678", evidence, { ...ctx, runId: "after-rotation" });
    assert.equal(after.alreadyVerified, true);
    assert.equal(after.fingerprint, first.fingerprint);
    assert.equal(
      readLedgerLines(ledgerPath).filter((line) => line.step === "dispatch.circuit_broken.verified").length,
      1,
      "rotation and the second read keep one marker for this fingerprint",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — credit-backfill dedup: dropping the verdict.merged line re-credits an already-credited merge; a real rotation never does", async () => {
  const dir = tmpDir();
  try {
    const taskId = "W1-FALSIFY-CREDIT";
    const prUrl = "https://github.com/acme/widgets/pull/42";
    const original =
      JSON.stringify({ run_id: "r0", task_id: taskId, step: "verdict.merged", pr_url: prUrl }) + "\n" + noiseBlock(300);
    const candidate = [{ taskId, prNumber: 42, prUrl, merged: true }];

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    const gtSummary = await runCreditBackfill(candidate, { ledgerPath: groundTruthPath, runId: "run-gt", dryRun: false });
    assert.equal(gtSummary.results[0]?.corrected, false, "sanity: already-credited must not re-correct");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "verdict.merged"));
    const dropSummary = await runCreditBackfill(candidate, { ledgerPath: droppedPath, runId: "run-drop", dryRun: false });
    assert.equal(
      dropSummary.results[0]?.corrected,
      true,
      "FALSIFIER: dropping the verdict.merged line causes a DUPLICATE verdict.merged correction to be appended",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    const rotSummary = await runCreditBackfill(candidate, { ledgerPath: rotatedPath, runId: "run-rot", dryRun: false });
    assert.equal(rotSummary.results[0]?.corrected, false, "the REAL rotation retains verdict.merged — no re-credit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — sweep dedup: dropping the sweep.disposed(armed) line re-arms an already-armed PR; a real rotation never does", async () => {
  const dir = tmpDir();
  try {
    const prNumber = 7;
    const pr: OpenPrView = {
      prNumber,
      prUrl: "https://github.com/acme/widgets/pull/7",
      taskId: "W1-FALSIFY-SWEEP",
      reviewState: "success",
      checksState: "green",
      unmetCriteria: [],
      priorStrikes: 0,
      lastActivityAt: new Date().toISOString(),
      headSha: "deadbeef",
      autoMergeArmed: false,
    };
    const original =
      // `head_sha` mirrors what the sweep really writes on a disposed line (impl-BC made
      // `prior.armed` sha-keyed, matching `prior.fixed` which always was). This fixture
      // predates that field; without it the dedup key is `7@` and never matches `7@deadbeef`.
      // The test's subject is ROTATION RETENTION, which is unchanged either way.
      JSON.stringify({ run_id: "r0", task_id: pr.taskId, step: "review.posted", pr_url: pr.prUrl, head_sha: pr.headSha, capped: false, plan_only: false }) +
      "\n" +
      JSON.stringify({ run_id: "r0", task_id: pr.taskId, step: "sweep.disposed", disposition: "mergeable", pr_number: prNumber, head_sha: pr.headSha, acted: true }) +
      "\n" +
      noiseBlock(300);

    async function armCount(ledgerPath: string): Promise<number> {
      let arms = 0;
      await runSweep(
        [pr],
        {
          arm: () => {
            arms++;
          },
          close: () => {},
          dispatchFix: () => {},
          escalate: () => {},
          ledgerPath,
          runId: "run-armcount",
        },
        DEFAULT_SWEEP_POLICY,
      );
      return arms;
    }

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    assert.equal(await armCount(groundTruthPath), 0, "sanity: already-armed must not re-arm");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "sweep.disposed"));
    assert.equal(
      await armCount(droppedPath),
      1,
      "FALSIFIER: dropping the sweep.disposed(armed) line causes a DUPLICATE arm() call",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    assert.equal(await armCount(rotatedPath), 0, "the REAL rotation retains sweep.disposed — no duplicate arm");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — ratify dedup: dropping the ratify.approved line makes an already-ratified proposal look un-ratified; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const proposalId = "W1-FALSIFY-RATIFY";
    const original =
      JSON.stringify({ run_id: "r0", task_id: proposalId, step: "ratify.approved" }) + "\n" + noiseBlock(300);

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    assert.equal(isRatifiedInLedger(readLedgerLines(groundTruthPath), proposalId), true, "sanity: recorded as ratified");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "ratify.approved"));
    assert.equal(
      isRatifiedInLedger(readLedgerLines(droppedPath), proposalId),
      false,
      "FALSIFIER: dropping ratify.approved makes an already-ratified proposal look un-ratified — re-offering it",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    assert.equal(
      isRatifiedInLedger(readLedgerLines(rotatedPath), proposalId),
      true,
      "the REAL rotation retains ratify.approved — still reads ratified",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — alert-escalation dedup: dropping the escalation.issue_opened line forgets a prior alert escalation; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const alertTaskId = "W1-FALSIFY-ALERT";
    const original =
      JSON.stringify({ run_id: "r0", task_id: alertTaskId, step: "escalation.issue_opened", class: "MANUAL" }) +
      "\n" +
      noiseBlock(300);

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    assert.ok(priorEscalatedAlertIds(readLedgerLines(groundTruthPath)).has(alertTaskId), "sanity: recorded as escalated");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "escalation.issue_opened"));
    assert.equal(
      priorEscalatedAlertIds(readLedgerLines(droppedPath)).has(alertTaskId),
      false,
      "FALSIFIER: dropping escalation.issue_opened forgets a prior alert escalation — it would re-fire",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    assert.ok(
      priorEscalatedAlertIds(readLedgerLines(rotatedPath)).has(alertTaskId),
      "the REAL rotation retains escalation.issue_opened — still remembered",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — fix-strike history: dropping a fix.review line hides that a strike already reached CI-green; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const taskId = "W1-FALSIFY-STRIKE";
    const original =
      JSON.stringify({ run_id: "r0", task_id: taskId, step: "fix.dispatch", strike: 1, round: "fresh", unmet_count: 2 }) +
      "\n" +
      JSON.stringify({ run_id: "r1", task_id: taskId, step: "fix.review", strike: 1, state: "success" }) +
      "\n" +
      noiseBlock(300);

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    const gtHistory = deriveStrikeHistory(readLedgerLines(groundTruthPath), taskId);
    assert.equal(gtHistory[0]?.ciGreen, true, "sanity: strike 1 reached CI green");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "fix.review"));
    const dropHistory = deriveStrikeHistory(readLedgerLines(droppedPath), taskId);
    assert.equal(
      dropHistory[0]?.ciGreen,
      false,
      "FALSIFIER: dropping fix.review hides that strike 1 ever reached CI green — history now looks incomplete",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    const rotHistory = deriveStrikeHistory(readLedgerLines(rotatedPath), taskId);
    assert.equal(rotHistory[0]?.ciGreen, true, "the REAL rotation retains fix.review — history still complete");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER — W1-T470 coverage-improvement dedupe: dropping the coverage.improvement.filed line makes an unchanged debt signature look un-filed; a real rotation never does", () => {
  const dir = tmpDir();
  try {
    const signature = "src/run-task.ts";
    const original =
      JSON.stringify({ run_id: "r0", task_id: "coverage-improve", step: "coverage.improvement.filed", signature }) +
      "\n" +
      noiseBlock(300);

    const groundTruthPath = join(dir, "ground-truth.ndjson");
    writeFileSync(groundTruthPath, original);
    assert.equal(alreadyFiledForSignature(rawLines(groundTruthPath), signature), true, "sanity: recorded as already filed");

    const droppedPath = join(dir, "line-dropped.ndjson");
    writeFileSync(droppedPath, withoutStep(original, "coverage.improvement.filed"));
    assert.equal(
      alreadyFiledForSignature(rawLines(droppedPath), signature),
      false,
      "FALSIFIER: dropping coverage.improvement.filed makes an unchanged debt signature look un-filed — injectCoverageImprovementTask would refile identical content, the unbounded loop design clause (4) exists to prevent",
    );

    const rotatedPath = join(dir, "real-rotation.ndjson");
    writeFileSync(rotatedPath, original);
    const ceiling = 2000;
    assert.ok(ledgerExceedsRotationCeiling(rotatedPath, ceiling));
    const result = rotateLedger(rotatedPath, { ceilingBytes: ceiling });
    assert.equal(result.rotated, true);
    assert.equal(
      alreadyFiledForSignature(rawLines(rotatedPath), signature),
      true,
      "the REAL rotation retains coverage.improvement.filed — still reads as already filed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T964 DESIGN (vi): THE FILE-SHA-BRACKETED MUTATION CHECK ──────────────────────────────
//
// "Read the sha256 of the edited file, remove the pinning, read it again and require it to
// DIFFER, run the suite and require the idempotency test to FAIL, restore, and require the sha
// to return to the original." (design note (vi), verbatim.) A positive test alone proves
// nothing: test/followup-rotation-idempotency.test.ts's "a re-mine after rotation yields the
// same candidate set" could in principle pass for reasons that have nothing to do with the
// three follow-up steps actually being pinned in DECISION_RELEVANT_LEDGER_STEPS — this test
// mutates the REAL, checked-out `src/lib/ledger.ts` on disk (restored in a `finally`, verified
// byte-identical by its own sha256 afterward) to remove exactly the three added lines, and
// spawns a REAL child `node --test` process, narrowed to ONLY that one positive test — the SAME
// house-dialect proof-execution shape `remudero-review`'s own `parseWhitelistedProof`/
// `narrowNameFilteredArgs` build for a bare `unit test: <name>` acceptance proof, and the SAME
// mutate/spawn/restore shape test/dispatch-lifetime-breaker.test.ts's own W1-T951 mutation
// check already established.
//
// Deliberately spawned from THIS file, targeting a DIFFERENT one:
// test/followup-rotation-idempotency.test.ts. Spawning that file from inside itself would
// re-enter this very mutation test recursively (the target file would spawn itself spawning
// itself...) — the same reason W1-T951's check lives in dispatch-lifetime-breaker.test.ts
// rather than inside open-pr-corroboration.test.ts, the file it actually mutates a consumer of.
//
// ISOLATION: THIS CHECK NO LONGER WRITES THE SHARED WORKSPACE. NOT A COVERAGE FIX.
// It used to write the REAL, checked-out `src/lib/ledger.ts` for the duration of a child spawn,
// restoring it in a `finally`. The restore always worked; the hazard was the WINDOW. `node --test`
// runs files in parallel by default, so any other worker that read or instrumented
// `src/lib/ledger.ts` inside that window saw a file whose `needle` had turned FOUR source lines
// into ONE — a net MINUS THREE below that point. A test must not edit its own subject in a
// workspace it shares with concurrent readers, whatever it restores afterwards. The mutation now
// lands on a COPY in a temp root and the child is pointed at that, the same shape
// test/unexecutable-proof-visibility.test.ts already uses (`cpSync(join(repoRoot, "src"), ...)`).
//
// WHAT THIS DOES NOT DO — AND THE MEASUREMENT SAYS SO PLAINLY. It does NOT fix the lcov
// source-map corruption W1-T2276 hardened `scripts/diff-coverage.mjs`'s reader against. Measured
// over the 57 test files importing `lib/ledger.js`: 16 duplicate `FN:` names on main, every pair
// exactly 3 lines apart; 27 after this sandbox; 19 after ALSO stripping `NODE_V8_COVERAGE` from
// the child; and 0 only when this test is skipped entirely. The decisive control — removing this
// one file from the union — gives 0 shifted records and 1 `SF:` block.
//
// THE MECHANISM, RECORDED BECAUSE IT IS THE VALUABLE PART — AND CORRECTED. `NODE_V8_COVERAGE` is
// set on the parent under `--experimental-test-coverage` and IS inherited by a `spawnSync` child,
// so the child collects coverage on whatever copy it imports. But THE MERGE KEY IS THE ABSOLUTE
// PATH, never the rendered one. The lcov reporter renders each absolute coverage URL relative to
// the REPORTING process's cwd, and only readers sharing one absolute path merge at all.
//
// Reproduced in miniature, both directions. TWO children importing TWO copies at DIFFERENT absolute
// paths produce TWO `SF:` blocks in the parent's report — `SF:src/lib/probemod.js` and
// `SF:sbroot/src/lib/probemod.js`, the second being the sandbox path expressed relative to the
// parent — and they cannot merge. ONE absolute path whose CONTENT SHIFTS between two reads produces
// ONE `SF:` block carrying TWO line-sets for the same functions (`FN:5,6,7` and `FN:3,5,6`) with the
// hits split across them, `FNDA:0` appearing twice for the same name. That second shape is the
// `src/lib/ledger.ts` shape, `FNDA` split included.
//
// SO SANDBOXING DOES NOT REMOVE A COLLISION — IT ADDS AN `SF:` BLOCK, and the duplicate-name count
// RISING from 16 to 27 is this change working, not regressing: un-sandboxed the two readers shared
// one absolute path and collapsed into a single block, and a distinct sandbox path can no longer
// merge into it. Closing the corruption is a separate change that must stop the child reporting at
// all, and note for whoever takes it: `delete env.NODE_V8_COVERAGE` IS A NO-OP — node re-injects the
// variable into every child regardless of the `env` option, and even a hand-built `{ PATH, HOME }`
// still carries it. Only `NODE_V8_COVERAGE: ""` lands, which is why the strip was left out of here.
//
// NOT FIXED HERE, AND DELIBERATELY: `test/dispatch-lifetime-breaker.test.ts`'s own W1-T951 check
// writes the real `src/lib/status.ts` in exactly this shape. A sibling instance of the same
// defect, out of scope for this one-concern change, named so it is not mistaken for absent.
test("W1-T964: removing the pinning fails the idempotency test", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const ledgerTsRelPath = join("src", "lib", "ledger.ts");
  const ledgerTsPath = join(repoRoot, ledgerTsRelPath);
  const targetTestFile = "test/followup-rotation-idempotency.test.ts";
  const positiveTestName = "W1-T964: a re-mine after rotation yields the same candidate set";

  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

  const original = readFileSync(ledgerTsPath, "utf8");
  const originalSha = sha256(original);

  const needle = '  "report.followups",\n  "followup.harvested",\n  "followup.deduped",\n]);';
  const occurrences = original.split(needle).length - 1;
  assert.equal(
    occurrences,
    1,
    "sanity: the three pinned follow-up steps must appear EXACTLY once, immediately before the " +
      "Set literal's close, or this mutation is not targeting the real pin",
  );
  const mutated = original.replace(needle, "]); // W1-T964 MUTATION: follow-up step pinning removed");

  const whitelisted = parseWhitelistedProof(`unit test: ${positiveTestName}`);
  assert.ok(whitelisted, "sanity: the proof text must parse as a name-filtered `unit test:` dialect proof");
  assert.ok(whitelisted!.nameFiltered, "sanity: it must be the name-filtered shape (carries --test-name-pattern)");
  const args = narrowNameFilteredArgs(whitelisted!.args, [targetTestFile]);

  // THE MUTATION LANDS ON A COPY, NEVER ON THE CHECKED-OUT FILE. `src/`, `test/setup/`
  // (the `--import ./test/setup/tmp-hygiene.ts` the child argv carries, plus the
  // `./reapable-prefix.js` that file imports) and the ONE target test are copied into a temp
  // sandbox; `node_modules` is symlinked so `tsx` resolves exactly as it does in the real tree.
  // The child then runs with `cwd` set to the sandbox, so its `../src/lib/ledger.js` resolves to
  // the MUTATED COPY while every concurrently-running worker in the real tree keeps reading the
  // committed file. Only `src/` (135 files) and one test file are copied, never all of `test/`.
  const sandbox = mkdtempSync(join(tmpdir(), "w1-t964-mutation-sandbox-"));
  let childResult: ReturnType<typeof spawnSync> | undefined;
  try {
    cpSync(join(repoRoot, "src"), join(sandbox, "src"), { recursive: true });
    // `plan/` is NOT optional: `loadPolicy` reads `plan/policy.yaml` on the target test's import
    // path, and without it the child dies with a PolicyError ENOENT — a NONZERO exit for entirely
    // the wrong reason, which would satisfy the check below vacuously. MEASURED while building
    // this fix: sandbox without `plan/` exits 1 on PolicyError; with it, exits 1 on the target
    // test's own assertion. The stdout assertion below is what makes that distinction load-bearing
    // rather than something a future sandbox change can silently lose again.
    cpSync(join(repoRoot, "plan"), join(sandbox, "plan"), { recursive: true });
    cpSync(join(repoRoot, "test", "setup"), join(sandbox, "test", "setup"), { recursive: true });
    // test/setup/retained-fixtures.ts re-exports `#scripts/lib/retained-fixtures.mjs`, which tmp-hygiene imports.
    mkdirSync(join(sandbox, "scripts", "lib"), { recursive: true });
    copyFileSync(join(repoRoot, "scripts", "lib", "retained-fixtures.mjs"), join(sandbox, "scripts", "lib", "retained-fixtures.mjs"));
    copyFileSync(join(repoRoot, targetTestFile), join(sandbox, targetTestFile));
    for (const f of ["package.json", "tsconfig.json"]) copyFileSync(join(repoRoot, f), join(sandbox, f));
    symlinkSync(join(repoRoot, "node_modules"), join(sandbox, "node_modules"));

    writeFileSync(join(sandbox, ledgerTsRelPath), mutated);
    const mutatedSha = sha256(readFileSync(join(sandbox, ledgerTsRelPath), "utf8"));
    assert.notEqual(mutatedSha, originalSha, "the mutation must actually change the sandbox copy's bytes");
    assert.equal(
      sha256(readFileSync(ledgerTsPath, "utf8")),
      originalSha,
      "the CHECKED-OUT ledger.ts must be untouched while the mutated child runs — a concurrent " +
        "worker instrumenting it must never observe a copy 3 lines shorter than the committed file",
    );

    // `NODE_TEST_CONTEXT` (set by node's OWN test runner on the process running THIS test) is
    // inherited by a plain `spawnSync` env by default — and node's test runner treats its
    // presence as "this is a recursive `run()` call" and SKIPS running any files at all, exiting
    // 0 having executed nothing. Strip it so the child is a genuinely independent `node --test`
    // invocation, not a no-op that would make this check pass for the wrong reason (a silently-
    // skipped child looks identical to a clean exit).
    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    // W1-T2732: blank the coverage session var too -- `delete` is a no-op on it, and an unblanked
    // value would silently enrol this child in whatever coverage session is running this suite.
    childEnv.NODE_V8_COVERAGE = undefined;
    // `cwd: sandbox` is the whole point: the child's `../src/lib/ledger.js` must resolve to the
    // MUTATED COPY, never to the checked-out file.
    childResult = spawnSync(process.execPath, args, { cwd: sandbox, encoding: "utf8", timeout: 90_000, env: childEnv });
  } finally {
    // The sandbox goes away regardless of what the child did. There is nothing to RESTORE: the
    // checked-out tree was never written, so a throw or a timeout cannot leave it mutated — the
    // failure mode the old restore-in-finally existed to bound is now structurally absent.
    rmSync(sandbox, { recursive: true, force: true });
  }

  assert.equal(
    sha256(readFileSync(ledgerTsPath, "utf8")),
    originalSha,
    "the checked-out ledger.ts must be byte-identical after the check — it is never written at all",
  );
  assert.ok(childResult, "sanity: the child process must actually have been spawned");
  assert.notEqual(
    childResult!.status,
    0,
    `removing the follow-up step pinning must fail the idempotency test — child exited ${childResult!.status}\n` +
      `stdout:\n${childResult!.stdout}\nstderr:\n${childResult!.stderr}`,
  );
  // AND IT MUST HAVE FAILED ON THE TARGET TEST ITSELF. A nonzero exit alone is satisfied by a
  // crashed import, a missing fixture or a runner error just as well as by the mutation being
  // detected — the same "looks identical to a clean exit" hazard the NODE_TEST_CONTEXT note above
  // guards on the other side. Requiring the child's own TAP line names the positive test as
  // FAILING is what ties this check to the behaviour it claims to prove.
  assert.ok(
    String(childResult!.stdout ?? "").includes(`not ok 1 - ${positiveTestName}`),
    `the child must fail ON the idempotency test, not merely exit nonzero for some other reason\n` +
      `stdout:\n${childResult!.stdout}\nstderr:\n${childResult!.stderr}`,
  );
});

test("W1-T17667 criterion 5: ledger rotation reappend stays on the ledger file", (t) => {
  const dir = tmpDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledgerPath = join(dir, "ledger.ndjson");
  const other = join(dir, "other.ndjson");
  writeFileSync(other, "");
  writeFileSync(ledgerPath, (JSON.stringify({ step: "fixture", detail: "x".repeat(1000) }) + "\n").repeat(300));
  assert.throws(() => appendLedger(ledgerPath,
    { step: "review.posted", run_id: "boundary", task_id: "W1-T17667" }, {
      ceilingBytes: 1e12,
      fstat: () => {
        assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 50_000, smoothingWindowMs: 0 }).rotated, true);
        renameSync(ledgerPath, join(dir, "rotated-live.ndjson"));
        symlinkSync(other, ledgerPath);
        return { mtimeMs: 0 };
      },
    }), { code: "ELOOP" });
  assert.equal(readFileSync(other, "utf8"), "");
});
