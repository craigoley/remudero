// W1-T17135: #22463 (2026-12-16) waited an hour and a half for a person's risk decision while all 51 of its sweep
// rows said `security-unknown-hold`, owner security-policy, and #24197 (2026-12-26) said `awaiting-arm`. The true
// reason stood only in `stand_down_reason`, so a reader chased a security result that had long turned safe.
import assert from "node:assert/strict";
import { test } from "node:test";

import { RISK_JUDGE_INPUT_VERSION } from "#src/lib/risk-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { RISK_OVERRIDE_OBSERVED_STEP, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.UTC(2026, 11, 16, 9, 0);
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const N = 22463;
const HEAD = "a".repeat(39) + "1";
const TASK = "W1-T990135";
const PR_URL = `https://github.com/craigoley/remudero/pull/${N}`;
const ISSUE = "https://github.com/craigoley/remudero-ops/issues/4489";
type Row = Record<string, unknown>;

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: N, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797400000000`,
  checksState: "green", reviewState: "success", autoMergeArmed: false, priorStrikes: 0, unmetCriteria: [], lastActivityAt: ago(5), ...over,
});
const at = (minutes: number, step: string, over: Row = {}): Row =>
  ({ ts: ago(minutes), run_id: "EARLIER", task_id: TASK, step, pr_number: N, pr_url: PR_URL, head_sha: HEAD, ...over });
const reviewed = at(40, "review.posted", { state: "success", capped: false, plan_only: false });
const armFailed = (verdict: string): Row => at(25, "automerge.arm_failed", { outcome: "arm-error-ignored", error: `security merge ${verdict}` });
const UNKNOWN = armFailed("unknown: codeql-configuration-not-found");
const BLOCKED = armFailed("blocked: new-high-or-critical-security-alert");
/** The judge names no reason a fix round could act on, so the head goes straight to a person. */
const decided = at(12, "risk_judge.decision", { verdict: "high", confidence: 0.8, action: "escalate", reason: "verdict is high" });
const escalated = (over: Row = {}): Row => at(12, "risk_judge.escalated", { issue_url: ISSUE, judge_input_version: RISK_JUDGE_INPUT_VERSION, ...over });

function fixture(rows: Row[], over: Partial<SweepDeps> = {}) {
  const ledger = writeLedger([reviewed, ...rows]);
  const armed: string[] = [];
  const escalations: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "w1-t17135", now: () => NOW,
    arm: (pr) => { armed.push(pr.headSha); return "arm-error-ignored"; },
    close: () => {}, dispatchFix: () => {}, postReview: () => {}, escalate: (_pr, reason) => { escalations.push(reason); }, ...over,
  };
  const rowsOf = (step: string): Row[] => readLedgerLines(ledger.path).filter((row) => row.step === step) as Row[];
  const pass = async (pr = view(), extra: Partial<SweepDeps> = {}): Promise<Row> => {
    const before = rowsOf("sweep.disposed").length;
    await runSweep([pr], { ...deps, ...extra });
    const written = rowsOf("sweep.disposed").slice(before);
    assert.equal(written.length, 1, "the pass wrote this pull request's row");
    return written[0]!;
  };
  return { armed, escalations, rowsOf, pass };
}

test("W1-T17135 criterion 1: a head waiting for a risk decision is recorded as escalated and names the decision and its issue", async () => {
  const roundSpent = [at(20, "fix.dispatch", { mode: "reviewer-unmet" }),
    at(20, "parked_pr.remedy", { cause: "risk-judge-escalated", remedy: "fix-on-pr", outcome: "taken" })];
  const cases: Array<[string, Row[], Partial<SweepDeps>?]> = [
    ["its newest arm failed on an unknown security result", [UNKNOWN, decided, escalated()]],
    ["no arm was tried", [decided, escalated()]],
    ["the sweep armed it before the judge stopped it", [at(30, "sweep.disposed", { disposition: "mergeable", acted: true, arm_outcome: "armed" }), decided, escalated()]],
    ["its one fix round is spent", [...roundSpent, UNKNOWN, { ...decided, reasons: ["no census run is shown"] }, escalated()]],
    ["a light pass reads it", [UNKNOWN, decided, escalated()], { actionable: () => false, standDownReasonFor: () => "deferred to full sweep (light pass)" }],
  ];
  for (const [name, rows, over] of cases) {
    const row = await fixture(rows, over).pass();
    assert.equal(row.disposition, "mergeable", name);
    assert.equal(row.blocker, "escalated", name);
    assert.equal(row.blocker_owner, "NONE", name);
    assert.match(String(row.reason), new RegExp(`^risk judge escalated this head, no operator override recorded — see ${ISSUE}`), name);
    assert.doesNotMatch(`${row.reason} ${row.blocker_cause ?? ""}`, /security hold|arming auto-merge/, name);
  }
});

test("W1-T17135 criterion 2: without a standing risk refusal each head keeps the blocker it has today", async () => {
  const hold = at(10, "automerge.hold_engaged", { by: "operator", reason: "wait for the release", authority: "interactive-cli" });
  const cases: Array<[string, string, Row[], Partial<OpenPrView>?]> = [
    ["no escalation", "security-unknown-hold", [UNKNOWN]],
    ["no escalation and no failed arm", "awaiting-arm", []],
    ["an operator override", "security-unknown-hold", [UNKNOWN, decided, escalated(), at(5, RISK_OVERRIDE_OBSERVED_STEP, { by: "cao825" })]],
    ["a later judgment that proceeds", "security-unknown-hold", [UNKNOWN, decided, escalated(), at(5, "risk_judge.decision", { verdict: "low", confidence: 0.9, action: "proceed" })]],
    ["another head's escalation", "security-unknown-hold", [UNKNOWN, escalated({ head_sha: "b".repeat(40) })]],
    ["a blocked security result", "security-alert-hold", [BLOCKED, decided, escalated()]],
    ["an operator merge hold", "operator-hold", [UNKNOWN, decided, escalated(), hold]],
    ["auto-merge already on", "armed-idle", [decided, escalated()], { autoMergeArmed: true }],
  ];
  for (const [name, blocker, rows, over] of cases) {
    const row = await fixture(rows).pass(view(over));
    assert.equal(row.blocker, blocker, name);
    assert.doesNotMatch(String(row.reason), /^risk judge escalated/, name);
  }
});

test("W1-T17135 criterion 3: over two passes the head is never armed and no second issue or stall question is opened", async () => {
  const f = fixture([UNKNOWN, decided, escalated()]);
  await f.pass();
  await f.pass(view(), { now: () => NOW + 5 * 60_000 });
  assert.deepEqual(f.armed, []);
  assert.deepEqual(f.escalations, []);
  assert.equal(f.rowsOf("risk_judge.escalated").length, 1, "the judge's own issue stays the only one");
  assert.equal(f.rowsOf("automerge.arm_failed").length, 1, "no new arm was tried");
});
