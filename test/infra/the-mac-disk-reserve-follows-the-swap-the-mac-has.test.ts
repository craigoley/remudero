/**
 * W1-T19173: the disk a Mac author run keeps free for macOS is the swap that Mac has, so swap can double. The fixed 10 GiB
 * refused two finished changes on 2026-12-26 with 9 to 10 GiB free and 5 GiB of swap.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore The author admission module has no declaration file.
import * as admission from "#scripts/lib/mac-author-admission.mjs";

const GiB = 1024 ** 3;
type Reserve = { bytes: number; basis: string };
type Admission = { state: string; minimumFreeBytes: number; reasons: string[]; reserve?: Record<string, unknown> };
type Memory = { swapTotal: () => number | null; sample: (growth: number) => unknown };
const lib = admission as unknown as {
  guardedAuthorEntry: (argv: string[], options: object) => number;
  macAuthorReserveBytes: (workload: object) => Reserve;
  macAuthorMemorySeams: (options: object) => Memory;
  macAuthorRefusalReport: (stage: string, admission: unknown) => { summary: { reserve: Record<string, unknown> }; lines: string[] };
  readMacAuthorAdmission: (root: string, options?: object) => Admission;
  MacAuthorCapacityRefusal: new (stage: string, admission: object) => Error & { admission: Admission };
};

const VM_STAT = "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 400000.\nPages inactive: 400000.\n" +
  "Swapins: 0.\nSwapouts: 0.\n";
/** One Mac: `free` disk bytes, and the text `vm.swapusage` prints (undefined: the read fails). Every host read is faked. */
function mac(free: number, swapusage: string | undefined) {
  const reads: string[] = [];
  const spawn = (file: string, args: string[]) => {
    const name = args.at(-1) ?? file;
    reads.push(name);
    if (name === "vm.swapusage") return swapusage === undefined ? { status: 1, stdout: "" } : { status: 0, stdout: swapusage };
    return { status: 0, stdout: file.endsWith("vm_stat") ? VM_STAT : "1\n" };
  };
  const statfs = () => ({ bavail: free, bsize: 1 });
  const readAdmission = (root: string, options: object = {}) =>
    lib.readMacAuthorAdmission(root, { ...options, platform: "darwin", scratch: "/scratch", statfs, spawn });
  const memory = lib.macAuthorMemorySeams({ spawn, statfs, wait: () => {}, now: () => 0 });
  let refused: Admission | undefined;
  const enter = (work: (host: { admitHost: (stage: string, workload?: object) => Admission }) => void = () => {}) =>
    lib.guardedAuthorEntry([], { root: "/w", readAdmission, memory, reportRefusal: (_root: string, admission: Admission) => { refused = admission; },
      runAuthor: (_argv: string[], host: { admitHost: (stage: string, workload?: object) => Admission }) => { work(host); return 0; } });
  return { enter, reads, refused: () => refused };
}
const swap = (gib: number) => `total = ${gib * 1024}.00M  used = 0.00M  free = ${gib * 1024}.00M  (encrypted)\n`;

test("W1-T19173 criterion 1: with 5 GiB of swap the entry needs 5.5 GiB free", () => {
  assert.equal(mac(9 * GiB, swap(5)).enter(), 0, "9 GiB free is admitted");
  assert.equal(mac(5.5 * GiB, swap(5)).enter(), 0, "5.5 GiB is the exact bound");
  const short = mac(5.5 * GiB - 1, swap(5));
  assert.equal(short.enter(), 3);
  assert.deepEqual(short.refused()?.reasons,
    ["workspaceFreeBytes:below-measured-entry-reserve", "scratchFreeBytes:below-measured-entry-reserve"]);
  assert.equal(short.refused()?.minimumFreeBytes, 5.5 * GiB);
  // Each later stage reads the swap again, for its own reserve.
  const host = mac(9 * GiB, swap(5));
  host.enter(({ admitHost }) => assert.equal(admitHost("static-preflight", { selection: "plan-only", workers: 1 }).minimumFreeBytes, 5.5 * GiB));
});

test("W1-T19173 criterion 2: with no swap file the reserve leaves room for one", () => {
  assert.equal(lib.macAuthorReserveBytes({ stage: "entry", swapTotalBytes: 0 }).bytes, 1.5 * GiB);
  assert.equal(mac(1.5 * GiB, swap(0)).enter(), 0);
  assert.equal(mac(1.5 * GiB - 1, swap(0)).enter(), 3);
});

test("W1-T19173 criterion 3: a refusal names the swap size behind its reserve", () => {
  const short = mac(4 * GiB, swap(5));
  short.enter();
  const { summary, lines } = lib.macAuthorRefusalReport("entry", short.refused());
  assert.equal(summary.reserve.swapTotalBytes, 5 * GiB);
  assert.equal(summary.reserve.swapRead, true);
  assert.ok(lines.some((line) => line.includes(`on ${5 * GiB} bytes of swap`)), lines.join("\n"));
  const later = mac(9 * GiB, swap(5));
  assert.throws(() => later.enter(({ admitHost }) => { admitHost("affected-tests", { selection: "plan-only", workers: 16 }); }),
    (error: unknown) => error instanceof lib.MacAuthorCapacityRefusal && error.admission.reserve?.swapTotalBytes === 5 * GiB);
});

test("W1-T19173 criterion 4: swap that cannot be read keeps the 10 GiB floor", () => {
  for (const text of [undefined, "", "total = lots", "used = 1.00M  free = 1.00M"]) {
    const host = mac(10.5 * GiB - 1, text);
    assert.equal(host.enter(), 3, `${text}`);
    assert.ok(host.reads.includes("vm.swapusage"), "the swap was asked for");
    assert.equal(host.refused()?.minimumFreeBytes, 10.5 * GiB);
    assert.deepEqual([host.refused()?.reserve?.swapTotalBytes, host.refused()?.reserve?.swapRead], [null, false]);
    assert.ok(lib.macAuthorRefusalReport("entry", host.refused()).lines.some((line) => line.includes("swap not read")));
  }
  for (const swapTotalBytes of [undefined, null, -1, 1.5, Number.NaN])
    assert.equal(lib.macAuthorReserveBytes({ stage: "entry", swapTotalBytes }).bytes, 10.5 * GiB, `${swapTotalBytes}`);
});

test("W1-T19173 criterion 5: an unmeasured stage still needs 20 GiB", () => {
  for (const swapTotalBytes of [0, 5 * GiB, 64 * GiB]) {
    for (const workload of [{ stage: "affected-tests", selection: "full-fallback", workers: 1 }, { stage: "nobody-measured" }])
      assert.equal(lib.macAuthorReserveBytes({ ...workload, swapTotalBytes }).bytes, 20 * GiB);
  }
  assert.equal(lib.macAuthorReserveBytes({ stage: "entry", swapTotalBytes: 64 * GiB }).bytes, 20 * GiB, "and no reserve goes above it");
});
