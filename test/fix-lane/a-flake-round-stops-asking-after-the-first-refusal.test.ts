/**
 * W1-T19200: a FLAKE round asks GitHub to re-run every failing check of the head, one job at a time. While the workflow run
 * is still active GitHub refuses each of them. On 2026-12-26 two rounds went on after the first refusal and sent 41 and 37
 * requests that could not work.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { WorkerResult } from "#src/lib/worker.js";
import type { Config } from "#src/lib/config.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";
import {
  CHECK_REQUEUE_DEFERRED_STEP, CHECK_REQUEUE_STEP, checkRequeueDeferralsFromLedger, requeuedCheckKeysFromLedger,
  type JobRequeueOutcome,
} from "#test/helpers/sweep-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;
const HEAD = "a5975e7";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const running: JobRequeueOutcome = { kind: "deferred", refusal: "already_running",
  error: "gh: The workflow run containing this job is already running (HTTP 403)" };
const oldAttempt: JobRequeueOutcome = { kind: "deferred", refusal: "not_current_attempt",
  error: "gh: Only jobs from the current attempt can be re-run (HTTP 403)" };

/** One FLAKE round over four failing checks, answered by `answer` in the order GitHub is asked. */
async function flakeRound(answer: (nth: number) => boolean | JobRequeueOutcome) {
  const repo = gitRepo({ kind: "flake-first-refusal" });
  const rows: Row[] = [];
  const asked: string[] = [];
  let waits = 0;
  const review = { state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "failure" } as Run["initialReview"];
  const result = await runFixRung({
    taskId: "W1-T19200", runId: "flake-run", task: { id: "W1-T19200", title: "flake", files: ["src/fix.ts"] },
    prUrl: "https://github.com/acme/remudero/pull/19200", branch: "run-W1-T19200-1", worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review,
    ciFailures: ["1", "2", "3", "4"].map((jobId) => ({ name: `shard ${jobId}`, logTail: "not ok 3 - flaky", jobId })),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async (): Promise<WorkerResult> => ({
        sessionId: "fix-session", costUsd: 1, numTurns: 2, text: "REPORT\nFIX_OUTCOME: FLAKE", blocks: [], stderr: "",
        subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
      }),
      waitForCiGreen: async () => { waits++; return "green"; },
      runReview: async () => ({ ...review, state: "success" }),
      fetchPrBody: async () => "REPORT", push: () => {},
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => rows.push({ step, task_id: "W1-T19200", ...extra }), say: () => {}, account: (r) => r,
      requeueCheck: (failure) => { asked.push(String(failure.jobId)); return answer(asked.length); },
    },
  });
  return { result, rows, asked, waits, steps: (step: string) => rows.filter((row) => row.step === step) };
}

test("W1-T19200 criterion 1: after GitHub says the run is still running, the round sends no further re-run request", async () => {
  const refused = await flakeRound(() => running);
  assert.deepEqual(refused.asked, ["1"]);
  // The live order: the first job restarts the run, so the second is refused.
  const restarted = await flakeRound((nth) => nth === 1 ? true : running);
  assert.deepEqual(restarted.asked, ["1", "2"]);
  assert.equal(restarted.waits, 0, "a round with a deferred check has no verdict to wait for");
});

test("W1-T19200 criterion 2: every check it did not ask for is left deferred, so the sweep still retries it", async () => {
  const h = await flakeRound(() => running);
  assert.deepEqual(h.steps(CHECK_REQUEUE_DEFERRED_STEP).map((row) => [row.job_id, row.refusal, row.refused_with]),
    [["1", "already_running", undefined], ["2", "already_running", "shard 1"], ["3", "already_running", "shard 1"],
      ["4", "already_running", "shard 1"]]);
  assert.deepEqual(h.steps(CHECK_REQUEUE_STEP).map((row) => row.job_id), ["1"], "only a request that was sent has its row");
  assert.deepEqual([...requeuedCheckKeysFromLedger(h.rows)], [], "no check spent its one re-run");
  assert.deepEqual([...checkRequeueDeferralsFromLedger(h.rows)].map(([key, { count }]) => [key, count]),
    ["1", "2", "3", "4"].map((n) => [`${HEAD}@shard ${n}`, 1]));
  assert.equal(h.steps("fix.done")[0]?.flake_claim, "requeue_deferred");
});

test("W1-T19200 criterion 3: accepted requests and any other refusal still let the round ask for every check", async () => {
  const accepted = await flakeRound(() => true);
  assert.deepEqual(accepted.asked, ["1", "2", "3", "4"]);
  assert.equal(accepted.steps("fix.done")[0]?.flake_claim, "confirmed");
  for (const answer of [oldAttempt, false] as const) assert.deepEqual((await flakeRound(() => answer)).asked, ["1", "2", "3", "4"]);
});
