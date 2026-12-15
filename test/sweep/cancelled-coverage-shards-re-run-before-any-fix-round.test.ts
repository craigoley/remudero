import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { coverageShardCancellationOnly, SHARD_CANCEL_RERUN_STEP, type CiFailure } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// W1-T17009: core PR 22327 at head 01e2ed02 — fifteen coverage shards were cancelled at the same second, 14 min into a
// 49 min ceiling, one shard passed, and nothing superseded the head. coverage-ratchet printed SHARD HANG and ci-gate
// printed an ordinary FAILED list naming only coverage-ratchet (no wait-timeout marker), so the sweep sent a
// cancellation to a ci-log fix round. The tails below are those jobs' own words, trimmed.
type Row = Record<string, unknown>;
const HEAD = "01e2ed0219601cf74ef142f73789a23f9c722801";
const PR = 22327;
const TASK = "W1-T16279";
const RUN = 49572756482;
const SHARDS = Array.from({ length: 16 }, (_, i) => `coverage-shard (${i + 1}/16)`).filter(n => n !== "coverage-shard (12/16)");
const RATCHET: CiFailure = {
  name: "coverage-ratchet", conclusion: "FAILURE", jobId: "152713977154",
  logTail: [
    "2026-12-15T16:42:27.1967406Z ##[error]coverage-ratchet: SHARD HANG — the matrix was cancelled while the PR head",
    `2026-12-15T16:42:27.1976466Z   (${HEAD}) was unchanged, so nothing superseded it: a shard was killed at its`,
    "2026-12-15T16:42:27.1976968Z   timeout-minutes ceiling.",
    "2026-12-15T16:42:34.9837226Z   coverage-shard (1/16): killed in 'Test with coverage' after 13m14s. A test hung, or the shard ran past its budget; the last unfinished test below names the candidate.",
    "2026-12-15T16:42:34.9838137Z SHARD-CANCEL-PHASE: coverage-shard (1/16): tests",
  ].join("\n"),
};
const CANCELLED: CiFailure[] = SHARDS.map((name, i) => ({ name, conclusion: "CANCELLED", jobId: String(152686536000 + i), logTail: "" }));
const GATE: CiFailure = {
  name: "ci-gate", conclusion: "FAILURE", jobId: "152714476823",
  logTail: [
    ...SHARDS.map(n => `2026-12-15T16:53:35.8047099Z   cancelled\t${n}`),
    "2026-12-15T16:53:35.8054447Z   failure\tcoverage-ratchet",
    "2026-12-15T16:53:35.8091847Z ##[error]ci-gate: required check(s) FAILED — holding merge:",
    "2026-12-15T16:53:35.8093547Z   - coverage-ratchet",
    "2026-12-15T16:53:35.8112508Z ##[error]Process completed with exit code 1.",
  ].join("\n"),
};
const RERUN = ["api", "-X", "POST", `repos/acme/remudero/actions/runs/${RUN}/rerun-failed-jobs`];

function fixture(opts: { run?: { head_sha: string; status: string }; liveHead?: string } = {}) {
  const ledger: Row[] = [];
  const pr: OpenPrView = {
    prNumber: PR, prUrl: `https://github.com/acme/remudero/pull/${PR}`, taskId: TASK,
    headSha: HEAD, headRefName: "run-W1-T16279-1797338416129", reviewState: "none", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-12-15T16:54:00.000Z", autoMergeArmed: false,
    ciFailures: [RATCHET, ...CANCELLED, GATE],
    cancelledRequiredChecks: CANCELLED.map(c => ({ name: c.name, jobId: c.jobId })),
    redRequiredChecks: ["ci-gate", ...SHARDS],
  };
  const writes: string[][] = [];
  const dispatched: OpenPrView[] = [];
  const requeued: string[] = [];
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root: "/dev/null/shard-cancel" } as Config,
    ledgerPath: "/dev/null/shard-cancel", runId: "test", log: () => {},
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    issuesImpl: { create: () => "unused" }, registeredWorktreeOwnerImpl: () => undefined,
    readJsonImpl: async args => {
      const path = args[1]!;
      if (path.endsWith(`/pulls/${PR}`)) return { state: "open", head: { sha: opts.liveHead ?? HEAD } };
      if (path.endsWith(`/actions/jobs/${RATCHET.jobId}`)) return { id: Number(RATCHET.jobId), run_id: RUN };
      if (path.endsWith(`/actions/runs/${RUN}`)) return opts.run ?? { id: RUN, head_sha: HEAD, status: "completed", conclusion: "cancelled" };
      throw new Error(`unexpected read ${path}`);
    },
    ghRunImpl: (_file, args) => {
      assert.equal(ledger.some(row => row.step === SHARD_CANCEL_RERUN_STEP && row.head_sha === HEAD), true, "the receipt precedes the rerun");
      writes.push([...args]);
    },
  });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: view => { dispatched.push(view); },
    requeueCheck: (_pr, check) => { requeued.push(check.name); return true; },
    readLiveState: () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    rerunCoverageShardRun: effects.rerunCoverageShardRun,
    ledgerPath: "/dev/null/shard-cancel", runId: "test", now: () => Date.parse("2026-12-15T16:55:00Z"), log: () => {},
    readLedger: () => ledger.map(row => ({ ...row })), appendLine: (_path, row) => { ledger.push(row); },
  };
  return {
    ledger, pr, deps, writes, dispatched, requeued,
    pass: async () => {
      await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
      return ledger.findLast(row => row.step === "sweep.disposed")!;
    },
  };
}

test("a cancelled coverage matrix with a failed aggregate consumes no code-fix strike", async () => {
  const f = fixture();
  const row = await f.pass();
  assert.deepEqual(f.dispatched, [], "no fix worker is dispatched for a cancelled matrix");
  assert.deepEqual(f.writes, [RERUN], "the whole run's failed and cancelled jobs are re-run together");
  assert.deepEqual(f.requeued, [], "no per-job requeue, which cannot refill a cancelled matrix");
  assert.equal(row.acted, false);
  assert.equal(row.shard_cancel_outcome, "rerun");
  assert.equal(row.shard_cancel_run_id, RUN);
  assert.match(String(row.reason), /15 coverage shard\(s\) were cancelled at an unchanged head/);
  assert.match(String(row.reason), /coverage stays red until they pass; no fix dispatched/);
});

test("coverage cancellation recovery preserves retry limits and genuine failures", async () => {
  // One rerun per head, even across concurrent passes.
  const f = fixture();
  await Promise.all([f.pass(), f.pass()]);
  assert.deepEqual(f.writes, [RERUN]);
  await f.pass();
  assert.deepEqual(f.writes, [RERUN], "a repeat at the same head is never re-run again");
  assert.notDeepEqual([f.dispatched.length, f.requeued.length], [0, 0], "the ordinary cancelled-check path decides the repeat");

  // A moved head or an unfinished run is named and never re-run.
  for (const opts of [{ liveHead: "b".repeat(40) }, { run: { head_sha: "c".repeat(40), status: "completed" } },
    { run: { head_sha: HEAD, status: "in_progress" } }]) {
    const g = fixture(opts);
    const row = await g.pass();
    assert.deepEqual(g.writes, []);
    assert.deepEqual(g.dispatched, []);
    assert.notEqual(row.shard_cancel_outcome, "rerun");
  }

  // Only a red that is wholly the cancelled matrix is claimed.
  const red = ["ci-gate", ...SHARDS];
  assert.equal(coverageShardCancellationOnly([RATCHET, ...CANCELLED, GATE], red, SHARDS), RATCHET);
  assert.equal(coverageShardCancellationOnly([RATCHET, GATE], ["ci-gate"], SHARDS), RATCHET, "shard posts may be absent");
  assert.equal(coverageShardCancellationOnly([RATCHET, GATE], ["ci-gate"], []), undefined, "no cancellation, no claim");
  const failedShard = { ...CANCELLED[0]!, conclusion: "FAILURE", logTail: "not ok 7 - a real test" };
  assert.equal(coverageShardCancellationOnly([RATCHET, failedShard, GATE], red, SHARDS.slice(1)), undefined, "a failed shard is a real break");
  assert.equal(coverageShardCancellationOnly([{ ...RATCHET, logTail: `${RATCHET.logTail}\ndiff-coverage: FAIL` }, GATE], red, SHARDS), undefined);
  assert.equal(coverageShardCancellationOnly([RATCHET, GATE, { name: "ci", conclusion: "FAILURE", logTail: "error TS2322: x" }], red, SHARDS), undefined);
  assert.equal(coverageShardCancellationOnly([RATCHET, { ...GATE, logTail: GATE.logTail.replace("  - coverage-ratchet", "  - coverage-ratchet\n  - lint") }], red, SHARDS), undefined,
    "ci-gate naming another failing check vetoes the claim");
  assert.equal(coverageShardCancellationOnly([RATCHET, GATE], [...red, "lint"], SHARDS), undefined, "another red required check vetoes the claim");
  assert.equal(coverageShardCancellationOnly([RATCHET, GATE], red, [...SHARDS, "ci-shard (1/8)"]), undefined, "another matrix's cancellation vetoes the claim");
  assert.equal(coverageShardCancellationOnly([{ ...RATCHET, logTail: "coverage-ratchet: a coverage shard FAILED (matrix result: failure)" }, GATE], red, SHARDS), undefined,
    "the ordinary shard-failed text is never a cancellation");
  const annotated = { ...RATCHET, logTail: "", annotations: [{ message: "coverage-ratchet: SHARD HANG — the matrix was cancelled while the PR head", from_passing_test: false }] };
  assert.equal(coverageShardCancellationOnly([annotated], [], SHARDS), annotated);
});

test("a genuine failure beside cancelled shards still reaches the fix round", async () => {
  const f = fixture();
  f.pr.ciFailures = [RATCHET, ...CANCELLED, GATE, { name: "ci", conclusion: "FAILURE", jobId: "1", logTail: "not ok 3 - x\n# fail 1" }];
  f.pr.redRequiredChecks = ["ci-gate", "ci", ...SHARDS];
  await f.pass();
  assert.deepEqual(f.writes, [], "no rerun is spent on a real red");
  assert.equal(f.dispatched.length, 1, "the ordinary fix path runs");
});

test("a cancelled coverage rerun claim survives ledger rotation, so a repeat at that head takes the existing repair path", async (t) => {
  // Sol's review of #22400: a marker-free poll of the same head becomes its pr@head sweep.disposed row, and rotation then
  // dropped a claim carried as a field on sweep.disposed, so a repeated cancellation was re-run a second time.
  const f = fixture();
  await f.pass();
  assert.deepEqual(f.writes, [RERUN]);
  const poll = { step: "sweep.disposed", run_id: "poll", task_id: TASK, pr_number: PR, head_sha: HEAD, disposition: "wait", acted: false };
  const noise = Array.from({ length: 250 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) }));
  const ledgerPath = join(ownedFixtureDir(t, "shard-cancel-rotation").dir, "ledger.ndjson");
  writeFileSync(ledgerPath, [...f.ledger, poll, poll, ...noise].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000 }).rotated, true);
  const live = readLedgerLines(ledgerPath);
  assert.equal(live.some(row => row.run_id === "noise-0"), false, "the rotation really archived rows");
  f.ledger.splice(0, f.ledger.length, ...live);

  await f.pass();
  assert.deepEqual(f.writes, [RERUN], "the claim outlived rotation: the head is never re-run a second time");
  assert.notDeepEqual([f.dispatched.length, f.requeued.length], [0, 0], "the existing cancelled-check path decides the repeat");
});
