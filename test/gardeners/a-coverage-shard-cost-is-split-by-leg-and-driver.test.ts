import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import * as friction from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { measureGateFireRates } from "#src/lib/gate-fire-rate.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { readCoverageShardLogsAsync, readSelectorShadowRunsAsync, selectorShadowFlakeEvidence, selectorShadowFlakeLedger } from "#src/lib/selector-shadow-gardener.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const { CI_FRICTION_HALF_LIFE_MS, ciCoverageShardBreakdown, ciCoverageShardLeg, ciFailureLedgerEntry,
  ciFrictionGardenSpec, ciFrictionRoundsFromLedger, priceCiFrictionCauses } = friction;
const at = "2026-12-21T10:00:00.000Z";
const now = Date.parse(at);
const head = "ab".repeat(20);

function dispatch(checks: string[], minutes: number, sha = head, pr = 42): LedgerRecord[] {
  return [
    { step: "pr.opened", run_id: sha, pr_url: `https://github.com/acme/repo/pull/${pr}`, ts: at },
    { step: "fix.dispatch", run_id: sha, head_sha: sha, ts: at, mode: "ci-log", elapsed_ms: minutes * 60_000,
      ci_failures: checks.map((name) => ciFailureLedgerEntry({ name, logTail: "", tailSource: "log" })) },
  ];
}

function measuredGates(minutesByLeg: Record<string, number>) {
  return measureGateFireRates({ prs: [{ number: 42, commits: [{ sha: head, rollup:
    Object.entries(minutesByLeg).map(([shard, minutes]) => ({
      name: `coverage-shard (${shard})`, conclusion: "FAILURE", startedAt: at,
      completedAt: new Date(now + minutes * 60_000).toISOString(),
    })),
  }] }] });
}

test("ciCoverageShardLeg reads the shard index and total from a coverage-shard check name", () => {
  assert.deepEqual(ciCoverageShardLeg("coverage-shard (12/16)"), { index: 12, total: 16 });
  assert.deepEqual(ciCoverageShardLeg("coverage-shard (5/8)"), { index: 5, total: 8 });
  for (const check of ["ci-shard (5/8)", "coverage-shard", "coverage-shard (0/16)", "coverage-shard (5/4)", "coverage-shard (*/16)", "coverage-shard (1/9007199254740992)"]) {
    assert.equal(ciCoverageShardLeg(check), undefined, check);
  }
});

test("the coverage-shard breakdown names the slowest leg against the median leg", (t) => {
  const stateDir = ownedFixtureDir(t, "coverage-shard-breakdown").dir;
  let report = measuredGates({ "2/16": 4, "3/16": 16, "4/16": 8, "5/16": 12, "3/8": 30 });
  const spec = ciFrictionGardenSpec({ stateDir, repoRoot: stateDir, clock: fixedClock(now), seed: 1,
    log: () => {}, openWorkspace: () => { throw new Error("inventory only"); } }, {
    ledgerRecords: () => [], gateFireRates: () => report,
    planState: () => ({ tasks: [] }), ownerSearch: { filesContaining: () => [], fileExists: () => false }, mintTaskId: () => "W1-T9000",
  });
  const inventory = spec.inventory();
  const scorecard = spec.scorecard(inventory, { actions: [], acting: [] });
  assert.deepEqual(inventory.coverageShards?.[0]?.matrices, [
    { total: 8, slowestLeg: "3/8", medianMinutes: 30, slowestToMedian: 1 },
    { total: 16, slowestLeg: "3/16", medianMinutes: 10, slowestToMedian: 1.6 },
  ]);
  assert.deepEqual(scorecard.coverage_shards, inventory.coverageShards);
  report = measuredGates({ "2/16": 16, "3/16": 4, "4/16": 8, "5/16": 12, "3/8": 30 });
  const next = spec.inventory();
  assert.deepEqual(next.priced, inventory.priced);
  assert.notEqual(spec.fingerprint(next), spec.fingerprint(inventory));
});

test("the coverage-shard breakdown prices a flake-retried leg's retry apart from its first attempt", () => {
  const records = [
    ...dispatch(["coverage-shard (2/16)", "coverage-shard (3/16)"], 14),
    ...dispatch(["coverage-shard (2/16)"], 3, "cd".repeat(20)),
  ];
  const logRetry = selectorShadowFlakeLedger((step, extra) => records.push({ step, ...extra, ts: at, run_id: "selector" }));
  const flakes = selectorShadowFlakeEvidence([
    "coverage-shard (2/16)\tFLAKE-RETRY-FILES: retrying 1 failed file(s) uninstrumented — test/something.test.ts",
    "coverage-shard (2/16)\tFLAKE-RETRY: retry ALSO failed — a test",
  ].join("\n"));
  logRetry(700, flakes, { headSha: head, prNumber: 42 });
  const rounds = ciFrictionRoundsFromLedger(records);
  const report = measuredGates({ "2/16": 20, "3/16": 10 });
  const [jobs, repairs] = ciCoverageShardBreakdown(priceCiFrictionCauses(rounds, report), rounds, report);
  assert.deepEqual(repairs?.legs.map(({ shard, minutes, retry, retryRelatedFixMinutes }) => [shard, minutes, retry, retryRelatedFixMinutes]), [
    ["2/16", 10, "RECORDED", 7], ["3/16", 7, "UNKNOWN", "UNKNOWN"],
  ]);
  assert.equal(jobs?.legs[0]?.minutes, 20);
  assert.equal(jobs?.legs[0]?.retry, "RECORDED");
  assert.equal(jobs?.legs[0]?.retryMinutes, "UNKNOWN");
  assert.equal(jobs?.legs[0]?.firstAttemptMinutes, "UNKNOWN");
  assert.equal(jobs?.legs[0]?.retryRelatedFixMinutes, "UNKNOWN");
  const legacy = { ...report, gates: report.gates.map((gate) => ({ ...gate, redPrNumbers: undefined })) };
  const [unnamedJobs] = ciCoverageShardBreakdown(priceCiFrictionCauses(rounds, legacy), rounds, legacy);
  assert.equal(unnamedJobs?.legs[0]?.minutes, 20);
  assert.equal(unnamedJobs?.legs[0]?.retry, "UNKNOWN");
});

test("W1-T20714 criterion 1: selector-shadow evidence carries an unparsed failure class into the ledger", async (t) => {
  const { dir } = ownedFixtureDir(t, "selector-shadow-classified-retry");
  const headline = "2026-12-21T10:00:00.000Z FLAKE-RETRY: first attempt failed (unparsed-failure-class: missing-test-summary)";
  const log = await readCoverageShardLogsAsync("acme", "repo", 700, {
    readJson: async () => ({ total_count: 1, jobs: [{ id: 701, name: "coverage-shard (1/1)", status: "completed", conclusion: "success" }] }),
    readText: async () => [
      "AFFECTED-SUITES-SHADOW: " + JSON.stringify({ fullRun: true, floorSize: 1, failures: [] }),
      headline,
      "FLAKE-RETRY-FILES: retrying 1 failed file(s) uninstrumented — test/something.test.ts",
      "FLAKE-RETRY-RECOVERED: every retried file passed",
    ].join("\n"),
  });
  assert.ok(log.includes(headline), "the job-log reader retains the classified headline");
  const flakes = selectorShadowFlakeEvidence(log);
  assert.deepEqual(flakes, [{ shard: 1, file: "test/something.test.ts", retryOutcome: "recovered", failureClass: "missing-test-summary" }]);
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const runs = await readSelectorShadowRunsAsync("acme", "repo", 1, {
    clock: fixedClock(now), cachePath: join(dir, "logs.json"), readLog: async () => log,
    readJson: async () => ({ workflow_runs: [{ id: 700, head_sha: head, created_at: at, status: "completed", conclusion: "success" }] }),
    onFlakes: selectorShadowFlakeLedger((step, extra) => rows.push({ step, extra })),
  });
  assert.ok(runs[0]!.log.includes(headline), "the cached-run reader retains the classified headline");
  assert.deepEqual(rows, [{ step: "test.flake_retry", extra: {
    file: "test/something.test.ts", headline: "recovered on retry", ci_run_id: 700, shard: 1,
    source: "selector-shadow", retry_outcome: "recovered", head_sha: head, ci_run_created_at: at,
    failure_class: "missing-test-summary",
  } }]);
});

test("W1-T20714 criterion 2: selector-shadow evidence still parses legacy em-dash retry headlines", () => {
  for (const label of ["a test, another test", '["a test, with a comma","another test"]', "(no test name parsed from output)"]) {
    for (const failed of [false, true]) {
      const log = [
        `coverage-shard (2/16)\tSELECTOR-SHADOW-JOB: conclusion=${failed ? "failure" : "success"}`,
        "coverage-shard (2/16)\tFLAKE-RETRY: first attempt failed — " + label,
        "coverage-shard (2/16)\tFLAKE-RETRY-FILES: retrying 1 failed file(s) uninstrumented — test/something.test.ts",
        failed ? "coverage-shard (2/16)\tFLAKE-RETRY: retry ALSO failed — failed again"
          : "coverage-shard (2/16)\tFLAKE-RETRY-RECOVERED: every retried file passed",
      ].join("\n");
      const titles = failed ? ["failed again"] : label.startsWith("[") ? ["a test, with a comma", "another test"]
        : label.startsWith("(") ? undefined : ["a test", "another test"];
      const retryOutcome = failed ? "also_failed" : "recovered";
      const flakes = selectorShadowFlakeEvidence(log);
      assert.deepEqual(flakes, [{ shard: 2, file: "test/something.test.ts", retryOutcome, ...(titles ? { titles } : {}) }]);
      const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
      selectorShadowFlakeLedger((step, extra) => rows.push({ step, extra }))(700, flakes);
      assert.deepEqual(rows, [{ step: "test.flake_retry", extra: {
        file: "test/something.test.ts", headline: failed ? "retry also failed" : "recovered on retry",
        ci_run_id: 700, shard: 2, source: "selector-shadow", retry_outcome: retryOutcome, ...(titles ? { titles } : {}),
      } }]);
    }
  }
});

test("the coverage-shard breakdown reports an absent cache restore record as unknown, never cold", () => {
  const records = dispatch([], 6);
  records[1]!.ci_failures = [
    ciFailureLedgerEntry({ name: "coverage-shard (1/16)", logTail: "Cache not found for input keys: node-cache-Linux", tailSource: "log" }),
    ciFailureLedgerEntry({ name: "coverage-shard (2/16)", logTail: "Cache not found for input keys: bash-3.2-Linux-X64-sha", tailSource: "log" }),
    ciFailureLedgerEntry({ name: "coverage-shard (3/16)", logTail: "Cache restored from key: bash-3.2-Linux-X64-sha", tailSource: "log" }),
  ];
  const rounds = ciFrictionRoundsFromLedger(records);
  const [family] = ciCoverageShardBreakdown(priceCiFrictionCauses(rounds), rounds);
  assert.deepEqual(family?.legs.map(({ shard, cache }) => [shard, cache]), [["1/16", "UNKNOWN"], ["2/16", "COLD"], ["3/16", "WARM"]]);
});

test("the coverage-shard leg split sums to the family total", () => {
  const rounds = ciFrictionRoundsFromLedger(dispatch(["coverage-shard (2/16)", "coverage-shard (2/16)", "coverage-shard (3/16)", "lint"], 5));
  const report = measuredGates({ "2/16": 5.1, "3/16": 3.3 });
  const asOf = now + CI_FRICTION_HALF_LIFE_MS;
  const prices = priceCiFrictionCauses(rounds, report, asOf);
  const breakdowns = ciCoverageShardBreakdown(prices, rounds, report, asOf);
  assert.deepEqual(prices.map(({ cause, minutes }) => [cause.name, minutes]), [["coverage-shard", 8.4], ["ci-log:coverage-shard", 1.3], ["ci-log:lint", 1.3]]);
  assert.equal(breakdowns.length, 2);
  for (const { cause, minutes, legs, unattributedMinutes } of breakdowns) {
    assert.equal(minutes, prices.find((price) => `${price.cause.kind}:${price.cause.name}` === cause)?.minutes);
    assert.equal(unattributedMinutes, 0);
    assert.equal(legs.reduce((sum, leg) => sum + Math.round(leg.minutes * 10), 0), Math.round(minutes * 10));
    assert.deepEqual(legs.map((leg) => leg.shard), ["2/16", "3/16"]);
  }

  const old = ciFrictionRoundsFromLedger(dispatch(["coverage-shard (5/4)"], 2));
  const [unattributed] = ciCoverageShardBreakdown(priceCiFrictionCauses(old), old);
  assert.equal(unattributed?.unattributedMinutes, 2);
  assert.deepEqual(unattributed?.legs, []);
});
