import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  assessRefreshClearance, refreshedOnSameRed, refreshRecordsFromLedger, type BaseProbeFile,
} from "#src/lib/base-reproduction.js";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T10388 — OBSERVED 2026-10-21 on #13324: the branch had reverted another PR's src hunk, so one test failed on
// every head. Its other failing files changed head to head, so each trial merge read `partial` and no prior refresh
// matched. The branch took main five times in six hours and each time re-ran CI on its own red.

type Row = Record<string, unknown>;
type Outcome = BaseProbeFile["outcome"];

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const PR = 13324;
const TASK = "W1-T9434";
const CHECK = "coverage-shard (4/8)";
const MAIN = "3".repeat(40);
const NEXT_MAIN = "5".repeat(40);
const OLD_HEAD = "1".repeat(40);
const HEAD = "4".repeat(40);
/** The test every head kept failing, beside one that changed from head to head. */
const KEPT = "test/inbox/an-amended-contract-releases-a-design-or-scope-hold.test.ts";
const SHIFTED = "test/sweep/a-shifting-red.test.ts";
const OLDER = "test/sweep/an-older-red.test.ts";

const probe = (outcomes: Record<string, Outcome>) => async (): Promise<BaseProbeFile[]> =>
  Object.entries(outcomes).map(([file, outcome]) => ({ file, outcome, duration_ms: 1, cached: false }));

function redPr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: `https://github.com/acme/remudero/pull/${PR}`, taskId: TASK, headSha: HEAD,
    headRefName: `run-${TASK}-1`, reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    createdAt: ago(60), lastActivityAt: ago(1), autoMergeArmed: false,
    ciFailures: [{ name: CHECK, logTail: `not ok 3 - ${KEPT}\nnot ok 4 - ${SHIFTED}` }], ...over,
  };
}

/** Rows of every refresh step older than the pull request, so the live ledger covers its whole life. */
const history = (...extra: Row[]): Row[] => [
  ...["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"]
    .map((step): Row => ({ ts: ago(600), step, pr_number: 1, outcome: "error: 422" })),
  { ts: ago(20), step: "main.health.observed", sha: MAIN, state: "undetermined" }, ...extra,
];

/** The first refresh of #13324: the prior head, red on the same check, with another failing file beside {@link KEPT}. */
const priorRefresh: Row = { ts: ago(40), run_id: "old", task_id: TASK, step: "sweep.base_fixed.refresh", pr_number: PR,
  head_sha: OLD_HEAD, main_sha: "2".repeat(40), check_names: [CHECK], test_files: [KEPT, OLDER], outcome: "updated" };

/** One pull request over a ledger that outlives a pass. Main passes both files unless `onMain` says otherwise. */
function board(rows: Row[], merged: Record<string, Outcome>, onMain: Record<string, Outcome> = {}) {
  const world = { main: MAIN, merged };
  const fixed: string[] = [];
  const refreshed: string[] = [];
  const merges: string[] = [];
  const escalations: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: "/dev/null/w1-t10388.ndjson", runId: "W1-T10388-test", now: () => NOW,
    readLedger: () => [...rows], appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => {}, close: () => {}, postReview: async () => {}, escalate: (_pr, reason) => { escalations.push(reason); },
    dispatchFix: (pr) => { fixed.push(pr.headSha); },
    updateBranch: (pr) => { refreshed.push(pr.headSha); return "updated"; },
    readMainTip: () => world.main, behindMainByPr: new Map([[PR, 2]]),
    readRedBaseRefreshFacts: async () => ({ behindBy: 2, baseChangedFiles: ["src/lib/sweep.ts"] }),
    readTestImportClosure: async (_pr, files) => new Map(files.map((file) => [file, new Set([file, "src/lib/sweep.ts"])])),
    reproduceFailingTestsOnMain: async (_pr, files) =>
      files.map((file) => ({ file, outcome: onMain[file] ?? "passes", duration_ms: 1, cached: false })),
    reproduceFailingTestsOnMerge: async (pr, files, sha) => {
      merges.push(`${pr.headSha}+${sha}`);
      return files.map((file) => ({ file, outcome: world.merged[file] ?? "unrunnable", duration_ms: 1, cached: false }));
    },
  };
  return {
    rows, world, fixed, refreshed, merges, escalations, deps,
    pass: (over: Partial<SweepDeps> = {}) => runSweep([redPr()], { ...deps, ...over }, DEFAULT_SWEEP_POLICY),
    clearances: () => rows.filter((row) => row.step === "refresh.clearance" && row.pr_number === PR),
    disposed: () => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === PR),
  };
}

test("W1-T10388: a partial trial merge refuses the refresh and names the still-failing files", async () => {
  const input = { failingTestFiles: [KEPT, SHIFTED, OLDER], reach: { counted: ["src/lib/sweep.ts"], complete: true }, priorRefresh: false };
  const partial = await assessRefreshClearance(input, probe({ [KEPT]: "fails", [SHIFTED]: "passes", [OLDER]: "unrunnable" }));
  assert.deepEqual([partial.refresh, partial.evidence, partial.mergedVerdict], [false, "partial", "partial"]);
  assert.ok(partial.reason.includes(KEPT), partial.reason);
  assert.equal(partial.reason.includes(SHIFTED), false, "a file the merge passes is not the red that stays");
  assert.equal(partial.reason.includes(OLDER), false, "a file that could not run is no evidence");
  // A refresh that already left this red is refused as before, and the row names the same files.
  const repeat = await assessRefreshClearance({ ...input, priorRefresh: true }, probe({ [KEPT]: "fails", [SHIFTED]: "passes", [OLDER]: "fails" }));
  assert.deepEqual([repeat.refresh, repeat.evidence], [false, "partial"]);
  assert.match(repeat.reason, /^a refresh already left this red and the trial merge is partial/);
  assert.ok(repeat.reason.includes(`${KEPT}, ${OLDER}`), repeat.reason);

  // The #13324 shape through the sweep: no refresh, and the fix lane takes the red in the same pass.
  const h = board(history(), { [KEPT]: "fails", [SHIFTED]: "passes" });
  await h.pass();
  assert.deepEqual(h.merges, [`${HEAD}+${MAIN}`]);
  assert.deepEqual(h.refreshed, []);
  assert.deepEqual(h.fixed, [HEAD]);
  const [row, ...more] = h.clearances();
  assert.deepEqual(more, []);
  assert.deepEqual([row?.arm, row?.refresh, row?.evidence, row?.history], ["base-fixed", false, "partial", "live"]);
  assert.ok(String(row?.reason).includes(KEPT));
});

test("W1-T10388: a trial merge that clears the red still refreshes, and one that reproduces it still refuses", async () => {
  const input = { failingTestFiles: [KEPT, SHIFTED], reach: { counted: ["src/lib/sweep.ts"], complete: true }, priorRefresh: false };
  const clear = await assessRefreshClearance(input, probe({ [KEPT]: "passes", [SHIFTED]: "passes" }));
  assert.deepEqual([clear.refresh, clear.evidence], [true, "merged-probe"]);
  const reproduced = await assessRefreshClearance(input, probe({ [KEPT]: "fails", [SHIFTED]: "fails" }));
  assert.deepEqual([reproduced.refresh, reproduced.evidence], [false, "merged-probe"]);
  const unrunnable = await assessRefreshClearance(input, probe({ [KEPT]: "unrunnable", [SHIFTED]: "passes" }));
  assert.deepEqual([unrunnable.refresh, unrunnable.evidence], [true, "unrunnable"], "nothing failed, so today's refresh stays");

  const h = board(history(), { [KEPT]: "passes", [SHIFTED]: "passes" });
  await h.pass();
  assert.deepEqual([h.refreshed, h.fixed], [[HEAD], []]);
});

test("W1-T10388: a prior refresh sharing a failing file is the same red", async () => {
  const records = refreshRecordsFromLedger([priorRefresh]);
  assert.equal(refreshedOnSameRed(records, PR, [CHECK], [KEPT]), true);
  assert.equal(refreshedOnSameRed(records, PR, [CHECK, "lint"], [KEPT, SHIFTED]), true, "one shared file is the same red");
  assert.equal(refreshedOnSameRed(records, PR, [CHECK], [SHIFTED]), false, "no shared file is another red");
  assert.equal(refreshedOnSameRed(records, PR, ["lint"], [KEPT, SHIFTED]), false, "another check is another red");
  assert.equal(refreshedOnSameRed(records, PR, [CHECK], []), false, "a red with no test files keeps today's rule");
  assert.equal(refreshedOnSameRed(refreshRecordsFromLedger([{ ...priorRefresh, test_files: [] }]), PR, [CHECK], [SHIFTED]), true,
    "a fileless refresh still matches any red on its check");

  // Main's delta is unread: the shared file alone shows that a refresh already left this red.
  const h = board(history(priorRefresh), { [KEPT]: "passes", [SHIFTED]: "passes" });
  await h.pass({ readRedBaseRefreshFacts: async () => ({}) });
  assert.deepEqual([h.refreshed, h.merges, h.fixed], [[], [], [HEAD]]);
  assert.equal(h.clearances()[0]?.evidence, "repeat");
});

test("W1-T10388: a remembered partial refusal keeps the fix lane as owner until main moves", async () => {
  const h = board(history(), { [KEPT]: "fails", [SHIFTED]: "passes" });
  // The first pass's dispatch starts nothing, so the recorded refusal is all it leaves behind.
  await h.pass({ dispatchFix: () => {} });
  assert.deepEqual([h.refreshed, h.fixed], [[], []]);
  await h.pass();
  assert.deepEqual(h.fixed, [HEAD], "a remembered refusal still reaches the fix lane");
  assert.deepEqual(h.merges, [`${HEAD}+${MAIN}`], "the same head and main are not probed again");
  assert.equal(h.clearances().length, 1);
  assert.deepEqual(h.refreshed, []);

  // Main's sha is part of the memory: a main that now clears the red is taken.
  h.world.main = NEXT_MAIN;
  h.world.merged = { [KEPT]: "passes", [SHIFTED]: "passes" };
  await h.pass();
  assert.deepEqual(h.merges, [`${HEAD}+${MAIN}`, `${HEAD}+${NEXT_MAIN}`]);
  assert.deepEqual(h.refreshed, [HEAD]);
});

test("W1-T10388: a stalled own red refused on a partial trial merge is escalated, never left waiting", async () => {
  const h = board(history(
    { ts: ago(50), run_id: "old", task_id: TASK, step: "sweep.disposed", pr_number: PR, head_sha: HEAD,
      disposition: "blocked-fixable", acted: false, blocker: "own-red", blocker_since: ago(50) },
    { ts: ago(20), run_id: "old", task_id: TASK, step: "sweep.base_reproduction", pr_number: PR, head_sha: HEAD, main_sha: MAIN,
      verdict: "clear", files: await probe({ [KEPT]: "passes", [SHIFTED]: "passes" })() },
  ), { [KEPT]: "fails", [SHIFTED]: "passes" });
  await h.pass({ actionable: () => false });
  assert.deepEqual(h.refreshed, []);
  assert.equal(h.escalations.length, 1);
  assert.match(h.escalations[0]!, /fixed-on-main \(branch refresh refused: partial\)/);
  assert.equal(h.clearances()[0]?.arm, "stalled-stage");
});

test("W1-T10388: a failing file main itself carries stands down before any trial merge", async () => {
  // Main's latest run is red on the same check, and main fails one of the two files.
  const redMain: Row = { ts: ago(5), step: "main.health.observed", sha: MAIN, state: "red", failing_checks: [CHECK] };
  const partial = board(history(redMain), { [KEPT]: "fails", [SHIFTED]: "passes" }, { [KEPT]: "fails" });
  await partial.pass();
  assert.deepEqual([partial.fixed, partial.refreshed, partial.merges], [[], [], []]);
  assert.match(String(partial.disposed()?.stand_down_reason), /^base red: /);
  // Main's run is undetermined, but the probe reproduces every failing file on main.
  const reproduced = board(history(), { [KEPT]: "fails" }, { [KEPT]: "fails", [SHIFTED]: "fails" });
  await reproduced.pass();
  assert.deepEqual([reproduced.fixed, reproduced.refreshed, reproduced.merges], [[], [], []]);
  assert.match(String(reproduced.disposed()?.stand_down_reason), /^base red reproduced/);
});

// ── the fix rung, the fourth caller ──
const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function review(state: "success" | "failure", headSha = HEAD): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state, criteria: [{ claim: "the repair works", proof: "unit test", met: state === "success", reason: "", proof_exec: "not_executable" }],
    testTheater: false, summary: state, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha, reviewerOutcome: state,
  };
}

test("W1-T10388: the fix rung sends its worker when a partial trial merge refuses the refresh", async (t) => {
  const repo = gitRepo({ kind: "w10388-rung" });
  t.after(() => repo.cleanup());
  const events: string[] = [];
  const logged: Array<{ step: string; extra?: Row }> = [];
  const outcome = await runFixRung({
    taskId: TASK, runId: `${TASK}-1`, task: { id: TASK, title: "keep the reverted hunk" },
    prUrl: `https://github.com/acme/remudero/pull/${PR}`, branch: `run-${TASK}-1`, worktreePath: repo.dir,
    initialSessionId: "implement-session", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"), config: {} as Config,
    budgetUsd: 5, strikeCap: 1, initialReview: review("failure"),
    ciFailures: [{ name: CHECK, logTail: [KEPT, SHIFTED].map((file) => `not ok 3 - red\n    at file:///w/remudero/${file}:8:3`).join("\n") }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async () => {
        events.push("spawn");
        return { sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "fixed", blocks: [], stderr: "", subtype: "success", isError: false,
          apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", compactionEvents: [], qualitySuspect: false,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {} } satisfies WorkerResult;
      },
      waitForCiGreen: async () => "green" as const, fetchPrBody: async () => "PR body", runReview: async () => review("success", "fixed-head"),
      push: () => {}, issues: {} as IssueGateway, ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
      log: (step: string, extra?: Row) => { logged.push({ step, extra }); }, say: () => {}, account: (result: WorkerResult) => result,
      readRedBaseRefreshFacts: async () => ({ behindBy: 5, baseChangedFiles: [KEPT] }),
      updateBranch: async () => { events.push("update-branch"); return { ok: true }; },
      readMainTip: async () => MAIN,
      reproduceFailingTestsOnMerge: async () => await probe({ [KEPT]: "fails", [SHIFTED]: "passes" })(),
    },
  });
  assert.deepEqual([outcome.outcome, outcome.strikes, events], ["fixed", 1, ["spawn"]]);
  const row = logged.find((entry) => entry.step === "refresh.clearance")?.extra;
  assert.deepEqual([row?.arm, row?.refresh, row?.evidence], ["fix-rung", false, "partial"]);
});
