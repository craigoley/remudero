/**
 * W1-T17788: a container recycle waits for every running build, and holds each new review while it waits. A build whose
 * pre-open gate is running stops that gate, hands off its committed tree, and starts again at the gate in its next run.
 * The build cases drive the implement dispatch over a real origin, clone and worktree with an injected gate; the last
 * case stops the production gate runner's own process group.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { requestPause } from "#src/lib/fleet-control.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { defaultRunGate, GATE_STOPPED_EARLY, runPreopenGate, type PreopenGateResult } from "#src/lib/preopen-gate.js";
import { execFileRouted, installSpawnHelper, runDirect, startSpawnHelper } from "#src/lib/spawn-helper.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const RECYCLE = "container recycle (deploy/recycle-container.sh)";
const STOP_AT_PUSH = "the fixture stops the run once the branch is pushed";
/** Longer than one of the yield signal's own polls (5 s), so a gate that is left alone was really looked at. */
const PAST_ONE_POLL_MS = 5_500;
type Gate = (input: { root: string; signal: AbortSignal | undefined; n: number }) => Promise<PreopenGateResult>;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const PASS: PreopenGateResult = { kind: "pass", durationMs: 1 };

/** A gate that runs until it is stopped, as the production one does; it ends by itself only when nothing stops it. */
const untilStopped = (signal: AbortSignal | undefined): Promise<PreopenGateResult> => new Promise((resolve) => {
  const timer = setTimeout(() => resolve(PASS), 20_000);
  signal?.addEventListener("abort", () => {
    clearTimeout(timer);
    resolve({ kind: "unmeasured", reason: GATE_STOPPED_EARLY, durationMs: 1 });
  }, { once: true });
});

/** One implement run of task D: a recon turn, a build turn, then a gate repair turn if a gate failed. */
async function build(t: TestContext, gate: Gate) {
  const root = gitRepo({ scope: t });
  const origin = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  writeFileSync(join(seed.dir, ".gitignore"), "node_modules\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "main");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const repo = gitRepo({ cloneFrom: origin.dir, scope: t });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  mkdirSync(join(root.dir, "repos"));
  renameSync(repo.dir, join(root.dir, "repos", "remudero"));
  const planPath = join(root.dir, "tasks.yaml");
  writeFileSync(planPath, "- id: D\n  title: recycle gate fixture\n  repo: remudero\n  type: implement\n  verify: auto\n" +
    "  risk: medium\n  origin: test\n  status: queued\n  files: [src/D.ts]\n");
  const priorHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  mkdirSync(join(root.dir, "hooks"));
  process.env.RMD_HARNESS_HOOKS_DIR = join(root.dir, "hooks");
  t.after(() => {
    if (priorHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = priorHooks;
  });
  const worker = (text: string): WorkerResult => ({
    sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "test", effort: "test", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  });
  const heads: string[] = [];
  let calls = 0;
  let gateEnded = false;
  const outcome = await withLiveWritesAllowed(() => runTask("D", {
    config: { claudeBin: "/bin/true", root: root.dir, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath, handOffAtPrOpen: true,
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "recycle-gate-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async token => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    readHeadShaForProvenance: () => "c".repeat(40),
    coveragePrecheckPorts: { changedFiles: () => [] },
    // A handoff's push is real. A push after a finished gate is the PR-open path, which is not this suite's subject.
    implementPush: async (cwd: string) => {
      git(cwd, "push", "--quiet", "--no-verify", "--force", "origin", "HEAD");
      if (gateEnded) throw new Error(STOP_AT_PUSH);
    },
    spawn: async args => {
      if (++calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      mkdirSync(join(args.cwd, "src"), { recursive: true });
      writeFileSync(join(args.cwd, "src", "D.ts"), `export const value = ${calls};\n`);
      return worker(`REPORT\nCOMMIT_MESSAGE: feat(d): set the value to ${calls}\n`);
    },
    preopenGate: async (path, signal) => {
      heads.push(git(path, "rev-parse", "HEAD"));
      const result = await gate({ root: root.dir, signal, n: heads.length });
      gateEnded = result.kind === "pass";
      return result;
    },
  })).catch((error: unknown) => {
    if ((error as Error)?.message !== STOP_AT_PUSH) throw error;
    return { verdict: "pushed" as const };
  });
  const rows = readFileSync(join(root.dir, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>);
  return { verdict: (outcome as { verdict?: string }).verdict, rows, heads, calls, originHeads: origin.git("for-each-ref", "--format=%(objectname) %(refname:short)", "refs/heads/run-D-*") };
}

const gateRows = (rows: Record<string, unknown>[]) => rows.filter(row => row.step === "implement.preopen_gate").map(row => row.result);

/** The run handed off `head`, on origin, with a receipt that starts the next run at the gate. */
function assertHandedOffAtTheGate(h: Awaited<ReturnType<typeof build>>, head: string): void {
  assert.equal(h.verdict, "handed_off");
  const verdict = h.rows.filter(row => row.step === "verdict").at(-1);
  assert.equal(verdict?.resume_phase, "preopen", "the next run starts at the gate, with no new worker");
  assert.equal(verdict?.head_sha, head);
  assert.match(h.originHeads, new RegExp(`^${head} run-D-`), "origin holds the tree the stopped gate was judging");
}

test("W1-T17788: a running pre-open gate stops for a container recycle and the build hands off at that gate", async t => {
  const h = await build(t, async ({ root, signal }) => {
    requestPause(root, RECYCLE);
    return untilStopped(signal);
  });
  assert.equal(h.heads.length, 1);
  assertHandedOffAtTheGate(h, h.heads[0]!);
  assert.equal(h.calls, 2, "no repair worker runs for a stopped gate");
  assert.deepEqual(gateRows(h.rows), [], "a stopped gate measured nothing, so it leaves no gate result");
});

test("W1-T17788: the gate that follows a repair stops for a container recycle too", async t => {
  const h = await build(t, async ({ root, signal, n }) => {
    if (n === 1) return { kind: "fail", failedSteps: ["typecheck"], durationMs: 1 };
    requestPause(root, RECYCLE);
    return untilStopped(signal);
  });
  assert.equal(h.heads.length, 2);
  assert.notEqual(h.heads[1], h.heads[0], "the repair is its own commit");
  assertHandedOffAtTheGate(h, h.heads[1]!);
  assert.deepEqual(gateRows(h.rows), ["fail"]);
});

test("W1-T17788: an operator's pause leaves a running pre-open gate alone", async t => {
  let stopped: boolean | undefined;
  const h = await build(t, async ({ root, signal }) => {
    requestPause(root, "the operator holds the fleet");
    await sleep(PAST_ONE_POLL_MS);
    stopped = signal?.aborted;
    return PASS;
  });
  assert.equal(stopped, false);
  assert.deepEqual(gateRows(h.rows), ["pass"]);
});

test("W1-T17788: a gate that finished before it could be stopped keeps its result", async t => {
  const h = await build(t, async ({ root, signal }) => {
    requestPause(root, RECYCLE);
    await untilStopped(signal);
    return PASS;
  });
  assert.deepEqual(gateRows(h.rows), ["pass"]);
});

/** Start the production gate runner on a stub gate that spawns a process of its own, stop it, and look for that process. */
async function stopRealGate(t: TestContext): Promise<void> {
  const { dir } = ownedFixtureDir(t, "gate-stop-");
  const script = (name: string, body: string): string => {
    const file = join(dir, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `#!${process.execPath}\n${body}`);
    chmodSync(file, 0o755);
    return file;
  };
  const pidFile = join(dir, "grandchild.pid");
  const stub = script("stub-gate", `const cp = require("child_process");\n` +
    `const gc = cp.spawn(process.execPath, ["-e", "setTimeout(() => {}, 20000)"], { stdio: "ignore" });\n` +
    `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid)); setTimeout(() => {}, 20000);\n`);
  const sandbox = script("pass-through-sandbox", `const args = process.argv.slice(2); const at = args.indexOf("--");\n` +
    `const r = require("child_process").spawnSync(args[at + 1], args.slice(at + 2), { stdio: "inherit" }); process.exit(r.status ?? 1);\n`);
  const work = join(dir, "work");
  mkdirSync(work);
  const stop = new AbortController();
  const pending = runPreopenGate(work, {
    runGate: cwd => defaultRunGate(cwd, stub, undefined, { backstopMs: 60_000, signal: stop.signal },
      { contain: () => ({ mode: "sandboxed", file: sandbox, argv: ["--"] }) }),
  });
  for (let i = 0; i < 400 && !(existsSync(pidFile) && readFileSync(pidFile, "utf8") !== ""); i++) await sleep(25);
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  process.kill(grandchild, 0);
  stop.abort();
  const result = await pending;
  assert.equal(result.kind, "unmeasured");
  assert.match(result.kind === "unmeasured" ? result.reason : "", new RegExp(GATE_STOPPED_EARLY));
  assert.throws(() => process.kill(grandchild, 0), { code: "ESRCH" }, "no gate process outlives the answer");
}

test("W1-T17788: stopping a pre-open gate ends its whole process group before it answers", async t => {
  await t.test("forked by this process", stopRealGate);
  await t.test("forked by the spawn helper", async t => {
    const helper = startSpawnHelper();
    installSpawnHelper(helper);
    try {
      await stopRealGate(t);
    } finally {
      installSpawnHelper(undefined);
      helper.stop();
    }
  });
});

test("W1-T17788: a child whose stop came first still settles by its own exit, on every spawn path", async () => {
  const request = { file: "sleep", args: ["20"], stop: AbortSignal.abort() };
  const helper = startSpawnHelper();
  try {
    for (const result of await Promise.all([runDirect(request), helper.run(request)])) assert.equal(result.signal, "SIGTERM", result.via);
  } finally {
    helper.stop();
  }
  await assert.rejects(execFileRouted("sleep", ["20"], { encoding: "utf8", stop: AbortSignal.abort() }), { signal: "SIGTERM" });
});
