/** W1-T17045: the host-headroom page learns its bound from 30 days of ledger history. A booted daemon's loop waited for
 *  that read. These runs hold the read open while the daemon's own clock moves on. */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import { createHostHeadroomPage, type HostHeadroomPagePorts } from "#src/lib/escalation-catalogue.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerRowsFor, type LedgerRowsForResult } from "#src/lib/ledger-union.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
type ReadHistory = NonNullable<HostHeadroomPagePorts["readHistory"]>;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const now = Date.now();
const iso = (at: number): string => new Date(at).toISOString();
const REPOSITORY = "test/remudero";
const PAGE_URL = "https://github.com/test/remudero/issues/7";
const OWN = ["dispatch.host_headroom.recovered", "dispatch.host_headroom.escalated", "dispatch.host_headroom.cleared"];
const OLDER = ["run.start", "daemon.target", "daemon.iteration", "lane.idle_changed", "dispatch.lane_target",
  "dispatch.lane_target_held", "daemon.memory_governor", "daemon.queue_governor"];

// The rows as their writers leave them: the page's marker, a run child's start and the daemon's own log lines.
const written = (at: number, row: Row, actor = "daemon"): Row =>
  ({ ts: iso(at), host: "core", actor_pid: 41, ...row, gardener_origin: null, actor });
const recovered = (at: number, duration: number): Row => written(at, {
  run_id: `DAEMON-host-headroom-${at}`, task_id: "daemon", repository: REPOSITORY, step: OWN[0], at_ms: at,
  duration_ms: duration, started_run_id: `W1-T900-${at}` });
const escalated = (at: number, since: number): Row => written(at, {
  run_id: `DAEMON-host-headroom-${at}`, task_id: "daemon", repository: REPOSITORY, step: OWN[1], at_ms: at,
  reason: "daemon.memory_governor", hold_started_at_ms: since, duration_ms: at - since, free_lanes: 2, dispatchable: 3,
  bound_ms: 9 * MIN, bound_source: "p90", samples: 10, issue_url: PAGE_URL, delivered: true });
const runStart = (at: number, taskId: string): Row => written(at, {
  run_id: `${taskId}-${at}`, task_id: taskId, step: "run.start", repo: "remudero", type: "implement", risk: "low",
  provider: "claude", worker_role: "implementer", lane: "run-task" }, "run_child");
/** A hold an older daemon left only in its log: a measured refusal, an idle lane, then the offer whose run started. */
const olderHold = (since: number, duration: number): Row[] => {
  const run = { run_id: `DAEMON-${since}`, task_id: "DAEMON" };
  return [
    written(since - MIN, { ...run, step: "daemon.target", repo: "remudero", gateway: REPOSITORY, self_host: true, dry_run: false }),
    written(since, { ...run, step: "daemon.memory_governor", tick: 3, observed_available_mib: 55, memory_floor_mib: 100, poll_interval_ms: MIN }),
    written(since, { ...run, step: "lane.idle_changed", at_ms: since, checkpoint: true, cause: "memory", idle_slots: 2, capacity: 2, dispatchable: 4 }),
    written(since + duration - 5, { ...run, step: "daemon.iteration", task: "W1-T800", attempted: 1, max: null, expedited: false }),
    runStart(since + duration, "W1-T800"),
  ];
};
/** Ten recorded holds whose p90 is 9 minutes. */
const tenHolds = Array.from({ length: 10 }, (_, i) => recovered(now - (10 - i) * 60 * MIN, (i === 9 ? 40 : i + 1) * MIN));

/** Archives as the core host holds them: every one is full of the common steps, and few hold a row of the page's own. */
function archives(count: number, own: Partial<Record<number, Row[]>>) {
  return Array.from({ length: count }, (_, i) => {
    const at = now - 12 * DAY + i * 6 * 60 * MIN;
    return { at: iso(at), gz: true, rows: [...olderHold(at - 50 * MIN, 20 * MIN), ...(own[i] ?? [])] };
  });
}

const build = (id: string): Task => ({ id, title: `waiting build ${id}`, repo: "remudero", type: "implement", verify: "auto",
  status: "queued", risk: "low", attempts: 0, depends_on: [], files: [`src/${id}.ts`] });

/** Runs the daemon on a clock that moves one minute a sleep. `settlesAt` is the tick the history read settles on: 0 reads
 *  it within the tick that asked, undefined never settles. */
async function drive(t: TestContext, opts: {
  live?: Row[];
  rotations?: ReturnType<typeof archives>;
  settlesAt?: number;
  memoryHeld?: (tick: number) => boolean;
  costHeld?: (tick: number) => boolean;
  stopAt: number;
  finishAt?: Record<string, number>;
  /** Every task writes one file, so a second never starts beside the first. */
  oneAtATime?: boolean;
  read?: ReadHistory;
}) {
  const { dir, path } = writeLedger(opts.live ?? tenHolds, { scope: t, rotations: opts.rotations });
  let tick = 0;
  let reading = 0;
  let stalled = false;
  let open = (): void => {};
  const gate = new Promise<void>(resolve => { open = resolve; });
  if (opts.settlesAt === 0) open();
  const opened: Array<{ at: number; body: string }> = [];
  const closed: string[] = [];
  const faults: string[] = [];
  const started: Array<{ id: string; at: number; unread: boolean }> = [];
  const queries: Array<{ at: number; steps: readonly string[] }> = [];
  const signals: Array<AbortSignal | undefined> = [];
  const settles = new Map<string, () => void>();
  const merged = new Set<string>();
  const finishAt = opts.finishAt ?? { "W1-T1": 0 };
  const tasks = Object.keys(finishAt).map(id => ({ ...build(id), ...(opts.oneAtATime ? { files: ["src/shared.ts"] } : {}) }));
  const settleDue = (): void => {
    for (const [id, settle] of settles) if (tick >= finishAt[id]!) { settles.delete(id); merged.add(id); settle(); }
  };
  const run = runDaemon({ tasks, byId: new Map(tasks.map(task => [task.id, task])) } as Plan, {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now + tick * MIN),
    sleep: async () => {
      if (opts.settlesAt !== undefined && tick >= opts.settlesAt) open();
      while (reading > 0 && opts.settlesAt !== undefined && tick >= opts.settlesAt) await delay(1);
      tick++;
      settleDue();
    },
    checkStop: () => tick >= opts.stopAt ? "test complete" : undefined,
    checkFreshness: () => ({ stale: false }),
    refreshMerged: () => id => merged.has(id),
    refreshMergedAsync: async () => id => merged.has(id),
    log: (step, fields) => { if (step === "daemon.escalation.failed") faults.push(String(fields?.error)); },
    checkMemoryGovernor: () => opts.memoryHeld?.(tick)
      ? { deferred: true, observedAvailableMib: 55, floorMib: 100, tier: "host-short" } : undefined,
    checkCostGovernor: () => opts.costHeld?.(tick) ? { deferred: true, observedDayCostUsd: 9, ceilingUsd: 1 } : undefined,
    inboxResponder: { scope: { repository: REPOSITORY }, threadStorePath: join(dir, "threads.json"),
      ledgerPath: path, readItems: () => [], reframe: () => {} },
    hostHeadroomPage: {
      issues: {
        listOpen: async () => [],
        create: async (_title, body) => { opened.push({ at: tick, body }); return PAGE_URL; },
        closeWithComment: async (url) => { closed.push(url); },
      },
      readHost: () => ({ hostLoad1: 18.5, hostCpuCount: 8 }),
      readProcesses: async () => [],
      readHistory: async (...args) => {
        queries.push({ at: tick, steps: args[1].steps ?? [] });
        signals.push(args[2]?.signal);
        reading++;
        try {
          await gate;
          return await (opts.read ?? ledgerRowsFor)(...args);
        } finally { reading--; }
      },
    },
    readLedgerLines: () => readFileSync(path, "utf8").split("\n").filter(Boolean),
    runOne: (id) => {
      started.push({ id, at: tick, unread: reading > 0 });
      const { ts: _ts, host: _host, actor_pid: _pid, actor: _actor, gardener_origin: _origin, ...row } = runStart(now + tick * MIN, id);
      appendLedger(path, row as Parameters<typeof appendLedger>[1], { clock: fixedClock(now + tick * MIN), actor: () => "run_child" });
      return new Promise<RunResult>(resolve => {
        settles.set(id, () => resolve({ runId: String(row.run_id), taskId: id, verdict: "merged", merged: true, costUsd: 0 } as RunResult));
        settleDue();
      });
    },
  }, { laneCount: 2, max: tasks.length + 1, pollIntervalMs: MIN });
  // A daemon that waits for the read moves no clock, so nothing else would end this run: free it and say so.
  const unstick = setTimeout(() => { stalled = true; opts.settlesAt ??= 0; open(); }, 10_000);
  const summary = await run.finally(() => clearTimeout(unstick));
  const unreadAtExit = reading > 0;
  const rows = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  open();
  while (reading > 0) await delay(1);
  await delay(5);
  const late = readFileSync(path, "utf8").trim().split("\n").length - rows.length;
  return { summary, stalled, unreadAtExit, opened, closed, faults, started, queries, signals, rows, late };
}
const marks = (rows: readonly Row[], step: string): Row[] => rows.filter(row => row.step === step && Number(row.at_ms) >= now);

test("W1-T17045 criterion 1: with enough recorded holds the read asks for the page's own steps and opens only their archives", async (t) => {
  const pageAt = now - 3 * DAY;
  for (const openPage of [false, true]) {
    const { dir, path } = writeLedger([runStart(now - 40 * MIN, "W1-T901")], { scope: t, rotations: archives(40, {
      4: tenHolds.slice(0, 3).map((_, i) => recovered(now - 11 * DAY + i * MIN, (i + 1) * MIN)),
      20: [recovered(now - 7 * DAY, 4 * MIN), recovered(now - 7 * DAY + MIN, 5 * MIN)],
      ...(openPage ? { 36: [escalated(pageAt, pageAt - 10 * MIN)] } : {}),
    }) });
    const asked: Array<{ steps: readonly string[]; since?: string }> = [];
    const answers: LedgerRowsForResult[] = [];
    const closed: string[] = [];
    const page = createHostHeadroomPage({ repository: REPOSITORY, ledgerPath: path }, {
      issues: { listOpen: async () => [], create: async () => PAGE_URL, closeWithComment: async (url) => { closed.push(url); } },
      readHost: () => ({}), readProcesses: async () => [],
      readHistory: async (stateDir, query, options) => {
        asked.push({ steps: query.steps ?? [], since: query.since });
        const answer = await ledgerRowsFor(stateDir, query, options);
        answers.push(answer);
        return answer;
      },
    });
    await page.observe(now, { reason: "daemon.memory_governor", freeLanes: 2, dispatchable: 1, evidence: {} });

    assert.deepEqual(asked, [{ steps: OWN, since: iso(now - 30 * DAY) },
      ...(openPage ? [{ steps: ["run.start"], since: iso(pageAt) }] : [])]);
    const all = await ledgerRowsFor(dir, { steps: [...OWN, ...OLDER], since: iso(now - 30 * DAY) });
    assert.equal(all.archivesOpened.length, 40, "positive control: the older steps are in every archive");
    assert.equal(answers[0]!.archivesOpened.length, openPage ? 3 : 2);
    if (openPage) {
      const since = answers[1]!.archivesOpened.map(name => basename(name));
      assert.ok(since.length > 0 && since.length < 15, `only the archives since the page: ${since.length}`);
    }
    t.diagnostic(`archives opened, ${openPage ? "a page open" : "no page open"}: ${all.archivesOpened.length} for every step, ` +
      `${answers.map(answer => answer.archivesOpened.length).join(" + ")} now`);
    assert.deepEqual(closed, openPage ? [PAGE_URL] : [], "a build start in a later archive still closes the open page");
  }
});

test("W1-T17045 criterion 2: a runnable task starts in a free lane while the history read has not settled", async (t) => {
  const { stalled, started, queries } = await drive(t, { memoryHeld: tick => tick < 3, stopAt: 6 });
  assert.ok(queries.length > 0, "positive control: the hold asked for the history");
  assert.deepEqual(started.map(run => [run.id, run.unread]), [["W1-T1", true]]);
  assert.ok(started[0]!.at <= 4, `started on tick ${started[0]!.at}, the memory hold ended on tick 3`);
  assert.equal(stalled, false, "no tick waited for the read");
});

test("W1-T17045 criterion 2: a free lane beside a running build refills while the history read has not settled", async (t) => {
  const { stalled, started, queries } = await drive(t, {
    finishAt: { "W1-T1": 30, "W1-T2": 2, "W1-T3": 0 }, memoryHeld: tick => tick >= 2 && tick < 6, stopAt: 33,
  });
  assert.ok(queries.length > 0, "positive control: the hold asked for the history");
  const refill = started.find(run => run.id === "W1-T3");
  assert.ok(refill && refill.at >= 6 && refill.at <= 8 && refill.unread, JSON.stringify(started));
  assert.equal(stalled, false, "no dispatch tick waited for the read");
});

test("W1-T17045 criterion 3: a hold that began before the read settled pages at the bound and duration of one that began after", async (t) => {
  const held = { memoryHeld: (tick: number) => tick < 18, stopAt: 20 };
  const known = await drive(t, { ...held, settlesAt: 0 });
  const unread = await drive(t, { ...held, settlesAt: 6 });
  assert.equal(known.opened.length, 1);
  assert.equal(known.opened[0]!.at, 10, "positive control: past the 9 minute p90");
  assert.deepEqual(unread.opened, known.opened);
  const page = ({ rows }: typeof known): unknown[] => marks(rows, OWN[1]!).map(row =>
    [row.at_ms, row.hold_started_at_ms, row.duration_ms, row.bound_ms, row.bound_source, row.samples]);
  assert.deepEqual(page(known), [[now + 10 * MIN, now, 10 * MIN, 9 * MIN, "p90", 10]]);
  assert.deepEqual(page(unread), page(known));
  assert.deepEqual([unread.closed, marks(unread.rows, OWN[2]!).length], [[PAGE_URL], 1]);
  assert.equal(unread.queries.length, 1, "one read, however many ticks it spans");
  assert.equal(unread.stalled, false);
});

test("W1-T17045 criterion 3: a read that outlasts the bound pages on the first tick after it, from the hold's first time", async (t) => {
  const { opened, rows, stalled } = await drive(t, { memoryHeld: tick => tick < 18, stopAt: 20, settlesAt: 13 });
  assert.deepEqual(opened.map(page => page.at), [14]);
  assert.deepEqual(marks(rows, OWN[1]!).map(row => [row.hold_started_at_ms, row.duration_ms]), [[now, 14 * MIN]]);
  assert.equal(stalled, false);
});

test("W1-T17045 criterion 3: a hold interrupted before the read settled is not joined to the next one", async (t) => {
  const { opened, rows, stalled } = await drive(t, {
    memoryHeld: tick => tick < 3 || (tick >= 6 && tick < 20), costHeld: tick => tick >= 3 && tick < 6, stopAt: 22, settlesAt: 8,
  });
  assert.deepEqual(opened.map(page => page.at), [16]);
  assert.deepEqual(marks(rows, OWN[1]!).map(row => row.hold_started_at_ms), [now + 6 * MIN]);
  assert.equal(stalled, false);
});

test("W1-T17045 criterion 3: a hold a build start ended before the read settled is recorded once and counts toward the bound", async (t) => {
  const held = { finishAt: { "W1-T1": 8, "W1-T2": 0 }, oneAtATime: true,
    memoryHeld: (tick: number) => tick < 4 || (tick >= 6 && tick < 30), stopAt: 33 };
  const known = await drive(t, { ...held, settlesAt: 0 });
  const unread = await drive(t, { ...held, settlesAt: 12 });
  const account = ({ rows }: typeof known): unknown[] => [
    marks(rows, OWN[0]!).map(row => [row.at_ms, row.duration_ms]),
    marks(rows, OWN[1]!).map(row => [row.at_ms, row.hold_started_at_ms, row.samples]),
  ];
  const first = unread.started[0]!;
  assert.deepEqual([first.id, first.unread], ["W1-T1", true], "positive control: the start came before the read settled");
  assert.deepEqual(marks(unread.rows, OWN[0]!).map(row => row.duration_ms), [first.at * MIN]);
  assert.deepEqual(marks(unread.rows, OWN[1]!).map(row => row.samples), [11], "ten earlier holds and this process's own");
  assert.deepEqual(account(unread), account(known));
  assert.equal(unread.stalled, false);
});

test("W1-T17045 criterion 4: a daemon that stops exits before the history read settles, and the read ends with it", async (t) => {
  const pageAt = now - 2 * DAY;
  for (const [name, live, memoryHeld] of [
    ["a hold", tenHolds, (tick: number) => tick < 9],
    ["a page an earlier daemon left open", [...tenHolds, escalated(pageAt, pageAt - 10 * MIN)], () => false],
  ] as const) {
    const { summary, stalled, unreadAtExit, queries, signals, faults, opened, late } =
      await drive(t, { live: [...live], memoryHeld, stopAt: 3, finishAt: { "W1-T1": 2 } });
    assert.ok(queries.length > 0, `positive control: ${name} asked for the history`);
    assert.equal(stalled, false, `${name}: the exit waited for the read`);
    assert.deepEqual([summary.stopReason, unreadAtExit], ["stopped", true], name);
    assert.deepEqual(signals.map(signal => signal?.aborted), [true], name);
    assert.deepEqual([faults, opened, late], [[], [], 0], `${name}: a read that settles after the exit does nothing`);
  }
});

test("W1-T17045 criterion 4: a hold that ended before the exit is recorded although the read never settled", async (t) => {
  const { rows, stalled, started, unreadAtExit } = await drive(t, { memoryHeld: tick => tick < 3, stopAt: 6 });
  assert.equal(unreadAtExit, true);
  assert.deepEqual(marks(rows, OWN[0]!).map(row => row.duration_ms), [started[0]!.at * MIN]);
  assert.equal(stalled, false);
});

test("W1-T17045 criterion 5: with fewer recorded holds than the minimum the older steps still teach the bound", async (t) => {
  const four = [1, 2, 3, 4].map(minutes => recovered(now - DAY + minutes * 10 * MIN, minutes * MIN));
  const older = [3, 4, 5].flatMap(days => olderHold(now - days * DAY, 20 * MIN));
  for (const [live, bound] of [[[...older, ...four], ["p90", 7, 20 * MIN]], [four, ["fallback", 4, 60 * MIN]]] as const) {
    const { opened, rows } = await drive(t, { live: [...live], memoryHeld: tick => tick < 63, stopAt: 65, settlesAt: 0 });
    assert.equal(opened.length, 1);
    const [page] = marks(rows, OWN[1]!);
    assert.deepEqual([page!.bound_source, page!.samples, page!.bound_ms], bound);
    assert.equal(opened[0]!.at, Number(bound[2]) / MIN + 1);
  }
});

test("W1-T17045 criterion 5: a page an earlier daemon left open holds back a second one and closes on the next build start", async (t) => {
  const pageAt = now - 2 * DAY;
  const { opened, closed, rows } = await drive(t, {
    live: [runStart(pageAt - 5 * MIN, "W1-T902"), ...tenHolds.map((_, i) => recovered(pageAt - (20 - i) * 60 * MIN, (i + 1) * MIN)),
      escalated(pageAt, pageAt - 10 * MIN)],
    memoryHeld: tick => tick < 15, stopAt: 18, settlesAt: 0,
  });
  assert.deepEqual(opened, []);
  assert.deepEqual(closed, [PAGE_URL]);
  assert.deepEqual(marks(rows, OWN[2]!).map(row => [row.task_id, row.hold_started_at_ms, row.delivered]),
    [["W1-T1", pageAt - 10 * MIN, true]]);
  assert.deepEqual(marks(rows, OWN[0]!), [], "the page's close is the hold's one record");
});

test("W1-T17045 criterion 5: an incomplete read is refused and reported, and opens no page", async (t) => {
  const { dir, path } = writeLedger(tenHolds, { scope: t });
  writeFileSync(join(dir, `ledger.${iso(now - DAY).replace(/[:.]/g, "-")}.ndjson.gz`), "not a gzip member");
  const opened: string[] = [];
  const page = createHostHeadroomPage({ repository: REPOSITORY, ledgerPath: path }, {
    issues: { listOpen: async () => [], create: async (title) => { opened.push(title); return PAGE_URL; } },
    readHost: () => ({}), readProcesses: async () => [],
  });
  const hold = { reason: "daemon.memory_governor", freeLanes: 2, dispatchable: 1, evidence: {} };
  for (const at of [now, now + 30 * MIN]) {
    await assert.rejects(page.observe(at, hold), /host headroom history unreadable \(1 ledger sources\)/);
  }
  assert.deepEqual(opened, []);
});

test("W1-T17045: a start found while an earlier daemon's page was unread closes that page and records no second hold", async (t) => {
  const pageAt = now - 2 * DAY;
  const { opened, closed, rows, stalled } = await drive(t, {
    live: [...tenHolds, escalated(pageAt, pageAt - 10 * MIN)], memoryHeld: tick => tick < 4, stopAt: 12, settlesAt: 8,
  });
  assert.deepEqual([opened, closed], [[], [PAGE_URL]]);
  assert.deepEqual(marks(rows, OWN[2]!).map(row => row.task_id), ["W1-T1"]);
  assert.deepEqual(marks(rows, OWN[0]!), []);
  assert.equal(stalled, false);
});

test("W1-T17045: a page's earlier start does not end the hold that began after it", async (t) => {
  const pageAt = now - 2 * DAY;
  const { opened, closed, rows, stalled } = await drive(t, {
    live: [...tenHolds, escalated(pageAt, pageAt - 10 * MIN), runStart(pageAt + MIN, "W1-T903")],
    memoryHeld: tick => tick < 15, stopAt: 18, settlesAt: 6,
  });
  assert.equal(closed[0], PAGE_URL);
  assert.deepEqual(opened.map(page => page.at), [12], "the closed page's 11 minutes are the p90 of the 11 holds now known");
  assert.deepEqual(marks(rows, OWN[1]!).map(row => row.hold_started_at_ms), [now]);
  assert.equal(stalled, false);
});

test("W1-T17045: a failed read is reported once and retried after as long again as it took", async (t) => {
  const refused: LedgerRowsForResult = { rows: [], archivesOpened: [], archivesSkipped: 0, unindexed: [], manifestsBuilt: 0,
    unread: ["ledger.2026-12-01T00-00-00-000Z.ndjson.gz"], ok: false };
  const error = "Error: host headroom history unreadable (1 ledger sources)";
  const quick = await drive(t, { memoryHeld: tick => tick < 4, stopAt: 6, settlesAt: 0, read: async () => refused });
  assert.deepEqual(quick.queries.map(query => query.at), [0, 1, 2, 3], "a read that fails at once is retried on the next tick");
  assert.deepEqual(quick.faults, [error, error, error, error]);
  assert.equal(quick.started.length, 1);
  const slow = await drive(t, { memoryHeld: tick => tick < 12, stopAt: 14, settlesAt: 5, read: async () => refused });
  assert.deepEqual(slow.queries.map(query => query.at), [0, 10, 11], "the first read took five minutes to fail");
  assert.deepEqual(slow.faults, [error, error, error]);
  assert.deepEqual([slow.opened, slow.stalled], [[], false]);
});
