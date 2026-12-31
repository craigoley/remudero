import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { daemonHoldRelease } from "#src/cli/commands/daemon.js";
import { fixedClock } from "#src/lib/clock.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { releaseFinishedHolds, type HoldReleasePorts } from "#src/lib/hold-release.js";
import { startViewRetirementGate, VIEW_RETIREMENT_EVIDENCE_FILE, VIEW_RETIREMENTS, type ViewRetirementReport } from "#src/lib/view-retirement-gate.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const DAY = 86_400_000, NOW = Date.parse("2026-12-23T14:00:00Z");
const iso = (ms: number): string => fixedClock(ms).iso();
const TASK = "W1-T5062";
const { views, paths } = VIEW_RETIREMENTS.find(({ task }) => task === TASK)!;
const held = (id: string): string => `- id: ${id}
  title: "Remove the old routes"
  repo: remudero
  depends_on: []
  status: queued
  dispatch_hold: true
  dispatch_hold_until: ["gate:view-retirement"]
  attempts: 0
`;

/** The daemon's own ports over a state directory that serve's report writes, and a private catalog with these records. */
function world(t: TestContext, ...ids: string[]) {
  const root = ownedFixtureDir(t, "view-retirement-hold").dir;
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const ops = gitRepo({ seedCommit: false, kind: "view-retirement-ops" });
  mkdirSync(join(ops.dir, "plan", "tasks.d"), { recursive: true });
  for (const id of ids) writeFileSync(join(ops.dir, "plan", "tasks.d", `${id}-remove.yaml`), held(id));
  ops.git("add", "-A");
  ops.git("commit", "-q", "-m", "plan");
  ops.git("branch", "-M", "main");
  ops.git("remote", "add", "origin", ops.dir);
  ops.git("fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
  const rows: Array<Record<string, unknown>> = [], landed: TaskFileInput[] = [], reports: ViewRetirementReport[] = [];
  const ports = daemonHoldRelease({
    destination: () => ({ owner: "o", repo: "ops", checkoutDir: ops.dir }), openPullRequests: () => [], openPullRequestsReadAtMs: () => NOW,
    coreCheckout: ops.dir, stateRoot: root, owner: "o", repo: "remudero", ledgerPath: join(state, "ledger.ndjson"), runId: "r",
    log: (step, fields) => void rows.push({ step, ...fields }),
  });
  const pass = async (now: number, over: Partial<HoldReleasePorts> = {}): Promise<void> => {
    await releaseFinishedHolds({ ...ports, clock: fixedClock(now),
      land: async (_at, inputs) => { landed.push(...inputs); return { landed: inputs.map(({ relPath }) => relPath), waiting: [], refused: [], setAside: [], pushed: true }; },
      ...over }, new Map());
  };
  /** One report of a serve whose views were served for eight days; `oldRead` is the Console's last read of an old route. */
  const report = async (now: number, oldRead: string | null = null): Promise<void> => {
    const since = iso(NOW - 9 * DAY);
    writeFileSync(join(state, "route-reads.json"), JSON.stringify({ version: 1, since, routes: {} }));
    const gate = startViewRetirementGate({
      ledgerPath: join(state, "ledger.ndjson"), routeReadsDir: state, modeOf: () => "serve", clock: fixedClock(now), every: () => () => {},
      routeReads: { summary: () => ({ since, routes: [...views.map((view) => ({ path: `/v1/views/${view}`, console: { lastAt: iso(now - DAY) } })),
        { path: "/v1/action-results", console: { lastAt: oldRead } }] }) },
      readLedger: async () => [...views.map((view) => ({ ts: iso(NOW - 8 * DAY), step: "read_model.switch", target: view, mode: "serve" })),
        { ts: iso(now), step: "serve.route_reads", window_start: since, window_end: iso(now) }],
      write: (row) => void reports.push(row),
    });
    await gate.ready;
    gate.stop();
  };
  return { state, ports, rows, landed, reports, pass, report, close: () => { ops.cleanup(); } };
}

test("W1-T18998 criterion 1: a record that names the gate is released when serve's newest report of that task is met", async (t) => {
  const w = world(t, TASK);
  try {
    await w.report(NOW - 3_600_000, iso(NOW - DAY));
    assert.equal(w.reports.find((row) => row.retirement_task === TASK)?.answer, "not_met");
    await w.pass(NOW);
    assert.equal(w.landed.length, 0, "the Console still read an old route");
    await w.report(NOW - 60_000);
    assert.equal(w.reports.findLast((row) => row.retirement_task === TASK)?.answer, "met");
    await w.pass(NOW);
    assert.deepEqual(w.landed.map(({ relPath }) => relPath), [`plan/tasks.d/${TASK}-remove.yaml`]);
    assert.doesNotMatch(w.landed[0]!.content, /dispatch_hold/);
    assert.deepEqual(w.rows.map((row) => [row.outcome, row.conditions]), [
      ["waiting", { "gate:view-retirement": "waiting" }], ["released", { "gate:view-retirement": "met" }]]);
  } finally { w.close(); }
});

test("W1-T18998 criterion 2: the release reason gives the time of the report and what it measured", async (t) => {
  const w = world(t, TASK);
  try {
    const at = NOW - 60_000;
    await w.report(at);
    await w.pass(NOW);
    const reason = String(w.rows.at(-1)!.reason);
    assert.ok(w.landed[0]!.content.includes(`  hold_released: ${JSON.stringify(reason)}\n`));
    for (const part of ["Still to check by the builder, after the removal: serve's memory and loop lag", `gate:view-retirement reported ${iso(at)}`, `since ${iso(at - 7 * DAY)}`, ...views, ...paths]) assert.ok(reason.includes(part), part);
  } finally { w.close(); }
});

test("W1-T18998 criterion 3: only a fresh met report ends the hold", async (t) => {
  const w = world(t, TASK);
  const file = join(w.state, VIEW_RETIREMENT_EVIDENCE_FILE);
  const kept = (over: Record<string, unknown>): void => writeFileSync(file, JSON.stringify({ version: 1, starts: [], rows: [
    { ts: iso(NOW), step: "view.retirement_gate", retirement_task: TASK, answer: "met", asOf: iso(NOW - DAY), windowStart: iso(NOW - 8 * DAY), missing: [], ...over }] }));
  const reading = async (): Promise<unknown> => {
    w.rows.length = 0;
    await w.pass(NOW);
    return (w.rows[0]?.conditions as Record<string, unknown>)["gate:view-retirement"];
  };
  try {
    assert.equal(await reading(), "unreadable", "no file");
    writeFileSync(file, "{");
    assert.equal(await reading(), "unreadable", "a damaged file");
    kept({ retirement_task: "W1-T5061" });
    assert.equal(await reading(), "unreadable", "a report of another task");
    for (const over of [{ answer: "not_met" }, { answer: "unknown" }, { asOf: iso(NOW - 2 * DAY - 1) }, { asOf: iso(NOW + 1) }]) {
      kept(over);
      assert.equal(await reading(), "waiting", JSON.stringify(over));
    }
    assert.deepEqual(w.landed, []);
    kept({ asOf: iso(NOW - 2 * DAY) });
    assert.equal(await reading(), "met", "the control: a met report that is exactly two days old");
    assert.equal(w.landed.length, 1);
  } finally { w.close(); }
});

test("W1-T18998 criterion 4: the gate is malformed only on a task that serve's table does not hold", async (t) => {
  const w = world(t, "W1-T5060", TASK);
  try {
    await w.report(NOW - 60_000);
    await w.pass(NOW);
    assert.deepEqual(w.rows.map((row) => [row.hold_task, row.outcome, row.entry]).sort(), [
      ["W1-T5060", "malformed", "gate:view-retirement"], [TASK, "released", undefined]]);
    assert.deepEqual(w.landed.map(({ relPath }) => relPath), [`plan/tasks.d/${TASK}-remove.yaml`], "the uncovered task stays held");
  } finally { w.close(); }
});
