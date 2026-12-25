import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { appendLiveLedgerRow } from "#scripts/lib/append-live-ledger-row.mjs";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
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

// ── W1-T15596: the writers that bypass ledger.ts keep their rows across a rotation, without waiting. ──

const CEILING = 4096;

function writeOversized(ledgerPath: string): void {
  const row = JSON.stringify({ step: "ci.polling", run_id: "noise", task_id: "W1-NOISE", detail: "x".repeat(64) });
  writeFileSync(ledgerPath, `${row}\n`.repeat(Math.ceil((CEILING * 2) / row.length)));
}

const rotate = (ledgerPath: string, beforeRename?: () => void) =>
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: CEILING, smoothingWindowMs: 0, beforeRename }).rotated, true);

const occurrences = (ledgerPath: string, needle: string) => readFileSync(ledgerPath, "utf8").split(needle).length - 1;

function waitFor(path: string): void {
  const deadline = process.hrtime.bigint() + 60_000_000_000n;
  while (!existsSync(path)) {
    assert.ok(process.hrtime.bigint() < deadline, `timed out waiting for ${path}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

/** The production shell writers, each as its script defines it, and the step of the row it appends. */
const SHELL_WRITERS = [
  { script: "release-orphan-recycle-pause.sh", call: `orp_ledger "$LEDGER" recycle.orphan_pause_released '"by":"test"'`, step: "recycle.orphan_pause_released" },
  { script: "scratch-mounts.sh", call: `scratch_placement_row "$LEDGER" test-container "$DIR/checkout" false ""`, step: "recycle.checkout_placement" },
];

/** Replaces `printf` so the row's own write stops with the live ledger open, just before or just after the bytes. */
const HELD_WRITER = `
set -u
source "$1"
DIR="$2" LEDGER="$3" HOLD="$4"
hold() { : > "$DIR/held"; while [ ! -e "$DIR/go" ]; do sleep 0.01; done; }
printf() {
  if [ ! /dev/fd/1 -ef "$LEDGER" ] || [ -e "$DIR/held" ]; then builtin printf "$@"; return; fi
  [ "$HOLD" != before ] || hold
  builtin printf "$@" || return
  [ "$HOLD" != after ] || hold
}
while [ ! -e "$DIR/start" ]; do sleep 0.01; done
eval "$5"
`;

/** Run one shell writer against a ledger that rotates while the writer is held, and return the row's live count. */
async function shellRowsAfterRotation(writer: (typeof SHELL_WRITERS)[number], hold: "before" | "after"): Promise<number> {
  const dir = tmpLedgerDir();
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    writeOversized(ledgerPath);
    const script = join(repoRoot(), "deploy", writer.script);
    const child = spawn("bash", ["-c", HELD_WRITER, "held-writer", script, dir, ledgerPath, hold, writer.call], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    const reachHold = () => {
      writeFileSync(join(dir, "start"), "");
      waitFor(join(dir, "held"));
    };
    try {
      if (hold === "before") {
        reachHold(); // open on the live file, row not yet written
        rotate(ledgerPath);
      } else {
        rotate(ledgerPath, reachHold); // row written after the tail capture, before the rename
      }
      writeFileSync(join(dir, "go"), "");
      assert.equal(await exited, 0, stderr);
    } finally {
      child.kill("SIGKILL");
    }
    return occurrences(ledgerPath, `"step":"${writer.step}"`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("rotateLedger: an append arriving after tail capture is preserved across atomic replacement", async () => {
  for (const writer of SHELL_WRITERS) {
    assert.equal(await shellRowsAfterRotation(writer, "before"), 1, `${writer.script}'s row, written after the seal, is live once`);
  }
});

test("rotateLedger: a deploy writer's row that the drain already copied is not appended again", async () => {
  for (const writer of SHELL_WRITERS) {
    assert.equal(await shellRowsAfterRotation(writer, "after"), 1, `${writer.script}'s drained row is live once`);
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
      appendLiveLedgerRow(ledgerPath, row, (fd, bytes) => {
        const first = ++writes === 1;
        if (first && order === "rotate-then-write") rotate(ledgerPath);
        writeFileSync(fd, bytes);
        if (first && order === "write-then-rotate") rotate(ledgerPath);
      });
      assert.equal(occurrences(ledgerPath, `"run_id":"${order}"`), 1, order);
      assert.equal(writes, order === "rotate-then-write" ? 2 : 1, "only a row behind the seal is written again");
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
