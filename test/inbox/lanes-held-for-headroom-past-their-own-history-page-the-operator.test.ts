import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runDaemon } from "#src/lib/daemon.js";
import { createHostHeadroomPage, readHeadroomCpuConsumers, type HostHeadroomPagePorts } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MIN = 60_000;
const now = Date.now();
const task: Task = { id: "W1-T1", title: "waiting build", repo: "remudero", type: "implement",
  verify: "auto", status: "queued", risk: "low", attempts: 0, depends_on: [], files: ["src/one.ts"] };

/** A tick no longer waits for the history read, and a tick's minute takes no real time here. So the minute itself waits
 *  for a read in flight, as a real minute outlasts one. A read that outlasts ticks is W1-T17045's suite. */
function readWithinOneTick(read: NonNullable<HostHeadroomPagePorts["readHistory"]> = ledgerRowsFor) {
  let inFlight = 0;
  const readHistory: typeof read = async (...args) => {
    inFlight++;
    try { return await read(...args); } finally { inFlight--; }
  };
  return { readHistory, inFlight: () => inFlight > 0 };
}

async function exercise(opts: {
  heldFor: number;
  waiting?: boolean;
  history?: boolean;
  refuseSpawn?: boolean;
  laneTarget?: boolean;
  processReadFails?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "rmd-host-headroom-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const opened: Array<{ body: string; labels: string[]; at: number }> = [];
  const closed: Array<{ comment: string; starts: number }> = [];
  const attempted: number[] = [];
  const faults: string[] = [];
  let processReads = 0;
  let tick = 0;
  const history = readWithinOneTick();
  const rows: Record<string, unknown>[] = [];
  const iso = (at: number) => new Date(at).toISOString();
  for (let i = 0; opts.history !== false && i < 10; i++) {
    const at = now - (10 - i) * 60 * MIN;
    rows.push({ step: "dispatch.host_headroom.recovered", ts: iso(at), at_ms: at,
      repository: "test/remudero", duration_ms: (i === 9 ? 40 : i + 1) * MIN });
  }
  rows.push({ step: "dispatch.host_headroom.recovered", ts: iso(now - 31 * 24 * 60 * MIN),
    at_ms: now - 31 * 24 * 60 * MIN, duration_ms: 1000 * MIN, repository: "test/remudero" });
  rows.push({ step: "dispatch.host_headroom.recovered", ts: iso(now - MIN), at_ms: now - MIN,
    duration_ms: 1000 * MIN, repository: "test/other" });
  await writeFile(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const issues: IssueGateway = {
    listOpen: () => [],
    create: (_title, body, labels) => {
      opened.push({ body, labels, at: tick });
      return "https://github.com/test/remudero/issues/1";
    },
    closeWithComment: (_url, comment) => { closed.push({ comment, starts: rows.filter(row => row.step === "run.start").length }); },
  };
  const tasks = opts.waiting === false ? [{ ...task, status: "blocked" } as Task] : [task];
  const plan = { tasks, byId: new Map(tasks.map(t => [t.id, t])) } as Plan;
  try {
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(now + tick * MIN),
      sleep: async () => { while (history.inFlight()) await delay(1); tick++; },
      checkStop: () => tick > opts.heldFor + 2 ? "test complete" : undefined,
      refreshMerged: () => () => false,
      log: (step, fields) => {
        if (step === "daemon.escalation.failed") faults.push(String(fields?.error));
      },
      checkMemoryGovernor: () => !opts.laneTarget && tick < opts.heldFor
        ? { deferred: true, observedAvailableMib: 55, floorMib: 100, tier: "host-short" }
        : undefined,
      ...(opts.laneTarget ? { laneGovernor: {
        mode: () => "enforce" as const,
        read: () => ({
          containerPressed: tick < opts.heldFor, containerBaseMib: null, containerOnsetMib: null,
          containerArmCounts: false, containerBasis: "unbounded", hostBaseAvailableMib: 1024,
          hostReserveMib: 100, perLaneMib: 100,
        }),
        cpuCount: () => 2,
      } } : {}),
      inboxResponder: { scope: { repository: "test/remudero" }, threadStorePath: join(dir, "threads.json"),
        ledgerPath, readItems: () => [], reframe: () => {} },
      hostHeadroomPage: {
        readHistory: history.readHistory,
        issues,
        readHost: () => ({ hostLoad1: 18.5, hostCpuCount: 8, cpuPsiSomeAvg10Pct: 71.2, memAvailableMib: 55 }),
        readProcesses: async () => {
          processReads++;
          if (opts.processReadFails) throw new Error("process table unavailable");
          return [{ command: "tsc", cwd: "/mnt/scratch/rmd/hand/wt-build", cpu: 92 }];
        },
      },
      readLedgerLines: () => rows.map(row => JSON.stringify(row)),
      runOne: async (id) => {
        attempted.push(tick);
        if (!opts.refuseSpawn || attempted.length > 1) {
          rows.push({ step: "run.start", run_id: "work-1", task_id: id, repo: task.repo, lane: "run-task", actor: "daemon", ts: iso(now + tick * MIN) });
        }
        return { runId: "work-1", taskId: id, verdict: "merged", merged: true, costUsd: 0 } as RunResult;
      },
    }, { laneCount: 2, max: opts.refuseSpawn ? 2 : 1, pollIntervalMs: MIN });
    assert.deepEqual(faults, []);
    const written = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    return { opened, closed, attempted, processReads, written };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("W1-T13354 criterion 1: a sustained measured hold reports its bound, host readings and CPU consumers", async () => {
  const { opened, processReads } = await exercise({ heldFor: 12 });
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.at, 10);
  assert.ok(opened[0]!.labels.includes("needs-human"));
  for (const fact of ["daemon.memory_governor", "2 free lanes", "1 dispatchable", "10 min", "p90", "9 min", "18.5", "71.2", "55", "tsc", "/mnt/scratch/rmd/hand/wt-build"]) {
    assert.ok(opened[0]!.body.includes(fact), fact);
  }
  assert.equal(processReads, 1);
});

test("W1-T13354 criterion 2: one page closes on the first recorded start with one row per transition", async () => {
  const { opened, closed, attempted, written } = await exercise({ heldFor: 12, refuseSpawn: true });
  assert.equal(opened.length, 1);
  assert.equal(closed.length, 1);
  assert.match(closed[0]!.comment, /W1-T1.*work-1/);
  assert.equal(closed[0]!.starts, 1);
  assert.equal(attempted.length, 2);
  for (const step of ["dispatch.host_headroom.escalated", "dispatch.host_headroom.cleared"])
    assert.equal(written.filter(row => row.step === step).length, 1, step);
  assert.equal(written.find(row => row.step === "dispatch.host_headroom.cleared").task_id, "W1-T1");
});

test("W1-T13354 criterion 3: short holds and empty frontiers stay quiet while normal dispatch resumes", async () => {
  const short = await exercise({ heldFor: 10 });
  assert.deepEqual(short.opened, []);
  assert.deepEqual(short.attempted, [10]);
  assert.equal(short.processReads, 0);
  assert.ok(short.written.some(row => row.step === "dispatch.host_headroom.recovered" && row.duration_ms === 10 * MIN));
  const empty = await exercise({ heldFor: 100, waiting: false });
  assert.deepEqual(empty.opened, []);
  assert.deepEqual(empty.attempted, []);
  assert.equal(empty.processReads, 0);
  const cold = await exercise({ heldFor: 63, history: false });
  assert.match(cold.opened[0]!.body, /60 min.*fallback/);
});

for (const restart of [false, true]) {
  test(`W1-T13354 criterion 3: a recovered paged hold raises the bound ${restart ? "after ledger reload" : "in the same daemon"}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "rmd-headroom-history-"));
    const ctx = { repository: "test/remudero", ledgerPath: join(dir, "ledger.ndjson") };
    const opened: string[] = [];
    const closed: string[] = [];
    const ports = {
      issues: {
        listOpen: async () => [],
        create: async (_title: string, body: string) => {
          opened.push(body);
          return `https://github.com/test/remudero/issues/${opened.length}`;
        },
        closeWithComment: async (url: string) => { closed.push(url); },
      },
      readHost: () => ({}),
      readProcesses: async () => [],
    };
    const hold = { reason: "daemon.memory_governor", freeLanes: 2, dispatchable: 1, evidence: {} };
    const holdStart = now - 2 * 60 * MIN;
    try {
      const history = Array.from({ length: 5 }, (_, index) => ({
        step: "dispatch.host_headroom.recovered", repository: ctx.repository,
        ts: new Date(holdStart - (5 - index) * MIN).toISOString(), duration_ms: (index + 1) * MIN,
      }));
      await writeFile(ctx.ledgerPath, history.map(row => JSON.stringify(row) + "\n").join(""));
      const page = createHostHeadroomPage(ctx, ports);
      await page.observe(holdStart, hold);
      await (await page.observe(holdStart + 6 * MIN, hold)).delivering;
      assert.equal(opened.length, 1);
      assert.match(opened[0]!, /Bound 5 min \(p90 of 5 /);

      const recoveredAt = holdStart + 30 * MIN;
      await page.recover([{ step: "run.start", lane: "run-task", actor: "run_child", repo: "remudero",
        run_id: "resumed", task_id: task.id, ts: new Date(recoveredAt).toISOString() }]);
      assert.deepEqual(closed, ["https://github.com/test/remudero/issues/1"]);

      const next = restart ? createHostHeadroomPage(ctx, ports) : page;
      const nextStart = recoveredAt + MIN;
      await next.observe(nextStart, hold);
      await next.observe(nextStart + 10 * MIN, hold);
      await next.observe(nextStart + 30 * MIN, hold);
      assert.equal(opened.length, 1, "holds within the recovered duration stay quiet");

      await (await next.observe(nextStart + 31 * MIN, hold)).delivering;
      assert.equal(opened.length, 2);
      assert.match(opened[1]!, /Bound 30 min \(p90 of 6 /);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("W1-T13354 criterion 3: an interruption ends only a hold that began at or before it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rmd-headroom-interrupt-"));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    await writeFile(ledgerPath, "");
    const page = createHostHeadroomPage({ repository: "test/remudero", ledgerPath },
      { issues: { listOpen: async () => [], create: async () => "https://github.com/test/remudero/issues/9" }, readHost: () => ({}), readProcesses: async () => [] });
    await page.observe(now, { reason: "daemon.memory_governor", freeLanes: 1, dispatchable: 1, evidence: {} });
    page.interrupt(now - MIN);
    assert.equal(page.armed(), true, "a decision found before the hold began does not end it");
    page.interrupt(now);
    assert.equal(page.armed(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CPU evidence excludes fleet descendants and worktrees, and preserves the process order", async () => {
  let reads = 0;
  const top = await readHeadroomCpuConsumers("/fleet/state", async () => {
    reads++;
    return [
      `${process.pid} 1 99 node`,
      `90001 ${process.pid} 95 fleet-worker`,
      "90002 1 90 tsc",
      "90003 1 85 preflight",
      "90004 1 98 fleet-worktree",
    ].join("\n");
  }, async pid => {
    if (pid === 90004) return "/fleet/worktrees/run-W1-T1";
    if (pid === 90003) throw Object.assign(new Error("cwd exited"), { code: "ENOENT" });
    return "/hand/wt-one";
  });
  assert.equal(reads, 1);
  assert.deepEqual(top, [
    { command: "tsc", cwd: "/hand/wt-one", cpu: 90 },
    { command: "preflight", cwd: undefined, cpu: 85 },
  ]);
});

test("the default process reader takes a real bounded ps sample", { skip: process.platform !== "linux" }, async () => {
  const rows = await readHeadroomCpuConsumers("/nonexistent/state");
  assert.ok(rows.length <= 5);
  for (const row of rows) assert.ok(row.command && row.cpu > 0);
});

test("enforced lane pressure pages even when no candidate can reach the zero-width selector", async () => {
  const observed = await exercise({ heldFor: 12, laneTarget: true, processReadFails: true });
  assert.equal(observed.opened.length, 1);
  assert.match(observed.opened[0]!.body, /dispatch\.lane_target \(pressure\)/);
  assert.match(observed.opened[0]!.body, /Process table read failed/);
  assert.equal(observed.processReads, 1);
  assert.equal(observed.closed.length, 1);
});

/** A pool whose first build runs long while a second lane stays free. `finishAt` is the tick each build settles on;
 *  `memoryHeld` and `costHeld` say which ticks the refill governors defer. */
async function inFlightPool(opts: {
  finishAt: Record<string, number>;
  laneTarget?: boolean;
  memoryHeld?: (tick: number) => boolean;
  costHeld?: (tick: number) => boolean;
  paused?: (tick: number) => boolean;
  files?: Record<string, string>;
  laneCount?: number;
  stopAfter: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), "rmd-host-headroom-pool-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const opened: Array<{ body: string; at: number }> = [];
  const closed: string[] = [];
  const started: Array<{ id: string; at: number }> = [];
  const faults: string[] = [];
  const holds: string[] = [];
  const settles = new Map<string, () => void>();
  const merged = new Set<string>();
  let tick = 0;
  // A loaded host's history read outlasts many test ticks (the #21613 flake screen): every run takes the slow path.
  const history = readWithinOneTick(async (...args) => {
    await delay(20);
    return ledgerRowsFor(...args);
  });
  const iso = (at: number) => new Date(at).toISOString();
  const rows: Record<string, unknown>[] = Array.from({ length: 10 }, (_, i) => {
    const at = now - (10 - i) * 60 * MIN;
    return { step: "dispatch.host_headroom.recovered", ts: iso(at), at_ms: at, repository: "test/remudero",
      duration_ms: (i === 9 ? 40 : i + 1) * MIN };
  });
  await writeFile(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const tasks = Object.keys(opts.finishAt).map(id => ({ ...task, id, files: [opts.files?.[id] ?? `src/${id}.ts`] }));
  const plan = { tasks, byId: new Map(tasks.map(t => [t.id, t])) } as Plan;
  const settleDue = (): void => {
    for (const [id, settle] of settles) {
      if (tick < opts.finishAt[id]!) continue;
      settles.delete(id);
      merged.add(id);
      settle();
    }
  };
  try {
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(now + tick * MIN),
      sleep: async () => { while (history.inFlight()) await delay(1); tick++; settleDue(); },
      checkStop: () => tick > opts.stopAfter ? "test complete" : undefined,
      checkPause: () => opts.paused?.(tick) ? "operator pause" : undefined,
      checkFreshness: () => ({ stale: false }),
      refreshMerged: () => id => merged.has(id),
      refreshMergedAsync: async () => id => merged.has(id),
      log: (step, fields) => {
        if (step === "daemon.escalation.failed") faults.push(String(fields?.error));
        if (step === "dispatch.lane_refill_held") holds.push(String(fields?.reason));
      },
      checkMemoryGovernor: () => opts.memoryHeld?.(tick)
        ? { deferred: true, observedAvailableMib: 55, floorMib: 100, tier: "host-short" }
        : undefined,
      checkCostGovernor: () => opts.costHeld?.(tick) ? { deferred: true, observedDayCostUsd: 9, ceilingUsd: 1 } : undefined,
      ...(opts.laneTarget ? { laneGovernor: {
        mode: () => "enforce" as const,
        // Room for the running build and no second one: the host arm binds the target at the lanes in flight.
        read: () => ({
          containerPressed: false, containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false,
          containerBasis: "unbounded", hostBaseAvailableMib: 150, hostReserveMib: 100, perLaneMib: 100,
        }),
        cpuCount: () => 2,
      } } : {}),
      inboxResponder: { scope: { repository: "test/remudero" }, threadStorePath: join(dir, "threads.json"),
        ledgerPath, readItems: () => [], reframe: () => {} },
      hostHeadroomPage: {
        issues: {
          listOpen: () => [],
          create: (_title, body) => {
            opened.push({ body, at: tick });
            return "https://github.com/test/remudero/issues/1";
          },
          closeWithComment: (url) => { closed.push(url); },
        },
        readHost: () => ({ hostLoad1: 18.5, hostCpuCount: 8 }),
        readProcesses: async () => [],
        readHistory: history.readHistory,
      },
      readLedgerLines: () => rows.map(row => JSON.stringify(row)),
      runOne: (id) => {
        started.push({ id, at: tick });
        rows.push({ step: "run.start", run_id: `work-${id}`, task_id: id, repo: task.repo, lane: "run-task",
          actor: "daemon", ts: iso(now + tick * MIN) });
        const result = { runId: `work-${id}`, taskId: id, verdict: "merged", merged: true, costUsd: 0 } as RunResult;
        return new Promise<RunResult>(resolve => {
          settles.set(id, () => resolve(result));
          settleDue();
        });
      },
    }, { laneCount: opts.laneCount ?? 2, max: tasks.length, pollIntervalMs: MIN });
    assert.deepEqual(faults, []);
    const written = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    return { opened, closed, started, written, holds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("W1-T13354 criterion 1: a lane the enforced host target never starts pages during a long sibling build", async () => {
  const { opened, closed, started, written } = await inFlightPool({
    finishAt: { "W1-T1": 15, "W1-T2": 0 }, laneTarget: true, stopAfter: 18,
  });
  assert.deepEqual(started.map(run => run.id), ["W1-T1", "W1-T2"]);
  assert.ok(started[1]!.at >= 15, "the held task waits for the long build");
  assert.equal(opened.length, 1);
  assert.ok(opened[0]!.at < 15, "the page opens while the sibling build still runs");
  for (const fact of ["dispatch.lane_target (host)", "all 1 free lanes", "1 dispatchable", "p90"]) {
    assert.ok(opened[0]!.body.includes(fact), fact);
  }
  assert.equal(closed.length, 1);
  assert.equal(written.filter(row => row.step === "dispatch.host_headroom.escalated").length, 1);
  assert.equal(written.find(row => row.step === "dispatch.host_headroom.cleared")?.task_id, "W1-T2");
});

test("W1-T13354 criterion 3: two short memory dips split by another hold in one pool stay two quiet holds", async () => {
  const dip = (tick: number) => (tick >= 1 && tick < 5) || (tick >= 11 && tick < 15);
  const { opened, started, written } = await inFlightPool({
    finishAt: { "W1-T1": 20, "W1-T2": 1, "W1-T3": 0 },
    memoryHeld: dip,
    costHeld: tick => tick >= 5 && tick < 11,
    stopAfter: 22,
  });
  assert.deepEqual(opened, []);
  assert.deepEqual(started.map(run => [run.id, run.at]), [["W1-T1", 1], ["W1-T2", 1], ["W1-T3", 16]]);
  // The second dip is measured from its own first hold (tick 11) to W1-T3's start (tick 16): the hold the cost
  // governor interrupted at tick 5 is not carried into it.
  const recovered = written.filter(row => row.step === "dispatch.host_headroom.recovered" && row.at_ms > now);
  assert.deepEqual(recovered.map(row => row.duration_ms), [5 * MIN]);
});

test("W1-T13354 criterion 3: a refill that finds no disjoint task ends the hold, so a later short dip is its own", async () => {
  // Lane 3 finishes in a dip (tick 2) and parks; after it, W1-T4 overlaps W1-T1, so the refill holds on selection.
  const dip = (tick: number) => (tick >= 2 && tick < 4) || (tick >= 20 && tick < 22);
  const { opened, started, holds } = await inFlightPool({
    finishAt: { "W1-T1": 30, "W1-T2": 20, "W1-T3": 2, "W1-T4": 0 },
    files: { "W1-T4": "src/W1-T1.ts" },
    memoryHeld: dip,
    laneCount: 3,
    stopAfter: 33,
  });
  assert.deepEqual(opened, [], "the dip at tick 20 is not measured from tick 2");
  assert.ok(holds.includes("no disjoint runnable task within the lane budget"), holds.join("; "));
  assert.ok(started.some(run => run.id === "W1-T4" && run.at >= 30));
});

test("W1-T13354 criterion 1: a paused pass ends the lane target's hold instead of paging it", async () => {
  const { opened, started } = await inFlightPool({
    finishAt: { "W1-T1": 15, "W1-T2": 0 }, laneTarget: true, paused: tick => tick >= 1, stopAfter: 18,
  });
  assert.deepEqual(started.map(run => run.id), ["W1-T1"]);
  assert.deepEqual(opened, [], "an operator pause holds the lane, not the host target");
});
