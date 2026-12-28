import assert from "node:assert/strict";
import { test } from "node:test";
import { sampleServeMemory, sampleServeMemorySliced, type HolderReading } from "#src/lib/serve-memory.js";

const GIB = 1024 ** 3;
const SWAP_KIB = Math.round(0.6 * GIB / 1024);
const usage = () => ({ rss: 3 * GIB, heapTotal: GIB, heapUsed: GIB / 2, external: 16 * 1024 ** 2, arrayBuffers: 1024 ** 2 });
const headroom = () => undefined;
const samplers = [sampleServeMemory, sampleServeMemorySliced];

test("W1-T10295: a swapped heap no longer drives unattributed bytes negative", async () => {
  const workerHeaps: HolderReading[] = [{ name: "worker-heap:views", kind: "worker-heap", entries: 1, bytes: 2.5 * GIB }];
  const readStatus = () => `Name:\tnode\nVmSwap:\t${SWAP_KIB} kB\n`;
  for (const sample of samplers) {
    const row = await sample([], { usage, headroom, workerHeaps, readStatus });
    const expected = SWAP_KIB * 1024 - GIB / 2 - usage().external;
    assert.ok(expected > 0);
    assert.equal(row.unattributed_bytes, expected, sample.name);
    assert.equal(row.unattributed_basis, "rss-plus-swap-less-committed-heaps-and-external");
  }
});

test("W1-T10295: the serve memory row carries its swap, and an unreadable status is not a zero", async () => {
  for (const sample of samplers) {
    const row = await sample([], { usage, headroom, readStatus: () => "VmSwap:\t123 kB\n" });
    assert.equal(row.swap_bytes, 123 * 1024, sample.name);
    const zero = await sample([], { usage, headroom, readStatus: () => "VmSwap:\t0 kB\n" });
    assert.equal(zero.swap_bytes, 0);
    assert.equal(zero.unattributed_bytes, usage().rss - usage().heapTotal - usage().external);

    const readStatus = () => { throw Object.assign(new Error("permission denied"), { code: "EACCES" }); };
    const unreadable = await sample([], { usage, headroom, readStatus });
    assert.equal(Object.hasOwn(unreadable, "swap_bytes"), false);
    assert.match(unreadable.swap_reason ?? "", /EACCES/);
    assert.equal(Object.hasOwn(unreadable, "unattributed_bytes"), false);
    assert.match(unreadable.unattributed_omitted ?? "", /EACCES/);

    const missing = await sample([], { usage, headroom, readStatus: () => "Name:\tnode\n" });
    assert.equal(Object.hasOwn(missing, "swap_bytes"), false);
    assert.match(missing.swap_reason ?? "", /VmSwap/);
    assert.equal(Object.hasOwn(missing, "unattributed_bytes"), false);
    assert.match(missing.unattributed_omitted ?? "", /VmSwap/);
  }
});

test("an unsized worker thread leaves the remainder absent and keeps its holder reading", async () => {
  const workerHeaps: HolderReading[] = [
    { name: "worker-heap:views", kind: "worker-heap", entries: 2, bytes: GIB, error: "one thread unsized: no answer" },
  ];
  const readStatus = () => `VmSwap:\t${SWAP_KIB} kB\n`;
  for (const sample of samplers) {
    const row = await sample([], { usage, headroom, workerHeaps, readStatus });
    assert.equal(row.swap_bytes, SWAP_KIB * 1024);
    assert.equal(Object.hasOwn(row, "unattributed_bytes"), false);
    assert.deepEqual(row.holders, workerHeaps);
    assert.match(row.unattributed_omitted ?? "", /worker-heap:views:one thread unsized: no answer/);
  }
});

test("an invalid worker heap byte count leaves the serve memory remainder absent", () => {
  const workerHeaps: HolderReading[] = [{ name: "worker-heap:views", kind: "worker-heap", entries: 1, bytes: NaN }];
  const row = sampleServeMemory([], { usage, headroom, workerHeaps, readStatus: () => "VmSwap:\t0 kB\n" });
  assert.equal(Object.hasOwn(row, "unattributed_bytes"), false);
  assert.equal(row.unattributed_omitted, "worker-heap-unread:worker-heap:views:non-finite byte count");
});
