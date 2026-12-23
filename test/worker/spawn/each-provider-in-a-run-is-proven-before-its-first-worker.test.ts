import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { defaultExecutor as containmentExecutor, type ProbeExecResult } from "#src/lib/containment.js";
import { defaultExecutor as isolationExecutor, type ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { createProviderProofGate, pinnedProbeConfig, UnprovenProviderError } from "#src/lib/provider-proof.js";
import { withLiveSpawnAllowed } from "#src/lib/spawn-guard.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { spawnCodexWorker, type ProviderCapacity } from "#src/lib/worker-provider.js";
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
const PR_URL = "https://github.com/acme/remudero/pull/1";

const reviewed = (state: "success" | "failure") => ({
  state, headSha: "deadbee", criteria: [{ claim: "it works", proof: "unit test: it works", met: state === "success", reason: state }],
  testTheater: false, summary: state, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
}) as never;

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
  /** CI passes and the open pull request gets this review: a failure starts a fix worker, a pass the risk judge. */
  review?: "success" | "failure";
  cache?: ReturnType<typeof createProbeVerdictCache>;
  /** The model the router chose for each worker. */
  model?: string;
  /** Run the real probe executors against these workers, in place of the fakes. */
  realProbes?: Config["workerProviders"];
  /** Keep the fake containment probe beside the real isolation one. */
  fakeContainment?: boolean;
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

async function runScenario(t: TestContext, { workers, open, leaky, containmentRanOn, isolationRanOn, review, cache, model, realProbes, fakeContainment, root = instance(), now = NOW }: Scenario) {
  const ci = review ? "success" : "failure";
  const shim = ghShim([
    { when: "headRefName", stdout: JSON.stringify({ headRefName: `run-${TASK}-${now}` }) },
    { when: "statusCheckRollup", stdout: JSON.stringify({ statusCheckRollup: [{ name: "ci", conclusion: ci.toUpperCase() }] }) },
    { when: "/check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: ci }] }) },
    { when: "/status", stdout: JSON.stringify({ state: ci, statuses: [] }) },
    { when: "--json files", stdout: '{"files":[{"path":"src/lib/target.ts"}]}' },
    { when: "/pulls/1/files", stdout: '[{"filename":"src/lib/target.ts","status":"modified","additions":1,"deletions":0,"patch":"+x"}]' },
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
      outsideWriteCreated: landed, insideWriteCreated: true, costUsd: 0, provider, ...(model ? { model } : {}),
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
    args.assertProviderProven(asked, model);
    started += 1;
    events.push(`worker ${asked}`);
    // The implement worker pushes its own branch, so no run here pays for the harness's push gates.
    if (started === 2) execFileSync("git", ["-C", args.cwd, "push", "--quiet", "origin", "HEAD"]);
    return { ...RESULT, text: started === 1 ? "RECON REPORT\nOBSERVED: -\nINFERRED: -\nCOULDN'T-VERIFY: -\n" : `REPORT\nPR_URL: ${PR_URL}\n` };
  };
  try {
    const result = await withLiveWritesAllowed(() => runTask(TASK, {
      skipGitSync: true, planPath: join(root, "tasks.yaml"), config: { claudeBin: "/bin/true", root, installRoot: process.cwd(), ...(realProbes ? { workerProviders: realProbes } : {}) } as Config,
      github: GITHUB, spawn, ...(realProbes && !fakeContainment ? {} : { containmentExec }), ...(realProbes ? {} : { isolationExec }), ...(review ? { runReview: async () => reviewed(review) } : {}), ...(cache ? { probeVerdictCache: cache } : {}),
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

/**
 * The refused provider's first worker comes after the pull request opened. A failed review starts a fix worker, whose
 * error reaches the run; a passed one starts the risk judge, which reads any error as "no judgment" and lets the merge go on.
 */
async function refusedAfterOpening(t: TestContext, half: Pick<Scenario, "open" | "leaky">, verdict: string, guard: string) {
  for (const review of ["failure", "success"] as const) {
    const opened = await runScenario(t, { workers: ["claude", "claude", "codex"], review, ...half });
    const label = `${guard}, review ${review}`;
    assert.equal(opened.ledger.filter((row) => row.step === "pr.opened").length, 1, label);
    assert.deepEqual([opened.result.verdict, opened.result.prUrl], [verdict, PR_URL], label);
    assert.deepEqual(opened.events.filter((event) => event.startsWith("worker")), ["worker claude", "worker claude"], label);
    assert.deepEqual(opened.ledger.filter((row) => row.step === "verdict").map((row) => [row.verdict, row.guard, row.pr_url]),
      [[verdict, guard, PR_URL]], `${label}: one terminal row, naming the open pull request`);
    assert.ok(!opened.ledger.some((row) => row.step === "automerge.armed"), `${label}: nothing is armed`);
  }
}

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

  await refusedAfterOpening(t, { open: "codex" }, "blocked_containment", "containment");
});

test("a provider whose worker inherits the operator's shell ends the run as blocked isolation", async (t) => {
  const { result, events, ledger } = await runScenario(t, { workers: ["claude", "codex"], leaky: "codex" });
  assert.equal(result.verdict, "blocked_isolation", "the other half refuses with the preflight's own verdict");
  assert.deepEqual(events.filter((event) => event.startsWith("worker")), ["worker claude"]);
  assert.equal(ledger.filter((row) => row.step === "verdict").length, 1);
  await refusedAfterOpening(t, { leaky: "codex" }, "blocked_isolation", "isolation");
});

test("a refusal a helper has swallowed still stops the run and every later worker", async () => {
  const gate = createProviderProofGate();
  const refusal = new Error("sandbox did not engage");
  gate.proveWith(async () => { gate.refuse(refusal); throw refusal; });
  gate.markProven("claude");
  assert.doesNotThrow(() => gate.assertNotRefused(), "nothing is refused yet");
  await gate.launch(async () => { gate.assertProven("codex"); return RESULT; }).catch(() => undefined);
  gate.refuse(new Error("a later reason"));
  assert.throws(() => gate.assertNotRefused(), refusal, "the first refusal stands");
  let started = 0;
  await assert.rejects(gate.launch(async () => { gate.assertProven("claude"); started += 1; return RESULT; }), refusal);
  assert.equal(started, 0, "not even on the provider that passed");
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
    assertProviderProven: (provider: Provider, model?: string) => { asked.push(provider); throw new UnprovenProviderError(provider, model); },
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

// ── No host names a Codex model: the router chooses one. A probe pinned to Codex must run on that same model. ──

/** The real spawn path to the real Codex adapter, with no `codexModel` configured; only the child process is fake. */
function codexSpawn(argvs: string[][]): typeof spawnWorker {
  return (args) => spawnWorker({
    ...args,
    containment: {
      spawn: (options) => {
        argvs.push(options.args);
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
        stdin.on("finish", () => {
          for (const event of [{ type: "thread.started", thread_id: "probe" }, { type: "turn.started" },
            { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} }]) stdout.write(`${JSON.stringify(event)}\n`);
          stdout.end();
          queueMicrotask(() => child.emit("exit", 0));
        });
        return { process: child as never, pid: 18_037 };
      },
      teardown: () => {},
    },
    providerRouting: { readCodex: async () => { throw new Error("a pinned probe reads no capacity"); }, spawnCodex: spawnCodexWorker },
  });
}

test("a probe pinned to Codex runs on the model the router chose when the host names none", async () => {
  const refused = await route({});
  assert.ok(refused.error instanceof UnprovenProviderError);
  assert.equal(refused.error.model, "gpt-6-luna", "the refused start says which model it was about to run");

  const root = scratch("provider-model");
  const config = { claudeBin: "/unused", root, installRoot: process.cwd(), workerProviders: { enabled: ["claude", "codex"], codexBin: "/bin/sh" } } as unknown as Config;
  const settings = join(REPO_ROOT, "settings", "worker.json");
  const probe = async (over: Config) => {
    const argvs: string[][] = [];
    const contained = await containmentExecutor(settings, over, undefined, codexSpawn(argvs), undefined, "codex")("t18037");
    const isolated = await isolationExecutor(settings, over, undefined, codexSpawn(argvs), "codex")();
    return { contained, isolated, models: argvs.map((argv) => argv[argv.indexOf("--model") + 1]) };
  };
  const proven = await probe(pinnedProbeConfig(config, "codex", refused.error.model));
  assert.deepEqual(proven.models, ["gpt-6-luna", "gpt-6-luna"], "both halves name it on the command line");
  assert.deepEqual([proven.contained.provider, proven.contained.model, proven.isolated.provider], ["codex", "gpt-6-luna", "codex"]);
  await assert.rejects(probe(config), /refusing a Codex spawn with no model/, "with no model at all the guard still refuses");
  assert.equal(pinnedProbeConfig(config, "claude", "claude-sonnet-5-5"), config, "Claude has its own default model");
});

/** A stand-in Codex program: it records its command line and answers one empty turn. */
function standInCodex(root: string) {
  const calls = join(root, "codex-calls.txt");
  const codexBin = join(root, "codex");
  const turn = ['{"type":"thread.started","thread_id":"t"}', '{"type":"turn.started"}', '{"type":"turn.completed","usage":{}}'];
  writeFileSync(codexBin, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\ncat > /dev/null\nprintf '%s\\n' ${turn.map((line) => `'${line}'`).join(" ")}\n`, { mode: 0o755 });
  return { realProbes: { enabled: ["claude", "codex"], codexBin } as Config["workerProviders"], called: () => readFileSync(calls, "utf8") };
}

test("a run proves Codex on the model its refused worker was about to run on", async (t) => {
  const root = instance();
  const cache = createProbeVerdictCache();
  await runScenario(t, { workers: ["claude"], cache, root }); // Claude's saved pass, so the next run probes only Codex
  const { realProbes, called } = standInCodex(root);
  const { result, events } = await withLiveSpawnAllowed(() => runScenario(t, { workers: ["codex"], cache, root, now: NOW + 60_000, model: "gpt-6-luna", realProbes }));
  assert.match(called(), /--model gpt-6-luna/, "the real probe reached Codex, on the refused worker's model");
  assert.equal(result.verdict, "blocked_containment", "an empty answer proves nothing, so the run is blocked and not thrown");
  assert.deepEqual(events.filter((event) => event.startsWith("worker")), []);
});

test("when the router sends the first probe to Codex, the second one runs on the same model", async (t) => {
  const root = instance();
  const { realProbes, called } = standInCodex(root);
  const { result } = await withLiveSpawnAllowed(() => runScenario(t, {
    workers: ["codex"], root, model: "gpt-6-luna", realProbes, fakeContainment: true, containmentRanOn: ["codex"],
  }));
  assert.match(called(), /--model gpt-6-luna/);
  assert.equal(result.verdict, "blocked_isolation");
});
