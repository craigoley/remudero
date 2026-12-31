import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RUN_CHILD_SCHEMA } from "#src/lib/run-child-contract.js";
import { withRunChildReservation } from "#src/lib/run-child-reservation.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  buildFixDispatchEnvelope, createSweepFixAdmissionController,
  productionFixAdmissionResidents, runFixDispatchChild, type OpenPrView,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const pr = {
  prNumber: 19806, prUrl: "https://github.com/acme/widget/pull/19806", headSha: "a".repeat(40),
  reviewState: "failure", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  lastActivityAt: new Date().toISOString(),
} satisfies OpenPrView;

function runChild(t: TestContext, headroomMib: number, chargeReleased: boolean, calm = false) {
  const { dir: root } = ownedFixtureDir(t, "fix-child-growth");
  const admissionDir = join(root, "state", "fix-admission");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const spec = {
    schema: RUN_CHILD_SCHEMA, taskId: "W1-T19806", runId: "work-fix-dispatch-W1-T19806",
    instance: "test", engine: { sourceHash: "test", sha: "test" }, planSnapshotPath: "unused",
    reservationId: "this-child", options: {},
  };
  const files = new Map<string, string>();
  const readEstimate = (workerClass: "fix" | "review") =>
    ({ estimateMib: workerClass === "fix" ? 1790 : 1419, samples: 50 });
  const readTypical = (workerClass: "fix" | "review") =>
    ({ estimateMib: workerClass === "fix" ? 399 : 482, samples: 50 });
  const readSurvival = (_workerClass: "fix" | "review", ageMs: number) =>
    ({ factor: ageMs < 60_000 ? 0.9 : 0.1, samples: 50 });
  const entry = (id: string, workerClass: "fix" | "review", pid: number, rssMib: number, swapMib: number, ageMs: number): ReadingEntry => {
    const path = join(root, `${id}.json`);
    files.set(path, JSON.stringify({ roots: [{ pid, start: "proc:12" }], tree: [] }));
    files.set(`/proc/${pid}/stat`, `${pid} (node) S 1 ${Array(17).fill("0").join(" ")} 12 0`);
    files.set(`/proc/${pid}/status`, `VmRSS:\t${rssMib * 1024} kB\nVmSwap:\t${swapMib * 1024} kB\n`);
    return { id, path, owner: "test", workerClass, status: "owned", ageMs, estimateMib: readEstimate(workerClass).estimateMib,
      estimateSource: { kind: "measured", samples: 50 }, sinceVerifiedMs: 0, walkComplete: true };
  };
  // Both dispatches run in-process in the test. The lock writer uses this process's PID,
  // and the second dispatch reads the reservation data from a different PID's perspective.
  const childPid = 5_000_001;
  const entries = [
    entry(spec.reservationId, "fix", childPid, 150, 0, 15_000),
    entry("sibling-fix", "fix", process.pid, 140, 40, 30_000),
    entry("grown-review", "review", 5_000_003, 500, 0, 300_000),
  ];
  const reading: HostMemoryReading = {
    state: "present", scope: "local", dir: root, entries, reservedMib: entries.reduce((sum, entry) => sum + entry.estimateMib, 0),
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: entries.length, unreadable: 0 },
  };
  const sibling = { ...pr, prNumber: 19807, prUrl: "https://github.com/acme/widget/pull/19807", headSha: "b".repeat(40) };
  const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria: [] }, { fixKey: pr.headSha, decidedAtMs: 1 });
  const log = (step: string, fields?: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: spec.runId, task_id: spec.taskId, step, ...fields });
  const dispatched: string[] = [];
  const recheck = {
    readLivePr: async (url: string) => ({ state: "OPEN", headSha: url === sibling.prUrl ? sibling.headSha : pr.headSha }),
    readTask: () => ({ found: false as const }),
    hold: () => undefined,
  };
  const dispatchChild = () => withRunChildReservation(spec, () => runFixDispatchChild({ envelope }, {
    ...recheck,
    claimFixAdmission: (view) => createSweepFixAdmissionController({
      surface: "full", queueDepth: 1, hostWorkerBudget: 8, activeWorkers: 2, reviewReservations: 0, log,
      readPressure: () => ({ availableMib: 3072 + headroomMib, floorMib: 3072 }),
      readEstimate, readTypical, readSurvival,
      readResidents: () => productionFixAdmissionResidents(root, () => reading, (path) => {
        const value = files.get(path);
        assert.ok(value, `unexpected residency read ${path}`);
        return value;
      }, readTypical, readSurvival, () => calm, undefined, childPid),
    }).claim(view),
    dispatcher: () => ({ dispatchFix: async (view) => { dispatched.push(view.headSha); } }),
    log,
  }));
  const siblingEnvelope = buildFixDispatchEnvelope(sibling, { unmetCriteria: [] },
    { fixKey: sibling.headSha, decidedAtMs: 1, fixAdmissionLockDir: admissionDir });
  const run = runFixDispatchChild({ envelope: siblingEnvelope }, {
    ...recheck,
    log: () => {},
    claimFixAdmission: () => ({ admitted: true }),
    dispatcher: () => ({
      dispatchFix: async (_view, _evidence, onPhase) => {
        if (chargeReleased) onPhase?.("ci-wait");
        await dispatchChild();
      },
    }),
  });
  return { run, dispatched, rows: () => readLedgerLines(ledgerPath) };
}

test("W1-T19806: sweep.fix.child_refused no longer recurs", async (t) => {
  const child = runChild(t, 1800, true);
  await child.run;
  assert.deepEqual(child.dispatched, [pr.headSha]);
  const rows = child.rows();
  const admission = rows.find((row) => row.step === "sweep.fix_capacity" && row.admission_rung === "fits-measured-growth");
  assert.ok(admission);
  assert.equal(admission.live_child_growth_mib, 40 + (1419 - 500) * 0.1);
  assert.equal(rows.some((row) => row.step === "sweep.fix.child_refused"), false);
});

test("W1-T19806: the symptom is still recorded when its failure occurs", async (t) => {
  // At 1760 MiB the released sibling's swap prevents a measured fit, even if PSI would allow the typical fallback.
  for (const [headroom, released, calm] of [[1800, false, false], [1760, true, false], [1760, true, true]] as const) {
    const child = runChild(t, headroom, released, calm);
    await assert.rejects(child.run, (error: Error) => {
      assert.match(error.message, /^fix dispatch refused: worker admission refused \(live host capacity exhausted/);
      const refusals = child.rows().filter((row) => row.step === "sweep.fix.child_refused");
      assert.equal(refusals.length, 1);
      assert.equal(refusals[0]?.pr_number, pr.prNumber);
      assert.equal(refusals[0]?.head_sha, pr.headSha);
      assert.equal(refusals[0]?.reason, error.message.slice("fix dispatch refused: ".length));
      return true;
    });
    assert.deepEqual(child.dispatched, []);
  }
  const fitsAfterRelease = runChild(t, 1800, true);
  await fitsAfterRelease.run;
  assert.deepEqual(fitsAfterRelease.dispatched, [pr.headSha]);
});
