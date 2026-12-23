import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { recordIdleBoundary } from "#src/cli/commands/daemon.js";
import { approvalJobsWaiting, publishApprovalJob, queuedJobPath, runningJobPath } from "#src/lib/panel-graph.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-boundary-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("W1-T17909: a queued or claimed approval counts as waiting, an empty or absent store does not", (t) => {
  for (const at of [queuedJobPath, runningJobPath]) {
    const dir = stateDir(t);
    assert.equal(approvalJobsWaiting(dir), false, "no store yet");
    const path = at(dir, "proposal-1");
    publishApprovalJob(path, { version: "approval-job-v1", proposalId: "proposal-1", queuedAt: "2026-12-22T12:00:00.000Z" }, true);
    assert.equal(approvalJobsWaiting(dir), true);
    rmSync(path);
    assert.equal(approvalJobsWaiting(dir), false, "the store is empty again");
  }
});

test("W1-T17909: an approval store that cannot be read is an error, not an empty one", (t) => {
  const dir = stateDir(t);
  writeFileSync(join(dir, "approval-jobs"), "not a directory");
  assert.throws(() => approvalJobsWaiting(dir), /ENOTDIR/);
});

test("W1-T17909: parking moves the marker to the tick that found nothing, in the form the probe reads", (t) => {
  const dir = stateDir(t), marker = join(dir, "idle-starved.marker");
  const at = Date.UTC(2026, 11, 22, 12, 0, 5);
  recordIdleBoundary(dir, at + 987);
  assert.equal(readFileSync(marker, "utf8"), "2026-12-22T12:00:05.000Z\n");
  assert.equal(statSync(marker).mtimeMs, at);
});

test("W1-T18036: parking leaves the time its next work is due, and a park without one leaves none", (t) => {
  const dir = stateDir(t), wakeAt = join(dir, "idle-starved.wake-at");
  recordIdleBoundary(dir, 1_000_000, 1_797_984_000_001);
  assert.equal(readFileSync(wakeAt, "utf8"), "1797984001\n", "never earlier than the work");
  recordIdleBoundary(dir, 1_000_000);
  assert.equal(existsSync(wakeAt), false);
});
