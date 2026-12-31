import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pauseDetail, requestPause, resumeFleet } from "#src/lib/fleet-control.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  drainDetachedSweepActions, installDetachedWorkHost, resetChildWork,
  runFixDispatchChild, runSweep, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const pr = {
  prNumber: 20265, prUrl: "https://github.com/acme/widget/pull/20265", headSha: "a".repeat(40),
  reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  lastActivityAt: new Date().toISOString(), redRequiredChecks: ["coverage-shard (1/12)"],
  ciFailures: [{ name: "coverage-shard (1/12)", logTail: "Error: a line no test executes" }],
} satisfies OpenPrView;

function hostedRound(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "fix-recycle-pause");
  const ledgerPath = ledgerPathFor({ root });
  const rows = () => readLedgerLines(ledgerPath);
  const pause = () => requestPause(root, "container recycle (deploy/recycle-container.sh)");
  const hold = () => {
    const detail = pauseDetail(root);
    return detail === undefined ? undefined : `PAUSE: ${detail}`;
  };
  const log = (runId: string) => (step: string, extra?: Record<string, unknown>) => {
    appendLedger(ledgerPath, { run_id: runId, task_id: "SWEEP", step, ...extra });
  };
  let pass = 0;
  const spawned: string[] = [];
  const dispatched: string[] = [];
  t.after(() => { installDetachedWorkHost(undefined); resetChildWork(); });

  async function run(pauseAt?: "before-launch" | "after-launch") {
    const runId = `SWEEP-W1-T20265-${++pass}`;
    installDetachedWorkHost({
      hosts: new Set(["fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
      spawnFix: async ({ envelope, beforeLaunch }) => {
        assert.equal(hold(), undefined, "the host's first admission check is clear");
        const childRunId = `${runId}-child`;
        if (pauseAt === "before-launch") pause();
        if (await beforeLaunch?.(true) !== undefined) {
          return { abandoned: true, reason: "admission-abandoned", runId: childRunId, waitedMs: 0 };
        }
        spawned.push(childRunId);
        if (pauseAt === "after-launch") pause();
        const settled = runFixDispatchChild({ envelope }, {
          hold, log: log(childRunId), readLivePr: async () => ({ state: "OPEN", headSha: pr.headSha }),
          readTask: () => ({ found: false }), claimFixAdmission: () => ({ admitted: true }),
          dispatcher: () => ({ dispatchFix: async (view) => { dispatched.push(view.headSha); } }),
        });
        void settled.catch((error: unknown) => {
          void error; // The sweep observes the original rejection when it adopts the child.
        });
        return { runId: childRunId, settled };
      },
    });
    const deps: SweepDeps = {
      runId, ledgerPath, detachFixWait: true, readLedger: rows, log: log(runId), workerAdmissionHold: hold,
      appendLine: (path, row) => { appendLedger(path, row); },
      dispatchFix: () => assert.fail("a hosted fix must not run in process"),
      arm: () => assert.fail("a red PR must not arm"), close: () => assert.fail("no close is due"),
      escalate: () => assert.fail("nothing is escalated"),
    };
    await runSweep([pr], deps);
    await drainDetachedSweepActions();
  }

  return { run, rows, hold, spawned, dispatched, resume: () => resumeFleet(root) };
}

test("W1-T20265: sweep.fix.child_refused no longer recurs", async (t) => {
  const round = hostedRound(t);
  await round.run("before-launch");
  assert.deepEqual(round.spawned, []);
  assert.deepEqual(round.dispatched, []);
  assert.equal(round.rows().some((row) => row.step === "sweep.fix.child_refused"), false);
  const withheld = round.rows().find((row) => row.step === "sweep.fix.dispatch_failed" && row.admission_run_id !== undefined);
  assert.equal(withheld?.reason, "admission-abandoned");
  assert.equal(withheld?.error, `worker admission is held: ${round.hold()}`);
  assert.equal(withheld?.head_sha, pr.headSha);

  round.resume();
  await round.run();
  assert.equal(round.spawned.length, 1);
  assert.deepEqual(round.dispatched, [pr.headSha]);
});

test("W1-T20265: the symptom is still recorded when its failure occurs", async (t) => {
  const round = hostedRound(t);
  await round.run("before-launch");
  round.resume();
  await round.run("after-launch");

  assert.equal(round.spawned.length, 1);
  assert.deepEqual(round.dispatched, []);
  const refusals = round.rows().filter((row) => row.step === "sweep.fix.child_refused");
  assert.deepEqual(refusals.map(({ run_id, pr_number, head_sha, reason }) => ({ run_id, pr_number, head_sha, reason })), [{
    run_id: round.spawned[0], pr_number: pr.prNumber, head_sha: pr.headSha, reason: `worker admission is held: ${round.hold()}`,
  }]);
  assert.ok(round.rows().some((row) => row.step === "sweep.fix.dispatch_failed" && row.child_run_id === round.spawned[0]));
});
