import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { appendLiveLedgerRow } from "#scripts/lib/append-live-ledger-row.mjs";
import { realWriteAtomicIo } from "#src/lib/fs-race-safe.js";
import {
  LEDGER_APPEND_LOCK_MAX_WAIT_MS, appendLedger, ledgerAppendLockPath, rotateLedger, snapshotState,
} from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { repoRoot } from "#test/helpers/repo-root.js";

// @source-text-subject: deploy/*.sh — "no script appends to the live ledger directly" is a property of their text.

// ── W1-T206: the ledger is the provenance spine AND the dispatch breaker's backing store —
// these three tests are the proof the review round named for that task's remaining unmet
// criteria: a torn line must be COUNTED and SURFACED (not silently {}); N concurrent
// appenders must produce N well-formed lines with none lost or torn; a record too large for
// a single write(2) must still land as one readable line (or fail observably).

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const APPEND_WORKER = join(__dirname, "fixtures", "ledger-atomic", "append-worker.ts");

function tmpLedgerDir(): string {
  return mkdtempSync(join(tmpdir(), "rmd-ledger-atomic-"));
}

/** Spawn one real OS process running append-worker.ts against `ledgerPath`. Resolves on a
 *  clean (code 0) exit, rejects otherwise — never resolves early the way `spawnSync` run in
 *  a loop would (that serializes every "concurrent" appender, proving nothing). */
function spawnAppender(ledgerPath: string, workerIndex: number, payloadSize?: number): Promise<void> {
  const args = ["--import", "tsx", APPEND_WORKER, ledgerPath, String(workerIndex)];
  if (payloadSize) args.push(String(payloadSize));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: REPO_ROOT, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`append-worker ${workerIndex} exited ${code}: ${stderr}`));
    });
  });
}

test("readLedgerLines: a torn/unparseable line is COUNTED and SURFACED, not silently dropped into the void", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(
      ledgerPath,
      [
        JSON.stringify({ step: "run.start", task_id: "W1-T1" }),
        "{ this is not valid json at all",
        JSON.stringify({ step: "pr.opened", task_id: "W1-T1", pr_url: "https://github.com/o/r/pull/1" }),
      ].join("\n") + "\n",
    );

    const originalError = console.error;
    const logged: string[] = [];
    console.error = (msg: string) => logged.push(String(msg));
    let lines;
    try {
      lines = readLedgerLines(ledgerPath);
    } finally {
      console.error = originalError;
    }

    // COUNTED: a consumer with no stderr to watch can still tell a line was lost.
    assert.equal(lines.torn, 1, "the torn line is counted, not silently absorbed into an empty {}");
    // SURFACED: the valid lines are still there, untouched, and NO phantom {} stands in
    // for the lost one (the array has exactly 2 entries, not 3).
    assert.deepEqual(
      lines,
      [
        { step: "run.start", task_id: "W1-T1" },
        { step: "pr.opened", task_id: "W1-T1", pr_url: "https://github.com/o/r/pull/1" },
      ],
      "the torn line is dropped outright, never fabricated as a synthetic {} record",
    );
    // ALSO surfaced to a human watching stderr (belt and suspenders, not a replacement
    // for the programmatic `.torn` count above).
    assert.equal(logged.length, 1, "the torn line is also console.error-logged");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendLedger: N concurrent appenders (real OS processes) produce N well-formed lines, none lost, all valid JSON", async () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const N = 12;

    await Promise.all(Array.from({ length: N }, (_, i) => spawnAppender(ledgerPath, i)));

    const raw = readFileSync(ledgerPath, "utf8");
    const rawLines = raw.split("\n").filter((l) => l.trim().length > 0);

    // LINE COUNT: every appender's write landed -- none silently lost to a torn/overwritten
    // interleave, none merged into a neighbor's line.
    assert.equal(rawLines.length, N, `expected exactly ${N} lines, got ${rawLines.length}:\n${raw}`);

    // JSON-VALIDITY of EVERY line: no interleaved/torn line half-written by one appender and
    // half by another -- every single line parses clean.
    const parsed = rawLines.map((l, i) => {
      try {
        return JSON.parse(l) as Record<string, unknown>;
      } catch (e) {
        throw new Error(`line ${i} is not valid JSON: ${l}\n(${(e as Error).message})`);
      }
    });

    // Every worker index 0..N-1 appears EXACTLY once -- none lost, none duplicated by a
    // torn write that happened to reproduce another worker's bytes.
    const seenIndices = parsed.map((l) => l.worker_index).sort((a, b) => (a as number) - (b as number));
    assert.deepEqual(seenIndices, Array.from({ length: N }, (_, i) => i));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("appendLedger: a record too large for one write(2) syscall is still readable as exactly one line", async () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    // Comfortably past PIPE_BUF (4096B on Linux, irrelevant to a regular file -- see
    // ledger.ts's doc) and large enough that if appendLedger's single writeSync call ever
    // got split into more than one write(2) syscall, a concurrent appender racing it would
    // have a real chance of landing bytes in the middle of this line.
    const bigPayloadSize = 2_000_000; // 2MB filler
    const smallCount = 8;

    await Promise.all([
      spawnAppender(ledgerPath, 999, bigPayloadSize),
      ...Array.from({ length: smallCount }, (_, i) => spawnAppender(ledgerPath, i)),
    ]);

    const raw = readFileSync(ledgerPath, "utf8");
    const rawLines = raw.split("\n").filter((l) => l.trim().length > 0);
    assert.equal(rawLines.length, smallCount + 1, `expected ${smallCount + 1} lines, got ${rawLines.length}`);

    const parsed = rawLines.map((l) => JSON.parse(l) as Record<string, unknown>); // throws (fails the test) on any torn line
    const big = parsed.find((l) => l.worker_index === 999);
    assert.ok(big, "the large record's line is present, intact, and was found among the others");
    assert.equal((big!.filler as string).length, bigPayloadSize, "the large record parsed as ONE line with its full payload, never truncated");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T15596: every live-ledger writer shares one append lock with the rotator. ──

const CEILING = 4096;

function writeOversized(ledgerPath: string): void {
  const row = JSON.stringify({ step: "ci.polling", run_id: "noise", task_id: "W1-NOISE", detail: "x".repeat(64) });
  writeFileSync(ledgerPath, `${row}\n`.repeat(Math.ceil((CEILING * 2) / row.length)));
}

const rotate = (ledgerPath: string, beforeRename?: () => void) =>
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: CEILING, smoothingWindowMs: 0, beforeRename }).rotated, true);

const occurrences = (ledgerPath: string, needle: string) => readFileSync(ledgerPath, "utf8").split(needle).length - 1;

const pause = (ms: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function waitFor(ready: () => boolean, what: string): void {
  const deadline = process.hrtime.bigint() + 60_000_000_000n;
  while (!ready()) {
    assert.ok(process.hrtime.bigint() < deadline, `timed out waiting for ${what}`);
    pause(5);
  }
}

/** One writer in its own OS process: it says `ready`, waits for `go`, says `calling`, appends once, says `done`. */
interface Writer {
  name: string;
  needle: string;
  command: (ledgerPath: string, mark: string) => [string, string[]];
}

const NODE_WRITER = `
import { existsSync, writeFileSync } from "node:fs";
const [mod, path, writer, mark] = process.argv.slice(1);
const lib = await import(mod);
const row = { step: "review.posted", run_id: writer, task_id: "W1-T15596" };
writeFileSync(mark + ".ready", "");
while (!existsSync(mark + ".go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
writeFileSync(mark + ".calling", "");
if (writer === "appendProducerLedger") lib.appendProducerLedger(path, "daemon", { step: row.step, run_id: writer }, { ceilingBytes: 1e12 });
else if (writer === "appendLiveLedgerRow") lib.appendLiveLedgerRow(path, JSON.stringify(row) + "\\n");
else if (writer === "appendFlakeLedger") lib.appendFlakeLedger([{ file: "f.test.ts", test: "t" }], "first attempt failed", { path });
else lib[writer](path, row, { ceilingBytes: 1e12 });
writeFileSync(mark + ".done", "");
`;

const SHELL_WRITER = `
set -u
source "$1"
LEDGER="$2" DIR="$3" MARK="$4"
: > "$MARK.ready"
while [ ! -e "$MARK.go" ]; do sleep 0.01; done
: > "$MARK.calling"
eval "$5"
: > "$MARK.done"
`;

const nodeWriter = (name: string, module = "src/lib/ledger.ts"): Writer => ({
  name,
  needle: `"run_id":"${name}"`,
  command: (ledgerPath, mark) => [process.execPath, ["--import", "tsx", "--input-type=module", "-e", NODE_WRITER, pathToFileURL(join(repoRoot(), module)).href, ledgerPath, name, mark]],
});

/** The production shell writers, each as its script defines it, and the step of the row it appends. */
const SHELL_WRITERS = [
  { script: "release-orphan-recycle-pause.sh", call: `orp_ledger "$LEDGER" recycle.orphan_pause_released '"by":"test"'`, step: "recycle.orphan_pause_released" },
  { script: "scratch-mounts.sh", call: `scratch_placement_row "$LEDGER" test-container "$DIR/checkout" false ""`, step: "recycle.checkout_placement" },
];

const shellWriter = ({ script, call, step }: (typeof SHELL_WRITERS)[number]): Writer => ({
  name: script,
  needle: `"step":"${step}"`,
  command: (ledgerPath, mark) => ["bash", ["-c", SHELL_WRITER, "writer", join(repoRoot(), "deploy", script), ledgerPath, dirname(ledgerPath), mark, call]],
});

const SCRIPT_WRITER = nodeWriter("appendLiveLedgerRow", "scripts/lib/append-live-ledger-row.mjs");
const FLAKE_WRITER: Writer = { ...nodeWriter("appendFlakeLedger", "scripts/test-with-retry.mjs"), needle: '"step":"test.flake_retry"' };

/** Rotate while every writer appends inside the window between tail capture and rename. */
async function appendDuringRotation(writers: Writer[]): Promise<void> {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const marks = writers.map((writer) => join(dir, writer.name));
    const { NODE_V8_COVERAGE: _c, NODE_OPTIONS: _o, NODE_TEST_CONTEXT: _t, ...env } = process.env;
    const children = writers.map((writer, i) => {
      const [command, args] = writer.command(ledgerPath, marks[i]!);
      const child = spawn(command, args, { cwd: repoRoot(), env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const exited = new Promise<void>((resolve, reject) => {
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${writer.name} exited ${code}: ${stderr}`))));
      });
      return { child, exited };
    });
    try {
      waitFor(() => marks.every((mark) => existsSync(`${mark}.ready`)), "every writer to start");
      const inWindow: { writer: string; done: boolean; onOldFile: boolean }[] = [];
      rotate(ledgerPath, () => {
        for (const mark of marks) writeFileSync(`${mark}.go`, "");
        waitFor(() => marks.every((mark) => existsSync(`${mark}.calling`)), "every writer to call");
        pause(500); // ample for an unblocked append
        writers.forEach((writer, i) => inWindow.push({ writer: writer.name, done: existsSync(`${marks[i]}.done`), onOldFile: occurrences(ledgerPath, writer.needle) > 0 }));
      });
      assert.deepEqual(inWindow, writers.map((writer) => ({ writer: writer.name, done: false, onOldFile: false })), "each writer waits while the rotation replaces the file");
      await Promise.all(children.map((c) => c.exited));
      for (const writer of writers) assert.equal(occurrences(ledgerPath, writer.needle), 1, `${writer.name}'s row is in the new live file once`);
      assert.equal(existsSync(ledgerAppendLockPath(ledgerPath)), false, "the append lock is released");
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rotateLedger: an append arriving after tail capture is preserved across atomic replacement", async () => {
  await appendDuringRotation([nodeWriter("appendLedger"), SCRIPT_WRITER, shellWriter(SHELL_WRITERS[0]!)]);
});

test("appendLedger: live-ledger writers wait for rotation to finish before appending", async () => {
  await appendDuringRotation([
    nodeWriter("appendLedger"), nodeWriter("appendLedgerWhole"), nodeWriter("appendProducerLedger"),
    SCRIPT_WRITER, FLAKE_WRITER, ...SHELL_WRITERS.map(shellWriter),
  ]);
});

test("appendLedger: append-triggered rotation releases the append lock before rotating", (t) => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const lockPath = ledgerAppendLockPath(ledgerPath);
    let appendHolder: string | undefined;
    let rotationHolder: string | undefined;
    const rename = realWriteAtomicIo.renameSync;
    t.mock.method(realWriteAtomicIo, "renameSync", (from: string, to: string) => {
      if (to === ledgerPath) rotationHolder = readFileSync(lockPath, "utf8");
      rename(from, to);
    });

    appendLedger(ledgerPath, { step: "run.start", run_id: "trigger", task_id: "W1-T15596" }, {
      ceilingBytes: CEILING,
      writeSync: (_fd, buffer, _offset, length) => {
        appendHolder = readFileSync(lockPath, "utf8");
        writeFileSync(ledgerPath, buffer, { flag: "a" });
        return length;
      },
    });

    assert.ok(appendHolder, "the row is written under the append lock");
    assert.ok(rotationHolder, "the append triggered a rotation, which replaces the file under the append lock");
    assert.notEqual(rotationHolder, appendHolder, "the rotation took the lock afresh: the append had released its own");
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const holderJson = (host: string, pid = process.pid) => JSON.stringify({ pid, host, startedAt: new Date().toISOString() });

test("rotateLedger: a rotation waits for the writer that holds the append lock", (t) => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const lockPath = ledgerAppendLockPath(ledgerPath);
    writeFileSync(lockPath, holderJson(hostname()));
    const before = statSync(ledgerPath).size;
    const whileHeld: number[] = [];
    t.mock.method(Atomics, "wait", () => {
      whileHeld.push(statSync(ledgerPath).size);
      rmSync(lockPath);
      return "timed-out";
    });
    rotate(ledgerPath);
    assert.deepEqual(whileHeld, [before], "the file is untouched until the holder releases");
    assert.ok(statSync(ledgerPath).size < before);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const WAITING_APPENDS = [
  { name: "appendLedger", append: (path: string) => appendLedger(path, { step: "run.start", run_id: "waiter", task_id: "W1-T15596" }) },
  { name: "appendLiveLedgerRow", append: (path: string) => appendLiveLedgerRow(path, `${JSON.stringify({ step: "run.start", run_id: "waiter" })}\n`) },
];

/** Append against a pre-written lock. Each poll the writer sleeps advances the clock by `stepMs`. */
function appendAgainstLock(t: TestContext, append: (path: string) => void, holder: string, stepMs: number, ageMs = 0) {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const lockPath = ledgerAppendLockPath(ledgerPath);
    writeFileSync(lockPath, holder);
    const then = new Date(Date.now() - ageMs);
    utimesSync(lockPath, then, then);
    let now = Date.now();
    let polls = 0;
    t.mock.method(Date, "now", () => now);
    t.mock.method(Atomics, "wait", () => {
      polls++;
      now += stepMs;
      return "timed-out";
    });
    const logged: string[] = [];
    t.mock.method(console, "error", (message: unknown) => void logged.push(String(message)));
    append(ledgerPath);
    assert.match(readFileSync(ledgerPath, "utf8"), /"run_id":"waiter"/, "the row is never skipped");
    return { polls, logged: logged.join("\n"), lockLeft: existsSync(lockPath) };
  } finally {
    t.mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a live append-lock holder that outlasts the bound is logged, left in place, and the row still lands", (t) => {
  for (const { name, append } of WAITING_APPENDS) {
    const got = appendAgainstLock(t, append, holderJson(hostname()), LEDGER_APPEND_LOCK_MAX_WAIT_MS);
    assert.equal(got.polls, 1, `${name} waited before giving up`);
    assert.match(got.logged, /still held after 60000ms/, name);
    assert.equal(got.lockLeft, true, `${name} leaves the live holder's lock`);
  }
});

test("a foreign host's append lock is waited on, then reclaimed once it is older than the bound", (t) => {
  for (const { name, append } of WAITING_APPENDS) {
    const got = appendAgainstLock(t, append, holderJson("another-host"), LEDGER_APPEND_LOCK_MAX_WAIT_MS + 1_000);
    assert.equal(got.polls, 1, name);
    assert.doesNotMatch(got.logged, /still held/, name);
    assert.equal(got.lockLeft, false, name);
  }
});

test("a dead holder's append lock is reclaimed without waiting", (t) => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const { name, append } of WAITING_APPENDS) {
    const got = appendAgainstLock(t, append, holderJson(hostname(), dead), 0);
    assert.equal(got.polls, 0, name);
    assert.equal(got.lockLeft, false, name);
  }
});

test("appendLedger: an empty append lock is waited on while fresh and reclaimed once old", (t) => {
  const append = WAITING_APPENDS[0]!.append;
  const fresh = appendAgainstLock(t, append, "", 10_000);
  assert.equal(fresh.polls, 1, "a writer between create and write is not robbed");
  assert.equal(fresh.lockLeft, false);
  const old = appendAgainstLock(t, append, "", 0, 60_000);
  assert.equal(old.polls, 0);
  assert.equal(old.lockLeft, false);
});

test("an append lock that cannot be made is logged and the row still lands", (t) => {
  for (const { name, append } of WAITING_APPENDS) {
    const dir = tmpLedgerDir();
    try {
      const ledgerPath = join(dir, `${"l".repeat(240)}.ndjson`); // the ledger name fits NAME_MAX, the lock name does not
      const logged: string[] = [];
      t.mock.method(console, "error", (message: unknown) => void logged.push(String(message)));
      append(ledgerPath);
      assert.match(logged.join("\n"), /could not make .*ENAMETOOLONG.*writing without it/s, name);
      assert.match(readFileSync(ledgerPath, "utf8"), /"run_id":"waiter"/, name);
    } finally {
      t.mock.restoreAll();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("appendLiveLedgerRow: a lock path that cannot be read is thrown, and no row is written", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    mkdirSync(ledgerAppendLockPath(ledgerPath));
    assert.throws(() => appendLiveLedgerRow(ledgerPath, "{}\n"), { code: "EISDIR" });
    assert.equal(existsSync(ledgerPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** One `ledger_append` against a pre-written lock. Each poll's `sleep` moves bash's clock past the bound. */
function shellAppendAgainstLock(holder: string, ageMs = 0) {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const lockPath = ledgerAppendLockPath(ledgerPath);
    writeFileSync(lockPath, holder);
    const then = new Date(Date.now() - ageMs);
    utimesSync(lockPath, then, then);
    const run = spawnSync("bash", ["-c", `set -euo pipefail; source "$1"; sleep() { echo polled >&2; SECONDS=$((SECONDS + 61)); }; echo '{"run_id":"waiter"}' | ledger_append "$2"`,
      "append", join(repoRoot(), "deploy", "scratch-mounts.sh"), ledgerPath], { encoding: "utf8", env: { ...process.env, HOSTNAME: hostname() } });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(occurrences(ledgerPath, '"run_id":"waiter"'), 1, "the row is never skipped");
    return { stderr: run.stderr, lockLeft: existsSync(lockPath) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ledger_append: waits out a live holder, and reclaims a dead or an old foreign one without waiting", () => {
  const live = shellAppendAgainstLock(holderJson(hostname()));
  assert.match(live.stderr, /polled\n.*still held after 60s; writing without it/s);
  assert.equal(live.lockLeft, true, "the live holder's lock is not removed");
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  for (const got of [shellAppendAgainstLock(holderJson(hostname(), dead)), shellAppendAgainstLock(holderJson("another-host"), 180_000)]) {
    assert.equal(got.stderr, "");
    assert.equal(got.lockLeft, false);
  }
});

test("ledger_append: a ledger whose directory is gone fails instead of waiting for a lock", () => {
  const dir = tmpLedgerDir();
  try {
    const run = spawnSync("bash", ["-c", `source "$1"; echo '{}' | ledger_append "$2"`, "append",
      join(repoRoot(), "deploy", "scratch-mounts.sh"), join(dir, "gone", "ledger.ndjson")], { encoding: "utf8", timeout: 30_000 });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /No such file or directory/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshotState: the transient append lock is not copied into a state backup", () => {
  const dir = tmpLedgerDir();
  try {
    const stateDir = join(dir, "state");
    const ledgerPath = join(stateDir, "ledger.ndjson");
    appendLedger(ledgerPath, { step: "run.start", run_id: "r", task_id: "W1-T15596" });
    writeFileSync(ledgerAppendLockPath(ledgerPath), holderJson(hostname()));
    assert.deepEqual(snapshotState(stateDir, join(dir, "backups")).entries, ["ledger.ndjson"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The wait is bounded, so a row can still be written around a rotation. These take the writer's lock away, as a
// wait that ran out would, and hold the seal protocol to "live once".

/** Replaces `printf` so the row's own write stops with the live ledger open, before the bytes. */
const HELD_WRITER = `
set -u
source "$1"
DIR="$2" LEDGER="$3"
printf() {
  if [ /dev/fd/1 -ef "$LEDGER" ] && [ ! -e "$DIR/held" ]; then
    : > "$DIR/held"
    while [ ! -e "$DIR/go" ]; do sleep 0.01; done
  fi
  builtin printf "$@"
}
eval "$4"
`;

type Order = "row-after-seal" | "row-after-tail-capture";

/** Run one shell writer against a ledger that rotates while the writer is held, and return the row's live count. */
async function shellRowsAfterRotation(writer: (typeof SHELL_WRITERS)[number], order: Order): Promise<number> {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const script = join(repoRoot(), "deploy", writer.script);
    const child = spawn("bash", ["-c", HELD_WRITER, "held-writer", script, dir, ledgerPath, writer.call], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    const go = () => writeFileSync(join(dir, "go"), "");
    const needle = `"step":"${writer.step}"`;
    try {
      waitFor(() => existsSync(join(dir, "held")), "the writer to hold the ledger open");
      rmSync(ledgerAppendLockPath(ledgerPath));
      rotate(ledgerPath, order === "row-after-tail-capture" ? () => {
        go();
        waitFor(() => occurrences(ledgerPath, needle) === 1, "the row to reach the file being replaced");
      } : undefined);
      go();
      assert.equal(await exited, 0, stderr);
    } finally {
      child.kill("SIGKILL");
    }
    return occurrences(ledgerPath, needle);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ledger_append: a row behind the seal is appended again, and a drained row is not", async () => {
  for (const writer of SHELL_WRITERS) {
    for (const order of ["row-after-seal", "row-after-tail-capture"] as const) {
      assert.equal(await shellRowsAfterRotation(writer, order), 1, `${writer.script} ${order}: live once`);
    }
  }
});

test("appendLiveLedgerRow: a script's row is live once whether the rotation came before or after its write", () => {
  for (const order of ["rotate-then-write", "write-then-rotate"]) {
    const dir = tmpLedgerDir();
    try {
      const ledgerPath = join(dir, "ledger.ndjson");
      writeOversized(ledgerPath);
      const row = `${JSON.stringify({ step: "review.posted", run_id: order, task_id: "W1-T15596" })}\n`;
      let writes = 0;
      const rotateWithoutItsLock = () => {
        rmSync(ledgerAppendLockPath(ledgerPath));
        rotate(ledgerPath);
      };
      appendLiveLedgerRow(ledgerPath, row, (fd, bytes) => {
        const first = ++writes === 1;
        if (first && order === "rotate-then-write") rotateWithoutItsLock();
        writeFileSync(fd, bytes);
        if (first && order === "write-then-rotate") rotateWithoutItsLock();
      });
      assert.equal(occurrences(ledgerPath, `"run_id":"${order}"`), 1, order);
      assert.equal(writes, order === "rotate-then-write" ? 2 : 1, "only a row behind the seal is written again");
      assert.equal(existsSync(ledgerAppendLockPath(ledgerPath)), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("every deploy ledger writer appends through one identical ledger_append", () => {
  const direct = />>\s*"[^"\n]*(?:ledger\.ndjson|\$\{?\w*(?:ledger|LEDGER)\w*\}?)"/;
  assert.match('printf x >> "${LEDGER_FILE}"', direct, "the pattern sees the form it refuses");
  const deploy = join(repoRoot(), "deploy");
  const scripts = readdirSync(deploy).filter((name) => name.endsWith(".sh")).map((name) => ({ name, text: readFileSync(join(deploy, name), "utf8") }));
  assert.deepEqual(scripts.filter((s) => direct.test(s.text)).map((s) => s.name), [], "append with `| ledger_append <ledger>`, never `>>`");
  const callers = scripts.filter((s) => s.text.includes("| ledger_append "));
  const definitions = callers.map((s) => /^ledger_append\(\) \{[^]*?^\}$/m.exec(s.text)?.[0]).filter((body) => body !== undefined);
  assert.equal(new Set(definitions).size, 1, "every copy is identical");
  assert.deepEqual(
    callers.filter((s) => !/^ledger_append\(\) \{/m.test(s.text)).map((s) => s.name),
    ["memory-high-tuner.sh"], // it sources resource-policy.sh, which defines the function
  );
});
