import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { escalateAsync } from "#src/lib/escalate.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecordsSync, type LedgerUnionRecordRead } from "#src/lib/ledger-union.js";
import { reconcilePrRecoveries, type RecoveryObservation } from "#src/lib/pr-recovery-record.js";
import { createPrRecoveryRecorder, prRecoveryRecorder } from "#src/lib/pr-recovery-recorder.js";
import { buildSweepEffects, prRecoveryHistory, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const nowMs = Date.now();
const head = (digit: string) => digit.repeat(40);
const observation = (pr_number = 11, head_sha = head("a")): RecoveryObservation => ({
  repo: "owner/repo", pr_number, head_sha, state: "open", evidence: "required checks pending",
  failures: [{ failureClass: "awaiting-ci", action: "recheck the blocker", sinceMs: nowMs,
    evidence: `checks pending on ${head_sha}` }],
});
const recoveryRows = (dir: string) => readLedgerUnionRecordsSync(dir).rows.filter(row => String(row.step).startsWith("pr.recovery."));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function waitingPr(prNumber = 11, headSha = head("a")): OpenPrView {
  const since = new Date(nowMs - 60_000).toISOString();
  return { prNumber, prUrl: `https://github.com/owner/repo/pull/${prNumber}`, headSha,
    reviewState: "none", checksState: "pending", checksPendingSince: since, lastActivityAt: since,
    autoMergeArmed: false, unmetCriteria: [], priorStrikes: 0 };
}

function sweepDeps(path: string, observe: NonNullable<SweepDeps["observePrRecoveries"]>): SweepDeps {
  const unexpected = () => assert.fail("waiting pull requests take no action");
  return { ledgerPath: path, runId: "SWEEP-recovery", now: () => nowMs, actionable: () => false,
    arm: unexpected, close: unexpected, postReview: unexpected, dispatchFix: unexpected, escalate: unexpected,
    observePrRecoveries: observe };
}

test("W1-T20064 criterion 1: a round ends while the recovery history read is still running", { timeout: 20_000 }, async t => {
  const ledger = writeLedger([], { scope: t });
  const started = deferred();
  const release = deferred();
  let ended = false;
  let observations: readonly RecoveryObservation[] = [];
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => { started.resolve(); await release.promise; ended = true; return readLedgerUnionRecordsSync(dir); },
    current: readLedgerUnionRecordsSync,
  });
  t.after(async () => { release.resolve(); await recorder.settled(); });
  const round = runSweep([waitingPr()], sweepDeps(ledger.path, rows => {
    observations = rows;
    recorder.observe(rows);
  }));
  await started.promise;
  const result = await round;
  assert.equal(result.total, 1);
  assert.equal(ended, false);
  assert.equal(observations.length, 1);
  assert.equal(observations[0].state, "open");
  assert.deepEqual(observations[0].state === "open" && observations[0].failures?.map(row => row.failureClass), ["awaiting-ci"]);
  assert.deepEqual(recoveryRows(ledger.dir), []);
  release.resolve();
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).filter(row => row.step === "pr.recovery.opened").length, 1);
});

test("W1-T20064 criterion 2: eight rounds share one history read and each pull request is recorded once", async t => {
  const ledger = writeLedger([], { scope: t });
  const release = deferred();
  let reads = 0;
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => { reads++; await release.promise; return readLedgerUnionRecordsSync(dir); },
    current: readLedgerUnionRecordsSync,
  });
  t.after(async () => { release.resolve(); await recorder.settled(); });
  const observed = new Set<number>();
  for (let round = 0; round < 8; round++) {
    const prs = [waitingPr(11, head(String(round))), waitingPr(12, head(String(round)))];
    assert.equal((await runSweep(prs, sweepDeps(ledger.path, rows => {
      rows.forEach(row => observed.add(row.pr_number));
      recorder.observe(rows);
    }))).total, 2);
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  assert.deepEqual([...observed], [11, 12]);
  assert.equal(recoveryRows(ledger.dir).length, 0);
  release.resolve();
  await recorder.settled();
  const opened = recoveryRows(ledger.dir).filter(row => row.step === "pr.recovery.opened");
  assert.equal(opened.length, 2);
  assert.deepEqual(opened.map(row => row.key), [11, 12].map(pr_number => ({
    repo: "owner/repo", pr_number, head_sha: head("7"), failure_class: "awaiting-ci",
  })));
  assert.equal(reads, 1);
});

test("W1-T20064 criterion 3: three heads leave superseded receipts and a repeated reconcile writes nothing", () => {
  const rows: Record<string, unknown>[] = [];
  for (const digit of ["a", "b", "c"]) {
    const observed = [observation(11, head(digit))];
    const result = reconcilePrRecoveries({ priorRows: rows, observed, nowMs });
    assert.equal(result.reason, undefined);
    rows.push(...result.transitions);
    assert.deepEqual(reconcilePrRecoveries({ priorRows: rows, observed, nowMs }).transitions, []);
  }
  const merged: RecoveryObservation[] = [{ repo: "owner/repo", pr_number: 11, state: "merged", atMs: nowMs, evidence: "GitHub merged" }];
  rows.push(...reconcilePrRecoveries({ priorRows: rows, observed: merged, nowMs }).transitions);
  assert.equal(rows.filter(row => row.step === "pr.recovery.opened").length, 3);
  const terminals = rows.filter(row => row.step === "pr.recovery.terminal");
  assert.deepEqual(terminals.map(row => row.outcome), ["superseded_by_head", "superseded_by_head", "merged"]);
  assert.equal(new Set(rows.map(row => row.transition_id)).size, rows.length);
  assert.deepEqual(reconcilePrRecoveries({ priorRows: rows, observed: merged, nowMs }).transitions, []);
  assert.deepEqual(reconcilePrRecoveries({ priorRows: rows, observed: [observation()], nowMs }).transitions, []);
  const other = observation();
  const distinct = reconcilePrRecoveries({ priorRows: rows, nowMs, observed: [
    { ...other, repo: "other/repo" }, { ...other, state: "open", head_sha: head("c"), failures: [
      { failureClass: "review", action: "review", sinceMs: nowMs, evidence: "review needed" },
    ] },
  ] });
  assert.equal(distinct.transitions.length, 2, "repository and failure class are part of the key");
});

test("W1-T20064 criterion 4: a recovery row carries the measured time of its history read", async t => {
  const ledger = writeLedger([], { scope: t });
  let time = nowMs;
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => { time += 100_000; return readLedgerUnionRecordsSync(dir); },
    current: async dir => {
      await new Promise<void>(resolve => setImmediate(resolve));
      time += 23_456;
      return readLedgerUnionRecordsSync(dir);
    },
  }, clockFromMillisFn(() => time));
  const pr = observation();
  assert.equal(pr.state, "open");
  if (pr.state !== "open") throw new Error("open fixture required");
  pr.failures![0].sloMs = 1;
  pr.failures![0].acted = { id: "attempt-1", outcome: "waiting" };
  recorder.observe([pr]);
  await recorder.settled();
  recorder.observe([{ repo: pr.repo, pr_number: pr.pr_number, state: "closed", atMs: time, evidence: "closed" }]);
  await recorder.settled();
  const rows = recoveryRows(ledger.dir);
  assert.deepEqual(rows.map(row => row.step), ["pr.recovery.opened", "pr.recovery.acted", "pr.recovery.woke", "pr.recovery.terminal"]);
  for (const row of rows) {
    assert.equal(row.history_read_ms, 123_456);
    assert.equal(row.pr_url, "https://github.com/owner/repo/pull/11");
  }
});

test("W1-T20064 criterion 5: an incomplete history read records nothing and does not stop the next read", async t => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([], { scope: t });
  let reads = 0;
  let mode: "failed" | "partial" | "torn" | "unclassified" | "empty" | "cold" | "locked-partial" | "locked-failed" | "good" = "failed";
  const incomplete = (read: LedgerUnionRecordRead): LedgerUnionRecordRead => {
    if (mode === "partial") return { ...read, ok: false };
    if (mode === "torn") return { ...read, torn: 1 };
    if (mode === "unclassified") return { ...read, unclassified: ["ledger.unknown"] };
    if (mode === "empty") return { ...read, filesRead: 0 };
    if (mode === "cold") return { ...read, coldExcluded: { count: 1, throughTs: new Date(nowMs).toISOString() } };
    return read;
  };
  const recorder = createPrRecoveryRecorder(ledger.path, {
    read: async dir => { reads++; if (mode === "failed") throw new Error("history failed"); return incomplete(readLedgerUnionRecordsSync(dir)); },
    current: async dir => {
      if (mode === "locked-failed") throw new Error("locked history failed");
      return mode === "locked-partial" ? { ...readLedgerUnionRecordsSync(dir), ok: false } : readLedgerUnionRecordsSync(dir);
    },
  });
  for (const failure of ["failed", "partial", "torn", "unclassified", "empty", "cold", "locked-partial", "locked-failed"] as const) {
    mode = failure;
    assert.doesNotThrow(() => recorder.observe([observation()]));
    await recorder.settled();
    assert.deepEqual(recoveryRows(ledger.dir), [], failure);
  }
  mode = "good";
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(reads, 9);
  assert.equal(recoveryRows(ledger.dir).length, 1);
});

test("recovery uses real archive history, survives rotation and deduplicates across recorder instances", async t => {
  const ledger = writeLedger([], { scope: t });
  const first = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  first.observe([observation()]);
  await first.settled();
  assert.equal(recoveryRows(ledger.dir).length, 1);
  assert.equal(existsSync(join(ledger.dir, "pr-recovery.lock.sqlite")), true);
  assert.equal(rotateLedger(ledger.path, { ceilingBytes: 1, retainedSteps: new Set() }).rotated, true);
  const second = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  const third = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  second.observe([observation()]);
  third.observe([observation()]);
  await second.settled();
  await third.settled();
  assert.equal(recoveryRows(ledger.dir).length, 1);
  appendLedger(ledger.path, { run_id: "terminal", task_id: "SWEEP", step: "pr.terminal", state: "merged",
    pr_number: 11, pr_url: "https://github.com/owner/repo/pull/11", merged_at: new Date().toISOString() });
  second.observe([]);
  // An empty round still reconciles terminal receipts from history.
  await second.settled();
  assert.equal(recoveryRows(ledger.dir).at(-1)?.outcome, "merged");
});

test("a busy recovery lock and a damaged history are retried without leaking rejection", async t => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([], { scope: t });
  const lock = new DatabaseSync(join(ledger.dir, "pr-recovery.lock.sqlite"));
  lock.exec("BEGIN IMMEDIATE");
  const recorder = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, 0);
  lock.close();
  writeFileSync(ledger.path, "{torn\n");
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, 0);
  writeFileSync(ledger.path, "");
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, 1);
});

test("issue births end their exact-head recovery and an absent pull request closes from terminal history", async t => {
  const ledger = writeLedger([], { scope: t });
  const recorder = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  recorder.observe([observation()]);
  await recorder.settled();
  const prUrl = "https://github.com/owner/repo/pull/11";
  const issueUrl = "https://github.com/owner/repo/issues/12";
  await escalateAsync({ class: "BLOCKED", taskId: "PR-11", cause: "ci", headSha: head("a"),
    summary: `PR ${prUrl} needs clarification`, detail: "required CI failed",
    options: [{ label: "inspect", detail: "Inspect the failed check." }], recommendation: "inspect",
  }, { ledgerPath: ledger.path, runId: "escalation-recovery",
    issues: { listOpen: async () => [], create: async () => issueUrl } });
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).at(-1)?.outcome, "escalated_to_human");
  assert.equal(recoveryRows(ledger.dir).at(-1)?.evidence, issueUrl);
  const count = recoveryRows(ledger.dir).length;
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, count);
  appendLedger(ledger.path, { run_id: "terminal", task_id: "SWEEP", step: "pr.terminal", state: "closed",
    pr_number: 11, pr_url: prUrl, closed_at: new Date().toISOString() });
  recorder.observe([observation()]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, count, "a listed open PR can have been reopened after its old close");
  recorder.observe([]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).at(-1)?.outcome, "closed");
});

test("unknown blockers retain records, a positive clearance resolves them, and malformed records hold writes", async t => {
  const open = observation();
  if (open.state !== "open") throw new Error("open fixture required");
  const rows: Record<string, unknown>[] = reconcilePrRecoveries({ priorRows: [], observed: [open], nowMs }).transitions;
  for (const observed of [[], [{ ...open, failures: undefined }]]) {
    assert.deepEqual(reconcilePrRecoveries({ priorRows: rows, observed, nowMs }).transitions, []);
  }
  assert.deepEqual(reconcilePrRecoveries({ priorRows: rows, observed: [{ ...open, failures: [] }], nowMs }).transitions.map(row =>
    row.step === "pr.recovery.terminal" && row.outcome), ["resolved"]);
  assert.deepEqual(reconcilePrRecoveries({ priorRows: [...rows, ...rows], observed: [open], nowMs }).transitions, []);
  assert.deepEqual(reconcilePrRecoveries({ priorRows: undefined, observed: [open], nowMs }),
    { transitions: [], reason: "reconcile_unreadable" });
  assert.deepEqual(reconcilePrRecoveries({ priorRows: [], observed: [{ ...open, head_sha: "short" }], nowMs }).transitions, []);
  const ledger = writeLedger([{ step: "pr.recovery.opened", key: "damaged" }], { scope: t });
  t.mock.method(console, "error", () => {});
  const recorder = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  recorder.observe([open]);
  await recorder.settled();
  assert.equal(recoveryRows(ledger.dir).length, 1, "the damaged record is retained and no replacement is appended");
});

test("production effects share the process recorder and dry runs hand it no observations", async t => {
  const ledger = writeLedger([], { scope: t });
  const effects = () => buildSweepEffects({ owner: "owner", repo: "repo", config: { root: ledger.dir } as Config,
    ledgerPath: ledger.path, runId: "effects-recovery", plan: { tasks: [], byId: new Map() } as unknown as Plan,
    ciGateRequired: [], log: () => {} });
  assert.equal(effects().observePrRecoveries, effects().observePrRecoveries);
  await runSweep([waitingPr()], { ...sweepDeps(ledger.path, effects().observePrRecoveries!), dryRun: true });
  await prRecoveryRecorder(ledger.path, prRecoveryHistory).settled();
  assert.equal(existsSync(join(ledger.dir, "pr-recovery.lock.sqlite")), false);
  await runSweep([waitingPr()], sweepDeps(ledger.path, effects().observePrRecoveries!));
  await prRecoveryRecorder(ledger.path, prRecoveryHistory).settled();
  assert.equal(recoveryRows(ledger.dir).filter(row => row.step === "pr.recovery.opened").length, 1);
});
