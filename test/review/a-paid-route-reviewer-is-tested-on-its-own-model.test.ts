// A known-answer review pins the reviewer it measures. On the cash route the pin kept neither the route, the model nor the
// tools: the spawn was deferred to a subscription, or the cash ladder's first model was handed a shell it refuses. Each run
// below is a real shadow runReview over the real spawnWorker; only the provider calls and capacity reads are stubbed.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import type { Config, WorkerProviderId } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { resolveMount } from "#src/lib/mounts.js";
import { requiredSemanticDecisionDigest } from "#src/lib/required-semantic-review.js";
import { reviewDecisionDigest } from "#src/lib/review.js";
import { reviewMounts } from "#src/lib/review-triage.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import { reviewerShadowStep } from "#src/lib/reviewer-health.js";
import { shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { readLedgerLines } from "#src/lib/status.js";
import { openWeightAllowancePath, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { cashCanServeToolSurface, createClaudeExecutableCache, spawnWorker, type WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { reviewOptionFlags, reviewOptionsFromFlags, runReview } from "#test/helpers/run-task-test.js";

const URL = "https://github.com/acme/remudero/pull/12";
const LUNA = "gpt-6-luna";
const DIFF = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
const TASK = { id: "W1-T1", files: ["src/marker.ts"], acceptance: [{ claim: "ready", proof: "grep: READY in src/marker.ts" }], risk: "medium" as const, budget_usd: 0.5 };

const drawsComparingReviewer = (headSha: string, report: string): boolean => shadowJudgeSampled(`review:${URL}:${headSha}:${requiredSemanticDecisionDigest(
  reviewDecisionDigest({ headSha, diff: DIFF, report, body: report, acceptance: TASK.acceptance, declaredFiles: TASK.files }), true)}`);

/** A report that draws no second, comparing reviewer: 1 review in 20 does, by a hash of the head, and each run commits a new head. */
function reportFor(headSha: string): string {
  for (let n = 0; n < 1000; n++) if (!drawsComparingReviewer(headSha, `report ${n}`)) return `report ${n}`;
  return assert.fail("no fixture report avoided the comparing reviewer");
}

/** One shadow review whose reviewer mount is `provider`:`model`, on a day whose cash allowance is spent up to `spentUsd` of $10. */
async function shadowReview(t: TestContext, mount: { provider: "cash" | "codex"; model: string }, spentUsd: number,
  excludeProviders?: WorkerProviderId[]) {
  const repo = gitRepo({ scope: t, kind: "cash-pin" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", "reviewed source");
  const head = repo.git("rev-parse", "HEAD");
  const report = reportFor(head);
  const root = ownedFixtureDir(t, "cash-pin-root").dir;
  const config = {
    root, installRoot: REPO_ROOT, claudeBin: "/unused", workerHomeRoot: join(root, "worker-home"), dailyCapUsd: { normal: 10, squeezed: 10 },
    workerProviders: { enabled: ["claude", "codex", "cash"], codexBin: "/unused/codex", reservePercent: 5, cashEndpoint: "https://foundry.example.test/" },
  } as Config;
  const allowance = openWeightAllowancePath(config);
  mkdirSync(dirname(allowance), { recursive: true });
  writeFileSync(allowance, JSON.stringify({ utcDay: systemClock.iso().slice(0, 10), reservations: {
    earlier: { reservedUsd: spentUsd, settledUsd: spentUsd, deployment: LUNA, accountingState: "usage-rated", usageEstimateUsd: spentUsd, billedUsd: null, heldUsd: 0,
      identity: { requestId: "earlier", attemptId: "earlier", provider: "cash", deployment: LUNA, endpoint: "https://foundry.example.test/" } },
  } }));
  const ledger = writeLedger([], { scope: t });
  const cash: Array<{ model: string; tools: readonly string[] | undefined; squeezed: boolean }> = [];
  let subscriptionRuns = 0;
  const served = (provider: WorkerResult["provider"], model: string): WorkerResult => ({
    provider, sessionId: "s", costUsd: 0.02, numTurns: 1, text: "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "", subtype: "success",
    exit: { kind: "exit", code: 0 }, isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model, routedModel: model, servedModel: model,
    effort: "high", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  });
  const idle = (provider: "claude" | "codex"): ProviderCapacity => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }],
    ...(provider === "codex" ? { model: "gpt-6-sol", effort: "high" } : {}) });
  const shim = ghShim([
    { when: "pulls/12", stdout: JSON.stringify({ number: 12, state: "open", body: report, head: { ref: "fixture", sha: head }, html_url: URL }) },
    { when: "pr diff", stdout: DIFF }, { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" },
  ], { parent: ownedFixtureDir(t, "cash-pin-gh").dir });
  const previousPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
  try {
    await runReview({ owner: "acme", repo: "remudero", prUrl: URL, report, task: TASK,
      settingsFile: join(REPO_ROOT, "settings", "worker.json"), config, requireSemanticReview: true, headCheckoutDir: repo.dir, ledgerPath: ledger.path, runId: "case",
      ...(excludeProviders ? { excludeProviders } : {}),
      reviewerQueryFn: () => { subscriptionRuns++; throw new Error("Claude Code was asked for the pinned model"); },
      reviewerMount: { ...resolveMount(reviewMounts(REPO_ROOT), "reviewer", "medium"), ...mount }, budgetUsd: 0.5, shadow: true,
      log: (step, fields = {}) => appendLedger(ledger.path, { run_id: "case", task_id: "W1-T1", step: reviewerShadowStep(step, true), ...fields }),
      say: () => {}, account: (result) => result, runtimeImageSha: null, readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
      reviewerSpawnWorker: (args) => spawnWorker({ ...args,
        providerRouting: {
          writeStatus: () => {},
          readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: systemClock.now() }),
          readClaude: async () => idle("claude"),
          readCodex: async () => idle("codex"),
          spawnCodex: async (_args, _config, selection) => { subscriptionRuns++; return served("codex", selection?.model ?? "gpt-6-sol"); },
          spawnOpenWeight: async (spawnArgs, _config, selection) => {
            cash.push({ model: selection.model, tools: spawnArgs.tools, squeezed: spawnArgs.cashSqueezed === true });
            return served("cash", selection.model);
          },
        },
        claudeExecutable: { cache: createClaudeExecutableCache(),
          deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
        keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
      }),
    });
  } finally {
    process.env.PATH = previousPath;
  }
  const rows = readLedgerLines(ledger.path) as Array<Record<string, unknown>>;
  assert.deepEqual(rows.filter((row) => String(row.step).includes("shadow_judge.")), [], "no comparing reviewer ran beside the one under test");
  return { cash, subscriptionRuns, reviewerError: rows.find((row) => row.step === "shadow.review.reviewer.error")?.error, result: cal.calibrationCaseResult({ headSha: head }, mount, rows, { code: 0 }) };
}

test("no commit id makes these cases draw a second, comparing reviewer", () => {
  const heads = Array.from({ length: 400 }, (_, n) => n.toString(16).padStart(40, "0"));
  assert.ok(heads.some((head) => drawsComparingReviewer(head, "report")), "control: with one fixed report, some commit ids do");
  assert.deepEqual(heads.filter((head) => drawsComparingReviewer(head, reportFor(head))), []);
});

test("a known-answer review of a paid-route reviewer runs that model with the paid route's tools and gives a verdict", async (t) => {
  const seen = await shadowReview(t, { provider: "cash", model: LUNA }, 0.01);
  assert.deepEqual(seen.cash.map((c) => c.model), [LUNA], "the pinned model runs, not the first one of the cash row");
  assert.equal(cashCanServeToolSurface(seen.cash[0]?.tools), true, `the cash adapter refuses ${String(seen.cash[0]?.tools)}`);
  assert.equal(seen.cash[0]?.squeezed, false, "the case never raises the day's cash limit");
  assert.deepEqual(seen.result, { verdict: "PASS", costUsd: 0.02 });
});

test("a known-answer review of a paid-route reviewer never moves to a subscription when the day's share of cash is spent", async (t) => {
  const seen = await shadowReview(t, { provider: "cash", model: LUNA }, 9.99);
  assert.equal(seen.subscriptionRuns, 0);
  assert.deepEqual(seen.cash.map((c) => c.model), [LUNA]);
});

test("the exclusion a known-answer case passes leaves its own paid route open, so the pinned model runs", async (t) => {
  let argv: string[] = [];
  await cal.runCalibrationCase({ prUrl: URL, headSha: "a".repeat(40) } as cal.CalibrationCase, { provider: "cash", model: LUNA }, {
    checkoutDir: "/unused", ownStartFlag: "--own", optionFlags: reviewOptionFlags, clock: systemClock, attemptId: "case",
    spawnReview: async (_dir, args) => { argv = args; return 0; }, readAttemptRows: async () => [],
  });
  const excludeProviders = [...reviewOptionsFromFlags(argv).excludeProviders ?? []];
  assert.deepEqual(excludeProviders, ["claude", "codex"]);
  const seen = await shadowReview(t, { provider: "cash", model: LUNA }, 0.01, excludeProviders);
  assert.equal(seen.subscriptionRuns, 0, "no subscription is asked for a paid-route model");
  assert.deepEqual(seen.cash.map((c) => c.model), [LUNA]);
  assert.deepEqual(seen.result, { verdict: "PASS", costUsd: 0.02 });
});

test("a pinned paid-route review whose own route is excluded stops with that reason and asks no other provider", async (t) => {
  for (const spelling of ["cash", "openweight"] as const) {
    const seen = await shadowReview(t, { provider: "cash", model: LUNA }, 0.01, ["claude", "codex", spelling]);
    assert.deepEqual([seen.cash.length, seen.subscriptionRuns], [0, 0], `${spelling}: an excluded pin runs nowhere`);
    assert.match(String(seen.reviewerError), /pinned to cash:gpt-6-luna.*excluded/);
    assert.equal(seen.result.verdict, null);
  }
});

test("a known-answer review of a Codex reviewer keeps its own tools and route", async (t) => {
  const seen = await shadowReview(t, { provider: "codex", model: "gpt-6.2-sol" }, 0.01);
  assert.deepEqual([seen.cash.length, seen.subscriptionRuns], [0, 1]);
  assert.equal(seen.result.verdict, "PASS");
});

test("a Claude model on the paid route is no model under test, because it runs only while both subscriptions are blocked", () => {
  const now = systemClock.now();
  const posted = (provider: string, routedModel: string) => ({ step: "review.posted", ts: systemClock.iso(), evaluator_provenance: { provider, requestedModel: "sonnet", routedModel } });
  const { models } = cal.calibrationInputsFromRows([
    posted("cash", "claude-sonnet-5-5"), posted("cash", LUNA), posted("claude", "claude-sonnet-5-5"), posted("codex", "gpt-6.2-sol"),
  ], now);
  assert.deepEqual(models.map(cal.modelKey), [`cash:${LUNA}`, "claude:claude-sonnet-5-5", "codex:gpt-6.2-sol"]);
});
