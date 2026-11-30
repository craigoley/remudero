// W1-T15395 — the queue governor's WIP bound scales on the daemon cgroup's memory.high headroom, the pool the kernel
// throttles at, not on host MemAvailable. Host memory stands in only when the cgroup is unbounded or unread, and says so.
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { assembleAdaptiveQueueFlow, readDaemonHeadroomFraction } from "#src/lib/adaptive-wip.js";
import { readDaemonCgroupMemory } from "#src/lib/review-capacity.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { queueGovernorGateFor } from "#src/run-task.js";

const NOW = Date.parse("2026-11-30T14:00:00Z");
const MIB = 1024 * 1024;

/** A cgroup v2 tree under a private namespace: /proc/self/cgroup reads `0::/`. */
function cgroupFiles(highMib: number | "max", currentMib: number, inactiveFileMib: number): (path: string) => string {
  const files: Record<string, string> = {
    "/proc/self/cgroup": "0::/\n",
    "/sys/fs/cgroup/memory.high": highMib === "max" ? "max\n" : `${highMib * MIB}\n`,
    "/sys/fs/cgroup/memory.current": `${currentMib * MIB}\n`,
    "/sys/fs/cgroup/memory.stat": `anon 1\ninactive_file ${inactiveFileMib * MIB}\n`,
  };
  return (path) => {
    const text = files[path];
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    return text;
  };
}

test("W1-T15395 criterion 1: a cgroup near memory.high tightens the WIP bound while host memory is ample", () => {
  // 11-27's shape: working set 17.0 GiB of 17.5 GiB high, while the host still reports 60% available.
  const read = cgroupFiles(17_920, 17_920, 512);
  const flow = assembleAdaptiveQueueFlow({
    lines: [], nowMs: NOW, baseLimit: 10, trailingMergedCount: 0,
    readHeadroom: () => readDaemonHeadroomFraction(() => readDaemonCgroupMemory({ readFile: read }), () => 0.6),
  });
  assert.equal(flow.headroomSource, "cgroup");
  assert.ok(Math.abs((flow.headroomFraction ?? -1) - 512 / 17_920) < 1e-9, `fraction ${flow.headroomFraction}`);
  // Host 0.6 alone would leave the bound at 10; the cgroup's 2.9% scales it to the floor.
  assert.equal(flow.adaptiveBound, 2);
  assert.equal(flow.headroomFallback, undefined);
  assert.equal(flow.headroomUnread, false);
});

test("W1-T15395 criterion 1: a cgroup with room leaves the bound unscaled", () => {
  const read = cgroupFiles(17_920, 9_000, 3_000);
  const flow = assembleAdaptiveQueueFlow({
    lines: [], nowMs: NOW, baseLimit: 10, trailingMergedCount: 2,
    readHeadroom: () => readDaemonHeadroomFraction(() => readDaemonCgroupMemory({ readFile: read }), () => 0.05),
  });
  assert.equal(flow.headroomSource, "cgroup");
  assert.equal(flow.adaptiveBound, 12);
});

test("W1-T15395 criterion 2: an unbounded or unread cgroup hands over to host memory and names why", () => {
  const unbounded = readDaemonHeadroomFraction(() => readDaemonCgroupMemory({ readFile: cgroupFiles("max", 1_000, 0) }), () => 0.4);
  assert.deepEqual(unbounded, { fraction: 0.4, source: "host", fallback: "daemon cgroup memory.high reads max" });
  const unread = readDaemonHeadroomFraction(() => readDaemonCgroupMemory({ readFile: () => { throw new Error("EACCES"); } }), () => 0.4);
  assert.equal(unread.source, "host");
  assert.match(unread.fallback ?? "", /^daemon cgroup unread: cgroup membership unreadable: EACCES/);
  const thrown = readDaemonHeadroomFraction(() => { throw new Error("boom"); }, () => 0.25);
  assert.deepEqual(thrown, { fraction: 0.25, source: "host", fallback: "daemon cgroup unread: boom" });
});

test("W1-T15395 criterion 2: with both pools unreadable the bound stays unscaled and the reading is unread", () => {
  const flow = assembleAdaptiveQueueFlow({
    lines: [], nowMs: NOW, baseLimit: 10, trailingMergedCount: 0,
    readHeadroom: () => readDaemonHeadroomFraction(() => ({ kind: "unread", reason: "no cgroup" }),
      () => { throw new Error("no /proc/meminfo"); }),
  });
  assert.deepEqual([flow.headroomUnread, flow.headroomFraction, flow.adaptiveBound], [true, undefined, 10]);
  assert.equal(flow.headroomError, "no /proc/meminfo");
});

test("W1-T15395 criterion 3: the production queue governor defers at the daemon cgroup bound", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-wip-cgroup-"));
  const ledger = join(dir, "ledger.ndjson");
  const read = cgroupFiles(17_920, 17_920, 512);
  const realRead = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof realRead>) => {
    const [path] = args;
    if (path === "/proc/self/cgroup" || (typeof path === "string" && path.startsWith("/sys/fs/cgroup/"))) {
      return read(path);
    }
    if (path === "/proc/meminfo") return "MemTotal: 100000000 kB\nMemAvailable: 60000000 kB\n";
    return realRead(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  });

  const gate = queueGovernorGateFor(
    () => ({ owned: 3, foreign: 0 }), ledger, "wip-cgroup", { ...DEFAULT_SWEEP_POLICY, wipLimit: 10 },
    () => NOW, () => ({ availableMib: 60_000, floorMib: 0 }),
  );
  const verdict = gate();
  assert.equal(verdict?.deferred, true);
  assert.equal(verdict.wipLimit, 2);
  assert.equal(verdict.headroomFraction, 512 / 17_920);
  const observation = readLedgerLines(ledger).find((row) => row.step === "dispatch_wip_observed");
  assert.equal(observation?.headroom_source, "cgroup");
});
