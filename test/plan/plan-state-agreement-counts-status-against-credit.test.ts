import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromDateFn, fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { gardenStatePath, initialGardenState } from "#src/lib/gardener.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { mergePlanBlobs, type TaskStatus } from "#src/lib/plan.js";
import { PLAN_GARDEN_CLASSES, PLAN_STATE_AGREEMENT_STEP, planCheapFingerprint, planStateAgreementGarden } from "#src/lib/plan-gardener.js";
import { planStateAgreement } from "#src/lib/plan-state-agreement.js";
import { readLedgerSnapshot, type GitHub } from "#src/lib/status.js";
import { buildRegisteredGarden, planGardenReadinessAccessors } from "#src/run-task.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function record(id: string, status: TaskStatus): string {
  return [
    `- id: ${id}`, `  title: test task ${id}`, "  repo: remudero", "  depends_on: []",
    "  type: implement", `  status: ${status}`, "  files: [src/lib/example.ts]", "",
  ].join("\n");
}

function fixturePlan(records: Array<[string, TaskStatus]>) {
  return mergePlanBlobs([{ label: "tasks.yaml", text: records.map(([id, status]) => record(id, status)).join("") }]);
}

function fixtureCheckout(t: TestContext) {
  const checkout = gitRepo({ scope: t, kind: "plan-state-agreement" });
  const repoRoot = checkout.dir;
  const stateDir = join(repoRoot, "state");
  const publicPlanPath = join(repoRoot, "plan", "tasks.d", "W1-T1-test.yaml");
  const publicRecord = record("W1-T1", "queued");
  mkdirSync(stateDir);
  mkdirSync(join(repoRoot, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repoRoot, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(publicPlanPath, publicRecord);
  checkout.git("add", "plan");
  checkout.git("commit", "-qm", "file the public plan");
  return { checkout, repoRoot, stateDir, publicPlanPath, publicRecord, ledgerPath: join(stateDir, LEDGER_FILENAME), sha: checkout.git("rev-parse", "HEAD") };
}

test("W1-T13593 criterion 1: credited open statuses count even when their sample is full", () => {
  const records: Array<[string, TaskStatus]> = Array.from({ length: 24 }, (_, i) =>
    [`W1-T${i + 1}`, i % 2 === 0 ? "queued" : "blocked"]);
  const plan = fixturePlan(records);
  const result = planStateAgreement(plan, () => true, () => undefined);
  assert.deepEqual(result.counts, { agree: 0, open_but_credited: 24, closed_but_uncredited: 0, unobservable: 0 });
  assert.deepEqual(result.samples.open_but_credited, records.slice(0, 20).map(([id]) => id));
});

test("W1-T13593 criterion 2: credit misses and unavailable observations occupy separate buckets", () => {
  const plan = fixturePlan([
    ["W1-T1", "merged"], ["W1-T2", "done"], ["W1-T3", "done"], ["W1-T4", "queued"], ["W1-T5", "review"], ["W1-T6", "running"],
  ]);
  const result = planStateAgreement(plan, (task) => ["W1-T3", "W1-T6"].includes(task.id),
    (id) => ["W1-T3", "W1-T4"].includes(id) ? "outage" : undefined);
  assert.deepEqual(result, {
    counts: { agree: 1, open_but_credited: 1, closed_but_uncredited: 2, unobservable: 2 },
    samples: {
      agree: ["W1-T5"], open_but_credited: ["W1-T6"], closed_but_uncredited: ["W1-T1", "W1-T2"],
      unobservable: ["W1-T3", "W1-T4"],
    },
  });
});

test("W1-T13593 criterion 3: the daily shadow row uses both catalogs and survives ledger rotation without creating a file", async (t) => {
  const w = fixtureCheckout(t);
  let now = new Date("2026-01-10T23:59:00Z");
  const clock = clockFromDateFn(() => now);
  const opsPlan = fixturePlan([["OPS-T2", "done"]]);
  const opsPin = "a".repeat(40);
  const readOps = () => ({ outcome: "ok" as const, pin: opsPin, tasks: opsPlan.tasks, shards: new Map(), sources: new Map() });
  const offline: GitHub = {
    prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined,
    readFailed: () => true,
  };
  const makePass = () => planStateAgreementGarden({ ...w, clock }, readOps,
    (plan) => planGardenReadinessAccessors(plan, w.ledgerPath, offline),
    (fields) => appendLedger(w.ledgerPath, { run_id: "garden-test", task_id: "DAEMON", step: PLAN_STATE_AGREEMENT_STEP, ...fields }, { clock }));
  appendLedger(w.ledgerPath, {
    run_id: "correction-test", task_id: "W1-T1", step: "correction.provenance", actual_pr_url: "https://github.com/acme/remudero/pull/1",
  }, { clock });

  const pass = makePass();
  assert.equal(await pass.due(), true);
  await Promise.all([pass.run(), pass.run()]);
  assert.equal(await pass.due(), false);
  const rows = readLedgerSnapshot(w.ledgerPath).lines;
  assert.equal(rows.length, 2);
  const row = rows[1]!;
  assert.equal(row.step, "plan.state_agreement");
  assert.equal(row.mode, "shadow");
  assert.equal(row.plan_sha, w.sha);
  assert.equal(row.ops_plan_sha, opsPin);
  assert.deepEqual(row.counts, { agree: 0, open_but_credited: 1, closed_but_uncredited: 0, unobservable: 1 });
  assert.deepEqual(row.samples, { agree: [], open_but_credited: ["W1-T1"], closed_but_uncredited: [], unobservable: ["OPS-T2"] });
  assert.deepEqual(readdirSync(w.stateDir), [LEDGER_FILENAME]);
  assert.equal(readFileSync(w.publicPlanPath, "utf8"), w.publicRecord);

  const rotation = join(w.stateDir, "ledger.2026-01-10T23-59-30-000Z.ndjson");
  renameSync(w.ledgerPath, rotation);
  const restarted = makePass();
  assert.equal(await restarted.due(), false);
  await restarted.run();
  assert.deepEqual(readdirSync(w.stateDir), ["ledger.2026-01-10T23-59-30-000Z.ndjson"]);

  now = new Date("2026-01-11T00:01:00Z");
  assert.equal(await restarted.due(), true);
  await restarted.run();
  const nextDay = readLedgerSnapshot(w.ledgerPath).lines;
  assert.equal(nextDay.length, 1);
  assert.equal(nextDay[0]!.day, "2026-01-11");
});

test("a resolver exception records one unknown shadow result without counts", async (t) => {
  const w = fixtureCheckout(t);
  const clock = fixedClock(Date.parse("2026-01-10T23:59:00Z"));
  const rows: Array<Record<string, unknown>> = [];
  const pass = planStateAgreementGarden({ ...w, clock },
    () => ({ outcome: "off" }), () => ({
      isMerged: () => { throw new Error("merge evidence unreadable"); },
      depsUnobservable: () => undefined,
    }), (fields) => rows.push(fields));
  await pass.run();
  await pass.run();
  assert.deepEqual(rows, [{
    day: "2026-01-10", mode: "shadow", plan_sha: w.sha, ops_catalog: "off", status: "UNKNOWN", reason: "merge evidence unreadable",
  }]);
});

test("an unreadable receipt source holds the census until the ledger is readable", async (t) => {
  const w = fixtureCheckout(t);
  const archive = join(w.stateDir, "ledger.2026-01-10T23-59-30-000Z.ndjson.gz");
  writeFileSync(archive, "unreadable archive");
  const fields: Array<Record<string, unknown>> = [];
  const pass = planStateAgreementGarden({ ...w, clock: fixedClock(Date.parse("2026-01-10T23:59:00Z")) },
    () => ({ outcome: "off" }), () => ({ isMerged: () => false, depsUnobservable: () => undefined }),
    (row) => fields.push(row));
  assert.equal(await pass.due(), false);
  await pass.run();
  assert.equal(fields.length, 0);

  const inaccessibleDir = planStateAgreementGarden({ ...w, stateDir: archive },
    () => ({ outcome: "off" }), () => ({ isMerged: () => false, depsUnobservable: () => undefined }),
    (row) => fields.push(row));
  assert.equal(await inaccessibleDir.due(), false);
  renameSync(archive, join(w.repoRoot, "unreadable-archive"));
  assert.equal(await pass.due(), true);
  await pass.run();
  assert.equal(fields.length, 1);
});

test("W1-T13593 criterion 3: the registered plan garden uses live merge credit without writing a cache", async (t) => {
  const w = fixtureCheckout(t);
  const config = { root: w.repoRoot } as Config;
  const configDir = join(w.repoRoot, ".config", "remudero");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify(config));
  const previousHome = process.env.HOME;
  process.env.HOME = w.repoRoot;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  writeFileSync(gardenStatePath(w.stateDir, "plan"), JSON.stringify({
    ...initialGardenState(PLAN_GARDEN_CLASSES), lastCheap: planCheapFingerprint(w.repoRoot, w.stateDir),
  }));
  const mergedAt = "2026-01-10T23:59:00Z";
  const mergedPr = {
    number: 1, html_url: "https://github.com/acme/remudero/pull/1", title: "implement W1-T1",
    state: "closed", merged_at: mergedAt, updated_at: mergedAt, body: "Remudero-Task: W1-T1",
    head: { ref: "run-W1-T1-1768089540000", sha: "a".repeat(40) },
  };
  const pass = await buildRegisteredGarden("plan", {
    config, repoRoot: w.repoRoot, owner: "acme", repo: "remudero", raiseDuplicate: () => { throw new Error("unexpected escalation"); },
    log: (step, fields) => appendLedger(w.ledgerPath, { run_id: "garden-test", task_id: "DAEMON", step, ...fields }),
  });
  assert.equal(await pass.due!(), true);
  const calls = await withGhShim([
    { when: "api repos/acme/remudero/pulls?state=open", stdout: "[]" },
    { when: "api repos/acme/remudero/pulls?state=closed", stdout: JSON.stringify([mergedPr]) },
  ], async (shim) => {
    await pass();
    return shim.calls();
  });
  assert.ok(calls.some((call) => call.includes("/pulls?state=closed")), "the real gateway fetched closed PRs");
  assert.equal(await pass.due!(), false);
  const rows = readLedgerSnapshot(w.ledgerPath).lines;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.step, PLAN_STATE_AGREEMENT_STEP);
  assert.deepEqual(rows[0]!.counts, { agree: 0, open_but_credited: 1, closed_but_uncredited: 0, unobservable: 0 });
  assert.deepEqual(readdirSync(w.stateDir).sort(), [LEDGER_FILENAME, "plan-gardener.json"]);
});
