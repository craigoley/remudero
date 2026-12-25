/**
 * W1-T14872 — an orphaned review claim is released a bounded time after its reviewer's last heartbeat; a claim whose
 * reviewer still beats is never released, however old (invariant live-claim-waits).
 *
 * OBSERVED 2026-11-25 on #20914: a fix run's review posted its pending claim at 18:56:25Z, its reviewer child started at
 * 18:58Z on a checkout already deleted, and wrote nothing until 20:00:24Z. The owning process stayed alive, so nothing
 * proved the owner dead, and the sweep waited out "pending 58m (< 60m ceiling)".
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { reviewCommand, runReview, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { rotateLedger } from "#src/lib/ledger.js";
import {
  holdReviewRunLive, postReviewPending, readReviewClaimHeartbeats, reviewClaimBeatText, reviewClaimHeartbeat, reviewClaimHeartbeats,
  reviewHeartbeat, reviewInputDigest, watchReviewerCheckout, REVIEW_CLAIM_SETTLING_STEPS, REVIEW_CONTEXT, REVIEW_ENGINE_REVISION,
  REVIEW_HEARTBEAT_MIN_GAP_SAMPLE, REVIEW_HEARTBEAT_SILENCE_FLOOR_MS, REVIEW_HEARTBEAT_STEP, REVIEWER_CHECKOUT_VANISHED_REASON,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, heartbeatRetryView, readLiveLedgerRows, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { CLAUDE_BIN_ENV_OVERRIDE, spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.now();
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const PR_NUMBER = 21998;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "3ffd4190907f19c9575fb8cf2d731a66841e5b1c";
const BODY = "Remudero-Task: W1-T16296";
const TASK = "W1-T16296";
const CLAIM_RUN = `review-PR${PR_NUMBER}-1796947245984`;
const DIGEST = reviewInputDigest(HEAD, BODY);

/** The fields appendLedger stamps on every row it writes. */
const stamped = (minutes: number) => ({ ts: ago(minutes), host: hostname(), actor_pid: process.pid });

/** A `review.pending_posted` row as postReviewPending appends it (src/lib/review.ts). */
function claimRow(runId: string, headSha: string, prUrl: string, minutes: number): Record<string, unknown> {
  return { ...stamped(minutes), run_id: runId, task_id: TASK, step: "review.pending_posted", head_sha: headSha,
    owner_pid: process.pid, owner_started_at: ago(minutes), head_hold: true, pr_url: prUrl,
    review_input_digest: reviewInputDigest(headSha, BODY), review_engine_revision: REVIEW_ENGINE_REVISION };
}

/** A `review.heartbeat` row as the review command's ledger helper writes it (src/cli/commands/review.ts, `log`). */
function beatRow(runId: string, headSha: string, prNumber: number, minutes: number, phase: string): Record<string, unknown> {
  return { ...stamped(minutes), run_id: runId, task_id: TASK, step: "review.heartbeat", lane: "review",
    review_attempt_id: `review-PR${prNumber}-${runId.slice(-8)}`, review_input_digest: reviewInputDigest(headSha, BODY),
    pr_number: prNumber, head_sha: headSha, phase };
}

/** `count` completed reviews at other heads: each claims, beats every `gapMinutes` through its phases, then its reviewer
 *  row and a terminal `review.posted` settle the claim, as a review that ran to its verdict writes them. */
function completedReviews(count: number, gapMinutes: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (let r = 0; r < count; r++) {
    const runId = `review-PR${20000 + r}-${1796900000000 + r}`;
    const head = `${String(r).padStart(2, "0")}${"e".repeat(38)}`;
    const prUrl = `https://github.com/craigoley/remudero/pull/${20000 + r}`;
    const start = 400 - r * 25;
    rows.push(claimRow(runId, head, prUrl, start));
    const phases = ["claimed", "classified", "proofs", "judge"];
    phases.forEach((phase, i) => rows.push(beatRow(runId, head, 20000 + r, start - i * gapMinutes, phase)));
    const end = start - phases.length * gapMinutes;
    rows.push({ ...stamped(end), run_id: runId, task_id: TASK, step: "review.reviewer", lane: "review", pr_url: prUrl,
      pr_number: 20000 + r, head_sha: head, subtype: "success", review_input_digest: reviewInputDigest(head, BODY) });
    rows.push({ ...stamped(end), run_id: runId, task_id: TASK, step: "review.posted", context: REVIEW_CONTEXT, state: "success",
      evidence: "executed", head_sha: head, pr_url: prUrl, review_input_digest: reviewInputDigest(head, BODY) });
  }
  return rows;
}

/** The head as the real view producer reads it: checks green, and the claim run's pending status posted `claimMinutes` ago. */
async function producedView(ledgerPath: string, claimMinutes: number): Promise<OpenPrView> {
  const row = { number: PR_NUMBER, html_url: PR_URL, head: { ref: "run-W1-T16296-1796940000000", sha: HEAD },
    updated_at: ago(claimMinutes + 5), created_at: ago(claimMinutes + 30), body: BODY, auto_merge: null, state: "open" };
  // GitHub's live claim, the same entry in the combined status and at the head of the head's status history.
  const liveStatus = () => ({ context: REVIEW_CONTEXT, state: "pending", id: 9001,
    description: `remudero-review: review in progress (owned by run ${CLAIM_RUN})`,
    created_at: ago(claimMinutes).replace(/\.\d{3}Z$/, "Z") });
  const fetchAsync = async (args: string[]): Promise<unknown> => {
    const path = args.at(-1)!;
    if (path.includes("state=open")) return [row];
    if (path.includes("/statuses")) return [liveStatus()];
    if (path.includes("check-runs")) {
      return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success",
        started_at: ago(claimMinutes + 4), completed_at: ago(claimMinutes + 1) }] };
    }
    if (path.includes("/status")) return { statuses: [liveStatus()] };
    if (path.endsWith(`/pulls/${PR_NUMBER}`)) return { ...row, mergeable: true, mergeable_state: "blocked" };
    return [];
  };
  const [pr] = await buildOpenPrViewsAsync("craigoley", "remudero", ledgerPath, {
    requiredContexts: () => ["ci-gate"], assessPendingOwner: () => "active" as const, fetchAsync,
  });
  assert.ok(pr, "the producer built the head's view");
  assert.equal(pr.reviewState, "pending", "control: GitHub reads the claim pending");
  assert.equal(pr.checksState, "green", "control: the head's checks are green");
  return pr;
}

/** One sweep over the claimed head while the claim's run is live in this process (as a daemon review is), with
 *  `history` and the claim run's own rows in the ledger. Returns the head's `sweep.disposed` row and the posted reviews. */
async function sweepClaim(t: TestContext, claimMinutes: number, claimRunRows: Record<string, unknown>[]) {
  const { path: ledgerPath } = writeLedger([...completedReviews(12, 2), claimRow(CLAIM_RUN, HEAD, PR_URL, claimMinutes),
    ...claimRunRows], { scope: t });
  const pr = await producedView(ledgerPath, claimMinutes);
  const posted: OpenPrView[] = [];
  const deps: SweepDeps = {
    ledgerPath, runId: "sweep-w1-t14872", now: () => NOW,
    arm: () => assert.fail("a pending review cannot arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: (candidate) => { posted.push(candidate); },
    reviewerCodeRecovery: { loadedCodeSha: "fresh-code", isLoadedCodeAtOrAfter: () => true, freshTreeReviewAvailable: true,
      probeFreshness: async () => ({ status: "fresh", codeSha: "fresh-code", originMainSha: "fresh-code", advance: "none" }) },
  };
  const release = holdReviewRunLive(CLAIM_RUN);
  try {
    await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
  } finally {
    release();
  }
  const row = readLedgerLines(ledgerPath).findLast((r) => r.step === "sweep.disposed" && r.pr_number === PR_NUMBER);
  assert.ok(row, "the sweep disposed the head");
  return { row, posted, ledgerPath };
}

/** A new review run's claim attempt on the head, against GitHub's pending status by the claim run `claimMinutes` old. */
async function takeClaim(ledgerPath: string, claimMinutes: number) {
  const posts: string[] = [];
  const result = await postReviewPending({
    owner: "craigoley", repo: "remudero", sha: HEAD, taskId: TASK, runId: `review-PR${PR_NUMBER}-1797091023719`, ledgerPath,
    prUrl: PR_URL, reviewInputDigest: DIGEST, reviewEngineRevision: REVIEW_ENGINE_REVISION,
    ownerIdentity: { pid: process.pid, startedAt: new Date(NOW).toISOString() },
    clock: { now: () => NOW } as never, assessPendingOwner: () => "active",
    fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: [{ context: REVIEW_CONTEXT, state: "pending", created_at: ago(claimMinutes),
      description: `remudero-review: review in progress (owned by run ${CLAIM_RUN})` }] }),
    post: (status: { description?: string }) => { posts.push(status.description ?? ""); },
  });
  return { result, posts };
}

test("W1-T14872 a silent heartbeat releases the claim before the ceiling", async (t) => {
  const unbeaten = await sweepClaim(t, 20, []);
  assert.equal(unbeaten.row.disposition, "wait", "control: a 20-minute claim with no heartbeat waits for the 60-minute ceiling");
  const silent = await sweepClaim(t, 20, [beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 20, "claimed"),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 16, "proofs"), beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 15, "judge")]);
  assert.equal(silent.row.disposition, "post-review", JSON.stringify(silent.row));
  assert.equal(silent.row.owner_gone_cause, "heartbeat-silent");
  assert.match(String(silent.row.reason), /heartbeat silent 15m/);
  assert.equal(silent.posted.length, 1, "the sweep re-runs the review at 20 minutes, not at the 60-minute ceiling");
  const taken = await takeClaim(silent.ledgerPath, 20);
  assert.equal(taken.result.posted, true, taken.result.reason);
  assert.match(taken.posts.at(-1) ?? "", new RegExp(`took over run ${CLAIM_RUN}: heartbeat silent 15m`));
});

test("W1-T14872 a fresh heartbeat holds the claim past the ceiling", async (t) => {
  const unbeaten = await sweepClaim(t, 90, []);
  assert.equal(unbeaten.row.disposition, "post-review", `control: a 90-minute claim with no heartbeat is past the 60-minute ceiling ${JSON.stringify(unbeaten.row)}`);
  const fresh = await sweepClaim(t, 90, [beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 90, "claimed"),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 30, "judge"), beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 1, "judge")]);
  assert.equal(fresh.row.disposition, "wait", JSON.stringify(fresh.row));
  assert.match(String(fresh.row.reason), /its reviewer's heartbeat fresh 1m/);
  assert.equal(fresh.posted.length, 0, "invariant live-claim-waits: a reviewer that beat a minute ago keeps its claim");
  const held = await takeClaim(fresh.ledgerPath, 50);
  assert.equal(held.result.posted, false, "a claim past the 42-minute lock TTL whose reviewer beat a minute ago holds");
  assert.deepEqual(held.posts, []);
  // The same claim known only from GitHub's status (its claim row is not in this ledger): the beat still holds it.
  const { path: statusOnly } = writeLedger([...completedReviews(12, 2), beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 50, "claimed"),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 1, "judge")], { scope: t });
  const heldFromStatus = await takeClaim(statusOnly, 50);
  assert.equal(heldFromStatus.result.posted, false, heldFromStatus.result.reason);
  assert.equal(heldFromStatus.result.heldByRun, CLAIM_RUN);
  assert.match(String(heldFromStatus.result.reason), /host-independent claim/);
  const { path: statusOnlySilent } = writeLedger([...completedReviews(12, 2), beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 50, "claimed"),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 30, "judge")], { scope: t });
  const control = await takeClaim(statusOnlySilent, 50);
  assert.equal(control.result.posted, true, `control: a status-only claim whose reviewer went silent is taken over ${control.result.reason}`);
});

// ── The silence bound ──────────────────────────────────────────────────────────────────────────────────────────────

/** `rows` written to a fresh ledger and cut by the real rotator, so every heartbeat sits in an archive. */
function archivedRows(t: TestContext, rows: Record<string, unknown>[]): string {
  const { path: ledgerPath } = writeLedger([...rows,
    { ...stamped(0), run_id: "fixture", task_id: TASK, step: "fixture.noise", padding: "x".repeat(2048) }], { scope: t });
  const rotation = rotateLedger(ledgerPath, { ceilingBytes: 1024, smoothingWindowMs: 0 });
  assert.equal(rotation.rotated, true, "the real rotator cut the ledger");
  assert.equal(readLiveLedgerRows(ledgerPath).some((row) => row.step === REVIEW_HEARTBEAT_STEP), false,
    "control: no heartbeat is left in the live file");
  return ledgerPath;
}

test("W1-T14872 the silence bound comes from measured gaps with a five minute floor", async (t) => {
  // 12 completed reviews beating every 4 minutes: 36 gaps of 4 minutes, p99 4m, times two.
  const ledgerPath = archivedRows(t, completedReviews(12, 4));
  const archived = await readReviewClaimHeartbeats(ledgerPath, readLiveLedgerRows(ledgerPath), NOW);
  assert.ok(archived, "the rotated union was read whole");
  assert.equal(archived.gaps, 36, "every gap of every completed review, read back from the archive");
  assert.equal(archived.boundMs, 8 * 60_000, "p99 of the measured gaps, times two");
  assert.equal(reviewClaimHeartbeats(completedReviews(12, 1)).boundMs, REVIEW_HEARTBEAT_SILENCE_FLOOR_MS,
    "1-minute gaps would give 2 minutes; the floor is 5");
  assert.equal(REVIEW_HEARTBEAT_SILENCE_FLOOR_MS, 5 * 60_000);
  const unsettled = completedReviews(12, 4).filter((row) => row.step !== "review.posted");
  assert.equal(reviewClaimHeartbeats(unsettled).boundMs, undefined, "gaps of runs that never settled their claim are not measured");
  const tooFew = completedReviews(6, 4);
  assert.equal(reviewClaimHeartbeats([...tooFew, ...tooFew]).gaps, 18, "a row a rotation copied twice counts once");
  assert.equal(reviewClaimHeartbeats(tooFew).boundMs, undefined, `18 gaps are under the ${REVIEW_HEARTBEAT_MIN_GAP_SAMPLE}-gap sample`);
  // With no measured bound a beat inside the floor still holds the claim, and a longer silence keeps the ceiling.
  const beats = (minutes: number) => [...tooFew, beatRow(CLAIM_RUN, HEAD, PR_NUMBER, minutes, "judge")];
  assert.equal(reviewClaimHeartbeat(reviewClaimHeartbeats(beats(2)), CLAIM_RUN, HEAD, NOW)?.state, "fresh");
  assert.equal(reviewClaimHeartbeat(reviewClaimHeartbeats(beats(15)), CLAIM_RUN, HEAD, NOW), undefined);
  // Silence is measured to the read, never past it: a beat written after the read is not in its rows.
  const measured = [...completedReviews(12, 4), beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 15, "judge")];
  assert.equal(reviewClaimHeartbeat(reviewClaimHeartbeats(measured, NOW - 10 * 60_000), CLAIM_RUN, HEAD, NOW)?.state, "fresh");
  const silent = reviewClaimHeartbeat(reviewClaimHeartbeats(measured, NOW), CLAIM_RUN, HEAD, NOW);
  assert.deepEqual(silent, { state: "silent", silentMs: 15 * 60_000, boundMs: 8 * 60_000, gaps: 36 });
  assert.equal(reviewClaimBeatText(silent!), "heartbeat silent 15m (bound 8m, n=36)");
  // A run that settled its claim holds nothing for its silence to orphan.
  const settled = [...measured, { ts: ago(14), run_id: CLAIM_RUN, task_id: TASK, step: "review.stood_down", head_sha: HEAD,
    pr_url: PR_URL, reason: "pending: shared status history unreadable" }];
  assert.equal(reviewClaimHeartbeat(reviewClaimHeartbeats(settled), CLAIM_RUN, HEAD, NOW), undefined);
});

test("W1-T14872 a silent heartbeat archived by a rotation still releases the claim", async (t) => {
  const ledgerPath = archivedRows(t, [...completedReviews(12, 2), claimRow(CLAIM_RUN, HEAD, PR_URL, 20),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 15, "judge")]);
  const taken = await takeClaim(ledgerPath, 20);
  assert.equal(taken.result.posted, true, taken.result.reason);
  assert.match(taken.posts.at(-1) ?? "", /heartbeat silent 15m/);
  const fresh = archivedRows(t, [...completedReviews(12, 2), claimRow(CLAIM_RUN, HEAD, PR_URL, 50),
    beatRow(CLAIM_RUN, HEAD, PR_NUMBER, 1, "judge")]);
  const held = await takeClaim(fresh, 50);
  assert.equal(held.result.posted, false, "an archived fresh beat still holds the claim past the TTL");
  assert.equal(held.result.heldByRun, CLAIM_RUN);
});

test("W1-T14872 the heartbeat writes on each phase change and at most once a minute per phase", () => {
  const rows: Record<string, unknown>[] = [];
  let now = NOW;
  const beat = reviewHeartbeat((row) => rows.push(row), () => now, { runId: CLAIM_RUN, headSha: HEAD, prNumber: PR_NUMBER });
  assert.equal(beat("claimed"), true);
  assert.equal(beat("judge"), true, "a phase change always writes");
  now += 30_000;
  assert.equal(beat("judge"), false, "streamed output inside the minute writes nothing");
  now += 31_000;
  assert.equal(beat("judge"), true);
  assert.deepEqual(rows, ["claimed", "judge", "judge"].map((phase) =>
    ({ step: REVIEW_HEARTBEAT_STEP, run_id: CLAIM_RUN, pr_number: PR_NUMBER, head_sha: HEAD, phase })));
});

test("W1-T14872 the checkout watch fires once when the checkout disappears", async () => {
  let present = true;
  const fired: string[] = [];
  const stop = watchReviewerCheckout("/review/checkout", () => { fired.push("gone"); }, 5, () => present);
  try {
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.deepEqual(fired, [], "a present checkout is left alone");
    present = false;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(fired, ["gone"], "the first missing poll fires, once");
  } finally {
    stop();
  }
});

// ── Through the review command: the real claim, the real runReview and the rows they write ─────────────────────────

const E2E_HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
const E2E_PR = 22108;
const E2E_URL = `https://github.com/craigoley/remudero/pull/${E2E_PR}`;
// An untasked body whose one grep proof passes on this checkout, so the proofs finish and the judge starts.
const E2E_BODY = "## Acceptance\n- the review command module defines the review command | grep: export async function reviewCommand( in src/cli/commands/review.ts\n";

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event, ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected, liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected,
  readHeadShaRest: () => E2E_HEAD, readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary, reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
};

/** A reviewer the harness stopped: the result a signal-ended worker returns. */
function signalEnded(): WorkerResult {
  return { sessionId: "vanished-checkout", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "error_exit_null",
    isError: true, apiError: false, exit: { kind: "signal", signal: "SIGTERM" }, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", provider: "claude", effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false } as WorkerResult;
}

/** `rmd review` on this checkout, offline (a gh shim answers every GitHub call), with the real claim post and the real
 *  runReview. The reviewer streams one event, deletes its checkout and runs until it is stopped. Returns the ledger rows.
 *  `claimedBy`: the run that already holds this head's claim, on GitHub and in the ledger. */
async function reviewThroughTheCommand(claimedBy?: string): Promise<Record<string, unknown>[]> {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t14872-review-"));
  const binDir = mkdtempSync(join(tmpdir(), "rmd-w1-t14872-bin-"));
  const env = { PATH: process.env.PATH, claude: process.env[CLAUDE_BIN_ENV_OVERRIDE], token: process.env.CLAUDE_CODE_OAUTH_TOKEN };
  const pull = { number: E2E_PR, html_url: E2E_URL, updated_at: "t", body: E2E_BODY, state: "open", merged: false,
    head: { ref: "codex/heartbeat-review", sha: E2E_HEAD } };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "/commits/", stdout: JSON.stringify({ statuses: claimedBy === undefined ? [] : [{ context: REVIEW_CONTEXT, state: "pending",
      created_at: ago(1), description: `remudero-review: review in progress (owned by run ${claimedBy})` }] }) },
    { when: "/pulls/", stdout: JSON.stringify(pull) },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "pr diff", stdout: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n" },
    { when: "api ", stdout: "{}" },
  ]);
  const log = console.log;
  try {
    // Never a real secret: the reviewer is a fake, so nothing is spawned or sent.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token-never-sent";
    const fakeClaude = join(binDir, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeClaude, 0o755);
    process.env[CLAUDE_BIN_ENV_OVERRIDE] = fakeClaude;
    process.env.PATH = `${shim.dir}:${binDir}:${env.PATH}`;
    console.log = () => {};
    const deps: ReviewCommandDeps = {
      fetchView: (viewArgs) => viewArgs.join(" ").endsWith(`/pulls/${E2E_PR}`) ? pull
        : { headRefOid: E2E_HEAD, headRefName: pull.head.ref, body: E2E_BODY, url: E2E_URL, number: E2E_PR },
      fetchHead: () => {},
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
      materialize: () => ({ worktreePath: REPO_ROOT }),
      withMaterialized: async (_path, _repo, run) => run(),
      buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set<string>(), baseIsCheckout: false,
        addedTestFiles: new Set<string>() }),
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: E2E_HEAD, originMainSha: E2E_HEAD, advance: "none" }),
      runReview: (args) => runReview(host, {
        ...args, reviewerCheckoutPollMs: 10,
        arm: () => assert.fail("a review whose checkout vanished never arms"), disarm: () => "not-armed",
        reviewerSpawnWorker: async (spawnArgs: SpawnWorkerArgs) => {
          spawnArgs.streamObserver?.({ kind: "message", tsMs: Date.now(), text: "reading the diff" });
          rmSync(spawnArgs.cwd, { recursive: true, force: true });
          await new Promise<void>((resolve) => {
            if (spawnArgs.signal?.aborted) return resolve();
            spawnArgs.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          return signalEnded();
        },
      }),
    };
    await reviewCommand(host, String(E2E_PR), ["--repo", "craigoley/remudero", "--execution-mode", "semantic"], deps);
    return [...readLiveLedgerRows(join(root, "state", "ledger.ndjson"))];
  } finally {
    console.log = log;
    process.env.PATH = env.PATH;
    if (env.claude === undefined) delete process.env[CLAUDE_BIN_ENV_OVERRIDE]; else process.env[CLAUDE_BIN_ENV_OVERRIDE] = env.claude;
    if (env.token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN; else process.env.CLAUDE_CODE_OAUTH_TOKEN = env.token;
    rmSync(root, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("W1-T14872 a vanished reviewer checkout writes a terminal row", async (t) => {
  const rows = await reviewThroughTheCommand();
  const steps = rows.map((row) => row.step).join(",");
  const claim = rows.find((row) => row.step === "review.pending_posted");
  assert.ok(claim, `the review command posted its claim; rows: ${JSON.stringify(rows.filter((row) => /skipped|refused|error/.test(String(row.step))))}`);
  const runId = String(claim.run_id);
  const beats = rows.filter((row) => row.step === REVIEW_HEARTBEAT_STEP);
  assert.ok(beats.length > 0 && beats.every((row) => row.run_id === runId && row.head_sha === E2E_HEAD && row.pr_number === E2E_PR),
    `every beat names the claim's run, head and pull request: ${JSON.stringify(beats)}`);
  assert.deepEqual([...new Set(beats.map((row) => row.phase))].slice(0, 2), ["materialize", "claimed"],
    "the claim beats from its post, and runReview beats for the claim its own command holds");
  assert.ok(beats.some((row) => row.phase === "judge"), "the judge phase and its streamed output beat");
  const stoodDown = rows.find((row) => row.step === "review.stood_down" && row.reason === REVIEWER_CHECKOUT_VANISHED_REASON);
  assert.ok(stoodDown, `the run stands down on the vanished checkout; steps: ${steps}`);
  assert.equal(stoodDown.run_id, runId);
  assert.ok(REVIEW_CLAIM_SETTLING_STEPS.has(String(stoodDown.step)), "the stand-down row settles the run's claim");
  assert.equal(rows.some((row) => row.step === "review.posted" && (row.state === "success" || row.state === "failure")), false,
    "no verdict is posted from a review whose checkout vanished");

  // The rows the review wrote, read by the sweep and by the next review's claim: the claim is released at once.
  const { path: ledgerPath } = writeLedger(rows, { scope: t });
  const heartbeats = await readReviewClaimHeartbeats(ledgerPath, readLiveLedgerRows(ledgerPath), NOW);
  const pending: OpenPrView = { prNumber: E2E_PR, prUrl: E2E_URL, taskId: String(claim.task_id), headSha: E2E_HEAD,
    reviewState: "pending", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: String(claim.ts), reviewPendingSince: String(claim.ts), reviewPendingOwnerRunId: runId, reviewPendingStatusRunId: runId };
  const view = heartbeatRetryView(pending, heartbeats, NOW);
  assert.equal(view.reviewPendingOwnerGone, "reviewer-checkout-vanished");
  assert.equal(view.reviewPendingOwnerDead, true, "the sweep's post-review row re-runs the head");
  const posts: string[] = [];
  const next = await postReviewPending({
    owner: "craigoley", repo: "remudero", sha: E2E_HEAD, taskId: String(claim.task_id), runId: `review-PR${E2E_PR}-next`, ledgerPath,
    prUrl: E2E_URL, reviewInputDigest: String(claim.review_input_digest), reviewEngineRevision: REVIEW_ENGINE_REVISION,
    ownerIdentity: { pid: process.pid, startedAt: new Date(NOW).toISOString() }, assessPendingOwner: () => "active",
    fetchLifecycle: () => ({ merged: false, closed: false }),
    fetchStatus: () => ({ statuses: [{ context: REVIEW_CONTEXT, state: "pending", created_at: String(claim.ts),
      description: `remudero-review: review in progress (owned by run ${runId})` }] }),
    post: (status: { description?: string }) => { posts.push(status.description ?? ""); },
  });
  assert.equal(next.posted, true, next.reason);
  assert.match(posts.at(-1) ?? "", new RegExp(`took over run ${runId}: reviewer checkout vanished`));
});

test("W1-T18807 criterion 1: a review that runs under its daemon's claim beats as one that holds its own", async () => {
  const daemonRun = "DAEMON-1798146674647-7";
  const rows = await reviewThroughTheCommand(daemonRun);
  assert.equal(rows.some((row) => row.step === "review.pending_posted"), false, "setup: the daemon's claim stands, so this review posts none");
  const beats = rows.filter((row) => row.step === REVIEW_HEARTBEAT_STEP);
  assert.deepEqual([...new Set(beats.map((row) => row.phase))].slice(0, 2), ["materialize", "claimed"]);
  assert.ok(beats.some((row) => row.phase === "judge"), "the judge beats");
  assert.ok(beats.every((row) => row.run_id !== daemonRun && row.head_sha === E2E_HEAD && row.pr_number === E2E_PR),
    `each beat names the review's own run and its head: ${JSON.stringify(beats)}`);
});

test("W1-T18807 criterion 3: a review that stands down for another reviewer's claim writes no beat", async () => {
  const rows = await reviewThroughTheCommand(`review-PR${E2E_PR}-1798154848091`);
  assert.equal(rows.some((row) => row.step === REVIEW_HEARTBEAT_STEP), false);
  assert.ok(rows.some((row) => row.step === "review.stood_down"), rows.map((row) => row.step).join(","));
});
