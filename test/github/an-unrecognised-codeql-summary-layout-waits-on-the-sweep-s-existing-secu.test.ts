import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { securityMergePolicyRefusal } from "#src/lib/open-prs-rest.js";
import { SecurityMergeRefused, securityMergeHead, securityMergeHeadAsync } from "#src/lib/security-merge-admission.js";
import {
  buildSweepEffects, readLiveLedgerRows, runSweep, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK = "W1-T19308";
const PR = 19308;
const URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const CONTEXT = "security-merge-policy";
const UNKNOWN = "codeql-summary-wording-unrecognized";
const CAPTURED = "security.codeql_summary_wording_captured";
const ESCALATED = "security.codeql_summary_wording_escalated";
const MINUTE = 60_000;
const CAPTURE_TIME = Date.now() - 60 * MINUTE;
const at = (minutes: number) => new Date(CAPTURE_TIME + minutes * MINUTE).toISOString();
const SUMMARY = "### New alerts in code changed by this pull request\n\n  GitHub grouped the alerts.  \n\n";
const LINK = `[View all branch alerts](/craigoley/remudero/security/code-scanning?query=pr%3A${PR}+tool%3ACodeQL+is%3Aopen).`;

const check = (id = 10, completedAt = at(-2), summary = SUMMARY, conclusion = "success", headSha = HEAD) => ({
  id, name: "CodeQL", head_sha: headSha, status: "completed", conclusion, completed_at: completedAt,
  app: { slug: "github-advanced-security", id: 57789, owner: { login: "github" } },
  output: { title: summary === LINK ? "No new alerts in code changed by this pull request" : "2 new alerts", summary },
});
const workflow = (over: Record<string, unknown> = {}) => ({
  id: 700, head_sha: HEAD, run_attempt: 2, status: "completed", created_at: at(-4), run_started_at: at(1), updated_at: at(3), ...over,
});

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, headRefName: `run-${TASK}-1798505839247`,
    checksState: "red", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: at(-5), ciFailures: [{ name: CONTEXT, logTail: "" }],
    securityMergePolicy: securityMergePolicyRefusal([{ context: CONTEXT, state: "ERROR", description: `unknown: ${UNKNOWN}` }]),
    ...over,
  };
}

function harness(t: TestContext, pr = view()) {
  const root = ownedFixtureDir(t, "w1-t19308").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  let now = CAPTURE_TIME;
  let latest = check();
  let runs: ReturnType<typeof workflow>[] = [];
  let head = pr.headSha;
  let failure: Error | undefined;
  const fixes: string[] = [];
  const writes: string[] = [];
  const issues: string[] = [];
  const escalations: { owner: string; reason: string; ledgered: boolean }[] = [];
  const rows = (step: string) => readLiveLedgerRows(ledgerPath).filter((row) => row.step === step);
  const metadata = (path: string): unknown => {
    if (path.includes("/files?")) return [{ filename: "src/feature.ts" }];
    if (path.includes("/check-runs?")) return { total_count: 1, check_runs: [latest] };
    if (path.includes("/actions/workflows/codeql.yml/runs?")) {
      assert.match(path, new RegExp(`head_sha=${pr.headSha}`));
      if (failure) throw failure;
      return { total_count: runs.length, workflow_runs: runs };
    }
    assert.equal(path, `repos/craigoley/remudero/pulls/${PR}`);
    return { state: "open", head: { sha: head }, base: { sha: "c".repeat(40), ref: "main", repo: { full_name: "craigoley/remudero" } },
      changed_files: 1 };
  };
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", config: { root } as never, plan: { tasks: [], byId: new Map() } as never,
    ledgerPath, runId: "SWEEP-19308", log: () => {},
    issuesImpl: { create: (_title, body) => {
      issues.push(body);
      return "https://github.com/craigoley/remudero/issues/1";
    } },
    readJsonImpl: async (args) => {
      assert.equal(args[0], "api");
      return metadata(args[1]!);
    },
  });
  const noteWrite = (name: string) => () => { writes.push(name); };
  const deps: SweepDeps = {
    ledgerPath, runId: "SWEEP-19308", now: () => now, log: () => {},
    arm: noteWrite("arm"), close: noteWrite("close"), postReview: async () => { writes.push("postReview"); },
    updateBranch: () => { writes.push("updateBranch"); return "error"; },
    dispatchSecurityMergeProducer: async () => { writes.push("dispatchSecurityMergeProducer"); },
    dispatchFix: async (target) => { fixes.push(target.headSha); },
    escalate: (target, reason, question) => {
      escalations.push({ owner: question.taskId, reason, ledgered: rows(ESCALATED).some((row) => row.owner === question.taskId) });
      return effects.escalate(target, reason, question);
    },
    readSecurityMergeObservation: effects.readSecurityMergeObservation,
    readCodeqlWorkflowRuns: effects.readCodeqlWorkflowRuns,
  };
  return {
    deps, rows, fixes, writes, escalations, issues, metadata, pass: (target = pr) => runSweep([target], deps),
    advance: (minutes: number, next = latest, workflowRuns = runs) => {
      now = Date.parse(at(minutes));
      latest = next;
      runs = workflowRuns;
    },
    move: (sha: string) => { head = sha; },
    failWorkflowRead: (error: Error) => { failure = error; },
  };
}

test("W1-T19308 criterion 1: an unrecognised CodeQL summary waits on the security hold with no fix round row", async (t) => {
  const h = harness(t);
  const result = await h.pass();
  assert.deepEqual(result.actions.map(({ disposition, acted }) => [disposition, acted]), [["wait", false]]);
  assert.equal(h.rows("sweep.disposed").at(-1)?.blocker, "security-unknown-hold");
  assert.match(result.actions[0]!.reason, /waiting for parser support and a fresh CodeQL completion, no fix round and no strike/);
  assert.deepEqual([...h.fixes, ...h.writes, ...h.escalations], []);
  assert.deepEqual(readLiveLedgerRows(h.deps.ledgerPath).filter((row) => /^(fix\.|sweep\.fix[._])/.test(String(row.step))), []);
});

test("W1-T19308 criterion 2: the unrecognised summary is captured verbatim once per head and check id", async (t) => {
  const h = harness(t);
  const original = check(10, at(-2), SUMMARY + "ü".repeat(8200));
  h.advance(0, original);
  const observed = await h.deps.readSecurityMergeObservation!(view());
  assert.equal(observed.observation?.unrecognizedSummary?.summary, original.output.summary.slice(0, 8192));
  assert.equal(observed.observation?.unrecognizedSummary?.truncated, true);
  await h.pass();
  const next = check(11, at(2));
  h.advance(3, next);
  const nextObserved = await h.deps.readSecurityMergeObservation!(view());
  await h.pass();
  h.move(OTHER);
  h.advance(4, check(11, at(3), SUMMARY, "success", OTHER));
  await h.pass(view({ headSha: OTHER }));
  assert.deepEqual(h.rows(CAPTURED).map((row) => [row.head_sha, row.check_id, row.receipt]), [
    [HEAD, 10, observed.observation?.unrecognizedSummary],
    [HEAD, 11, nextObserved.observation?.unrecognizedSummary],
    [OTHER, 11, { ...nextObserved.observation?.unrecognizedSummary, headSha: OTHER, completedAt: at(3) }],
  ]);
});

test("W1-T19308 criterion 3: a repeat pass at the same head writes no second capture row", async (t) => {
  const { rows, ...sweep } = harness(t);
  const h = { ...sweep, rows: (step: string) => rows(step).filter((row) => row.head_sha === HEAD) };
  await Promise.all([h.pass(), h.pass()]);
  const first = h.rows(CAPTURED);
  assert.equal(first.length, 1);
  assert.deepEqual(rows(CAPTURED), first);
  appendLedger(h.deps.ledgerPath, {
    run_id: h.deps.runId, task_id: TASK, step: "test.rotation_padding", pad: "x".repeat(20_000),
  });
  assert.equal(rotateLedger(h.deps.ledgerPath, { ceilingBytes: 4096 }).rotated, true);
  assert.deepEqual(h.rows(CAPTURED), first, "rotation carries the receipt");
  assert.equal(rotateLedger(h.deps.ledgerPath, { ceilingBytes: 512, smoothingWindowMs: 0 }).rotated, true);
  assert.equal(rows("ledger.rotation_over_limit").at(-1)?.limit_bytes, 512);
  assert.deepEqual(h.rows(CAPTURED), first, "the receipt survives even over the rotation limit");
  await h.pass();
  assert.deepEqual(h.rows(CAPTURED), first, "the repeat pass adds no capture");

  // Newer receipts fill the per-step cap, leaving this head's receipt in the archive.
  for (let i = 0; i < MAX_RETAINED_LINES_PER_STEP; i++) {
    appendLedger(h.deps.ledgerPath, {
      run_id: h.deps.runId, task_id: TASK, step: CAPTURED, pr_number: PR + i + 1,
      head_sha: OTHER, check_id: 100 + i, ts: at(1),
    });
  }
  assert.equal(rotateLedger(h.deps.ledgerPath, { ceilingBytes: 512 }).rotated, true);
  assert.equal(rows(CAPTURED).length, MAX_RETAINED_LINES_PER_STEP);
  assert.deepEqual(h.rows(CAPTURED), [], "under pressure the receipt is available through the archive");
  await h.pass();
  assert.deepEqual(h.rows(CAPTURED), []);
  assert.equal(rows(CAPTURED).length, MAX_RETAINED_LINES_PER_STEP);
  assert.match(h.rows("sweep.disposed").at(-1)?.reason as string, /no fix round and no strike$/);
  assert.deepEqual(h.escalations, []);
});

test("W1-T19308 criterion 4: a re-judged unrecognised summary escalates its owner once", async (t) => {
  for (const [taskId, owner] of [[TASK, TASK], [undefined, "security-policy"], ["unfiled", "security-policy"]] as const) {
    const h = harness(t, view({ taskId }));
    await h.pass();
    h.advance(3, check(11, at(2)), [workflow({ status: "in_progress", updated_at: at(2) })]);
    await h.pass();
    assert.deepEqual([...h.rows(ESCALATED), ...h.escalations], []);
    h.advance(4, check(11, at(2)), [workflow()]);
    await Promise.all([h.pass(), h.pass()]);
    h.advance(45, check(12, at(44)), [workflow({ id: 701, updated_at: at(43) })]);
    await h.pass();
    assert.deepEqual(h.rows(ESCALATED).map((row) => [row.head_sha, row.check_id, row.owner, row.workflow_run_id]),
      [[HEAD, 11, owner, 700]]);
    assert.deepEqual(h.escalations.map(({ owner, ledgered }) => [owner, ledgered]), [[owner, true]]);
    assert.equal(h.issues.length, 1);
    assert.ok(h.issues[0]!.includes(`**Task:** ${owner}\n`));
    assert.match(h.escalations[0]!.reason, /run 700 completed again.*check 11 still has an unrecognised summary/);
    assert.deepEqual([...h.fixes, ...h.writes], []);
  }
});

test("W1-T19308 criterion 5: a refreshed or unfinished CodeQL check escalates nothing", async (t) => {
  for (const [latest, runs] of [
    [check(11, at(44), LINK), [workflow()]],
    [check(11, at(44)), [workflow({ status: "in_progress" })]],
    [check(11, at(44)), [workflow({ updated_at: at(-1) })]],
    [check(11, at(44)), [workflow({ head_sha: OTHER })]],
    [check(11, at(2)), [workflow({ run_started_at: at(3), updated_at: at(4) })]],
    [check(), [workflow({ run_started_at: at(-3) })]],
  ] as const) {
    const h = harness(t);
    await h.pass();
    assert.equal(h.rows(CAPTURED).length, 1);
    h.advance(50, latest, [...runs]);
    await h.pass();
    assert.deepEqual([...h.rows(ESCALATED), ...h.escalations, ...h.writes], []);
  }
  const unread = harness(t);
  await unread.pass();
  unread.advance(50, check(11, at(44)), [workflow()]);
  unread.failWorkflowRead(new Error("workflow listing unavailable"));
  const result = await unread.pass();
  assert.match(result.actions[0]!.reason, /workflow listing unavailable/);
  assert.deepEqual([...unread.rows(ESCALATED), ...unread.escalations], []);
});

test("W1-T19308 criterion 6: a named red beside the unrecognised wording keeps its fix round", async (t) => {
  for (const over of [
    { ciFailures: [{ name: CONTEXT, logTail: "" }, { name: "lint", logTail: "type error" }] },
    { ciFailures: [{ name: CONTEXT, logTail: "" }, { name: "CodeQL", logTail: "" }] },
    { reviewState: "failure" },
    { redRequiredChecks: ["coverage-shard (5/8)"] },
    { cancelledRequiredChecks: [{ name: "build" }] },
    { codeqlHeadAlerts: { headSha: HEAD, alerts: [{ alertNumber: 1, ruleId: "js/example", severity: "high",
      path: "src/feature.ts", line: 3, message: "Finding" }] } },
    { securityMergePolicy: { state: "unknown", reason: "security-analysis-failed-or-unrecognized" } },
  ] satisfies Partial<OpenPrView>[]) {
    const h = harness(t, view(over));
    const result = await h.pass();
    assert.equal(result.actions[0]?.disposition, "blocked-fixable", JSON.stringify(over));
    assert.deepEqual(h.fixes, [HEAD], JSON.stringify(over));
    assert.deepEqual(h.rows(CAPTURED), []);
  }
  const policyOnly = harness(t);
  assert.equal((await policyOnly.pass()).actions[0]?.disposition, "wait");
  assert.equal(policyOnly.rows(CAPTURED).length, 1);
});

test("W1-T19308 criterion 7: a high row under the unrecognised wording still blocks and never waits", async (t) => {
  for (const level of ["high", "critical"]) {
    const h = harness(t);
    h.advance(0, check(10, at(-2), SUMMARY + ` * 1 ${level}\n`));
    const { decision } = await h.deps.readSecurityMergeObservation!(view());
    assert.deepEqual(decision, { state: "blocked", reason: "new-high-or-critical-security-alert", mergeAllowed: false });
    const pr = view({ securityMergePolicy: { state: "blocked", reason: decision.reason } });
    assert.equal((await h.pass(pr)).actions[0]?.disposition, "blocked-fixable");
    assert.deepEqual(h.fixes, [HEAD]);
    assert.deepEqual(h.rows(CAPTURED), []);
    h.advance(1, check());
    assert.equal((await h.pass()).actions[0]?.disposition, "wait");
    assert.equal(h.rows(CAPTURED).length, 1);
  }
});

test("W1-T19308 criterion 8: the unrecognised wording still grants no merge and the arm guard refuses it", async (t) => {
  const h = harness(t);
  for (const conclusion of ["success", "failure"]) {
    h.advance(0, check(10, at(-2), SUMMARY, conclusion));
    const { decision } = await h.deps.readSecurityMergeObservation!(view());
    assert.deepEqual(decision, { state: "unknown", reason: UNKNOWN, mergeAllowed: false });
    const refuses = (error: unknown) =>
      error instanceof SecurityMergeRefused && error.state === "unknown" && error.reason === UNKNOWN && error.headSha === HEAD;
    assert.throws(() => securityMergeHead(URL, h.metadata, HEAD), refuses);
    await assert.rejects(securityMergeHeadAsync(URL, async (path) => h.metadata(path), HEAD), refuses);
  }
  h.advance(0, check());
  assert.equal((await h.pass()).actions[0]?.disposition, "wait");
  assert.equal(h.rows(CAPTURED).length, 1);
  assert.deepEqual(h.writes, []);
});
