import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { escalationIssueCause, NEEDS_HUMAN_LABEL, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import type { Plan } from "#src/lib/plan.js";
import { reconcilePrRecoveries, type RecoveryClass, type RecoveryObservation } from "#src/lib/pr-recovery-record.js";
import { createPrRecoveryRecorder } from "#src/lib/pr-recovery-recorder.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, renderClarificationQuestion, runSweep,
  type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const START = Date.now();
const WINDOW = 60_000;
const at = (ms: number) => new Date(ms).toISOString();
const PR: OpenPrView = {
  prNumber: 1866, prUrl: "https://github.com/owner/repo/pull/1866", taskId: "W1-T11752",
  headSha: "a".repeat(40), reviewState: "failure", checksState: "green", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: at(START), autoMergeArmed: false,
  reviewSummary: "contradictory decision", reviewInputDigest: "input-a", currentMergeBaseSha: "c".repeat(40),
};

function reviewRow(pr: OpenPrView, decision: string) {
  return { run_id: "review", task_id: pr.taskId, step: "review.posted", pr_url: pr.prUrl, head_sha: pr.headSha,
    review_input_digest: pr.reviewInputDigest, review_decision_digest: decision,
    state: "failure", unmet_criteria: [], reasons: [] };
}

function fixture(t: TestContext, { seed = true, damaged = false, refreshSucceeds = false,
  failureClass = "review" as RecoveryClass, owner = "fix-lane" } = {}) {
  const pair = { head_sha: PR.headSha, base_sha: "d".repeat(40), observed_at: at(START) };
  const observation: RecoveryObservation = { repo: "owner/repo", pr_number: PR.prNumber, head_sha: PR.headSha,
    pair, conflictPair: pair,
    state: "open", evidence: "recorded failure", failures: [{ failureClass, owner,
      action: "repair the current head", sinceMs: START, sloMs: WINDOW, evidence: "review failed" }] };
  const initial = reconcilePrRecoveries({ priorRows: [], observed: [observation], nowMs: START }).transitions;
  const ledger = writeLedger([reviewRow(PR, "decision-a"), ...(seed ? initial : []),
    ...(damaged ? [{ step: "pr.recovery.opened", key: "damaged" }] : [])], { scope: t });
  const created: Array<OpenIssue & { labels: string[] }> = [];
  const edited: string[] = [];
  const closed: string[] = [];
  const commented: string[] = [];
  const issues: IssueGateway = {
    create(title, body, labels) {
      const number = 101 + created.length;
      const url = `https://github.com/owner/repo/issues/${number}`;
      created.push({ number, url, title, body, labels });
      return url;
    },
    listOpen: label => created.filter(issue => issue.labels.includes(label)),
    comment: url => { commented.push(url); },
    editBody: url => { edited.push(url); },
    closeWithComment: url => { closed.push(url); },
  };
  let now = START;
  let refreshes = 0;
  let livePrHead = PR.headSha;
  let livePrConflicted = false;
  const refreshedHeads = new Map<string, string>();
  const effects = buildSweepEffects({ owner: "owner", repo: "repo", repoRoot: ledger.dir,
    config: { root: ledger.dir, claudeBin: "claude" } as Config, ledgerPath: ledger.path, runId: "recovery",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {}, issuesImpl: issues,
    nowMsImpl: () => now, reloadPlanForFixImpl: () => undefined,
    readJsonImpl: async () => ({ sha: "d".repeat(40), commit: { committer: { date: at(START) } } }) });
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => readLedgerUnionRecordsSync(dir), current: readLedgerUnionRecordsSync,
  }, clockFromMillisFn(() => now));
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "recovery", now: () => now,
    close: () => assert.fail("unexpected close"), arm: () => assert.fail("unexpected arm"),
    dispatchFix: () => assert.fail("unexpected fix"), postReview: () => assert.fail("unexpected review"),
    readLiveState: async pr => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    readRecoveryPr: async key => ({ repo: key.repo, pr_number: key.pr_number, state: "open",
      head_sha: refreshedHeads.get(livePrHead) ?? livePrHead, base_sha: "d".repeat(40),
      conflicted: livePrConflicted,
      readHeadParents: async () => [livePrHead, "d".repeat(40)] }),
    readOpenEscalations: () => created.filter(issue => issue.labels.includes(NEEDS_HUMAN_LABEL)),
    readMainRepair: async () => ({ sha: "d".repeat(40), committedAt: at(START) }),
    updateBranch: async pr => {
      refreshes++;
      if (refreshSucceeds) {
        refreshedHeads.set(pr.headSha, "e".repeat(40));
        return "updated";
      }
      return "error";
    },
    escalate: effects.escalate, observePrRecoveries: recorder.observe,
  };
  const policy = { ...DEFAULT_SWEEP_POLICY, repeatDispositionBound: Infinity, staleAfterDays: Infinity };
  async function pass(ms: number, pr = PR, mayAct = true, overrides?: Partial<SweepDeps>) {
    now = ms;
    livePrHead = pr.headSha;
    livePrConflicted = pr.mergeState === "dirty";
    const result = await runSweep([pr], { ...deps, actionable: () => mayAct, ...overrides }, policy);
    await recorder.settled();
    return result.actions[0];
  }
  const rows = () => readLedgerUnionRecordsSync(ledger.dir).rows;
  const recovery = (step: string, failureClass: RecoveryClass = "review") => rows()
    .filter(row => row.step === step && (row.key as { failure_class: string })?.failure_class === failureClass);
  const lastDisposed = () => rows().findLast(row => row.step === "sweep.disposed");
  return { ledger, effects, created, edited, closed, commented, pass, recovery, lastDisposed, refreshes: () => refreshes };
}

test("non-stall recovery owner escalates once after the missed deadline", async t => {
  const f = fixture(t);
  assert.equal((await f.pass(START)).acted, false);
  assert.equal(f.created.length, 0);
  assert.equal(f.lastDisposed()?.recovery_owner, "fix-lane");
  assert.equal(f.lastDisposed()?.recovery_deadline_at, at(START + 2 * WINDOW));

  await f.pass(START + WINDOW);
  assert.equal(f.refreshes(), 1);
  assert.equal(f.created.length, 0);
  assert.equal(f.recovery("pr.recovery.woke").length, 1);
  assert.equal(rotateLedger(f.ledger.path, { ceilingBytes: 1, smoothingWindowMs: 0 }).rotated, true);
  await f.pass(START + WINDOW + 1);
  assert.equal(f.refreshes(), 1);
  assert.equal(f.created.length, 0);

  await f.pass(START + 2 * WINDOW);
  assert.equal(f.created.length, 1);
  assert.ok(f.created[0].labels.includes(NEEDS_HUMAN_LABEL));
  assert.deepEqual(f.recovery("pr.recovery.terminal").map(row => [row.outcome, row.issue_number, row.evidence]),
    [["escalated_to_human", f.created[0].number, f.created[0].url]]);
  f.created[0].labels = [];
  const changedReview = { ...PR, reviewInputDigest: "input-b" };
  f.ledger.append([reviewRow(changedReview, "decision-b")]);
  await f.pass(START + 3 * WINDOW, changedReview);
  assert.match(String(f.lastDisposed()?.stand_down_reason), /recovery record already names/);
  assert.equal(f.created.length, 1);
  assert.equal(f.recovery("pr.recovery.terminal").length, 1);
  assert.deepEqual([...f.edited, ...f.closed, ...f.commented], []);
  const changedHead = { ...PR, headSha: "b".repeat(40) };
  f.ledger.append([reviewRow(changedHead, "decision-c")]);
  await f.pass(START + 4 * WINDOW, changedHead);
  assert.equal(f.created.length, 2);
});

test("live review observations produce the escalation key and a successful wake prevents paging", async t => {
  const f = fixture(t, { seed: false, refreshSucceeds: true });
  await f.pass(START, PR, false);
  const [opened] = f.recovery("pr.recovery.opened");
  assert.equal(opened.owner, "fix-lane");
  const wake = Date.parse(String(opened.wake_at));
  await f.pass(wake);
  assert.equal(f.refreshes(), 1);
  assert.equal(f.recovery("pr.recovery.acted").length, 1);
  await f.pass(Date.parse(String(opened.deadline_at)) + 1);
  assert.deepEqual(f.created.map(issue => escalationIssueCause(issue.body ?? "")), ["stage-stall"]);
});

test("an unreadable recovery record set leaves escalation available", async t => {
  const f = fixture(t, { damaged: true });
  t.mock.method(console, "error", () => {});
  await f.pass(START);
  assert.equal(f.created.length, 1);
  assert.equal(f.recovery("pr.recovery.woke").length, 0);
  assert.equal(f.lastDisposed()?.recovery_owner, undefined);
});

test("a recovery record for another class or with no owner does not defer review escalation", async t => {
  for (const options of [{ failureClass: "ci" as const }, { owner: "NONE" }]) {
    const f = fixture(t, options);
    await f.pass(START);
    assert.deepEqual(f.created.map(issue => escalationIssueCause(issue.body ?? "")), ["review"]);
    assert.equal(f.lastDisposed()?.recovery_owner, undefined);
  }
});

test("a held fix dispatch retries its escalation after recovery defers it", async t => {
  const f = fixture(t, { failureClass: "conflict", owner: "conflict-rebase" });
  const conflict: OpenPrView = { ...PR, headRefName: `run-${PR.taskId}-${START}`, reviewState: "success", mergeState: "dirty",
    mergeConflict: { files: [{ path: "src/lib/sweep.ts", oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" } };
  f.ledger.append([START - 1000, START].map(ts => ({
    step: "sweep.fix.dispatch_failed", task_id: PR.taskId, pr_number: PR.prNumber, head_sha: PR.headSha,
    error: "transport failed 500", ts: at(ts),
  })));
  const overrides: Partial<SweepDeps> = { parkedPr: f.effects.parkedPr,
    fixProgressJudge: async () => ({ verdict: "escalate", loop: "transport", reason: "repeated transport failure" }) };
  await f.pass(START, conflict, true, overrides);
  assert.equal(f.created.length, 0);
  assert.equal(f.lastDisposed()?.recovery_owner, "conflict-rebase", JSON.stringify(f.lastDisposed()));
  assert.equal(f.lastDisposed()?.dispatch_cause_escalated, undefined);
  await f.pass(START + WINDOW, conflict, true, overrides);
  assert.equal(f.recovery("pr.recovery.woke", "conflict").length, 1);
  await f.pass(START + 2 * WINDOW, conflict, true, overrides);
  assert.deepEqual(f.created.map(issue => escalationIssueCause(issue.body ?? "")), ["conflict"]);
  assert.equal(f.lastDisposed()?.dispatch_cause_escalated, f.lastDisposed()?.dispatch_cause_key);
});

test("stage-stall escalation keeps one question per PR", async t => {
  const f = fixture(t);
  await f.pass(START);
  assert.equal(f.lastDisposed()?.recovery_owner, "fix-lane");
  for (const pr of [PR, { ...PR, headSha: "b".repeat(40) }]) {
    const reason = `PR stage stalled: #${pr.prNumber} ${pr.prUrl} — review-failed for 180 minutes (BACKSTOP 170); ` +
      `since ${at(START)}; DIAGNOSIS: unknown signature`;
    await f.effects.escalate(pr, reason, { ...renderClarificationQuestion(pr, reason), cause: "stage-stall" });
  }
  assert.equal(f.created.length, 1);
  await f.pass(START + WINDOW);
  await f.pass(START + 2 * WINDOW);
  assert.deepEqual(f.created.map(issue => escalationIssueCause(issue.body ?? "")), ["stage-stall", "review"]);
  assert.deepEqual(f.commented, [f.created[0].url]);
  assert.deepEqual(f.edited, [f.created[0].url]);
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.recovery("pr.recovery.woke", "stage-stall"), []);
  assert.deepEqual(f.recovery("pr.recovery.terminal", "stage-stall").map(row => [row.evidence, row.issue_number]),
    [[f.created[0].url, undefined]]);
});
