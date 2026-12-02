// W1-T15439: a review judged on another host (`rmd review --record-only`, W1-T15438) is posted here with
// `--post-record`. The run posts the recorded verdict in place of its own proofs and reviewer, after the same claims,
// stability and history guards, and only for the recorded head and for reviewer code that judges as this host's would.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { reviewDecisionRecord, writeReviewDecisionRecord, type ReviewDecisionRecord } from "#src/lib/review-record.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD_SHA = "5439aaaabbbbccccddddeeeeffff000011112222";
const CODE_SHA = "c0de".repeat(10);
const PR_URL = "https://github.com/acme/remudero/pull/9439";
const TASK_ID = "W1-T5439";
const DIFF = [
  "diff --git a/src/lib/thing.ts b/src/lib/thing.ts",
  "--- a/src/lib/thing.ts",
  "+++ b/src/lib/thing.ts",
  "@@ -1 +1 @@",
  "-export const thing = 1;",
  "+export const thing = 2;",
].join("\n");
const CRITERION = { claim: "the thing is two", proof: "grep: thing = 2 src/lib/thing.ts" };
const BODY = `Acceptance: ${CRITERION.claim} — ${CRITERION.proof} matched`;

const DIGEST = `v2:${"d".repeat(64)}`;

function record(over: Partial<ReviewDecisionRecord> = {}, inputDigest = reviewInputDigest(HEAD_SHA, BODY)): ReviewDecisionRecord {
  const base = reviewDecisionRecord({
    result: {
      state: "success", headSha: HEAD_SHA, reviewerOutcome: "success",
      criteria: [{ ...CRITERION, met: true, floorMet: true, proof_exec: "executed_pass", reason: "matched on the Mac" }],
      testTheater: false, summary: "1/1 criteria met", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
      reviewDecisionDigest: DIGEST, reviewerFindingText: "VERDICT 1: met — the grep matched",
      evaluatorProvenance: { provider: "claude", requestedModel: "m", servedModel: "m", effort: null, sessionId: "mac-session" },
    } as never,
    prUrl: PR_URL, request: { owner: "acme", repo: "remudero", prNumber: 9439, headSha: HEAD_SHA, inputDigest },
    taskId: TASK_ID, reviewerCode: { status: "fresh", codeSha: CODE_SHA }, now: new Date("2026-11-30T19:00:00Z"), host: "mac-agent",
  });
  return { ...base, ...over };
}

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const HOST = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: unexpected, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(), materializeReviewWorktree: unexpected, readHeadShaRest: () => HEAD_SHA,
  readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: unexpected } }),
  reviewPostedDescription: (verdict: { summary: string }) => verdict.summary, reviewWorkerLockId: (runId: string) => runId,
  reviewerClockBoundMs: unexpected, reviewSubjectGit: unexpected,
} as unknown as ReviewCommandHost;

interface Run { result: Awaited<ReturnType<typeof runReview>>; ledger: Array<Record<string, unknown>>; calls: string[] }

interface PostOpts {
  hostCode?: string; changed?: readonly string[] | "throws" | "real git"; hostStale?: boolean; requireSemanticReview?: boolean;
  /** The head GitHub serves when the poster re-reads the PR right before its post. Default: the recorded head. */
  headAtPost?: string;
}

async function postRecorded(rec: ReviewDecisionRecord, opts: PostOpts = {}): Promise<Run> {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15439-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const gh = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "headRefOid", stdout: JSON.stringify({ headRefOid: HEAD_SHA }) },
    { when: "pr diff", stdout: DIFF },
    { when: "pulls/", stdout: JSON.stringify({ number: 9439, html_url: PR_URL, updated_at: "t", body: BODY, state: "open",
      head: { ref: `run-${TASK_ID}-1`, sha: opts.headAtPost ?? HEAD_SHA } }) },
    { when: "/status", stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ]);
  const oldPath = process.env.PATH;
  process.env.PATH = `${gh.dir}:${oldPath ?? ""}`;
  const hostCode = opts.hostCode ?? CODE_SHA;
  try {
    const result = await runReview(HOST, {
      owner: "acme", repo: "remudero", prUrl: PR_URL,
      task: { id: TASK_ID, acceptance: [CRITERION] },
      report: BODY,
      settingsFile: join(root, "settings.json"),
      config: { claudeBin: "/bin/true", root } as Config,
      log: (step: string, extra: Record<string, unknown> = {}) => { appendLedger(ledgerPath, { run_id: "RUN-T15439", task_id: TASK_ID, step, lane: "review", ...extra }); },
      say: () => {},
      account: (r: WorkerResult) => r,
      reviewerMount: { model: "m", effort: "high", maxTurns: 1, provider: "claude" } as never,
      reviewerSpawnWorker: (async () => { throw new Error("a recorded decision never spawns a reviewer"); }) as never,
      disarm: () => "not-armed" as const,
      arm: () => "skipped" as never,
      reviewerCodeFreshness: () => opts.hostStale === true
        ? { status: "stale", codeSha: hostCode, originMainSha: "e".repeat(40), reason: "origin/main moved" }
        : { status: "fresh", codeSha: hostCode, originMainSha: hostCode, advance: "none" },
      ...(opts.requireSemanticReview === true ? { requireSemanticReview: true } : {}),
      ...(opts.changed === "real git" ? {} : { recordedCodeChangedPaths: async () => {
        if (opts.changed === "throws") throw new Error("bad object c0dec0de");
        return opts.changed as readonly string[] | undefined;
      } }),
      recordedDecision: rec,
      ledgerPath,
      runId: "RUN-T15439",
    } as never);
    return { result, ledger: readLedgerLines(ledgerPath), calls: gh.calls() };
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
    rmSync(gh.dir, { recursive: true, force: true });
  }
}

const statusPosts = (calls: string[], state: string) => calls.filter((c) => c.includes("/statuses/") && c.includes(`state=${state}`));

test("W1-T15439 a recorded decision posts its verdict without running a reviewer", async () => {
  const run = await postRecorded(record());
  assert.equal(run.result.verdictWithheld, undefined, `withheld: ${run.result.verdictWithheld}`);
  assert.equal(run.result.state, "success");
  const posted = run.ledger.filter((row) => row.step === "review.posted");
  assert.equal(posted.length, 1, `steps: ${run.ledger.map((row) => row.step).join(",")}`);
  assert.equal(posted[0]!.state, "success");
  assert.deepEqual(posted[0]!.recorded_decision, { host: "mac-agent", recorded_at: "2026-11-30T19:00:00.000Z", review_decision_digest: DIGEST });
  assert.equal((posted[0]!.evaluator_provenance as Record<string, unknown>).sessionId, "mac-session");
  assert.ok(statusPosts(run.calls, "success").length >= 1, `the success status is posted:\n${run.calls.join("\n")}`);
  assert.equal(run.ledger.some((row) => row.step === "review.reviewer"), false, "no reviewer ran here");
});

test("W1-T15439 a recorded decision for a moved head is refused before any claim", async () => {
  const run = await postRecorded(record({ head_sha: "f".repeat(40) }));
  assert.match(run.result.verdictWithheld ?? "", /recorded decision judged ffffffffffff; the PR head is now 5439aaaabbbb/);
  // The head the request was hashed over moved too: the same refusal.
  const hashedElsewhere = await postRecorded(record({ request_head_sha: "e".repeat(40) }));
  assert.match(hashedElsewhere.result.verdictWithheld ?? "", /recorded decision judged eeeeeeeeeeee/);
  assert.deepEqual(statusPosts(hashedElsewhere.calls, "pending"), []);
  assert.deepEqual(statusPosts(run.calls, "pending"), [], "no pending claim was posted");
  assert.deepEqual(statusPosts(run.calls, "success"), []);
  assert.equal(run.ledger.some((row) => row.step === "review.post_refused"), true);
});

test("W1-T15439 a withheld recorded decision is refused before any claim", async () => {
  const run = await postRecorded(record({ withheld: "semantic reviewer did not finish" }));
  assert.match(run.result.verdictWithheld ?? "", /withheld where it was judged: semantic reviewer did not finish/);
  assert.deepEqual(statusPosts(run.calls, "pending"), []);
  assert.deepEqual(statusPosts(run.calls, "success"), []);
});

test("W1-T15439 a recorded decision judged by other reviewer code is refused when the change touches reviewer code", async () => {
  const material = await postRecorded(record(), { hostCode: "e".repeat(40), changed: ["src/lib/review.ts"] });
  assert.match(material.result.verdictWithheld ?? "", /touches reviewer code/);
  assert.deepEqual(statusPosts(material.calls, "success"), [], "no success is posted");
  const unreadable = await postRecorded(record(), { hostCode: "e".repeat(40), changed: undefined });
  assert.match(unreadable.result.verdictWithheld ?? "", /is unreadable/);
  const threw = await postRecorded(record(), { hostCode: "e".repeat(40), changed: "throws" });
  assert.match(threw.result.verdictWithheld ?? "", /is unreadable: bad object c0dec0de/);
  // The default reads the diff with git in this checkout, where neither fixture sha exists: unreadable, so refused.
  const realGit = await postRecorded(record(), { hostCode: "e".repeat(40), changed: "real git" });
  assert.match(realGit.result.verdictWithheld ?? "", /is unreadable: /);
  assert.deepEqual(statusPosts(realGit.calls, "success"), []);
  const stale = await postRecorded(record({ reviewer_code: { status: "stale", codeSha: CODE_SHA, reason: "origin/main moved" } }));
  assert.match(stale.result.verdictWithheld ?? "", /judged by stale reviewer code/);
});

test("W1-T15439 a recorded decision judged by reviewer code that differs only immaterially is posted", async () => {
  const run = await postRecorded(record(), { hostCode: "e".repeat(40), changed: ["docs/README.md"] });
  assert.equal(run.result.verdictWithheld, undefined, `withheld: ${run.result.verdictWithheld}`);
  assert.equal(run.result.state, "success");
});

test("W1-T15439 a recorded decision keeps this host's freshness, semantic and head-current guards", async () => {
  // Freshness: this host's own reviewer code is stale, so nothing it holds can be matched to the record.
  const stale = await postRecorded(record(), { hostStale: true });
  assert.match(stale.result.verdictWithheld ?? "", /this host's reviewer code is stale/);
  assert.deepEqual(statusPosts(stale.calls, "success"), []);
  // Semantic mode: under required semantic review a record whose reviewer never ran is withheld, as a local run is.
  const unjudged = await postRecorded(record({ reviewer_outcome: "not_attempted", reviewer_finding_text: null }),
    { requireSemanticReview: true });
  assert.match(unjudged.result.verdictWithheld ?? "", /required-semantic/);
  assert.equal(unjudged.ledger.some((row) => row.step === "review.semantic_incomplete"), true);
  assert.deepEqual(statusPosts(unjudged.calls, "success"), []);
  // Head still current: the PR moved after the start check, so the guarded post re-reads it and refuses.
  const moved = await postRecorded(record(), { headAtPost: "9".repeat(40) });
  assert.deepEqual(statusPosts(moved.calls, "success"), [], `a moved PR gets no success:\n${moved.calls.join("\n")}`);
  assert.equal(moved.ledger.some((row) => row.step === "review.posted" && row.state === "success"), false);
  assert.ok(moved.ledger.some((row) => row.step === "review.post_refused" && row.attempted_state === "success" &&
    /review input changed after this verdict started/.test(String(row.reason))), "the subject-freshness guard refused the post");
});

interface CommandRun { code: number; reviewArgs: Array<Record<string, unknown>>; posts: string[] }

/** One `rmd review 9439 --repo acme/remudero <extra>` through reviewCommand with the default record reader. */
async function postRecordCommand(extra: (recordPath: string) => readonly string[], write: (path: string) => void): Promise<CommandRun> {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15439-cmd-"));
  const recordPath = join(root, "pr-9439.json");
  write(recordPath);
  const posts: string[] = [];
  const reviewArgs: Array<Record<string, unknown>> = [];
  const host = { ...HOST, readHeadShaRest: unexpected };
  const pull = { number: 9439, state: "open", html_url: PR_URL, head: { sha: HEAD_SHA, ref: `run-${TASK_ID}-1` }, body: BODY };
  try {
    const code = await reviewCommand(host as never, "9439", ["--repo", "acme/remudero", ...extra(recordPath)], {
      resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }),
      fetchView: () => pull,
      loadConfig: () => ({ root: join(root, "config-root"), installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
      fetchHead: () => {},
      postReviewPending: async () => { posts.push("pending"); return { posted: true }; },
      postStatus: async () => { posts.push("status"); return { posted: true }; },
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE_SHA, originMainSha: CODE_SHA, advance: "none" }),
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
      runReview: async (args: Record<string, unknown>) => {
        reviewArgs.push(args);
        return { state: "success", headSha: HEAD_SHA, reviewerOutcome: "success", criteria: [], summary: "ok" };
      },
    } as never);
    return { code, reviewArgs, posts };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const postRecord = (path: string) => ["--post-record", path];
const writeRecord = (rec: ReviewDecisionRecord) => (path: string) => writeReviewDecisionRecord(path, rec);

test("W1-T15439 rmd review --post-record passes the record it read into the review run", async () => {
  const rec = record();
  const run = await postRecordCommand(postRecord, writeRecord(rec));
  assert.equal(run.reviewArgs.length, 1);
  assert.deepEqual(run.reviewArgs[0]!.recordedDecision, rec, "the record read for this PR's head and input digest");
  assert.notEqual(run.reviewArgs[0]!.shadow, true, "a post-record run is not a shadow");
});

test("W1-T15439 rmd review --post-record refuses an unreadable record and runs no review", async () => {
  const cases: Array<[string, (path: string) => void]> = [
    ["missing", () => {}],
    ["not JSON", (path) => writeFileSync(path, "{not json")],
    ["unknown key", (path) => writeFileSync(path, JSON.stringify({ ...record(), extra: 1 }))],
    // A record that answers another request: hashed over another body (input digest), or for another PR head.
    ["other input digest", writeRecord(record({}, `v2:${"a".repeat(64)}`))],
    ["other head", writeRecord(record({ head_sha: "f".repeat(40), request_head_sha: "f".repeat(40) }))],
  ];
  for (const [name, write] of cases) {
    const run = await postRecordCommand(postRecord, write);
    assert.equal(run.code, 1, name);
    assert.deepEqual(run.reviewArgs, [], name);
    assert.deepEqual(run.posts, [], name);
  }
});

test("W1-T15439 rmd review --post-record refuses to run with a shadow or --record-only", async () => {
  for (const extra of [(path: string) => [...postRecord(path), "--reviewer-shadow"],
    (path: string) => [...postRecord(path), "--record-only", `${path}.out`]]) {
    const run = await postRecordCommand(extra, writeRecord(record()));
    assert.equal(run.code, 1, extra("x").join(" "));
    assert.deepEqual(run.reviewArgs, [], extra("x").join(" "));
    assert.deepEqual(run.posts, [], extra("x").join(" "));
  }
});
