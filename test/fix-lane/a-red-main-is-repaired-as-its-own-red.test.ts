import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung, type MainRepairFixRequest } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { mainHealthFirstRedCommitFromRunHistory, type MainHealthRunHistoryEntry } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const BEFORE = "a".repeat(40);
const OLD_RED = "b".repeat(40);
const GREEN = "c".repeat(40);
const NEW_RED = "d".repeat(40);
const HEAD = "e".repeat(40);
/** Oldest first. */
const chain = [BEFORE, OLD_RED, GREEN, NEW_RED, HEAD];
const FIX_PR = "https://github.com/o/r/pull/30";
const NOW = Date.parse("2026-12-27T21:20:00Z");

type Conclusion = "success" | "failure" | undefined;
interface MainRun { sha: string; conclusion: Conclusion; failing?: string; checks?: readonly string[] }

/** Main with no evidence at its head, `runs` (newest first) in its push history, and the repair lane wired. */
function fixture(t: TestContext) {
  const ledgerPath = join(ownedFixtureDir(t, "own-red").dir, "ledger.ndjson");
  const record = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: "EARLIER", task_id: "MAIN-HEALTH", step, ...fields });
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
  const world: { runs: MainRun[]; prUnread: boolean; compares: string[]; failed: unknown[] } =
    { runs: [], prUnread: false, compares: [], failed: [] };
  const closed: string[] = [];
  const pages: string[] = [];
  const fixes: MainRepairFixRequest[] = [];
  const fetch = async (args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/o/r")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: HEAD };
    if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{ id: 1, name: "ci", status: "in_progress", conclusion: null }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return {
      workflow_runs: world.runs.map((run) => ({ id: 100 + chain.indexOf(run.sha), name: "CI", head_sha: run.sha,
        status: run.conclusion ? "completed" : "in_progress", conclusion: run.conclusion ?? null })),
    };
    const runId = Number(/\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
    if (runId) {
      const run = world.runs.find((entry) => chain.indexOf(entry.sha) === runId - 100)!;
      return { jobs: (run.checks ?? ["ci"]).map((name, i) => ({ id: runId * 10 + i, name, status: "completed", conclusion: run.conclusion ?? "failure" })) };
    }
    if (path.startsWith("repos/o/r/commits?")) return [...chain].reverse().map((sha, i, all) => ({
      sha, parents: [{ sha: all[i + 1] }], commit: { committer: { date: new Date(NOW).toISOString() } },
    }));
    const pair = /\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)/.exec(path);
    if (pair) {
      world.compares.push(`${pair[1]![0]}...${pair[2]![0]}`);
      const [from, to] = [chain.indexOf(pair[1]!), chain.indexOf(pair[2]!)];
      return { status: from < to ? "ahead" : "behind", files: [{ filename: "src/broken.ts" }],
        merge_base_commit: { sha: chain[Math.min(from, to)] } };
    }
    if (path.endsWith("/pulls/30/files?per_page=100")) return [{ filename: "src/broken.ts" }];
    if (path.endsWith("/pulls/30")) {
      if (world.prUnread) throw new Error("PR read unavailable");
      if (args.includes("state=closed")) closed.push(FIX_PR);
      return { state: "open", head: { sha: "f".repeat(40) } };
    }
    if (path.endsWith("/issues/30/comments")) return {};
    const sha = /^repos\/o\/r\/commits\/([a-f0-9]{40})$/.exec(path)?.[1];
    if (sha) return { parents: [{ sha: chain[chain.indexOf(sha) - 1] }], files: [] };
    throw new Error(`unrouted: ${path}`);
  };
  let clock = NOW;
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId: "DAEMON", now: () => clock, readRequiredChecks: () => ["ci"],
    readCiFailures: (rollup) => rollup?.map((check) => ({ name: check.name ?? "ci", conclusion: "FAILURE",
      logTail: `not ok 1 - ${world.runs.find((run) => run.failing)?.failing}` })),
    issues: { create: (_title, body) => { pages.push(body); return "https://github.com/o/r/issues/1"; }, listOpen: () => [], closeWithComment: () => {} },
    log: (step, fields) => { if (step === "main.health.error") world.failed.push(fields); record(step, fields ?? {}); },
    repair: { openFixPr: (request) => { fixes.push(request); return FIX_PR; }, openRevertPr: () => ({ refused: "unexpected revert" }) },
  });
  const observe = async () => {
    clock += 6 * 60_000; // past the run-history cache
    await rung();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(world.failed, []);
  };
  /** The repair of an earlier red, as the lane records one. */
  const earlierRepair = (offending: string, checks: readonly string[] = ["ci"]) => record("main.repair.located", {
    offending_sha: offending, failing_checks: checks, test_files: ["test/old.test.ts"], red_checks: checks, red_detail: ["not ok the old test"] });
  return { closed, earlierRepair, fixes, observe, pages, record, rows, world };
}

test("own red criterion 1: the first red named is the one after main's last green, never one that recovered before it", () => {
  const run = (headSha: string, conclusion: string): MainHealthRunHistoryEntry => ({ headSha, conclusion, workflowName: "CI", status: "completed" });
  const named = (...newestFirst: MainHealthRunHistoryEntry[]) =>
    mainHealthFirstRedCommitFromRunHistory(newestFirst, { requiredWorkflows: new Set(["CI"]) });
  assert.deepEqual(named(run("later red", "failure"), run("new red", "failure"), run("last green", "success"), run("old red", "failure"), run("green", "success")),
    { headSha: "new red", afterGreenSha: "last green" });
  assert.equal(named(run("last green", "success"), run("old red", "failure"), run("green", "success")), undefined, "a red that ended names nothing");
});

test("own red criterion 2: a repair withheld for an ended red never takes a new red that names no first commit", async (t) => {
  const f = fixture(t);
  f.earlierRepair(OLD_RED);
  f.record("main.repair.revert_withheld", { offending_sha: OLD_RED, reason: "its first parent has no completed run" });
  f.world.runs = [{ sha: NEW_RED, conclusion: "failure", failing: "the new test" }]; // no green in the window
  await f.observe();
  assert.equal(f.rows("main.repair.unlocated").length, 1, "the red is reported as its own");
  assert.equal(f.pages.length, 1);
  assert.ok(!f.pages[0]!.includes(OLD_RED), "the page blames no merge of an earlier red");

  // The same withheld repair still answers for its own red.
  const same = fixture(t);
  same.earlierRepair(OLD_RED);
  same.record("main.repair.revert_withheld", { offending_sha: OLD_RED, reason: "its first parent has no completed run" });
  same.world.runs = [{ sha: NEW_RED, conclusion: "failure", failing: "the old test" }];
  await same.observe();
  assert.equal(same.rows("main.repair.unlocated").length, 0);
  assert.ok(same.pages[0]!.includes(OLD_RED));
});

test("own red criterion 4: a red after main's last green is repaired at its own merge, past the withheld repair of an older one", async (t) => {
  const f = fixture(t);
  f.earlierRepair(OLD_RED);
  f.record("main.repair.revert_withheld", { offending_sha: OLD_RED, reason: "its first parent has no completed run" });
  f.world.runs = [
    { sha: NEW_RED, conclusion: "failure", failing: "the new test" }, { sha: GREEN, conclusion: "success" },
    { sha: OLD_RED, conclusion: "failure" }, { sha: BEFORE, conclusion: "success" },
  ];
  await f.observe();
  assert.deepEqual(f.fixes.map((fix) => fix.offendingSha), [NEW_RED]);
  assert.equal(f.pages.length, 0, "a red under repair pages nobody");
});

test("own red criterion 3: a repair ends once a later main commit passes its checks, though the head has no result", async (t) => {
  const f = fixture(t);
  f.earlierRepair(OLD_RED);
  f.record("main.repair.fix_opened", { offending_sha: OLD_RED, pr_url: FIX_PR });
  f.earlierRepair(NEW_RED); // located above the passing commit
  f.earlierRepair(BEFORE, ["CodeQL"]); // red on a check that commit's run does not carry
  f.world.runs = [{ sha: GREEN, conclusion: "success" }];
  f.world.prUnread = true;
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 0, "a repair whose pull request cannot be read stays open");
  f.world.prUnread = false;
  await f.observe();
  assert.deepEqual(f.rows("main.repair.resolved").map((row) => [row.offending_sha, row.head_sha, row.by]), [[OLD_RED, GREEN, "other"]]);
  assert.deepEqual(f.closed, [FIX_PR]);

  const compares = f.world.compares.length;
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 1);
  assert.equal(f.world.compares.length, compares, "one passing commit is judged once");
});
