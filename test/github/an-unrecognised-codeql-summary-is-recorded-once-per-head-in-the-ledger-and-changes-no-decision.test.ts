import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { appendLedger, DECISION_RELEVANT_LEDGER_STEPS, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildSweepEffects, deriveDisposition, DEFAULT_SWEEP_POLICY, runSweep } from "#src/lib/sweep.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { captureCodeqlSummaryWording } from "#src/lib/code-scanning-summary-wording-capture.js";
import { securityMergeHead, securityMergeHeadAsync } from "#src/lib/security-merge-admission.js";
import { ghJson } from "#src/lib/github-transport.js";
import { securityMergePolicyRefusal } from "#src/lib/open-prs-rest.js";
// @ts-expect-error — shared plain ESM metadata mapping is outside tsconfig source roots.
import { securityMetadataGhArgs } from "#src/lib/security-metadata-gh-args.mjs";
// @ts-expect-error — shared plain ESM policy is outside tsconfig source roots.
import { CODEQL_SUMMARY_WORDING_UNRECOGNIZED } from "#src/lib/code-scanning-merge-policy.mjs";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const STEP = "security.codeql_summary_wording_captured";
const HEAD = "a".repeat(40), OTHER = "b".repeat(40), PR = 19307;
const URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const UNKNOWN = { state: "unknown" as const, mergeAllowed: false, reason: CODEQL_SUMMARY_WORDING_UNRECOGNIZED };
const NOW = Date.now();
const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19307-api-`));
after(() => rmSync(dir, { recursive: true, force: true }));
const checksFile = join(dir, "checks.json");
const summary = "### New alerts in code changed by this pull request\n\nSecurity Alerts:\n * 2 medium\n\n" +
  "Some alerts were grouped by GitHub.\n\nSee annotations below for details.\n\n" +
  `[View all branch alerts](/craigoley/remudero/security/code-scanning?query=pr%3A${PR}+tool%3ACodeQL+is%3Aopen).`;
const check = { id: 7, name: "CodeQL", head_sha: HEAD, status: "completed", conclusion: "success",
  completed_at: new Date(NOW).toISOString(), app: { id: 57789, slug: "github-advanced-security", owner: { login: "github" } },
  output: { title: "2 new alerts", summary } };
const shim = ghShim([
  { when: "/check-runs?", stdoutFile: checksFile },
  { when: "/files?", stdout: JSON.stringify([{ filename: "src/feature.ts" }]) },
  { when: `/pulls/${PR}`, stdout: JSON.stringify({ state: "open", head: { sha: HEAD }, changed_files: 1,
    base: { sha: OTHER, ref: "main", repo: { full_name: "craigoley/remudero" } } }) },
], { kind: "w1-t19307-gh" });
after(() => rmSync(shim.dir, { recursive: true, force: true }));

async function onShim<T>(run: () => T | Promise<T>): Promise<T> {
  writeFileSync(checksFile, JSON.stringify({ total_count: 1, check_runs: [check] }));
  const previous = process.env.PATH;
  process.env.PATH = `${shim.dir}:${previous}`;
  try { return await run(); }
  finally { process.env.PATH = previous; }
}

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: PR, prUrl: URL, taskId: "W1-T19307", headSha: HEAD, headRefName: "run-W1-T19307-1798487545932",
    reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW).toISOString(), ciFailures: [{ name: "security-merge-policy", logTail: "" }],
    securityMergePolicy: securityMergePolicyRefusal([{ context: "security-merge-policy", state: "ERROR",
      description: `unknown: ${CODEQL_SUMMARY_WORDING_UNRECOGNIZED}` }]), ...over };
}

function harness(t: TestContext) {
  const root = ownedFixtureDir(t, "w1-t19307-pass").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const effects = buildSweepEffects({ owner: "craigoley", repo: "remudero", config: { root, claudeBin: "/usr/bin/true" } as never,
    ledgerPath, runId: "SWEEP-19307", plan: { tasks: [] } as never, log: () => {} });
  const forbidden = () => assert.fail("diagnostic capture requested a GitHub write");
  const deps: SweepDeps = {
    arm: forbidden, close: forbidden, dispatchFix: forbidden, postReview: forbidden, updateBranch: forbidden,
    requeueCheck: forbidden, rerunFailedChecks: forbidden, readyDraft: forbidden, disarmAutoMerge: forbidden,
    dispatchSecurityMergeProducer: forbidden, escalate: forbidden,
    // A full pass with repair admission deferred still observes; existing action decisions remain independent.
    actionable: () => false,
    ledgerPath, runId: "SWEEP-19307", now: () => NOW,
    readSecurityMergeObservation: effects.readSecurityMergeObservation,
    readLedger: () => readLedgerLines(ledgerPath),
    log: (step, extra = {}) => appendLedger(ledgerPath, { run_id: "SWEEP-19307", task_id: "SWEEP", step, ...extra }),
  };
  const rows = () => readLedgerLines(ledgerPath);
  const captures = () => rows().filter((row) => row.step === STEP);
  return { deps, rows, captures, read: effects.readSecurityMergeObservation! };
}

test("W1-T19307 criterion 1: an unrecognised summary appends one capture row carrying the receipt verbatim", async (t) => {
  const h = harness(t);
  await onShim(async () => {
    const observed = await h.read(view());
    assert.deepEqual(observed.decision, UNKNOWN);
    assert.equal(observed.observation?.unrecognizedSummary?.summary, summary);
    await runSweep([view()], h.deps);
    const [row] = h.captures();
    assert.equal(h.captures().length, 1);
    const { ts, host, actor_pid, actor, ...captured } = row!;
    assert.deepEqual(captured, { run_id: "SWEEP-19307", task_id: "W1-T19307", pr_number: PR, pr_url: URL,
      head_sha: HEAD, step: STEP, check_id: 7, decision: `unknown: ${CODEQL_SUMMARY_WORDING_UNRECOGNIZED}`,
      receipt: observed.observation!.unrecognizedSummary });
  });
  const fallback = harness(t);
  await onShim(async () => {
    const observed = await fallback.read(view());
    const rows: Record<string, unknown>[] = [];
    await captureCodeqlSummaryWording(view({ taskId: undefined }), [], async () => observed, fallback.deps.ledgerPath,
      fallback.deps.runId, (_path, row) => { rows.push(row); });
    assert.equal(rows[0]?.task_id, "SWEEP");
    assert.equal(rows[0]?.receipt, observed.observation!.unrecognizedSummary, "the injected append receives the adapter value itself");
  });
});

test("W1-T19307 criterion 2: two passes at one head and check id leave one capture row and the second reads nothing", async (t) => {
  const h = harness(t);
  let reads = 0;
  h.deps.readSecurityMergeObservation = async (pr) => { reads++; return h.read(pr); };
  await onShim(async () => {
    await runSweep([view()], h.deps);
    assert.equal(reads, 1);
    assert.equal(h.captures().length, 1);
    const mark = shim.calls().length;
    await runSweep([view()], h.deps);
    assert.equal(reads, 1);
    assert.equal(h.captures().length, 1);
    assert.deepEqual(shim.calls().slice(mark), [], "the duplicate pass does no metadata read");
    const observed = await h.read(view());
    h.deps.readSecurityMergeObservation = async () => ({ ...observed, headSha: OTHER, observation: { ...observed.observation,
      unrecognizedSummary: { ...observed.observation!.unrecognizedSummary!, headSha: OTHER } } });
    await runSweep([view({ headSha: OTHER })], h.deps);
    assert.deepEqual(h.captures().map((row) => row.head_sha), [HEAD, OTHER], "a new head is captured independently");
    await runSweep([view({ prNumber: PR + 1 })], { ...h.deps, readSecurityMergeObservation: async () => observed });
    assert.equal(h.captures().length, 3, "another PR at the same head has its own receipt");
  });
  const requeued = harness(t);
  let passReads = 0;
  requeued.deps.actionable = () => true;
  requeued.deps.dispatchFix = async () => {};
  requeued.deps.readLiveHeadSha = async () => OTHER;
  requeued.deps.rereadPrAtAct = async () => view({ headSha: OTHER });
  requeued.deps.readSecurityMergeObservation = async (pr) => { passReads++; return requeued.read(pr); };
  await onShim(() => runSweep([view()], requeued.deps));
  assert.ok(requeued.rows().some((row) => row.step === "sweep.head_moved" && row.rederived === true),
    "positive control: the production walk requeued the PR after its head moved");
  assert.equal(passReads, 1, "revisiting a PR during one pass never spends a second observation read");
  assert.equal(requeued.captures().length, 1);
});

test("W1-T19307 criterion 3: a read at another head or a throwing read appends no row and fails no pass", async (t) => {
  const h = harness(t);
  await onShim(async () => {
    const observed = await h.read(view());
    for (const answer of [async () => ({ ...observed, headSha: OTHER }), async () => { throw new Error("metadata read failed"); },
      async () => ({ ...observed, observation: undefined })]) {
      let reads = 0;
      h.deps.readSecurityMergeObservation = async () => { reads++; return answer(); };
      const before = h.rows().filter((row) => row.step === "sweep.disposed").length;
      await runSweep([view()], h.deps);
      assert.equal(reads, 1, "the pass attempts the diagnostic read even when no receipt can be saved");
      assert.equal(h.captures().length, 0);
      assert.equal(h.rows().filter((row) => row.step === "sweep.disposed").length, before + 1, "the pass completes");
    }
    h.deps.readSecurityMergeObservation = h.read;
    await runSweep([view()], h.deps);
    assert.equal(h.captures().length, 1, "an unread attempt does not spend the next pass's capture");
  });
});

test("W1-T19307 criterion 4: the capture step is decision-relevant and a rotation keeps its row", async (t) => {
  const h = harness(t);
  await onShim(() => runSweep([view()], h.deps));
  const [receipt] = h.captures();
  assert.equal(h.captures().length, 1);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(STEP));
  for (let i = 0; i < 100; i++) appendLedger(h.deps.ledgerPath, { run_id: "noise", task_id: "SWEEP", step: "ci.polling", detail: "x".repeat(100) });
  assert.equal(rotateLedger(h.deps.ledgerPath, { ceilingBytes: 8000 }).rotated, true);
  assert.deepEqual(h.captures(), [receipt]);
  assert.equal(h.rows().some((row) => row.step === "ci.polling"), false, "positive control: rotation archived ordinary rows");
  h.deps.readSecurityMergeObservation = async () => assert.fail("a retained capture must suppress the read");
  await runSweep([view()], h.deps);
  assert.deepEqual(h.captures(), [receipt]);
});

test("W1-T19307 criterion 5: an unrecognised-wording PR keeps its disposition, reason and blocker with the capture in place", async (t) => {
  const h = harness(t), baseline = harness(t);
  const pr = view();
  const derived = deriveDisposition(pr, DEFAULT_SWEEP_POLICY, NOW);
  assert.equal(derived.disposition, "blocked-fixable", "main's wording reason still follows its existing rule");
  await runSweep([pr], { ...baseline.deps, readSecurityMergeObservation: undefined });
  await onShim(() => runSweep([pr], h.deps));
  assert.equal(h.captures().length, 1);
  const decision = (rows: ReturnType<typeof readLedgerLines>) => rows.filter((row) => row.step === "sweep.disposed")
    .map(({ disposition, reason, blocker }) => ({ disposition, reason, blocker }));
  assert.equal(decision(h.rows()).length, 1);
  assert.deepEqual(decision(h.rows()), decision(baseline.rows()));
  assert.deepEqual(deriveDisposition(pr, DEFAULT_SWEEP_POLICY, NOW), derived);
});

test("W1-T19307 criterion 6: the unrecognised wording still grants nothing and the arm guard refuses it", async (t) => {
  const h = harness(t);
  await onShim(async () => {
    await runSweep([view()], h.deps);
    assert.equal(h.captures().length, 1);
    assert.deepEqual((await h.read(view())).decision, UNKNOWN);
    assert.equal(UNKNOWN.mergeAllowed, false);
    const refused = (error: { state?: string; reason?: string }) => error.state === "unknown" &&
      error.reason === CODEQL_SUMMARY_WORDING_UNRECOGNIZED;
    await assert.rejects(securityMergeHeadAsync(URL, undefined, HEAD), refused);
    assert.throws(() => securityMergeHead(URL, (path) => ghJson(securityMetadataGhArgs(path)), HEAD), refused);
  });
});

test("W1-T19307 criterion 7: recording the wording makes no GitHub write, status or dispatch", async (t) => {
  const h = harness(t);
  const mark = shim.calls().length;
  await onShim(() => runSweep([view()], h.deps));
  assert.equal(h.captures().length, 1);
  const calls = shim.calls().slice(mark);
  assert.equal(calls.length, 4, "positive control: the production reader read the PR, files, checks and PR head again");
  assert.ok(calls.every((call) => call.startsWith("api repos/craigoley/remudero/")));
  assert.equal(calls.some((call) => /(^| )(-X|--method|-f|-F)( |$)|statuses|dispatches/.test(call)), false);
});

test("wording capture ignores other policy states, absent readers, dry runs and light passes", async (t) => {
  const h = harness(t);
  h.deps.readSecurityMergeObservation = async () => assert.fail("this surface must not read");
  for (const securityMergePolicy of [undefined, { state: "blocked" as const, reason: CODEQL_SUMMARY_WORDING_UNRECOGNIZED },
    { state: "unknown" as const, reason: "security-api-unavailable" }]) {
    await captureCodeqlSummaryWording(view({ securityMergePolicy }), [], h.deps.readSecurityMergeObservation, h.deps.ledgerPath, h.deps.runId);
  }
  await captureCodeqlSummaryWording(view(), [], undefined, h.deps.ledgerPath, h.deps.runId);
  await runSweep([view()], { ...h.deps, dryRun: true });
  await runSweep([view()], { ...h.deps, repairAdmissionSurface: "light" });
  assert.deepEqual(h.captures(), []);
});
