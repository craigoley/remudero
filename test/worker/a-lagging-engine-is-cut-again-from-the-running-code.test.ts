// 2026-11-05: engines were cut only after a build run cut its worktree, but every build run first ran a containment
// probe FROM the newest engine. When that engine's code failed the probe, no build cut a worktree and no engine was cut:
// the probe kept running stale code for 4+ h. A spawn that finds the engine behind main now asks for an engine cut from
// the running process's own code tree.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import type { StoreBuildResult } from "#src/lib/child-entry-store.js";
import { listEngines, refreshEngineFromCodeTree, type EngineGit } from "#src/lib/engine-tree.js";
import { daemonOwnedProcess } from "#src/lib/host-memory-learning.js";
import { refreshEngineWhen, spawnRunChild, startRunChildProbe, type EngineRefresh, type RunChildProbeInput, type SpawnRunChildInput } from "#src/lib/run-child.js";
import { createRunChildModeTracker, runChildModeFor, RUN_CHILD_ADOPTION_PASS_STEP } from "#src/lib/run-child-mode.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MAIN = "d".repeat(40);
const ENGINE = "e".repeat(40);
const CODE = "c".repeat(40);
const HASH = "a".repeat(64);
const TIMEOUT = { timeout: 30_000 };
const scratch: string[] = [];
after(() => { for (const dir of scratch) rmSync(dir, { recursive: true, force: true }); });
const tmp = (label: string): string => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}engine-refresh-${label}-`));
  scratch.push(dir);
  return dir;
};

type Row = { step: string; extra?: Record<string, unknown> };
const recorder = (): { rows: Row[]; log: (step: string, extra?: Record<string, unknown>) => void } => {
  const rows: Row[] = [];
  return { rows, log: (step, extra) => rows.push({ step, extra }) };
};
const headIs = (sha: string): EngineGit => async (_dir, args) => {
  if (args[0] === "rev-parse" && args[1] === "HEAD") return `${sha}\n`;
  throw new Error(`unexpected git ${args.join(" ")}`);
};
/** What a successful engine pass leaves: the store hash's record at the code tree's revision. */
const publish = (state: string, sha = CODE): void => {
  const root = join(state, "engines", HASH);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "engine.json"), `${JSON.stringify({ sha, sourceHash: HASH, builtAt: 1 })}\n`);
};

test("a lagging engine is refreshed from the code tree: the store is filled and an engine pass runs, both ledgered", TIMEOUT, async () => {
  const state = tmp("lag");
  const { rows, log } = recorder();
  const calls: string[] = [];
  const stored: StoreBuildResult = { kind: "built", hash: HASH, ms: 1, bytes: 1 };
  await refreshEngineFromCodeTree("/code", state, "/store", { engineSha: ENGINE, mainSha: MAIN }, log, {
    git: headIs(CODE),
    buildIntoStore: async (tree, opts) => { calls.push(`store ${tree} ${opts.storeRoot}`); return stored; },
    afterStore: async (tree, stateRoot, storeRoot, got) => { calls.push(`engine ${tree} ${stateRoot === state} ${storeRoot} ${got === stored}`); publish(stateRoot); },
  });
  assert.deepEqual(calls, ["store /code /store", "engine /code true /store true"]);
  assert.deepEqual(rows.map((r) => r.step), ["engine.refresh_requested", "engine.refresh_done"]);
  assert.deepEqual(rows[0].extra, { code_sha: CODE, engine_sha: ENGINE, main_sha: MAIN });
});

test("no refresh when the engine already holds the code tree's revision, and one per revision otherwise", TIMEOUT, async () => {
  const state = tmp("once");
  const { rows, log } = recorder();
  let builds = 0;
  const opts = {
    git: headIs(CODE),
    buildIntoStore: async (): Promise<StoreBuildResult> => { builds++; return { kind: "present", hash: HASH }; },
    afterStore: async (_tree: string, stateRoot: string) => { publish(stateRoot); },
  };
  await refreshEngineFromCodeTree("/code", state, "/store", { engineSha: CODE, mainSha: MAIN }, log, opts);
  assert.equal(builds, 0, "the engine is the code tree's revision: nothing to cut");
  const a = refreshEngineFromCodeTree("/code", state, "/store", { engineSha: ENGINE, mainSha: MAIN }, log, opts);
  const b = refreshEngineFromCodeTree("/code", state, "/store", { engineSha: ENGINE, mainSha: MAIN }, log, opts);
  assert.equal(a, b, "a concurrent ask joins the pass in flight");
  await a;
  await refreshEngineFromCodeTree("/code", state, "/store", { engineSha: ENGINE, mainSha: MAIN }, log, opts);
  assert.equal(builds, 1, "a revision already refreshed is not refreshed again");
  assert.equal(rows.filter((r) => r.step === "engine.refresh_requested").length, 1);
});

test("an engine pass that cuts nothing is not remembered: the next lagging ask builds again, and a published one is not rebuilt", TIMEOUT, async () => {
  const state = tmp("unpublished");
  const { rows, log } = recorder();
  let builds = 0;
  const buildIntoStore = async (): Promise<StoreBuildResult> => { builds++; return { kind: "built", hash: HASH, ms: 1, bytes: 1 }; };
  // The REAL buildEngineAfterStore, whose cut fails here: git answers the revision and the common dir, refuses the rest.
  const failingGit: EngineGit = async (_dir, args) => {
    if (args[0] === "rev-parse" && args[1] === "HEAD") return `${CODE}\n`;
    if (args[0] === "rev-parse" && args.includes("--git-common-dir")) return "/code/.git\n";
    throw new Error(`worktree refused: git ${args.join(" ")}`);
  };
  const lag = { engineSha: ENGINE, mainSha: MAIN };
  await refreshEngineFromCodeTree("/code", state, "/store", lag, log, { git: failingGit, buildIntoStore });
  assert.ok(rows.some((r) => r.step === "engine.build_failed"), "control: the real engine pass ran and failed");
  assert.ok(rows.some((r) => r.step === "engine.refresh_unpublished"), "a pass that cut nothing says so");
  assert.ok(!rows.some((r) => r.step === "engine.refresh_done"), "a pass that cut nothing is not done");
  await refreshEngineFromCodeTree("/code", state, "/store", lag, log, { git: failingGit, buildIntoStore });
  assert.equal(builds, 2, "the next lagging ask retries instead of trusting a pass that cut nothing");
  await refreshEngineFromCodeTree("/code", state, "/store", lag, log, {
    git: headIs(CODE), buildIntoStore, afterStore: async (_tree, stateRoot) => { publish(stateRoot); },
  });
  assert.equal(builds, 3);
  await refreshEngineFromCodeTree("/code", state, "/store", lag, log, { git: failingGit, buildIntoStore });
  assert.equal(builds, 3, "once an engine is published at this revision, it is not rebuilt");
});

test("a refresh that throws is ledgered and never rejects", TIMEOUT, async () => {
  const state = tmp("throws");
  const { rows, log } = recorder();
  await refreshEngineFromCodeTree("/code", state, "/store", { engineSha: ENGINE, mainSha: MAIN }, log, {
    git: headIs(CODE),
    buildIntoStore: async () => { throw new Error("store unwritable"); },
    afterStore: async () => {},
  });
  const failed = rows.find((r) => r.step === "engine.refresh_failed");
  assert.ok(failed, "the failure has a row");
  assert.match(String(failed.extra?.reason), /store unwritable/);
});

function engineFixture(sha: string): string {
  const state = tmp("probe");
  const root = join(state, "engines", HASH);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "engine.json"), `${JSON.stringify({ sha, sourceHash: HASH, builtAt: 1 })}\n`);
  return state;
}
const probeInput = (state: string): RunChildProbeInput => ({
  taskId: "W1-T1", stateRoot: state, repoDir: "/repo", root: state, plan: Promise.resolve(undefined), options: {} as RunChildProbeInput["options"], log: () => {},
});
const spawnInput = (state: string): SpawnRunChildInput => ({
  ...probeInput(state), plan: async () => { throw new Error("unused"); },
});
async function probeAsks(engineSha: string): Promise<{ engineSha: string | null; mainSha: string }[]> {
  const state = engineFixture(engineSha);
  const asked: { engineSha: string | null; mainSha: string }[] = [];
  let launched = 0;
  await startRunChildProbe(probeInput(state), {
    readMode: () => "shadow",
    mainSha: async () => MAIN,
    engine: { isCurrent: () => true, git: async () => "" },
    refreshEngine: (_input, lag) => { asked.push(lag); return undefined; },
    launch: () => { launched++; throw new Error("stop after the engine is chosen"); },
  });
  assert.equal(launched, 1, "control: the probe chose the fixture engine and reached its launch");
  return asked;
}

test("a probe spawned on an engine behind main asks for a current engine; one at main does not", TIMEOUT, async () => {
  assert.deepEqual(await probeAsks(ENGINE), [{ engineSha: ENGINE, mainSha: MAIN }]);
  assert.deepEqual(await probeAsks(MAIN), []);
});

// Both cases name this checkout's own HEAD as the engine, so even a wrong gate never starts a real store build.
const OWN_HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();

test("the default refresh asks nothing outside a daemon-owned process", TIMEOUT, () => {
  const state = tmp("gate-off");
  const { rows, log } = recorder();
  const asked = refreshEngineWhen(() => false)({ stateRoot: state, root: state }, { engineSha: OWN_HEAD, mainSha: MAIN }, log);
  assert.equal(asked, undefined, "a test or a shell never starts a refresh");
  assert.deepEqual(rows, []);
});

test("in a daemon-owned process the default refresh reads this checkout's own revision and skips an engine already at it", TIMEOUT, async () => {
  const state = tmp("gate-on");
  const { rows, log } = recorder();
  const asked = refreshEngineWhen(() => true)({ stateRoot: state, root: state }, { engineSha: OWN_HEAD, mainSha: MAIN }, log);
  assert.ok(asked instanceof Promise, "a daemon-owned process starts the refresh");
  await asked;
  assert.deepEqual(rows, [], "the engine already holds the running code's revision: nothing is filled or cut");
});

async function spawnAsks(engineSha: string): Promise<{ engineSha: string | null; mainSha: string }[]> {
  const state = engineFixture(engineSha);
  const asked: { engineSha: string | null; mainSha: string }[] = [];
  let launched = 0;
  await spawnRunChild(spawnInput(state), {
    mainSha: async () => MAIN,
    engine: { isCurrent: () => true, git: async () => "" },
    refreshEngine: (_input, lag) => { asked.push(lag); return undefined; },
    launch: () => { launched++; throw new Error("stop after the engine is chosen"); },
  }).catch(() => undefined);
  assert.equal(launched, 1, "control: the spawn chose the fixture engine and reached its launch");
  return asked;
}

test("a run child spawned on an engine behind main asks for a current engine; one at main does not", TIMEOUT, async () => {
  assert.deepEqual(await spawnAsks(ENGINE), [{ engineSha: ENGINE, mainSha: MAIN }]);
  assert.deepEqual(await spawnAsks(MAIN), []);
});

const NO_ENGINE = "no engine tree has been built yet";

test("W1-T20664 criterion 1: a probe that finds no engine tree asks for the first one and is skipped as before", TIMEOUT, async () => {
  const state = tmp("first-probe");
  const { rows, log } = recorder();
  const requests: unknown[] = [];
  const pending = new Promise<void>(() => {});
  const result = await startRunChildProbe({ ...probeInput(state), log }, {
    readMode: () => "shadow",
    mainSha: async () => `${MAIN}\n`,
    refreshEngine: ({ stateRoot, root }, lag) => {
      requests.push({ stateRoot, root, ...lag });
      return pending;
    },
  });
  assert.deepEqual(requests, [{ stateRoot: state, root: state, engineSha: null, mainSha: MAIN }]);
  assert.deepEqual(result, { started: false, reason: NO_ENGINE });
  assert.deepEqual(rows, [{ step: "run_child.shadow_skipped", extra: { task_id: "W1-T1", reason: NO_ENGINE } }]);
});

test("W1-T20664 criterion 2: a build that finds no engine tree asks for the first one and falls back as before", TIMEOUT, async () => {
  const state = tmp("first-build");
  const { rows, log } = recorder();
  const requests: unknown[] = [];
  const result = await spawnRunChild({ ...spawnInput(state), log }, {
    mainSha: async () => MAIN,
    refreshEngine: ({ stateRoot, root }, lag) => {
      requests.push({ stateRoot, root, ...lag });
      return new Promise<void>(() => {});
    },
  });
  assert.deepEqual(requests, [{ stateRoot: state, root: state, engineSha: null, mainSha: MAIN }]);
  assert.deepEqual(result, { started: false, reason: NO_ENGINE });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.step, "run_child.fallback");
  assert.equal(rows[0]?.extra?.reason, NO_ENGINE);
});

test("W1-T20664 criterion 3: outside a daemon no engine is cut when there is none", TIMEOUT, async () => {
  const state = tmp("first-engine-gate");
  const { rows, log } = recorder();
  let checks = 0;
  const refreshEngine = refreshEngineWhen(() => {
    checks++;
    return daemonOwnedProcess();
  });
  assert.equal(daemonOwnedProcess(), false);
  const ports = { mainSha: async () => MAIN, refreshEngine };
  await startRunChildProbe({ ...probeInput(state), log }, { ...ports, readMode: () => "shadow" });
  await spawnRunChild({ ...spawnInput(state), log }, ports);

  assert.equal(checks, 2, "both empty-tree requests reach the daemon guard");
  assert.deepEqual(listEngines(state), []);
  assert.deepEqual(rows.map((row) => row.step), ["run_child.shadow_skipped", "run_child.fallback"]);
});

test("W1-T20664 criterion 4: a first engine alone leaves auto in shadow", TIMEOUT, async () => {
  const state = tmp("first-engine-auto");
  const { rows, log } = recorder();
  const tracker = createRunChildModeTracker([]);
  tracker.observe("daemon.start");
  tracker.observe("daemon.start");
  tracker.observe(RUN_CHILD_ADOPTION_PASS_STEP, { live: 0, adopted: 0 });
  let pass: Promise<void> | undefined;
  const result = await startRunChildProbe({
    ...probeInput(state),
    log: (step, extra) => {
      log(step, extra);
      tracker.observe(step, extra);
    },
  }, {
    readMode: () => "auto",
    mainSha: async () => CODE,
    refreshEngine: (input, lag, logRefresh) => {
      pass = refreshEngineFromCodeTree("/code", input.stateRoot, "/store", lag, logRefresh, {
        git: headIs(CODE),
        buildIntoStore: async () => ({ kind: "present", hash: HASH }),
        afterStore: async (_tree, stateRoot) => { publish(stateRoot); },
      });
      return pass;
    },
  });
  assert.deepEqual(result, { started: false, reason: NO_ENGINE });
  assert.ok(pass, "the probe requested the first engine");
  await pass;
  assert.deepEqual(listEngines(state).map((engine) => engine.sha), [CODE]);
  assert.ok(rows.some((row) => row.step === "engine.refresh_done"));
  const mode = runChildModeFor("auto", tracker.evidence());
  assert.equal(mode.mode, "shadow");
  assert.match(mode.decision!.reason, /nothing round-tripped/);
});

test("an unreadable main tip leaves the empty-engine skip and fallback reasons intact", TIMEOUT, async () => {
  const state = tmp("no-main-tip");
  const requests: unknown[] = [];
  const refreshEngine: EngineRefresh = (_input, lag) => { requests.push(lag); return undefined; };
  const probe = await startRunChildProbe({ ...probeInput(state), repoDir: state }, { readMode: () => "shadow", refreshEngine });
  const build = await spawnRunChild({ ...spawnInput(state), repoDir: state }, { refreshEngine });
  assert.deepEqual(probe, { started: false, reason: NO_ENGINE });
  assert.deepEqual(build, { started: false, reason: NO_ENGINE });
  assert.deepEqual(requests, []);
});
