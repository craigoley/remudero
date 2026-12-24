// W1-T14772 — a security-merge-policy status left at `unknown: security-api-unavailable` means GitHub's API failed while the
// trusted producer read the head: no source edit clears it. The reader retries 5xx reads, the sweep waits (no fix round, no
// strike) and re-reads, and a fresh read that answers anything else re-runs the trusted producer once per head.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
// @ts-expect-error — trusted metadata producer is plain ESM outside tsconfig roots.
import { createSecurityMetadataReader } from "#scripts/security-merge-producer.mjs";
import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, SecurityMergeObservation, SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const OUTAGE = "security-api-unavailable";
const STEP = "security.producer_redispatched";
const HEAD = "63c89a3d0ffee0000000000000000000000000cc";
const NEXT = "74d9ab4e0ffee0000000000000000000000000dd";
const PR = 22900;
const TASK = "W1-T14772";
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const T1 = "2026-12-19T10:00:00Z";
const CLEARED: SecurityMergeObservation = { headSha: HEAD, decision: { state: "safe", mergeAllowed: true, reason: "no-new-high-or-critical-alert" },
  observation: { checksComplete: true, latest: { id: 3 } } };
const OTHER_UNKNOWN: SecurityMergeObservation = { headSha: HEAD, decision: { state: "unknown", mergeAllowed: false, reason: "check-corpus-incomplete" } };
const STILL_DOWN: SecurityMergeObservation = { headSha: HEAD, decision: { state: "unknown", mergeAllowed: false, reason: OUTAGE } };

const ROOT = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t14772-`));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: TASK, reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: T1, headSha: HEAD, headRefName: `run-${TASK}-1797686993803`, autoMergeArmed: false,
    ciFailures: [{ name: "security-merge-policy", logTail: "" }],
    securityMergePolicy: { state: "unknown", reason: OUTAGE }, ...over };
}

/** A sweep pass's deps: every arm effect that could act on GitHub fails the test; the security seams record. */
function harness(prior: Record<string, unknown>[], answer: () => Promise<SecurityMergeObservation>) {
  const rows: Record<string, unknown>[] = [];
  const dispatched: number[] = [];
  const reads: number[] = [];
  const forbidden = (what: string) => () => assert.fail(`a security-api-unavailable wait never ${what}`);
  const deps: SweepDeps = {
    arm: forbidden("arms"), close: forbidden("closes"), dispatchFix: forbidden("dispatches a fix round"),
    postReview: forbidden("posts a review status"), updateBranch: forbidden("updates the branch"),
    requeueCheck: forbidden("re-runs a check"), rerunFailedChecks: forbidden("re-runs failed checks"),
    readyDraft: forbidden("readies a draft"), disarmAutoMerge: forbidden("disarms"), escalate: forbidden("escalates"),
    readSecurityMergeObservation: async () => { reads.push(PR); return answer(); },
    dispatchSecurityMergeProducer: async (pr) => { dispatched.push(pr.prNumber); },
    ledgerPath: join(ROOT, "fixture.ndjson"), runId: "SWEEP-14772", now: () => Date.parse(T1) + 3_600_000,
    readLedger: () => [...prior, ...rows], appendLine: (_path, row) => { rows.push(row); },
    log: (step, extra = {}) => { rows.push({ run_id: "SWEEP-14772", step, ...extra }); },
  };
  return { deps, rows, dispatched, reads };
}

test("W1-T14772 criterion 1: the metadata reader retries HTTP 500, 502, 503 and 504 within its bound and nothing else", async () => {
  const path = `repos/craigoley/remudero/commits/${HEAD}/pulls?per_page=100`;
  for (const code of [500, 502, 503, 504]) {
    const calls: string[][] = [];
    const waits: number[] = [];
    const read = createSecurityMetadataReader({ exec: (_command: string, args: string[]) => {
      calls.push([...args]);
      if (calls.length === 2) return "[{\"number\":1}]";
      throw Object.assign(new Error("unavailable"), { status: 1, stderr: `gh: HTTP ${code}\n` });
    }, wait: async (ms: number) => { waits.push(ms); } });
    assert.deepEqual(await read(path), [{ number: 1 }], `HTTP ${code} is retried and returns the read`);
    assert.deepEqual([calls.length, waits], [2, [1000]], `HTTP ${code}`);
  }
  for (const [kind, stderr] of [["403", "gh: HTTP 403"], ["404", "gh: HTTP 404"], ["422", "gh: HTTP 422"], ["other", "connection reset"]]) {
    const calls: string[][] = [];
    const failure = Object.assign(new Error("refused"), { status: 1, stderr });
    const read = createSecurityMetadataReader({ exec: (_command: string, args: string[]) => { calls.push([...args]); throw failure; },
      wait: async () => assert.fail("a non-5xx read is never retried") });
    await assert.rejects(() => read(path), (error: unknown) => error === failure, kind);
    assert.equal(calls.length, 1, `${kind} throws on the first attempt`);
  }
  for (const code of [500, 502, 503, 504]) {
    const waits: number[] = [];
    let attempts = 0;
    const failure = Object.assign(new Error("unavailable"), { status: 1, stderr: `gh: HTTP ${code}\n` });
    const read = createSecurityMetadataReader({ exec: () => { attempts++; throw failure; },
      wait: async (ms: number) => { waits.push(ms); } });
    await assert.rejects(() => read(path), (error: unknown) => error === failure);
    assert.deepEqual([attempts, waits], [4, [1000, 2000, 4000]], `HTTP ${code} on every attempt still throws after the bound`);
  }
});

test("W1-T14772 criterion 2: a head whose only red is security-api-unavailable waits with no fix round and no strike", async () => {
  const h = harness([], async () => STILL_DOWN);
  const result = await sweep.runSweep([view()], h.deps);
  assert.deepEqual(result.actions.map(({ disposition, acted }) => [disposition, acted]), [["wait", false]]);
  const disposed = h.rows.filter((r) => r.step === "sweep.disposed");
  assert.equal(disposed.length, 1);
  assert.deepEqual([disposed[0]!.disposition, disposed[0]!.acted, disposed[0]!.blocker], ["wait", false, "security-unknown-hold"]);
  assert.match(String(disposed[0]!.reason), /security-api-unavailable — GitHub's API failed while the trusted producer read this head; re-reading, no fix round and no strike/);
  assert.equal(h.rows.some((r) => String(r.step).startsWith("fix.") || r.step === "sweep.fix_dispatch" || r.step === "sweep.strike"), false);

  for (const [why, over] of [
    ["a review failure", { reviewState: "failure" as const }],
    ["a cancelled required check", { cancelledRequiredChecks: ["ci"] }],
    ["another red check", { ciFailures: [{ name: "security-merge-policy", logTail: "" }, { name: "unit", logTail: "x" }] }],
  ] as Array<[string, Partial<OpenPrView>]>) {
    assert.equal(sweep.securityApiUnavailableWait(view(over)), false, `${why} is not a policy-only outage red`);
  }
  assert.equal(sweep.securityApiUnavailableWait(view({
    codeqlHeadAlerts: { headSha: HEAD, alerts: [{ number: 1 } as never] } })), false, "an open high-severity alert at this head is not an outage wait");
});

test("W1-T14772 criterion 3: a fresh read other than the outage dispatches the producer once per head", async () => {
  for (const answer of [CLEARED, OTHER_UNKNOWN]) {
    const h = harness([], async () => answer);
    const result = await sweep.runSweep([view()], h.deps);
    assert.deepEqual(h.dispatched, [PR]);
    const receipts = h.rows.filter((r) => r.step === STEP);
    assert.equal(receipts.length, 1);
    assert.deepEqual([receipts[0]!.pr_number, receipts[0]!.head_sha, receipts[0]!.posted_status],
      [PR, HEAD, `unknown: ${OUTAGE}`]);
    assert.deepEqual(result.actions.map(({ disposition, acted }) => [disposition, acted]), [["wait", false]]);
    assert.match(String(result.actions[0]!.reason), /security-merge-policy producer was dispatched once for this head/);

    const later = harness(h.rows, async () => answer);
    const again = await sweep.runSweep([view()], later.deps);
    assert.equal(later.dispatched.length, 0, "a later pass at the same head does not dispatch again");
    assert.match(String(again.actions[0]!.reason), /already re-run at this head/);
  }
  const moved = harness([{ step: STEP, pr_number: PR, head_sha: HEAD }], async () => ({ ...CLEARED, headSha: NEXT }));
  await sweep.runSweep([view({ headSha: NEXT })], moved.deps);
  assert.deepEqual(moved.dispatched, [PR], "a new head is its own dispatch");

  for (const [why, answer] of [
    ["the outage persists", async () => STILL_DOWN],
    ["the read throws", async () => { throw new Error("HTTP 502"); }],
    ["the read answers another head", async () => ({ ...CLEARED, headSha: NEXT })],
  ] as Array<[string, () => Promise<SecurityMergeObservation>]>) {
    const h = harness([], answer);
    const result = await sweep.runSweep([view()], h.deps);
    assert.deepEqual([h.reads.length, h.dispatched.length, h.rows.filter((r) => r.step === STEP).length], [1, 0, 0], why);
    assert.deepEqual(result.actions.map(({ disposition, acted }) => [disposition, acted]), [["wait", false]], why);
    const next = await sweep.runSweep([view()], h.deps);
    assert.equal(h.reads.length, 2, `${why}: the next pass reads again`);
    assert.equal(next.actions[0]!.acted, false);
  }
});

test("W1-T14772 criterion 4: a policy status at any other reason routes as before and is never re-read as an outage", async () => {
  for (const reason of ["check-corpus-incomplete", "trusted-exact-head-codeql-result-missing", "codeql-configuration-not-found"]) {
    const pr = view({ securityMergePolicy: { state: "unknown", reason } });
    assert.equal(sweep.securityApiUnavailableWait(pr), false, reason);
  }
  assert.equal(sweep.securityApiUnavailableWait(view({ securityMergePolicy: { state: "blocked", reason: OUTAGE } })), false,
    "a blocked state is never an outage wait");
  const incomplete = harness([], async () => CLEARED);
  await sweep.runSweep([view({ securityMergePolicy: { state: "unknown", reason: "check-corpus-incomplete" } })], incomplete.deps);
  assert.deepEqual([incomplete.reads.length, incomplete.dispatched.length], [0, 0], "another reason is not read again");
  // W1-T11776: a missing CodeQL result is read again under its own, stricter rule.
  const missing = view({ securityMergePolicy: { state: "unknown", reason: "trusted-exact-head-codeql-result-missing" } });
  const h = harness([], async () => OTHER_UNKNOWN);
  await sweep.runSweep([missing], h.deps);
  assert.deepEqual([h.reads.length, h.dispatched.length], [1, 0], "an answer that settles an outage does not settle a missing result");
});
