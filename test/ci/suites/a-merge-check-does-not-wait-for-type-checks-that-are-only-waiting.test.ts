/**
 * W1-T19350 — A MERGE CHECK DOES NOT WAIT FOR TYPE CHECKS THAT ARE ONLY WAITING.
 *
 * OBSERVED 2026-12-27 on the fleet host: a passed pull request's merge check waited 37 minutes for 27,648 MiB on a 32 GiB host.
 * Its own type check needs 3,328. The rest was charged for five others that were only waiting; four of those had ended, and stayed
 * because one Codex launcher hid its /proc links. Every reading here is injected, and every slot directory is the test's own.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitStaticWork, listPidNamespaces, publishStaticWorkProjection, type StaticAdmission, type TestSlotHolder, type TestSlotOptions } from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";

const MIB = 1024 ** 2, PEAK = 3328 * MIB, HOST = "core";
const ROOT_NS = "pid:[4026532395]", SANDBOX_NS = "pid:[4026533730]";
const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();
const refused = (code: string): Error => Object.assign(new Error(code), { code });

/** A /proc where pid 1 is readable and pid 7 is a launcher that hides its links; `status` is what its status file says. */
function procWith(status: () => string, self = "NSpid:\t42\n"): Parameters<typeof listPidNamespaces>[0] {
  return {
    mountinfo: () => "22 1 0:21 / /proc rw,nosuid - proc proc rw\n",
    list: () => ["1", "7", "self"],
    read: (path) => {
      if (path === "/proc/7/ns/pid") throw refused("EACCES");
      if (path === "/proc/7/status") return status();
      if (path === "/proc/self/status") return self;
      return ROOT_NS;
    },
  };
}
const LAUNCHER = "Name:\tcodex-linux-san\nNSpid:\t7\n";

function fixture(t: TestContext) {
  const dir = makeTempDir("t19350-slots");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  publishStaticWorkProjection(4000, Date.now() - 1_000, dir, { pidNs: ROOT_NS, bootId: "boot", host: HOST });
  /** Another type check's record: a live process of this container, only waiting, unless `extra` says otherwise. One second old: a record older
   * than the machine is taken for an earlier boot's, and a CI runner is minutes old. */
  const plant = (extra: Partial<TestSlotHolder & { admittedAt: string }> = {}): string => {
    const path = join(dir, `static-${randomUUID()}.json`);
    writeFileSync(path, JSON.stringify({ pid: 424_242, host: HOST, bootId: "boot", pidNs: ROOT_NS, startedAt: ago(1_000), heartbeatAt: ago(1_000),
      label: "typecheck:preflight", memoryBytes: PEAK, ...extra }), { mode: 0o644 });
    return path;
  };
  const ask = (extra: Partial<TestSlotOptions> = {}): StaticAdmission => {
    const admission = admitStaticWork("typecheck:merge-probe", {
      dir, platform: "linux", memoryBytes: PEAK, memoryHeadroom: () => 4000 * MIB, memoryTotal: () => 32_000 * MIB, waitBoundMs: 0,
      sleep: () => { throw new Error("a zero wait bound never sleeps"); }, log: () => {},
      hostname: () => HOST, bootId: () => "boot", pidNamespace: () => ROOT_NS, isPidAlive: () => true,
      processStartScan: () => ({ complete: false, reason: "waiter is not in the initial pid namespace" }), ...extra,
    });
    t.after(() => admission.release());
    return admission;
  };
  return { plant, ask };
}

test("W1-T19350 criterion 1: a waiting type check whose sandbox has ended is removed while a Codex worker's launcher hides its links", (t) => {
  const f = fixture(t), listing = () => listPidNamespaces(procWith(() => LAUNCHER));
  assert.deepEqual(listing(), { complete: true, namespaces: new Set([ROOT_NS]) });
  const dead = f.plant({ pid: 424_242, pidNs: SANDBOX_NS, processStart: "proc:100" });
  const admission = f.ask({ pidNamespaceListing: listing });
  assert.equal(existsSync(dead), false, "the ended sandbox's record is gone");
  assert.equal(admission.outcome, "admitted", admission.note);
});

test("W1-T19350 criterion 2: a merge check is not charged for type checks that are only waiting", (t) => {
  const f = fixture(t);
  for (let i = 0; i < 5; i += 1) f.plant();
  const admission = f.ask({ holdsMerge: true });
  assert.equal(admission.outcome, "admitted", admission.note);
});

test("W1-T19350 criterion 3: a type check no merge waits for lets a waiting merge check go first, whichever asked first", (t) => {
  const f = fixture(t);
  f.plant({ holdsMerge: true, startedAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(f.ask().outcome, "wait_bound_exceeded");
});

test("W1-T19350 invariant: what is running is still charged, and waiting checks of one kind keep their order", (t) => {
  const running = fixture(t);
  running.plant({ admittedAt: new Date(Date.now()).toISOString() });
  assert.equal(running.ask({ holdsMerge: true }).outcome, "wait_bound_exceeded", "a type check that runs is charged to a merge check");
  for (const holdsMerge of [true, undefined] as const) {
    const earlier = fixture(t), later = fixture(t);
    earlier.plant({ holdsMerge });
    assert.equal(earlier.ask({ holdsMerge }).outcome, "wait_bound_exceeded", `an earlier one of its own kind goes first (merge: ${holdsMerge})`);
    later.plant({ holdsMerge, startedAt: new Date(Date.now() + 60_000).toISOString() });
    assert.equal(later.ask({ holdsMerge }).outcome, "admitted", `a later one of its own kind does not (merge: ${holdsMerge})`);
  }
});

test("W1-T19350 invariant: a hidden process that may be in another namespace still proves nothing, so its records stay", (t) => {
  const cases: [string, Parameters<typeof listPidNamespaces>[0]][] = [
    ["it is in a nested namespace", procWith(() => "NSpid:\t7\t2\n")],
    ["its status names no namespace pid", procWith(() => "Name:\tx\n")],
    ["its status is unreadable too", procWith(() => { throw refused("EACCES"); })],
    ["the scanner is itself nested in this listing", procWith(() => LAUNCHER, "NSpid:\t42\t3\n")],
  ];
  for (const [why, proc] of cases) {
    const listing = () => listPidNamespaces(proc), f = fixture(t);
    assert.equal(listing().complete, false, why);
    const kept = f.plant({ pid: 424_242, pidNs: SANDBOX_NS, processStart: "proc:100" });
    assert.equal(f.ask({ pidNamespaceListing: listing }).outcome, "wait_bound_exceeded", why);
    assert.equal(existsSync(kept), true, why);
  }
  assert.deepEqual(listPidNamespaces(procWith(() => { throw refused("ENOENT"); })), { complete: true, namespaces: new Set([ROOT_NS]) }, "one that ended meanwhile");
});
