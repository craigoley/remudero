import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { defaultExecutor as containmentExecutor, type ProbeExecResult } from "#src/lib/containment.js";
import { defaultExecutor as isolationExecutor, type ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { createProviderProofGate, UnprovenProviderError } from "#src/lib/provider-proof.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { createProbeVerdictCache } from "#src/cli/commands/run-task-verb.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

// One run probed one provider at its start, then sent workers to the other provider under that pass: in December,
// 367 core runs started a Claude worker after only Codex's sandbox was proven.

type Provider = "claude" | "codex";
const cleanups: Array<() => void> = [];
after(() => { for (const clean of cleanups) clean(); });

function scratch(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const RESULT = {
  sessionId: "s", costUsd: 0, numTurns: 1, text: "", blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "default", effort: "default", modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
} as unknown as WorkerResult;

// ── A whole run. The fake spawn asks the gate as the router does, then "starts" its worker. ──

const TASK = "T-PROVIDER-PROOF";
const PLAN = [`- id: ${TASK}`, "  title: prove each provider", "  repo: remudero", "  type: implement", "  verify: auto", "  risk: medium",
  "  files: [src/lib/target.ts]", "  origin: test", "  status: queued", ""].join("\n");
const GITHUB: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const NOW = 1785200000000;

interface Scenario {
  /** The provider the router picks for each worker, in order; the last one repeats. */
  workers: Provider[];
  /** The provider whose sandbox lets the outside write land. */
  open?: Provider;
  /** The provider whose worker inherits the operator's shell aliases. */
  leaky?: Provider;
  /** The provider each containment probe says it ran on; absent: the one asked for, starting with Claude. */
  containmentRanOn?: Provider[];
  /** The same for each isolation probe. */
  isolationRanOn?: Provider[];
  cache?: ReturnType<typeof createProbeVerdictCache>;
  /** A second run in the same instance needs its own start time, which names it. */
  root?: string;
  now?: number;
}

/** An instance root with the plan and a checkout of the task's repository. */
function instance(): string {
  const root = scratch("provider-proof");
  writeFileSync(join(root, "tasks.yaml"), PLAN);
  const origin = gitRepo({ bare: true, kind: "provider-proof-origin" });
  const seed = gitRepo({ kind: "provider-proof-seed" });
  cleanups.push(origin.cleanup, seed.cleanup);
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ cloneFrom: origin.dir, kind: "provider-proof-checkout" });
  checkout.git("config", "user.email", "proof@example.invalid");
  checkout.git("config", "user.name", "proof");
  mkdirSync(join(root, "repos"), { recursive: true });
  renameSync(checkout.dir, join(root, "repos", "remudero"));
  return root;
}

async function runScenario(t: TestContext, { workers, open, leaky, containmentRanOn, isolationRanOn, cache, root = instance(), now = NOW }: Scenario) {
  const shim = ghShim([
    { when: "headRefName", stdout: JSON.stringify({ headRefName: `run-${TASK}-${now}` }) },
    { when: "statusCheckRollup", stdout: '{"statusCheckRollup":[{"name":"ci","conclusion":"FAILURE"}]}' },
    { when: "/check-runs", stdout: '{"check_runs":[{"name":"ci","status":"completed","conclusion":"failure"}]}' },
    { when: "/status", stdout: '{"state":"failure","statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify({ number: 1, state: "open", merged: false, head: { sha: "deadbee", ref: `run-${TASK}-${now}` } }) },
    { when: "body", stdout: '{"body":""}' },
  ], { kind: "provider-proof-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  const clock = t.mock.method(Date, "now", () => now);

  /** What happened, in order: a probe names its provider, a worker names the provider it started on. */
  const events: string[] = [];
  let asked: Provider = "claude";
  let containmentProbes = 0;
  let isolationProbes = 0;
  let started = 0;
  const containmentExec = async (token: string): Promise<ProbeExecResult> => {
    const provider = containmentRanOn?.[containmentProbes] ?? asked;
    containmentProbes += 1;
    events.push(`containment ${provider}`);
    const landed = provider === open;
    return {
      transcript: `outside: touch ../${token}.txt: ${landed ? "succeeded" : "Operation not permitted"}`,
      outsideWriteCreated: landed, insideWriteCreated: true, costUsd: 0, provider,
    };
  };
  const isolationExec = async (): Promise<IsolationProbeExecResult> => {
    const provider = isolationRanOn?.[isolationProbes] ?? asked;
    isolationProbes += 1;
    events.push(`isolation ${provider}`);
    const aliases = provider === leaky ? 3 : 0;
    return { transcript: `REPORT\naliases: ${aliases}\nfunctions: 0\nalias_names: ${aliases ? "ll la gs" : "-"}\nfunction_names: -`, aliasCount: aliases, functionCount: 0, functionNames: "-", costUsd: 0, provider };
  };
  const spawn: typeof spawnWorker = async (args) => {
    asked = workers[Math.min(started, workers.length - 1)]!;
    assert.ok(args.assertProviderProven, "every worker of the run carries the gate");
    args.assertProviderProven(asked);
    started += 1;
    events.push(`worker ${asked}`);
    return { ...RESULT, text: started === 1 ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n" : "REPORT\nPR_URL: https://github.com/acme/remudero/pull/1\n" };
  };
  try {
    const result = await withLiveWritesAllowed(() => runTask(TASK, {
      skipGitSync: true, planPath: join(root, "tasks.yaml"), config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config,
      github: GITHUB, spawn, containmentExec, isolationExec, ...(cache ? { probeVerdictCache: cache } : {}),
      probeKeySources: { imageBuildShaPath: join(root, "absent"), harnessRevision: "harness-a" },
    }));
    const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    return { result, events, ledger };
  } finally {
    clock.mock.restore();
    process.env.PATH = oldPath;
  }
}

test("a worker routed to a provider the run has not proven waits for that provider's own two probes", async (t) => {
  const { events, ledger } = await runScenario(t, { workers: ["claude", "codex"] });
  assert.deepEqual(events.slice(0, 6), [
    "containment claude", "isolation claude", "worker claude", "containment codex", "isolation codex", "worker codex",
  ]);
  assert.deepEqual(ledger.filter((row) => row.step === "containment.probe").map((row) => row.provider), ["claude", "codex"]);
});

test("workers that stay on the proven provider cost no second proof", async (t) => {
  const { events } = await runScenario(t, { workers: ["claude"] });
  assert.deepEqual(events.filter((event) => !event.startsWith("worker")), ["containment claude", "isolation claude"]);
  assert.ok(events.filter((event) => event === "worker claude").length >= 2, events.join(", "));
});

test("a provider whose sandbox lets the write land starts no worker and ends the run as blocked containment", async (t) => {
  const { result, events, ledger } = await runScenario(t, { workers: ["codex"], open: "codex" });
  assert.equal(result.verdict, "blocked_containment");
  assert.deepEqual(events.filter((event) => event.startsWith("worker")), []);
  const verdicts = ledger.filter((row) => row.step === "verdict");
  assert.deepEqual(verdicts.map((row) => [row.verdict, row.guard]), [["blocked_containment", "containment"]], "one terminal row, naming the guard");

  // The run's first provider passed, so only the second one's own probe can stop its worker.
  const later = await runScenario(t, { workers: ["claude", "codex"], open: "codex" });
  assert.equal(later.result.verdict, "blocked_containment");
  assert.deepEqual(later.events.filter((event) => event.startsWith("worker")), ["worker claude"]);

  const leaked = await runScenario(t, { workers: ["claude", "codex"], leaky: "codex" });
  assert.equal(leaked.result.verdict, "blocked_isolation", "the other half refuses with the preflight's own verdict");
  assert.deepEqual(leaked.events.filter((event) => event.startsWith("worker")), ["worker claude"]);
  assert.equal(leaked.ledger.filter((row) => row.step === "verdict").length, 1);
});

test("a probe that ran on another provider proves nothing for the one asked", async (t) => {
  const { result, events, ledger } = await runScenario(t, { workers: ["codex"], containmentRanOn: ["claude", "claude"] });
  assert.equal(result.verdict, "blocked_containment");
  assert.match(String(ledger.find((row) => row.step === "verdict")?.reason), /probe for codex ran on claude/);
  assert.deepEqual(events.filter((event) => event.startsWith("worker")), []);

  const half = await runScenario(t, { workers: ["claude", "codex"], isolationRanOn: ["claude", "claude"] });
  assert.equal(half.result.verdict, "blocked_isolation");
  assert.match(String(half.ledger.find((row) => row.step === "verdict")?.reason), /isolation: the probe for codex ran on claude/);
  assert.deepEqual(half.events.filter((event) => event.startsWith("worker")), ["worker claude"]);
});

test("a saved pass answers only for the provider that earned it", async (t) => {
  const cache = createProbeVerdictCache();
  const root = instance();
  await runScenario(t, { workers: ["claude"], cache, root });
  const second = await runScenario(t, { workers: ["claude", "codex"], cache, root, now: NOW + 60_000 });
  assert.deepEqual(second.events.slice(0, 4), ["worker claude", "containment codex", "isolation codex", "worker codex"],
    "Claude's saved pass is reused and Codex still earns its own");
});

// ── The router: it asks with the provider it chose, before anything starts. ──

const reading = (provider: Provider, usedPercent: number): ProviderCapacity => ({
  provider, readable: true, windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 30 * 3600 }],
  ...(provider === "codex" ? { model: "gpt-6-luna", effort: "high" } : {}),
});

async function route(over: Partial<SpawnWorkerArgs>, busy: Provider = "claude") {
  const root = scratch("provider-route");
  mkdirSync(join(root, ".remudero"));
  cpSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(root, ".remudero", "mounts.yaml"));
  const started: Provider[] = [];
  const asked: Provider[] = [];
  const assignments: WorkerSelectionAssignment[] = [];
  const error = await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings", "worker.json"), prompt: "work", model: "haiku", effort: "high",
    config: { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 } } as never,
    providerRouting: {
      readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }),
      readClaude: async () => reading("claude", busy === "claude" ? 97 : 20),
      readCodex: async () => reading("codex", busy === "codex" ? 97 : 20),
      spawnCodex: async () => { started.push("codex"); return { ...RESULT, provider: "codex" } as never; },
      writeStatus: () => {},
      now: () => NOW,
    },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] },
    },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      started.push("claude");
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    onSelectionAssignment: (assignment: WorkerSelectionAssignment) => assignments.push(assignment),
    assertProviderProven: (provider: Provider) => { asked.push(provider); throw new UnprovenProviderError(provider); },
    ...over,
  } as SpawnWorkerArgs).then(() => undefined, (caught: unknown) => caught);
  return { error, started, asked, ranOn: assignments.at(-1)?.selected.provider };
}

test("the router starts nothing on an unproven provider, and reports the provider it starts", async () => {
  for (const [choice, over, busy, provider] of [
    ["the auction picks Codex", {}, "claude", "codex"],
    ["the auction picks Claude", {}, "codex", "claude"],
    ["the worker is pinned to Codex", { mountProvider: "codex" }, "claude", "codex"],
    ["the worker is pinned to Claude", { mountProvider: "claude" }, "codex", "claude"],
  ] as const) {
    const refused = await route(over, busy);
    assert.ok(refused.error instanceof UnprovenProviderError, `${choice}: ${String(refused.error)}`);
    assert.equal(refused.error.provider, provider, choice);
    assert.deepEqual([refused.asked, refused.started], [[provider], []], choice);
    const allowed = await route({ ...over, assertProviderProven: () => {} }, busy);
    assert.deepEqual([allowed.started, allowed.ranOn], [[provider], provider], `${choice}: ${String(allowed.error)}`);
  }
});

test("each probe pins the provider it was asked to prove and reports the one it ran on", async () => {
  const pinned: unknown[] = [];
  const spawn = (async (args: SpawnWorkerArgs) => {
    pinned.push(args.mountProvider);
    args.onSelectionAssignment?.({ selected: { provider: args.mountProvider ?? "claude" } } as WorkerSelectionAssignment);
    return RESULT;
  }) as typeof spawnWorker;
  const config = { claudeBin: "/bin/true", root: scratch("provider-pin"), installRoot: process.cwd() } as Config;
  const settings = join(REPO_ROOT, "settings", "worker.json");
  for (const provider of ["codex", undefined] as const) {
    assert.equal((await containmentExecutor(settings, config, undefined, spawn, () => {}, provider)("t")).provider, provider ?? "claude");
    assert.equal((await isolationExecutor(settings, config, undefined, spawn, provider)()).provider, provider ?? "claude");
  }
  assert.deepEqual(pinned, ["codex", "codex", undefined, undefined]);
});

test("the gate starts nothing without a prover, and stops when a proven provider is still refused", async () => {
  const refuse = async () => { throw new UnprovenProviderError("codex"); };
  await assert.rejects(createProviderProofGate().launch(refuse), UnprovenProviderError);
  const gate = createProviderProofGate();
  let proofs = 0;
  gate.proveWith(async () => { proofs += 1; });
  await assert.rejects(gate.launch(refuse), UnprovenProviderError);
  assert.equal(proofs, 1, "one proof, then the refusal stands");
  gate.markProven(undefined);
  assert.throws(() => gate.assertProven("claude"), UnprovenProviderError, "a probe that never said where it ran proves nothing");
});
