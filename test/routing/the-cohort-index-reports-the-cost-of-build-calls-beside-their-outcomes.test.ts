/**
 * W1-T19436: THE COHORT INDEX REPORTS THE COST OF BUILD CALLS BESIDE THEIR OUTCOMES.
 *
 * W1-T14988 made a cohort's verified outcome count build calls only, while its cost still covers every call. A reader that
 * divides one by the other charges each finished task for the model's reviews and judge calls too.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runBenchmarkCohortPass, type CohortVerifiedOutcome } from "#src/lib/benchmark-cohort.js";
import type { TaskCaseFile } from "#src/lib/task-case-file.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const cutoff = "2026-09-27T23:00:00.000Z";
const sha = "a".repeat(40);
const MODEL = "claude-sonnet-5-5";
const observed = <T>(value: T) => ({ state: "observed" as const, value, source: "fixture", asOf: cutoff });
const notCollected = { state: "unavailable" as const, reason: "not-collected", source: "fixture", asOf: cutoff };

/** Build i's task: merged and credited (completed), or still open at the cutoff (censored). */
function caseFile(i: number, state: "MERGED" | "OPEN"): TaskCaseFile {
  return {
    version: "task-case-file-v1", taskId: `W1-T${9000 + i}`, asOf: cutoff,
    plan: observed({ title: "example", dependsOn: [], verify: "auto", risk: "low" }),
    ledger: observed({ windowStart: "2026-08-28T12:10:00.000Z", forms: { gzip: 0, plain: 0, live: 1 }, matchingRows: 2 }),
    runs: [{ runId: `run-${i}`, startedAt: `2026-09-27T10:0${i}:00.000Z`, assignmentId: `assign-${i}`, selectedProvider: "claude",
      selectedModel: MODEL, servedModel: null, billingMode: "api", costUsd: 0.02, verdict: "passed", prNumber: 2000 + i }],
    pr: observed({ number: 2000 + i, url: `https://github.com/craigoley/remudero/pull/${2000 + i}`, headSha: sha, state,
      taskCredit: state === "MERGED" }),
    review: observed({ headSha: sha, status: "success" }), acceptance: observed({ headSha: sha, status: "success" }),
    ci: observed({ headSha: sha, status: "success" }),
    mergedSource: state === "MERGED" ? observed({ prNumber: 2000 + i, mergedAt: "2026-09-27T22:00:00Z" }) : notCollected,
    deployment: notCollected, runtime: notCollected, next: null,
  } as TaskCaseFile;
}

function call(i: number, run: string, lane: string, attempt: Record<string, unknown>): string {
  const own = { host: "core-host", task_id: `W1-T${9000 + i}`, run_id: run };
  const id = `assign-${run.slice(4)}`;
  return JSON.stringify({ ...own, ts: `2026-09-27T10:0${i}:00.000Z`, step: "worker.assignment", lane,
    worker_assignment: { id, selected: { provider: "claude", model: MODEL } } }) + "\n"
    + JSON.stringify({ ...own, ts: `2026-09-27T10:0${i}:30.000Z`, step: "worker.attempt", selection_assignment_id: id, success: true,
      ...attempt }) + "\n";
}

test("W1-T19436 criterion 1: a cohort's verified outcome carries the cost of its build calls and of no other call", async (t) => {
  const dir = ownedFixtureDir(t, "build-call-cost").dir;
  writeFileSync(join(dir, "ledger.ndjson"), [
    call(0, "run-0", "run-task", { billing_mode: "subscription", total_cost_usd: 0.5 }), // merged
    call(1, "run-1", "run-task", { billing_mode: "api", total_cost_usd: 0.25 }), // merged
    call(2, "run-2", "run-task", { billing_mode: "subscription", total_cost_usd: 0.125 }), // open
    call(3, "run-3", "run-task", { billing_mode: "subscription" }), // merged, no price recorded
    call(0, "run-review", "review", { billing_mode: "subscription", total_cost_usd: 8 }),
    call(1, "run-judge", "risk-judge", { billing_mode: "api", total_cost_usd: 4 }),
  ].join(""));
  const caseFiles = [caseFile(0, "MERGED"), caseFile(1, "MERGED"), caseFile(2, "OPEN"), caseFile(3, "MERGED")];
  const { snapshot } = await runBenchmarkCohortPass(dir, { nowIso: cutoff, caseFiles });
  assert.equal(snapshot.cohorts.length, 1);
  const cohort = snapshot.cohorts[0]!;
  const outcome = cohort.verifiedOutcome as CohortVerifiedOutcome;
  assert.equal(outcome.assignments, 4);
  assert.equal(outcome.completed, 3);
  assert.deepEqual(outcome.cost, { apiCostUsd: 0.25, subscriptionNotionalUsd: 0.625, pricedCalls: 3, pricedCompleted: 2 },
    "the review and the judge call add nothing, and the unpriced build is counted as unpriced");
  assert.equal(cohort.subscriptionNotionalUsd, 8.625, "the cohort's own totals still cover every call");
  assert.equal(cohort.apiCostUsd, 4.25);
});
