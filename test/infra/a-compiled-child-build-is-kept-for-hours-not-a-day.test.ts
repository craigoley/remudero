/**
 * W1-T17929: a stored child-entry build is kept for three hours since its last use, not a day: one hour while less
 * than 20% of the store's disk is free and 15 minutes below 5%. The pass after every build reads the disk, applies
 * that window and records it. A tree that copied a build runs its own copy, so a drop never stops it, and a build a
 * live worktree runs stays however old it is. Decision record: docs/adr/0006-precompiled-daemon-child-entries.md.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { childEntryArgv } from "#src/lib/child-entry-argv.js";
import {
  buildIntoStore, pruneChildEntryStore, readDiskFreeShare, storeKeepWindow, STORE_IDLE_MS, type DiskFreeRead,
} from "#src/lib/child-entry-store.js";
import { fixedClock } from "#src/lib/clock.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const NAME = "check-proof-main";
const SOURCE = "src/check-proof-main.ts";
const MARKER = "W1-T17929-OWN-COPY";

type Row = Record<string, unknown>;
const record = (): { rows: Row[]; log: (step: string, extra?: Row) => void } => {
  const rows: Row[] = [];
  return { rows, log: (step, extra) => void rows.push({ step, ...extra }) };
};
const temp = (what: string): string => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17929-${what}-`));
const remove = (...dirs: string[]): void => dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
const hashOf = (c: string): string => c.repeat(64);

/** A stored build directory named `hash` whose last use was `ageMs` before NOW. */
function stored(store: string, hash: string, ageMs: number): void {
  mkdirSync(join(store, hash), { recursive: true });
  writeFileSync(join(store, hash, "manifest.json"), "{}");
  const at = new Date(NOW - ageMs);
  utimesSync(join(store, hash), at, at);
}

/** A tree carrying a build script, whose build the fake runner fails at the hash step: every call is one pass. */
function scriptOnlyTree(): string {
  const tree = temp("tree");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  writeFileSync(join(tree, "scripts", "build-child-entries.mjs"), "");
  return tree;
}
const noHash = async (): Promise<string> => "no hash here\n";

/** Runs one build pass (a build that fails at its hash step) and returns the retention row it recorded. */
async function pass(tree: string, store: string, diskFree?: DiskFreeRead): Promise<Row> {
  const r = record();
  const result = await buildIntoStore(tree, { storeRoot: store, log: r.log, runScript: noHash, clock: fixedClock(NOW), diskFree });
  assert.deepEqual(result, { kind: "failed", reason: "hash-unreadable" });
  const rows = r.rows.filter((row) => row.step === "child_entry.store_pruned");
  assert.equal(rows.length, 1, `the pass recorded one retention row: ${JSON.stringify(r.rows)}`);
  return rows[0]!;
}

test("W1-T17929: a stored build is dropped once nothing has used it for three hours", async () => {
  const store = temp("store");
  const tree = scriptOnlyTree();
  try {
    assert.equal(STORE_IDLE_MS, 3 * HOUR);
    const [justOver, justUnder, dayOld] = [hashOf("a"), hashOf("b"), hashOf("c")];
    stored(store, justOver, 3 * HOUR + MINUTE);
    stored(store, justUnder, 3 * HOUR - MINUTE);
    stored(store, dayOld, 23 * HOUR);
    assert.deepEqual(pruneChildEntryStore(store, { now: NOW }).sort(), [justOver, dayOld].sort(),
      "a build unused for just over three hours goes, as does one unused for 23 hours");
    assert.deepEqual(readdirSync(store), [justUnder], "one used inside the three hours stays");

    // The production pass after a build applies the same window on a roomy disk.
    stored(store, justOver, 3 * HOUR + MINUTE);
    const row = await pass(tree, store, () => 0.9);
    assert.deepEqual(row.removed, [justOver]);
    assert.equal(row.keepMs, 3 * HOUR);
    assert.deepEqual(readdirSync(store), [justUnder]);
  } finally { remove(store, tree); }
});

test("W1-T17929: the pass after a build reads the disk, applies that window and records it", async () => {
  const store = temp("store");
  const tree = scriptOnlyTree();
  const [m20, m90, h4] = [hashOf("d"), hashOf("e"), hashOf("f")];
  const fill = (): void => { stored(store, m20, 20 * MINUTE); stored(store, m90, 90 * MINUTE); stored(store, h4, 4 * HOUR); };
  try {
    const cases: Array<[number, string, number, string[]]> = [
      [0.5, "disk-roomy", 3 * HOUR, [h4]],
      [0.2, "disk-roomy", 3 * HOUR, [h4]],
      [0.19, "disk-free-below-20pct", HOUR, [m90, h4]],
      [0.05, "disk-free-below-20pct", HOUR, [m90, h4]],
      [0.03, "disk-free-below-5pct", 15 * MINUTE, [m20, m90, h4]],
    ];
    for (const [free, reason, keepMs, removed] of cases) {
      fill();
      const reads: string[] = [];
      const row = await pass(tree, store, (path) => { reads.push(path); return free; });
      assert.deepEqual(reads, [store], "the pass read the store's own disk once");
      assert.deepEqual({ ...row, removed: (row.removed as string[]).sort() },
        { step: "child_entry.store_pruned", reason, keepMs, freeShare: free, removed: removed.sort(), bytes: 2 * removed.length },
        `at ${free} free`);
    }

    // A pass that removes nothing still records the window it applied.
    remove(store);
    mkdirSync(store);
    stored(store, m20, 20 * MINUTE);
    assert.deepEqual(await pass(tree, store, () => 0.6),
      { step: "child_entry.store_pruned", reason: "disk-roomy", keepMs: 3 * HOUR, freeShare: 0.6, removed: [] });

    // The default reader is the real statfs of the store's filesystem.
    const st = statfsSync(store);
    const share = st.bavail / st.blocks;
    assert.ok(Math.abs((readDiskFreeShare(store) ?? -1) - share) < 0.01, "the default reads the store's disk");
    const real = await pass(tree, store);
    assert.ok(Math.abs((real.freeShare as number) - share) < 0.01, `recorded the real free share: ${JSON.stringify(real)}`);
    assert.equal(real.keepMs, storeKeepWindow(real.freeShare as number).keepMs);
    // No store directory yet: nothing to judge, so the default window applies and says why.
    assert.equal(readDiskFreeShare(join(store, "absent")), undefined);
    // Any other statfs error is not "no store": it reaches the pass, which ledgers it.
    writeFileSync(join(store, "a-file"), "");
    assert.throws(() => readDiskFreeShare(join(store, "a-file", "below")), /ENOTDIR/);
    rmSync(join(store, "a-file"));
    assert.deepEqual(storeKeepWindow(undefined), { keepMs: 3 * HOUR, reason: "disk-unread" });
    // A disk that cannot be read for another reason fails the pass, ledgered, and removes nothing.
    stored(store, h4, 4 * HOUR);
    const r = record();
    await buildIntoStore(tree, { storeRoot: store, log: r.log, runScript: noHash, clock: fixedClock(NOW),
      diskFree: () => { throw Object.assign(new Error("EIO"), { code: "EIO" }); } });
    assert.deepEqual(r.rows.map((row) => row.step), ["child_entry.store_build_failed", "child_entry.store_prune_failed"]);
    assert.ok(existsSync(join(store, h4)));
  } finally { remove(store, tree); }
});

/** A tree with the real build script and esbuild, whose check-proof entry prints a marker when it runs. */
function buildableTree(): string {
  const tree = temp("buildable");
  mkdirSync(join(tree, "scripts"), { recursive: true });
  mkdirSync(join(tree, "src"), { recursive: true });
  copyFileSync(join(REPO_ROOT, "scripts", "build-child-entries.mjs"), join(tree, "scripts", "build-child-entries.mjs"));
  for (const name of ["package.json", "package-lock.json"]) copyFileSync(join(REPO_ROOT, name), join(tree, name));
  writeFileSync(join(tree, SOURCE), `console.log(${JSON.stringify(MARKER)});\n`);
  writeFileSync(join(tree, "src", "run-task.ts"), 'export const fixture = "run-task";\n');
  writeFileSync(join(tree, "src", "run-child-main.ts"), 'export const fixture = "run-child";\n');
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"), "dir");
  return tree;
}

test("W1-T17929: a tree that copied a build keeps running it after the store drops that build", async () => {
  const main = buildableTree();
  const copied = buildableTree();
  const store = temp("store");
  try {
    const built = await buildIntoStore(main, { storeRoot: store, diskFree: () => 0.5 });
    assert.equal(built.kind, "built", `positive control: the build filled the store (${JSON.stringify(built)})`);
    const hash = (built as { hash: string }).hash;
    const first = childEntryArgv(copied, NAME, SOURCE, [], undefined, { root: store, daemonOwned: false });
    assert.equal(first.reason, "store-hit", "the tree copied the stored build");
    assert.equal(first.argv[0], join(copied, "dist", "child-entries", `${NAME}.mjs`), "it runs its own copy, never the store's");

    // The build ages past every window while the tree still runs it: a live worktree's build stays however old.
    const old = new Date(Date.now() - 30 * 24 * HOUR);
    utimesSync(join(store, hash), old, old);
    assert.deepEqual(pruneChildEntryStore(store, { liveTrees: [copied] }), [], "a build a live worktree runs is kept");
    assert.ok(existsSync(join(store, hash)));

    // Once no live worktree names it, four hours unused drops it; the tree that copied it still runs it.
    const fourHours = new Date(Date.now() - 4 * HOUR);
    utimesSync(join(store, hash), fourHours, fourHours);
    assert.deepEqual(pruneChildEntryStore(store), [hash], "the store dropped the build");
    assert.deepEqual(readdirSync(store), []);
    const after = childEntryArgv(copied, NAME, SOURCE, [], undefined, { root: store, daemonOwned: false });
    assert.equal(after.kind, "bundle");
    assert.equal(after.argv[0], first.argv[0], "the same copy in the tree");
    const ran = spawnSync(process.execPath, after.argv, { encoding: "utf8", cwd: tmpdir() });
    assert.equal(ran.status, 0, ran.stderr);
    assert.equal(ran.stdout.trim(), MARKER, "the tree's copy runs after the store dropped its source");
  } finally { remove(main, copied, store); }
});
