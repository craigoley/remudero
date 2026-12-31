import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { CROSS_LAB_REVIEWER_STEP } from "#src/lib/review-cross-lab.js";
import { readReviewDecisionRecord, reviewDecisionRecord, writeReviewDecisionRecord, type ShadowReviewResult } from "#src/lib/review-record.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const CODE = "c".repeat(40);
const JUDGE_HOST = "judging-host";
const PR = "https://github.com/acme/remudero/pull/7";
const BODY = "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n";
const REQUEST = { owner: "acme", repo: "remudero", prNumber: 7, headSha: HEAD, inputDigest: reviewInputDigest(HEAD, BODY) };
const VERDICT: ShadowReviewResult = {
  state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [], summary: "fixture review complete",
  testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
};
const POSTER_PREFERENCE = {
  author_labs: ["openai"], sources: ["co-author"], exclude_providers: ["codex"], reviewer_exclude_providers: ["codex"],
  reviewer_credits_lane: true, reason: "openai wrote this pull request (co-author); prefers a reviewer that is not codex",
};
const POSTER_CO_AUTHORS = ["Codex <noreply@openai.com>"];

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

const HOST: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined,
  attributeWorkerStreamEvent: unexpected,
  ledgeredNonDispatchSpawn: unexpected,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: unexpected,
  readMainPlanTreeSha: unexpected,
  realDeps: unexpected,
  reviewWorktreeAsync: { fetch: unexpected, addWorktree: unexpected, revParseHead: unexpected },
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: unexpected,
  reviewSubjectGit: unexpected,
};

async function review(root: string, flags: string[], coAuthors: string[] = []) {
  const code = await reviewCommand(HOST, "7", ["--repo", "acme/remudero", ...flags], {
    resolveOwnerRepo: () => REQUEST,
    fetchView: () => ({ number: 7, state: "open", html_url: PR, body: BODY,
      head: { sha: HEAD, ref: "feature-branch" }, base: { sha: "b".repeat(40), ref: "main" } }),
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
    fetchHead: () => {},
    readCoAuthors: async () => coAuthors,
    loadedCodeSha: () => CODE,
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    rereadHeadSha: () => HEAD,
    postReviewPending: async () => ({ posted: true }),
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    runReview: async ({ recordedDecision }) => recordedDecision === undefined ? VERDICT : {
      ...recordedDecision.verdict, headSha: recordedDecision.head_sha, reviewerOutcome: recordedDecision.reviewer_outcome,
    },
  });
  assert.equal(code, 0);
}

function crossLabFields(root: string) {
  const rows = readLedgerLines(ledgerPathFor({ root })).filter((line) => line.step === CROSS_LAB_REVIEWER_STEP);
  assert.equal(rows.length, 1);
  const { ts, run_id, task_id, lane, step, head_sha, pr_url, host, actor, actor_pid, ...fields } = rows[0]!;
  assert.equal(head_sha, HEAD);
  assert.equal(pr_url, PR);
  return fields;
}

async function postFromJudge(t: TestContext) {
  const judge = ownedFixtureDir(t, "t19675-judge").dir;
  const poster = ownedFixtureDir(t, "t19675-poster").dir;
  appendLedger(ledgerPathFor({ root: judge }), {
    step: "pr.head_provider", run_id: "writer", task_id: "PR-7", pr_url: PR, head_sha: HEAD,
    provider: "claude", source: "implement", availability: "known",
  });
  const judgePath = join(judge, "decision.json");
  await review(judge, ["--record-only", judgePath]);
  const read = readReviewDecisionRecord(judgePath, REQUEST);
  assert.ok(read.ok, JSON.stringify(read));
  const posterPath = join(poster, "decision.json");
  writeReviewDecisionRecord(posterPath, { ...read.record, recorded_host: JUDGE_HOST });
  await review(poster, ["--post-record", posterPath]);
  return crossLabFields(poster);
}

async function postLegacy(t: TestContext, nullSteering = false) {
  const root = ownedFixtureDir(t, "t19675-legacy").dir;
  const path = join(root, "decision.json");
  const record = reviewDecisionRecord({ result: VERDICT, prUrl: PR, request: REQUEST, taskId: "PR-7",
    reviewerCode: { status: "fresh", codeSha: CODE }, now: new Date("2026-12-30T00:00:00Z"), host: "older-judge" });
  writeReviewDecisionRecord(path, nullSteering ? { ...record, reviewer_steering: null } : record);
  await review(root, ["--post-record", path], POSTER_CO_AUTHORS);
  return crossLabFields(root);
}

test("W1-T19675 criterion 1: a posted recorded decision logs the judge's reviewer exclusion on its cross-lab row", async (t) => {
  const { posting_host_view, ...judgeView } = await postFromJudge(t);
  assert.deepEqual(judgeView, {
    author_labs: ["anthropic"], sources: ["exact-head", "head-claim"], exclude_providers: ["claude"],
    reviewer_exclude_providers: ["claude"], reviewer_credits_lane: true,
    reason: "anthropic wrote this pull request (exact-head, head-claim); prefers a reviewer that is not claude",
    steered_by: "judge", judge_host: JUDGE_HOST,
  });
});

test("W1-T19675 criterion 2: the cross-lab row keeps the posting host's own view beside the judge's", async (t) => {
  const row = await postFromJudge(t);
  assert.deepEqual(row.posting_host_view, {
    author_labs: [], exclude_providers: [], reviewer_exclude_providers: [], reason: "no writer of this pull request is known",
  });
});

test("W1-T19675 criterion 3: a posted decision with no judge steering names its row as the posting host's own", async (t) => {
  assert.equal((await postLegacy(t)).steered_by, "posting-host");
});

test("W1-T19675 criterion 4: a posted decision with no judge steering keeps the posting host's own exclusion values", async (t) => {
  for (const nullSteering of [false, true]) {
    assert.deepEqual(await postLegacy(t, nullSteering), { ...POSTER_PREFERENCE, steered_by: "posting-host" });
  }
});

test("W1-T19675 criterion 5: a review that is not a recorded post ledgers its own cross-lab row with no steered_by field", async (t) => {
  const root = ownedFixtureDir(t, "t19675-direct").dir;
  await review(root, [], POSTER_CO_AUTHORS);
  assert.deepEqual(crossLabFields(root), POSTER_PREFERENCE);
});
