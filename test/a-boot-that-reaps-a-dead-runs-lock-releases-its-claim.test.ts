/**
 * W1-T8176: the boot claim sweep sees which runs this boot proved dead, and an unexplained restart gets an exit row.
 *
 * MEASURED 2026-10-11 14:30Z: a daemon restarted on the same host in the same PID namespace. Its claim sweep left the
 * claims of three dead runs to the operator one second before its own lock sweep reaped those runs' locks, so their
 * tasks were refused `blocked_inflight`. The daemon it replaced had written no `daemon.summary`, and nothing said so.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
  bootSweepDispatchClaims, bootSweepDispatchClaimsAsync, decideDispatchClaimRelease, dispatchClaimRef,
  type BootSweepInputs, type DispatchClaimReserver,
} from "#src/lib/dispatch-claim.js";
import { sweepInflightLocksWithReceipts } from "#src/lib/benchmark-run.js";
import { inflightLockPath } from "#src/lib/inflight-lock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  anchorMessage, DEAD_PID, fakeReserver, gitRemote, LOCAL, MINT_ISO, orphanRunRows, OTHER_HOST, RUN_ID, sweepRows, TASK,
} from "#test/helpers/restart-orphan.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

type Row = Record<string, unknown>;
type Lock = { pid: number; host: string; run_id: string; startedAt: string };

/** The namespace started before the claim was minted, so the dead-claimant arm can prove nothing: the 14:30Z shape. */
const SAME_NAMESPACE = {
  hostname: () => LOCAL,
  namespaceBootMs: () => Date.parse("1999-01-01T00:00:00.000Z"),
  pidPresent: (pid: number) => pid !== DEAD_PID,
};
const deadLock = (over: Partial<Lock> = {}): Lock => ({ pid: DEAD_PID, host: LOCAL, run_id: RUN_ID, startedAt: MINT_ISO, ...over });
const ANCHOR = { pid: DEAD_PID, host: LOCAL, mintedAtMs: Date.parse(MINT_ISO), mintedAtIso: MINT_ISO };

function instanceRoot(t: TestContext, seed: Row[], locks: Record<string, Lock | string> = {}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reaped-holder-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  const inflightDir = join(stateDir, "inflight");
  mkdirSync(inflightDir, { recursive: true });
  const ledger = join(stateDir, "ledger.ndjson");
  writeFileSync(ledger, seed.map((row) => `${JSON.stringify(row)}\n`).join(""));
  for (const [taskId, lock] of Object.entries(locks)) {
    writeFileSync(inflightLockPath(inflightDir, taskId), typeof lock === "string" ? lock : JSON.stringify(lock));
  }
  const boot: BootSweepInputs = {
    hostProbe: SAME_NAMESPACE, lockHeldSinceMs: Date.now(), lockHeldSinceIso: new Date().toISOString(), stateDir,
    log: (step, fields) => appendLedger(ledger, { run_id: "DAEMON-2", task_id: "DAEMON", step, ...fields }),
  };
  return { root, stateDir, inflightDir, boot,
    rows: (): Row[] => readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row) };
}

test("W1-T8176: a claim whose lock this boot reaped is released", async (t) => {
  const origin = gitRemote(t);
  const node = instanceRoot(t, orphanRunRows(), { [TASK]: deadLock() });
  const order: string[] = [];
  const reserver: DispatchClaimReserver = {
    ...origin.reserver,
    list: () => { order.push("claims listed"); return origin.reserver.list!(); },
  };
  assert.equal(origin.reserver.attempt(TASK, origin.head), "taken", "before the boot the dead run's claim refuses the next dispatch");
  await bootSweepDispatchClaimsAsync(reserver, {
    ...node.boot,
    sweepLocks: (dir, ledger) => { order.push("locks reaped"); return sweepInflightLocksWithReceipts(dir, ledger); },
  });
  assert.deepEqual(order, ["locks reaped", "claims listed"], "one boot, one proof: the reap comes first");
  const [row] = sweepRows(node.rows());
  assert.deepEqual([row?.arm, row?.release, row?.dropped], ["reaped-holder", true, true]);
  // Loud by construction: the ref, the anchor, the reaped lock's pid and host, and the boot that reaped it.
  for (const named of [dispatchClaimRef(TASK), `${DEAD_PID}@${LOCAL}, minted ${MINT_ISO}`, RUN_ID, `pid ${DEAD_PID} on ${LOCAL}`, `boot of pid ${process.pid}`]) {
    assert.ok(String(row?.reason).includes(named), `the reason names ${named}: ${String(row?.reason)}`);
  }
  assert.equal(origin.claimTip(), "", "the claim is gone from the remote");
  assert.equal(origin.reserver.attempt(TASK, origin.head), "created", "the next dispatch takes the task");
  const reap = node.rows().find((r) => r.step === "daemon.inflight_sweep");
  assert.deepEqual([reap?.surface, reap?.reaped, reap?.reaped_ids], ["boot-sweep", 1, [TASK]]);

  // The sync twin judges the same way, and with no mint row the anchor's own pid ties the claim to the reaped lock.
  const bare = instanceRoot(t, [], { [TASK]: deadLock() });
  const claims = fakeReserver({ [TASK]: anchorMessage(DEAD_PID, LOCAL, MINT_ISO) });
  assert.deepEqual(bootSweepDispatchClaims(claims, bare.boot).map((c) => [c.arm, c.dropped]), [["reaped-holder", true]]);
});

test("W1-T8176: a claim with no reaped lock stays an operator call", async (t) => {
  assert.equal(decideDispatchClaimRelease({ heldByThisRun: false, evidenceObserved: false, taskId: TASK, anchorIdentity: ANCHOR }).arm, "operator");
  // The reaped sibling is released in the same boot, so the others are kept for want of a reap, not for want of a sweep.
  const node = instanceRoot(t, [], {
    "W1-T1": deadLock({ run_id: "W1-T1-1" }),
    "W1-T3": deadLock({ pid: process.pid, run_id: "W1-T3-1", startedAt: new Date().toISOString() }),
    "W1-T4": "not a lock",
  });
  const reserver = fakeReserver({
    "W1-T1": anchorMessage(DEAD_PID, LOCAL, MINT_ISO),
    "W1-T2": anchorMessage(DEAD_PID, LOCAL, MINT_ISO),
    "W1-T3": anchorMessage(process.pid, LOCAL, MINT_ISO),
    "W1-T4": anchorMessage(DEAD_PID, LOCAL, MINT_ISO),
  });
  const swept = await bootSweepDispatchClaimsAsync(reserver, node.boot);
  assert.deepEqual(swept.map((c) => [c.taskId, c.arm, c.release]), [
    ["W1-T1", "reaped-holder", true], ["W1-T2", "operator", false], ["W1-T3", "operator", false], ["W1-T4", "operator", false],
  ]);
  assert.deepEqual(reserver.dropped, ["W1-T1"]);
  assert.equal(existsSync(inflightLockPath(node.inflightDir, "W1-T3")), true, "a live run keeps its lock");

  // A reap that fails proves nothing: it is ledgered, and the claims are still judged.
  const failed = instanceRoot(t, [], { [TASK]: deadLock() });
  const kept = await bootSweepDispatchClaimsAsync(fakeReserver({ [TASK]: anchorMessage(DEAD_PID, LOCAL, MINT_ISO) }), {
    ...failed.boot, sweepLocks: () => { throw new Error("inflight directory unreadable"); },
  });
  assert.deepEqual(kept.map((c) => c.arm), ["operator"]);
  assert.match(String(failed.rows().find((r) => r.step === "daemon.inflight_sweep")?.error), /inflight directory unreadable/);
});

test("W1-T8176: a reaped lock for a different run releases nothing", async (t) => {
  const judge = (lock: Lock, claimRunId?: string, anchorHost = LOCAL) => decideDispatchClaimRelease({
    heldByThisRun: false, evidenceObserved: false, taskId: TASK, anchorIdentity: { ...ANCHOR, host: anchorHost },
    reaped: { localHost: LOCAL, lock, reapedBy: "this boot", ...(claimRunId ? { claimRunId } : {}) },
  }).arm;
  assert.equal(judge(deadLock(), RUN_ID), "reaped-holder", "the control: the same run on this host");
  assert.equal(judge(deadLock(), `${TASK}-946684800001`), "operator", "the claim's mint row names another run");
  assert.equal(judge(deadLock({ pid: DEAD_PID - 1 })), "operator", "no run is named and the pids differ");
  assert.equal(judge(deadLock(), undefined, OTHER_HOST), "operator", "another host minted the claim");
  assert.equal(judge(deadLock({ host: OTHER_HOST }), RUN_ID), "operator", "the lock's holder was not on this host");

  // Through the boot: the ledger's mint row says RUN_ID took the claim, and the lock this boot reaps is another run's.
  const node = instanceRoot(t, orphanRunRows(), { [TASK]: deadLock({ run_id: `${TASK}-946684700000` }) });
  const reserver = fakeReserver({ [TASK]: anchorMessage(DEAD_PID, LOCAL, MINT_ISO) });
  const swept = await bootSweepDispatchClaimsAsync(reserver, node.boot);
  assert.equal(existsSync(inflightLockPath(node.inflightDir, TASK)), false, "the lock was reaped");
  assert.deepEqual(swept.map((c) => [c.arm, c.release]), [["operator", false]]);
  assert.deepEqual(reserver.dropped, []);
});

/** `rmd daemon` over `root`, with the loop and the boot record replaced and everything this task changed left real. */
async function bootDaemon(t: TestContext, root: string, claims: Record<string, string> = {}): Promise<void> {
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  t.after(() => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) if (!before[signal].includes(listener)) process.removeListener(signal, listener);
    }
  });
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const code = await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT,
    bootClaimReserver: fakeReserver(claims), hostProbe: SAME_NAMESPACE,
    startGithubAppRefresh: () => ({ armed: false }),
    applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async (log) => {
      log("daemon.boot", {});
      return { env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version };
    },
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    runDaemon: async (_plan, deps) => {
      await deps.claimSweepSettled;
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  await flush();
  assert.equal(code, 0);
}

test("W1-T8176: an unexplained restart gets an exit row", async (t) => {
  const prior = { run_id: "DAEMON-1", task_id: "DAEMON", host: LOCAL, actor_pid: DEAD_PID };
  const generation: Row[] = [
    { ...prior, ts: "2000-01-01T00:00:00.000Z", step: "daemon.boot" },
    { ...prior, ts: "2000-01-01T00:20:00.000Z", step: "daemon.tick" },
    { ...prior, ts: "2000-01-01T00:25:00.000Z", run_id: "W1-T1-1", step: "run.start", actor_pid: 7 },
  ];
  const drainLock = JSON.stringify({ pid: DEAD_PID, host: LOCAL, startedAt: "2000-01-01T00:00:00.000Z" });
  const exitRows = (rows: Row[]) => rows.filter((r) => r.step === "daemon.prior_exit_unrecorded");

  // The daemon's own boot, end to end: it releases the dead run's claim and explains the restart before its boot row.
  const node = instanceRoot(t, [{ ...prior, run_id: "DAEMON-0", ts: "1999-12-31T00:00:00.000Z", step: "daemon.boot" }, ...generation],
    { [TASK]: deadLock() });
  writeFileSync(join(node.stateDir, "drain.lock"), drainLock);
  await bootDaemon(t, node.root, { [TASK]: anchorMessage(DEAD_PID, LOCAL, MINT_ISO) });
  const rows = node.rows();
  assert.deepEqual(sweepRows(rows).map((r) => [r.arm, r.dropped]), [["reaped-holder", true]], "daemonCommand reaps before it judges claims");
  const [exit, ...more] = exitRows(rows);
  assert.deepEqual(more, [], "one row for the newest generation only");
  assert.deepEqual(
    [exit?.prior_run_id, exit?.prior_pid, exit?.prior_boot_ts, exit?.last_row_ts, exit?.drain_lock_reclaimed, exit?.drain_lock_holder_pid],
    ["DAEMON-1", DEAD_PID, "2000-01-01T00:00:00.000Z", "2000-01-01T00:20:00.000Z", true, DEAD_PID],
  );
  assert.ok(rows.indexOf(exit!) < rows.findLastIndex((r) => r.step === "daemon.boot"), "it precedes this boot's own row");

  // A generation with a summary is explained, and one that ran on another host is not this host's to explain.
  for (const [why, seed] of [
    ["summary", [...generation, { ...prior, ts: "2000-01-01T00:30:00.000Z", step: "daemon.summary" }]],
    ["host", generation.map((row) => ({ ...row, host: OTHER_HOST }))],
    ["first boot", []],
  ] as Array<[string, Row[]]>) {
    const quiet = instanceRoot(t, seed);
    await bootDaemon(t, quiet.root);
    assert.deepEqual(exitRows(quiet.rows()), [], why);
  }

  // A holder that released its lock left nothing to reclaim, and the row says so.
  const released = instanceRoot(t, generation);
  await bootDaemon(t, released.root);
  assert.deepEqual(exitRows(released.rows()).map((r) => r.drain_lock_reclaimed), [false]);
});
