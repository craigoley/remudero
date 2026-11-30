// W1-T15431: a retiring daemon's exit waited on its boot SRE lane page, a whole-ledger-union read, after the drain lock
// was released. On 11-30 the retired process lived 320 s, 1357 s and 435 s that way, though its successor's own boot
// runs the same page. An exit a successor follows that finds the page still reading now hands it off and returns; any
// other exit, and a page already writing, still waits, and a handed-off page never closes or opens an issue.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { closeDaemonCleanup, SUCCESSOR_PROOF_STEP, sreLanePageHandoff, successorMarkingLog, successorProvenBy } from "#src/cli/commands/daemon.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import {
  escalateSreLaneUnresolved,
  escalateSreLaneUnresolvedCleared,
  SRE_LANE_UNRESOLVED_CLEARED_STEP,
  SRE_LANE_UNRESOLVED_ESCALATED_STEP,
} from "#src/lib/escalation-catalogue.js";

type Row = { step: string } & Record<string, unknown>;

/** An exit whose boot page is wired through the handoff; `settle` lets the page finish. */
function exitWithPage(beforeExit?: (page: ReturnType<typeof sreLanePageHandoff>) => void, successor = true) {
  const rows: Row[] = [];
  const page = sreLanePageHandoff();
  // The handoff logger daemonCommand wires marks the successor.
  const handoffLog = successorMarkingLog(page, () => {});
  handoffLog(successor ? SUCCESSOR_PROOF_STEP : "daemon.freshness_exit");
  let settle: () => void = () => {};
  const paged = new Promise<void>((resolve) => { settle = resolve; });
  beforeExit?.(page);
  let exited = false;
  const exit = closeDaemonCleanup(
    [{ resource: "drain_lock", close: () => {} }],
    (step, extra = {}) => { rows.push({ step, ...extra }); },
    { now: () => 0 },
    [{ resource: "sre_lane_page", settled: page.track(paged), handOff: page.handOff }],
  ).then(() => { exited = true; });
  return { rows, settle, exit, exited: () => exited };
}

const turns = async (n: number) => { for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve)); };

test("W1-T15431 an exit hands a still-reading SRE lane page to its successor and returns", async () => {
  const run = exitWithPage();
  await turns(5);
  assert.equal(run.exited(), true, "the exit returned while the page was still reading");
  const after = run.rows.filter((row) => row.step === "daemon.exit_after_release");
  assert.deepEqual(after, [{ step: "daemon.exit_after_release", sre_lane_page_handed_off: true, total_ms: 0 }]);
});

test("W1-T15431 an exit no successor follows still waits for a still-reading SRE lane page", async () => {
  const run = exitWithPage(undefined, false);
  await turns(5);
  assert.equal(run.exited(), false, "a plain stop keeps the page: no successor's boot would run it");
  run.settle();
  await run.exit;
  const after = run.rows.filter((row) => row.step === "daemon.exit_after_release");
  assert.deepEqual(after, [{ step: "daemon.exit_after_release", sre_lane_page_ms: 0, total_ms: 0 }]);
  // A heap-pressure or stale restart exits 75: under launchd no flag marks it, and under the container supervisor the
  // flag stays set after its retry cap and docker's restart budget are spent. Neither proves a successor starts.
  for (const step of ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place", "daemon.summary", "daemon.handoff_refused"]) {
    assert.equal(successorProvenBy(step), false, step);
  }
  assert.equal(successorProvenBy(SUCCESSOR_PROOF_STEP), true);
  // The handoff logger daemonCommand wires marks a successor only on that proof, and logs every step it is given.
  const logged: string[] = [];
  let marked = 0;
  const handoffLog = successorMarkingLog({ successorFollows: () => { marked++; } }, (step) => { logged.push(step); });
  for (const step of ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place"]) handoffLog(step);
  assert.equal(marked, 0, "a restart step marks no successor");
  handoffLog(SUCCESSOR_PROOF_STEP);
  assert.equal(marked, 1, "a yield to a ready standby marks the successor");
  assert.deepEqual(logged, ["daemon.freshness_exit", "daemon.heap_pressure_exit", "daemon.restart_in_place", SUCCESSOR_PROOF_STEP]);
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
