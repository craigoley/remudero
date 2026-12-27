import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  describeProcessCwdProbe,
  readBoundedProcessCwdCensus,
  type ProcessCwdCensusDeps,
  type UnreadableCwdDetail,
} from "#src/lib/process-cwd-census.js";

const OWNER = "/worktrees/dead-fix-owner";
const PID = "4243";
const denied = Object.assign(new Error("cwd access denied"), { code: "EACCES" });
const statusWithoutUid = "";
const oldReason = "cwd_unreadable pid=4243 errno=EACCES uid=unreadable";

function probe(deps: ProcessCwdCensusDeps) {
  let detail: UnreadableCwdDetail | undefined;
  const census = readBoundedProcessCwdCensus(OWNER, {
    clock: { now: () => 0 },
    ...deps,
    onUnreadable: (value) => { detail = value; },
  });
  assert.deepEqual(census, { state: "unknown", scanned: 1, reason: "cwd_unreadable" });
  assert.ok(detail);
  return { detail, reason: describeProcessCwdProbe(census, detail) };
}

const deniedCwd: ProcessCwdCensusDeps = {
  readNextPid: () => PID,
  readCwd: () => { throw denied; },
  readStatus: () => statusWithoutUid,
};

test("an unreadable cwd probe reason names the process by its comm", () => {
  const { detail, reason } = probe({
    ...deniedCwd,
    readComm: (pid) => {
      assert.equal(pid, PID);
      return "fix runner\n";
    },
  });
  assert.equal(detail.comm, "fix runner");
  assert.equal(reason, `${oldReason} comm=fix runner`);
});

test("an unreadable comm is omitted from the probe reason, never printed as unknown", () => {
  const requested: string[] = [];
  const { detail, reason } = probe({
    ...deniedCwd,
    readComm: (pid) => {
      requested.push(pid);
      throw Object.assign(new Error("process exited"), { code: "ENOENT" });
    },
  });
  assert.deepEqual(requested, [PID]);
  assert.equal(Object.hasOwn(detail, "comm"), false);
  assert.equal(reason, oldReason);
});

test("a detail without a comm renders the cwd_unreadable reason unchanged and a detail with one adds comm", () => {
  const { detail, reason } = probe(deniedCwd);
  assert.equal(Object.hasOwn(detail, "comm"), false);
  assert.equal(reason, oldReason);

  const census = { state: "unknown", scanned: 2, reason: "cwd_unreadable", skippedForeign: 1 } as const;
  const reasonWithCount = `${oldReason} skipped_foreign=1`;
  assert.equal(describeProcessCwdProbe(census, detail), reasonWithCount);
  assert.equal(describeProcessCwdProbe(census, { ...detail, comm: "runner" }), `${reasonWithCount} comm=runner`);
});

test("a pid from /proc gets its comm from the default reader", { skip: process.platform !== "linux" }, () => {
  const pid = String(process.pid);
  const expectedComm = readFileSync("/proc/self/comm", "utf8").slice(0, -1);
  let detail: UnreadableCwdDetail | undefined;
  const census = readBoundedProcessCwdCensus(OWNER, {
    clock: { now: () => 0 },
    readCwd: (entry) => {
      if (entry === pid) throw denied;
      return "/";
    },
    readStatus: () => statusWithoutUid,
    onUnreadable: (value) => { detail = value; },
  });
  assert.equal(detail?.pid, process.pid);
  assert.equal(detail?.comm, expectedComm);
  assert.equal(describeProcessCwdProbe(census, detail), `cwd_unreadable pid=${pid} errno=EACCES uid=unreadable comm=${expectedComm}`);
});
