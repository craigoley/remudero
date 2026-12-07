import assert from "node:assert/strict";
import test from "node:test";
import { reviewCommand, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { requiredSemanticRefusal } from "#src/lib/required-semantic-review.js";
import { classifyReviewOutcome, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { judgeReview } from "#src/lib/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/706";
const BODY = "Fixes the widget.";
const DIFF = [
  "diff --git a/src/lib/widget.ts b/src/lib/widget.ts",
  "--- a/src/lib/widget.ts",
  "+++ b/src/lib/widget.ts",
  "@@ -1 +1 @@",
  "-export const widget = 1;",
  "+export const widget = 2;",
  "",
].join("\n");

const UNATTEMPTED = { required: true, planOnly: false, outcome: "not_attempted", criteriaCount: 0, verdicts: [] };

test("W1-T14481 criterion 1: an untasked code PR without acceptance criteria posts a failure naming the remedy", async t => {
  const root = ownedFixtureDir(t, "untasked-no-criteria").dir;
  const view = {
    number: 706, html_url: PR, updated_at: "t", state: "open", body: BODY, head: { ref: "fix/no-task", sha: HEAD },
  };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api repos/", stdout: JSON.stringify(view) },
    { when: "pr diff", stdout: DIFF },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
  ], { parent: root, kind: "untasked-no-criteria" });
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  t.after(() => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
  });
  const unexpected = () => assert.fail("unexpected review dependency");
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
    JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: unexpected,
    ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(),
    materializeReviewWorktree: unexpected,
    readHeadShaRest: () => HEAD,
    readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: unexpected } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary,
    reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: unexpected,
    reviewSubjectGit: unexpected,
  };

  const code = await reviewCommand(host, "706", ["--repo", "craigoley/remudero"], {
    fetchView: () => view,
    fetchHead: () => undefined,
    readCoAuthors: async () => [],
    loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true" }) as Config,
    postReviewPending: async () => ({ posted: true }),
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    executionMode: "semantic",
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: HEAD, originMainSha: HEAD, advance: "none" }),
    runReview: args => runReview(host, {
      ...args,
      reviewerSpawnWorker: unexpected,
      readReviewReuseFacts: () => undefined,
      arm: unexpected,
      disarm: () => "not-armed",
    }),
  });

  const statuses = shim.calls().filter(call => call.includes("/statuses/"));
  assert.equal(code, 1);
  assert.equal(statuses.length, 1, statuses.join("\n"));
  assert.match(statuses[0]!, /state=failure/);
  assert.match(statuses[0]!, /Add Remudero-Task: or ## Acceptance/);
  assert.equal(requiredSemanticRefusal({ ...UNATTEMPTED, untasked: true }), undefined);
});

test("W1-T14481 criterion 2: admitting a bare no-criteria outcome reaches a failing floor and preserves other refusals", () => {
  const input: ReviewReplayInput = {
    stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 0, risk_present: false,
    budget_present: false, untasked: true, head_task_resolved: false, own_task_record_missing: false,
    reviewer_outcome: "not_attempted", verdict_lines: [],
  };
  assert.equal(classifyReviewOutcome(input).class, "posted");
  assert.equal(judgeReview([], { diff: DIFF, report: BODY }).state, "failure");
  for (const overrides of [{ untasked: false, risk_present: true, budget_present: true }, { criteria_count: 1 }]) {
    assert.deepEqual(classifyReviewOutcome({ ...input, ...overrides }),
      { class: "withheld", reason: "required-semantic-not_attempted" });
  }
  assert.equal(requiredSemanticRefusal(UNATTEMPTED), "required-semantic-not_attempted");
  assert.equal(requiredSemanticRefusal({ ...UNATTEMPTED, outcome: "success" }), "required-semantic-incomplete-verdicts");
});
