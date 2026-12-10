// @census-reads: .github/workflows/ci.yml .github/workflows/ci-gate.yml test/helpers/repo-root.ts test/rules/the-guard-mutation-has-its-own-job.test.ts — the two workflows, the root helper, itself.
/**
 * W1-T16491. The workflow guard mutation (W1-T3220) ran inside ci-shard (1/8) and shared that job's 35m
 * bound with shard 1's tests. It took 23-25 min on #21777/#21760/#21633 and was cancelled at 35 min on
 * Dependabot #21941 with 28 of ~47 guards measured, so `ci` went red on a pure action-SHA bump. It now runs
 * in its own job, on the same trigger, with the same command, required by ci-gate.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Step = { name?: string; run?: string; if?: string; uses?: string; "continue-on-error"?: unknown };
type Job = { name?: string; if?: string; needs?: unknown; "timeout-minutes"?: number; "continue-on-error"?: unknown; steps?: Step[] };

const RATCHET = "node scripts/workflow-guard-mutation-ratchet.mjs";

function ciJobs(): Record<string, Job> {
  return (parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;
}

function ratchetSteps(jobs: Record<string, Job>): Array<{ jobId: string; job: Job; step: Step }> {
  return Object.entries(jobs).flatMap(([jobId, job]) =>
    (job.steps ?? []).filter((step) => step.run?.includes(RATCHET)).map((step) => ({ jobId, job, step })));
}

test("W1-T16491: the guard mutation runs in its own job that ci-gate requires", () => {
  const jobs = ciJobs();
  const hits = ratchetSteps(jobs);
  assert.deepEqual(hits.map((h) => h.jobId), ["workflow-guard-mutation"], "exactly one step runs the ratchet, in its own job");
  const job = jobs["workflow-guard-mutation"]!;
  assert.equal(job.name, "workflow-guard-mutation");
  assert.equal(job.needs, undefined, "no upstream job adds to its path under ci-gate's wait");
  assert.ok((job["timeout-minutes"] ?? 0) > (jobs.ci!["timeout-minutes"] ?? 0),
    "its own bound is wider than the ci-shard bound it left");
  const gate = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci-gate.yml"), "utf8")) as {
    jobs: Record<string, { env: Record<string, string> }>;
  };
  const required = JSON.parse(gate.jobs["ci-gate"]!.env.REQUIRED!) as string[];
  assert.ok(required.includes("workflow-guard-mutation"), "ci-gate REQUIRES the job's check");
});

test("W1-T16491: the dedicated job runs the ratchet on a ci.yml diff and cannot mask its exit", () => {
  const jobs = ciJobs();
  const [hit] = ratchetSteps(jobs);
  assert.ok(hit);
  assert.equal(hit.job.if, "github.event_name == 'pull_request'");
  assert.notEqual(hit.job["continue-on-error"], true);
  assert.notEqual(hit.step["continue-on-error"], true);
  assert.equal(hit.step.if, undefined, "a skipped ratchet step reads as a passed one");
  const lines = hit.step.run!.split("\n").map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));
  assert.deepEqual(lines, [
    'if [ "${{ steps.diff.outputs.changed }}" = "true" ]; then',
    RATCHET,
    "else",
    'echo "workflow-guard-mutation: ci.yml is not in this diff — the guard population cannot have moved."',
    "fi",
  ], "the exact command, with no shell suffix that could mask a nonzero exit");
  const diff = hit.job.steps!.find((s) => (s as { id?: string }).id === "diff");
  assert.ok(diff?.run, "the job reads its own diff");
  assert.match(diff.run, /grep -qxF "\.github\/workflows\/ci\.yml"/);
  assert.match(diff.run, /\|\| FILES="\.github\/workflows\/ci\.yml"/, "an unreadable diff measures (fail-closed)");
});
