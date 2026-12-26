// A cancelled CI run leaves its aggregators red as FAILURE beside its cancelled jobs, so W1-T17350's one-request re-run never
// matched one: the pass POSTed job by job, and once GitHub refused the first it still sent the other forty.
import assert from "node:assert/strict";
import test from "node:test";

import {
  CHECK_REQUEUE_DEFERRAL_BACKSTOP, CHECK_REQUEUE_DEFERRED_STEP, CHECK_REQUEUE_STEP, checkRequeueDeferralsFromLedger,
  requeueCheckJobs, requeuedCheckKeysFromLedger,
  type CheckRequeueTarget, type JobRequeueOutcome, type OpenPrView, type RollupCheckEntry, type SweepDeps,
} from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const HEAD = "7b0d1c2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c";
const RUN = 4100;
const PR = { prNumber: 4100, prUrl: "https://github.com/craigoley/remudero/pull/4100", taskId: "W1-T41", headSha: HEAD } as OpenPrView;
const SHARDS = ["coverage-shard (1/3)", "coverage-shard (2/3)", "coverage-shard (3/3)"];
const STALE: JobRequeueOutcome = { kind: "deferred", refusal: "not_current_attempt",
  error: "gh: Only jobs from the current attempt can be rerun (HTTP 403)" };
const RUNNING: JobRequeueOutcome = { kind: "deferred", refusal: "already_running",
  error: "gh: The workflow run containing this job is already running (HTTP 403)" };

const jobOf = (name: string) => String(700 + [...name].reduce((sum, c) => sum + c.charCodeAt(0), 0));
const entry = (name: string, conclusion: string, run = RUN): RollupCheckEntry => ({ name, status: "COMPLETED", conclusion,
  startedAt: "2026-12-26T05:30:00Z", detailsUrl: `https://github.com/craigoley/remudero/actions/runs/${run}/job/${jobOf(name)}` });

function harness(answer: (name: string) => JobRequeueOutcome) {
  const rows: Row[] = [];
  const jobPosts: string[] = [];
  const runPosts: Array<{ runId: number; names: string[] }> = [];
  const deps = {
    ledgerPath: "/dev/null/one-request", runId: "SWEEP-one-request", appendLine: (_path: string, row: Row) => { rows.push(row); },
    requeueCheck: (_pr: OpenPrView, check: { name: string }) => { jobPosts.push(check.name); return answer(check.name); },
    rerunRunFailedJobs: (_pr: OpenPrView, runId: number, names: readonly string[]) => {
      runPosts.push({ runId, names: [...names].sort() });
      return { kind: "dispatched" as const };
    },
  } as unknown as SweepDeps;
  const targets = (names: readonly string[]): CheckRequeueTarget[] => names.map((name) => ({
    check: { name, jobId: jobOf(name) }, deferral: checkRequeueDeferralsFromLedger(rows).get(`${HEAD}@${name}`) }));
  return { rows, jobPosts, runPosts, pass: (names: readonly string[], rollup: RollupCheckEntry[]) =>
    requeueCheckJobs(deps, PR, targets(names), rollup, new Set()) };
}

test("a cancelled run whose aggregators failed with it is re-run by one request", async () => {
  const h = harness(() => ({ kind: "dispatched" }));
  const rollup = [...SHARDS.map((name) => entry(name, "CANCELLED")), entry("light-gates", "CANCELLED"),
    entry("coverage-ratchet", "FAILURE"), entry("ci-gate", "FAILURE"), entry("commitlint", "SUCCESS")];
  const results = await h.pass([...SHARDS, "light-gates"], rollup);
  assert.deepEqual(h.runPosts, [{ runId: RUN, names: [...SHARDS, "light-gates"].sort() }]);
  assert.deepEqual(h.jobPosts, [], "no job is re-run on its own");
  assert.ok(results.every((r) => r.kind === "dispatched"));
  assert.equal(h.rows.filter((r) => r.step === CHECK_REQUEUE_STEP && r.rerun_scope === "run-failed-jobs").length, 4);
});

for (const [red, why] of [
  ["coverage-shard (9/9)", "a shard that failed by itself"],
  ["ci", "an aggregator none of whose own shards was cancelled"],
] as const) {
  test(`a run is not re-run whole beside ${why}`, async () => {
    const h = harness(() => ({ kind: "dispatched" }));
    const results = await h.pass(SHARDS, [...SHARDS.map((name) => entry(name, "CANCELLED")),
      entry("coverage-ratchet", "FAILURE"), entry(red, "FAILURE")]);
    assert.deepEqual(h.runPosts, []);
    assert.deepEqual(h.jobPosts, [SHARDS[0]]);
    assert.deepEqual(results.map((r) => r.kind), ["dispatched", "held", "held"]);
  });
}

test("one refused job re-run answers for the run's other checks, and each still reaches its own bound", async () => {
  for (const refused of [STALE, RUNNING]) {
    const h = harness(() => refused);
    const rollup = [...SHARDS.map((name) => entry(name, "CANCELLED")), entry("lint-plan", "FAILURE")];
    for (let pass = 1; pass <= CHECK_REQUEUE_DEFERRAL_BACKSTOP; pass++) {
      const results = await h.pass(SHARDS, rollup);
      assert.equal(h.jobPosts.length, pass, "one request per pass");
      assert.deepEqual(results.map((r) => r.kind), ["deferred", "deferred", "deferred"]);
      for (const name of SHARDS) assert.equal(checkRequeueDeferralsFromLedger(h.rows).get(`${HEAD}@${name}`)?.count, pass, name);
    }
    assert.equal(requeuedCheckKeysFromLedger(h.rows).size, 0, "a refusal spends no check's one re-run");
    const unsent = h.rows.filter((r) => r.step === CHECK_REQUEUE_DEFERRED_STEP && r.check_name === SHARDS[1]);
    assert.ok(unsent.every((r) => r.refused_with === SHARDS[0] && r.workflow_run_id === RUN));
    const last = await h.pass(SHARDS, rollup);
    assert.ok(last.every((r) => r.escalate !== undefined), "every check escalates at the bound");
    assert.equal(h.jobPosts.length, CHECK_REQUEUE_DEFERRAL_BACKSTOP, "no request at the bound");
  }
});

test("a refusal for one run says nothing of a check in another run", async () => {
  const h = harness((name) => name === SHARDS[0] ? RUNNING : { kind: "dispatched" });
  const results = await h.pass([SHARDS[0]!, SHARDS[1]!, "deploy-check"], [entry(SHARDS[0]!, "CANCELLED"), entry(SHARDS[1]!, "CANCELLED"),
    entry("lint-plan", "FAILURE"), entry("deploy-check", "CANCELLED", RUN + 1)]);
  assert.deepEqual(h.jobPosts, [SHARDS[0], "deploy-check"]);
  assert.deepEqual(results.map((r) => r.kind), ["deferred", "deferred", "dispatched"]);
});
