import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { preopenGateLedgerFields, readGateSummary, renderPreopenGatePrompt, runPreopenGate, type GateRun } from "#src/lib/preopen-gate.js";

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
