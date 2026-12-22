import assert from "node:assert/strict";
import { test } from "node:test";

import { runDaemon } from "../src/lib/daemon.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "../src/lib/ledger.js";
import { independentFailureLatch, latestIndependentFailureBlock } from "../src/lib/status.js";
import type { Plan, Task } from "../src/lib/plan.js";
import {
  createHarnessCommitRefusalRecorder,
  harnessCommitForShellLessWorker,
  noPrVerdict,
  type RunResult,
} from "../src/run-task.js";
import type { WorkerResult } from "../src/lib/worker.js";

const TASK_ID = "W1-T3978-FIXTURE";

function task(): Task {
  return {
    id: TASK_ID,
    title: "recover a shell-less harness refusal",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    risk: "high",
    verify: "auto",
    status: "queued",
    attempts: 0,
  };
}

function plan(): Plan {
  const value = task();
  return { tasks: [value], byId: new Map([[TASK_ID, value]]) };
}

function worker(): WorkerResult {
  return {
    sessionId: "session",
    costUsd: 1,
    numTurns: 2,
    text: "REPORT\ncompleted the declared edits",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "sonnet",
    effort: "medium",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
  };
}

function refusedResult(runId: string): RunResult {
  return {
    taskId: TASK_ID,
    runId,
    merged: false,
    costUsd: 1,
    verdict: "no_pr",
    harnessCommitRefused: true,
    harnessCommitRefusalReason: "no anchored COMMIT_MESSAGE line in the report",
  } as RunResult;
}

test("the run-body refusal recorder preserves the producer's exact reason", () => {
  const state: { reason?: string } = {};
  createHarnessCommitRefusalRecorder(state)("commit bridge declined the worker edits");
  assert.equal(state.reason, "commit bridge declined the worker edits");
});

test("the producer-owned helper refusal becomes a distinct terminal classification", async () => {
  let refusal: string | undefined;
  const lines: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const count = await harnessCommitForShellLessWorker(
    {
      harnessOwnsGit: true,
      commitCount: 0,
      report: "REPORT\ncompleted the declared edits",
      worktreePath: "/worktree",
      declaredPaths: ["src/run-task.ts"],
      log: (step, extra) => lines.push({ step, extra }),
      say: () => {},
      onRefusal: (reason) => { refusal = reason; },
    },
    { commit: () => ({ committed: false, undeclared: [], reason: "unused" }) },
  );

  assert.equal(count, 0);
  assert.equal(refusal, "no anchored COMMIT_MESSAGE line in the report");
  assert.equal(lines.at(-1)?.step, "implement.harness_commit_refused");

  const terminal = noPrVerdict(worker(), 1, "implement", 0, "harness_commit_refused");
  assert.equal(terminal.ledger.terminal_class, "harness_commit_refused");
});

test("ordinary no_pr remains blocked, while the exact refusal is eligible only before its marker is spent", () => {
  assert.equal(
    latestIndependentFailureBlock([
      { task_id: TASK_ID, step: "dispatch.blocked_independent", verdict: "no_pr", run_id: "ordinary" },
    ], TASK_ID),
    true,
  );

  const firstRun = "first-run";
  const refusal = [
    { task_id: TASK_ID, step: "verdict", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: firstRun },
    { task_id: TASK_ID, step: "dispatch.blocked_independent", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: firstRun },
  ];
  assert.equal(latestIndependentFailureBlock(refusal, TASK_ID), true, "the first refusal starts blocked");

  const marker = {
    task_id: TASK_ID,
    step: "dispatch.harness_commit_retry",
    original_run_id: firstRun,
    original_verdict: "no_pr",
    original_refusal: "harness_commit_refused",
    harness_commit_refused: true,
  };
  assert.equal(latestIndependentFailureBlock([...refusal, marker], TASK_ID), false, "the marker buys one re-offer");

  const secondRun = "second-run";
  assert.equal(
    latestIndependentFailureBlock(
      [...refusal, marker, { task_id: TASK_ID, step: "run.start", run_id: secondRun },
        { task_id: TASK_ID, step: "verdict", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: secondRun },
        { task_id: TASK_ID, step: "dispatch.blocked_independent", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: secondRun }],
      TASK_ID,
    ),
    true,
    "a second matching refusal cannot spend another retry",
  );
});

test("the daemon emits one durable retry marker and re-offers the refused task once", async () => {
  const lines: Array<Record<string, unknown>> = [];
  let dispatches = 0;
  const merged = new Set<string>();
  const summary = await runDaemon(
    plan(),
    {
      refreshMerged: () => (id) => merged.has(id),
      isIndependentFailureBlocked: (id) => latestIndependentFailureBlock(lines, id),
      runOne: async (): Promise<RunResult> => {
        dispatches++;
        if (dispatches === 1) return refusedResult("first-run");
        merged.add(TASK_ID);
        return { taskId: TASK_ID, runId: "second-run", merged: true, costUsd: 1, verdict: "merged" };
      },
      log: (step, extra = {}) => lines.push({ step, ...extra }),
      sleep: async () => {},
    },
    { max: 2 },
  );

  assert.equal(dispatches, 2);
  assert.equal(summary.stopReason, "max_reached");
  assert.equal(lines.filter((line) => line.step === "dispatch.harness_commit_retry").length, 1);
  assert.equal(lines.filter((line) => line.step === "dispatch.blocked_independent").length, 1);
  assert.equal(lines.find((line) => line.step === "dispatch.harness_commit_retry")?.original_run_id, "first-run");
});

test("the refusal and retry marker are retained decision evidence", () => {
  assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has("implement.harness_commit_refused"), true);
  assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has("dispatch.harness_commit_retry"), true);
});

const REFUSAL_AT = Date.parse("2026-12-20T00:00:00.000Z");
const hoursOn = (hours: number): number => REFUSAL_AT + hours * 3_600_000;
const at = (hours: number, row: Record<string, unknown>): Record<string, unknown> =>
  ({ ts: new Date(hoursOn(hours)).toISOString(), task_id: TASK_ID, ...row });
const refusedRun = (hours: number, runId: string): Record<string, unknown>[] => [
  at(hours, { step: "run.start", run_id: runId }),
  at(hours, { step: "verdict", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: runId }),
  at(hours, { step: "dispatch.blocked_independent", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: runId }),
];

test("W1-T17841: a refusal stops blocking its task once a later run has ended", () => {
  const laterRun = [
    ...refusedRun(0, "refused"),
    at(10, { step: "run.start", run_id: "later" }),
    at(11, { step: "verdict", verdict: "failed", run_id: "later" }),
  ];
  assert.equal(latestIndependentFailureBlock(laterRun, TASK_ID, undefined, hoursOn(12)), false,
    "the later run wrote no block row, so nothing blocks the task");

  const environmental = [
    ...laterRun,
    at(20, { step: "run.start", run_id: "probe" }),
    at(20, { step: "verdict", verdict: "blocked_containment", run_id: "probe" }),
    at(20, { step: "dispatch.blocked_independent", verdict: "blocked_containment", run_id: "probe" }),
  ];
  assert.equal(latestIndependentFailureBlock(environmental, TASK_ID, undefined, hoursOn(21)), true, "the new block holds first");
  assert.equal(latestIndependentFailureBlock(environmental, TASK_ID, undefined, hoursOn(27)), false,
    "the old refusal does not stop the environmental block from ending after its wait");
});

test("W1-T17841: a later run clears the refusal however it ended, even after a refused commit of its own", () => {
  const refusedCommit = at(2, { step: "implement.harness_commit_refused", run_id: "later" });
  const refusedVerdict = at(3, { step: "verdict", verdict: "no_pr", terminal_class: "harness_commit_refused", run_id: "later" });
  const verdict = (name: string) => at(3, { step: "verdict", verdict: name, run_id: "later" });
  const block = (name: string) => at(3, { step: "dispatch.blocked_independent", verdict: name, run_id: "later" });
  const after = (...rows: Record<string, unknown>[]) => independentFailureLatch(
    [...refusedRun(0, "refused"), at(1, { step: "run.start", run_id: "later" }), ...rows], TASK_ID, undefined, hoursOn(4)).blocked;

  assert.equal(after(refusedCommit, verdict("handed_off")), false, "it asked for the missing subject, committed and handed off");
  assert.equal(after(refusedCommit, verdict("failed")), false);
  assert.equal(after(refusedCommit, verdict("no_pr")), false, "a verdict that does not say refused is another ending");
  assert.equal(after(refusedCommit, verdict("handed_off"), refusedCommit), false, "a late row of an ended run changes nothing");
  assert.equal(after(refusedCommit, refusedVerdict), true, "it ended as refused");
  assert.equal(after(refusedCommit, block("no_pr")), true, "with no verdict, the refused commit explains the block");

  // A run that a stopped daemon left with a block row and no verdict ended too, so only its own block remains.
  const blocked = [...refusedRun(0, "refused"), at(1, { step: "run.start", run_id: "later" }), block("blocked_containment")];
  assert.equal(latestIndependentFailureBlock(blocked, TASK_ID, undefined, hoursOn(3.5)), true);
  assert.equal(latestIndependentFailureBlock(blocked, TASK_ID, undefined, hoursOn(12)), false);
});

test("W1-T17841: a run the released block allowed clears the refusal even when a restart kills it", () => {
  const killed = (released: boolean) => [
    ...refusedRun(0, "refused"),
    ...(released ? [at(9, { step: "dispatch.independent_block_released", blocking_run_id: "refused" })] : []),
    at(10, { step: "run.start", run_id: "killed" }),
  ];
  assert.equal(latestIndependentFailureBlock(killed(true), TASK_ID, undefined, hoursOn(48)), false);
  assert.equal(latestIndependentFailureBlock(killed(false), TASK_ID, undefined, hoursOn(48)), true,
    "a start that no release explains does not judge the refusal");
});

test("W1-T17841: a refusal with no later run still blocks, and a second refusal is not retried at once", () => {
  assert.equal(latestIndependentFailureBlock(refusedRun(0, "refused"), TASK_ID, undefined, hoursOn(48)), true,
    "time alone does not release a refusal");
  // A re-offer that a restart kills follows each row, so only the refusal itself can still hold the task.
  const unjudged = at(5, { step: "run.start", run_id: "killed" });
  const heldAfter = (...rows: Record<string, unknown>[]) =>
    latestIndependentFailureBlock([...rows, unjudged], TASK_ID, undefined, hoursOn(48));
  const failed = (runId?: string) => at(1, { step: "verdict", verdict: "failed", ...(runId === undefined ? {} : { run_id: runId }) });
  assert.equal(heldAfter(...refusedRun(0, "refused"), failed()), true, "a verdict that names no run does not show that a later run ended");
  assert.equal(heldAfter(...refusedRun(0, "refused"), failed("refused")), true, "nor does a second verdict of the refused run itself");
  assert.equal(heldAfter(...refusedRun(0, "refused"), failed("unstarted")), true, "nor does a run that never started");
  assert.equal(heldAfter(at(-2, { step: "run.start", run_id: "first" }), ...refusedRun(0, "refused"), failed("first")), true,
    "nor does a run that started before the refusal");
  assert.equal(heldAfter(...refusedRun(0, "refused"), at(1, { step: "run.start", run_id: "later" }), failed("later")), false,
    "a later run that ended does");
  const marker = (runId: string) => at(1, { step: "dispatch.harness_commit_retry", original_run_id: runId, original_verdict: "no_pr",
    original_refusal: "harness_commit_refused", harness_commit_refused: true });
  const twice = [...refusedRun(0, "refused"), marker("refused"), ...refusedRun(2, "retry"), marker("retry")];
  assert.equal(latestIndependentFailureBlock(twice, TASK_ID, undefined, hoursOn(3)), true, "the one retry is spent");
});

test("W1-T17841: a refusal whose block row was never written is released like one that has it", () => {
  const merge = at(5, { step: "verdict.merged", task_id: "W1-T-OTHER", run_id: "other", pr_url: "https://example.test/pull/1" });
  const revised = (rows: Record<string, unknown>[], hours: number) =>
    latestIndependentFailureBlock([...rows, merge], TASK_ID, undefined, hoursOn(hours), undefined, "revision-2");
  const [start, verdict, block] = refusedRun(0, "refused");
  const seen = { ...verdict, pre_dispatch_contract_revision: "revision-1" };
  for (const rows of [[start!, seen, block!], [start!, seen]]) {
    assert.equal(revised(rows, 0.1), true, "the block holds until its back-off has passed");
    assert.equal(revised(rows, 24), false, "then the changed contract releases it");
  }
});
