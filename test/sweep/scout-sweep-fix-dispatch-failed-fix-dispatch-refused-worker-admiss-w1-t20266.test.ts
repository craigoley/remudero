import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { checkSharedPause, requestPause, resumeFleet } from "#src/lib/fleet-control.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  adoptChildWork, buildFixDispatchEnvelope, fixDispatchHoldAtHead, runFixDispatchChild, runSweep, type OpenPrView,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const RECYCLE_REASON = "container recycle (deploy/recycle-container.sh)";
const FAILED_STEP = "sweep.fix.dispatch_failed";

async function refuseDuringRecycle(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "fix-child-recycle");
  const ledgerPath = ledgerPathFor({ root: dir });
  const childRunId = `work-fix-${dir}`;
  const pr: OpenPrView = {
    prNumber: 20266, prUrl: "https://github.com/acme/widget/pull/20266", headSha: "a".repeat(40),
    reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date().toISOString(), redRequiredChecks: ["coverage-shard (1/12)"],
    ciFailures: [{ name: "coverage-shard (1/12)", logTail: "Error: a line no test executes" }],
  };
  const readPause = () => checkSharedPause(dir, { run: () => ({ status: 0, stdout: "" }), mintAnchor: () => "unused" });
  const log = (step: string, extra?: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: childRunId, task_id: "W1-T20266", step, ...extra });
  const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria: [] }, { fixKey: pr.headSha, decidedAtMs: Date.now() });
  let releases = 0;
  let childDispatches = 0;
  const settled = runFixDispatchChild({ envelope }, {
    log, hold: () => {
      const pause = readPause();
      return pause === undefined ? undefined : `PAUSE: ${pause}`;
    },
    readLivePr: async () => ({ state: "OPEN", headSha: pr.headSha }),
    readTask: () => ({ found: false }),
    claimFixAdmission: () => ({ admitted: true, release: () => { releases++; } }),
    dispatcher: () => ({ dispatchFix: async () => { childDispatches++; } }),
    ledgerHistoryReady: async () => { requestPause(dir, RECYCLE_REASON, undefined, { until: "indefinite" }); },
  });
  await adoptChildWork({
    runId: childRunId, taskId: "W1-T20266", settled,
    work: { kind: "fix-dispatch", prNumber: pr.prNumber, headSha: pr.headSha, fixKey: envelope.fixKey },
  }, log);
  return { dir, ledgerPath, pr, readPause, childDispatches, releases, childRunId };
}

test("W1-T20266: sweep.fix.dispatch_failed no longer recurs", async (t) => {
  const { dir, ledgerPath, pr, readPause } = await refuseDuringRecycle(t);
  const receipt = readLedgerLines(ledgerPath).find(row => row.step === FAILED_STEP);
  assert.ok(receipt);
  const now = Date.parse(String(receipt.ts));
  let dispatches = 0;
  const sweep = () => runSweep([pr], {
    arm: () => {}, close: () => {}, escalate: () => assert.fail("recycle PAUSE escalated"),
    dispatchFix: () => { dispatches++; },
    runId: "recycle-retry", ledgerPath, now: () => now, fixDispatchFleetHold: readPause,
    readLedger: () => readLedgerLines(ledgerPath),
  });

  await sweep();
  assert.equal(dispatches, 0);
  const held = readLedgerLines(ledgerPath).findLast(row => row.step === "sweep.disposed");
  assert.equal(held?.probe_result, "present", String(held?.reason));

  resumeFleet(dir);
  await sweep();
  assert.equal(dispatches, 1, "the same head dispatches on the first clear probe, before the generic backoff expires");
  assert.equal(readLedgerLines(ledgerPath).filter(row => row.step === FAILED_STEP).length, 1);
});

test("W1-T20266: the symptom is still recorded when its failure occurs", async (t) => {
  const child = await refuseDuringRecycle(t);
  const rows = readLedgerLines(child.ledgerPath);
  const failures = rows.filter(row => row.step === FAILED_STEP);
  assert.equal(child.childDispatches, 0);
  assert.equal(child.releases, 1);
  assert.equal(failures.length, 1);
  const receipt = failures[0]!;
  assert.equal(receipt.pr_number, child.pr.prNumber);
  assert.equal(receipt.head_sha, child.pr.headSha);
  assert.equal(receipt.child_run_id, child.childRunId);
  assert.equal(receipt.error, `fix dispatch refused: worker admission is held: PAUSE: ${child.readPause()}`);
  assert.equal(rows.find(row => row.step === "daemon.child_work_settled")?.outcome, "lost");
  const held = fixDispatchHoldAtHead(child.pr, rows, undefined, undefined, {
    nowMs: Date.parse(String(receipt.ts)), fleetHold: child.readPause,
  });
  assert.equal(held?.fields.cause, "fleet-held", "the retained receipt supplies the cause on the next pass");
});
