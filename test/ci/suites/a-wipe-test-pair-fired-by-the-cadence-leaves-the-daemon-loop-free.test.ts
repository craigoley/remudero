import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "#src/lib/config.js";
import { runDaemon } from "#src/lib/daemon.js";
import { heldTokenDeadlineMs, TOKEN_REFRESHED_STEP } from "#src/lib/github-app.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import {
  childWipeTestCadenceSpawn,
  MEASUREMENT_CADENCE_CHILD_CONFIG_ENV,
  measurementCadenceChildAlive,
  measurementCadenceChildLogPath,
  recordWipeTestCadenceFire,
  wipeTestCadenceChildRunner,
  wipeTestCadenceMarkerPath,
  type WipeTestCadenceChildInput,
} from "#src/lib/measurement-cadence.js";
import { loadPlan } from "#src/lib/plan.js";
import type { Policy } from "#src/lib/policy.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { runWipeTestPair } from "#src/lib/wipe-test.js";
import { runWipeTestCadenceChild } from "#src/wipe-test-cadence-child.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const INPUT: WipeTestCadenceChildInput = {
  firedAt: "2026-09-06T12:00:00.000Z",
  decision: { fire: true, reason: "due", seq: 2, subject: { id: "wt-sbx-2", files: ["src/a.ts"] }, factor: "recon" },
};

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}wipe-cadence-child-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, claudeBin: "/bin/true" } as Config;
  mkdirSync(join(root, "state"));
  return { root, config, statePath: join(root, "state", "wipe-test-cadence-child.json") };
}

function sandbox(t: TestContext, root: string): string {
  const origin = gitRepo({ scope: t });
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir });
  const reposDir = join(root, "repos");
  mkdirSync(reposDir);
  const path = join(reposDir, "remudero-sandbox");
  renameSync(checkout.dir, path);
  mkdirSync(join(path, "plan"));
  writeFileSync(join(path, "plan", "tasks.yaml"), "[]\n");
  return path;
}

async function boot(
  root: string, wipeTestCadenceChild: ReturnType<typeof wipeTestCadenceChildRunner>, ticks: number, fire: boolean,
) {
  const planPath = join(root, "plan.yaml");
  writeFileSync(planPath, "- id: T1\n  title: t\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n");
  const rows: (Record<string, unknown> & { step: string; tick: number })[] = [];
  let tick = 0;
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => true,
    runOne: async () => { assert.fail("no dispatch is due"); },
    checkStop: () => ++tick > ticks ? "test tick limit" : undefined,
    sleep: async () => {},
    log: (step, extra) => rows.push({ ...extra, step, tick }),
    checkWipeTestCadence: () => fire ? INPUT.decision : { fire: false, reason: "paced" },
    wipeTestCadenceChild,
    runWipeTestCadence: async () => { assert.fail("in-process pair"); },
  });
  return rows;
}

test("W1-T15200 criterion 1: later daemon ticks write rows while the fired pair is still running", { timeout: 5_000 }, async (t) => {
  const { root, statePath } = fixture(t);
  let starts = 0;
  const child = wipeTestCadenceChildRunner({
    statePath,
    newRunId: () => "WIPE-CHILD",
    spawn: () => { starts++; return 1234; },
    isAlive: () => true,
  });
  const rows = await boot(root, child, 3, true);
  const row = rows.find((row) => row.step === "wipetest.child");
  assert.equal(row?.outcome, "started");
  assert.equal(row?.run_id, "WIPE-CHILD");
  assert.equal(row?.pid, 1234);
  assert.ok(rows.some((later) => later.tick === 2 && later.tick > row.tick), "the daemon wrote another tick's rows");
  assert.equal(child.pending(), true);
  assert.equal(starts, 1);
});

test("W1-T15200 criterion 2: boot adopts an alive child, then restarts a dead child once and retains its stderr", async (t) => {
  const { root, statePath } = fixture(t);
  const started: unknown[] = [];
  let livePid = 1234;
  const child = () => wipeTestCadenceChildRunner({
    statePath,
    spawn: (runId, _statePath, input, attempt) => {
      started.push({ runId, input, attempt });
      livePid = 2345;
      return livePid;
    },
    isAlive: (pid) => pid === livePid,
  });
  writeFileSync(statePath, JSON.stringify({
    runId: "WIPE-CHILD", pid: livePid, attempt: 1, startedAt: INPUT.firedAt, status: "running", input: INPUT,
  }));
  const row = (rows: Awaited<ReturnType<typeof boot>>) => rows.find((entry) => entry.step === "wipetest.child");
  const adopted = row(await boot(root, child(), 1, true));
  assert.equal(adopted?.outcome, "adopted");
  assert.equal(adopted?.pid, livePid);
  assert.deepEqual(started, []);

  const stderrPath = measurementCadenceChildLogPath(statePath);
  livePid = 0;
  writeFileSync(stderrPath, "first child died\n");
  const restarted = row(await boot(root, child(), 1, false));
  assert.equal(restarted?.outcome, "restarted");
  assert.equal(restarted?.previous_rule, "restart_once");
  assert.equal(restarted?.previous_detail, "first child died");
  assert.deepEqual(started, [{ runId: "WIPE-CHILD", input: INPUT, attempt: 2 }]);

  livePid = 0;
  writeFileSync(stderrPath, "second child died\n");
  const discarded = row(await boot(root, child(), 1, false));
  assert.equal(discarded?.outcome, "discarded");
  assert.equal(discarded?.previous_rule, "discard");
  assert.equal(discarded?.previous_detail, "second child died");
  assert.equal(started.length, 1);
  assert.equal(JSON.parse(readFileSync(statePath, "utf8")).status, "discarded");
});

test("W1-T15200 criterion 3: the child kills a hung sandbox fetch at its own learned bound and refuses the pair", { timeout: 120_000 }, async (t) => {
  const { root, config, statePath } = fixture(t);
  sandbox(t, root);
  const ledgerPath = ledgerPathFor(config);
  const observations = [200, 210, 220, 240, 250];
  writeFileSync(ledgerPath, [...observations.map((fetch_elapsed_ms) => ({
    step: "wipetest.child", outcome: "fetch_settled", fetch_elapsed_ms, ts: INPUT.firedAt,
  })), { step: "daemon.sweep.settled", elapsed_ms: 10_000, ts: INPUT.firedAt }].map((row) => JSON.stringify(row)).join("\n") + "\n");

  const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = join(root, "bin");
  const fetchPid = join(root, "fetch.pid");
  mkdirSync(bin);
  // The fetch forks a transport-helper stand-in that inherits git's stdout and stderr, as git-remote-https does, and
  // then waits on it: killing the git process alone leaves the helper holding the pipes and the fetch never settles.
  writeFileSync(join(bin, "git"), [
    "#!/bin/sh",
    "for arg do",
    '  if [ "$arg" = fetch ]; then',
    '    "$RMD_WIPE_FIXTURE_NODE" -e \'setInterval(() => {}, 1_000)\' &',
    '    echo "$$ $!" > "$RMD_WIPE_FIXTURE_PID"',
    "    wait",
    "    exit 0",
    "  fi",
    "done",
    'exec "$RMD_WIPE_FIXTURE_GIT" "$@"',
  ].join("\n") + "\n", { mode: 0o755 });
  const fetchPids = (): number[] =>
    existsSync(fetchPid) ? readFileSync(fetchPid, "utf8").trim().split(/\s+/).map(Number).filter((pid) => pid > 0) : [];

  let subprocess: ChildProcess | undefined;
  const runner = wipeTestCadenceChildRunner({
    statePath,
    pollMs: 20,
    spawn: childWipeTestCadenceSpawn({
      entry: join(REPO_ROOT, "src", "wipe-test-cadence-child.ts"),
      cwd: REPO_ROOT,
      config,
      execArgv: ["--import", "tsx"],
      spawnChild: ((cmd: string, args: readonly string[], opts: SpawnOptions) => {
        subprocess = spawn(cmd, args, opts);
        return subprocess;
      }) as typeof spawn,
      env: {
        ...process.env, PATH: [bin, process.env.PATH].join(delimiter),
        RMD_WIPE_FIXTURE_GIT: realGit, RMD_WIPE_FIXTURE_PID: fetchPid, RMD_WIPE_FIXTURE_NODE: process.execPath,
        NODE_TEST_CONTEXT: undefined,
        GH_APP_ID: undefined, GH_APP_INSTALLATION_ID: undefined, GH_APP_PRIVATE_KEY_PATH: undefined,
      },
    }),
  });
  const started = runner.start({ fire: true, input: INPUT });
  assert.equal(started.kind, "started");
  assert.ok(subprocess);
  subprocess.ref();
  const exited = once(subprocess, "exit");
  try {
    const result = await Promise.race([
      started.settled,
      delay(90_000, undefined, { ref: false }).then(() => {
        assert.fail(`the child did not refuse the hung fetch: ${readFileSync(measurementCadenceChildLogPath(statePath), "utf8")}`);
      }),
    ]);
    assert.equal(result?.status, "refused");
    assert.equal(result.reason, "wipe-test sandbox fetch exceeded its 750 ms bound (observed_passes, 5 samples)");
    const [gitPid, helperPid] = fetchPids();
    assert.ok(gitPid && helperPid, "the stub recorded the git process and the helper it forked");
    assert.equal(await stops(gitPid), true, "the git process was stopped at the bound");
    assert.equal(await stops(helperPid), true, "the forked helper holding the pipes was stopped with it");
    assert.equal(readLedgerLines(ledgerPath).filter((row) => row.fetch_elapsed_ms).length, observations.length);
    assert.equal(readLedgerLines(ledgerPath).some((row) => row.step === "wipetest.pair"), false);
    assert.deepEqual(await exited, [0, null]);
  } finally {
    if (subprocess.exitCode === null && subprocess.signalCode === null) {
      subprocess.kill("SIGKILL");
      await exited;
    }
    for (const pid of fetchPids()) if (running(pid)) process.kill(pid, "SIGKILL");
  }
});

/** Whether `pid` still runs. A killed process its reaper has not collected yet is a zombie (state Z in /proc), which
 *  a signal probe still finds: it has stopped. Without /proc the probe is the answer. */
function running(pid: number): boolean {
  if (!measurementCadenceChildAlive(pid)) return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
    return state !== "Z" && state !== "X";
  } catch (error) {
    // ENOENT: no /proc entry (no procfs, or the process was just reaped): probe once more; anything else reads alive.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? measurementCadenceChildAlive(pid) : true;
  }
}

/** Waits briefly for a SIGKILLed `pid` to stop: delivery to a group is not synchronous with the kill call. */
async function stops(pid: number): Promise<boolean> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!running(pid)) return true;
    await delay(50);
  }
  return false;
}

test("W1-T15200 criterion 4: the child writes the same pair row and cadence marker for the same arms", async (t) => {
  const legacy = fixture(t);
  const child = fixture(t);
  sandbox(t, legacy.root);
  sandbox(t, child.root);
  const now = () => new Date(INPUT.firedAt);
  t.mock.timers.enable({ apis: ["Date"], now: now() });
  const { subject, factor, seq } = INPUT.decision;
  const armRunner = (): Parameters<typeof runWipeTestPair>[2]["runTaskFn"] => {
    let arm = 0;
    return async (taskId, options) => ({
      taskId, runId: `ARM-${++arm}`, costUsd: options.maskRecon ? 2 : 5, verdict: "merged", merged: true,
    });
  };

  // origin/main's in-process run: the rung recorded the fire, then the pair ran in the daemon with a sync sandbox git.
  recordWipeTestCadenceFire(legacy.root, now());
  assert.equal((await runWipeTestPair(subject, factor, {
    config: legacy.config, repoRoot: REPO_ROOT, owner: "test", selfRepo: "remudero", now, pairIndex: seq - 1,
    resolveMergedState: () => ({ merged: false }), runTaskFn: armRunner(), execFileSyncFn: execFileSync,
  })).status, "measured");

  const token = "wipe-test-fixture-token";
  const expiresAtMs = now().getTime() + 3_600_000;
  const run = (attempt: number) => {
    const runArm = armRunner();
    return runWipeTestCadenceChild({
      statePath: child.statePath, runId: "WIPE-CHILD", input: INPUT, attempt,
      env: {
        [MEASUREMENT_CADENCE_CHILD_CONFIG_ENV]: JSON.stringify(child.config),
        GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "2", GH_APP_PRIVATE_KEY_PATH: "/fixture.pem",
      },
      tokenRefresh: async ({ env, log }) => {
        assert.ok(env);
        env.GH_TOKEN = token;
        log?.(TOKEN_REFRESHED_STEP, {});
        return { ok: true, expiresAtMs };
      },
      hooks: {
        runTaskFn: (...args) => {
          assert.equal(heldTokenDeadlineMs(token), expiresAtMs, "the first mint completes before either arm");
          return runArm(...args);
        },
        resolveMergedState: () => ({ merged: false }),
        policy: { values: { wipeTestCadence: { minIntervalMinutes: 2 } } } as Policy,
      },
    });
  };
  assert.equal(await run(1), 0);
  assert.equal(heldTokenDeadlineMs(token), undefined, "the child stops refreshing after the pair");
  const ledger = (config: Config) => readLedgerLines(ledgerPathFor(config));
  const refreshed = ledger(child.config).find((row) => row.step === TOKEN_REFRESHED_STEP);
  assert.equal(refreshed?.run_id, "WIPE-CHILD");
  assert.equal(refreshed?.task_id, "DAEMON");
  assert.equal(refreshed?.lane, "wipe-test");
  const pair = (config: Config) => ledger(config).find((row) => row.step === "wipetest.pair");
  assert.ok(pair(legacy.config));
  assert.deepEqual(pair(child.config), pair(legacy.config));
  assert.equal(readFileSync(wipeTestCadenceMarkerPath(child.root), "utf8"), readFileSync(wipeTestCadenceMarkerPath(legacy.root), "utf8"));
  const fetch = ledger(child.config).find((row) => row.outcome === "fetch_settled");
  assert.equal(fetch?.run_id, "WIPE-CHILD");
  assert.equal(fetch?.bound_ms, 120_000);
  assert.equal(fetch?.bound_basis, "no_history_fallback");
  assert.equal(fetch?.bound_samples, 0);
  assert.ok(Number(fetch?.fetch_elapsed_ms) > 0);

  // A restarted child (attempt 2) re-runs the same fire and does not record it twice.
  assert.equal(await run(2), 0);
  assert.equal(readFileSync(wipeTestCadenceMarkerPath(child.root), "utf8"), readFileSync(wipeTestCadenceMarkerPath(legacy.root), "utf8"));
});
