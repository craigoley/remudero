import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn, fixedClock, systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { NEEDS_HUMAN_LABEL, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import type { Plan } from "#src/lib/plan.js";
import * as recovery from "#src/lib/pr-recovery-record.js";
import { readRecoveryRecords, recoveryRecordFor, recoveryTransition,
  type RecoveryKey, type RecoveryOperationReceipt, type RecoveryPrRead } from "#src/lib/pr-recovery-record.js";
import { createPrRecoveryRecorder } from "#src/lib/pr-recovery-recorder.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NEXT = "c".repeat(40);
const START = systemClock.now();
const KEY: RecoveryKey = { repo: "owner/repo", pr_number: 1866, head_sha: HEAD, failure_class: "review" };
const OPEN: RecoveryPrRead = { repo: KEY.repo, pr_number: KEY.pr_number, state: "open", head_sha: HEAD, base_sha: BASE };
const PAIR = { head_sha: HEAD, base_sha: BASE, observed_at: fixedClock(START).iso() };
const WAKE = recoveryTransition(KEY, { step: "pr.recovery.woke", at: PAIR.observed_at }, "wake").transition_id;

test("a recovery action acts only when a fresh read matches the record", async t => {
  const variants: Array<[RecoveryPrRead | undefined, string | undefined]> = [
    [OPEN, undefined],
    [{ ...OPEN, head_sha: NEXT }, "recovery_pr_head_moved"],
    [{ ...OPEN, base_sha: NEXT }, "recovery_pr_base_moved"],
    [{ ...OPEN, repo: "owner/other" }, "recovery_pr_identity_moved"],
    [{ ...OPEN, pr_number: 2 }, "recovery_pr_identity_moved"],
    [{ ...OPEN, state: "closed" }, "recovery_pr_closed"],
    [{ ...OPEN, state: "merged" }, "recovery_pr_merged"],
    [undefined, "recovery_pr_read_unobservable"],
  ];
  for (const [live, reason] of variants) {
    const order: string[] = [];
    const receipt = await recovery.fencedRecoveryAction({ key: KEY, evidence: PAIR }, {
      action: "update-branch", transitionId: WAKE, nowMs: START, priorReceipts: undefined,
      readPr: async () => { order.push("read"); return live; },
      act: () => { order.push("act"); },
      writeReceipt: row => { order.push(row.phase); },
      readPostcondition: async () => NEXT,
    });
    assert.equal(receipt?.reason, reason);
    assert.deepEqual(order, reason ? ["read", live ? "stale" : "unobservable"] : ["read", "pending", "act", "applied"]);
  }

  const stale = await recovery.fencedRecoveryAction({ key: KEY, evidence: { ...PAIR, head_sha: NEXT } }, {
    action: "update-branch", transitionId: WAKE, nowMs: START, priorReceipts: undefined,
    readPr: async () => OPEN, act: () => assert.fail("unmatched evidence authorized an update"),
    writeReceipt: () => {}, readPostcondition: async () => undefined,
  });
  assert.equal(stale?.reason, "recovery_evidence_pair_mismatch");

  const unreadable = await recovery.fencedRecoveryAction({ key: KEY, evidence: PAIR }, {
    action: "update-branch", transitionId: WAKE, nowMs: START, priorReceipts: undefined,
    readPr: async () => { throw new Error("GitHub unavailable"); },
    act: () => assert.fail("an unreadable PR authorized an update"),
    writeReceipt: () => {}, readPostcondition: async () => undefined,
  });
  assert.equal(unreadable?.reason, "recovery_pr_read_unobservable");

  const f = fixture(t);
  const { wake } = await f.opened();
  const [evidence] = f.rows("pr.recovery.evidence");
  assert.deepEqual([evidence?.head_sha, evidence?.base_sha], [HEAD, BASE]);
  f.setLive({ ...OPEN, base_sha: NEXT });
  await f.pass(wake);
  assert.equal(f.updateRequests(), 0);
  assert.deepEqual(f.operation().map(row => [row.base_sha, row.phase, row.reason]),
    [[BASE, "stale", "recovery_pr_base_moved"]]);

  const legacy = fixture(t);
  await legacy.pass(START, false, [PR], { readRecoveryPr: undefined });
  const [opening] = legacy.rows("pr.recovery.opened");
  assert.ok(opening);
  const due = Date.parse(String(opening.wake_at));
  await legacy.pass(due);
  assert.equal(legacy.updateRequests(), 0);
  assert.deepEqual(legacy.operation().map(row => [row.phase, row.reason]),
    [["unobservable", "recovery_evidence_unobservable"]]);
  await legacy.pass(due + 1);
  assert.equal(legacy.updateRequests(), 1);
  const [original, retry] = legacy.operation();
  assert.equal(retry.phase, "pending");
  assert.equal(retry.transition_id, original.transition_id);
  assert.equal(legacy.rows("pr.recovery.woke").length, 1);
});

const PR: OpenPrView = {
  prNumber: KEY.pr_number, prUrl: `https://github.com/${KEY.repo}/pull/${KEY.pr_number}`, taskId: "W1-T12118",
  headRefName: `run-W1-T12118-${START}`, headSha: HEAD, reviewState: "failure", checksState: "green", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: PAIR.observed_at, autoMergeArmed: false,
  reviewSummary: "contradictory decision", reviewInputDigest: "input-a", currentMergeBaseSha: "d".repeat(40),
};

function fixture(t: TestContext, pr = PR) {
  let now = START;
  let live = OPEN;
  let updateRequests = 0;
  let closeRequests = 0;
  let rebuildNotes = 0;
  let issueVisible = false;
  let parentReads = 0;
  let verifiedParents = [HEAD, BASE];
  const issued: Array<OpenIssue & { labels: string[] }> = [];
  const ledger = writeLedger([{
    run_id: "review", task_id: pr.taskId, step: "review.posted", pr_url: pr.prUrl, head_sha: pr.headSha,
    review_input_digest: pr.reviewInputDigest, review_decision_digest: "decision", state: "failure", unmet_criteria: [], reasons: [],
  }], { scope: t });
  const rows = (step: string) => readLedgerUnionRecordsSync(ledger.dir).rows.filter(row => row.step === step &&
    (row.key as RecoveryKey | undefined)?.failure_class === KEY.failure_class);
  const operation = () => rows("pr.recovery.operation");
  const issues: IssueGateway = {
    listOpen(label) {
      return issueVisible ? issued.filter(issue => issue.labels.includes(label)) : [];
    },
    create(title, body, labels) {
      assert.equal(operation().filter(row => row.action === "escalate" && row.phase === "pending").length, 1);
      const number = issued.length + 100;
      const url = `https://github.com/${KEY.repo}/issues/${number}`;
      issued.push({ number, url, title, body, labels });
      return url;
    },
  };
  const effects = buildSweepEffects({
    owner: "owner", repo: "repo", repoRoot: ledger.dir, config: { root: ledger.dir } as Config,
    ledgerPath: ledger.path, runId: "recovery", plan: { tasks: [], byId: new Map() } as unknown as Plan,
    log: () => {}, issuesImpl: issues, nowMsImpl: () => now, reloadPlanForFixImpl: () => undefined,
    readJsonImpl: async (args, options) => {
      if (args[1] === `repos/${KEY.repo}/pulls/${KEY.pr_number}`) {
        assert.deepEqual(options, { fresh: true, alone: true });
        return { number: live.pr_number, state: live.state === "merged" ? "closed" : live.state, merged: live.state === "merged",
          head: { sha: live.head_sha }, base: { sha: live.base_sha, repo: { full_name: live.repo } } };
      }
      if (args[1] === `repos/${KEY.repo}/git/commits/${NEXT}`) {
        parentReads++;
        return { parents: verifiedParents.map(sha => ({ sha })) };
      }
      if (args[1] === `repos/${KEY.repo}/commits/main`) {
        return { sha: BASE, commit: { committer: { date: PAIR.observed_at } } };
      }
      assert.fail(`unexpected GitHub request ${args.join(" ")}`);
    },
  });
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => readLedgerUnionRecordsSync(dir), current: readLedgerUnionRecordsSync,
  }, clockFromMillisFn(() => now));
  const unexpected = () => assert.fail("unexpected mutation");
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "recovery", now: () => now,
    close: () => { closeRequests++; unexpected(); }, arm: unexpected, dispatchFix: unexpected, postReview: unexpected,
    readLiveState: async () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    readMainRepair: effects.readMainRepair,
    updateBranch: async () => {
      assert.deepEqual(operation().filter(row => row.phase === "pending").map(row => row.action), ["update-branch"]);
      updateRequests++;
      return "updated" as const;
    },
    escalate: effects.escalate, observePrRecoveries: recorder.observe, readRecoveryPr: effects.readRecoveryPr,
    readOpenEscalations: effects.readOpenEscalations,
    strikeLadder: { readNotes: () => [], readAuthor: async () => "app/remudero-fleet",
      readMergeBase: async () => pr.currentMergeBaseSha, appendNote: () => { rebuildNotes++; return unexpected(); }, digest: unexpected },
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, repeatDispositionBound: Infinity, staleAfterDays: Infinity };
  async function pass(ms: number, mayAct = true, prs = [pr], overrides?: Partial<SweepDeps>) {
    now = ms;
    const result = await runSweep(prs, { ...deps, actionable: () => mayAct, ...overrides }, policy);
    await recorder.settled();
    return result;
  }
  async function opened() {
    await pass(START, false);
    const [record] = rows("pr.recovery.opened");
    assert.ok(record);
    return { wake: Date.parse(String(record.wake_at)), deadline: Date.parse(String(record.deadline_at)) };
  }
  return { ledger, rows, operation, pass, opened, issued, setLive: (observed: RecoveryPrRead) => { live = observed; },
    showIssue: () => { issueVisible = true; }, updateRequests: () => updateRequests,
    parentReads: () => parentReads, setParents: (parents: string[]) => { verifiedParents = parents; },
    closeRequests: () => closeRequests, rebuildNotes: () => rebuildNotes };
}

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail("recovery verification did not finish");
}

test("a recovery action writes one keyed receipt before acting and a replay acts nothing", async t => {
  await assert.rejects(recovery.fencedRecoveryAction({ key: KEY, evidence: PAIR }, {
    action: "update-branch", transitionId: WAKE, nowMs: START, priorReceipts: undefined,
    readPr: async () => OPEN, readPostcondition: async () => undefined,
    writeReceipt: () => { throw new Error("receipt append failed"); },
    act: () => assert.fail("an action ran without a receipt"),
  }), /receipt append failed/);

  const f = fixture(t);
  const { wake } = await f.opened();
  await f.pass(wake, true, [PR], { repairAdmissionSurface: "light", updateBranch: undefined });
  assert.deepEqual(f.rows("pr.recovery.woke"), []);
  await f.pass(wake);
  const [pending] = f.operation();
  assert.deepEqual([pending?.key, pending?.base_sha, pending?.action, pending?.phase], [KEY, BASE, "update-branch", "pending"]);
  assert.equal(pending.transition_id, f.rows("pr.recovery.woke")[0]?.transition_id);
  assert.deepEqual(f.rows("pr.recovery.terminal"), []);
  assert.equal(rotateLedger(f.ledger.path, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);
  assert.ok(readLiveLedgerRows(f.ledger.path).some(row => row.step === "pr.recovery.operation" &&
    row.phase === "pending" && row.transition_id === pending.transition_id));
  await f.pass(wake + 1, true, [PR], { repairAdmissionSurface: "light", updateBranch: undefined });
  assert.equal(f.updateRequests(), 1);
  assert.equal(f.operation().length, 1);

  const folded = readRecoveryRecords(readLedgerUnionRecordsSync(f.ledger.dir).rows);
  const record = recoveryRecordFor(folded, KEY);
  assert.ok(record);
  const replay = await recovery.fencedRecoveryAction(record, {
    action: "update-branch", transitionId: String(pending.transition_id), nowMs: wake + 1,
    priorReceipts: record.operations, writeReceipt: () => assert.fail("duplicate receipt"),
    readPr: async () => assert.fail("a replay has no action to fence"), act: () => assert.fail("duplicate action"),
    readPostcondition: async () => undefined,
  });
  assert.equal(replay?.phase, "pending");

  f.setLive({ ...OPEN, head_sha: NEXT });
  f.setParents([HEAD, "e".repeat(40)]);
  await f.pass(wake + 2, false, []);
  await until(() => f.parentReads() > 0);
  assert.deepEqual(f.rows("pr.recovery.terminal"), []);
  f.setParents([HEAD, BASE]);
  for (let pass = 3; pass < 8 && f.rows("pr.recovery.terminal").length === 0; pass++) {
    await f.pass(wake + pass, false, []);
    await delay(20);
  }
  assert.deepEqual(f.operation().map(row => [row.transition_id, row.phase]),
    [[pending.transition_id, "pending"], [pending.transition_id, "applied"]]);
  assert.deepEqual(f.rows("pr.recovery.terminal").map(row => [row.outcome, row.evidence]),
    [["superseded_by_head", `observed head ${NEXT}`]]);
  assert.equal(readLedgerUnionRecordsSync(f.ledger.dir).rows.filter(row => row.step === "sweep.strike_ladder.refreshed").length, 1);
  assert.equal(f.updateRequests(), 1);
});

test("no recovery deadline, age or wake closes or rebuilds a PR", async t => {
  const f = fixture(t, { ...PR, repeatedFixRefusal: "no-op" });
  f.setLive({ ...OPEN, base_sha: NEXT });
  const { wake, deadline } = await f.opened();
  await f.pass(wake);
  assert.equal(f.rows("pr.recovery.woke").length, 1);
  assert.equal(f.updateRequests(), 0);
  await f.pass(deadline);
  assert.equal(f.closeRequests(), 0);
  assert.equal(f.rebuildNotes(), 0);
  assert.equal(f.issued.length, 1);
  assert.ok(f.issued[0]?.labels.includes(NEEDS_HUMAN_LABEL));
  assert.deepEqual(f.operation().map(row => [row.action, row.base_sha, row.phase]), [["escalate", NEXT, "pending"]]);
  assert.deepEqual(f.rows("pr.recovery.terminal"), []);
  f.showIssue();
  await f.pass(deadline + 1, false, []);
  await until(() => f.rows("pr.recovery.terminal").length > 0);
  assert.equal(f.issued.length, 1);
  assert.equal(f.rows("pr.recovery.terminal")[0]?.evidence, f.issued[0]?.url);

  const refused: RecoveryOperationReceipt[] = [];
  for (const action of ["close", "rebuild"]) {
    await recovery.fencedRecoveryAction({ key: KEY, evidence: PAIR }, {
      action, transitionId: WAKE, nowMs: START, priorReceipts: undefined,
      readPr: async () => assert.fail("unsafe action reached GitHub"),
      act: () => assert.fail("unsafe recovery action ran"),
      writeReceipt: row => { refused.push(row); }, readPostcondition: async () => undefined,
    });
  }
  assert.deepEqual(refused.map(row => [row.action, row.phase, row.reason]), [
    ["close", "refused", "recovery_action_not_allowed"], ["rebuild", "refused", "recovery_action_not_allowed"],
  ]);
});
