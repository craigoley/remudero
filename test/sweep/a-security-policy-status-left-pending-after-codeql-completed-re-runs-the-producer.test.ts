// W1-T17505 — the trusted producer posts security-merge-policy PENDING `unknown: trusted-exact-head-codeql-result-missing`
// while the head's CodeQL run is in flight, and CodeQL's completion re-runs it. When that re-run dies on a GitHub transient
// and no later CodeQL event comes, the status stays pending and nothing re-runs it (#22893: pending from 21:44Z, CodeQL done
// at 21:48:04Z, the sweep read only "stale-pending — escalating" for hours). A full pass now re-reads a pending whose only
// running context is that status, and once this head's CodeQL run completed re-runs the producer once for the head.
//
// Every input is production-shaped. The rollup entries are written exactly as rollupFromRest maps GitHub's check-runs and
// combined-status bodies (the shape readCiGateRollup and the tick reader both return); the snapshot's checksState,
// checksPendingSince and pendingRequiredChecks come from the sweep's own readers over the checked-in ci-gate contract; the
// decision is readSecurityMergeDecision's return for this head; the CodeQL listing is the actions/workflows/codeql.yml/runs
// body; and later passes read the receipt rows the earlier pass wrote.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parse } from "yaml";

import * as sweep from "#src/lib/sweep.js";
import type { OpenPrView, RollupCheckEntry, SecurityMergeObservation, SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const POLICY = "security-merge-policy";
const MISSING = "unknown: trusted-exact-head-codeql-result-missing";
const STEP = "security.producer_redispatched";
const PR = 22893;
const TASK = "W1-T15071";
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const HEAD = "ff943ae2aaa1a5e621a06a36aaf0f7534fff63e5";
const NEXT = "a07c1e5b9d2f4c6e8a0b1c2d3e4f5a6b7c8d9e0f";
const BASE = "83e6649966a1b2c3d4e5f60718293a4b5c6d7e8f";
const PUSHED_AT = "2026-12-19T21:31:40Z";
const PENDING_AT = "2026-12-19T21:44:12Z";
const CODEQL_STARTED = "2026-12-19T21:31:52Z";
const CODEQL_DONE = "2026-12-19T21:48:04Z";
const STALE = Date.parse(PENDING_AT) + 224 * 60_000 + 30_000; // the pass that read "checks pending 224m"
const YOUNG = Date.parse(PENDING_AT) + 15 * 60_000 + 30_000; // the first full pass after CodeQL completed
const STALE_REASON = "stale-pending — checks pending 224m (>= 60m ceiling) — escalating";
const YOUNG_REASON = "checks pending 15m (< 60m ceiling) — waiting, re-deriving next sweep";
// Branch protection's required contexts on main, and ci-gate's own required list read from the checked-in contract.
const REQUIRED = ["remudero-review", "ci-gate", POLICY];
const CI_GATE_REQUIRED = JSON.parse((parse(readFileSync(join(REPO_ROOT, ".github", "workflows", "ci-gate.yml"), "utf8")) as
  { jobs: { "ci-gate": { env: { REQUIRED: string } } } }).jobs["ci-gate"].env.REQUIRED) as string[];

const ROOT = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17505-`));
after(() => rmSync(ROOT, { recursive: true, force: true }));

let nextId = 61_000_000_000;
/** A check run as rollupFromRest maps it: upper-cased status and conclusion, no conclusion or completedAt while running. */
function checkRun(name: string, over: { status?: string; startedAt?: string; completedAt?: string } = {}): RollupCheckEntry {
  const id = nextId++;
  const status = over.status ?? "COMPLETED";
  return { name, status, ...(status === "COMPLETED" ? { conclusion: "SUCCESS" } : {}),
    detailsUrl: `https://github.com/craigoley/remudero/actions/runs/50543000000/job/${id}`, checkRunId: id,
    startedAt: over.startedAt ?? "2026-12-19T21:32:05Z",
    ...(status === "COMPLETED" ? { completedAt: over.completedAt ?? "2026-12-19T22:09:41Z" } : {}) };
}
/** The producer's commit status as rollupFromRest maps it: created_at is startedAt, the description verbatim. */
function policyStatus(state: string, description: string): RollupCheckEntry & { description: string } {
  return { context: POLICY, state, targetUrl: "https://github.com/craigoley/remudero/actions/runs/50543390000",
    startedAt: PENDING_AT, completedAt: PENDING_AT, description } as RollupCheckEntry & { description: string };
}
const REVIEW = { context: "remudero-review", state: "SUCCESS", targetUrl: PR_URL, startedAt: "2026-12-19T22:31:07Z",
  completedAt: "2026-12-19T22:31:07Z", description: "review passed at this head" } as RollupCheckEntry;

/** The head's rollup: every ci-gate child and ci-gate itself green, GitHub's CodeQL check green, and the policy status as
 *  the producer left it. */
function rollup(policy: RollupCheckEntry = policyStatus("PENDING", MISSING), extra: RollupCheckEntry[] = []): RollupCheckEntry[] {
  return [...CI_GATE_REQUIRED.map((name) => checkRun(name)), checkRun("ci-gate", { completedAt: "2026-12-19T22:12:30Z" }),
    checkRun("CodeQL", { startedAt: CODEQL_DONE, completedAt: CODEQL_DONE }),
    checkRun("Analyze (javascript-typescript)", { startedAt: CODEQL_STARTED, completedAt: "2026-12-19T21:47:58Z" }), ...extra,
    policy, REVIEW];
}

/** The open-PR view the tick reader builds for this head from the same rollup. securityMergePolicy is absent: the
 *  tick reader's securityMergePolicyRefusal reads only an error or failure status, never a pending one. */
function view(entries: RollupCheckEntry[] = rollup(), over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1797724300512`,
    reviewState: "success", autoMergeArmed: true, unmetCriteria: [], priorStrikes: 0, lastActivityAt: PUSHED_AT,
    checksState: sweep.checksStateFromRollup(entries, REQUIRED),
    checksPendingSince: sweep.checksPendingSinceFromRollup(entries, REQUIRED),
    pendingRequiredChecks: sweep.pendingQualityGateNames(entries, CI_GATE_REQUIRED), redRequiredChecks: [], ciFailures: [], ...over };
}

/** actions/workflows/codeql.yml/runs?head_sha=… as GitHub returns it. */
function codeqlRun(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 50543415131, name: "CodeQL", head_sha: HEAD, head_branch: `run-${TASK}-1797724300512`, event: "pull_request",
    status: "completed", conclusion: "success", run_attempt: 1, path: ".github/workflows/codeql.yml",
    created_at: CODEQL_STARTED, run_started_at: CODEQL_STARTED, updated_at: CODEQL_DONE, ...over };
}
const listing = (...runs: Record<string, unknown>[]) => ({ total_count: runs.length, workflow_runs: runs });
const COMPLETED = listing(codeqlRun());

/** readSecurityMergeDecision's return for this head (GitHub's trusted CodeQL check, no new alerts), and for a PR whose head
 *  moved under the read. */
const SAFE = { headSha: HEAD, baseSha: BASE, decision: { state: "safe", mergeAllowed: true, reason: "trusted-complete-exact-head-no-new-alerts" },
  observation: { checksComplete: true, checkCount: 1, trustedCodeqlCount: 1, latest: { id: 61100000001, status: "completed",
    conclusion: "success", title: "No new alerts in code changed by this pull request",
    summarySha256: "e5b599272432687503c0f20fd9c5399fd38f7896ada3f27d1214516e9303a8de", startedAt: CODEQL_DONE, completedAt: CODEQL_DONE } } };
const MOVED = { headSha: NEXT, baseSha: BASE, decision: { state: "unknown", mergeAllowed: false, reason: "head-unavailable-or-changed" } };

interface Seams {
  runs?: () => Promise<unknown>;
  fresh?: () => Promise<RollupCheckEntry[] | undefined>;
  decision?: () => Promise<SecurityMergeObservation>;
}

/** One sweep pass's deps. Every effect that could write to GitHub is recorded by name; the stale-pending escalation is
 *  main's own behaviour, and the producer dispatch is the one write this path may add. */
function harness(now: number, prior: Record<string, unknown>[] = [], seams: Seams = {}, extra: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const dispatched: string[] = [];
  const escalated: string[] = [];
  const writes: string[] = [];
  const reads = { runs: 0, fresh: 0, decision: 0 };
  // Recorded, then refused: a write this path must never make fails the pass loudly as well as appearing in `writes`.
  const write = (name: string) => (): never => { writes.push(name); throw new Error(`a pending security-merge-policy never ${name}`); };
  const deps: SweepDeps = {
    arm: write("arm"), close: write("close"), dispatchFix: write("dispatchFix"), postReview: write("postReview"),
    updateBranch: write("updateBranch"), requeueCheck: write("requeueCheck"), rerunFailedChecks: write("rerunFailedChecks"),
    rerunRunFailedJobs: write("rerunRunFailedJobs"), readyDraft: write("readyDraft"), disarmAutoMerge: write("disarmAutoMerge"),
    reaggregateCiGate: write("reaggregateCiGate"), repushAbsent: write("repushAbsent"),
    escalate: (pr) => { escalated.push(pr.headSha); },
    readCodeqlWorkflowRuns: async () => { reads.runs++; return (seams.runs ?? (async () => COMPLETED))(); },
    readCiGateRollup: async () => { reads.fresh++; return (seams.fresh ?? (async () => rollup()))(); },
    readSecurityMergeObservation: async (pr) => {
      reads.decision++;
      if (seams.decision) return seams.decision();
      return { ...SAFE, headSha: pr.headSha };
    },
    dispatchSecurityMergeProducer: async (pr) => { writes.push("dispatchSecurityMergeProducer"); dispatched.push(pr.headSha); },
    ledgerPath: join(ROOT, "fixture.ndjson"), runId: `SWEEP-17505-${now}`, now: () => now,
    readLedger: () => [...prior, ...rows], appendLine: (_path, row) => { rows.push(row); },
    log: (step, fields = {}) => { rows.push({ run_id: `SWEEP-17505-${now}`, step, ...fields }); },
    ...extra,
  };
  return { deps, rows, dispatched, escalated, writes, reads };
}

const disposed = (rows: Record<string, unknown>[]) => rows.filter((row) => row.step === "sweep.disposed");
const shape = (result: Awaited<ReturnType<typeof sweep.runSweep>>) =>
  result.actions.map(({ disposition, acted }) => [disposition, acted]);

test("W1-T17505 criterion 1: a pending security-merge-policy after this head's CodeQL completed re-runs the producer once", async () => {
  // The snapshot as the sweep's readers build it: checks pending since the policy status, and no ci-gate child pending.
  const snapshot = view();
  assert.deepEqual([snapshot.checksState, snapshot.pendingRequiredChecks, snapshot.checksPendingSince],
    ["pending", [], PENDING_AT], "the production snapshot of #22893's head");
  assert.ok(CI_GATE_REQUIRED.length > 10 && !CI_GATE_REQUIRED.includes(POLICY), "ci-gate's own contract was read and omits the policy");

  for (const [when, now, disposition, blocker] of [["stale", STALE, "blocked-ambiguous", "awaiting-ci"],
    ["young", YOUNG, "wait", "awaiting-ci"]] as const) {
    const h = harness(now);
    const result = await sweep.runSweep([view()], h.deps);
    assert.deepEqual(h.dispatched, [HEAD], `${when}: the producer is dispatched once for this head`);
    assert.deepEqual([h.reads.runs, h.reads.fresh >= 1, h.reads.decision], [1, true, 1], `${when}: runs, rollup and decision were read`);
    const receipts = h.rows.filter((row) => row.step === STEP);
    assert.equal(receipts.length, 1, `${when}: one receipt under the ledger lock`);
    assert.deepEqual([receipts[0]!.pr_number, receipts[0]!.head_sha, receipts[0]!.task_id, receipts[0]!.posted_status, receipts[0]!.decision],
      [PR, HEAD, TASK, MISSING, "safe: trusted-complete-exact-head-no-new-alerts"], `${when}: the receipt names the posted and fresh decisions`);
    assert.equal(shape(result)[0]![0], disposition, `${when}: the disposition is the rows' own`);
    const row = disposed(h.rows)[0]!;
    assert.deepEqual([row.disposition, row.blocker], [disposition, blocker], when);
  }
});

test("W1-T17505 criterion 2: the dispatching pass and every later pass at the head name the re-run, and none dispatches again", async () => {
  for (const [when, now, base] of [["stale", STALE, STALE_REASON], ["young", YOUNG, YOUNG_REASON]] as const) {
    const first = harness(now);
    const result = await sweep.runSweep([view()], first.deps);
    assert.deepEqual(first.dispatched, [HEAD], when);
    for (const reason of [String(result.actions[0]!.reason), String(disposed(first.rows)[0]!.reason)]) {
      assert.ok(reason.startsWith(base), `${when}: the rows' own reason is kept: ${reason}`);
      assert.match(reason, /CodeQL workflow run 50543415131 completed at 2026-12-19T21:48:04Z/, when);
      assert.match(reason, /security-merge-policy producer was dispatched once for this head/, when);
    }

    let history = [...first.rows];
    for (const pass of [1, 2]) {
      const later = harness(now + pass * 15 * 60_000, history);
      const again = await sweep.runSweep([view()], later.deps);
      assert.equal(later.dispatched.length, 0, `${when} pass ${pass}: no second dispatch at this head`);
      assert.equal(later.rows.filter((row) => row.step === STEP).length, 0, `${when} pass ${pass}: no second receipt`);
      for (const reason of [String(again.actions[0]!.reason), String(disposed(later.rows)[0]!.reason)]) {
        assert.match(reason, /the security-merge-policy producer was already re-run at this head/, `${when} pass ${pass}: ${reason}`);
      }
      history = [...history, ...later.rows];
    }
  }

  // A new head is its own dispatch; the earlier head's receipt does not cover it.
  const first = harness(STALE);
  await sweep.runSweep([view()], first.deps);
  const moved = harness(STALE, first.rows, { runs: async () => listing(codeqlRun(), codeqlRun({ id: 50544020117, head_sha: NEXT })) });
  await sweep.runSweep([view(undefined, { headSha: NEXT })], moved.deps);
  assert.deepEqual(moved.dispatched, [NEXT], "the next head dispatches once for itself");
});

test("W1-T17505 criterion 3: while CodeQL runs, or a fresh read answers another head, nothing is dispatched and the pending decides as before", async () => {
  const unchanged = async (why: string, seams: Seams, entries: RollupCheckEntry[] = rollup()) => {
    for (const [now, base, disposition] of [[STALE, STALE_REASON, "blocked-ambiguous"], [YOUNG, YOUNG_REASON, "wait"]] as const) {
      const h = harness(now, [], seams);
      const result = await sweep.runSweep([view(entries)], h.deps);
      assert.deepEqual([h.dispatched.length, h.rows.filter((row) => row.step === STEP).length], [0, 0], `${why}: nothing dispatched`);
      assert.deepEqual([String(result.actions[0]!.reason), result.actions[0]!.disposition], [base, disposition],
        `${why}: decided exactly as before`);
      assert.deepEqual([disposed(h.rows)[0]!.reason, disposed(h.rows)[0]!.blocker], [base, "awaiting-ci"], why);
    }
  };
  await unchanged("CodeQL still in progress", { runs: async () => listing(codeqlRun({ status: "in_progress", conclusion: null })) });
  await unchanged("CodeQL queued", { runs: async () => listing(codeqlRun({ status: "queued", conclusion: null })) });
  await unchanged("a re-run in progress beside a completed run", {
    runs: async () => listing(codeqlRun(), codeqlRun({ id: 50543999999, status: "in_progress", conclusion: null, updated_at: "2026-12-19T23:10:00Z" })) });
  await unchanged("only another head's run completed", { runs: async () => listing(codeqlRun({ head_sha: NEXT })) });
  await unchanged("no CodeQL run at this head", { runs: async () => listing() });
  await unchanged("a truncated listing", { runs: async () => ({ total_count: 101, workflow_runs: [codeqlRun()] }) });
  await unchanged("the fresh decision answers another head", { decision: async () => MOVED });
  await unchanged("the policy already left pending on a fresh read",
    { fresh: async () => rollup(policyStatus("SUCCESS", "safe: trusted-complete-exact-head-no-new-alerts")) });
  await unchanged("the pending status awaits another reason", { fresh: async () => rollup(policyStatus("PENDING", "unknown: security-analysis-pending")) });
  await unchanged("another context still running beside it",
    { fresh: async () => rollup(undefined, [checkRun("ci-gate", { status: "IN_PROGRESS", startedAt: "2026-12-19T23:00:00Z" })]) });
  await unchanged("the fresh rollup is unreadable", { fresh: async () => undefined });

  // A read that throws dispatches nothing and names what it could not read; the disposition is the rows' own.
  for (const [why, seams, named] of [
    ["the CodeQL runs read throws", { runs: async () => { throw new Error("HTTP 502"); } }, /CodeQL workflow runs unread \(HTTP 502\)/],
    ["the rollup read throws", { fresh: async () => { throw new Error("HTTP 503"); } }, /the security-merge-policy status unread \(HTTP 503\)/],
    ["the decision read throws", { decision: async () => { throw new Error("socket hang up"); } }, /the security decision unread \(socket hang up\)/],
  ] as Array<[string, Seams, RegExp]>) {
    const h = harness(STALE, [], seams);
    const result = await sweep.runSweep([view()], h.deps);
    assert.equal(h.dispatched.length, 0, why);
    assert.equal(result.actions[0]!.disposition, "blocked-ambiguous", why);
    assert.ok(String(result.actions[0]!.reason).startsWith(STALE_REASON), why);
    assert.match(String(result.actions[0]!.reason), named, why);
  }

  // The snapshot shape alone gates every read: another pending ci-gate child, a red check, a failing review, a light or
  // dry pass, or an unwired seam reads nothing at all.
  const gated: Array<[string, OpenPrView, Partial<SweepDeps>]> = [
    ["a ci-gate child still pending", view(rollup(undefined, [checkRun("ci", { status: "IN_PROGRESS", startedAt: "2026-12-19T23:00:00Z" })])), {}],
    ["a failing review", view(undefined, { reviewState: "failure" }), {}],
    ["a cancelled required check", view(undefined, { cancelledRequiredChecks: [{ name: "ci" } as never] }), {}],
    ["a dry run", view(), { dryRun: true }],
    ["a light pass", view(), { repairAdmissionSurface: "light" }],
    ["no dispatch seam", view(), { dispatchSecurityMergeProducer: undefined }],
  ];
  for (const [why, pr, extra] of gated) {
    const h = harness(STALE, [], {}, extra);
    await sweep.runSweep([pr], h.deps);
    assert.deepEqual([h.reads.runs, h.reads.decision, h.dispatched.length], [0, 0, 0], why);
  }
  assert.equal(sweep.securityPolicyPendingAfterCodeqlWait?.(view()), true, "the production snapshot qualifies");
  for (const [why, over] of [["checks red", { checksState: "red" }], ["checks green", { checksState: "green" }],
    ["a red required check", { redRequiredChecks: ["ci"] }], ["a CI failure", { ciFailures: [{ name: "ci", logTail: "x" }] }],
    ["another refusal reason", { securityMergePolicy: { state: "unknown", reason: "security-api-unavailable" } }]] as Array<[string, Partial<OpenPrView>]>) {
    assert.equal(sweep.securityPolicyPendingAfterCodeqlWait?.(view(undefined, over)), false, why);
  }
});

test("W1-T17505 criterion 4: the sweep never writes, edits or clears the security-merge-policy status on this path", async () => {
  const first = harness(STALE);
  await sweep.runSweep([view()], first.deps);
  const later = harness(STALE + 15 * 60_000, first.rows);
  await sweep.runSweep([view()], later.deps);
  const young = harness(YOUNG);
  await sweep.runSweep([view()], young.deps);
  assert.deepEqual(first.writes, ["dispatchSecurityMergeProducer"], "the dispatch is the only GitHub write the dispatching pass makes");
  assert.deepEqual([later.writes, young.writes], [[], ["dispatchSecurityMergeProducer"]]);
  assert.deepEqual([first.escalated, later.escalated], [[HEAD], []], "the stale-pending escalation is main's own, once per head");
  for (const row of [...first.rows, ...later.rows, ...young.rows]) {
    assert.ok(!/statuses\//.test(JSON.stringify(row)), `no row names a status write: ${row.step}`);
  }
  // The observer itself reaches GitHub only through the three reads and the one dispatch port.
  const observer = sweep.observeSecurityPolicyPendingAfterCodeql;
  assert.equal(typeof observer, "function", "the observer is exported");
  const seams = new Set([...String(observer).matchAll(/deps\.(\w+)/g)].map((match) => match[1]));
  assert.deepEqual([...seams].sort(), ["dispatchSecurityMergeProducer", "readCiGateRollup", "readCodeqlWorkflowRuns",
    "readSecurityMergeObservation", "runId"]);
});
