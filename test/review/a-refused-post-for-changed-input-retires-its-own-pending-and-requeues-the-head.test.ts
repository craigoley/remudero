/**
 * W1-T15559 — a review whose post is refused for changed input replaces its own pending status and requeues the head.
 *
 * OBSERVED 2026-12-01: PR #21352's 49-minute hand review of c0be5d2a9 computed a verdict whose post was refused at 16:25Z
 * by the W1-T2793 subject-freshness rule, because the head had moved to 51d3a213d at 16:08Z. The run's own
 * "review in progress (owned by run ...)" pending stayed on the old head until it aged out, and nothing queued the new
 * head. A refusal now replaces that run's own pending with a non-verdict `error` naming the refusal, never another run's
 * status, and writes one `sweep.review_requeued` row naming the PR, both heads and the refusal. The rule still refuses.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  REVIEW_ENGINE_REVISION, REVIEW_INPUT_CHANGED, REVIEW_REQUEUED_STEP, postReviewStatusGuarded, reviewInputDigest,
  supersededReviewDescription,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { spawnWorker, type WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T15559";
const RUN = "t15559-run";
const NEW_HEAD = "51d3a213d0000000000000000000000000015559";
const REPORT = "REPORT\n- widget frobnicate implemented and verified.";

let reviewedHead = "0".repeat(40);
function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
/** The review command's host, with every dependency these fixtures never reach refusing loudly. */
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => reviewedHead,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

function tmp(t: TestContext, kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15559-${kind}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const statuses = (state: string, description: string) =>
  JSON.stringify({ statuses: [{ context: "remudero-review", state, description }] });

/** runReview over a gh shim whose PR moves from the reviewed head to NEW_HEAD once the review's pending is posted.
 *  `liveAfterMove` is the old head's remudero-review status from then on. */
async function reviewWhileTheHeadMoves(t: TestContext, liveAfterMove: (oldHead: string) => string) {
  const root = tmp(t, "run");
  const head = gitRepo({ scope: t, kind: "t15559-head" });
  writeFileSync(join(head.dir, "x.ts"), "export const x = 1;\n");
  head.git("add", "x.ts");
  head.git("commit", "-qm", "x");
  const oldHead = head.git("rev-parse", "HEAD");
  reviewedHead = oldHead;
  const prUrl = "https://github.com/acme/remudero/pull/21352";
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(join(root, "settings.json"), "{}");
  const pull = (sha: string) => JSON.stringify({ number: 21352, html_url: prUrl, updated_at: "t", body: REPORT, state: "open",
    merged: false, head: { ref: "run-t15559", sha } });
  const pullFile = join(root, "pull.json");
  const statusFile = join(root, "status.json");
  writeFileSync(pullFile, pull(oldHead));
  writeFileSync(statusFile, '{"statuses":[]}');
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "/reviews?", stdout: "[]" },
    { when: "/commits/", stdoutFile: statusFile },
    { when: "/pulls/", stdoutFile: pullFile },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "pr diff", stdout: "diff --git a/x.ts b/x.ts\n+++ b/x.ts\n@@\n+export const x = 1;\n" },
    { when: "api ", stdout: "{}" },
  ], { kind: "t15559-run" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  const said: string[] = [];
  try {
    const verdict = await withLiveWritesAllowed(() => runReview(host, {
      owner: "acme", repo: "remudero", prUrl,
      task: { id: TASK, acceptance: [{ claim: "x is exported", proof: "grep: export const x in x.ts" }] },
      report: REPORT,
      // The shared history read follows the pending claim: from here on the PR's head is NEW_HEAD (a push mid-review).
      readReviewStatusHistory: async () => {
        writeFileSync(pullFile, pull(NEW_HEAD));
        writeFileSync(statusFile, liveAfterMove(oldHead));
        return { kind: "readable", failures: [] };
      },
      settingsFile: join(root, "settings.json"),
      config: { claudeBin: "/bin/true", root } as Config,
      log: (step: string, extra: Record<string, unknown> = {}) => {
        appendLedger(ledgerPath, { run_id: RUN, task_id: TASK, step, ...extra });
      },
      say: (message: string) => { said.push(message); },
      account: (r: WorkerResult) => r,
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 },
      reviewerSpawnWorker: async () => ({ sessionId: "t15559-reviewer", text: "REVIEW_VERDICT 1: PASS", blocks: [],
        stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
        model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
      headCheckoutDir: head.dir,
      ledgerPath,
      runId: RUN,
      arm: () => "armed" as const,
      disarm: () => "not-armed" as const,
    }));
    const statusPosts = shim.calls().filter((call) => call.includes("context=remudero-review"));
    return { verdict, oldHead, prUrl, statusPosts, rows: readLedgerLines(ledgerPath), said };
  } finally {
    process.env.PATH = oldPath;
  }
}

test("W1-T15559 criterion 1: a refused post for changed input replaces the run's own pending on the refused head", async (t) => {
  const run = await reviewWhileTheHeadMoves(t, (oldHead) => statuses("pending",
    `remudero-review: review in progress (owned by run ${RUN}) for ${oldHead.slice(0, 7)}`));
  const refused = run.rows.find((row) => row.step === "review.post_refused");
  assert.match(String(refused?.reason), /W1-T2793 subject-freshness rule/, `the post is refused: ${JSON.stringify(run.rows.map((r) => r.step))}`);
  const onOld = run.statusPosts.filter((call) => call.includes(`statuses/${run.oldHead}`));
  assert.ok(onOld.some((call) => call.includes("state=pending")), `fixture: the run claimed the old head: ${run.statusPosts.join(" | ")}`);
  const replaced = onOld.filter((call) => call.includes("state=error"));
  assert.equal(replaced.length, 1, `the run's own pending is replaced once: ${run.statusPosts.join(" | ")}`);
  assert.ok(replaced[0]!.includes(supersededReviewDescription(NEW_HEAD)), `the replacement names the refusal: ${replaced[0]}`);
  assert.match(supersededReviewDescription(NEW_HEAD), /post refused, review input changed \(the PR moved to 51d3a21\)/);
  assert.ok(!run.statusPosts.some((call) => /state=(success|failure)/.test(call)), "no pass or fail verdict is posted anywhere");
  assert.ok(run.said.some((line) => line.includes("51d3a21 requeued") && line.includes("was replaced")), run.said.join("\n"));
});

test("W1-T15559 criterion 2: the refused post requeues the PR's current head in one ledger row naming both heads", async (t) => {
  const run = await reviewWhileTheHeadMoves(t, (oldHead) => statuses("pending",
    `remudero-review: review in progress (owned by run ${RUN}) for ${oldHead.slice(0, 7)}`));
  const requeues = run.rows.filter((row) => row.step === REVIEW_REQUEUED_STEP);
  assert.equal(requeues.length, 1, `one requeue row: ${JSON.stringify(requeues)}`);
  const row = requeues[0]!;
  assert.equal(row.reason, REVIEW_INPUT_CHANGED);
  assert.equal(row.pr_url, run.prUrl);
  assert.equal(row.refused_head_sha, run.oldHead);
  assert.equal(row.head_sha, NEW_HEAD);
  assert.equal(row.post_refused, true);
  assert.equal(row.requeued, true);
  assert.equal(row.status_replaced, true);
  const digest = reviewInputDigest(NEW_HEAD, REPORT, REVIEW_ENGINE_REVISION);
  assert.equal(row.review_input_digest, digest);
  // The sweep's existing requeue mechanism releases exactly this key: the current head and body's review outcome key.
  assert.equal(row.review_key, `input:${JSON.stringify([TASK, run.prUrl, NEW_HEAD, digest])}`);
});

test("W1-T15559 criterion 3: another run's pending on the refused head is never overwritten, and the head is still requeued", async (t) => {
  const run = await reviewWhileTheHeadMoves(t, (oldHead) => statuses("pending",
    `remudero-review: review in progress (owned by run other-run-7) for ${oldHead.slice(0, 7)}`));
  assert.ok(!run.statusPosts.some((call) => call.includes("state=error")), `another run's status is left: ${run.statusPosts.join(" | ")}`);
  const row = run.rows.find((r) => r.step === REVIEW_REQUEUED_STEP);
  assert.equal(row?.status_replaced, false);
  assert.match(String(row?.status_kept), /owned by run other-run-7, not this run/);
  assert.equal(row?.head_sha, NEW_HEAD);
  assert.ok(run.said.some((line) => line.includes("was kept: the live pending is owned by run other-run-7")), run.said.join("\n"));
});

// ── the guarded post site directly ──────────────────────────────────────────────────────────────────────────────

const OLD = "c0be5d2a90000000000000000000000000015559";

async function guardedRefusal(t: TestContext, opts: {
  live?: () => unknown; post?: (o: { state: string; description?: string }) => void; head?: boolean; retire?: boolean;
}) {
  const ledgerPath = join(tmp(t, "guarded"), "ledger.ndjson");
  const posts: Array<{ sha: string; state: string; description?: string }> = [];
  const retired: Array<{ sha: string; state: string; description?: string }> = [];
  const result = await postReviewStatusGuarded({
    owner: "acme", repo: "remudero", sha: OLD, state: "failure", taskId: TASK, evidence: "executed", ledgerPath, runId: RUN,
    prUrl: "https://github.com/acme/remudero/pull/21352", reviewInputDigest: "v2:judged",
    fetchLifecycle: () => ({ merged: false, closed: false, reviewInputDigest: "v2:moved",
      ...(opts.head === false ? {} : { reviewInputHeadSha: NEW_HEAD }) }),
    fetchPublisher: async () => (opts.live ?? (() => JSON.parse(statuses("pending", `pending (owned by run ${RUN}) — reviewing`))))(),
    post: (o) => { posts.push(o); },
    renewToken: async () => "renewed",
    ...(opts.retire === false ? {} : { retireOnSubjectChange: { post: (o) => { retired.push(o); opts.post?.(o); } } }),
  });
  return { result, posts, retired, rows: readLedgerLines(ledgerPath) };
}

test("W1-T15559 invariant: the subject-freshness refusal still refuses the changed input's verdict", async (t) => {
  for (const retire of [true, false]) {
    const { result, posts, rows } = await guardedRefusal(t, { retire });
    assert.equal(result.posted, false, "a verdict for a changed head+body subject is never posted");
    assert.match(result.reason ?? "", /W1-T2793 subject-freshness rule/);
    assert.deepEqual(posts, [], "nothing is posted through the verdict poster");
    assert.equal(rows.filter((row) => row.step === "review.post_refused").length, 1);
    assert.equal(rows.some((row) => row.step === REVIEW_REQUEUED_STEP), retire, "only a retiring caller requeues");
    assert.equal(result.subjectChanged !== undefined, retire);
  }
});

test("W1-T15559 criterion 1: the retirement posts only error, and keeps an unreadable or terminal status", async (t) => {
  const replaced = await guardedRefusal(t, {});
  assert.deepEqual(replaced.retired.map((p) => [p.sha, p.state]), [[OLD, "error"]]);
  assert.deepEqual(replaced.result.subjectChanged, { newHeadSha: NEW_HEAD, statusReplaced: true });

  const terminal = await guardedRefusal(t, { live: () => JSON.parse(statuses("failure", "remudero-review: FAIL")) });
  assert.deepEqual(terminal.retired, []);
  assert.match(terminal.result.subjectChanged?.statusKept ?? "", /is failure, not this run's pending/);

  const unreadable = await guardedRefusal(t, { live: () => { throw new Error("HTTP 502"); } });
  assert.deepEqual(unreadable.retired, []);
  assert.match(unreadable.result.subjectChanged?.statusKept ?? "", /could not be replaced: HTTP 502/);
  assert.equal(unreadable.rows.find((row) => row.step === REVIEW_REQUEUED_STEP)?.status_replaced, false);

  const malformed = await guardedRefusal(t, { live: () => null });
  assert.match(malformed.result.subjectChanged?.statusKept ?? "", /no readable statuses array/);

  const refusedToken = await guardedRefusal(t, { post: () => {
    throw Object.assign(new Error("post failed"), { stderr: "gh: Bad credentials (HTTP 401)" });
  } });
  assert.equal(refusedToken.retired.length, 2, "one renewal, one retry");
  assert.match(refusedToken.result.subjectChanged?.statusKept ?? "", /GitHub refused the renewed token/);

  const headless = await guardedRefusal(t, { head: false });
  assert.equal(headless.retired[0]?.description, supersededReviewDescription(undefined));
  assert.match(supersededReviewDescription(undefined), /the PR's head or body changed/);
  const row = headless.rows.find((r) => r.step === REVIEW_REQUEUED_STEP);
  assert.equal(row?.head_sha, null);
  assert.equal(row?.review_key, undefined, "no head, no key to release");
});
