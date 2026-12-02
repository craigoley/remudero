/**
 * W1-T15634 — a hand-run runner's file child waits, before its test file loads, while the measured CPU cannot run one
 * more file beside its running siblings. OBSERVED 2026-12-02 on the Azure host: a worker typed
 * `node --test --test-concurrency=8` on 8 cores at load 33, and only memory admitted each file. It waits; it never
 * refuses, and with no running sibling one file always progresses.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitTestFile, type TestFileAdmissionOptions } from "#src/lib/test-file-admission.js";
import type { HostLoad } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const GiB = 1024 ** 3;

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}admit-cpu-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function child(dir: string, over: Partial<TestFileAdmissionOptions>): TestFileAdmissionOptions {
  return {
    env: { NODE_TEST_CONTEXT: "child-v8" }, pid: 201, runnerPid: 100, dir,
    isRunner: (pid) => pid === 100, facts: (pid) => ({ start: `s${pid}`, parent: 100 }), rss: () => undefined,
    headroom: () => 16 * GiB, sleep: async () => {}, log: () => {}, ...over,
  };
}

const running = (dir: string, ...pids: number[]) => pids.forEach((pid, i) =>
  writeFileSync(join(dir, `seq-${i + 1}`), JSON.stringify({ pid, start: `s${pid}`, state: "running" })));

test("W1-T15634 criterion 1: a file child waits while the measured load leaves no core beside its running siblings", async (t) => {
  const dir = scratch(t);
  running(dir, 150, 151);
  // 8 cores, 2 of headroom, 2 running siblings: load 8 leaves 6 of non-test load and no core; load 2 leaves 4.
  const loads: HostLoad[] = [{ cores: 8, load1: 8 }, { cores: 8, load1: 33 }, { cores: 8, load1: 2 }];
  const read: number[] = [];
  const logs: string[] = [];
  const admission = await admitTestFile(child(dir, {
    load: () => { const next = loads.shift()!; read.push(next.load1); return next; },
    log: (line) => logs.push(line),
  }));
  assert.equal(admission.outcome, "admitted");
  assert.deepEqual(read, [8, 33, 2], "waited at load 8 and 33, admitted once load 2 left a core");
  const waiting = JSON.parse(logs[0]!);
  assert.deepEqual([waiting.step, waiting.cores, waiting.nonTestLoad, waiting.coresLeft], ["test_file_admission.waiting", 8, 6, -2]);
  assert.equal(JSON.parse(logs[1]!).step, "test_file_admission.admitted");
  admission.release();
});

test("W1-T15634: with no running sibling one file runs whatever the load, and reads none", async (t) => {
  const floor = await admitTestFile(child(scratch(t), {
    load: () => assert.fail("the floor reads no load"),
    sleep: async () => assert.fail("the floor never waits"),
  }));
  assert.equal(floor.outcome, "admitted");
  floor.release();
});

test("W1-T15634: a core left does not admit a file the memory headroom cannot hold", async (t) => {
  const dir = scratch(t);
  running(dir, 150);
  let headroom = 0.1 * GiB;
  let polls = 0;
  const admission = await admitTestFile(child(dir, {
    load: () => ({ cores: 8, load1: 0 }),
    headroom: () => headroom,
    sleep: async () => { polls += 1; headroom = 4 * GiB; },
  }));
  assert.equal(admission.outcome, "admitted");
  assert.equal(polls, 1, "waited for memory although the CPU had room");
  admission.release();
});
