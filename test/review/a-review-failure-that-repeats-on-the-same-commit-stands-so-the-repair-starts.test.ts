/**
 * W1-T18786: a failed review is judged again once when the reviewer code moves on. When that second review of the same commit and
 * input fails too, the failure stands and the fix lane takes the pull request. The judge is the production
 * `reviewerCodeJudge` over a real git history and GitHub is a PATH-shim `gh`.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewerCodeAdvanceFor } from "#src/cli/commands/sweep.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, REVIEWER_CODE_ADVANCED, type ReviewVerdict } from "#src/lib/review.js";
import { reviewerCodeJudge } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

const PR = 17902;
const URL = `https://github.com/acme/scratch/pull/${PR}`;
const TASK = "W1-T90002";
const HEAD = "d".repeat(40);
const DIGEST = "v2:repeated-failure";
const CRITERION = { claim: "the thing works", proof: "grep: the thing works in src/x.ts" };

/** Three commits that each change the reviewer: `first` judged first, `second` judged again, `main` is where main is now. */
function codeHistory(): { dir: string; first: string; second: string; main: string } {
  const repo = gitRepo({ kind: "repeated-failure-code" });
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  const [first, second, main] = [1, 2, 3].map((version) => {
    writeFileSync(join(repo.dir, "src/lib/review.ts"), `export const v = ${version};\n`);
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", `reviewer ${version}`);
    return repo.git("rev-parse", "HEAD");
  }) as [string, string, string];
  return { dir: repo.dir, first, second, main };
}
const HISTORY = codeHistory();

function verdict(state: "success" | "failure"): ReviewVerdict {
  const judged = judgeReview([CRITERION], { diff: "diff --git a/src/x.ts b/src/x.ts\n+the thing works\n", report: "the thing works.",
    headCheckoutDir: "/head", execProof: () => "pass" });
  return { ...judged, state };
}

function fixture(t: TestContext) {
  const gh = ghShim([
    { when: "/statuses?", stdout: "[[]]\n" },
    { when: `commits/${HEAD}/status`, stdout: `${JSON.stringify({ sha: HEAD, statuses: [{ context: "remudero-review",
      state: "failure", description: "remudero-review: FAIL" }] })}\n` },
    { when: "statuses/", stdout: "{}\n" },
    { when: `pulls/${PR}`, stdout: `${JSON.stringify({ state: "open", merged: false, head: { sha: HEAD } })}\n` },
  ], { kind: "repeated-failure-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });

  const ledgerPath = join(makeTempDir("repeated-failure"), "ledger.ndjson");
  const now = Date.now();
  const failed: OpenPrView = {
    prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: "failure",
    checksState: "green", unmetCriteria: verdict("failure").criteria, priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(now - 90 * 60_000).toISOString(),
  };
  const seen: string[] = [];
  const judge = reviewerCodeJudge(() => ({ status: "fresh", codeSha: HISTORY.main, originMainSha: HISTORY.main, advance: "none" }), HISTORY.dir);
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-repeat", now: () => now,
    reviewerCodeAdvance: reviewerCodeAdvanceFor({ owner: "acme", repo: "scratch", ledgerPath, runId: "sweep-repeat" }, judge),
    arm: () => { seen.push("arm"); }, close: () => assert.fail("unexpected close"), escalate: () => assert.fail("unexpected escalation"),
    dispatchFix: () => { seen.push("fix"); }, postReview: () => { seen.push("review"); },
  };
  const deliver = (run: string, code: string | undefined, over: Record<string, unknown> = {}) => {
    const state = over.state === "success" ? "success" : "failure";
    appendLedger(ledgerPath, { run_id: run, task_id: TASK, step: "review.posted", state, pr_url: URL, head_sha: HEAD,
      review_input_digest: DIGEST, decision_verdict: verdict(state), reviewer_outcome: "success",
      ...(code === undefined ? {} : { reviewer_code_sha: code }), ...over });
  };
  const requeue = (run: string, code: string, state = "failure") => appendLedger(ledgerPath, {
    run_id: "sweep-before", task_id: TASK, step: REVIEW_REQUEUED_STEP, reason: REVIEWER_CODE_ADVANCED, pr_number: PR, pr_url: URL,
    head_sha: HEAD, review_input_digest: DIGEST, review_key: `input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}`,
    requeue_key: `${URL}|${HEAD}|${code}`, judged_reviewer_code_sha: code, delivered_run_id: run, delivered_state: state });
  const sweep = async (over: Partial<OpenPrView> = {}) => {
    seen.length = 0;
    await withLiveWritesAllowed(() => runSweep([{ ...failed, ...over }], deps, DEFAULT_SWEEP_POLICY));
    return { did: [...seen], row: readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed") };
  };
  const requeues = () => readLedgerLines(ledgerPath).filter((line) => line.step === REVIEW_REQUEUED_STEP).length;
  // W1-T18830: the repair gets the first turn, so these cases start with that turn spent.
  const repairHadItsTurn = (run: string) => appendLedger(ledgerPath, spentRepairTurn({ run_id: run, task_id: TASK, head_sha: HEAD }, PR));
  return { deliver, repairHadItsTurn, requeue, sweep, requeues, posts: () => gh.calls().filter((call) => call.includes(`statuses/${HEAD}`)) };
}

test("W1-T18786 criterion 1: a failure the re-review repeats stands and the fix starts", async (t) => {
  const f = fixture(t);
  f.deliver("review-1", HISTORY.first);
  f.repairHadItsTurn("review-1");
  const once = await f.sweep();
  assert.deepEqual([once.did, f.requeues()], [["review"], 1], `the first failure is judged again: ${JSON.stringify(once.row)}`);
  f.deliver("review-2", HISTORY.second);
  const posts = f.posts().length;
  const again = await f.sweep();
  assert.equal(again.row?.disposition, "blocked-fixable", JSON.stringify(again.row));
  assert.deepEqual(again.did, ["fix"]);
  assert.deepEqual([f.requeues(), f.posts().length], [1, posts], "no second requeue and no pending over the failure");
});

test("W1-T18786 criterion 3: a requeue already recorded for the repeated failure is used only if its pending was posted", async (t) => {
  const f = fixture(t);
  f.deliver("review-1", HISTORY.first);
  f.requeue("review-1", HISTORY.first);
  f.deliver("review-2", HISTORY.second);
  f.requeue("review-2", HISTORY.second);
  const pending = await f.sweep({ reviewState: "pending", unmetCriteria: [] });
  assert.deepEqual(pending.did, ["review"], `the announced review still runs: ${JSON.stringify(pending.row)}`);
  const failed = await f.sweep();
  assert.deepEqual(failed.did, ["fix"], JSON.stringify(failed.row));
});

test("W1-T18786 criterion 4: a failure that says nothing about the commit does not count as a repeat", async (t) => {
  const cases: Array<[string, string | undefined, Record<string, unknown>]> = [
    ["reused", HISTORY.second, { review_reused: true }],
    ["reviewer never started", HISTORY.second, { reviewer_outcome: "spawn_error" }],
    ["reviewer killed", HISTORY.second, { reviewer_outcome: "signal_terminated" }],
    ["no reviewer code named", undefined, {}],
  ];
  for (const [name, code, over] of cases) {
    const f = fixture(t);
    f.deliver("review-1", HISTORY.first);
    f.requeue("review-1", HISTORY.first);
    f.deliver("review-2", code, over);
    const swept = await f.sweep();
    assert.deepEqual([swept.did, f.requeues()], [["review"], 2], `${name}: ${JSON.stringify(swept.row)}`);
  }
});

test("W1-T18786 criterion 5: a failure after a withdrawn pass or on another input is still judged again once", async (t) => {
  const afterPass = fixture(t);
  afterPass.deliver("review-1", HISTORY.first, { state: "success" });
  afterPass.requeue("review-1", HISTORY.first, "success");
  afterPass.deliver("review-2", HISTORY.second);
  afterPass.repairHadItsTurn("review-2");
  assert.deepEqual([(await afterPass.sweep()).did, afterPass.requeues()], [["review"], 2]);

  const otherInput = fixture(t);
  otherInput.deliver("review-1", HISTORY.first, { review_input_digest: "v2:older-input" });
  otherInput.deliver("review-2", HISTORY.second);
  otherInput.repairHadItsTurn("review-2");
  assert.deepEqual([(await otherInput.sweep()).did, otherInput.requeues()], [["review"], 1]);
});

test("W1-T18786 criterion 2: a pass that follows a failure stands as before", async (t) => {
  const f = fixture(t);
  f.deliver("review-1", HISTORY.first);
  f.requeue("review-1", HISTORY.first);
  f.deliver("review-2", HISTORY.second, { state: "success", capped: false, plan_only: false });
  const swept = await f.sweep({ reviewState: "success", unmetCriteria: [] });
  assert.equal(swept.row?.disposition, "mergeable", JSON.stringify(swept.row));
  assert.deepEqual([swept.did, f.requeues()], [["arm"], 1]);
});
