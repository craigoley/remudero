// W1-T13946 — a container recycle's drain stops waiting on lane-less background runs: the retro yields to the
// recycle PAUSE as fix rounds do.
//
// MEASURED on the host ledger, 2026-12-05 to 2026-12-12: three recycles paused the fleet, waited the full 3000 s
// no-history drain on ONE lane-less worker, a run-task.ts retro (worker_kind retro), and were then refused. The PAUSE
// rows below are written by the recycle script's own body shape and read through fleet-control's own reader; the
// preflight is driven through its real command runner, killing a real owned process group.
//
// This suite never imports src/run-task.ts (a ratchet forbids new importers): its wiring is proven by grep proofs on it.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";

import { pauseDetail, pauseFilePath, requestPause } from "#src/lib/fleet-control.js";
import * as recycleYield from "#src/lib/recycle-yield.js";
import {
  runRetroPrepublishCommand,
  runRetroPrepublishPreflight,
  type RetroPrepublishCommandResult,
  type RetroPrepublishRunner,
  type RunRetroPrepublishPreflightOptions,
} from "#src/lib/retro-preflight.js";
import {
  defaultRetroBackoffPolicy,
  evaluateRetroBackoff,
  loadRetroAttemptRecord,
  nextRetroAttemptRecord,
  saveRetroAttemptRecord,
  type RetroAttemptRecord,
} from "#src/lib/retro.js";
import { withTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** The recycle script's PAUSE body (deploy/recycle-container.sh, `RECYCLE_PAUSE_BODY`), as the 2026-12-09 21:03:28Z
 *  recycle wrote it: the deploy tick's own call, host automation, phase waiting. */
function writeRecyclePause(root: string): void {
  mkdirSync(join(root, "state"), { recursive: true });
  const actor = { kind: "human", os_user: "azureuser", host: "remudero-fleet", agent_markers: [], tty: { stdin: false, stdout: false },
    parents: ["deploy-supervis", "bash", "systemd"], caller_class: "host automation" };
  writeFileSync(pauseFilePath(root), `${JSON.stringify({
    reason: "container recycle (deploy/recycle-container.sh)", requestedAt: "2026-12-09T21:03:28.000Z", pid: 1201323,
    host: "remudero-fleet", container: "9f2c4e1d7a3b5c6d8e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d", containerName: "remudero",
    writerStart: "Wed Dec  9 21:03:01 2026", caller: "deploy-supervisor", actor_evidence: actor, phase: "waiting",
  })}\n`);
}

/** An operator's hold, through the real `rmd pause --reason` writer. */
function writeOperatorPause(root: string): void {
  mkdirSync(join(root, "state"), { recursive: true });
  requestPause(root, "operator hold: investigating the 12-06 refusals");
}

interface ManualClock extends recycleYield.RecycleYieldClock {
  tick(): void;
  readonly armed: { ms: number; live: boolean }[];
}

function manualClock(): ManualClock {
  const armed: { ms: number; live: boolean; poll: () => void }[] = [];
  return {
    armed,
    every(ms, poll) {
      const entry = { ms, live: true, poll };
      armed.push(entry);
      return () => { entry.live = false; };
    },
    tick() {
      for (const entry of armed) if (entry.live) entry.poll();
    },
  };
}

test("W1-T13946 criterion 1: a container-recycle PAUSE aborts the signal on the next poll, with the PAUSE detail as its reason", async () => {
  await withTempDir("recycle-yield-signal", (root) => {
    const clock = manualClock();
    const signal = recycleYield.recycleYieldSignal(root, { clock });
    assert.deepEqual(clock.armed.map((entry) => entry.ms), [recycleYield.RECYCLE_YIELD_POLL_MS]);
    assert.equal(recycleYield.RECYCLE_YIELD_POLL_MS, 5_000, "the recycle script's own default poll (RMD_RECYCLE_POLL_S 5)");
    clock.tick();
    clock.tick();
    assert.equal(signal.aborted, false, "no PAUSE: polls never abort");

    writeRecyclePause(root);
    assert.equal(signal.aborted, false, "nothing aborts between polls");
    clock.tick();
    assert.equal(signal.aborted, true, "the first poll after the PAUSE aborts");
    const detail = pauseDetail(root);
    assert.equal(signal.reason, detail, "the reason is the PAUSE detail fleet-control reads");
    assert.match(String(signal.reason), /^PAUSE requested: container recycle \(deploy\/recycle-container\.sh\); actor: azureuser on remudero-fleet; host automation$/);
    assert.equal(clock.armed[0]!.live, false, "polling stops once aborted");
  });
});

test("W1-T13946 criterion 1: no PAUSE and an operator PAUSE never abort the signal", async () => {
  await withTempDir("recycle-yield-signal", (root) => {
    const clock = manualClock();
    const signal = recycleYield.recycleYieldSignal(root, { clock });
    for (let i = 0; i < 5; i++) clock.tick();
    assert.equal(signal.aborted, false);

    writeOperatorPause(root);
    assert.match(pauseDetail(root) ?? "", /^PAUSE requested: operator hold: investigating the 12-06 refusals/);
    for (let i = 0; i < 5; i++) clock.tick();
    assert.equal(signal.aborted, false, "an operator hold is not a pending restart");
    assert.equal(recycleYield.recycleYieldDetail(signal), undefined);
    assert.equal(clock.armed[0]!.live, true, "it keeps polling under another PAUSE");
  });
});

test("W1-T13946 criterion 1: the poll reads the injected reader and interval, an unreadable PAUSE waits a poll, and release stops it", async () => {
  const reads: string[] = [];
  let answer: () => string | undefined = () => { throw new Error("EIO reading state/PAUSE"); };
  const clock = manualClock();
  const signal = recycleYield.recycleYieldSignal("/fleet-root", { clock, pollMs: 250, readDetail: (root) => { reads.push(root); return answer(); } });
  assert.deepEqual(clock.armed.map((entry) => entry.ms), [250]);
  clock.tick();
  assert.equal(signal.aborted, false, "an unreadable PAUSE is no recycle yet");
  answer = () => "PAUSE requested: container recycle (deploy/recycle-container.sh)";
  clock.tick();
  assert.equal(signal.aborted, true, "the legacy sentinel (no actor) is a recycle PAUSE too");
  assert.deepEqual(reads, ["/fleet-root", "/fleet-root"]);

  const release = new AbortController();
  const released = recycleYield.recycleYieldSignal("/fleet-root", { clock, readDetail: () => undefined, release: release.signal });
  release.abort();
  assert.equal(clock.armed[1]!.live, false, "release cancels the poll");
  answer = () => "PAUSE requested: container recycle (deploy/recycle-container.sh)";
  assert.equal(recycleYield.recycleYieldDetail(released), undefined, "a released signal never yields");

  const already = new AbortController();
  already.abort();
  const never = recycleYield.recycleYieldSignal("/fleet-root", { clock, readDetail: () => "PAUSE requested: container recycle (deploy/recycle-container.sh)", release: already.signal });
  assert.equal(clock.armed.length, 2, "a signal released before it starts arms no poll");
  assert.equal(never.aborted, false);
});

test("W1-T13946 criterion 1: a boundary reads the PAUSE now, and the default interval poll aborts on its own", async () => {
  await withTempDir("recycle-yield-signal", async (root) => {
    // A boundary after long synchronous work: the interval has had no turn, the boundary's own read sees the PAUSE.
    const clock = manualClock();
    const signal = recycleYield.recycleYieldSignal(root, { clock });
    assert.equal(recycleYield.recycleYieldDetail(signal), undefined);
    writeRecyclePause(root);
    assert.equal(recycleYield.recycleYieldDetail(signal), pauseDetail(root));
    assert.equal(signal.aborted, true);
    assert.equal(recycleYield.recycleYieldDetail(undefined), undefined, "no signal (an operator's retro) never yields");

    // The production default: a real unref'd interval and fleet-control's pauseDetail.
    const live = recycleYield.recycleYieldSignal(root, { pollMs: 10 });
    const reason = await new Promise<unknown>((resolve) => live.addEventListener("abort", () => resolve(live.reason), { once: true }));
    assert.equal(reason, pauseDetail(root));
  });
});

test("W1-T13946 criterion 5: a yield writes one retro.recycle_yield row naming the PAUSE detail and the phase; no yield writes none", async () => {
  await withTempDir("recycle-yield-row", (root) => {
    const ledgerPath = join(root, "state", "ledger.ndjson");
    const clock = manualClock();
    const signal = recycleYield.recycleYieldSignal(root, { clock });
    const row = { run_id: "RETRO-1796846393296", task_id: "RETRO", step: "retro.recycle_yield", lane: "retro", phase: "synthesis" };
    assert.equal(recycleYield.recordRecycleYield(signal, ledgerPath, row), false);
    assert.equal(recycleYield.recordRecycleYield(undefined, ledgerPath, row), false);
    assert.equal(existsSync(ledgerPath), false, "nothing yielded, nothing written");

    writeRecyclePause(root);
    clock.tick();
    assert.equal(recycleYield.recordRecycleYield(signal, ledgerPath, row), true);
    assert.equal(recycleYield.recordRecycleYield(signal, ledgerPath, { ...row, phase: "prepublish-preflight" }), true,
      "a later boundary still sees the yield");
    const lines = readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 1, "one row per yield");
    const written = lines[0]!;
    assert.equal(written.step, "retro.recycle_yield");
    assert.equal(written.run_id, "RETRO-1796846393296");
    assert.equal(written.task_id, "RETRO");
    assert.equal(written.lane, "retro");
    assert.equal(written.phase, "synthesis");
    assert.equal(written.detail, pauseDetail(root));
    assert.equal(typeof written.ts, "string", "the ledger writer stamps it as it stamps retro.start");
    assert.equal(written.actor_pid, process.pid);
  });
});

// The automated trigger's attempt record, as recordRetroAttempt composes it (src/run-task.ts, which this suite may not
// import): load the prior record, build the next, stamp it with the prior and the writer's pid, save it atomically.
function recordAttempt(path: string, at: Date, markerTs: string, mergesSinceMarker: number, recorderPid: number): void {
  const prior = loadRetroAttemptRecord(path);
  saveRetroAttemptRecord(path, recycleYield.stampRetroAttempt(nextRetroAttemptRecord(prior, at, markerTs, mergesSinceMarker), prior, recorderPid));
}

test("W1-T13946 criterion 5: a yielded retro undoes its own attempt, so the backoff answers as if it never ran", async () => {
  await withTempDir("recycle-yield-attempt", (root) => {
    const path = join(root, "state", "last-retro-attempt.json");
    mkdirSync(join(root, "state"), { recursive: true });
    // RETRO-1796846393296's cycle (2026-12-09): marker 2026-11-24T07:34:36.964Z, an earlier failed attempt in the same
    // cycle, then the attempt the run child (pid 1324500, the retro's parent) recorded at 19:50:00Z before spawning it.
    const markerTs = "2026-11-24T07:34:36.964Z";
    const runChildPid = 1324500;
    recordAttempt(path, new Date("2026-12-09T13:41:12.000Z"), markerTs, 212, 1311977);
    const before = loadRetroAttemptRecord(path)!;
    const policy = defaultRetroBackoffPolicy();
    const probes = [new Date("2026-12-09T19:49:59.000Z"), new Date("2026-12-09T21:56:27.000Z"), new Date("2026-12-10T01:41:12.000Z"),
      new Date("2026-12-10T08:00:00.000Z")];
    const decide = (record: RetroAttemptRecord | undefined, merges: number) =>
      probes.map((now) => evaluateRetroBackoff(record, merges, markerTs, now, policy));

    recordAttempt(path, new Date("2026-12-09T19:50:00.000Z"), markerTs, 219, runChildPid);
    const struck = loadRetroAttemptRecord(path)!;
    assert.equal(struck.streak, before.streak + 1, "the attempt counted a strike in the same marker cycle");
    assert.notDeepEqual(decide(struck, 219), decide(before, 219), "the strike changes the backoff's answer (the control)");

    assert.equal(recycleYield.claimRetroAttempt(path, 4242), undefined, "an attempt another process recorded is never claimed");
    const claim = recycleYield.claimRetroAttempt(path, runChildPid);
    assert.deepEqual(claim, { path, retroAttemptAt: "2026-12-09T19:50:00.000Z", prior: before });
    assert.equal(recycleYield.undoRetroAttempt(claim!, saveRetroAttemptRecord), "restored");
    assert.deepEqual(loadRetroAttemptRecord(path), before, "the record is the one before the yielded attempt");
    assert.deepEqual(decide(loadRetroAttemptRecord(path), 219), decide(before, 219), "the backoff answers as before the attempt");
    assert.equal(decide(loadRetroAttemptRecord(path), 219)[2]!.eligible, true, "the next trigger after the swap runs the retro again");
    assert.equal(recycleYield.undoRetroAttempt(claim!, saveRetroAttemptRecord), "superseded", "a second undo changes nothing");
    assert.deepEqual(loadRetroAttemptRecord(path), before);
  });
});

test("W1-T13946 criterion 5: a yielded first attempt leaves no record, and a later attempt's record is never undone", async () => {
  await withTempDir("recycle-yield-attempt-first", (root) => {
    const path = join(root, "state", "last-retro-attempt.json");
    const markerTs = "2026-11-24T07:34:36.964Z";
    recordAttempt(path, new Date("2026-12-06T01:17:22.000Z"), markerTs, 188, 3155100);
    const claim = recycleYield.claimRetroAttempt(path, 3155100)!;
    assert.equal(claim.prior, null);
    assert.equal(recycleYield.undoRetroAttempt(claim, saveRetroAttemptRecord), "removed");
    assert.equal(existsSync(path), false);
    assert.deepEqual(evaluateRetroBackoff(loadRetroAttemptRecord(path), 188, markerTs, new Date("2026-12-06T04:46:03.000Z")), { eligible: true });

    recordAttempt(path, new Date("2026-12-06T01:17:22.000Z"), markerTs, 188, 3155100);
    const stale = recycleYield.claimRetroAttempt(path, 3155100)!;
    recordAttempt(path, new Date("2026-12-06T07:20:00.000Z"), markerTs, 190, 3170001);
    const later = readFileSync(path, "utf8");
    assert.equal(recycleYield.undoRetroAttempt(stale, saveRetroAttemptRecord), "superseded");
    assert.equal(readFileSync(path, "utf8"), later, "a concurrent later attempt is never undone");
    assert.equal(recycleYield.claimRetroAttempt(join(root, "state", "absent.json"), 3155100), undefined);
    writeFileSync(path, "{torn");
    assert.equal(recycleYield.claimRetroAttempt(path, 3155100), undefined, "a damaged record is no claim");
  });
});

// ── criterion 2: the prepublish preflight ────────────────────────────────────────────────────────────────────────────

const PASS = "# tests 1\n# pass 1\n# fail 0\n";
const FAIL = "not ok 1 - a plan test\n# tests 1\n# pass 0\n# fail 1\n";
const NOW = Date.parse("2026-12-09T22:27:02.000Z");

type Row = { step: string; extra: Record<string, unknown> };

/** The suite batch: a wrapper that starts a grandchild in its own (owned) group, records both pids, and streams TAP-ish
 *  output for `lifeMs` before passing, as a long plan-reading batch does. */
const BATCH = (pidFile: string, lifeMs: number) =>
  `const { spawn } = require("node:child_process"); const fs = require("node:fs");` +
  `const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });` +
  `fs.writeFileSync(${JSON.stringify(pidFile)}, process.pid + " " + gc.pid);` +
  `const t = setInterval(() => process.stdout.write("ok - suite\\n"), 20);` +
  `setTimeout(() => { clearInterval(t); process.stdout.write(${JSON.stringify(PASS)}); gc.kill(); process.exit(0); }, ${lifeMs});`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function until(cond: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function preflightOptions(slotDir: string, rows: Row[], run: RetroPrepublishRunner, signal?: AbortSignal,
  repair: () => Promise<void> = async () => { throw new Error("no repair in this fixture"); }): RunRetroPrepublishPreflightOptions {
  return {
    worktreePath: REPO_ROOT,
    provenance: { provider: "claude", model: "claude-opus", servedModel: null, effort: "high", sessionId: "s-retro" },
    remotePrExisted: false,
    repair,
    regenerateHarnessArtifacts: async () => {},
    log: (step, extra) => { rows.push({ step, extra }); },
    ...(signal ? { signal } : {}),
    deps: {
      run,
      now: () => NOW,
      changedFiles: async () => ({ unreadable: "fixture worktree is not a retro branch" }),
      testSlot: { dir: slotDir, slots: 1, load: () => ({ cores: 8, load1: 0 }), memoryHeadroom: () => undefined,
        binaryExists: (path) => path === "/usr/bin/nice", log: () => {}, pollMs: 5 },
    },
  };
}

/** Lists two suites, then runs the suite batch through the REAL command runner with the options the preflight gave. */
function realBatchRunner(pidFile: string, lifeMs: number): RetroPrepublishRunner {
  return (_command, args, options) => {
    if (args.includes("--list-plan-reading-suites")) {
      return { status: 0, signal: null, stdout: "test/plan-a.test.ts\ntest/plan-b.test.ts\n", stderr: "" };
    }
    return runRetroPrepublishCommand(process.execPath, ["-e", BATCH(pidFile, lifeMs)],
      { ...options, env: { ...options.env, NODE_V8_COVERAGE: "" } });
  };
}

test("W1-T13946 criterion 2: a recycle yield mid-batch ends the preflight's owned process group and resolves yielded, not failed", async () => {
  await withTempDir("retro-preflight-yield", async (dir) => {
    const root = join(dir, "fleet");
    writeRecyclePause(root);
    const detail = recycleYield.recyclePauseDetail(root);
    assert.ok(detail, "the fixture PAUSE is a recycle PAUSE as fleet-control reads it");
    const rows: Row[] = [];
    const pidFile = join(dir, "batch.pids");
    const controller = new AbortController();
    const pending = runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), rows, realBatchRunner(pidFile, 4_000), controller.signal));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes(" "), "the batch to start");
    const pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
    assert.ok(pids.every(alive), "the batch and its grandchild are running");
    controller.abort(detail);
    const result = await pending;

    assert.deepEqual(result, { ok: false, attempts: 1, suiteCount: 2, repaired: false, yielded: true, detail },
      "a yield is not a failure, and it names the PAUSE");
    await until(() => !pids.some(alive), "the owned group to end");
    assert.deepEqual(rows.map((row) => row.step), ["retro.preflight_started"],
      "no retro.preflight_failed, no stand-down and no repair: no strike is counted");
  });
});

test("W1-T13946 criterion 2: through recycleYieldSignal, a recycle PAUSE during the batch yields; a signal already yielded runs nothing", async () => {
  await withTempDir("retro-preflight-yield", async (dir) => {
    const root = join(dir, "fleet");
    const clock = manualClock();
    const signal = recycleYield.recycleYieldSignal(root, { clock });
    const rows: Row[] = [];
    const pidFile = join(dir, "batch.pids");
    const pending = runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), rows, realBatchRunner(pidFile, 30_000), signal));
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").includes(" "), "the batch to start");
    const pids = readFileSync(pidFile, "utf8").split(" ").map(Number);
    writeRecyclePause(root);
    clock.tick();
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.yielded, true);
    assert.equal(result.detail, pauseDetail(root));
    await until(() => !pids.some(alive), "the owned group to end");
    assert.equal(rows.some((row) => row.step === "retro.preflight_failed"), false);

    const again: Row[] = [];
    let spawned = 0;
    const counting: RetroPrepublishRunner = () => { spawned += 1; return { status: 0, signal: null, stdout: PASS, stderr: "" }; };
    const second = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), again, counting, signal));
    assert.deepEqual(second, { ok: false, attempts: 0, suiteCount: 0, repaired: false, yielded: true, detail: pauseDetail(root) });
    assert.equal(spawned, 0, "a retro that already yielded starts no batch");
    assert.deepEqual(again, []);
  });
});

test("W1-T13946 criterion 2: a yield during the repair, or after a failed attempt, is a yield and never a failure row", async () => {
  await withTempDir("retro-preflight-yield", async (dir) => {
    const detail = "PAUSE requested: container recycle (deploy/recycle-container.sh); actor: azureuser on remudero-fleet; host automation";
    const failing: RetroPrepublishRunner = (_command, args) => args.includes("--list-plan-reading-suites")
      ? { status: 0, signal: null, stdout: "test/plan-a.test.ts\n", stderr: "" }
      : { status: 1, signal: null, stdout: FAIL, stderr: "" };

    // The repair's worker spawn is what the signal aborts: it throws, and the preflight reports the yield.
    const duringRepair = new AbortController();
    const rows: Row[] = [];
    const repaired = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), rows, failing, duringRepair.signal,
      async () => { duringRepair.abort(detail); throw new Error("worker aborted"); }));
    assert.deepEqual(repaired, { ok: false, attempts: 1, suiteCount: 1, repaired: false, yielded: true, detail });
    assert.deepEqual(rows.map((row) => row.step), ["retro.preflight_started", "retro.preflight_failed"],
      "attempt 1's own failure stays recorded; the interrupted repair writes no repair_spawn_failed row");

    // A repair that finished before the PAUSE was read stops at the next boundary, before attempt 2.
    const afterRepair = new AbortController();
    const rows1: Row[] = [];
    const finished = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), rows1, failing, afterRepair.signal,
      async () => { afterRepair.abort(detail); }));
    assert.deepEqual(finished, { ok: false, attempts: 1, suiteCount: 1, repaired: true, yielded: true, detail });
    assert.deepEqual(rows1.map((row) => row.step), ["retro.preflight_started", "retro.preflight_failed"]);

    // A PAUSE landing while attempt 2 runs ends it as a yield.
    const duringSecond = new AbortController();
    let suiteRuns = 0;
    const secondRuns: RetroPrepublishRunner = (_command, args) => {
      if (args.includes("--list-plan-reading-suites")) return { status: 0, signal: null, stdout: "test/plan-a.test.ts\n", stderr: "" };
      if (++suiteRuns === 2) duringSecond.abort(detail);
      return { status: 1, signal: "SIGTERM", stdout: FAIL, stderr: "" };
    };
    const rows2: Row[] = [];
    const second = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), rows2, secondRuns, duringSecond.signal, async () => {}));
    assert.deepEqual(second, { ok: false, attempts: 2, suiteCount: 1, repaired: true, yielded: true, detail });
    assert.deepEqual(rows2.map((row) => row.step), ["retro.preflight_started", "retro.preflight_failed", "retro.preflight_started"]);
  });
});

test("W1-T13946 criterion 2: with a signal that never aborts, the preflight's outcome and rows are the same as without one", async () => {
  await withTempDir("retro-preflight-yield", async (dir) => {
    const root = join(dir, "fleet");
    writeOperatorPause(root);
    const scripted = (answers: RetroPrepublishCommandResult[], clock?: ManualClock): RetroPrepublishRunner => {
      let i = 0;
      return (_command, args) => {
        clock?.tick();
        if (args.includes("--list-plan-reading-suites")) return { status: 0, signal: null, stdout: "test/plan-a.test.ts\ntest/plan-b.test.ts\n", stderr: "" };
        return answers[Math.min(i++, answers.length - 1)]!;
      };
    };
    const cases: { name: string; answers: RetroPrepublishCommandResult[] }[] = [
      { name: "passes", answers: [{ status: 0, signal: null, stdout: PASS, stderr: "" }] },
      { name: "fails, repairs, passes", answers: [{ status: 1, signal: null, stdout: FAIL, stderr: "" }, { status: 0, signal: null, stdout: PASS, stderr: "" }] },
      { name: "fails twice", answers: [{ status: 1, signal: null, stdout: FAIL, stderr: "" }] },
      { name: "hits its own bound", answers: [{ status: null, signal: "SIGTERM", stdout: "", stderr: "",
        error: Object.assign(new Error("retro preflight produced no output for 900000ms"), { code: "ETIMEDOUT" }) }] },
    ];
    for (const { name, answers } of cases) {
      const bareRows: Row[] = [];
      const bare = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), bareRows, scripted(answers), undefined, async () => {}));
      const clock = manualClock();
      const signal = recycleYield.recycleYieldSignal(root, { clock });
      const signalledRows: Row[] = [];
      const signalled = await runRetroPrepublishPreflight(preflightOptions(join(dir, "slots"), signalledRows, scripted(answers, clock), signal, async () => {}));
      assert.equal(signal.aborted, false, `${name}: an operator hold never yields`);
      assert.deepEqual(signalled, bare, `${name}: same outcome`);
      assert.equal("yielded" in signalled, false, `${name}: no yield field on an unyielded outcome`);
      // The host-wide slot's wait is real wall time on each run, so it is the one field the two runs cannot share.
      const comparable = (rows: Row[]) => rows.map((row) => ({ ...row, extra: { ...row.extra, test_slot_waited_ms: "wall-clock" } }));
      assert.deepEqual(comparable(signalledRows), comparable(bareRows), `${name}: same rows`);
    }
  });
});

test("W1-T13946 criterion 2: the command runner ends a group for a signal aborted before or during the run, and ignores none", async () => {
  await withTempDir("retro-preflight-yield", async (dir) => {
    const options = { cwd: REPO_ROOT, encoding: "utf8" as const, maxBuffer: 1024 * 1024, timeout: 60_000,
      env: { ...process.env, NODE_V8_COVERAGE: "" } };
    const before = new AbortController();
    before.abort("PAUSE requested: container recycle (deploy/recycle-container.sh)");
    const pidFile = join(dir, "before.pids");
    const early = await runRetroPrepublishCommand(process.execPath, ["-e", BATCH(pidFile, 30_000)], { ...options, signal: before.signal });
    assert.equal((early.error as NodeJS.ErrnoException | undefined)?.code, "ERECYCLEYIELD");
    assert.match(early.error?.message ?? "", /yielded to a container recycle: PAUSE requested: container recycle/);

    // No grandchild here: a reaped-late zombie in the owned group is macOS's EPERM case, which this sub-case is not about.
    const plain = await runRetroPrepublishCommand(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(PASS)})`], options);
    assert.equal(plain.status, 0);
    assert.equal(plain.error, undefined, "no signal, no yield");
  });
});

// ── criterion 3: the invariant. Only the retro reads the yield; the drain still waits on every lane-less worker ──────

/** Every `.ts` file under `dir`, with its text: the population the invariant is asserted over. */
function sourceTree(dir: string): { path: string; text: string }[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceTree(path);
    return entry.name.endsWith(".ts") ? [{ path: relative(REPO_ROOT, path), text: readFileSync(path, "utf8") }] : [];
  });
}

/** The top-level function each line of `text` sits in: the nearest column-0 function declaration above it. */
function enclosingFunctions(text: string): string[] {
  let current = "(module)";
  return text.split("\n").map((line) => {
    const declared = /^(?:export )?(?:async )?function\s+([A-Za-z0-9_$]+)/.exec(line);
    if (declared) current = declared[1]!;
    return current;
  });
}

test("W1-T13946 criterion 3: invariant lane-holding-work-waited — only the retro, a build's pre-open gate and a trial's pair read recycleYieldSignal, and the drain still waits on every lane-less worker", () => {
  // The whole src/ population, one predicate: every call of the lane-less yield sits in retroCommand, or in the build body,
  // which reads it only while its pre-open gate runs (W1-T17788), or in a trial's pair, whose sealed copies are lane-less
  // workers too (W1-T18712), or in a comparison review, which publishes nothing (W1-T19296). A second read there, or one in a fix round, a published review,
  // the sweep or the daemon, is a red here.
  const tree = sourceTree(join(REPO_ROOT, "src"));
  assert.ok(tree.length > 100, `the walk saw the source tree (${tree.length} files)`);
  const calls: string[] = [];
  for (const { path, text } of tree) {
    const owners = enclosingFunctions(text);
    text.split("\n").forEach((line, i) => {
      if (!line.includes("recycleYieldSignal(") || /^\s*(?:import|export function recycleYieldSignal\()/.test(line)) return;
      calls.push(`${path}:${owners[i]}`);
    });
  }
  assert.deepEqual(calls.sort(), ["src/cli/commands/review.ts:comparisonRestartSignal", "src/cli/commands/run-task-verb.ts:runTaskBody", "src/lib/model-trial-builds.ts:runTrialBuildPair", "src/run-task.ts:retroCommand"],
    "the automated retro, a build's pre-open gate and a trial's pair are the only readers");

  // The recycle script is not taught about it: the drain still lists and names the retro as a lane-less worker it
  // waits on, so the drain ends because the retro EXITS, never because the drain skips it.
  const script = readFileSync(join(REPO_ROOT, "deploy", "recycle-container.sh"), "utf8");
  assert.match(script, /node \.\*run-task\[\.\]ts\[\[:space:\]\]\+retro/, "the retro is still listed as a lane-less worker");
  assert.match(script, /\*run-task\.ts\*retro\*\) printf 'retro'/, "and still named as one");
  assert.equal(/recycleYieldSignal|retro\.recycle_yield/.test(script), false);
});
