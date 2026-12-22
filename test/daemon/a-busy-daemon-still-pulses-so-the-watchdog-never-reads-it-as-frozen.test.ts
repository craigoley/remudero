/**
 * W1-T17790: A BUSY DAEMON STILL PULSES.
 *
 * OBSERVED 2026-12-21, 23:34Z to 00:34Z: one daemon wrote 1,232 `daemon.*` rows, never 40 s apart after its boot, and no
 * `daemon.pulse` or `daemon.loop_lag`. The pulse waited for a quiet poll interval that never came, so the progress watchdog
 * read a working loop as frozen and recycled the container, which held every new review while it drained.
 * These tests drive the pulse's own tick through an hour of that shape and hand its rows to the watchdog.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixedClock, type Clock } from "#src/lib/clock.js";
import {
  LIVENESS_PULSE_STEP, livenessPulseTick, noteDaemonRow, PULSE_MAX_GAP_MS, startLivenessPulse, type LivenessPulseState,
} from "#src/lib/liveness-pulse.js";
import { decideProgressWatchdog, RESTART_IN_PLACE_ACTION, STALL_DIAGNOSE_AFTER_MS } from "#src/lib/progress-watchdog.js";

type Row = Record<string, unknown>;
const MIN = 60_000;
const POLL_MS = MIN;
const BOOT = Date.parse("2026-12-21T23:34:00.000Z");
const WRITER = { run_id: "DAEMON-busy", actor_pid: 314, host: "remudero-core" };
const row = (ms: number, step: string, extra: Row = {}): Row => ({ ts: fixedClock(ms).iso(), step, ...WRITER, ...extra });

/** An hour of a daemon that writes a work row every 20 s. Its loop stops ticking at `frozenAtMs`, when given, while a
 *  helper process goes on writing the same `daemon.*` rows. */
function busyHour(frozenAtMs = Infinity): Row[] {
  const rows = [row(BOOT, "daemon.boot"), row(BOOT + 3 * MIN, "sweep.pass", { enumerated: 9, surface: "full" })];
  const state: LivenessPulseState = { lastWorkRowAtMs: BOOT, lastTickAtMs: BOOT, lastPulseAtMs: BOOT };
  for (let ms = BOOT + 10_000; ms <= BOOT + 60 * MIN; ms += 10_000) {
    if ((ms - BOOT) % 20_000 === 0) {
      rows.push(row(ms, "daemon.alive"));
      noteDaemonRow(state, "daemon.alive", ms);
    }
    if ((ms - BOOT) % POLL_MS === 0 && ms < frozenAtMs) {
      livenessPulseTick(state, ms, POLL_MS, (step, extra) => rows.push(row(ms, step, extra)), () => {});
    }
  }
  return rows;
}

const decide = (rows: Row[], nowMs: number) =>
  decideProgressWatchdog({ rows, nowMs, openPrCount: 9, openPrCountSource: "full_pass", revivalLog: "" });

test("W1-T17790: a daemon whose other rows never stop still writes a pulse every five minutes", () => {
  const rows = busyHour();
  const pulses = rows.filter((r) => r.step === LIVENESS_PULSE_STEP);
  assert.equal(PULSE_MAX_GAP_MS, 5 * MIN);
  assert.deepEqual(pulses.map((r) => (Date.parse(String(r.ts)) - BOOT) / MIN), [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
  assert.ok(pulses.every((r) => (r.quiet_ms as number) < POLL_MS), "quiet_ms still says the daemon was busy");
  assert.ok(3 * PULSE_MAX_GAP_MS <= STALL_DIAGNOSE_AFTER_MS, "two late pulses still leave one inside the watchdog's window");
});

test("W1-T17790: the watchdog restarts a busy daemon in place, not by a container recycle", () => {
  const now = BOOT + 60 * MIN;
  const verdict = decide(busyHour(), now);
  assert.deepEqual([verdict.state, verdict.action], ["STALLED", RESTART_IN_PLACE_ACTION], verdict.reason);
  assert.match(verdict.reason, /its loop is alive \(daemon\.pulse at /);
});

test("W1-T17790: a daemon whose loop has stopped is still recycled while its helper writes rows", () => {
  const now = BOOT + 60 * MIN;
  const verdict = decide(busyHour(now - STALL_DIAGNOSE_AFTER_MS - PULSE_MAX_GAP_MS), now);
  assert.deepEqual([verdict.state, verdict.action], ["STALLED", "recycle"], verdict.reason);
  assert.match(verdict.reason, /its loop is frozen/);
});

test("W1-T17790: the daemon's own pulse timer keeps the five-minute limit", async () => {
  let minutes = 0;
  const clock: Clock = { ...fixedClock(BOOT), now: () => BOOT + minutes * MIN };
  const written: number[] = [];
  let finished = (): void => {};
  const done = new Promise<void>((resolve) => { finished = resolve; });
  const pulse = startLivenessPulse(5, clock, (step) => { if (step === LIVENESS_PULSE_STEP) written.push(minutes); }, () => {});
  // One turn stands for one minute: a work row lands, then the pulse's timer ticks at least once before the next.
  const minute = setInterval(() => {
    if (minutes === 11) return finished();
    minutes += 1;
    pulse.note("daemon.alive");
  }, 40);
  await done;
  clearInterval(minute);
  pulse.stop();
  assert.deepEqual(written, [5, 10]);
});
