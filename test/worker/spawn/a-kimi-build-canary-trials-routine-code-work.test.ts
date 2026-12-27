import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { DEFAULT_KIMI_BUILD_CANARY_POLICY, KIMI_BUILD_CANARY_ID, KIMI_BUILD_CANARY_MODEL,
  decideKimiBuildCanary, kimiBuildCanaryArmFor, kimiBuildCanaryPolicy, kimiBuildCanarySpawnFields,
  kimiBuildCanaryStopReason, readKimiBuildCanaryRows, summarizeKimiBuildCanary } from "#src/lib/kimi-build-canary.js";
import { lunaBuildCanaryArmFor } from "#src/lib/luna-build-canary.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { IMPLEMENT_CASH_TOOLS, createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { clearOpenWeightAbsence, markOpenWeightDeploymentAbsent } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const KIMI = KIMI_BUILD_CANARY_MODEL;
function taskInArm(arm: "kimi" | "control", lunaArm: "luna" | "control" = "control"): string {
  for (let i = 0; i < 1000; i++) {
    const id = `T-KIMI-${i}`;
    if (lunaBuildCanaryArmFor(id, 25) === lunaArm && kimiBuildCanaryArmFor(id, 25) === arm) return id;
  }
  throw new Error("no task in the requested arms");
}
const readyRows = (): Row[] => [
  { ts: new Date().toISOString(), run_id: "invoice", step: "cash.invoice.reconciled", deployment: KIMI,
    day: new Date().toISOString().slice(0, 10), verdict: { verdict: "reconciled", meters: [] } },
  { ts: new Date().toISOString(), run_id: "bakeoff", step: "inbox.bakeoff", candidate: `cash:${KIMI}:high`, billing: "cash" },
];
const OFFLINE_GITHUB: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const HOLDING_CONTAINMENT = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });
const CLEAN_ISOLATION = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });

function workerResult(text: string, failed = false): WorkerResult {
  return {
    sessionId: "s", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: failed ? "error_during_execution" : "success",
    isError: failed, apiError: false, permissionDenials: [], childEnvKeys: [], model: failed ? KIMI : "default", servedModel: failed ? KIMI : undefined,
    effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, ...(failed ? { selectionAssignmentId: "ASSIGN-KIMI-1" } : {}),
  };
}

const RECON = "RECON REPORT\nOBSERVED: nothing\nINFERRED: nothing\nCOULDN'T-VERIFY: nothing\n";

/** One real `runTask` dispatch over a seeded ledger. The fake spawn answers each economy start as `economy-first`. */
async function dispatch(taskId: string, over: { risk?: string; files?: string; canary?: Record<string, unknown>;
  failFirstImplement?: boolean; seed?: Row[]; harnessCommits?: boolean; startReason?: "economy-first" | "no-codex-capacity" | "operator-preference" } = {}): Promise<{ spawns: SpawnWorkerArgs[]; rows: Row[] }> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}kimi-canary-root-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, [`- id: ${taskId}`, "  title: kimi build canary probe", "  repo: remudero", "  type: implement",
    "  verify: auto", `  risk: ${over.risk ?? "low"}`, `  files: [${over.files ?? "src/lib/thing.ts"}]`, "  origin: architect",
    "  status: queued", ""].join("\n"));
  const origin = gitRepo({ bare: true, kind: "kimi-canary-origin" });
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "kimi-canary-seed" });
  writeFileSync(join(clone.dir, "README.md"), "seed\n");
  clone.git("add", "-A");
  clone.git("commit", "-q", "-m", "seed");
  clone.git("push", "-q", "origin", "main");
  const repoDir = join(root, "repos", "remudero");
  mkdirSync(join(root, "repos"), { recursive: true });
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "kimi-canary@example.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "kimi-canary"]);
  mkdirSync(join(root, "state"), { recursive: true });
  const ledger = writeLedger(over.seed ?? readyRows(), { dir: join(root, "state") });
  const spawns: SpawnWorkerArgs[] = [];
  const spawn = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
    spawns.push(args);
    if (spawns.length === 1) return workerResult(RECON);
    args.economyFirst?.onDecision?.(over.startReason ?? "economy-first");
    return workerResult("REPORT\nno PR opened yet\n", over.failFirstImplement === true && spawns.length === 2);
  };
  try {
    await withLiveWritesAllowed(() => runTask(taskId, {
      skipGitSync: true, planPath, github: OFFLINE_GITHUB, spawn, containmentExec: HOLDING_CONTAINMENT, isolationExec: CLEAN_ISOLATION,
      config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, dailyCapUsd: 25,
        workerProviders: { enabled: ["claude", "codex", "cash"], harnessCommitsImplement: over.harnessCommits ?? true, ...(over.canary ? { kimiBuildCanary: over.canary } : {}) } } as Config,
    }));
    const rows = readFileSync(ledger.path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
    return { spawns, rows: rows.filter(row => row.task_id === taskId) };
  } finally {
    rmSync(root, { recursive: true, force: true });
    clone.cleanup();
    origin.cleanup();
  }
}


const canaryRows = (rows: Row[]) => rows.filter(row => row.step === "implement.kimi_canary");
const evidenceRows = (kimiPrs: number, controlPrs: number, runs = 20): Row[] =>
  (["kimi", "control"] as const).flatMap(arm => Array.from({ length: runs }, (_, i) => {
    const id = `${arm}-${i}`;
    const first = i < (arm === "kimi" ? kimiPrs : controlPrs);
    return [
      { ts: new Date().toISOString(), run_id: id, step: "implement.kimi_canary", arm, luna_arm: "control" },
      { ts: new Date().toISOString(), run_id: id, step: "retry.success", attempts: first ? 1 : 2 },
      { ts: new Date().toISOString(), run_id: id, step: "verdict", verdict: "pr_opened", pr_url: `https://example.invalid/${id}` },
    ];
  }).flat());

test("a kimi build canary starts an eligible task's first attempt on cash Kimi-K3.1-Pro at effort high", async t => {
  const { spawns, rows } = await dispatch(taskInArm("kimi"), { failFirstImplement: true });
  const first = spawns[1]!;
  assert.equal(first.mountProvider, "cash");
  assert.equal(first.model, KIMI);
  assert.equal(first.effort, "high");
  assert.deepEqual(first.tools, IMPLEMENT_CASH_TOOLS);
  assert.equal(first.economyFirst, undefined);
  assert.deepEqual(first.routingTrial?.models, [KIMI]);
  assert.equal(first.routingTrial?.id, KIMI_BUILD_CANARY_ID);
  assert.equal(canaryRows(rows)[0]?.arm, "kimi");
  assert.equal(canaryRows(rows)[0]?.luna_arm, "control");
  assert.deepEqual(canaryRows(rows)[0]?.evidence, { kimi: { runs: 0, prs: 0 }, control: { runs: 0, prs: 0 } });
  assert.ok(spawns.length > 2, "the failed Kimi attempt retries");
  assert.equal(spawns[2]?.model, "sonnet");
  assert.equal(spawns[2]?.effort, "medium");
  for (const later of spawns.slice(2)) assert.notEqual(later.routingTrial?.id, KIMI_BUILD_CANARY_ID);
  const escalated = rows.find(row => row.step === "implement.kimi_canary_escalated");
  assert.equal(escalated?.from_model, KIMI);
  assert.equal(escalated?.to_mount, "sonnet");

  const root = ownedFixtureDir(t, "kimi-build-worker").dir;
  const served: { model: string; effort: string }[] = [];
  await spawnWorker({ ...first, cwd: root, settingsFile: join(REPO_ROOT, "settings/worker.json"),
    config: { root, claudeBin: "/bin/true", dailyCapUsd: 25, workerProviders: { enabled: ["claude", "cash"] } } as Config,
    providerRouting: { writeStatus: () => {}, spawnOpenWeight: async (_args, _config, selection) => {
      served.push({ model: selection.model, effort: selection.effort });
      return { provider: "cash", text: "done", isError: false, subtype: "success" } as WorkerResult;
    } },
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: { env: {}, home: root, exists: () => true,
      which: () => "/fake", canExecute: () => true, locations: [] } },
  });
  assert.deepEqual(served, [{ model: KIMI, effort: "high" }], "the production spawn fields reach the cash selector and adapter");
});

test("a task on the luna canary's luna arm is never drawn into the kimi canary", async () => {
  const overlap = taskInArm("kimi", "luna");
  assert.equal(kimiBuildCanaryArmFor(overlap, 25), "kimi");
  const luna = await dispatch(overlap);
  assert.equal(luna.spawns[1]?.economyFirst?.codexCapability, "economy");
  assert.equal(luna.spawns[1]?.mountProvider, undefined);
  assert.deepEqual(canaryRows(luna.rows), []);
  const control = await dispatch(taskInArm("control"));
  assert.equal(control.spawns[1]?.model, "sonnet");
  assert.equal(control.spawns[1]?.routingTrial, undefined);
  assert.equal(canaryRows(control.rows)[0]?.arm, "control");
  assert.equal(canaryRows(control.rows)[0]?.luna_arm, "control");
  const kimi = await dispatch(taskInArm("kimi"));
  assert.equal(canaryRows(kimi.rows)[0]?.arm, "kimi", "a Luna control can reach the Kimi arm");
});

test("the kimi build canary stops below 0.8 of the control's first-attempt PR rate", async () => {
  const seed = evidenceRows(12, 16);
  const evidence = summarizeKimiBuildCanary(seed);
  assert.deepEqual(evidence, { kimi: { runs: 20, prs: 12 }, control: { runs: 20, prs: 16 } });
  assert.match(kimiBuildCanaryStopReason(evidence, DEFAULT_KIMI_BUILD_CANARY_POLICY)!, /below 0.8 x control 80%/);
  const held = await dispatch(taskInArm("kimi"), { seed: [...readyRows(), ...seed] });
  assert.equal(held.spawns[1]?.model, "sonnet");
  assert.equal(held.spawns[1]?.mountProvider, undefined);
  assert.equal(canaryRows(held.rows)[0]?.arm, "held", JSON.stringify(canaryRows(held.rows)));
  assert.match(String(canaryRows(held.rows)[0]?.reason), /below 0.8 x control 80%/);
  assert.deepEqual(canaryRows(held.rows)[0]?.evidence, evidence);
  const boundary = await dispatch(taskInArm("kimi"), { seed: [...readyRows(), ...evidenceRows(16, 20)] });
  assert.equal(canaryRows(boundary.rows)[0]?.arm, "kimi", "exactly 0.8 keeps running");
  for (const control of [{ runs: 19, prs: 19 }, { runs: 20, prs: 0 }]) {
    assert.equal(kimiBuildCanaryStopReason({ kimi: { runs: 20, prs: 0 }, control }, DEFAULT_KIMI_BUILD_CANARY_POLICY), undefined);
  }
  assert.equal(kimiBuildCanaryStopReason({ kimi: { runs: 19, prs: 0 }, control: { runs: 20, prs: 20 } }, DEFAULT_KIMI_BUILD_CANARY_POLICY), undefined);
});

test("Kimi admission preserves the cash readiness and harness gates and validates its policy", async () => {
  assert.deepEqual(kimiBuildCanaryPolicy({}), DEFAULT_KIMI_BUILD_CANARY_POLICY);
  const id = taskInArm("kimi");
  for (const over of [
    { seed: [] },
    { seed: readyRows().slice(0, 1) },
    { seed: [...readyRows(), { ...readyRows()[0], ts: new Date(Date.now() + 1000).toISOString(), verdict: { verdict: "diverged" } }] },
    { harnessCommits: false }, { canary: { enabled: false } }, { canary: { sharePercent: 101 } },
    { canary: { windowDays: 0 } }, { canary: { minSample: 0 } }, { canary: { minRelativeSuccess: 0 } },
  ]) {
    const held = await dispatch(id, over);
    assert.equal(canaryRows(held.rows)[0]?.arm, "held", JSON.stringify(over));
    assert.equal(held.spawns[1]?.model, "sonnet");
  }
  markOpenWeightDeploymentAbsent(KIMI);
  try {
    assert.equal(canaryRows((await dispatch(id)).rows)[0]?.arm, "held");
  } finally { clearOpenWeightAbsence(); }
  for (const over of [{ risk: "medium" }, { files: "docs/guide.md" }]) {
    assert.deepEqual(canaryRows((await dispatch(id, over)).rows), []);
  }
  assert.deepEqual(kimiBuildCanarySpawnFields(undefined, IMPLEMENT_CASH_TOOLS), {});
  assert.deepEqual(kimiBuildCanarySpawnFields({ id: KIMI_BUILD_CANARY_ID, arm: "kimi", lunaArm: "control", reason: "test" }, undefined), {});
});

test("Kimi evidence ignores unfinished runs and counts mount rescues and escalations against the first attempt", () => {
  const rows = evidenceRows(20, 20);
  rows.push({ run_id: "kimi-0", step: "implement.kimi_canary_escalated" },
    { run_id: "pending", step: "implement.kimi_canary", arm: "kimi" }, { step: "verdict" });
  assert.deepEqual(summarizeKimiBuildCanary(rows), { kimi: { runs: 20, prs: 19 }, control: { runs: 20, prs: 20 } });
});

test("Kimi reads the ledger union and holds on incomplete evidence", async () => {
  const ledger = writeLedger([...readyRows(), ...evidenceRows(12, 16)]);
  try {
    const input = { task: { id: taskInArm("kimi"), type: "implement", risk: "low" }, routeClass: "src", mountProvider: undefined,
      lunaCanary: { id: "luna-build-canary", arm: "control", reason: "hash" } as const,
      config: {}, harnessCommits: true, stateDir: ledger.dir };
    assert.equal((await decideKimiBuildCanary(input))?.arm, "held");
    assert.equal(await decideKimiBuildCanary({ ...input, mountProvider: "cash" }), undefined);
    const old = { ts: new Date(Date.now() - 9 * 86_400_000).toISOString(), run_id: "old", step: "verdict" };
    writeFileSync(ledger.path, [...readyRows(), old, ...evidenceRows(1, 1, 1)].map(row => `${JSON.stringify(row)}\n`).join(""));
    const read = await readKimiBuildCanaryRows(ledger.dir, 7 * 86_400_000);
    assert.equal(read.unavailableReason, undefined);
    assert.equal(read.rows.length, 6, "only the canary's own steps inside the window");
    mkdirSync(join(ledger.dir, `ledger.${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson.gz`));
    assert.equal((await readKimiBuildCanaryRows(ledger.dir, 7 * 86_400_000)).unavailableReason, "ledger source unreadable or incomplete");
    assert.equal((await decideKimiBuildCanary(input))?.arm, "held");
  } finally { rmSync(ledger.dir, { recursive: true, force: true }); }
});
