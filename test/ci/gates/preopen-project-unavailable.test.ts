import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { boundedSuiteLeaf } from "#src/lib/ci-parity.js";
import { resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { fixedClock } from "#src/lib/clock.js";
import { defaultPreflightSpawn } from "#src/lib/commit-message.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { PREOPEN_GATE_STEP, preopenGateLedgerFields, readGateSummary, renderPreopenGatePrompt, runPreopenGate, type GateRun } from "#src/lib/preopen-gate.js";
import { preopenGateHealth, readPreopenGateRows } from "#src/lib/preopen-gate-health.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Step = { name: string; ok: boolean; detail?: string };

function recordedGate(steps: Step[]): { home: string; run: GateRun } {
  const home = mkdtempSync(join(tmpdir(), "rmd-preopen-project-unavailable-"));
  const summary = join(home, "preflight-summary.json");
  writeFileSync(summary, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(), steps }));
  return { home, run: { exitCode: 1, summary: readGateSummary(summary, 0) } };
}

function productionUnavailableStep(): Step[] {
  const root = mkdtempSync(join(tmpdir(), "rmd-unregistered-project-"));
  try {
    return runProjectPreflight(resolveProjectPreflight(root)).steps;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const gateDeps = (run: GateRun, calls: { count: number }) => ({
  runGate: async () => { calls.count++; return run; },
  runPushGate: async () => ({ kind: "skipped" as const, reason: "fixture has no remote" }),
  scanProcfsWrites: () => [],
});

test("W1-T19406: preopen:project-unavailable is prevented, not retried", async () => {
  const { home, run } = recordedGate(productionUnavailableStep());
  const calls = { count: 0 };
  try {
    const result = await runPreopenGate("/project", gateDeps(run, calls));
    assert.equal(calls.count, 1, "the recorded pre-open round is handled without another model or gate round");
    assert.equal(result.kind, "unmeasured", "project discovery unavailable is not sent back as a worker failure");
    assert.deepEqual(preopenGateLedgerFields(result).environment_steps, ["project:unavailable"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("W1-T19406: a failure the remedy does not heal still goes back to the worker", async () => {
  const detail = "rule-checks: FAIL — a changed source violates the rule";
  const { home, run } = recordedGate([...productionUnavailableStep(), { name: "rule-checks", ok: false, detail }]);
  const calls = { count: 0 };
  try {
    const result = await runPreopenGate("/project", gateDeps(run, calls));
    assert.equal(result.kind, "fail");
    assert.deepEqual(result.failedSteps, ["rule-checks"]);
    assert.match(renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail), /rule-checks/);
    assert.equal(calls.count, 1, "the remedy does not retry or hide the unrelated worker failure");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const unit = "project:test:unit";
const admission = { name: "project:admission", ok: false, detail: "project preflight unavailable: Error: resource admission refused: test slot WAIT BOUND EXCEEDED after 2700s (slot 1 held); ran UNSLOTTED at --test-concurrency=1" };
const ceiling = `FAIL — ${unit} exceeded its 1800000ms wall-clock ceiling; its process group was killed with SIGKILL. The suite's failure set is UNVERIFIED. Last output before termination:`;
const timeout = { name: unit, ok: false, detail: `${ceiling}\n ✓ tests/unit/ready.test.ts (2 tests) 10ms` };

function runProductGate(t: TestContext, steps: Step[]) {
  const { home, run } = recordedGate(steps);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const failed = steps.filter(step => !step.ok).map(step => step.name);
  return runPreopenGate("/project", gateDeps({ ...run, gateMode: "light", stepLog: [
    { plan: { phases: ["default"], fast_jobs: [] } },
    { phase: "default", ok: false, failed },
  ] }, { count: 0 }));
}

test("W1-T20689 criterion 1: a suite cut off at its time limit is unmeasured and the row says so", async t => {
  const leaf = boundedSuiteLeaf(defaultPreflightSpawn, unit, process.execPath,
    ["-e", "console.log(' ✓ tests/unit/ready.test.ts (2 tests) 10ms\\n'.repeat(70)); setInterval(() => {}, 1000)"], {}, 1000);
  assert.equal(leaf.ok, false);
  const line = leaf.detail.split("\n", 1)[0];
  assert.match(line, /wall-clock ceiling.*failure set is UNVERIFIED/);
  const result = await runProductGate(t, [{ name: unit, ...leaf }]);
  assert.equal(result.kind, "unmeasured");
  const row = preopenGateLedgerFields(result);
  assert.deepEqual(row.environment_steps, [unit]);
  assert.deepEqual(row.environment_line, { [unit]: line });
  assert.doesNotMatch(JSON.stringify(row.failed_detail), /wall-clock ceiling/);
});

test("W1-T20689 criterion 2: a check that never got a test slot is unmeasured", async t => {
  const result = await runProductGate(t, [admission]);
  assert.equal(result.kind, "unmeasured");
  assert.ok(result.kind === "unmeasured" && result.reason === "environment: project:admission");
  const row = preopenGateLedgerFields(result);
  assert.deepEqual(row.environment_steps, [admission.name]);
  assert.deepEqual(row.failed_detail, { [admission.name]: admission.detail });
});

test("W1-T20689 criterion 3: gates that were cut off still count towards the streak", t => {
  const stateDir = ownedFixtureDir(t, "preopen-product-health").dir;
  const now = Date.now();
  const observations = [
    { result: "pass" },
    { result: "unmeasured", environment_steps: ["project:unavailable"] },
    { result: "unmeasured", environment_steps: [unit], environment_line: { [unit]: "bwrap: sandbox failed" } },
    ...Array.from({ length: 3 }, () => ({ result: "unmeasured", environment_steps: [unit], environment_line: { [unit]: ceiling } })),
    ...Array.from({ length: 2 }, () => ({ result: "unmeasured", environment_steps: [admission.name] })),
  ];
  for (const [i, row] of observations.entries()) {
    appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: `product-gate-${i}`, task_id: "fixture", step: PREOPEN_GATE_STEP, ...row },
      { clock: fixedClock(now - observations.length + i) });
  }
  const health = preopenGateHealth(readPreopenGateRows(stateDir), now);
  assert.equal(health.nonPassStreak, 5);
  assert.equal(health.state, "unhealthy");
  assert.equal(health.passRate, 2 / 3);
});

test("W1-T20689 criterion 4: a real failure still goes back to the builder", async t => {
  const failures = [
    { name: unit, ok: false, detail: `FAIL — ${unit}\nAssertionError: expected a value` },
    { ...timeout, detail: `${ceiling}\nAssertionError: expected a value` },
    { ...timeout, detail: `${ceiling}\n \u001b[31m❯ tests/unit/broken.test.ts (12 tests | 1 failed) 35ms\u001b[39m\n${" ✓ another passing file (2 tests)\n".repeat(70)}` },
    { ...timeout, detail: `${ceiling}\nnot ok 1 - handles a request\n  ---\n  error: 'unexpected response'\n  ...` },
    { name: "project:typecheck", ok: false, detail: "FAIL — project:typecheck\nmain.ts(10,2): error TS2322: Type 'number' is not assignable to type 'string'." },
    { name: "project:typecheck", ok: false, detail: `${ceiling.replace(unit, "project:typecheck")}\nmain.ts(10,2): error TS2322: Type 'number' is not assignable to type 'string'.` },
    { name: "commitlint", ok: false, detail: "commitlint: FAIL — origin/main..HEAD\n✖ subject may not be empty [subject-empty]" },
    { ...timeout, detail: `FAIL — ${unit}\n${ceiling}` },
    { name: "ci:test", ok: false, detail: ceiling.replace(unit, "ci:test (test/unit.test.ts)") },
  ];
  for (const failure of failures) {
    const result = await runProductGate(t, [admission, failure]);
    assert.equal(result.kind, "fail");
    assert.deepEqual(result.failedSteps, [failure.name]);
    const prompt = renderPreopenGatePrompt(result.failedSteps, true, result.failedDetail);
    assert.ok(prompt.includes(failure.name));
    assert.ok(!prompt.includes(admission.name));
  }
});

test("W1-T20689 criterion 5: neither cause is recorded as a pass", async t => {
  for (const steps of [[timeout], [admission], [timeout, admission]]) {
    const result = await runProductGate(t, steps);
    const row = preopenGateLedgerFields(result);
    assert.deepEqual([result.kind, row.light_result], ["unmeasured", "fail"]);
    assert.deepEqual(row.environment_steps, steps.map(step => step.name));
  }
});
