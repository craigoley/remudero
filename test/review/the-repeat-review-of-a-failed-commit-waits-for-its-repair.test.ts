/**
 * W1-T18830: the repeat review of a failed commit waits for its repair. The repair gets the first turn; while it is queued or
 * running the repeat waits, and in every other case the repeat runs. The judge is the production `reviewerCodeJudge` over a real
 * git history, the fix lane is the production sweep's own, and GitHub is a PATH-shim `gh`.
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
import { closeRepairTurn, REPEAT_REVIEW_HELD_STEP, REPEAT_REVIEW_HOLD_ENDED_STEP, repeatReviewHold } from "#src/lib/repeat-review-hold.js";
import { DEFAULT_SWEEP_POLICY, REVIEW_REQUEUED_STEP, runSweep, type Disposition, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PR = 18830;
const URL = `https://github.com/acme/scratch/pull/${PR}`;
const TASK = "W1-T90003";
const DIGEST = "v2:held-repeat";
const CRITERION = { claim: "the thing works", proof: "grep: the thing works in src/x.ts" };

/** Three commits that each change the reviewer: the failure was judged on `first`, and `main` is where main is now. */
function codeHistory(): { dir: string; first: string; second: string; main: string } {
  const repo = gitRepo({ kind: "held-repeat-code" });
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

let nextHead = 0;

function fixture(t: TestContext, dispatchFix?: () => Promise<void> | void) {
  // The fix lane's registry lives as long as the process, so each fixture has a commit of its own.
  const HEAD = (nextHead += 1).toString(16).padStart(40, "d");
  const gh = ghShim([
    { when: "/statuses?", stdout: "[[]]\n" },
    { when: `commits/${HEAD}/status`, stdout: `${JSON.stringify({ sha: HEAD, statuses: [{ context: "remudero-review",
      state: "failure", description: "remudero-review: FAIL" }] })}\n` },
    { when: "statuses/", stdout: "{}\n" },
    { when: `pulls/${PR}`, stdout: `${JSON.stringify({ state: "open", merged: false, head: { sha: HEAD } })}\n` },
  ], { kind: "held-repeat-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; });

  const ledgerPath = join(makeTempDir("held-repeat"), "ledger.ndjson");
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
    dispatchFix: () => { seen.push("fix"); return dispatchFix?.(); }, detachFixWait: true, postReview: () => { seen.push("review"); },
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
  const sweep = async (over: Partial<OpenPrView> = {}, passDeps: Partial<SweepDeps> = {}) => {
    seen.length = 0;
    await withLiveWritesAllowed(() => runSweep([{ ...failed, ...over }], { ...deps, ...passDeps }, DEFAULT_SWEEP_POLICY));
    return { did: [...seen], row: readLedgerLines(ledgerPath).findLast((line) => line.step === "sweep.disposed") };
  };
  const requeues = () => readLedgerLines(ledgerPath).filter((line) => line.step === REVIEW_REQUEUED_STEP).length;
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((line) => line.step === step);
  const append = (row: Record<string, unknown>) => appendLedger(ledgerPath, { run_id: "sweep-before", task_id: TASK, pr_number: PR, ...row } as never);
  return { HEAD, append, rows, deliver, requeue, sweep, requeues, posts: () => gh.calls().filter((call) => call.includes(`statuses/${HEAD}`)) };
}

/** A repair that stays open until the test ends it. */
function openRepair() {
  let end!: () => void;
  const ended = new Promise<void>((resolve) => { end = resolve; });
  return { dispatch: () => ended, end: async () => { end(); await new Promise((resolve) => setImmediate(resolve)); } };
}

test("W1-T18830 criterion 1: the repeat waits while the repair runs and falls away with its new commit", async (t) => {
  const repair = openRepair();
  const f = fixture(t, repair.dispatch);
  f.deliver("review-1", HISTORY.first);
  const first = await f.sweep();
  assert.deepEqual([first.did, first.row?.disposition, f.requeues()], [["fix"], "blocked-fixable", 0], JSON.stringify(first.row));
  for (const pass of [2, 3]) {
    const during = await f.sweep();
    assert.deepEqual([during.did, f.requeues()], [[], 0], `pass ${pass}: ${JSON.stringify(during.row)}`);
  }
  assert.equal(f.posts().length, 0, "the failure stays showing");
  await repair.end();
  const newHead = "e".repeat(40);
  await f.sweep({ headSha: newHead, reviewState: "none", unmetCriteria: [] });
  assert.equal(f.rows(REPEAT_REVIEW_HELD_STEP).length, 1, "one row however many passes waited");
  const ended = f.rows(REPEAT_REVIEW_HOLD_ENDED_STEP);
  assert.deepEqual(ended.map((row) => [row.outcome, row.head_sha, row.new_head_sha, row.delivered_run_id]),
    [["new-commit", f.HEAD, newHead, "review-1"]]);
  assert.equal(typeof ended[0]?.held_ms, "number");
});

test("W1-T18830 criterion 2: a repair that ends without a new commit lets the repeat run once", async (t) => {
  const repair = openRepair();
  const f = fixture(t, repair.dispatch);
  f.deliver("review-1", HISTORY.first);
  assert.deepEqual((await f.sweep()).did, ["fix"]);
  await repair.end();
  const after = await f.sweep();
  assert.deepEqual([after.did, f.requeues()], [["review"], 1], JSON.stringify(after.row));
  assert.deepEqual(f.rows(REPEAT_REVIEW_HOLD_ENDED_STEP).map((row) => row.outcome), ["run"]);
});

test("W1-T18830 criterion 2: a repair that is refused or died lets the repeat run", async (t) => {
  const lanes: Array<[string, Partial<SweepDeps>, Partial<OpenPrView>]> = [
    ["no room", { claimFixAdmission: () => ({ admitted: false, reason: "no room" }) }, {}],
    ["paused", { workerAdmissionHold: (kind) => kind === "review" ? undefined : "the lane is paused" }, {}],
    ["out of rounds", {}, { priorStrikes: DEFAULT_SWEEP_POLICY.strikeCap }],
  ];
  for (const [name, lane, view] of lanes) {
    const refused = fixture(t);
    refused.deliver("review-1", HISTORY.first);
    // The commit's last round is refused, and the next pass finds the rounds used up.
    const first = name === "out of rounds" ? lanes[0]! : [name, lane, view] as const;
    const passes = [await refused.sweep(first[2], first[1]), await refused.sweep(view, lane)];
    assert.deepEqual(passes.flatMap((pass) => pass.did), ["review"], `${name}: ${JSON.stringify(passes.map((pass) => pass.row))}`);
  }

  const died = fixture(t, () => Promise.reject(new Error("the worker died")));
  died.deliver("review-1", HISTORY.first);
  assert.deepEqual((await died.sweep()).did, ["fix"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual((await died.sweep()).did, ["review"]);
});

test("W1-T18830 criterion 2: a pass that may not start repairs does not hold the repeat", async (t) => {
  const f = fixture(t);
  f.deliver("review-1", HISTORY.first);
  const swept = await f.sweep({}, { actionable: (d: Disposition) => d === "post-review" });
  assert.deepEqual([swept.did, f.rows(REPEAT_REVIEW_HELD_STEP).length], [["review"], 0], JSON.stringify(swept.row));
});

test("W1-T18830 criterion 1: while one pass offers the commit to the repair lane, another pass holds the repeat too", () => {
  const delivered = { step: "review.posted", run_id: "review-1", head_sha: "c".repeat(40) };
  const subject = { fixKey: "W1-T90003@c", fixTaskId: "W1-T90003", prNumber: PR, headSha: "c".repeat(40), delivered };
  const [mine, theirs] = [new Set<string>(), new Set<string>()];
  assert.equal(repeatReviewHold(subject, { live: () => undefined, admits: true }, [delivered], mine)?.cause, "repair-turn");
  assert.equal(repeatReviewHold(subject, { live: () => undefined, admits: false }, [delivered], theirs)?.cause, "repair-turn");
  closeRepairTurn(subject.fixKey, theirs);
  assert.equal(repeatReviewHold(subject, { live: () => undefined, admits: false }, [delivered], theirs)?.cause, "repair-turn", "only its own pass ends a turn");
  closeRepairTurn(subject.fixKey, mine);
  assert.equal(repeatReviewHold(subject, { live: () => undefined, admits: false }, [delivered], theirs), undefined);
});

test("W1-T18830 criterion 3: after a restart a dead repair does not hold the repeat", async (t) => {
  const held = fixture(t);
  held.deliver("review-1", HISTORY.first);
  held.append({ step: REPEAT_REVIEW_HELD_STEP, head_sha: held.HEAD, delivered_run_id: "review-1", cause: "repair-live" });
  assert.deepEqual((await held.sweep()).did, ["review"], "the hold of the earlier process ended with it");

  const dispatched = fixture(t);
  dispatched.deliver("review-1", HISTORY.first);
  dispatched.append({ step: "fix.dispatch", head_sha: dispatched.HEAD });
  assert.deepEqual((await dispatched.sweep()).did, ["review"], "a repair the earlier process started is not waited for");
});

test("W1-T18830 criterion 4: invariant:unjudged-failure-is-not-held - a failure that says nothing about the commit is judged again at once", async (t) => {
  for (const over of [{ review_reused: true }, { reviewer_outcome: "spawn_error" }, { reviewer_outcome: "signal_terminated" }]) {
    const f = fixture(t);
    f.deliver("review-1", HISTORY.first, over);
    const swept = await f.sweep();
    assert.deepEqual([swept.did, f.rows(REPEAT_REVIEW_HELD_STEP).length], [["review"], 0], `${JSON.stringify(over)}: ${JSON.stringify(swept.row)}`);
  }
});
