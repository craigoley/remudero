import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RUN_CHILD_SCHEMA } from "#src/lib/run-child-contract.js";
import { withRunChildReservation } from "#src/lib/run-child-reservation.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  adoptChildWork, buildFixDispatchEnvelope, createSweepFixAdmissionController,
  productionFixAdmissionResidents, runFixDispatchChild, type OpenPrView,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

async function dispatch(t: TestContext, headroomMib: number, swapMib = 0, sibling = false, crash = false) {
  const { dir } = ownedFixtureDir(t, "dispatch-remaining-growth");
  const ledgerPath = join(dir, "ledger.ndjson");
  const runId = `work-fix-dispatch-${dir}`;
  const pr: OpenPrView = {
    prNumber: 19889, prUrl: "https://github.com/acme/widget/pull/19889", headSha: "a".repeat(40),
    reviewState: "failure", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date().toISOString(), autoMergeArmed: false,
  };
  const spec = {
    schema: RUN_CHILD_SCHEMA, runId, taskId: "W1-T19889", instance: "test",
    engine: { sourceHash: "test", sha: "test" }, planSnapshotPath: "unused", reservationId: "own-child", options: {},
  };
  const files = new Map<string, string>();
  const entry = (id: string, pid: number, rssMib: number, swap: number): ReadingEntry => {
    const path = join(dir, `${id}.json`);
    files.set(path, JSON.stringify({ roots: [{ pid, start: "proc:12" }], tree: [] }));
    files.set(`/proc/${pid}/stat`, `${pid} (node) S 1 ${Array(17).fill("0").join(" ")} 12 0`);
    files.set(`/proc/${pid}/status`, `VmRSS:\t${rssMib * 1024} kB\nVmSwap:\t${swap * 1024} kB\n`);
    return { id, path, owner: "test", workerClass: "fix", status: "owned", ageMs: 300_000,
      estimateMib: 2501, estimateSource: { kind: "measured", samples: 50 }, sinceVerifiedMs: 0, walkComplete: true };
  };
  const entries = [entry(spec.reservationId, 5_000_001, 500, swapMib)];
  if (sibling) entries.push(entry("sibling", 5_000_002, 700, 0));
  const reading: HostMemoryReading = {
    state: "present", scope: "local", dir, entries, reservedMib: entries.length * 2501,
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: entries.length, unreadable: 0 },
  };
  const log = (step: string, extra?: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: runId, task_id: spec.taskId, step, ...extra });
  let dispatched = 0;
  let released = 0;
  const envelope = buildFixDispatchEnvelope(pr, { unmetCriteria: [] }, { fixKey: pr.headSha, decidedAtMs: Date.now() });
  const settled = withRunChildReservation(spec, () => runFixDispatchChild({ envelope }, {
    readLivePr: async () => ({ state: "OPEN", headSha: pr.headSha }),
    readTask: () => ({ found: false }), hold: () => undefined, log,
    claimFixAdmission: (view) => {
      const grant = createSweepFixAdmissionController({
        surface: "full", queueDepth: 1, hostWorkerBudget: 8, activeWorkers: entries.length, reviewReservations: 0, log,
        readPressure: () => ({ availableMib: 3072 + headroomMib, floorMib: 3072 }),
        readEstimate: () => ({ estimateMib: 2501, samples: 50 }),
        readTypical: () => ({ estimateMib: 628, samples: 50 }),
        readSurvival: () => ({ factor: 1, samples: 50 }),
        readResidents: () => productionFixAdmissionResidents(dir, () => reading, (path) => {
          const value = files.get(path);
          assert.ok(value, `unexpected residency read ${path}`);
          return value;
        }, () => ({ estimateMib: 628, samples: 50 }), undefined, () => true),
      }).claim(view);
      return grant.admitted ? { ...grant, release: () => { grant.release?.(); released++; } } : grant;
    },
    dispatcher: () => ({ dispatchFix: async () => {
      if (crash) throw new Error("worker setup failed");
      dispatched++;
    } }),
  }));
  await adoptChildWork({ runId, taskId: spec.taskId,
    work: { kind: "fix-dispatch", prNumber: pr.prNumber, headSha: pr.headSha, fixKey: envelope.fixKey }, settled }, log);
  return { rows: readLedgerLines(ledgerPath), dispatched, released, runId, pr };
}

test("W1-T19889: sweep.fix.dispatch_failed no longer recurs", async (t) => {
  // Beside a mature 700 MiB sibling, keep another 700 MiB for that sibling's growth and 128 MiB for this child.
  for (const [headroom, swap, sibling, rung] of [
    [828, 0, true, "typical-beside-live"], [829, 0, true, "typical-beside-live"],
    [628, 0, false, "typical"],
  ] as const) {
    const child = await dispatch(t, headroom, swap, sibling);
    assert.equal(child.dispatched, 1, JSON.stringify({ headroom, swap, sibling }));
    assert.equal(child.released, 1);
    assert.ok(child.rows.some(row => row.step === "sweep.fix_capacity" && row.admission_rung === rung));
    assert.equal(child.rows.filter(row => row.step === "sweep.fix.dispatch_failed").length, 0);
    assert.equal(child.rows.find(row => row.step === "daemon.child_work_settled")?.outcome, "terminal");
  }
});

test("W1-T19889: the symptom is still recorded when its failure occurs", async (t) => {
  for (const [headroom, swap, sibling, crash] of [
    [0, 0, false, false], [627, 0, false, false],
    [827, 0, true, false], [955, 256, true, false], [828, 0, true, true],
  ] as const) {
    const child = await dispatch(t, headroom, swap, sibling, crash);
    assert.equal(child.dispatched, 0, JSON.stringify({ headroom, swap, sibling, crash }));
    assert.equal(child.released, crash ? 1 : 0);
    const failures = child.rows.filter(row => row.step === "sweep.fix.dispatch_failed");
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.pr_number, child.pr.prNumber);
    assert.equal(failures[0]?.head_sha, child.pr.headSha);
    assert.equal(failures[0]?.child_run_id, child.runId);
    assert.match(String(failures[0]?.error), crash ? /^worker setup failed$/ : /^fix dispatch refused: worker admission refused/);
    assert.equal(child.rows.find(row => row.step === "daemon.child_work_settled")?.outcome, "lost");
  }
});
