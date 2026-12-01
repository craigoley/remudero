/**
 * W1-T15409: a re-review that disagrees with an earlier verdict on the same PR head and review input is not posted on
 * its own. While any criterion is tied, the sample is withheld (verdict-flip-tiebreak) so one more review runs; once a
 * majority exists for every criterion, the per-criterion majority is posted. MEASURED 2026-11-30: 31 same-code flips
 * across 560 multi-verdict (PR, head, input) groups in the core ledger union. Operator card, 2026-11-30 14:51Z.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import * as reviewCommand from "#src/cli/commands/review.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { classifyReviewOutcome, reviewReplayInputDigest, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import * as review from "#src/lib/review.js";
import * as health from "#src/lib/reviewer-health.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Criterion = { claim: string; proof: string };

// W1-T13785 #19691 (recorded 2026-11-19): an (a) FAIL, so the production review posts it on its first attempt.
const CRITERION: Criterion = {
  claim: "rmd approve of a public task the composition holds, while the ops catalog reads ok, handed a plan and as the host runs it, exits 1 with the held message and releases nothing",
  proof: "grep: W1-T13785 criterion 1 in test/an-operator-verdict-releases-a-parked-task.test.ts",
};
const CLAUSE = "The named test passes by expecting a loader exception for a public task naming an ops ID and its dependant. Both approve entry points stop before composition, so neither case returns the held message.";
const FAIL = `REVIEW_VERDICT 1: FAIL (a) ${CLAUSE}`;
const PASS = "REVIEW_VERDICT 1: PASS";
const CODE_DIFF = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+export const changed = true;\n`;

function reviewFixtureHost(head: string): reviewCommand.ReviewCommandHost {
  const unrelatedHostPort = (): never => { throw new Error("unexpected unrelated orchestration port"); };
  return {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined, attributeWorkerStreamEvent: unrelatedHostPort,
    ledgeredNonDispatchSpawn: unrelatedHostPort, lintPlanForReview: unrelatedHostPort,
    liveWorkerRunIds: new Set(), materializeReviewWorktree: unrelatedHostPort,
    readHeadShaRest: () => head, readMainPlanTreeSha: unrelatedHostPort,
    realDeps: () => ({ reviewWorktree: { fetch: unrelatedHostPort } }) as unknown as ReturnType<reviewCommand.ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary,
    reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: override => override!,
    reviewSubjectGit: unrelatedHostPort,
  };
}

const MOUNTS = {
  sonnet: { provider: "claude", model: "sonnet", served: "claude-sonnet-5-5" },
  sol: { provider: "codex", model: "gpt-6.2-sol", served: "gpt-6.2-sol" },
} as const;

/** The production review command over a real checkout with observable grep proof results. */
function reviewFixture(t: TestContext, criterion: Criterion, failingCriterion?: Criterion) {
  const repo = gitRepo({ scope: t, kind: "verdict-flip-review" });
  const criteria = failingCriterion ? [criterion, failingCriterion] : [criterion];
  const target = criterion.proof.replace(/^grep: .* in /, "");
  const marker = criterion.proof.replace(/^grep: (.*) in .*$/, "$1");
  mkdirSync(join(repo.dir, dirname(target)), { recursive: true });
  writeFileSync(join(repo.dir, target), `test("${marker}", () => {});\n`);
  if (failingCriterion) {
    const missingMarkerTarget = failingCriterion.proof.replace(/^grep: .* in /, "");
    mkdirSync(join(repo.dir, dirname(missingMarkerTarget)), { recursive: true });
    writeFileSync(join(repo.dir, missingMarkerTarget), "// The cited marker is absent.\n");
  }
  repo.git("add", ".");
  repo.git("commit", "-qm", "fixture proof");
  const head = repo.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/acme/remudero/pull/1";
  const shim = ghShim([
    { when: "pulls/1/reviews", stdout: "[]" },
    ...[1, 2].map(number => ({ when: `pulls/${number}`,
      stdout: JSON.stringify({ number, html_url: prUrl.replace(/1$/, String(number)), state: "open", merged_at: null, head: { ref: "b", sha: head } }) })),
    { when: "pr diff", stdout: CODE_DIFF(target) },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "/status", stdout: '{"statuses":[]}' },
    { when: "api ", stdout: "{}" },
  ], { kind: "verdict-flip-review", parent: ownedFixtureDir(t, "verdict-flip-gh").dir });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  const prompts: string[] = [];
  let rounds = 0;
  const drive = async (transcript: string, opts: {
    mount?: keyof typeof MOUNTS; ledger?: string; headRefName?: string; shadow?: boolean; inputBody?: string;
    readReviewStatusHistory?: review.ReviewStatusHistoryReader; report?: string; pr?: number; catalog?: "ops";
  } = {}) => {
    const mount = MOUNTS[opts.mount ?? "sol"];
    const ledgerPath = join(repo.dir, opts.ledger ?? "ledger.ndjson");
    const runId = `verdict-flip-${prompts.length}`;
    const subject = prUrl.replace(/1$/, String(opts.pr ?? 1));
    const run = () => reviewCommand.runReview(reviewFixtureHost(head), {
      owner: "acme", repo: "remudero", prUrl: subject, ...(opts.headRefName ? { headRefName: opts.headRefName } : {}),
      task: { id: "W1-T15409", files: [target], acceptance: criteria, catalog: opts.catalog },
      // A different implementation report is a new review decision on the SAME review input: a re-review sample.
      report: criteria.map(c => `${c.claim}\n${c.proof}`).join("\n") + (opts.report ?? `\nround ${++rounds}`),
      reviewInputBody: opts.inputBody ?? "the PR body the reviewer judges", shadow: opts.shadow, settingsFile: join(repo.dir, "settings.json"),
      config: { root: repo.dir, claudeBin: "/unused" },
      log: (step: string, extra: Record<string, unknown> = {}) => appendLedger(ledgerPath, {
        run_id: runId, task_id: "W1-T15409", step: health.reviewerShadowStep(step, opts.shadow === true), ...extra,
      }),
      say: () => {}, account: (worker: unknown) => worker, spawnReviewer: true, readReviewReuseFacts: () => undefined,
      landReviewFindings: async () => ({ landed: false, reason: "fixture" }),
      // Model the real status plus review comment posted by an earlier run. In particular, the first FAIL is
      // presented to the third-run majority PASS as a standing failure for this same head, input and reviewer code.
      readReviewStatusHistory: opts.readReviewStatusHistory ?? (async () => {
        const priorFailure = posted(readLedgerLines(ledgerPath)).findLast(row => row.state === "failure" && row.pr_url === subject);
        if (!priorFailure) return { kind: "readable", failures: [] };
        const prior = priorFailure.decision_verdict as review.ReviewVerdict;
        const status = { context: "remudero-review", state: "failure", description: prior.summary };
        const body = opts.catalog === "ops"
          ? opsFailureComment()
          : `**remudero-review=failure**\n${prior.criteria.filter(c => !c.met)
          .map(c => `1. ${c.claim}\n   ${c.reason}`).join("\n")}\n` +
          reviewCommand.reviewWriterMarker(String(priorFailure.run_id), String(priorFailure.review_input_digest),
            typeof priorFailure.reviewer_code_sha === "string" ? priorFailure.reviewer_code_sha : undefined);
        const comment = { commit_id: String(priorFailure.head_sha), body, submitted_at: "2026-11-30T00:00:00Z" };
        const standingFailure = reviewCommand.standingReviewFailureFromHistory([status], [comment], head);
        return { kind: "readable", failures: [], ...(standingFailure ? { standingFailure } : {}) } as review.ReviewStatusHistory;
      }),
      runtimeImageSha: null,
      reviewerSpawnWorker: async (args: { prompt: string }) => {
        prompts.push(args.prompt);
        return {
          sessionId: "verdict-flip", costUsd: 0, numTurns: 1, text: transcript,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, exit: { kind: "exit", code: 0 },
          permissionDenials: [], childEnvKeys: [], model: mount.model, provider: mount.provider, servedModel: mount.served,
          effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
          qualitySuspect: false,
        };
      },
      reviewerMount: { model: mount.model, provider: mount.provider, effort: "high", maxTurns: 10, contextBudget: 120_000 },
      reviewerClockBoundMs: 120_000, headCheckoutDir: repo.dir, ledgerPath, runId,
      disarm: () => "not-armed", arm: () => ({ armed: false, reason: "fixture" }),
    } as never);
    const verdict = opts.catalog === "ops" ? await withLiveWritesAllowed(run) : await run();
    return { verdict, rows: readLedgerLines(ledgerPath) };
  };
  const commentBodies = () => Array.from(
    readFileSync(join(shim.dir, "calls.log"), "utf8").matchAll(/api -X POST [^\n]*\/reviews -f body=([\s\S]*?) -f event=COMMENT/g),
    match => match[1]!);
  const opsFailureComment = () => {
    const failure = commentBodies().findLast(body => body.startsWith("**remudero-review=failure**"));
    assert.ok(failure, "the ops review published its failure comment through the real writer");
    return failure;
  };
  return { drive, prompts, shim, head, commentBodies, opsFailureComment, ledgerPath: join(repo.dir, "ledger.ndjson") };
}


const posted = (rows: Record<string, unknown>[]) => rows.filter(row => row.step === "review.posted");
const held = (rows: Record<string, unknown>[]) => rows.filter(row => row.step === "review.semantic_incomplete" && row.reason === review.VERDICT_FLIP_TIEBREAK);

test("W1-T15409 criterion 1: a re-review that flips a verdict on the same input is withheld, and the majority of three is posted", async (t) => {
  const { drive, opsFailureComment, shim, ledgerPath } = reviewFixture(t, CRITERION);
  const opts = { catalog: "ops" } as const;
  const first = await drive(FAIL, opts);
  assert.equal(first.verdict.state, "failure");
  assert.equal(posted(first.rows).length, 1);
  assert.ok(opsFailureComment().includes(`- FAIL: ${CRITERION.claim}`));
  const firstPost = posted(first.rows)[0]!;
  const original = { ...firstPost, run_id: String(firstPost.run_id), task_id: "W1-T15409", step: "review.posted" };
  appendLedger(ledgerPath, { ...original, run_id: "confirmed", status_confirmed: true });
  appendLedger(ledgerPath, { ...original, run_id: "recovered", status_recovered: true });
  appendLedger(ledgerPath, original);
  const preTiePosts = posted(readLedgerLines(ledgerPath)).length;
  assert.equal(preTiePosts, 4, "the ledger contains the original and three replayed or re-appended rows");
  const second = await drive(PASS, opts);
  assert.equal(second.verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK, "a flip with a tie is withheld");
  assert.equal(posted(second.rows).length, preTiePosts, "the flipped sample posts nothing");
  assert.deepEqual(held(second.rows).map(row => row.flip_met), [[true]], "the withheld sample is kept for the next review");
  const third = await drive(PASS, opts);
  assert.equal(third.verdict.verdictWithheld, undefined);
  assert.equal(third.verdict.state, "success", "two of three samples read met");
  assert.equal(third.verdict.criteria[0]!.met, true);
  assert.deepEqual((posted(third.rows).at(-1)!.decision_verdict as review.ReviewVerdict).verdictFlipMajority,
    { rawMet: [true], met: [true], samples: 3 }, "the ledger retains the raw reading and the settled majority");
  assert.equal(posted(third.rows).length, preTiePosts + 1);
  assert.ok(shim.calls().some(call => call.includes("state=success")), "the settled ops PASS reaches GitHub");
});

test("W1-T15409 criterion 1: the majority also holds a flipped pass to failure, and a third tie-break never runs", async (t) => {
  const { drive } = reviewFixture(t, CRITERION);
  await drive(FAIL);
  assert.equal((await drive(PASS)).verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK);
  const third = await drive(FAIL);
  assert.equal(third.verdict.verdictWithheld, undefined);
  assert.equal(third.verdict.state, "failure", "two of three samples read unmet");
  const fourth = await drive(PASS);
  assert.equal(fourth.verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK, "four samples tie again: one more review, never a coin flip");
});

test("W1-T15409 criterion 1: samples retained by ledger rotation still force a tie-break", async (t) => {
  const { drive, ledgerPath } = reviewFixture(t, CRITERION);
  assert.equal((await drive(FAIL)).verdict.state, "failure");
  const firstPosted = posted(readLedgerLines(ledgerPath))[0]!;
  // Exercise the production rotation producer: review.posted retains 140 rows, so the oldest vote
  // moves out of the live file when the 141st row is rotated.
  for (let index = 0; index < 140; index++) {
    appendLedger(ledgerPath, { run_id: `rotation-noise-${index}`, task_id: "rotation-noise", step: "review.posted",
      state: "failure", pr_url: `https://github.com/acme/remudero/pull/${index + 10}`, head_sha: "noise" });
  }
  const rotation = rotateLedger(ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 });
  assert.equal(rotation.rotated, true, "the real ledger rotator archives the over-cap review history");
  assert.equal(readLedgerLines(ledgerPath).some(row => row.run_id === firstPosted!.run_id), false,
    "the original vote is no longer in the live ledger");

  const flipped = await drive(PASS);
  assert.equal(flipped.verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK,
    "the archived FAIL remains a vote when the live ledger no longer contains it");
  assert.deepEqual(held(flipped.rows).map(row => row.flip_met), [[true]]);

  const replay = reviewFixture(t, CRITERION);
  assert.equal((await replay.drive(FAIL, { report: "\nsame" })).verdict.state, "failure");
  assert.equal((await replay.drive(PASS, { report: "\nother" })).verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK);
  for (let index = 0; index < 140; index++) {
    appendLedger(replay.ledgerPath, { run_id: `rotation-noise-${index}`, task_id: "rotation-noise", step: "review.posted",
      state: "failure", pr_url: `https://github.com/acme/remudero/pull/${index + 10}`, head_sha: "noise" });
  }
  const tieRotation = rotateLedger(replay.ledgerPath, { ceilingBytes: 1, smoothingWindowMs: 0 });
  assert.equal(tieRotation.rotated, true);
  const fresh = await replay.drive(FAIL, { report: "\nsame" });
  assert.equal(fresh.verdict.state, "failure");
  assert.equal(fresh.verdict.decisionDisposition, "computed",
    "an archived tie-break remains in the decision digest and prevents replay of the first terminal decision");
});

test("W1-T15409 criterion 2: a re-review that agrees, or a first review, posts exactly as before", async (t) => {
  const { drive } = reviewFixture(t, CRITERION);
  const first = await drive(FAIL);
  assert.equal(first.verdict.verdictWithheld, undefined);
  const second = await drive(FAIL);
  assert.equal(second.verdict.verdictWithheld, undefined, "an agreeing sample is posted");
  assert.equal(second.verdict.state, "failure");
  assert.equal(posted(second.rows).length, 2);
  assert.equal(held(second.rows).length, 0);
  assert.ok(!second.verdict.criteria[0]!.reason.includes("W1-T15409"), "an agreeing verdict is not rewritten");
  // A pass followed by a semantic fail keeps W1-T178's stability: the earlier pass stands without a tie-break.
  const other = reviewFixture(t, CRITERION);
  assert.equal((await other.drive(PASS)).verdict.state, "success");
  const downgrade = await other.drive(FAIL);
  assert.equal(downgrade.verdict.verdictWithheld, undefined);
  assert.equal(downgrade.verdict.state, "success");

  const shared = reviewFixture(t, CRITERION);
  const report = "\nsame decision";
  const original = await shared.drive(PASS, { pr: 1, report });
  await shared.drive(FAIL, { pr: 2, report });
  assert.equal((await shared.drive(PASS, { pr: 2, report: "\nnew decision" })).verdict.verdictWithheld,
    review.VERDICT_FLIP_TIEBREAK, "PR 2 records a tie with the same head, body and contract");
  const before = shared.prompts.length;
  const repeated = await shared.drive(PASS, { pr: 1, report });
  assert.equal(repeated.verdict.reviewDecisionDigest, original.verdict.reviewDecisionDigest);
  assert.equal(repeated.verdict.decisionDisposition, "replayed", "PR 1 still reuses its exact decision");
  assert.equal(shared.prompts.length, before, "PR 2's tie does not spawn another reviewer for PR 1");

  for (const transcript of [PASS, FAIL]) {
    const ops = reviewFixture(t, CRITERION);
    const opts = { catalog: "ops" } as const;
    const firstOps = await ops.drive(transcript, opts);
    const bodies = ops.commentBodies();
    assert.equal(bodies.length, 1, "the first ops verdict reaches GitHub");
    assert.equal(bodies[0], reviewCommand.opsReviewCommentBody(firstOps.verdict.state, [CRITERION], firstOps.verdict.criteria),
      "an ops verdict keeps the acceptance-only body the base writer published");
    assert.doesNotMatch(bodies[0]!, /remudero-review writer/, "a first ops verdict adds no per-run metadata");
    ops.shim.addRoute({ when: "pulls/1/reviews?per_page=100",
      stdout: JSON.stringify([{ body: bodies[0], commit_id: ops.head, submitted_at: "2026-11-30T00:00:00Z" }]) });
    const secondOps = await ops.drive(transcript, opts);
    assert.equal(secondOps.verdict.state, firstOps.verdict.state);
    assert.equal(secondOps.verdict.decisionDisposition, "computed", "the agreeing verdict comes from a fresh review");
    assert.notEqual(posted(secondOps.rows).at(-1)?.run_id, posted(firstOps.rows).at(-1)?.run_id);
    assert.deepEqual(ops.commentBodies(), bodies, "an agreeing ops verdict leaves the standing GitHub comment alone");
  }

  const legacy = reviewFixture(t, CRITERION);
  const legacyOpts = { catalog: "ops" } as const;
  const legacyFirst = await legacy.drive(FAIL, legacyOpts);
  const newBody = legacy.commentBodies()[0]!;
  const markedLegacyBody = `${newBody}\n\n${reviewCommand.reviewWriterMarker(
    String(posted(legacyFirst.rows).at(-1)!.run_id), String(posted(legacyFirst.rows).at(-1)!.review_input_digest), undefined)}`;
  legacy.shim.addRoute({ when: "pulls/1/reviews?per_page=100",
    stdout: JSON.stringify([{ body: markedLegacyBody, commit_id: legacy.head, submitted_at: "2026-11-30T00:00:00Z" }]) });
  await legacy.drive(FAIL, legacyOpts);
  assert.equal(legacy.commentBodies().length, 1,
    "an older marked ops FAIL is compatible with the identical acceptance-only verdict");
});

test("W1-T15409 criterion 2: samples count only the same PR, head, input and contract, and the decision is pure", () => {
  const key = { prUrl: "u", headSha: "h", inputDigest: "d", contractDigest: "c", count: 2 };
  const row = (extra: Record<string, unknown>) => ({ step: "review.posted", state: "failure", pr_url: "u", head_sha: "h",
    review_input_digest: "d", decision_verdict: { reviewContractDigest: "c", criteria: [{ met: true }, { met: false }] }, ...extra });
  const rows = [
    row({}),
    row({ pr_url: "other" }), row({ head_sha: "other" }), row({ review_input_digest: "other" }),
    row({ decision_verdict: { reviewContractDigest: "other", criteria: [{ met: false }, { met: false }] } }),
    row({ decision_verdict: { reviewContractDigest: "c", criteria: [{ met: true }] } }),
    row({ decision_verdict: { reviewContractDigest: "c", criteria: [{ met: true }, { met: "yes" }] } }),
    row({ state: "pending" }),
    row({ downgrade_suppressed: true }),
    { step: "review.semantic_incomplete", reason: review.VERDICT_FLIP_TIEBREAK, pr_url: "u", head_sha: "h", review_input_digest: "d",
      review_contract_digest: "c", flip_met: [false, false] },
    { step: "review.semantic_incomplete", reason: review.VERDICT_FLIP_TIEBREAK, pr_url: "u", head_sha: "h", review_input_digest: "d",
      review_contract_digest: "other", flip_met: [true, true] },
    { step: "review.semantic_incomplete", reason: review.VERDICT_FLIP_TIEBREAK, pr_url: "u", head_sha: "h", review_input_digest: "d",
      review_contract_digest: "c", flip_met: [true, 1] },
    { step: "review.semantic_incomplete", reason: "downgrade-unclassified", pr_url: "u", head_sha: "h", review_input_digest: "d" },
  ];
  assert.deepEqual(review.verdictFlipSamples(rows, key), [[true, false], [false, false]]);
  assert.deepEqual(review.verdictFlipSamples([row({ decision_verdict: { reviewContractDigest: "c", criteria: [{ met: true }, { met: true }],
    verdictFlipMajority: { rawMet: [false, true], met: [true, true], samples: 3 } } })], key), [[false, true]],
  "a settled row contributes its raw review as a sample, not its rewritten majority");
  const malformedRows = [undefined, "3", 3.5, 2].map((samples) => row({
    decision_verdict: { reviewContractDigest: "c", criteria: [{ met: true }, { met: true }],
      verdictFlipMajority: { rawMet: [false, true], met: [true, true], samples } },
  }));
  assert.deepEqual(review.verdictFlipSamples(malformedRows, key), [],
    "malformed majority counts do not turn rewritten criteria into votes");
  assert.deepEqual(review.decideVerdictFlip([true, false], []), { kind: "agree" });
  assert.deepEqual(review.decideVerdictFlip([true, false], [[true, false]]), { kind: "agree" });
  assert.deepEqual(review.decideVerdictFlip([true, true], [[true, false]]), { kind: "tiebreak", samples: 2 });
  assert.deepEqual(review.decideVerdictFlip([true, true], [[true, false], [false, true]]), { kind: "majority", samples: 3, met: [true, true] });
  assert.deepEqual(review.decideVerdictFlip([true], [[true, false]]), { kind: "agree" }, "a sample of another criteria count is not a sample");
  // The classifier withholds a tie-break only past the semantic gates and never for a plan-only diff, and the replay
  // digest of an input without the field is unchanged.
  const input: ReviewReplayInput = { stage: "semantic", plan_only: false, required_semantic: false, criteria_count: 1,
    risk_present: true, budget_present: true, untasked: false, head_task_resolved: true, own_task_record_missing: false,
    reviewer_outcome: "success", verdict_lines: ["REVIEW_VERDICT 1: PASS"] };
  assert.deepEqual(classifyReviewOutcome({ ...input, verdict_flip_tiebreak: true }), { class: "withheld", reason: review.VERDICT_FLIP_TIEBREAK });
  assert.equal(classifyReviewOutcome({ ...input, plan_only: true, verdict_flip_tiebreak: true }).class, "posted");
  assert.equal(classifyReviewOutcome({ ...input, verdict_flip_tiebreak: false }).class, "posted");
  assert.notEqual(reviewReplayInputDigest({ ...input, verdict_flip_tiebreak: true }), reviewReplayInputDigest(input));
  assert.equal(reviewReplayInputDigest({ ...input }), reviewReplayInputDigest(input));
});

test("W1-T15409 criterion 2: a majority never passes a criterion whose own proof failed, and keeps another failure's summary", () => {
  const base = { state: "failure" as const, floorState: "failure" as const, testTheater: false, summary: "remudero-review: FAIL — other cause",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "c1", proof: "p1", met: false, reason: "r1", proof_exec: "executed_fail" as const, floorMet: false },
      { claim: "c2", proof: "p2", met: false, reason: "r2", proof_exec: "executed_pass" as const, floorMet: true }] };
  const majority = review.applyVerdictMajority(base as review.ReviewVerdict, [true, true], 3);
  assert.equal(majority.state, "failure");
  assert.equal(majority.summary, "remudero-review: FAIL — other cause");
  assert.deepEqual(majority.criteria.map(c => c.met), [false, true]);
  assert.match(majority.criteria[1]!.reason, /majority of 3 verdicts on unchanged input reads met \(W1-T15409\)$/);
  const passed = { ...base, state: "success" as const, floorState: "success" as const, summary: "pass",
    criteria: base.criteria.map(c => ({ ...c, met: true, floorMet: true, proof_exec: "executed_pass" as const })) };
  const held = review.applyVerdictMajority(passed as review.ReviewVerdict, [true, false], 3);
  assert.equal(held.state, "failure");
  assert.match(held.summary, /c2/);
  const partial = review.applyVerdictMajority({ ...base, floorState: "success", partiallyExecuted: true, executedProofCount: 1, executableProofCount: 2,
    criteria: base.criteria.map(c => ({ ...c, floorMet: true })) } as review.ReviewVerdict, [true, true], 3);
  assert.equal(partial.state, "success");
});

test("W1-T15409 criterion 1: a sample whose decision repeats an earlier one is fresh once a tie-break row stands, so it is never replayed", async (t) => {
  const { drive } = reviewFixture(t, CRITERION);
  assert.equal((await drive(FAIL, { report: "\nsame" })).verdict.state, "failure");
  assert.equal((await drive(PASS, { report: "\nother" })).verdict.verdictWithheld, review.VERDICT_FLIP_TIEBREAK);
  const third = await drive(PASS, { report: "\nsame" });
  assert.equal(third.verdict.verdictWithheld, undefined);
  assert.equal(third.verdict.state, "success", "the third sample is judged, not the first decision replayed");
  assert.equal(posted(third.rows).length, 2);
});
