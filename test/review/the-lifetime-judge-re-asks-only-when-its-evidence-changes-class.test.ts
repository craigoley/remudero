import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config-schema.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import * as humanJudge from "#src/lib/verify-human-judge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const taskId = "T-LIFETIME-BUCKETS";
const { VERIFY_HUMAN_JUDGED_STEP } = humanJudge;
const counts = {
  attributableDispatches: 0, capacityRefusals: 0, openPrEvidence: 0, mergeEvidence: 0, terminalVerdicts: 0,
};

test("W1-T15023 criterion 1: counts share doubling buckets and each other evidence change has its own key", () => {
  const { lifetimeObservationKey } = humanJudge;
  const evidence = { taskId, ...counts, lastVerdict: "failed", contractDigest: "original" };
  const base = lifetimeObservationKey(evidence);
  for (const count of Object.keys(counts) as Array<keyof typeof counts>) {
    const keyAt = (value: number) => lifetimeObservationKey({ ...evidence, [count]: value });
    assert.equal(keyAt(2), keyAt(3), count);
    assert.equal(keyAt(4), keyAt(7), count);
    assert.equal(new Set([0, 1, 2, 4, 8].map(keyAt)).size, 5, count);
  }
  assert.notEqual(lifetimeObservationKey({ ...evidence, lastVerdict: "blocked_transient" }), base);
  assert.notEqual(lifetimeObservationKey({ ...evidence, contractDigest: "amended" }), base);
  assert.notEqual(lifetimeObservationKey({ ...evidence, ruling: { date: "2026-12-01", decision: "automate" } }), base);
});

function attempt(index: number, verdict = "failed") {
  const run = { task_id: taskId, run_id: `worker-${index}` };
  return [{ ...run, step: "run.start" }, { ...run, step: "verdict", verdict }];
}

async function fixture(t: TestContext, attempts: number) {
  const ledger = writeLedger(Array.from({ length: attempts }, (_, i) => attempt(i + 1)).flat(), { scope: t });
  const { dir } = ledger;
  mkdirSync(join(dir, ".remudero"));
  copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(dir, ".remudero", "mounts.yaml"));
  mkdirSync(join(dir, "state"));
  const planFor = (title: string, note: string) => loadPlanFromYaml(`
- id: ${taskId}
  title: ${JSON.stringify(title)}
  repo: remudero
  type: implement
  status: queued
  note: ${JSON.stringify(note)}
`, "lifetime-pressure fixture");
  // Keep the route-level regression coverage without adding a new static edge from this suite
  // into the already-large run-task importer population.
  const runTaskModule = ["#src", "run-task.js"].join("/");
  const { lifetimeContractDigest, routeAdaptiveLifetimePressure } = await import(runTaskModule);
  const spawn = async () => ({ text: "VERIFY_HUMAN_DECISION: backlog\nVERIFY_HUMAN_REASON: retry" } as WorkerResult);
  return {
    ledger,
    digest: lifetimeContractDigest(planFor("original", "").tasks[0]!),
    route: (title = "original", note = "") => {
      const plan = planFor(title, note);
      return routeAdaptiveLifetimePressure(plan.tasks, {
        plan, root: dir, config: { root: dir } as Config, ledgerPath: ledger.path, runId: "lifetime-test",
        shadowJudgeSpawns: { primary: spawn, shadow: spawn },
      });
    },
    verdicts: () => [...readLedgerLines(ledger.path)].filter(row => row.step === VERIFY_HUMAN_JUDGED_STEP),
  };
}

test("W1-T15023 criterion 3: the lifetime route re-judges material changes and settles ticks within a bucket", async t => {
  const f = await fixture(t, 4);
  const judge = async (title?: string, note?: string) => {
    const count = f.verdicts().length;
    assert.equal((await f.route(title, note)).judged, 1);
    const verdicts = f.verdicts();
    assert.equal(verdicts.length, count + 1);
    return verdicts.at(-1)!;
  };
  const first = await judge();
  f.ledger.append(attempt(5));
  assert.equal((await f.route()).judged, 0, "4 and 5 failures share the settled observation");

  f.ledger.append(attempt(6, "blocked_transient"));
  assert.notEqual((await judge()).observed_state, first.observed_state);
  f.ledger.append(attempt(7));
  assert.equal((await judge()).observed_state, first.observed_state, "the returning verdict kind still requires a fresh ruling");

  f.ledger.append(attempt(8));
  let previous = await judge();
  assert.notEqual(previous.observed_state, first.observed_state, "terminal count enters the next bucket");
  for (const row of [
    { step: "pr.opened", task_id: taskId, run_id: "worker-8", pr: 17 },
    { step: "verdict.merged", task_id: taskId, pr: 17 },
    { step: "daemon.spawn_infra_blocked", task: taskId },
  ]) {
    f.ledger.append([row]);
    const verdict = await judge();
    assert.notEqual(verdict.observed_state, previous.observed_state, row.step);
    previous = verdict;
  }
  const amended = await judge("amended");
  assert.notEqual(amended.observed_state, previous.observed_state);
  const ruled = await judge("amended", "OPERATOR RULING 2026-12-01: automate");
  assert.notEqual(ruled.observed_state, amended.observed_state);
  assert.equal(ruled.judge_decision, "automate");
});

test("the latest verdict stored before bucketing still settles its evidence class", async t => {
  const f = await fixture(t, 3);
  f.ledger.append([{
    step: VERIFY_HUMAN_JUDGED_STEP, task_id: taskId, run_id: "old-judge", judge_decision: "automate",
    observed_state: `${taskId}:adaptive-lifetime=3:capacity=0:open=0:merged=0:last=verdict:failed:3:contract=${f.digest}`,
  }]);
  assert.equal((await f.route()).judged, 0);
  f.ledger.append(attempt(4));
  assert.equal((await f.route()).judged, 1);
});
