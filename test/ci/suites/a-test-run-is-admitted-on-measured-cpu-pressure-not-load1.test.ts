/**
 * W1-T16278 — a test run's CPU admission reads measured CPU pressure, not load1.
 *
 * OBSERVED 2026-12-06 13:44Z-20:00Z: every wait of wreckterra #63's review proof named "non-test load 26 [later 37]
 * leave 0 of 6 usable core(s)". The Azure host's load1 sat at 24-37 on 8 cores for hours (it counts I/O waits and
 * every cgroup's runnable queue) while /proc/pressure/cpu read some avg60 65.53, so a one-worker proof waited 6 h.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitTestFile, type TestFileAdmissionOptions } from "#src/lib/test-file-admission.js";
import { cpuAdmission, readHostLoad, type HostLoad } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const GiB = 1024 ** 3;

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}admit-psi-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A hand-run file child beside one running sibling, so its admission reads the CPU. */
function child(dir: string, load: () => HostLoad, sleep: () => Promise<void>): TestFileAdmissionOptions {
  writeFileSync(join(dir, "seq-1"), JSON.stringify({ pid: 150, start: "s150", state: "running" }));
  return {
    env: { NODE_TEST_CONTEXT: "child-v8" }, pid: 201, runnerPid: 100, dir,
    isRunner: (pid) => pid === 100, facts: (pid) => ({ start: `s${pid}`, parent: 100 }), rss: () => undefined,
    headroom: () => 16 * GiB, sleep, log: () => {}, load,
  };
}

test("a test run is admitted on measured cpu pressure when load1 is high", async (t) => {
  // The observed host: 8 cores, load1 26, one live holder granted one worker.
  const loadOnly = cpuAdmission({ cores: 8, load1: 26 }, 1);
  assert.equal(loadOnly.left < 1, true, "load1 alone leaves no core, as the #63 proof saw");
  const measured = cpuAdmission({ cores: 8, load1: 26, cpuStallPercent: 10 }, 1);
  assert.deepEqual([measured.nonTestLoad, measured.left], [0, 5]);
  // End to end: the file child is admitted on the first reading, never waiting.
  const admission = await admitTestFile(child(scratch(t), () => ({ cores: 8, load1: 26, cpuStallPercent: 10 }),
    async () => assert.fail("a low CPU stall never waits")));
  assert.equal(admission.outcome, "admitted");
  admission.release();
  // readHostLoad carries the pressure reading, and leaves it out when none reads.
  assert.equal(readHostLoad(() => ({ cores: 8, cpuStallPercent: 12.5 })).cpuStallPercent, 12.5);
  assert.equal("cpuStallPercent" in readHostLoad(() => undefined), false);
  assert.equal("cpuStallPercent" in readHostLoad(() => ({ cores: 8, load1: 3 })), false);
  // The real default reads this host's /proc/pressure/cpu when there is one; either way load1 is a number.
  const real = readHostLoad();
  assert.equal(typeof real.load1, "number");
  if (real.cpuStallPercent !== undefined) assert.equal(real.cpuStallPercent >= 0 && real.cpuStallPercent <= 100, true);
});

test("high cpu pressure still holds a run and load1 decides when pressure is unreadable", () => {
  // 8 cores at a 90% stall: 7 busy cores less the 1 granted leave none.
  const high = cpuAdmission({ cores: 8, load1: 2, cpuStallPercent: 90 }, 1);
  assert.deepEqual([high.nonTestLoad, high.left], [6, -1]);
  // A stall share above 100 counts as every core busy.
  assert.equal(cpuAdmission({ cores: 8, load1: 0, cpuStallPercent: 250 }, 0).nonTestLoad, 8);
  // No pressure reading: load1 decides exactly as before.
  for (const load1 of [0, 2, 8, 26]) {
    const before = { cores: 8, load1 };
    const a = cpuAdmission(before, 1);
    assert.deepEqual([a.nonTestLoad, a.left], [Math.max(0, load1 - 1), 8 - 2 - 1 - Math.max(0, load1 - 1)], `load1 ${load1}`);
  }
  // A non-finite or negative reading is not a reading: load1 decides.
  assert.equal(cpuAdmission({ cores: 8, load1: 26, cpuStallPercent: Number.NaN }, 1).nonTestLoad, 25);
  assert.equal(cpuAdmission({ cores: 8, load1: 26, cpuStallPercent: -1 }, 1).nonTestLoad, 25);
});
