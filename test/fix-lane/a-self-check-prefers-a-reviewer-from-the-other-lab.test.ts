/**
 * The check a build or a fix round asks for before it pushes prefers a reviewer from another lab than the worker that
 * wrote the change, as the posted review does (src/lib/review-cross-lab.ts). It stays a preference: with no other
 * provider eligible the check runs where it ran before.
 *
 * The fix tests drive the real runFixRung. The build tests drive maybeRunImplementSelfCheck; the real runTask is driven in
 * test/github/a-build-hands-its-self-check-and-papercuts-on-before-its-pr-opens.test.ts. The routing tests run the real
 * spawnWorker router over given capacities. No reviewer, model or network is reached.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, type FixCommandHost } from "#src/cli/commands/fix.js";
import { maybeRunImplementSelfCheck } from "#src/cli/commands/run-task-verb.js";
import { benchmarkNonDispatchSpawn, planTaskBenchmarkWork, type BenchmarkTaskWork } from "#src/lib/benchmark-run.js";
import type { Config, WorkerProviderId } from "#src/lib/config.js";
import { runFixSelfCheckWith, type FixSelfCheckRunArgs } from "#src/lib/fix-self-check.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadMounts, mountsPath, resolveMount, type Mount } from "#src/lib/mounts.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import {
  createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment,
} from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const PR = "https://github.com/acme/remudero/pull/9";
/** The committed reviewer mount, which both live callers pass. */
const REVIEWER: Mount = resolveMount(loadMounts(mountsPath(REPO_ROOT)), "reviewer", "medium");
const ACCEPTANCE: AcceptanceCriterion[] = [{ claim: "the parser rejects a torn row", proof: "unit test: test/parser.test.ts" }];
const PASS = "REVIEW_VERDICT 1: PASS";
const FAIL = "REVIEW_VERDICT 1: FAIL (a) the torn row still parses";
type Row = Record<string, unknown>;

function worker(text: string, provider?: WorkerProviderId): WorkerResult {
  return { sessionId: "s", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
    permissionDenials: [], childEnvKeys: [], model: "m", effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, ...(provider ? { provider } : {}) };
}
const reviewerRow = (row: Row | undefined) => row && { author_labs: row.author_labs, exclude_providers: row.exclude_providers,
  reviewer_provider: row.reviewer_provider };

/** One reviewer-unmet fix round. Each worker turn runs on the next of `writers`; each check answers the next of `answers`. */
async function fixRound(t: TestContext, writers: WorkerProviderId[], answers: string[], ledgerRows: Row[] = []) {
  const repo = gitRepo({ scope: t, kind: "self-check-lab" });
  const base = repo.git("rev-parse", "HEAD");
  const state = ownedFixtureDir(t, "self-check-lab-state").dir;
  writeFileSync(join(state, "ledger.ndjson"), ledgerRows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  const checks: FixSelfCheckRunArgs[] = [], rows: Row[] = [], pushes: string[] = [];
  const review = (met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } => ({
    state: met ? "success" : "failure", testTheater: false, summary: met ? "met" : "unmet: the parser rejects a torn row",
    criteria: ACCEPTANCE.map((c) => ({ claim: c.claim, proof: c.proof, met, reason: met ? "proof passed" : "the torn row still parses",
      proof_exec: "not_executable" as const })),
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: base, reviewerOutcome: met ? "success" : "failure" });
  const host: FixCommandHost = { ...fixCommandHost(), runFixSelfCheck: async (args) => {
    checks.push(args);
    return { transcript: answers.shift() ?? PASS, worker: worker("", "codex") };
  } };
  let turn = 0;
  await runFixRung({
    taskId: "W1-T9", runId: "W1-T9-run", prUrl: PR, branch: "run-W1-T9-1",
    task: { id: "W1-T9", title: "the parser rejects a torn row", files: ["src/parser.ts"], acceptance: ACCEPTANCE },
    worktreePath: repo.dir, initialSessionId: "s0", mount: { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 },
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir } as Config, budgetUsd: 10, strikeCap: 1, initialReview: review(false),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: REVIEWER },
    deps: {
      spawn: async () => {
        writeFileSync(join(repo.dir, "parser.txt"), `turn ${++turn}\n`);
        repo.git("add", "parser.txt");
        repo.git("commit", "-qm", `fix: turn ${turn}`);
        return worker("REPORT\nthe torn row is refused now", writers[turn - 1]);
      },
      waitForCiGreen: async () => "green" as const, runReview: async () => review(true), fetchPrBody: async () => "REPORT",
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(sha); }, readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(state, "ledger.ndjson"), log: (step: string, extra?: Row) => { rows.push({ step, ...extra }); },
      say: () => {}, account: (result: WorkerResult) => result,
    },
  } as Parameters<typeof runFixRung>[0], host);
  return { checks, pushes, rows: rows.filter((row) => row.step === "fix.self_check") };
}

/** One pre-open check of a build whose workers ran on `writers`. */
async function buildCheck(writers: WorkerProviderId[], over: Partial<Parameters<typeof maybeRunImplementSelfCheck>[0]> = {}) {
  const checks: FixSelfCheckRunArgs[] = [], rows: Row[] = [];
  const outcome = await maybeRunImplementSelfCheck({
    runner: async (args) => { checks.push(args); return { transcript: PASS, worker: worker(PASS, "codex") }; },
    gateRan: true, workerOpenedPr: false, task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", worktreePath: "/wt",
    reviewerMount: REVIEWER, settingsFile: "/s.json", config: { root: "/r" } as Config, runId: "R", taskId: "W1-T9",
    headSha: () => "abc123head", continueWorker: async () => true, log: (step, row) => { rows.push({ step, ...row }); },
    writers: new Set(writers), ...over });
  return { outcome, rows, checks, excluded: checks.map((args) => args.excludeProviders ?? []) };
}

test("a fix round's self-check avoids the provider its worker ran on, and drops that once the other lab has written too", async (t) => {
  const round = await fixRound(t, ["claude", "codex"], [FAIL, PASS]);
  assert.deepEqual(round.checks.map((args) => args.excludeProviders), [["claude"], []]);
  assert.deepEqual(round.rows.map(reviewerRow), [
    { author_labs: ["anthropic"], exclude_providers: ["claude"], reviewer_provider: "codex" },
    { author_labs: ["anthropic", "openai"], exclude_providers: [], reviewer_provider: "codex" }]);
  assert.deepEqual(round.pushes, [round.checks[1]!.commitSha], "the round pushes as before");
});

test("a fix round's self-check counts the writers of the pull request's earlier heads", async (t) => {
  const claim = { run_id: "W1-T9-build", task_id: "W1-T9", step: "pr.head_provider", pr_url: PR, head_sha: "a".repeat(40),
    provider: "codex", source: "implement", availability: "known" };
  const round = await fixRound(t, ["claude"], [PASS], [claim]);
  assert.deepEqual(round.rows.map(reviewerRow), [{ author_labs: ["anthropic", "openai"], exclude_providers: [], reviewer_provider: "codex" }]);
  const other = await fixRound(t, ["claude"], [PASS], [{ ...claim, pr_url: `${PR}0` }]);
  assert.deepEqual(other.checks.map((args) => args.excludeProviders), [["claude"]], "another pull request's writer does not count");
});

test("a self-check row names the provider that judged, and null when none was reported", async () => {
  const claudeWrote = { author_labs: ["anthropic"], exclude_providers: ["claude"] };
  assert.deepEqual((await buildCheck(["claude"])).rows.map(reviewerRow), [{ ...claudeWrote, reviewer_provider: "codex" }]);
  const silent = await buildCheck(["claude"], { runner: async () => ({ transcript: PASS, worker: worker(PASS) }) });
  assert.deepEqual(silent.rows.map(reviewerRow), [{ ...claudeWrote, reviewer_provider: null }]);
  const failed = await buildCheck(["claude"], { runner: async () => { throw new Error("no reviewer"); } });
  assert.equal(failed.outcome?.state, "unavailable");
  assert.deepEqual(failed.rows.map(reviewerRow), [{ ...claudeWrote, reviewer_provider: null }]);
  // A repair turn that could not start writes a row of its own, and nobody judged in it.
  const stranded = await buildCheck(["claude"], { runner: async () => ({ transcript: FAIL, worker: worker(FAIL, "codex") }),
    continueWorker: async () => { throw new Error("no provider capacity"); } });
  assert.deepEqual(stranded.rows.map((row) => row.phase), [undefined, "continuation"]);
  assert.deepEqual(stranded.rows.map(reviewerRow), [{ ...claudeWrote, reviewer_provider: "codex" }, { ...claudeWrote, reviewer_provider: null }]);
});

test("a self-check adds no exclusion for an unknown, cash or mixed writer, or for a mount that pins its reviewer", async () => {
  for (const writers of [[], ["cash"], ["claude", "codex"]] as WorkerProviderId[][]) {
    assert.deepEqual((await buildCheck(writers)).excluded, [[]], writers.join("+") || "unknown");
  }
  assert.deepEqual((await buildCheck(["claude"], { reviewerMount: { ...REVIEWER, provider: "claude" } })).excluded, [[]]);
});

const NOW = Date.parse("2026-12-11T17:00:00.000Z");
const claudeAt = (usedPercent: number): ProviderCapacity => ({ provider: "claude", readable: true, model: "claude-sonnet-5-5", effort: "high",
  windows: [{ name: "claude weekly", usedPercent, resetsAt: NOW / 1000 + 86_400 }] });
const codexAt = (usedPercent: number): ProviderCapacity => ({ provider: "codex", readable: true, model: "gpt-6.2-sol", effort: "high",
  windows: [{ name: "codex weekly", usedPercent, resetsAt: NOW / 1000 + 5 * 86_400 }],
  credits: { hasCredits: true, unlimited: false, balance: 120 } });

/** The real self-check spawn through the real router: who served a check that excludes claude. */
async function routed(t: TestContext, codex: ProviderCapacity) {
  const root = ownedFixtureDir(t, "self-check-lab-route").dir;
  const assignments: WorkerSelectionAssignment[] = [];
  const result = await runFixSelfCheckWith((args) => spawnWorker({
    ...args, env: {}, onSelectionAssignment: (assignment) => assignments.push(assignment),
    providerRouting: { readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
      readClaude: async () => claudeAt(40), readCodex: async () => codex, spawnCodex: async () => worker(PASS, "codex"),
      writeStatus: () => {}, now: () => NOW },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root,
      exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux" as const,
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: PASS, session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
  } as SpawnWorkerArgs), {
    worktreePath: root, commitSha: "abc123", prompt: "review", timeoutMs: 60_000, signal: new AbortController().signal, mount: REVIEWER,
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), runId: "R", taskId: "W1-T9", work: {}, excludeProviders: ["claude"],
    config: { claudeBin: "/unused", root, dailyCapUsd: 20, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex",
      reservePercent: 5, capacityCacheMs: 60_000 } } as never,
  });
  return { provider: result.worker?.provider, transcript: result.transcript, routing: assignments.at(-1)?.routing };
}

test("a self-check that avoids one provider is served by the other while that one has plan headroom", async (t) => {
  assert.equal((await routed(t, codexAt(10))).provider, "codex");
});

test("a self-check with no eligible alternative still runs on the excluded provider and never opens the credits lane", async (t) => {
  // Codex is past its reserve and holds prepaid credits, which only the posted review's own preference may spend.
  for (const codex of [codexAt(96), { provider: "codex", readable: false, windows: [], detail: "unreadable" } as ProviderCapacity]) {
    const served = await routed(t, codex);
    assert.equal(served.provider, "claude", JSON.stringify(served.routing));
    assert.match(served.transcript, /REVIEW_VERDICT 1: PASS/);
  }
});

/** What the review lane's assignment receipt records of a self-check given `work`, for a task this repository has no record of. */
async function receiptWork(t: TestContext, work: BenchmarkTaskWork): Promise<Record<string, unknown>> {
  const root = ownedFixtureDir(t, "self-check-receipt").dir;
  const config = { root, claudeBin: "/unused" } as Config;
  const provider: typeof spawnWorker = async (args) => {
    args.onSelectionAssignment?.({ version: 1, id: "check", phase: "pre-execution", requested: { model: "m", effort: "high", maxTurns: null },
      selected: { provider: "claude", model: "m", effort: "high" }, candidates: [],
      routing: { mode: "multi-provider", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } } });
    return { ...worker(PASS, "claude"), selectionAssignmentId: "check" } as WorkerResult;
  };
  const reviewLane = { lane: "review", readTask: planTaskBenchmarkWork(join(root, "plan")) };
  await withLiveWritesAllowed(() => runFixSelfCheckWith(benchmarkNonDispatchSpawn(reviewLane, provider), {
    worktreePath: root, commitSha: "abc123", prompt: "review", timeoutMs: 60_000, signal: new AbortController().signal, mount: REVIEWER,
    settingsFile: join(REPO_ROOT, "settings", "worker.json"), runId: "R", taskId: "W1-T9", work, config }));
  const rows = readFileSync(ledgerPathFor(config), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row);
  return (rows.find((row) => row.step === "worker.assignment")!.benchmark_run as { work: Record<string, unknown> }).work;
}

test("W1-T19125 criterion 1: a self-check's assignment records the class and risk of the task it checks", async (t) => {
  const round = await fixRound(t, ["claude"], [PASS]);
  assert.deepEqual(round.checks.map((args) => args.work), [{ taskClass: "src" }], "the fix round passes its task's class");
  const { checks } = await buildCheck(["claude"], { task: { id: "W1-T9", acceptance: ACCEPTANCE, files: ["docs/a.md"], risk: "low" } });
  assert.deepEqual(checks.map((args) => args.work), [{ taskClass: "docs", risk: "low" }], "the build passes its task's class and risk");

  const carried = await receiptWork(t, checks[0]!.work);
  assert.deepEqual([carried.taskClass, carried.risk], [{ state: "observed", value: "docs" }, { state: "observed", value: "low" }]);
  // The control: a task recorded in another repository leaves the lane's own reader without a class.
  const unnamed = await receiptWork(t, {});
  assert.equal((unnamed.taskClass as { state: string }).state, "unavailable");
});
