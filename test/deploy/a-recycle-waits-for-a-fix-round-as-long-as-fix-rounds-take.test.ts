import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import {
  deriveDrainWait, FIX_ROUND_MIN_SAMPLES, fixRoundClaimLane, readFixRoundDurationsMs, realDeployDeps, type DrainWaitLane,
} from "#src/lib/deployer.js";
import { readRecentFixRounds } from "#src/lib/progress-watchdog-drain-memo.js";
import { fixRoundClaimId } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The fixture is the one seen on the core host on 2026-12-23: one build of 7,809 s among 15, and a fix round in flight
// for 895 s. The builds put the wait at 6,914 s, over the 3,580 s its deploy step had left.

const BUILD_S = 7809;
const FIX_AGE_S = 895;
const BUILDS_MS = [...Array.from({ length: 14 }, (_, i) => (300 + i * 60) * 1000), BUILD_S * 1000];
/** 40 fix rounds of 100 s to 2,050 s. Of the 24 that ran 895 s or longer, the 95th percentile is the 23rd: 2,000 s. */
const FIX_ROUNDS_S = Array.from({ length: 40 }, (_, i) => 100 + i * 50);
const FIX_WAIT_S = 2000 - FIX_AGE_S;

type Row = Record<string, unknown>;

const fixLane = (ageS: number, claimedAtMs = 1_798_007_225_828): DrainWaitLane =>
  ({ runId: fixRoundClaimId("work-fix-dispatch-W1-T1-1-ab", 23366, claimedAtMs), taskId: "fix-branch--o--r--b", ageS });

/** The archived rounds below are claimed an hour apart from here on, so all of them fall in the window fix rounds are read from. */
const FIRST_CLAIM_MS = Date.now() - 3 * 24 * 3_600_000;

/** One finished fix round that held its branch for `heldS`, as src/cli/commands/fix.ts writes its row. */
function fixDone(heldS: number, i: number, extra: Row = {}): Row {
  const claimedAtMs = FIRST_CLAIM_MS + i * 3_600_000;
  return { ts: new Date(claimedAtMs + heldS * 1000).toISOString(), run_id: `fix-${i}`, step: "fix.done", worker_duration_ms: heldS * 900,
    branch_claim_run_id: fixRoundClaimId(`daemon-${i}`, 100 + i, claimedAtMs), ...extra };
}

const lines = (rows: readonly Row[]): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
const buildRows = (): Row[] => BUILDS_MS.map((ms, i) => ({ ts: "2026-12-23T00:00:00.000Z", run_id: `b-${i}`, step: "implement.done", worker_duration_ms: ms }));

function stateRoot(t: TestContext, fixRounds: readonly number[]): { root: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fix-round-wait-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(join(state, "inflight"), { recursive: true });
  mkdirSync(join(root, "deploy"));
  writeFileSync(join(root, "deploy", "recycle-container.sh"), "#!/usr/bin/env bash\n");
  writeFileSync(join(state, "ledger.ndjson"), lines(buildRows()));
  writeFileSync(join(state, `ledger.${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(lines(fixRounds.map((s, i) => fixDone(s, i)))));
  const claimedAtMs = Date.now() - FIX_AGE_S * 1000;
  const lane = fixLane(0, claimedAtMs);
  writeFileSync(join(state, "inflight", `${lane.taskId}.lock`),
    JSON.stringify({ pid: 1, run_id: lane.runId, host: "h", startedAt: new Date(claimedAtMs).toISOString() }));
  return { root, state };
}

/** One recycle through the shipped backend, 3,580 s before its deploy step ends. */
function recycle(root: string, readDrainRows: () => Row[]): { waits: string[]; derived: Row; error?: string } {
  const names = ["RMD_DEPLOY_STEP_ENDS_AT", "RMD_RECYCLE_WAIT_S"] as const;
  const before = names.map((name) => process.env[name]);
  delete process.env.RMD_RECYCLE_WAIT_S;
  process.env.RMD_DEPLOY_STEP_ENDS_AT = String(Math.floor(Date.now() / 1000) + 3580);
  const rows: Array<{ step: string; data: Row }> = [];
  const waits: string[] = [];
  const deps = realDeployDeps({
    installPath: root, stateRoot: root, daemonLabel: "com.remudero.daemon", serveLabel: "com.remudero.serve", servePort: 4317, uid: 501,
    ledgerPath: join(root, "state", "ledger.ndjson"), readDrainRows, sleep: () => {},
    log: (step, data) => rows.push({ step, data: data ?? {} }),
    execFile: (cmd, args, options) => {
      if (cmd === "launchctl") throw Object.assign(new Error("spawnSync launchctl ENOENT"), { code: "ENOENT" });
      if (cmd === "bash") waits.push(options?.env.RMD_RECYCLE_WAIT_S ?? "none");
      return "";
    },
  });
  let error: string | undefined;
  try {
    deps.restartBackends!().find((backend) => backend.name === "recycle-container")!.restart();
  } catch (thrown) {
    error = (thrown as Error).message;
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  }
  return { waits, derived: rows.find((row) => row.step === "deploy.recycle_wait_derived")!.data, ...(error === undefined ? {} : { error }) };
}

test("W1-T18169: a fix round in flight is waited for by the lengths of fix rounds", () => {
  const fixRounds = readFixRoundDurationsMs(FIX_ROUNDS_S.map((s, i) => fixDone(s, i)));
  assert.deepEqual(fixRounds, FIX_ROUNDS_S.map((s) => s * 1000), "a round's length runs from its claim to its fix.done row");
  const derived = deriveDrainWait(BUILDS_MS, [fixLane(FIX_AGE_S)], undefined, fixRounds);
  assert.equal(derived.waitS, FIX_WAIT_S);
  assert.equal(derived.lanes[0]!.measured_from, "fix_rounds");
  assert.equal(deriveDrainWait([], [fixLane(FIX_AGE_S)], undefined, fixRounds).waitS, FIX_WAIT_S, "no build is needed to predict a fix round");
  const older = deriveDrainWait(BUILDS_MS, [fixLane(2500)], undefined, fixRounds);
  assert.equal(older.lanes[0]!.basis, "beyond_history");
  assert.equal(older.waitS, 3000, "a fix round older than every measured one waits the script's fallback");
});

test("W1-T18169: only a round whose worker ran, with a readable claim, is measured", () => {
  assert.deepEqual(readFixRoundDurationsMs([
    fixDone(600, 0),
    fixDone(5, 1, { worker_duration_ms: undefined }),
    fixDone(5, 2, { branch_claim_run_id: undefined }),
    fixDone(5, 3, { branch_claim_run_id: "run-W1-T1-1" }),
    fixDone(5, 4, { ts: "torn" }),
    fixDone(5, 5, { step: "implement.done" }),
    fixDone(-5, 6),
  ]), [600_000]);
});

test("W1-T18169: a build beside a fix round is still waited for by the lengths of builds", () => {
  const build: DrainWaitLane = { runId: "run-W1-T2-1", taskId: "W1-T2", ageS: 1000 };
  assert.equal(fixRoundClaimLane(build), false);
  const fixRounds = FIX_ROUNDS_S.map((s) => s * 1000);
  const derived = deriveDrainWait(BUILDS_MS, [fixLane(FIX_AGE_S), build], undefined, fixRounds);
  assert.deepEqual(derived.lanes.map((lane) => [lane.remaining_s, lane.measured_from]), [[FIX_WAIT_S, "fix_rounds"], [BUILD_S - 1000, undefined]]);
  assert.equal(derived.waitS, BUILD_S - 1000);
  assert.equal(deriveDrainWait([], [fixLane(FIX_AGE_S), build], undefined, fixRounds).source, "no_history_fallback",
    "a build with no build history keeps the fallback for the whole wait");
  assert.deepEqual(deriveDrainWait(BUILDS_MS, [], undefined, fixRounds), deriveDrainWait(BUILDS_MS, []), "no lane in flight reads as a build");
});

test("W1-T18169: under 20 measured fix rounds the wait stays as it was", () => {
  assert.equal(FIX_ROUND_MIN_SAMPLES, 20);
  const lanes = [fixLane(FIX_AGE_S)];
  const rounds = FIX_ROUNDS_S.map((s) => s * 1000);
  assert.deepEqual(deriveDrainWait(BUILDS_MS, lanes, undefined, rounds.slice(-19)), deriveDrainWait(BUILDS_MS, lanes));
  assert.equal(deriveDrainWait(BUILDS_MS, lanes).waitS, BUILD_S - FIX_AGE_S);
  assert.equal(deriveDrainWait(BUILDS_MS, lanes, undefined, rounds.slice(-20)).lanes[0]!.measured_from, "fix_rounds");
});

test("W1-T18169: a tick with only a fix round in flight starts the recycle, from archived fix rounds", (t) => {
  const { root, state } = stateRoot(t, FIX_ROUNDS_S);
  const run = recycle(root, () => readRecentFixRounds(state, Date.now()));
  assert.equal(run.error, undefined);
  assert.equal(run.waits.length, 1);
  assert.ok(Math.abs(Number(run.waits[0]) - FIX_WAIT_S) <= 5, `the script waits ${run.waits[0]} s`);
  assert.equal(run.derived.fix_samples, FIX_ROUNDS_S.length);
  const few = stateRoot(t, FIX_ROUNDS_S.slice(0, 5));
  const held = recycle(few.root, () => readRecentFixRounds(few.state, Date.now()));
  assert.deepEqual(held.waits, [], "with too few rounds the long build still holds the recycle back, as before");
  assert.match(held.error ?? "", /does not fit the deploy step/);
  assert.equal(held.derived.fix_samples, 5);
});

test("W1-T18169: an unreadable archive keeps the prediction from builds and names why", (t) => {
  const { root } = stateRoot(t, FIX_ROUNDS_S);
  const run = recycle(root, () => { throw new Error("rotation unreadable"); });
  assert.deepEqual(run.waits, []);
  assert.match(run.error ?? "", /does not fit the deploy step/);
  assert.equal(run.derived.fix_samples, 0);
  assert.equal(run.derived.fix_read_error, "rotation unreadable");
});

// Run as a child so this suite does not import src/run-task.ts (the reach ratchet caps those importers).
test("W1-T18169: the progress watchdog predicts a fix round the same way", (t) => {
  const { state } = stateRoot(t, FIX_ROUNDS_S);
  const result = spawnSync(process.execPath, ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"),
    "progress-watchdog", "--json", "--state-root", state], { encoding: "utf8", timeout: 120_000, cwd: REPO_ROOT, env: { ...process.env, RMD_SELF_SYNC_DONE: "1" } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const verdict = JSON.parse(result.stdout.trim().split("\n").pop()!) as { drainWaitS: number; drainWaitSource: string };
  assert.equal(verdict.drainWaitSource, "observed");
  assert.ok(verdict.drainWaitS <= FIX_WAIT_S && verdict.drainWaitS >= FIX_WAIT_S - 120, `the watchdog waits ${verdict.drainWaitS} s`);
});
