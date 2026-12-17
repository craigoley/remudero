import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_RISK, parseTasksFromYaml } from "#src/lib/plan.js";
import { parseAcceptanceBlock, resolvePlanCriteriaAtHeadAsync } from "#src/lib/review.js";
import { UNTASKED_REVIEW_BUDGET_USD } from "#src/lib/tick-read-worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined, attributeWorkerStreamEvent: unexpected,
  ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected, liveWorkerRunIds: new Set(),
  materializeReviewWorktree: unexpected, readHeadShaRest: unexpected, readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: runId => runId,
  reviewerClockBoundMs: unexpected, reviewSubjectGit: unexpected,
};
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const ACCEPTANCE = "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n";
const PR = 3717;

async function review(id: string, options: {
  trailer?: string;
  catalog?: "absent" | "found" | "unreadable";
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "rmd-branch-id-review-"));
  const exitCausePath = join(root, "exit-cause");
  let captured: Parameters<NonNullable<ReviewCommandDeps["runReview"]>>[0] | undefined;
  const holds: Parameters<NonNullable<ReviewCommandDeps["publishUnreadHold"]>>[0][] = [];
  let pending = 0;
  try {
    mkdirSync(join(root, "state"));
    const tasks = options.catalog === "found" ? parseTasksFromYaml(JSON.stringify([{
      id, title: "catalog task", repo: "craigoley/remudero", type: "implement", status: "queued",
      depends_on: [], risk: "high", budget_usd: 7, verify: "auto", files: ["src/lib/review.ts"],
      acceptance: [{ claim: "catalog criterion", proof: "grep: review in src/lib/review.ts" }],
    }]), "branch-id review fixture") : [];
    if (options.catalog) writeFileSync(join(root, "state", "plan-destination.json"),
      options.catalog === "unreadable" ? "{" : JSON.stringify({ repository: "fixture/ops", kinds: [] }));
    const code = await reviewCommand(host, `run-${id}-1797494324234`,
      ["--repo", "craigoley/remudero", "--exit-cause-file", exitCausePath], {
      resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }),
      fetchView: () => ({ headRefOid: HEAD, headRefName: `run-${id}-1797494324234`, number: PR,
        url: `https://github.com/craigoley/remudero/pull/${PR}`,
        body: ACCEPTANCE + (options.trailer === undefined ? "" : `\nRemudero-Task: ${options.trailer}`) }),
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
      executionMode: "semantic", fetchHead: () => {},
      taskLookup: { opsSnapshot: { outcome: "ok", plan: { tasks, byId: new Map(tasks.map(task => [task.id, task])) },
        counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 } } },
      publishUnreadHold: async args => { holds.push(args); },
      postReviewPending: async () => { pending++; return { posted: true }; },
      readCoAuthors: async () => [],
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
      runReview: async args => {
        captured = args;
        return { state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [],
          summary: "fixture verdict", testTheater: false, floorDegraded: false, capped: false,
          keywordOnly: false, planOnly: false };
      },
    });
    const rows: Record<string, unknown>[] = readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line));
    const exitCause = existsSync(exitCausePath) ? readFileSync(exitCausePath, "utf8").trim() : undefined;
    return { code, captured, holds, pending, rows, exitCause };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T16664 criterion 1: an absent nonminted branch id gets body criteria and untasked defaults", async () => {
  for (const catalog of [undefined, "absent"] as const) {
    const result = await review("ad-hoc-repair", { catalog });
    assert.equal(result.code, 0);
    assert.ok(result.captured);
    assert.equal(result.captured.task.id, `PR-${PR}`);
    assert.deepEqual(result.captured.task.acceptance, parseAcceptanceBlock(ACCEPTANCE));
    assert.equal(result.captured.task.risk, DEFAULT_RISK);
    assert.equal(result.captured.task.budget_usd, UNTASKED_REVIEW_BUDGET_USD);
    assert.equal(result.captured.budgetUsd, UNTASKED_REVIEW_BUDGET_USD);
    assert.equal(result.captured.spawnReviewer, true);
    assert.equal(result.captured.requireSemanticReview, true);
    assert.equal(result.captured.criteriaFromTaskRecord, false);
    assert.equal(result.captured.reviewReplaySetupInput?.untasked, true);
    assert.equal(result.pending, 1);
    assert.deepEqual(result.holds, []);
    assert.equal(result.rows.some(row => row.step === "review.semantic_setup_refused"), false);
    assert.equal(result.exitCause, undefined);
    const ignored = result.rows.filter(row => row.step === "review.branch_task_id_ignored");
    assert.equal(ignored.length, 1);
    assert.equal(ignored[0].branch_task_id, "ad-hoc-repair");
    assert.equal(ignored[0].reason, "absent-nonminted-branch-id");
  }
});

test("W1-T16664 criterion 2: missing minted and trailer-declared ids still refuse and publish the unread hold", async () => {
  for (const [id, trailer] of [
    ["W1-T999999", undefined], ["W1-T999999a", undefined],
    ["ad-hoc-repair", "ad-hoc-repair"], ["ad-hoc-repair", "W1-T999999"],
  ] as const) {
    const result = await review(id, { trailer });
    assert.equal(result.code, 2);
    assert.equal(result.exitCause, "task-metadata-unavailable");
    assert.equal(result.captured, undefined);
    assert.equal(result.pending, 0);
    assert.equal(result.holds.length, 1);
    assert.equal(result.holds[0].taskId, trailer ?? id);
    assert.equal(result.rows.find(row => row.step === "review.semantic_setup_refused")?.reason,
      "head-task-metadata-unavailable");
    assert.equal(result.rows.some(row => row.step === "review.branch_task_id_ignored"), false);
  }
});

test("W1-T16664 criterion 3: held branch ids retain their record and an unreadable catalog retains its hold", async () => {
  for (const id of ["ad-hoc-repair", "W1-T999999", "TRIAGE-fixture"]) {
    const result = await review(id, { catalog: "found" });
    assert.equal(result.code, 0);
    assert.ok(result.captured);
    assert.equal(result.captured.task.id, id);
    assert.deepEqual(result.captured.task.acceptance, [{ claim: "catalog criterion", proof: "grep: review in src/lib/review.ts" }]);
    assert.equal(result.captured.task.risk, "high");
    assert.equal(result.captured.task.budget_usd, 7);
    assert.equal(result.captured.criteriaFromTaskRecord, true);
    assert.deepEqual(result.holds, []);
    assert.equal(result.rows.some(row => row.step === "review.branch_task_id_ignored"), false);
  }
  const id = "W1-T279";
  const contract = await resolvePlanCriteriaAtHeadAsync(`Remudero-Task: ${id}`, REPO_ROOT, "plan/tasks.yaml", HEAD);
  assert.ok(contract.criteria.length > 0);
  const held = await review(id, { catalog: "unreadable" });
  assert.equal(held.code, 0);
  assert.ok(held.captured);
  assert.deepEqual(held.captured.task.acceptance, contract.criteria);
  assert.equal(held.captured.criteriaFromTaskRecord, true);
  assert.deepEqual(held.holds, []);
  const unread = await review("ad-hoc-repair", { catalog: "unreadable" });
  assert.equal(unread.code, 2);
  assert.equal(unread.exitCause, "task-metadata-unavailable");
  assert.equal(unread.captured, undefined);
  assert.equal(unread.holds.length, 1);
  assert.equal(unread.holds[0].taskId, "ad-hoc-repair");
  assert.equal(unread.holds[0].source, "task catalog");
  assert.equal(unread.pending, 0);
  assert.equal(unread.rows.some(row => row.step === "review.branch_task_id_ignored"), false);
});
