/**
 * W1-T15449: the reviewer provider a risk level's measured accuracy names, and how the router takes it.
 */
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { fixedClock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { loadMounts, mountsPath, type Mount } from "#src/lib/mounts.js";
import {
  LEARNED_REVIEWER_STEP,
  learnedReviewersFromRows,
  policyForCapability,
  selectWorkerProviderForPolicy,
  type EffectiveProviderRoutingPolicy,
  type LearnedReviewers,
} from "#src/lib/provider-routing-policy.js";
import {
  learnedReviewerChangeRows,
  learnedReviewerPreference,
  refreshLearnedReviewers,
  reviewerPreferenceAt,
  reviewerScoresByRisk,
} from "#src/lib/reviewer-accuracy-preference.js";
import { stickyReviewerExclusion } from "#src/lib/review-sticky-provider.js";
import {
  createClaudeExecutableCache,
  selectWorkerProviderWithExclusions,
  spawnWorker,
  type SpawnWorkerArgs,
  type WorkerResult,
  type WorkerSelectionAssignment,
} from "#src/lib/worker.js";
import { gitWorkTreeAncestor } from "#src/lib/worker-home.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Verdict = "PASS" | "FAIL";

const AT = Date.parse("2026-12-20T00:00:00.000Z");
const at = (minute: number): string => new Date(AT + minute * 60_000).toISOString();
const url = (n: number): string => `https://github.com/o/r/pull/${n}`;

/** The rows that give a head its risk level. */
function riskRows(n: number, risk: string): Row[] {
  return [
    { ts: at(n), step: "review.semantic_mode", run_id: `run-${n}`, task_risk: risk },
    { ts: at(n), step: "review.posted", run_id: `run-${n}`, head_sha: `head-${n}`, pr_url: url(n), state: "success" },
  ];
}

/** `count` scored live (claude) and shadow (codex) pairs at `risk`, whose right verdict is `right`. */
function scoredPairs(from: number, count: number, risk: string, right: Verdict, claude: Verdict, codex: Verdict): Row[] {
  return Array.from({ length: count }, (_, i) => from + i).flatMap((n) => {
    const side = (provider: string, verdict: Verdict): Row => ({ provider, model: `${provider}-m`, verdict, right: verdict === right });
    return [...riskRows(n, risk), {
      ts: at(n), step: "review.shadow_pair.scored", at: at(n), pr_url: url(n), head_sha: `head-${n}`, right, basis: "merged-clean",
      live: side("claude", claude), shadow: side("codex", codex),
    }];
  });
}

/** `count` calibration cases at `risk`, each reviewed once by both providers. */
function calibrationCases(from: number, count: number, risk: string, kind: "control" | "escaped-defect", claude: Verdict, codex: Verdict): Row[] {
  return Array.from({ length: count }, (_, i) => from + i).flatMap((n) => [
    ...riskRows(n, risk),
    ...([["claude", claude], ["codex", codex]] as const).map(([provider, verdict]) => ({
      ts: at(n), step: "review.calibration.case", epoch: 1, case_id: `head-${n}`, kind, provider, model: `${provider}-m`, verdict, at: at(n),
    })),
  ]);
}

/** At high risk codex false-fails no control claude passes, and both catch every defect. */
const codexWinsHigh = (): Row[] => [
  ...scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
  ...scoredPairs(200, 4, "high", "FAIL", "FAIL", "FAIL"),
];

const declared = (): Record<string, "claude" | "codex" | undefined> => {
  const value = loadMounts(mountsPath(REPO_ROOT)).capabilities?.rolePreference;
  assert.equal(value?.reviewer, "claude", "the committed table declares Claude first");
  return value!;
};

const policy = (): EffectiveProviderRoutingPolicy => ({
  provenance: "default",
  committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [], codexModelPreference: null },
  enabledProviders: ["claude", "codex"],
  routableProviders: ["claude", "codex"],
  preference: "automatic",
  reservePercent: 5,
  parks: [],
});

const reviewerPolicy = (learned: LearnedReviewers, risk: "low" | "medium" | "high", base = policy()) =>
  policyForCapability(base, "balanced", { balanced: "codex" }, { role: "reviewer", preferences: declared(), learned, risk });

const learnedOf = (rows: Row[]) => learnedReviewerPreference(reviewerScoresByRisk(rows));

const providersOf = (rows: Row[]): LearnedReviewers =>
  learnedReviewersFromRows(learnedReviewerChangeRows(learnedOf(rows), [], at(9000)));

const changesIn = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean)
  .map((line) => JSON.parse(line) as Row).filter((row) => row.step === LEARNED_REVIEWER_STEP);

function answer(provider: "claude" | "codex"): WorkerResult {
  return { provider, sessionId: "s", text: "REVIEW_VERDICT 1: PASS", blocks: [], stderr: "", subtype: "success",
    exit: { kind: "exit", code: 0 }, isError: false, apiError: false, costUsd: 0, numTurns: 1, permissionDenials: [],
    childEnvKeys: [], model: "sonnet", effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], compactionConfigured: false, compactionFailures: [], qualitySuspect: false,
    servedModel: null, servedModelReason: "the fixture reports no served model" } as WorkerResult;
}

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

/** `rmd review`'s own span over a one-file head at `risk`: what it spawned its reviewer with. */
async function reviewSpawn(
  t: TestContext,
  ledgerPath: string,
  risk: "low" | "high",
  opts: { runId: string; excludeProviders?: SpawnWorkerArgs["excludeProviders"]; mount?: Partial<Mount> },
): Promise<SpawnWorkerArgs> {
  const repo = gitRepo({ scope: t, kind: "learned-reviewer" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const READY = true;\n");
  repo.git("add", "src/marker.ts");
  repo.git("commit", "-qm", `fixture source for ${opts.runId}`);
  const headSha = repo.git("rev-parse", "HEAD");
  const prUrl = url(1);
  const acceptance = [{ claim: "the marker is present", proof: "grep: READY in src/marker.ts" }];
  const report = "the marker is present";
  const diff = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1 @@\n+export const READY = true;\n";
  const shim = ghShim([
    { when: "pulls/1", stdout: JSON.stringify({ number: 1, state: "open", body: report, head: { ref: "fixture", sha: headSha }, html_url: prUrl }) },
    { when: "pr diff", stdout: diff },
    { when: "/statuses?", stdout: "[[]]" },
    { when: "api", stdout: "{}" },
  ]);
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
    attributeWorkerStreamEvent: unexpected,
    ledgeredNonDispatchSpawn: unexpected,
    lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set<string>(),
    readHeadShaRest: () => headSha,
    realDeps: () => ({ reviewWorktree: { fetch: () => {} } }),
    reviewPostedDescription: (verdict: { summary: string }) => verdict.summary,
    reviewWorkerLockId: (runId: string) => runId,
    reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const spawned: SpawnWorkerArgs[] = [];
  const previousPath = process.env.PATH;
  try {
    process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
    await runReview(host, {
      owner: "o", repo: "r", prUrl, report,
      task: { id: "W1-T1", files: ["src/marker.ts"], acceptance, risk, budget_usd: 0.5 },
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      requireSemanticReview: true, headCheckoutDir: repo.dir, ledgerPath, runId: opts.runId,
      log: (step, fields = {}) => { appendLedger(ledgerPath, { run_id: opts.runId, task_id: "W1-T1", step, ...fields }); },
      say: () => {}, account: (result) => result,
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120000, ...opts.mount },
      budgetUsd: 0.5, excludeProviders: opts.excludeProviders,
      reviewerSpawnWorker: async (args) => { spawned.push(args); return answer("claude"); },
      readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
      reviewNotePorts: null, fileReviewFollowUps: null,
    });
  } finally {
    process.env.PATH = previousPath;
    rmSync(shim.dir, { recursive: true, force: true });
  }
  assert.ok(spawned[0], "the review spawned a reviewer");
  return spawned[0]!;
}

/** The real router over what the review spawned; only the capacity reads and the provider calls are stubbed. */
async function route(t: TestContext, spawned: SpawnWorkerArgs): Promise<WorkerSelectionAssignment> {
  const parent = [tmpdir(), dirname(REPO_ROOT)].find((candidate) => gitWorkTreeAncestor(candidate) === undefined);
  assert.ok(parent, "the test host must provide a scratch parent outside every Git work tree");
  const root = mkdtempSync(join(parent, "rmd-learned-reviewer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(root));
  const capacityOf = (provider: "claude" | "codex", model?: string): ProviderCapacity => ({
    provider,
    readable: true,
    windows: [{ name: "primary", usedPercent: 40, resetsAt: AT / 1000 + 30 * 3600 }],
    ...(model ? { model, effort: "high", accountLabel: "assigned-subscription" } : {}),
  });
  const assignments: WorkerSelectionAssignment[] = [];
  await spawnWorker({
    cwd: root,
    permissionMode: "bypassPermissions",
    settingsFile: join(REPO_ROOT, "settings", "worker.json"),
    prompt: "review",
    model: spawned.model,
    effort: spawned.effort,
    mountProvider: spawned.mountProvider,
    taskId: spawned.taskId,
    runId: spawned.runId,
    tools: spawned.tools,
    sandboxIntent: spawned.sandboxIntent,
    excludeProviders: spawned.excludeProviders,
    reviewerPreference: spawned.reviewerPreference,
    config: {
      claudeBin: "/unused",
      root,
      workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 },
    } as NonNullable<SpawnWorkerArgs["config"]>,
    providerRouting: {
      modelTrials: () => [],
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: AT }),
      readClaude: async () => capacityOf("claude"),
      readCodex: async (_config, request) => capacityOf("codex", request.selectedModel ?? "gpt-6.1-sol"),
      spawnCodex: async () => answer("codex"),
      now: () => AT,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude",
        canExecute: () => true, locations: [] },
    },
    keychain: {
      platform: "linux",
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }),
    },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
  });
  const assignment = assignments.at(-1);
  assert.ok(assignment, "every spawn records its assignment before the provider call");
  return assignment;
}

test("W1-T15449 a decided accuracy comparison names the reviewer provider at its risk level", async (t) => {
  // Scored live/shadow pairs decide high; calibration cases decide medium the other way.
  const rows = [
    ...codexWinsHigh(),
    ...calibrationCases(300, 16, "medium", "escaped-defect", "FAIL", "PASS"),
    ...calibrationCases(400, 4, "medium", "control", "PASS", "PASS"),
  ];
  const comparisons = learnedOf(rows);
  assert.equal(comparisons.high.provider, "codex");
  assert.ok(comparisons.high.pValue <= 0.05);
  assert.equal(comparisons.medium.provider, "claude");
  assert.equal(comparisons.low.provider, null);

  const learned = providersOf(rows);
  assert.deepEqual(learned, { high: "codex", medium: "claude" });
  assert.equal(reviewerPolicy(learned, "high").policy.preference, "codex");
  assert.deepEqual(reviewerPolicy(learned, "high").rolePreference, { role: "reviewer", provider: "codex" });
  assert.equal(reviewerPolicy(learned, "medium").policy.preference, "claude");
  // An operator's preference still wins, and a provider the policy cannot route is not named.
  assert.equal(reviewerPolicy(learned, "high", { ...policy(), preference: "claude" }).policy.preference, "claude");
  assert.equal(reviewerPolicy(learned, "high", { ...policy(), routableProviders: ["claude"] }).policy.preference, "claude");

  // The live path: `rmd review` hands its reviewer spawn the task's risk and the learned reviewers, and the router takes them.
  for (const [risk, provider] of [["high", "codex"], ["low", "claude"]] as const) {
    const ledger = writeLedger(codexWinsHigh(), { scope: t });
    const spawned = await reviewSpawn(t, ledger.path, risk, { runId: `live-${risk}` });
    assert.deepEqual(spawned.reviewerPreference, { risk, learned: { high: "codex" } });
    const assignment = await route(t, spawned);
    assert.equal(assignment.selected.provider, provider, risk);
    assert.deepEqual(assignment.routing.rolePreference, { role: "reviewer", provider }, risk);
  }
});

test("W1-T15449 an undecided or empty comparison keeps the declared reviewer preference", () => {
  const undecided: Record<string, Row[]> = {
    empty: [],
    "too few cases": [...scoredPairs(100, 3, "high", "PASS", "FAIL", "PASS"), ...scoredPairs(200, 3, "high", "FAIL", "FAIL", "FAIL")],
    "one metric unmeasured": scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
    "better on controls, worse on defects": [
      ...scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
      ...scoredPairs(200, 4, "high", "FAIL", "FAIL", "PASS"),
    ],
    // A later-head-fixed row over a disagreement counts for neither model (W1-T15448), so it decides nothing here.
    "disagreements a later head cannot settle": codexWinsHigh().flatMap((row): Row[] => row.step !== "review.shadow_pair.scored" ? [row] : [
      { ...row, basis: "later-head-fixed", claim: "c" },
      { step: "review.shadow_pair", outcome: "paired", at: row.at, pr_url: row.pr_url, head_sha: row.head_sha,
        live: { ...(row.live as Row), criteria: [{ claim: "c", met: false }] },
        shadow: { ...(row.shadow as Row), criteria: [{ claim: "c", met: true }] } },
    ]),
  };
  for (const [name, rows] of Object.entries(undecided)) {
    assert.equal(learnedOf(rows).high.provider, null, name);
    const chosen = reviewerPolicy(providersOf(rows), "high");
    assert.equal(chosen.policy.preference, "claude", name);
    assert.deepEqual(chosen.rolePreference, { role: "reviewer", provider: "claude" }, name);
  }
  // Another role never takes the reviewer's learned provider.
  const fix = policyForCapability(policy(), "balanced", { balanced: "codex" },
    { role: undefined, preferences: declared(), learned: { high: "claude" }, risk: "high" });
  assert.equal(fix.policy.preference, "codex");
});

test("W1-T15449 the learned choice applies to a first review and later heads stay sticky", async (t) => {
  const capacity = (provider: "claude" | "codex"): ProviderCapacity => ({
    provider,
    readable: true,
    windows: [{ name: "primary", usedPercent: 10, resetsAt: provider === "claude" ? at(10_000) : Date.parse(at(10_000)) / 1000 }],
    ...(provider === "codex" ? { model: "gpt-6-luna", effort: "low", accountLabel: "assigned-subscription" } : {}),
  });
  const capacities = [capacity("claude"), capacity("codex")];
  const chosen = reviewerPolicy(providersOf(codexWinsHigh()), "high").policy;
  assert.equal(selectWorkerProviderForPolicy(capacities, chosen, 0.5).selection.provider, "codex");

  // The same pull request's next head: Claude judged the first one, and the sticky exclusion outranks the learned choice.
  const pr = { prUrl: url(1), headSha: "head-b" };
  assert.equal(stickyReviewerExclusion(pr, []).excludeProviders, undefined);
  const sticky = stickyReviewerExclusion(pr, [{
    ts: at(1), step: "review.posted", run_id: "r", pr_url: url(1), head_sha: "head-a", state: "failure",
    evaluator_provenance: { provider: "claude" },
  }]);
  const later = selectWorkerProviderWithExclusions(capacities, chosen, 0.5, sticky.excludeProviders);
  assert.equal(later.selection.provider, "claude");
  assert.deepEqual(later.preferenceBypass, { provider: "codex", reason: "excluded" });

  // The live path: the first head's review takes the learned provider; a later head keeps the provider that judged it.
  const firstLedger = writeLedger(codexWinsHigh(), { scope: t });
  const first = await route(t, await reviewSpawn(t, firstLedger.path, "high", { runId: "live-first" }));
  assert.equal(first.selected.provider, "codex");
  const laterLedger = writeLedger(codexWinsHigh(), { scope: t });
  const spawned = await reviewSpawn(t, laterLedger.path, "high", { runId: "live-later", excludeProviders: sticky.excludeProviders });
  assert.deepEqual(spawned.reviewerPreference, { risk: "high", learned: { high: "codex" } });
  const assignment = await route(t, spawned);
  assert.equal(assignment.selected.provider, "claude");
  assert.deepEqual(assignment.routing.preferenceBypass, { provider: "codex", reason: "excluded" });
});

test("W1-T15449 a change of learned reviewer is logged with its evidence", async (t) => {
  const ledger = writeLedger(codexWinsHigh(), { scope: t });
  const changes = (): Row[] => changesIn(ledger.path);

  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-a", fixedClock(AT)), { high: "codex" });
  assert.equal(changes().length, 1);
  const [first] = changes();
  assert.equal(first!.run_id, "run-a");
  assert.equal(first!.risk, "high");
  assert.equal(first!.from, null);
  assert.equal(first!.to, "codex");
  assert.ok((first!.p_value as number) <= 0.05);
  const falseFail = first!.control_false_fail as { claude: unknown; codex: unknown };
  assert.deepEqual(falseFail.claude, { cases: 16, hits: 16, rate: 1 });
  assert.deepEqual(falseFail.codex, { cases: 16, hits: 0, rate: 0 });
  assert.deepEqual((first!.escaped_detection as { codex: unknown }).codex, { cases: 4, hits: 4, rate: 1 });

  // Unchanged evidence writes nothing more.
  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-b", fixedClock(AT)), { high: "codex" });
  assert.equal(changes().length, 1);

  // Codex now misses defects Claude catches: it is no longer "no worse" on detection, so the level is withdrawn.
  ledger.append(scoredPairs(500, 8, "high", "FAIL", "FAIL", "PASS"));
  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-c", fixedClock(AT)), {});
  assert.equal(changes().length, 2);
  assert.deepEqual([changes()[1]!.from, changes()[1]!.to], ["codex", null]);
  assert.deepEqual(learnedReviewersFromRows(changes()), {});

  // A rotation that cannot be read is no history: nothing is withdrawn or logged over a short union.
  writeFileSync(join(ledger.dir, "ledger.2026-12-01T00-00-00-000Z.ndjson.gz"), "not gzip");
  await assert.rejects(refreshLearnedReviewers(ledger.path, "run-d", fixedClock(AT)), /incomplete/);
  assert.equal(changes().length, 2);
  // The review's own read leaves the declared preference standing instead of failing the review.
  assert.equal(await reviewerPreferenceAt(ledger.path, "run-e", fixedClock(AT), "high"), undefined);
  assert.equal(changes().length, 2);

  // The live path: an ordinary review writes the row the calibration cases decide, under its own run id.
  const calibrated = (): Row[] => [
    ...calibrationCases(300, 16, "high", "escaped-defect", "PASS", "FAIL"),
    ...calibrationCases(400, 4, "high", "control", "PASS", "PASS"),
  ];
  const live = writeLedger(calibrated(), { scope: t });
  await reviewSpawn(t, live.path, "high", { runId: "live-change" });
  assert.deepEqual(changesIn(live.path).map((row) => [row.run_id, row.risk, row.from, row.to]), [["live-change", "high", null, "codex"]]);
  assert.deepEqual((changesIn(live.path)[0]!.escaped_detection as { codex: unknown }).codex, { cases: 16, hits: 16, rate: 1 });

  // A reviewer pinned to a provider takes no preference, so it reads and logs nothing.
  const pinned = writeLedger(calibrated(), { scope: t });
  const spawned = await reviewSpawn(t, pinned.path, "high", { runId: "live-pinned", mount: { provider: "claude" } });
  assert.equal(spawned.reviewerPreference, undefined);
  assert.deepEqual(changesIn(pinned.path), []);
});
