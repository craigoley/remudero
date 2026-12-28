import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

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

const script = createRequire(import.meta.url).resolve("#scripts/codex-home-read-attribution.mjs");
const { attributeCodexHomeReads, codexAttemptsFromLedger, sampleCodexHomeReads } = await import(script) as {
  attributeCodexHomeReads: (samples: Sample[][], attempts: Attempt[], opts?: { toleranceMs: number }) => Report;
  codexAttemptsFromLedger: (rows: Record<string, unknown>[]) => Attempt[];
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

test("the default proc ports capture a real Linux sampling window", { skip: process.platform !== "linux" }, async () => {
  const capture = await sampleCodexHomeReads({ homes: ["/unused/.codex"], count: 2, intervalMs: 1 });
  assert.equal(capture.frames.length, 2);
  assert.ok(capture.endMs >= capture.startMs);
});
