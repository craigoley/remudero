/**
 * 2026-12-12: the daemon drained the host-escalation spool only inside its top-of-tick freshness
 * read. A paused tick skips that read and a long tick holds it, so a spooled alert sat undelivered
 * for up to an hour while the daemon was live, and the off-host heartbeat watch went red on a healthy
 * fleet (16 of its 20 red runs Dec 5-12). These suites pin the drain's own timer: it delivers with
 * no tick at all, it shares one pass at a time with the freshness read, and it never holds the
 * process open.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import {
  drainEscalationSpool,
  ESCALATION_SPOOL_DRAIN_PASS,
  escalationSpoolDir,
  singleFlightSpoolDrain,
  spoolEscalation,
  startSpoolDrainTimer,
  withEscalationSpoolDrain,
  type SpoolDrainTimers,
} from "#src/lib/host-escalation-spool.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-12-12T07:33:53Z");

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}spool-timer-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function escalation(): Escalation {
  return {
    class: "BLOCKED",
    taskId: "MEMORY-BUDGET",
    summary: "memory budget: garden starts held past 60 min on soft reasons",
    detail: "held 61 min",
    options: [{ label: "free memory", detail: "stop a container" }],
    recommendation: "free memory",
  };
}

function pendingCount(dir: string): number {
  const spool = escalationSpoolDir(dir);
  return existsSync(spool) ? readdirSync(spool).filter((n) => n.endsWith(".json")).length : 0;
}

function drainFor(dir: string, posted: string[]): () => Promise<unknown> {
  return () => drainEscalationSpool(dir, {
    clock: fixedClock(T0 + 60_000),
    escalate: async (e) => { posted.push(e.summary); return `https://github.com/o/r/issues/${posted.length}`; },
    close: async () => {},
    comment: async () => {},
  });
}

function fakeTimers(): SpoolDrainTimers & { fire: () => void; everyMs?: number; unrefs: number; cleared: number } {
  let run: () => void = () => {};
  const timers = {
    everyMs: undefined as number | undefined,
    unrefs: 0,
    cleared: 0,
    fire: () => run(),
    set: (r: () => void, everyMs: number) => { run = r; timers.everyMs = everyMs; return { unref: () => { timers.unrefs += 1; } }; },
    clear: () => { timers.cleared += 1; },
  };
  return timers;
}

test("a spooled alert is delivered by the drain's own timer with no freshness read at all", async (t) => {
  const dir = stateDir(t);
  spoolEscalation(dir, escalation(), { source: "memory-budget", host: "fleet-host", clock: fixedClock(T0) });
  assert.equal(pendingCount(dir), 1);
  const posted: string[] = [];
  const timers = fakeTimers();
  const stop = startSpoolDrainTimer(singleFlightSpoolDrain(drainFor(dir, posted)), 60_000, timers);
  assert.equal(timers.everyMs, 60_000, "the timer runs at the cadence it was given");
  assert.equal(timers.unrefs, 1, "the timer never holds the daemon process open");
  timers.fire();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(posted, [escalation().summary], "the timer alone posted the alert");
  assert.equal(pendingCount(dir), 0);
  assert.ok(existsSync(join(escalationSpoolDir(dir), ESCALATION_SPOOL_DRAIN_PASS)), "the pass is recorded for the heartbeat");
  stop();
  assert.equal(timers.cleared, 1, "the daemon's cleanup stops the timer");
});

test("the drain timer and the freshness read share one drain pass at a time", async () => {
  let drains = 0;
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const shared = singleFlightSpoolDrain(async () => { drains += 1; await gate; });
  const timers = fakeTimers();
  startSpoolDrainTimer(shared, 60_000, timers);
  const read = withEscalationSpoolDrain(async () => "fresh", shared);
  timers.fire();
  await new Promise((r) => setImmediate(r));
  const during = read();
  await new Promise((r) => setImmediate(r));
  assert.equal(drains, 1, "the read started no second pass beside the timer's");
  assert.equal(await Promise.race([during, new Promise((r) => setTimeout(() => r("waited"), 200))]), "fresh",
    "a read during the timer's pass does not wait for it");
  release();
  await new Promise((r) => setImmediate(r));
  await read();
  assert.equal(drains, 2, "once the pass ends the next caller drains again");
  const faulty = singleFlightSpoolDrain(async () => { throw new Error("EROFS"); });
  await faulty();
});

test("the drain timer's real default schedules on setInterval and stops on cleanup", async (t) => {
  const dir = stateDir(t);
  spoolEscalation(dir, escalation(), { source: "memory-budget", host: "fleet-host", clock: fixedClock(T0) });
  const posted: string[] = [];
  const stop = startSpoolDrainTimer(singleFlightSpoolDrain(drainFor(dir, posted)), 5);
  t.after(stop);
  for (let i = 0; i < 200 && posted.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(posted, [escalation().summary]);
  stop();
});
