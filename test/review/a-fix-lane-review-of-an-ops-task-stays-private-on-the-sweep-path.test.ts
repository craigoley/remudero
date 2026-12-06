/**
 * W1-T16219 — a fix-lane review of an ops-catalog task stays private on the sweep path.
 *
 * THE DEFECT (OBSERVED 2026-12-05, core #21723 #21738 #21743): the sweep and `rmd fix` wire no
 * `resolveTaskContractAtHead`, so the task handed to the in-round review is the plan's own record,
 * whose ONLY ops marker is its "tasks.d/<file>" blob label. W1-T13958's `withoutOpsCatalogSource`
 * dropped that label and with it the ops fact, so runReview saw `catalog: undefined` and posted the
 * public verdict body, inline review notes and follow-ups for a private task (W1-T12207). Lane
 * reviews of the same PRs posted the ops body.
 *
 * THE FIX: dropping the label keeps the fact — an ops task reaches the review with `catalog: "ops"`.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import { observePromisedFollowUps, type ReviewVerdict } from "#src/lib/review.js";
import type { CatalogTaskContract } from "#src/lib/task-lookup.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 };

function workerResult(): WorkerResult {
  return {
    sessionId: "s",
    costUsd: 0,
    numTurns: 0,
    text: "fixed",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "default",
    effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
  };
}

function verdict(state: "success" | "failure", met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state,
    criteria: [{ claim: "c", met, proof: "proof", reason: met ? "" : "not close enough", proof_exec: "not_executable" }],
    testTheater: false,
    summary: state === "success" ? "all criteria met" : "unmet criteria",
    floorDegraded: false,
    capped: false,
    keywordOnly: false,
    planOnly: false,
    headSha: "sha-1",
    reviewerOutcome: "success",
  };
}

function issueStore(): IssueGateway {
  return { create: () => "https://github.com/acme/remudero/issues/1", listOpen: (): OpenIssue[] => [], comment: () => {} };
}

/** Drive ONE strike of the real fix rung and return the `task` it handed `deps.runReview`. With
 *  `viaResolver: false` the deps match production's sweep and `rmd fix`: the contract is resolved
 *  before the rung, and no `resolveTaskContractAtHead` is wired. */
async function reviewedTaskFor(
  taskId: string,
  sourcePath: string,
  catalog: "public" | "ops",
  viaResolver = true,
): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}ops-fixlane-`));
  let reviewed: Record<string, unknown> | undefined;
  try {
    const contract: CatalogTaskContract = {
      criteria: [{ claim: "the head-resolved criterion", proof: "unit test: head" }],
      taskId,
      taskDeclaredFiles: ["src/x.ts"],
      taskCatalog: catalog,
      source: `plan at headsha task ${taskId} (1 criteria)`,
    };
    await runFixRung({
      taskId,
      runId: `${taskId}-1730000000000`,
      task: { id: taskId, title: "an in-round review", files: ["src/x.ts"], sourcePath } as never,
      prUrl: "https://github.com/acme/remudero/pull/3",
      branch: `run-${taskId}-1730000000000`,
      worktreePath: join(dir, "wt"),
      initialSessionId: "session-0",
      mount: MOUNT,
      settingsFile: join(dir, "settings.json"),
      config: {} as Config,
      budgetUsd: 10,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: join(dir, "wt"), reviewerMount: MOUNT },
      strikeCap: 2,
      initialReview: verdict("failure", false),
      deps: {
        spawn: async () => workerResult(),
        waitForCiGreen: async () => "green",
        runReview: async (args) => {
          reviewed = args.task as unknown as Record<string, unknown>;
          return verdict("success", true);
        },
        push: () => {},
        issues: issueStore(),
        ledgerPath: join(dir, "ledger.ndjson"),
        log: () => {},
        say: () => {},
        account: (r) => r,
        fetchPrBody: async () => `## Summary\n\nfixture body.\n\nRemudero-Task: ${taskId}\n`,
        ...(viaResolver ? { resolveTaskContractAtHead: () => contract } : {}),
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(reviewed, "the rung must have run its in-round review, or nothing below is measured");
  return reviewed;
}

test("W1-T16219 criterion 1: a sweep-path fix-lane review of an ops task labelled by its tasks.d shard is told its catalog is ops", async () => {
  const shard = await reviewedTaskFor("W1-T13785", "tasks.d/W1-T13785-x.yaml", "ops", false);
  assert.equal(shard.catalog, "ops", "the ops blob label was the only marker; dropping it must not make the task public");
  assert.equal("sourcePath" in shard, false, "the ops blob label still never reaches the core-head reader (W1-T13958)");
});

test("W1-T16219 criterion 2: a sweep-path fix-lane review of an ops task labelled by the tasks.yaml monolith is told its catalog is ops", async () => {
  const monolith = await reviewedTaskFor("W1-T13786", "tasks.yaml", "ops", false);
  assert.equal(monolith.catalog, "ops", "the ops monolith label marks an ops task too");
  assert.equal("sourcePath" in monolith, false);
});

test("a sweep-path fix-lane review of a core-catalog task carries no ops catalog", async () => {
  const task = await reviewedTaskFor("W1-T1", "plan/tasks.d/W1-T1-x.yaml", "public", false);
  assert.notEqual(task.catalog, "ops", "a core task's review stays public");
  assert.equal(task.sourcePath, "plan/tasks.d/W1-T1-x.yaml");
});
