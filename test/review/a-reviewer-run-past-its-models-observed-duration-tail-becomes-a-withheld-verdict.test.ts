import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger, DECISION_RELEVANT_LEDGER_STEPS, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import { reviewDecisionDigest } from "#src/lib/review.js";
import { reviewerShadowStep } from "#src/lib/reviewer-health.js";
import { escalatedReviewerTailBound, REVIEWER_TAIL_RECENT_CALLS, REVIEWER_TAIL_STOPPED_STEP, reviewerDurationTail, reviewerTailHistory, reviewerTailHistorySteps, withheldBesideTailStops, withheldReviewRows } from "#src/lib/reviewer-duration-tail.js";
import { requiredSemanticDecisionDigest } from "#src/lib/required-semantic-review.js";
import { REVIEW_RECORDED_STEP } from "#src/lib/review-record.js";
import { shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withheldEvaluatorsForInput, reviewWithheldLadder } from "#src/lib/sweep.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { runReview } from "#test/helpers/run-task-test.js";

const PR_URL = "https://github.com/acme/remudero/pull/14038";
const MOUNT = { model: "requested-model", effort: "high", maxTurns: 11, contextBudget: 120_000 } as const;
const ROUTED = "codex-route";
const IDLE_BOUND = 55_000;
const REASON = "reviewer-duration-tail";

function durationRow(worker_duration_ms: number, routed_model = ROUTED) {
  return { step: "review.reviewer", subtype: "success", verdict: "success", routed_model, worker_duration_ms };
}

test("W1-T14038 criterion 1: the routed model's successful durations set its own three-sigma bound", () => {
  const successful = [80, 90, 110, 120, 5000].map(ms => durationRow(ms));
  const supplied = [...successful,
    ...[900, 1000, 1000, 1100].map(ms => durationRow(ms, "other")),
    { ...durationRow(1), subtype: "error_codex" },
    { ...durationRow(1), verdict: "usage_refused" },
    { ...durationRow(1), worker_exit: "signal" },
    { ...durationRow(1), step: "review.reviewer.rerun" },
    { ...durationRow(1), worker_duration_ms: "1" }, durationRow(Infinity), durationRow(-1),
  ];
  // W1-T16321: the larger of the raw-ms rule and the log-space rule, the median times exp(3 sigmas of the logs' MAD).
  const routedLog = 110 * Math.exp(3 * 1.4826 * (Math.log(110) - Math.log(90)));
  assert.ok(Math.abs(reviewerDurationTail(supplied, ROUTED)! - Math.max(110 + 3 * 1.4826 * 20, routedLog)) < 1e-9);
  const otherLog = 1000 * Math.exp(3 * 1.4826 * ((Math.log(1100) - Math.log(1000)) / 2));
  assert.ok(Math.abs(reviewerDurationTail(supplied, "other")! - Math.max(1000 + 3 * 1.4826 * 50, otherLog)) < 1e-9);
  assert.equal(reviewerDurationTail(supplied, "absent"), undefined);
  assert.equal(reviewerDurationTail(successful.slice(0, 3), ROUTED), undefined);
});

type Sample = { ms: number; routedModel?: string; signal?: boolean; rejectOnAbort?: boolean; votes?: "PASS" | "FAIL" };

async function review(t: TestContext, samples: Sample[],
  { missingProof = false, withPriorWithhold = false, passes = 1, clockBoundMs = IDLE_BOUND, priorAsShadow = undefined as "record-only" | "legacy-record-only" | "comparison" | undefined } = {}) {
  const repo = gitRepo({ scope: t, kind: "reviewer-duration-tail" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", "fixture source");
  const headSha = repo.git("rev-parse", "HEAD");
  const accept = [{ claim: "the marker is present", proof: `grep: ${missingProof ? "MISSING" : "READY"} in src/marker.ts` }];
  const task = { id: "W1-T1", files: ["src/marker.ts"], acceptance: accept, risk: "low" as const, budget_usd: 0.5 };
  const diff = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
  let report = "";
  for (let n = 0; n < 1000; n++) {
    const candidate = `the marker is present (${n})`;
    const digest = reviewDecisionDigest({ headSha, diff, report: candidate, body: candidate, acceptance: accept, declaredFiles: task.files });
    if (!shadowJudgeSampled(`review:${PR_URL}:${headSha}:${requiredSemanticDecisionDigest(digest, true)}`)) { report = candidate; break; }
  }
  assert.ok(report);
  const ledgerPath = join(repo.dir, ".git", "ledger.ndjson");
  const history = [
    ...[100, 100, 100, 100].map(ms => durationRow(ms)),
    ...[700, 700, 700, 700].map(ms => durationRow(ms, MOUNT.model)),
    ...[20, 20, 20].map(ms => durationRow(ms, "sparse-route")),
  ];
  writeFileSync(ledgerPath, history.map(row => JSON.stringify(row)).join("\n") + "\n");
  const shim = ghShim([{ when: "pulls/14038", stdout: JSON.stringify({ number: 14038, state: "open", body: report,
    head: { ref: "fixture", sha: headSha }, html_url: PR_URL }) }, { when: "pr diff", stdout: diff },
  { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" }]);
  const previousPath = process.env.PATH;
  const rows: Record<string, unknown>[] = [];
  const spawns: SpawnWorkerArgs[] = [];
  const aborted: number[] = [];
  let clockStart: number | undefined;
  const verdicts: Awaited<ReturnType<typeof runReview>>[] = [];
  try {
    process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
    // Each pass is a fresh review of the same PR, head and input, reading the rows the earlier passes wrote.
    for (let pass = 0; pass < passes; pass++) {
    const runId = pass === 0 ? "duration-fixture" : `duration-fixture-${pass}`;
    verdicts.push(await runReview({ owner: "acme", repo: "remudero", prUrl: PR_URL, task, report, platform: "linux",
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      requireSemanticReview: true, headCheckoutDir: repo.dir, ledgerPath, runId,
      log: (step, fields = {}) => {
        const row = { step, run_id: runId, task_id: task.id, ...fields };
        rows.push(row);
        appendLedger(ledgerPath, row);
      },
      say: () => {}, account: result => result, reviewerMount: MOUNT, budgetUsd: 0.5, reviewerClockBoundMs: clockBoundMs,
      reviewerSpawnWorker: async (args) => {
        if (clockStart === undefined) {
          clockStart = Date.now();
          t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: clockStart });
        }
        const index = spawns.push(args) - 1;
        const sample = samples[index];
        if (!sample) throw new Error(`unexpected fixture spawn ${index}`);
        const model = sample.routedModel ?? ROUTED;
        args.signal?.addEventListener("abort", () => aborted.push(index), { once: true });
        args.onSelectionAssignment?.({ version: 1, id: `fixture-${index}`, phase: "pre-execution",
          requested: { model: MOUNT.model, effort: MOUNT.effort, maxTurns: MOUNT.maxTurns },
          selected: { provider: "codex", model, effort: "high" },
          routing: { mode: "multi-provider", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
          candidates: [] });
        t.mock.timers.tick(sample.ms);
        if (args.signal?.aborted && sample.rejectOnAbort) throw new Error("provider aborted");
        const signalled = args.signal?.aborted || sample.signal;
        return { sessionId: `fixture-${index}`, text: sample.votes === "FAIL" ? "REVIEW_VERDICT 1: FAIL (c) — the change does not do what the claim says" : "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "",
          exit: signalled ? { kind: "signal", signal: "SIGTERM" } : { kind: "exit", code: 0 },
          subtype: signalled ? "error_codex" : "success", isError: signalled === true, apiError: false,
          numTurns: 1, permissionDenials: [], childEnvKeys: [], model: MOUNT.model, routedModel: model,
          effort: MOUNT.effort, provider: "codex", costUsd: 0, workerDurationMs: sample.ms,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false } as WorkerResult;
      },
      readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
    }));
    // A record-only judge's withheld row carries the shadow step name and `record_only` (W1-T15438); a comparison shadow's
    // carries the name alone. A judge's row written before that mark existed has only its run's `review.recorded` row
    // to tell it apart. Rename the earlier passes' rows to the chosen kind.
    if (priorAsShadow !== undefined) {
      const renamed = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).flatMap((line) => {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row.step !== "review.semantic_incomplete") return [line];
        const shadowRow = { ...row, step: reviewerShadowStep("review.semantic_incomplete", true),
          ...(priorAsShadow === "record-only" ? { record_only: true } : {}) };
        return priorAsShadow === "legacy-record-only"
          ? [JSON.stringify(shadowRow), JSON.stringify({ run_id: row.run_id, task_id: row.task_id, step: REVIEW_RECORDED_STEP,
            pr_url: row.pr_url, head_sha: row.head_sha, written: true })]
          : [JSON.stringify(shadowRow)];
      });
      writeFileSync(ledgerPath, renamed.join("\n") + "\n");
    }
    }
    const verdict = verdicts.at(-1)!;
    const incomplete = rows.filter(row => row.step === "review.semantic_incomplete");
    const stopped = rows.filter(row => row.step === "review.reviewer.tail_stopped");
    const posted = rows.filter(row => row.step === "review.posted");
    const ladderInput = { prUrl: PR_URL, headSha, reviewInputDigest: incomplete[0]?.review_input_digest as string | undefined };
    const prior = withPriorWithhold && incomplete.length > 0
      ? [{ ...incomplete[0], run_id: "prior-withheld", reason: "required-semantic-error_codex" }] : [];
    return { verdict, verdicts, spawns, aborted, incomplete, stopped, posted, rows, headSha,
      withheld: withheldEvaluatorsForInput(ladderInput, rows).attempts,
      ladder: reviewWithheldLadder(ladderInput, [...prior, ...rows]) };
  } finally {
    if (clockStart !== undefined) t.mock.timers.reset();
    process.env.PATH = previousPath;
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("W1-T14038 criterion 2: a timed-out routed evaluator is withheld and enters the provider exclusion ladder", async (t) => {
  const result = await review(t, [{ ms: 101 }], { withPriorWithhold: true });
  assert.deepEqual(result.aborted, [0]);
  assert.equal(result.spawns.length, 1, "the tail abort does not trigger the signal retry");
  assert.equal(result.verdict.verdictWithheld, REASON);
  assert.equal(result.incomplete.length, 1);
  assert.equal(result.stopped.length, 1);
  assert.equal(result.incomplete[0]?.pr_url, PR_URL);
  assert.equal(result.stopped[0]?.run_id, result.incomplete[0]?.run_id);
  assert.equal(typeof result.incomplete[0]?.review_input_digest, "string");
  for (const row of [...result.incomplete, ...result.stopped]) {
    assert.deepEqual([row.reason, row.provider, row.routed_model, row.bound_ms, row.observed_duration_ms],
      [REASON, "codex", ROUTED, 100, 101]);
  }
  assert.equal(result.posted.length, 0);
  assert.deepEqual(result.withheld, [{ runId: "duration-fixture", provider: "codex", routedModel: ROUTED, cause: REASON }]);
  assert.deepEqual(result.ladder?.excludeProviders, ["codex"]);
});

test("W1-T14038 criterion 3: a stopped reviewer leaves a deterministic failure terminal and completed reviews retain their verdicts", async (t) => {
  const stopped = await review(t, [{ ms: 101, rejectOnAbort: true }], { missingProof: true });
  assert.equal(stopped.incomplete[0]?.reason, REASON);
  assert.equal(stopped.stopped.length, 1);
  assert.equal(stopped.verdict.state, "failure");
  assert.deepEqual(stopped.posted.map(row => row.state), ["failure"]);
  for (const sample of [{ ms: 100 }, { ms: 101, routedModel: "sparse-route" }]) {
    const completed = await review(t, [sample]);
    assert.equal(completed.verdict.state, "success");
    assert.equal(completed.verdict.reviewerOutcome, "success");
    assert.deepEqual(completed.posted.map(row => row.state), ["success"]);
    assert.deepEqual([...completed.aborted, ...completed.incomplete, ...completed.stopped], []);
  }
});

test("W1-T14038 criterion 4: an in-tail signal still retries with the same prompt, mount and idle watchdog", async (t) => {
  const result = await review(t, [{ ms: 80, signal: true }, { ms: 100 }]);
  assert.equal(result.verdict.state, "success");
  assert.equal(result.verdict.reviewerOutcome, "success");
  assert.deepEqual(result.aborted, []);
  assert.equal(result.spawns.length, 2);
  const [first, retry] = result.spawns;
  assert.ok(first!.prompt.includes("REVIEW_VERDICT <n>: PASS"));
  for (const spawn of [first!, retry!]) {
    assert.deepEqual([spawn.model, spawn.effort, spawn.maxTurns, spawn.clockBound, spawn.prompt, spawn.resumeSessionId],
      [MOUNT.model, MOUNT.effort, MOUNT.maxTurns, { boundMs: IDLE_BOUND }, first!.prompt, undefined]);
  }
  assert.equal(result.rows.filter(row => row.step === "review.reviewer.rerun").length, 1);
  const stoppedRetry = await review(t, [{ ms: 80, signal: true }, { ms: 101 }]);
  assert.deepEqual(stoppedRetry.aborted, [1]);
  assert.equal(stoppedRetry.spawns.length, 2);
  assert.equal(stoppedRetry.stopped[0]?.selection_assignment_id, "fixture-1");
});

test("each duration-tail stop already withheld at an input doubles the next review's bound", async (t) => {
  // Pass 1 overruns the 100 ms tail. Pass 2 reviews the same input with the bound doubled to 200, so 150 ms finishes.
  const result = await review(t, [{ ms: 101 }, { ms: 150 }], { passes: 2 });
  assert.equal(result.verdicts.length, 2);
  assert.equal(result.verdicts[0]?.verdictWithheld, REASON);
  assert.equal(result.verdict.state, "success");
  assert.equal(result.verdict.reviewerOutcome, "success");
  assert.deepEqual(result.aborted, [0]);
  assert.deepEqual(result.stopped.map(row => [row.bound_ms, row.prior_tail_stops]), [[100, 0]]);
  // Pass 2 overruns its doubled bound too; pass 3 is stopped only past 400.
  const third = await review(t, [{ ms: 101 }, { ms: 201 }, { ms: 399 }], { passes: 3 });
  assert.deepEqual(third.stopped.map(row => [row.bound_ms, row.prior_tail_stops]), [[100, 0], [200, 1]]);
  assert.deepEqual(third.incomplete.map(row => row.prior_tail_stops), [0, 1]);
  assert.equal(third.verdict.state, "success");
  // A record-only judge's withheld row, written under the shadow step name, widens the next bound the same way.
  const recordOnly = await review(t, [{ ms: 101 }, { ms: 150 }], { passes: 2, priorAsShadow: "record-only" });
  assert.deepEqual(recordOnly.aborted, [0]);
  assert.equal(recordOnly.verdict.state, "success");
  // A judge's row written before the `record_only` mark existed still counts, known by its run's `review.recorded` row.
  const legacy = await review(t, [{ ms: 101 }, { ms: 150 }], { passes: 2, priorAsShadow: "legacy-record-only" });
  assert.deepEqual(legacy.aborted, [0]);
  assert.equal(legacy.verdict.state, "success");
  // A comparison shadow's tail stop is a diagnostic: the real review keeps its first bound and stops at 100 again.
  const comparison = await review(t, [{ ms: 101 }, { ms: 150 }], { passes: 2, priorAsShadow: "comparison" });
  assert.deepEqual(comparison.aborted, [0, 1]);
  assert.deepEqual(comparison.stopped.map(row => [row.bound_ms, row.prior_tail_stops]), [[100, 0], [100, 0]]);
});

test("W1-T18538: an extra sample gets twice the first sample's bound, so a slow one no longer ends the review", async (t) => {
  const second = await review(t, [{ ms: 90, votes: "FAIL" }, { ms: 150, votes: "FAIL" }]);
  assert.deepEqual(second.aborted, []);
  assert.deepEqual(second.posted.map(row => row.state), ["failure"]);
  const third = await review(t, [{ ms: 90, votes: "FAIL" }, { ms: 90 }, { ms: 150, votes: "FAIL" }]);
  assert.deepEqual(third.aborted, []);
  assert.deepEqual(third.posted.map(row => row.state), ["failure"], "the third sample's majority stands");
  const passed = await review(t, [{ ms: 90, votes: "FAIL" }, { ms: 90 }, { ms: 150 }]);
  assert.deepEqual(passed.posted.map(row => row.state), ["success"], "two finished passes of three stand, as before");
  const first = await review(t, [{ ms: 150, votes: "FAIL" }]);
  assert.deepEqual(first.aborted, [0], "the first sample keeps its own bound");
});

test("W1-T18538: a stopped extra sample never turns a fail or a disagreement into a verdict", async (t) => {
  const failThenStopped = await review(t, [{ ms: 90, votes: "FAIL" }, { ms: 201 }]);
  const splitThenStopped = await review(t, [{ ms: 90, votes: "FAIL" }, { ms: 90 }, { ms: 201 }]);
  for (const [result, stoppedAt] of [[failThenStopped, 1], [splitThenStopped, 2]] as const) {
    assert.deepEqual(result.aborted, [stoppedAt]);
    assert.equal(result.verdict.verdictWithheld, REASON);
    assert.deepEqual(result.posted, []);
    assert.deepEqual(result.stopped.map(row => [row.bound_ms, row.prior_tail_stops]), [[200, 0]]);
  }
});

test("once the doubled bound reaches the reviewer's clock bound, no duration-tail stop is armed", async (t) => {
  // The clock bound is 150: the doubled bound (200) would pass it, so pass 2 runs 300 ms with no tail stop.
  const result = await review(t, [{ ms: 101 }, { ms: 300 }], { passes: 2, clockBoundMs: 150 });
  assert.deepEqual(result.aborted, [0]);
  assert.equal(result.stopped.length, 1);
  assert.equal(result.verdict.state, "success");
  assert.equal(escalatedReviewerTailBound(100, 0, 150), 100);
  assert.equal(escalatedReviewerTailBound(100, 1, 150), undefined);
  assert.equal(escalatedReviewerTailBound(100, 3, 55_000), 800);
  assert.equal(escalatedReviewerTailBound(undefined, 0, 55_000), undefined);
});

test("an input withheld only by duration-tail stops on every eligible provider re-admits instead of holding", () => {
  const head = "a".repeat(40);
  const view = { prUrl: PR_URL, headSha: head, reviewInputDigest: "v1:input" };
  const withheld = (runId: string, provider: string, reason: string) => [
    { step: "review.reviewer", run_id: runId, provider, routed_model: ROUTED, execution_evidence: { assignment: { value: {
      routing: { decision: { considered: [{ provider: "codex", eligible: true }, { provider: "claude", eligible: true }] } } } } } },
    { step: "review.semantic_incomplete", run_id: runId, pr_url: PR_URL, head_sha: head, review_input_digest: "v1:input",
      reason, provider, routed_model: ROUTED, reviewer_outcome: "error_codex" },
  ];
  const tailOnly = [...withheld("r1", "codex", REASON), ...withheld("r2", "claude", REASON)];
  assert.equal(withheldBesideTailStops(withheldEvaluatorsForInput(view, tailOnly).attempts), 0);
  assert.equal(reviewWithheldLadder(view, tailOnly), undefined);
  // W1-T19818: one other withhold beside a tail stop does not hold either; a second one does.
  const mixed = [...withheld("r1", "codex", "required-semantic-error_codex"), ...withheld("r2", "claude", REASON)];
  assert.equal(withheldBesideTailStops(withheldEvaluatorsForInput(view, mixed).attempts), 1);
  assert.equal(reviewWithheldLadder(view, mixed), undefined);
  assert.equal(reviewWithheldLadder(view, [...mixed, ...withheld("r3", "claude", "required-semantic-error_codex")])?.rung, 4);
  // Before every eligible provider has tried, a tail-only input still reroutes as before.
  assert.equal(reviewWithheldLadder(view, [...withheld("r1", "codex", REASON), ...withheld("r2", "codex", REASON)])?.rung, 2);
});

test("a record-only judge's withheld duration-tail stop survives ledger rotation", () => {
  const shadowStep = reviewerShadowStep("review.semantic_incomplete", true);
  assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has(shadowStep), true);
  assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has(REVIEW_RECORDED_STEP), true);
  const dir = mkdtempSync(join(tmpdir(), "rmd-tail-rotation-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  try {
    appendLedger(ledgerPath, { run_id: "judge-run", task_id: "PR-21708", step: shadowStep, pr_url: PR_URL,
      head_sha: "b".repeat(40), review_input_digest: "v1:input", reason: REASON, record_only: true } as LedgerLine,
    { ceilingBytes: Number.MAX_SAFE_INTEGER });
    // A judge's row written before the `record_only` mark, and the run receipt that tells it from a comparison shadow's.
    appendLedger(ledgerPath, { run_id: "legacy-judge-run", task_id: "PR-21708", step: shadowStep, pr_url: PR_URL,
      head_sha: "b".repeat(40), review_input_digest: "v1:input", reason: REASON } as LedgerLine,
    { ceilingBytes: Number.MAX_SAFE_INTEGER });
    appendLedger(ledgerPath, { run_id: "legacy-judge-run", task_id: "PR-21708", step: REVIEW_RECORDED_STEP, pr_url: PR_URL,
      head_sha: "b".repeat(40), written: true } as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER });
    for (let i = 0; i < 100; i++) {
      writeFileSync(ledgerPath, `${JSON.stringify({ run_id: `noise-${i}`, task_id: "NOISE", step: "ci.polling", detail: "x".repeat(80) })}\n`,
        { flag: "a" });
    }
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1024 }).rotated, true);
    const live = readLedgerLines(ledgerPath);
    const kept = live.filter((row) => row.step === shadowStep);
    assert.deepEqual(kept.map((row) => [row.run_id, row.reason]), [["judge-run", REASON], ["legacy-judge-run", REASON]]);
    assert.deepEqual(live.filter((row) => row.step === REVIEW_RECORDED_STEP).map((row) => row.run_id), ["legacy-judge-run"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an upgrade after a pre-marker rotation still counts a legacy judge's archived duration-tail stop", async () => {
  const shadowStep = reviewerShadowStep("review.semantic_incomplete", true);
  const headSha = "b".repeat(40);
  const dir = mkdtempSync(join(tmpdir(), "rmd-tail-archive-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const append = (row: Record<string, unknown>) => appendLedger(ledgerPath, row as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER });
  try {
    // A legacy judge's stop (no `record_only` mark) with its run receipt, and a comparison shadow's stop, which has none.
    append({ run_id: "legacy-judge-run", task_id: "PR-21708", step: shadowStep, pr_url: PR_URL, head_sha: headSha,
      review_input_digest: "v1:input", reason: REASON, review_attempt_id: "attempt-1" });
    append({ run_id: "legacy-judge-run", task_id: "PR-21708", step: REVIEW_RECORDED_STEP, pr_url: PR_URL, head_sha: headSha, written: true });
    append({ run_id: "comparison-run", task_id: "PR-21708", step: shadowStep, pr_url: PR_URL, head_sha: headSha,
      review_input_digest: "v1:input", reason: REASON, review_attempt_id: "attempt-2" });
    for (let i = 0; i < 100; i++) {
      writeFileSync(ledgerPath, `${JSON.stringify({ run_id: `noise-${i}`, task_id: "NOISE", step: "ci.polling", detail: "x".repeat(80) })}\n`,
        { flag: "a" });
    }
    // The rotation a host ran before this upgrade: its retention list kept neither the shadow row nor the receipt.
    const oldRetention = new Set([...DECISION_RELEVANT_LEDGER_STEPS].filter((step) => step !== shadowStep && step !== REVIEW_RECORDED_STEP));
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1024, retainedSteps: oldRetention }).rotated, true);
    const live = readLedgerLines(ledgerPath);
    assert.equal(live.some((row) => row.step === shadowStep || row.step === REVIEW_RECORDED_STEP), false);
    const count = (rows: readonly Record<string, unknown>[]) => withheldEvaluatorsForInput({ prUrl: PR_URL, headSha, reviewInputDigest: "v1:input" },
      withheldReviewRows(rows, shadowStep, REVIEW_RECORDED_STEP)).attempts.filter((attempt) => attempt.cause === REASON).length;
    assert.equal(count(live), 0);
    const history = await reviewerTailHistory(ledgerPath, live, PR_URL, reviewerTailHistorySteps(shadowStep, REVIEW_RECORDED_STEP),
      { prCreatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(count(history), 1);
    // A row live still holds is read once, not again from the archive.
    const twice = await reviewerTailHistory(ledgerPath, [...live, ...history.filter((row) => row.step === shadowStep)], PR_URL,
      reviewerTailHistorySteps(shadowStep, REVIEW_RECORDED_STEP), { prCreatedAt: "2026-01-01T00:00:00.000Z" });
    assert.equal(twice.filter((row) => row.step === shadowStep).length, 2);
    assert.equal(count(twice), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a verdict rotation kept in live clears only the archived tail stops written before it", async () => {
  const shadowStep = reviewerShadowStep("review.semantic_incomplete", true);
  const headSha = "b".repeat(40);
  const dir = mkdtempSync(join(tmpdir(), "rmd-tail-order-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const append = (row: Record<string, unknown>) => appendLedger(ledgerPath, row as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER });
  const stop = (runId: string, ts: string) => {
    append({ ts, run_id: runId, task_id: "PR-21708", step: shadowStep, pr_url: PR_URL, head_sha: headSha,
      review_input_digest: "v1:input", reason: REASON, review_attempt_id: `${runId}-attempt` });
    append({ ts, run_id: runId, task_id: "PR-21708", step: REVIEW_RECORDED_STEP, pr_url: PR_URL, head_sha: headSha, written: true });
  };
  try {
    // A legacy judge's stop, the verdict that ends that streak, then a later legacy judge's stop at the same input.
    stop("before-verdict", "2026-11-01T00:00:00.000Z");
    append({ ts: "2026-11-01T01:00:00.000Z", run_id: "verdict-run", task_id: "PR-21708", step: "review.posted", pr_url: PR_URL,
      head_sha: headSha, review_input_digest: "v1:input", state: "success" });
    stop("after-verdict", "2026-11-01T02:00:00.000Z");
    for (let i = 0; i < 100; i++) {
      writeFileSync(ledgerPath, `${JSON.stringify({ run_id: `noise-${i}`, task_id: "NOISE", step: "ci.polling", detail: "x".repeat(80) })}\n`,
        { flag: "a" });
    }
    const oldRetention = new Set([...DECISION_RELEVANT_LEDGER_STEPS].filter((step) => step !== shadowStep && step !== REVIEW_RECORDED_STEP));
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1024, retainedSteps: oldRetention }).rotated, true);
    const live = readLedgerLines(ledgerPath);
    assert.deepEqual(live.filter((row) => row.step === "review.posted").map((row) => row.run_id), ["verdict-run"]);
    assert.equal(live.some((row) => row.step === shadowStep), false);
    const history = await reviewerTailHistory(ledgerPath, live, PR_URL, reviewerTailHistorySteps(shadowStep, REVIEW_RECORDED_STEP),
      { prCreatedAt: "2026-10-01T00:00:00.000Z" });
    assert.deepEqual(history.filter((row) => row.step === shadowStep || row.step === "review.posted").map((row) => row.run_id),
      ["before-verdict", "verdict-run", "after-verdict"]);
    const attempts = withheldEvaluatorsForInput({ prUrl: PR_URL, headSha, reviewInputDigest: "v1:input" },
      withheldReviewRows(history, shadowStep, REVIEW_RECORDED_STEP)).attempts;
    assert.deepEqual(attempts.map((attempt) => [attempt.runId, attempt.cause]), [["after-verdict", REASON]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stoppedRow(observed_duration_ms: unknown, routed_model = ROUTED) {
  return { step: REVIEWER_TAIL_STOPPED_STEP, reason: REASON, routed_model, bound_ms: 100, observed_duration_ms };
}

test("a duration-tail stop counts at the time it had run, so a slowed host raises the bound instead of stopping every run", () => {
  const quiet = [100, 100, 100, 100].map(ms => durationRow(ms));
  assert.equal(reviewerDurationTail(quiet, ROUTED), 100);
  // Four reviews of a slowed host were stopped past 100 ms. Left out, they would hold the bound at 100 for good.
  const slowed = [...quiet, ...[150, 160, 170, 180].map(ms => stoppedRow(ms))];
  const slowedLog = 125 * Math.exp(3 * 1.4826 * ((Math.log(150) - Math.log(100)) / 2));
  assert.ok(Math.abs(reviewerDurationTail(slowed, ROUTED)! - Math.max(125 + 3 * 1.4826 * 25, slowedLog)) < 1e-9);
  // Another model's stops, and a stop with no usable time, never train this bound.
  const ignored = [...quiet, stoppedRow(5000, "other"), stoppedRow("150"), stoppedRow(Infinity), stoppedRow(-1), stoppedRow(undefined)];
  assert.equal(reviewerDurationTail(ignored, ROUTED), 100);
  // The stopped call's own review.reviewer row carries the tail verdict and is not counted a second time.
  const once = [100, 100].map(ms => durationRow(ms));
  assert.equal(reviewerDurationTail([...once, { ...durationRow(150), verdict: REASON }, stoppedRow(150)], ROUTED), undefined);
});

test("the bound is fit to the model's latest calls, so it follows what reviews take now", () => {
  assert.equal(REVIEWER_TAIL_RECENT_CALLS, 50);
  const recentMs = [180, 190, 200, 210, 220];
  const recent = Array.from({ length: REVIEWER_TAIL_RECENT_CALLS }, (_, i) => [
    durationRow(recentMs[i % recentMs.length]!),
    durationRow(9000, "other"), // another model's calls take no place in this model's window
  ]).flat();
  const expected = Math.max(200 + 3 * 1.4826 * 10, 200 * Math.exp(3 * 1.4826 * (Math.log(200) - Math.log(190))));
  // Older calls at a quiet host's 100 ms, or a slow spell's 5000 ms, no longer move the bound.
  for (const olderMs of [100, 5000]) {
    const older = Array.from({ length: 200 }, () => durationRow(olderMs));
    assert.ok(Math.abs(reviewerDurationTail([...older, ...recent], ROUTED)! - expected) < 1e-9);
  }
  // Fewer than the window counts every call.
  assert.equal(reviewerDurationTail([100, 100, 100, 300].map(ms => durationRow(ms)), ROUTED), 100);
});

const RECORD_ONLY_NAMES = { shadowStep: (step: string) => reviewerShadowStep(step, true), receiptStep: REVIEW_RECORDED_STEP };

test("a record-only judge's calls and stops train the bound, and a comparison shadow's do not", (t) => {
  const shadowCall = reviewerShadowStep("review.reviewer", true);
  const shadowStop = reviewerShadowStep(REVIEWER_TAIL_STOPPED_STEP, true);
  const quiet = [100, 100, 100, 100].map(ms => durationRow(ms));
  const judged = [150, 160, 170, 180].map((ms, i) => ({ ...stoppedRow(ms), step: shadowStop, run_id: `judge-${i}`, record_only: true }));
  const expected = Math.max(125 + 3 * 1.4826 * 25, 125 * Math.exp(3 * 1.4826 * ((Math.log(150) - Math.log(100)) / 2)));
  assert.ok(Math.abs(reviewerDurationTail([...quiet, ...judged], ROUTED, RECORD_ONLY_NAMES)! - expected) < 1e-9);
  // A judge's stop written before the `record_only` mark is known by its run's own receipt.
  const legacy = judged.map(({ step, run_id, reason, routed_model, bound_ms, observed_duration_ms }) =>
    ({ step, run_id, reason, routed_model, bound_ms, observed_duration_ms }));
  const receipts = legacy.map(row => ({ step: REVIEW_RECORDED_STEP, run_id: row.run_id, written: true }));
  assert.ok(Math.abs(reviewerDurationTail([...quiet, ...legacy, ...receipts], ROUTED, RECORD_ONLY_NAMES)! - expected) < 1e-9);
  // A comparison shadow's calls and stops carry neither, and leave the bound where the posting host's calls put it.
  const comparison = [...legacy, ...[900, 900, 900, 900].map(ms => ({ ...durationRow(ms), step: shadowCall, run_id: "comparison" }))];
  assert.equal(reviewerDurationTail([...quiet, ...comparison], ROUTED, RECORD_ONLY_NAMES), 100);
  // A record-only judge's completions count like the posting host's.
  const judgedCalls = [200, 200, 200, 200].map(ms => ({ ...durationRow(ms), step: shadowCall, run_id: "judge", record_only: true }));
  assert.equal(reviewerDurationTail(judgedCalls, ROUTED, RECORD_ONLY_NAMES), 200);
  assert.equal(reviewerDurationTail(judgedCalls, ROUTED), undefined);
  // A rotation keeps a legacy judge's receipts with its calls, though many newer plan-only receipts fill the receipt quota.
  const written = [...quiet, ...legacy, ...receipts,
    ...Array.from({ length: 250 }, (_, i) => ({ step: REVIEW_RECORDED_STEP, run_id: `plan-only-${i}`, written: true }))];
  const live = rotated(t, written);
  assert.equal(live.length < written.length, true, "setup sanity: the receipt quota trimmed the core");
  assert.ok(Math.abs(reviewerDurationTail(live, ROUTED, RECORD_ONLY_NAMES)! - expected) < 1e-9);
});

/** Rotates `rows` with a ceiling just under the file, so only the per-step quotas trim the core and nothing is shed
 *  by age, and reads the live ledger back. */
function rotated(t: TestContext, rows: ReadonlyArray<Record<string, unknown>>): Record<string, unknown>[] {
  const { path } = writeLedger(rows.map((row, n) => ({ run_id: `run-${n}`, task_id: "PR-21768", ...row })), { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: statSync(path).size - 1 }).rotated, true);
  return readLedgerLines(path);
}

test("rotation keeps each model's latest calls and stops, so another model's traffic never moves its bound", (t) => {
  for (const step of [REVIEWER_TAIL_STOPPED_STEP, reviewerShadowStep("review.reviewer", true), reviewerShadowStep(REVIEWER_TAIL_STOPPED_STEP, true)]) {
    assert.equal(DECISION_RELEVANT_LEDGER_STEPS.has(step), true, step);
  }
  const shadowStop = reviewerShadowStep(REVIEWER_TAIL_STOPPED_STEP, true);
  const written: Record<string, unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    written.push(durationRow(100 + 5 * i));
    if (i < 6) written.push(stoppedRow(150 + i));
  }
  // A record-only judge's stops on the routed model, one marked and one known by its run's receipt.
  written.push({ ...stoppedRow(170), step: shadowStop, run_id: "judge-marked", record_only: true },
    { ...stoppedRow(175), step: shadowStop, run_id: "judge-legacy" }, { step: REVIEW_RECORDED_STEP, run_id: "judge-legacy", written: true });
  // The route moves to another model under sustained traffic: its calls, a record-only judge's stops and the posting
  // host's stops each pass the 200-row quota, which once was shared by every model. Comparison reviews pinned to the
  // routed model write its shadow stop step too, past the same quota.
  for (let i = 0; i < 250; i++) {
    written.push(durationRow(300 + (i % 7) * 3, "other"), stoppedRow(400 + (i % 5), "other"),
      { ...stoppedRow(410 + (i % 3), "other"), step: shadowStop, record_only: true },
      { ...stoppedRow(900), step: shadowStop, run_id: `comparison-${i}` });
  }
  const before = { routed: reviewerDurationTail(written, ROUTED, RECORD_ONLY_NAMES), other: reviewerDurationTail(written, "other", RECORD_ONLY_NAMES) };
  assert.equal(before.routed !== undefined && before.other !== undefined, true);
  const live = rotated(t, written);
  assert.equal(live.length < written.length, true, "setup sanity: the quotas trimmed the core");
  assert.equal(live.filter(row => row.routed_model === ROUTED && !String(row.run_id).startsWith("comparison-")).length, 18,
    "rotation keeps the routed model's calls and stops, and its judge's");
  assert.equal(live.some(row => row.step === REVIEW_RECORDED_STEP && row.run_id === "judge-legacy"), true);
  assert.equal(reviewerDurationTail(live, ROUTED, RECORD_ONLY_NAMES), before.routed);
  assert.equal(reviewerDurationTail(live, "other", RECORD_ONLY_NAMES), before.other);
  // A model's stops older than every call it has left never train a bound by themselves.
  assert.equal(reviewerDurationTail([stoppedRow(150), stoppedRow(160), stoppedRow(170), stoppedRow(180)], ROUTED), undefined);
});

// W1-T16220 — the duration-tail stop wrote its review.reviewer row without the PR and head the other sites carry:
// 32 of 887 core rows from 2026-12-03 to 2026-12-05 lacked pr_url and head_sha, 19 of them codex signal exits.
test("W1-T16220 criterion 1: a duration-tail stop's review.reviewer row names its pull request and head", async (t) => {
  const result = await review(t, [{ ms: 101 }], { withPriorWithhold: true });
  const reviewer = result.rows.filter(row => row.step === "review.reviewer" && row.subtype === REASON);
  assert.equal(reviewer.length, 1, "the tail stop wrote its reviewer row");
  assert.equal(reviewer[0]!.pr_url, PR_URL);
  assert.equal(reviewer[0]!.pr_number, 14038);
  assert.equal(reviewer[0]!.head_sha, result.headSha);
});
