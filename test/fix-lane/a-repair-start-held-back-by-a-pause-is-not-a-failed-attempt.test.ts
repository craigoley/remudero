import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { requestPause, resumeFleet } from "#src/lib/fleet-control.js";
import { buildMainHealthRung, type MainRepairFixRequest, type MainRepairLane, type MainRepairRevertRequest } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { WorkerNotStartedError } from "#src/lib/worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { mainRepairLaneFor } from "#test/helpers/run-task-test.js";

// Main 59e8708d, 2026-12-27 03:22: a pause refused two fix starts 17 seconds apart. Both counted as failed attempts, the
// judge ruled out a third, the revert was withheld, and the lane gave up on a red main that no worker had looked at.
const HEAD = "24e25e53".padEnd(40, "0");
const RED_MERGE = "59e8708d".padEnd(40, "0");
const GREEN = "6532ab95".padEnd(40, "0");
const FIX_PR = "https://github.com/o/r/pull/10";
const PAUSED = "PAUSE: paused for a container recycle";
type Row = Record<string, unknown>;

/** One red main, a lane whose fix starts are refused while `hold` is set, and a judge that counts what it is asked. */
function rig(t: TestContext, over: { rows?: Row[]; error?: () => Error; lane?: (ledgerPath: string, root: string) => Partial<MainRepairLane> } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-held-repair-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = writeLedger(over.rows ?? [], { dir: root }).path;
  const state = { hold: PAUSED as string | undefined, judged: 0, fixes: [] as MainRepairFixRequest[], reverts: [] as MainRepairRevertRequest[] };
  const fetch = ((args: string[]) => {
    const path = (args.find((arg) => arg.startsWith("repos/o/r")) ?? "").replace("repos/o/r", "");
    if (args.includes("--method")) return {};
    if (path === "") return { default_branch: "main" };
    if (path === "/commits/main") return { sha: HEAD };
    if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{ name: "ci", status: "completed", conclusion: "failure" }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.startsWith("/actions/runs?")) {
      return { workflow_runs: [[3, HEAD, "failure"], [2, RED_MERGE, "failure"], [1, GREEN, "success"]].map(([id, head_sha, conclusion]) =>
        ({ id, name: "ci", head_sha, status: "completed", conclusion })) };
    }
    const run = /^\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
    if (run) return { jobs: [{ id: Number(run) * 100, name: "ci", status: "completed", conclusion: run === "1" ? "success" : "failure" }] };
    if (path === `/commits/${RED_MERGE}`) return { parents: [{ sha: GREEN }], files: [{ filename: "test/slow.test.ts", additions: 1, deletions: 1 }] };
    throw new Error(`unrouted gh api call: ${args.join(" ")}`);
  }) as GhApiFetcher;
  const lane: MainRepairLane = {
    openFixPr: async (request) => {
      state.fixes.push(request);
      if (state.hold !== undefined) throw (over.error ?? (() => new WorkerNotStartedError("fleet-hold")))();
      return FIX_PR;
    },
    openRevertPr: async (request) => { state.reverts.push(request); return { prUrl: "https://github.com/o/r/pull/11" }; },
    readPr: async () => ({ state: "open", headSha: HEAD }),
    startHold: () => state.hold,
    ...over.lane?.(ledgerPath, root),
  };
  let clock = Date.parse("2026-12-27T03:22:00Z");
  const build = (runId: string) => buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId, log: () => {}, now: () => clock,
    issues: { create: async () => "https://github.com/o/r/issues/1", listOpen: async () => [], comment: async () => {}, closeWithComment: async () => {} },
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: "not ok 1 - a slow test" }],
    mergeReader: { prMerge: () => undefined, mergeBase: () => GREEN, prsMergedBetween: () => [] },
    repair: lane,
    judgeRepairProgress: async () => { state.judged += 1; return { verdict: "escalate", loop: "the same start is refused", reason: "no worker ran" } as never; },
  });
  let rung = build("DAEMON-1");
  const observe = async (times = 1) => {
    for (let i = 0; i < times; i++) {
      clock += 60_000;
      await rung();
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const rows = (step: string): Row[] => readLedgerLines(ledgerPath).filter((line) => line.step === `main.repair.${step}`); // ledger-read-intent: live
  return { state, observe, rows, root, restart: (runId: string) => { rung = build(runId); } };
}

test("W1-T19422 criterion 1: a repair whose start is held back waits for the hold to end, then runs", async (t) => {
  const r = rig(t);
  await r.observe(4);
  assert.equal(r.state.fixes.length, 1, "one start was tried, and none is tried again while the hold lasts");
  assert.deepEqual(r.rows("fix_refused").map(({ withheld, reason }) => ({ withheld, reason })),
    [{ withheld: true, reason: "worker not started: fleet-hold" }]);
  r.state.hold = undefined;
  await r.observe(2);
  assert.equal(r.state.fixes.length, 2);
  assert.match(r.state.fixes[1]!.reason, /This fix run was held back before it started \(worker not started: fleet-hold\)\./);
  assert.equal(r.rows("fix_opened").length, 1);
});

test("W1-T19422 criterion 2: a held start is no attempt, so the judge is not asked and nothing is given up", async (t) => {
  const r = rig(t);
  await r.observe(6);
  assert.equal(r.state.judged, 0);
  assert.deepEqual([r.rows("progress_judged"), r.rows("revert_withheld"), r.state.reverts], [[], [], []]);
});

test("W1-T19422 criterion 3: the next daemon starts the repair that the last one could not", async (t) => {
  const r = rig(t);
  await r.observe();
  r.state.hold = undefined;
  r.restart("DAEMON-2");
  await r.observe();
  assert.equal(r.state.fixes.length, 2);
  assert.deepEqual(r.rows("fix_refused").map(({ lost }) => lost), [undefined], "it is not counted as a run lost at the restart");
});

test("W1-T19422 criterion 4: a fix run that did start and opened no pull request is still judged", async (t) => {
  const r = rig(t, { error: () => new Error("the worker ended without a commit") });
  await r.observe(3);
  assert.equal(r.rows("fix_refused")[0]?.withheld, undefined);
  assert.equal(r.state.judged, 1);
  assert.equal(r.state.reverts.length + r.rows("revert_withheld").length, 1, "the repair goes on to the revert as before");
});

const row = (step: string, extra: Row = {}): Row =>
  ({ run_id: "DAEMON-0", task_id: "MAIN-HEALTH", step: `main.repair.${step}`, surface: "main", offending_sha: RED_MERGE, ...extra });
const located = row("located", { failing_checks: ["ci"], head_sha: HEAD });
const withheld = row("fix_refused", { withheld: true, reason: "worker not started: fleet-hold" });

test("W1-T19422: a held repeat keeps the approach the judge gave it, and a red at the first parent stays one", async (t) => {
  const judged = rig(t, { rows: [located, row("fix_dispatched", { head_sha: HEAD }), row("fix_refused", { reason: "the fix run opened no pull request" }),
    row("progress_judged", { attempt: 1, verdict: "change-approach", approach: "raise the shard's own limit", reason: "the first idea failed" }),
    row("fix_dispatched", { head_sha: HEAD }), withheld] });
  judged.state.hold = undefined;
  await judged.observe();
  assert.match(judged.state.fixes[0]!.reason, /Take this approach: raise the shard's own limit/);
  assert.equal(judged.state.judged, 0);

  const parent = rig(t, { rows: [located, row("fix_dispatched", { head_sha: HEAD, red_at_parent_reason: "the tests fail at the first parent too" }), withheld] });
  parent.state.hold = undefined;
  await parent.observe();
  assert.equal(parent.state.fixes[0]!.redAtParent, true);
  assert.match(parent.state.fixes[0]!.reason, /^the tests fail at the first parent too\./);
});

test("W1-T19422: a repair handed over by open pull requests waits for the hold too", async (t) => {
  const r = rig(t, { rows: [{ run_id: "SWEEP", task_id: "MAIN-HEALTH", step: "main.repair.inherited", outcome: "opened", offending_sha: RED_MERGE,
    red_checks: ["ci"], inherited_prs: [{ pr_number: 1 }, { pr_number: 2 }], test_files: ["test/slow.test.ts"], log_excerpt: "not ok 1 - a slow test" },
  row("fix_dispatched", { head_sha: HEAD }), withheld] });
  await r.observe(3);
  assert.equal(r.state.fixes.length, 0);
  r.state.hold = undefined;
  await r.observe();
  assert.equal(r.state.fixes.length, 1);
});

test("W1-T19422: the daemon's own lane reads the pause that refuses a worker", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-held-lane-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  const lane = mainRepairLaneFor("o", "r", { root } as Config, join(root, "ledger.ndjson"), "R");
  assert.equal(lane.startHold!(), undefined);
  requestPause(root, "container recycle");
  assert.match(lane.startHold!() ?? "", /container recycle/);
  resumeFleet(root);
  assert.equal(lane.startHold!(), undefined);
});
