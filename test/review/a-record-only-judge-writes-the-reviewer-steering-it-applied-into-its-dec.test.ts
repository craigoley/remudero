import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { reviewInputDigest } from "#src/lib/review.js";
import {
  parseReviewDecisionRecord, readReviewDecisionRecord, reviewDecisionRecord, SHADOW_NO_PUBLICATION,
  writeReviewDecisionRecord, type ShadowReviewResult,
} from "#src/lib/review-record.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "c".repeat(40);
const BASE = "f".repeat(40);
const CODE = "d".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/7";
const BODY = "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n";
const REQUEST = { owner: "craigoley", repo: "remudero", prNumber: 7, headSha: HEAD, inputDigest: reviewInputDigest(HEAD, BODY) };
const RESULT: ShadowReviewResult = {
  state: "success", summary: "fixture review complete", criteria: [], headSha: HEAD, reviewerOutcome: "success",
  testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  verdictWithheld: SHADOW_NO_PUBLICATION,
};
const PREFERENCE = {
  author_labs: ["anthropic"], sources: ["co-author"], exclude_providers: ["claude"],
  reviewer_exclude_providers: ["claude"], reviewer_credits_lane: true,
  reason: "anthropic wrote this pull request (co-author); prefers a reviewer that is not claude",
};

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

function recordWithoutSteering() {
  return reviewDecisionRecord({ result: RESULT, prUrl: PR, request: REQUEST, taskId: "PR-7",
    reviewerCode: { status: "fresh", codeSha: CODE }, now: new Date("2026-12-30T00:00:00Z") });
}

test("W1-T19674 criterion 1: a decision record written with a judge's steering carries it as reviewer_steering", async (t) => {
  const cases = [
    { flags: [], expected: PREFERENCE },
    { flags: ["--exclude-provider", "codex"], expected: {
      ...PREFERENCE, exclude_providers: [], reviewer_exclude_providers: ["codex"], reviewer_credits_lane: false,
      reason: "keeps the caller's exclusion (codex)",
    } },
  ];
  for (const { flags, expected } of cases) {
    const { dir } = ownedFixtureDir(t, "t19674-command");
    const path = join(dir, "pr-7.json");
    const judges: Array<{ excludeProviders?: readonly string[]; crossLabExclusion?: boolean }> = [];
    const code = await reviewCommand(HOST, "7", ["--repo", "craigoley/remudero", "--record-only", path, ...flags], {
      resolveOwnerRepo: () => REQUEST,
      fetchView: () => ({ number: 7, state: "open", html_url: PR, body: BODY,
        head: { sha: HEAD, ref: "feature-branch" }, base: { sha: BASE, ref: "main" } }),
      loadConfig: () => ({ root: dir, installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
      fetchHead: () => {},
      readCoAuthors: async () => ["Claude <noreply@anthropic.com>"],
      loadedCodeSha: () => CODE,
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
      rereadHeadSha: () => HEAD,
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
      runReview: async (args) => { judges.push(args); return RESULT; },
    });
    assert.equal(code, 0);
    assert.equal(judges.length, 1);
    const judge = judges[0]!;
    assert.deepEqual(judge.excludeProviders, expected.reviewer_exclude_providers);
    assert.equal(judge.crossLabExclusion === true, expected.reviewer_credits_lane);
    const read = readReviewDecisionRecord(path, REQUEST);
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(read.record.reviewer_steering, expected);
  }
});

test("W1-T19674 criterion 2: a reviewer_steering object with an unnamed key is refused by name", () => {
  const text = JSON.stringify({ ...recordWithoutSteering(), reviewer_steering: { ...PREFERENCE, unexpected: true } });
  assert.deepEqual(parseReviewDecisionRecord(text, REQUEST), { ok: false, reason: "unknown field reviewer_steering.unexpected" });
});

test("W1-T19674 criterion 3: a decision record written with no steering has no reviewer_steering key", (t) => {
  const { dir } = ownedFixtureDir(t, "t19674-record");
  const path = join(dir, "pr-7.json");
  writeReviewDecisionRecord(path, recordWithoutSteering());
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, "utf8")), "reviewer_steering"), false);
});

test("W1-T19674 criterion 4: a decision record with no reviewer_steering field still parses and binds to its request", () => {
  const record = recordWithoutSteering();
  const text = JSON.stringify(record);
  assert.equal(Object.hasOwn(JSON.parse(text), "reviewer_steering"), false);
  assert.deepEqual(parseReviewDecisionRecord(text, REQUEST), { ok: true, record });
  const wrongRequest = { ...REQUEST, inputDigest: reviewInputDigest(HEAD, "edited PR body") };
  const read = parseReviewDecisionRecord(text, wrongRequest);
  assert.equal(read.ok, false);
  assert.match(read.reason, /the record answers another request: its review_input_digest/);
});

test("W1-T19674 criterion 5: a decision record with an unnamed top-level key is still refused by name", () => {
  const text = JSON.stringify({ ...recordWithoutSteering(), unexpected: true });
  assert.deepEqual(parseReviewDecisionRecord(text, REQUEST), { ok: false, reason: "unknown field unexpected" });
});
