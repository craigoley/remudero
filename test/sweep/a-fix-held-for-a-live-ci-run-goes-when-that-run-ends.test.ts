import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { recheckFixDispatch, runSweep, type FixDispatchEnvelope, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// Core #22658 (W1-T16664), 2026-12-17: the round was refused at 11:53Z because CI was running, that run ended red at
// 12:22Z, and the head stayed held until 12:34Z on a 41 minute delay.
const HEAD = "0c6c02832f5399806eb6ac8b176f85b1e1f6d150";
const MIN = 60_000;
const REFUSED = Date.parse("2026-12-17T11:53:00.000Z");
type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

const view: OpenPrView = { prNumber: 22658, prUrl: "https://github.com/acme/remudero/pull/22658", taskId: "W1-T16664",
  headSha: HEAD, headRefName: "run-W1-T16664-1797494324234", reviewState: "none", checksState: "red", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: iso(REFUSED), autoMergeArmed: false,
  ciFailures: [{ name: "coverage-shard (1/16)", logTail: "not ok 1 - the review command resolves its task id" }] } as OpenPrView;

/** The text the fix child really refuses with, so the cause this hold recognises cannot drift from it. */
async function refusal(live: boolean | undefined): Promise<string> {
  const result = await recheckFixDispatch({ schema: 1, fixKey: `W1-T16664@${HEAD}`, decidedAtMs: REFUSED, pr: view,
    evidence: { unmetCriteria: [], ciFailures: view.ciFailures } } as unknown as FixDispatchEnvelope, {
    hold: () => undefined, log: () => {}, readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
    readTask: () => ({ found: true, merged: false, retired: false }), readLiveCiRun: async () => live });
  assert.equal(result.ok, false);
  return `fix dispatch refused: ${(result as { reason: string }).reason}`;
}

/** The ledger a 40 minute delay comes from: one earlier refusal of this cause that waited 40 minutes for its dispatch. */
const history = (error: string): Row[] => [
  { ts: iso(REFUSED - 90 * MIN), step: "sweep.fix.dispatch_failed", pr_number: 22601, head_sha: "c".repeat(40), error },
  { ts: iso(REFUSED - 50 * MIN), step: "fix.dispatch", pr_number: 22601, head_sha: "c".repeat(40) },
  { ts: iso(REFUSED), step: "sweep.fix.dispatch_failed", pr_number: view.prNumber, head_sha: HEAD, error },
];

function board(t: TestContext, error: string, read?: SweepDeps["refreshCiRunForHead"]) {
  const { path: ledgerPath } = writeLedger([], { scope: t });
  const rows = history(error);
  const reads: string[] = [];
  let dispatched = 0;
  const sweep = async (at: number) => {
    const before = dispatched;
    const from = rows.length;
    await runSweep([{ ...view }], { arm: () => {}, close: () => {}, dispatchFix: () => { dispatched++; }, escalate: () => {},
      runId: `pass-${at}`, ledgerPath, now: () => at, readLedger: () => rows,
      appendLine: (_path, row) => { rows.push({ ts: iso(at), ...row }); },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture" }), workerAdmissionHold: () => undefined,
      ...(read ? { refreshCiRunForHead: async (pr: OpenPrView) => { reads.push(pr.headSha); return read(pr); } } : {}) } as SweepDeps);
    const disposed = rows.slice(from).find((row) => row.step === "sweep.disposed" && row.dispatch_held === "fix_dispatch_failed");
    return { dispatched: dispatched - before, held: disposed && { cause: disposed.cause, probe: disposed.probe_result,
      next: disposed.next_retry_at, backoff: disposed.backoff_ms } };
  };
  return { reads, sweep };
}
const CAUSE = "fix dispatch refused: a CI run for <sha> is queued or in progress";

test("W1-T17242 criterion 1: the first pass that reads no live CI run dispatches the held fix", async (t) => {
  const error = await refusal(true);
  let live = true;
  const b = board(t, error, () => live);
  const running = await b.sweep(REFUSED + 10 * MIN);
  assert.equal(running.dispatched, 0);
  live = false;
  assert.deepEqual(await b.sweep(REFUSED + 29 * MIN), { dispatched: 1, held: undefined });

  const main = board(t, error);
  assert.deepEqual(await main.sweep(REFUSED + 29 * MIN), { dispatched: 0,
    held: { cause: CAUSE, probe: "unprobed", next: iso(REFUSED + 40 * MIN), backoff: 40 * MIN } }, "control: with no read the delay decides");
});

test("W1-T17242 criterion 2: a run still live holds the head past its retry time", async (t) => {
  const b = board(t, await refusal(true), () => true);
  const late = await b.sweep(REFUSED + 55 * MIN);
  assert.equal(late.dispatched, 0);
  assert.equal(late.held?.probe, "present");
  assert.equal(late.held?.cause, CAUSE);
  assert.deepEqual(b.reads, [HEAD], "one read of the held head in the pass");
});

test("W1-T17242 criterion 3: an unread run keeps the delay, and another cause makes no CI read", async (t) => {
  const unread = board(t, await refusal(true), () => undefined);
  const held = await unread.sweep(REFUSED + 29 * MIN);
  assert.deepEqual(held, { dispatched: 0, held: { cause: CAUSE, probe: "unprobed", next: iso(REFUSED + 40 * MIN), backoff: 40 * MIN } });
  assert.equal((await unread.sweep(REFUSED + 41 * MIN)).dispatched, 1, "and the delay still ends it");

  for (const error of ["transport failed: ECONNRESET", await refusal(undefined)]) {
    const other = board(t, error, () => false);
    assert.equal((await other.sweep(REFUSED + 29 * MIN)).dispatched, 0, error);
    assert.deepEqual(other.reads, [], error);
  }
});
