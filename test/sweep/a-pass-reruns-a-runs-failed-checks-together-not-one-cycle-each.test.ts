// W1-T17350 — a pass that re-queues several red checks of ONE workflow run re-runs them together. Before it, the cancelled
// loop POSTed each check's own job: the first job re-run restarted the run, GitHub refused every later one as
// "already running", and each refusal wrote a sweep.check_requeue.deferred row toward the BACKSTOP — one CI cycle per check.
import assert from "node:assert/strict";
import test from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import {
  buildSweepEffects, CHECK_REQUEUE_DEFERRAL_BACKSTOP, CHECK_REQUEUE_DEFERRED_STEP, CHECK_REQUEUE_STEP,
  checkRequeueDeferralsFromLedger, DEFAULT_SWEEP_POLICY, requeuedCheckKeysFromLedger, runSweep,
  type JobRequeueOutcome, type OpenPrView, type RollupCheckEntry, type SweepDeps,
} from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
const PR = 17350;
const HEAD = "5e1a7c0d2b3f4a5968778695a4b3c2d1e0f9a8b7";
const RUN = 900;
const A = "squash-trailer-gate";
const B = "acceptance-author-gate";
const C = "commitlint";
const JOB: Record<string, string> = { [A]: "701", [B]: "702", [C]: "703" };
const ALREADY_RUNNING: JobRequeueOutcome = {
  kind: "deferred", refusal: "already_running", error: "gh: This workflow is already running (HTTP 403)",
};

/** Every named check is a CANCELLED job of run 900, beside one green sibling job of the same run. */
const rollupOf = (cancelled: readonly string[]): RollupCheckEntry[] => [
  ...cancelled.map((name): RollupCheckEntry => ({ name, status: "COMPLETED", conclusion: "CANCELLED",
    startedAt: "2026-12-19T09:00:00Z", detailsUrl: `https://github.com/craigoley/remudero/actions/runs/${RUN}/job/${JOB[name]}` })),
  { name: "lint", status: "COMPLETED", conclusion: "SUCCESS", startedAt: "2026-12-19T09:00:01Z",
    detailsUrl: `https://github.com/craigoley/remudero/actions/runs/${RUN}/job/333` },
];

/** A PR whose `cancelled` required checks are red, and a GitHub that refuses a job of a run it is already re-running. */
function fixture(cancelled: readonly string[], seed: Row[] = []) {
  const ledger: Row[] = [...seed];
  const jobPosts: string[] = [];
  const runPosts: Array<{ runId: number; names: string[] }> = [];
  const escalations: Array<{ check: string; kind: string | undefined }> = [];
  const gh = { runRestarted: false, foreignRunInFlight: false };
  const pr = (): OpenPrView => ({
    prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, taskId: "W1-T17000",
    headSha: HEAD, headRefName: "run-W1-T17000-1797600000000", reviewState: "success", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), autoMergeArmed: false, isPlanFiling: false,
    ciFailures: cancelled.map((name) => ({ name, logTail: "" })),
    cancelledRequiredChecks: cancelled.map((name) => ({ name, jobId: JOB[name] })),
  });
  const deps: SweepDeps = {
    arm: () => "armed", close: () => {},
    dispatchFix: () => { assert.fail("a cancelled check never spends a fix strike"); },
    escalate: () => {},
    escalateCancelledCheck: (_p, check, _reason, kind) => { escalations.push({ check: check.name, kind }); },
    readLiveState: () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    readCiGateRollup: () => rollupOf(cancelled),
    requeueCheck: (_p, check) => {
      jobPosts.push(String(check.jobId));
      if (gh.runRestarted || gh.foreignRunInFlight) return ALREADY_RUNNING;
      gh.runRestarted = true;
      return true;
    },
    rerunRunFailedJobs: (_p, runId, names) => {
      runPosts.push({ runId, names: [...names].sort() });
      if (gh.runRestarted || gh.foreignRunInFlight) return ALREADY_RUNNING;
      gh.runRestarted = true;
      return { kind: "dispatched" };
    },
    readLedgerUnion: () => ({ complete: false, lines: [] }),
    ledgerPath: "/dev/null/w1-t17350", runId: "SWEEP-W1-T17350",
    readLedger: () => ledger.map((row) => ({ ...row })), appendLine: (_path, row) => { ledger.push(row); },
  };
  const rows = (step: string, name?: string) => ledger.filter((r) => r.step === step && (name === undefined || r.check_name === name));
  return {
    ledger, jobPosts, runPosts, escalations, gh, rows,
    /** One full pass; the run it restarted has finished before the next pass reads it. */
    pass: async () => { await runSweep([pr()], deps, DEFAULT_SWEEP_POLICY); gh.runRestarted = false; },
  };
}

test("W1-T17350 criterion 1: red checks that are every failed job of one run attempt are re-run by one request, each with its own sweep.check_requeued row", async () => {
  const f = fixture([A, B]);
  await f.pass();
  assert.deepEqual(f.runPosts, [{ runId: RUN, names: [A, B].sort() }], "one rerun-failed-jobs request for the run");
  assert.deepEqual(f.jobPosts, [], "no per-job POST");
  for (const name of [A, B]) {
    const [row, ...more] = f.rows(CHECK_REQUEUE_STEP, name);
    assert.equal(more.length, 0, `${name}: one bounding row`);
    assert.equal(row?.workflow_run_id, RUN, `${name}: its row names the run re-run`);
    assert.equal(row?.rerun_scope, "run-failed-jobs");
    assert.equal(row?.job_id, JOB[name]);
  }
  assert.deepEqual(f.rows(CHECK_REQUEUE_DEFERRED_STEP), [], "nothing is deferred");
  const keys = requeuedCheckKeysFromLedger(f.ledger);
  assert.ok(keys.has(`${HEAD}@${A}`) && keys.has(`${HEAD}@${B}`), "each check's one re-queue at this head is spent");
});

test("W1-T17350 criterion 1: the production wiring sends the one run re-run through ghRunImpl and names each refusal", () => {
  const writes: string[][] = [];
  let answer: Error | undefined;
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root: "/dev/null/w1-t17350" } as Config,
    ledgerPath: "/dev/null/w1-t17350", runId: "SWEEP-W1-T17350", log: () => {},
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    issuesImpl: { create: () => "unused" }, registeredWorktreeOwnerImpl: () => undefined,
    readJsonImpl: async () => { throw new Error("no read is expected"); },
    ghRunImpl: (_file, args) => { writes.push([...args]); if (answer) throw answer; },
  });
  const rerun = effects.rerunRunFailedJobs!;
  const pr = { prNumber: PR, headSha: HEAD } as OpenPrView;
  assert.deepEqual(rerun(pr, RUN, [A, B]), { kind: "dispatched" });
  assert.deepEqual(writes, [["api", "-X", "POST", `repos/craigoley/remudero/actions/runs/${RUN}/rerun-failed-jobs`]]);
  answer = new Error(ALREADY_RUNNING.error);
  assert.deepEqual(rerun(pr, RUN, [A, B]), ALREADY_RUNNING, "an in-flight refusal is a deferral");
  answer = new Error("gh: Server Error (HTTP 500)");
  assert.deepEqual(rerun(pr, RUN, [A, B]), { kind: "failed", error: "gh: Server Error (HTTP 500)" }, "any other error is a failure");
});

test("W1-T17350 criterion 2: a check whose run this pass already restarted is held: no job re-run, no deferral row, no backstop spend", async () => {
  // C was re-queued once already at this head, so it is not a target; A and B are not every failed job of run 900.
  const spent: Row = { step: CHECK_REQUEUE_STEP, pr_number: PR, head_sha: HEAD, check_name: C, job_id: JOB[C] };
  const f = fixture([A, B, C], [spent]);
  await f.pass();
  assert.deepEqual(f.runPosts, [], "the group is not every failed job, so the run is never re-run whole");
  assert.deepEqual(f.jobPosts, [JOB[A]], "the first target's own job restarts the run; B's job is never POSTed");
  assert.equal(f.rows(CHECK_REQUEUE_STEP, A).length, 1);
  assert.deepEqual(f.rows(CHECK_REQUEUE_STEP, B), [], "B spends no re-queue");
  assert.deepEqual(f.rows(CHECK_REQUEUE_DEFERRED_STEP), [], "B writes no deferral row");
  assert.equal(checkRequeueDeferralsFromLedger(f.ledger).get(`${HEAD}@${B}`), undefined, "nothing counts toward B's backstop");
  const disposed = f.ledger.filter((r) => r.step === "sweep.disposed").at(-1);
  assert.match(String(disposed?.stand_down_reason), new RegExp(`"${B}" waits on run ${RUN}, restarted this pass`));

  // The next pass, the run finished, judges B afresh through its own job.
  await f.pass();
  assert.deepEqual(f.jobPosts, [JOB[A], JOB[B]], "B is re-run through its own job once its run has finished");
  assert.deepEqual(f.rows(CHECK_REQUEUE_DEFERRED_STEP), []);
});

test("W1-T17350 criterion 3: the deferral backstop still escalates a check refused while a run the sweep did not start is in flight", async () => {
  // A lone check: its own job re-run, refused every pass.
  const lone = fixture([A]);
  lone.gh.foreignRunInFlight = true;
  for (let i = 0; i < CHECK_REQUEUE_DEFERRAL_BACKSTOP; i++) await lone.pass();
  assert.equal(lone.jobPosts.length, CHECK_REQUEUE_DEFERRAL_BACKSTOP);
  assert.equal(checkRequeueDeferralsFromLedger(lone.ledger).get(`${HEAD}@${A}`)?.count, CHECK_REQUEUE_DEFERRAL_BACKSTOP);
  assert.deepEqual(lone.escalations, []);
  await lone.pass();
  assert.deepEqual(lone.escalations, [{ check: A, kind: "requeue-deferral-backstop" }], "escalated at the bound");
  assert.equal(lone.jobPosts.length, CHECK_REQUEUE_DEFERRAL_BACKSTOP, "no POST at the bound");

  // A batch: one refused request is one deferral for EACH check in it, and each reaches the bound.
  const batch = fixture([A, B]);
  batch.gh.foreignRunInFlight = true;
  for (let i = 0; i < CHECK_REQUEUE_DEFERRAL_BACKSTOP; i++) await batch.pass();
  assert.equal(batch.runPosts.length, CHECK_REQUEUE_DEFERRAL_BACKSTOP, "one run re-run request per pass");
  assert.deepEqual(batch.jobPosts, []);
  for (const name of [A, B]) {
    assert.equal(checkRequeueDeferralsFromLedger(batch.ledger).get(`${HEAD}@${name}`)?.count, CHECK_REQUEUE_DEFERRAL_BACKSTOP);
    assert.ok(batch.rows(CHECK_REQUEUE_DEFERRED_STEP, name).every((r) => r.workflow_run_id === RUN));
  }
  await batch.pass();
  assert.deepEqual(batch.escalations.map((e) => e.check).sort(), [A, B].sort());
  assert.ok(batch.escalations.every((e) => e.kind === "requeue-deferral-backstop"));
  assert.equal(batch.runPosts.length, CHECK_REQUEUE_DEFERRAL_BACKSTOP, "no request at the bound");
});

test("W1-T17350 criterion 4: a check re-run in a batch is never re-queued again on its head, and a lone red check is re-run through its own job", async () => {
  const f = fixture([A, B]);
  await f.pass();
  assert.equal(f.runPosts.length, 1);
  // Cancelled again on the same head: the batch spent each check's one re-queue.
  await f.pass();
  assert.equal(f.runPosts.length, 1, "no second run re-run on the same head");
  assert.deepEqual(f.jobPosts, [], "and no job re-run either");
  for (const name of [A, B]) assert.equal(f.rows(CHECK_REQUEUE_STEP, name).length, 1, `${name}: still one re-queue`);
  assert.deepEqual(f.escalations.map((e) => [e.check, e.kind]).sort(), [[A, "cancelled-twice"], [B, "cancelled-twice"]].sort());

  const lone = fixture([A]);
  await lone.pass();
  assert.deepEqual(lone.jobPosts, [JOB[A]], "a single red check is re-run through its own job");
  assert.deepEqual(lone.runPosts, [], "never its run");
  assert.equal(lone.rows(CHECK_REQUEUE_STEP, A)[0]?.rerun_scope, undefined);
});
