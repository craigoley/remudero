import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

type Sample = {
  pid: number;
  ppid: number;
  nsPids: number[] | null;
  startTicks: number;
  startedAtMs: number;
  atMs: number;
  readBytes: number | null;
  sqliteFd: boolean | null;
};
type Attempt = { id: string; runId: string; lane: string; assignedAtMs: number; startedAtMs: number };
type ProcessReads = { pid: number; sqliteReadIntervals: number; sqliteWindowReadBytes: number; sqliteFdSeconds: number };
type Report = {
  runs: { runId: string; lane: string; sqliteWindowReadBytes: number; processes: (ProcessReads & { assignmentId: string })[] }[];
  unjoined: (ProcessReads & { reason: string })[];
};
type ProcPorts = {
  read: (path: string) => string;
  list: (path: string) => string[];
  link: (path: string) => string;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  clockTicks: () => number;
};

// @ts-expect-error -- plain .mjs script with no declaration file.
const { attributeCodexHomeReads, codexAttemptsFromLedger, readLedgerFiles, sampleCodexHomeReads } = await import("#scripts/codex-home-read-attribution.mjs") as {
  attributeCodexHomeReads: (samples: Sample[][], attempts: Attempt[], opts?: { toleranceMs: number }) => Report;
  codexAttemptsFromLedger: (rows: Record<string, unknown>[]) => Attempt[];
  readLedgerFiles: (files: string[], frames: Sample[][], toleranceMs: number) => Promise<{
    attempts: Attempt[]; coverage: { file: string; form: string; lines: number; rows: number; gaps: Record<string, number> }[];
  }>;
  sampleCodexHomeReads: (options: { homes: string[]; count: number; intervalMs: number }, ports?: ProcPorts) => Promise<{
    startMs: number; endMs: number; frames: Sample[][]; gaps: { racedReads: number; deniedReads: number };
  }>;
};

const sample = (atMs: number, readBytes: number, fields: Partial<Sample> = {}): Sample => ({
  pid: 40, ppid: 10, nsPids: [40, 4], startTicks: 900, startedAtMs: 9000, atMs, readBytes, sqliteFd: true, ...fields,
});
const attempt = (id: string, runId: string, start: number, lane: string, provider = "codex") => [{
  step: "worker.assignment", ts: new Date(start - 500).toISOString(), run_id: runId, lane: "run-task",
  worker_assignment: { id, selected: { provider } }, benchmark_run: { work: { shape: { lane: { state: "observed", value: lane } } } },
}, {
  step: "worker.attempt", ts: new Date(start + 7000).toISOString(), worker_duration_ms: 7000,
  run_id: runId, selection_assignment_id: id, lane: "run-task",
}];

test("W1-T10053: a codex pid read delta is attributed to the attempt whose start it matches", () => {
  const attempts = codexAttemptsFromLedger([
    ...attempt("later", "run-later", 16000, "review"),
    ...attempt("other-provider", "run-claude", 9000, "implement", "claude"),
    ...attempt("right", "run-right", 9100, "implement"),
  ]);
  const result = attributeCodexHomeReads([
    [sample(10000, 100)], [sample(11000, 700)], [sample(12000, 900, { sqliteFd: false })], [sample(13000, 1200)],
  ], attempts, { toleranceMs: 200 });
  assert.deepEqual(result.runs.map(({ runId, lane, sqliteWindowReadBytes, processes }) => ({
    runId, lane, sqliteWindowReadBytes, assignment: processes[0].assignmentId, fdSeconds: processes[0].sqliteFdSeconds,
  })), [{ runId: "run-right", lane: "implement", sqliteWindowReadBytes: 600, assignment: "right", fdSeconds: 1 }]);
  assert.deepEqual(result.unjoined, []);
});

test("W1-T10053: a codex pid with no matching attempt is reported unjoined", () => {
  const probe = { pid: 41, startTicks: 800, startedAtMs: 8000 };
  const result = attributeCodexHomeReads([
    [sample(10000, 10), sample(10000, 30, probe)], [sample(11000, 20), sample(11000, 99, probe)],
  ], codexAttemptsFromLedger(attempt("worker", "run-worker", 9000, "review")), { toleranceMs: 500 });
  assert.deepEqual(result.runs.map((run) => run.sqliteWindowReadBytes), [10]);
  assert.deepEqual(result.unjoined.map(({ pid, sqliteWindowReadBytes, reason }) => ({ pid, sqliteWindowReadBytes, reason })), [
    { pid: 41, sqliteWindowReadBytes: 69, reason: "no-matching-attempt" },
  ]);
});

test("W1-T10053: the sampler never opens cmdline, environ or cwd", async () => {
  const calls: string[] = [];
  const files = new Map([
    ["/proc/stat", "btime 100\n"],
    ["/proc/40/stat", `40 (codex) S 10 ${Array(17).fill(0).join(" ")} 900 0\n`],
    ["/proc/40/status", "Name:\tcodex\nNSpid:\t40\t4\n"],
  ]);
  let now = 110000;
  const lists = new Map([["/proc", ["self", "40"]], ["/proc/40/fd", ["8", "9"]]]);
  const capture = await sampleCodexHomeReads({ homes: ["/mnt/home/.codex/"], count: 2, intervalMs: 1000 }, {
    read(path) {
      calls.push(`read ${path}`);
      if (path === "/proc/40/io") return `read_bytes: ${now === 110000 ? 4096 : 8192}\n`;
      return files.get(path) ?? "";
    },
    list(path) { calls.push(`list ${path}`); return lists.get(path) ?? []; },
    link(path) {
      calls.push(`link ${path}`);
      if (path.endsWith("/8")) return "/mnt/home/.codex-other/state_5.sqlite";
      return "/mnt/home/.codex/thread_history_1.sqlite-wal (deleted)";
    },
    clockTicks: () => 100, now: () => now, sleep: async (ms) => { now += ms; },
  });
  const pathsPerFrame = ["list /proc", "read /proc/40/stat", "read /proc/40/status", "list /proc/40/fd",
    "link /proc/40/fd/8", "link /proc/40/fd/9", "read /proc/40/io", "read /proc/40/stat"];
  assert.deepEqual(calls, ["read /proc/stat", ...pathsPerFrame, ...pathsPerFrame]);
  assert.deepEqual(capture.frames[0][0], sample(110000, 4096, { startedAtMs: 109000 }));
  assert.equal(attributeCodexHomeReads(capture.frames, []).unjoined[0].sqliteWindowReadBytes, 4096);
});

test("ambiguous starts, PID reuse and missing intervals cannot add bytes to a run", () => {
  const first = sample(10000, 100);
  const second = sample(11000, 500, { pid: 41 });
  const reused = { startTicks: 1100, startedAtMs: 11000 };
  const result = attributeCodexHomeReads([[first], [second], [sample(12000, 800, reused)], [], [sample(14000, 1000, reused)]],
    codexAttemptsFromLedger(attempt("worker", "run-worker", 9000, "review")), { toleranceMs: 500 });
  assert.deepEqual(result.runs, []);
  assert.deepEqual(result.unjoined.map(({ reason, sqliteReadIntervals }) => [reason, sqliteReadIntervals]), [
    ["ambiguous-start", 0], ["ambiguous-start", 0], ["no-matching-attempt", 0],
  ]);
});

test("W1-T10053: only the named ledger files are read, plain or gzip, and every lost row or file is reported", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-codex-home-ledger-"));
  try {
    const ndjson = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");
    const [assignment, receipt] = attempt("right", "run-right", 9100, "implement");
    const live = join(dir, "ledger.ndjson");
    const rotated = join(dir, "ledger.1.ndjson.gz");
    const unnamed = join(dir, "ledger.2.ndjson");
    // The sample starts at 9000 ms; an attempt ending before 9000 - 200 ms predates every sampled pid and is skipped.
    const stale = { step: "worker.attempt", ts: new Date(8000).toISOString(), worker_duration_ms: 1 };
    writeFileSync(live, `${ndjson([receipt, stale])}\n{not json\n[1]\n`);
    writeFileSync(rotated, gzipSync(ndjson([assignment, { step: "review.verdict", ts: new Date(9000).toISOString() }])));
    writeFileSync(unnamed, `${ndjson([...attempt("hidden", "run-hidden", 9100, "review")])}\n`);
    const missing = join(dir, "absent.ndjson");
    const { attempts, coverage } = await readLedgerFiles([live, rotated, missing], [[sample(10000, 100)]], 200);
    assert.deepEqual(attempts.map(({ id, runId, lane }) => ({ id, runId, lane })), [{ id: "right", runId: "run-right", lane: "implement" }]);
    assert.deepEqual(coverage.map(({ file, form, lines, rows, gaps }) => ({ file, form, lines, rows, gaps })), [
      { file: live, form: "plain", lines: 4, rows: 1, gaps: { malformedRow: 2 } },
      { file: rotated, form: "gzip", lines: 2, rows: 1, gaps: {} },
      { file: missing, form: "plain", lines: 0, rows: 0, gaps: { "unreadFile:ENOENT": 1 } },
    ]);
    const nothingSampled = await readLedgerFiles([live], [], 200);
    assert.deepEqual(nothingSampled, { attempts: [], coverage: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the default proc ports capture a real Linux sampling window", { skip: process.platform !== "linux" }, async () => {
  const capture = await sampleCodexHomeReads({ homes: ["/unused/.codex"], count: 2, intervalMs: 1 });
  assert.equal(capture.frames.length, 2);
  assert.ok(capture.endMs >= capture.startMs);
});
