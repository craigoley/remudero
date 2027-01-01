/**
 * W1-T12275 — A LATCHED RESTART ADMITS A REVIEW DURING THE PRE-EXIT PASS.
 *
 * W1-T12160 lets the restart latch admit a review again after the drain deadline, but not once the drain of the exit has
 * begun: the exit could cut that review between its post and its `review.posted` row, and the next boot would post a
 * second verdict. W1-T12251 settles such a review from the outbox entry it writes before its post, so the latch now
 * admits a review that writes one. A kept verdict is re-posted without an entry, so it stays held.
 *
 * Each fixture runs one build lane and one full pass through a latch with a fake clock. The latch is at 1 minute and the
 * drain's limit is 10 minutes, so the deadline is at 11. The exit begins at 9, while the pass runs, and the pass asks
 * the latch at 12. Only `Date.now` is faked, and no real timer of the daemon fires in a test.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { runDaemon, type DaemonDeps, type LightPassScope, type ReviewAdmissionGate } from "#src/lib/daemon.js";
import { loadPlan } from "#src/lib/plan.js";
import {
  REVIEW_CONTEXT, postReviewPending, postReviewStatus, postReviewStatusGuarded, reviewDescriptionWithCodeProvenance, reviewInputDigest,
  reviewOutboxDir, type PrLifecycleState, type ReviewVerdict,
} from "#src/lib/review.js";
import type { ReviewerCodeFreshness } from "#src/lib/self-sync.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  DEFAULT_SWEEP_POLICY, currentReviewSignal, detachSweepAction, drainDetachedSweepActions, drainInFlightReviews, inFlightReviewCount,
  runSweep, runSweepLightPass, trackInFlightReview, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

const minute = 60_000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const until = performance.now() + 60_000;
  while (performance.now() < until) {
    if (predicate()) return;
    await flush();
  }
  assert.fail(message);
}

const pump = async (): Promise<void> => { for (let i = 0; i < 100; i++) await flush(); };

/** Three reviews of 5 minutes and three fix rounds of 3 minutes, all ended before `endMs`. */
function history(endMs: number): string[] {
  const at = (ms: number) => new Date(endMs - ms).toISOString();
  return [0, 1, 2].flatMap((i) => [
    { ts: at(6 * minute + i), step: "sweep.review_started", pr_number: 900 + i },
    { ts: at(minute + i), step: "review.posted", pr_url: `https://github.com/acme/remudero/pull/${900 + i}` },
    { ts: at(2 * minute + i), step: "fix.dispatch", round_id: `r${i}`, elapsed_ms: 2 * minute },
    { ts: at(minute + i), step: "fix.done", round_id: `r${i}` },
  ]).map((row) => JSON.stringify(row));
}

interface Hooks {
  /** What the full pass does once `openPass` is called. The pass ends when it resolves. */
  pass: (gate: ReviewAdmissionGate) => Promise<void>;
  light?: (scope: LightPassScope | undefined) => void;
}

/** A daemon whose exit has begun while its full pass still runs. The clock is past the drain deadline. */
async function daemonInItsPreExitPass(hooks: Hooks) {
  assert.equal(inFlightReviewCount(), 0, "precondition: no review leaked from another test");
  // The child's directory is inside its parent's, which removes it: the child exits with no cleanup of its own.
  const dir = mkdtempSync(join(process.env.RMD_T12275_CHILD_DIR ?? tmpdir(), `${RMD_TMP_PREFIX}t12275-`));
  const planPath = join(dir, "tasks.yaml");
  writeFileSync(planPath, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  files: [src/A.ts]\n");
  // The fake clock reads the real time when the pass asks the latch, so the rows a review writes carry real times.
  const start = Date.now() - 12 * minute;
  let nowMs = start;
  const clock = mock.method(Date, "now", () => nowMs);
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const lane = deferred<Awaited<ReturnType<DaemonDeps["runOne"]>>>();
  const open = deferred();
  const sleeps: Array<ReturnType<typeof deferred<void>>> = [];
  const sleep = (): Promise<void> => { const next = deferred(); sleeps.push(next); return next.promise; };
  let passes = 0, started = false, stale = false, exiting = false, finished = false;
  const lines = history(start);
  const material = { stale: true as const, oldSha: "a".repeat(40), newSha: "b".repeat(40), staleSinceMs: start - 120 * minute,
    changes: [{ sha: "b".repeat(40), subject: "fix: update worker", files: ["src/lib/worker.ts"] }] };
  const daemon = runDaemon(loadPlan(planPath), {
    now: () => new Date(nowMs),
    readLedgerLines: () => lines,
    refreshMerged: () => () => exiting,
    checkFreshness: () => stale ? material : { stale: false },
    log: (step, extra = {}) => rows.push({ step, extra }),
    runOne: () => { started = true; return lane.promise; },
    sleep,
    sleepUntilSweepWake: async () => { await sleep(); return "timeout"; },
    sweepLight: async (scope?: LightPassScope) => hooks.light?.(scope),
    sweep: async (gate?: ReviewAdmissionGate) => {
      if (++passes === 1) return;
      await open.promise;
      await hooks.pass(gate!);
    },
  } as DaemonDeps, { freshnessMinLifetimeMs: 0, laneCount: 1, max: 1, sweepWallClockBoundMs: 10 * minute, sweepRetriggerIntervalMs: 2 * minute });
  void daemon.then(() => { finished = true; });
  const wake = async (): Promise<void> => { for (const next of sleeps.splice(0)) next.resolve(); await pump(); };
  const at = (minutes: number): void => { nowMs = start + minutes * minute; };
  const step = (name: string) => rows.filter((row) => row.step === name).map((row) => row.extra);
  for (let i = 0; i < 20 && !started; i++) await wake();
  assert.equal(started, true, "the build lane runs");
  at(1);
  stale = true;
  await wake(); await wake();
  assert.ok(step("daemon.freshness_decision").some((row) => row.action === "restart"), "the restart is latched");
  at(4);
  await wake();
  assert.equal(passes, 2, "a full pass runs after the latch");
  return {
    daemon, step, at, wake, finished: () => finished,
    /** The lane settles at 9 minutes, so the drain of the exit begins beside the pass. Then the deadline passes. */
    beginExit: async () => {
      at(9);
      exiting = true;
      lane.resolve({ taskId: "A", runId: "A-run", merged: true, verdict: "merged", costUsd: 0 });
      for (let i = 0; i < 200 && step("daemon.freshness_drain.started").length === 0; i++) await wake();
      assert.equal(step("daemon.freshness_drain.started").length, 1, "the drain of the exit has begun");
      assert.equal(finished, false, "the exit waits for the running pass");
      at(12);
    },
    openPass: () => open.resolve(),
    /** The fake clock has reached the real time. A review that waits on a lock needs a clock that moves. */
    useRealClock: () => clock.mock.restore(),
    cleanup: async () => {
      exiting = true;
      open.resolve();
      lane.resolve({ taskId: "A", runId: "A-run", merged: true, verdict: "merged", costUsd: 0 });
      for (let i = 0; i < 200 && !finished; i++) await wake();
      assert.equal(finished, true, "the daemon ended");
      await drainDetachedSweepActions({ boundMs: 0 });
      await drainInFlightReviews({ boundMs: 0 });
      clock.mock.restore();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ── the review that the exit cuts ─────────────────────────────────────────────────────────────────

const TASK = "W1-T17494";
const PR_URL = "https://github.com/o/r/pull/17494";
const HEAD = `f38aea2263e8${"0".repeat(28)}`;
const BODY = "## Acceptance\n- the verdict survives the exit";
const INPUT = reviewInputDigest(HEAD, BODY);
const CHILD_RUN = "review-PR17494-cut";
const CODE_SHA = "c0de".repeat(10);
const DESCRIPTION = "remudero-review: PASS - 1 criterion substantiated, no test theater";
const FRESH_CODE: ReviewerCodeFreshness = { status: "fresh", codeSha: CODE_SHA, originMainSha: CODE_SHA, advance: "none" };
const VERDICT: ReviewVerdict = {
  state: "success", testTheater: false, summary: DESCRIPTION, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  criteria: [{ claim: "criterion 1", proof: "grep: criterion 1 in test/x.test.ts", met: true, reason: "substantiated", proof_exec: "executed_pass" }],
};
const fetchLifecycle = (): PrLifecycleState => ({ merged: false, closed: false, reviewInputDigest: INPUT });

// ── what the sweep asks the latch ─────────────────────────────────────────────────────────────────

const view = (n: number, now: number, extra: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`, headSha: `head-${n}`, reviewState: "none", checksState: "green",
  unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now - n * minute).toISOString(),
  createdAt: new Date(now - (60 - n) * minute).toISOString(), ...extra,
});
/** A head whose kept verdict is re-posted: its review writes no outbox entry. */
const kept: Partial<OpenPrView> = { reviewOrphanedByPush: true, reviewedOwnDiffDigest: "own", currentOwnDiffDigest: "own",
  reviewedMergeBaseSha: "base", currentMergeBaseSha: "base", reviewedHeadSha: "judged", reviewedContractDigest: "contract", currentContractDigest: "contract" };

const CHILD_DIR = process.env.RMD_T12275_CHILD_DIR;
if (CHILD_DIR !== undefined) {
  // The child: the latch admits the review in the pre-exit pass, its status reaches GitHub, and the exit ends the process
  // while the post step is still open.
  const ledgerPath = join(CHILD_DIR, "ledger.ndjson");
  const posted = deferred();
  let admitted: boolean | undefined;
  const h = await daemonInItsPreExitPass({
    pass: async (gate) => {
      admitted = gate("review", true);
      if (!admitted) return;
      void trackInFlightReview(async () => {
        await postReviewPending({ owner: "o", repo: "r", sha: HEAD, taskId: TASK, runId: CHILD_RUN, ledgerPath, prUrl: PR_URL,
          reviewInputDigest: INPUT, fetchLifecycle });
        await postReviewStatusGuarded({
          owner: "o", repo: "r", sha: HEAD, state: "success", description: DESCRIPTION, verdict: VERDICT, taskId: TASK, evidence: "executed",
          ledgerPath, runId: CHILD_RUN, prUrl: PR_URL, reviewInputDigest: INPUT, reviewDecisionDigest: `sha256:${"d".repeat(64)}`,
          outboxBeforePost: true, reviewerCodeFreshness: FRESH_CODE, fetchLifecycle,
          readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
          semanticJudgement: { planOnly: false, reviewerOutcome: "success" },
          post: async (status) => {
            await postReviewStatus(status);
            posted.resolve();
            await new Promise<void>(() => {});
          },
        });
      }, { taskId: TASK, prNumber: 17494, headSha: HEAD });
      await posted.promise;
    },
  });
  await h.beginExit();
  h.useRealClock();
  h.openPass();
  const { stopReason } = await h.daemon;
  writeFileSync(join(CHILD_DIR, "exit.json"), JSON.stringify({ admitted, stopReason, completed: h.step("daemon.freshness_drain.completed")[0] }));
  process.exit(0);
}

if (CHILD_DIR === undefined) {
  test("W1-T12275 criterion 1: during the pre-exit pass the latch admits a review whose outbox entry is written before its post", async () => {
    const answers: Record<string, boolean> = {};
    const h = await daemonInItsPreExitPass({
      pass: async (gate) => {
        answers.review = gate("review", true);
        answers.plan = gate("plan-review", true);
      },
    });
    try {
      await h.beginExit();
      h.openPass();
      assert.equal((await h.daemon).stopReason, "stale");
      assert.deepEqual(answers, { review: true, plan: true });
      assert.equal(h.step("daemon.freshness_drain.completed")[0]?.pre_exit_pass, "awaited_in_flight", "the pass ran beside the drain");
      const ended = h.step("daemon.restart_hold_ended");
      assert.equal(ended.length, 1, "one row records that the hold ended");
      assert.equal(ended[0]!.past_deadline_ms, minute);
      assert.equal(ended[0]!.surface, "full-sweep");
    } finally {
      await h.cleanup();
    }
  });

  test("W1-T12275 criterion 2: a review admitted in the pre-exit pass and cut between its post and its row is settled at the next boot", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t12275-cut-`));
    const ledgerPath = join(dir, "ledger.ndjson");
    const combined = join(dir, "combined-status.json");
    writeFileSync(combined, JSON.stringify({ statuses: [] }));
    const shim = ghShim([{ when: "-X POST" }, { when: "/status", stdoutFile: combined }]);
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim.dir}:${oldPath}`;
    const states = () => shim.calls().flatMap((call) => /-X POST repos\/o\/r\/statuses\/\S+ .*state=(\w+)/s.exec(call)?.[1] ?? []);
    const steps = (step: string) => readLedgerLines(ledgerPath).filter((line) => line.step === step);
    const comments: string[] = [];
    try {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url)], {
        cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, RMD_T12275_CHILD_DIR: dir },
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      assert.equal(await new Promise((resolve) => child.once("close", resolve)), 0, stderr);
      const exit = JSON.parse(readFileSync(join(dir, "exit.json"), "utf8")) as Record<string, unknown> & { completed: Record<string, unknown> };
      assert.equal(exit.admitted, true, "the latch admitted the review after the drain of the exit had begun");
      assert.equal(exit.stopReason, "stale");
      assert.equal(exit.completed.abandoned_in_flight_reviews, 1, "the exit gave up on the review");
      assert.deepEqual(states(), ["pending", "success"], "the verdict reached GitHub");
      assert.equal(steps("review.posted").length, 0, "the process ended before the row");
      assert.equal(readdirSync(reviewOutboxDir(ledgerPath)).length, 1, "the outbox entry is on disk");

      // The next boot reads GitHub's status for the head and starts the pass of this pull request.
      const nextBoot = (runId: string) => postReviewPending({
        owner: "o", repo: "r", sha: HEAD, taskId: TASK, runId, ledgerPath, prUrl: PR_URL, reviewInputDigest: INPUT, fetchLifecycle,
        judgeReviewerCode: async () => FRESH_CODE, readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
        commentDeps: { fetchNewestReview: () => undefined, postReview: (_url, body) => { comments.push(body); } },
      });
      writeFileSync(combined, JSON.stringify({ statuses: [{ context: REVIEW_CONTEXT, state: "success",
        description: reviewDescriptionWithCodeProvenance(DESCRIPTION, CODE_SHA), created_at: new Date().toISOString() }] }));
      assert.equal((await nextBoot("review-next-boot")).outbox, "posted", "the next boot settles the entry and starts no review");
      await nextBoot("review-later-pass");
      const rows = steps("review.posted");
      assert.equal(rows.length, 1, "one row");
      assert.equal(rows[0]!.head_sha, HEAD);
      assert.equal(rows[0]!.outbox_run_id, CHILD_RUN);
      assert.equal(comments.length, 1, "one comment");
      assert.deepEqual(states(), ["pending", "success"], "no second status");
      assert.equal(existsSync(reviewOutboxDir(ledgerPath)) ? readdirSync(reviewOutboxDir(ledgerPath)).length : 0, 0, "the entry is removed");
    } finally {
      process.env.PATH = oldPath;
      rmSync(dir, { recursive: true, force: true });
      rmSync(shim.dir, { recursive: true, force: true });
    }
  });

  test("W1-T12275 criterion 3: the exit does not wait longer for a review admitted in the pre-exit pass than its drain limit", async () => {
    const held = deferred();
    let admitted: boolean | undefined;
    let signal: AbortSignal | undefined;
    const h = await daemonInItsPreExitPass({
      pass: async (gate) => {
        admitted = gate("review", true);
        if (admitted) void trackInFlightReview(async () => { signal = currentReviewSignal(); await held.promise; }, { taskId: "W1-T51", prNumber: 51 });
      },
    });
    try {
      await h.beginExit();
      h.openPass();
      // The review never ends, and the clock stays at 12 minutes: any further wait for the review keeps the daemon alive.
      for (let i = 0; i < 10 && !h.finished(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(admitted, true, "the latch admitted the review");
      assert.equal(h.finished(), true, "the exit went without the review");
      assert.equal(signal?.aborted, true, "the review is told to stop");
      const [abandoned] = h.step("daemon.in_flight_review_abandoned");
      assert.equal(abandoned?.pr, 51);
      assert.equal(abandoned?.bound_ms, 0, "the deadline had passed, so the review gets no time of its own");
      const [completed] = h.step("daemon.freshness_drain.completed");
      assert.equal(completed?.exit_bound_ms, 2 * minute, "the exit began at 9 minutes and its limit stays at 11");
      assert.equal(completed?.abandoned_in_flight_reviews, 1);
    } finally {
      held.resolve();
      await h.cleanup();
    }
  });

  test("W1-T12275 criterion 4: a fix, a build refill and a review with no outbox entry stay held once the drain of the exit has begun", async () => {
    const fix = deferred();
    const pass: Record<string, unknown> = {};
    const light: Array<Record<string, unknown>> = [];
    let exitBegun = false;
    const h = await daemonInItsPreExitPass({
      pass: async (gate) => {
        pass.withEntry = gate("review", true);
        pass.withoutEntry = gate("review", false);
        pass.unsaid = gate("review");
        pass.plan = gate("plan-review", false);
        pass.fixHold = gate.workerAdmissionHold?.();
        await fix.promise;
      },
      // The review clock that the drain runs beside a live fix.
      light: (scope) => {
        if (!exitBegun) return;
        light.push({ withEntry: scope?.admit?.("review", "light", undefined, true), withoutEntry: scope?.admit?.("review", "light", undefined, false),
          fix: scope?.admit?.("fix-dispatch", "light", undefined, true), refill: scope?.admit?.("dispatch-refill", undefined, minute, true) });
      },
    });
    try {
      detachSweepAction(fix.promise, { actionKind: "fix-dispatch", taskId: "W1-T12275-FIX", phase: "worker" });
      await h.beginExit();
      exitBegun = true;
      h.openPass();
      await waitFor(() => "fixHold" in pass, "the pass did not ask the latch");
      const { fixHold, ...reviews } = pass;
      assert.deepEqual(reviews, { withEntry: true, withoutEntry: false, unsaid: false, plan: false });
      assert.match(String(fixHold), /restart latched/, "a fix stays held");
      for (let i = 0; i < 200 && light.length === 0; i++) await h.wake();
      assert.ok(light.length >= 1, "the review clock of the drain ran a pass after the deadline");
      for (const answers of light) assert.deepEqual(answers, { withEntry: true, withoutEntry: false, fix: false, refill: false });
      const hold = h.step("daemon.admission_held").find((row) => row.kind === "review");
      assert.equal(hold?.reason, "restart latched");
      assert.equal(hold?.time_left_ms, 0);
    } finally {
      fix.resolve();
      await h.cleanup();
    }
  });

  test("W1-T12275 criterion 4: the sweep tells the latch that a full review writes an outbox entry and a kept verdict writes none", async () => {
    const now = Date.now();
    const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 4, reviewLaneMin: 1, reviewLaneMax: 4 };
    const run = async (surface: "light" | "full") => {
      const asked: Array<boolean | undefined> = [];
      const started: number[] = [];
      const deps: SweepDeps = {
        ledgerPath: "/unused", runId: "t12275", now: () => now, readLedger: () => [], appendLine: () => {}, readActiveWorkerCount: () => 0,
        arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: async (pr) => { started.push(pr.prNumber); },
        ...(surface === "light"
          ? { restartAdmission: (_kind, at, _lengthMs, outboxBeforePost) => {
            if (at === "light") asked.push(outboxBeforePost);
            return outboxBeforePost === true;
          } }
          : { continueReviewAdmissions: (_kind, outboxBeforePost) => { asked.push(outboxBeforePost); return outboxBeforePost === true; } }),
      };
      return { asked, started, deps };
    };
    for (const [n, extra, writesEntry] of [[1, {}, true], [2, kept, false]] as const) {
      for (const surface of ["light", "full"] as const) {
        const { asked, started, deps } = await run(surface);
        if (surface === "light") await runSweepLightPass([view(n, now, extra)], deps, policy);
        else await runSweep([view(n, now, extra)], deps, policy);
        await drainInFlightReviews({ boundMs: 1000 });
        assert.ok(asked.length >= 1, `the ${surface} pass asked the latch for #${n}`);
        assert.equal(asked[0], writesEntry, `${surface} pass, #${n}`);
        assert.deepEqual(started, writesEntry ? [n] : [], `${surface} pass, #${n}`);
      }
    }
  });

  test("W1-T12275 criterion 4: a freed lane refills a review that writes an outbox entry and leaves a kept verdict held", async () => {
    const now = Date.now();
    const holds = new Map([1, 2, 3, 4].map((n) => [n, deferred()]));
    const started: number[] = [];
    const refills: Array<boolean | undefined> = [];
    const deps: SweepDeps = {
      ledgerPath: "/unused", runId: "t12275", now: () => now, readLedger: () => [], appendLine: () => {}, readActiveWorkerCount: () => 0,
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      postReview: async (pr) => { started.push(pr.prNumber); await holds.get(pr.prNumber)!.promise; },
      restartAdmission: (_kind, at, _lengthMs, outboxBeforePost) => {
        if (at === "light-refill") refills.push(outboxBeforePost);
        return outboxBeforePost === true;
      },
    };
    try {
      // An earlier drain closed the refills of this process, and only a pass with no latch opens them.
      await runSweepLightPass([view(9, now)], { ...deps, restartAdmission: undefined, postReview: async () => {} }, DEFAULT_SWEEP_POLICY);
      await runSweepLightPass([view(1, now), view(2, now), view(3, now, kept), view(4, now)], deps,
        { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 1, reviewLaneMax: 2 });
      await waitFor(() => started.length === 2, "the pass did not fill its two lanes");
      assert.deepEqual([...started].sort(), [1, 2]);
      holds.get(1)!.resolve();
      await waitFor(() => started.length === 3, "the freed lane refilled no review");
      holds.get(2)!.resolve();
      await waitFor(() => refills.length >= 2, "the second freed lane did not ask the latch");
      await pump();
      assert.equal(started[2], 4, "the review with an outbox entry is refilled");
      assert.equal(started.includes(3), false, "the kept verdict stays held");
      assert.equal(refills[0], true);
      assert.equal(refills.at(-1), false, "only the kept verdict is left, so the refill names no outbox entry");
    } finally {
      for (const hold of holds.values()) hold.resolve();
      await drainInFlightReviews({ boundMs: 1000 });
    }
  });
}
