import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { runDaemon } from "#src/lib/daemon.js";
import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";
import { configureEscalationTriage } from "#src/lib/escalate.js";
import { ledgerRowsFor } from "#src/lib/ledger-union.js";
import type { Plan, Task } from "#src/lib/plan.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MIN = 60_000;
const now = Date.now();
const iso = (at: number) => new Date(at).toISOString();
/** Ten recovered holds, so the learned bound is a few ticks. */
const pastHolds = Array.from({ length: 10 }, (_, i) => {
  const at = now - (10 - i) * 60 * MIN;
  return { step: "dispatch.host_headroom.recovered", ts: iso(at), at_ms: at, repository: "test/remudero", duration_ms: (i + 1) * MIN };
});

/** The judge every new escalation is put to, held as the 2026-12-23 one was: it waited for host memory for over 30 minutes. */
function heldJudge() {
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  const judge = { asked: 0, waiting: false, release: () => release() };
  configureEscalationTriage(() => ({ judge: async () => {
    judge.asked++;
    judge.waiting = true;
    await answered;
    judge.waiting = false;
    return undefined;
  } }) as never);
  return judge;
}

/** One build runs in lane 1 while the host target holds lane 2 from the first tick, so the page falls due mid-build. */
async function pagedMidBuild(opts: {
  finishAt: Record<string, number>;
  /** The tick the judge answers at; absent, it never answers while the daemon runs. */
  judgedAt?: number;
  restartRequestedAt?: number;
  stopAfter: number;
}) {
  const dir = await mkdtemp(join(tmpdir(), "rmd-headroom-judge-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const judge = heldJudge();
  const opened: number[] = [];
  const closed: number[] = [];
  const started: Array<{ id: string; at: number }> = [];
  const whileJudging = { alive: 0, lightPasses: 0, processReads: 0 };
  const faults: string[] = [];
  const settles = new Map<string, () => void>();
  const merged = new Set<string>();
  let tick = 0;
  let reading = 0;
  let requestReadAt: number | undefined;
  const rows: Record<string, unknown>[] = [...pastHolds];
  await writeFile(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const tasks = Object.keys(opts.finishAt).map(id => ({ id, title: "waiting build", repo: "remudero", type: "implement",
    verify: "auto", status: "queued", risk: "low", attempts: 0, depends_on: [], files: [`src/${id}.ts`] }) as Task);
  const plan = { tasks, byId: new Map(tasks.map(t => [t.id, t])) } as Plan;
  const settleDue = (): void => {
    if (opts.judgedAt !== undefined && tick >= opts.judgedAt) judge.release();
    for (const [id, settle] of settles) {
      if (tick < opts.finishAt[id]!) continue;
      settles.delete(id);
      merged.add(id);
      settle();
    }
  };
  // A daemon that waits for the judge ticks no more, so nothing would release it: this ends that run as a failed assertion.
  const stalled = setTimeout(() => { faults.push("the daemon waited for the judge"); judge.release(); }, 20_000);
  try {
    const summary = await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      now: () => new Date(now + tick * MIN),
      sleep: async () => { while (reading > 0) await delay(1); tick++; settleDue(); await delay(0); },
      checkStop: () => tick > opts.stopAfter ? "test complete" : undefined,
      checkFreshness: () => ({ stale: false }),
      consumeRestartRequest: () => {
        if (opts.restartRequestedAt === undefined || tick < opts.restartRequestedAt || requestReadAt !== undefined) return null;
        requestReadAt = tick;
        return { origin: "progress-watchdog", requestedAt: iso(now + opts.restartRequestedAt * MIN) };
      },
      refreshMerged: () => id => merged.has(id),
      refreshMergedAsync: async () => id => merged.has(id),
      sweepLight: async () => { if (judge.waiting) whileJudging.lightPasses++; },
      log: (step, fields) => {
        if (step === "daemon.escalation.failed") faults.push(String(fields?.error));
        if (step === "daemon.alive" && judge.waiting) whileJudging.alive++;
      },
      laneGovernor: {
        mode: () => "enforce" as const,
        read: () => ({ containerPressed: false, containerBaseMib: null, containerOnsetMib: null, containerArmCounts: false,
          containerBasis: "unbounded", hostBaseAvailableMib: 150, hostReserveMib: 100, perLaneMib: 100 }),
        cpuCount: () => 2,
      },
      inboxResponder: { scope: { repository: "test/remudero" }, threadStorePath: join(dir, "threads.json"),
        ledgerPath, readItems: () => [], reframe: () => {} },
      hostHeadroomPage: {
        issues: {
          listOpen: () => [],
          create: () => { opened.push(tick); return "https://github.com/test/remudero/issues/1"; },
          closeWithComment: () => { closed.push(tick); },
        },
        readHost: () => ({ hostLoad1: 18.5, hostCpuCount: 8 }),
        readProcesses: async () => { whileJudging.processReads++; return []; },
        readHistory: async (...args) => { reading++; try { return await ledgerRowsFor(...args); } finally { reading--; } },
      },
      readLedgerLines: () => rows.map(row => JSON.stringify(row)),
      runOne: (id) => {
        started.push({ id, at: tick });
        rows.push({ step: "run.start", run_id: `work-${id}`, task_id: id, repo: "remudero", lane: "run-task",
          actor: "daemon", ts: iso(now + tick * MIN) });
        return new Promise<RunResult>(resolve => {
          settles.set(id, () => resolve({ runId: `work-${id}`, taskId: id, verdict: "merged", merged: true, costUsd: 0 } as RunResult));
          settleDue();
        });
      },
    }, { laneCount: 2, max: tasks.length, pollIntervalMs: MIN });
    const judgingAtExit = judge.waiting;
    const written = (await readFile(ledgerPath, "utf8")).trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    return { summary, judge, judgingAtExit, opened: [...opened], closed, started, whileJudging, faults, requestReadAt, endedAt: tick, written };
  } finally {
    clearTimeout(stalled);
    judge.release();
    configureEscalationTriage(undefined);
    await delay(20); // a page released only here still writes its rows
    await rm(dir, { recursive: true, force: true });
  }
}

test("W1-T18130: a daemon keeps sweeping while the judge of its own memory page waits, and files that page once", async () => {
  const run = await pagedMidBuild({ finishAt: { "W1-T1": 40, "W1-T2": 0 }, judgedAt: 32, stopAfter: 44 });
  assert.deepEqual(run.faults, []);
  assert.ok(run.whileJudging.alive >= 10, `${run.whileJudging.alive} heartbeats while the judge waited`);
  assert.ok(run.whileJudging.lightPasses >= 10, `${run.whileJudging.lightPasses} light passes while the judge waited`);
  assert.equal(run.judge.asked, 1, "the hold seen on every later tick starts no second judge");
  assert.equal(run.whileJudging.processReads, 1);
  assert.equal(run.opened.length, 1);
  assert.ok(run.opened[0]! >= 32, "the page waits for its judge, the daemon does not");
  assert.equal(run.written.filter(row => row.step === "dispatch.host_headroom.escalated").length, 1);
});

test("W1-T18130: a build that starts while the page is being filed still closes the page and records the hold", async () => {
  const run = await pagedMidBuild({ finishAt: { "W1-T1": 24, "W1-T2": 40 }, judgedAt: 32, stopAfter: 44 });
  assert.deepEqual(run.faults, []);
  const start = run.started.find(entry => entry.id === "W1-T2")!.at;
  assert.ok(start >= 24 && start < 32, `W1-T2 started at tick ${start}, before the judge answered`);
  assert.ok(run.opened.length === 1 && run.opened[0]! >= 32);
  assert.equal(run.closed.length, 1);
  assert.equal(run.written.find(row => row.step === "dispatch.host_headroom.cleared")?.task_id, "W1-T2");
});

test("W1-T18130: a restart request is read and obeyed while the page's judge still waits", async () => {
  const run = await pagedMidBuild({ finishAt: { "W1-T1": 26, "W1-T2": 0 }, restartRequestedAt: 20, stopAfter: 60 });
  assert.deepEqual(run.faults, []);
  assert.ok(run.requestReadAt !== undefined && run.requestReadAt <= 21, `read at tick ${run.requestReadAt}`);
  assert.equal(run.summary.stopReason, "stale");
  assert.equal(run.judgingAtExit, true, "the daemon left while the judge was still waiting");
  assert.ok(run.endedAt <= 28, `it left at tick ${run.endedAt}, once its own build had ended`);
  assert.deepEqual(run.opened, []);
});

test("W1-T18130: a hold judged again while its page is being filed owes no second page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rmd-headroom-page-"));
  const judge = heldJudge();
  let opened = 0;
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    await writeFile(ledgerPath, pastHolds.map(row => JSON.stringify(row)).join("\n") + "\n");
    const page = createHostHeadroomPage({ repository: "test/remudero", ledgerPath } as never, {
      issues: { listOpen: () => [], create: () => { opened++; return "https://github.com/test/remudero/issues/1"; } },
      readHost: () => ({}), readProcesses: async () => [],
    } as never);
    const hold = { reason: "host memory", evidence: {}, freeLanes: 1, dispatchable: 1 } as never;
    await page.observe(now, hold);
    const first = await page.observe(now + 60 * MIN, hold);
    assert.ok(first.delivering);
    assert.deepEqual(await page.observe(now + 61 * MIN, hold), {});
    judge.release();
    await first.delivering;
    assert.deepEqual(await page.observe(now + 62 * MIN, hold), {});
    assert.deepEqual([judge.asked, opened], [1, 1]);
  } finally {
    judge.release();
    configureEscalationTriage(undefined);
    await rm(dir, { recursive: true, force: true });
  }
});
