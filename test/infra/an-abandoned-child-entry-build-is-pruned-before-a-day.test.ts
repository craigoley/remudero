/**
 * W1-T14399: a child-entry build directory names its builder (pid, process start, host). A builder killed mid-build
 * never runs the finally that removes its directory; the next prune removes it at once instead of after 24 hours.
 * A directory whose builder still runs, or whose builder cannot be read, keeps the idle window.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { builderTag, pruneChildEntryStore, readProcStat, type ProcStatRead } from "#src/lib/child-entry-store.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const DEAD_PID = 999_991;
const OTHER_PID = 424_242;

/** A /proc/<pid>/stat line whose field 22 (starttime) is `start`. */
const statLine = (pid: number, start: string): string =>
  `${pid} (node worker) S ${Array.from({ length: 18 }, (_, i) => String(i + 1)).join(" ")} ${start} 0 0`;

/** This process runs with start 1000, OTHER_PID with start 2000, DEAD_PID has no entry. */
const procStat: ProcStatRead = (pid) => {
  if (pid === process.pid) return statLine(pid, "1000");
  if (pid === OTHER_PID) return statLine(pid, "2000");
  return null;
};

function store(): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}child-entry-prune-`));
}

/** A fresh `.build-` directory named after `tag`, holding `bytes` bytes. */
function buildDir(root: string, tag: string | undefined, bytes = 4096): string {
  const dir = mkdtempSync(join(root, `.build-${"a".repeat(12)}-${tag ? `${tag}-` : ""}`));
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "entry.js"), "x".repeat(bytes));
  return dir.slice(root.length + 1);
}

test("W1-T14399 criterion 1: a .build- directory whose builder process has exited is pruned on the next prune, well inside 24 h", () => {
  const root = store();
  try {
    const dead = buildDir(root, builderTag(() => statLine(DEAD_PID, "1500"), DEAD_PID), 4096);
    const reused = buildDir(root, builderTag(() => statLine(OTHER_PID, "1999"), OTHER_PID), 2048); // the pid now runs another process
    const bytes = { removed: 0 };
    const removed = pruneChildEntryStore(root, { procStat, bytes });
    assert.deepEqual(removed.sort(), [dead, reused].sort(), "both abandoned builds go though each is seconds old");
    assert.deepEqual(readdirSync(root), []);
    assert.equal(bytes.removed, 4096 + 2048, "the removed bytes are counted");
    // The real reader: a pid with no /proc entry reads as gone (null), never as an unknown state.
    assert.equal(readProcStat(DEAD_PID), null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T14399 criterion 2: invariant:live-build-kept — a .build- directory whose builder still runs, or whose builder can't be read, is kept", () => {
  const root = store();
  try {
    const running = buildDir(root, builderTag(procStat, process.pid));
    const otherHost = buildDir(root, builderTag(() => statLine(DEAD_PID, "1"), DEAD_PID, "another-host"));
    const untagged = buildDir(root, undefined);
    const unreadable = buildDir(root, builderTag(() => statLine(OTHER_PID, "2000"), OTHER_PID));
    const kept = [running, otherHost, untagged, unreadable].sort();

    const noRead: ProcStatRead = (pid) => (pid === process.pid ? statLine(pid, "1000") : undefined);
    assert.deepEqual(pruneChildEntryStore(root, { procStat: noRead }), [], "an unreadable builder keeps the idle window");
    assert.deepEqual(pruneChildEntryStore(root, { procStat }).filter((n) => kept.includes(n) && n !== unreadable), [],
      "a running builder, another host's builder and an untagged build are kept");
    const noProc: ProcStatRead = () => null;
    const dead = buildDir(root, builderTag(() => statLine(DEAD_PID, "1500"), DEAD_PID));
    assert.deepEqual(pruneChildEntryStore(root, { procStat: noProc }), [], "where this process's own /proc entry is missing, nothing is judged gone");
    assert.ok(readdirSync(root).includes(dead));
    assert.ok(readdirSync(root).includes(running), "the running builder's directory stays");
    // Past the idle window every build without a running builder goes, as before.
    assert.ok(!pruneChildEntryStore(root, { procStat, now: 4_102_444_800_000 /* 2100, past every idle window */ }).includes(running));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
