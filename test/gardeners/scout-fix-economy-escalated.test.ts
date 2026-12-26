import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T19151: an economy round that rightly reported a flake pushes nothing, and was counted as a failed round.

type Row = { step: string } & Record<string, unknown>;
type Run = Parameters<typeof runFixRung>[0];
const LUNA = "gpt-6-luna";
const HEAD = "2e2dbad7aa";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const stepUpMount = loadMounts(mountsPath(REPO_ROOT)).step_up;

/** One real rung on an economy-first worker; the next call reads the rows this one wrote. */
async function rung(rows: Row[], text: string, requeue: "green" | "deferred" | "refuted") {
  const root = gitRepo({ kind: "t19151-flake" }).dir;
  const spawns: SpawnWorkerArgs[] = [];
  const start = rows.length;
  const review = {
    state: "failure", criteria: [], testTheater: false, summary: "red", floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha: HEAD, reviewerOutcome: "failure",
  } as Run["initialReview"];
  const worker: WorkerResult = {
    sessionId: "fix-session", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: LUNA, routedModel: LUNA,
    servedModel: LUNA, effort: "high", provider: "codex", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
  await runFixRung({
    taskId: "unfiled", runId: `flake-run-${start}`, task: { id: "unfiled", title: "flake", files: ["src/fix.ts"] },
    prUrl: "https://github.com/o/r/pull/42", branch: "fixture", worktreePath: root, initialSessionId: "", mount, stepUpMount,
    settingsFile: join(root, "settings.json"), config: { root, workerProviders: { enabled: ["claude", "codex"], harnessCommitsFix: true } } as Config,
    budgetUsd: 1, strikeCap: 1, initialReview: review,
    ciFailures: [{ name: "ci", logTail: "not ok 3 - flaky", jobId: "123" }],
    reviewBase: { owner: "o", repo: "r", headCheckoutDir: root, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture next round" }),
      spawn: async (args) => {
        spawns.push(args);
        args.economyFirst?.onDecision?.("economy-first");
        args.onSelectionAssignment?.({ selected: { provider: "codex", model: LUNA, effort: "high" },
          requested: { model: "sonnet" }, candidates: [], routing: {} } as never);
        return { ...worker, selectedModel: LUNA } as WorkerResult;
      },
      requeueCheck: () => requeue === "deferred"
        ? { kind: "deferred", refusal: "already_running", error: "the run is in flight" } : true,
      waitForCiGreen: async () => requeue === "green" ? "green" : "red",
      runReview: async () => ({ ...review, state: "success" }),
      fetchPrBody: async () => "", fetchPrDiffFiles: async () => [], push: () => {},
      issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => rows, readFixRoutingRows: async () => [...rows],
      log: (step, fields) => { rows.push({ ts: new Date().toISOString(), task_id: "unfiled",
        repair_pr_url: "https://github.com/o/r/pull/42", ...fields, step }); },
      say: () => {}, account: (result) => result,
    },
  });
  return { spawns, rows: rows.slice(start) };
}

const escalations = (rows: Row[]) => rows.filter(row => row.step === "fix.economy_escalated");

test("W1-T19151: fix.economy_escalated no longer recurs", async () => {
  for (const [requeue, claim] of [["deferred", "requeue_deferred"], ["green", "confirmed"]] as const) {
    const rows: Row[] = [];
    const flake = await rung(rows, "REPORT\nFIX_OUTCOME: FLAKE", requeue);
    assert.equal(flake.rows.find(row => row.step === "fix.done")?.flake_claim, claim);

    const next = await rung(rows, "REPORT\nFIX_OUTCOME: FLAKE", requeue);
    assert.equal(next.spawns[0]?.economyFirst?.codexCapability, "economy", claim);
    assert.deepEqual(escalations(next.rows), [], claim);
  }
});

test("W1-T19151: the symptom is still recorded when its failure occurs", async () => {
  const rows: Row[] = [];
  await rung(rows, "REPORT\nFIX_OUTCOME: FLAKE", "deferred");
  // The rerun reproduces the red, so the economy round's flake claim was wrong: that round did fail.
  const wrong = await rung(rows, "REPORT\nFIX_OUTCOME: FLAKE", "refuted");
  const failed = wrong.rows.find(row => row.step === "fix.done");
  assert.equal(failed?.flake_claim, "refuted");

  const next = await rung(rows, "REPORT\nFIX_OUTCOME: FLAKE", "refuted");
  assert.equal(next.spawns[0]?.economyFirst, undefined);
  assert.deepEqual(escalations(rows).map(row => [row.failed_round_id, row.from_model]), [[failed?.round_id, LUNA]]);
});
