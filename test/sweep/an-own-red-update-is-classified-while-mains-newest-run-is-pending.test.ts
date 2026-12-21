import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const AS_OF = new Date(NOW).toISOString();
const MAIN = "a".repeat(40);
const OLDER_MAIN = "b".repeat(40);
const RED_CHECK = "coverage-shard (4/8)";
const PR: OpenPrView = {
  prNumber: 196, prUrl: "https://github.com/fixture/repo/pull/196",
  headSha: "c".repeat(40), headRefName: "dependabot/npm_and_yarn/sdk", isDependabot: true,
  reviewState: "none", checksState: "red", mergeState: "clean", autoMergeArmed: false,
  ciFailures: [{ name: RED_CHECK, logTail: "# fail 1" }], unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: AS_OF, changedFiles: ["package.json", "package-lock.json"],
};

const PENDING_MAIN = {
  step: "main.health.observed", sha: MAIN, state: "undetermined", decided_by_sha: OLDER_MAIN,
  ci_sha: OLDER_MAIN, ci_state: "green", evidence_depth: 2, failing_checks: [], observed_checks: [RED_CHECK],
};

async function sweepReading(behind: number | undefined, main: Record<string, unknown> = PENDING_MAIN) {
  const rows: Record<string, unknown>[] = [{ ...main, ts: AS_OF }];
  const signals: Array<Parameters<NonNullable<SweepDeps["depReview"]>>[2]> = [];
  const unexpected = () => assert.fail("only the dependency lane may act in this fixture");
  await runSweep([{ ...PR }], {
    ledgerPath: "/nonexistent-rmd-w1-t17122/ledger.ndjson", runId: "W1-T17122", now: () => NOW,
    readLedger: () => rows.slice(), appendLine: (_path, row) => { rows.push(row); },
    behindMainByPr: behind === undefined ? new Map() : new Map([[PR.prNumber, behind]]),
    arm: unexpected, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
    depReview: (_pr, _refresh, signal) => { signals.push(signal); return "hold"; },
  }, DEFAULT_SWEEP_POLICY);
  const disposition = rows.find(row => row.step === "sweep.disposed" && row.pr_number === PR.prNumber);
  return { signals, disposition };
}

test("W1-T17122 criterion 1: a head based at or before older green main reads main-passes", async () => {
  for (const behind of [2, 3]) {
    assert.deepEqual((await sweepReading(behind)).signals, ["main-passes"]);
  }
});

test("W1-T17122 criterion 2: the older green needs a measured qualifying base and evidence depth", async () => {
  const cases = [
    { behind: 1, main: PENDING_MAIN, reason: "the branch point is newer than the evidence" },
    { behind: undefined, main: PENDING_MAIN, reason: "the PR distance is unknown" },
    { behind: 2, main: { ...PENDING_MAIN, evidence_depth: undefined }, reason: "the evidence depth is unknown" },
    { behind: 2, main: { ...PENDING_MAIN, evidence_depth: 0 }, reason: "zero depth does not locate an older commit" },
    { behind: 2, main: { ...PENDING_MAIN, decided_by_sha: MAIN, ci_sha: MAIN, evidence_depth: 0 },
      reason: "the deciding commit is main's head" },
    { behind: 2, main: { ...PENDING_MAIN, ci_state: "red", head_reproduction: "cleared" },
      reason: "an older red cleared at the head supplies no older green evidence" },
    { behind: 2, main: { ...PENDING_MAIN, advisory_failing_checks: [RED_CHECK] },
      reason: "the older run failed the check as an advisory check" },
    { behind: 2, main: { ...PENDING_MAIN, observed_checks: ["ci"] },
      reason: "the older run supplied no evidence for the check" },
  ];
  for (const { behind, main, reason } of cases) {
    assert.deepEqual((await sweepReading(behind, main)).signals, ["unclassified"], reason);
  }
  assert.deepEqual((await sweepReading(2)).signals, ["main-passes"], "the same head qualifies with complete evidence");
});

test("W1-T17122 criterion 3: the disposed row carries the same own-red signal sent to dependency review", async () => {
  for (const [behind, expected] of [[2, "main-passes"], [1, "unclassified"]] as const) {
    const { disposition, signals } = await sweepReading(behind);
    assert.equal(disposition?.dependabot_refresh, "own");
    assert.equal(disposition?.dependabot_own_red, expected);
    assert.deepEqual(signals, [expected]);
  }
});
