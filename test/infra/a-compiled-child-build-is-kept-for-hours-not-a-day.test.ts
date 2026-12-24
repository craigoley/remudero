/**
 * On 2026-12-22 seven instances' child-entry stores held 20.7 GiB of the Azure host's data disk, all built within the
 * 24-hour window they were kept for: every core revision is about 105 MB, once per instance. A stored build is a copy
 * source that can be rebuilt, so it is kept for hours after its last use, and for less while the disk is short.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  buildIntoStore, pruneChildEntryStore, STORE_IDLE_MS, storeIdleMs, type RunBuildScript,
} from "#src/lib/child-entry-store.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-22T16:00:00Z");
const hash = (c: string): string => c.repeat(64);

/** A store holding one build per entry of `ages`, each last used that many minutes before NOW. */
function fixture(t: { after: (fn: () => void) => void }, ages: Record<string, number>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}child-entry-window-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "child-entries");
  for (const [c, minutes] of Object.entries(ages)) {
    mkdirSync(join(store, hash(c)), { recursive: true });
    writeFileSync(join(store, hash(c), "entry.mjs"), "x".repeat(1024));
    const used = new Date(NOW - minutes * MINUTE);
    utimesSync(join(store, hash(c)), used, used);
  }
  return { root, store };
}

/** A tree whose build fails after its hash is read, so the call ends in the retention pass and stores nothing. */
function failingTree(root: string): { tree: string; runScript: RunBuildScript } {
  const tree = join(root, "tree");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  writeFileSync(join(tree, "scripts", "build-child-entries.mjs"), "");
  return { tree, runScript: async () => "no hash here\n" };
}

test("W1-T17929: a stored build is dropped once nothing has used it for three hours", (t) => {
  const { store } = fixture(t, { a: 5, b: 179, c: 181, d: 23 * 60 });
  assert.equal(STORE_IDLE_MS, 180 * MINUTE);
  assert.deepEqual(pruneChildEntryStore(store, { now: NOW }).sort(), [hash("c"), hash("d")]);
  assert.deepEqual(readdirSync(store).sort(), [hash("a"), hash("b")]);
});

test("W1-T17929: the build a live worktree runs is kept however long ago it was stored", (t) => {
  const { root, store } = fixture(t, { a: 23 * 60, b: 23 * 60 });
  const live = join(root, "live");
  mkdirSync(join(live, "dist", "child-entries"), { recursive: true });
  writeFileSync(join(live, "dist", "child-entries", "manifest.json"), JSON.stringify({ sourceHash: hash("a") }));
  assert.deepEqual(pruneChildEntryStore(store, { now: NOW, liveTrees: [live], idleMs: 15 * MINUTE }), [hash("b")]);
  assert.ok(existsSync(join(store, hash("a"))));
});

test("W1-T17929: the window shortens as the store's disk fills", (t) => {
  const { store } = fixture(t, { a: 5 });
  const minutesAt = (share: number) => storeIdleMs(store, () => share) / MINUTE;
  assert.deepEqual([0.5, 0.25, 0.249, 0.05, 0.049, 0].map(minutesAt), [180, 180, 60, 60, 15, 15]);
  // The real reading is the free share of the disk that holds the store.
  const { bavail, blocks } = statfsSync(store);
  assert.equal(storeIdleMs(store), storeIdleMs(store, () => bavail / blocks));
});

test("W1-T17929: the pass after a build reads the disk, applies that window and records it", async (t) => {
  const { root, store } = fixture(t, { a: 5, b: 20, c: 90, d: 200 });
  const { tree, runScript } = failingTree(root);
  const clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };
  const rows: [string, Record<string, unknown> | undefined][] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push([step, extra]); };
  const asked: string[] = [];
  const pass = (share: number) => buildIntoStore(tree, { storeRoot: store, runScript, clock, log, freeShare: (path) => { asked.push(path); return share; } });

  for (const share of [0.5, 0.1, 0.03]) assert.equal((await pass(share)).kind, "failed");
  assert.deepEqual(asked, [store, store, store]);
  assert.deepEqual(readdirSync(store), [hash("a")]);
  assert.deepEqual(rows.filter(([step]) => step === "child_entry.store_pruned").map(([, extra]) => extra), [
    { removed: [hash("d")], idle_ms: STORE_IDLE_MS, bytes: 1024 },
    { removed: [hash("c")], idle_ms: 60 * MINUTE, bytes: 1024 },
    { removed: [hash("b")], idle_ms: 15 * MINUTE, bytes: 1024 },
  ]);
});
