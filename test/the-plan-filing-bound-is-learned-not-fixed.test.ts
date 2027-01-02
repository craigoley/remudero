import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { createInstallationBudget } from "#src/lib/github-installation-budget.js";
import { configureGithubInstallationBudget, githubInstallationBudget } from "#src/lib/github-transport.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import * as planFiles from "#src/lib/open-prs-rest.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";

const { createPlanFilingFileCache, mapRestPr } = planFiles;

function passes(t: TestContext, costMs = 100) {
  const root = makeTempDir("learned-plan-file-bound");
  const ledgerPath = join(root, "ledger.ndjson");
  const previousBudget = githubInstallationBudget();
  const previousCadence = process.env.RMD_GH_COOLDOWN_S;
  process.env.RMD_GH_COOLDOWN_S = "1";
  let nowMs = Date.now();
  t.mock.method(systemClock, "now", () => nowMs);
  const budget = createInstallationBudget({ consumers: 1, clock: systemClock });
  budget.record({ remaining: 5999, limit: 6000, reset: Math.ceil(nowMs / 1000) + 60, resource: "core" });
  configureGithubInstallationBudget(budget);
  t.after(() => {
    configureGithubInstallationBudget(previousBudget);
    if (previousCadence === undefined) delete process.env.RMD_GH_COOLDOWN_S;
    else process.env.RMD_GH_COOLDOWN_S = previousCadence;
    rmSync(root, { recursive: true, force: true });
  });
  const cache = createPlanFilingFileCache();
  const rows = Array.from({ length: 12 }, (_, i) => mapRestPr({
    number: i + 1, html_url: `https://github.com/o/r/pull/${i + 1}`,
    head: { ref: `run-W1-T${i + 1}-1`, sha: `head-${i + 1}` },
    body: `Remudero-Task: W1-T${i + 1}`, auto_merge: null, updated_at: systemClock.iso(),
  }));
  const reads: string[] = [];
  let failFiles = false;
  const run = () => buildOpenPrViewsAsync("o", "r", ledgerPath, {
    openPrRows: rows, planFilingFileCache: cache,
    log: (step, fields) => appendLedger(ledgerPath, { run_id: "sweep-1", task_id: "SWEEP", lane: "sweep", step, ...fields }),
    requiredContexts: () => [], readCiGateRequired: () => [],
    heldPlan: () => ({ tasks: [], byId: new Map() }), readCredited: async () => ({ credited: new Set() }),
    readOpsCatalog: () => undefined,
    fetchAsync: async (args) => {
      const endpoint = args[1];
      if (endpoint.includes("/files?")) {
        reads.push(endpoint);
        nowMs += costMs;
        if (failFiles) throw new Error("GitHub file list unavailable");
        return [{ filename: "plan/tasks.d/W1-T1.yaml" }];
      }
      return {};
    },
  });
  const bounds = () => readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.step === "sweep.plan_filing_file_bound");
  return { run, bounds, reads, cache, rows, budget, ledgerPath, setCost: (ms: number) => { costMs = ms; },
    failFiles: () => { failFiles = true; } };
}

test("W1-T20726 criterion 2: the plan filing cap uses remaining installation reads", async (t) => {
  const h = passes(t);
  h.budget.record({ remaining: 14, limit: 100, reset: Math.floor(systemClock.now() / 1000) + 120 });
  for (let i = 0; i < 3; i++) assert.equal(h.budget.claimRead().ok, true);
  assert.equal(h.budget.allowance(), 4);
  assert.equal(h.budget.admit().ok, true);

  await h.run();
  assert.equal(h.reads.length, 1);
  assert.equal(h.bounds()[0].inputs.quotaReads, 1);
  assert.equal(h.bounds()[0].fallback_bound, 1);

  await h.run();
  assert.equal(h.reads.length, 2);
  assert.equal(h.bounds()[1].basis, "learned");
  assert.equal(h.bounds()[1].bound, 1);
  assert.equal(h.bounds()[1].inputs.quotaReads, 1);
});

test("W1-T20560 criterion 2: cadence and read gap still bound the plan filing cap", async (t) => {
  const h = passes(t);
  await h.run();
  h.budget.record({ remaining: 18, limit: 100, reset: Math.floor(systemClock.now() / 1000) + 4 });
  assert.equal(h.budget.claimRead().ok, true);
  const firstGap = h.budget.readGapMs();
  await h.run();
  assert.equal(h.reads.length, 5);
  assert.deepEqual(h.bounds()[1].inputs, {
    uncachedHeads: 9, readCostMs: 100, cadenceMs: 1000, readGapMs: firstGap, quotaReads: 7,
  });
  assert.equal(h.bounds()[1].bound, 2);

  process.env.RMD_GH_COOLDOWN_S = "2";
  const secondGap = h.budget.readGapMs();
  const expected = Math.floor(2000 / secondGap);
  assert.ok(expected > 2 && expected < 7);
  await h.run();
  assert.equal(h.reads.length, 5 + expected);
  assert.equal(h.bounds()[2].bound, expected);
});

test("W1-T20560 criterion 3: refused admission gives the plan filing cap zero quota reads", async (t) => {
  const h = passes(t);
  const reset = Math.floor(systemClock.now() / 1000) + 60;
  h.budget.record({ remaining: 10, limit: 100, reset });
  assert.equal(h.budget.admit().ok, false);
  await h.run();
  assert.equal(h.bounds()[0].inputs.quotaReads, 0);
  assert.equal(h.bounds()[0].bound, 0, "the cold fallback still honors a refusal");
  assert.deepEqual(h.reads, []);

  h.budget.record({ remaining: 90, limit: 100, reset });
  await h.run();
  assert.equal(h.reads.length, 3);
  h.budget.record({ remaining: 11, limit: 100, reset });
  assert.equal(h.budget.claimRead().ok, true);
  assert.equal(h.budget.admit().ok, false);
  const views = await h.run();
  assert.equal(h.bounds()[2].inputs.quotaReads, 0);
  assert.equal(h.bounds()[2].basis, "learned");
  assert.equal(h.bounds()[2].bound, 0);
  assert.equal(h.reads.length, 3);
  assert.equal(views.filter((view) => view.isPlanFiling).length, 3, "cached file lists remain available");
});

test("W1-T9824: the per-pass read budget follows the uncached backlog and measured read cost", async (t) => {
  const h = passes(t);
  await h.run();
  assert.equal(h.reads.length, 3, "a cold timing input uses the prior bound");
  const views = await h.run();
  assert.equal(h.reads.length, 12, "all nine remaining uncached heads fit the measured budget");
  assert.equal(views.filter((view) => view.isPlanFiling).length, 12);
  assert.equal(h.bounds()[1].bound, 9);
  assert.equal(h.bounds()[1].basis, "learned");
  await h.run();
  assert.equal(h.bounds()[2].bound, 0, "a fully cached board spends no reads");
  h.rows[0].headRefOid = "pushed-head";
  await h.run();
  assert.equal(h.reads.length, 13, "a new head rejoins the uncached backlog");
  assert.equal(h.bounds()[3].bound, 1);
  h.cache.entries.clear();
  await h.run();
  assert.equal(h.bounds()[4].bound, 10, "the ledger keeps the learned cost when the file cache is cold");

  const inputs = { uncachedHeads: 9, readCostMs: 100, cadenceMs: 1000, readGapMs: 10, quotaReads: 20 };
  assert.equal(planFiles.derivePlanFilingFileMissCap(inputs).bound, 9);
  assert.equal(planFiles.derivePlanFilingFileMissCap({ ...inputs, readCostMs: 400 }).bound, 2);
  assert.equal(planFiles.derivePlanFilingFileMissCap({ ...inputs, readGapMs: 500 }).bound, 2);
  assert.equal(planFiles.derivePlanFilingFileMissCap({ ...inputs, quotaReads: 4 }).bound, 4);
  assert.equal(planFiles.derivePlanFilingFileMissCap({ ...inputs, cadenceMs: 1, quotaReads: 0 }).bound, 1);
  assert.equal(planFiles.derivePlanFilingFileMissCap({ ...inputs, cadenceMs: 0 }).bound, 1);
});

test("the learned filing read cost survives ledger rotation", async (t) => {
  const h = passes(t);
  await h.run();
  const before = h.bounds();
  assert.equal(before.length, 1);
  assert.deepEqual(before[0].read_timing, { elapsed_ms: 300, reads: 3 });
  assert.equal(rotateLedger(h.ledgerPath, { ceilingBytes: 1 }).rotated, true);
  assert.deepEqual(h.bounds(), before, "rotation retains the production timing input");
  await h.run();
  assert.equal(h.bounds().at(-1).basis, "learned");
  assert.equal(h.bounds().at(-1).bound, 9);
  assert.equal(h.reads.length, 12, "rotation preserves progress through the remaining backlog");

  await h.run();
  await h.run();
  assert.deepEqual(h.bounds().slice(-2).map((row) => row.read_timing.reads), [0, 0], "control: a cached board times no read");
  assert.equal(rotateLedger(h.ledgerPath, { ceilingBytes: 1 }).rotated, true);
  assert.deepEqual(h.bounds().map((row) => row.read_timing.reads), [9, 0], "one timed and one idle row outlive a rotation");
  h.cache.entries.clear();
  await h.run();
  assert.equal(h.bounds().at(-1).basis, "learned", "idle passes never hide the measured cost");
});

test("W1-T9824: the bound row names each input and its source", async (t) => {
  const h = passes(t, 400);
  await h.run();
  await h.run();
  const rows = h.bounds();
  assert.equal(rows.length, 2, "one budget row per pass");
  assert.equal(rows[1].bound, 2);
  assert.deepEqual(rows[1].inputs, {
    uncachedHeads: 9, readCostMs: 400, cadenceMs: 1000,
    readGapMs: h.budget.readGapMs(), quotaReads: h.budget.remainingAllowance(),
  });
  assert.deepEqual(rows[1].sources, {
    uncachedHeads: "open PR heads minus emitter receipts and head-keyed planFilingFileCache.entries",
    readCostMs: "sweep.plan_filing_file_bound ledger read_timing: plan_filing_files hydration elapsed_ms / reads",
    cadenceMs: "ghReadCadenceWindowS()",
    readGapMs: "githubInstallationBudget().readGapMs()",
    quotaReads: "githubInstallationBudget().admit() and remainingAllowance()",
  });
  assert.deepEqual(rows[1].fallback_inputs, []);
  assert.equal(rows[1].fallback_bound, null);
  assert.deepEqual(rows[1].read_timing, { elapsed_ms: 800, reads: 2 });
  h.failFiles();
  h.setCost(2000);
  await h.run();
  assert.deepEqual(h.bounds().at(-1).read_timing, { elapsed_ms: 4000, reads: 2 }, "failed attempts still have a measured cost");
  await h.run();
  assert.equal(h.bounds().at(-1).bound, 1, "slow failed reads still make progress");
});

test("W1-T9824: an unreadable input keeps today's bound and names the fallback", async (t) => {
  const h = passes(t);
  await h.run();
  assert.equal(h.bounds()[0].bound, 3);
  assert.equal(h.bounds()[0].basis, "fallback");
  assert.deepEqual(h.bounds()[0].fallback_inputs, ["readCostMs"]);
  assert.equal(h.bounds()[0].fallback_bound, 3);
  configureGithubInstallationBudget(undefined);
  await h.run();
  assert.equal(h.bounds()[1].bound, 3);
  assert.deepEqual(h.bounds()[1].fallback_inputs, ["quotaReads"]);
  assert.equal(h.bounds()[1].inputs.quotaReads, null);
  assert.equal(h.bounds()[1].fallback_bound, 3);

  configureGithubInstallationBudget(h.budget);
  h.cache.entries.clear();
  h.setCost(0);
  await h.run();
  await h.run();
  assert.equal(h.bounds().at(-1).bound, 3);
  assert.equal(h.bounds().at(-1).inputs.readCostMs, 0);
  assert.deepEqual(h.bounds().at(-1).fallback_inputs, ["readCostMs"], "a zero-duration sample cannot measure a read's cost");

  const readable = { uncachedHeads: 9, readCostMs: 100, cadenceMs: 1000, readGapMs: 10, quotaReads: 20 };
  for (const name of Object.keys(readable)) {
    const result = planFiles.derivePlanFilingFileMissCap({ ...readable, [name]: Number.NaN });
    assert.equal(result.bound, 3, name);
    assert.deepEqual(result.fallback, [name]);
  }
  assert.deepEqual(planFiles.derivePlanFilingFileMissCap({ ...readable, readCostMs: 0 }), { bound: 3, fallback: ["readCostMs"] });
});
