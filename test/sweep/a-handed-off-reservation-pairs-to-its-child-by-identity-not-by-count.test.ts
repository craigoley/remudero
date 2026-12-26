// W1-T15702 — the sweep's fix admission pairs a handed-off reservation to its child by identity, not by count.
//
// W1-T15115 paired a hand-off with the first live fix entry it had not seen before, so another controller's child that
// appeared after the hand-off took the charge. The child is known before its spawn: it adopts the PR's admission lock
// under the sweep's run_id, and its run contract (runs/<runId>/spec.json) names that holder and the child's own
// memory reservation. These fixtures write real run contracts under a fixture state root.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { HostMemoryReading, ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { RUN_CHILD_SCHEMA, RUN_CHILD_SPEC_FILE, writeSpec, type RunChildSpec } from "#src/lib/run-child-contract.js";
import {
  DEFAULT_SWEEP_POLICY, buildFixDispatchEnvelope, createSweepFixAdmissionController, installDetachedWorkHost,
  productionFixAdmissionResidents, resetChildWork, runSweep,
  type FixAdmissionResidents, type FixDispatchEnvelope, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FLOOR = 3_072;
const FIX_MIB = 2_076;
const REVIEW_MIB = 1_827;
const TYPICAL_MIB = 828;
/** Room for exactly one fix, with one already-running child's unrealized growth left over. */
const ONE_FIX = FIX_MIB + 50;

type Row = Record<string, unknown>;
type Tree = { id: string; pid: number; mib: number };

function redPr(prNumber = 15702): OpenPrView {
  return { prNumber, prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, taskId: "W1-T15702", headSha: "46d78d6d",
    headRefName: "run-W1-T15702-1798289847236", checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, lastActivityAt: new Date().toISOString(), redRequiredChecks: ["coverage-shard (1/12)"],
    ciFailures: [{ name: "coverage-shard (1/12)", logTail: "Error: a line no test executes" }] } as OpenPrView;
}

/** A state root and the live fix entries of its container, read through the production residency reader. */
function fixture(t: TestContext, name: string) {
  const { dir: root } = ownedFixtureDir(t, `w1-t15702-${name}`);
  mkdirSync(join(root, "state"), { recursive: true });
  const live: Tree[] = [];
  const reading = (): HostMemoryReading => {
    const entries: ReadingEntry[] = live.map(({ id }) => ({
      id, owner: "core@c1", workerClass: "fix", estimateMib: FIX_MIB, estimateSource: { kind: "measured", samples: 50 },
      status: "owned", ageMs: 60_000, sinceVerifiedMs: 1, walkComplete: true, path: `/store/${id}.json`,
    }));
    return { state: "present", scope: "local", dir: "/store", entries, reservedMib: 0,
      counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: entries.length, unreadable: 0 } };
  };
  const read = (path: string): string => {
    for (const tree of live) {
      if (path === `/store/${tree.id}.json`) return JSON.stringify({ roots: [{ pid: tree.pid, start: `proc:${tree.pid}0` }], tree: [] });
      if (path === `/proc/${tree.pid}/stat`) return `${tree.pid} (node) S 1 ${Array(17).fill("0").join(" ")} ${tree.pid}0 0`;
      if (path === `/proc/${tree.pid}/status`) return `VmRSS:\t${tree.mib * 1024} kB\nVmSwap:\t0 kB\n`;
    }
    throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" });
  };
  const residents = (): FixAdmissionResidents => productionFixAdmissionResidents(root, () => reading(), read,
    () => ({ estimateMib: TYPICAL_MIB, samples: 50 }), () => ({ factor: 0.2, samples: 50 }), () => false);
  /** A fix child's entry appears, at 100 MiB. */
  const appear = (id: string) => void live.push({ id, pid: 5_000_000 + live.length, mib: 100 });
  const gone = (id: string) => void live.splice(live.findIndex((tree) => tree.id === id), 1);
  return { root, live, residents, appear, gone };
}

/** The run contract the host writes for a fix child, its envelope built by the sweep's own builder. */
function contract(root: string, childRunId: string, reservationId: string, envelope: FixDispatchEnvelope | string): string {
  const dir = join(root, "state", "runs", childRunId);
  mkdirSync(dir, { recursive: true });
  const carried = typeof envelope !== "string" ? envelope : buildFixDispatchEnvelope(redPr(), { unmetCriteria: [] } as never, {
    fixKey: "fix:15702", decidedAtMs: 1,
    fixAdmissionOwner: { run_id: envelope, pid: 7, host: "sweep-host", startedAt: "2026-12-26T00:00:00.000Z" },
  });
  writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T15702", runId: childRunId, instance: "test",
    engine: { sourceHash: "test", sha: "test" }, planSnapshotPath: "unused", reservationId, options: {},
    work: { kind: "fix-dispatch", inputs: { envelope: carried } } } as RunChildSpec);
  return dir;
}

function controller(residents: () => FixAdmissionResidents, rows: Row[], headroomMib = ONE_FIX, share?: number) {
  return createSweepFixAdmissionController({
    surface: "light", queueDepth: 3, hostWorkerBudget: 8, activeWorkers: 5, reviewReservations: 0,
    readActiveWorkers: () => 5, readReviewReservations: () => 0,
    readPressure: () => ({ availableMib: FLOOR + headroomMib, floorMib: FLOOR }),
    readEstimate: (workerClass) => ({ estimateMib: workerClass === "fix" ? FIX_MIB : REVIEW_MIB, samples: 50 }),
    readTypical: () => ({ estimateMib: TYPICAL_MIB, samples: 50 }),
    readResidents: residents,
    ...(share === undefined ? {} : { fixShare: share, flowScope: `w1-t15702-share-${share}` }),
    log: (step, extra) => void rows.push({ step, ...extra }),
  });
}

/** One fix admitted and handed to the host under `ownerRunId`. */
function handedOff(c: ReturnType<typeof controller>, ownerRunId?: string) {
  const grant = c.claim(redPr());
  assert.ok(grant.admitted, "one fits");
  grant.handOff?.(ownerRunId);
  return grant;
}

/** What the next claim reads: it is refused, and its row names what is still charged whole. */
function refusedRow(c: ReturnType<typeof controller>, rows: Row[], why: string): Row {
  assert.equal(c.claim(redPr()).admitted, false, why);
  return rows.at(-1)!;
}

test("a foreign fix entry that appears after a hand-off is never paired with the handed-off reservation", (t) => {
  const box = fixture(t, "foreign");
  const rows: Row[] = [];
  const c = controller(box.residents, rows);
  handedOff(c, "owner-a");

  // Another controller's child: its contract names its own holder, not this one.
  contract(box.root, "work-fix-dispatch-foreign", "foreign", "owner-elsewhere");
  box.appear("foreign");
  for (const reading of ["first", "second"]) {
    const row = refusedRow(c, rows, reading);
    assert.equal(row.pending_reservations, 1, `${reading} reading: the hand-off still waits for its own child`);
    assert.equal(row.fix_charge_mib, FIX_MIB, reading);
    assert.equal(row.live_child_charge_mib, FIX_MIB - 100, "the foreign child is charged for itself");
  }

  // The reservation is opened before the contract is written, so the child's entry can be seen first.
  box.appear("child-a");
  assert.equal(refusedRow(c, rows, "entry seen, no contract yet").pending_reservations, 1);
  contract(box.root, "work-fix-dispatch-a", "child-a", "owner-a");
  const identified = refusedRow(c, rows, "identified");
  assert.equal(identified.pending_reservations, 0);
  assert.equal(identified.fix_charge_mib, 0);

  // The flow share: a foreign child takes its own slot beside the handed-off one, it does not stand in for it.
  const shared = fixture(t, "foreign-share");
  const shareRows: Row[] = [];
  const s = controller(shared.residents, shareRows, 8 * FIX_MIB, 2);
  handedOff(s, "owner-share");
  shared.appear("foreign");
  const full = s.claim(redPr());
  assert.equal(full.admitted, false, "the hand-off and the foreign child fill a two-slot share");
  assert.match(full.admitted ? "" : full.reason, /flow allocation fix share 2 exhausted/);
});

test("a handed-off reservation pairs with its own child's entry by identity", async (t) => {
  const box = fixture(t, "identity");
  const rows: Row[] = [];
  const c = controller(box.residents, rows, 2 * FIX_MIB + 50);
  const a = handedOff(c, "owner-a");
  const b = handedOff(c, "owner-b");
  contract(box.root, "work-fix-dispatch-a", "child-a", "owner-a");
  contract(box.root, "work-fix-dispatch-b", "child-b", "owner-b");

  // A foreign child and B's child are visible. B, handed off last, is the one carried.
  box.appear("foreign");
  box.appear("child-b");
  assert.equal(refusedRow(c, rows, "A still spawning").pending_reservations, 1);
  const before = rows.length;
  b.release?.();
  assert.equal(rows.length, before, "B was carried by its own entry, so its settlement gives nothing back");
  a.release?.();
  assert.equal(rows.length, before + 1, "A was charged whole, so its settlement gives the charge back");

  // Through the sweep: the holder's run_id it hands off under is the one the child's envelope names.
  const sweep = fixture(t, "through-the-sweep");
  const sweepRows: Row[] = [];
  const capacity: Row[] = [];
  const admission = controller(sweep.residents, capacity);
  let end!: () => void;
  const settled = new Promise<void>((resolve) => { end = resolve; });
  let spawned!: () => void;
  const launched = new Promise<void>((resolve) => { spawned = resolve; });
  t.after(() => { installDetachedWorkHost(undefined); resetChildWork(); });
  installDetachedWorkHost({
    hosts: new Set(["review", "fix-dispatch"]), mode: () => "on", spawnReview: async () => undefined,
    spawnFix: async ({ envelope }) => {
      contract(sweep.root, "work-fix-dispatch-own", "own-child", envelope);
      sweep.appear("foreign");
      sweep.appear("own-child");
      spawned();
      return { runId: "work-fix-dispatch-own", settled };
    },
  });
  await runSweep([redPr()], {
    ledgerPath: join(sweep.root, "state", "ledger.ndjson"), runId: "SWEEP-W1T15702", now: () => Date.now(), detachFixWait: true,
    fixAdmissionLockDir: join(sweep.root, "state", "fix-admission"),
    readLedger: () => sweepRows, appendLine: (_path, row) => { sweepRows.push({ ...row }); },
    log: (step, extra) => { sweepRows.push({ step, ...(extra ?? {}) }); },
    claimFixAdmission: (view) => admission.claim(view),
    dispatchFix: () => assert.fail("the host takes the round"),
    arm: () => assert.fail("a red PR must not arm"), close: () => assert.fail("no close is due"),
    escalate: () => assert.fail("nothing is escalated"),
  } as SweepDeps, DEFAULT_SWEEP_POLICY);
  await launched;
  assert.equal(admission.claim(redPr()).admitted, false);
  assert.equal(capacity.at(-1)!.pending_reservations, 0, "its own child's entry carries the charge");

  // With its own entry gone and the foreign one still live, the reservation is charged whole again.
  sweep.gone("own-child");
  const lost = refusedRow(admission, capacity, "own entry gone");
  assert.equal(lost.pending_reservations, 1);
  assert.equal(lost.fix_charge_mib, FIX_MIB);
  end();
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(capacity.at(-1)!.pending_reservations, 0, "the settlement gives the charge back");
});

test("a handed-off reservation whose child has no identifiable entry stays charged whole", (t) => {
  const file = (path: string, text: string) => void writeFileSync(path, text);
  const runs = (root: string) => join(root, "state", "runs");
  const cases: Array<[string, string | undefined, (root: string) => void]> = [
    ["no run_id at the hand-off", undefined, (root) => void contract(root, "work-fix-dispatch-a", "foreign", "owner-a")],
    ["no run directory", "owner-a", () => {}],
    ["no contract names the holder", "owner-a", (root) => void contract(root, "work-fix-dispatch-b", "foreign", "owner-b")],
    ["the named entry is not live", "owner-a", (root) => void contract(root, "work-fix-dispatch-a", "child-a", "owner-a")],
    ["a contract with no reservation", "owner-a", (root) => void contract(root, "work-fix-dispatch-a", "", "owner-a")],
    ["a torn contract", "owner-a", (root) => {
      mkdirSync(join(runs(root), "work-fix-dispatch-torn"), { recursive: true });
      file(join(runs(root), "work-fix-dispatch-torn", RUN_CHILD_SPEC_FILE), "{not json");
    }],
    ["a contract the spec reader refuses", "owner-a", (root) => {
      const dir = contract(root, "work-fix-dispatch-a", "foreign", "owner-a");
      file(join(dir, RUN_CHILD_SPEC_FILE), JSON.stringify({ work: { inputs: { envelope: buildFixDispatchEnvelope(redPr(),
        { unmetCriteria: [] } as never, { fixKey: "k", decidedAtMs: 1, fixAdmissionOwner: { run_id: "owner-a", pid: 7 } as never }) } } }));
    }],
    ["a plain file among the run directories", "owner-a", (root) => {
      mkdirSync(runs(root), { recursive: true });
      file(join(runs(root), "child.tail"), "output");
    }],
    ["an unlistable run directory", "owner-a", (root) => file(runs(root), "not a directory")],
  ];
  for (const [name, ownerRunId, write] of cases) {
    const box = fixture(t, name.replace(/[^a-z]+/g, "-"));
    const rows: Row[] = [];
    const c = controller(box.residents, rows);
    handedOff(c, ownerRunId);
    write(box.root);
    box.appear("foreign");
    for (const reading of ["first", "second"]) {
      const row = refusedRow(c, rows, name);
      assert.equal(row.pending_reservations, 1, `${name}, ${reading} reading`);
      assert.equal(row.fix_charge_mib, FIX_MIB, `${name}, ${reading} reading`);
    }
  }
});

test("a handed-off reservation whose identified child settles releases its whole charge at settlement", (t) => {
  // The child ends before its entry is ever seen, while a foreign child is live: nothing carried the charge.
  const unseen = fixture(t, "settles-unseen");
  const rows: Row[] = [];
  const c = controller(unseen.residents, rows);
  const grant = handedOff(c, "owner-a");
  contract(unseen.root, "work-fix-dispatch-a", "child-a", "owner-a");
  unseen.appear("foreign");
  assert.equal(refusedRow(c, rows, "identified, not visible").pending_reservations, 1);
  const before = rows.length;
  grant.release?.();
  assert.equal(rows.length, before + 1, "the settlement itself reads again");
  assert.equal(rows.at(-1)!.pending_reservations, 0);
  assert.equal(rows.at(-1)!.fix_charge_mib, 0);

  // The child is seen, then ends: the host releases its entry, then settles it.
  const seen = fixture(t, "settles-seen");
  const seenRows: Row[] = [];
  const d = controller(seen.residents, seenRows);
  const carried = handedOff(d, "owner-a");
  contract(seen.root, "work-fix-dispatch-a", "child-a", "owner-a");
  seen.appear("child-a");
  assert.equal(refusedRow(d, seenRows, "carried").pending_reservations, 0);
  seen.gone("child-a");
  carried.release?.();
  assert.equal(d.claim(redPr()).admitted, true, "nothing of the settled child is charged");
  assert.equal(seenRows.at(-1)!.pending_reservations, 1, "only the new claim");
  assert.equal(seenRows.at(-1)!.fix_charge_mib, FIX_MIB);
});
