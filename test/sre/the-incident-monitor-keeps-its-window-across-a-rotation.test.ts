import assert from "node:assert/strict";
import { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { SERVE_MEMORY_HEADROOM_RULE_ID } from "#src/lib/incident-invariants.js";
import { createLiveLedgerTail } from "#src/lib/live-ledger-tail.js";
import { startIncidentInvariantsMonitor } from "#src/lib/serve.js";
import { withTempDir } from "#src/lib/tmp.js";

const BASE_MS = Date.UTC(2026, 9, 1, 0, 0, 0);
const MINUTE_MS = 60_000;
const row = (atMs: number, step: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ ts: new Date(atMs).toISOString(), step, ...extra }) + "\n";
const memory = (atMs: number, headroom: number): string =>
  row(atMs, "serve.memory", { headroom, rss_bytes: 1, limit_bytes: 2 });

/** What a rotation does to the live path: the kept rows go to a new file, which is renamed over the old one. */
function rotate(dir: string, path: string, kept: readonly string[]): void {
  const next = join(dir, "ledger.next");
  writeFileSync(next, kept.join(""));
  renameSync(next, path);
}

/** The real monitor on its default reader; each tick returns the rule names it wrote. */
function monitorOver(path: string) {
  let nowMs = BASE_MS;
  let tick: (() => void) | undefined;
  const written: Array<Record<string, unknown>> = [];
  const stop = startIncidentInvariantsMonitor(path, {
    clock: { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() },
    eventLoopLag: () => undefined,
    writeLedger: ((_: string, line: Record<string, unknown>) => { written.push(line); }) as never,
    setInterval: ((fn: () => void) => { tick = fn; return { unref() {} }; }) as never,
    clearInterval: (() => {}) as never,
  });
  return {
    stop,
    tickAt(atMs: number): Array<Record<string, unknown>> {
      nowMs = atMs;
      written.length = 0;
      tick!();
      return [...written];
    },
  };
}

const memoryFindings = (rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.filter((r) => r.name === SERVE_MEMORY_HEADROOM_RULE_ID).map((r) => String(r.message));

test("one low memory sample after a rotation raises no incident while the healthy samples before it are still in the window", async () => {
  await withTempDir("incident-window-rotation", (dir) => {
    const path = join(dir, "ledger.ndjson");
    writeFileSync(path, Array.from({ length: 10 }, (_, i) => memory(BASE_MS + i * 3 * MINUTE_MS, 0.6)).join(""));
    const monitor = monitorOver(path);
    assert.deepEqual(memoryFindings(monitor.tickAt(BASE_MS + 28 * MINUTE_MS)), []);

    rotate(dir, path, []);
    appendFileSync(path, memory(BASE_MS + 30 * MINUTE_MS, 0.01));
    assert.deepEqual(memoryFindings(monitor.tickAt(BASE_MS + 31 * MINUTE_MS)), [],
      "the rule asks for 54 minutes of low samples, and one is not that");
    monitor.stop();
  });
});

test("a memory shortage that lasts across rotations is still reported, with every sample counted once", async () => {
  await withTempDir("incident-window-shortage", (dir) => {
    const path = join(dir, "ledger.ndjson");
    writeFileSync(path, memory(BASE_MS, 0.01));
    const monitor = monitorOver(path);
    let last = memoryFindings(monitor.tickAt(BASE_MS));
    for (let i = 1; i <= 6; i++) {
      const at = BASE_MS + i * 3 * MINUTE_MS;
      const sample = memory(at, 0.01);
      appendFileSync(path, sample);
      // Every second rotation carries the newest sample over; the others archive it before the monitor has read it.
      rotate(dir, path, i % 2 === 0 ? [sample] : []);
      last = memoryFindings(monitor.tickAt(at + MINUTE_MS));
    }
    assert.equal(last.length, 1);
    assert.match(last[0], /over 7 sample\(s\)/);
    monitor.stop();
  });
});

test("a tail that keeps its window drops it when the file is deleted, and one that does not still starts over at a rotation", async () => {
  await withTempDir("tail-window-delete", (dir) => {
    const path = join(dir, "ledger.ndjson");
    const steps = (rows: ReadonlyArray<Record<string, unknown>>) => rows.map((r) => r.step);
    const keeping = createLiveLedgerTail(path, 60 * MINUTE_MS, { keepAcrossRotation: true });
    const plain = createLiveLedgerTail(path, 60 * MINUTE_MS);
    writeFileSync(path, row(BASE_MS, "first"));
    assert.deepEqual([steps(keeping(BASE_MS)), steps(plain(BASE_MS))], [["first"], ["first"]]);

    appendFileSync(path, row(BASE_MS + 1, "late"));
    rotate(dir, path, [row(BASE_MS + 2, "note")]);
    assert.deepEqual(steps(keeping(BASE_MS + 3)), ["first", "late", "note"], "a row written after the last read is not lost");
    assert.deepEqual(steps(plain(BASE_MS + 3)), ["note"]);
    assert.deepEqual(steps(keeping(BASE_MS + 60 * MINUTE_MS + 1)), ["note"], "a kept row still leaves with its window");

    rmSync(path);
    assert.deepEqual(keeping(BASE_MS + 4), []);
    writeFileSync(path, row(BASE_MS + 5, "again"));
    assert.deepEqual(steps(keeping(BASE_MS + 6)), ["again"]);
  });
});
