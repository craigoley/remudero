import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { ciFrictionGatePricedPrs, ciFrictionPaybackMinutes, ciFrictionRoundsFromLedger, priceCiFrictionCauses } from "#src/lib/ci-friction-gardener.js";
import type { GateFireRate } from "#src/lib/gate-fire-rate.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { CI_GATE_CHECK_NAME, CI_MATRIX_AGGREGATORS } from "#src/lib/sweep.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-29T22:00:00Z");
const FILE = "test/x.test.ts";
const gate = (name: string, pr: number, redMinutes: number): GateFireRate => ({
  gate: name, prs: 9, runs: 9, redRuns: 1, refusals: 0, repaired: 0, overridden: 0, minutes: 30, redMinutes, redPrs: 1, redPrNumbers: [pr],
});
const report = (...gates: GateFireRate[]) => ({ status: "measured" as const, prsScanned: 9, neverFired: [], alwaysFired: [], gates });
const round = (failures: Array<{ check: string; signature?: string }>) => ciFrictionRoundsFromLedger([
  { step: "sweep.disposed", run_id: "DAEMON-1", pr_number: 1, head_sha: "aaa", ts: "2026-12-29T10:00:00.000Z" },
  { step: "fix.dispatch", run_id: "DAEMON-1", round: "resume", mode: "ci-log", head_sha: "aaa", elapsed_ms: 600_000,
    ts: "2026-12-29T11:00:00.000Z", ci_failures: failures },
] as LedgerRecord[]).map((r) => [r.cause.name, r.minutes]);

test("a repair round charges the failing shard and not the ci check that collects the shards", () => {
  assert.deepEqual(round([{ check: "ci-shard (2/8)", signature: FILE }, { check: "ci" }]), [[`test:${FILE}`, 10]]);
  assert.deepEqual(round([{ check: "ci" }]), [["ci-log:ci", 10]], "alone it is all the evidence there is");
});

test("red runs of a collecting check are not priced beside the check that failed", () => {
  const both = report(gate("ci-shard (2/8)", 1, 9), gate("ci", 2, 0.1), gate("ci-gate", 3, 0.2));
  assert.deepEqual(priceCiFrictionCauses([], both, NOW).map((p) => [p.cause.name, p.minutes]), [["ci-shard", 9]]);
  assert.deepEqual([...ciFrictionGatePricedPrs(both).prs], [1], "a pull request is charged only where its minutes are");
  const measured = ["ci-shard (2/8)", "ci"].map((name) => ({ step: "gate.fire_rate", gate: name, measured_at: "2026-12-29T00:00:00Z",
    window_days: 30, red_runs: 1, red_minutes: 9 })) as unknown as LedgerRecord[];
  assert.deepEqual(Object.keys(ciFrictionPaybackMinutes([], both, NOW, measured)), ["check:ci-shard"]);
});

test("a collecting check that is red alone keeps its price", () => {
  const alone = report(gate("ci", 2, 0.5));
  assert.deepEqual(priceCiFrictionCauses([], alone, NOW).map((p) => [p.cause.name, p.minutes]), [["ci", 0.5]]);
  assert.deepEqual([...ciFrictionGatePricedPrs(alone).prs], [2]);
});

test("every check that the sweep knows as a collector is left out, under the name ci.yml gives it", () => {
  const collectors = [CI_GATE_CHECK_NAME, ...CI_MATRIX_AGGREGATORS.map((a) => a.aggregator)];
  assert.deepEqual(priceCiFrictionCauses([], report(gate("lint", 1, 2), ...collectors.map((name, i) => gate(name, 2 + i, 1))), NOW).map((p) => p.cause.name), ["lint"]);
  const jobs = parse(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")).jobs as Record<string, { name?: string }>;
  const reported = new Set(Object.entries(jobs).map(([id, job]) => job.name ?? id));
  assert.deepEqual(collectors.filter((name) => !reported.has(name)), [], "each one is a check that a job reports");
});
