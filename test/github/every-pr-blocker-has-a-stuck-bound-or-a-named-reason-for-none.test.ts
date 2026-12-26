// W1-T12840: eleven of the seventeen blockers had no stuck bound, and only six of those were climbed or reported by
// anything else. A pull request held as review-failed, base-red, held-draft, operator-hold or stale-reviewer-withheld
// could wait for ever with nobody told: #21591 sat review-failed for 14 hours on 2026-12-04.
import assert from "node:assert/strict";
import { test } from "node:test";

// A namespace import, so the file loads at a base without the new list and each test fails on its own.
import * as blockers from "#src/lib/pr-blocker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;
type PrBlocker = blockers.PrBlocker;
const NOW = Date.UTC(2026, 11, 26, 12);
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const N = 12840;
const HEAD = "c".repeat(40);
/** Each new bound's own class over the trailing 14 days (core ledger, 2026-12-12 to 2026-12-26): cleared episodes and their p95 in minutes. */
const MEASURED: Record<string, { episodes: number; p95?: number }> = {
  "review-failed": { episodes: 373, p95: 167.5 },
  "base-red": { episodes: 42, p95: 91.4 },
  "stale-reviewer-withheld": { episodes: 5, p95: 69.1 },
  "held-draft": { episodes: 1, p95: 0.4 },
  "operator-hold": { episodes: 0 },
};
const POOLED_P95 = 115.8;
const bounds = DEFAULT_SWEEP_POLICY.stageBackstops;
const boundOf = (blocker: string): number => {
  const bound = bounds[blocker as PrBlocker];
  assert.ok(bound, `${blocker} has a bound`);
  return bound.minutes;
};

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: N, prUrl: `https://github.com/craigoley/remudero/pull/${N}`, taskId: "W1-T990840", headSha: HEAD,
  headRefName: "run-W1-T990840-1798000000000", checksState: "green", reviewState: "success", autoMergeArmed: false,
  priorStrikes: 0, unmetCriteria: [], lastActivityAt: ago(5), ...over,
});
/** What puts a pull request in each blocker through the real sweep. */
const HELD: Record<string, { pr: Partial<OpenPrView>; rows?: Row[]; deps?: Partial<SweepDeps> }> = {
  "review-failed": { pr: { reviewState: "failure", unmetCriteria: [{ claim: "c", met: false, reason: "r" } as never] },
    deps: { claimFixAdmission: () => ({ admitted: false, reason: "the last fix round ruled NEEDS_SCOPE and no scope amendment has merged" }) } },
  "base-red": { pr: { checksState: "red", ciFailures: [{ name: "ci-gate", logTail: "main red" }] },
    rows: [{ step: "main.health.observed", sha: "main-sha", state: "red", failing_checks: ["ci-gate"] }] },
  "held-draft": { pr: { isDraft: true } },
  "operator-hold": { pr: {}, rows: [{ step: "automerge.hold_engaged", pr_number: N, by: "operator", reason: "wait", authority: "interactive-cli" }] },
  "stale-reviewer-withheld": { pr: { reviewState: "none" }, deps: { reviewerCodeStaleThisPass: () => ({ oldSha: "old", newSha: "new" }) } },
};

function fixture(blocker: string, minutes: number, extra: Row[] = [], over: Partial<SweepDeps> = {}) {
  const held = HELD[blocker]!;
  const ledger = writeLedger([{ ts: ago(minutes), run_id: "old", task_id: "W1-T990840", step: "sweep.disposed", pr_number: N, head_sha: HEAD,
    disposition: "wait", acted: false, blocker, blocker_since: ago(minutes) }, ...(held.rows ?? []), ...extra]);
  const acts: string[] = [];
  const escalations: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "w1-t12840", now: () => NOW,
    arm: () => { acts.push("arm"); return "armed"; }, close: () => { acts.push("close"); }, dispatchFix: () => { acts.push("fix"); },
    updateBranch: (() => { acts.push("refresh"); return Promise.resolve({ outcome: "updated" }); }) as never,
    postReview: (pr) => { ledger.append([{ step: "review.skipped_stale_reviewer_code", pr: String(pr.prNumber), run_id: "w1-t12840" }]); },
    escalate: (_pr, reason) => { escalations.push(reason); }, ...held.deps, ...over,
  };
  const rows = (step: string): Row[] => readLedgerLines(ledger.path).filter((row) => row.step === step) as Row[];
  const pass = (now = NOW) => runSweep([view(held.pr)], { ...deps, now: () => now });
  return { acts, escalations, rows, pass };
}

test("W1-T12840 criterion 1: a pull request held past the bound of each of the five blockers is reported stuck", async () => {
  for (const blocker of Object.keys(HELD)) {
    const bound = boundOf(blocker);
    const past = fixture(blocker, bound + 1);
    await past.pass();
    assert.equal(past.rows("sweep.disposed").at(-1)?.blocker, blocker, `setup sanity: the pass records ${blocker}`);
    const stuck = past.rows("pr.stuck");
    assert.equal(stuck.length, 1, blocker);
    assert.equal(stuck[0]!.blocker, blocker);
    assert.equal(stuck[0]!.bound_minutes, bound, blocker);
    const stalls = past.escalations.filter((reason) => reason.startsWith("PR stage stalled:"));
    assert.equal(stalls.length, 1, blocker);
    assert.match(stalls[0]!, new RegExp(`${blocker} for ${bound + 1} minutes \\(BACKSTOP ${bound}\\)`));

    const inside = fixture(blocker, bound - 1);
    await inside.pass();
    assert.equal(inside.rows("sweep.disposed").at(-1)?.blocker, blocker);
    assert.deepEqual(inside.rows("pr.stuck"), [], `${blocker} inside its bound is not stuck`);
  }
});

test("W1-T12840: a failed review whose repair is running or has just ended is not reported stuck", async () => {
  const minutes = boundOf("review-failed") + 1;
  const who = { pr_number: N, task_id: "W1-T990840", head_sha: HEAD };
  const ended = (at: number): Row => ({ ...who, run_id: "round", ts: ago(at), step: "fix.dispatch" });
  const handedOver: Row = { ...who, run_id: "w1-t12840", ts: ago(20), step: "sweep.disposed", disposition: "blocked-fixable", acted: true,
    blocker: "review-failed", blocker_since: ago(2 * minutes) };
  // A pass that only observes: a full pass would settle the round itself, as no repair process stands behind this fixture.
  const report = async (rows: Row[]) => {
    const f = fixture("review-failed", 2 * minutes, rows, { actionable: () => false });
    await f.pass();
    assert.equal(f.rows("sweep.disposed").at(-1)?.blocker, "review-failed", "setup sanity");
    return { stuck: f.rows("pr.stuck").length, told: f.escalations.filter((reason) => reason.startsWith("PR stage stalled:")).length };
  };
  assert.deepEqual(await report([ended(minutes)]), { stuck: 1, told: 1 }, "a round that ended a whole bound ago keeps nothing silent");
  assert.deepEqual(await report([ended(minutes), handedOver]), { stuck: 0, told: 0 }, "a newer round is running");
  assert.deepEqual(await report([ended(10)]), { stuck: 0, told: 0 }, "a round has just ended");
});

test("W1-T12840 criterion 2: the six older bounds and the SLO ladder's members are unchanged", () => {
  const older = Object.fromEntries(Object.entries(bounds).filter(([blocker]) => !Object.hasOwn(MEASURED, blocker)));
  assert.deepEqual(older, Object.fromEntries([["awaiting-arm", 30], ["security-alert-hold", 30], ["security-unknown-hold", 30],
    ["conflict", 30], ["own-red", 45], ["awaiting-review", 30]].map(([blocker, minutes]) => [blocker, { kind: "BACKSTOP", minutes }])));
  assert.deepEqual([...blockers.SLO_CLIMBING_BLOCKERS],
    ["awaiting-ci", "strikes-exhausted", "escalated", "conflict", "plan-proof-unrunnable", "other"]);
});

test("W1-T12840 criterion 3: each new bound is at or above its class's measured p95", () => {
  for (const [blocker, { episodes, p95 }] of Object.entries(MEASURED)) {
    const minutes = boundOf(blocker);
    assert.ok(minutes >= (p95 ?? 0), `${blocker}: ${minutes} is at or above ${p95}`);
    // Below the fewest episodes that give a quantile, the class's own p95 is only its longest wait.
    if (episodes < blockers.BLOCKER_DEADLINE_MIN_EPISODES) assert.ok(minutes >= POOLED_P95, `${blocker}: ${minutes} is at or above the pooled p95`);
  }
});

test("W1-T12840 criterion 4: every blocker has a stuck bound or a named reason for having none", () => {
  const unbounded = blockers.BLOCKERS_REPORTED_ELSEWHERE;
  assert.ok(blockers.PR_BLOCKERS.length >= 17, "the census walks the whole vocabulary");
  const census = (all: readonly string[]): string[] =>
    all.filter((blocker) => Object.hasOwn(bounds, blocker) === (Object.hasOwn(unbounded, blocker) && (unbounded[blocker as PrBlocker] ?? "").trim().length > 20));
  assert.deepEqual(census(blockers.PR_BLOCKERS), [], "each is in exactly one of the two lists");
  assert.deepEqual(census([...blockers.PR_BLOCKERS, "a-new-blocker"]), ["a-new-blocker"], "a blocker in neither list is refused");
});

test("W1-T12840 criterion 5: an operator hold past its bound is reported once and never refreshed, rebuilt or merged", async () => {
  const f = fixture("operator-hold", boundOf("operator-hold") + 1);
  await f.pass();
  await f.pass(NOW + 30 * 60_000);
  await f.pass(NOW + 26 * 60 * 60_000);
  assert.equal(f.rows("sweep.disposed").at(-1)?.blocker, "operator-hold");
  assert.equal(f.rows("pr.stuck").length, 1, "one report for the episode, however long it lasts");
  assert.equal(f.escalations.length, 1);
  assert.deepEqual(f.acts, [], "nothing armed, closed, fixed or refreshed it");
  assert.equal(blockers.SLO_CLIMBING_BLOCKERS.includes("operator-hold"), false);
  assert.equal(blockers.decideSloRung({ blocker: "operator-hold", owner: "operator", reasonClass: "other",
    blockerAgeMs: 7 * 86_400_000, deadlineMs: 60_000, rungHistory: [], nowMs: NOW }).rung, "none");
});
