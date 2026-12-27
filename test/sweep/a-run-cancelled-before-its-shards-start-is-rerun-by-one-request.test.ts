// A run cancelled before its matrix jobs start leaves each matrix as one check that keeps the workflow expression in its
// name. No aggregator knew that name as its shard, so the pass re-ran PR 24754's run job by job, over seven attempts.
import assert from "node:assert/strict";
import test from "node:test";

import { requeueCheckJobs, type OpenPrView, type RollupCheckEntry, type SweepDeps } from "#test/helpers/sweep-test.js";

const RUN = 4754;
const PR = { prNumber: 4754, prUrl: "https://github.com/craigoley/remudero/pull/4754", taskId: "W1-T47",
  headSha: "f11b68057284f49adaa94700b403f7a25113f1c6" } as OpenPrView;
const COVERAGE = "coverage-shard (${{ matrix.shard }}/24)";
const SLOW = "test-slow-shard (${{ matrix.shard }}/${{ needs.test-slow-plan.outputs.count }})";
const CANCELLED = ["mutation-ratchet-shard", "light-gates", "coverage-ledger", COVERAGE, "test-slow-plan", SLOW];

async function pass(targets: readonly string[], failed: readonly string[]) {
  const jobPosts: string[] = [];
  const runPosts: Array<{ runId: number; names: string[] }> = [];
  const names = [...targets, ...failed];
  const rollup = names.map((name, i): RollupCheckEntry => ({ name, status: "COMPLETED",
    conclusion: failed.includes(name) ? "FAILURE" : "CANCELLED", startedAt: "2026-12-27T14:50:09Z",
    detailsUrl: `https://github.com/craigoley/remudero/actions/runs/${RUN}/job/${900 + i}` }));
  const deps = {
    ledgerPath: "/dev/null/unexpanded", runId: "SWEEP-unexpanded", appendLine: () => {},
    requeueCheck: (_pr: OpenPrView, check: { name: string }) => { jobPosts.push(check.name); return { kind: "dispatched" }; },
    rerunRunFailedJobs: (_pr: OpenPrView, runId: number, asked: readonly string[]) => {
      runPosts.push({ runId, names: [...asked].sort() });
      return { kind: "dispatched" };
    },
  } as unknown as SweepDeps;
  await requeueCheckJobs(deps, PR, targets.map((name, i) => ({ check: { name, jobId: String(900 + i) }, deferral: undefined })), rollup, new Set());
  return { jobPosts, runPosts };
}

test("W1-T19425 criterion 1: a run cancelled before its shards started is re-run by one request", async () => {
  const { jobPosts, runPosts } = await pass(CANCELLED, ["coverage-ratchet", "test-slow", "ci-gate"]);
  assert.deepEqual(runPosts, [{ runId: RUN, names: [...CANCELLED].sort() }]);
  assert.deepEqual(jobPosts, [], "no job is re-run on its own");
});

test("W1-T19425 criterion 2: invariant:own-red-keeps-the-run", async () => {
  for (const red of ["ci", "lint-plan", "coverage-shard (3/24)"]) {
    const { jobPosts, runPosts } = await pass(CANCELLED, ["coverage-ratchet", "test-slow", red]);
    assert.deepEqual(runPosts, [], `${red} failed by itself`);
    assert.deepEqual(jobPosts, [CANCELLED[0]]);
  }
});
