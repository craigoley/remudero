/**
 * W1-T18622 — THE OPEN-PR READ ASKS FOR THE JOBS OF A FINISHED WORKFLOW RUN ONLY WHILE ONE OF THEM IS UNFINISHED.
 *
 * OBSERVED 2026-12-23/24 on the fleet host: over 248 passes the workflow-runs stage was the largest of the open-PR read
 * (27%, p90 65 s). It read the jobs of every finished run to find one still unfinished, which the head's checks, already
 * loaded, show. Driven through the production view builder with GitHub's REST shapes.
 */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { stalledRunReason, type OpenPrView } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";

const AT = "2026-12-24T07:00:00Z";
let nextRun = 1000;

interface Job { name: string; status: "completed" | "in_progress" | "queued"; url?: string }
interface Run { id: number; conclusion: string | null; jobs: Job[] }
const run = (conclusion: string | null, ...jobs: Job[]): Run => ({ id: nextRun++, conclusion, jobs });
const done = (name: string): Job => ({ name, status: "completed" });

/** One pass over one open PR whose head has these workflow runs. Every job is also a check run, as on GitHub. */
async function pass(runs: Run[], extraChecks: object[] = []): Promise<{ view: OpenPrView; jobsReads: number[] }> {
  const dir = makeTempDir("t18622"), ledgerPath = join(dir, "ledger.ndjson"), jobsReads: number[] = [];
  const sha = "a".repeat(40);
  const checks = [...extraChecks, ...runs.flatMap((r) => r.jobs.map((job, i) => ({ id: r.id * 100 + i, name: job.name, status: job.status,
    conclusion: job.status === "completed" ? "success" : null, started_at: AT, head_sha: sha,
    details_url: job.url ?? `https://github.com/o/r/actions/runs/${r.id}/job/${r.id * 100 + i}` })))];
  const fetchAsync = async (args: string[]): Promise<unknown> => {
    const path = args[1] ?? "";
    if (path.includes("/pulls?state=open")) return [{ number: 7, html_url: "https://github.com/o/r/pull/7", state: "open", draft: false, title: "fix: a thing",
      body: "", updated_at: AT, created_at: AT, head: { ref: "run-W1-T7-1798000000000", sha } }];
    if (path.includes("/check-runs")) {
      const page = Number(/&page=(\d+)/.exec(path)?.[1] ?? 1);
      return { total_count: checks.length, check_runs: checks.slice((page - 1) * 100, page * 100) };
    }
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return { workflow_runs: runs.map((r) => ({ id: r.id, run_attempt: 1, conclusion: r.conclusion, head_sha: sha })) };
    const jobsOf = /\/actions\/runs\/(\d+)\/jobs/.exec(path);
    if (jobsOf) {
      jobsReads.push(Number(jobsOf[1]));
      return { jobs: runs.find((r) => r.id === Number(jobsOf[1]))!.jobs.map((job, i) => ({ id: i + 1, name: job.name, status: job.status })) };
    }
    return {};
  };
  try {
    writeFileSync(ledgerPath, "");
    const [view] = await buildOpenPrViewsAsync("o", "r", ledgerPath, { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [],
      readMainPlan: () => ({ tasks: [], byId: new Map() }) as never, fetchCiFailureEvidenceAsync: async () => [], fetchAsync: fetchAsync as never,
      headReads: { io: { lsRemoteHeads: async () => new Set<string>() } } });
    assert.equal(view?.checksState, "pending", "positive control: the PR was built and still waits for its checks");
    assert.equal(view.workflowRuns?.length, runs.length, "positive control: its workflow runs were listed");
    return { view, jobsReads };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T18622 criterion 1: a finished workflow run whose jobs have all finished costs no jobs read", async () => {
  const finished = Array.from({ length: 12 }, (_, i) => run("success", done(`job-${i}`)));
  const { view, jobsReads } = await pass([...finished, run(null, { name: "ci-gate", status: "in_progress" })]);
  assert.deepEqual(jobsReads, []);
  assert.equal(stalledRunReason(view.workflowRuns), undefined);
  assert.equal(view.workflowRuns!.filter((r) => r.conclusion === "success").length, 12, "the runs themselves are still reported");
});

test("W1-T18622 criterion 2: invariant:a-stalled-run-is-still-found — a finished run with an unfinished job is still read and named", async () => {
  const stalled = run("startup_failure", done("setup"), { name: "ci-gate", status: "queued" });
  const first = await pass([run("success", done("lint")), stalled]);
  assert.equal(stalledRunReason(first.view.workflowRuns), undefined, "one read is not enough, as before");
  const second = await pass([run("success", done("lint")), stalled]);
  assert.ok(second.jobsReads.includes(stalled.id));
  assert.match(stalledRunReason(second.view.workflowRuns) ?? "", /still "queued" but its own run already concluded "startup_failure"/);
});

test("W1-T18622 criterion 3: invariant:unclear-checks-read-every-run — checks that cannot answer for every run leave the reads as they were", async (t) => {
  const waiting = { name: "ci-gate", status: "in_progress" as const };
  await t.test("an unfinished check that names no workflow run", async () => {
    const finished = run("success", done("lint"));
    const { jobsReads } = await pass([finished, run(null, { ...waiting, url: "https://github.com/o/r/runs/5" })]);
    assert.deepEqual(jobsReads, [finished.id]);
  });
});

test("a head with more checks than one page holds costs no jobs read either, and its stalled run is still found", async () => {
  const others = (count: number) => Array.from({ length: count }, (_, i) =>
    ({ id: i + 1, name: `other-${i}`, status: "completed", conclusion: "success", started_at: AT }));
  const waiting = { name: "ci-gate", status: "in_progress" as const };
  for (const count of [98, 130]) {
    const { jobsReads } = await pass([run("success", done("lint")), run(null, waiting)], others(count));
    assert.deepEqual(jobsReads, [], `${count + 2} checks`);
  }
  // Its unfinished job is on the second page, which the pass has read.
  const stalled = run("startup_failure", done("setup"), { name: "ci-gate", status: "queued" });
  await pass([run("success", done("lint")), stalled], others(130));
  const second = await pass([run("success", done("lint")), stalled], others(130));
  assert.deepEqual(second.jobsReads, [stalled.id]);
  assert.match(stalledRunReason(second.view.workflowRuns) ?? "", /still "queued" but its own run already concluded "startup_failure"/);
});
