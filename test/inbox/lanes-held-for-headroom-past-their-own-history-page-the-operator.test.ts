import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runDaemon } from "#src/lib/daemon.js";
import { createHostHeadroomPage, readHeadroomCpuConsumers } from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MIN = 60_000;
const now = Date.now();
const task: Task = { id: "W1-T1", title: "waiting build", repo: "remudero", type: "implement",
  verify: "auto", status: "queued", risk: "low", attempts: 0, depends_on: [], files: ["src/one.ts"] };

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
      sleep: async () => { tick++; },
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
      await page.observe(holdStart + 6 * MIN, hold);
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

      await next.observe(nextStart + 31 * MIN, hold);
      assert.equal(opened.length, 2);
      assert.match(opened[1]!, /Bound 30 min \(p90 of 6 /);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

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
