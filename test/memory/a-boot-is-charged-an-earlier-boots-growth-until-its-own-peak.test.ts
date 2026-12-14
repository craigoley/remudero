/**
 * W1-T16892: a boot is charged an earlier boot's growth only until that boot's own peak.
 *
 * OBSERVED 2026-12-14 15:15Z on core: the boot-phase tail paired the largest growth of 91 earlier boots (+6,714 MiB, a
 * boot that peaked 74 min in) with the longest time to peak of a DIFFERENT boot (23,111 s), so every boot for 6.4 h was
 * charged a 4.9 GB tail and the shared projection held review width at 1 while MemAvailable read 11-12 GB. The fixture
 * is a cut of that store: two spike boots, a long slow boot and ordinary boots.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { BootGrowth, FootprintSample } from "#src/lib/daemon-footprint.js";
import { bootPhaseOf } from "#src/lib/host-memory-shadow.js";

const MIB = 1024 * 1024;
const MIN = 60_000;
const BOOT = Date.parse("2026-12-14T14:46:34Z");
const boot = (hoursBefore: number, firstMib: number, peakMib: number, peakMin: number): BootGrowth => ({
  boot: BOOT - hoursBefore * 3_600_000, first_bytes: firstMib * MIB, peak_bytes: peakMib * MIB, peak_uptime_ms: peakMin * MIN,
});
const EARLIER: BootGrowth[] = [
  boot(51, 2617, 9320, 74), // spike: +6,703 by 74 min
  boot(44, 2511, 9226, 57), // spike: +6,715 by 57 min
  boot(20, 2317, 4675, 385), // long slow boot: +2,358 by 385 min
  boot(12, 2541, 4673, 162), // +2,132 by 162 min
  boot(5, 2757, 5012, 158), // +2,255 by 158 min
  boot(30, 2510, 3511, 17), // +1,001 by 17 min
];

function phaseAt(uptimeMin: number, currentMib = 2340) {
  const now = BOOT + uptimeMin * MIN;
  const own: BootGrowth = { boot: BOOT, first_bytes: 2340 * MIB, peak_bytes: currentMib * MIB, peak_uptime_ms: uptimeMin * MIN };
  const samples: FootprintSample[] = [{ at: now, bytes: currentMib * MIB, pid: 123, boot: BOOT }];
  return bootPhaseOf({ samples, boots: [...EARLIER, own] }, now, currentMib);
}

test("W1-T16892 criterion 1: inside a spike boot's own time to peak, its growth is charged in full", () => {
  const p = phaseAt(29);
  assert.equal(p.phase, "boot");
  if (p.phase !== "boot") return;
  assert.equal(Math.round(p.growthMib), 6715, "the largest growth among the boots that peaked after minute 29");
  assert.equal(p.earlierBoots, 5, "the boot that peaked at minute 17 no longer counts");
  assert.equal(p.basis, "boot-phase: 5 earlier boots, +6715 MiB by uptime 3420 s");
});

test("W1-T16892 criterion 2: past a spike boot's own peak, the spike is no longer paired with a slower boot's time", () => {
  const p = phaseAt(80);
  assert.equal(p.phase, "boot", "the slow boots still peak later than minute 80");
  if (p.phase !== "boot") return;
  assert.equal(Math.round(p.growthMib), 2358, "the largest growth among the boots still ahead, not the +6,715 spike");
  assert.equal(p.earlierBoots, 3);
  assert.equal(p.basis, "boot-phase: 3 earlier boots, +2358 MiB by uptime 23100 s");
  assert.equal(Math.round(p.typicalMib), 2255, "the median of the boots still ahead");

  // What this boot has already grown still comes off: 1,000 MiB grown leaves 1,358.
  const grown = phaseAt(80, 3340);
  assert.equal(grown.phase === "boot" ? Math.round(grown.growthMib) : -1, 1358);
});

test("W1-T16892 criterion 3: past every earlier boot's own peak the steady rule applies, as before", () => {
  const p = phaseAt(400);
  assert.equal(p.phase, "steady");
  assert.equal(p.phase === "steady" ? p.phaseBasis : "", "steady: uptime 24000 s is past the 23100 s its 6 earlier boot(s) peaked by");
});
