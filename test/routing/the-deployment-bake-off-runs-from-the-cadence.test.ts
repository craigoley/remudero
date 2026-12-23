import assert from "node:assert/strict";
import { AsyncResource } from "node:async_hooks";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildMeasurementCadenceDaemonHooks, inboxBakeoffCommand, measurementBakeoffDeployments } from "#test/helpers/run-task-test.js";
import { runDeploymentBakeoff, readBakeoffTrialState, type DeployedModel } from "#src/lib/bakeoff-trigger.js";
import { BAKEOFF_CASH_RESERVED_STEP, scoreCandidate } from "#src/lib/inbox-bakeoff.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import { appendLedger } from "#src/lib/ledger.js";
import { claudeAliasLeadOf, loadMounts, mountsPath } from "#src/lib/mounts.js";
import { OPENWEIGHT_PRICES, OPENWEIGHT_CONTEXT_WINDOWS, OPENWEIGHT_REASONING_EFFORTS, isFoundryClaudeDeployment, OpenWeightAllowanceExhaustedError, OpenWeightRequestTooLargeError, openWeightDeploymentReady, selectOpenWeightModel, markOpenWeightDeploymentAbsent, clearOpenWeightAbsence } from "#src/lib/worker-provider.js";
import { CASH_RESPONSES_DEPLOYMENTS } from "#src/lib/cash-responses.js";
import type { Config } from "#src/lib/config.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { spawnDetachedGroup } from "#src/lib/worker-containment.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const incumbent = { id: "incumbent", label: "incumbent", model: "sonnet", billing: "subscription" as const, tools: true };
const terra: DeployedModel = { model: "gpt-6.1-terra", billing: "cash", efforts: ["low", "medium", "high"], readinessDigest: "original" };
const rowFor = (candidate: Parameters<typeof scoreCandidate>[0]) => scoreCandidate(candidate, 1, [], 0);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rmd-cadence-bakeoff-"));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  return { root, stateDir, clean: () => rmSync(root, { recursive: true, force: true }) };
}

function cadenceFixture(refusal?: "fleet" | "foundry-claude", throws = false, realWorker = false) {
  const f = fixture();
  const origin = gitRepo({ bare: true, kind: "bakeoff-origin" });
  const seed = gitRepo({ kind: "bakeoff-seed" });
  mkdirSync(join(seed.dir, "plan"));
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "- id: W1-T1\n  title: fixture\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: []\n  files: [src/fixture.ts]\n  acceptance: []\n  status: queued\n");
  seed.git("add", "plan/tasks.yaml");
  seed.git("commit", "-qm", "fixture plan");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "-q", "origin", "main");
  const registry = join(f.stateDir, "inbox-proposals.json");
  writeFileSync(registry, JSON.stringify({ proposals: [1, 2, 3].map((n) => ({ id: `P${n}`, summary: "fixture proposal", evidenceAnchors: [] })) }));
  const calls: SpawnWorkerArgs[] = [];
  const selected: Array<{ model: string; effort: string; trial?: string; requestedEffort?: string }> = [];
  const config = { root: f.root, installRoot: REPO_ROOT, claudeBin: "/bin/true",
    workerHomeRoot: join(f.root, "worker-homes"), workerProviders: { enabled: ["cash", "claude"] } } as Config;
  const copyOrigin = (args: string[]) => { seed.git("clone", "-q", origin.dir, args.at(-1)!); };
  const rawSpawn = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    calls.push(args);
    const refused = refusal && args.mountProvider === "cash" &&
      (refusal === "fleet" || args.routingTrial?.models?.some((model) => model.startsWith("claude-")));
    if (refused && throws) throw new OpenWeightAllowanceExhaustedError({ limit: refusal, committedUsd: 5, capUsd: 5, wantUsd: 0.1, utcDay: new Date().toISOString().slice(0, 10) });
    const result: WorkerResult = { sessionId: "fixture", costUsd: refused ? 0.012 : 0, numTurns: 0, text: "", blocks: [], stderr: "", isError: true,
      apiError: false, permissionDenials: [], childEnvKeys: [], model: args.model ?? "default", effort: args.effort ?? "default",
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      subtype: refused ? "cash_allowance_exhausted" : "success", budgetRefused: !!refused,
      ...(refused ? { cashAllowanceLimit: refusal } : {}) };
    if (realWorker && args.mountProvider === "cash") {
      return spawnWorker({ ...args, providerRouting: { spawnOpenWeight: async (_args, _config, selection) => {
        selected.push({ model: selection.model, effort: selection.effort,
          trial: args.routingTrial?.models?.[0], requestedEffort: args.effort });
        return result;
      } } });
    }
    return result;
  };
  const hooks = (spawnClaude?: (args: SpawnWorkerArgs) => Promise<WorkerResult> | undefined) => buildMeasurementCadenceDaemonHooks({
    config,
    policy: { values: { measurementCadence: { escalate: false } } } as never,
    creditedMergedIds: () => new Set(),
    verifyHumanCadenceResult: async () => ({ status: "clear" }) as never,
    successorWatch: async () => ({}) as never,
    measurementReport: async () => ({}) as never,
    proofDebtInput: () => undefined,
    bakeoff: { rawSpawn: (args) => {
      const claude = args.mountProvider === "claude" ? spawnClaude?.(args) : undefined;
      return claude ?? rawSpawn(args);
    }, repoClone: copyOrigin },
  });
  return { ...f, registry, calls, selected, hooks, config, copyOrigin, clean: () => { f.clean(); seed.cleanup(); origin.cleanup(); } };
}

test("W1-T10840: the measurement cadence runs the deployment bake-off once for an untrialed deployment", async () => {
  const f = cadenceFixture(undefined, false, true);
  const savedHome = process.env.HOME;
  process.env.HOME = f.root;
  try {
    await f.hooks().runMeasurementCadence();
    const first = f.calls.length;
    assert.ok(first > 0);
    const ledger = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const draftWorktree = ledger.find((row) => row.step === "worktree.add" && row.task_id === "inbox-bakeoff");
    assert.equal(draftWorktree?.bakeoff_mode, "cadence");
    const trials = f.calls.filter((call) => call.routingTrial?.models?.includes("gpt-6.1-terra"));
    assert.deepEqual([...new Set(trials.map((call) => call.effort))], ["default", "low", "medium", "high"]);
    assert.ok(trials.every((call) => call.onSelectionAssignment === undefined && call.mountProvider === "cash"));
    assert.ok(readBakeoffTrialState(f.stateDir).readinessDigests?.["cash:gpt-6.1-terra"]);
    const firstSelections = f.selected.length;
    await f.hooks().runMeasurementCadence();
    assert.equal(f.calls.length, first);
    assert.equal(f.selected.length, firstSelections);
    const mounts = loadMounts(mountsPath(REPO_ROOT));
    assert.equal(f.calls[0].model, mounts.synthesis.inbox_draft.model);
    assert.equal(f.calls[0].effort, mounts.synthesis.inbox_draft.effort);
    const models = measurementBakeoffDeployments(mounts);
    for (const model of models.filter((model) => model.billing === "cash")) {
      const admitted = OPENWEIGHT_REASONING_EFFORTS[model.model];
      // Only a native-effort transport (Responses, Foundry Claude) sends an effort a deployment has no row for.
      const native = CASH_RESPONSES_DEPLOYMENTS[model.model] !== undefined || isFoundryClaudeDeployment(model.model);
      for (const effort of admitted ?? (native ? model.efforts! : [])) {
        assert.ok(f.selected.some((selection) => selection.trial && selection.model === model.model && selection.effort === effort),
          `${model.model}/${effort} must reach the real worker's provider boundary`);
      }
      if (admitted !== undefined) {
        assert.ok(f.selected.some((selection) => selection.trial && selection.model === model.model &&
          selection.effort === "default" && selection.requestedEffort === "default"),
          `${model.model}/thinking off must reach the real worker's provider boundary`);
      }
    }
    assert.ok(f.selected.filter((selection) => selection.trial)
      .every((selection) => selection.model === selection.trial && selection.effort === selection.requestedEffort),
      "each trial must reach its pinned deployment and effort");
    assert.ok(models.some((m) => m.billing === "cash" && m.model === "gpt-6.1-terra"));
    assert.ok(models.filter((m) => m.billing === "cash").every((m) => openWeightDeploymentReady(m.model)));
    assert.deepEqual(new Set(models.filter((m) => m.billing === "subscription").map((m) => m.model)),
      new Set(Object.values(mounts.capabilities!.claudeCandidates!).flat()));
    markOpenWeightDeploymentAbsent(terra.model);
    try {
      assert.ok(!measurementBakeoffDeployments(mounts).some((model) => model.model === terra.model),
        "a deployment known absent cannot buy a cadence trial");
    } finally { clearOpenWeightAbsence(); }
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    f.clean();
  }
});

test("a bake-off arm the CLI answered from another Claude model is partial, never that arm's result", async () => {
  const { balanced, economy } = loadMounts(mountsPath(REPO_ROOT)).capabilities!.claudeCandidates!;
  const [release, other] = [...balanced!, ...economy!] as [string, string];
  const f = cadenceFixture();
  const savedHome = process.env.HOME;
  process.env.HOME = f.root;
  try {
    const asked = new Map<string, number>();
    await f.hooks((args) => {
      asked.set(args.model!, (asked.get(args.model!) ?? 0) + 1);
      return Promise.resolve({ sessionId: "fixture", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", isError: true, apiError: false,
        permissionDenials: [], childEnvKeys: [], model: args.model!, effort: "medium", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success",
        servedModel: args.model === release ? other : args.model! } as WorkerResult);
    }).runMeasurementCadence();
    const rows = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((row) => row.step === "inbox.bakeoff");
    const replayed = rows.filter((row) => row.model === release);
    assert.ok(replayed.length > 0, "the positive control: the release was replayed");
    assert.ok(replayed.every((row) => row.status === "partial" && row.refusal === `answered by ${other}`));
    assert.equal(asked.get(release), replayed.length, "the arm stops at its first substituted answer");
    assert.ok(rows.filter((row) => row.model === other).every((row) => row.status !== "partial"));
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    f.clean();
  }
});

test("the manual bake-off identifies its worktree before any candidate can score", async (t) => {
  const f = cadenceFixture();
  t.after(f.clean);
  const configDir = join(f.root, ".config", "remudero");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "config.json"), JSON.stringify({ ...f.config, dailyCapUsd: 1 }));
  const savedHome = process.env.HOME;
  process.env.HOME = f.root;
  const interrupted = new Error("fixture cancels the manual replay before scoring");
  try {
    await assert.rejects(inboxBakeoffCommand(["--sample", "1"], async () => assert.fail("manual fixture never spends"),
      async ({ candidates }) => {
        assert.equal(candidates, undefined);
        const ledger = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
        const worktree = ledger.find((row) => row.step === "worktree.add" && row.task_id === "inbox-bakeoff");
        assert.equal(worktree?.bakeoff_mode, "manual");
        assert.ok(!ledger.some((row) => row.step === "inbox.bakeoff"));
        throw interrupted;
      }, f.copyOrigin), (error) => error === interrupted);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
  }
});

test("the measurement cadence reconciles an already-trialed zero-spend fleet refusal", async () => {
  const f = cadenceFixture();
  try {
    const cadence = f.hooks();
    await cadence.runMeasurementCadence();
    const state = readBakeoffTrialState(f.stateDir);
    const id = `cash:${terra.model}`;
    const model = measurementBakeoffDeployments(loadMounts(mountsPath(REPO_ROOT))).find(({ model }) => model === terra.model);
    assert.ok(state.trialed.includes(id));
    assert.ok(model?.readinessDigest);
    assert.equal(state.readinessDigests?.[id], model.readinessDigest);
    // Keep the real cadence's digest and judge state, but write the pre-upgrade file format.
    const { trialed, readinessDigests, judgeTrialed, judgeDigests, judgeReplayedAt } = state;
    writeFileSync(join(f.stateDir, "bakeoff-trialed.json"), JSON.stringify({ trialed, readinessDigests, judgeTrialed, judgeDigests, judgeReplayedAt }));
    appendLedger(join(f.stateDir, "ledger.ndjson"), { step: "inbox.bakeoff",
      run_id: `BAKEOFF-${Date.now()}`, task_id: "inbox-bakeoff",
      candidate: `${id}:low`, billing: "cash", status: "partial", refusal: "fleet", cashUsd: 0,
    });
    const before = f.calls.length;
    await cadence.runMeasurementCadence();
    const retried = f.calls.slice(before).flatMap((call) => call.routingTrial?.models ?? []);
    assert.deepEqual([...new Set(retried)], [terra.model]);
    const after = f.calls.length;
    await cadence.runMeasurementCadence();
    assert.equal(f.calls.length, after);
  } finally { f.clean(); }
});

test("a bake-off fences a metered Claude subprocess before launch and leaves a no-key launch unfenced", async (t) => {
  for (const withKey of [true, false]) await t.test(withKey ? "API overflow" : "subscription", async (t) => {
    const f = cadenceFixture();
    t.after(f.clean);
    const savedHome = process.env.HOME;
    const savedKey = process.env.ANTHROPIC_API_KEY;
    t.after(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    });
    process.env.HOME = f.root;
    if (withKey) process.env.ANTHROPIC_API_KEY = "fixture-only";
    else delete process.env.ANTHROPIC_API_KEY;
    f.config.overflow = "api_key";
    f.config.dailyCapUsd = 10;

    const sdkTransport = new AsyncResource("fixture-claude-sdk-transport");
    t.after(() => sdkTransport.emitDestroy());
    let started = false;
    let completed = false;
    let spawnFailure: unknown;
    const queryFn = (({ options }: { options: {
      env: Record<string, string>;
      spawnClaudeCodeProcess: (opts: unknown) => ChildProcessWithoutNullStreams;
    } }) => (async function* () {
      const pending = readBakeoffTrialState(f.stateDir).pending;
      assert.equal(pending?.recovery?.cashReservationObserved, false, "the SDK has yet to start its child");
      const child = sdkTransport.runInAsyncScope(options.spawnClaudeCodeProcess, undefined, {
        command: process.execPath, cwd: f.root, env: { ...options.env, NODE_V8_COVERAGE: "" },
        args: ["--input-type=module", "-e", `
          import assert from "node:assert/strict";
          import { readFileSync } from "node:fs";
          import { join } from "node:path";
          const [stateDir, expectApi] = process.argv.slice(1);
          assert.equal(Boolean(process.env.ANTHROPIC_API_KEY), expectApi === "true");
          const pending = JSON.parse(readFileSync(join(stateDir, "bakeoff-trialed.json"), "utf8")).pending;
          assert.equal(pending.recovery.cashReservationObserved, expectApi === "true");
        `, f.stateDir, String(withKey)],
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      assert.equal(code, 0, "the child sees its configured billing and the matching fence at process start");
      completed = true;
      yield { type: "result", subtype: "success", is_error: false, result: "done",
        session_id: "cadence-claude", total_cost_usd: 0.02, num_turns: 1 };
    })()) as unknown as SpawnWorkerArgs["queryFn"];
    await f.hooks((args) => {
      if (started || args.model !== claudeAliasLeadOf(loadMounts(mountsPath(REPO_ROOT)).capabilities!, "balanced")) return undefined;
      started = true;
      return spawnWorker({
        ...args,
        queryFn,
        // A synthetic SDK still runs the real binary preflight, even on hosts without Claude Code.
        claudeExecutable: {
          cache: createClaudeExecutableCache(),
          deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: process.execPath }, which: () => undefined, locations: [] },
        },
        keychain: {
          platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 4102444800000 } }),
        },
        containment: { spawn: (options, onStderr, onSpawnError) => {
          assert.equal(readBakeoffTrialState(f.stateDir).pending?.recovery?.cashReservationObserved, withKey,
            "the restart fence must be present before invoking the real process launcher");
          return spawnDetachedGroup(options, onStderr, onSpawnError);
        } },
      }).catch((error: unknown) => {
        spawnFailure = error;
        throw error;
      });
    }).runMeasurementCadence();

    assert.ifError(spawnFailure);
    assert.ok(started && completed, "the cadence reached the real non-frontier Claude spawn path");
    const ledger = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const fences = ledger.filter(row => row.step === BAKEOFF_CASH_RESERVED_STEP);
    assert.equal(fences.length, withKey ? 1 : 0);
    if (withKey) assert.match(fences[0].request_id, /^claude-api-launch-/);
    assert.equal(f.config.overflow, "api_key");
  });
});

test("W1-T10840: a changed deployment is trialed again", async () => {
  const f = fixture();
  let replays = 0;
  const mounts = loadMounts(mountsPath(REPO_ROOT));
  const price = OPENWEIGHT_PRICES[terra.model];
  const oldPrice = price.inputUsdPerMillion;
  const input = () => ({ stateDir: f.stateDir, incumbent,
    deployed: measurementBakeoffDeployments(mounts).filter((m) => m.model === terra.model),
    replay: async (candidates: readonly Parameters<typeof scoreCandidate>[0][]) => { replays++; return candidates.map(rowFor); } });
  try {
    const [first] = await runDeploymentBakeoff(input());
    const original = readBakeoffTrialState(f.stateDir).readinessDigests?.["cash:gpt-6.1-terra"];
    price.inputUsdPerMillion++;
    const [second] = await runDeploymentBakeoff(input());
    assert.equal(replays, 2);
    assert.notEqual(second.id, first.id);
    assert.notEqual(readBakeoffTrialState(f.stateDir).readinessDigests?.["cash:gpt-6.1-terra"], original);
    await runDeploymentBakeoff(input());
    assert.equal(replays, 2);
    const context = OPENWEIGHT_CONTEXT_WINDOWS[terra.model];
    const contexts = OPENWEIGHT_CONTEXT_WINDOWS as Record<string, typeof context>;
    const responses = CASH_RESPONSES_DEPLOYMENTS as Record<string, readonly string[]>;
    const allowed = responses[terra.model];
    try {
      contexts[terra.model] = { ...context, totalTokens: context.totalTokens + 1 };
      await runDeploymentBakeoff(input());
      assert.equal(replays, 3);
      responses[terra.model] = ["low", "high"];
      await runDeploymentBakeoff(input());
      assert.equal(replays, 4);
      contexts[terra.model] = context;
      responses[terra.model] = allowed;
      price.inputUsdPerMillion = oldPrice;
      const [reverted] = await runDeploymentBakeoff(input());
      assert.equal(replays, 5);
      assert.notEqual(reverted.id, first.id, "a return to earlier readiness still publishes its newly bought trial");
      assert.equal(loadProposalRegistry(join(f.stateDir, "inbox-proposals.json")).length, 5);
    } finally { contexts[terra.model] = context; responses[terra.model] = allowed; }
  } finally { price.inputUsdPerMillion = oldPrice; f.clean(); }
});

test("explicit inbox deployment trials retain readiness, effort and context guards", () => {
  const mounts = loadMounts(mountsPath(REPO_ROOT));
  const select = (effort: string, bytes: number, ready?: (deployment: string) => boolean) =>
    selectOpenWeightModel(mounts.capabilities, "haiku", effort, bytes,
      { bakeoffDeployment: "gpt-6.1-sol", ready });
  assert.equal(select("low", 100).model, "gpt-6.1-sol", "trials reach a ready deployment outside the mount's row");
  assert.deepEqual(select("high", 100).alternatives, []);
  assert.throws(() => select("none", 100), /not ready at effort 'none'/);
  assert.throws(() => select("low", 100, () => false), /not ready/);
  assert.throws(() => select("low", 4_000_000), OpenWeightRequestTooLargeError);
});

test("W1-T10840: first wiring seeds measured models and trials only the rest", async () => {
  const f = fixture();
  const old = { ...terra, model: "gpt-5-nano" };
  const history = JSON.stringify({ step: "inbox.bakeoff", candidate: "cash-gpt-5-nano", billing: "cash" });
  writeFileSync(join(f.stateDir, "ledger.1.ndjson.gz"), gzipSync(history + "\n"));
  writeFileSync(join(f.stateDir, "ledger.2.ndjson"), JSON.stringify({ step: "inbox.bakeoff", candidate: "subscription-claude-sonnet-5-5", billing: "subscription" }) + "\n");
  writeFileSync(join(f.stateDir, "ledger.ndjson"), JSON.stringify({ step: "other", candidate: "cash-gpt-6.1-terra" }) + "\n");
  let measured: string[] = [];
  try {
    await runDeploymentBakeoff({ stateDir: f.stateDir, incumbent, deployed: [old, terra,
      { model: "claude-sonnet-5-5", billing: "subscription", efforts: ["low"] }],
      replay: async (candidates) => { measured = candidates.slice(1).map((c) => c.model); return candidates.map(rowFor); } });
    assert.deepEqual(measured, [terra.model, terra.model, terra.model, terra.model]);
    const state = readBakeoffTrialState(f.stateDir);
    assert.ok(state.trialed.includes("cash:gpt-5-nano"));
    assert.equal(state.readinessDigests?.["cash:gpt-5-nano"], old.readinessDigest);
    assert.ok(state.trialed.includes("subscription:claude-sonnet-5-5"));
  } finally { f.clean(); }
});

test("W1-T10840: an allowance refusal stops the candidate and reports a partial table", async () => {
  for (const [limit, throws] of [["fleet", false], ["foundry-claude", false], ["fleet", true], ["foundry-claude", true]] as const) {
    const f = cadenceFixture(limit, throws);
    try {
      await f.hooks().runMeasurementCadence();
      const ids = f.calls.filter((call) => call.mountProvider === "cash" &&
        (limit === "fleet" || call.routingTrial?.models?.some((model) => model.startsWith("claude-"))))
        .map((call) => call.routingTrial?.reason ?? call.model);
      assert.ok(ids.length > 0, "the refusal fixture reaches an eligible cash deployment");
      assert.equal(new Set(ids).size, ids.length, "a refusal never buys another proposal or relint for that candidate");
      const proposal = loadProposalRegistry(f.registry).find((p) => p.id.startsWith("bakeoff:"));
      assert.ok(proposal);
      assert.match(proposal.summary, /PARTIAL/);
      assert.ok(proposal.summary.includes(limit));
      const rows = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(rows.some((row) => row.step === "inbox.bakeoff" && row.refusal === limit && row.status === "partial"));
      assert.ok(rows.filter((row) => row.step === "inbox.bakeoff" && row.refusal === limit)
        .every((row) => row.cashUsd === (throws ? 0 : 0.012)), "a stopped proposal cannot count the previous call's spend twice");
      const count = f.calls.length;
      await f.hooks().runMeasurementCadence();
      if (limit === "fleet" && throws) {
        assert.ok(f.calls.slice(count).some((call) => call.mountProvider === "cash"),
          "a zero-spend fleet refusal leaves the deployment eligible for the next pass");
      } else {
        assert.equal(f.calls.length, count);
      }
    } finally { f.clean(); }
  }
});

test("W1-T10840: the bake-off files a proposal and never changes routing", async () => {
  const f = cadenceFixture();
  const mountBytes = readFileSync(mountsPath(REPO_ROOT), "utf8");
  const paths = ["mounts.yaml", "routing.json", "selection-store.json"].map((name) => join(f.stateDir, name));
  paths.forEach((path) => writeFileSync(path, "sentinel"));
  try {
    await f.hooks().runMeasurementCadence();
    const proposals = loadProposalRegistry(f.registry).filter((p) => p.id.startsWith("bakeoff:"));
    assert.equal(proposals.length, 1);
    assert.match(proposals[0].summary, /\| rank \| candidate/);
    assert.ok(f.calls.every((call) => call.onSelectionAssignment === undefined));
    assert.ok(readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").includes('"step":"inbox.bakeoff"'));
    assert.equal(readFileSync(mountsPath(REPO_ROOT), "utf8"), mountBytes);
    paths.forEach((path) => assert.equal(readFileSync(path, "utf8"), "sentinel"));
  } finally { f.clean(); }
});

test("incomplete bake-off ledger history refuses before buying a trial", async () => {
  const f = fixture();
  writeFileSync(join(f.stateDir, "ledger.1.ndjson.gz"), "unreadable gzip");
  let replays = 0;
  try {
    await assert.rejects(runDeploymentBakeoff({ stateDir: f.stateDir, incumbent, deployed: [terra],
      replay: async () => { replays++; return []; } }), /ledger history is unreadable/);
    assert.equal(replays, 0);
  } finally { f.clean(); }
});

test("legacy trial keys acquire readiness digests without another paid trial", async () => {
  const f = fixture();
  const path = join(f.stateDir, "bakeoff-trialed.json");
  writeFileSync(path, JSON.stringify({ trialed: ["cash:gpt-6.1-terra"] }));
  let replays = 0;
  try {
    await runDeploymentBakeoff({ stateDir: f.stateDir, incumbent, deployed: [terra],
      replay: async () => { replays++; return []; } });
    assert.equal(replays, 0);
    assert.equal(readBakeoffTrialState(f.stateDir).readinessDigests?.["cash:gpt-6.1-terra"], "original");
    writeFileSync(path, JSON.stringify({ trialed: [], readinessDigests: { "cash:gpt-6.1-terra": 42 } }));
    assert.throws(() => readBakeoffTrialState(f.stateDir), /trial history is unreadable/);
    writeFileSync(path, JSON.stringify({ trialed: [], draftFleetRefusalReconciliation: false }));
    assert.throws(() => readBakeoffTrialState(f.stateDir), /trial history is unreadable/);
  } finally { f.clean(); }
});

test("an empty inbox defers trials but still recovers an interrupted report", async () => {
  const f = cadenceFixture();
  try {
    writeFileSync(f.registry, JSON.stringify({ proposals: [] }));
    await f.hooks().runMeasurementCadence();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(readBakeoffTrialState(f.stateDir).trialed, []);
    writeFileSync(join(f.stateDir, "bakeoff-trialed.json"), JSON.stringify({
      trialed: ["cash:gpt-6.1-terra"], pending: { id: "bakeoff:interrupted", models: ["cash:gpt-6.1-terra"] },
    }));
    await f.hooks().runMeasurementCadence();
    assert.equal(f.calls.length, 0);
    // W1-T12422: the cadence's judge replays may have published their own proposal first; the interrupted one is still recovered.
    assert.ok(loadProposalRegistry(f.registry).some((proposal) => /interrupted/.test(proposal.summary)));
    assert.equal(readBakeoffTrialState(f.stateDir).pending, undefined);
  } finally { f.clean(); }
});
