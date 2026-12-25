/**
 * CORE SAT AT ITS OWN SWAP LIMIT ALL DAY AND NOTHING SAID SO.
 *
 * OBSERVED 2026-12-25: the core container used all of its 4 GiB swap limit at the median of a day's 7,183 readings, while the
 * host had 16 GB of swap free. The beat published how much each container held in swap and never its limit, and the
 * gardener looks at memory.high alone. One beat every five minutes goes through the real pass here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { evaluateSwapLimit, parseHeartbeatPayload, runHostResourcePass, sampleFromPayload, swapLimitIncidentOrigin,
  type IncidentHandoff } from "#src/lib/host-resource-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MIN = 60_000;
const START = Date.parse("2026-12-25T00:00:00.000Z");
interface At { swap?: number | "unknown"; limit?: number | "max" | "unknown"; hostUsedMib?: number }

function beat(tsMs: number, at: At): string {
  return [
    `beat_ts=${new Date(tsMs).toISOString().replace(/\.\d+Z$/, "Z")}`,
    `swap_total_kb=${28672 * 1024}`, `swap_used_kb=${(at.hostUsedMib ?? 12000) * 1024}`,
    "mem_containers=remudero-daemon,remudero-site-daemon", "mem_interval_s=300",
    "mem_remudero-daemon_high_mib=24852", "mem_remudero-daemon_max_mib=26160", "mem_remudero-daemon_file_mib=1721",
    `mem_remudero-daemon_swap_mib=${at.swap ?? 4095}`, `mem_remudero-daemon_swap_max_mib=${at.limit ?? 4096}`,
    "mem_remudero-site-daemon_swap_mib=300", "mem_remudero-site-daemon_swap_max_mib=4096",
  ].join("\n") + "\n";
}

function drive(at: (minute: number) => At, minutes: number, open: ReadonlySet<string> = new Set()) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}swap-limit-`));
  const handoffs: IncidentHandoff[] = [];
  const steps: { step: string; extra?: Record<string, unknown> }[] = [];
  try {
    for (let m = 0; m <= minutes; m += 5) {
      const now = START + m * MIN;
      runHostResourcePass({
        stateDir: dir, clock: fixedClock(now + 30_000), planOrigins: () => [], openIncidentOrigins: () => open,
        log: (step, extra) => steps.push({ step, ...(extra ? { extra } : {}) }),
        readHeartbeats: () => [{ host: "azure", payload: beat(now, at(m)) }], handoff: (h) => handoffs.push(h),
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const of = (step: string) => steps.filter((s) => s.step === `host_resource.${step}`);
  return { handoffs, full: of("swap_limit_full"), recovered: of("swap_limit_recovered") };
}

test("W1-T18927: a container's swap limit that stays full while the host has swap free is recorded and handed over once, and recovers", () => {
  const run = drive((m) => ({ swap: m <= 300 ? 4095 : 500 }), 720);
  assert.equal(run.full.length, 1, "one row per episode, not one per beat");
  assert.deepEqual(run.full[0]!.extra, { host: "azure", container: "remudero-daemon", fill_pct: 100, swap_max_mib: 4096, host_free_mib: 16672, window_hours: 3 });
  assert.equal(run.handoffs.length, 1);
  assert.equal(run.handoffs[0]!.origin, swapLimitIncidentOrigin("azure", "remudero-daemon"));
  assert.match(run.handoffs[0]!.raw, /own swap limit of 4096 MiB was 100% full .* while the host had 16672 MiB of swap free/);
  assert.match(run.handoffs[0]!.raw, /A larger limit .* is the operator's decision/);
  assert.equal(run.recovered.length, 1);
  const owned = drive(() => ({}), 240, new Set([swapLimitIncidentOrigin("azure", "remudero-daemon")]));
  assert.deepEqual([owned.full.length, owned.handoffs.length], [1, 0], "an open incident is not handed over again");
});

test("W1-T18927: a short burst, a half-full limit, no limit, an unread value and a full host are no finding", () => {
  const quiet: [string, (m: number) => At][] = [
    ["an hour in three", (m) => ({ swap: m % 180 < 60 ? 4095 : 900 })],
    ["half full", () => ({ swap: 2070 })],
    ["no limit", () => ({ limit: "max" })],
    ["no swap allowed", () => ({ swap: 0, limit: 0 })],
    ["unread", () => ({ swap: "unknown" })],
    ["limit unread", () => ({ limit: "unknown" })],
    ["the host itself is short", () => ({ hostUsedMib: 26000 })],
  ];
  for (const [name, at] of quiet) assert.deepEqual([drive(at, 360).full.length, drive(at, 360).handoffs.length], [0, 0], name);
  assert.equal(drive(() => ({}), 120).full.length, 0, "two hours are too little to judge");
  // A limit raised an hour ago is judged on its own readings only.
  assert.equal(drive((m) => ({ swap: m < 60 ? 4095 : 8190, limit: m < 60 ? 4096 : 8192 }), 150).full.length, 0);
  const samples = Array.from({ length: 40 }, (_, i) => sampleFromPayload("azure", parseHeartbeatPayload(beat(START + i * 5 * MIN, {})))!);
  assert.equal(evaluateSwapLimit("azure", samples, START + 196 * MIN).length, 1);
  assert.deepEqual(evaluateSwapLimit("azure", samples, START + 12 * 60 * MIN), [], "a silent heartbeat describes the past");
});
