import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { realWriteAtomicIo } from "#src/lib/fs-race-safe.js";
import {
  LEDGER_APPEND_LOCK_MAX_WAIT_MS, appendLedger, ledgerAppendLockPath, rotateLedger, snapshotState,
} from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";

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

// ── W1-T15596: every writer in ledger.ts shares one append lock with the rotator. ──

const CEILING = 4096;

/** A real second OS process: waits for `go`, says it is `calling`, makes one append, says it is `done`. */
const WRITER = `
import { existsSync, writeFileSync } from "node:fs";
const [mod, path, writer, mark] = process.argv.slice(1);
const ledger = await import(mod);
const row = { step: "review.posted", run_id: writer, task_id: "W1-T15596" };
writeFileSync(mark + ".ready", "");
while (!existsSync(mark + ".go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
writeFileSync(mark + ".calling", "");
if (writer === "appendProducerLedger") ledger.appendProducerLedger(path, "daemon", { step: row.step, run_id: writer }, { ceilingBytes: 1e12 });
else ledger[writer](path, row, { ceilingBytes: 1e12 });
writeFileSync(mark + ".done", "");
`;

function writeOversized(ledgerPath: string): void {
  const row = JSON.stringify({ step: "ci.polling", run_id: "noise", task_id: "W1-NOISE", detail: "x".repeat(64) });
  writeFileSync(ledgerPath, `${row}\n`.repeat(Math.ceil((CEILING * 2) / row.length)));
}

function waitFor(paths: string[]): void {
  const deadline = process.hrtime.bigint() + 60_000_000_000n;
  while (!paths.every((path) => existsSync(path))) {
    assert.ok(process.hrtime.bigint() < deadline, `timed out waiting for ${paths.join(", ")}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

/** Rotate while one child per `writers` entry appends inside the window between tail capture and rename. */
async function appendDuringRotation(writers: string[]): Promise<void> {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const marks = writers.map((writer) => join(dir, writer));
    const { NODE_V8_COVERAGE: _c, NODE_OPTIONS: _o, NODE_TEST_CONTEXT: _t, ...env } = process.env;
    const children = writers.map((writer, i) => {
      const moduleUrl = new URL("../src/lib/ledger.ts", import.meta.url).href;
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", WRITER, moduleUrl, ledgerPath, writer, marks[i]!], { cwd: REPO_ROOT, env, stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d));
      const exited = new Promise<void>((resolve, reject) => {
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${writer} exited ${code}: ${stderr}`))));
      });
      return { child, exited };
    });
    try {
      waitFor(marks.map((mark) => `${mark}.ready`));
      const inWindow: { writer: string; done: boolean; onOldFile: boolean }[] = [];
      const result = rotateLedger(ledgerPath, {
        ceilingBytes: CEILING,
        smoothingWindowMs: 0,
        beforeRename: () => {
          for (const mark of marks) writeFileSync(`${mark}.go`, "");
          waitFor(marks.map((mark) => `${mark}.calling`));
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500); // ample for an unblocked append
          const old = readFileSync(ledgerPath, "utf8");
          writers.forEach((writer, i) => inWindow.push({ writer, done: existsSync(`${marks[i]}.done`), onOldFile: old.includes(`"run_id":"${writer}"`) }));
        },
      });
      assert.equal(result.rotated, true);
      assert.deepEqual(inWindow, writers.map((writer) => ({ writer, done: false, onOldFile: false })), "each writer waits while the rotation replaces the file");
      await Promise.all(children.map((c) => c.exited));
      const live = readFileSync(ledgerPath, "utf8");
      for (const writer of writers) assert.equal(live.split(`"run_id":"${writer}"`).length - 1, 1, `${writer}'s row is in the new live file once`);
      assert.equal(existsSync(ledgerAppendLockPath(ledgerPath)), false, "the append lock is released");
    } finally {
      for (const { child } of children) child.kill("SIGKILL");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rotateLedger: an append arriving after tail capture is preserved across atomic replacement", async () => {
  await appendDuringRotation(["appendLedger"]);
});

test("appendLedger: live-ledger writers wait for rotation to finish before appending", async () => {
  await appendDuringRotation(["appendLedger", "appendLedgerWhole", "appendProducerLedger"]);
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

/** Append against a pre-written lock. Each poll the writer sleeps advances the clock by `stepMs`. */
function appendAgainstLock(t: import("node:test").TestContext, holder: string, stepMs: number, ageMs = 0) {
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
    appendLedger(ledgerPath, { step: "run.start", run_id: "waiter", task_id: "W1-T15596" });
    assert.match(readFileSync(ledgerPath, "utf8"), /"run_id":"waiter"/, "the row is never skipped");
    return { polls, logged: logged.join("\n"), lockLeft: existsSync(lockPath) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const holderJson = (host: string, pid = process.pid) => JSON.stringify({ pid, host, startedAt: new Date().toISOString() });

test("appendLedger: a live append-lock holder that outlasts the bound is logged, left in place, and the row still lands", (t) => {
  const got = appendAgainstLock(t, holderJson(hostname()), LEDGER_APPEND_LOCK_MAX_WAIT_MS);
  assert.equal(got.polls, 1, "it waited before giving up");
  assert.match(got.logged, /still held after 60000ms/);
  assert.equal(got.lockLeft, true, "the live holder's lock is not removed");
});

test("appendLedger: a foreign host's append lock is waited on, then reclaimed once it is older than the bound", (t) => {
  const got = appendAgainstLock(t, holderJson("another-host"), LEDGER_APPEND_LOCK_MAX_WAIT_MS + 1);
  assert.equal(got.polls, 1);
  assert.doesNotMatch(got.logged, /still held/);
  assert.equal(got.lockLeft, false);
});

test("appendLedger: a dead holder's append lock is reclaimed without waiting", (t) => {
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  const got = appendAgainstLock(t, holderJson(hostname(), dead), 0);
  assert.equal(got.polls, 0);
  assert.equal(got.lockLeft, false);
});

test("appendLedger: an empty append lock is waited on while fresh and reclaimed once old", (t) => {
  const fresh = appendAgainstLock(t, "", 10_000);
  assert.equal(fresh.polls, 1, "a writer between create and write is not robbed");
  assert.equal(fresh.lockLeft, false);
  t.mock.restoreAll();
  const old = appendAgainstLock(t, "", 0, 60_000);
  assert.equal(old.polls, 0);
  assert.equal(old.lockLeft, false);
});

test("appendLedger: a lock that cannot be created for a reason other than a holder throws, and nothing is written", () => {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, `${"l".repeat(240)}.ndjson`); // the ledger name fits NAME_MAX, the lock name does not
    assert.throws(() => appendLedger(ledgerPath, { step: "run.start", run_id: "r", task_id: "W1-T15596" }), { code: "ENAMETOOLONG" });
    assert.deepEqual(readdirSync(dir), []);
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
