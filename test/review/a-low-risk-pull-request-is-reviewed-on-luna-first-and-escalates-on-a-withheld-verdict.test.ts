import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readReviewHistory } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { resolveClaudeModelAlias, resolveMount } from "#src/lib/mounts.js";
import { reviewDecisionDigest, REVIEW_CONTEXT } from "#src/lib/review.js";
import { requiredSemanticDecisionDigest } from "#src/lib/required-semantic-review.js";
import { REVIEW_CALIBRATION_RESULT_STEP } from "#src/lib/reviewer-calibration.js";
import { reviewerShadowStep } from "#src/lib/reviewer-health.js";
import { compareReviewerReplay, readReviewerReplayCases, readReviewerStartRows, REVIEWER_ECONOMY_DISABLED,
  REVIEWER_ECONOMY_ENABLED, REVIEWER_ECONOMY_ESCALATED, REVIEWER_ECONOMY_MODEL, reviewerStartTier,
  type EconomyReplayCase } from "#src/lib/reviewer-start-tier.js";
import { reviewMounts } from "#src/lib/review-triage.js";
import { SHADOW_JUDGE_MAX_BUDGET_USD, shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { TaskRisk } from "#src/lib/plan.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runReview } from "#test/helpers/run-task-test.js";

const url = "https://github.com/acme/remudero/pull/12";
const mounts = reviewMounts(REPO_ROOT);
const mount = resolveMount(mounts, "reviewer", "low");
const baseline = resolveClaudeModelAlias(mount.model, mounts.capabilities);
const pass = "REVIEW_VERDICT 1: PASS";
const fixtureTime = new Date(Date.now() - 60_000).toISOString();
const criterion = { claim: "ready marker is present", met: true };
const replayCase: EconomyReplayCase = {
  prUrl: url, headSha: "a".repeat(40), inputDigest: "recorded-input", recorded: [criterion], durationMs: 300,
};
const passingReplay = () => compareReviewerReplay([replayCase], async () => ({ criteria: [criterion], durationMs: 200 }));

function calibrationRows(ts: string, run: string, lunaFalseFailUpper = 0.065, lunaDetectionLower = 0.88) {
  const score = (provider: string, model: string, falseFail: [number, number], detection: [number, number]) => ({
    step: REVIEW_CALIBRATION_RESULT_STEP, provider, model, ts, epoch: 1, run_id: run, outcome: "scored",
    control_false_fail: { cases: 1000, hits: 25, rate: 0.025, lower: falseFail[0], upper: falseFail[1] },
    escaped_detection: { cases: 1000, hits: 910, rate: 0.91, lower: detection[0], upper: detection[1] },
  });
  return [
    score("codex", REVIEWER_ECONOMY_MODEL, [0.017, lunaFalseFailUpper], [lunaDetectionLower, 0.95]),
    score("claude", baseline, [0.015, 0.035], [0.89, 0.98]),
  ];
}

function fixture(t: TestContext, proof = "READY") {
  const repo = gitRepo({ scope: t, kind: "reviewer-economy" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", "reviewed source");
  const head = repo.git("rev-parse", "HEAD");
  const acceptance = [{ claim: criterion.claim, proof: `grep: ${proof} in src/marker.ts` }];
  const diff = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
  const declaredFiles = ["src/marker.ts"];
  const reportFor = (key: string, required: boolean) => {
    for (let n = 0; n < 100; n++) {
      const body = `Reviewer fixture body ${key}/${n}`;
      const digest = reviewDecisionDigest({ headSha: head, diff, report: body, body, acceptance, declaredFiles });
      if (!shadowJudgeSampled(`review:${url}:${head}:${requiredSemanticDecisionDigest(digest, required)}`)) return body;
    }
    assert.fail("no fixture report bypassed the independent advisory shadow sampler");
  };
  const ledger = writeLedger([], { scope: t });
  let attempts = 0;
  return {
    head, ledger,
    async enable() {
      ledger.append(calibrationRows(fixtureTime, "cal-before"));
      assert.equal((await readReviewerStartRows(ledger.path, baseline, url, readReviewHistory, await passingReplay())).at(0)?.step, REVIEWER_ECONOMY_ENABLED);
    },
    async run(risk: TaskRisk | undefined, opts: { text?: string; unavailable?: boolean; subtype?: string; required?: boolean;
      shadow?: boolean; recordOnly?: boolean; unresolved?: boolean; reportKey?: string; ledgerPath?: string } = {}) {
      const spawns: SpawnWorkerArgs[] = [];
      const runId = `review-fixture-${++attempts}`;
      const report = reportFor(opts.reportKey ?? runId, opts.required ?? true);
      const ledgerPath = opts.ledgerPath ?? ledger.path;
      const shim = ghShim([
        { when: "pulls/12", stdout: JSON.stringify({ number: 12, state: "open", body: report, head: { ref: "fixture", sha: head }, html_url: url }) },
        { when: "pr diff", stdout: diff }, { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" },
      ], { parent: ownedFixtureDir(t, "reviewer-economy-gh").dir });
      const previousPath = process.env.PATH;
      process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
      try {
        const verdict = await runReview({ owner: "acme", repo: "remudero", prUrl: url, report,
          task: { id: "W1-T14043", files: declaredFiles, acceptance, risk, budget_usd: 0.5,
            ...(opts.unresolved ? { declaredContract: { budget_usd: 0.5 } } : {}) },
          settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused", installRoot: REPO_ROOT },
          requireSemanticReview: opts.required ?? true, headCheckoutDir: repo.dir, ledgerPath, runId,
          reviewerMount: mount, budgetUsd: 0.5, shadow: opts.shadow, ...(opts.recordOnly ? { recordOnly: true } : {}),
          log: (step, fields = {}) => appendLedger(ledgerPath, { run_id: runId, task_id: "W1-T14043",
            step: step === REVIEWER_ECONOMY_ESCALATED ? step : reviewerShadowStep(step, opts.shadow === true), ...fields,
            ...(opts.recordOnly && (step === "review.reviewer" || step === "review.semantic_incomplete") ? { record_only: true } : {}) }),
          say: () => {}, account: result => result, runtimeImageSha: null,
          reviewerSpawnWorker: async args => {
            assert.notEqual(args.maxBudgetUsd, SHADOW_JUDGE_MAX_BUDGET_USD);
            spawns.push(args);
            const economy = args.economyFirst !== undefined && opts.unavailable !== true;
            args.economyFirst?.onDecision?.(economy ? "economy-first" : "no-codex-capacity");
            const servedModel = economy ? REVIEWER_ECONOMY_MODEL : baseline;
            return { sessionId: runId, text: opts.text ?? pass, blocks: [], stderr: "", subtype: opts.subtype ?? "success",
              exit: { kind: "exit", code: 0 }, isError: false, apiError: false, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
              model: args.model!, routedModel: servedModel, servedModel, effort: args.effort!, provider: economy ? "codex" : "claude",
              tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
              qualitySuspect: false, workerDurationMs: 100 } satisfies WorkerResult;
          },
          readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
        });
        return { spawns, verdict, calls: shim.calls(), rows: readLedgerLines(ledgerPath).filter(row => row.run_id === runId) };
      } finally {
        process.env.PATH = previousPath;
      }
    },
  };
}

test("W1-T14043 criterion 1: an enabled low-risk head asks for the lower capability and records the actual start", async t => {
  const review = fixture(t);
  await review.enable();
  const { spawns, rows } = await review.run("low");
  assert.equal(spawns[0]?.economyFirst?.codexCapability, "economy");
  assert.equal(rows.find(row => row.step === "review.reviewer")?.start_capability, "economy");
  assert.equal(rows.find(row => row.step === "review.reviewer")?.routed_model, REVIEWER_ECONOMY_MODEL);
  const fallback = await review.run("low", { unavailable: true });
  assert.equal(fallback.spawns[0]?.economyFirst?.codexCapability, "economy");
  assert.equal(fallback.rows.find(row => row.step === "review.reviewer")?.start_capability, undefined);
  assert.equal(fallback.rows.find(row => row.step === "review.reviewer")?.routed_model, baseline);
});

test("W1-T14043 criterion 2: withheld, incomplete and floor-contradicted economy attempts escalate once on their head", async t => {
  for (const cause of ["withheld", "incomplete", "floor-contradicted"] as const) {
    await t.test(cause, async sub => {
      const review = fixture(sub, cause === "floor-contradicted" ? "ABSENT" : "READY");
      await review.enable();
      const first = await review.run("low", cause === "withheld" ? { subtype: "error_max_turns" } : cause === "incomplete" ? { text: "" } : {});
      const prior = first.rows.find(row => row.step === "review.reviewer");
      assert.ok(prior?.review_attempt_id);
      writeLedger([], { dir: review.ledger.dir, rotations: [
        { at: new Date().toISOString(), rows: readLedgerLines(review.ledger.path), gz: true },
      ] });
      const second = await review.run("low");
      assert.equal(second.spawns[0]?.economyFirst, undefined);
      assert.equal(second.spawns[0]?.model, mount.model);
      assert.equal(second.spawns[0]?.effort, mount.effort);
      assert.equal(second.spawns[0]?.maxTurns, mount.maxTurns);
      const escalated = second.rows.filter(row => row.step === REVIEWER_ECONOMY_ESCALATED);
      assert.deepEqual(escalated.map(row => [row.prior_attempt_id, row.from_model, row.to_model, row.cause]),
        [[prior.review_attempt_id, REVIEWER_ECONOMY_MODEL, baseline, cause]]);
      const ledgerRows = await readReviewerStartRows(review.ledger.path, baseline, url, readReviewHistory);
      const unrelated = reviewerStartTier({ taskRisk: "low", ledgerRows, prUrl: url, headSha: replayCase.headSha });
      assert.equal(unrelated.start, "economy-first");
      const third = await review.run("low");
      assert.equal(third.spawns[0]?.economyFirst, undefined);
      assert.ok(!third.rows.some(row => row.step === REVIEWER_ECONOMY_ESCALATED));
    });
  }
});

test("W1-T14043 criterion 3: tiers stay at the mount for any risk before enablement and for ineligible risks afterward", async t => {
  const review = fixture(t);
  for (const risk of ["low", "medium", "high", undefined] as const) {
    const attempted = await review.run(risk);
    assert.equal(attempted.spawns[0]?.economyFirst, undefined);
  }
  await review.enable();
  for (const risk of ["medium", "high", undefined] as const) {
    const { spawns } = await review.run(risk);
    assert.equal(spawns[0]?.economyFirst, undefined);
    assert.deepEqual([spawns[0]?.model, spawns[0]?.effort, spawns[0]?.maxTurns], [mount.model, mount.effort, mount.maxTurns]);
  }
  const defaulted = await review.run("low", { unresolved: true });
  assert.equal(defaulted.spawns[0]?.economyFirst, undefined);
});

test("W1-T14043 criterion 4: the replay gates economy and the spawn leaves the prompt and required floor verdict intact", async t => {
  const review = fixture(t, "ABSENT");
  const old = await review.run("low", { reportKey: "same", ledgerPath: writeLedger([], { scope: t }).path });
  const badReplay = await compareReviewerReplay([replayCase], async (_, tier) => ({
    criteria: [{ ...criterion, met: tier === "mount-tier" }], durationMs: 200,
  }));
  assert.equal(badReplay.passes, false);
  review.ledger.append(calibrationRows(fixtureTime, "cal-before"));
  assert.deepEqual(await readReviewerStartRows(review.ledger.path, baseline, url, readReviewHistory, badReplay), []);
  assert.ok(!readLedgerLines(review.ledger.path).some(row => row.step === REVIEWER_ECONOMY_ENABLED));
  await review.enable();
  const enabled = await review.run("low", { reportKey: "same" });
  assert.equal(enabled.spawns[0]?.economyFirst?.codexCapability, "economy");
  assert.ok(enabled.spawns[0] && old.spawns[0]);
  assert.equal(enabled.spawns[0].prompt.replaceAll(enabled.spawns[0].cwd, "<checkout>"),
    old.spawns[0].prompt.replaceAll(old.spawns[0].cwd, "<checkout>"));
  assert.deepEqual([enabled.spawns[0]?.effort, enabled.spawns[0]?.maxTurns], [old.spawns[0]?.effort, old.spawns[0]?.maxTurns]);
  assert.equal(enabled.verdict.state, "failure");
  assert.equal(enabled.verdict.criteria[0]?.proof_exec, "executed_fail");
  assert.equal(enabled.rows.find(row => row.step === "review.posted")?.context, REVIEW_CONTEXT);
  const shadow = await review.run("low", { shadow: true });
  assert.equal(shadow.spawns[0]?.economyFirst, undefined);
  assert.ok(!shadow.calls.some(call => call.includes("POST") && call.includes("/statuses/")));
});

test("W1-T14043 criterion 5: the replay and the latest scored calibration must both pass", async t => {
  const replay = await passingReplay();
  const initial = writeLedger([], { scope: t });
  assert.deepEqual(await readReviewerStartRows(initial.path, baseline, url, readReviewHistory, replay), []);
  const prior = calibrationRows(new Date(Date.parse(fixtureTime) - 1000).toISOString(), "prior-good");
  for (const [upper, lower] of [[0.066, 0.889], [0.065, 0.879]] as const) {
    const ledger = writeLedger(calibrationRows(fixtureTime, "recent-bad", upper, lower), { scope: t,
      rotations: [{ at: String(prior[0]!.ts), rows: prior, gz: true }] });
    assert.deepEqual(await readReviewerStartRows(ledger.path, baseline, url, readReviewHistory, replay), []);
    assert.ok(!readLedgerLines(ledger.path).some(row => row.step === REVIEWER_ECONOMY_ENABLED));
  }
  initial.append(calibrationRows(fixtureTime, "known-answers"));
  const [enabled] = await readReviewerStartRows(initial.path, baseline, url, readReviewHistory, replay);
  assert.equal(enabled?.step, REVIEWER_ECONOMY_ENABLED);
  assert.ok(enabled);
  assert.partialDeepStrictEqual(enabled, {
    calibration: { calibration_run_id: "known-answers", luna: { control_false_fail: { cases: 1000 } } },
    replay: { mount_duration_ms: [200, 200], luna_duration_ms: [200] },
  });

  const source = writeLedger([], { scope: t, rotations: [{ at: fixtureTime, gz: true, rows: [
    { step: "review.semantic_mode", run_id: "recorded", task_risk: "low", ts: fixtureTime },
    { step: "review.reviewer", run_id: "recorded", worker_duration_ms: 300, ts: fixtureTime },
    { step: "review.posted", run_id: "recorded", pr_url: url, head_sha: replayCase.headSha, reviewer_outcome: "success",
      review_input_digest: replayCase.inputDigest, decision_verdict: { criteria: replayCase.recorded }, ts: fixtureTime },
  ] }] });
  assert.deepEqual(await readReviewerReplayCases(source.dir, 10, readReviewHistory), [replayCase]);
  const withheld = await compareReviewerReplay([replayCase], async (_, tier) => ({
    durationMs: 200, ...(tier === "mount-tier" ? { criteria: [criterion] } : {}),
  }));
  assert.equal(withheld.passes, false);
  assert.equal(withheld.luna_withheld, 1);
});

test("W1-T14043 criterion 6: newer calibration or a Luna incident disables routing until a fresh passing result", async t => {
  for (const cause of ["calibration-outside-margin", "evaluator-divergence"] as const) {
    await t.test(cause, async sub => {
      const review = fixture(sub);
      await review.enable();
      const ts = new Date(Date.now() + 1).toISOString();
      review.ledger.append(cause === "calibration-outside-margin" ? calibrationRows(ts, "bad", 0.15) :
        [{ step: "reviewer.model_divergence_opened", model: REVIEWER_ECONOMY_MODEL, ts, incident_id: "luna-divergence" }]);
      const disabled = await review.run("low");
      assert.equal(disabled.spawns[0]?.economyFirst, undefined);
      const rows = readLedgerLines(review.ledger.path);
      const marker = rows.find(row => row.step === REVIEWER_ECONOMY_DISABLED);
      assert.equal(marker?.reason, cause);
      assert.equal((await review.run("low")).spawns[0]?.economyFirst, undefined);
      const fresh = new Date(Math.max(Date.parse(String(marker.ts)), Date.parse(ts)) + 1).toISOString();
      review.ledger.append(calibrationRows(fresh, "fresh-good"));
      assert.equal((await review.run("low")).spawns[0]?.economyFirst?.codexCapability, "economy");
      assert.equal(readLedgerLines(review.ledger.path).filter(row => row.step === REVIEWER_ECONOMY_DISABLED).length, 1);
    });
  }
});
