import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixRoundReaderFor } from "#src/lib/adaptive-wip.js";
import type { Config } from "#src/lib/config.js";
import { fixRoundCapabilityFor } from "#src/lib/fix-progress-judge.js";
import { pauseDetail, requestPause } from "#src/lib/fleet-control.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildFixProgressInput, fixRoundTally, fixRungStalledWithoutNewHead } from "#src/lib/sweep.js";
import { spawnWorker, type WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T15201";
const runId = "fix-fleet-hold";
const branch = `run-${taskId}-1`;
const prNumber = 1;
const prUrl = `https://github.com/acme/remudero/pull/${prNumber}`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const check = "Build";
type HoldPhase = "base-refresh" | "census-snapshot" | "routing-evidence" | "worker-start";
type Row = Record<string, unknown>;

async function runRound(t: TestContext, holdAt?: HoldPhase | "round-entry" | "during-routing" | "renew-during-census") {
  const repo = gitRepo({ scope: t, branch });
  const headSha = repo.git("rev-parse", "HEAD");
  const config = { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config;
  const ledgerPath = join(repo.dir, "state", "ledger.ndjson");
  const rows: Row[] = [];
  const phases: HoldPhase[] = [];
  const timestamp = new Date().toISOString();
  const pause = () => requestPause(repo.dir, "container maintenance");
  if (holdAt === "round-entry" || holdAt === "renew-during-census") pause();
  let worker: WorkerResult | undefined;
  let memoryClass: string | undefined;
  const spawn: typeof spawnWorker = async args => {
    phases.push("worker-start");
    worker = await spawnWorker({
      ...args,
      // The inline run-task wrapper classifies workers under their parent run's memory budget.
      workerClass: args.workerClass ?? "implement",
      admitWorkerMemory: async admission => {
        memoryClass = admission.workerClass;
        if (holdAt === "worker-start") {
          pause();
          return { kind: "not-enforced", why: "fixture" };
        }
        if (holdAt !== undefined) return { kind: "not-enforced", why: "fixture" };
        return { kind: "abandoned", reason: "admission-abandoned", waitedMs: 0, attempts: 1 };
      },
      queryFn: () => assert.fail("no provider should be called after a fleet or memory refusal"),
    });
    return worker;
  };
  const outcome = await runFixRung({
    taskId, task: { id: taskId, title: "fix fleet hold fixture", files: ["repair.txt"] },
    runId, prUrl, branch, worktreePath: repo.dir, initialSessionId: "implementer", mount,
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), config, budgetUsd: 5, strikeCap: 1,
    initialReview: { state: "failure", criteria: [], summary: "required check is red", headSha,
      testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      reviewerOutcome: "sweep-reconstructed-ci-log" },
    ciFailures: [{ name: check, logTail: "Error: build failed" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn,
      readRedBaseRefreshFacts: async () => {
        phases.push("base-refresh");
        if (holdAt === "base-refresh") pause();
        return { behindBy: 0, baseChangedFiles: [] };
      },
      updateBranch: async () => assert.fail("the branch is already up to date"),
      writeFixCensusSnapshot: async () => {
        phases.push("census-snapshot");
        if (holdAt === "census-snapshot") pause();
        if (holdAt === "renew-during-census") {
          const detailBeforeRenewal = pauseDetail(repo.dir);
          requestPause(repo.dir, "container maintenance", undefined, { until: "indefinite" });
          assert.equal(pauseDetail(repo.dir), detailBeforeRenewal);
        }
        return undefined;
      },
      readFixRoutingRows: async () => {
        phases.push("routing-evidence");
        if (holdAt === "during-routing") pause();
        return [];
      },
      commitsAhead: () => 0,
      worktreeHasUncommittedChanges: () => false,
      readLiveState: async () => ({ ok: true, state: "OPEN", headSha }),
      readRemoteBranchHead: async () => headSha,
      readHeadShaForProvenance: () => headSha,
      push: () => assert.fail("no round pushed"),
      waitForCiGreen: async () => assert.fail("no CI wait"),
      fetchPrBody: async () => "Fix round fixture",
      fetchPrDiffFiles: async () => ["repair.txt"],
      runReview: async () => assert.fail("no round review"),
      fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture permits this round" }),
      issues: { create: () => assert.fail("unexpected escalation"), listOpen: () => [], comment: () => {} },
      log: (step, fields) => {
        const identity = step === "worker.spawn_withheld" ? {} : { task_id: taskId, run_id: runId };
        rows.push({ ...identity, ts: timestamp, step, ...fields });
        if (step === "worker.spawn_withheld") {
          assert.equal(fields?.task_id, taskId);
          assert.equal(fields?.run_id, runId);
          appendLedger(ledgerPath, { ...fields, task_id: taskId, run_id: runId, step });
        }
        if (holdAt === "routing-evidence" && step === "skills.selection") pause();
      },
      ledgerPath,
      ledgerLines: () => [],
      say: () => {},
      account: result => result,
    },
  });
  const done = rows.filter(row => row.step === "fix.done");
  assert.equal(done.length, 1, outcome.reason);
  return { done: done[0]!, rows, phases, outcome, worker, memoryClass, headSha, ledgerPath, pause: pauseDetail(repo.dir) };
}

function assertWithheld(round: Awaited<ReturnType<typeof runRound>>, phase: HoldPhase) {
  assert.equal(round.outcome.outcome, "stood_down");
  assert.equal(round.outcome.strikes, 0);
  assert.equal(round.done.subtype, "spawn_withheld");
  assert.equal(round.done.hold, `fleet PAUSE hold: ${round.pause}`);
  assert.equal(round.done.phase, phase);
  assert.equal(round.done.worker_exit, "not_spawned");
  assert.equal(round.done.head_sha, round.headSha);
  assert.equal(Object.hasOwn(round.done, "admission_since_ms"), false);
  assert.equal(round.rows.some(row => row.step === "fix.dispatch"), false);
}

test("W1-T15201 criterion 1: a fix withheld at worker start records the hold and ledgers the worker refusal", async t => {
  const round = await runRound(t, "worker-start");
  assert.equal(round.worker?.notStarted, "fleet-hold");
  assert.equal(round.worker?.subtype, "spawn_withheld");
  assert.deepEqual(round.worker?.spawnWithheld, { control: "PAUSE", detail: round.pause });
  assert.deepEqual(round.worker?.executionEvidence?.providerInvoked, { state: "observed", value: false });
  assertWithheld(round, "worker-start");
  const [withheld, ...duplicate] = round.rows.filter(row => row.step === "worker.spawn_withheld");
  assert.ok(withheld);
  assert.equal(duplicate.length, 0);
  assert.equal(withheld.task_id, taskId);
  assert.equal(withheld.run_id, runId);
  assert.equal(withheld.hold, round.done.hold);
});

test("W1-T15201 criterion 2: adaptive WIP counts a fleet hold without increasing memory refusals", async t => {
  const memory = (await runRound(t)).done;
  const held = (await runRound(t, "worker-start")).done;
  assert.deepEqual(fixRoundReaderFor([memory, held])(0), {
    admitted: 0, refused: 2, refusedCauses: { memory_admission_abandoned: 1, fleet_hold: 1 },
  });
});

test("W1-T15201 criterion 4: each preparation boundary re-reads PAUSE before the next phase", async t => {
  const cases = [
    { holdAt: "base-refresh", phase: "base-refresh", reached: ["base-refresh"] },
    { holdAt: "census-snapshot", phase: "census-snapshot", reached: ["base-refresh", "census-snapshot"] },
    { holdAt: "renew-during-census", phase: "census-snapshot", reached: ["base-refresh", "census-snapshot"] },
    { holdAt: "routing-evidence", phase: "routing-evidence", reached: ["base-refresh", "census-snapshot"] },
    { holdAt: "during-routing", phase: "routing-evidence", reached: ["base-refresh", "census-snapshot", "routing-evidence"] },
  ] as const;
  for (const { holdAt, phase, reached } of cases) {
    await t.test(holdAt, async inner => {
      const round = await runRound(inner, holdAt);
      assertWithheld(round, phase);
      assert.deepEqual(round.phases, reached);
    });
  }
});

test("W1-T15201 criterion 3: a direct fix round ledgers the worker refusal under a standing PAUSE", async t => {
  const round = await runRound(t, "round-entry");
  assert.deepEqual(round.phases, ["base-refresh", "census-snapshot", "routing-evidence", "worker-start"]);
  assert.deepEqual(round.worker?.spawnWithheld, { control: "PAUSE", detail: round.pause });
  assertWithheld(round, "worker-start");
  const withheld = readLedgerLines(round.ledgerPath).filter(row => row.step === "worker.spawn_withheld");
  assert.equal(withheld.length, 1);
  assert.equal(withheld[0]?.task_id, taskId);
  assert.equal(withheld[0]?.run_id, runId);
  assert.equal(withheld[0]?.hold, round.done.hold);
});

test("W1-T15201 criterion 5: a clear fleet preserves the memory refusal and the round readers", async t => {
  const { done, phases, outcome, memoryClass, headSha } = await runRound(t);
  assert.deepEqual(phases, ["base-refresh", "census-snapshot", "routing-evidence", "worker-start"]);
  assert.equal(memoryClass, "implement");
  assert.equal(outcome.reason, "admission-abandoned");
  assert.equal(done.subtype, "admission_abandoned");
  assert.equal(done.worker_exit, "not_spawned");
  assert.equal(typeof done.admission_since_ms, "number");
  assert.equal(Object.hasOwn(done, "hold"), false);
  assert.equal(Object.hasOwn(done, "phase"), false);
  assert.deepEqual(fixRoundReaderFor([done])(0), {
    admitted: 0, refused: 1, refusedCauses: { memory_admission_abandoned: 1 },
  });
  const dispatch = { step: "fix.dispatch", task_id: taskId, pr_number: prNumber,
    head_sha: headSha, round_id: done.round_id, ci_failures: [check], start_capability: "economy" };
  const readRound = (completion: Row) => {
    const ledger = [dispatch, completion];
    const { rounds } = buildFixProgressInput({ taskId, prNumber, headSha, currentRed: [check], pendingChecks: [], ledger });
    return { capability: fixRoundCapabilityFor({ rounds, ledger, currentHead: headSha }),
      stalled: fixRungStalledWithoutNewHead(ledger, taskId), tally: fixRoundTally(ledger, taskId, headSha) };
  };
  const readings = { capability: { start: "economy-first" }, stalled: true,
    tally: { strikes: 0, refusals: [], noCommitRounds: [] } };
  assert.deepEqual(readRound(done), readings);
  assert.deepEqual(readRound({ ...done, subtype: "spawn_withheld" }), readings);
});
