import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { buildSweepEffects, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import type { Config } from "#src/lib/config.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { appendLedger } from "#src/lib/ledger.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { drainInFlightReviews, installDetachedWorkHost, resetChildWork, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * W1-T18804 — core #23846, 2026-12-25: the fleet's review waited 20 minutes for memory. Another reviewer passed the head
 * at 00:01:07Z, and the pass was recorded at 00:09:58Z, after the fleet's review had started and stood down.
 */
const PR = "https://github.com/acme/scratch/pull/42";
const HEAD = "a".repeat(40);
const BODY = "The change works";
const DIGEST = reviewInputDigest(HEAD, BODY);

function view(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 42, prUrl: PR, taskId: "W1-T42", headSha: HEAD, headRefName: "run-W1-T42-1", reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, priorReviewAttemptsForInput: 0, autoMergeArmed: false, isPlanFiling: false, body: BODY,
    reviewInputDigest: DIGEST, mergeState: "clean", mergeable: true, lastActivityAt: new Date(Date.now() - 60_000).toISOString(),
    createdAt: new Date(Date.now() - 600_000).toISOString(), ...over,
  };
}

/** The real review launch over a work host whose child starts, and later ends, when the test says so; `inDaemon`: the host starts none. */
function fixture(t: TestContext, inDaemon = false) {
  resetChildWork();
  const config = { root: ownedFixtureDir(t, "t18804").dir } as Config;
  const ledgerPath = ledgerPathFor(config);
  const log = (step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, { run_id: "sweep", task_id: "SWEEP", step, ...extra });
  const unexpected = (): never => assert.fail("an unexpected host call");
  const host = {
    freshTreeGit: unexpected, realDeps: () => ({ reviewWorktree: { addWorktree: unexpected } }), buildFreshTreeReviewRunner: () => unexpected,
    buildReviewerCodeFreshnessGate: () => ({ call: unexpected, staleThisPass: () => undefined }), buildBaseReproductionProbe: () => unexpected,
    buildImportClosureRead: () => unexpected, buildRequiredFixReviewRunner: () => unexpected, readyDraftViaGh: () => unexpected,
    reviewPostedDescription: (posted: { summary: string }) => posted.summary,
  } as unknown as SweepCommandHost & Required<Pick<SweepCommandHost, "freshTreeGit">>;
  let asked = 0, reads = 0, running = 0;
  let start!: () => void, end!: () => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const settled = new Promise<void>((resolve) => { end = resolve; });
  const effects = buildSweepEffects(host, {
    owner: "acme", repo: "scratch", config, ledgerPath, runId: "sweep", plan: { tasks: [], byId: new Map() }, log,
    localRepoName: "not-scratch", contributorAdmissionImpl: async () => {}, instanceRegistryTextImpl: () => undefined,
    reviewerCodeFreshnessImpl: () => ({ status: "fresh", codeSha: "c".repeat(40), originMainSha: "c".repeat(40), advance: "none" }),
    reviewRunner: async () => { running++; await settled; return 0; }, armImpl: unexpected,
  });
  installDetachedWorkHost({
    hosts: new Set(["review"]), mode: () => "on",
    spawnReview: async () => { asked++; if (inDaemon) return undefined; await started; return { runId: "work-review-1", settled }; },
  });
  const merged: string[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep", log, postReview: effects.postReview, close: unexpected, dispatchFix: unexpected, escalate: unexpected,
    arm: (pr) => { merged.push(pr.headSha); return "direct-merged"; },
    readLiveStateAtAct: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), readMainTip: async () => "main",
    readActionsStatusSummary: async () => ({ components: [], incidents: [] }), readBranchProtectionStrict: async () => false,
    readReviewEvidenceRecord: async () => { reads++; return { commentId: 7, row: { pr_url: PR, head_sha: HEAD, review_input_digest: DIGEST,
      state: "success", capped: false, plan_only: false, decision_verdict: { state: "success", cannotEvaluate: false, criteria: [] } } } as never; },
  };
  t.after(async () => { start(); end(); await drainInFlightReviews({ boundMs: 5_000 }); installDetachedWorkHost(undefined); resetChildWork(); });
  const posted = () => readLedgerLines(ledgerPath).filter((row) => row.step === "review.posted");
  return { deps, merged, posted, asked: () => asked, reads: () => reads, running: () => running };
}
const settle = async (done: () => boolean): Promise<void> => { for (let i = 0; i < 400 && !done(); i++) await flush(); };

test("W1-T18804 criterion 1: a pass posted while the fleet's own review waits to start is recorded and merged by the next light pass", async (t) => {
  const f = fixture(t);
  await runSweepLightPass([view()], f.deps);
  await settle(() => f.asked() === 1);
  assert.deepEqual([f.asked(), f.posted().length], [1, 0], "positive control: the fleet chose a review and it has not started");
  await runSweepLightPass([view({ reviewState: "success" })], f.deps);
  assert.deepEqual(f.posted().map((row) => [row.state, row.review_source]), [["success", "github-comment"]]);
  assert.deepEqual(f.merged, [HEAD]);
  assert.equal(f.asked(), 1, "no second review was asked for");
});

test("invariant:daemon-review-keeps-its-head: a head whose review runs inside the daemon is left to that review", async (t) => {
  const f = fixture(t, true);
  await runSweepLightPass([view()], f.deps);
  await settle(() => f.running() === 1);
  assert.equal(f.running(), 1, "positive control: the review is running");
  await runSweepLightPass([view({ reviewState: "success" })], f.deps);
  assert.deepEqual([f.posted().length, f.reads(), f.merged.length], [0, 0, 0]);
});
