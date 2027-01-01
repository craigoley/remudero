import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import {
  aggregateByClass,
  aggregateByType,
  applyContestedLifecycle,
  applyContradictionResolution,
  assertArchitectAboveWorker,
  buildGather,
  calibrationTable,
  classCalibrationTable,
  codeFilesInDiff,
  contradictionQuestion,
  DEGRADED_SUCCESS_SIGNALS,
  extractStandingRules,
  fixDispatchCountByRun,
  flagContradictions,
  gatherRuns,
  keyContradictionCandidates,
  mastCategoryDistribution,
  mergedSince,
  mineDegradedSuccess,
  mineFollowups,
  mineOverrunClasses,
  mineProceduralCandidates,
  OVERRUN_VERDICTS,
  ownBranchOf,
  parseLedger,
  phraseProceduralCandidate,
  planHealthSweep,
  PROCEDURAL_SUCCESS_SIGNALS,
  recordFollowupHarvest,
  renderContradictions,
  renderDegradedSuccess,
  renderFollowupCandidates,
  renderGather,
  renderOrientation,
  checkRetroIntegrity,
  DEFAULT_RETRO_DAYS_THRESHOLD,
  DEFAULT_RETRO_MERGES_THRESHOLD,
  defaultRetroTriggerPolicy,
  evaluateRetroTrigger,
  renderOverrunProposals,
  renderPlanHealth,
  renderProceduralCandidates,
  shippedSince,
  STATUS_FIELD_RE,
  taskDefectCounts,
  tierOf,
  verdictDistribution,
  type ContradictionCandidatePair,
  type DegradedSuccessSignal,
  type ProceduralCandidate,
  type RetroTriggerPolicy,
  type RunSummary,
  type ShippedGithub,
} from "../src/lib/retro.js";
import { RETIREMENT_REASONS, type Task } from "../src/lib/plan.js";
import { selectLearnings, type LearningEntry } from "../src/lib/learnings.js";
import { configPath } from "../src/lib/config.js";
import { withLiveWritesAllowed } from "../src/lib/live-write-guard.js";
import { offlineGithub } from "./setup/offline-github.js";
import { ghShim } from "./helpers/gh-shim.js";
import { planHealthSweepSectionFor, retroCommand } from "../src/run-task.js";

// A recorded ledger fixture: two implement runs (one merged, one budget-blocked)
// and a recon run, exactly as run-task.ts writes them.
const LEDGER = [
  `{"ts":"2026-01-01T00:00:00.000Z","run_id":"A","task_id":"TA","step":"run.start","type":"implement","budget_usd":100,"task_class":"docs"}`,
  `{"ts":"2026-01-01T00:01:00.000Z","run_id":"A","task_id":"TA","step":"recon.done","num_turns":2,"cost_usd":0.2}`,
  `{"ts":"2026-01-01T00:02:00.000Z","run_id":"A","task_id":"TA","step":"implement.done","num_turns":10,"cost_usd":1.5}`,
  `{"ts":"2026-01-01T00:03:00.000Z","run_id":"A","task_id":"TA","step":"pr.opened","pr_url":"https://github.com/o/r/pull/1"}`,
  `{"ts":"2026-01-01T00:04:00.000Z","run_id":"A","task_id":"TA","step":"verdict","verdict":"merged","cost_usd":2.0,"pr_url":"https://github.com/o/r/pull/1"}`,
  `torn line that is not json {{{`,
  `{"ts":"2026-01-02T00:00:00.000Z","run_id":"B","task_id":"TB","step":"run.start","type":"implement","budget_usd":100,"task_class":"src"}`,
  `{"ts":"2026-01-02T00:01:00.000Z","run_id":"B","task_id":"TB","step":"recon.done","num_turns":2}`,
  `{"ts":"2026-01-02T00:02:00.000Z","run_id":"B","task_id":"TB","step":"implement.done","num_turns":30}`,
  `{"ts":"2026-01-02T00:03:00.000Z","run_id":"B","task_id":"TB","step":"verdict","verdict":"blocked_budget","cost_usd":5.0}`,
  `{"ts":"2026-01-03T00:00:00.000Z","run_id":"C","task_id":"TC","step":"run.start","type":"diagnose"}`,
  `{"ts":"2026-01-03T00:01:00.000Z","run_id":"C","task_id":"TC","step":"verdict","verdict":"merged","cost_usd":0.3}`,
].join("\n");

test("parseLedger skips torn lines and keeps the valid ones", () => {
  const recs = parseLedger(LEDGER);
  assert.equal(recs.filter((r) => r.step === "run.start").length, 3);
});

test("gatherRuns reduces per-run: type, verdict, cost, summed turns, prUrl", () => {
  const runs = gatherRuns(parseLedger(LEDGER));
  const a = runs.find((r) => r.runId === "A")!;
  assert.equal(a.type, "implement");
  assert.equal(a.verdict, "merged");
  assert.equal(a.costUsd, 2.0); // the verdict line's total, not the per-step costs
  assert.equal(a.numTurns, 12); // recon 2 + implement 10
  assert.equal(a.prUrl, "https://github.com/o/r/pull/1");
  const b = runs.find((r) => r.runId === "B")!;
  assert.equal(b.verdict, "blocked_budget");
  assert.equal(b.numTurns, 32);
});

test("gatherRuns reads the W1-T167 task_class off run.start; a run that never logged it has no taskClass", () => {
  const runs = gatherRuns(parseLedger(LEDGER));
  assert.equal(runs.find((r) => r.runId === "A")!.taskClass, "docs");
  assert.equal(runs.find((r) => r.runId === "B")!.taskClass, "src");
  assert.equal(runs.find((r) => r.runId === "C")!.taskClass, undefined);
});

test("aggregateByClass (W1-T167): per-class cost/outcome so the retro can evaluate the routing table", () => {
  const agg = aggregateByClass(gatherRuns(parseLedger(LEDGER)));
  const docs = agg.find((c) => c.taskClass === "docs")!;
  assert.equal(docs.runs, 1);
  assert.equal(docs.totalCostUsd, 2.0);
  assert.equal(docs.merged, 1);
  assert.equal(docs.mergeRate, 1);
  const src = agg.find((c) => c.taskClass === "src")!;
  assert.equal(src.runs, 1);
  assert.equal(src.totalCostUsd, 5.0);
  assert.equal(src.merged, 0);
  assert.equal(src.mergeRate, 0);
  // A run that omitted task_class is grouped under "unknown" — NEVER dropped
  // (W1-T167 acceptance: "a run that omits the class/cost FAILS" — omitting it
  // from the aggregate entirely would be the same failure by a different name).
  const unknown = agg.find((c) => c.taskClass === "unknown")!;
  assert.equal(unknown.runs, 1);
  assert.equal(unknown.totalCostUsd, 0.3);
});

test("classCalibrationTable renders a markdown table with a row per class, including merge rate", () => {
  const table = classCalibrationTable(aggregateByClass(gatherRuns(parseLedger(LEDGER))));
  assert.match(table, /task_class \| runs \| merged \| merge rate/);
  assert.match(table, /\| docs \| 1 \| 1 \| 100%/);
  assert.match(table, /\| src \| 1 \| 0 \| 0%/);
});

test("buildGather includes byClass (W1-T167) alongside byType, and renderGather prints it", () => {
  const g = buildGather({ ledgerNdjson: LEDGER, learningsMd: "# L\n" });
  const docs = g.byClass.find((c) => c.taskClass === "docs")!;
  assert.equal(docs.runs, 1);
  assert.equal(docs.merged, 1);
  assert.equal(docs.turnInputRows, 2);
  assert.equal(docs.outputTokenInputRows, 0);
  assert.match(renderGather(g), /Calibration \(BY TASK CLASS, W1-T167\)/);
  assert.match(renderGather(g), /\| docs \| 1 \| 1 \| 100%/);
});

test("aggregateByType is the calibration data mounts.yaml needs (avg cost + turns by type)", () => {
  const agg = aggregateByType(gatherRuns(parseLedger(LEDGER)));
  const impl = agg.find((t) => t.type === "implement")!;
  assert.equal(impl.runs, 2);
  assert.equal(impl.totalCostUsd, 7.0);
  assert.equal(impl.avgCostUsd, 3.5);
  assert.equal(impl.avgTurns, 22); // (12 + 32) / 2
  assert.equal(impl.merged, 1);
});

test("verdictDistribution counts each terminal verdict", () => {
  const dist = verdictDistribution(gatherRuns(parseLedger(LEDGER)));
  assert.deepEqual(dist, { blocked_budget: 1, merged: 2 });
});

test("mergedSince returns merged runs strictly after the marker ts, keyed by task", () => {
  const runs = gatherRuns(parseLedger(LEDGER));
  assert.deepEqual(mergedSince(runs, undefined).map((r) => r.taskId), ["TA", "TC"]);
  // A marker after run A excludes it; C (2026-01-03) still counts.
  assert.deepEqual(mergedSince(runs, "2026-01-02T00:00:00.000Z").map((r) => r.taskId), ["TC"]);
});

test("Tier Invariant (G-17): the Architect must OUTRANK the worker (fail-closed)", () => {
  assert.equal(tierOf("opus"), 3);
  assert.equal(tierOf("sonnet"), 2);
  assert.doesNotThrow(() => assertArchitectAboveWorker("opus", "sonnet"));
  assert.doesNotThrow(() => assertArchitectAboveWorker("claude-opus-4-8", "claude-sonnet-5"));
  assert.throws(() => assertArchitectAboveWorker("sonnet", "sonnet"), /Tier Invariant/);
  assert.throws(() => assertArchitectAboveWorker("sonnet", "opus"), /Tier Invariant/);
});

test("calibrationTable renders a markdown table with a row per type", () => {
  const table = calibrationTable(aggregateByType(gatherRuns(parseLedger(LEDGER))));
  assert.match(table, /task_type \| runs \| merged \| avg \$/);
  assert.match(table, /\| implement \| 2 \| 1 \|/);
  assert.match(table, /\| diagnose \| 1 \| 1 \|/);
});

test("codeFilesInDiff: a plan-only diff touches no src/test; a code diff is caught (fail-closed guard)", () => {
  const planOnly = [
    "diff --git a/MASTER-PLAN.md b/MASTER-PLAN.md",
    "+++ b/MASTER-PLAN.md",
    "+a plan edit",
    "+++ b/LEARNINGS.md",
    "+a learning",
  ].join("\n");
  assert.deepEqual(codeFilesInDiff(planOnly), []);
  const withCode = planOnly + "\n+++ b/src/run-task.ts\n+code\n+++ b/test/x.test.ts\n+t";
  assert.deepEqual(codeFilesInDiff(withCode), ["src/run-task.ts", "test/x.test.ts"]);
});

// ── W1-T51: SHIPPED union (ledger ∪ GitHub-derived trailered merges), P9 ownership assert + correction-awareness ──

// A ledger fixture with: a blocked run whose task later merged gate-side (T-GATE), a
// clean ledger-merged run whose PR IS its own branch (T-OK), and a run modeled on the
// real W1-T54b/#80/#91 false-attribution incident: verdict.pr_url claims #80 (foreign,
// Dependabot's PR) but a correction.provenance line names the true #91.
const SHIP_LEDGER = [
  `{"ts":"2026-02-01T00:00:00.000Z","run_id":"RGATE","task_id":"T-GATE","step":"run.start","type":"implement"}`,
  `{"ts":"2026-02-01T00:01:00.000Z","run_id":"RGATE","task_id":"T-GATE","step":"verdict","verdict":"blocked_review","cost_usd":1.1}`,
  `{"ts":"2026-02-01T01:00:00.000Z","run_id":"ROK","task_id":"T-OK","step":"run.start","type":"implement"}`,
  `{"ts":"2026-02-01T01:01:00.000Z","run_id":"ROK","task_id":"T-OK","step":"pr.opened","pr_url":"https://github.com/o/r/pull/10"}`,
  `{"ts":"2026-02-01T01:02:00.000Z","run_id":"ROK","task_id":"T-OK","step":"verdict","verdict":"merged","cost_usd":2.2,"pr_url":"https://github.com/o/r/pull/10"}`,
  `{"ts":"2026-02-01T02:00:00.000Z","run_id":"W1-T54b-1784151420811","task_id":"W1-T54b","step":"run.start","type":"implement"}`,
  `{"ts":"2026-02-01T02:01:00.000Z","run_id":"W1-T54b-1784151420811","task_id":"W1-T54b","step":"pr.opened","pr_url":"https://github.com/o/r/pull/80"}`,
  `{"ts":"2026-02-01T02:02:00.000Z","run_id":"W1-T54b-1784151420811","task_id":"W1-T54b","step":"verdict","verdict":"merged","cost_usd":3.3,"pr_url":"https://github.com/o/r/pull/80"}`,
  `{"ts":"2026-02-01T02:03:00.000Z","run_id":"W1-T54b-1784151420811","task_id":"W1-T54b","step":"correction.provenance","claimed_pr_url":"https://github.com/o/r/pull/80","actual_pr_url":"https://github.com/o/r/pull/91"}`,
].join("\n");

test("ownBranchOf: a run's own branch is deterministic run-<runId> (matches run-task.ts worktree naming)", () => {
  assert.equal(ownBranchOf("ROK"), "run-ROK");
});

test("gatherRuns: a correction.provenance line OVERRIDES verdict.pr_url (never the claimed URL)", () => {
  const runs = gatherRuns(parseLedger(SHIP_LEDGER));
  const corrected = runs.find((r) => r.runId === "W1-T54b-1784151420811")!;
  assert.equal(corrected.prUrl, "https://github.com/o/r/pull/91");
  assert.equal(corrected.correctedFromPrUrl, "https://github.com/o/r/pull/80");
  // An uncorrected run is untouched.
  const ok = runs.find((r) => r.runId === "ROK")!;
  assert.equal(ok.prUrl, "https://github.com/o/r/pull/10");
  assert.equal(ok.correctedFromPrUrl, undefined);
});

function fakeGithub(overrides: Partial<ShippedGithub> = {}): ShippedGithub {
  return { findMergedByTrailer: () => null, headRefName: () => undefined, ...overrides };
}

test("shippedSince: a gate-side merge (blocked run, later merged on GitHub) is credited + annotated + the discrepancy is NAMED", () => {
  const runs = gatherRuns(parseLedger(SHIP_LEDGER));
  const github = fakeGithub({
    findMergedByTrailer: (taskId) =>
      taskId === "T-GATE" ? { number: 42, url: "https://github.com/o/r/pull/42" } : null,
    headRefName: (url) => (url === "https://github.com/o/r/pull/42" ? "run-RGATE" : undefined),
  });
  const { shipped, discrepancies } = shippedSince(runs, undefined, github);
  const gate = shipped.find((s) => s.taskId === "T-GATE");
  assert.ok(gate, "gate-side merge must appear in SHIPPED additions");
  assert.equal(gate!.source, "github");
  assert.equal(gate!.annotation, "gate-side merge; run ended blocked_review");
  assert.ok(
    discrepancies.some((d) => d.includes("T-GATE") && d.includes("blocked_review")),
    "the discrepancy must be NAMED in the retro output",
  );
});

test("shippedSince: a ledger-merged run with matching ownership behaves as today — included, no annotation", () => {
  const runs = gatherRuns(parseLedger(SHIP_LEDGER));
  const github = fakeGithub({
    headRefName: (url) => (url === "https://github.com/o/r/pull/10" ? "run-ROK" : undefined),
  });
  const { shipped } = shippedSince(runs, undefined, github);
  const ok = shipped.find((s) => s.taskId === "T-OK");
  assert.ok(ok);
  assert.equal(ok!.source, "ledger");
  assert.equal(ok!.annotation, undefined);
});

test("shippedSince: P9 OWNERSHIP ASSERT rejects a trailered PR whose head branch is NOT the claiming run's branch (the #80/W1-T54b class) — never credited; a matching branch IS credited", () => {
  const runs = gatherRuns(parseLedger(SHIP_LEDGER));
  const github = fakeGithub({
    // #80 is foreign (Dependabot's branch); #91 (the corrected URL) IS this run's own branch.
    headRefName: (url) => {
      if (url === "https://github.com/o/r/pull/80") return "dependabot/npm_and_yarn/x";
      if (url === "https://github.com/o/r/pull/91") return "run-W1-T54b-1784151420811";
      return undefined;
    },
  });
  const { shipped, discrepancies } = shippedSince(runs, undefined, github);
  // Correction-aware: the run is credited to #91 (its real, owned PR) — never #80.
  const credited = shipped.find((s) => s.taskId === "W1-T54b");
  assert.ok(credited, "the corrected, owned PR must be credited");
  assert.equal(credited!.prUrl, "https://github.com/o/r/pull/91");
  assert.ok(!shipped.some((s) => s.prUrl === "https://github.com/o/r/pull/80"), "the foreign #80 must NEVER be credited");
  assert.ok(
    !discrepancies.some((d) => d.includes("W1-T54b")),
    "no rejection needed for W1-T54b once the correction is honored — #80 was never even checked",
  );
});

test("shippedSince: OWNERSHIP ASSERT rejects when no correction exists and the ledger's own claimed PR is foreign — GitHub-side trailer with a mismatched branch is rejected too", () => {
  const runs: ReturnType<typeof gatherRuns> = [
    { runId: "RFOREIGN", taskId: "T-FOREIGN", type: "implement", startTs: "2026-03-01T00:00:00.000Z", verdict: "merged", costUsd: 1, numTurns: 5, prUrl: "https://github.com/o/r/pull/999" },
    { runId: "RGATE2", taskId: "T-GATE2", type: "implement", startTs: "2026-03-01T00:00:00.000Z", verdict: "blocked_budget", costUsd: 1, numTurns: 5 },
  ];
  const github = fakeGithub({
    headRefName: (url) => (url === "https://github.com/o/r/pull/999" ? "someone-elses-branch" : undefined),
    findMergedByTrailer: (taskId) =>
      taskId === "T-GATE2" ? { number: 7, url: "https://github.com/o/r/pull/7" } : null,
    // pull/7's head branch resolves to something other than run-RGATE2 too.
  });
  const { shipped, discrepancies } = shippedSince(runs, undefined, github);
  assert.deepEqual(shipped, []);
  assert.ok(discrepancies.some((d) => d.includes("T-FOREIGN") && /reject/i.test(d)));
  assert.ok(discrepancies.some((d) => d.includes("T-GATE2") && /reject/i.test(d)));
});

test("buildGather: without a github gateway, shipped falls back to the ledger-only list (no regression, no unverified annotation)", () => {
  const g = buildGather({ ledgerNdjson: SHIP_LEDGER, learningsMd: "# L\n- a\n" });
  assert.ok(g.shipped.some((s) => s.taskId === "T-OK"));
  assert.ok(g.shipped.every((s) => s.annotation === undefined));
  assert.deepEqual(g.discrepancies, []);
});

test("buildGather: with a github gateway, shipped is the full union and renderGather names the discrepancies", () => {
  const github = fakeGithub({
    findMergedByTrailer: (taskId) =>
      taskId === "T-GATE" ? { number: 42, url: "https://github.com/o/r/pull/42" } : null,
    headRefName: (url) =>
      url === "https://github.com/o/r/pull/42" ? "run-RGATE" : url === "https://github.com/o/r/pull/10" ? "run-ROK" : undefined,
  });
  const g = buildGather({ ledgerNdjson: SHIP_LEDGER, learningsMd: "# L\n- a\n", github });
  assert.ok(g.shipped.some((s) => s.taskId === "T-GATE" && s.annotation));
  assert.ok(g.discrepancies.some((d) => d.includes("T-GATE")));
});

test("buildGather scopes runs by the marker and computes the learnings delta", () => {
  const g = buildGather({
    ledgerNdjson: LEDGER,
    learningsMd: "# L\n- a\n- b\n- c\n",
    sinceTs: "2026-01-02T00:00:00.000Z",
    learningsAtMarker: 1,
  });
  // Only runs started after the marker: B (2026-01-02 is NOT strictly after) and C.
  assert.equal(g.totalRuns, 1); // only C started strictly after 2026-01-02T00:00:00
  assert.equal(g.learningsNow, 3);
  assert.equal(g.learningsNow - g.learningsAtMarker, 2);
});

// ── §5C plan-health sweep (W1-T20d) ────────────────────────────────────────

/** A minimal, otherwise-clean OPEN Task fixture (mirrors test/task-linter.test.ts's shape). */
function task(over: Partial<Task> & { id: string }): Task {
  return {
    title: over.id,
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    origin: "architect",
    acceptance: [{ claim: "does the thing", proof: "unit test test/foo.test.ts asserts the thing" }],
    ...over,
  };
}

test("planHealthSweep: an OPEN task violating a standing rule (Rule 19 sizing) is FLAGGED and a corrective task is filed", () => {
  const violating = task({
    id: "W1-T-SEED",
    files: ["src/lib/foo.ts"],
    acceptance: [
      { claim: "the daemon does X", proof: "unit test asserts X" },
      { claim: "launchctl loads the unit", proof: "unit test asserts the unit" },
    ],
  });
  const clean = task({ id: "W1-T-CLEAN", files: ["src/lib/bar.ts"] });
  const report = planHealthSweep([violating, clean]);
  assert.equal(report.flags.length, 1);
  assert.equal(report.flags[0]!.taskId, "W1-T-SEED");
  assert.ok(report.flags[0]!.violations.some((v) => v.check === "sizing"));
  assert.equal(report.correctiveTasks.length, 1);
  assert.equal(report.correctiveTasks[0]!.forTaskId, "W1-T-SEED");
  assert.equal(report.correctiveTasks[0]!.origin, "retro#plan-health");
  assert.ok(/sizing/.test(report.correctiveTasks[0]!.title));
});

test("planHealthSweep: a MERGED/DONE task is out of scope even if it would otherwise violate a rule", () => {
  const shippedButBad = task({
    id: "W1-T-OLD",
    status: "merged",
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const report = planHealthSweep([shippedButBad]);
  assert.deepEqual(report.flags, []);
  assert.deepEqual(report.correctiveTasks, []);
});

test("planHealthSweep: every retirement reason is out of scope even if it would otherwise violate a rule", () => {
  const retiredTasks = RETIREMENT_REASONS.map((retirement, index) =>
    task({
      id: `W1-T-RETIRED-${index}`,
      status: "blocked",
      retirement,
      files: ["src/lib/foo.ts"],
      acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
    }),
  );
  const report = planHealthSweep(retiredTasks);
  assert.deepEqual(report.flags, []);
  assert.deepEqual(report.correctiveTasks, []);
});

test("planHealthSweep: a non-retired twin with the same violation is still flagged and proposed", () => {
  const activeTwin = task({
    id: "W1-T-ACTIVE-TWIN",
    status: "blocked",
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const report = planHealthSweep([activeTwin]);
  assert.deepEqual(
    report.flags.map((f) => f.taskId),
    ["W1-T-ACTIVE-TWIN"],
  );
  assert.deepEqual(
    report.correctiveTasks.map((c) => c.forTaskId),
    ["W1-T-ACTIVE-TWIN"],
  );
  assert.ok(report.flags[0]!.violations.some((v) => v.check === "sizing"));
});

test("planHealthSweep: merged and retired exclusions compose without flags or corrective proposals", () => {
  const retiredButBad = task({
    id: "W1-T-RETIRED",
    status: "blocked",
    retirement: RETIREMENT_REASONS[0]!,
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const mergedButBad = task({
    id: "W1-T-MERGED",
    status: "merged",
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const report = planHealthSweep([retiredButBad, mergedButBad]);
  assert.deepEqual(report.flags, []);
  assert.deepEqual(report.correctiveTasks, []);
});

// ── W1-T367: "already shipped" is decided by the DERIVED projection, not the decorative
// yaml `status:` field — the whole point of this task. MEASURED: at cdf885a the yaml
// credited only 2 of 359 tasks merged/done, so the pre-fix skip (keyed on `task.status`
// directly) cleared 2 and re-linted 357 tasks a run, 248 of them already shipped. These two
// tests drive the new `isMerged` parameter directly and prove BOTH directions: a stale yaml
// `queued` status no longer prevents the skip when the projection says merged, and a stale
// yaml `merged` status no longer forces a skip when the projection says NOT merged.
test("planHealthSweep: a task whose yaml status still says 'queued' is skipped when the derived isMerged says it already merged", () => {
  const staleQueued = task({
    id: "W1-T-STALE-MERGED",
    status: "queued", // the decorative field never caught up — this is the measured 248/359 shape
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const report = planHealthSweep([staleQueued], () => ({}), (t) => t.id === "W1-T-STALE-MERGED");
  assert.deepEqual(report.flags, [], "the derived projection says merged, so it is out of scope despite yaml 'queued'");
  assert.deepEqual(report.correctiveTasks, []);
});

test("planHealthSweep: a task whose yaml status says 'merged' is still linted when the derived isMerged says it is NOT merged", () => {
  const staleMerged = task({
    id: "W1-T-STALE-OPEN",
    status: "merged", // a hand-edited/stale yaml row — must not be trusted over the projection
    files: ["src/lib/foo.ts"],
    acceptance: [{ claim: "the daemon does X", proof: "unit test asserts X" }],
  });
  const report = planHealthSweep([staleMerged], () => ({}), () => false);
  assert.equal(report.flags.length, 1, "the derived projection says NOT merged, so it stays in scope despite yaml 'merged'");
  assert.equal(report.flags[0]!.taskId, "W1-T-STALE-OPEN");
  assert.equal(report.correctiveTasks.length, 1);
});

test("planHealthSweep: a WARN-only violation (budget-sanity) is never filed as a corrective task", () => {
  const t = task({ id: "W1-T-WARN", files: ["src/lib/foo.ts"] });
  const report = planHealthSweep([t], () => ({ mountMaxTurns: 10, calibration: { avgTurns: 45.2 } }));
  assert.deepEqual(report.flags, []);
  assert.deepEqual(report.correctiveTasks, []);
});

test("renderPlanHealth reports 'no violations' when the open queue is clean", () => {
  const report = planHealthSweep([task({ id: "W1-T-CLEAN", files: ["src/lib/foo.ts"] })]);
  assert.match(renderPlanHealth(report), /No violations/);
});

test("renderPlanHealth names the flagged task and its corrective task when the queue is dirty", () => {
  const violating = task({
    id: "W1-T-SEED",
    acceptance: [{ claim: "operator confirms the thing", proof: "unit test asserts the thing" }],
  });
  const report = planHealthSweep([violating]);
  const rendered = renderPlanHealth(report);
  assert.match(rendered, /W1-T-SEED/);
  assert.match(rendered, /Plan-health: fix W1-T-SEED/);
});

// ── W1-T358: the sweep is wired INTO the retro gather, not just callable in isolation ──
//
// planHealthSweep/renderPlanHealth were fully implemented and unit-tested above as PURE
// functions, but nothing in run-task.ts ever called them — the forward-only gap Standing
// rule 20 itself names (a task is graded once, at filing time, and never re-graded against
// a rule added or tightened afterward). These two tests close that: one drives the real
// exported `planHealthSweepSectionFor(repoRoot)` helper directly against a fixture
// `plan/tasks.yaml`, the other drives the REAL `retroCommand(["--dry-run"])` end to end and
// asserts the rendered section is actually IN the printed report — the exact promise
// `renderPlanHealth`'s own doc comment makes ("printed by --dry-run").

test("planHealthSweepSectionFor: renders the plan-health section from a repoRoot's plan/tasks.yaml, and degrades to '' when the file is absent (W1-T358)", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-health-section-`));
  // W1-T2783: prove the fixture itself carries the sanctioned reapable prefix, not just that
  // the callsite lexically interpolates the constant — the boot sweep only reaps a directory
  // whose actual on-disk name starts with RMD_TMP_PREFIX.
  assert.ok(
    basename(root).startsWith(RMD_TMP_PREFIX),
    `fixture root ${root} must carry the sanctioned ${RMD_TMP_PREFIX} prefix so the boot sweep can reap it`,
  );
  try {
    // Absent plan/tasks.yaml: degrades to no section, never a throw — same discipline as
    // netStateAdvisorySectionFor's absent-MASTER-PLAN.md branch.
    assert.equal(planHealthSweepSectionFor(root), "");

    // A dirty queue: the SAME sizing (Rule 19) trigger the pure planHealthSweep test above
    // uses (files: [src/lib/foo.ts] + acceptance text naming the daemon/launchd subsystems
    // ⇒ 3 distinct subsystems at risk:medium ⇒ blocking sizing violation).
    mkdirSync(join(root, "plan"), { recursive: true });
    const yaml = [
      "- id: W1-T-SEED",
      "  title: plan-health integration probe",
      "  repo: remudero",
      "  type: implement",
      "  verify: auto",
      "  risk: medium",
      "  status: queued",
      "  origin: architect",
      "  files: [src/lib/foo.ts]",
      "  acceptance:",
      "    - claim: the daemon does X",
      "      proof: unit test asserts X",
      "    - claim: launchctl loads the unit",
      "      proof: unit test asserts the unit",
      "",
    ].join("\n");
    writeFileSync(join(root, "plan", "tasks.yaml"), yaml);
    const section = planHealthSweepSectionFor(root);
    assert.match(section, /## Plan-health sweep/);
    assert.match(section, /W1-T-SEED/);
    assert.match(section, /Plan-health: fix W1-T-SEED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("planHealthSweepSectionFor: an explicit derived isMerged overrides the yaml status (W1-T367)", () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-health-section-projection-`));
  // W1-T2783: same runtime proof as the sibling fixture above — the on-disk name, not just the
  // source text, must carry the sanctioned prefix.
  assert.ok(
    basename(root).startsWith(RMD_TMP_PREFIX),
    `fixture root ${root} must carry the sanctioned ${RMD_TMP_PREFIX} prefix so the boot sweep can reap it`,
  );
  try {
    mkdirSync(join(root, "plan"), { recursive: true });
    // Same violating shape as above, but yaml says `queued` (the measured stale shape) while
    // the caller's derived isMerged says it already merged — the section must render CLEAN.
    const yaml = [
      "- id: W1-T-SEED",
      "  title: plan-health integration probe",
      "  repo: remudero",
      "  type: implement",
      "  verify: auto",
      "  risk: medium",
      "  status: queued",
      "  origin: architect",
      "  files: [src/lib/foo.ts]",
      "  acceptance:",
      "    - claim: the daemon does X",
      "      proof: unit test asserts X",
      "    - claim: launchctl loads the unit",
      "      proof: unit test asserts the unit",
      "",
    ].join("\n");
    writeFileSync(join(root, "plan", "tasks.yaml"), yaml);

    const withoutProjection = planHealthSweepSectionFor(root);
    assert.match(withoutProjection, /W1-T-SEED/, "no isMerged given: falls back to yaml 'queued', still flagged");

    const withProjection = planHealthSweepSectionFor(root, () => true);
    assert.doesNotMatch(withProjection, /W1-T-SEED/, "derived isMerged says merged: skipped despite yaml 'queued'");
    assert.match(withProjection, /No violations/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("retroCommand: --dry-run's printed report carries the plan-health sweep section (W1-T358)", async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "rmd-retro-planhealth-home-"));
  const root = mkdtempSync(join(tmpdir(), "rmd-retro-planhealth-root-"));

  const savedHome = process.env.HOME;
  process.env.HOME = fakeHome;
  const cfgPath = configPath();
  mkdirSync(join(fakeHome, ".config", "remudero"), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ claudeBin: "/bin/true", root, installRoot: process.cwd() }, null, 2) + "\n");

  const logSpy = t.mock.method(console, "log", () => {});
  // OFFLINE GATEWAY. Without it this test's single retroCommand call ran projectPlan twice over
  // 439 task records with the per-task `ghGateway`, one `gh pr list --search` each: 453 SECONDS
  // for this file's 87 tests. Nothing below asserts merge state, so the network buys nothing.
  const github = offlineGithub();
  // W1-T4226: the SHIPPED union's throttle probe (`retroShippedGithubGateway` -> `probeGithubThrottle`)
  // has no injectable seam on `retroCommand`, so it gets a scripted `gh` of its own: GitHub reads as
  // available, and any other `gh` call fails loudly instead of reaching the shared refusal stub.
  const gh = ghShim(
    [
      { when: "api rate_limit", stdout: "5000" },
      { when: "api user", stdout: "remudero-test" },
      { when: "", stderr: "retro.test: unexpected gh call", exit: 1 },
    ],
    { kind: "retro-gh" },
  );
  const savedPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${savedPath}`;
  try {
    const exitCode = await withLiveWritesAllowed(() => retroCommand(["--dry-run"], { github }));
    assert.deepEqual(
      gh.calls(),
      ["api rate_limit --jq .rate.remaining", "api user --jq .login"],
      "the throttle probe reads GitHub as available through this file's own gh, and nothing else shells out",
    );
    assert.equal(exitCode, 0, "--dry-run never fails a genuinely-first-ever retro");
    const printed = logSpy.mock.calls.map((c) => String(c.arguments[0])).join("\n");
    assert.match(
      printed,
      /## Plan-health sweep/,
      "the retro's --dry-run report must carry the plan-health sweep section renderPlanHealth's own doc comment promises",
    );
    // THE FAKE WAS REACHED. Injecting a dep the production path ignores looks identical to one it
    // honours — both go green — so the assertion that discriminates them is that THIS object was
    // consulted. Without it, the two projectPlan passes would have opened real `ghGateway`s.
    assert.ok(github.calls.length > 0, `the injected gateway must be consulted, got ${github.calls.length} calls`);
  } finally {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

test("retroCommand's gateway defaults to the real BATCHED gateway at BOTH projectPlan sites when none is injected", () => {
  // PRODUCTION MUST BE WIRED. The test above only proves the INJECTED path; it would pass just
  // as happily on a change that broke the default and left every real retro without a gateway. This
  // reads the source — the same discipline arm-at-open.test.ts uses for its own wiring claim.
  //
  // THE CONSTRUCTOR MOVED, THE PROPERTY DID NOT. This asserted `ghGateway` until the retro's two
  // passes were swapped to `buildBatchedGithub` — `ghGateway.findMergedByTrailer` spends one
  // GraphQL `pr list --search` PER TASK, twice per retro over a 441-task plan, on a cadence that
  // fires unattended. What this test is really about is unchanged and is still asserted below:
  // production is wired, and it is wired PER SITE.
  //
  // DEFAULTED PER SITE, NOT ONCE — and the reason SURVIVES the swap rather than being an artefact
  // of the old gateway. `ghGateway` closed over mutable `failed`/`failureReason`;
  // `buildBatchedGithub` closes over the same shape (`lastFetchFailed`/`lastIssueFetchFailed`,
  // surfaced by `readFailed()`/`readFailureReason()`), so collapsing the two into one shared
  // instance would still leak a failure from the plan-health pass into the orientation pass.
  // `test/retro-gateway-batched.test.ts` proves that isolation behaviourally, on two real
  // instances, rather than by reading this source.
  const src = readFileSync(fileURLToPath(new URL("../src/run-task.ts", import.meta.url)), "utf8");
  const code = src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  const defaults = [...code.matchAll(/github: opts\.github \?\? buildBatchedGithub\(owner, repo\)/g)];
  assert.equal(defaults.length, 2, "both retroCommand projectPlan sites must default to the real gateway");
  const unbatched = [...code.matchAll(/github: opts\.github \?\? ghGateway\(owner, repo\)/g)];
  assert.equal(unbatched.length, 0, "neither may fall back to the per-task search gateway");
});

// ── Mining overruns for a CLASS-level fix (Standing rule 20) ───────────────

/** A minimal RunSummary fixture for overrun-mining tests. */
function run(over: Partial<RunSummary> & { runId: string; taskId: string }): RunSummary {
  return {
    type: "implement",
    startTs: "2026-01-01T00:00:00.000Z",
    verdict: "failed",
    costUsd: 5,
    numTurns: 80,
    risk: "medium",
    subtype: "error_max_turns",
    ...over,
  };
}

test("mineOverrunClasses: N max_turns verdicts across ONE class propose ONE class-level fix, not N per-task patches", () => {
  const runs = [
    run({ runId: "R1", taskId: "W1-T6" }),
    run({ runId: "R2", taskId: "W1-T9" }),
    run({ runId: "R3", taskId: "W1-T12" }),
  ];
  const proposals = mineOverrunClasses(runs);
  assert.equal(proposals.length, 1); // ONE proposal, not 3
  const p = proposals[0]!;
  assert.equal(p.taskType, "implement");
  assert.equal(p.risk, "medium");
  assert.equal(p.count, 3);
  assert.deepEqual(p.taskIds, ["W1-T12", "W1-T6", "W1-T9"]);
  assert.match(p.proposal, /class-level fix/);
});

test("mineOverrunClasses: a class below threshold (a single incident) proposes NOTHING", () => {
  const runs = [run({ runId: "R1", taskId: "W1-T-ONEOFF" })];
  assert.deepEqual(mineOverrunClasses(runs), []);
});

test("mineOverrunClasses: distinct classes each get their OWN proposal, and a merged run never counts", () => {
  const runs = [
    run({ runId: "R1", taskId: "W1-T6", type: "implement", risk: "medium" }),
    run({ runId: "R2", taskId: "W1-T9", type: "implement", risk: "medium" }),
    run({ runId: "R3", taskId: "W1-T-R1", type: "review", risk: "low", verdict: "blocked_review", subtype: undefined }),
    run({ runId: "R4", taskId: "W1-T-R2", type: "review", risk: "low", verdict: "blocked_review", subtype: undefined }),
    run({ runId: "R5", taskId: "W1-T-OK", verdict: "merged", subtype: undefined }),
  ];
  const proposals = mineOverrunClasses(runs);
  assert.equal(proposals.length, 2);
  assert.ok(proposals.some((p) => p.taskType === "implement" && p.risk === "medium"));
  assert.ok(proposals.some((p) => p.taskType === "review" && p.risk === "low"));
  assert.ok(!proposals.some((p) => p.taskIds.includes("W1-T-OK")));
});

// W1-T319 ACCEPTANCE: a pre-spawn `task_already_merged` refusal (no worker ran, zero cost) is
// not mined as a class-level overrun and does not spend a strike against the task's own
// defect count -- same treatment as `already_satisfied` (W1-T272), same CREDITED_VERDICTS
// mechanism (src/lib/retro.ts), proven at each of the THREE reducers it drives.
test("W1-T319: task_already_merged is DELIBERATELY ABSENT from OVERRUN_VERDICTS -- never mined for a class-level fix", () => {
  assert.equal(OVERRUN_VERDICTS.has("task_already_merged"), false);
  const runs = [
    run({ runId: "R1", taskId: "W1-T319a", type: "implement", risk: "high", verdict: "task_already_merged", costUsd: 0, numTurns: 0, subtype: undefined }),
    run({ runId: "R2", taskId: "W1-T319b", type: "implement", risk: "high", verdict: "task_already_merged", costUsd: 0, numTurns: 0, subtype: undefined }),
    run({ runId: "R3", taskId: "W1-T319c", type: "implement", risk: "high", verdict: "task_already_merged", costUsd: 0, numTurns: 0, subtype: undefined }),
  ];
  assert.deepEqual(mineOverrunClasses(runs), []);
});

test("W1-T319: task_already_merged never appears in the MAST failure distribution -- not a category count, not unmapped, not a task defect", () => {
  const runs = [
    run({ runId: "R1", taskId: "W1-T319", type: "implement", risk: "high", verdict: "task_already_merged", costUsd: 0, numTurns: 0, subtype: undefined }),
  ];
  const emptyMapping = { rows: [] };
  const dist = mastCategoryDistribution(runs, emptyMapping);
  assert.deepEqual(dist.byCategory, {});
  assert.equal("task_already_merged" in dist.unmapped, false, "credited, never surfaced as an unmapped failure class");
  assert.deepEqual(taskDefectCounts(runs, emptyMapping), {}, "no worker ran -- never inflates the task's own defect count");
});

test("renderOverrunProposals reports 'no pattern' when nothing meets threshold", () => {
  assert.match(renderOverrunProposals([]), /No class-level pattern/);
});

test("renderOverrunProposals names the proposed fix when a class overruns", () => {
  const proposals = mineOverrunClasses([
    run({ runId: "R1", taskId: "W1-T6" }),
    run({ runId: "R2", taskId: "W1-T9" }),
  ]);
  assert.match(renderOverrunProposals(proposals), /implement×medium/);
});

// ── Degraded-success mining (W1-T73) — a PASS that used a weaker path ─────

// The canonical fixture (RETRO-1784213948025/W1-T65): RD1 merged at proof_exec
// 0/2, floor_degraded (>=1 dialect-prefixed proof present, nothing OBSERVED).
// RD2 is a fully-observed sibling — N/N executed — that must emit NOTHING.
const DEGRADED_LEDGER = [
  `{"ts":"2026-03-01T00:00:00.000Z","run_id":"RD1","task_id":"W1-T200","step":"run.start","type":"implement"}`,
  `{"ts":"2026-03-01T00:01:00.000Z","run_id":"RD1","task_id":"W1-T200","step":"review.posted","state":"success","proof_exec":["not_executable","not_executable"],"floor_degraded":true}`,
  `{"ts":"2026-03-01T00:02:00.000Z","run_id":"RD1","task_id":"W1-T200","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/200"}`,
  `{"ts":"2026-03-02T00:00:00.000Z","run_id":"RD2","task_id":"W1-T201","step":"run.start","type":"implement"}`,
  `{"ts":"2026-03-02T00:01:00.000Z","run_id":"RD2","task_id":"W1-T201","step":"review.posted","state":"success","proof_exec":["executed_pass","executed_pass"],"floor_degraded":false}`,
  `{"ts":"2026-03-02T00:02:00.000Z","run_id":"RD2","task_id":"W1-T201","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/201"}`,
].join("\n");

test("mineDegradedSuccess: a merged run at proof_exec 0/N with a dialect-prefixed proof present (floor_degraded) emits a finding naming the run", () => {
  const records = parseLedger(DEGRADED_LEDGER);
  const findings = mineDegradedSuccess(gatherRuns(records), records);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.taskId, "W1-T200");
  assert.equal(findings[0]!.runId, "RD1");
  assert.equal(findings[0]!.signal, "zero_executed_dialect");
});

test("mineDegradedSuccess: a fully-observed merged run (N/N) emits nothing; mining the SAME fixture twice emits no duplicate", () => {
  const records = parseLedger(DEGRADED_LEDGER);
  const runs = gatherRuns(records);
  assert.ok(!mineDegradedSuccess(runs, records).some((f) => f.taskId === "W1-T201"));
  const first = mineDegradedSuccess(runs, records);
  const second = mineDegradedSuccess(runs, records);
  assert.equal(first.length, 1); // one finding, not two — a re-run is not a re-count
  assert.deepEqual(first, second);
});

test("mineDegradedSuccess: the signal set is DATA — a caller-supplied second row (reviewer_outcome=error_max_turns) flags a matching run with ZERO executor-code changes", () => {
  const ledger = [
    `{"ts":"2026-03-03T00:00:00.000Z","run_id":"RD3","task_id":"W1-T202","step":"run.start","type":"implement"}`,
    `{"ts":"2026-03-03T00:01:00.000Z","run_id":"RD3","task_id":"W1-T202","step":"review.posted","state":"success","proof_exec":["executed_pass"],"floor_degraded":false,"reviewer_outcome":"error_max_turns"}`,
    `{"ts":"2026-03-03T00:02:00.000Z","run_id":"RD3","task_id":"W1-T202","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/202"}`,
  ].join("\n");
  const records = parseLedger(ledger);
  const runs = gatherRuns(records);
  // The shipped row 1 alone doesn't catch it — fully executed, no floor fallback.
  assert.deepEqual(mineDegradedSuccess(runs, records, [DEGRADED_SUCCESS_SIGNALS[0]!]), []);
  // A brand-new signal row — no new mining function, no new branch — catches it.
  const extraRow: DegradedSuccessSignal = {
    key: "reviewer_error_max_turns",
    matches: (r) => r.reviewerOutcome === "error_max_turns",
    describe: () => "reviewer_outcome=error_max_turns",
  };
  const findings = mineDegradedSuccess(runs, records, [DEGRADED_SUCCESS_SIGNALS[0]!, extraRow]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.taskId, "W1-T202");
  assert.equal(findings[0]!.signal, "reviewer_error_max_turns");
});

test("mineDegradedSuccess: a run with no review.posted line at all is silently skipped — nothing to mine", () => {
  const ledger = [
    `{"ts":"2026-03-04T00:00:00.000Z","run_id":"RD4","task_id":"W1-T203","step":"run.start","type":"implement"}`,
    `{"ts":"2026-03-04T00:01:00.000Z","run_id":"RD4","task_id":"W1-T203","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/203"}`,
  ].join("\n");
  const records = parseLedger(ledger);
  assert.deepEqual(mineDegradedSuccess(gatherRuns(records), records), []);
});

test("mineDegradedSuccess: findings are sorted by taskId+signal, not ledger/scan order", () => {
  // RD-LATER (W1-T210) appears BEFORE RD-EARLIER (W1-T205) in the ledger, so an
  // unsorted (scan-order) result would list them T210 then T205 — the sort must
  // reorder them ascending by taskId.
  const ledger = [
    `{"ts":"2026-03-05T00:00:00.000Z","run_id":"RD-LATER","task_id":"W1-T210","step":"run.start","type":"implement"}`,
    `{"ts":"2026-03-05T00:01:00.000Z","run_id":"RD-LATER","task_id":"W1-T210","step":"review.posted","state":"success","proof_exec":["not_executable"],"floor_degraded":true}`,
    `{"ts":"2026-03-05T00:02:00.000Z","run_id":"RD-LATER","task_id":"W1-T210","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/210"}`,
    `{"ts":"2026-03-06T00:00:00.000Z","run_id":"RD-EARLIER","task_id":"W1-T205","step":"run.start","type":"implement"}`,
    `{"ts":"2026-03-06T00:01:00.000Z","run_id":"RD-EARLIER","task_id":"W1-T205","step":"review.posted","state":"success","proof_exec":["not_executable"],"floor_degraded":true}`,
    `{"ts":"2026-03-06T00:02:00.000Z","run_id":"RD-EARLIER","task_id":"W1-T205","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/205"}`,
  ].join("\n");
  const records = parseLedger(ledger);
  const findings = mineDegradedSuccess(gatherRuns(records), records);
  assert.equal(findings.length, 2);
  assert.deepEqual(
    findings.map((f) => f.taskId),
    ["W1-T205", "W1-T210"], // ascending, NOT ledger-scan order (T210 then T205)
  );
});

test("mineDegradedSuccess: same taskId matching two signals is ordered by signal key (tie-break)", () => {
  const ledger = [
    `{"ts":"2026-03-07T00:00:00.000Z","run_id":"RD-MULTI","task_id":"W1-T206","step":"run.start","type":"implement"}`,
    `{"ts":"2026-03-07T00:01:00.000Z","run_id":"RD-MULTI","task_id":"W1-T206","step":"review.posted","state":"success","proof_exec":["not_executable"],"floor_degraded":true,"reviewer_outcome":"error_max_turns"}`,
    `{"ts":"2026-03-07T00:02:00.000Z","run_id":"RD-MULTI","task_id":"W1-T206","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/206"}`,
  ].join("\n");
  const records = parseLedger(ledger);
  const findings = mineDegradedSuccess(gatherRuns(records), records);
  assert.equal(findings.length, 2); // both signals match this single run
  assert.deepEqual(
    findings.map((f) => f.signal),
    ["reviewer_error_max_turns", "zero_executed_dialect"], // sorted, "r" < "z"
  );
});

test("renderDegradedSuccess reports 'no signal' when nothing was mined, and names the run + signal otherwise", () => {
  assert.match(renderDegradedSuccess([]), /No merged run posted/);
  const rendered = renderDegradedSuccess([
    { runId: "RD1", taskId: "W1-T200", signal: "zero_executed_dialect", description: "proof_exec 0/2 executed" },
  ]);
  assert.match(rendered, /W1-T200 \(RD1\)/);
  assert.match(rendered, /zero_executed_dialect/);
});

test("buildGather/renderGather surface degraded-success findings (W1-T73)", () => {
  const g = buildGather({ ledgerNdjson: DEGRADED_LEDGER, learningsMd: "# L\n" });
  assert.equal(g.degradedSuccess.length, 1);
  assert.equal(g.degradedSuccess[0]!.taskId, "W1-T200");
  assert.match(renderGather(g), /Degraded-success mining/);
  assert.match(renderGather(g), /W1-T200/);
});

// ── Procedural-success mining (W1-T87, ratifies P13) — the OTHER half of the
// flywheel: merged runs are mined for a REUSABLE shape, deterministically. ──

// P1 and P2 share ONE shape: merged, zero fix.dispatch lines (clean single
// strike), review.posted fully executed (never keyword-floored). P3 shares
// only HALF that shape (it needed a fix.dispatch) — a single-run shape that
// must emit NOTHING (the bloat guard: one success is an anecdote).
const PROCEDURAL_LEDGER = [
  `{"ts":"2026-04-01T00:00:00.000Z","run_id":"P1","task_id":"W1-T300","step":"run.start","type":"implement"}`,
  `{"ts":"2026-04-01T00:01:00.000Z","run_id":"P1","task_id":"W1-T300","step":"review.posted","state":"success","proof_exec":["executed_pass","executed_pass"],"floor_degraded":false}`,
  `{"ts":"2026-04-01T00:02:00.000Z","run_id":"P1","task_id":"W1-T300","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/300"}`,
  `{"ts":"2026-04-02T00:00:00.000Z","run_id":"P2","task_id":"W1-T301","step":"run.start","type":"implement"}`,
  `{"ts":"2026-04-02T00:01:00.000Z","run_id":"P2","task_id":"W1-T301","step":"review.posted","state":"success","proof_exec":["executed_pass"],"floor_degraded":false}`,
  `{"ts":"2026-04-02T00:02:00.000Z","run_id":"P2","task_id":"W1-T301","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/301"}`,
  `{"ts":"2026-04-03T00:00:00.000Z","run_id":"P3","task_id":"W1-T302","step":"run.start","type":"implement"}`,
  `{"ts":"2026-04-03T00:01:00.000Z","run_id":"P3","task_id":"W1-T302","step":"fix.dispatch","strike":1,"strike_cap":3,"unmet_count":1,"round":"fresh"}`,
  `{"ts":"2026-04-03T00:02:00.000Z","run_id":"P3","task_id":"W1-T302","step":"review.posted","state":"success","proof_exec":["executed_pass"],"floor_degraded":false}`,
  `{"ts":"2026-04-03T00:03:00.000Z","run_id":"P3","task_id":"W1-T302","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/302"}`,
].join("\n");

test("mineProceduralCandidates: two merged runs sharing a procedure shape yield ONE candidate citing both runs; a single-run shape yields NOTHING", () => {
  const records = parseLedger(PROCEDURAL_LEDGER);
  const runs = gatherRuns(records);
  const candidates = mineProceduralCandidates(runs, records);
  assert.equal(candidates.length, 1);
  const c = candidates[0]!;
  assert.equal(c.kind, "procedural");
  assert.equal(c.taskType, "implement");
  assert.deepEqual(c.signals, ["clean_single_strike", "fully_executed_proof"]);
  assert.deepEqual(c.runIds, ["P1", "P2"]);
  assert.deepEqual(c.taskIds, ["W1-T300", "W1-T301"]);
  assert.equal(c.supportingRuns, 2);
  // W1-T302 (P3) needed a fix.dispatch — a DIFFERENT, single-run shape — never proposed.
  assert.ok(!candidates.some((x) => x.taskIds.includes("W1-T302")));
});

test("mineProceduralCandidates: a shape below threshold (a single success) proposes NOTHING", () => {
  const records = parseLedger(
    [
      `{"ts":"2026-04-05T00:00:00.000Z","run_id":"S1","task_id":"W1-T310","step":"run.start","type":"implement"}`,
      `{"ts":"2026-04-05T00:01:00.000Z","run_id":"S1","task_id":"W1-T310","step":"verdict","verdict":"merged","cost_usd":1.0,"pr_url":"https://github.com/o/r/pull/310"}`,
    ].join("\n"),
  );
  assert.deepEqual(mineProceduralCandidates(gatherRuns(records), records), []);
});

test("mineProceduralCandidates: the signal set is DATA — a caller-supplied signal groups runs with ZERO executor-code changes", () => {
  const records = parseLedger(PROCEDURAL_LEDGER);
  const runs = gatherRuns(records);
  // Every one of P1/P2/P3 is a "fast" run under a made-up threshold — a signal
  // row supplied by the CALLER, not a new mining function or branch.
  const fastRow = { key: "fast", matches: () => true, describe: () => "fast" };
  const candidates = mineProceduralCandidates(runs, records, { signals: [fastRow], threshold: 3 });
  assert.equal(candidates.length, 1);
  assert.deepEqual(candidates[0]!.taskIds, ["W1-T300", "W1-T301", "W1-T302"]);
  assert.equal(candidates[0]!.supportingRuns, 3);
});

test("fixDispatchCountByRun: counts fix.dispatch lines per run_id; a run with none reads as absent (zero)", () => {
  const counts = fixDispatchCountByRun(parseLedger(PROCEDURAL_LEDGER));
  assert.equal(counts.get("P3"), 1);
  assert.equal(counts.get("P1") ?? 0, 0);
});

test("renderProceduralCandidates reports 'no shape' when nothing was mined, and names the shape + tasks otherwise", () => {
  assert.match(renderProceduralCandidates([]), /No shape shared by/);
  const rendered = renderProceduralCandidates(
    mineProceduralCandidates(gatherRuns(parseLedger(PROCEDURAL_LEDGER)), parseLedger(PROCEDURAL_LEDGER)),
  );
  assert.match(rendered, /implement/);
  assert.match(rendered, /W1-T300, W1-T301/);
});

test("buildGather/renderGather surface procedural-success candidates (W1-T87/P13)", () => {
  const g = buildGather({ ledgerNdjson: PROCEDURAL_LEDGER, learningsMd: "# L\n" });
  assert.equal(g.proceduralCandidates.length, 1);
  assert.deepEqual(g.proceduralCandidates[0]!.taskIds, ["W1-T300", "W1-T301"]);
  assert.match(renderGather(g), /Procedural-success mining/);
});

// ── Follow-up harvest (W1-T105) ─────────────────────────────────────────────
// The operator's requirement, verbatim: "ensure that if any implementations
// come back with follow-up research, actions, tasks, etc — they get added to
// the plan." run-task.ts ledgers a worker's OPTIONAL '## Follow-ups' section as
// ONE `report.followups` event (type, text, run/task/PR provenance); this
// module mines the unharvested ones into PROPOSAL CANDIDATES rather than tasks — the module's
// own scope — and marks each processed so a later pass mints nothing twice. W1-T2456: this
// cited "rule 15", which carries no such doctrine.

test("mineFollowups: a report.followups event ledgers entries with provenance, and mints ONE candidate per entry citing run/task/PR", () => {
  const records = parseLedger(
    [
      `{"ts":"2026-05-01T00:00:00.000Z","run_id":"W1-T400-1","task_id":"W1-T400","step":"report.followups","pr_url":"https://github.com/o/r/pull/400","entries":[{"type":"research","text":"confirm the mutation gate needs the same diff-scope trick"},{"type":"task","text":"extend ci-gate.yml REQUIRED array for the new check"}]}`,
    ].join("\n"),
  );
  const harvest = mineFollowups(records);
  assert.equal(harvest.candidates.length, 2);
  assert.equal(harvest.deduped.length, 0);
  const [research, task] = harvest.candidates;
  assert.equal(research!.type, "research");
  assert.equal(research!.text, "confirm the mutation gate needs the same diff-scope trick");
  assert.equal(research!.runId, "W1-T400-1");
  assert.equal(research!.taskId, "W1-T400");
  assert.equal(research!.prUrl, "https://github.com/o/r/pull/400");
  assert.equal(task!.type, "task");
  // Each candidate's harvest line names ITS OWN entry — the mark that stops a
  // second mining pass from minting the same entry twice.
  assert.deepEqual(
    harvest.harvestLines.map((l) => l.step),
    ["followup.harvested", "followup.harvested"],
  );
});

test("mineFollowups: an already-harvested entry mints NOTHING again — a second pass over the updated ledger is empty", () => {
  const base = [
    `{"ts":"2026-05-02T00:00:00.000Z","run_id":"R1","task_id":"W1-T401","step":"report.followups","pr_url":"https://github.com/o/r/pull/401","entries":[{"type":"action","text":"rotate the leaked fixture token"},{"type":"research","text":"unaffected second entry, still unharvested"}]}`,
  ];
  // Simulate: entry 0 was ALREADY harvested by a prior retro; entry 1 was not. The mark's
  // entry_id (W1-T2252) is keyed on the SOURCE row's own run_id:ts:index, not just run_id:index —
  // "2026-05-02T00:00:00.000Z" here is `base`'s own row ts above, not this mark's own ts.
  const alreadyHarvested = `{"ts":"2026-05-02T01:00:00.000Z","run_id":"R1","task_id":"W1-T401","step":"followup.harvested","entry_id":"R1:2026-05-02T00:00:00.000Z:0"}`;
  const records = parseLedger([...base, alreadyHarvested].join("\n"));
  const first = mineFollowups(records);
  assert.equal(first.candidates.length, 1, "only the NOT-yet-harvested entry mints");
  assert.equal(first.candidates[0]!.text, "unaffected second entry, still unharvested");

  // Now simulate a REAL retro run: append first.harvestLines (recordFollowupHarvest's
  // job), then mine again over the updated ledger — mints ZERO.
  const updated = parseLedger(
    [...base, alreadyHarvested, ...first.harvestLines.map((l) => JSON.stringify({ ts: "2026-05-02T02:00:00.000Z", ...l }))].join(
      "\n",
    ),
  );
  const second = mineFollowups(updated);
  assert.equal(second.candidates.length, 0);
  assert.equal(second.deduped.length, 0);
});

test("mineFollowups: absent report.followups events change nothing — no candidates, no harvest lines", () => {
  const records = parseLedger(LEDGER); // the module-level fixture, carries no report.followups step
  const harvest = mineFollowups(records);
  assert.deepEqual(harvest, { candidates: [], deduped: [], harvestLines: [] });
});

test("mineFollowups: an entry matching an open task/proposal title is DEDUPED, not minted, and ledgers followup.deduped", () => {
  const records = parseLedger(
    [
      `{"ts":"2026-05-03T00:00:00.000Z","run_id":"R2","task_id":"W1-T402","step":"report.followups","pr_url":"https://github.com/o/r/pull/402","entries":[{"type":"task","text":"ci-gate REQUIRED array should be one entry per line"},{"type":"action","text":"a genuinely new, unrelated action"}]}`,
    ].join("\n"),
  );
  const openTitles = ["ci-gate REQUIRED array — one entry per line, so concurrent gate additions merge"];
  const harvest = mineFollowups(records, openTitles);
  assert.equal(harvest.candidates.length, 1);
  assert.equal(harvest.candidates[0]!.text, "a genuinely new, unrelated action");
  assert.equal(harvest.deduped.length, 1);
  assert.equal(harvest.deduped[0]!.text, "ci-gate REQUIRED array should be one entry per line");
  assert.equal(harvest.harvestLines.find((l) => l.entry_id === harvest.deduped[0]!.entryId)?.step, "followup.deduped");
  // A second pass over an updated ledger carrying that dedup mark mints neither candidate nor dup again.
  const updated = parseLedger(
    [
      ...records.map((r) => JSON.stringify(r)),
      ...harvest.harvestLines.map((l) => JSON.stringify({ ts: "2026-05-03T01:00:00.000Z", ...l })),
    ].join("\n"),
  );
  assert.deepEqual(mineFollowups(updated, openTitles), { candidates: [], deduped: [], harvestLines: [] });
});

// ── W1-T2638: refuse a decorative yaml `status:` flip at harvest ───────────────────────────────
// The canonical fixture is the ORIGINATING entry: `followup:W1-T2477-1788105355034:...:0` asked
// to sync plan/tasks.d/W1-T2473-*.yaml's `status:` from `queued` to `shipped` — the fourth
// recurrence of a class W1-T367's rationale already refutes (dispatch eligibility and dependency
// satisfaction are GitHub-derived, never yaml `status:`), text a follow-up harvest never reads.

const CANONICAL_STATUS_FLIP_TEXT =
  "sync `plan/tasks.d/W1-T2473-*.yaml` `status:` field from `queued` to `shipped` (PR #3304 " +
  "already merged) — stale status could cause a scheduler to re-offer already-completed work or " +
  "block dependents unnecessarily.";

// negative-reachability-ratchet.test.ts (W1-T2317) counts every module-scope `_RE` validator in
// src/**/*.ts that no test drives through BOTH arms by identifier — `STATUS_FIELD_RE` is exported
// (see its own doc in src/lib/retro.ts) exactly so this fixture can name it directly, rather than
// only ever reaching it indirectly through `decorativeStatusFlipReason`/`mineFollowups`, which the
// ratchet's text-proximity heuristic cannot credit.
test("STATUS_FIELD_RE: matches the `status:` field spelling every recurrence has used, and rejects ordinary prose that never names the field", () => {
  assert.equal(STATUS_FIELD_RE.test("`status:` field from `queued` to `shipped`"), true);
  assert.equal(STATUS_FIELD_RE.test("status: field"), true);
  assert.equal(STATUS_FIELD_RE.test("the `retirement:` field, not the status field"), false);
  assert.equal(STATUS_FIELD_RE.test("reconsider whether status should be renamed"), false);
});

test("mineFollowups: a follow-up whose whole action is flipping a task's yaml status field to an out-of-vocabulary value is REFUSED at harvest and never becomes a candidate, while an ordinary work follow-up in the same batch still mints", () => {
  const records = parseLedger(
    [
      `{"ts":"2026-08-30T15:58:59.564Z","run_id":"W1-T2477-1","task_id":"W1-T2477","step":"report.followups","entries":[{"type":"task","text":${JSON.stringify(
        CANONICAL_STATUS_FLIP_TEXT,
      )}},{"type":"task","text":"add a retry budget to the flaky upload probe"}]}`,
    ].join("\n"),
  );
  const harvest = mineFollowups(records);
  assert.equal(harvest.candidates.length, 1, "only the ordinary work entry mints a candidate");
  assert.equal(harvest.candidates[0]!.text, "add a retry budget to the flaky upload probe");
  assert.equal(harvest.deduped.length, 1, "the status-flip entry is refused via the existing dedup path");
  assert.equal(harvest.deduped[0]!.text, CANONICAL_STATUS_FLIP_TEXT);
});

test("mineFollowups: a status-flip follow-up's recorded reason states the refutation and names the sanctioned correction remedy, rather than declining silently", () => {
  const harvest = mineFollowups(
    parseLedger(
      `{"ts":"2026-08-30T15:58:59.564Z","run_id":"W1-T2477-1","task_id":"W1-T2477","step":"report.followups","entries":[{"type":"task","text":${JSON.stringify(
        CANONICAL_STATUS_FLIP_TEXT,
      )}}]}`,
    ),
  );
  const reason = harvest.deduped[0]!.reason;
  assert.ok(reason, "the deduped candidate carries a reason");
  // States the refutation: both cited harms resolve through the GitHub-derived projection.
  assert.match(reason!, /GitHub-derived/);
  assert.match(reason!, /isDispatchEligible/);
  assert.match(reason!, /MergedResolver|yamlStatusMerged/);
  // Names the schema fail-close for the out-of-vocabulary value this fixture actually uses.
  assert.match(reason!, /TASK_STATUSES/);
  assert.match(reason!, /fail-closes/);
  // Names the sanctioned remedy for a GENUINELY uncredited task.
  assert.match(reason!, /rmd correct/);
  assert.match(reason!, /W1-T75/);
  // The harvest LINE carries the same reason, not just the in-memory candidate.
  const line = harvest.harvestLines.find((l) => l.entry_id === harvest.deduped[0]!.entryId);
  assert.equal(line?.step, "followup.deduped");
  assert.equal(line?.reason, reason);
});

test("mineFollowups: the status-flip scope fence holds — blocked, a retirement record, and the derived projection all still harvest normally, and an ambiguous status-field entry harvests rather than being dropped", () => {
  const blockedText =
    "sync `plan/tasks.d/W1-T9001-*.yaml` `status:` field from `queued` to `blocked` — the vendor " +
    "API it depends on is down.";
  const retirementText =
    "add a `retirement: withdrawn` field to plan/tasks.d/W1-T9002-*.yaml since the ask was " +
    "superseded by a later task.";
  const projectionText =
    "expose the GitHub-derived merged/blocked projection (isMerged/isDispatchEligible) as a " +
    "queryable `rmd status --derived` command for operators, independent of any yaml field.";
  const ambiguousText = "reconsider whether the `status:` field on old shards should be renamed for clarity.";
  const records = parseLedger(
    [
      `{"ts":"2026-08-31T00:00:00.000Z","run_id":"R-fence","task_id":"W1-T9000","step":"report.followups","entries":[` +
        `{"type":"task","text":${JSON.stringify(blockedText)}},` +
        `{"type":"task","text":${JSON.stringify(retirementText)}},` +
        `{"type":"task","text":${JSON.stringify(projectionText)}},` +
        `{"type":"task","text":${JSON.stringify(ambiguousText)}}` +
        `]}`,
    ].join("\n"),
  );
  const harvest = mineFollowups(records);
  assert.equal(harvest.deduped.length, 0, "none of the four scope-fence entries are refused");
  const candidateTexts = harvest.candidates.map((c) => c.text).sort();
  assert.deepEqual(candidateTexts, [ambiguousText, blockedText, projectionText, retirementText].sort());
});

test("mineFollowups: the status-flip refusal reuses the existing followup.deduped mark and mints no new step, so a second pass over the updated ledger refuses again and mints nothing new", () => {
  const base = [
    `{"ts":"2026-08-30T15:58:59.564Z","run_id":"W1-T2477-1","task_id":"W1-T2477","step":"report.followups","entries":[{"type":"task","text":${JSON.stringify(
      CANONICAL_STATUS_FLIP_TEXT,
    )}}]}`,
  ];
  const records = parseLedger(base.join("\n"));
  const first = mineFollowups(records);
  assert.equal(first.candidates.length, 0);
  assert.equal(first.deduped.length, 1);
  assert.deepEqual(
    first.harvestLines.map((l) => l.step),
    ["followup.deduped"],
    "no new step is minted — the entry is recorded under the SAME mark title-dedup already uses",
  );
  const updated = parseLedger(
    [...base, ...first.harvestLines.map((l) => JSON.stringify({ ts: "2026-08-30T16:00:00.000Z", ...l }))].join("\n"),
  );
  const second = mineFollowups(updated);
  assert.deepEqual(second, { candidates: [], deduped: [], harvestLines: [] }, "a second pass mints and refuses nothing new");
});

test("recordFollowupHarvest: writes every harvest line via the injectable writer, never touching disk in a test", () => {
  const harvest = mineFollowups(
    parseLedger(
      `{"ts":"2026-05-04T00:00:00.000Z","run_id":"R3","task_id":"W1-T403","step":"report.followups","entries":[{"type":"research","text":"x"}]}`,
    ),
  );
  const written: unknown[] = [];
  recordFollowupHarvest(harvest, {
    ledgerPath: "/dev/null/unused",
    writeLedger: (_path, line) => {
      written.push(line);
    },
  });
  assert.equal(written.length, 1);
  assert.equal((written[0] as { step: string }).step, "followup.harvested");
});

test("renderFollowupCandidates: names each candidate's origin verbatim as a CANDIDATE, and notes dedup matches without minting them", () => {
  const harvest = mineFollowups(
    parseLedger(
      [
        `{"ts":"2026-05-05T00:00:00.000Z","run_id":"R4","task_id":"W1-T404","step":"report.followups","pr_url":"https://github.com/o/r/pull/404","entries":[{"type":"research","text":"brand new research idea"},{"type":"task","text":"already-open dup"}]}`,
      ].join("\n"),
    ),
    ["already-open dup task exists verbatim"],
  );
  const rendered = renderFollowupCandidates(harvest);
  assert.match(rendered, /PROPOSAL CANDIDATES/);
  assert.match(rendered, /brand new research idea/);
  assert.match(rendered, /W1-T404/);
  assert.match(rendered, /pull\/404/);
  assert.doesNotMatch(rendered, /- \[task\] already-open dup/); // deduped, never minted as a bulleted candidate
  assert.match(rendered, /already-open dup.*not re-minted|not re-minted.*already-open dup/s);
});

test("renderFollowupCandidates: no unharvested follow-up renders an explicit empty state, not a blank section", () => {
  assert.match(renderFollowupCandidates({ candidates: [], deduped: [], harvestLines: [] }), /No unharvested follow-up/);
});

test("buildGather/renderGather surface the follow-up harvest, deduping via opts.openTitles", () => {
  const ledgerNdjson = [
    `{"ts":"2026-05-06T00:00:00.000Z","run_id":"R5","task_id":"W1-T405","step":"report.followups","pr_url":"https://github.com/o/r/pull/405","entries":[{"type":"action","text":"a fresh, unmatched action"}]}`,
  ].join("\n");
  const g = buildGather({ ledgerNdjson, learningsMd: "# L\n", openTitles: ["something entirely different"] });
  assert.equal(g.followups.candidates.length, 1);
  assert.equal(g.followups.candidates[0]!.text, "a fresh, unmatched action");
  assert.match(renderGather(g), /Follow-up harvest/);
  assert.match(renderGather(g), /a fresh, unmatched action/);
});

test("phraseProceduralCandidate: evidence is deterministic — the LLM stub receives ONLY the pre-detected candidate, never raw ledger records", async () => {
  const candidate: ProceduralCandidate = {
    kind: "procedural",
    shapeKey: "implement:clean_single_strike+fully_executed_proof",
    taskType: "implement",
    signals: ["clean_single_strike", "fully_executed_proof"],
    runIds: ["P1", "P2"],
    taskIds: ["W1-T300", "W1-T301"],
    supportingRuns: 2,
  };
  let received: unknown;
  const draft = await phraseProceduralCandidate(candidate, {
    phrase: (c) => {
      received = c; // captured — must be the CANDIDATE ONLY (deep-equal), no ledger records/other candidates
      return "Recon-first, single-strike shape: a fully-observed proof pass with no fix rung needed.";
    },
  });
  assert.deepEqual(received, candidate);
  assert.equal(draft.subsystem, "procedural");
  assert.equal(draft.fact, "Recon-first, single-strike shape: a fully-observed proof pass with no fix rung needed.");
  assert.match(draft.src, /W1-T300, W1-T301/);
});

test("phraseProceduralCandidate's draft rides the EXISTING learnings pipeline — selectLearnings injects it like any other entry (no parallel store)", async () => {
  const candidate: ProceduralCandidate = {
    kind: "procedural",
    shapeKey: "implement:clean_single_strike+fully_executed_proof",
    taskType: "implement",
    signals: ["clean_single_strike", "fully_executed_proof"],
    runIds: ["P1", "P2"],
    taskIds: ["W1-T300", "W1-T301"],
    supportingRuns: 2,
  };
  const draft = await phraseProceduralCandidate(candidate, { phrase: () => "A clean single-strike merge shape." });
  const entry: LearningEntry = {
    id: draft.id,
    subsystem: draft.subsystem,
    lifecycle: "active",
    files: ["src/lib/retro.ts"],
    fact: draft.fact,
    src: draft.src,
  };
  // The W1-T19 matcher (learnings.ts's selectLearnings) — UNTOUCHED by this task —
  // selects the drafted entry exactly like any ordinary factual entry: no `kind`
  // special-casing, no second store, no new injection path.
  const { selected } = selectLearnings([entry], ["src/lib/retro.ts"]);
  assert.deepEqual(selected, [entry]);
});

test("PROCEDURAL_SUCCESS_SIGNALS: shipped signal set names 'clean_single_strike' and 'fully_executed_proof' exactly (design note)", () => {
  assert.deepEqual(
    PROCEDURAL_SUCCESS_SIGNALS.map((s) => s.key),
    ["clean_single_strike", "fully_executed_proof"],
  );
});

// ── Consolidation contradiction detection (W1-T88, ratifies P14, extends W1-T33) ──

const BUDGET_A: LearningEntry = {
  id: "budget-dollar-ceiling",
  subsystem: "budget",
  lifecycle: "active",
  files: ["src/lib/inbox.ts"],
  fact: "Unattended-window budget is a per-window dollar ceiling.",
  src: "P34 round 1",
};

const BUDGET_B: LearningEntry = {
  id: "budget-subscription-headroom",
  subsystem: "budget",
  lifecycle: "active",
  files: ["src/lib/inbox.ts"],
  fact: "Unattended-window budget is subscription headroom, never a dollar ceiling.",
  src: "P34 round 3",
};

/** A deterministic "opposing" stub judge — flags exactly the two named ids, nothing else. */
function opposingJudge(idA: string, idB: string) {
  return {
    judge: (pair: ContradictionCandidatePair): { opposing: boolean; reasoning?: string } => {
      const ids = [pair.a.id, pair.b.id].sort();
      const expected = [idA, idB].sort();
      return ids[0] === expected[0] && ids[1] === expected[1]
        ? { opposing: true, reasoning: "mutually-exclusive budget models" }
        : { opposing: false };
    },
  };
}

test("keyContradictionCandidates: two active entries sharing subsystem + a files glob pair up; a third with no shared glob does not", () => {
  const unrelated: LearningEntry = {
    id: "unrelated",
    subsystem: "budget",
    lifecycle: "active",
    files: ["src/lib/other.ts"],
    fact: "Something else entirely.",
    src: "PR#1",
  };
  const pairs = keyContradictionCandidates([BUDGET_A, BUDGET_B, unrelated]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].key, "budget:src/lib/inbox.ts");
  assert.deepEqual([pairs[0].a.id, pairs[0].b.id].sort(), ["budget-dollar-ceiling", "budget-subscription-headroom"]);
});

test("keyContradictionCandidates: different subsystems never pair, even with identical files globs", () => {
  const otherSubsystem: LearningEntry = { ...BUDGET_B, id: "ci-fact", subsystem: "ci" };
  assert.deepEqual(keyContradictionCandidates([BUDGET_A, otherSubsystem]), []);
});

test("keyContradictionCandidates: a superseded/quarantined/contested entry is never re-proposed as a candidate", () => {
  const decided: LearningEntry = { ...BUDGET_B, lifecycle: "superseded", supersededBy: BUDGET_A.id };
  assert.deepEqual(keyContradictionCandidates([BUDGET_A, decided]), []);
});

test("ACCEPTANCE: a seeded contradicting pair is marked contested, excluded from injection, and surfaced as a decidable question", async () => {
  const pairs = keyContradictionCandidates([BUDGET_A, BUDGET_B]);
  const findings = await flagContradictions(pairs, opposingJudge(BUDGET_A.id, BUDGET_B.id));
  assert.equal(findings.length, 1);

  const updated = applyContestedLifecycle([BUDGET_A, BUDGET_B], findings);
  const a = updated.find((e) => e.id === BUDGET_A.id)!;
  const b = updated.find((e) => e.id === BUDGET_B.id)!;
  assert.equal(a.lifecycle, "contested");
  assert.equal(b.lifecycle, "contested");
  assert.equal(a.contestedWith, BUDGET_B.id);
  assert.equal(b.contestedWith, BUDGET_A.id);

  // the matcher (learnings.ts's selectLearnings) skips BOTH contested entries
  const { selected } = selectLearnings(updated, ["src/lib/inbox.ts"]);
  assert.deepEqual(selected, []);

  // the retro report carries BOTH texts
  const report = renderContradictions(findings);
  assert.match(report, /CONTESTED/);
  assert.match(report, new RegExp(BUDGET_A.fact.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(report, new RegExp(BUDGET_B.fact.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

  // the question carries both texts and names the decision ("which governs?")
  const question = contradictionQuestion(findings[0], "2026-07-23T00:00:00.000Z");
  assert.equal(question.task, "retro");
  assert.match(question.question, /which governs\?/);
  assert.match(question.question, new RegExp(BUDGET_A.fact.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(question.question, new RegExp(BUDGET_B.fact.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("ACCEPTANCE: a refining (non-opposing) newer learning supersedes exactly as today — no contested flag", async () => {
  const pairs = keyContradictionCandidates([BUDGET_A, BUDGET_B]);
  // the judge sees the pair but finds it a REFINEMENT, not a contradiction
  const findings = await flagContradictions(pairs, { judge: () => ({ opposing: false }) });
  assert.deepEqual(findings, []);

  const updated = applyContestedLifecycle([BUDGET_A, BUDGET_B], findings);
  assert.deepEqual(updated, [BUDGET_A, BUDGET_B], "nothing is flipped when the judge finds no opposition");

  // ordinary recency-overwrite (a human/Architect marking the elder superseded) is untouched
  const recencySuperseded: LearningEntry[] = [BUDGET_A, { ...BUDGET_B, lifecycle: "superseded", supersededBy: BUDGET_A.id }];
  const { selected } = selectLearnings(recencySuperseded, ["src/lib/inbox.ts"]);
  assert.deepEqual(selected.map((e) => e.id), [BUDGET_A.id]);
});

test("ACCEPTANCE: resolution is Architect-authored and ledgered — re-admits the winner, marks the loser superseded, and no code path auto-resolves", async () => {
  const pairs = keyContradictionCandidates([BUDGET_A, BUDGET_B]);
  const findings = await flagContradictions(pairs, opposingJudge(BUDGET_A.id, BUDGET_B.id));
  const contested = applyContestedLifecycle([BUDGET_A, BUDGET_B], findings);

  const ledgerLines: Array<{ path: string; line: Record<string, unknown> }> = [];
  const resolved = applyContradictionResolution(
    contested,
    { activeId: BUDGET_B.id, supersededId: BUDGET_A.id, by: "architect", reason: "P34 round 3 ratified" },
    {
      ledgerPath: "/tmp/fixture-ledger.ndjson",
      writeLedger: (path, line) => {
        ledgerLines.push({ path, line: line as Record<string, unknown> });
      },
    },
  );

  const winner = resolved.find((e) => e.id === BUDGET_B.id)!;
  const loser = resolved.find((e) => e.id === BUDGET_A.id)!;
  assert.equal(winner.lifecycle, "active", "the named winner is re-admitted to injection");
  assert.equal(winner.contestedWith, undefined);
  assert.equal(loser.lifecycle, "superseded");
  assert.equal(loser.supersededBy, BUDGET_B.id);
  assert.equal(loser.contestedWith, undefined);

  // re-admitted: the matcher selects the winner again, never the loser
  const { selected } = selectLearnings(resolved, ["src/lib/inbox.ts"]);
  assert.deepEqual(selected.map((e) => e.id), [BUDGET_B.id]);

  // the resolution is ledgered
  assert.equal(ledgerLines.length, 1);
  assert.equal(ledgerLines[0].path, "/tmp/fixture-ledger.ndjson");
  assert.equal(ledgerLines[0].line.step, "contradiction.resolved");
  assert.equal(ledgerLines[0].line.active_id, BUDGET_B.id);
  assert.equal(ledgerLines[0].line.superseded_id, BUDGET_A.id);
  assert.equal(ledgerLines[0].line.by, "architect");
});

test("flagContradictions: judge receives ONLY the candidate pair — never the whole corpus, never sibling pairs", async () => {
  const received: ContradictionCandidatePair[] = [];
  const pairs = keyContradictionCandidates([BUDGET_A, BUDGET_B]);
  await flagContradictions(pairs, {
    judge: (pair) => {
      received.push(pair);
      return { opposing: false };
    },
  });
  assert.deepEqual(received, pairs);
});

test("renderContradictions: reports 'no contradicting pair' when nothing was found", () => {
  assert.match(renderContradictions([]), /No contradicting pair found/);
});

// ── docs/ORIENTATION.md (W1-T39) ───────────────────────────────────────────

const STANDING_RULES_FIXTURE = `
## 11. Open decisions

Some unrelated section with a numbered list that must NOT leak into §12:
1. not a standing rule.

## 12. Standing rules

1. PROVENANCE OR IT DOESN'T GO IN A PROMPT.
2. Trust, scheduling, strikes, budgets = deterministic predicates. Never LLM decisions.
3B. **The merge gate is a GitHub-enforced CONTRACT**, wrapped onto
   a SECOND line that must fold back into rule 3B, never becoming its own bullet.
20. A LAST NUMBERED RULE.

- Lives at repo root. Header carries sync date + focus, his-house style.
- A second trailing bullet that is NOT a Standing rule.

## 12A. Documentation as a gated artifact, in tiers

Unrelated section content that must never appear in the extracted list.
`;

// W1-T2483 CHANGED THE SHAPE ASSERTED HERE, DELIBERATELY. A wrapped continuation still belongs to
// the SAME rule (it never becomes its own bullet — the property this test has always guarded), but
// it now KEEPS its own line break instead of being folded onto one line. Collapsing was not
// verbatim, and it made every rendered ORIENTATION.md trip the three-line proximity window in
// test/rule-15-16-filing-misattribution.test.ts — see
// test/orientation-preserves-the-line-structure-a-gate-reads.test.ts for that regression.
test("extractStandingRules: pulls ONLY the numbered rules from §12, keeping each rule's own line breaks", () => {
  const rules = extractStandingRules(STANDING_RULES_FIXTURE);
  assert.deepEqual(rules, [
    "1. PROVENANCE OR IT DOESN'T GO IN A PROMPT.",
    "2. Trust, scheduling, strikes, budgets = deterministic predicates. Never LLM decisions.",
    "3B. The merge gate is a GitHub-enforced CONTRACT, wrapped onto\na SECOND line that must fold back into rule 3B, never becoming its own bullet.",
    "20. A LAST NUMBERED RULE.",
  ]);
  // The wrapped rule is ONE rule carrying TWO lines — not two rules, and not one collapsed line.
  assert.equal(rules[2].split("\n").length, 2);
});

test("extractStandingRules: never leaks a numbered list from a DIFFERENT section, and stops at the trailing bullets after the numbered list", () => {
  const rules = extractStandingRules(STANDING_RULES_FIXTURE);
  assert.ok(!rules.some((r) => r.includes("not a standing rule")));
  assert.ok(!rules.some((r) => r.includes("Lives at repo root")));
  assert.ok(!rules.some((r) => r.includes("gated artifact")));
});

test("extractStandingRules: a missing §12 heading fails SOFT (empty list), never throws", () => {
  assert.deepEqual(extractStandingRules("# Some doc\n\nNo standing rules here.\n"), []);
});

function fixtureTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "W1-TX",
    title: "Example next task",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    ...overrides,
  };
}

test("renderOrientation: names the next runnable task, the shipped-since-marker list, and the invariants", () => {
  const gather = buildGather({ ledgerNdjson: SHIP_LEDGER, learningsMd: "# L\n- a\n" });
  const md = renderOrientation({
    generatedAt: "2026-07-18T00:00:00.000Z",
    gather,
    nextTask: fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier", depends_on: ["W1-T3"] }),
    standingRules: ["1. RULE ONE.", "2. RULE TWO."],
  });
  assert.match(md, /# ORIENTATION/);
  assert.match(md, /MAINTAINED BY `rmd retro`/);
  assert.match(md, /## Next runnable task/);
  assert.match(md, /\*\*W1-T7\*\* — Transient-vs-strike classifier/);
  assert.match(md, /depends_on: W1-T3/);
  assert.match(md, /## Never-do invariants/);
  assert.match(md, /1\. RULE ONE\./);
  assert.match(md, /2\. RULE TWO\./);
});

test("renderOrientation: no runnable task renders an explicit '(none runnable)' state, never a blank/undefined section", () => {
  const gather = buildGather({ ledgerNdjson: "", learningsMd: "# L\n" });
  const md = renderOrientation({ generatedAt: "2026-07-18T00:00:00.000Z", gather, standingRules: [] });
  assert.match(md, /none runnable right now/);
  assert.doesNotMatch(md, /undefined/);
});

// ── W1-T160: the retro cadence trigger predicate + integrity gate ─────────────
//
// evaluateRetroTrigger/checkRetroIntegrity are PURE (no fs, no gh, no marker file) —
// the daemon-poll wiring that feeds them a real marker/ledger/GitHub read is covered
// by test/daemon-retro-trigger.test.ts (the injected-dependency integration seam) and
// test/retro-marker-atomic.test.ts (the automated retroCommand abort path).

test("evaluateRetroTrigger: policy-data defaults are 25 merges / 7 days (rule 2 — changing the value changes the threshold with no code edit)", () => {
  assert.equal(DEFAULT_RETRO_MERGES_THRESHOLD, 25);
  assert.equal(DEFAULT_RETRO_DAYS_THRESHOLD, 7);
  assert.deepEqual(defaultRetroTriggerPolicy(), { mergesThreshold: 25, daysThreshold: 7 });
});

test("evaluateRetroTrigger: merges-since-marker >= N fires reason=merges (below the days threshold)", () => {
  const markerTs = "2026-07-25T00:00:00.000Z"; // 1 day before `now` — well under D=7
  const now = new Date("2026-07-26T00:00:00.000Z");
  const decision = evaluateRetroTrigger(25, markerTs, now);
  assert.deepEqual(decision, { fire: true, reason: "merges", mergesSinceMarker: 25, daysSinceMarker: 1, followupsPending: 0 });
});

test("evaluateRetroTrigger: days-since-marker >= D fires reason=days (below the merges threshold)", () => {
  const markerTs = "2026-07-01T00:00:00.000Z"; // 7 days before `now`
  const now = new Date("2026-07-08T00:00:00.000Z");
  const decision = evaluateRetroTrigger(3, markerTs, now); // 3 << 25
  assert.deepEqual(decision, { fire: true, reason: "days", mergesSinceMarker: 3, daysSinceMarker: 7, followupsPending: 0 });
});

test("evaluateRetroTrigger: below BOTH thresholds — no fire", () => {
  const markerTs = "2026-07-27T00:00:00.000Z"; // 2 days before `now`
  const now = new Date("2026-07-29T00:00:00.000Z");
  const decision = evaluateRetroTrigger(10, markerTs, now); // 10 < 25, 2 < 7
  assert.deepEqual(decision, { fire: false, mergesSinceMarker: 10, daysSinceMarker: 2, followupsPending: 0 });
});

test("evaluateRetroTrigger: whichever crosses first fires — a days-only crossing still fires even at merges=0", () => {
  const markerTs = "2026-07-01T00:00:00.000Z"; // 28 days before `now`, way past D=7
  const now = new Date("2026-07-29T00:00:00.000Z");
  const decision = evaluateRetroTrigger(0, markerTs, now);
  assert.equal(decision.fire, true);
  assert.equal((decision as { reason: string }).reason, "days");
});

test("evaluateRetroTrigger: an absent marker (no retro has ever run) makes days-since-marker Infinity — always eligible via reason=days unless merges alone already crossed", () => {
  const now = new Date("2026-07-29T00:00:00.000Z");
  const decision = evaluateRetroTrigger(0, undefined, now);
  assert.equal(decision.fire, true);
  assert.equal((decision as { reason: string }).reason, "days");
  assert.equal((decision as { daysSinceMarker: number }).daysSinceMarker, Infinity);
});

test("evaluateRetroTrigger: a simultaneous crossing of both thresholds ties toward reason=merges (documented, deterministic tie-break)", () => {
  const markerTs = "2026-07-01T00:00:00.000Z"; // way past D=7
  const now = new Date("2026-07-29T00:00:00.000Z");
  const decision = evaluateRetroTrigger(30, markerTs, now); // also >= N=25
  assert.equal(decision.fire, true);
  assert.equal((decision as { reason: string }).reason, "merges");
});

test("evaluateRetroTrigger: N/D are POLICY DATA — a caller-supplied policy changes the threshold with ZERO code change", () => {
  const markerTs = "2026-07-28T00:00:00.000Z"; // 1 day before `now`
  const now = new Date("2026-07-29T00:00:00.000Z");
  const tightPolicy: RetroTriggerPolicy = { mergesThreshold: 2, daysThreshold: 100 };
  // Under the DEFAULT policy, 3 merges / 1 day fires neither.
  assert.equal(evaluateRetroTrigger(3, markerTs, now).fire, false);
  // The SAME inputs, under a custom policy object built entirely in this test (no
  // retro.ts edit), now cross the merges threshold.
  const decision = evaluateRetroTrigger(3, markerTs, now, tightPolicy);
  assert.equal(decision.fire, true);
  assert.equal((decision as { reason: string }).reason, "merges");
});

test("checkRetroIntegrity: a zero-credit gather on a genuinely zero-merge window is FINE (e.g. a days-only fire with nothing merged) — ok=true", () => {
  assert.deepEqual(checkRetroIntegrity(0, 0), { ok: true });
});

test("checkRetroIntegrity: a nonzero credit matching real merge activity is FINE — ok=true", () => {
  assert.deepEqual(checkRetroIntegrity(5, 5), { ok: true });
  assert.deepEqual(checkRetroIntegrity(5, 2), { ok: true }); // fewer credited than the trigger saw is not itself a violation
});

test("checkRetroIntegrity: the HARD precondition — the trigger observed real merges (>0) but the gather credits ZERO — ok=false, a loud reason naming both counts", () => {
  const result = checkRetroIntegrity(7, 0);
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /trigger observed 7 merge\(s\)/);
  assert.match(result.reason ?? "", /gather credited 0/);
  assert.match(result.reason ?? "", /refusing to write/);
});

// The saveMarker/loadMarker atomicity + corrupt-vs-absent-marker coverage for W1-T242
// lives in test/retro-marker-atomic.test.ts, mirroring test/ledger-atomic.test.ts and
// test/status-atomic-write.test.ts's precedent of one dedicated file per atomic-write
// surface (not folded into this module's general render/gather tests).
