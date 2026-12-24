// Core #23026 and #23065, 2026-12-21: each red pull request drew a stall report reading "already escalated (reason
// unreadable: no escalation of this PR ...)" while its fix only waited for a CI run that was still going.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { recheckFixDispatch, runSweep, type FixDispatchEnvelope, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "5d1b0f6c9f3e4a7788c2be0a94f1d6537ac0e218";
const MIN = 60_000;
const REFUSED = Date.parse("2026-12-21T15:08:00.000Z");
type Row = Record<string, unknown>;
const iso = (ms: number) => new Date(ms).toISOString();

const red: OpenPrView = { prNumber: 23065, prUrl: "https://github.com/acme/remudero/pull/23065", taskId: "W1-T17602",
  headSha: HEAD, headRefName: "run-W1-T17602-1797860000000", reviewState: "none", checksState: "red", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: iso(REFUSED), autoMergeArmed: false,
  ciFailures: [{ name: "coverage-shard (4/16)", logTail: "not ok 1 - the ledger reader opens every archive" }] } as OpenPrView;

/** The text the fix child really refuses with, so the cause this blocker reads cannot drift from it. */
async function liveRunRefusal(): Promise<string> {
  const result = await recheckFixDispatch({ schema: 1, fixKey: `W1-T17602@${HEAD}`, decidedAtMs: REFUSED, pr: red,
    evidence: { unmetCriteria: [], ciFailures: red.ciFailures } } as unknown as FixDispatchEnvelope, {
    hold: () => undefined, log: () => {}, readLivePr: async () => ({ state: "OPEN", headSha: HEAD }),
    readTask: () => ({ found: true, merged: false, retired: false }), readLiveCiRun: async () => true });
  assert.equal(result.ok, false);
  return `fix dispatch refused: ${(result as { reason: string }).reason}`;
}

const failure = (error: string, at = REFUSED): Row =>
  ({ ts: iso(at), step: "sweep.fix.dispatch_failed", pr_number: red.prNumber, head_sha: HEAD, error });

/** One earlier wait of an hour for each error, so a refusal books its retry an hour out. */
const waited = (error: string): Row[] => [
  { ts: iso(REFUSED - 180 * MIN), step: "sweep.fix.dispatch_failed", pr_number: 23001, head_sha: "c".repeat(40), error },
  { ts: iso(REFUSED - 120 * MIN), step: "fix.dispatch", pr_number: 23001, head_sha: "c".repeat(40) }];

function board(t: TestContext, seed: Row[], over: Partial<SweepDeps> = {}, view: OpenPrView = red) {
  const { path: ledgerPath } = writeLedger([], { scope: t });
  const rows = [...seed];
  const pages: string[] = [];
  let dispatched = 0;
  const sweep = async (at: number) => {
    const from = rows.length;
    await runSweep([{ ...view }], { arm: () => {}, close: () => {}, dispatchFix: () => { dispatched++; },
      escalate: (_pr, reason) => { pages.push(reason); }, runId: `pass-${at}`, ledgerPath, now: () => at,
      readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: iso(at), ...row }); },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "the cause clears by itself" }),
      workerAdmissionHold: () => undefined, ...over } as SweepDeps);
    const fresh = rows.slice(from);
    const disposed = fresh.find((row) => row.step === "sweep.disposed" && row.dispatch_held !== undefined);
    return { disposed, stuck: fresh.filter((row) => row.step === "pr.stuck"), dispatched };
  };
  return { pages, sweep };
}

test("W1-T17721 a fix held for a live CI run is awaiting CI", async (t) => {
  const error = await liveRunRefusal();
  // The run is read live, or it cannot be read and the recorded refusal stands: both wait for CI.
  for (const live of [true, undefined]) {
    const b = board(t, [...waited(error), failure(error)], { refreshCiRunForHead: async () => live });
    const { disposed, stuck, dispatched } = await b.sweep(REFUSED + 3 * MIN);
    assert.equal(dispatched, 0);
    assert.equal(disposed?.blocker, "awaiting-ci");
    assert.equal(disposed?.blocker_owner, "ci");
    assert.deepEqual([stuck, b.pages], [[], []], "a wait of minutes files no stall report");
  }
});

test("W1-T17721 a fix held with a retry booked is own red", async (t) => {
  const error = "transport failed: ECONNRESET";
  const b = board(t, [...waited(error), failure(error)]);
  const { disposed, stuck, dispatched } = await b.sweep(REFUSED + 3 * MIN);
  assert.equal(dispatched, 0);
  assert.equal(disposed?.next_retry_at, iso(REFUSED + 60 * MIN));
  assert.equal(disposed?.blocker, "own-red");
  assert.equal(disposed?.blocker_owner, "fix-lane");
  assert.deepEqual([stuck, b.pages], [[], []]);
  // The hold is not silent for ever: past the own-red backstop the stage is reported, still under its own name.
  const late = await b.sweep(REFUSED + 50 * MIN);
  assert.equal(late.stuck[0]?.blocker, "own-red");
  assert.match(b.pages[0] ?? "", /own-red for 47 minutes/);
});

test("W1-T17721 a hold with no escalation is never called already escalated", async (t) => {
  const reviewed: OpenPrView = { ...red, checksState: "green", ciFailures: undefined, reviewState: "failure", priorStrikes: 1,
    unmetCriteria: [{ claim: "the reader opens every archive", reason: "one form is skipped" }] as OpenPrView["unmetCriteria"],
    strikeHistory: [{ strike: 1, round: "fresh", unmetCount: 1, unmetClaims: ["the reader opens every archive"], ciGreen: true, reviewState: "failure" }],
    progressEscalation: { loop: "the same finding failed twice", reason: "another round repeats the edit", judged: true } };
  // The light pass leaves the question for the full sweep, so nobody has been told when the stall report runs.
  const light = { actionable: (d: string) => d === "post-review" } as Partial<SweepDeps>;
  const b = board(t, [], light, reviewed);
  await b.sweep(REFUSED);
  assert.equal(b.pages.length, 1);
  assert.match(b.pages[0]!, /DIAGNOSIS: the fix lane's own hold, not yet escalated: .*; this pass: \S+/);
  assert.doesNotMatch(b.pages[0]!, /already escalated/);

  const told = board(t, [{ ts: iso(REFUSED - 5 * MIN), step: "sweep.disposed", pr_number: red.prNumber, head_sha: HEAD,
    disposition: "blocked-fixable", acted: false, stand_down_reason: "the judge stopped the loop", progress_escalated_key: "k",
    blocker: "review-failed", blocker_since: iso(REFUSED - 5 * MIN) }], light, reviewed);
  await told.sweep(REFUSED);
  assert.match(told.pages[0] ?? "", /already escalated at .*the judge stopped the loop/, "control: a recorded escalation is named");
});

test("W1-T17721 a dispatch hold that escalated still reads escalated", async (t) => {
  // Even the live-CI cause: once a person was told about this cause at this head, the row says so.
  for (const error of ["transport failed: ECONNRESET", await liveRunRefusal()]) {
    const b = board(t, [...waited(error), failure(error, REFUSED - MIN), failure(error)], {
      fixProgressJudge: async () => ({ verdict: "escalate", loop: "dispatch", reason: "the same refusal repeats" }) });
    const first = await b.sweep(REFUSED + 3 * MIN);
    assert.equal(first.disposed?.blocker, "escalated", "the pass that escalates says so");
    assert.equal(b.pages.length, 1);
    const later = await b.sweep(REFUSED + 6 * MIN);
    assert.equal(later.disposed?.blocker, "escalated");
    assert.equal(later.disposed?.blocker_owner, "NONE");
    assert.equal(b.pages.length, 1, "and nobody is asked twice");
  }
  // A row written before causes were keyed names no cause, and still counts.
  const old = board(t, [...waited("spawn EAGAIN"), failure("spawn EAGAIN"), { ts: iso(REFUSED + MIN), step: "sweep.disposed", pr_number: red.prNumber,
    head_sha: HEAD, acted: false, fix_dispatch_failed_escalated: true, stand_down_reason: "dispatch failed three times",
    blocker: "own-red", blocker_since: iso(REFUSED + MIN) }], { actionable: (d) => d === "post-review" });
  const { disposed, stuck } = await old.sweep(REFUSED + 2 * MIN);
  assert.equal(disposed?.blocker, "escalated");
  assert.match(String(stuck[0]?.diagnosis), /already escalated at .*dispatch failed three times/, "the report names that escalation");
});
