import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { reviewInputDigest, type CriterionVerdict } from "#src/lib/review.js";
import { buildRereadPrAtAct } from "#test/helpers/run-task-test.js";

const NOW = Date.now();
const HEAD = "13590".padEnd(40, "a");
const UNMET: CriterionVerdict = { claim: "criterion unmet", proof: "unit test: unmet", met: false,
  reason: "proof failed", proof_exec: "executed_fail" };
function pending(prNumber = 13590, over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    body: `Remudero-Task: W1-T${prNumber}`,
    headSha: HEAD, checksState: "pending", reviewState: "success", autoMergeArmed: false,
    checksPendingSince: new Date(NOW - 24 * 60_000).toISOString(),
    lastActivityAt: new Date(NOW - 24 * 60_000).toISOString(), priorStrikes: 0, unmetCriteria: [], ...over };
}

async function sweep(prs: OpenPrView[], reader: (path: string) => SweepDeps["rereadPrAtAct"], over: Partial<SweepDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t13590-`));
  const ledgerPath = join(dir, "ledger.ndjson");
  const rows: Record<string, unknown>[] = prs.filter(pr => pr.reviewState === "success").map(pr => ({
    ts: new Date(NOW).toISOString(), run_id: "REVIEW", task_id: pr.taskId, step: "review.posted",
    pr_url: pr.prUrl, head_sha: pr.headSha, capped: false, plan_only: false,
    state: "success", review_input_digest: reviewInputDigest(pr.headSha, pr.body ?? ""),
  }));
  writeFileSync(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const armed: number[] = [];
  try {
    const result = await runSweep(prs, {
      ledgerPath, runId: "W1-T13590", now: () => NOW,
      readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); },
      readLedgerUnion: () => ({ complete: false, lines: [] }),
      arm: pr => { armed.push(pr.prNumber); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      readLiveHeadSha: pr => pr.headSha, rereadPrAtAct: reader(ledgerPath), ...over,
    }, DEFAULT_SWEEP_POLICY);
    return { rows, armed, result, disposed: (number: number) => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === number) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T13590: flow-awaiting-ci-checks-pending-24m-60m-ceiling clears without a person", async () => {
  const snapshot = pending();
  assert.match(deriveDisposition(snapshot, DEFAULT_SWEEP_POLICY, NOW).reason, /checks pending 24m \(< 60m ceiling\)/);
  const paths: string[] = [];
  const run = await sweep([snapshot], ledgerPath => buildRereadPrAtAct("o", "r", ledgerPath, {
    views: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], readMainPlan: () => ({ tasks: [], byId: new Map() }) },
    fetchAsync: async args => {
      const path = args[1];
      paths.push(path);
      if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] };
      if (path.endsWith("/status")) return { statuses: [{ context: "remudero-review", state: "success" }] };
      if (path.endsWith("/pulls/13590")) return { number: 13590, html_url: snapshot.prUrl,
        state: "open", draft: false, title: "t", body: "Remudero-Task: W1-T13590",
        updated_at: new Date(NOW).toISOString(), created_at: new Date(NOW - 30 * 60_000).toISOString(),
        mergeable: true, mergeable_state: "clean", head: { ref: "run-W1-T13590-1796544782613", sha: HEAD }, base: { ref: "main" } };
      return path.includes("/files") ? [{ filename: "src/lib/sweep.ts" }] : {};
    },
  }));
  assert.equal(run.disposed(13590)?.pending_ci_reread, true);
  assert.equal(run.result.actions[0].disposition, "mergeable", run.result.actions[0].reason);
  assert.deepEqual(run.armed, [13590]);
  assert.notEqual(run.disposed(13590)?.blocker, "awaiting-ci");
  assert.doesNotMatch(run.result.actions[0].reason, /checks pending/);
  assert.ok(paths.some(path => path.includes(`/commits/${HEAD}/check-runs?`)));
  assert.equal(snapshot.checksState, "pending");
});

test("W1-T13590: flow-awaiting-ci-checks-pending-24m-60m-ceiling leaves other blockers held", async () => {
  const prs = [pending(201, { mergeState: "dirty" }), pending(202, { checksState: "red", ciFailures: [{ name: "ci-gate", conclusion: "failure", logTail: "test failed" }] }),
    pending(203, { reviewState: "failure", unmetCriteria: [UNMET] }), pending(204, { checksState: "green", reviewState: "pending" })];
  const asked: number[] = [];
  const run = await sweep([...prs, pending(205)], () => async pr => {
    asked.push(pr.prNumber);
    return { ...pr, checksState: "green", reviewState: "success", mergeState: "dirty" };
  });
  assert.deepEqual(asked, [205]);
  assert.equal(run.disposed(205)?.pending_ci_reread, true);
  assert.equal(run.disposed(205)?.blocker, "conflict");
  assert.deepEqual(run.armed, []);
  for (const pr of prs) {
    const before = deriveDisposition(pr, DEFAULT_SWEEP_POLICY, NOW);
    assert.equal(run.disposed(pr.prNumber)?.blocker, before.blocker);
    assert.equal(run.disposed(pr.prNumber)?.disposition, before.disposition);
  }
});

test("W1-T13590: unfinished, failed and newly conflicted live reads remain held", async () => {
  for (const fresh of [pending(), pending(13590, { rollupUnreadable: true }),
    pending(13590, { checksState: "red" }), pending(13590, { checksState: "green", mergeState: "dirty" }),
    pending(13590, { checksState: "green", reviewState: "failure", unmetCriteria: [UNMET] }),
    pending(13590, { checksState: "green", reviewInputDigest: "new-input", priorReviewAttemptsForInput: 0 })]) {
    const run = await sweep([pending()], () => async () => fresh);
    assert.deepEqual(run.armed, []);
    assert.notEqual(run.result.actions[0].disposition, "mergeable");
  }
});

test("W1-T13590: failed reads and absent PRs preserve the CI wait", async () => {
  for (const reader of [async () => undefined, async () => { throw new Error("GitHub unavailable"); }]) {
    const run = await sweep([pending()], () => reader);
    assert.equal(run.disposed(13590)?.blocker, "awaiting-ci");
    assert.equal(run.disposed(13590)?.disposition, "wait");
    assert.match(String(run.disposed(13590)?.rollup_reread_error), /no longer open|GitHub unavailable/);
    assert.deepEqual(run.armed, []);
  }
});

test("W1-T13590: preview and restart perform no pending CI reads", async () => {
  let reads = 0;
  const reader = () => async (pr: OpenPrView) => { reads++; return pr; };
  await sweep([pending()], reader, { dryRun: true });
  await sweep([pending()], reader, { continueReviewAdmissions: { restartDecided: () => true } as SweepDeps["continueReviewAdmissions"] });
  assert.equal(reads, 0);
});
