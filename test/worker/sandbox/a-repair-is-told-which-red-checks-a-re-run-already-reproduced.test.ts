import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { checksFailedAgainAfterRerun, type CiFailure } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T20112";
const HEAD = "1228cfd";
const TOLD = "Already re-run at";
type Row = Record<string, unknown>;

const red = (name: string, jobId?: string): CiFailure => ({ name, jobId, logTail: "not ok 1 - reads the newest head" });
/** The rows the sweep writes when it sends one failed job back. */
const sentBack = (check: string, job: string, head = HEAD): Row[] => [
  { step: "sweep.check_requeued", task_id: TASK, pr_number: 25653, head_sha: head, check_name: check, job_id: job, outcome: "attempting" },
  { step: "sweep.check_requeue.dispatched", task_id: TASK, pr_number: 25653, check_name: check, job_id: job },
];
const refused = (check: string, job: string): Row => ({ step: "sweep.check_requeue.deferred", task_id: TASK, pr_number: 25653,
  head_sha: HEAD, check_name: check, job_id: job, outcome: "deferred", refusal: "already_running" });

async function repair(t: TestContext, ciFailures: CiFailure[], history: Row[]) {
  const repo = gitRepo({ kind: "rerun-failed-again", scope: t });
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "failure" } as const;
  const rows = [...history];
  const reruns: string[] = [];
  let prompt = "";
  await runFixRung({
    taskId: TASK, runId: "rerun-failed-again", task: { id: TASK, title: "repair the CI failure", files: ["src/fix.ts"] },
    prUrl: "https://github.com/o/r/pull/25653", branch: `run-${TASK}-1`, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as never,
    budgetUsd: 1, strikeCap: 2, initialReview: { ...review, criteria: [] }, ciFailures,
    progressDecision: { verdict: "continue", reason: "sweep admitted a fix" },
    reviewBase: { owner: "o", repo: "r", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async (args) => { prompt = args.prompt; return workerResult({ costUsd: 0, text: "REPORT\nFIX_OUTCOME: FLAKE" }); },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, criteria: [] }),
      fetchPrBody: async () => "REPORT", push: () => {},
      issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, task_id: TASK, ...extra }); },
      say: () => {}, account: (result) => result,
      requeueCheck: (failure) => { reruns.push(failure.name); return true; },
    },
  });
  const done = rows.findLast((row) => row.step === "fix.done");
  return { told: prompt.split("\n").filter((line) => line.startsWith(TOLD)), prompt, reruns, claim: done?.flake_claim };
}

test("a repair is told which red checks a re-run already reproduced", async (t) => {
  const { told } = await repair(t, [red("ci-shard (1/8)", "202"), red("rule-checks", "300")], sentBack("ci-shard (1/8)", "101"));
  assert.equal(told.length, 1);
  assert.ok(told[0]!.includes(HEAD) && told[0]!.includes('"ci-shard (1/8)"'), told[0]);
  assert.ok(!told[0]!.includes("rule-checks"), "a check that nobody re-ran is not named");
  assert.ok(!told[0]!.includes("flake-screen"));
});

test("a repair of flake-screen is told that an unreliable new test is its own defect", async (t) => {
  const { told } = await repair(t, [red("flake-screen", "163451722273")], sentBack("flake-screen", "163443892159"));
  assert.match(told[0] ?? "", /a test that fails there only sometimes is this pull request's own defect/);
});

test("only a newer job of a check that was re-run counts as failed again", () => {
  const failures = [red("ci-shard (1/8)", "202")];
  const names = (lines: Row[], found = failures) => checksFailedAgainAfterRerun(lines, HEAD, found).map((failure) => failure.name);
  assert.deepEqual(names(sentBack("ci-shard (1/8)", "101")), ["ci-shard (1/8)"]);
  assert.deepEqual(names([]), [], "nobody re-ran it");
  assert.deepEqual(names(sentBack("ci-shard (1/8)", "202")), [], "the red is the job that was sent back, so its re-run has no result yet");
  assert.deepEqual(names(sentBack("ci-shard (1/8)", "101", "adf658f")), [], "another head");
  assert.deepEqual(names(sentBack("ci-shard (1/8)", "101"), [red("ci-shard (1/8)")]), [], "a red with no job id");
  assert.deepEqual(names([...sentBack("ci-shard (1/8)", "101"), refused("ci-shard (1/8)", "101")]), [], "GitHub refused the re-run");
  assert.deepEqual(names([...sentBack("ci-shard (1/8)", "101"),
    { step: "fix.flake_requeue_failed", head_sha: HEAD, check_name: "ci-shard (1/8)", reason: "HTTP 500" }]), [], "the request failed");
});

test("a FLAKE answer on a check that nobody re-ran still gets its one re-run", async (t) => {
  const { told, reruns, claim } = await repair(t, [red("ci-shard (1/8)", "202")], []);
  assert.deepEqual(told, []);
  assert.deepEqual(reruns, ["ci-shard (1/8)"]);
  assert.equal(claim, "confirmed");
});
