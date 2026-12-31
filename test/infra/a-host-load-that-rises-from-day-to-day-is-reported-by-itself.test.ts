/**
 * THE HOST'S LOAD TRIPLED IN THREE WEEKS AND A PERSON HAD TO NOTICE.
 *
 * OBSERVED 2026-12-31: the median 5-minute load of the 8-CPU host went from 18 to 61 in twenty days. The beat published the
 * load every five minutes and nothing compared two days. All CPUs were in use for the last nine of them, so the loop that
 * compares CPU used could not see it either. The days below are the real medians, and every beat goes through the real pass.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { evaluateLoadRise, loadRiseIncidentOrigin, parseHeartbeatPayload, runHostResourcePass, sampleFromPayload,
  type IncidentHandoff } from "#src/lib/host-resource-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const START = Date.parse("2026-12-12T00:00:00.000Z");
/** Median load per day, 2026-12-12 to 12-31. */
const REAL = [18, 17.6, 18, 23, 18.1, 23.6, 24.4, 22.9, 26.9, 28.2, 34, 49.4, 46.3, 47.9, 41, 40.9, 41.5, 49.8, 54.6, 60.6];

function beat(tsMs: number, load: number | "unknown", cores: number | "unknown" = 8): string {
  return [
    `beat_ts=${new Date(tsMs).toISOString().replace(/\.\d+Z$/, "Z")}`, `host_load_5m=${load}`, `host_cpu_count=${cores}`,
    "cpu_containers=remudero-daemon,remudero-serve,remudero-site-daemon", `cpu_remudero-daemon_pct=${Math.round(300 + 4 * Number(load))}`,
    "cpu_remudero-serve_pct=65", "cpu_remudero-site-daemon_pct=unknown",
  ].join("\n") + "\n";
}

type At = (day: number, hour: number) => number | "unknown";
function drive(at: At, days: number, { cores = 8 as number | "unknown", everyHours = 1, open = new Set<string>(), start = START } = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}load-rise-`));
  const handoffs: IncidentHandoff[] = [];
  const rows: Record<string, unknown>[] = [];
  try {
    for (let h = 0; h < days * 24; h += everyHours) {
      const now = start + h * HOUR;
      runHostResourcePass({
        stateDir: dir, clock: fixedClock(now + 30_000), planOrigins: () => [], openIncidentOrigins: () => open,
        log: (step, extra) => { if (step === "host_resource.load_rise") rows.push({ ...extra, day: Math.floor(h / 24) }); },
        readHeartbeats: () => [{ host: "azure", payload: beat(now, at(Math.floor(h / 24), h % 24), cores) }], handoff: (x) => handoffs.push(x),
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { rows, handoffs };
}

test("W1-T20372: a host load that rises from day to day is recorded and handed over once per rise", () => {
  const { rows, handoffs } = drive((day) => REAL[day]!, REAL.length);
  assert.deepEqual(rows.map((r) => r.day), [6, 11, 19], "three rises in the real three weeks, each named within two days");
  const [first] = rows;
  assert.deepEqual([first!.host, first!.cores, first!.level], ["azure", 8, 18]);
  assert.ok(Number(first!.load) > 18 * 1.25);
  assert.deepEqual((first!.moved as { container: string }[]).map((m) => m.container), ["remudero-daemon"], "an unmoved and an unread container are left out");
  assert.equal(handoffs.length, 3);
  assert.equal(handoffs[2]!.origin, loadRiseIncidentOrigin("azure"));
  assert.match(handoffs[2]!.raw, /median 5-minute load is \d+ on 8 CPUs, 1\.\d times the calm level of 41, .* the last two days lay above 1\.25 times that level/);
  assert.match(handoffs[2]!.raw, /remudero-daemon 464 to \d+/);
  assert.match(handoffs[2]!.raw, /A limit on how much runs at once is the operator's decision/);
  const owned = drive((day) => REAL[day]!, 8, { open: new Set([loadRiseIncidentOrigin("azure")]) });
  assert.deepEqual([owned.rows.length, owned.handoffs.length], [1, 0], "an open incident is not handed over again");
});

test("W1-T20372: a level load, one busy day, a load the CPUs carry and unread values are no finding", () => {
  const quiet: [string, At, Parameters<typeof drive>[2]?][] = [
    ["ordinary swings", (day, hour) => 40 + (day % 3) * 4 + (hour % 5)],
    ["one busy day", (day) => day === 8 ? 90 : 40],
    ["busy hours of every day", (_, hour) => hour < 9 ? 90 : 30],
    ["below the number of CPUs", (day) => day < 8 ? 2 : 7],
    ["a load nobody read", () => "unknown"],
    ["a CPU count nobody read", (day) => day < 8 ? 18 : 60, { cores: "unknown" }],
    ["too few beats a day", (day) => day < 8 ? 18 : 60, { everyHours: 3 }],
    ["days before it was published", (day) => day < 8 ? "unknown" : 60],
    ["falling", (day) => 90 - 5 * day],
  ];
  for (const [name, at, options] of quiet) assert.deepEqual(drive(at, 12, options).rows, [], name);
});

test("W1-T20372: after a report the calm days since then are the level, and an old report ends with its samples", () => {
  const back = drive((day) => day < 5 ? 18 : day < 8 ? 40 : day < 13 ? 18 : 30, 16);
  assert.deepEqual(back.rows.map((r) => [r.day, r.level]), [[6, 18], [14, 18]], "a load that fell and rises again is a second rise");
  const samples = Array.from({ length: 7 * 24 }, (_, h) => sampleFromPayload("azure", parseHeartbeatPayload(beat(START + h * HOUR, h < 5 * 24 ? 18 : 40)))!);
  const now = samples.at(-1)!.tsMs;
  assert.equal(evaluateLoadRise("azure", samples, now)?.level, 18);
  assert.equal(evaluateLoadRise("azure", samples, now, { tsMs: now - HOUR, load: 40 }), undefined);
  assert.equal(evaluateLoadRise("azure", samples, now, { tsMs: now - 15 * 24 * HOUR, load: 40 })?.level, 18);
  assert.equal(evaluateLoadRise("azure", samples, now + 12 * HOUR), undefined, "a silent heartbeat describes the past");
  assert.equal(evaluateLoadRise("mac", samples, now), undefined);
  // The reported load alone can be the level: no three days have passed since.
  const soon = evaluateLoadRise("azure", samples, now, { tsMs: now - 60 * HOUR, load: 20 });
  assert.deepEqual([soon?.level, soon?.moved[0]?.before], [20, 372]);
});
