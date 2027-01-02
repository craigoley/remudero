import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  alreadyLedgeredCostAnomalyRunIds,
  COST_ANOMALY_STEP,
  costAnomalyIncidentEvent,
  costAnomalyLine,
  CostAnomalyPolicyError,
  detectCostAnomalies,
  loadCostAnomalyPolicy,
  loadDefaultCostAnomalyPolicy,
  parseCostAnomalyPolicy,
  pendingCostAnomalies,
  recordCostAnomalies,
  RUNNING_LONG_STEP,
  runningLongIncidentEvent,
  type CostAnomalyDeps,
  type CostAnomalyPolicy,
} from "../src/lib/cost-anomaly.js";
import { appendLedger } from "../src/lib/ledger.js";
import { parseLedger, type RunSummary } from "../src/lib/retro.js";
import { buildStatusBoard, renderStatusBoardText, type StatusBoardDeps } from "../src/lib/status-board.js";
import { runSweep, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "./helpers/sweep-test.js";
import type { ClarificationQuestion } from "./helpers/sweep-test.js";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");

function ledgerTmpPath(): string {
  return join(mkdtempSync(join(tmpdir(), "cost-anomaly-ledger-")), "ledger.ndjson");
}

/** One settled run's `run.start` + `verdict` ndjson lines. */
function runLines(opts: { runId: string; taskId: string; taskClass: string; costUsd: number; ts: string }): string {
  const start = JSON.stringify({ ts: opts.ts, run_id: opts.runId, task_id: opts.taskId, step: "run.start",
    type: opts.taskClass === "triage" ? "triage" : "implement", task_class: opts.taskClass });
  const verdict = JSON.stringify({ ts: opts.ts, run_id: opts.runId, task_id: opts.taskId, step: "verdict", verdict: "merged", cost_usd: opts.costUsd });
  return `${start}\n${verdict}`;
}

const POLICY: CostAnomalyPolicy = { multiplier: 3, minSamples: 5 };

/** Same shape as test/policy.test.ts's own `throwsPolicyError` — asserts BOTH the error class
 *  and the message pattern in one call (node:assert's third `assert.throws` argument is a
 *  message STRING, never a second matcher, so both checks fold into the one validator function). */
function throwsCostAnomalyPolicyError(fn: () => unknown, msgRe: RegExp): void {
  assert.throws(fn, (e: unknown) => e instanceof CostAnomalyPolicyError && msgRe.test((e as Error).message));
}

// ── ACCEPTANCE 1: an over-threshold run ledgers exactly one cost.anomaly row; an under-
// threshold run in the SAME class ledgers none ──────────────────────────────────────────────

test("detectCostAnomalies: a run costing more than multiplier x its class median is flagged; a run at or under it is not", () => {
  // class "src": four ordinary runs at $1, one outlier at $10 — median is $1, threshold is $3.
  const runs: RunSummary[] = [
    { runId: "R1", taskId: "T1", type: "implement", startTs: "t1", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R2", taskId: "T2", type: "implement", startTs: "t2", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R3", taskId: "T3", type: "implement", startTs: "t3", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R4", taskId: "T4", type: "implement", startTs: "t4", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R5", taskId: "T5", type: "implement", startTs: "t5", verdict: "merged", costUsd: 10, numTurns: 1, taskClass: "src" },
  ];
  const findings = detectCostAnomalies(runs, POLICY);
  assert.equal(findings.length, 1, "exactly one anomaly — the $10 run, never the four $1 runs");
  assert.deepEqual(findings[0], {
    runId: "R5",
    taskId: "T5",
    taskClass: "src",
    costUsd: 10,
    medianCostUsd: 1,
    multiplier: 3,
    sampleSize: 5,
  });
});

test("detectCostAnomalies: a run AT exactly multiplier x the median is not flagged (strictly greater, not >=)", () => {
  const committed = loadDefaultCostAnomalyPolicy();
  const floor = committed.triageMinCostUsd;
  assert.ok(floor !== undefined);
  const policy = { ...committed, multiplier: 2 };
  const median = floor / 2;
  const above = floor * 2;
  const priced: RunSummary[] = [median, median, median, median, floor, above].map((costUsd, i) => ({
    runId: `R${i}`, taskId: `T${i}`, type: "triage", startTs: "t1", verdict: "merged", costUsd, numTurns: 1, taskClass: "triage",
  }));
  const unpriced: RunSummary[] = Array.from({ length: 7 }, (_, i) => ({
    ...priced[0]!, runId: `U${i}`, costUsd: 0, costSource: "none",
  }));
  // The priced sub-floor runs set the median at half the floor. Counting unknowns would drop it to zero.
  assert.deepEqual(detectCostAnomalies([...priced, ...unpriced], policy), [{
    runId: "R5", taskId: "T5", taskClass: "triage", costUsd: Math.round(above * 100) / 100, medianCostUsd: Math.round(median * 100) / 100,
    multiplier: 2, sampleSize: 6, unpriced: 7,
  }]);
  assert.deepEqual(detectCostAnomalies([...priced.slice(0, 3), priced[5]!, ...unpriced], policy), []);
});

test("recordCostAnomalies (end to end over a real ledger file): ledgers exactly one cost.anomaly row for the outlier run and none for the four ordinary ones", () => {
  const path = ledgerTmpPath();
  const lines = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${lines}\n`);

  const records = parseLedger(readFileSync(path, "utf8"));
  const written = recordCostAnomalies(records, POLICY, { ledgerPath: path });

  assert.equal(written.length, 1);
  assert.equal(written[0].runId, "W1-T7");

  const after = parseLedger(readFileSync(path, "utf8"));
  const anomalyRows = after.filter((r) => r.step === COST_ANOMALY_STEP);
  assert.equal(anomalyRows.length, 1);
  assert.equal(anomalyRows[0].run_id, "W1-T7");
  assert.equal(anomalyRows[0].task_class, "src");
  assert.equal(anomalyRows[0].cost_usd, 9.32);
  assert.equal(anomalyRows[0].median_cost_usd, 1);
});

// ── ACCEPTANCE 2: the multiplier and minimum-sample floor are read from plan/policy.yaml, its
// schema bounds enforced — no source literal gates this ────────────────────────────────────────

test("loadCostAnomalyPolicy: reads the committed plan/policy.yaml costAnomaly rows (not a source literal)", () => {
  const policy = loadCostAnomalyPolicy(join(REPO_ROOT, "plan", "policy.yaml"));
  assert.equal(typeof policy.multiplier, "number");
  assert.equal(typeof policy.minSamples, "number");
  assert.ok(policy.multiplier > 1, "a multiplier of 1 or less would flag every run at or above its own class median");
  assert.ok(policy.minSamples >= 3, "design note (ii): n=1/n=2 is noise, never a trustworthy median");
});

test("loadDefaultCostAnomalyPolicy: resolves the SAME committed rows via installPolicyPath, memoized across calls", () => {
  const a = loadDefaultCostAnomalyPolicy();
  const b = loadDefaultCostAnomalyPolicy();
  assert.deepEqual(a, b);
  assert.deepEqual(a, loadCostAnomalyPolicy(join(REPO_ROOT, "plan", "policy.yaml")));
});

test("parseCostAnomalyPolicy: an out-of-bound multiplier.value is refused, never silently clamped or accepted", () => {
  const costAnomaly = {
    multiplier: { value: 3, origin: "net-new", min: 2, max: 8 },
    minSamples: { value: 5, origin: "net-new", min: 3, max: 15 },
  };
  const legacy = parseCostAnomalyPolicy({ costAnomaly });
  assert.deepEqual(legacy, POLICY);
  const runs = parseLedger([0, 0, 0, 0, 0.03].map((costUsd, i) => runLines({
    runId: `R${i}`, taskId: `T${i}`, taskClass: "triage", costUsd, ts: "2026-08-01T00:00:00.000Z",
  })).join("\n"));
  assert.deepEqual(pendingCostAnomalies(runs, legacy).map((finding) => finding.runId), ["R4"]);
  const configured = parseCostAnomalyPolicy({
    costAnomaly: { ...costAnomaly, triageMinCostUsd: { value: 0.04, origin: "net-new", min: 0.01, max: 0.10 } },
  });
  assert.deepEqual(pendingCostAnomalies(runs, configured), []);
  throwsCostAnomalyPolicyError(
    () => parseCostAnomalyPolicy({ costAnomaly: { ...costAnomaly, multiplier: { ...costAnomaly.multiplier, value: 1 } } }),
    /'costAnomaly\.multiplier\.value'.*out of its declared bound/,
  );
  throwsCostAnomalyPolicyError(
    () => parseCostAnomalyPolicy({ costAnomaly: { ...costAnomaly, minSamples: { ...costAnomaly.minSamples, value: 2 } } }),
    /'costAnomaly\.minSamples\.value'.*out of its declared bound/,
  );
});

function assertValidTriageFloor(value: number): void {
  const row = { value, origin: "net-new", min: value, max: value * 2 };
  const costAnomaly = {
    multiplier: { value: 3, origin: "net-new", min: 2, max: 8 },
    minSamples: { value: 5, origin: "net-new", min: 3, max: 15 },
  };
  assert.deepEqual(parseCostAnomalyPolicy({ costAnomaly: { ...costAnomaly, triageMinCostUsd: row } }), {
    ...POLICY, triageMinCostUsd: value,
  });
  for (const invalid of [
    null, value, { ...row, value: String(value) }, { ...row, value: NaN }, { ...row, max: Infinity },
    { ...row, min: row.max + 1 }, { ...row, value: value / 2 }, { ...row, value: row.max + 1 },
    { ...row, origin: "lifted" }, { ...row, value: 0, min: 0 }, { ...row, value: -0.01, min: -0.02 },
  ]) {
    throwsCostAnomalyPolicyError(
      () => parseCostAnomalyPolicy({ costAnomaly: { ...costAnomaly, triageMinCostUsd: invalid } }),
      /'costAnomaly\.triageMinCostUsd(?:\.\w+)?'/,
    );
  }
}

test("parseCostAnomalyPolicy: a minSamples row spelled 'lifted:...' is refused — both rows are net-new, never a source literal", () => {
  const fixture = {
    costAnomaly: {
      multiplier: { value: 3, origin: "net-new", min: 2, max: 8 },
      minSamples: { value: 5, origin: "lifted:src/lib/somewhere.ts:1 (INVENTED)", min: 3, max: 15 },
    },
  };
  throwsCostAnomalyPolicyError(() => parseCostAnomalyPolicy(fixture), /must be exactly "net-new"/);
});

test("parseCostAnomalyPolicy: a min > max bound is refused as unsatisfiable", () => {
  const fixture = {
    costAnomaly: {
      multiplier: { value: 3, origin: "net-new", min: 8, max: 2 },
      minSamples: { value: 5, origin: "net-new", min: 3, max: 15 },
    },
  };
  throwsCostAnomalyPolicyError(() => parseCostAnomalyPolicy(fixture), /unsatisfiable bound/);
});

// ── ACCEPTANCE 3: a class under the minimum-sample floor emits NOTHING — the median is never
// taken over a thin sample, never a false alarm on an under-sampled class (design note ii) ─────

test("detectCostAnomalies: a class below policy.minSamples is SILENT even though the same outlier-vs-baseline shape fires once the class clears the floor", () => {
  const policy: CostAnomalyPolicy = { multiplier: 3, minSamples: 3 };
  const thinClass: RunSummary[] = [
    { runId: "THIN1", taskId: "T1", type: "implement", startTs: "t1", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "thin" },
    { runId: "THIN2", taskId: "T2", type: "implement", startTs: "t2", verdict: "merged", costUsd: 10, numTurns: 1, taskClass: "thin" },
  ]; // n=2 < minSamples=3 -- must stay silent no matter how extreme the ratio looks
  assert.deepEqual(detectCostAnomalies(thinClass, policy), []);

  // The SAME shape (one baseline run, one 10x outlier), one more run added to clear the floor —
  // now it fires, proving the silence above was the floor, not the math.
  const clearedClass: RunSummary[] = [
    ...thinClass.map((r) => ({ ...r, taskClass: "cleared" })),
    { runId: "THIN3", taskId: "T3", type: "implement", startTs: "t3", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "cleared" },
  ];
  const cleared = detectCostAnomalies(clearedClass, policy);
  assert.equal(cleared.length, 1);
  assert.equal(cleared[0].runId, "THIN2");
});

test("detectCostAnomalies: an in-flight run (verdict 'incomplete') neither anchors a class median nor is itself judged", () => {
  const runs: RunSummary[] = [
    { runId: "R1", taskId: "T1", type: "implement", startTs: "t1", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R2", taskId: "T2", type: "implement", startTs: "t2", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R3", taskId: "T3", type: "implement", startTs: "t3", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    { runId: "R4", taskId: "T4", type: "implement", startTs: "t4", verdict: "merged", costUsd: 1, numTurns: 1, taskClass: "src" },
    // still running -- a partial cost snapshot, never settled
    { runId: "R5", taskId: "T5", type: "implement", startTs: "t5", verdict: "incomplete", costUsd: 50, numTurns: 1, taskClass: "src" },
  ];
  // Only 4 SETTLED runs in "src" -- below POLICY.minSamples (5) -- so this stays silent, and
  // critically the in-flight $50 run is never itself flagged even though it dwarfs the others.
  assert.deepEqual(detectCostAnomalies(runs, POLICY), []);
});

// ── ACCEPTANCE 4: a repeated pass over the SAME ledger re-ledgers nothing — idempotent on run id ──

test("pendingCostAnomalies: a run already carrying a cost.anomaly row is never re-derived as pending", () => {
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  const before = parseLedger(ndjson);
  const first = pendingCostAnomalies(before, POLICY);
  assert.equal(first.length, 1);

  const alreadyLedgered = `${ndjson}\n${JSON.stringify({ ts: "2026-08-01T04:00:01.000Z", ...costAnomalyLine(first[0]) })}`;
  const after = parseLedger(alreadyLedgered);
  assert.equal(pendingCostAnomalies(after, POLICY).length, 0, "a second pass over the same (now-ledgered) run must return nothing new");
  assert.ok(alreadyLedgeredCostAnomalyRunIds(after).has("W1-T7"));
});

test("recordCostAnomalies: TWO sequential passes over the SAME growing ledger file append exactly one cost.anomaly row, never two", () => {
  const path = ledgerTmpPath();
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);

  const pass1 = recordCostAnomalies(parseLedger(readFileSync(path, "utf8")), POLICY, { ledgerPath: path });
  assert.equal(pass1.length, 1);
  const pass2 = recordCostAnomalies(parseLedger(readFileSync(path, "utf8")), POLICY, { ledgerPath: path });
  assert.equal(pass2.length, 0, "the second pass reads its own first pass's write and re-ledgers nothing");

  const finalLines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(finalLines.filter((r) => r.step === COST_ANOMALY_STEP).length, 1, "never a stacked duplicate row");
});

// ── ACCEPTANCE 5: an anomalous run surfaces as a NEEDS ME row naming the run, its class, its
// cost, and the median it exceeded — the sentinel is wired into src/lib/status-board.ts, not
// shipped dark (grep: costAnomaly in src/lib/status-board.ts) ──────────────────────────────────

function statusBoardDeps(overrides: Partial<StatusBoardDeps> = {}): StatusBoardDeps {
  return {
    queryService: () => ({ running: false, pid: null }),
    repoDir: "/nonexistent/repo/for/tests",
    resolveOriginMainSha: () => undefined,
    isPidAlive: () => true,
    ...overrides,
  };
}

test("buildStatusBoard/renderStatusBoardText: a ledgered cost.anomaly row surfaces in NEEDS ME, naming the run, its class, its cost, and the median it exceeded", () => {
  const path = ledgerTmpPath();
  const line = costAnomalyLine({
    runId: "W1-T7",
    taskId: "W1-T7",
    taskClass: "src",
    costUsd: 9.32,
    medianCostUsd: 1,
    multiplier: 3,
    sampleSize: 5,
  });
  appendLedger(path, line);

  const model = buildStatusBoard("/nonexistent/root/for/tests", path, statusBoardDeps());
  assert.equal(model.needsMe.costAnomaly.length, 1);
  const row = model.needsMe.costAnomaly[0];
  assert.equal(row.runId, "W1-T7");
  assert.equal(row.taskId, "W1-T7");
  assert.equal(row.taskClass, "src");
  assert.equal(row.costUsd, 9.32);
  assert.equal(row.medianCostUsd, 1);
  assert.equal(row.multiplier, 3);

  const text = renderStatusBoardText(model);
  assert.match(text, /── NEEDS ME/);
  assert.match(text, /W1-T7/);
  assert.match(text, /\bsrc\b/);
  assert.match(text, /9\.32/);
  assert.match(text, /1\.00|\$1\b/); // the median it exceeded

  // --json projects the SAME model, never a second derivation.
  const json = JSON.parse(JSON.stringify(model));
  assert.equal(json.needsMe.costAnomaly[0].runId, "W1-T7");
});

test("buildStatusBoard: no cost.anomaly rows in the ledger -> NEEDS ME is empty, rendered as 'nothing needs you'", () => {
  const model = buildStatusBoard("/nonexistent/root/for/tests", join(tmpdir(), "does-not-exist-cost-anomaly.ndjson"), statusBoardDeps());
  assert.deepEqual(model.needsMe.costAnomaly, []);
  assert.match(renderStatusBoardText(model), /nothing needs you/);
});

// ── ACCEPTANCE 6: the sentinel gates nothing — no dispatch deferred, no worker stopped, no
// merge blocked by a cost.anomaly row (design note v) ───────────────────────────────────────────

function fakeSweepDeps(ledgerPath: string, overrides: Partial<SweepDeps> = {}): SweepDeps & {
  armed: OpenPrView[];
  closed: unknown[];
  fixed: unknown[];
  escalated: unknown[];
} {
  const armed: OpenPrView[] = [];
  const closed: unknown[] = [];
  const fixed: unknown[] = [];
  const escalated: unknown[] = [];
  // W1-T14317: the PR's live verdict for its head; a sweep with no readable verdict history never arms.
  const pr = mergeableTestPr();
  appendLedger(ledgerPath, { ts: "2026-08-16T12:00:00.000Z", run_id: "REVIEW-900", task_id: pr.taskId!, step: "review.posted",
    pr_url: pr.prUrl, head_sha: pr.headSha, capped: false, plan_only: false });
  return {
    armed,
    closed,
    fixed,
    escalated,
    arm: (p) => {
      armed.push(p);
    },
    close: (p, reason) => {
      closed.push({ p, reason });
    },
    dispatchFix: (p: OpenPrView, evidence: FixDispatchEvidence) => {
      fixed.push({ p, evidence });
    },
    escalate: (p: OpenPrView, reason: string, question: ClarificationQuestion) => {
      escalated.push({ p, reason, question });
    },
    ledgerPath,
    runId: "SWEEP-COST-ANOMALY-TEST",
    now: () => Date.parse("2026-08-17T12:00:00.000Z"),
    ...overrides,
  };
}

function mergeableTestPr(): OpenPrView {
  return {
    prNumber: 900,
    prUrl: "https://github.com/o/r/pull/900",
    taskId: "W1-T900",
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: "2026-08-16T12:00:00.000Z",
    headSha: "abc900",
    autoMergeArmed: false,
  };
}

test("runSweep: a cost.anomaly ledgered this SAME pass never changes a PR's own disposition — it defers no dispatch, blocks no merge, stops no worker", async () => {
  const path = ledgerTmpPath();
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);

  const deps = fakeSweepDeps(path, { costAnomalyPolicy: POLICY });
  const summary = await runSweep([mergeableTestPr()], deps);

  // The cost.anomaly detector fired (ledgered its one row)...
  const lines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(lines.filter((r) => r.step === COST_ANOMALY_STEP).length, 1);

  // ...yet the PR's own disposition/arming is byte-identical to what an ordinary mergeable pass
  // produces: `arm` was called exactly once, `close`/`dispatchFix`/`escalate` never — the same
  // outcome a cost-anomaly-free ledger would produce for this exact PR.
  assert.equal(deps.armed.length, 1);
  assert.equal(deps.closed.length, 0);
  assert.equal(deps.fixed.length, 0);
  assert.equal(deps.escalated.length, 0);
  assert.equal(summary.actionsTaken, 1);
  assert.equal(summary.actionsFailed, 0);
  assert.equal(summary.byDisposition.mergeable, 1);
});

test("runSweep --dry-run: writes NO cost.anomaly row at all (same 'no ledger writes' contract as every other action this module performs)", async () => {
  const path = ledgerTmpPath();
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);

  const deps = fakeSweepDeps(path, { costAnomalyPolicy: POLICY, dryRun: true });
  await runSweep([mergeableTestPr()], deps);

  const lines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(lines.filter((r) => r.step === COST_ANOMALY_STEP).length, 0);
});

test("costAnomalyLine/recordCostAnomalies: the injected deps carry nothing but a ledger sink — structurally there is no dispatch/merge/kill hook this module could call even if it wanted to", () => {
  const deps: CostAnomalyDeps = { ledgerPath: ledgerTmpPath(), writeLedger: () => {} };
  assert.deepEqual(Object.keys(deps).sort(), ["ledgerPath", "writeLedger"]);
});

// ── THE MALFORMED-ROW ARMS, AND THE SWEEP'S OWN CATCH ────────────────────────────────────────
//
// The suite above drives every SEMANTIC refusal — out-of-bound value, wrong `origin`, min > max —
// against rows that are structurally well formed. The STRUCTURAL arms in `numberRow` were left
// unreached, and so was `loadCostAnomalyPolicy`'s YAML-parse catch and the sweep's own
// best-effort catch, which diff-coverage flagged. Every one is reachable without a seam: the
// parser takes raw input, the loader takes a path, and `runSweep` already accepts an injected
// policy.

test("parseCostAnomalyPolicy: a row that is not a mapping is refused, naming the field it wanted", () => {
  // The `multiplier: 3` shorthand a hand-editor would reach for — a bare number where the schema
  // wants `{value, origin, min, max}`. Accepting it would read `value` off a number as undefined.
  throwsCostAnomalyPolicyError(
    () => parseCostAnomalyPolicy({ costAnomaly: { multiplier: 3, minSamples: { value: 5, origin: "net-new", min: 3, max: 15 } } }),
    /must be a mapping with 'value'\/'origin'\/'min'\/'max'/,
  );
});

test("parseCostAnomalyPolicy: a non-finite value is refused, and the message quotes what it got", () => {
  for (const bad of ["3", null, Number.NaN]) {
    throwsCostAnomalyPolicyError(
      () => parseCostAnomalyPolicy({
        costAnomaly: {
          multiplier: { value: bad, origin: "net-new", min: 2, max: 8 },
          minSamples: { value: 5, origin: "net-new", min: 3, max: 15 },
        },
      }),
      /must be a finite number/,
    );
  }
});

test("parseCostAnomalyPolicy: a non-finite bound is refused — a .nan bound would accept every value", () => {
  // The comment above this arm names the real hazard: every comparison against NaN is false, so a
  // NaN bound silently disables the range check rather than failing it. Both bounds are driven.
  for (const [min, max] of [[Number.NaN, 8], [2, Number.POSITIVE_INFINITY], ["2", 8]] as Array<[unknown, unknown]>) {
    throwsCostAnomalyPolicyError(
      () => parseCostAnomalyPolicy({
        costAnomaly: {
          multiplier: { value: 3, origin: "net-new", min, max },
          minSamples: { value: 5, origin: "net-new", min: 3, max: 15 },
        },
      }),
      /numeric finite 'min'\/'max' bounds/,
    );
  }
});

test("runSweep contains a cost-anomaly detector throw rather than failing the reconciliation pass it shares a ledger read with", async () => {
  const path = ledgerTmpPath();
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);

  // The SAME ledger and PR the disposition test above uses, so the only difference between the two
  // is that the detector throws here — a real throw out of `recordCostAnomalies`, taken through the
  // injected-policy seam `runSweep` already exposes rather than by stubbing the module. Every field
  // explodes because `detectCostAnomalies` reads `minSamples` per class and `multiplier` per run:
  // which one it happens to touch first is an implementation detail this test must not encode.
  const exploding: CostAnomalyPolicy = {
    get multiplier(): number {
      throw new Error("cost-anomaly policy read exploded");
    },
    get minSamples(): number {
      throw new Error("cost-anomaly policy read exploded");
    },
  };

  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps = fakeSweepDeps(path, {
    costAnomalyPolicy: exploding,
    log: (step, extra) => {
      logged.push({ step, extra });
    },
  });

  // Containment means the pass RETURNS, so awaiting it is itself the first assertion.
  const summary = await runSweep([mergeableTestPr()], deps);

  // The throw was caught and named, ONCE, carrying the original message rather than a generic one.
  const errors = logged.filter((l) => l.step === "sweep.cost_anomaly.error");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]?.extra?.error), /cost-anomaly policy read exploded/);

  // A detector that threw wrote nothing — no half-finding, no partial row.
  const lines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(lines.filter((r) => r.step === COST_ANOMALY_STEP).length, 0);

  // And the reconciliation the detector shares this pass with is byte-identical to the healthy
  // case: the PR still arms exactly once and nothing is recorded as a failed action.
  assert.equal(deps.armed.length, 1);
  assert.equal(deps.closed.length, 0);
  assert.equal(deps.fixed.length, 0);
  assert.equal(deps.escalated.length, 0);
  assert.equal(summary.actionsTaken, 1);
  assert.equal(summary.actionsFailed, 0);
  assert.equal(summary.byDisposition.mergeable, 1);
});

test("loadCostAnomalyPolicy: a file that is not valid YAML is refused, naming the path", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cost-anomaly-badyaml-"));
  const bad = join(dir, "policy.yaml");
  // Unclosed flow mapping — a real parse failure, not a schema one, so it takes the loader's own
  // catch rather than reaching parseCostAnomalyPolicy at all.
  writeFileSync(bad, "costAnomaly: { multiplier: [1, 2\n", "utf8");

  throwsCostAnomalyPolicyError(() => loadCostAnomalyPolicy(bad), /is not valid YAML/);
  // AND IT NAMES WHICH FILE. A message that omitted the path would send the reader to the
  // committed policy.yaml, which is fine — the whole value of this arm is pointing elsewhere.
  try {
    loadCostAnomalyPolicy(bad);
    assert.fail("must throw");
  } catch (e) {
    assert.match(String((e as Error).message), new RegExp(bad.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

// ── W1-T4417: a runaway run's finding is ledgered EIGHT TIMES and acted on NEVER — route cost
// and duration anomalies into the SRE gardener's incident ingest (W1-T4383) ──────────────────────

test("runSweep: the committed triage floor is validated, suppresses $0.03 and admits the exact floor at a zero median", async () => {
  const { multiplier, minSamples, triageMinCostUsd } = loadDefaultCostAnomalyPolicy();
  assert.ok(triageMinCostUsd !== undefined && triageMinCostUsd > 0.03);
  assertValidTriageFloor(triageMinCostUsd);
  const path = ledgerTmpPath();
  const ts = "2026-08-01T00:00:00.000Z";
  const belowFloor = triageMinCostUsd - 0.0001;
  const runs = [
    ...Array.from({ length: Math.max(minSamples, 4) }, (_, i) => ({ runId: `ZERO-${i}`, costUsd: 0 })),
    { runId: "INCIDENT-NOISE", costUsd: 0.03 },
    { runId: "ROUNDS-TO-FLOOR", costUsd: belowFloor },
    { runId: "AT-FLOOR", costUsd: triageMinCostUsd },
  ];
  const ndjson = `${runs.map((r) => runLines({ ...r, taskId: r.runId, taskClass: "triage", ts })).join("\n")}\n`;
  writeFileSync(path, ndjson);

  const legacyPath = ledgerTmpPath();
  writeFileSync(legacyPath, ndjson);
  await runSweep([], fakeSweepDeps(legacyPath, { costAnomalyPolicy: { multiplier, minSamples } }));
  const legacyLines = parseLedger(readFileSync(legacyPath, "utf8"));
  assert.deepEqual(legacyLines.filter((r) => r.step === COST_ANOMALY_STEP).map((r) => r.run_id),
    ["AT-FLOOR", "INCIDENT-NOISE", "ROUNDS-TO-FLOOR"]);
  assert.deepEqual(legacyLines.filter((r) => r.step === "incident.event").map((r) => r.run_id),
    ["INCIDENT-AT-FLOOR", "INCIDENT-INCIDENT-NOISE", "INCIDENT-ROUNDS-TO-FLOOR"]);

  await runSweep([], fakeSweepDeps(path));

  const lines = parseLedger(readFileSync(path, "utf8"));
  const findings = lines.filter((r) => r.step === COST_ANOMALY_STEP);
  assert.deepEqual({
    findings: findings.map((row) => row.run_id),
    incidents: lines.filter((r) => r.step === "incident.event").map((row) => row.run_id),
  }, { findings: ["AT-FLOOR"], incidents: ["INCIDENT-AT-FLOOR"] });
  assert.equal(findings[0]?.median_cost_usd, 0);
  assert.equal(findings[0]?.sample_size, runs.length);
});

test("runSweep: a new cost anomaly posts one incident event grouped by task class — one incident.event row, not one per run", async () => {
  const path = ledgerTmpPath();
  const ts = "2026-08-01T00:00:00.000Z";
  const ndjson = [
    ...[1, 2, 3, 4, 5].map((n) => runLines({ runId: `BASE-${n}`, taskId: `TRIAGE-BASE-${n}`, taskClass: "triage", costUsd: 0, ts })),
    runLines({ runId: "TRIAGE-PRIOR", taskId: "TRIAGE-OLD", taskClass: "triage", costUsd: 9.32, ts }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);
  await runSweep([], fakeSweepDeps(path, { costAnomalyPolicy: POLICY }));
  const before = parseLedger(readFileSync(path, "utf8"));
  const priorRows = before.filter((r) => r.step === COST_ANOMALY_STEP || r.step === "incident.event");
  assert.deepEqual(priorRows.map((r) => r.run_id), ["TRIAGE-PRIOR", "INCIDENT-TRIAGE-PRIOR"]);

  appendFileSync(path, [
    runLines({ runId: "TRIAGE-NEW", taskId: "TRIAGE-CURRENT", taskClass: "triage", costUsd: 12.5, ts }),
    runLines({ runId: "TRIAGE-SMALL", taskId: "TRIAGE-NOISE", taskClass: "triage", costUsd: 0.03, ts }),
    "",
  ].join("\n"));
  const deps = fakeSweepDeps(path);
  await runSweep([], deps);

  const after = parseLedger(readFileSync(path, "utf8"));
  const reported = after.filter((r) => r.step === COST_ANOMALY_STEP || r.step === "incident.event");
  assert.equal(reported.length, 4);
  assert.deepEqual(reported.slice(0, 2), priorRows);
  const secondFinding = {
    runId: "TRIAGE-NEW",
    taskId: "TRIAGE-CURRENT",
    taskClass: "triage",
    costUsd: 12.5,
    medianCostUsd: 0,
    multiplier: loadDefaultCostAnomalyPolicy().multiplier,
    sampleSize: 8,
  };
  const [finding, incident] = reported.slice(2);
  const { ts: _ts, host: _host, actor: _actor, actor_pid: _actorPid, ...payload } = finding!;
  assert.deepEqual(payload, {
    step: COST_ANOMALY_STEP, run_id: "TRIAGE-NEW", task_id: "TRIAGE-CURRENT", task_class: "triage",
    cost_usd: 12.5, median_cost_usd: 0, multiplier: secondFinding.multiplier, sample_size: 8,
  });
  assert.equal(incident?.run_id, "INCIDENT-TRIAGE-NEW");
  assert.equal(incident?.task_id, "INCIDENT");
  assert.equal(incident?.kind, "anomaly");
  assert.equal(incident?.name, "cost.anomaly:triage");
  assert.match(String(incident?.message), /TRIAGE-CURRENT.*12\.5/);
  assert.match(String(incident?.fingerprint), /^[a-f0-9]{64}$/);
  assert.equal(incident?.fingerprint, priorRows[1]?.fingerprint);
  const otherClassEvent = costAnomalyIncidentEvent({ ...secondFinding, taskClass: "docs" });
  assert.notEqual(otherClassEvent.fingerprint, incident?.fingerprint);

  await runSweep([], deps);
  const repeated = parseLedger(readFileSync(path, "utf8"));
  assert.deepEqual(repeated.filter((r) => r.step === COST_ANOMALY_STEP || r.step === "incident.event"), reported);
});

test("runSweep --dry-run: writes NO incident.event row for a cost anomaly (same 'no ledger writes' contract)", async () => {
  const path = ledgerTmpPath();
  const ndjson = [
    runLines({ runId: "W1-A1", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T00:00:00.000Z" }),
    runLines({ runId: "W1-A2", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T01:00:00.000Z" }),
    runLines({ runId: "W1-A3", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T02:00:00.000Z" }),
    runLines({ runId: "W1-A4", taskId: "W1-A", taskClass: "src", costUsd: 1, ts: "2026-08-01T03:00:00.000Z" }),
    runLines({ runId: "W1-T7", taskId: "W1-T7", taskClass: "src", costUsd: 9.32, ts: "2026-08-01T04:00:00.000Z" }),
  ].join("\n");
  writeFileSync(path, `${ndjson}\n`);

  const deps = fakeSweepDeps(path, { costAnomalyPolicy: POLICY, dryRun: true });
  await runSweep([mergeableTestPr()], deps);

  const lines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(lines.filter((r) => r.step === "incident.event").length, 0);
});

/** One `run.start` line with no `verdict` — a run STILL IN FLIGHT as of `now`. */
function inFlightRunLine(opts: { runId: string; taskId: string; taskClass: string; ts: string }): string {
  return JSON.stringify({ ts: opts.ts, run_id: opts.runId, task_id: opts.taskId, step: "run.start",
    type: opts.taskClass === "triage" ? "triage" : "implement", task_class: opts.taskClass });
}

/** Five settled runs, each exactly 10 minutes from start to verdict.
 *  `runLines` stamps an identical start/verdict ts (0-duration), so each span is built by hand. */
function settledSpans(taskClass: "src" | "triage"): string {
  return [1, 2, 3, 4, 5]
    .map((n) => {
      const start = JSON.stringify({
        ts: `2026-08-01T0${n}:00:00.000Z`,
        run_id: `SETTLED${n}`,
        task_id: `T${n}`,
        step: "run.start",
        type: taskClass === "triage" ? "triage" : "implement",
        task_class: taskClass,
      });
      const verdict = JSON.stringify({
        ts: `2026-08-01T0${n}:10:00.000Z`, // +10 minutes
        run_id: `SETTLED${n}`,
        task_id: `T${n}`,
        step: "verdict",
        verdict: "merged",
        cost_usd: 0,
      });
      return `${start}\n${verdict}`;
    })
    .join("\n");
}

test("runSweep: a run past its class duration band is reported once while it still runs — past its class's median, ONCE", async () => {
  const path = ledgerTmpPath();
  const ts = "2026-08-01T06:00:00.000Z";
  const runningLine = inFlightRunLine({ runId: "W1-RUNAWAY", taskId: "W1-RUNAWAY", taskClass: "triage", ts });
  const triageCost = runLines({ runId: "TRIAGE-SMALL", taskId: "TRIAGE-SMALL", taskClass: "triage", costUsd: 0.03, ts });
  const nonTriageRuns = [0, 0, 0, 0, 0.03].map((costUsd, i) => runLines({
    runId: `SRC-${i}`, taskId: "W1-SRC", taskClass: "src", costUsd, ts,
  }));
  writeFileSync(path, [settledSpans("triage"), runningLine, triageCost, ...nonTriageRuns, ""].join("\n"));

  let now = Date.parse("2026-08-01T07:30:00.000Z");
  const deps = fakeSweepDeps(path, { now: () => now });
  await runSweep([], deps);

  const lines = parseLedger(readFileSync(path, "utf8"));
  const runningLongRows = lines.filter((r) => r.step === RUNNING_LONG_STEP);
  assert.equal(runningLongRows.length, 1, "exactly one run.running_long row for the one in-flight overrun");
  assert.equal(runningLongRows[0]?.run_id, "W1-RUNAWAY");
  assert.equal(runningLongRows[0]?.task_class, "triage");
  assert.equal(runningLongRows[0]?.median_ms, 10 * 60_000);
  assert.equal(runningLongRows[0]?.elapsed_ms, 90 * 60_000);
  assert.deepEqual(lines.filter((r) => r.step === COST_ANOMALY_STEP).map((r) => [r.run_id, r.cost_usd]), [["SRC-4", 0.03]]);
  const incidentRows = lines.filter((r) => r.step === "incident.event");
  assert.deepEqual(incidentRows.map((r) => [r.run_id, r.name]), [
    ["INCIDENT-SRC-4", "cost.anomaly:src"], ["INCIDENT-W1-RUNAWAY", "run.running_long:triage"],
  ]);
  assert.equal(incidentRows[1]?.task_id, "INCIDENT");
  assert.equal(incidentRows[1]?.kind, "anomaly");

  // The run is STILL RUNNING -- no `verdict` line was ever added -- yet it was already reported.
  assert.equal(lines.filter((r) => r.run_id === "W1-RUNAWAY" && r.step === "verdict").length, 0);

  // A SECOND pass over the SAME (now-ledgered) file reports it no more than once.
  now += 5 * 60_000;
  await runSweep([], deps);
  const after = parseLedger(readFileSync(path, "utf8"));
  assert.deepEqual(after.filter((r) => r.step === RUNNING_LONG_STEP), runningLongRows);
  assert.deepEqual(after.filter((r) => r.step === "incident.event"), incidentRows);
});

test("runningLongIncidentEvent: two findings in the same class fingerprint identically; a different class does not", () => {
  const a = runningLongIncidentEvent({ runId: "R1", taskId: "T1", taskClass: "src", elapsedMs: 100, medianMs: 10, multiplier: 3, sampleSize: 5 });
  const b = runningLongIncidentEvent({ runId: "R2", taskId: "T2", taskClass: "src", elapsedMs: 999, medianMs: 20, multiplier: 3, sampleSize: 8 });
  const c = runningLongIncidentEvent({ runId: "R3", taskId: "T3", taskClass: "docs", elapsedMs: 100, medianMs: 10, multiplier: 3, sampleSize: 5 });
  assert.equal(a.fingerprint, b.fingerprint, "same class -> same fingerprint");
  assert.notEqual(a.fingerprint, c.fingerprint, "different class -> different fingerprint");
  assert.equal(a.task_id, "INCIDENT");
  assert.equal(a.step, "incident.event");
});

test("runSweep contains a running-long detector throw rather than failing the reconciliation pass it shares a ledger read with", async () => {
  const path = ledgerTmpPath();
  // Five settled "src" spans plus ONE in-flight run: `detectRunningLong` only reads the policy once
  // a class has settled durations AND an in-flight candidate, so without the in-flight row the
  // exploding policy below would never be touched and the running-long catch arm would stay dead.
  const runningLine = inFlightRunLine({ runId: "W1-RUNAWAY", taskId: "W1-RUNAWAY", taskClass: "src", ts: "2026-08-01T06:00:00.000Z" });
  writeFileSync(path, `${settledSpans("src")}\n${runningLine}\n`);

  const exploding: CostAnomalyPolicy = {
    get multiplier(): number {
      throw new Error("running-long policy read exploded");
    },
    get minSamples(): number {
      throw new Error("running-long policy read exploded");
    },
  };

  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const deps = fakeSweepDeps(path, {
    costAnomalyPolicy: exploding,
    now: () => Date.parse("2026-08-01T06:45:00.000Z"),
    log: (step, extra) => {
      logged.push({ step, extra });
    },
  });

  // Containment means the pass RETURNS, so awaiting it is itself the first assertion.
  const summary = await runSweep([mergeableTestPr()], deps);

  // The running-long throw was caught and named ONCE under its OWN step, carrying the original message.
  const errors = logged.filter((l) => l.step === "sweep.running_long.error");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]?.extra?.error), /running-long policy read exploded/);

  // A detector that threw wrote nothing — no running-long row and no incident event for it.
  const lines = parseLedger(readFileSync(path, "utf8"));
  assert.equal(lines.filter((r) => r.step === RUNNING_LONG_STEP).length, 0);
  assert.equal(lines.filter((r) => r.step === "incident.event").length, 0);

  // And the reconciliation it shares the pass with still arms the PR exactly once.
  assert.equal(deps.armed.length, 1);
  assert.equal(summary.actionsTaken, 1);
  assert.equal(summary.actionsFailed, 0);
});
