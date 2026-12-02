// W1-T15431: a retiring daemon's exit waited on its boot SRE lane page, a whole-ledger-union read, after the drain lock
// was released. On 11-30 the retired process lived 320 s, 1357 s and 435 s that way, though its successor's own boot
// runs the same page. An exit a successor follows that finds the page still reading now hands it off and returns; any
// other exit, and a page already writing, still waits, and a handed-off page never closes or opens an issue.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDaemonCleanup, isLaunchdDaemonJob, RESTART_EXIT_CODE, restartSuccessorProven, standbySyncedPath, SUCCESSOR_PROOF_STEP, sreLanePageHandoff,
  successorMarkingLog, successorProvenBy } from "#src/cli/commands/daemon.js";
import { standbyDir } from "#src/lib/daemon-standby.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import {
  escalateSreLaneUnresolved,
  escalateSreLaneUnresolvedCleared,
  SRE_LANE_UNRESOLVED_CLEARED_STEP,
  SRE_LANE_UNRESOLVED_ESCALATED_STEP,
} from "#src/lib/escalation-catalogue.js";

type Row = { step: string } & Record<string, unknown>;

const stateDir = mkdtempSync(join(tmpdir(), "rmd-15431-state-"));
test.after(() => rmSync(stateDir, { recursive: true, force: true }));
let standbySeq = 0;

/** How the exit's successor is (or is not) proven. */
type Proof = "synced-yield" | "unsynced-yield" | "launchd-restart" | "supervisor-restart" | "none";

/** An exit whose boot page is wired through the handoff as daemonCommand wires it; `settle` lets the page finish. */
function exitWithPage(beforeExit?: (page: ReturnType<typeof sreLanePageHandoff>) => void, proof: Proof = "synced-yield") {
  const rows: Row[] = [];
  const page = sreLanePageHandoff();
  const runId = `standby-${standbySeq++}`;
  const handoffLog = successorMarkingLog(page, () => {}, stateDir);
  if (proof === "synced-yield" || proof === "unsynced-yield") handoffLog(SUCCESSOR_PROOF_STEP, { standby_run_id: runId });
  if (proof === "synced-yield") markSynced(runId);
  if (restartSuccessorProven(RESTART_EXIT_CODE, proof === "launchd-restart")) page.successorFollows();
  let settle: () => void = () => {};
  const paged = new Promise<void>((resolve) => { settle = resolve; });
  beforeExit?.(page);
  let exited = false;
  const exit = closeDaemonCleanup(
    [{ resource: "drain_lock", close: () => {} }],
    (step, extra = {}) => { rows.push({ step, ...extra }); },
    { now: () => 0 },
    [{ resource: "sre_lane_page", settled: page.track(paged), handOff: page.handOff, handOffPollMs: 5 }],
  ).then(() => { exited = true; });
  return { rows, settle, exit, exited: () => exited, runId };
}

function markSynced(runId: string): void {
  // Match daemon-standby's production layout on a fresh state root.
  mkdirSync(standbyDir(stateDir), { recursive: true });
  writeFileSync(standbySyncedPath(stateDir, runId), "1\n");
}

const turns = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("W1-T15431 an exit hands a still-reading SRE lane page to its successor and returns", async () => {
  // A yield whose standby has synced its plan (its marker is written) proves a successor that pages the lane.
  const run = exitWithPage();
  await turns(5);
  assert.equal(run.exited(), true, "the exit returned while the page was still reading");
  const after = run.rows.filter((row) => row.step === "daemon.exit_after_release");
  assert.deepEqual(after, [{ step: "daemon.exit_after_release", sre_lane_page_handed_off: true, total_ms: 0 }]);
  // launchd's own daemon job exiting 75 (a heap-pressure or stale restart): its KeepAlive unit restarts every
  // unsuccessful exit with no budget, so that restart is a successor too.
  const restarted = exitWithPage(undefined, "launchd-restart");
  await turns(5);
  assert.equal(restarted.exited(), true, "a launchd restart exit returned while the page was still reading");
  assert.deepEqual(restarted.rows.filter((row) => row.step === "daemon.exit_after_release"),
    [{ step: "daemon.exit_after_release", sre_lane_page_handed_off: true, total_ms: 0 }]);
  // A yield whose standby syncs only after the exit began: the waiting exit re-reads the marker and then hands off.
  const late = exitWithPage(undefined, "unsynced-yield");
  await turns(5);
  assert.equal(late.exited(), false, "before the standby has synced, the exit waits");
  markSynced(late.runId);
  await late.exit;
  assert.deepEqual(late.rows.filter((row) => row.step === "daemon.exit_after_release"),
    [{ step: "daemon.exit_after_release", sre_lane_page_handed_off: true, total_ms: 0 }]);
  // Which process is launchd's own job: its label, and launchd (pid 1) as its parent at boot. A standby it spawned
  // inherits the label but not the parent.
  assert.equal(isLaunchdDaemonJob({ XPC_SERVICE_NAME: "com.remudero.daemon" }, 1), true);
  assert.equal(isLaunchdDaemonJob({ XPC_SERVICE_NAME: "com.remudero.daemon" }, 4242), false);
  assert.equal(isLaunchdDaemonJob({}, 1), false);
});

test("W1-T15431 an exit no successor follows still waits for a still-reading SRE lane page", async () => {
  // A plain stop, a yield whose standby never synced (a failed fetch exits it before it pages), and a restart exit
  // under the container supervisor (its retry budget is unreadable) all prove no successor: each waits for the page.
  for (const proof of ["none", "unsynced-yield", "supervisor-restart"] as const) {
    const run = exitWithPage(undefined, proof);
    await turns(5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(run.exited(), false, `${proof}: the exit keeps the page, since no successor is proven to run it`);
    run.settle();
    await run.exit;
    assert.deepEqual(run.rows.filter((row) => row.step === "daemon.exit_after_release"),
      [{ step: "daemon.exit_after_release", sre_lane_page_ms: 0, total_ms: 0 }], proof);
  }
  // The yield row alone marks nothing: only the standby's sync marker proves the successor.
  for (const step of ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place", "daemon.summary", "daemon.handoff_refused"]) {
    assert.equal(successorProvenBy(step), false, step);
  }
  const provers: Array<() => boolean> = [];
  const logged: string[] = [];
  const handoffLog = successorMarkingLog({ successorWhen: (proven) => { provers.push(proven); } }, (step) => { logged.push(step); }, stateDir);
  for (const step of ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place"]) handoffLog(step);
  assert.equal(provers.length, 0, "a restart step registers no successor proof");
  handoffLog(SUCCESSOR_PROOF_STEP, { standby_run_id: "standby-unsynced" });
  assert.equal(provers.length, 1);
  assert.equal(provers[0]!(), false, "a yield whose standby has not synced proves nothing");
  markSynced("standby-unsynced");
  assert.equal(provers[0]!(), true, "the standby's sync marker is the proof");
  assert.deepEqual(logged, ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place", SUCCESSOR_PROOF_STEP]);
  // A restart exit is proven only for launchd's own job, and only for the restart exit code.
  assert.equal(restartSuccessorProven(RESTART_EXIT_CODE, false), false);
  assert.equal(restartSuccessorProven(1, true), false);
});

test("W1-T15431 an exit still waits for an SRE lane page that is already writing", async () => {
  const run = exitWithPage((page) => { assert.equal(page.mayWrite(), true); });
  await turns(5);
  assert.equal(run.exited(), false, "a page in its write phase holds the exit until it settles");
  run.settle();
  await run.exit;
  const after = run.rows.filter((row) => row.step === "daemon.exit_after_release");
  assert.deepEqual(after, [{ step: "daemon.exit_after_release", sre_lane_page_ms: 0, total_ms: 0 }]);
});

test("W1-T15431 a page that settled before the exit is not reported as handed off", async () => {
  const page = sreLanePageHandoff();
  page.successorFollows();
  await page.track(Promise.resolve());
  assert.equal(page.handOff(), false);
  assert.equal(page.mayWrite(), true, "a settled page's gate stays open");
});

function fleet(t: test.TestContext) {
  const home = mkdtempSync(join(tmpdir(), "rmd-15431-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const ledgerPath = join(home, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const created: string[] = [];
  const closed: string[] = [];
  const issues: IssueGateway = {
    create(title) { created.push(title); return `https://github.com/craigoley/remudero/issues/${9300 + created.length}`; },
    ensureLabel: () => true,
    closeWithComment(url) { closed.push(url); },
  };
  const ctx = { owner: "craigoley", repo: "remudero", ledgerPath, runId: "DAEMON-15431", issues };
  const steps = () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
    .map((line) => (JSON.parse(line) as Row).step).filter((step) => step.startsWith("sre_lane."));
  return { ctx, created, closed, steps };
}

const info = { primary: "core", stateRoot: "/state/core", registry: "/reg.yaml", reason: "no instance" };

test("W1-T15431 a handed-off SRE lane page opens no issue and writes no row", async (t) => {
  const f = fleet(t);
  const page = sreLanePageHandoff();
  page.successorFollows();
  const paging = escalateSreLaneUnresolved(info, f.ctx, page.mayWrite);
  assert.equal(page.handOff(), true, "the exit finds the page still reading");
  await paging;
  assert.deepEqual(f.created, []);
  assert.deepEqual(f.steps(), []);
  await escalateSreLaneUnresolved(info, f.ctx, sreLanePageHandoff().mayWrite);
  assert.equal(f.created.length, 1, "the successor's page opens the issue");
  assert.deepEqual(f.steps(), [SRE_LANE_UNRESOLVED_ESCALATED_STEP]);
});

test("W1-T15431 a handed-off SRE lane clear closes no issue and writes no row", async (t) => {
  const f = fleet(t);
  await escalateSreLaneUnresolved(info, f.ctx);
  const page = sreLanePageHandoff();
  page.successorFollows();
  const clearing = escalateSreLaneUnresolvedCleared({ stateRoot: info.stateRoot, instance: "core" }, f.ctx, page.mayWrite);
  assert.equal(page.handOff(), true, "the exit finds the clear still reading");
  await clearing;
  assert.deepEqual(f.closed, []);
  assert.deepEqual(f.steps(), [SRE_LANE_UNRESOLVED_ESCALATED_STEP]);
  await escalateSreLaneUnresolvedCleared({ stateRoot: info.stateRoot, instance: "core" }, f.ctx, sreLanePageHandoff().mayWrite);
  assert.equal(f.closed.length, 1, "the successor's clear closes the issue");
  assert.deepEqual(f.steps(), [SRE_LANE_UNRESOLVED_ESCALATED_STEP, SRE_LANE_UNRESOLVED_CLEARED_STEP]);
});
