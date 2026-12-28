import assert from "node:assert/strict";
import { test } from "node:test";
import {
  dispatchMainRunGaps, MAIN_RUN_GAP_STEP, mainRunGapHistoryFromLedger, readWorkflowPushTriggers, workflowsForPaths,
} from "#src/lib/main-run-gaps.js";
import { mainWorkflowStateRows, reconcileFleetState, type MainWorkflowStateReader } from "#src/lib/state-reconciler.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const gap = "missed-commit";
const repairHead = "head-at-dispatch";
const nextHead = "head-after-dispatch";
const changed = ["deploy/Dockerfile"];
const triggers = readWorkflowPushTriggers(REPO_ROOT);
const workflows = workflowsForPaths(triggers, changed);

function fixture(dispatchCreatesRun = false, dispatchError?: Error) {
  const ledger: Array<Record<string, unknown>> = [];
  const escalations: string[] = [];
  const dispatches: string[] = [];
  const counts = new Map<string, number | undefined>();
  let head = repairHead;
  const reader: MainWorkflowStateReader = {
    listMainCommits: async () => [
      ...(head === nextHead ? [{ sha: nextHead, parents: [repairHead] }] : []),
      { sha: repairHead, parents: [gap] }, { sha: gap, parents: [] },
    ],
    countRunsForSha: async (sha) => sha === gap ? 0 : 1,
    changedFiles: async (sha) => sha === gap ? changed : undefined,
    countWorkflowRuns: async (sha, workflow) => {
      if (sha === nextHead) return 1;
      if (sha === repairHead && counts.has(workflow)) return counts.get(workflow);
      return 0;
    },
    dispatch: (workflow) => {
      dispatches.push(workflow);
      if (dispatchCreatesRun) counts.set(workflow, 1);
      if (dispatchError) throw dispatchError;
    },
  };
  const rows = () => mainWorkflowStateRows(reader, triggers, ledger, 15);
  return {
    counts, dispatches, escalations, ledger, reader,
    advanceMain: () => { head = nextHead; },
    rows,
    pass: async () => reconcileFleetState(await rows(), ledger,
      (event) => ledger.push(event), (event) => escalations.push(event.reason)),
  };
}

test("W1-T10887: a repaired main-run gap is not escalated while its run covers the head or is in flight", async () => {
  for (const workflow of ["acr-build.yml", "ci.yml", "codeql.yml", "main-plan-guard.yml", "main-tripwire.yml"]) {
    assert.ok(workflows.includes(workflow), workflow);
  }
  for (const error of [undefined, new Error("dispatch acknowledgement lost")]) {
    const f = fixture(true, error);
    await f.pass();
    assert.deepEqual(f.dispatches, workflows);
    assert.ok(f.ledger.every((event) => event.step === (error ? "reconcile.repair_failed" : "reconcile.repaired")));
    f.advanceMain();
    // GitHub lists the run on the dispatch head as soon as it is queued, and continues listing it after completion.
    const rows = await f.rows();
    assert.equal(rows.length, workflows.length);
    for (const row of rows) {
      assert.equal(await row.inFlight?.(), true, row.target);
      assert.equal(await row.observe(), true, row.target);
    }
    await f.pass();
    await f.pass();
    assert.deepEqual(f.escalations, []);
    assert.equal(f.ledger.length, workflows.length);
    assert.deepEqual(f.dispatches, workflows);
  }
});

test("W1-T10887: a second pass over the same main-run gap dispatches no second repair", async () => {
  const f = fixture();
  const dispatched = await dispatchMainRunGaps({
    gaps: [gap], head: repairHead, history: mainRunGapHistoryFromLedger(f.ledger), triggers,
    changedFiles: f.reader.changedFiles, dispatch: f.reader.dispatch,
  });
  for (const row of dispatched) f.ledger.push({ ...row, step: MAIN_RUN_GAP_STEP });
  assert.deepEqual(f.dispatches, workflows);
  f.advanceMain();
  await f.pass();
  await f.pass();
  assert.deepEqual(f.dispatches, workflows);
});

test("W1-T10887: a main-run gap with no run after its repair escalates once and names the repaired head", async () => {
  const f = fixture();
  await f.pass();
  assert.deepEqual(f.dispatches, workflows);
  f.advanceMain();
  for (const workflow of workflows) f.counts.set(workflow, undefined);
  await f.pass();
  assert.deepEqual(f.escalations, [], "an unreadable count cannot establish a missing run");
  f.counts.clear();
  await f.pass();
  await f.pass();

  const reasons = workflows.map((workflow) => `no ${workflow} run found on repaired head ${repairHead}`);
  assert.deepEqual(f.escalations, reasons);
  assert.deepEqual(f.ledger.filter((event) => event.step === "reconcile.escalated").map((event) => [event.head, event.reason]),
    reasons.map((reason) => [nextHead, reason]));
  assert.deepEqual(f.dispatches, workflows);
});
