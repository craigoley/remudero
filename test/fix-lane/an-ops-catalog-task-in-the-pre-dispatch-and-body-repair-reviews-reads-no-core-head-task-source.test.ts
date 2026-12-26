/**
 * W1-T16728: the pre-dispatch revalidation and the body-coverage repair each hand `deps.runReview` the
 * rung's task. W1-T13958 stripped the ops catalog's blob label ("tasks.d/<file>") from the in-round review
 * only, so these two reviews still read a core-head task source for an ops task ("promise source
 * unavailable"). Both now go through `withoutOpsCatalogSource`; a core task keeps its plan/tasks.d
 * sourcePath (invariant core-task-source-kept).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Site = "pre-dispatch" | "body-repair";
type RungReview = ReviewVerdict & { headSha: string; reviewerOutcome: string };

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 } as const;
const CLAIM = "the head-resolved criterion";
const PROOF = "unit test: the head-resolved criterion holds";

function review(site: Site, state: "failure" | "success"): RungReview {
  const met = state === "success";
  const reason = site === "body-repair" ? "matched 0/4 proof keywords in the report" : "the named test failed";
  return {
    state,
    criteria: [{ claim: CLAIM, met, proof: PROOF, reason: met ? "" : reason,
      proof_exec: site === "pre-dispatch" && !met ? "executed_fail" : "not_executable", criterionIndex: 1 } as never],
    testTheater: false, summary: met ? "all criteria met" : "unmet criteria", floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha: "sha-1",
    reviewerOutcome: site === "pre-dispatch" && !met ? "sweep-reconstructed" : "success",
  };
}

/** Drive the real fix rung to `site` and return the task it handed `deps.runReview` there. */
async function reviewedTaskAt(site: Site, taskId: string, sourcePath: string, catalog?: "public" | "ops"): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t16728-`));
  let reviewed: Record<string, unknown> | undefined;
  const host = {
    workerBoundaryStack: {},
    prNumberFromRef: () => 3,
    readRegistrationChanges: () => [],
    fixRoundGitOwnership: () => { throw new Error("no worker dispatch is expected at this site"); },
  } as unknown as FixCommandHost;
  try {
    await runFixRung({
      taskId,
      runId: `${taskId}-1730000000000`,
      task: { id: taskId, title: "a pre-dispatch or body-repair review", files: ["src/x.ts"], sourcePath,
        ...(catalog ? { catalog } : {}), acceptance: [{ claim: CLAIM, proof: PROOF }] } as never,
      prUrl: "https://github.com/acme/remudero/pull/3",
      branch: `run-${taskId}-1730000000000`,
      worktreePath: join(dir, "wt"),
      initialSessionId: "session-0",
      mount: MOUNT,
      settingsFile: join(dir, "settings.json"),
      config: {} as Config,
      budgetUsd: 10,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: join(dir, "wt"), reviewerMount: MOUNT },
      strikeCap: 1,
      initialReview: review(site, "failure"),
      deps: {
        spawn: async () => { throw new Error("no worker spawn is expected at this site"); },
        waitForCiGreen: async () => "green",
        runReview: async (args) => {
          reviewed = args.task as unknown as Record<string, unknown>;
          return review(site, "success");
        },
        fetchPrBody: async () => `## Summary\n\nfixture body.\n\nRemudero-Task: ${taskId}\n`,
        updatePrBody: async () => {},
        push: () => {},
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerLines: () => [],
        ledgerPath: join(dir, "ledger.ndjson"),
        log: () => {},
        say: () => {},
        account: (r) => r,
      },
    }, host);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(reviewed, `the rung must have run its ${site} review, or nothing below is measured`);
  return reviewed;
}

test("the pre-dispatch revalidation hands runReview an ops-catalog task with no sourcePath", async () => {
  const task = await reviewedTaskAt("pre-dispatch", "W1-T13785", "tasks.d/W1-T13785-x.yaml");
  assert.equal("sourcePath" in task, false, `an ops blob label must not reach the core-head reader: ${String(task.sourcePath)}`);
  assert.equal(task.catalog, "ops", "the ops marker survives the dropped label");
});

test("the body-coverage repair hands runReview an ops-catalog task with no sourcePath", async () => {
  const task = await reviewedTaskAt("body-repair", "W1-T13785", "tasks.d/W1-T13785-x.yaml");
  assert.equal("sourcePath" in task, false, `an ops blob label must not reach the core-head reader: ${String(task.sourcePath)}`);
  assert.equal(task.catalog, "ops", "the ops marker survives the dropped label");
});

test("a core-catalog task keeps its plan/tasks.d sourcePath on the pre-dispatch and body-repair reviews", async () => {
  for (const site of ["pre-dispatch", "body-repair"] as const) {
    const task = await reviewedTaskAt(site, "W1-T1", "plan/tasks.d/W1-T1-x.yaml", "public");
    assert.equal(task.sourcePath, "plan/tasks.d/W1-T1-x.yaml", `${site}: a core task's promised follow-ups are still read at the head`);
  }
});
