import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { branch, fixture, prUrl, source, taskId, typedTest } from "#test/helpers/fix-preflight-round.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

async function repairRound(t: TestContext, repair: "green" | "suite-red" | "type-red" | "unread") {
  const fx = fixture(t);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  let checks = 0;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  await runFixRung({
    taskId, runId: "typecheck-refusal-repair", task: { id: taskId, title: "repair the check", files: [source, typedTest] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial",
    mount: { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 },
    settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review,
    partialRepairTypecheck: {
      // The production compiler child can time out after reporting a red on the earlier candidate.
      ...(repair === "unread" ? { typecheck: async () => ++checks === 1
        ? { status: 1, output: `${typedTest}(1,14): error TS2322: number is not assignable to string`, timedOut: false }
        : { status: null, output: "", timedOut: true } } : {}),
      testSlot: { dir: join(fx.repo.dir, "state", "slots"), slots: 1, waitBoundMs: 1000,
        load: () => ({ cores: 4, load1: 0 }), memoryHeadroom: () => undefined },
    },
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir,
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } },
    deps: {
      spawn: async args => {
        prompts.push(args.prompt);
        assert.ok(prompts.length <= 2, "only one repair turn is admitted");
        const repaired = prompts.length === 2;
        fx.write(typedTest, `export const reviewed: string = ${repaired && (repair === "green" || repair === "suite-red") ? '"good"' : "42"};\n// turn ${prompts.length}\n`);
        if (repaired && repair === "suite-red") fx.writeSource("broken", 1);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the check", blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        };
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (_dir, ref, sha, lease) => {
        assert.equal(lease, fx.start);
        fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
        pushes.push(sha!);
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: worker => worker,
    },
  }, { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /YOUR COMMIT IS NOT PUSHED YET.*typecheck-red/);
  assert.match(prompts[1]!, /TS2322/);
  return { ...fx, rows, pushes, checks };
}

test("W1-T19810: fix-lane-commit-refused-typecheck-red clears without a person", async t => {
  const run = await repairRound(t, "green");
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.notEqual(run.remoteHead(), run.start);
  assert.deepEqual(run.rows.filter(row => row.step === "fix.typecheck_self_heal").map(row => row.outcome), ["healed"]);
  assert.equal(run.rows.some(row => row.step === "fix.commit_refused"), false);
  assert.match(run.repo.git("show", `${run.remoteHead()}:${typedTest}`), /reviewed: string = "good"/);
});

test("W1-T19810: fix-lane-commit-refused-typecheck-red leaves other blockers held", async t => {
  const run = await repairRound(t, "suite-red");
  assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["affected-suite-red"]);
  assert.deepEqual(run.pushes, []);
  assert.equal(run.remoteHead(), run.start);
});

test("W1-T19810: fix-lane-commit-refused-typecheck-red still refuses while its cause is real", async t => {
  for (const repair of ["type-red", "unread"] as const) {
    const run = await repairRound(t, repair);
    assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused").map(row => row.reason), ["typecheck-red"]);
    assert.deepEqual(run.rows.filter(row => row.step === "fix.typecheck_self_heal").map(row => row.outcome), ["still-red"]);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.remoteHead(), run.start);
    if (repair === "unread") assert.equal(run.checks, 2, "the repair was rechecked and timed out");
  }
});
