import { execFileSync } from "node:child_process";
import { createReadStream, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { setTimeout } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createGunzip } from "node:zlib";

const STEPS = ["worker.assignment", "worker.attempt"];
const DEFAULT_TOLERANCE_MS = 2000;
const proc = {
  read: (path) => readFileSync(path, "utf8"),
  list: readdirSync,
  link: readlinkSync,
  now: Date.now,
  sleep: setTimeout,
  clockTicks: () => Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" })),
};

function integer(text) {
  if (typeof text !== "string" || !/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

function processStat(text) {
  const close = text.lastIndexOf(")");
  const open = text.indexOf("(");
  if (open < 0 || close < open) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  // The suffix starts at stat field 3 (state). PPID and starttime are fields 4 and 22.
  const ppid = integer(fields[1]);
  const startTicks = integer(fields[19]);
  return ppid === null || startTicks === null ? null : { comm: text.slice(open + 1, close), ppid, startTicks };
}

function procRead(operation, gaps) {
  try {
    return operation();
  } catch (error) {
    const { code } = error;
    if (code === "ENOENT" || code === "ESRCH") {
      gaps.racedReads++;
      return null;
    }
    if (code === "EACCES" || code === "EPERM") {
      gaps.deniedReads++;
      return null;
    }
    throw error;
  }
}

function holdsSqlite(fdDir, homes, ports, gaps) {
  const fds = procRead(() => ports.list(fdDir), gaps);
  if (fds === null) return null;
  let unknown = false;
  for (const fd of fds.filter((name) => integer(name) !== null)) {
    const target = procRead(() => ports.link(join(fdDir, fd)), gaps);
    if (target === null) {
      unknown = true;
      continue;
    }
    const path = target.replace(/ \(deleted\)$/, "");
    if (homes.has(dirname(path)) && /\.sqlite(?:-wal|-shm|-journal)?$/.test(basename(path))) return true;
  }
  return unknown ? null : false;
}

function snapshot(homes, bootMs, hz, ports, gaps) {
  const samples = [];
  for (const name of ports.list("/proc")) {
    const pid = integer(name);
    if (!pid) continue;
    const dir = join("/proc", name);
    const read = (file) => procRead(() => ports.read(join(dir, file)), gaps);
    const stat = processStat(read("stat") ?? "");
    if (stat?.comm !== "codex") continue;
    const status = read("status");
    const nsPidText = /^NSpid:[ \t]+([\d \t]+)$/m.exec(status ?? "")?.[1];
    const nsPids = nsPidText ? nsPidText.trim().split(/\s+/).map(Number) : null;
    const sqliteFd = holdsSqlite(join(dir, "fd"), homes, ports, gaps);
    const readBytes = integer(/^read_bytes:[ \t]+(\d+)$/m.exec(read("io") ?? "")?.[1]);
    const atMs = ports.now();
    const end = processStat(read("stat") ?? "");
    if (end?.comm !== stat.comm || end.startTicks !== stat.startTicks) continue;
    samples.push({ pid, ppid: stat.ppid, nsPids, startTicks: stat.startTicks,
      startedAtMs: bootMs + stat.startTicks * 1000 / hz, atMs, readBytes, sqliteFd });
  }
  return samples;
}

export async function sampleCodexHomeReads({ homes, count, intervalMs }, ports = proc) {
  if (!Array.isArray(homes) || !homes.length || homes.some((home) => !isAbsolute(home))) {
    throw new Error("provide at least one absolute --codex-home path");
  }
  if (!Number.isSafeInteger(count) || count < 2 || !Number.isSafeInteger(intervalMs) || intervalMs < 1 || intervalMs > 2147483647) {
    throw new Error("--samples must be an integer of at least 2 and --interval-ms must be a positive timer delay");
  }
  const roots = new Set(homes.map((path) => normalize(path).replace(/\/$/, "") || "/"));
  const bootSeconds = integer(/^btime[ \t]+(\d+)$/m.exec(ports.read("/proc/stat"))?.[1]);
  const hz = ports.clockTicks();
  if (bootSeconds === null || !Number.isSafeInteger(hz) || hz <= 0) throw new Error("cannot determine Linux process start times");
  const gaps = { racedReads: 0, deniedReads: 0 };
  const startMs = ports.now();
  const frames = [];
  for (let index = 0; index < count; index++) {
    if (index > 0) await ports.sleep(intervalMs);
    frames.push(snapshot(roots, bootSeconds * 1000, hz, ports, gaps));
  }
  return { startMs, endMs: ports.now(), frames, gaps };
}

const rowTime = (row) => typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
const text = (value) => typeof value === "string" && value.length ? value : null;

/** Project existing ledger receipts into start-time candidates. The attempt timestamp is terminal. */
export function codexAttemptsFromLedger(rows) {
  const assignments = new Map();
  const attempts = new Map();
  for (const row of rows) {
    if (row.step === STEPS[0] && row.worker_assignment?.selected?.provider === "codex") {
      assignments.set(row.worker_assignment.id, row);
    }
  }
  for (const row of rows) {
    if (row.step !== STEPS[1]) continue;
    const id = text(row.selection_assignment_id);
    const assignment = assignments.get(id);
    if (!id || !assignment || row.run_id !== assignment.run_id || (row.provider && row.provider !== "codex")) continue;
    const runId = text(row.worker_run_id) ?? text(row.run_id);
    const duration = row.worker_duration_ms;
    const assignedAtMs = rowTime(assignment);
    const endedAtMs = rowTime(row);
    if (!runId || !Number.isFinite(duration) || duration <= 0 || !Number.isFinite(assignedAtMs) || !Number.isFinite(endedAtMs)) continue;
    const lane = assignment.benchmark_run?.work?.shape?.lane;
    attempts.set(id, { id, runId, assignedAtMs, startedAtMs: endedAtMs - duration,
      lane: text(row.worker_rung) ?? (lane?.state === "observed" ? text(lane.value) : null)
        ?? text(row.lane) ?? text(assignment.lane) ?? "unknown" });
  }
  return [...attempts.values()];
}

function observedProcesses(frames) {
  const processes = new Map();
  let previous = new Map();
  for (const frame of frames) {
    const current = new Map();
    for (const sample of frame) {
      const { pid, ppid, nsPids, startTicks, startedAtMs, atMs, readBytes, sqliteFd } = sample;
      const key = `${pid}:${startTicks}`;
      const process = processes.get(key) ?? { pid, ppid, nsPids, startedAtMs, firstSeenMs: atMs,
        lastSeenMs: atMs, samples: 0, processReadBytes: 0, sqliteWindowReadBytes: 0, sqliteFdSeconds: 0,
        readIntervals: 0, sqliteReadIntervals: 0, unknownFdSamples: 0 };
      processes.set(key, process);
      current.set(key, sample);
      process.lastSeenMs = atMs;
      process.samples++;
      if (sqliteFd === null) process.unknownFdSamples++;
      const before = previous.get(key);
      if (!before || atMs <= before.atMs) continue;
      const fdWindow = before.sqliteFd === true && sqliteFd === true;
      if (fdWindow) process.sqliteFdSeconds += (atMs - before.atMs) / 1000;
      if (readBytes === null || before.readBytes === null || readBytes < before.readBytes) continue;
      const delta = readBytes - before.readBytes;
      process.readIntervals++;
      process.processReadBytes += delta;
      if (fdWindow) {
        process.sqliteReadIntervals++;
        process.sqliteWindowReadBytes += delta;
      }
    }
    previous = current;
  }
  return [...processes.values()];
}

/** Frames are ordered snapshots. Every interval needs adjacent observations of the same PID lifetime. */
export function attributeCodexHomeReads(samples, attempts, { toleranceMs = DEFAULT_TOLERANCE_MS } = {}) {
  if (!Number.isFinite(toleranceMs) || toleranceMs < 0) throw new Error("--tolerance-ms must be nonnegative");
  const processes = observedProcesses(samples);
  const matches = new Map();
  const candidates = processes.map((process) => attempts.filter((attempt) => {
    const near = Math.abs(attempt.startedAtMs - process.startedAtMs) <= toleranceMs
      && process.startedAtMs >= attempt.assignedAtMs - toleranceMs;
    if (near) matches.set(attempt.id, (matches.get(attempt.id) ?? 0) + 1);
    return near;
  }));
  const runs = new Map();
  const unjoined = [];
  for (const [index, process] of processes.entries()) {
    const [attempt] = candidates[index];
    if (!attempt || candidates[index].length !== 1 || matches.get(attempt.id) !== 1) {
      unjoined.push({ ...process, reason: attempt ? "ambiguous-start" : "no-matching-attempt" });
      continue;
    }
    const { lane, runId } = attempt;
    const key = JSON.stringify([lane, runId]);
    const run = runs.get(key) ?? { lane, runId, sqliteWindowReadBytes: 0, sqliteReadIntervals: 0, processes: [] };
    run.sqliteWindowReadBytes += process.sqliteWindowReadBytes;
    run.sqliteReadIntervals += process.sqliteReadIntervals;
    run.processes.push({ ...process, assignmentId: attempt.id, attemptStartedAtMs: attempt.startedAtMs });
    runs.set(key, run);
  }
  return { runs: [...runs.values()], unjoined };
}

/** The NDJSON lines of one named ledger file, plain or gzip. A read error rejects the iteration. */
async function* ledgerLines(file) {
  const source = createReadStream(file);
  const input = file.endsWith(".gz") ? source.pipe(createGunzip()) : source;
  if (input !== source) source.on("error", (error) => input.destroy(error));
  input.setEncoding("utf8");
  let rest = "";
  for await (const chunk of input) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    yield* lines;
  }
  yield rest;
}

/**
 * Read only the ledger files the operator names, each plain or gzip NDJSON. It lists no directory and fetches no
 * archive, so an unnamed rotation is not read; each file's report names what it yielded and every row or read it lost.
 */
export async function readLedgerFiles(files, frames, toleranceMs) {
  const rows = [];
  const coverage = [];
  let earliest = Infinity;
  for (const frame of frames) for (const sample of frame) earliest = Math.min(earliest, sample.startedAtMs);
  if (!files.length || earliest === Infinity) return { attempts: [], coverage };
  // Read earlier assignments too: pre-spawn work can delay a launch beyond the join tolerance.
  const wanted = (row) => row.step === STEPS[0] ? row.worker_assignment?.selected?.provider === "codex"
    : row.step === STEPS[1] && rowTime(row) >= earliest - toleranceMs && typeof row.worker_duration_ms === "number";
  for (const file of files) {
    const report = { file, form: file.endsWith(".gz") ? "gzip" : "plain", lines: 0, rows: 0, newestTs: null, gaps: {} };
    const gap = (kind) => { report.gaps[kind] = (report.gaps[kind] ?? 0) + 1; };
    try {
      for await (const line of ledgerLines(file)) {
        if (!line.trim()) continue;
        report.lines++;
        let row;
        try {
          row = JSON.parse(line);
        } catch (error) {
          gap(error instanceof SyntaxError ? "malformedRow" : "unparsedRow");
          continue;
        }
        if (row === null || typeof row !== "object" || Array.isArray(row)) gap("malformedRow");
        else if (wanted(row)) {
          report.rows++;
          if (Number.isFinite(rowTime(row)) && (report.newestTs === null || rowTime(row) > Date.parse(report.newestTs))) report.newestTs = row.ts;
          rows.push(row);
        }
      }
    } catch (error) {
      gap(`unreadFile:${error?.code ?? error?.name ?? "unknown"}`);
    }
    coverage.push(report);
  }
  return { attempts: codexAttemptsFromLedger(rows), coverage };
}

export async function main([command, ...args], { ports = proc, log = console.log } = {}) {
  if (command !== "sample") throw new Error("usage: sample --codex-home <path> [--ledger <ledger.ndjson[.gz]>] [--samples 61] [--interval-ms 1000] [--tolerance-ms 2000]");
  const { values } = parseArgs({ args, options: {
    "codex-home": { type: "string", multiple: true, default: [] },
    ledger: { type: "string", multiple: true, default: [] },
    samples: { type: "string", default: "61" },
    "interval-ms": { type: "string", default: "1000" },
    "tolerance-ms": { type: "string", default: String(DEFAULT_TOLERANCE_MS) },
  } });
  const toleranceMs = integer(values["tolerance-ms"]);
  if (toleranceMs === null) throw new Error("--tolerance-ms must be a nonnegative integer");
  const { startMs, endMs, frames, gaps } = await sampleCodexHomeReads({
    homes: values["codex-home"], count: integer(values.samples), intervalMs: integer(values["interval-ms"]),
  }, ports);
  const { attempts, coverage } = await readLedgerFiles(values.ledger, frames, toleranceMs);
  log(JSON.stringify({ start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString(),
    samples: frames.length, toleranceMs, gaps, ledger: coverage, attemptCandidates: attempts.length,
    ...attributeCodexHomeReads(frames, attempts, { toleranceMs }),
    method: "Process read_bytes deltas with a matching SQLite FD at both endpoints. Coverage is a lower bound: short PIDs, gaps and final intervals are missed. Bytes span devices and can include unrelated reads. Start-time joins are inferred; unjoined PIDs include possible probes and uncovered runs.",
  }, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
