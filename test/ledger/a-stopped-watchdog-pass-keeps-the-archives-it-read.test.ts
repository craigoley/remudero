import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import {
  DRAIN_MEMO_FILENAME, DRAIN_MEMO_SAVE_EVERY_MS, DRAIN_MEMO_VERSION, DRAIN_READ_STOP_AFTER_MS, FIX_ROUND_SAMPLES, FIX_ROUND_WINDOW_MS,
  PROGRESS_WATCHDOG_DRAIN_STEPS, readProgressWatchdogDrain, readProgressWatchdogDrainRows, readRecentFixRounds,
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

test("W1-T18334 criterion 5: a line that names none of the steps is not parsed", (t) => {
  const dir = fixture(t);
  const other = Array.from({ length: 50 }, (_, i) => JSON.stringify({ ts: "2026-01-07T01:00:00.000Z", step: "sweep.disposed", n: i }));
  const wanted = ["verdict", "implement.done"].map((step) => JSON.stringify({ ts: "2026-01-07T02:00:00.000Z", step, run_id: `é-${step}` }));
  const named = JSON.stringify({ ts: "2026-01-07T03:00:00.000Z", step: "fix.done", next: "verdict" });
  // No newline ends the file, and one damaged line names a step.
  writeFileSync(join(dir, archive(7)), gzipSync([wanted[0], ...other, named, '{"step":"verdict", torn', wanted[1]].join("\n")));
  const expected = wholeRead(dir);
  const parse = JSON.parse;
  const parsed: string[] = [];
  JSON.parse = (text, reviver) => { parsed.push(String(text)); return parse(text, reviver) as unknown; };
  let rows: Array<Record<string, unknown>>;
  try {
    rows = readProgressWatchdogDrainRows(dir);
  } finally {
    JSON.parse = parse;
  }
  assert.deepEqual(rows, expected);
  assert.ok(parsed.includes(wanted[0]!), "the count sees the parses");
  assert.deepEqual(parsed.filter((text) => text.includes("sweep.disposed")), []);
});

test("W1-T18334 criterion 6: a memo from before fix rounds joined it, or from while they were in it, is not read again", (t) => {
  const dir = fixture(t);
  readProgressWatchdogDrainRows(dir);
  const memo = JSON.parse(readFileSync(memoFile(dir), "utf8")) as { version: string; steps: string[]; entries: Record<string, { rows: unknown[] }> };
  const again = (version: string, steps: readonly string[], fixRound: boolean): string[] => {
    const entries = structuredClone(memo.entries);
    if (fixRound) for (const entry of Object.values(entries)) entry.rows.push({ ts: "2026-01-01T05:00:00.000Z", step: "fix.done" });
    writeFileSync(memoFile(dir), JSON.stringify({ version, steps, entries }));
    writeFileSync(join(dir, archive(7)), gzipSync(`${JSON.stringify({ ts: "2026-01-07T01:00:00.000Z", step: "verdict", run_id: "new" })}\n`));
    const read = counting();
    assert.deepEqual(readProgressWatchdogDrainRows(dir, read.fs), wholeRead(dir));
    assert.ok(!readFileSync(memoFile(dir), "utf8").includes("fix.done"), "the saved memo holds only the steps it names");
    return read.reads;
  };
  const four = ["implement.done", "verdict", "run.freshness_handoff", "worker.recycle_yield"];
  const five = ["implement.done", "fix.done", "verdict", "run.freshness_handoff", "worker.recycle_yield"];
  assert.deepEqual(again("w1-t14920.2", four, false), [archive(7)], "only the archive written since is read");
  assert.deepEqual(again("w1-t18169.1", five, true), [archive(7)]);
  assert.equal(again("w1-t14920.2", four.slice(1), false).length, ARCHIVES + 1, "a memo that lacks a step is no memo");
  assert.equal(again("unknown", five, true).length, ARCHIVES + 1);
});

test("W1-T18334 criterion 7: fix rounds are read newest first until there are enough, and none from before the window", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t18334-fix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-01-20T00:00:00.000Z");
  const day = 24 * 3_600_000;
  const rounds = (n: number, atMs: number, extra: Record<string, unknown> = {}): string => Array.from({ length: n }, (_, i) => JSON.stringify(
    { ts: new Date(atMs + i).toISOString(), step: "fix.done", worker_duration_ms: 60_000, branch_claim_run_id: `d:fix-claim:1:${atMs + i - 90_000}`, ...extra })).join("\n") + "\n";
  const put = (atMs: number, text: string): string => {
    const name = `ledger.${new Date(atMs).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;
    writeFileSync(join(dir, name), gzipSync(text));
    return name;
  };
  const half = FIX_ROUND_SAMPLES / 2;
  put(nowMs - FIX_ROUND_WINDOW_MS - day, rounds(30, nowMs - FIX_ROUND_WINDOW_MS - 2 * day));
  const third = put(nowMs - 3 * day, rounds(half, nowMs - 4 * day));
  const second = put(nowMs - 2 * day, rounds(half, nowMs - 3 * day));
  const first = put(nowMs - day, rounds(half, nowMs - 2 * day, { worker_duration_ms: undefined }));
  writeFileSync(join(dir, "ledger.ndjson"), rounds(half, nowMs - 1000));
  const busy = counting();
  assert.equal(readRecentFixRounds(dir, nowMs, busy.fs).filter((row) => row.worker_duration_ms === 60_000).length, FIX_ROUND_SAMPLES);
  assert.deepEqual(busy.reads, [first, second], "a round without a measurable length does not count, and the rest stays closed");
  writeFileSync(join(dir, "ledger.ndjson"), "");
  const quiet = counting();
  assert.equal(readRecentFixRounds(dir, nowMs, quiet.fs).length, 3 * half, "every round in the window, none from before it");
  assert.deepEqual(quiet.reads, [first, second, third]);
});
