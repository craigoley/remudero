import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixRoundBaseHead, publishedAdvanceDecision } from "#src/lib/fix-round-base.js";
import type { Config } from "#src/lib/config.js";
import type { CiFailure, RollupCheckEntry } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T15271";
const branch = "run-W1-T15271-1796333405028";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const handedFailure = { name: "test-shard", logTail: "Error: regression read on the round's pushed head" };
const pending: RollupCheckEntry[] = [{ name: handedFailure.name, status: "IN_PROGRESS" }];
const red: RollupCheckEntry[] = [{ name: handedFailure.name, status: "COMPLETED", conclusion: "FAILURE" }];
const worker: WorkerResult = {
  sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "COMMIT_MESSAGE: fix(ci): repair the check",
  blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
  model: mount.model, effort: mount.effort,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
};

test("W1-T15271 criterion 1: matching handed failures authorize the published worktree tip", () => {
  assert.deepEqual(publishedAdvanceDecision({
    snapshotHeadSha: "a", publishedHead: "b", roundBaseSha: "b", handed: { headSha: "b", failureCount: 2 },
  }), { kind: "continue_on_handed_head", headSha: "b" });
});

test("W1-T15271 criterion 2: other published advances still require the existing re-read", () => {
  const snapshotHeadSha = "a";
  const publishedHead = "b";
  const handed = { headSha: publishedHead, failureCount: 2 };
  const rewritten = fixRoundBaseHead({ snapshotHeadSha, startedFromSha: publishedHead, isAncestor: () => false });
  for (const input of [
    { roundBaseSha: "b" },
    { roundBaseSha: "b", handed: { ...handed, headSha: "c" } },
    { roundBaseSha: "b", handed: { ...handed, failureCount: 0 } },
    { roundBaseSha: "c", handed },
    { roundBaseSha: rewritten.baseSha, handed },
  ]) {
    assert.deepEqual(publishedAdvanceDecision({ snapshotHeadSha, publishedHead, ...input }), { kind: "reread" });
  }
});

async function runRound(t: TestContext, options: {
  handoff?: CiFailure[];
  rollup: RollupCheckEntry[];
  keepUnpublished?: boolean;
  closeAfterAdoption?: boolean;
}) {
  const origin = gitRepo({ bare: true, kind: "t15271-origin" });
  const checkout = gitRepo({ branch, kind: "t15271-fix" });
  t.after(() => { checkout.cleanup(); origin.cleanup(); });
  checkout.addRemote("origin", origin.dir);
  checkout.git("push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
  const start = checkout.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const prompts: string[] = [];
  const minedHeads: Array<string | undefined> = [];
  const pushed: string[] = [];
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: start, reviewerOutcome: "ci-log" };
  const outcome = await runFixRung({
    taskId, runId: "FIX-T15271", task: { id: taskId, title: "fixture" }, prUrl: "https://github.com/o/fixture/pull/15271", branch,
    worktreePath: checkout.dir, initialSessionId: "fix-session", mount, settingsFile: join(checkout.dir, "settings.json"),
    config: { root: checkout.dir } as Config, budgetUsd: 5, strikeCap: 2, initialReview: review,
    requiredContexts: [handedFailure.name], ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "o", repo: "fixture", headCheckoutDir: checkout.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    liveRoundHandoff: () => options.handoff && pushed.length === 1
      ? { failure: "check", headSha: pushed[0]!, ciFailures: options.handoff } : undefined,
    deps: {
      spawn: async ({ prompt }) => {
        prompts.push(String(prompt));
        checkout.git("commit", "--quiet", "--allow-empty", "-m", `fix(ci): repair check ${prompts.length}`);
        return worker;
      },
      harnessCommitForShellLessWorker: () => 1,
      readLiveState: async () => ({ ok: true, state: options.closeAfterAdoption &&
        rows.some(row => row.step === "fix.evidence_head_adopted") ? "CLOSED" : "OPEN" }),
      readCiRollup: async () => pushed.length ? options.rollup : pending,
      fetchCiFailures: async (_url, sha) => { minedHeads.push(sha); return [handedFailure]; },
      waitForCiGreen: async () => {
        if (pushed.length === 1 && options.keepUnpublished) {
          checkout.git("commit", "--quiet", "--allow-empty", "-m", "fix(ci): retained local work");
        }
        return { state: pushed.length === 2 ? "green" : options.handoff ? "timeout" : "red", sha: pushed.at(-1) };
      },
      runReview: async () => ({ ...review, state: "success", headSha: pushed.at(-1)! }),
      fetchPrBody: async () => `## Summary\n\nfixture\n\nRemudero-Task: ${taskId}\n`,
      push: () => {
        checkout.git("push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
        pushed.push(checkout.git("rev-parse", "HEAD"));
      },
      readHeadShaForProvenance: () => pushed.at(-1) ?? start,
      readRemoteBranchHead: async () => origin.git("rev-parse", `refs/heads/${branch}`),
      issues: { create: () => assert.fail("unexpected escalation") },
      ledgerPath: join(checkout.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, ...fields }), say: () => {}, account: result => result,
    },
  });
  return { outcome, rows, start, prompts, pushed, minedHeads };
}

test("a live check hand-off continues on its own pushed head while the rollup is pending", async (t) => {
  const round = await runRound(t, { handoff: [handedFailure], rollup: pending });
  const [head, fixed] = round.pushed;
  assert.ok(head);
  assert.deepEqual(round.rows.filter(row => row.step === "fix.evidence_head_adopted"), [{
    step: "fix.evidence_head_adopted", head_sha: round.start, current_head_sha: head,
    red_checks: [handedFailure.name], source: "live_round_handoff",
  }]);
  assert.deepEqual(round.rows.filter(row => row.step === "fix.dispatch").map(row => row.head_sha), [round.start, head]);
  assert.match(round.prompts[1]!, /regression read on the round's pushed head/);
  assert.deepEqual(round.minedHeads, []);
  assert.equal(round.outcome.review.headSha, fixed);
  assert.equal(round.outcome.outcome, "fixed");
});

test("a hand-off with no enclosed failures reads checks at the handed commit", async (t) => {
  await withGhShim([
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [] }) },
    { when: "/status", stdout: JSON.stringify({ statuses: [{ context: handedFailure.name, state: "failure" }] }) },
  ], async shim => {
    const round = await runRound(t, { handoff: [], rollup: pending });
    const head = round.pushed[0];
    assert.ok(head);
    assert.ok(shim.calls().some(call => call.includes(`commits/${head}/check-runs`)));
    assert.ok(shim.calls().some(call => call.includes(`commits/${head}/status`)));
    assert.deepEqual(round.minedHeads, []);
    assert.deepEqual(round.rows.filter(row => row.step === "fix.evidence_head_adopted")
      .map(row => [row.current_head_sha, row.source, row.red_checks]), [[head, "live_round_handoff", [handedFailure.name]]]);
    assert.equal(round.outcome.outcome, "fixed");
  });
});

test("the continued head still runs the live-state fence before another dispatch", async (t) => {
  const round = await runRound(t, { handoff: [handedFailure], rollup: pending, closeAfterAdoption: true });
  assert.equal(round.outcome.outcome, "stood_down");
  assert.equal(round.outcome.review.headSha, round.pushed[0]);
  assert.deepEqual(round.rows.filter(row => row.step === "fix.stood_down").map(row => row.site), ["rung.strike"]);
  assert.equal(round.prompts.length, 1);
});

test("an unhanded advance still uses the ordinary re-read and records the reason for standing down", async (t) => {
  const stillPending = await runRound(t, { rollup: pending });
  assert.equal(stillPending.outcome.review.headSha, stillPending.start);
  assert.deepEqual(stillPending.rows.filter(row => row.step === "fix.evidence_head_superseded")
    .map(row => [row.current_head_sha, row.adoption_declined]), [[stillPending.pushed[0], "rollup_not_red"]]);
  assert.equal(stillPending.prompts.length, 1);

  const nowRed = await runRound(t, { rollup: red });
  assert.deepEqual(nowRed.minedHeads, [nowRed.pushed[0], nowRed.pushed[0]]);
  assert.deepEqual(nowRed.rows.filter(row => row.step === "fix.evidence_head_adopted").map(row => row.current_head_sha),
    [nowRed.pushed[0]]);
  assert.equal(nowRed.prompts.length, 2);
});

test("a retained unpublished tip still stands down even when the published head was handed", async (t) => {
  const round = await runRound(t, { handoff: [handedFailure], rollup: red, keepUnpublished: true });
  assert.equal(round.outcome.review.headSha, round.start);
  assert.deepEqual(round.rows.filter(row => row.step === "fix.evidence_head_superseded")
    .map(row => [row.current_head_sha, row.adoption_declined]), [[round.pushed[0], "not_ci_evidence"]]);
  assert.equal(round.prompts.length, 1);
});
