// W1-T17609 — a member that exits between the listing and its status read counts zero, and an incomplete listing
// stores the cause the listing gave.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixedClock, type Clock } from "#src/lib/clock.js";
import { DEFAULT_WALK_LIMITS, defaultListProcesses, type WalkLimits } from "#src/lib/host-memory-ledger.js";
import {
  classEstimate, createTreePeakSampler, readPeakSamples, recordPeak, resetLearnedEstimateCacheForTests,
  type PeakStoreOptions,
} from "#src/lib/host-memory-learning.js";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const ROOT = 10;
const CHILD = 11;
const LIVE_STATUS = "State:\tS (sleeping)\nVmHWM:\t409600 kB\nVmRSS:\t204800 kB\n";
const ZOMBIE_STATUS = "State:\tZ (zombie)\nThreads:\t1\n";
const DEAD_STATUS = "State:\tX (dead)\nThreads:\t1\n";

const failure = (code: string) => Object.assign(new Error(`${code}: fixture`), { code });

interface Fault {
  /** What the child's status read answers: text, or an error to throw. */
  childStatus?: string | Error;
  limits?: WalkLimits;
  clock?: Clock;
  /** Thrown by the child's stat read, as the listing sees it. */
  childStat?: Error;
}

/** A root and one child, sampled through the real listing over a fake /proc. */
function tree(t: TestContext) {
  let fault: Fault = {};
  const readProc = (path: string): string => {
    const child = path.startsWith(`/proc/${CHILD}/`);
    if (path.endsWith("/stat")) {
      if (child && fault.childStat) throw fault.childStat;
      return `${child ? CHILD : ROOT} (node) S ${child ? ROOT : 1} ${"0 ".repeat(17)}10 0 0`;
    }
    if (path.endsWith("/cmdline")) return "node\0worker.js\0";
    if (child && fault.childStatus !== undefined) {
      if (fault.childStatus instanceof Error) throw fault.childStatus;
      return fault.childStatus;
    }
    return LIVE_STATUS;
  };
  const sampler = createTreePeakSampler({
    listProcesses: () => defaultListProcesses(fault.limits ?? DEFAULT_WALK_LIMITS, fault.clock ?? fixedClock(NOW), readProc,
      () => [String(ROOT), String(CHILD)]),
    readFile: readProc, setTimer: () => undefined, clearTimer: () => undefined, clock: fixedClock(NOW),
  });
  t.after(() => { sampler.finish("tree"); });
  return {
    sampler,
    /** Track with both members live, sample once under `next`, then finish with both live again. */
    measure(next: Fault) {
      sampler.track("tree", ROOT);
      fault = next;
      sampler.sampleNow();
      fault = {};
      return sampler.finishMeasurement!("tree");
    },
    /** Track and finish while `next` holds throughout, so no sample ever saw the child alive. */
    measureThroughout(next: Fault) {
      fault = next;
      sampler.track("tree", ROOT);
      return sampler.finishMeasurement!("tree");
    },
  };
}

test("W1-T17609 criterion 1: a zombie member with no VmRSS counts zero and leaves its tree measured", async (t) => {
  for (const [state, status] of [["Z", ZOMBIE_STATUS], ["X", DEAD_STATUS]] as const) {
    await t.test(`State ${state} mid-sample`, (s) => {
      const measured = tree(s).measure({ childStatus: status });
      assert.equal(measured.unmeasuredReason, undefined);
      assert.equal(measured.peakMib, 400, "the two live samples are the tree's concurrent peak");
      assert.equal(measured.legacyPeakMib, 800);
    });
    await t.test(`State ${state} throughout`, (s) => {
      const measured = tree(s).measureThroughout({ childStatus: status });
      assert.equal(measured.unmeasuredReason, undefined);
      assert.equal(measured.peakMib, 200, "only the live root is counted");
      assert.equal(measured.legacyPeakMib, 400, "the exited member does not leave the legacy sum incomplete");
    });
  }
});

/** The row a released tree stores, read back through the store's own parser. */
function storedRow(measured: { unmeasuredReason?: PeakStoreOptions["unmeasuredReason"]; legacyPeakMib?: number }) {
  let lines = "";
  const store: PeakStoreOptions = {
    location: () => ({ dir: "/fixture" }), instance: () => ({ name: "state2" }), clock: fixedClock(NOW),
    list: () => ["state2.ndjson"], readTail: () => lines, append: (_path, line) => { lines += line; }, size: () => 0,
  };
  assert.equal(recordPeak("fix", measured.legacyPeakMib!, { ...store, unmeasuredReason: measured.unmeasuredReason }), true);
  return readPeakSamples("fix", store)[0]!;
}

/** A clock that passes the listing's time bound after its first reading. */
function slowClock(): Clock {
  let reads = 0;
  return { ...fixedClock(NOW), now: () => NOW + (reads++ === 0 ? 0 : DEFAULT_WALK_LIMITS.maxMs + 1) };
}

test("W1-T17609 criterion 2: an incomplete listing stores the cause the listing gave", async (t) => {
  const causes: Array<[string, () => Fault, string]> = [
    ["entry bound", () => ({ limits: { ...DEFAULT_WALK_LIMITS, maxEntries: 1 } }), "listing-incomplete: entry bound 1"],
    ["time bound", () => ({ clock: slowClock() }), `listing-incomplete: time bound ${DEFAULT_WALK_LIMITS.maxMs}ms`],
    ["stat unreadable", () => ({ childStat: failure("EACCES") }),
      `listing-incomplete: process ${CHILD} stat unreadable: EACCES: fixture`],
  ];
  for (const [name, fault, expected] of causes) {
    await t.test(name, (s) => {
      const measured = tree(s).measure(fault());
      assert.equal(measured.peakMib, undefined);
      assert.equal(measured.unmeasuredReason, expected);
      assert.equal(storedRow(measured).unmeasuredReason, expected);
    });
  }
});

test("W1-T17609 criterion 3: unreadable members and incomplete listings stay unmeasured", async (t) => {
  const faults: Array<[string, Fault, RegExp]> = [
    ["live member with no VmRSS", { childStatus: "State:\tS (sleeping)\nVmHWM:\t409600 kB\n" }, /^member-rss-missing$/],
    ["no State line and no VmRSS", { childStatus: "VmHWM:\t409600 kB\n" }, /^member-rss-missing$/],
    ["status read ESRCH", { childStatus: failure("ESRCH") }, /^member-status-unreadable$/],
    ["status read EACCES", { childStatus: failure("EACCES") }, /^member-status-unreadable$/],
    ["incomplete listing", { limits: { ...DEFAULT_WALK_LIMITS, maxEntries: 1 } }, /^listing-incomplete: entry bound 1$/],
  ];
  for (const [name, fault, reason] of faults) {
    await t.test(name, (s) => {
      const measured = tree(s).measure(fault);
      assert.equal(measured.peakMib, undefined);
      assert.match(measured.unmeasuredReason!, reason);
    });
  }
  await t.test("the learned estimate still reads only concurrent-rss rows when any exist", (s) => {
    resetLearnedEstimateCacheForTests();
    s.after(resetLearnedEstimateCacheForTests);
    const row = (fields: Record<string, unknown>) => `${JSON.stringify({ c: "fix", at: new Date(NOW).toISOString(), ...fields })}\n`;
    const text = row({ p: 6_000, basis: "legacy-hwm", why: "listing-incomplete: time bound 250ms" }).repeat(20) +
      row({ p: 800, basis: "concurrent-rss", legacy_p: 1_700 }).repeat(12);
    const estimate = classEstimate("fix", {
      location: () => ({ dir: "/fixture" }), clock: fixedClock(NOW), list: () => ["state2.ndjson"], readTail: () => text,
    });
    assert.equal(estimate.basis, "concurrent-rss");
    assert.equal(estimate.samples, 12);
  });
});
