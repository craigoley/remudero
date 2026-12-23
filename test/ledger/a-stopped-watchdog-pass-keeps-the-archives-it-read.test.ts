import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import {
  DRAIN_MEMO_FILENAME, DRAIN_MEMO_SAVE_EVERY_MS, DRAIN_MEMO_VERSION, DRAIN_READ_STOP_AFTER_MS, PROGRESS_WATCHDOG_DRAIN_STEPS,
  readProgressWatchdogDrain, readProgressWatchdogDrainRows,
} from "#src/lib/progress-watchdog-drain-memo.js";
import { readLedgerUnionRecordsSync, realLedgerFs, type LedgerGrepFsDeps } from "#src/lib/ledger-union.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ARCHIVES = 6;
const archive = (day: number): string => `ledger.2026-01-0${day}T00-00-00-000Z.ndjson.gz`;

/** Six archives with one build each, and a live file whose newest progress is one minute old. */
function fixture(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t18334-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (let day = 1; day <= ARCHIVES; day++) {
    writeFileSync(join(dir, archive(day)), gzipSync(`${JSON.stringify(
      { ts: `2026-01-0${day}T01:00:00.000Z`, step: "implement.done", run_id: `r${day}`, worker_duration_ms: day * 600_000 })}\n`));
  }
  writeFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: new Date(Date.now() - 60_000).toISOString(), step: "sweep.pass", enumerated: 3 })}\n`);
  return dir;
}

const memoFile = (dir: string): string => join(dir, DRAIN_MEMO_FILENAME);
const remembered = (dir: string): string[] =>
  Object.keys((JSON.parse(readFileSync(memoFile(dir), "utf8")) as { entries: Record<string, unknown> }).entries).map((path) => basename(path)).sort();
const wholeRead = (dir: string): Array<Record<string, unknown>> => readLedgerUnionRecordsSync(dir, { step: [...PROGRESS_WATCHDOG_DRAIN_STEPS] }).rows;

function counting(onRead: (name: string) => void = () => {}): { fs: LedgerGrepFsDeps; reads: string[] } {
  const reads: string[] = [];
  return { reads, fs: { ...realLedgerFs, readFileSync: (path) => {
    if (path.endsWith(".gz")) { reads.push(basename(path)); onRead(basename(path)); }
    return realLedgerFs.readFileSync(path);
  } } };
}

test("W1-T18334 criterion 1: a pass killed partway is taken up where its last save left it", (t) => {
  const dir = fixture(t);
  // A real process, killed with no chance to clean up as it opens the fifth archive. Its clock moves one save interval per reading.
  const code = `
    import { readProgressWatchdogDrain, DRAIN_MEMO_SAVE_EVERY_MS } from "#src/lib/progress-watchdog-drain-memo.js";
    import { realLedgerFs } from "#src/lib/ledger-union.js";
    let clock = 0, opened = 0;
    const fs = { ...realLedgerFs, readFileSync: (path) => {
      if (path.endsWith(".gz") && ++opened === 5) process.kill(process.pid, "SIGKILL");
      return realLedgerFs.readFileSync(path);
    } };
    readProgressWatchdogDrain(${JSON.stringify(dir)}, undefined, fs, undefined, () => (clock += DRAIN_MEMO_SAVE_EVERY_MS));`;
  const killed = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 });
  assert.equal(killed.signal, "SIGKILL", killed.stderr);
  assert.ok(existsSync(memoFile(dir)), "the killed pass left a memo");
  const kept = remembered(dir);
  assert.equal(kept.length, 4, "every archive read before the kill was saved");

  const second = counting();
  assert.deepEqual(readProgressWatchdogDrainRows(dir, second.fs), wholeRead(dir));
  assert.equal(second.reads.length, ARCHIVES - 4);
  assert.deepEqual([...second.reads, ...kept].sort(), Array.from({ length: ARCHIVES }, (_, i) => archive(i + 1)), "only the archives left over are read");
});

test("W1-T18334 criterion 2: past its deadline a pass reads one more archive and counts the rest as unread", (t) => {
  const dir = fixture(t);
  const late = { nowMs: () => DRAIN_READ_STOP_AFTER_MS, stopAtMs: DRAIN_READ_STOP_AFTER_MS };
  for (let pass = 1; pass <= ARCHIVES; pass++) {
    const read = counting();
    const drain = readProgressWatchdogDrain(dir, late, read.fs);
    assert.equal(read.reads.length, 1, `pass ${pass} reads one archive`);
    assert.equal(drain.unreadArchives, ARCHIVES - pass);
    assert.equal(remembered(dir).length, pass);
  }
  const done = counting();
  assert.deepEqual(readProgressWatchdogDrain(dir, late, done.fs), { rows: wholeRead(dir), unreadArchives: 0 });
  assert.deepEqual(done.reads, []);
});

test("W1-T18334 criterion 3: the verdict is printed while archives are unread, and names them in place of a drain wait", (t) => {
  const dir = fixture(t);
  const preload = join(dir, "late.mjs");
  writeFileSync(preload, "const real = process.uptime.bind(process); process.uptime = () => real() + Number(process.env.W1_T18334_LATE_S);\n");
  const verdict = (lateS: number): Record<string, unknown> => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "--import", preload, join(REPO_ROOT, "src", "run-task.ts"),
      "progress-watchdog", "--json", "--state-root", dir], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, RMD_SELF_SYNC_DONE: "1", W1_T18334_LATE_S: String(lateS) } });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout.trim().split("\n").pop()!) as Record<string, unknown>;
  };
  const unfinished = verdict(DRAIN_READ_STOP_AFTER_MS / 1000);
  assert.equal(unfinished.drainWaitSource, "archives_unread");
  assert.equal(unfinished.drainArchivesUnread, ARCHIVES - 1);
  assert.ok(!("drainWaitS" in unfinished), "no wait is predicted from part of the history");
  readProgressWatchdogDrainRows(dir);
  const finished = verdict(0);
  assert.equal(finished.drainWaitSource, "observed");
  assert.equal(typeof finished.drainWaitS, "number");
  assert.ok(!("drainArchivesUnread" in finished));
  assert.equal(typeof finished.state, "string");
  assert.deepEqual([unfinished.state, unfinished.action], [finished.state, finished.action], "the verdict itself does not wait for the archives");
});

test("W1-T18334 criterion 4: invariant:a-save-never-shrinks-the-memo: a save keeps what another process stored meanwhile", (t) => {
  const dir = fixture(t);
  readProgressWatchdogDrainRows(dir);
  const full = readFileSync(memoFile(dir), "utf8");
  const only = (day: number): string => {
    const memo = JSON.parse(full) as { entries: Record<string, unknown> };
    memo.entries = Object.fromEntries(Object.entries(memo.entries).filter(([path]) => basename(path) === archive(day)));
    return JSON.stringify(memo);
  };
  // This pass starts from an empty memo. While it reads its first archive, another process stores the last one.
  writeFileSync(memoFile(dir), JSON.stringify({ version: DRAIN_MEMO_VERSION, steps: PROGRESS_WATCHDOG_DRAIN_STEPS, entries: {} }));
  let clock = 0;
  const seen: number[] = [];
  const read = counting(() => {
    if (seen.length === 0) writeFileSync(memoFile(dir), only(ARCHIVES));
    seen.push(remembered(dir).length);
  });
  const rows = readProgressWatchdogDrain(dir, undefined, read.fs, undefined, () => (clock += DRAIN_MEMO_SAVE_EVERY_MS)).rows;
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6], "each save adds to the archive the other process stored");
  assert.deepEqual(rows, wholeRead(dir));
  // An archive that changed since is read again, whoever stored it.
  utimesSync(join(dir, archive(2)), new Date("2026-02-01T00:00:00Z"), new Date("2026-02-01T00:00:00Z"));
  const changed = counting();
  assert.deepEqual(readProgressWatchdogDrainRows(dir, changed.fs), wholeRead(dir));
  assert.deepEqual(changed.reads, [archive(2)]);
});
