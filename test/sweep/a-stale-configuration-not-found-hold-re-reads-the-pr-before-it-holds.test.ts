import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const UNKNOWN = "codeql-configuration-not-found";
const NOW = Date.now();

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 13827, prUrl: "https://github.com/o/r/pull/13827", taskId: "W1-T13827",
    headSha: HEAD, reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW - 60_000).toISOString(), autoMergeArmed: false,
    ciFailures: [{ name: "security-merge-policy", logTail: "" }],
    securityMergePolicy: { state: "unknown", reason: UNKNOWN }, ...over };
}

function cleared(over: Partial<OpenPrView> = {}): OpenPrView {
  return view({ checksState: "pending", ciFailures: [], pendingRequiredChecks: ["ci-gate"],
    securityMergePolicy: undefined, ...over });
}

function fixture(t: TestContext, extra: Partial<SweepDeps> = {}) {
  const ledger = writeLedger([], { scope: t });
  const calls = { rereads: 0, observations: 0, dispatches: 0, effects: [] as string[] };
  const effect = (name: string) => () => { calls.effects.push(name); };
  const deps: SweepDeps = {
    arm: () => { calls.effects.push("arm"); return "armed"; }, close: effect("close"),
    dispatchFix: effect("fix"), postReview: effect("review"), escalate: effect("escalate"),
    updateBranch: () => { calls.effects.push("update"); return "updated"; }, requeueCheck: effect("requeue"),
    rereadPrAtAct: (pr) => { calls.rereads++; return pr; },
    readSecurityMergeObservation: async (pr) => {
      calls.observations++;
      return { headSha: pr.headSha, decision: { state: "unknown", mergeAllowed: false, reason: UNKNOWN },
        observation: { configurationWarning: { checkId: 2, headSha: pr.headSha,
          completedAt: new Date(NOW - 60_000).toISOString(), conclusion: "neutral", title: "1 configuration not found",
          summary: null, summarySha256: null, truncated: false, alertsLink: null } } };
    },
    dispatchSecurityMergeProducer: async () => { calls.dispatches++; },
    ledgerPath: ledger.path, runId: "SWEEP-13827", now: () => NOW,
    readLedgerUnion: () => ({ complete: false, lines: [] }), ...extra,
  };
  const rows = () => readLedgerLines(ledger.path);
  return { deps, calls, rows, disposed: () => rows().filter(row => row.step === "sweep.disposed") };
}

test("W1-T13827 criterion 1: a cleared same-head re-read replaces the stale snapshot in this pass", async (t) => {
  for (const repairAdmissionSurface of [undefined, "light"] as const) {
    const f = fixture(t, { repairAdmissionSurface, snapshotPublishedAtMs: NOW - 700_000,
      rereadPrAtAct: () => { f.calls.rereads++; return cleared(); } });
    const result = await runSweep([view()], f.deps);
    assert.equal(f.calls.rereads, 1);
    assert.deepEqual(result.actions.map(a => [a.disposition, a.acted]), [["post-review", true]]);
    assert.equal(result.byDisposition.wait, 0, "the abandoned hold is not counted");
    assert.equal(f.disposed().length, 1);
    const row = f.disposed()[0]!;
    assert.equal(row.blocker, "awaiting-ci");
    assert.equal(row.rederived, true);
    assert.equal(row.snapshot_age_ms, 0);
    assert.match(String(row.reason), /stale snapshot.*codeql-configuration-not-found/);
    assert.deepEqual([f.calls.observations, f.calls.dispatches, f.calls.effects], [0, 0, ["review"]]);
  }
});

test("W1-T13827 criterion 2: a real unknown or failed re-read keeps the snapshot hold and observation", async (t) => {
  const answers: Array<[NonNullable<SweepDeps["rereadPrAtAct"]>, RegExp | undefined]> = [
    [pr => pr, undefined],
    [() => { throw new Error("HTTP 502"); }, /single-PR re-read failed \(HTTP 502\)/],
    [() => cleared({ headSha: NEXT }), /re-read answered head bbbbbbbb/],
    [() => undefined, /re-read found the PR no longer open/],
  ];
  for (const repairAdmissionSurface of [undefined, "light"] as const) {
    for (const [answer, reason] of answers) {
      const f = fixture(t, { repairAdmissionSurface,
        rereadPrAtAct: (pr) => { f.calls.rereads++; return answer(pr); } });
      const result = await runSweep([view()], f.deps);
      assert.equal(f.calls.rereads, 1);
      assert.deepEqual(result.actions.map(a => [a.disposition, a.acted]), [["wait", false]]);
      assert.equal(f.disposed().length, 1);
      const row = f.disposed()[0]!;
      assert.equal(row.blocker, "security-unknown-hold");
      assert.equal(row.head_sha, HEAD);
      assert.equal(row.rederived, undefined);
      assert.match(String(row.reason), /no fix round and no strike/);
      if (reason) assert.match(String(row.reason), reason);
      assert.deepEqual([f.calls.observations, f.calls.dispatches, f.calls.effects],
        [repairAdmissionSurface === "light" ? 0 : 1, 0, []]);
      const captures = f.rows().filter(row => row.step === "security.codeql_configuration_warning_captured");
      assert.equal(captures.length, repairAdmissionSurface === "light" ? 0 : 1);
    }
  }
});

test("W1-T13827 criterion 3: the configuration hold and moved-head path share one re-read per pass", async (t) => {
  for (const repairAdmissionSurface of [undefined, "light"] as const) {
    const f = fixture(t, { repairAdmissionSurface, guardEveryHeadAtAct: true,
      readLiveStateAtAct: () => ({ ok: true, state: "OPEN", headSha: NEXT }),
      rereadPrAtAct: () => { f.calls.rereads++; return view({ headSha: NEXT }); } });
    await runSweep([view({ checksState: "green", ciFailures: [], securityMergePolicy: undefined })], f.deps);
    assert.equal(f.calls.rereads, 1, "the moved-head re-read already supplied the unknown view");
    assert.equal(f.disposed().length, 1);
    assert.equal(f.disposed()[0]!.rederived, true);
    assert.equal(f.disposed()[0]!.head_sha, NEXT);
    assert.equal(f.disposed()[0]!.blocker, "security-unknown-hold");
    assert.deepEqual(f.calls.effects, []);

    const repeated = fixture(t, { repairAdmissionSurface });
    await runSweep([view()], repeated.deps);
    await runSweep([view()], repeated.deps);
    assert.equal(repeated.calls.rereads, 2, "a later pass gets its own read");
  }
});

test("W1-T13827 criterion 4: a status already past unknown never dispatches the security producer", async (t) => {
  const f = fixture(t, { rereadPrAtAct: () => { f.calls.rereads++; return cleared(); },
    readSecurityMergeObservation: async () => {
      f.calls.observations++;
      return { headSha: HEAD, decision: { state: "safe", mergeAllowed: true, reason: "no-new-high-or-critical-alert" } };
    } });
  await runSweep([view()], f.deps);
  assert.deepEqual([f.calls.rereads, f.calls.observations, f.calls.dispatches], [1, 0, 0]);
  assert.equal(f.disposed()[0]!.blocker, "awaiting-ci");
  assert.equal(f.disposed()[0]!.rederived, true);

  const standing = fixture(t, { readSecurityMergeObservation: async () => {
    standing.calls.observations++;
    return { headSha: HEAD, decision: { state: "safe", mergeAllowed: true, reason: "no-new-high-or-critical-alert" } };
  } });
  await runSweep([view()], standing.deps);
  assert.equal(standing.calls.rereads, 1);
  assert.equal(standing.calls.observations, 1);
  assert.equal(standing.calls.dispatches, 1, "a re-read that still sees the unknown retains producer recovery");
  assert.equal(standing.disposed()[0]!.blocker, "security-unknown-hold");
});
