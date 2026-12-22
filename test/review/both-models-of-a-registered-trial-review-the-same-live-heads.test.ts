import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { evaluateModelTrial, MODEL_TRIALS_FILE, type ModelTrial, type ModelTrialArm } from "#src/lib/model-trial.js";
import { MODEL_TRIAL_REVIEW_STEP } from "#src/lib/model-trial-reviews.js";
import { liveReviewTrialPorts, modelTrialReviewDraw, reviewTrialHead, reviewTrialHook, type ReviewTrialPorts } from "#src/lib/review-trial-pairs.js";
import { CALIBRATION_HEAD_FLAG, isCalibrationCaseOf, REVIEWER_MODEL_PIN_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG, REVIEWER_SHADOW_VERDICT_STEP, reviewerShadowStep } from "#src/lib/reviewer-health.js";
import type { PairVerdict } from "#src/lib/review-shadow-pairs.js";
import { VERDICT_OUTCOME_STEP } from "#src/lib/verdict-calibration.js";

const clock = fixedClock(Date.now());
const trial: ModelTrial = {
  id: "review-new-vs-old", capability: "balanced", reviews: true, startedOn: clock.iso().slice(0, 10),
  arms: { baseline: { modelId: "claude-sonnet-5-5" }, candidate: { modelId: "claude-sonnet-5-6" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2999-12-31" },
};
const criterion = "the implementation preserves credentials";
const unrelated = "the documentation names the option";
const PR = "https://github.com/acme/remudero/pull/";
const headAt = (i: number) => ({ prUrl: `${PR}${i + 1}`, headSha: i.toString(16).padStart(40, "0") });
const heads = Array.from({ length: 4096 }, (_, i) => headAt(i));
const draw = (head: ReturnType<typeof headAt>, verdict: PairVerdict) => modelTrialReviewDraw(trial.id, head, verdict);
const selected = (verdict: PairVerdict, first: ModelTrialArm = "candidate") => heads.find((head) => draw(head, verdict)?.order[0] === first)!;
const claims = (met: boolean, otherMet = true) => [{ claim: criterion, met }, { claim: unrelated, met: otherMet }];
const posted = (head: ReturnType<typeof headAt>, verdict: PairVerdict, ts = clock.iso()) => ({
  step: "review.posted", pr_url: head.prUrl, head_sha: head.headSha, ts, state: verdict === "PASS" ? "success" : "failure",
  decision_verdict: { criteria: claims(verdict === "PASS") },
  evaluator_provenance: { provider: "codex", requestedModel: "gpt-6.2-sol" },
});
const capacity = (usedPercent = 20) => ({ provider: "claude" as const, readable: true, windows: [{ name: "weekly", usedPercent }] });

function fixture(rows: Record<string, unknown>[]) {
  const logged: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const ports: ReviewTrialPorts = {
    trials: () => [trial],
    readRows: async () => rows,
    alreadyStarted: async (head) => logged.some((row) => row.outcome === "started" && row.pr_url === head.prUrl && row.head_sha === head.headSha),
    capacity: async () => capacity(),
    reservePercent: 10,
    clock,
    log: (row) => logged.push({ ts: clock.iso(), ...row }) > 0,
    runShadow: async (_head, model) => {
      calls.push(model.model);
      return { verdict: "PASS", criteria: claims(true), costUsd: 0 };
    },
  };
  return { ports, logged, calls };
}

test("each sampled head is reviewed once by both models, in the head's own order", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-trial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, ".remudero", MODEL_TRIALS_FILE), JSON.stringify({ trials: [trial] }));
  const ledgerPath = join(stateDir, LEDGER_FILENAME);
  const calls: string[] = [];
  let servedOther = false;
  const live = liveReviewTrialPorts({
    config: { root } as Config, registrationRoot: root, ledgerPath, owner: "acme", repo: "remudero", runId: "SWEEP-1",
    reviewCommand: async (arg, args, opts) => {
      const head = args[args.indexOf(CALIBRATION_HEAD_FLAG) + 1]!;
      const model = args[args.indexOf(REVIEWER_MODEL_PIN_FLAG) + 1]!.slice("claude:".length);
      assert.ok(args.includes(REVIEWER_SHADOW_FLAG));
      assert.equal(args[args.indexOf("--repo") + 1], "acme/remudero");
      assert.equal(opts.executionMode, "semantic");
      assert.ok(opts.excludeProviders?.includes("codex"));
      assert.ok(!opts.excludeProviders?.includes("claude"));
      assert.match(opts.reviewAttemptId!, new RegExp(`^review-PR${arg}-[0-9a-f-]{36}$`));
      // The ordinary pinned shadow command admits this exact head after the live PASS merged it.
      assert.ok(isCalibrationCaseOf(args, { head: { sha: head }, merged_at: clock.iso() }));
      calls.push(`${arg}:${head}:${model}`);
      const common = { run_id: "review-attempt", task_id: `PR-${arg}`, review_attempt_id: opts.reviewAttemptId };
      appendLedger(ledgerPath, { ...common, step: reviewerShadowStep("review.reviewer", true),
        provider: "claude", model, served_model: servedOther ? "other-model" : model, subtype: "success" });
      appendLedger(ledgerPath, { ...common, step: reviewerShadowStep(REVIEWER_SHADOW_VERDICT_STEP, true), state: "success",
        head_sha: head, criteria: claims(true), reviewer_outcome: "success" });
      return 0;
    },
  });
  const ports = { ...live, clock, capacity: async () => capacity() };
  const expected: string[] = [];
  for (const arm of ["candidate", "baseline"] as const) {
    const head = selected("PASS", arm);
    appendLedger(ledgerPath, { run_id: "review-live", task_id: "W1-T1", ...posted(head, "PASS") });
    await Promise.all([reviewTrialHead(head, ports), reviewTrialHead(head, ports)]);
    await reviewTrialHead(head, ports);
    expected.push(...draw(head, "PASS")!.order.map((role) => `${head.prUrl.split("/").at(-1)}:${head.headSha}:${trial.arms[role].modelId}`));
  }
  assert.deepEqual(calls, expected);
  const paired = await readLedgerUnionRecords(stateDir, { step: MODEL_TRIAL_REVIEW_STEP, where: (row) => row.outcome === "paired" });
  assert.deepEqual(paired.map((row) => [row.sample_share, row.order]), [[1 / 16, ["candidate", "baseline"]], [1 / 16, ["baseline", "candidate"]]]);
  const another = heads.find((head) => draw(head, "PASS") !== undefined && !paired.some((row) => row.head_sha === head.headSha))!;
  appendLedger(ledgerPath, { run_id: "review-live", task_id: "W1-T2", ...posted(another, "PASS") });
  servedOther = true;
  await reviewTrialHead(another, ports);
  const rows = await readLedgerUnionRecords(stateDir, { step: MODEL_TRIAL_REVIEW_STEP });
  assert.equal(rows.at(-1)?.outcome, "unmeasured");
  assert.equal((rows.at(-1)?.candidate as { verdict: unknown }).verdict, null);
});

test("a small fixed random share of failed and of passed heads is reviewed", async () => {
  for (const [verdict, share] of [["FAIL", 1 / 4], ["PASS", 1 / 16]] as const) {
    const { ports, calls, logged } = fixture(heads.map((head) => posted(head, verdict)));
    // Partition by arrival order to verify the fixed share across both portions of the stream.
    for (const group of [heads.slice(0, 512), heads.slice(512, 1024)]) {
      const before = calls.length;
      for (const head of group) await reviewTrialHead(head, ports);
      const proportion = (calls.length - before) / (2 * group.length);
      assert.ok(Math.abs(proportion - share) < 0.04 && proportion > 0, `${verdict}: observed ${proportion}, expected ${share}`);
    }
    assert.ok(logged.length > 0);
    assert.ok(logged.every((row) => row.sample_share === share));
  }
});

test("a confirmed defect scores each model on the criterion a later head fixed", async () => {
  const defect = selected("FAIL");
  const control = selected("PASS", "baseline");
  const live = [posted(defect, "FAIL"), posted(control, "PASS")];
  const { ports, logged } = fixture(live);
  ports.runShadow = async (head, model) => ({
    verdict: "FAIL", costUsd: 0,
    criteria: head.headSha === defect.headSha ? claims(model.model === trial.arms.candidate.modelId, false) : claims(true, false),
  });
  await reviewTrialHead(defect, ports);
  const shadowOnly = { ...posted({ ...defect, headSha: "d".repeat(40) }, "PASS", new Date(clock.now() + 1_000).toISOString()),
    step: reviewerShadowStep(REVIEWER_SHADOW_VERDICT_STEP, true) };
  const score = (rows: Record<string, unknown>[]) => evaluateModelTrial(rows, trial, clock.now() + 2_000).review_comparison;
  assert.equal(score([...live, ...logged, shadowOnly])?.confirmedDefects, 0);
  const later = posted({ ...defect, headSha: "d".repeat(40) }, "PASS", shadowOnly.ts);
  await reviewTrialHead(control, ports);
  const outcome = { step: VERDICT_OUTCOME_STEP, head_sha: control.headSha, outcome: "clean", ts: later.ts };
  const result = score([...live, ...logged, shadowOnly, later, outcome]);
  assert.deepEqual(result, { confirmedDefects: 1, cleanMerges: 1, noWorse: false,
    arms: { baseline: { detected: 1, falseFails: 1 }, candidate: { detected: 0, falseFails: 1 } } });

  const twoDefects = fixture([{ ...live[0]!, decision_verdict: { criteria: claims(false, false) } }]);
  await reviewTrialHead(defect, { ...twoDefects.ports, runShadow: ports.runShadow });
  const scored = score([...twoDefects.logged, later]);
  assert.ok(scored);
  assert.equal(scored.confirmedDefects, 2);
  assert.equal(scored.arms.baseline.detected, 2);
  assert.equal(scored.arms.candidate.detected, 1);
});

test("no headroom, no live review, no trial and an unnumbered pull request start no review", async () => {
  const selectedHead = selected("FAIL");
  const row = posted(selectedHead, "FAIL");
  const unnumbered = heads.map((head) => ({ ...head, prUrl: "https://github.com/acme/remudero/pull/main" }))
    .find((head) => draw(head, "FAIL") !== undefined)!;
  const { ports, logged, calls } = fixture([row, posted(unnumbered, "FAIL")]);
  await reviewTrialHead(unnumbered, ports);
  await reviewTrialHead(selectedHead, { ...ports, readRows: async () => [] });
  await reviewTrialHead(selectedHead, { ...ports, trials: () => [{ ...trial, reviews: false }] });
  await reviewTrialHead(selectedHead, { ...ports, capacity: async () => capacity(100) });
  await reviewTrialHead(selectedHead, { ...ports, capacity: async () => undefined });
  await reviewTrialHead(selectedHead, { ...ports, capacity: async () => { throw new Error("capacity unread"); } });
  assert.deepEqual(calls, []);
  assert.deepEqual(logged.map((r) => [r.outcome, r.sample_share]), Array.from({ length: 3 }, () => ["skipped", 1 / 4]));
  assert.match(String(logged.at(-1)?.reason), /capacity unread/);
  let reads = 0;
  await reviewTrialHead(selectedHead, { ...ports, capacity: async () => capacity(reads++ === 0 ? 20 : 100) });
  assert.equal(calls.length, 1, "the second arm needs measured headroom too");
  assert.equal(logged.at(-1)?.outcome, "skipped");
});

test("one trial head at a time runs per process, and the slot is released after an unread or incomplete run", async () => {
  const first = selected("FAIL");
  const second = selected("FAIL", "baseline");
  const { ports, calls, logged } = fixture([posted(first, "FAIL"), posted(second, "FAIL")]);
  let release!: () => void;
  let entering!: () => void;
  const paused = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { entering = resolve; });
  const run = reviewTrialHead(first, { ...ports, runShadow: async () => {
    entering();
    await paused;
    throw new Error("shadow unavailable");
  } });
  await entered;
  try {
    await reviewTrialHead(second, ports);
    assert.deepEqual(calls, []);
  } finally {
    release();
    await run;
  }
  assert.equal(logged.at(-1)?.outcome, "unmeasured");
  reviewTrialHook({ ...ports, alreadyStarted: async () => { throw new Error("unread archive"); } })(second);
  await setImmediate();
  assert.match(String(logged.at(-1)?.reason), /unread archive/);
  await reviewTrialHead(second, ports);
  assert.equal(calls.length, 2);
});
