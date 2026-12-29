import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { originWithClone } from "#test/helpers/git-repo.js";
import { test } from "node:test";
import { writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { realWriteAtomicIo, writeAtomic, type WriteAtomicIo } from "#src/lib/fs-race-safe.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readRequiredStatusCheckContextsAsync } from "#src/lib/status.js";
import {
  REVIEW_ENGINE_REVISION,
  claimReviewDecision,
  lastReviewDecisionTerminal,
  postReviewStatusGuarded,
  reviewDecisionDigest,
  type ReviewEvaluatorProvenance,
  type ReviewState,
  type ReviewVerdict,
} from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runFixRung, type ReviewRunResult } from "#test/helpers/run-task-test.js";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import type { WorkerResult } from "#src/lib/worker.js";

const PR = "https://github.com/o/r/pull/7";
const TASK = "W1-T2722";
const HEAD = "abcdef1234567890";
const provenance = (sessionId: string): ReviewEvaluatorProvenance => ({
  provider: "codex",
  requestedModel: "gpt-5.6-sol",
  servedModel: "gpt-5.6-sol-2026-08-31",
  effort: "high",
  sessionId,
});
// W1-T4226: the fix rung reads the live PR body after its strike; hand it one through the
// `fetchPrBody` seam instead of letting the shared stub refuse a real PR-body read.
const fetchPrBody = async (prUrl: string): Promise<string> => `PR body for ${prUrl}`;
const verdict = (state: ReviewState): ReviewVerdict => ({
  state,
  criteria: [],
  testTheater: false,
  summary: state,
  floorDegraded: false,
  capped: false,
  keywordOnly: false,
  planOnly: false,
});
const digestInput = {
  headSha: HEAD,
  diff: "diff --git a/a.ts b/a.ts\n+export const a = 1;\n",
  report: "Implemented and validated.",
  body: "PR body",
  acceptance: [{ claim: "works", proof: "unit test: test/a.test.ts" }],
  declaredFiles: ["src/a.ts", "test/a.test.ts"],
};

test("a replay restores a final review displaced by pending, but never overwrites a conflicting final status", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-review-status-replay-"));
  let restoreIdentity = (): void => {};
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const digest = reviewDecisionDigest(digestInput);
    appendLedger(ledgerPath, {
      run_id: "original", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
      review_decision_digest: digest, state: "success", decision_verdict: verdict("success"),
    });
    let current: ReviewState | undefined = "pending";
    const posts: ReviewState[] = [];
    // Explicit publisher provenance: an unpinned review context (null app_id) and a server-attributed creator,
    // so the replay guard reads its evidence from the fixture instead of reaching for live GitHub.
    const savedIdentity = process.env.REMUDERO_REVIEWER_LOGIN;
    delete process.env.REMUDERO_REVIEWER_LOGIN;
    restoreIdentity = () => {
      if (savedIdentity === undefined) delete process.env.REMUDERO_REVIEWER_LOGIN;
      else process.env.REMUDERO_REVIEWER_LOGIN = savedIdentity;
    };
    const fetchPublisher = async (): Promise<unknown> => ({ contexts: [], checks: [{ context: "remudero-review", app_id: null }] });
    const options = {
      readReviewStatusHistory: async () => ({ kind: "readable" as const, failures: [] }),
      fetchPublisher,
      // Every terminal-posting caller injects status.ts's reader (review.ts cannot import it: a cycle).
      readRequiredContexts: readRequiredStatusCheckContextsAsync,
      owner: "o", repo: "r", sha: HEAD, state: "success" as const, taskId: TASK,
      evidence: "executed" as const, ledgerPath, runId: "replay", prUrl: PR,
      reviewDecisionDigest: digest, fetchLifecycle: () => ({ merged: false, closed: false }),
      fetchCurrentStatus: () => current === undefined ? undefined : { state: current, posterLogin: "remudero-reviewer", posterType: "User" },
      post: ({ state }: { state: ReviewState }) => { posts.push(state); current = state; },
    };
    const restored = await postReviewStatusGuarded(options);
    assert.equal(restored.posted, true, "the live pending status must be replaced by the proven final decision");
    assert.deepEqual(posts, ["success"]);

    const confirmed = await postReviewStatusGuarded(options);
    assert.equal(confirmed.replayed, true, "a matching live final status needs no extra post");
    assert.deepEqual(posts, ["success"]);

    current = undefined;
    const absent = await postReviewStatusGuarded(options);
    assert.equal(absent.posted, true, "a missing live context also needs restoration");
    assert.deepEqual(posts, ["success", "success"]);

    current = "failure";
    const conflict = await postReviewStatusGuarded(options);
    assert.equal(conflict.posted, false, "a different final status requires investigation");
    assert.match(conflict.reason ?? "", /conflicting terminal status/);
    assert.deepEqual(posts, ["success", "success"]);

    const unreadable = await postReviewStatusGuarded({ ...options, fetchCurrentStatus: () => { throw new Error("transport down"); } });
    assert.equal(unreadable.posted, false);
    assert.match(unreadable.reason ?? "", /could not verify the live/);
    assert.equal(readLedgerLines(ledgerPath).filter((line) => line.step === "review.post_refused").length, 2);
  } finally {
    restoreIdentity();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T2722: the decision digest covers every material input and excludes operational/model-sample churn", () => {
  const base = reviewDecisionDigest(digestInput);
  const changes = [
    { ...digestInput, headSha: "different" },
    { ...digestInput, diff: digestInput.diff + "+const baseMoved = true;\n" },
    { ...digestInput, report: "different report bytes" },
    { ...digestInput, body: "edited body" },
    { ...digestInput, acceptance: [{ claim: "changed criterion", proof: "unit test: test/a.test.ts" }] },
    { ...digestInput, declaredFiles: [...digestInput.declaredFiles, "src/b.ts"] },
    { ...digestInput, policyRevision: "review-policy-v2" },
    { ...digestInput, engineRevision: `${REVIEW_ENGINE_REVISION}-next` },
  ];
  for (const changed of changes) assert.notEqual(reviewDecisionDigest(changed), base);
  assert.equal(
    reviewDecisionDigest({ ...digestInput, comments: ["new"], labels: ["queue"], scheduledAt: "later", semanticSample: "random" } as never),
    base,
  );
});

test("W1-T2722: one decision has one atomic owner; a completed terminal is replayed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-claim-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const digest = reviewDecisionDigest(digestInput);
  try {
    const owner = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest });
    assert.equal(owner.kind, "owned");
    const loser = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest });
    assert.deepEqual(loser, { kind: "in_flight" });
    if (owner.kind === "owned") owner.release();

    appendLedger(ledgerPath, {
      run_id: "review-1", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
      state: "failure", review_decision_digest: digest, decision_verdict: verdict("failure"),
      reviewer_outcome: "reviewer_completed", evaluator_provenance: provenance("session-a"),
    });
    const replay = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest });
    assert.equal(replay.kind, "replay");
    if (replay.kind === "replay") {
      assert.equal(replay.terminal.state, "failure");
      assert.equal(replay.terminal.evaluatorProvenance.sessionId, "session-a");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T3835: an exact-head checkout reopens only a prior CAPPED keyword-only terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-degraded-retry-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const digest = reviewDecisionDigest(digestInput);
  const cappedKeywordOnly: ReviewVerdict = {
    ...verdict("success"),
    criteria: [{ claim: "proof runs", proof: "unit test: test/review.test.ts", met: true, reason: "keyword match", proof_exec: "not_executable" }],
    capped: true,
    keywordOnly: true,
  };
  const executedPass: ReviewVerdict = {
    ...cappedKeywordOnly,
    summary: "executed",
    capped: false,
    keywordOnly: false,
    criteria: [{ ...cappedKeywordOnly.criteria[0]!, reason: "proof passed", proof_exec: "executed_pass" }],
  };
  try {
    appendLedger(ledgerPath, {
      run_id: "degraded", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
      review_decision_digest: digest, decision_verdict: cappedKeywordOnly,
    });
    const unavailable = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest });
    assert.equal(unavailable.kind, "replay", "without an exact-head checkout the terminal remains final");

    const retry = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest, headCheckoutDir: "/exact/pr-head" });
    assert.equal(retry.kind, "owned");
    assert.equal(retry.reopenedDegradedTerminal, true);
    let proofExecutions = 0;
    if (retry.kind === "owned") {
      proofExecutions++;
      const posted: string[] = [];
      const status = await postReviewStatusGuarded({
        readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
        owner: "o", repo: "r", sha: HEAD, state: "success", taskId: TASK, evidence: "executed",
        ledgerPath, runId: "executed", prUrl: PR, reviewDecisionDigest: digest,
        reopenedDegradedTerminal: retry.reopenedDegradedTerminal,
        fetchLifecycle: () => ({ merged: false, closed: false }),
        post: ({ state }) => void posted.push(state),
      });
      assert.equal(status.posted, true, "the recovered executed verdict may replace the degraded terminal");
      assert.deepEqual(posted, ["success"]);
      appendLedger(ledgerPath, {
        run_id: "executed", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
        review_decision_digest: digest, decision_verdict: executedPass,
      });
      retry.release();
    }
    const completed = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest, headCheckoutDir: "/exact/pr-head" });
    assert.equal(proofExecutions, 1);
    assert.equal(completed.kind, "replay", "the executed terminal remains replayed after recovery");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T3835: malformed-proof and plan-only CAPPED terminals stay replayed", async () => {
  for (const [label, planOnly] of [["malformed", false], ["plan-only", true]] as const) {
    const dir = mkdtempSync(join(tmpdir(), `rmd-decision-${label}-`));
    const ledgerPath = join(dir, "ledger.ndjson");
    const digest = reviewDecisionDigest({ ...digestInput, diff: `diff --git a/${label} b/${label}\n` });
    try {
      appendLedger(ledgerPath, {
        run_id: label, task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
        review_decision_digest: digest,
        decision_verdict: { ...verdict("success"), capped: true, keywordOnly: false, planOnly },
      });
      const claim = await claimReviewDecision({ ledgerPath, taskId: TASK, prUrl: PR, digest, headCheckoutDir: "/exact/pr-head" });
      assert.equal(claim.kind, "replay", `${label} CAPPED evidence is not a degraded keyword-only terminal`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

async function conflictCase(priorState: ReviewState, attemptedState: ReviewState): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-conflict-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const digest = reviewDecisionDigest(digestInput);
  const posted: string[] = [];
  try {
    appendLedger(ledgerPath, {
      run_id: "review-prior", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
      state: priorState, review_decision_digest: digest, decision_verdict: verdict(priorState),
      reviewer_outcome: "reviewer_completed", evaluator_provenance: provenance("session-prior"),
    });
    const result = await postReviewStatusGuarded({
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      owner: "o", repo: "r", sha: HEAD, state: attemptedState, taskId: TASK, evidence: "executed",
      ledgerPath, runId: "review-attempt", prUrl: PR, reviewDecisionDigest: digest,
      evaluatorProvenance: provenance("session-attempt"), fetchLifecycle: () => ({ merged: false, closed: false }),
      post: ({ state }) => void posted.push(state),
    });
    assert.equal(result.posted, true);
    assert.equal(result.conflict, true);
    assert.equal(result.effectiveState, "failure");
    assert.deepEqual(posted, ["failure"], "the conflict hold is posted; neither evaluator wins");
    const conflict = readLedgerLines(ledgerPath).find((line) => line.step === "review.verdict_conflict");
    assert.equal(conflict?.prior_state, priorState);
    assert.equal(conflict?.attempted_state, attemptedState);
    assert.equal((conflict?.prior_evaluator as Record<string, unknown>)?.sessionId, "session-prior");
    assert.equal((conflict?.attempted_evaluator as Record<string, unknown>)?.sessionId, "session-attempt");
    const serialized = JSON.stringify(conflict);
    for (const forbidden of ["credential", "prompt", "transcript", "auth.json"]) assert.doesNotMatch(serialized, new RegExp(forbidden, "i"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T2722: failure then success on one decision becomes a conflict hold", () => conflictCase("failure", "success"));
test("W1-T2722: success then failure on one decision becomes a conflict hold", () => conflictCase("success", "failure"));

test("W1-T2722: a failed conflict-hold post is not reported as posted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-conflict-post-failed-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const digest = reviewDecisionDigest(digestInput);
  try {
    appendLedger(ledgerPath, {
      run_id: "prior", task_id: TASK, step: "review.posted", pr_url: PR,
      review_decision_digest: digest, decision_verdict: verdict("success"),
    });
    const result = await postReviewStatusGuarded({
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      owner: "o", repo: "r", sha: HEAD, state: "failure", taskId: TASK, evidence: "executed",
      ledgerPath, runId: "attempt", prUrl: PR, reviewDecisionDigest: digest,
      fetchLifecycle: () => ({ merged: false, closed: false }), post: () => { throw new Error("offline"); },
    });
    assert.equal(result.posted, false);
    assert.equal(result.conflict, true);
    assert.ok(readLedgerLines(ledgerPath).some((line) => line.step === "review.post_failed"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T2722: a changed decision digest is posted normally", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-changed-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const oldDigest = reviewDecisionDigest(digestInput);
  const newDigest = reviewDecisionDigest({ ...digestInput, body: "corrected body" });
  const posted: string[] = [];
  try {
    appendLedger(ledgerPath, {
      run_id: "old", task_id: TASK, step: "review.posted", pr_url: PR, head_sha: HEAD,
      state: "failure", review_decision_digest: oldDigest, decision_verdict: verdict("failure"),
      reviewer_outcome: "reviewer_completed", evaluator_provenance: provenance("old-session"),
    });
    const result = await postReviewStatusGuarded({
      readReviewStatusHistory: async () => ({ kind: "readable", failures: [] }),
      owner: "o", repo: "r", sha: HEAD, state: "success", taskId: TASK, evidence: "executed",
      ledgerPath, runId: "new", prUrl: PR, reviewDecisionDigest: newDigest,
      evaluatorProvenance: provenance("new-session"), fetchLifecycle: () => ({ merged: false, closed: false }),
      post: ({ state }) => void posted.push(state),
    });
    assert.deepEqual(result, { posted: true });
    assert.deepEqual(posted, ["success"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T2722: production claims before spawn, replays before post/comment, and handles conflicts before fixed", () => {
  const source = readFileSync(new URL("../src/cli/commands/review.ts", import.meta.url), "utf8");
  const reviewStart = source.indexOf("async function runReview(");
  const reviewEnd = source.indexOf("\n}\n", reviewStart) + 3;
  const reviewBody = source.slice(reviewStart, reviewEnd);
  const claimAt = reviewBody.indexOf("claimReviewDecision({");
  const replayAt = reviewBody.indexOf('decisionClaim.kind === "replay"');
  // W1-T2829 seamed this call site to `(args.reviewerSpawnWorker ?? spawnWorker)({`, so the bare
  // `spawnWorker({` literal this once searched for no longer exists and `indexOf` returned -1 —
  // which read as "the claim is not before the spawn" while the ordering was in fact unchanged.
  // Match the CALL rather than one spelling of the callee: direct, injected and assignment-
  // ledgered defaults all open the same spawn argument object. Asserted >= 0 first, so a
  // future rename fails loudly instead of silently comparing against -1.
  const spawnAt = reviewBody.search(/\b(?:spawnWorker|reviewerSpawnWorker)\)?\(\{/);
  assert.ok(spawnAt >= 0, "the reviewer spawn call site must still be findable in runReview's body");
  assert.ok(claimAt >= 0 && claimAt < spawnAt);
  assert.ok(replayAt > claimAt && replayAt < reviewBody.indexOf("postReviewStatusGuarded({"));
  assert.ok(replayAt < reviewBody.indexOf("postReviewCommentGuarded(prUrl"));
  assert.match(reviewBody, /review_decision_digest: decisionDigest/);
  assert.match(reviewBody, /decision_verdict: verdict/);

  // The runFixRung half of this test asserted, by `indexOf` position, that the conflict divert
  // appeared before the `outcome: "fixed"` return. Source position is not reachability: it would
  // read identically whether the divert were reachable or dead, and inverting one condition into a
  // guard clause breaks it while making the behaviour stricter. The obligation is proven by
  // driving the real function instead — see the conflict-hold test below and its falsifier.
});

test("W1-T19945 criterion 2: a conflicting computed success is held at failure and escalates once on a fixture checkout", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-fix-rung-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const opened: Array<{ title: string; body: string }> = [];
  let spawnCalls = 0;
  let reviewCalls = 0;
  const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 100, contextBudget: 120000 };
  const issues: IssueGateway = {
    create(title, body) {
      opened.push({ title, body });
      return "https://github.com/o/r/issues/2722";
    },
  };
  const worker: WorkerResult = {
    sessionId: "fix-session",
    costUsd: 0,
    numTurns: 1,
    text: "computed success after the fix",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "sonnet",
    effort: "medium",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
  };
  const initialReview: ReviewRunResult = {
    ...verdict("failure"),
    criteria: [{ claim: "production is wired", proof: "unit test", met: false, reason: "missing", proof_exec: "executed_fail" }],
    headSha: "prior-head",
    reviewerOutcome: "reviewer_completed",
  };
  // All deterministic criteria passed, which is the computed-success shape. runReview has already
  // converted the contradictory terminal into the effective failure returned to its caller.
  const conflictReview: ReviewRunResult = {
    ...verdict("failure"),
    criteria: [{ claim: "production is wired", proof: "unit test", met: true, floorMet: true, reason: "passed", proof_exec: "executed_pass" }],
    summary: "conflicting success held at failure",
    headSha: "fixed-head",
    reviewerOutcome: "reviewer_completed",
    reviewDecisionDigest: "v1:conflicting-decision",
    decisionDisposition: "conflict",
    evaluatorProvenance: provenance("conflicting-session"),
  };

  try {
    const { clone } = originWithClone(join(dir, "checkout"), { scope: t });
    const worktreePath = clone.dir;
    const outcome = await runFixRung({
      taskId: TASK,
      runId: `${TASK}-run`,
      task: { id: TASK, title: "content-address review decisions" },
      prUrl: PR,
      branch: `run-${TASK}-1`,
      worktreePath,
      initialSessionId: "implement-session",
      mount,
      settingsFile: join(dir, "settings.json"),
      config: {} as Config,
      budgetUsd: 10,
      strikeCap: 2,
      initialReview,
      reviewBase: { owner: "o", repo: "r", headCheckoutDir: worktreePath, reviewerMount: mount },
      deps: {
        spawn: async () => {
          spawnCalls++;
          return worker;
        },
        waitForCiGreen: async () => "green",
        runReview: async () => {
          reviewCalls++;
          return conflictReview;
        },
        push: () => {},
        issues,
        ledgerPath,
        log: (step, extra) => events.push({ step, extra }),
        say: () => {},
        account: (result) => result,
        fetchPrBody,
      },
    });

    assert.equal(outcome.outcome, "escalated");
    assert.equal(outcome.reason, "review_decision_conflict");
    assert.equal(outcome.review.state, "failure", "the effective result cannot become success");
    assert.equal(outcome.strikes, 1);
    assert.equal(spawnCalls, 1);
    assert.equal(reviewCalls, 1);
    assert.equal(opened.length, 1, "the conflict escalates exactly once");
    assert.match(opened[0].body, /v1:conflicting-decision/);
    assert.match(opened[0].body, /gpt-5\.6-sol-2026-08-31/);
    assert.equal(events.filter((event) => event.step === "review.decision_conflict_escalated").length, 1);
    assert.equal(events.filter((event) => event.step === "fix.resolved").length, 0);
    assert.equal(events.filter((event) => event.step === "automerge.armed").length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T2722: terminal reader ignores a different digest", () => {
  const terminal = lastReviewDecisionTerminal([
    { step: "review.posted", task_id: TASK, pr_url: PR, review_decision_digest: "other", decision_verdict: verdict("success") },
  ], TASK, PR, reviewDecisionDigest(digestInput));
  assert.equal(terminal, undefined);
});

test("W1-T19945 criterion 3: only the conflict disposition takes the conflict path on a fixture checkout", async (t) => {
  // The conflict-hold test above proves the conflict path fires. It cannot, on its own, show that
  // the DISPOSITION is what fires it — every assertion there would also pass on a rung that
  // escalated unconditionally. This varies that one field and nothing else.
  const dir = mkdtempSync(join(tmpdir(), "rmd-decision-fix-rung-control-"));
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const opened: Array<{ title: string; body: string }> = [];
  const mount: Mount = { model: "sonnet", effort: "medium", maxTurns: 100, contextBudget: 120000 };
  const issues: IssueGateway = {
    create(title, body) {
      opened.push({ title, body });
      return "https://github.com/o/r/issues/2722";
    },
  };
  const worker: WorkerResult = {
    sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
  const initialReview: ReviewRunResult = {
    ...verdict("failure"),
    criteria: [{ claim: "production is wired", proof: "unit test", met: false, reason: "missing", proof_exec: "executed_fail" }],
    headSha: "prior-head",
    reviewerOutcome: "reviewer_completed",
  };
  // IDENTICAL to the conflict fixture above except `decisionDisposition`.
  const computedReview: ReviewRunResult = {
    ...verdict("failure"),
    criteria: [{ claim: "production is wired", proof: "unit test", met: true, floorMet: true, reason: "passed", proof_exec: "executed_pass" }],
    summary: "no conflict — an ordinary recomputed verdict",
    headSha: "fixed-head",
    reviewerOutcome: "reviewer_completed",
    reviewDecisionDigest: "v1:conflicting-decision",
    decisionDisposition: "computed",
    evaluatorProvenance: provenance("conflicting-session"),
  };

  try {
    const { clone } = originWithClone(join(dir, "checkout"), { scope: t });
    const worktreePath = clone.dir;
    const outcome = await runFixRung({
      taskId: TASK,
      runId: `${TASK}-run`,
      task: { id: TASK, title: "content-address review decisions" },
      prUrl: PR,
      branch: `run-${TASK}-1`,
      worktreePath,
      initialSessionId: "implement-session",
      mount,
      settingsFile: join(dir, "settings.json"),
      config: {} as Config,
      budgetUsd: 10,
      strikeCap: 2,
      initialReview,
      reviewBase: { owner: "o", repo: "r", headCheckoutDir: worktreePath, reviewerMount: mount },
      deps: {
        spawn: async () => worker,
        waitForCiGreen: async () => "green",
        runReview: async () => computedReview,
        push: () => {},
        issues,
        ledgerPath: join(dir, "ledger.ndjson"),
        log: (step, extra) => events.push({ step, extra }),
        say: () => {},
        account: (result) => result,
        fetchPrBody,
      },
    });

    assert.notEqual(outcome.reason, "review_decision_conflict", "only the conflict disposition may take the conflict path");
    assert.equal(events.filter((event) => event.step === "review.decision_conflict_escalated").length, 0);
    assert.equal(opened.filter((issue) => /conflicting terminal review verdicts/.test(issue.body)).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const EARLIER = '{"earlier":"decision"}\n';
const noSpace = (): never => {
  throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
};

/** A record-only write over an earlier decision, through the real atomic write with `io` laid over it. */
async function retryOverEarlierDecision(io: Partial<WriteAtomicIo>) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cleanup-refusal-"));
  const path = join(dir, "pr-7.json");
  writeFileSync(path, EARLIER);
  const rows: Record<string, unknown>[] = [];
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  try {
    const code = await writeRecordOnlyReview({
      path, result: { ...verdict("success"), headSha: HEAD, reviewerOutcome: "reviewer_completed" }, prUrl: PR,
      owner: "o", repo: "r", prNumber: 7, taskId: TASK, inputDigest: "v2:new-request", hashedHeadSha: HEAD,
      freshness: () => ({ status: "unreadable", reason: "fixture" }), log: (_step, extra = {}) => void rows.push(extra),
      exit: { as: () => {} },
      write: (p, record) => void writeAtomic(p, JSON.stringify(record), { io: { ...realWriteAtomicIo, ...io } }),
    });
    assert.equal(code, 1);
    assert.equal(rows.length, 1);
    return { path, row: rows[0]!, errors, files: readdirSync(dir), earlier: existsSync(path) ? readFileSync(path, "utf8") : undefined };
  } finally {
    console.error = realError;
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T15922: cleanup refusal names the leftover path and the cleanup error", async () => {
  for (const code of ["EACCES", "EPERM", "EROFS"]) {
    let stage = "";
    const { row, errors } = await retryOverEarlierDecision({
      writeFileSync: (p) => void (stage = p),
      renameSync: noSpace,
      rmSync: () => { throw new Error(`${code}: unlink refused`); },
    });
    const refusal = String(row.cleanup_refusal);
    assert.match(refusal, /^cleanup refused: /);
    assert.ok(refusal.includes(stage) && refusal.includes(`${code}: unlink refused`), refusal);
    assert.equal(row.leftover_stage, stage);
    assert.ok(errors.some((e) => e.includes(refusal)), errors.join("\n"));
  }
});

test("W1-T15922: cleanup refusal leaves the protected earlier decision intact", async () => {
  // The stage is really written; rename and removal are then refused, in the shape Node's `rm` words it, for every uid.
  const refused: string[] = [];
  const deny = (target: string): never => {
    throw Object.assign(new Error(`EACCES, Permission denied: '${target}'`), { code: "EACCES" });
  };
  const { path, row, files, earlier } = await retryOverEarlierDecision({
    renameSync: (_from, to) => deny(to),
    rmSync: (target) => { refused.push(target); deny(target); },
  });
  assert.equal(earlier, EARLIER);
  assert.equal(files.length, 2, "the earlier decision and the protected stage both stay");
  assert.deepEqual(refused, [row.leftover_stage], "cleanup only ever targets the stage, never the earlier decision");
  assert.match(String(row.cleanup_refusal), /^cleanup refused: .*EACCES/);
  assert.ok(String(row.cleanup_refusal).includes(String(row.leftover_stage)));
  assert.ok(String(row.cleanup_refusal).includes(`earlier decision at ${path} was left in place`));
});

test("W1-T15922: cleanup still removes an unprotected failed-write leftover", async () => {
  const { row, files, earlier } = await retryOverEarlierDecision({ renameSync: noSpace });
  assert.deepEqual(files, ["pr-7.json"]);
  assert.equal(earlier, EARLIER);
  assert.equal("leftover_stage" in row, false);
  assert.equal("cleanup_refusal" in row, false);
});

test("W1-T15922: a removal that fails for another reason is not called a cleanup refusal", async () => {
  const { row } = await retryOverEarlierDecision({
    renameSync: noSpace,
    rmSync: () => { throw new Error("EBUSY: stage held open"); },
  });
  assert.match(String(row.leftover_stage_error), /EBUSY/);
  assert.equal("cleanup_refusal" in row, false);
});
