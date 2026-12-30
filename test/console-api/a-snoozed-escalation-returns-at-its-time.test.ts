import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import type { BoardRow } from "#src/lib/board.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { escalationClasses, escalationDecisions, type SnoozedEscalation } from "#src/lib/now-decisions.js";
import { createNowView, type NowViewContext } from "#src/lib/now-view.js";
import { buildEscalationMarkHandledRoute } from "#src/lib/panel-actions.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const taskId = "W1-T1";
const issueUrl = "https://github.com/o/r/issues/1";
const escalation = { taskId, issueUrl, class: "BLOCKED" };
const requestAt = "2026-10-26T10:00:00.000Z";
const snoozedUntil = "2026-10-26T12:00:00.000Z";

function markHandled(t: TestContext) {
  const root = makeTempDir("snoozed-escalation");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const closed: string[] = [];
  const route = buildEscalationMarkHandledRoute({
    root, ledgerPath, clock: fixedClock(Date.parse(requestAt)),
    issues: { close: (url) => { closed.push(url); } },
  });
  return {
    closed,
    rows: () => [...readLedgerLines(ledgerPath)],
    async post(body: Record<string, unknown>) {
      const request = Readable.from([Buffer.from(JSON.stringify({ ...escalation, ...body }))]) as IncomingMessage;
      request.method = "POST";
      request.headers = { "content-type": "application/json" };
      let status = 0;
      const response = {
        writeHead: (code: number) => { status = code; },
        end: () => {},
      } as unknown as ServerResponse;
      await route.handler(request, response, { params: {} });
      return status;
    },
  };
}

test("W1-T10767: a snoozed escalation keeps its issue open", async (t) => {
  const route = markHandled(t);
  assert.equal(await route.post({ disposition: "snoozed_until", snoozedUntil }), 200);
  assert.deepEqual(route.closed, []);
  const rows = route.rows();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.step, "panel.escalation_marked_handled");
  assert.equal(rows[0]?.class, escalation.class);
  assert.equal(rows[0]?.disposition, "snoozed_until");
  assert.equal(rows[0]?.snoozed_until, snoozedUntil);
  assert.equal(rows[0]?.issue_url, issueUrl);

  assert.equal(await route.post({ disposition: "acted" }), 200);
  assert.deepEqual(route.closed, [issueUrl]);
  assert.equal(route.rows()[1]?.disposition, "acted");
});

test("W1-T10767: a snooze without a future UTC time is refused", async (t) => {
  const route = markHandled(t);
  for (const time of ["26 October 2026 12:00 UTC", "2026-10-26T13:00:00+01:00", "2026-10-26T09:00:00Z", "2026-11-31T12:00:00Z", requestAt]) {
    assert.equal(await route.post({ disposition: "snoozed_until", snoozedUntil: time }), 400, time);
    assert.deepEqual(route.closed, [], time);
    assert.deepEqual(route.rows(), [], time);
  }
});

test("W1-T10767: a snoozed escalation returns to the decisions at its time", () => {
  const opened = { step: "escalation.issue_opened", task_id: taskId, issue_url: issueUrl, class: escalation.class, ts: "2026-10-26T09:00:00.000Z" };
  const snooze = { step: "panel.escalation_marked_handled", task_id: taskId, issue_url: issueUrl, class: escalation.class, disposition: "snoozed_until", ts: requestAt, snoozed_until: snoozedUntil };
  const task: BoardRow = {
    taskId, title: "Blocked task", status: "blocked", merged: false, source: "none",
    needsHuman: true, escalationIssueUrl: issueUrl, escalationOpenedAt: opened.ts,
  };
  const project = (nowMs: number, birth?: typeof opened) => {
    const rows = birth ? [opened, snooze, birth] : [opened, snooze];
    const snoozed: SnoozedEscalation[] = [];
    const decisions = escalationDecisions("core", [task], escalationClasses(rows), true, { rows, nowMs, snoozed });
    return { decisions, snoozed };
  };
  const wake = Date.parse(snoozedUntil);
  assert.deepEqual(project(wake - 1), { decisions: [], snoozed: [{ taskId, issueUrl, snoozedUntil }] });
  const visible = (result: ReturnType<typeof project>) => {
    assert.deepEqual(result.decisions.map((d) => [d.kind, d.taskId, d.answer.fields.issueUrl]), [["escalation", taskId, issueUrl]]);
    assert.deepEqual(result.snoozed, []);
  };
  visible(project(wake));
  visible(project(wake + 1));
  const newerBirth = { ...opened, ts: "2026-10-26T11:00:00.000Z" };
  visible(project(wake - 1, newerBirth));
  visible(project(wake - 1, { ...newerBirth, step: "escalation.deduped" }));
});

test("W1-T10767: the materialized view refreshes at the snooze deadline without a ledger write", (t) => {
  const { dir: root, onClose } = readModelFixtureDir(t, "now-snoozed-escalation");
  const ledgerDir = join(root, "state");
  const ledgerPath = join(ledgerDir, "ledger.ndjson");
  let now = Date.parse(snoozedUntil) - 1;
  const clock: Clock = { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() };
  const db = openProjectorReadModel(join(root, "read-model"), "core", clock);
  onClose(() => db.close());
  const acquired = acquireLease(db, { clock });
  assert.ok(acquired.ok);
  const projector = createLedgerProjector({ ledgerDir, db, lease: acquired.lease, clock });
  const common = { task_id: taskId, run_id: "fixture", issue_url: issueUrl, class: escalation.class };
  appendLedger(ledgerPath, { ...common, step: "escalation.issue_opened", ts: "2026-10-26T09:00:00.000Z" });
  appendLedger(ledgerPath, { ...common, step: "panel.escalation_marked_handled", ts: requestAt, disposition: "snoozed_until", snoozed_until: snoozedUntil });
  projector.tick();
  const task = { id: taskId, title: "Blocked task", repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 } as const;
  const view = createNowView({
    instances: [{ name: "core", ledgerDir }], clock,
    readPlan: () => {
      const planTask = { ...task, depends_on: [] };
      return { tasks: [planTask], byId: new Map([[taskId, planTask]]) };
    },
    github: () => ({
      github: fakeGitHub({ issueByUrl: () => ({ state: "OPEN", title: "Blocked task" }) }),
      generation: "fixture", source: { asOf: null, state: "fresh" },
    }),
    hostProbe: { rateLimit: () => 4321, diskFree: () => 1 },
  });
  const context = (): NowViewContext => ({
    now, switches: { views: { now: "serve" } },
    instances: [{ state: { instance: "core", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: now, newestTs: null }, db }],
  });
  const [before] = view.materialize(context());
  assert.deepEqual(before?.data.board.groups.needsYou, [taskId]);
  assert.deepEqual(before?.data.decisions, []);
  assert.deepEqual(before?.data.snoozed, [{ taskId, issueUrl, snoozedUntil }]);

  const generation = db.meta("generation");
  now++;
  const [atWake] = view.materialize(context());
  assert.deepEqual(atWake?.data.decisions.map((d) => [d.kind, d.taskId]), [["escalation", taskId]]);
  assert.equal(atWake?.data.snoozed, undefined);
  assert.equal(db.meta("generation"), generation);

  const later = new Date(now + 60_000).toISOString();
  appendLedger(ledgerPath, { ...common, step: "panel.escalation_marked_handled", ts: clock.iso(), disposition: "snoozed_until", snoozed_until: later });
  projector.tick();
  assert.deepEqual(view.materialize(context())[0]?.data.snoozed, [{ taskId, issueUrl, snoozedUntil: later }]);

  now++;
  appendLedger(ledgerPath, { ...common, step: "escalation.deduped", ts: clock.iso() });
  projector.tick();
  const [recurrence] = view.materialize(context());
  assert.deepEqual(recurrence?.data.decisions.map((d) => [d.kind, d.taskId]), [["escalation", taskId]]);
  assert.equal(recurrence?.data.snoozed, undefined);
});
