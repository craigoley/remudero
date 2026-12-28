/** W1-T19471: on 2026-12-27 at 20:00Z core refused a repair of 1,790 MiB with 7,862 MiB free over its floor. It kept every running
 *  repair and review its class's whole near-worst peak, though most of them were older than nearly every peak ever measured. */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import type { Survival } from "#src/lib/host-memory-learning.js";
import {
  createSweepFixAdmissionController, productionFixAdmissionReaders, productionFixAdmissionResidents, type OpenPrView,
} from "#src/lib/sweep.js";

const FLOOR = 2_379;
const FREE = 7_862;
const FIX = 1_790;
const REVIEW = 1_419;
const TYPICAL = { fix: 399, review: 482 };
const YOUNG_MS = 10_000;
const pr = { prNumber: 24852 } as OpenPrView;
type Row = Record<string, unknown>;
type Tree = { workerClass: "fix" | "review"; mib?: number; ageMs: number };

/** Half the class peaks after a minute and nothing does after twenty. */
const survival = (_workerClass: "fix" | "review", ageMs: number): Survival =>
  ({ factor: ageMs < 60_000 ? 0.9 : ageMs < 1_200_000 ? 0.02 : 0, samples: 50 });
const typicalOf = (workerClass: "fix" | "review") => ({ estimateMib: TYPICAL[workerClass], samples: 50 });

/** The admission controller over real entry and /proc text, each tree's as the fleet host writes it. */
function controller(trees: Tree[], rows: Row[] = [], over: { freeMib?: number; survival?: typeof survival | null } = {}) {
  const files = new Map<string, string>();
  const entries = trees.map(({ workerClass, mib, ageMs }, i): ReadingEntry => {
    const pid = 5_000_000 + i;
    files.set(`/store/${pid}.json`, mib === undefined ? "{not json" : JSON.stringify({ roots: [{ pid, start: `proc:${pid}0` }], tree: [] }));
    files.set(`/proc/${pid}/stat`, `${pid} (node) S 1 ${Array(17).fill("0").join(" ")} ${pid}0 0`);
    files.set(`/proc/${pid}/status`, `VmRSS:\t${(mib ?? 0) * 1024} kB\nVmSwap:\t0 kB\n`);
    return { id: `t${pid}`, owner: "core@c1", workerClass, estimateMib: workerClass === "fix" ? FIX : REVIEW, estimateSource: { kind: "measured", samples: 50 },
      status: "owned", ageMs, sinceVerifiedMs: 1, walkComplete: true, path: `/store/${pid}.json` };
  });
  const reading: HostMemoryReading = { state: "present", scope: "local", dir: "/store", entries, reservedMib: 0,
    counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: entries.length, unreadable: 0 } };
  const read = (path: string): string => {
    const text = files.get(path);
    if (text === undefined) throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
    return text;
  };
  return createSweepFixAdmissionController({
    surface: "light", queueDepth: 1, hostWorkerBudget: 8, activeWorkers: 10, readActiveWorkers: () => 10, reviewReservations: 0,
    readPressure: () => ({ availableMib: FLOOR + (over.freeMib ?? FREE), floorMib: FLOOR }),
    readEstimate: (workerClass) => ({ estimateMib: workerClass === "fix" ? FIX : REVIEW, samples: 50 }),
    readTypical: typicalOf,
    ...(over.survival === null ? {} : { readSurvival: over.survival ?? survival }),
    readResidents: () => productionFixAdmissionResidents("/no-such-root", () => reading, read, typicalOf, survival, () => false),
    log: (step, extra) => rows.push({ step, ...extra }),
  });
}

const GROWN: Tree[] = [
  ...Array.from({ length: 4 }, (): Tree => ({ workerClass: "review", mib: 500, ageMs: 300_000 })),
  ...Array.from({ length: 3 }, (): Tree => ({ workerClass: "fix", mib: 450, ageMs: 600_000 })),
];
/** One grown repair and twelve reviews that have just started. */
const NEW_REVIEWS: Tree[] = [GROWN.at(-1)!, ...Array.from({ length: 12 }, (): Tree => ({ workerClass: "review", mib: 20, ageMs: YOUNG_MS }))];

test("W1-T19471 criterion 1: a repair is admitted beside workers whose measured growth is behind them", () => {
  const rows: Row[] = [];
  assert.equal(controller(GROWN, rows).claim(pr).admitted, true);
  const read = rows[0]!;
  assert.equal(read.live_child_charge_mib, 4 * (REVIEW - 500) + 3 * (FIX - 450), "the whole estimates leave no room");
  assert.equal(read.admission_rung, "fits-measured-growth");
  assert.equal(read.live_child_growth_mib, (FIX - 450) * 0.02, "none grows typically any more, and one may still spike");
  assert.equal(controller(NEW_REVIEWS).claim(pr).admitted, true, "what twelve new reviews typically grow into still leaves room");
  assert.equal(typeof productionFixAdmissionReaders({ ledgerPath: "/x/state/ledger.ndjson" }, true).readSurvival, "function", "production reads the measured growth");
});

test("W1-T19471 criterion 2: invariant:starts-never-pile-up — one repair at a time, and none while a start has yet to grow", () => {
  const c = controller(GROWN);
  assert.ok([c.claim(pr), c.claim(pr)].filter((claim) => claim.admitted).length <= 1, "never two in one pass");
  assert.equal(controller([...GROWN, { workerClass: "fix", mib: 100, ageMs: YOUNG_MS }]).claim(pr).admitted, false, "a repair that has just started");
  assert.equal(controller(NEW_REVIEWS, [], { freeMib: 7_500 }).claim(pr).admitted, false, "twelve new reviews typically grow into this");
});

test("W1-T19471 criterion 3: invariant:no-measurement-keeps-the-whole-estimate — unread or unmeasured growth, or too little free memory, still refuses", () => {
  const refused = (trees: Tree[], over: Parameters<typeof controller>[2] = {}): void => {
    const rows: Row[] = [];
    assert.equal(controller(trees, rows, over).claim(pr).admitted, false);
    assert.equal(rows.some((row) => "live_child_growth_mib" in row), false);
  };
  refused([...GROWN, { workerClass: "review", ageMs: 300_000 }]);
  refused(GROWN, { survival: () => ({ unmeasured: "no time-to-peak samples" }) });
  refused(GROWN, { survival: null });
  refused(GROWN, { freeMib: FIX });
});
