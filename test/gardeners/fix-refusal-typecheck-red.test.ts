import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { typecheckPartialRepair } from "#src/lib/merge-probe.js";
import { branch, fixture, prUrl, taskId } from "#test/helpers/fix-preflight-round.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const path = "test/review/preview-close.test.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

// The Promise<void> stop callback from the recorded preview regression, exercised on an unstarted server.
const preview = `import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";

function loopback(): { stop: () => Promise<void> } {
  const live = createServer();
  return {
    stop: () => new Promise((resolve) => live.close(resolve)),
  };
}

test("stopping an unstarted preview rejects", async () => {
  await assert.rejects(loopback().stop(), { code: "ERR_SERVER_NOT_RUNNING" });
});
`;

async function replay(t: TestContext, secondError = false) {
  const fx = fixture(t);
  fx.write(path, preview + (secondError ? "export const other: number = 'still broken';\n" : ""));
  fx.repo.git("add", "--", path);
  fx.repo.git("commit", "-qm", "test(review): replay the preview close callback");
  fx.repo.git("push", "-q", "origin", branch);
  const start = fx.remoteHead();
  const ports = { testSlot: { dir: join(fx.repo.dir, "state", "slots"), slots: 1, waitBoundMs: 1000,
    load: () => ({ cores: 4, load1: 0 }), memoryHeadroom: () => undefined } };
  const original = await typecheckPartialRepair(fx.repo.dir, start, ports);
  assert.equal(original.outcome, "fails");
  const diagnostic = original.text.split("\n").find(line => line.includes("error TS2345:"));
  assert.ok(diagnostic?.startsWith(`${path}(`));
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pushes: string[] = [];
  let spawns = 0;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "CI is red",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: start, reviewerOutcome: "ci-log" };
  const result = await runFixRung({
    taskId, runId: "preview-close-replay", task: { id: taskId, title: "repair the preview", files: [path] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount, settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review, partialRepairTypecheck: ports,
    ciFailures: [{ name: "ci-shard (1/8)", logTail: `##[error]${diagnostic}\n##[error]Process completed with exit code 1.` }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        spawns++;
        fx.write(path, preview.replace("(resolve) => live.close(resolve)",
          "(resolve, reject) => live.close(error => error ? reject(error) : resolve())") + "export const other: number = 42;\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(test): repair the original check", blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        };
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (_dir, ref, sha, lease) => {
        assert.equal(lease, start);
        assert.equal(sha, fx.repo.git("rev-parse", "HEAD"));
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
  return { ...fx, start, spawns, pushes, rows, result };
}

test("W1-T16940: fix_refusal:typecheck-red is prevented, not retried", async t => {
  const run = await replay(t);
  assert.equal(run.spawns, 0);
  assert.equal(run.result.strikes, 0);
  assert.equal(run.rows.some(row => row.step === "fix.dispatch" || row.step === "fix.commit_refused"), false);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
  assert.match(run.repo.git("show", `${run.remoteHead()}:${path}`), /live\.close\(error => error \? reject\(error\) : resolve\(\)\)/);
});

test("W1-T16940: a failure the remedy does not heal still gets its fix round", async t => {
  const run = await replay(t, true);
  assert.equal(run.spawns, 1);
  assert.equal(run.result.strikes, 1);
  assert.equal(run.rows.filter(row => row.step === "fix.dispatch").length, 1);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
});
