import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { refreshHeadAtEligibility, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { BeforeReviewRefresh, refreshHeadBeforeReview } from "#src/lib/arm-auto-merge.js";
import * as sweep from "#src/lib/sweep.js";
import { DEFAULT_SWEEP_POLICY, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { HOLD_OWNER as OWNER, HOLD_PR as PR, HOLD_PR_URL as PR_URL, HOLD_REPO as REPO, holdInstance } from "#test/helpers/review-head-hold-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Ask = NonNullable<SweepDeps["refreshHeadAtEligibility"]>;

const HEAD = "5e".repeat(20);
const MINUTE = 60_000;

/** One daemon process over one open green pull request, on a clock the test moves; timers stay real. */
function daemon(t: TestContext, ask: Ask) {
  const { ledgerPath } = holdInstance(t);
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  sweep.resetEligibilityRefreshes();
  t.after(() => sweep.resetEligibilityRefreshes());
  const rows: Row[] = [], reviewed: string[] = [], stoodDown: string[] = [];
  const pr = (): OpenPrView => ({ prNumber: PR, prUrl: PR_URL, taskId: "W1-T17750", headSha: HEAD, headRefName: "run-W1-T17750-1797892699195",
    reviewInputDigest: `v2:${HEAD}`, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    isPlanFiling: false, priorReviewAttemptsForInput: 0, mergeState: "clean", lastActivityAt: new Date(start - MINUTE).toISOString(),
    createdAt: new Date(start - 60 * MINUTE).toISOString() });
  return { rows, reviewed, stoodDown,
    async passAt(minutes: number) {
      t.mock.timers.setTime(start + minutes * MINUTE);
      const wait = sweep.eligibilityRefreshWait(pr());
      if (wait !== undefined) stoodDown.push(wait);
      await runSweepLightPass([pr()], { log: (step, extra) => { rows.push({ step, ...extra }); }, arm: () => "armed", close: () => {},
        dispatchFix: () => {}, escalate: () => {}, postReview: async (view) => { reviewed.push(view.headSha); }, ledgerPath, runId: "SWEEP-T17750",
        now: () => Date.now(), refreshHeadAtEligibility: ask }, DEFAULT_SWEEP_POLICY);
      for (let i = 0; i < 40; i++) await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
    } };
}
const named = (rows: Row[], step: string) => rows.filter((row) => row.step === step);

test("W1-T17750 criterion 1: a head is reviewed once its refresh ask has run five minutes, and not before", async (t) => {
  let released: AbortSignal | undefined;
  const d = daemon(t, (_pr, _lines, signal) => { released = signal; return new Promise(() => {}); });
  await d.passAt(0);
  await d.passAt(4);
  assert.deepEqual(d.reviewed, [], "the ask still holds the review at four minutes");
  assert.equal(released?.aborted, false);
  await d.passAt(5);
  assert.deepEqual(d.reviewed, [HEAD], "THE CLAIM: an ask that never settles gives the review up at five minutes");
  assert.equal(released?.aborted, true, "and is told so");
});

test("W1-T17750 criterion 2: a released ask cannot update the branch under the review", async (t) => {
  const { root, ledgerPath } = holdInstance(t);
  const host = { fixBranchClaimKey: () => "fix-T17750" } as unknown as ReviewCommandHost;
  const put = ["api", "--method", "PUT", `repos/${OWNER}/${REPO}/pulls/${PR}/update-branch`];
  // The rule reaches its update request through the third argument, as refreshHeadBeforeReview does.
  const updates: typeof refreshHeadBeforeReview = async (_ctx, _base, exec) => {
    await exec!(put);
    return { outcome: "refreshed", updated: true, files: [] };
  };
  const ask = (released: AbortSignal): Promise<BeforeReviewRefresh> => refreshHeadAtEligibility(host,
    { prUrl: PR_URL, prNumber: PR, headSha: HEAD, headRefName: "run-W1-T17750-1", taskId: "W1-T17750" },
    { owner: OWNER, repo: REPO, ledgerPath, runId: "SWEEP-T17750", configRoot: root, subjectRepoDir: REPO_ROOT, reviewLedger: [],
      findTask: async () => ({ outcome: "absent" }), refreshBeforeReview: updates, released });
  t.mock.method(console, "error", () => {});
  await withGhShim([{ when: "/update-branch", stdout: "{}" }], async (shim) => {
    assert.equal((await ask(new AbortController().signal)).outcome, "refreshed", "positive control: a held ask updates");
    assert.equal(shim.calls().length, 1);
    const gone = AbortSignal.abort(new Error("released after 300 s"));
    assert.deepEqual(await ask(gone), { outcome: "unread", why: "released after 300 s" });
    assert.equal(shim.calls().length, 1, "THE CLAIM: no second update request");
  });
});

test("W1-T17750 criterion 3: the wait says how long the ask has run, and the ledger says when it started and settled", async (t) => {
  let finish!: (ruling: BeforeReviewRefresh) => void;
  const d = daemon(t, () => new Promise((resolve) => { finish = resolve; }));
  await d.passAt(0);
  await d.passAt(2);
  assert.deepEqual(d.stoodDown, [`${sweep.ELIGIBILITY_REFRESH_RUNNING_REASON}, 120 s so far`]);
  assert.deepEqual(named(d.rows, "sweep.eligibility_refresh.started"), [{ step: "sweep.eligibility_refresh.started", pr_number: PR, head_sha: HEAD }]);
  assert.deepEqual(named(d.rows, "sweep.eligibility_refresh.settled"), [], "no settled row while it runs");
  finish({ outcome: "not-due", why: "main changed none of its own files" });
  await d.passAt(3);
  assert.deepEqual(named(d.rows, "sweep.eligibility_refresh.settled"), [{ step: "sweep.eligibility_refresh.settled", pr_number: PR, head_sha: HEAD,
    outcome: "not-due", reason: "main changed none of its own files", elapsed_ms: 3 * MINUTE, released: false }]);
  assert.deepEqual(d.reviewed, [HEAD]);
});

test("W1-T17750 criterion 4: an ask that fails gives the review up at once", async (t) => {
  const d = daemon(t, async () => { throw new Error("read ECONNRESET"); });
  await d.passAt(0);
  assert.deepEqual(d.reviewed, [HEAD]);
  const [settled] = named(d.rows, "sweep.eligibility_refresh.settled");
  assert.deepEqual([settled?.outcome, settled?.reason], ["unread", "read ECONNRESET"]);
});
