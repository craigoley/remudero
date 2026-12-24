import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { asyncProofSpawnerWith, judgeReviewAsync, postReviewPending, registerReviewerCheckout, setProofSandboxForTests,
  type PostReviewPendingOpts } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { abortInProcessReviewPastCeiling, currentReviewSignal, trackInFlightReview } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const prNumber = 16176;
const prUrl = `https://github.com/acme/remudero/pull/${prNumber}`;
const criteria = ["first", "second"].map(label => ({ claim: `${label} proof`, proof: `grep: ${label} in proof.txt` }));

function pendingFixture(t: TestContext): PostReviewPendingOpts {
  return {
    owner: "acme", repo: "remudero", sha: "a".repeat(40), taskId: `PR-${prNumber}`, runId: "review-fixture",
    ledgerPath: join(ownedFixtureDir(t, "review-pending").dir, "ledger.ndjson"),
    fetchLifecycle: () => ({ merged: false, closed: false }), fetchStatus: () => ({ statuses: [] }),
  };
}

test("an aborted review posts no pending status", async (t) => {
  for (const abortAt of ["entry", "guarded lifecycle read", "post completion"]) {
    const controller = new AbortController();
    const reason = new Error(abortAt);
    const fixture = pendingFixture(t);
    const posts: string[] = [];
    let reads = 0;
    if (abortAt === "entry") controller.abort(reason);
    await assert.rejects(postReviewPending({
      ...fixture, signal: controller.signal,
      fetchLifecycle: async () => {
        reads++;
        if (abortAt === "guarded lifecycle read" && reads === 2) controller.abort(reason);
        return { merged: false, closed: false };
      },
      post: ({ state }) => {
        posts.push(state);
        if (abortAt === "post completion") controller.abort(reason);
      },
    }), error => error === reason);
    assert.deepEqual(posts, abortAt === "post completion" ? ["pending"] : []);
    assert.equal(reads, abortAt === "entry" ? 0 : 2);
    assert.ok(!readLedgerLines(fixture.ledgerPath).some(row => row.step === "review.pending_posted"));
  }
});

function useLocalProofChildren(t: TestContext): void {
  setProofSandboxForTests({ mode: "unsandboxed", reason: "local fixture" });
  t.after(() => setProofSandboxForTests());
}

async function reviewFixture(t: TestContext, options: { lane?: true; abortAt?: "proofs" | "judge" | "reviewer-admission" } = {}) {
  const head = gitRepo({ scope: t });
  const state = ownedFixtureDir(t, "review-ledger").dir;
  const ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(join(head.dir, "proof.txt"), "first\nsecond\n");
  head.git("add", "proof.txt");
  head.git("commit", "-m", "add proof text");
  const sha = head.git("rev-parse", "HEAD");
  registerReviewerCheckout(head.dir);
  useLocalProofChildren(t);
  const host = {
    readHeadShaRest: () => sha, reviewerClockBoundMs: () => 60_000, GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  } as unknown as ReviewCommandHost;
  const reviewerStarts: string[] = [];
  const reclaim = () => assert.ok(abortInProcessReviewPastCeiling(prNumber, 0, Date.now()), "the sweep owns this review");
  const review = () => runReview(host, {
    owner: "acme", repo: "remudero", prUrl, task: { id: `PR-${prNumber}`, acceptance: criteria }, report: "fixture",
    ledgerPath, runId: "proof-fixture", headCheckoutDir: head.dir, repoMode: "shadow", shadow: true, calibrationCase: true,
    diffSource: { api: () => head.git("diff", "HEAD^", "HEAD"), local: () => assert.fail("local fallback") },
    log: (step, extra) => {
      if (step === "review.reviewer.error") t.diagnostic(String(extra?.error));
    }, say: () => {}, account: result => result,
    config: { root: state } as Config, settingsFile: "", runtimeImageSha: null, readReviewReuseFacts: () => undefined,
    reviewerMount: { model: "fixture", effort: "low", maxTurns: 2, contextBudget: 10_000 },
    onPhase: (phase) => { if (phase === options.abortAt) reclaim(); },
    reviewerSpawnWorker: async ({ cwd, signal }) => {
      if (options.abortAt === "reviewer-admission") reclaim();
      signal?.throwIfAborted();
      reviewerStarts.push(readFileSync(join(cwd, "proof.txt"), "utf8"));
      return { sessionId: "fixture", text: "CRITERION 1: PASS\nCRITERION 2: PASS", blocks: [], stderr: "", costUsd: 0,
        numTurns: 1, subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
        model: "fixture", effort: "low", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false } satisfies WorkerResult;
    },
  });
  const completion: { result?: Awaited<ReturnType<typeof runReview>> } = {};
  await withGhShim([], async () => {
    if (options.lane) {
      await trackInFlightReview(async () => { completion.result = await review(); }, { prNumber });
    } else {
      completion.result = await review();
    }
  }, { parent: state });
  assert.ok(completion.result, "the review returned its result");
  return { result: completion.result, reviewerStarts, rows: readLedgerLines(ledgerPath) };
}

test("an aborted review starts no further proofs", async (t) => {
  await t.test("the sweep reclaims the review during its proof phase", async (t) => {
    const { result, reviewerStarts, rows } = await reviewFixture(t, { lane: true, abortAt: "proofs" });
    assert.equal(result.reviewerOutcome, "not_judged_lane_aborted_proofs");
    assert.deepEqual(reviewerStarts, []);
    assert.deepEqual(rows.filter(row => row.step === "review.proof_execution"), []);
    assert.deepEqual(rows.filter(row => row.step === "review.proof_phase").map(row => [row.outcome, row.reason]),
      [["aborted", "lane signal aborted"]]);
  });

  await t.test("a reclaim between proof execution and semantic judgement stops the reviewer", async (t) => {
    const { result, reviewerStarts, rows } = await reviewFixture(t, { lane: true, abortAt: "judge" });
    assert.equal(result.reviewerOutcome, "not_judged_lane_aborted_reviewer");
    assert.deepEqual(reviewerStarts, []);
    assert.equal(rows.filter(row => row.step === "review.proof_execution").length, criteria.length);
  });

  await t.test("the reviewer spawner receives cancellation during admission", async (t) => {
    const { result, reviewerStarts } = await reviewFixture(t, { lane: true, abortAt: "reviewer-admission" });
    assert.equal(result.reviewerOutcome, "not_judged_lane_aborted_reviewer");
    assert.deepEqual(reviewerStarts, []);
  });

  await t.test("abort stops dispatch of queued proofs in the current fold", async (t) => {
    const dir = ownedFixtureDir(t, "review-queued-proof").dir;
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(join(dir, "proof.txt"), "first\nsecond\n");
    registerReviewerCheckout(dir);
    const starts: string[] = [];
    const controller = new AbortController();
    const reason = new Error("reclaimed at the first proof");
    await assert.rejects(judgeReviewAsync(criteria, {
      diff: "", report: "fixture", headCheckoutDir: dir, proofLedgerPath: ledgerPath, signal: controller.signal,
      asyncExecProof: async (proof) => {
        starts.push(proof.label);
        controller.abort(reason);
        return "pass";
      },
    }), error => error === reason);
    assert.equal(starts.length, 1);
    assert.deepEqual(readLedgerLines(ledgerPath).filter(row => row.step === "review.proof_phase").map(row => row.outcome), ["aborted"]);
  });

  // The spawner arms no timeout here, so a broken abort would leave the child running: the subtest bound and the
  // after hook end it, and the run reports red instead of hanging on a live child.
  await t.test("the spawner kills a running proof child", { timeout: 60_000 }, async (t) => {
    useLocalProofChildren(t);
    const dir = ownedFixtureDir(t, "review-proof").dir;
    const ledgerPath = join(dir, "ledger.ndjson");
    const pidPath = join(dir, "proof.pid");
    writeFileSync(join(dir, "proof.txt"), "first\nsecond\n");
    registerReviewerCheckout(dir);
    const controller = new AbortController();
    let pid: number | undefined;
    t.after(() => {
      controller.abort();
      if (pid === undefined || !(pid > 0)) return;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    });
    const spawn = asyncProofSpawnerWith(async () => ({ release() {} }));
    const spawnErrors: unknown[] = [];
    // The child publishes its pid by rename, so the file never exists half-written: an empty read would be pid 0,
    // and process.kill(0, 0) signals this process group and succeeds whatever happened to the child.
    const child = "const fs = require('node:fs'); fs.writeFileSync('proof.pid.tmp', String(process.pid)); " +
      "fs.renameSync('proof.pid.tmp', 'proof.pid'); setInterval(() => {}, 1000)";
    const judge = judgeReviewAsync(criteria.slice(0, 1), {
      diff: "", report: "fixture", headCheckoutDir: dir, proofLedgerPath: ledgerPath, signal: controller.signal,
      asyncExecProof: async (proof, cwd) => {
        assert.equal(proof.signal, controller.signal);
        // A 0 ms limit arms no timeout of the spawner's own, so the lane's abort is the only thing that can end the child.
        await spawn(process.execPath, ["-e", child], cwd, 0, undefined, proof.signal)
          .catch((error: unknown) => { spawnErrors.push(error); throw error; });
        return "pass";
      },
    });
    let settled = false;
    const rejected = assert.rejects(judge.finally(() => { settled = true; }), error => error === controller.signal.reason);
    while (!settled && !existsSync(pidPath)) await delay(10);
    assert.ok(existsSync(pidPath), "a real proof child started before the judge settled");
    const childPid = Number(readFileSync(pidPath, "utf8"));
    pid = childPid;
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0 && childPid !== process.pid, `the proof child's own pid: ${childPid}`);
    controller.abort();
    await rejected;
    assert.deepEqual(spawnErrors, [controller.signal.reason], "the spawner ended the child on the lane's abort");
    assert.throws(() => process.kill(childPid, 0), { code: "ESRCH" });
    assert.deepEqual(readLedgerLines(ledgerPath).filter(row => row.step === "review.proof_phase").map(row => row.outcome), ["aborted"]);
  });
});

test("W1-T16176 criterion 3: an unaborted review publishes pending and runs every proof and the reviewer", async (t) => {
  for (const lane of [false, true]) {
    const result = async () => {
      const pending = pendingFixture(t);
      await withGhShim([], async (shim) => {
        assert.equal((await postReviewPending({ ...pending, signal: currentReviewSignal() })).posted, true);
        assert.equal(shim.calls().filter(call => call.includes("-X POST") && call.includes("state=pending")).length, 1);
      }, { parent: dirname(pending.ledgerPath) });
      assert.equal(readLedgerLines(pending.ledgerPath).filter(row => row.step === "review.pending_posted").length, 1);
    };
    if (lane) await trackInFlightReview(result, { prNumber });
    else await result();
    const review = await reviewFixture(t, lane ? { lane: true } : {});
    assert.deepEqual(review.reviewerStarts, ["first\nsecond\n"]);
    assert.equal(review.result.reviewerOutcome, "success");
    assert.deepEqual(review.result.criteria.map(c => c.proof_exec), ["executed_pass", "executed_pass"]);
  }
});

test("W1-T18395 criterion 3: the proof runs and the proof phase of a review carry its run id and pull request", async (t) => {
  const { rows } = await reviewFixture(t);
  const proofs = rows.filter(row => row.step === "review.proof_execution" || row.step === "review.proof_phase");
  assert.ok(new Set(proofs.map(row => row.step)).size === 2, "the review wrote both kinds of row");
  assert.deepEqual([...new Set(proofs.map(row => JSON.stringify([row.run_id, row.pr_url])))], [JSON.stringify(["proof-fixture", prUrl])]);
});
