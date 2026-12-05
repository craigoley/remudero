import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixedClock } from "#src/lib/clock.js";
import { gardenStatePath, runGardenAsync } from "#src/lib/gardener.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildRegisteredGarden } from "#test/helpers/run-task-test.js";

const NOW = Date.UTC(2026, 9, 10, 12);

test("a coverage check's UUID does not become an Actions job log request", async t => {
  const { dir } = ownedFixtureDir(t, "fix-lane-log-404");
  const uuid = "79bcd36e-1735-5d23-aa94-a1a9e0d4fef4";
  const shim = ghShim([
    { when: "commits/head-with-404/check-runs", stdout: JSON.stringify([{ check_runs: [
      { id: 9, name: "coverage-ratchet", conclusion: "failure", external_id: uuid,
        details_url: "https://example.test/checks/9" },
    ] }]) },
    { when: `actions/jobs/${uuid}/logs`, stderr: "gh: Not Found (HTTP 404)", exit: 1 },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const savedEnv = new Map(["PATH", "RMD_GH_CACHE_HOME", "RMD_GH_SHARED_READ_GAP_MS"].map(key => [key, process.env[key]]));
  process.env.PATH = `${shim.dir}:${process.env.PATH}`;
  process.env.RMD_GH_CACHE_HOME = join(shim.dir, "cache");
  process.env.RMD_GH_SHARED_READ_GAP_MS = "0";
  t.after(() => { for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const logged: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const deps = {
    stateDir: dir, repoRoot: dir, clock: fixedClock(NOW),
    log: (step: string, fields?: Record<string, unknown>) => logged.push({ step, fields }),
    openWorkspace: () => assert.fail("an unreadable coverage log must not open a workspace"),
  };
  const spec = fixLaneGardenSpec(deps, {
    owner: "acme", repo: "remudero", mintTaskId: () => "W1-T9001",
    ledgerRecords: () => [{ step: "fix.dispatch", pr_number: 10, ts: new Date(NOW).toISOString(),
      head_sha: "head-with-404", ci_failures: [{ check: "coverage-ratchet", signature: "diff-coverage: BLOCKED" }] }],
    planState: () => ({ tasks: [] }), prOutcomes: () => new Map(),
    interventions: () => ({ ok: true, interventions: [] }),
  });

  const result = await runGardenAsync(spec, deps);

  assert.equal(result.ran, true);
  assert.ok(logged.some(row => row.step === "fixlane.report"), "the pass reaches its report");
  assert.equal(logged.some(row => row.step === "fix-lane.gardener_failed"), false);
  assert.deepEqual(shim.calls().filter(call => call.includes("/logs")), [], "external_id is not an Actions job id");
});

test("W1-T13119: the symptom is still recorded when its failure occurs", async t => {
  const { dir } = ownedFixtureDir(t, "fix-lane-failure-is-recorded");
  const stateDir = join(dir, "state");
  mkdirSync(stateDir);
  const statePath = gardenStatePath(stateDir, "fix-lane");
  const ledgerPath = join(stateDir, LEDGER_FILENAME);
  const malformedState = "{}\n";
  writeFileSync(statePath, malformedState);

  const pass = await buildRegisteredGarden("fix-lane", {
    config: { root: dir } as Parameters<typeof buildRegisteredGarden>[1]["config"],
    repoRoot: dir,
    owner: "acme",
    repo: "remudero",
    log: (step, fields) => appendLedger(ledgerPath, {
      ...fields, step, run_id: "GARDEN-fix-lane-test", task_id: "DAEMON",
    }),
    raiseDuplicate: () => assert.fail("an unreadable state cannot publish a remedy"),
  });

  await pass();

  const failures = readFileSync(ledgerPath, "utf8").trim().split("\n")
    .map(line => JSON.parse(line)).filter(row => row.step === "fix-lane.gardener_failed");
  assert.equal(failures.length, 1);
  assert.ok(failures[0].error.includes(`gardener state ${statePath} is malformed`));
  assert.equal(readFileSync(statePath, "utf8"), malformedState);
});
