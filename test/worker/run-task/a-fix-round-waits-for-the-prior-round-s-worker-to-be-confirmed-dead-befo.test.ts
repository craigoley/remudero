import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import type { Mount } from "#src/lib/mounts.js";
import { installPolicyPath, loadPolicy } from "#src/lib/policy.js";
import { WorkerAbandonedError, type WorkerResult, type WorkerStreamObserver } from "#src/lib/worker.js";
import { workerMarkerEnv } from "#src/lib/worker-containment.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { reclaimAbandonedWorker, runFixRung } from "#test/helpers/run-task-test.js";

type Options = Parameters<typeof runFixRung>[0];
type LedgerRow = Record<string, unknown>;

const taskId = "W1-T15758";
// Copies of this file may run side by side, and each looks for its own worker in one process table.
const priorRunId = `fix-test-prior-W1-T15758-${process.pid}`;
const branch = "run-W1-T15758-1798245278670";
const prUrl = "https://github.com/acme/remudero/pull/15758";
const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 };
const review: Options["initialReview"] = {
  state: "failure",
  criteria: [{ claim: "fixture needs a fix", met: false, proof: "proof", reason: "red", proof_exec: "not_executable" }],
  summary: "unmet criteria",
  testTheater: false,
  floorDegraded: false,
  capped: false,
  keywordOnly: false,
  planOnly: false,
  headSha: "deadbeef",
  reviewerOutcome: "success",
};

function fixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "fix-prior-worker");
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const log = (step: string, fields: LedgerRow = {}) =>
    appendLedger(ledgerPath, { step, task_id: taskId, run_id: priorRunId, ...fields });
  const rows = (): LedgerRow[] => readFileSync(ledgerPath, "utf8").trim().split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as LedgerRow);
  let spawns = 0;
  const run = (runId: string, deps: Partial<Options["deps"]> = {}, runBranch = branch) => runFixRung({
    taskId,
    runId,
    task: { id: taskId, title: "fixture needs a fix" },
    prUrl,
    branch: runBranch,
    initialSessionId: "session-0",
    worktreePath: dir,
    settingsFile: join(dir, "settings.json"),
    config: {} as Config,
    mount,
    budgetUsd: 10,
    strikeCap: 1,
    initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: dir, reviewerMount: mount },
    deps: {
      spawn: async () => { spawns++; return workerResult({}); },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture permits this round" }),
      spawnWallClockBoundMs: 25,
      fetchPrBody: async () => "PR body",
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: "sha-1" }),
      push: () => {},
      issues: { create() { assert.fail("unexpected escalation"); } },
      ledgerPath,
      log: (step, fields) => log(step, { run_id: runId, ...fields }),
      say: () => {},
      account: (result) => result,
      ...deps,
    },
  });
  return { run, log, rows, spawns: () => spawns };
}

const stuck = () => new Promise<WorkerResult>(() => {});
const clockBound = 10_000;

test("a fix round is held while the prior abandoned worker is unreclaimed", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await f.run(priorRunId, { spawn: stuck });
  assert.equal(first.outcome, "spawn_abandoned");
  const second = await f.run("next-run");
  assert.equal(second.outcome, "stood_down");
  assert.equal(second.strikes, 0);
  assert.equal(f.spawns(), 0);
  const held = f.rows().find((row) => row.step === "fix.dispatch_held");
  assert.equal(held?.prior_run_id, priorRunId);
  assert.equal(held?.run_id, "next-run");
  assert.equal(held?.branch, branch);
  assert.equal((await f.run("other-branch-run", {}, "run-other-branch")).outcome, "fixed");
});

test("a held fix round lifts once the prior worker is confirmed silent and gone", async (t) => {
  const f = fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: { ...process.env, ...workerMarkerEnv(priorRunId, taskId) }, stdio: "ignore",
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
  });
  await once(child, "spawn");
  const error = new WorkerAbandonedError({ elapsedMs: clockBound + 1, boundMs: clockBound,
    lastState: "working", lastStateMs: now - clockBound - 1 });
  await assert.rejects(f.run(priorRunId, { spawn: async () => { throw error; } }), (seen) => seen === error);
  const abandon = f.rows().find((row) => row.step === "fix.spawn_abandoned");
  assert.equal(abandon?.last_activity_ms, error.evidence.lastStateMs);
  assert.equal((await f.run("next-run")).outcome, "stood_down");
  assert.match(String(f.rows().findLast((row) => row.step === "fix.dispatch_held")?.reason), /still carries/);
  assert.equal(f.spawns(), 0);

  child.kill();
  await exited;
  assert.equal((await f.run("next-run")).outcome, "fixed");
  assert.equal(f.spawns(), 1);
});

test("a no-match reclaim alone does not lift a fix round hold", async (t) => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let observe: WorkerStreamObserver | undefined;
  const first = await f.run(priorRunId, {
    spawn: (args) => {
      observe = args.streamObserver;
      return stuck();
    },
    reclaimWorker: (info) => reclaimAbandonedWorker(info, { listCandidates: () => [], log: f.log }),
  });
  assert.equal(first.outcome, "spawn_abandoned");
  assert.ok(f.rows().some((row) => row.step === "fix.spawn_reclaim_no_match"));
  assert.equal((await f.run("next-run")).outcome, "stood_down");
  assert.equal(f.spawns(), 0);

  // The original idle window has elapsed, but a heartbeat from the abandoned stream resets it.
  t.mock.timers.tick(26);
  assert.ok(observe);
  observe({ kind: "message", tsMs: Date.now(), turnsSoFar: 0 });
  assert.equal((await f.run("next-run")).outcome, "stood_down");

  reclaimAbandonedWorker({ runId: priorRunId, taskId, elapsedMs: 25 }, {
    listCandidates: () => [{ pid: 123, cmdline: "fixture" }],
    readMarkers: () => ({ runId: priorRunId, taskId }),
    kill: () => {},
    log: f.log,
  });
  assert.equal((await f.run("next-run")).outcome, "fixed");
  assert.equal(f.spawns(), 1);
});

test("a fix round stays held while the process table can't be read", async (t) => {
  const f = fixture(t);
  assert.equal((await f.run(priorRunId, { spawn: stuck })).outcome, "spawn_abandoned");
  f.log("fix.spawn_reclaimed");
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = "/nonexistent";
  assert.equal((await f.run("next-run")).outcome, "stood_down");
  assert.match(String(f.rows().find((row) => row.step === "fix.dispatch_held")?.reason), /could not verify/);
  process.env.PATH = path;
  assert.equal((await f.run("next-run")).outcome, "fixed");
});

test("a fix spawn that never returns is still bounded by its wall-clock row", { timeout: 5000 }, async (t) => {
  const f = fixture(t);
  const bound = loadPolicy(installPolicyPath()).values.fixSpawnWallClockBoundMs;
  assert.equal(bound, 3_600_000);
  let start!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const outcome = f.run(priorRunId, {
    spawn: () => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      start();
      return stuck();
    },
    spawnWallClockBoundMs: bound,
  });
  await started;
  t.mock.timers.tick(bound - 1);
  assert.ok(!f.rows().some((row) => row.step === "fix.spawn_abandoned"));
  t.mock.timers.tick(1);
  assert.equal((await outcome).outcome, "spawn_abandoned");
  assert.equal(f.rows().find((row) => row.step === "fix.spawn_abandoned")?.bound_ms, bound);
});

test("fix.spawn_abandoned is ledgered before the abandoned worker is reclaimed", async (t) => {
  const f = fixture(t);
  let reclaimed = false;
  const outcome = await f.run(priorRunId, {
    spawn: stuck,
    reclaimWorker: (info) => {
      const written = f.rows().at(-1);
      assert.equal(written?.step, "fix.spawn_abandoned");
      assert.equal(written?.run_id, info.runId);
      reclaimed = true;
    },
  });
  assert.equal(outcome.outcome, "spawn_abandoned");
  assert.ok(reclaimed);
});

test("a round after a normal return starts with the same ledger rows as before", async (t) => {
  const f = fixture(t);
  assert.equal((await f.run(priorRunId)).outcome, "fixed");
  const priorSteps = f.rows().map((row) => row.step);
  assert.ok(priorSteps.includes("fix.dispatch"));
  assert.equal((await f.run("next-run")).outcome, "fixed");
  assert.deepEqual(f.rows().slice(priorSteps.length).map((row) => row.step), priorSteps);
  assert.ok(!priorSteps.includes("fix.dispatch_held"));
});
