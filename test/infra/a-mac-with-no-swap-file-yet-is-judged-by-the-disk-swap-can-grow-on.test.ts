import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { judgeMacAuthorMemory, macAuthorMemoryNeed, MAC_FOCUSED_LIMITS, readMacMemorySample } from "#scripts/lib/mac-author-admission.mjs";

const need = macAuthorMemoryNeed({ stage: "entry" });
const pages = 508_282;
const vm = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 1.
Pages inactive: ${pages - 1}.
Swapins: 100.
Swapouts: 200.
`;

test("W1-T16750 criterion 1: the first measured Mac author stage can start after boot with room for swap to grow", () => {
  const options = {
    now: () => 0,
    spawn: (_file: string, args: string[]) => ({
      status: 0,
      stdout: args.length === 0 ? vm : args.includes("vm.swapusage") ? "total = 0.00M  used = 0.00M  free = 0.00M" : "1",
    }),
    statfs: (path: string) => {
      assert.equal(path, "/System/Volumes/VM");
      return { bavail: 27_397_332_992 / 4096, bsize: 4096 };
    },
    swapGrowthBytes: need.swapGrowthBytes,
  };
  const sample = readMacMemorySample(options);
  assert.equal(sample.freePlusInactiveBytesApprox, 8_327_692_288);
  assert.equal(sample.swapFreeBytes, 0);
  assert.equal(sample.swapVolumeFreeBytes, 27_397_332_992);
  assert.deepEqual(judgeMacAuthorMemory(need, [sample]).reasons, []);
  const fallback = readMacMemorySample({ ...options, statfs: (path: string) => {
    if (path === "/System/Volumes/VM") throw Object.assign(new Error("absent VM volume"), { code: "ENOENT" });
    assert.equal(path, "/");
    return { bavail: 100_000, bsize: 4096 };
  } });
  assert.equal(fallback.swapVolumeFreeBytes, 409_600_000);
  const unreadable = readMacMemorySample({ ...options, statfs: () => {
    throw Object.assign(new Error("unreadable VM volume"), { code: "EACCES" });
  } });
  assert.deepEqual(judgeMacAuthorMemory(need, [unreadable]).reasons, ["swap:below-measured-growth"]);
  const malformed = readMacMemorySample({ ...options, statfs: () => ({ bavail: -1, bsize: 4096 }) });
  assert.equal(malformed.swapVolumeFreeBytes, null);
});

function window(pressure: string, extra: object = {}) {
  return Array.from({ length: MAC_FOCUSED_LIMITS.sampleCount }, (_, i) => ({
    at: i * MAC_FOCUSED_LIMITS.sampleIntervalMs,
    pressure, pageBytes: 16384, freePlusInactiveBytesApprox: pages * 16384, swapins: 100, swapouts: 200,
    swapFreeBytes: 10, ...extra,
  }));
}

test("W1-T16750 criterion 2: normal and warning pressure require enough measured swap headroom", () => {
  const volumeDeficit = need.swapGrowthBytes - 10;
  for (const pressure of ["normal", "warning"]) {
    for (const unavailable of [null, NaN, -1, volumeDeficit - 1]) {
      const result = judgeMacAuthorMemory(need, window(pressure, { swapVolumeFreeBytes: unavailable }));
      assert.equal(result.admit, false);
      assert.deepEqual(result.reasons, ["swap:below-measured-growth"]);
    }
    assert.equal(judgeMacAuthorMemory(need, window(pressure, { swapVolumeFreeBytes: volumeDeficit })).admit, true);
  }
});

test("W1-T16750 criterion 3: available swap disk does not replace the pressure or free-plus-inactive checks", () => {
  const plentiful = { swapVolumeFreeBytes: 27_397_332_992 };
  assert.deepEqual(judgeMacAuthorMemory(need, window("critical", plentiful)).reasons, ["pressure:critical"]);
  assert.deepEqual(judgeMacAuthorMemory(need, window("normal", { ...plentiful, freePlusInactiveBytesApprox: 0 })).reasons,
    ["memory:below-measured-peak"]);
  assert.deepEqual(judgeMacAuthorMemory(need, window("warning", { ...plentiful, freePlusInactiveBytesApprox: need.peakBytes })).reasons,
    ["memory:below-measured-peak-and-reserve"]);
});
