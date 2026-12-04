import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GhPaceWouldBlockError } from "#src/lib/github-transport.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { judgeReview, type ReviewVerdict } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  DEFAULT_SWEEP_POLICY, inFlightFullReviewCount, installReviewLaneTransition, REVIEW_STATUS_RESTORED_STEP,
  runSweep, withFullSweepRepairAdmission, type BuildSweepEffectsDeps, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";

const NOW = Date.now();
const REVIEWER_CODE = "c".repeat(40);
const PRIOR_HEAD = "b".repeat(40);
const POLICY = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 2, reviewLaneMax: 2 };
const PASS: ReviewVerdict = judgeReview([{ claim: "the change ships", proof: "grep: ships in src/x.ts" }], {
  diff: "diff --git a/src/x.ts b/src/x.ts\n+ships\n",
  report: "the change ships",
  headCheckoutDir: "/head",
  execProof: () => "pass",
});

function candidate(prNumber: number, minutesAgo = 10): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/acme/fixture/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: prNumber.toString(16).padStart(40, "a"), reviewInputDigest: `v2:${prNumber}`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    isPlanFiling: false, lastActivityAt: new Date(NOW - 60_000).toISOString(),
    createdAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  };
}

function reuseCandidate(prNumber: number, mode: "reuse" | "discriminate-only"): OpenPrView {
  return {
    ...candidate(prNumber, 20),
    reviewOrphanedByPush: true,
    reviewedHeadSha: PRIOR_HEAD,
    reviewedOwnDiffDigest: "own", currentOwnDiffDigest: "own",
    reviewedContractDigest: "contract", currentContractDigest: "contract",
    reviewedMergeBaseSha: "base", currentMergeBaseSha: mode === "reuse" ? "base" : "new-base",
  };
}

function restoreCandidate(prNumber: number): OpenPrView {
  return {
    ...candidate(prNumber, 20), reviewState: "pending", reviewPendingOwnerDead: true,
    reviewPendingSince: new Date(NOW - 120_000).toISOString(),
  };
}

function signal<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function blocked() {
  const entered = signal<number>();
  const released = signal<void>();
  return {
    entered: entered.promise,
    release: () => released.resolve(),
    async wait(pr: number): Promise<number> {
      entered.resolve(pr);
      await released.promise;
      return 0;
    },
  };
}

async function started(entered: Promise<number>, pass: Promise<unknown>): Promise<number> {
  return Promise.race([entered, pass.then(() => assert.fail("pass settled before the expected review began"))]);
}

function fixture(t: TestContext, reviewRunner: NonNullable<BuildSweepEffectsDeps["reviewRunner"]>,
  beforeFreshness?: () => Promise<unknown>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15184-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const runId = "sweep-t15184";
  const logs: Array<{ step: string; fields?: Record<string, unknown> }> = [];
  const log: SweepDeps["log"] = (step, fields) => { logs.push({ step, fields }); };
  const effects = buildSweepEffects({
    owner: "acme", repo: "fixture", localRepoName: "fixture", config: { root } as BuildSweepEffectsDeps["config"],
    ledgerPath, runId, plan: { tasks: [], byId: new Map() }, log, reviewRunner,
    reviewerCodeFreshnessImpl: async () => {
      await beforeFreshness?.();
      return { status: "fresh", codeSha: REVIEWER_CODE, originMainSha: REVIEWER_CODE, advance: "none" };
    },
  });
  const deps = withFullSweepRepairAdmission({
    ledgerPath, runId, now: () => NOW, log, postReview: effects.postReview,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    reviewMemoryHigh: {
      read: () => ({ kind: "bounded", cgroupDir: "/sys/fs/cgroup", currentMib: 10_000, workingSetMib: 10_000, highMib: 12_000 }),
      estimateMib: () => 1_500,
      residents: () => assert.fail("these reviews have no child pid"),
    },
  });
  return {
    deps, logs,
    rows: () => readLedgerLines(ledgerPath),
    deliver: (pr: OpenPrView, headSha: string, outcome: string) => appendLedger(ledgerPath, {
      run_id: "prior-review", task_id: pr.taskId!, step: "review.posted", pr_url: pr.prUrl,
      ts: new Date(NOW - 180_000).toISOString(), head_sha: headSha, review_input_digest: pr.reviewInputDigest,
      state: PASS.state, decision_verdict: PASS, reviewer_code_sha: REVIEWER_CODE, reviewer_outcome: outcome,
    }),
    run: (...prs: OpenPrView[]) => runSweep(prs, deps, POLICY),
  };
}

test("W1-T15184 criterion 1: a reuse fallback is charged for its full runner's lifetime", async (t) => {
  const gate = blocked();
  const attempts: Array<string | undefined> = [];
  const runnerEntryCharges: number[] = [];
  const f = fixture(t, async (pr, _isPlanFiling, attempt, onPhase) => {
    attempts.push(attempt);
    runnerEntryCharges.push(inFlightFullReviewCount());
    if (attempts.length === 1) throw new GhPaceWouldBlockError(1);
    onPhase?.("posted");
    return gate.wait(pr);
  });
  f.deps.reviewMemoryHigh!.read = () => assert.fail("fallback is part of the admitted reuse attempt");
  const pr = reuseCandidate(21101, "reuse");
  const pass = f.run(pr);
  try {
    assert.equal(await started(gate.entered, pass), pr.prNumber);
    assert.ok(f.logs.some(({ step }) => step === "sweep.review_reuse_unreadable"));
    assert.ok(attempts[0]);
    assert.deepEqual(attempts, [attempts[0], attempts[0]], "a pre-run pacing gap retries the same attempt");
    assert.deepEqual(runnerEntryCharges, [1, 1], "reuse is charged before entering either fallback call");
    assert.equal(inFlightFullReviewCount(), 1, "posting does not release the charge while the runner is blocked");
  } finally {
    gate.release();
    await pass;
  }
  assert.equal(inFlightFullReviewCount(), 0);
});

test("W1-T15184 criterion 2: semantic restore refusal and discriminate-only fallback are charged until settlement", async (t) => {
  for (const mode of ["restore", "discriminate-only"] as const) {
    const gate = blocked();
    const f = fixture(t, (pr) => gate.wait(pr));
    const pr = mode === "restore" ? restoreCandidate(21102) : reuseCandidate(21103, mode);
    f.deliver(pr, mode === "restore" ? pr.headSha : PRIOR_HEAD, "not_attempted_deterministic_mode");
    const pass = f.run(pr);
    try {
      assert.equal(await started(gate.entered, pass), pr.prNumber);
      const withheld = f.logs.find(({ step }) => step === "sweep.review_restore_withheld");
      const fallback = f.logs.find(({ step }) => step === "sweep.review_reuse_discrimination_fallback");
      const reason = "semantic-review-not-run: not_attempted_deterministic_mode";
      if (mode === "restore") assert.equal(withheld?.fields?.reason, reason);
      else {
        assert.equal(fallback?.fields?.requested_review_mode, mode);
        assert.equal(fallback?.fields?.fallback_reason, reason);
      }
      assert.equal(inFlightFullReviewCount(), 1, `${mode} is charged during fallback`);
    } finally {
      gate.release();
      await pass;
    }
    assert.equal(inFlightFullReviewCount(), 0);
  }
});

test("W1-T15184 criterion 3: the same pass holds a full review behind a running reuse fallback", async (t) => {
  const first = candidate(21104, 30);
  const reuse = reuseCandidate(21105, "reuse");
  const tail = candidate(21106);
  const predecessor = blocked();
  const fallback = blocked();
  const fullStarts: number[] = [];
  const memoryChecked = signal<void>();
  const f = fixture(t, async (pr) => {
    if (pr === reuse.prNumber) return fallback.wait(pr);
    fullStarts.push(pr);
    return pr === first.prNumber ? predecessor.wait(pr) : 0;
  });
  f.deliver(reuse, PRIOR_HEAD, "not_attempted_deterministic_mode");
  const read = f.deps.reviewMemoryHigh!.read;
  let readings = 0;
  f.deps.reviewMemoryHigh!.read = () => {
    if (++readings === 2) memoryChecked.resolve();
    return read();
  };
  const pass = f.run(first, reuse, tail);
  try {
    assert.equal(await started(predecessor.entered, pass), first.prNumber);
    assert.equal(await started(fallback.entered, pass), reuse.prNumber);
    // The predecessor frees the second worker only after reuse is inside its fallback.
    predecessor.release();
    await Promise.race([memoryChecked.promise, pass.then(() => assert.fail("the tail never reached memory.high admission"))]);
  } finally {
    predecessor.release();
    fallback.release();
    await pass;
  }
  assert.deepEqual(fullStarts, [first.prNumber]);
  const held = f.rows().find((row) => row.step === "sweep.disposed" && row.pr_number === tail.prNumber);
  assert.equal(held?.acted, false);
  assert.match(String(held?.stand_down_reason), /1 admitted review\(s\) still running charged 1500 MiB.*13000 MiB > memory\.high 12000 MiB/);
  await f.run(tail);
  assert.deepEqual(fullStarts, [first.prNumber, tail.prNumber], "the full review fits once the fallback has settled");
});

test("W1-T15184 criterion 4: successful reuse and restore stay uncharged while another review is admitted", async (t) => {
  for (const mode of ["reuse", "restore"] as const) {
    const replay = mode === "reuse" ? reuseCandidate(21107, mode) : restoreCandidate(21108);
    const idleControl = candidate(21109);
    const besideReplay = candidate(21110);
    const afterPosting = candidate(21111);
    const freshness = blocked();
    const posted = blocked();
    const fullStarts: number[] = [];
    const chargesAtAdmission: number[] = [];
    const f = fixture(t, async (pr) => { fullStarts.push(pr); return 0; }, () => freshness.wait(replay.prNumber));
    const memoryHigh = f.deps.reviewMemoryHigh!;
    const read = memoryHigh.read;
    memoryHigh.read = () => {
      chargesAtAdmission.push(inFlightFullReviewCount());
      return read();
    };
    const postReview = f.deps.postReview!;
    f.deps.postReview = async (pr, dispatchMode, attempt, onPhase) => {
      const result = await postReview(pr, dispatchMode, attempt, onPhase);
      if (pr.prNumber === replay.prNumber) await posted.wait(pr.prNumber);
      return result;
    };
    const chargeFor = async (pr: OpenPrView): Promise<number[]> => {
      const firstRead = chargesAtAdmission.length;
      await f.run(pr);
      return chargesAtAdmission.slice(firstRead);
    };
    const idleCharge = await chargeFor(idleControl);
    assert.deepEqual(idleCharge, [0], "the idle control reaches memory admission with zero running charge");
    assert.deepEqual(fullStarts, [idleControl.prNumber], "one full review fits with an idle registry");
    f.deliver(replay, mode === "reuse" ? PRIOR_HEAD : replay.headSha, "success");
    await withGhShim([
      { when: "/statuses?", stdout: "[[]]" },
      { when: "/commits/", stdout: '{"statuses":[]}' },
      { when: `pulls/${replay.prNumber}`, stdout: '{"state":"open","merged":false}' },
    ], async (shim) => withLiveWritesAllowed(async () => {
      const counts: number[] = [];
      const uninstall = installReviewLaneTransition((apply) => { apply(); counts.push(inFlightFullReviewCount()); });
      const pass = f.run(replay);
      try {
        assert.equal(await started(freshness.entered, pass), replay.prNumber);
        assert.deepEqual(counts, [0], `${mode} starts without a full-review charge`);
        assert.deepEqual(await chargeFor(besideReplay), idleCharge, `admission while ${mode} checks freshness matches idle`);
        assert.deepEqual(fullStarts, [idleControl.prNumber, besideReplay.prNumber]);
        freshness.release();
        assert.equal(await started(posted.entered, pass), replay.prNumber);
        assert.equal(inFlightFullReviewCount(), 0, `${mode} stays uncharged after posting, before settlement`);
        assert.deepEqual(await chargeFor(afterPosting), idleCharge, `admission after ${mode} posts matches idle`);
      } finally {
        freshness.release();
        posted.release();
        try {
          await pass;
        } finally {
          uninstall();
        }
      }
      assert.deepEqual(fullStarts, [idleControl.prNumber, besideReplay.prNumber, afterPosting.prNumber],
        `${mode} never invokes the fallback runner and admits both neighboring full reviews`);
      assert.ok(shim.calls().some((call) => call.includes("context=remudero-review") && call.includes("state=success")));
      assert.ok(f.rows().some((row) => mode === "restore" ? row.step === REVIEW_STATUS_RESTORED_STEP
        : row.step === "review.posted" && row.effective_review_mode === "verdict-reuse"));
      assert.equal(inFlightFullReviewCount(), 0);
    }));
  }
});
