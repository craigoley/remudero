import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { growthRows, scanClockSignatures } from "#scripts/clock-signature-ratchet.mjs";
import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

test("W1-T16948: a failure the remedy does not heal still gets its fix round", async (t) => {
  const taskId = "W1-T16948";
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t, branch });
  const file = "src/wipe-test-cadence-child.ts";
  mkdirSync(join(repo.dir, "src"));
  // The rule-checks failure at 0296bb91b0ee on PR #21304 came from this Date constructor.
  writeFileSync(join(repo.dir, file), "export const dateReader = (firedAt: number) => ({ now: () => new Date(firedAt) });\n");
  repo.git("add", file);
  repo.git("commit", "-qm", "add a date constructor to the cadence child");
  const headSha = repo.git("rev-parse", "HEAD");
  const grown = growthRows(scanClockSignatures(repo.dir), {});
  assert.deepEqual(grown.map(({ key, row }: { key: string; row: unknown }) => ({ key, row })), [
    { key: file, row: { legacy: 0, dateNow: 0, newDate: 1 } },
  ]);

  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120_000 } as const;
  const review = {
    state: "failure" as const, criteria: [], summary: "required checks red", headSha,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    reviewerOutcome: "sweep-reconstructed-ci-log",
  };
  const dispatches: Record<string, unknown>[] = [];
  let workers = 0;
  const outcome = await runFixRung({
    taskId, task: { id: taskId, title: "repair the red", files: [file] }, runId: "clock-census-replay",
    prUrl: "https://github.com/acme/remudero/pull/21304", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 5, strikeCap: 1, initialReview: review,
    ciFailures: [{
      name: "rule-checks",
      logTail: `test at test/clock-signature-census.test.ts:1:2625\n${file}: newDate 1 > baseline 0`,
    }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        workers++;
        return {
          sessionId: "fixed", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: mount.model, effort: mount.effort,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      commitsAhead: () => 1, worktreeHasUncommittedChanges: () => false, harnessCommitForShellLessWorker: () => 1,
      push: () => ({ fixRoundPushedHead: headSha }), readRemoteBranchHead: async () => headSha,
      readHeadShaForProvenance: () => headSha, readLiveState: async () => ({ ok: true, state: "OPEN", headSha }),
      waitForCiGreen: async () => "green", fetchPrBody: async () => "Fix round fixture",
      fetchPrDiffFiles: async () => [file], runReview: async () => ({ ...review, state: "success", reviewerOutcome: "success" }),
      issues: { create: () => assert.fail("unexpected escalation"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => [],
      log: (step, fields) => { if (step === "fix.dispatch") dispatches.push({ ...fields }); },
      say: () => {}, account: (result) => result,
    },
  }, fixCommandHost());
  assert.equal(workers, 1);
  assert.equal(outcome.strikes, 1);
  assert.deepEqual(dispatches.map(({ mode, head_sha }) => ({ mode, head_sha })), [{ mode: "ci-log", head_sha: headSha }]);
});
