import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { failureEvidenceOf, type FixProgressInput } from "#src/lib/fix-progress-judge.js";
import type { CiFailure } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T15464";
const branch = `run-${taskId}-1`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const claim = "the repair covers the whole input range";
const lint = { name: "Lint", logTail: "Error: unused import" };
const typecheck = { name: "Typecheck", logTail: "Error: unexpected value type" };

type RoundCi = { state: "red" | "timeout"; failure: CiFailure } | { state: "green"; reviewPasses: boolean };

async function runRounds(t: TestContext, rounds: readonly RoundCi[]) {
  const repo = gitRepo({ scope: t, branch });
  const initialHead = repo.git("rev-parse", "HEAD");
  const initialReview: Parameters<typeof runFixRung>[0]["initialReview"] = {
    state: "failure", criteria: [], summary: "required checks red", headSha: initialHead,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    reviewerOutcome: "sweep-reconstructed-ci-log",
  };
  const rows: Record<string, unknown>[] = [];
  const judgments: FixProgressInput[] = [];
  const minedHeads: Array<string | undefined> = [];
  const pushedHeads: string[] = [];
  let pushedHead = initialHead;
  let round = 0;
  const currentCi = () => rounds[round - 1]!;
  const outcome = await runFixRung({
    taskId, task: { id: taskId, title: "fix round CI evidence", files: ["repair.txt"] },
    runId: "fix-ci-evidence", prUrl: "https://github.com/acme/remudero/pull/1", branch,
    worktreePath: repo.dir, initialSessionId: "implementer", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 5, strikeCap: rounds.length, initialReview,
    ciFailures: [{ name: "Build", logTail: "Error: build failed" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        assert.ok(++round <= rounds.length, "the rung dispatched an unexpected extra round");
        if (currentCi().state === "green") {
          writeFileSync(join(repo.dir, "repair.txt"), `repair ${round}\n`);
          repo.git("add", "repair.txt");
          repo.git("commit", "-qm", `fix: repair input handling in round ${round}`);
        }
        return {
          sessionId: `fix-${round}`, costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "",
          subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: mount.model, effort: mount.effort, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      commitsAhead: () => 1,
      worktreeHasUncommittedChanges: () => false,
      harnessCommitForShellLessWorker: () => 1,
      push: () => {
        pushedHead = repo.git("rev-parse", "HEAD");
        pushedHeads.push(pushedHead);
        return { fixRoundPushedHead: pushedHead };
      },
      readLiveState: async () => ({ ok: true, state: "OPEN", headSha: pushedHead }),
      readRemoteBranchHead: async () => pushedHead,
      readHeadShaForProvenance: () => pushedHead,
      waitForCiGreen: async () => ({ state: currentCi().state, sha: pushedHead }),
      fetchCiFailures: async (_url, sha) => {
        minedHeads.push(sha);
        const ci = currentCi();
        assert.ok(ci.state !== "green");
        return [ci.failure];
      },
      fetchPrBody: async () => "Fix round fixture",
      fetchPrDiffFiles: async () => ["repair.txt"],
      runReview: async () => {
        const ci = currentCi();
        assert.ok(ci.state === "green");
        const met = ci.reviewPasses;
        return { ...initialReview, headSha: pushedHead, state: met ? "success" : "failure", reviewerOutcome: "success",
          criteria: [{ claim, met, proof: "", proof_exec: "not_executable", reason: met ? "covered" : "missing edge case" }] };
      },
      fixProgressJudge: async (input) => {
        judgments.push(input);
        return { verdict: "continue", reason: "the fixture permits the next round" };
      },
      issues: { create: () => assert.fail("unexpected escalation"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step, extra) => rows.push({ step, ...extra }),
      say: () => {},
      account: (result) => result,
    },
  });
  assert.equal(outcome.outcome, "fixed", outcome.reason);
  const dispatches = rows.filter(row => row.step === "fix.dispatch");
  assert.equal(dispatches.length, rounds.length);
  return { dispatches, judgments, minedHeads, pushedHeads };
}

test("W1-T15464 criterion 1: green CI clears the failure evidence carried into review", async (t) => {
  const { dispatches, judgments, minedHeads, pushedHeads } = await runRounds(t, [
    { state: "red", failure: lint },
    { state: "green", reviewPasses: false },
    { state: "green", reviewPasses: true },
  ]);
  assert.deepEqual(minedHeads, [pushedHeads[0]]);
  const reviewDispatch = dispatches[2]!;
  assert.equal(reviewDispatch.mode, "reviewer-unmet");
  assert.equal(reviewDispatch.head_sha, pushedHeads[1]);
  const reviewJudgment = judgments.find(input => input.headSha === pushedHeads[1]);
  assert.ok(reviewJudgment);
  assert.deepEqual(reviewJudgment.currentRed, [`review:${claim}`]);
  assert.deepEqual({
    dispatchedFailures: reviewDispatch.ci_failures,
    judgedFailures: reviewJudgment.failureEvidence,
  }, {
    dispatchedFailures: [],
    judgedFailures: failureEvidenceOf([]),
  });
});

test("W1-T15464 criterion 2: red and timed-out CI refresh the check carried into the next round", async (t) => {
  const { dispatches, judgments, minedHeads, pushedHeads } = await runRounds(t, [
    { state: "red", failure: lint },
    { state: "timeout", failure: typecheck },
    { state: "green", reviewPasses: true },
  ]);
  assert.deepEqual(minedHeads, pushedHeads.slice(0, 2));
  for (const [index, failure] of [lint, typecheck].entries()) {
    const dispatch = dispatches[index + 1]!;
    assert.equal(dispatch.mode, "ci-log");
    assert.deepEqual(dispatch.ci_failures, [
      { check: failure.name, excerpt: failure.logTail, signature: failure.logTail, tests: [], tail_source: null },
    ]);
    const judgment = judgments.find(input => input.currentRed.includes(failure.name));
    assert.ok(judgment);
    assert.equal(judgment.headSha, pushedHeads[index]);
    assert.deepEqual(judgment.currentRed, [failure.name]);
    assert.deepEqual(judgment.failureEvidence?.checks?.map(check => [check.check, check.excerpt]), [
      [failure.name, failure.logTail],
    ]);
  }
});
