import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { testsReproducedAcrossJobs } from "#src/lib/base-reproduction.js";
import type { CiFailure } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T19957";
const HEAD = "a5975e7";
const TITLE = "maps the failed assertion";
const FILE = "test/source-map.test.ts";
const WARNING = "Separate machines already reproduced these failed tests";

function red(name: string, jobId?: string, title = TITLE, file = FILE, line = 1): CiFailure {
  return { name, jobId, logTail: `not ok 1 - ${title}\n  ---\n  location: '/home/runner/work/remudero/remudero/${file}:${line}:1'\n  ...` };
}

async function repair(t: TestContext, ciFailures: CiFailure[], ci: "red" | "green" = "green", refuted = false) {
  const repo = gitRepo({ kind: "cross-job-failure", scope: t });
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "failure" } as const;
  const rows: Record<string, unknown>[] = refuted
    ? [{ step: "fix.done", task_id: TASK, head_sha: HEAD, fix_outcome: "FLAKE", flake_claim: "refuted" }]
    : [];
  const reruns: string[] = [];
  let prompt = "", waits = 0, pushes = 0;
  const result = await runFixRung({
    taskId: TASK, runId: "cross-job-failure", task: { id: TASK, title: "repair the CI failure", files: ["src/fix.ts"] },
    prUrl: "https://github.com/o/r/pull/10400", branch: "run-W1-T19957-1", worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as never,
    budgetUsd: 1, strikeCap: 2, initialReview: { ...review, criteria: [] }, ciFailures,
    progressDecision: { verdict: "continue", reason: "sweep admitted a fix" },
    reviewBase: { owner: "o", repo: "r", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async args => {
        prompt = args.prompt;
        return workerResult({ costUsd: 0, text: "REPORT\nFIX_OUTCOME: FLAKE" });
      },
      waitForCiGreen: async () => { waits++; return ci; },
      runReview: async () => ({ ...review, criteria: [] }),
      fetchPrBody: async () => "REPORT",
      push: () => { pushes++; },
      issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, task_id: TASK, ...extra }); },
      say: () => {}, account: result => result,
      requeueCheck: failure => { reruns.push(failure.name); return true; },
    },
  });
  assert.ok(prompt.includes("FIX_OUTCOME: FLAKE"), "the worker received a repair prompt");
  return { prompt, reruns, waits, pushes, result, claim: rows.findLast(row => row.step === "fix.done")?.flake_claim };
}

const separateJobs = [
  red("ci-shard (1/8)", "123"),
  red("coverage-shard (7/12)", "456", TITLE, FILE, 9),
];

test("W1-T19957 criterion 1: a test that failed in two separate jobs is named as reproduced in the repair prompt", async t => {
  const { prompt } = await repair(t, separateJobs);
  const lines = prompt.split("\n").filter(line => line.startsWith(WARNING));
  assert.equal(lines.length, 1);
  for (const evidence of [HEAD, TITLE, FILE, ...separateJobs.map(job => job.name),
    "not a flake", "real fix", "NEEDS_SCOPE", "BASE_RED"]) {
    assert.ok(lines[0]!.includes(evidence), evidence);
  }
});

test("W1-T19957 criterion 2: one job, different tests or the same job twice prove nothing", async t => {
  const first = separateJobs[0]!;
  for (const failures of [
    [first],
    [first, red("other title", "456", "another assertion")],
    [first, red("other file", "456", TITLE, "test/other.test.ts")],
    [first, red("same job alias", first.jobId)],
    [first, red("unknown job")],
    [first, { name: "no location", jobId: "456", logTail: `not ok 1 - ${TITLE}` }],
  ]) {
    assert.deepEqual(testsReproducedAcrossJobs(failures), []);
  }
  const { prompt } = await repair(t, [first, red("same job alias", first.jobId)]);
  assert.ok(!prompt.includes(WARNING));
});

test("W1-T19957 criterion 3: a FLAKE answer on a test named that way is still rerun once", async t => {
  const { prompt, reruns, waits, pushes, result, claim } = await repair(t, separateJobs);
  assert.ok(prompt.includes(WARNING));
  assert.deepEqual(reruns, separateJobs.map(job => job.name));
  assert.equal(waits, 1);
  assert.equal(pushes, 0);
  assert.equal(claim, "confirmed");
  assert.equal(result.reason, "flake-confirmed");
});

test("a refuted claim takes precedence over cross-job evidence in the repair prompt", async t => {
  const { prompt, reruns, waits, pushes, claim } = await repair(t, separateJobs, "red", true);
  assert.match(prompt, /this red reproduced on a rerun/);
  assert.ok(!prompt.includes(WARNING));
  assert.deepEqual(reruns, []);
  assert.equal(waits, 0);
  assert.equal(pushes, 0);
  assert.equal(claim, "repeated");
});
