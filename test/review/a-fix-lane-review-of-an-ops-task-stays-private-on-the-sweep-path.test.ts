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
 *
 * W1-T16727: the rung has three review call sites, and the pre-dispatch revalidation and the
 * body-repair re-review take the same conversion as the in-round review.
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

type ReviewSite = "in-round" | "pre-dispatch" | "body-repair";

/** The verdict the rung starts from: its shape picks which review call site runs first. */
function initialReviewFor(site: ReviewSite): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  const base = verdict("failure", false);
  if (site === "in-round") return base;
  const reconstructed = site === "pre-dispatch";
  return {
    ...base,
    reviewerOutcome: reconstructed ? "sweep-reconstructed" : "success",
    criteria: [{
      claim: "c",
      met: false,
      proof: "unit test: proof",
      reason: reconstructed ? "the proof failed" : "matched 1/3 proof keywords",
      proof_exec: reconstructed ? "executed_fail" : "not_executable",
    }],
  };
}

/** Drive the real fix rung to its first review at `site` and return the `task` it handed
 *  `deps.runReview`. With `viaResolver: false` the deps match production's sweep and `rmd fix`: the
 *  contract is resolved before the rung, and no `resolveTaskContractAtHead` is wired. */
async function reviewedTaskFor(
  taskId: string,
  sourcePath: string,
  catalog: "public" | "ops",
  viaResolver = true,
  site: ReviewSite = "in-round",
): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}ops-fixlane-`));
  let reviewed: Record<string, unknown> | undefined;
  let spawns = 0;
  const reviewSites: unknown[] = [];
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
      initialReview: initialReviewFor(site),
      deps: {
        spawn: async () => {
          spawns += 1;
          return workerResult();
        },
        waitForCiGreen: async () => "green",
        runReview: async (args) => {
          reviewed = args.task as unknown as Record<string, unknown>;
          return verdict("success", true);
        },
        push: () => {},
        issues: issueStore(),
        ledgerPath: join(dir, "ledger.ndjson"),
        log: (step, fields) => {
          if (step === "fix.pre_dispatch_review") reviewSites.push(fields?.site ?? "pre-dispatch");
        },
        say: () => {},
        account: (r) => r,
        fetchPrBody: async () => `## Summary\n\nfixture body.\n\nRemudero-Task: ${taskId}\n`,
        updatePrBody: async () => {},
        ...(viaResolver ? { resolveTaskContractAtHead: () => contract } : {}),
      },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(reviewed, `the rung must have run its ${site} review, or nothing below is measured`);
  assert.deepEqual(reviewSites, { "in-round": [], "pre-dispatch": ["pre-dispatch"], "body-repair": ["body-coverage-self-heal"] }[site],
    "the captured task must come from the call site this case names");
  assert.equal(spawns, site === "in-round" ? 1 : 0, "only the in-round review follows a worker round");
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

function assertOpsPrivate(task: Record<string, unknown>, site: ReviewSite): void {
  assert.equal(task.catalog, "ops", `the ${site} review of an ops task must be told its catalog is ops`);
  assert.equal("sourcePath" in task, false, `the ops blob label must not reach the ${site} review`);
}

test("a fix-lane pre-dispatch review of an ops-catalog task drops the ops blob label and keeps catalog ops", async () => {
  for (const label of ["tasks.d/W1-T13785-x.yaml", "tasks.yaml"]) {
    assertOpsPrivate(await reviewedTaskFor("W1-T13785", label, "ops", false, "pre-dispatch"), "pre-dispatch");
  }
});

test("a fix-lane body-repair re-review of an ops-catalog task drops the ops blob label and keeps catalog ops", async () => {
  for (const label of ["tasks.d/W1-T13785-x.yaml", "tasks.yaml"]) {
    assertOpsPrivate(await reviewedTaskFor("W1-T13785", label, "ops", false, "body-repair"), "body-repair");
  }
});

test("a fix-lane pre-dispatch review of a core-catalog task keeps its plan sourcePath", async () => {
  for (const site of ["pre-dispatch", "body-repair"] as const) {
    const core = await reviewedTaskFor("W1-T1", "plan/tasks.d/W1-T1-x.yaml", "public", false, site);
    assert.notEqual(core.catalog, "ops", "a core task's review stays public");
    assert.equal(core.sourcePath, "plan/tasks.d/W1-T1-x.yaml");
    // Control: the same site does convert an ops label, so the kept path above is a decision about this task.
    assertOpsPrivate(await reviewedTaskFor("W1-T13785", "tasks.yaml", "ops", false, site), site);
  }
});

test("every fix-lane review of an ops-catalog task carries catalog ops at each call site", async () => {
  for (const site of ["in-round", "pre-dispatch", "body-repair"] as const) {
    for (const viaResolver of [false, true]) {
      assertOpsPrivate(await reviewedTaskFor("W1-T13785", "tasks.d/W1-T13785-x.yaml", "ops", viaResolver, site), site);
    }
  }
});
