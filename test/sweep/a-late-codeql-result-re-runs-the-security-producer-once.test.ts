// W1-T11776 — the trusted producer posts security-merge-policy ERROR `unknown: trusted-exact-head-codeql-result-missing`
// when GitHub shows no CodeQL result and no run in flight. A result that arrives afterwards left that error standing, so a
// full pass now re-reads the decision and, once it is settled at this head, re-runs the trusted producer once.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { runSweep, type OpenPrView, type SecurityMergeObservation, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MISSING = "trusted-exact-head-codeql-result-missing";
const STEP = "security.producer_redispatched";
const HEAD = "63c89a3d0ffee0000000000000000000000000cc";
const NEXT = "74d9ab4e0ffee0000000000000000000000000dd";
const PR = 11776;
const TASK = "W1-T11776";
const NOW = Date.parse("2026-12-19T11:00:00Z");

// The decisions classifyCodeScanningMergePolicy answers.
const answer = (state: string, mergeAllowed: boolean, reason: string, headSha = HEAD): SecurityMergeObservation =>
  ({ headSha, decision: { state, mergeAllowed, reason } });
const SAFE = answer("safe", true, "trusted-complete-exact-head-no-new-alerts");
const NOT_APPLICABLE = answer("not-applicable", true, "complete-verified-out-of-codeql-scope");
const BLOCKED = answer("blocked", false, "new-high-or-critical-security-alert");
const unknown = (reason: string, headSha = HEAD) => answer("unknown", false, reason, headSha);

const ROOT = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t11776-`));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, taskId: TASK, reviewState: "none",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-12-19T10:00:00Z", headSha: HEAD,
    headRefName: `run-${TASK}-1798087867410`, autoMergeArmed: false,
    ciFailures: [{ name: "security-merge-policy", logTail: "" }],
    securityMergePolicy: { state: "unknown", reason: MISSING }, ...over };
}

/** One sweep pass's deps. Every effect that could write to GitHub is recorded by name; the producer dispatch is the one
 *  write this path may add. */
function harness(read: () => Promise<SecurityMergeObservation>, prior: Record<string, unknown>[] = [],
  extra: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const writes: string[] = [];
  const dispatched: string[] = [];
  const escalated: string[] = [];
  let reads = 0;
  const write = (name: string) => (): never => { writes.push(name); throw new Error(`a security wait never ${name}`); };
  const deps: SweepDeps = {
    arm: write("arm"), close: write("close"), dispatchFix: write("dispatchFix"), postReview: write("postReview"),
    updateBranch: write("updateBranch"), requeueCheck: write("requeueCheck"), rerunFailedChecks: write("rerunFailedChecks"),
    rerunRunFailedJobs: write("rerunRunFailedJobs"), readyDraft: write("readyDraft"), disarmAutoMerge: write("disarmAutoMerge"),
    reaggregateCiGate: write("reaggregateCiGate"), repushAbsent: write("repushAbsent"),
    escalate: (pr) => { escalated.push(pr.headSha); },
    readSecurityMergeObservation: async () => { reads++; return read(); },
    dispatchSecurityMergeProducer: async (pr) => { writes.push("dispatch"); dispatched.push(pr.headSha); },
    ledgerPath: join(ROOT, "fixture.ndjson"), runId: "SWEEP-11776", now: () => NOW,
    readLedger: () => [...prior, ...rows], appendLine: (_path, row) => { rows.push(row); },
    log: (step, fields = {}) => { rows.push({ run_id: "SWEEP-11776", step, ...fields }); },
    ...extra,
  };
  return { deps, rows, writes, dispatched, escalated, reads: () => reads };
}

const receipts = (rows: Record<string, unknown>[]) => rows.filter((row) => row.step === STEP);
const disposed = (rows: Record<string, unknown>[]) => rows.filter((row) => row.step === "sweep.disposed");
const shape = (result: Awaited<ReturnType<typeof runSweep>>) =>
  result.actions.map(({ disposition, acted }) => [disposition, acted]);

test("W1-T11776 criterion 1: a late CodeQL result re-runs the producer once for its head", async () => {
  for (const settled of [SAFE, NOT_APPLICABLE, BLOCKED]) {
    const fresh = `${settled.decision.state}: ${settled.decision.reason}`;
    const first = harness(async () => settled);
    const result = await runSweep([view()], first.deps);
    assert.deepEqual([first.reads(), first.dispatched], [1, [HEAD]], fresh);
    assert.deepEqual(shape(result), [["wait", false]], fresh);
    assert.deepEqual(receipts(first.rows).map((row) => [row.pr_number, row.head_sha, row.decision, row.posted_status]),
      [[PR, HEAD, fresh, `unknown: ${MISSING}`]], fresh);
    const reason = String(disposed(first.rows)[0]!.reason);
    assert.ok(reason.includes(`the fresh read answers ${fresh}, so the security-merge-policy producer was dispatched once`), reason);

    const later = harness(async () => settled, first.rows);
    await runSweep([view()], later.deps);
    assert.deepEqual([later.dispatched.length, receipts(later.rows).length], [0, 0], `${fresh}: once per head`);
    assert.match(String(disposed(later.rows)[0]!.reason), /already re-run at this head/);

    const moved = harness(async () => ({ ...settled, headSha: NEXT }), first.rows);
    await runSweep([view({ headSha: NEXT })], moved.deps);
    assert.deepEqual(moved.dispatched, [NEXT], `${fresh}: a new head is its own dispatch`);
  }
});

test("W1-T11776 criterion 2: an unsettled read spends nothing and a later pass still recovers", async () => {
  const unsettled: Array<[string, () => Promise<SecurityMergeObservation>, RegExp]> = [
    ...[MISSING, "security-analysis-pending", "codeql-configuration-not-found", "security-api-unavailable",
      "check-corpus-incomplete"].map((why): [string, () => Promise<SecurityMergeObservation>, RegExp] =>
      [why, async () => unknown(why), new RegExp(`the fresh read still answers unknown: ${why}`)]),
    ["another head", async () => ({ ...SAFE, headSha: NEXT }), /at 74d9ab4, not this head/],
    ["a failed read", async () => { throw new Error("HTTP 502"); }, /was not read this pass \(HTTP 502\)/],
  ];
  for (const [why, read, named] of unsettled) {
    const first = harness(read);
    const result = await runSweep([view()], first.deps);
    assert.deepEqual([first.reads(), first.dispatched.length, receipts(first.rows).length], [1, 0, 0], why);
    assert.deepEqual(shape(result), [["wait", false]], why);
    assert.match(String(disposed(first.rows)[0]!.reason), named, why);

    const later = harness(async () => SAFE, first.rows);
    await runSweep([view()], later.deps);
    assert.deepEqual([later.dispatched, receipts(later.rows).length], [[HEAD], 1], `${why}: the later pass recovers`);
  }
});

test("W1-T11776 criterion 3: the wait writes no status, starts no fix round and spends no strike", async () => {
  for (const read of [SAFE, BLOCKED, unknown(MISSING)]) {
    const h = harness(async () => read);
    const result = await runSweep([view()], h.deps);
    assert.equal(h.reads(), 1, read.decision.state);
    assert.deepEqual(h.writes, read.decision.state === "unknown" ? [] : ["dispatch"], "the dispatch is the only write");
    assert.deepEqual(h.escalated, []);
    assert.deepEqual(shape(result), [["wait", false]]);
    assert.equal(h.rows.some((row) => /^fix\.|^sweep\.(fix_dispatch|strike)/.test(String(row.step))), false);
  }
  // A dry run and a light pass read and dispatch nothing.
  for (const extra of [{ dryRun: true }, { repairAdmissionSurface: "light" as const }]) {
    const h = harness(async () => SAFE, [], extra);
    await runSweep([view()], h.deps);
    assert.deepEqual([h.reads(), h.writes], [0, []], JSON.stringify(extra));
  }
});

test("W1-T11776 criterion 4: the other security waits and the stuck bound act as before", async () => {
  // A result that never arrives: read, nothing spent, and stuck once the existing 30 minute bound passes.
  const since = new Date(NOW - 45 * 60_000).toISOString();
  const history = [0, 1].map(() => ({ ts: since, step: "sweep.disposed", pr_number: PR, task_id: TASK, head_sha: HEAD,
    blocker: "security-unknown-hold", blocker_since: since, disposition: "wait", acted: false, reason: "waiting" }));
  const never = harness(async () => unknown(MISSING), history);
  await runSweep([view()], never.deps);
  assert.deepEqual([never.reads(), never.dispatched.length, receipts(never.rows).length], [1, 0, 0]);
  const stuck = never.rows.filter((row) => row.step === "pr.stuck");
  assert.deepEqual(stuck.map((row) => [row.blocker, row.bound_minutes]), [["security-unknown-hold", 30]]);

  // The outage wait still re-runs on any answer but the outage; the configuration wait still needs a cleared decision.
  for (const [posted, read, expected] of [
    ["security-api-unavailable", unknown("security-api-unavailable"), []],
    ["security-api-unavailable", unknown("check-corpus-incomplete"), [HEAD]],
    ["codeql-configuration-not-found", SAFE, [HEAD]],
    ["codeql-configuration-not-found", BLOCKED, []],
  ] as Array<[string, SecurityMergeObservation, string[]]>) {
    const h = harness(async () => read);
    await runSweep([view({ securityMergePolicy: { state: "unknown", reason: posted } })], h.deps);
    assert.deepEqual([h.reads(), h.dispatched], [1, expected], `${posted} read as ${read.decision.reason}`);
  }

  // The pending-policy wait still reads no decision while this head's CodeQL run is in flight.
  const pending = harness(async () => SAFE, [], {
    readCodeqlWorkflowRuns: async () => ({ total_count: 1, workflow_runs: [{ id: 1, head_sha: HEAD, status: "in_progress" }] }),
    readCiGateRollup: async () => [],
  });
  await runSweep([view({ checksState: "pending", ciFailures: [], securityMergePolicy: undefined,
    pendingRequiredChecks: [] })], pending.deps);
  assert.deepEqual([pending.reads(), pending.dispatched.length], [0, 0]);
});
