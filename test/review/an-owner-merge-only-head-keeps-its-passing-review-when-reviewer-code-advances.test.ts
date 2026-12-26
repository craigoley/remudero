import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewerCodeAdvanceFor } from "#src/cli/commands/sweep.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, readReviewStatusEntry, REVIEWER_CODE_ADVANCED, REVIEW_REQUEUED_STEP } from "#src/lib/review.js";
import { reviewerCodeJudge } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { spentRepairTurn } from "#test/helpers/spent-repair-turn.js";

const OWNER = "acme";
const REPO = "scratch";
const PR = 346;
const URL = `https://github.com/${OWNER}/${REPO}/pull/${PR}`;
const TASK = `PR-${PR}`;
const HEAD = "a".repeat(40);
const DIGEST = `v2:${"b".repeat(64)}`;
const OWNER_HEAD = "field-trials/daily-field-note";
const REVIEW_RUN = "original-review";
const SWEEP_RUN = "sweep-t16845";
const REVIEW_PATH = "src/lib/review.ts";

function fixture(t: TestContext, headRefName = OWNER_HEAD, state: "success" | "failure" = "success") {
  const repo = gitRepo({ scope: t, kind: "t16845-code", seedCommit: false });
  mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
  function commitReviewer(version: number): string {
    writeFileSync(join(repo.dir, REVIEW_PATH), `export const verdictVersion = ${version};\n`);
    repo.git("add", "--", REVIEW_PATH);
    repo.git("commit", "--quiet", "-m", `reviewer version ${version}`);
    return repo.git("rev-parse", "HEAD");
  }
  const codeSha = commitReviewer(1);
  let mainSha = commitReviewer(2);
  const judgeAtMain = () => reviewerCodeJudge(() => ({
    status: "fresh", codeSha: mainSha, originMainSha: mainSha, advance: "none",
  }), repo.dir);
  const now = Date.now();
  const ledgerPath = join(repo.dir, "ledger.ndjson");
  const verdict = judgeReview([{ claim: "The field note is published", proof: "grep: published in note.md" }], {
    diff: "diff --git a/note.md b/note.md\n+published\n", report: "The field note is published.", headCheckoutDir: repo.dir,
    execProof: () => state === "success" ? "pass" : "fail",
  });
  assert.equal(verdict.state, state);
  const pr: OpenPrView = {
    prNumber: PR, prUrl: URL, headRefName, headSha: HEAD, reviewInputDigest: DIGEST, reviewState: state,
    ...(headRefName.startsWith("run-unfiled-") ? { taskId: "unfiled" } : {}),
    checksState: "green", mergeState: "clean", mergeable: true, mergeableState: "clean", autoMergeArmed: false,
    unmetCriteria: state === "failure" ? verdict.criteria : [], priorStrikes: 0,
    lastActivityAt: new Date(now - 90 * 60_000).toISOString(),
  };
  const identity = { task_id: TASK, pr_url: URL, head_sha: HEAD, review_input_digest: DIGEST };
  const row = { ...identity, run_id: REVIEW_RUN, step: "review.posted", state, decision_verdict: verdict,
    reviewer_code_sha: codeSha, reviewer_outcome: state, capped: false, plan_only: false };
  appendLedger(ledgerPath, row);
  if (state === "failure") appendLedger(ledgerPath, spentRepairTurn(row, PR));
  const requeues = () => readLedgerLines(ledgerPath).filter((entry) => entry.step === REVIEW_REQUEUED_STEP);
  const reviews: Array<{ head: string; mode: string }> = [];
  const judgedShas: unknown[] = [];
  const advance = () => {
    const judge = judgeAtMain();
    return reviewerCodeAdvanceFor({ owner: OWNER, repo: REPO, ledgerPath, runId: SWEEP_RUN }, (sha) => {
      judgedShas.push(sha);
      return judge(sha);
    });
  };
  const run = async (view: OpenPrView = pr) => {
    await withLiveWritesAllowed(() => runSweep([view], {
      ledgerPath, runId: SWEEP_RUN, now: () => now, reviewerCodeAdvance: advance(),
      arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
      dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
      postReview: (reviewPr, mode = { kind: "full-review" }) => { reviews.push({ head: reviewPr.headSha, mode: mode.kind }); },
    }, DEFAULT_SWEEP_POLICY));
    const disposed = readLedgerLines(ledgerPath).findLast((entry) => entry.step === "sweep.disposed" &&
      entry.pr_number === PR && entry.head_sha === view.headSha);
    assert.ok(disposed, `no disposition for ${view.headSha}`);
    return disposed;
  };
  const recordRequeue = () => appendLedger(ledgerPath, {
    ...identity, run_id: SWEEP_RUN, step: REVIEW_REQUEUED_STEP, reason: REVIEWER_CODE_ADVANCED, pr_number: PR,
    review_key: `input:${JSON.stringify([TASK, URL, HEAD, DIGEST])}`, requeue_key: `${URL}|${HEAD}|${codeSha}`,
    judged_reviewer_code_sha: codeSha, reviewer_code_freshness: "stale", origin_main_sha: mainSha,
    changed_paths: [REVIEW_PATH], delivered_run_id: REVIEW_RUN, delivered_state: state,
  });
  return {
    pr, codeSha, run, requeues, reviews, judgedShas, recordRequeue,
    mainSha: () => mainSha,
    advanceMain: (version: number) => { mainSha = commitReviewer(version); },
    judgeRecordedCode: () => judgeAtMain()(codeSha),
    postRequeuePending: () => withLiveWritesAllowed(() => advance().postPending(pr)),
  };
}

function liveStatus(state: "success" | "failure" | "pending") {
  return {
    when: `commits/${HEAD}/status`,
    stdout: JSON.stringify({ sha: HEAD, statuses: [{ context: "remudero-review", state,
      description: `remudero-review: ${state} (owned by run ${SWEEP_RUN})`, creator: { login: "reviewer[bot]", type: "Bot" } }] }),
  };
}

function withReviewStatus(state: "success" | "failure", body: Parameters<typeof withGhShim>[1]) {
  return withGhShim([
    { when: "/statuses?", stdout: "[[]]" },
    liveStatus(state),
    { when: "statuses/", stdout: "{}" },
    { when: `pulls/${PR}`, stdout: JSON.stringify({ state: "open", merged: false, head: { sha: HEAD } }) },
  ], body, { kind: "t16845-gh" });
}

function statusPosts(calls: string[]): string[] {
  return calls.filter((call) => call.includes(`repos/${OWNER}/${REPO}/statuses/`));
}

function assertOwnerHold(row: Record<string, unknown>): void {
  assert.equal(row.disposition, "wait");
  assert.equal(row.blocker, "operator-hold");
  assert.match(String(row.reason), /owner-merge-only head/);
  assert.doesNotMatch(String(row.reason), /materially behind/);
}

test("W1-T16845 criterion 1: a passing owner-merge-only head keeps its review after a material reviewer-code advance", async (t) => {
  const f = fixture(t);
  const freshness = await f.judgeRecordedCode();
  assert.equal(freshness.status, "stale");
  assert.deepEqual(freshness.changedPaths, [REVIEW_PATH]);
  await withReviewStatus("success", async (gh) => {
    await f.run();
    assert.deepEqual({ requeues: f.requeues().map((row) => row.reason), posts: statusPosts(gh.calls()), reviews: f.reviews },
      { requeues: [], posts: [], reviews: [] });
    assert.deepEqual(f.judgedShas, []);
  });
});

test("W1-T16845 criterion 2: subsequent material advances leave the same head on operator hold", async (t) => {
  const f = fixture(t);
  await withReviewStatus("success", async (gh) => {
    for (const version of [2, 3, 4]) {
      if (version > 2) f.advanceMain(version);
      assert.equal((await f.judgeRecordedCode()).status, "stale");
      assertOwnerHold(await f.run());
      assert.equal(f.requeues().length, 0);
    }
    f.recordRequeue();
    assertOwnerHold(await f.run());
    assert.equal(f.requeues().length, 1);
    assert.deepEqual(statusPosts(gh.calls()), []);
    assert.deepEqual(f.reviews, []);
  });
});

test("W1-T16845 criterion 3: stale failures, existing pending reviews and new owner-only heads still get reviewed", async (t) => {
  for (const [branch, state] of [["run-unfiled-1790000000000", "failure"], ["daily-field-note", "failure"],
    [OWNER_HEAD, "failure"]] as const) {
    await t.test(`${branch} with ${state} requeues and posts pending`, async (subtest) => {
      const f = fixture(subtest, branch, state);
      await withReviewStatus(state, async (gh) => {
        assert.equal((await f.run()).disposition, "post-review");
        assert.equal(f.requeues().length, 1);
        const [row] = f.requeues();
        assert.equal(row?.reason, REVIEWER_CODE_ADVANCED);
        assert.equal(row?.head_sha, HEAD);
        assert.equal(row?.delivered_state, state);
        assert.equal(row?.judged_reviewer_code_sha, f.codeSha);
        assert.equal(row?.origin_main_sha, f.mainSha());
        const posts = statusPosts(gh.calls());
        assert.equal(posts.length, 1);
        assert.ok(posts[0]?.includes(`statuses/${HEAD}`) && posts[0].includes("state=pending") &&
          posts[0].includes("context=remudero-review"), JSON.stringify(posts));
        assert.deepEqual(f.reviews, [{ head: HEAD, mode: "full-review" }]);
      });
    });
  }

  await t.test("an existing pending requeue admits its review", async (subtest) => {
    const f = fixture(subtest);
    await withReviewStatus("success", async (gh) => {
      f.recordRequeue();
      const pending = await f.postRequeuePending();
      assert.equal(pending.posted, true, pending.reason);
      gh.addRoute(liveStatus("pending"));
      const live = await readReviewStatusEntry(OWNER, REPO, HEAD);
      assert.equal(live?.state, "pending");
      assert.equal((await f.run({ ...f.pr, reviewState: live.state })).disposition, "post-review");
      assert.equal(f.requeues().length, 1);
      assert.equal(statusPosts(gh.calls()).length, 1);
      assert.deepEqual(f.reviews, [{ head: HEAD, mode: "full-review" }]);
    });
  });

  await t.test("the same owner-merge-only branch gets a review at a new head", async (subtest) => {
    const f = fixture(subtest);
    const newHead = "c".repeat(40);
    await withReviewStatus("success", async (gh) => {
      const disposed = await f.run({ ...f.pr, headSha: newHead, reviewInputDigest: `v2:${"d".repeat(64)}`, reviewState: "none" });
      assert.equal(disposed.disposition, "post-review");
      assert.deepEqual(f.reviews, [{ head: newHead, mode: "full-review" }]);
      assert.deepEqual(f.requeues(), []);
      assert.deepEqual(statusPosts(gh.calls()), []);
    });
  });
});
