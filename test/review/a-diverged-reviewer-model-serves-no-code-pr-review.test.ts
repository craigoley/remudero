// W1-T16314: a reviewer model with an open divergence incident serves no code-PR review until its calibration decides in
// its favour. Every spawn below runs the real spawnWorker and the real Codex capacity read over a fake app-server; the
// sticky reads run the real sweep. Only the app-server, the Claude capacity and the provider calls are stubbed.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { readProviderRoutingStatus, writeProviderRoutingStatus } from "#src/lib/provider-routing-status.js";
import { appendLedger } from "#src/lib/ledger.js";
import { STICKY_REVIEWER_STEP, stickyReviewerExclusion } from "#src/lib/review-sticky-provider.js";
import { refusedReviewerModels } from "#src/lib/reviewer-model-incidents.js";
import { readCodexCapacity, type CodexCapacityDeps, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult,
  type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type ReviewDispatchPr, type SweepDeps } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;

const NOW = Date.now();
const LADDER = ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"];
const DIVERGED = "gpt-6.2-sol";
const incidentId = (model: string): string => `reviewer-model-divergence-${model}`;
const PR_URL = "https://github.com/o/r/pull/21342";
const OLD = "fd984520".padEnd(40, "0");
const HEAD = "aa11bb22".padEnd(40, "0");

/** A fixture root whose state/ is where production keeps reviewer-health.json and the ledger. */
function fixture(t: TestContext): { root: string; stateDir: string; ledgerPath: string } {
  const root = ownedFixtureDir(t, "t16314").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir, ledgerPath: join(stateDir, "ledger.ndjson") };
}

/** The state file as reviewer-health.ts writes it, holding one open incident per named model. */
function openIncidents(stateDir: string, models: readonly string[] = [DIVERGED], provider: string | null = "codex"): void {
  writeFileSync(join(stateDir, "reviewer-health.json"), JSON.stringify({ version: 1, modelIncidents: Object.fromEntries(
    models.map((model) => [model, { id: incidentId(model), model, provider, openedAt: "2026-01-01T00:00:00.000Z" }])) }));
}

/** A calibration result row naming an incident, shaped as reviewer-calibration.ts scores a pass. */
function calibrated(ledgerPath: string, over: { incident?: string; metric?: string; better?: string } = {}): void {
  appendLedger(ledgerPath, {
    run_id: "calibration-1", task_id: "CALIBRATION", step: "review.calibration.result", outcome: "scored", epoch: 1,
    incident_id: over.incident ?? incidentId(DIVERGED),
    stopped: [{ pair: ["codex:gpt-6.1-sol", `codex:${DIVERGED}`], metric: over.metric ?? "control-false-fail",
      decision: `decided: ${over.better ?? `codex:${DIVERGED}`} is right more often`, p_value: 0.01, cases_spent: 30 }],
  } as never);
}

/** A Codex app-server that lists the Sol ladder, whole by default, with plenty of headroom. */
function appServer(listed: readonly string[] = LADDER) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), kill: () => true });
  const window = (minutes: number) => ({ usedPercent: 10, windowDurationMins: minutes, resetsAt: NOW / 1000 + 3600 });
  const results: Record<number, unknown> = {
    1: {},
    2: { rateLimits: { limitId: "codex", primary: window(300), secondary: window(10_080) } },
    3: { data: listed.map((id) => ({ id, model: id, defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high" }] })), nextCursor: null },
  };
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
      const { id } = JSON.parse(line) as { id?: number };
      if (id !== undefined) stdout.write(`${JSON.stringify({ id, result: results[id] })}\n`);
    }
  });
  return proc;
}

const workerResult = (model: string): WorkerResult => ({ provider: "codex", sessionId: "codex-session", costUsd: 0, numTurns: 1,
  text: "done", blocks: ["done"], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
  childEnvKeys: [], model, effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
  compactionEvents: [], compactionConfigured: false, compactionFailures: [], qualitySuspect: false });

interface Spawned {
  provider: string | undefined;
  /** The model the selected provider was launched with. */
  model: string | undefined;
  assignment: WorkerSelectionAssignment;
  codexReads: CodexCapacityDeps[];
}

/** One spawn through the real router. Claude is below its reserve unless `claudeUsed` says otherwise. */
async function spawn(root: string, over: Partial<SpawnWorkerArgs> = {}, claudeUsed = 99): Promise<Spawned> {
  const config = { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: process.execPath,
    codexHome: join(root, "codex"), reservePercent: 5 } } as Config;
  const claude: ProviderCapacity = { provider: "claude", readable: true,
    windows: [{ name: "claude weekly", usedPercent: claudeUsed, resetsAt: NOW / 1000 + 30 * 3600 }] };
  const codexReads: CodexCapacityDeps[] = [];
  const assignments: WorkerSelectionAssignment[] = [];
  let launched: string | undefined;
  const result = await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings", "worker.json"), prompt: "review",
    model: "sonnet", effort: "high", taskId: "W1-T16314-FIXTURE", runId: "run-W1-T16314-FIXTURE",
    tools: ["Read", "Grep", "Glob"], sandboxIntent: "disposable-review", config,
    providerRouting: {
      now: () => NOW, draw: 0, writeStatus: () => {},
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
      readClaude: async () => claude,
      readCodex: async (readConfig, request) => {
        codexReads.push(request);
        return readCodexCapacity(readConfig, { ...request, forceRefresh: true, spawn: () => appServer() as never });
      },
      spawnCodex: async (codexArgs, _config, selection) => {
        launched = selection?.model ?? codexArgs.model;
        return workerResult(launched!);
      },
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: { RMD_CLAUDE_BIN: "/fixture/claude" }, home: root,
      exists: () => true, which: () => "/fixture/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () =>
      JSON.stringify({ claudeAiOauth: { accessToken: "fixture-only", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    ...over,
  });
  const assignment = assignments.at(-1)!;
  return { provider: result.provider, model: launched, assignment, codexReads };
}

const codexDecision = (spawned: Spawned) => spawned.assignment.candidates.find((c) => c.provider === "codex")?.modelDecision;

/** One judged earlier head as `rmd review` writes it: the run's reviewer row and its terminal verdict. */
function judged(models: { routedModel?: string; servedModel?: string; reviewerRoutedModel?: string }, provider = "codex"): Row[] {
  const at = new Date(NOW - 19 * 60_000).toISOString();
  const run = { ts: at, run_id: "review-PR21342-1", task_id: "W1-T15342" };
  return [
    { ...run, step: "review.reviewer", provider, ...(models.reviewerRoutedModel ? { routed_model: models.reviewerRoutedModel } : {}) },
    { ...run, step: "review.posted", pr_url: PR_URL, head_sha: OLD, state: "failure", evaluator_provenance: { provider,
      requestedModel: "sonnet", servedModel: models.servedModel ?? null, effort: "high", sessionId: "session-1",
      ...(models.routedModel ? { routedModel: models.routedModel } : {}) } },
  ];
}

const view = { prNumber: 21342, prUrl: PR_URL, taskId: "W1-T15342", reviewState: "pending", reviewPendingOwnerDead: true,
  reviewPendingSince: new Date(NOW - 20 * 60_000).toISOString(), checksState: "green", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: new Date(NOW - 90 * 60_000).toISOString(), headSha: HEAD, autoMergeArmed: false } as unknown as OpenPrView;

/** The sweep's own dispatch over a fresh ledger holding `rows`: the PR it hands the reviewer and its sticky row. */
async function sweep(ledgerPath: string, rows: Row[]): Promise<{ pr: ReviewDispatchPr; sticky: Row }> {
  rmSync(ledgerPath, { force: true });
  for (const row of rows) appendLedger(ledgerPath, row as never);
  const reviewed: ReviewDispatchPr[] = [];
  await runSweep([view], { ledgerPath, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: (pr: ReviewDispatchPr) => {
      reviewed.push(pr);
      if (pr.stickyReviewerRow !== undefined) appendLedger(ledgerPath, pr.stickyReviewerRow as never);
    }, runId: "SWEEP-1", now: () => NOW } as unknown as SweepDeps, DEFAULT_SWEEP_POLICY);
  assert.equal(reviewed.length, 1, "the review is dispatched");
  const sticky = readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row)
    .findLast((row) => row.step === STICKY_REVIEWER_STEP)!;
  return { pr: reviewed[0]!, sticky };
}

test("W1-T16314 criterion 1: an auctioned review skips the diverged Codex model and records the incident", async (t) => {
  const { root, stateDir } = fixture(t);
  openIncidents(stateDir);
  for (const [model, capability] of [["sonnet", "balanced"], ["opus", "frontier"]] as const) {
    const review = await spawn(root, { model });
    assert.equal(review.provider, "codex");
    assert.equal(review.model, "gpt-6.1-sol", `${capability} runs the next ladder model`);
    assert.deepEqual(review.codexReads[0]?.refusedModels, [{ model: DIVERGED, provider: "codex", incidentId: incidentId(DIVERGED) }]);
    const decision = codexDecision(review);
    assert.equal(decision?.requestedCapability, capability);
    assert.ok(!decision?.mappedCandidates.includes(DIVERGED));
    assert.deepEqual(decision?.refusedModels, [{ model: DIVERGED, reason: "divergence-incident", incidentId: incidentId(DIVERGED) }]);
  }
  const capacity = await readCodexCapacity({ claudeBin: "/unused", root, workerProviders: { enabled: ["codex"],
    codexBin: process.execPath, codexHome: join(root, "codex") } } as Config, { requestedModel: "sonnet", forceRefresh: true,
    spawn: () => appServer() as never, refusedModels: await refusedReviewerModels(stateDir) });
  const option = capacity.modelDecision?.options.find((o) => o.id === DIVERGED);
  assert.equal(option?.eligible, false);
  assert.deepEqual(option?.refusal, { reason: "divergence-incident", incidentId: incidentId(DIVERGED) });
  // A whole refused ladder reads ineligible, so the review runs on Claude even where the run had excluded it.
  openIncidents(stateDir, LADDER);
  const whole = await spawn(root, { excludeProviders: ["claude"] }, 40);
  assert.equal(whole.provider, "claude");
  assert.deepEqual(codexDecision(whole)?.mappedCandidates, []);
  assert.deepEqual(codexDecision(whole)?.refusedModels?.map((r) => r.incidentId), LADDER.slice(0, 4).map(incidentId));
  assert.equal(whole.assignment.routing.decision?.considered.find((c) => c.provider === "codex")?.failureKind, undefined,
    "a refused ladder is not a failed probe");
  openIncidents(stateDir);
  const only = await readCodexCapacity({ claudeBin: "/unused", root, workerProviders: { enabled: ["codex"],
    codexBin: process.execPath, codexHome: join(root, "codex") } } as Config, { requestedModel: "sonnet", forceRefresh: true,
    spawn: () => appServer([DIVERGED]) as never, refusedModels: await refusedReviewerModels(stateDir) });
  assert.equal(only.readable, false);
  assert.equal(only.probeFailure, undefined);
  assert.match(only.detail ?? "", /reviewer-model-divergence-gpt-6\.2-sol/);
});

test("W1-T16314 criterion 2: a head the diverged model judged keeps no sticky provider", async (t) => {
  const { stateDir, ledgerPath } = fixture(t);
  openIncidents(stateDir);
  // The routed model, else the served model, else the same run's reviewer row names who judged.
  for (const rows of [judged({ routedModel: DIVERGED }), judged({ servedModel: DIVERGED }), judged({ reviewerRoutedModel: DIVERGED })]) {
    const direct = stickyReviewerExclusion(view, rows, [], await refusedReviewerModels(stateDir));
    assert.equal(direct.excludeProviders, undefined);
    assert.match(direct.reason, new RegExp(incidentId(DIVERGED).replaceAll(".", "\\.")));
    const dispatched = await sweep(ledgerPath, rows);
    assert.equal(dispatched.pr.excludeProviders, undefined, "the sweep adds no sticky exclusion of claude");
    assert.deepEqual(dispatched.sticky.exclude_providers, []);
    assert.equal(dispatched.sticky.reason, direct.reason);
  }
  const other = await sweep(ledgerPath, judged({ routedModel: "gpt-6.1-sol" }));
  assert.deepEqual(other.pr.excludeProviders, ["claude"], "a head judged on another model keeps its provider");
});

test("W1-T16314 criterion 3: the refusal lifts when the incident closes or its calibration decides for the model", async (t) => {
  const { root, stateDir, ledgerPath } = fixture(t);
  const rows = judged({ routedModel: DIVERGED });
  const observe = async () => ({ model: (await spawn(root)).model, excluded: (await sweep(ledgerPath, rows)).pr.excludeProviders });
  const refused = { model: "gpt-6.1-sol", excluded: undefined };
  const restored = { model: DIVERGED, excluded: ["claude"] };

  openIncidents(stateDir);
  assert.deepEqual(await observe(), refused);
  openIncidents(stateDir, []);
  assert.deepEqual(await observe(), restored, "a removed incident refuses nothing");

  openIncidents(stateDir);
  // Neither another incident's decision, another metric's, nor one for the other model lifts this refusal.
  for (const over of [{ incident: incidentId("other") }, { metric: "escaped-detection" }, { better: "codex:gpt-6.1-sol" }]) {
    rmSync(ledgerPath, { force: true });
    calibrated(ledgerPath, over);
    assert.equal((await spawn(root)).model, "gpt-6.1-sol", JSON.stringify(over));
  }
  rmSync(ledgerPath, { force: true });
  calibrated(ledgerPath);
  assert.equal((await spawn(root)).model, DIVERGED, "a decision for the incident model lifts the refusal");
  assert.deepEqual(await refusedReviewerModels(stateDir), []);
  const history = [...rows, JSON.parse(readFileSync(ledgerPath, "utf8").trim()) as Row];
  assert.deepEqual((await sweep(ledgerPath, history)).pr.excludeProviders, ["claude"]);

  // A re-opened incident reuses the id: a decision recorded before it opened is the earlier episode's, even when an
  // older open incident makes the read reach back past it.
  const older = { id: incidentId("older"), model: "older", provider: "codex", openedAt: "2026-01-01T00:00:00.000Z" };
  writeFileSync(join(stateDir, "reviewer-health.json"), JSON.stringify({ modelIncidents: { older, [DIVERGED]: {
    id: incidentId(DIVERGED), model: DIVERGED, provider: "codex", openedAt: "2999-01-01T00:00:00.000Z" } } }));
  assert.deepEqual((await refusedReviewerModels(stateDir)).map((r) => r.model), ["older", DIVERGED]);
  // An incident with no opening date reads every rotation, so the recorded decision still counts.
  writeFileSync(join(stateDir, "reviewer-health.json"), JSON.stringify({ modelIncidents: { [DIVERGED]: {
    id: incidentId(DIVERGED), model: DIVERGED, provider: "codex" } } }));
  assert.deepEqual(await refusedReviewerModels(stateDir), []);
  openIncidents(stateDir, [DIVERGED], null);
  assert.deepEqual(await refusedReviewerModels(stateDir), [], "an incident naming no provider matches the model under any");
});

test("W1-T16314 criterion 4: a non-review spawn and a pinned reviewer run as before while the incident is open", async (t) => {
  const { root, stateDir } = fixture(t);
  openIncidents(stateDir);
  assert.equal((await spawn(root)).model, "gpt-6.1-sol", "positive control: the auctioned review is refused the model");
  const build = await spawn(root, { sandboxIntent: undefined, tools: ["Read", "Edit"] });
  assert.equal(build.model, DIVERGED);
  assert.equal(build.codexReads[0]?.refusedModels, undefined);
  assert.equal(codexDecision(build)?.refusedModels, undefined);
  const pinned = await spawn(root, { mountProvider: "codex", model: DIVERGED });
  assert.equal(pinned.model, DIVERGED);
  assert.equal(pinned.codexReads.length, 0);
  assert.equal(pinned.assignment.selected.model, DIVERGED);
  assert.equal(pinned.assignment.routing.mode, "mount-affinity");
});

test("W1-T16314 criterion 5: with no open incident or an unreadable state file, routing is unchanged", async (t) => {
  const { root, stateDir, ledgerPath } = fixture(t);
  const path = join(stateDir, "reviewer-health.json");
  const states: Array<[string, () => void]> = [
    ["missing", () => {}],
    ["no incident", () => openIncidents(stateDir, [])],
    ["no modelIncidents", () => writeFileSync(path, "{}")],
    ["torn", () => writeFileSync(path, "{\"modelIncidents\":")],
    ["a directory", () => mkdirSync(path)],
  ];
  for (const [name, arrange] of states) {
    rmSync(path, { recursive: true, force: true });
    arrange();
    // A plain array, not a promise: the sweep awaits nothing more, so its passes interleave as without this read.
    assert.deepEqual(refusedReviewerModels(stateDir), [], name);
    const review = await spawn(root);
    assert.equal(review.model, DIVERGED, name);
    assert.equal(review.codexReads[0]?.refusedModels, undefined, name);
    assert.deepEqual((await sweep(ledgerPath, judged({ routedModel: DIVERGED }))).pr.excludeProviders, ["claude"], name);
  }
  // An incident whose calibration rows cannot be read stands: nothing proves it was decided.
  rmSync(path, { recursive: true, force: true });
  openIncidents(stateDir);
  rmSync(ledgerPath, { force: true });
  mkdirSync(ledgerPath);
  assert.equal((await refusedReviewerModels(stateDir)).length, 1);
});

async function incidentCapacity(t: TestContext, preferred = DIVERGED) {
  const { root, stateDir } = fixture(t);
  openIncidents(stateDir);
  const capacity = await readCodexCapacity({ claudeBin: "/unused", root, workerProviders: { enabled: ["codex"],
    codexBin: process.execPath, codexHome: join(root, "codex") } } as Config, {
    requestedModel: "sonnet", requestedEffort: "high", forceRefresh: true,
    preferredModel: { capability: "balanced", effort: "high", model: preferred },
    spawn: () => appServer([...LADDER, "fixture-unmapped-model"]) as never, refusedModels: await refusedReviewerModels(stateDir),
  });
  const decision = capacity.modelDecision!;
  assert.ok(decision);
  const option = decision.options.find((o) => o.id === DIVERGED)!;
  assert.ok(option);
  return { root, capacity, decision, option };
}

test("W1-T19913 criterion 1: a refused ladder model reads divergence-incident on its option, not unmapped", async (t) => {
  const { option } = await incidentCapacity(t);
  assert.equal(option.reason, "divergence-incident");
});

test("W1-T19913 criterion 2: a preference for a refused model bypasses as divergence-incident, not unmapped", async (t) => {
  const { decision } = await incidentCapacity(t);
  assert.equal(decision.preferredModel, DIVERGED);
  assert.equal(decision.preferenceBypass, "divergence-incident");
});

test("W1-T19913 criterion 3: a refused model's status row reads back divergence-incident", async (t) => {
  const { root, capacity } = await incidentCapacity(t);
  writeProviderRoutingStatus(root, { state: "blocked", enabledProviders: ["codex"], reservePercent: 5,
    observedAtMs: NOW, cacheValidMs: 60_000, capacities: [capacity] });
  const status = readProviderRoutingStatus(root, { now: () => NOW + 1000 });
  const decision = status.providers?.find((p) => p.provider === "codex")?.modelDecision;
  assert.equal(decision?.options.find((o) => o.id === DIVERGED)?.reason, "divergence-incident");
  assert.equal(decision?.preferenceBypass, "divergence-incident");
});

test("W1-T19913 criterion 4: a model the ladder never maps still reads unmapped on its option and as a bypass", async (t) => {
  const { decision } = await incidentCapacity(t, "fixture-unmapped-model");
  const option = decision.options.find((o) => o.id === "fixture-unmapped-model");
  assert.ok(option);
  assert.equal(option.reason, "unmapped");
  assert.equal(option.mapped, false);
  assert.equal(option.refusal, undefined);
  assert.equal(decision.preferenceBypass, "unmapped");
});

test("W1-T19913 criterion 5: a refused model stays off the candidates and is never selected", async (t) => {
  const { capacity, decision, option } = await incidentCapacity(t);
  assert.ok(!decision.mappedCandidates.includes(DIVERGED));
  assert.equal(option.mapped, false);
  assert.equal(option.eligible, false);
  assert.equal(option.selected, false);
  assert.equal(capacity.model, "gpt-6.1-sol");
  assert.equal(decision.selectedModel, "gpt-6.1-sol");
});

test("W1-T19913 criterion 6: the refusal still names its incident id on the option and the decision", async (t) => {
  const { decision, option } = await incidentCapacity(t);
  assert.deepEqual(option.refusal, { reason: "divergence-incident", incidentId: incidentId(DIVERGED) });
  assert.deepEqual(decision.refusedModels,
    [{ model: DIVERGED, reason: "divergence-incident", incidentId: incidentId(DIVERGED) }]);
});
