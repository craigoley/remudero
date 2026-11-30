import assert from "node:assert/strict";
import { test } from "node:test";
import { RUN_CHILD_SCHEMA } from "#src/lib/run-child-contract.js";
import { withRunChildReservation } from "#src/lib/run-child-reservation.js";
import type { HostMemoryReading } from "#src/lib/host-memory-ledger.js";
import { createSweepFixAdmissionController, productionFixAdmissionResidents, type OpenPrView } from "#src/lib/sweep.js";

test("test/fix-lane/a-live-fix-child-stays-charged-to-the-host-memory-budget.test.ts: live RSS and swap exhaust the reserve", () => {
  const estimateMib = 1_000;
  const floorMib = 1_000;
  const pid = 87_302;
  const start = "proc:873020";
  const path = "/fixture/fix.json";
  let rssMib = 200, swapMib = 0;
  const reading: HostMemoryReading = {
    state: "present", scope: "local", dir: "/fixture", reservedMib: estimateMib,
    counts: { live: 1, uncertain: 0, incompleteWalk: 0, localScope: 1, unreadable: 0 },
    entries: [{ id: "live-fix", path, owner: "fixture@host", workerClass: "fix", estimateMib,
      estimateSource: { kind: "measured", samples: 10 }, status: "owned", ageMs: 5_000, sinceVerifiedMs: 1, walkComplete: true }],
  };
  const readFile = (file: string): string => {
    if (file === path) return JSON.stringify({ roots: [{ pid, start }], tree: [] });
    if (file === `/proc/${pid}/stat`) return `${pid} (node) S 1 ${Array(17).fill("0").join(" ")} 873020 0`;
    if (file === `/proc/${pid}/status`) return `VmRSS: ${rssMib * 1024} kB\nVmSwap: ${swapMib * 1024} kB\n`;
    throw new Error(`unexpected read: ${file}`);
  };
  const estimate = () => ({ estimateMib, samples: 10 });
  const readResidents = (selfPid = 1) => productionFixAdmissionResidents("/fixture", () => reading, readFile,
    estimate, () => ({ factor: 0, samples: 10 }), () => false, () => new Set(), selfPid);
  const controller = createSweepFixAdmissionController({
    surface: "full", queueDepth: 2, hostWorkerBudget: 8, activeWorkers: 1, reviewReservations: 0,
    // The kernel's available RAM has already fallen by the live child's RSS.
    readPressure: () => ({ availableMib: floorMib + 2_300 - rssMib, floorMib }),
    readEstimate: estimate, readTypical: estimate, readResidents,
  });
  const next = { prNumber: 2 } as OpenPrView;
  const hasRoom = controller.claim(next);
  assert.equal(hasRoom.admitted, true);
  if (hasRoom.admitted) hasRoom.release?.();

  rssMib = 800;
  swapMib = 700;
  assert.deepEqual(readResidents()?.fix, [1_500]);
  assert.equal(controller.claim(next).admitted, false);
  assert.equal(controller.snapshot().charge?.liveChildChargeMib, 700, "the live swap must fit in addition to RAM already in use");

  withRunChildReservation({ schema: RUN_CHILD_SCHEMA, taskId: "W1-T15286", runId: "work-live-fix",
    instance: "fixture", engine: { sourceHash: "fixture", sha: "fixture" }, planSnapshotPath: "unused",
    reservationId: "live-fix", options: {} }, () => {
    assert.deepEqual(readResidents(pid)?.ownFix, { residentMib: 1_500, rssMib: 800 });
    const own = createSweepFixAdmissionController({
      surface: "full", queueDepth: 1, hostWorkerBudget: 8, activeWorkers: 1, reviewReservations: 0,
      readPressure: () => ({ availableMib: floorMib + 400, floorMib }),
      readEstimate: estimate, readTypical: estimate, readResidents: () => readResidents(pid),
    });
    assert.equal(own.claim(next).admitted, false, "a child cannot count its own swapped pages as resident RAM");
    swapMib = 0;
    const fits = own.claim(next);
    assert.equal(fits.admitted, true, "the child receives credit for RSS the kernel already counted");
    if (fits.admitted) fits.release?.();
  });

  swapMib = 0;
  const afterSwapClears = controller.claim(next);
  assert.equal(afterSwapClears.admitted, true);
  if (afterSwapClears.admitted) afterSwapClears.release?.();
});
