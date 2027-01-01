/** W1-T17047: the last waiting build starts, and the next observation finds nothing waiting before any recovery scan has
 *  read that start. The hold it ended is still one record. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;

const MIN = 60_000;
const now = Date.now();
const iso = (at: number): string => new Date(at).toISOString();
const REPOSITORY = "test/remudero";
const PAGE_URL = "https://github.com/test/remudero/issues/7";
const RECOVERED = "dispatch.host_headroom.recovered";
const ESCALATED = "dispatch.host_headroom.escalated";
const CLEARED = "dispatch.host_headroom.cleared";
const HOLD = { reason: "daemon.memory_governor", freeLanes: 1, dispatchable: 1, evidence: {} };
const NONE_WAITING = { ...HOLD, dispatchable: 0 };
const NO_FREE_LANE = { ...HOLD, freeLanes: 0 };

const runStart = (at: number, runId: string, taskId = "W1-T3"): Row => ({ ts: iso(at), run_id: runId, task_id: taskId,
  step: "run.start", repo: "remudero", lane: "run-task", actor: "run_child" });
/** Ten recorded holds whose p90 is 9 minutes. */
const tenHolds = Array.from({ length: 10 }, (_, i): Row => {
  const at = now - (10 - i) * 60 * MIN;
  return { ts: iso(at), at_ms: at, run_id: `DAEMON-host-headroom-${at}`, task_id: "daemon", repository: REPOSITORY,
    step: RECOVERED, duration_ms: (i === 9 ? 40 : i + 1) * MIN, started_run_id: `past-${i}` };
});
/** A page an earlier daemon filed at `at` and left open. */
const openPage = (at: number): Row => ({ ts: iso(at), at_ms: at, run_id: `DAEMON-host-headroom-${at}`, task_id: "daemon",
  repository: REPOSITORY, step: ESCALATED, hold_started_at_ms: at - 10 * MIN, issue_url: PAGE_URL, delivered: true });

const readRows = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
const marks = (rows: readonly Row[], step: string): Row[] => rows.filter(row => row.step === step && Number(row.at_ms) >= now);
const recoveries = (rows: readonly Row[]): unknown[] =>
  marks(rows, RECOVERED).map(row => [Number(row.at_ms) - Number(row.duration_ms), row.duration_ms, row.started_run_id]);

/** The page alone on a ledger of its own. Nothing calls `recover`, as when no scan runs between two observations. */
function heldPage(t: TestContext, live: Row[] = tenHolds, closeIssue: () => Promise<void> = async () => {}) {
  const ledger = writeLedger(live, { scope: t });
  const closed: string[] = [];
  const page = createHostHeadroomPage({ repository: REPOSITORY, ledgerPath: ledger.path }, {
    issues: { listOpen: async () => [], create: async () => PAGE_URL,
      closeWithComment: async (_url, comment) => { closed.push(comment); await closeIssue(); } },
    readHost: () => ({}),
    readProcesses: async () => [],
  });
  return { ...ledger, page, closed, start: (at: number, runId: string) => ledger.append([runStart(at, runId)]),
    rows: () => readRows(ledger.path) };
}

/**
 * Two lanes. W1-T1 and W1-T2 start on tick 1, before the hold. W1-T2 ends on tick 2 and memory holds its lane while W1-T3
 * waits. From tick `freeAt` the lane takes W1-T3, and W1-T1 ends as W1-T3 starts: W1-T3's own memory holds the lane W1-T1
 * left, and that observation finds nothing waiting before a scan runs. With `withdrawAt`, W1-T3 is merged elsewhere on that
 * tick and never starts.
 */
async function drive(t: TestContext, opts: { freeAt?: number; withdrawAt?: number; stopAt: number; unread?: boolean }) {
  const { dir, path } = writeLedger(tenHolds, { scope: t });
  const { stopAt, freeAt = Infinity } = opts;
  const readSettlesAt = 8;
  let tick = 0;
  let reading = 0;
  let settleRead = (): void => {};
  const unread = new Promise<void>(resolve => { settleRead = resolve; });
  if (!opts.unread) settleRead();
  const opened: number[] = [];
  const closed: Array<{ url: string; at: number }> = [];
  const faults: string[] = [];
  const started: Array<{ id: string; at: number }> = [];
  /** The ticks of the daemon's own ledger reads, its recovery scans among them, once W1-T3 has started. */
  const readsSinceStart: number[] = [];
  const settles = new Map<string, () => void>();
  const merged = new Set<string>();
  const tasks = ["W1-T1", "W1-T2", "W1-T3"].map((id): Task => ({ id, title: `waiting build ${id}`, repo: "remudero", type: "implement",
    verify: "auto", status: "queued", risk: "low", attempts: 0, depends_on: [], files: [`src/${id}.ts`] }));
  const finish = (id: string): void => {
    const settle = settles.get(id);
    settles.delete(id);
    if (settle) { merged.add(id); settle(); }
  };
  const has = (id: string): boolean => started.some(run => run.id === id);
  await runDaemon({ tasks, byId: new Map(tasks.map(task => [task.id, task])) } as Plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now + tick * MIN),
    sleep: async () => {
      if (tick >= readSettlesAt) settleRead();
      while (reading > 0 && (!opts.unread || tick >= readSettlesAt)) await delay(1);
      tick++;
      if (opts.withdrawAt !== undefined && tick >= opts.withdrawAt) merged.add("W1-T3");
      if (tick >= 2) finish("W1-T2");
      if (tick >= stopAt - 1) for (const id of [...settles.keys()]) finish(id);
    },
    checkStop: () => tick >= stopAt ? "test complete" : undefined,
    checkFreshness: () => ({ stale: false }),
    refreshMerged: () => id => merged.has(id),
    refreshMergedAsync: async () => id => merged.has(id),
    log: (step, fields) => { if (step === "daemon.escalation.failed") faults.push(String(fields?.error)); },
    checkMemoryGovernor: () => (tick >= 2 && tick < freeAt) || has("W1-T3")
      ? { deferred: true, observedAvailableMib: 55, floorMib: 100, tier: "host-short" } : undefined,
    inboxResponder: { scope: { repository: REPOSITORY }, threadStorePath: join(dir, "threads.json"),
      ledgerPath: path, readItems: () => [], reframe: () => {} },
    hostHeadroomPage: {
      issues: { listOpen: async () => [], create: async () => { opened.push(tick); return PAGE_URL; },
        closeWithComment: async (url) => { closed.push({ url, at: tick }); } },
      readHost: () => ({}),
      readProcesses: async () => [],
      readHistory: async (...args) => {
        reading++;
        try { await unread; return await ledgerRowsFor(...args); } finally { reading--; }
      },
    },
    readLedgerLines: () => {
      if (has("W1-T3")) readsSinceStart.push(tick);
      return readFileSync(path, "utf8").split("\n").filter(Boolean);
    },
    runOne: (id) => {
      started.push({ id, at: tick });
      const { ts: _ts, actor: _actor, ...row } = runStart(now + tick * MIN, `run-${id}`, id);
      appendLedger(path, row as Parameters<typeof appendLedger>[1], { clock: fixedClock(now + tick * MIN), actor: () => "run_child" });
      if (id === "W1-T3") finish("W1-T1");
      return new Promise<RunResult>(resolve => {
        settles.set(id, () => resolve({ runId: `run-${id}`, taskId: id, verdict: "merged", merged: true, costUsd: 0 } as RunResult));
      });
    },
  }, { laneCount: 2, max: 4, pollIntervalMs: MIN });
  assert.deepEqual(faults, []);
  return { rows: readRows(path), opened, closed, started, readsSinceStart };
}

const CRITERION_1 = "W1-T17047 criterion 1: a hold whose last waiting build started just before nothing was left waiting is recorded once";
for (const unread of [false, true]) {
  test(`${CRITERION_1}${unread ? ", while the history is unread" : ""}`, async (t) => {
    const { rows, opened, started, readsSinceStart } = await drive(t, { freeAt: 5, stopAt: 12, unread });
    const start = started.find(run => run.id === "W1-T3")!.at;
    assert.ok(readsSinceStart.every(at => at > start), `positive control: no scan on the start's tick ${start}: ${readsSinceStart}`);
    assert.deepEqual(recoveries(rows), [[now + 2 * MIN, (start - 2) * MIN, "run-W1-T3"]]);
    assert.deepEqual(opened, []);
  });
}

test("W1-T17047 criterion 1: a start that rotated out of the live ledger, or that left no free lane, still ends its hold", async (t) => {
  for (const ended of [NONE_WAITING, NO_FREE_LANE]) {
    const { page, dir, rows } = heldPage(t);
    await page.observe(now, HOLD);
    writeLedger(readRows(join(dir, "ledger.ndjson")), { dir, rotations: [{ at: iso(now + 5 * MIN), rows: [runStart(now + 4 * MIN, "rotated")], gz: true }] });
    assert.deepEqual(await page.observe(now + 6 * MIN, ended), {});
    assert.deepEqual(recoveries(rows()), [[now, 4 * MIN, "rotated"]]);
    await page.observe(now + 7 * MIN, ended);
    assert.equal(recoveries(rows()).length, 1, "a second empty observation records nothing more");
  }
});

test("W1-T17047 criterion 2: the daemon closes a hold's own page on the start that left nothing waiting, and records no unpaged hold", async (t) => {
  const { rows, opened, closed, started } = await drive(t, { freeAt: 14, stopAt: 20 });
  const start = started.find(run => run.id === "W1-T3")!.at;
  assert.equal(opened.length, 1, "positive control: the hold outlasted its 9 minute bound");
  assert.ok(opened[0]! < start);
  assert.deepEqual(closed, [{ url: PAGE_URL, at: start }], "closed by that observation, not by a later scan");
  assert.deepEqual(marks(rows, CLEARED).map(row => [row.started_run_id, row.hold_started_at_ms]), [["run-W1-T3", now + 2 * MIN]]);
  assert.deepEqual(recoveries(rows), []);
});

test("W1-T17047 criterion 2: one start that ends an earlier daemon's page and this daemon's hold closes the page once and is no second record", async (t) => {
  const pageAt = now - 30 * MIN;
  for (const unread of [false, true]) {
    const { page, closed, start, rows } = heldPage(t, [...tenHolds, openPage(pageAt)]);
    if (!unread) await page.load(now);
    page.hold(now);
    start(now + 4 * MIN, "run-both");
    await (await page.observe(now + 5 * MIN, NONE_WAITING)).closing;
    if (unread) {
      assert.deepEqual([closed, recoveries(rows())], [[], []], "what the start ended is not known until the history is read");
      await (await page.load(now + 6 * MIN))!.closing;
    }
    assert.equal(closed.length, 1, `unread=${unread}`);
    assert.match(closed[0]!, /run-both/);
    assert.deepEqual(marks(rows(), CLEARED).map(row => [row.started_run_id, row.hold_started_at_ms]), [["run-both", pageAt - 10 * MIN]]);
    assert.deepEqual(recoveries(rows()), []);
  }
});

test("W1-T17047 criterion 2: a hold that began after the page's own start is recorded beside that page's close", async (t) => {
  for (const closeInFlight of [false, true]) {
    let release = (): void => {};
    const answered = new Promise<void>(resolve => { release = resolve; });
    const { page, closed, start, rows } = heldPage(t, [...tenHolds, openPage(now - 30 * MIN)], () => answered);
    await page.load(now);
    if (closeInFlight) page.hold(now);
    start(now + MIN, "run-page");
    const first = closeInFlight ? await page.observe(now + 2 * MIN, NONE_WAITING) : {};
    assert.equal(first.closing !== undefined, closeInFlight);
    page.hold(now + 3 * MIN);
    start(now + 7 * MIN, "run-hold");
    const { closing } = await page.observe(now + 8 * MIN, NONE_WAITING);
    assert.deepEqual(recoveries(rows()), [[now + 3 * MIN, 4 * MIN, "run-hold"]], "recorded while GitHub has not answered the close");
    release();
    await closing;
    assert.equal(closed.length, 1);
    assert.deepEqual(marks(rows(), CLEARED).map(row => row.started_run_id), ["run-page"]);
  }
});

test("W1-T17047 criterion 3: the daemon records nothing for a hold whose waiting task went away with no start since it began", async (t) => {
  const { rows, opened, started } = await drive(t, { withdrawAt: 5, stopAt: 16 });
  assert.deepEqual(started, [{ id: "W1-T1", at: 1 }, { id: "W1-T2", at: 1 }], "both builds started before the hold");
  assert.deepEqual(recoveries(rows), []);
  assert.deepEqual(opened, [], "the hold ended: memory held the lane past the 9 minute bound and no page was owed");
});

test("W1-T17047 criterion 3: a start from before the hold began, or none at all, ends no hold with a row", async (t) => {
  for (const before of [undefined, now - MIN, now]) {
    for (const ended of [NONE_WAITING, NO_FREE_LANE]) {
      const { page, start, rows } = heldPage(t);
      if (before !== undefined) start(before, "run-before");
      await page.observe(now, HOLD);
      assert.equal(page.armed(), true);
      assert.deepEqual(await page.observe(now + 5 * MIN, ended), {});
      assert.equal(page.armed(), false, "the hold is over");
      assert.deepEqual(recoveries(rows()), []);
      // A start after it ended belongs to no hold: the next one is measured from its own first observation.
      start(now + 6 * MIN, "run-between");
      await page.observe(now + 7 * MIN, HOLD);
      start(now + 9 * MIN, "run-next");
      await page.observe(now + 10 * MIN, NONE_WAITING);
      assert.deepEqual(recoveries(rows()), [[now + 7 * MIN, 2 * MIN, "run-next"]]);
    }
  }
});

test("W1-T17047 criterion 3: starts that cannot be read end the hold with no row and a reported error", async (t) => {
  const { page, dir, rows } = heldPage(t);
  await page.observe(now, HOLD);
  writeFileSync(join(dir, `ledger.${iso(now + 4 * MIN).replace(/[:.]/g, "-")}.ndjson.gz`), "not a gzip member");
  await assert.rejects(page.observe(now + 5 * MIN, NONE_WAITING), /1 ledger source\(s\) unread/);
  assert.equal(page.armed(), false);
  assert.deepEqual(recoveries(rows()), []);
});
