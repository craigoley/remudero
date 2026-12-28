// W1-T15448: a live review is paired, while measured capacity has room, with a shadow review on the other provider,
// and each pair is scored once the pull request's later history shows which verdict was right. These tests drive the
// pairing module through its injected ports, the live ports over a temp ledger with a fake review command, and the
// review lane's own postReview effect.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { reviewCommand } from "#src/cli/commands/review.js";
import { fixedClock } from "#src/lib/clock.js";
import { requiredSemanticDecisionDigest } from "#src/lib/required-semantic-review.js";
import { reviewDecisionDigest, reviewLanePr } from "#src/lib/review.js";
import { shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import type { Config } from "#src/lib/config.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import type { MeasurementCadenceReportOpts } from "#src/lib/measurement-cadence.js";
import { withTempDir } from "#src/lib/tmp.js";
import { VERDICT_OUTCOME_STEP } from "#src/lib/verdict-calibration.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  criterionDisagreements, liveShadowPairPorts, scoreShadowPairsFromLedger, readShadowPairRows, REVIEW_SHADOW_HEAD_MOVED_STEP, shadowAttemptIdFor, newlyScoredPairRows, pairLiveReview, pairScores, postedLiveReviewOf,
  REVIEW_SHADOW_PAIR_SCORED_STEP, REVIEW_SHADOW_PAIR_STEP, scorePair, shadowPairAdmission, shadowPairFromRow, shadowPairHook,
  type PostedLiveReview, type ShadowPairPorts, type ShadowReviewOutcome,
} from "#src/lib/review-shadow-pairs.js";
import { REVIEW_RECORD_ONLY_FLAG } from "#src/lib/review-record.js";
import { CALIBRATION_HEAD_FLAG, REVIEWER_MODEL_PIN_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG, reviewerShadowStep } from "#src/lib/reviewer-health.js";
import { installDetachedWorkHost, resetChildWork, type OpenPrView } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildMeasurementCadenceDaemonHooks, buildSweepEffects, runReview } from "#test/helpers/run-task-test.js";

const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const C1 = "criterion one holds";
const C2 = "criterion two holds";

type Row = Record<string, unknown>;
/** The only attempt-id shape `rmd review` accepts (run-task.ts acceptedReviewAttemptId). */
const REAL_ATTEMPT_ID = /^review-PR[1-9][0-9]*-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function postedRow(o: { provider: string; model: string; state: "success" | "failure"; met: [boolean, boolean]; head?: string; ts?: string }): Row {
  return {
    step: "review.posted", ts: o.ts ?? "2026-12-01T05:00:00.000Z", pr_url: PR_URL, head_sha: o.head ?? HEAD, state: o.state,
    review_attempt_id: "live-attempt",
    evaluator_provenance: { provider: o.provider, requestedModel: o.model },
    decision_verdict: { state: o.state, criteria: [{ claim: C1, met: o.met[0] }, { claim: C2, met: o.met[1] }] },
  };
}

const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity => ({
  provider, readable: true, windows: [{ name: "weekly", usedPercent }],
});

function fakePorts(rows: Row[], o: { capacity?: ProviderCapacity | undefined; outcome?: ShadowReviewOutcome } = {}) {
  const runs: Array<{ live: PostedLiveReview; provider: string; model: string; attemptId: string }> = [];
  const logged: Row[] = [];
  const ports: ShadowPairPorts = {
    readRows: async () => [...rows, ...logged],
    capacity: async (provider) => ("capacity" in o ? o.capacity : capacity(provider as "claude" | "codex", 10)),
    reservePercent: 5,
    runShadow: async (live, model, attemptId) => {
      runs.push({ live, provider: model.provider, model: model.model, attemptId });
      return o.outcome ?? { verdict: "PASS", criteria: [{ claim: C1, met: true }, { claim: C2, met: true }], costUsd: 0.4 };
    },
    log: (row) => logged.push(row),
    clock: fixedClock(Date.parse("2026-12-01T05:10:00.000Z")),
    prState: async () => "open",
  };
  return { ports, runs, logged };
}

test("W1-T15448 a live PASS and fresh shadow FAIL yield a disagreement and a scored pair; a posted live review gets one shadow review on the other provider that publishes nothing", async (t) => {
  await t.test("a codex live review is shadowed once on claude with the newest claude model pinned", async () => {
    const rows = [
      postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }),
    ];
    const { ports, runs, logged } = fakePorts(rows);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "paired");
    assert.deepEqual(runs.map((r) => [r.provider, r.model, r.live.headSha]), [["claude", "claude-sonnet-5-5", HEAD]]);
    assert.equal(logged.filter((r) => r.step === REVIEW_SHADOW_PAIR_STEP).length, 1);
    // One shadow per head: the same head again starts none.
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "already-paired");
    assert.equal(runs.length, 1);
  });

  await t.test("the lane's hook never rejects: a pairing that cannot read the ledger writes an unread row naming why", async () => {
    const { ports, logged } = fakePorts([]);
    ports.readRows = async () => { throw new Error("the ledger union is incomplete"); };
    shadowPairHook(ports)({ prUrl: PR_URL, headSha: HEAD });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(logged.map((r) => [r.step, r.outcome, r.reason]), [[REVIEW_SHADOW_PAIR_STEP, "unread", "the ledger union is incomplete"]]);
  });

  await t.test("no posted live review at the head starts no shadow and writes no row", async () => {
    const { ports, runs, logged } = fakePorts([postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false], head: LATER_HEAD })]);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "no-live-review");
    assert.equal(runs.length, 0);
    assert.equal(logged.length, 0);
  });

  await t.test("the live ports pair through the review command with the real attempt-id shape and the reviewed head pinned", async () => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15448-live-`));
    try {
      const ledgerPath = join(root, "state", "ledger.ndjson");
      const calls: Array<{ pr: string; args: string[]; opts: Record<string, unknown> }> = [];
      // The fake command keeps the real command's two contracts: it drops an attempt id `rmd review` would not accept
      // (so no row carries it), and it judges the head GitHub holds NOW, declining unjudged when the pin names another.
      let currentHead = HEAD;
      const ports = liveShadowPairPorts({
        config: { root } as never, ledgerPath, owner: "acme", repo: "remudero", runId: "t15448", readPull: async () => ({ state: "open" }),
        reviewCommand: async (pr, args, opts) => {
          calls.push({ pr, args, opts: opts as Record<string, unknown> });
          const id = REAL_ATTEMPT_ID.test(String(opts.reviewAttemptId)) && String(opts.reviewAttemptId).startsWith(`review-PR${pr}-`) ? opts.reviewAttemptId : undefined;
          const pinned = args[args.indexOf(CALIBRATION_HEAD_FLAG) + 1];
          if (pinned !== currentHead) {
            appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", step: `shadow.${REVIEW_SHADOW_HEAD_MOVED_STEP}`, review_attempt_id: id,
              pr_number: 41, pinned_head_sha: pinned, current_head_sha: currentHead });
            return 2;
          }
          appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", step: "shadow.review.reviewer", review_attempt_id: id, provider: "claude", model: "claude-sonnet-5-5" });
          appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", step: "shadow.review.shadow_verdict", review_attempt_id: id, state: "failure",
            head_sha: currentHead, pr_url: PR_URL, reviewer_outcome: "success", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }] });
          return 0;
        },
      });
      ports.capacity = async (provider) => capacity(provider as "claude" | "codex", 10);
      await withLiveWritesAllowed(async () => {
        appendLedger(ledgerPath, { run_id: "x", task_id: "PR-41", ...postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }) } as never);
        appendLedger(ledgerPath, { run_id: "x", task_id: "PR-41", ...postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }) } as never);
        assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "paired");
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.pr, "41");
      assert.ok(calls[0]!.args.includes(REVIEWER_SHADOW_FLAG), "the shadow flag: the review posts no status, comment or label");
      assert.equal(calls[0]!.args[calls[0]!.args.indexOf(CALIBRATION_HEAD_FLAG) + 1], HEAD, "the reviewed head is pinned");
      assert.equal(calls[0]!.args[calls[0]!.args.indexOf(REVIEWER_MODEL_PIN_FLAG) + 1], "claude:claude-sonnet-5-5");
      assert.match(String(calls[0]!.opts.reviewAttemptId), REAL_ATTEMPT_ID);
      assert.equal((calls[0]!.opts.excludeProviders as string[]).includes("claude"), false);
      assert.equal((calls[0]!.opts.excludeProviders as string[]).includes("codex"), true);
      const pair = (await readShadowPairRows(join(root, "state"))).find((r) => r.step === REVIEW_SHADOW_PAIR_STEP)!;
      assert.equal((pair.shadow as Row).verdict, "FAIL", "the shadow's rows carry the attempt id the reader filters on");
      assert.deepEqual(pair.disagreements, []);

      // GitHub advances the pull request: the pinned shadow judges nothing, and the pair says so rather than judging the replacement.
      currentHead = LATER_HEAD;
      const live = postedLiveReviewOf(postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }))!;
      const moved = await withLiveWritesAllowed(() => ports.runShadow(live, { provider: "claude", model: "claude-sonnet-5-5" }, shadowAttemptIdFor(41)));
      assert.equal(moved.verdict, null);
      assert.match(String(moved.reason), new RegExp(`moved to ${LATER_HEAD} before the shadow started`));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await t.test("a live PASS and fresh shadow FAIL yield a disagreement and a scored pair", async (t) => {
    const checkout = gitRepo({ scope: t, kind: "t15448-pair-review" });
    mkdirSync(join(checkout.dir, "src"));
    writeFileSync(join(checkout.dir, "src/marker.ts"), "export const READY = true;\n");
    checkout.git("add", "src/marker.ts");
    checkout.git("commit", "-qm", "fixture proof");
    const headSha = checkout.git("rev-parse", "HEAD");
    const stateDir = join(checkout.dir, ".git");
    const ledgerPath = join(stateDir, LEDGER_FILENAME);
    const diff = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
    const acceptance = [{ claim: C1, proof: "grep: READY in src/marker.ts" }];
    const task = { id: "W1-T1", files: ["src/marker.ts"], acceptance, risk: "low" as const, budget_usd: 0.5 };
    let report = "pair review";
    while (shadowJudgeSampled(`review:${PR_URL}:${headSha}:${requiredSemanticDecisionDigest(
      reviewDecisionDigest({ headSha, diff, report, body: report, acceptance, declaredFiles: task.files }), true)}`)) {
      report += ".";
    }
    const shim = ghShim([
      { when: "pulls/41/reviews", stdout: "[]" },
      { when: "pulls/41", stdout: JSON.stringify({ number: 41, state: "open", html_url: PR_URL, head: { sha: headSha, ref: "fixture" }, body: report }) },
      { when: "pr diff", stdout: diff },
      { when: "/statuses?", stdout: "[[]]" },
      { when: "/status", stdout: '{"statuses":[]}' },
      { when: "api", stdout: "{}" },
    ]);
    const originalPath = process.env.PATH;
    process.env.PATH = `${shim.dir}:${originalPath ?? ""}`;
    t.after(() => {
      process.env.PATH = originalPath;
      rmSync(shim.dir, { recursive: true, force: true });
    });
    const config = { root: checkout.dir, claudeBin: "/unused" } as Config;
    const spawns: string[] = [];
    const evaluate = async (model: { provider: "codex" | "claude"; model: string }, shadow: boolean, runId: string) => runReview({
      owner: "acme", repo: "remudero", prUrl: PR_URL, task, report, shadow,
      requireSemanticReview: true, runtimeImageSha: null, readReviewReuseFacts: () => undefined,
      settingsFile: join(checkout.dir, "settings.json"), config, headCheckoutDir: checkout.dir, ledgerPath, runId,
      log: (step, fields = {}) => appendLedger(ledgerPath, {
        run_id: runId, task_id: task.id, step: reviewerShadowStep(step, shadow), review_attempt_id: runId, ...fields,
      }),
      say: () => {}, account: (result) => result,
      reviewerMount: { ...model, effort: "high", maxTurns: 10, contextBudget: 120_000 }, budgetUsd: 0.5,
      reviewerSpawnWorker: async ({ model: requested, mountProvider }) => {
        assert.ok(requested, "the reviewer receives a model");
        spawns.push(`${mountProvider}:${requested}`);
        return {
          sessionId: runId, text: shadow ? "REVIEW_VERDICT 1: FAIL (a) The condition in the claim does not hold." : "REVIEW_VERDICT 1: PASS",
          blocks: [], stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1,
          permissionDenials: [], childEnvKeys: [], model: requested, provider: mountProvider, effort: "high",
          tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
          qualitySuspect: false, subtype: "success", isError: false, apiError: false,
        };
      },
      disarm: () => "not-armed", arm: () => "ledger-refused",
    } satisfies Parameters<typeof runReview>[0]);
    await withLiveWritesAllowed(async () => {
      const liveModel = { provider: "codex", model: "gpt-6.2-sol" } as const;
      const live = await evaluate(liveModel, false, "live-review");
      assert.equal(live.state, "success");
      const replay = await evaluate(liveModel, false, "live-review-repeat");
      assert.equal(replay.decisionDisposition, "replayed", "ordinary live reviews still reuse a settled decision");
      assert.ok((await readShadowPairRows(stateDir)).some((row) => row.step === "review.posted" && row.head_sha === headSha));
      appendLedger(ledgerPath, { run_id: "earlier", task_id: task.id, ...postedRow({
        provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: LATER_HEAD,
      }) } as never);
      const callsBeforeShadow = shim.calls().length;
      let shadowReviewCalls = 0;
      const ports = liveShadowPairPorts({
        config, ledgerPath, owner: "acme", repo: "acme/remudero", runId: "t15448-pair", readPull: async () => ({ state: "open" }),
        reviewCommand: async (_pr, args, opts) => {
          shadowReviewCalls++;
          const [provider, model] = args[args.indexOf(REVIEWER_MODEL_PIN_FLAG) + 1]!.split(":");
          assert.equal(provider, "claude");
          const outcome = await evaluate({ provider, model: model! }, args.includes(REVIEWER_SHADOW_FLAG), opts.reviewAttemptId!);
          assert.equal(outcome.reviewDecisionDigest, live.reviewDecisionDigest, "both providers judge the same review inputs");
          return outcome.decisionDisposition === "replayed" ? 0 : 1;
        },
      });
      ports.capacity = async () => capacity("claude", 10);
      const target = { prUrl: PR_URL, headSha };
      assert.equal(await pairLiveReview(target, ports), "paired");
      assert.equal(await pairLiveReview(target, ports), "already-paired");
      // W1-T15413: a failing semantic judgment is asked again before it stands, so the shadow's FAIL takes a second
      // sample on its own provider. Both samples fail, so no third is taken.
      assert.equal(shadowReviewCalls, 1);
      assert.deepEqual(spawns, ["codex:gpt-6.2-sol", "claude:claude-sonnet-5-5", "claude:claude-sonnet-5-5"]);
      assert.deepEqual(shim.calls().slice(callsBeforeShadow).filter((call) => /-X (POST|PATCH|PUT|DELETE)|[- ]f (state|body)=|pr (comment|edit|merge)/.test(call)), []);
      const [pair] = (await readShadowPairRows(stateDir)).filter((row) => row.step === REVIEW_SHADOW_PAIR_STEP);
      assert.equal((pair!.shadow as Row).verdict, "FAIL");
      assert.deepEqual(pair!.disagreements, [{ criterion: 1, claim: C1, live_met: true, shadow_met: false }]);
      assert.equal(await scoreShadowPairsFromLedger(ledgerPath, "before-outcome", ports.clock), 0);
      appendLedger(ledgerPath, { run_id: "outcome", task_id: task.id, step: VERDICT_OUTCOME_STEP, head_sha: headSha, outcome: "clean" });
      assert.equal(await scoreShadowPairsFromLedger(ledgerPath, "after-outcome", ports.clock), 1);
      assert.equal(await scoreShadowPairsFromLedger(ledgerPath, "repeated-outcome", ports.clock), 0);
      const scores = pairScores(await readShadowPairRows(stateDir));
      assert.deepEqual(scores.map(({ provider, controlFalseFail }) => [provider, controlFalseFail.hits, controlFalseFail.cases]), [
        ["claude", 1, 1], ["codex", 0, 1],
      ]);
    });
  });

  await t.test("a record-only review declines a head its open pull request has moved off", async () => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15448-cmd-`));
    try {
      let judged = 0;
      const attemptId = shadowAttemptIdFor(41);
      const host = {
        GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
        acceptedReviewAttemptId: (value: unknown) => (typeof value === "string" && REAL_ATTEMPT_ID.test(value) ? value : undefined),
        realDeps: () => ({ reviewWorktree: { fetch: () => { throw new Error("a moved head fetches nothing"); } } }),
        liveWorkerRunIds: new Set(),
      } as never;
      const code = await withLiveWritesAllowed(() => reviewCommand(host, "41",
        ["--repo", "acme/remudero", REVIEWER_SHADOW_FLAG, CALIBRATION_HEAD_FLAG, HEAD, REVIEWER_MODEL_PIN_FLAG, "claude:claude-sonnet-5-5",
          REVIEW_RECORD_ONLY_FLAG, join(root, "decision.json")], {
          reviewAttemptId: attemptId,
          resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }),
          fetchView: () => ({ number: 41, state: "open", html_url: PR_URL, head: { sha: LATER_HEAD, ref: "feature" }, body: "" }),
          loadConfig: () => ({ root, installRoot: root, claudeBin: "/bin/true" }),
          runReview: async () => { judged++; throw new Error("a moved head is never judged"); },
        } as never));
      assert.equal(code, 2);
      assert.equal(judged, 0);
      const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
      const row = rows.find((r) => r.step === `shadow.${REVIEW_SHADOW_HEAD_MOVED_STEP}`)!;
      assert.deepEqual([row.pinned_head_sha, row.current_head_sha, row.review_attempt_id, row.judged], [HEAD, LATER_HEAD, attemptId, false]);
      assert.equal(existsSync(join(root, "decision.json")), false, "no other host gets a decision to post");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await t.test("the review lane starts the pairing after a full review settles, and never for another mode", async () => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15448-lane-`));
    try {
      const pairedHeads: string[] = [];
      const { ports } = fakePorts([]);
      const lanePorts: ShadowPairPorts = { ...ports, readRows: async () => { pairedHeads.push("read"); return []; } };
      const effects = buildSweepEffects({
        owner: "acme", repo: "remudero", localRepoName: "not-remudero", config: { root } as never, ledgerPath: join(root, "ledger.ndjson"), runId: "t15448-lane",
        plan: { tasks: [], byId: new Map() } as never,
        log: () => {},
        reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: "c".repeat(40), originMainSha: "c".repeat(40), advance: "none" as const }),
        reviewRunner: async () => 0,
        pairAfterLiveReviewImpl: shadowPairHook(lanePorts),
      });
      const pr = { prNumber: 41, prUrl: PR_URL, headSha: HEAD, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
        lastActivityAt: "2026-12-01T05:00:00Z", autoMergeArmed: false, body: "" } as unknown as OpenPrView;
      await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "reuse", judgedHeadSha: HEAD }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(pairedHeads, [], "a mode other than full-review starts no pairing");
      await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "full-review" }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(pairedHeads.length > 0, "the full review's settle read the ledger for its live review");

      const readsBeforeHosted = pairedHeads.length;
      let rejectHosted!: (reason: Error) => void;
      const settled = new Promise<never>((_resolve, reject) => { rejectHosted = reject; });
      installDetachedWorkHost({
        hosts: new Set(["review"]), mode: () => "on",
        spawnReview: async () => ({ runId: "t15448-hosted-review", settled }),
        spawnFix: async () => undefined,
      });
      try {
        await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "full-review" }));
        assert.equal(pairedHeads.length, readsBeforeHosted, "the hosted review has not settled");
        rejectHosted(new Error("detached review exited with code 1 after posting FAIL"));
        await new Promise((resolve) => setImmediate(resolve));
        assert.ok(pairedHeads.length > readsBeforeHosted, "a hosted FAIL also checks for its posted verdict");
      } finally {
        installDetachedWorkHost(undefined);
        resetChildWork();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("W1-T16175: a shadow of an admitted review is handed no admission", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16175-shadow-`));
  try {
    const live: Array<number | undefined> = [];
    const shadow: Array<number | undefined> = [];
    const effects = buildSweepEffects({
      owner: "acme", repo: "remudero", localRepoName: "not-remudero", config: { root } as never, ledgerPath: join(root, "ledger.ndjson"), runId: "t16175-shadow",
      plan: { tasks: [], byId: new Map() } as never,
      log: () => {},
      reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: "c".repeat(40), originMainSha: "c".repeat(40), advance: "none" as const }),
      reviewRunner: async () => { live.push(reviewLanePr.admittedAtMs()); return 0; },
      pairAfterLiveReviewImpl: () => { shadow.push(reviewLanePr.admittedAtMs()); },
    });
    const pr = { prNumber: 41, prUrl: PR_URL, headSha: HEAD, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: "2026-12-01T05:00:00Z", autoMergeArmed: false, body: "" } as unknown as OpenPrView;
    await reviewLanePr.admitted({ prUrl: PR_URL }, 1_796_000_000_000, () =>
      withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "full-review" })));
    assert.deepEqual([live, shadow], [[1_796_000_000_000], [undefined]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15448 a shadow review starts on measured headroom and a skip names the short resource", async (t) => {
  const live = postedLiveReviewOf(postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }))!;
  await t.test("headroom above the reserve admits; at the reserve it is skipped as headroom", () => {
    assert.deepEqual(shadowPairAdmission(live, "claude-sonnet-5-5", capacity("claude", 60), 5), { admitted: true, provider: "claude", model: "claude-sonnet-5-5", headroomPercent: 40 });
    const skip = shadowPairAdmission(live, "claude-sonnet-5-5", capacity("claude", 96), 5);
    assert.equal(skip.admitted, false);
    assert.equal(!skip.admitted && skip.short, "headroom");
    assert.equal(skip.headroomPercent, 4);
  });
  await t.test("subscription headroom alone admits: a codex account past its reserve with prepaid credits is a headroom skip", () => {
    const codexLive = postedLiveReviewOf(postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "failure", met: [true, false] }))!;
    const credited: ProviderCapacity = { ...capacity("codex", 100), credits: { hasCredits: true, unlimited: false, balance: 40 } };
    const skip = shadowPairAdmission(codexLive, "gpt-6.2-sol", credited, 5);
    assert.equal(skip.admitted, false, "the auction would admit this on the codex-credits lane; a shadow does not");
    assert.equal(!skip.admitted && skip.short, "headroom");
    assert.match(!skip.admitted ? skip.reason : "", /no subscription headroom above the reserve .*codex-credits lane is not spent/);
    assert.equal(shadowPairAdmission(codexLive, "gpt-6.2-sol", capacity("codex", 50), 5).admitted, true);
  });
  await t.test("an unread capacity, a missing model and an unpaired provider each name their own short resource", () => {
    const short = (a: ReturnType<typeof shadowPairAdmission>) => (a.admitted ? "admitted" : a.short);
    assert.equal(short(shadowPairAdmission(live, "m", undefined, 5)), "capacity-unread");
    assert.equal(short(shadowPairAdmission(live, "m", { provider: "claude", readable: false, windows: [] }, 5)), "capacity-unread");
    assert.equal(short(shadowPairAdmission(live, undefined, capacity("claude", 10), 5)), "no-shadow-model");
    assert.equal(short(shadowPairAdmission({ provider: "cash" }, "m", capacity("claude", 10), 5)), "no-paired-provider");
  });
  await t.test("a skipped pair writes one row naming the short resource and starts no review", async () => {
    const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
    const { ports, runs, logged } = fakePorts(rows, { capacity: capacity("claude", 99) });
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "skipped");
    assert.equal(runs.length, 0);
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.outcome, "skipped");
    assert.equal(logged[0]!.short_resource, "headroom");
    assert.match(String(logged[0]!.reason), /below-reserve \(1% remaining, reserve 10%\)/);
  });
  await t.test("a throwing capacity read is skipped as capacity-unread", async () => {
    const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
    const { ports, logged } = fakePorts(rows);
    ports.capacity = async () => { throw new Error("probe timed out"); };
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "skipped");
    assert.equal(logged[0]!.short_resource, "capacity-unread");
  });
  await t.test("no count bound: every head with headroom gets its shadow, however many", async () => {
    const heads = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(40, "0"));
    const rows: Row[] = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      ...heads.map((head) => postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false], head }))];
    const { ports, runs } = fakePorts(rows);
    for (const head of heads) assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: head }, ports), "paired");
    assert.equal(runs.length, heads.length);
  });
});

test("W1-T15448 a pair row holds both verdicts and every criterion they disagree on", async (t) => {
  const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
    postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
  await t.test("both providers, models, verdicts and the one disagreement", async () => {
    const { ports, logged } = fakePorts(rows);
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    const row = logged[0]!;
    assert.equal(row.outcome, "paired");
    assert.deepEqual([(row.live as Row).provider, (row.live as Row).model, (row.live as Row).verdict], ["codex", "gpt-6.2-sol", "FAIL"]);
    assert.deepEqual([(row.shadow as Row).provider, (row.shadow as Row).model, (row.shadow as Row).verdict], ["claude", "claude-sonnet-5-5", "PASS"]);
    assert.deepEqual(row.disagreements, [{ criterion: 2, claim: C2, live_met: false, shadow_met: true }]);
    assert.match(String((row.shadow as Row).review_attempt_id), /^review-PR41-[0-9a-f-]{36}$/);
  });
  await t.test("a shadow with no verdict is recorded with its reason and null disagreements, and never scored", async () => {
    const { ports, logged } = fakePorts(rows, { outcome: { verdict: null, criteria: null, costUsd: null, reason: "the reviewer's outcome was error" } });
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    assert.equal(logged[0]!.disagreements, null);
    assert.equal((logged[0]!.shadow as Row).reason, "the reviewer's outcome was error");
    assert.equal(shadowPairFromRow(logged[0]!), undefined);
  });
  await t.test("a shadow that throws is recorded as no verdict", async () => {
    const { ports, logged } = fakePorts(rows);
    ports.runShadow = async () => { throw new Error("spawn EAGAIN"); };
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    assert.match(String((logged[0]!.shadow as Row).reason), /could not run: spawn EAGAIN/);
  });
  await t.test("disagreements match by claim, and a claim only one side judged is not one", () => {
    assert.deepEqual(criterionDisagreements([{ claim: C1, met: false }, { claim: C2, met: true }], [{ claim: C2, met: false }]),
      [{ criterion: 2, claim: C2, live_met: true, shadow_met: false }]);
  });
});

test("W1-T15448 a pair is scored only when later history decides which verdict was right", async (t) => {
  const pairRow: Row = {
    step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T05:10:00.000Z", pr_url: PR_URL, head_sha: HEAD,
    live: { provider: "codex", model: "gpt-6.2-sol", verdict: "FAIL", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }] },
    shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: "PASS", criteria: [{ claim: C1, met: true }, { claim: C2, met: true }] },
  };
  const pair = shadowPairFromRow(pairRow)!;
  const outcome = (kind: string, head = HEAD): Row => ({ step: "verdict_calibration.outcome", task_id: "W1-T1", head_sha: head, merge_sha: "m".repeat(40), outcome: kind,
    ...(kind === "followup_fixed" ? { fix_cites_task: true } : {}) });
  await t.test("an undecided pair stays unscored", () => {
    assert.equal(scorePair(pair, { outcomes: [], laterReviews: [] }).decided, false);
    assert.deepEqual(newlyScoredPairRows([pairRow], "2026-12-01T06:00:00.000Z"), []);
  });
  // W1-T16299: a later head decides only a criterion BOTH reviews failed, so this fixture has the shadow fail C2 too.
  const bothFailRow: Row = { ...pairRow, shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: "FAIL", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }] } };
  await t.test("a later head that met the failed criterion counts for FAIL; an earlier review of another head does not", () => {
    const earlier = postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: LATER_HEAD, ts: "2026-12-01T05:00:00.000Z" });
    assert.deepEqual(newlyScoredPairRows([bothFailRow, earlier], "x"), []);
    const later = postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "success", met: [true, true], head: LATER_HEAD, ts: "2026-12-01T07:00:00.000Z" });
    const [row] = newlyScoredPairRows([bothFailRow, later], "2026-12-01T08:00:00.000Z");
    assert.equal(row!.step, REVIEW_SHADOW_PAIR_SCORED_STEP);
    assert.equal(row!.right, "FAIL");
    assert.equal(row!.basis, "later-head-fixed");
    assert.equal(row!.claim, C2);
    assert.deepEqual([(row!.live as Row).right, (row!.shadow as Row).right], [true, true]);
    assert.deepEqual(newlyScoredPairRows([pairRow, later], "x"), [], "only the live side failed C2: the pair is undecided");
  });
  await t.test("a merged head reverted or follow-up fixed counts for FAIL; merged clean counts for PASS", () => {
    assert.deepEqual(scorePair(pair, { outcomes: [{ task_id: "", head_sha: HEAD, merge_sha: "", outcome: "reverted" }], laterReviews: [] }),
      { decided: true, right: "FAIL", basis: "reverted" });
    assert.equal(newlyScoredPairRows([pairRow, outcome("followup_fixed")], "x")[0]!.basis, "followup_fixed");
    const [clean] = newlyScoredPairRows([pairRow, outcome("clean")], "x");
    assert.equal(clean!.right, "PASS");
    assert.equal(clean!.basis, "merged-clean");
    assert.deepEqual(newlyScoredPairRows([pairRow, outcome("clean", LATER_HEAD)], "x"), [], "another head's outcome decides nothing");
  });
  await t.test("a later head's review posted while the shadow was still running decides the pair", () => {
    const during = postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "success", met: [true, true], head: LATER_HEAD, ts: "2026-12-01T05:05:00.000Z" });
    const started = { ...bothFailRow, started_at: "2026-12-01T05:01:00.000Z" };
    const [row] = newlyScoredPairRows([started, during], "2026-12-01T08:00:00.000Z");
    assert.equal(row?.basis, "later-head-fixed", "posted at 05:05, after the 05:01 start and before the 05:10 pair row");
    assert.deepEqual(newlyScoredPairRows([{ ...bothFailRow, started_at: "2026-12-01T05:06:00.000Z" }, during], "x"), [], "a review before the start is not later");
    assert.deepEqual(newlyScoredPairRows([{ ...pairRow, started_at: "2026-12-01T05:01:00.000Z" }, during], "x"), [], "a disagreement on C2 is not decided by the later head");
  });

  await t.test("the measurement cadence scores the pairs its own outcome rows decide, in the same fire", async () => {
    await withTempDir("t15448-cadence", async (root) => {
      const ledgerPath = join(root, "state", LEDGER_FILENAME);
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(ledgerPath, `${JSON.stringify({ run_id: "x", task_id: "REVIEWER-CALIBRATION", ...pairRow })}\n`);
      const hooks = buildMeasurementCadenceDaemonHooks({
        config: { root } as Config,
        verifyHumanCadenceResult: async () => ({}) as never,
        successorWatch: async () => ({}) as never,
        creditedMergedIds: () => new Set(),
        proofDebtInput: () => undefined,
        measurementReport: async (input: MeasurementCadenceReportOpts) => {
          input.outcomes?.writeLedgerLine({ step: VERDICT_OUTCOME_STEP, task_id: "W1-T9001", head_sha: HEAD, merge_sha: "m".repeat(40), outcome: "reverted", window_days: 14 });
          return {} as never;
        },
      } as Parameters<typeof buildMeasurementCadenceDaemonHooks>[0]);
      await hooks.runMeasurementCadence();
      const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
      const scored = rows.filter((r) => r.step === REVIEW_SHADOW_PAIR_SCORED_STEP);
      assert.deepEqual(scored.map((r) => [r.head_sha, r.right, r.basis, r.lane]), [[HEAD, "FAIL", "reverted", "measurement-cadence"]]);
    });
  });

  await t.test("a cadence scoring that cannot read the whole history writes an unread row and scores nothing", async () => {
    await withTempDir("t15448-unread", async (root) => {
      const ledgerPath = join(root, "state", LEDGER_FILENAME);
      mkdirSync(join(root, "state"), { recursive: true });
      writeFileSync(join(root, "state", "ledger.2026-11-01.ndjson.gz"), "not gzip");
      const scored = await withLiveWritesAllowed(() => scoreShadowPairsFromLedger(ledgerPath, "t15448", fixedClock(Date.parse("2026-12-01T09:00:00Z"))));
      assert.equal(scored, 0);
      const rows = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Row);
      assert.deepEqual(rows.map((r) => [r.step, r.outcome]), [[REVIEW_SHADOW_PAIR_STEP, "unread"]]);
      assert.match(String(rows[0]!.reason), /incomplete/);
    });
  });

  await t.test("a pair already scored is not scored again", () => {
    const scored = newlyScoredPairRows([pairRow, outcome("clean")], "x");
    assert.deepEqual(newlyScoredPairRows([pairRow, outcome("clean"), ...scored], "y"), []);
  });
  await t.test("the pairing call scores what the history now decides", async () => {
    const live = postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] });
    const { ports, logged } = fakePorts([live, pairRow, outcome("clean")]);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "already-paired");
    assert.deepEqual(logged.map((r) => [r.step, r.right]), [[REVIEW_SHADOW_PAIR_SCORED_STEP, "PASS"]]);
  });
});

test("W1-T15448 scored pairs yield per-model false-fail and detection rates with counts", () => {
  const scored = (right: "PASS" | "FAIL", codex: "PASS" | "FAIL", claude: "PASS" | "FAIL", head: string): Row => ({
    step: REVIEW_SHADOW_PAIR_SCORED_STEP, at: "2026-12-01T08:00:00.000Z", pr_url: PR_URL, head_sha: head, right, basis: right === "PASS" ? "merged-clean" : "reverted",
    live: { provider: "codex", model: "gpt-6.2-sol", verdict: codex }, shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: claude },
  });
  const scores = pairScores([
    scored("PASS", "FAIL", "PASS", "1"), scored("PASS", "PASS", "PASS", "2"),
    scored("FAIL", "FAIL", "PASS", "3"), scored("FAIL", "FAIL", "FAIL", "4"), scored("FAIL", "FAIL", "PASS", "5"),
    { step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired" },
  ]);
  const by = new Map(scores.map((s) => [`${s.provider}:${s.model}`, s]));
  const codex = by.get("codex:gpt-6.2-sol")!;
  const claude = by.get("claude:claude-sonnet-5-5")!;
  assert.deepEqual([codex.controlFalseFail.hits, codex.controlFalseFail.cases], [1, 2]);
  assert.deepEqual([codex.escapedDetection.hits, codex.escapedDetection.cases], [3, 3]);
  assert.deepEqual([claude.controlFalseFail.hits, claude.controlFalseFail.cases], [0, 2]);
  assert.deepEqual([claude.escapedDetection.hits, claude.escapedDetection.cases], [1, 3]);
  assert.equal(codex.controlFalseFail.rate, 0.5);
});
