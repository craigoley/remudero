import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { TaskFilesLandingResult } from "#src/lib/feedback-landing.js";
import { releaseFinishedHolds, type HoldReleasePorts } from "#src/lib/hold-release.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const path = "plan/tasks.d/W1-T20-ready.yaml";
const branch = "run-W1-T20-1797926004955";
const text = `- id: W1-T20
  title: A held task
  status: queued
  dispatch_hold: true
  dispatch_hold_until: ["open:${branch}"]
`;
const reason = "origin/main changed the record while the plan preflight ran";

function world(t: TestContext, result: "refused" | "setAside" | "landed", change = false, unread = false, mainRed = false) {
  const ops = gitRepo(), core = gitRepo();
  t.after(() => { ops.cleanup(); core.cleanup(); });
  core.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(ops.dir, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(ops.dir, path), text);
  ops.git("add", "-A");
  ops.git("commit", "-qm", "held record");
  ops.git("branch", "-M", "main");
  ops.git("remote", "add", "origin", ops.dir);
  ops.git("fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const rows: Array<Record<string, unknown>> = [], reports: unknown[] = [];
  let lands = 0;
  const ports: HoldReleasePorts = {
    destination: () => ({ owner: "o", repo: "ops", checkoutDir: ops.dir }), coreCheckout: core.dir,
    clock: fixedClock(Date.now()), staged: () => new Set(),
    openPullRequests: () => [{ number: 300, headRefName: branch }], openPullRequestsReadAtMs: () => Date.now(),
    readOpenPullRequests: async () => undefined, branchMovedAtMs: async () => undefined,
    pullRequest: async () => ({ state: "OPEN", branch, draft: false, ownRepository: true }),
    land: async () => {
      lands++;
      if (change) {
        writeFileSync(join(ops.dir, path), text.replace("  dispatch_hold: true\n", "").replace(/  dispatch_hold_until:.*\n/, ""));
        ops.git("add", "-A");
        ops.git("commit", "-qm", "release by another writer");
      }
      if (unread) ops.git("remote", "set-url", "origin", join(ops.dir, "absent"));
      const landing: TaskFilesLandingResult = { landed: [], waiting: [], refused: [], setAside: [], pushed: true };
      if (result === "landed") landing.landed.push(path);
      else landing[result].push({ path, reason, ...(mainRed ? { mainRed: true } : {}) });
      return landing;
    },
    report: async (report) => { reports.push(report); },
    log: (step, fields) => { rows.push({ step, ...fields }); },
  };
  return { ports, rows, reports, lands: () => lands };
}

test("W1-T19857: repeat.dispatch-hold-release.refused no longer recurs", async (t) => {
  for (const disposition of ["refused", "setAside"] as const) {
    const w = world(t, disposition, true), settled = new Map<string, string>();
    await releaseFinishedHolds(w.ports, settled);
    assert.deepEqual(w.rows.map(({ step, outcome, reason }) => ({ step, outcome, reason })),
      [{ step: "dispatch_hold.release", outcome: "moved", reason }]);
    assert.deepEqual(w.reports, []);
    await releaseFinishedHolds(w.ports, settled);
    assert.equal(w.lands(), 1, "the next pass reads the release already on main");
    assert.equal(w.rows.length, 1);
  }
});

test("W1-T19857: the symptom is still recorded when its failure occurs", async (t) => {
  for (const disposition of ["refused", "setAside"] as const) {
    for (const unread of [false, true]) {
      const w = world(t, disposition, false, unread);
      await releaseFinishedHolds(w.ports, new Map());
      assert.equal(w.rows.length, 1);
      assert.deepEqual([w.rows[0]!.step, w.rows[0]!.outcome, w.rows[0]!.reason], ["dispatch_hold.release", "refused", reason]);
      assert.equal(w.reports.length, 1);
      if (unread) assert.match(String(w.rows[0]!.main_read_error), /absent/);
    }
  }
});

test("W1-T19857: main red and accepted releases keep their outcomes", async (t) => {
  for (const result of ["refused", "landed"] as const) {
    const w = world(t, result, true, false, true);
    await releaseFinishedHolds(w.ports, new Map());
    assert.deepEqual(w.rows.map((row) => row.outcome), [result === "landed" ? "released" : "refused"]);
    assert.deepEqual(w.reports, []);
  }
});
