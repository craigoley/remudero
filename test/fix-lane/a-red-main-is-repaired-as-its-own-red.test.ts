import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung, type MainRepairFixRequest, type MainRepairLane } from "#src/lib/main-health-rung.js";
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

/** `conclusion` absent: the run is still going. `jobs` names each check's own conclusion, null while it runs. */
interface MainRun {
  sha: string; conclusion?: "success" | "failure" | "cancelled"; failing?: string; jobs?: Readonly<Record<string, "success" | "failure" | null>>;
}

/** Main with no evidence at its head, `runs` (newest first) in its push history, and the repair lane wired. */
function fixture(t: TestContext, options: { required?: readonly string[]; reproduceAt?: MainRepairLane["reproduceAt"]; noFix?: true } = {}) {
  const ledgerPath = join(ownedFixtureDir(t, "own-red").dir, "ledger.ndjson");
  const record = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: "EARLIER", task_id: "MAIN-HEALTH", step, ...fields });
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
  const world: { head: string; runs: MainRun[]; prUnread: boolean; compares: string[]; failed: unknown[] } =
    { head: HEAD, runs: [], prUnread: false, compares: [], failed: [] };
  const closed: string[] = [];
  const pages: string[] = [];
  const fixes: MainRepairFixRequest[] = [];
  const reverts: string[] = [];
  const jobsOf = (run: MainRun) => Object.entries(run.jobs ?? { ci: run.conclusion === "success" ? "success" as const : "failure" as const })
    .map(([name, conclusion], i) => ({ id: chain.indexOf(run.sha) * 100 + i, name, status: conclusion ? "completed" : "in_progress", conclusion }));
  const fetch = async (args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/o/r")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: world.head };
    if (path.endsWith("/check-runs?per_page=100")) {
      const run = world.runs.find((entry) => entry.sha === world.head);
      return { check_runs: run ? jobsOf(run) : [{ id: 1, name: "ci", status: "in_progress", conclusion: null }] };
    }
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return {
      workflow_runs: world.runs.map((run) => ({ id: 100 + chain.indexOf(run.sha), name: "CI", head_sha: run.sha,
        status: run.conclusion ? "completed" : "in_progress", conclusion: run.conclusion ?? null })),
    };
    const runId = Number(/\/actions\/runs\/(\d+)\/jobs/.exec(path)?.[1]);
    if (runId) return { jobs: jobsOf(world.runs.find((entry) => chain.indexOf(entry.sha) === runId - 100)!) };
    if (path.startsWith("repos/o/r/commits?")) return chain.slice(0, chain.indexOf(world.head) + 1).reverse().map((sha, i, all) => ({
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
    fetch, ledgerPath, runId: "DAEMON", now: () => clock, readRequiredChecks: () => options.required ?? ["ci"],
    readCiFailures: (rollup) => rollup?.map((check) => ({ name: check.name ?? "ci", conclusion: "FAILURE",
      logTail: `not ok 1 - ${world.runs.find((run) => run.failing)?.failing}` })),
    issues: { create: (_title, body) => { pages.push(body); return "https://github.com/o/r/issues/1"; }, listOpen: () => [], closeWithComment: () => {} },
    log: (step, fields) => { if (step === "main.health.error") world.failed.push(fields); record(step, fields ?? {}); },
    repair: { ...(options.reproduceAt ? { reproduceAt: options.reproduceAt } : {}), openFixPr: (request) => { fixes.push(request); return options.noFix ? undefined : FIX_PR; },
      openRevertPr: (request) => { reverts.push(request.offendingSha); return { prUrl: "https://github.com/o/r/pull/31" }; } },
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
  return { closed, earlierRepair, fixes, observe, pages, record, reverts, rows, world };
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

test("early red criterion 1: a failed required check names main's first red while the rest of its run is still going", async (t) => {
  for (const head of [HEAD, NEW_RED]) {
    const f = fixture(t, { required: ["ci", "test-slow"] });
    f.world.head = head;
    f.world.runs = [
      { sha: NEW_RED, failing: "the new test", jobs: { "test-slow": null, ci: null } },
      { sha: GREEN, conclusion: "success", jobs: { "test-slow": "success", ci: "success" } },
    ];
    await f.observe();
    assert.equal(f.fixes.length, 0, "a run with no failed check names nothing");
    f.world.runs[0]!.jobs = { "test-slow": "failure", ci: null };
    await f.observe();
    assert.deepEqual(f.fixes.map((fix) => fix.offendingSha), [NEW_RED]);
    assert.equal(f.pages.length, 0, "the red is under repair, so nobody is paged");
  }
});

test("early red criterion 2: a red located while its run was going stays one repair when that run ends with more failures", async (t) => {
  const f = fixture(t, {
    required: ["ci", "test-slow"],
    reproduceAt: async (sha, files) => files.map((file) => ({ file, cached: false, duration_ms: 1, outcome: sha === BEFORE ? "passes" as const : "fails" as const })),
  });
  // OLD_RED broke main with its own run cancelled; GREEN's run is the first to show it.
  f.world.runs = [
    { sha: GREEN, failing: "test/new.test.ts", jobs: { "test-slow": "failure", ci: null } },
    { sha: OLD_RED, conclusion: "cancelled", jobs: {} },
    { sha: BEFORE, conclusion: "success", jobs: { "test-slow": "success", ci: "success" } },
  ];
  for (let pass = 0; pass < 4; pass++) await f.observe();
  assert.deepEqual(f.fixes.map((fix) => fix.offendingSha), [OLD_RED]);
  assert.equal(f.rows("main.repair.located")[0]?.bisection_of, GREEN);
  f.world.runs[0] = { sha: GREEN, conclusion: "failure", failing: "test/new.test.ts", jobs: { "test-slow": "failure", ci: "failure" } };
  for (let pass = 0; pass < 4; pass++) await f.observe();
  assert.equal(f.rows("main.repair.located").length, 1);
  assert.equal(f.fixes.length, 1, "no second worker is started for the same red");
});

test("early red criterion 3: a revert waits for the culprit's own run to end, then is proven although that run failed more checks", async (t) => {
  const f = fixture(t, { required: ["ci", "test-slow"], noFix: true });
  f.world.runs = [
    { sha: NEW_RED, failing: "the new test", jobs: { "test-slow": "failure", ci: null } },
    { sha: GREEN, conclusion: "success", jobs: { "test-slow": "success", ci: "success" } },
  ];
  for (let pass = 0; pass < 3; pass++) await f.observe();
  assert.equal(f.rows("main.repair.fix_refused").length, 1, "the fix run ended without a pull request");
  assert.deepEqual(f.reverts, [], "an unfinished run proves nothing");
  assert.equal(f.rows("main.repair.revert_withheld").length, 0, "and nothing is given up on");
  f.world.runs[0] = { sha: NEW_RED, conclusion: "failure", failing: "the new test", jobs: { "test-slow": "failure", ci: "failure" } };
  for (let pass = 0; pass < 3; pass++) await f.observe();
  assert.deepEqual(f.reverts, [NEW_RED]);
  assert.equal(f.rows("main.repair.located").length, 1);
});
