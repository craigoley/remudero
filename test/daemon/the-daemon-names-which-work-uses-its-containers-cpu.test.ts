// The daemon's tree sampler lists every process of the container. These tests hold what the CPU census makes of that list:
// the `daemon.container_cpu` row, that no time is counted twice, and the log request that ranks it. /proc and the clock are fakes.
import assert from "node:assert/strict";
import { test } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { CONTAINER_CPU_LINES, CONTAINER_CPU_STEP, cpuProgramName } from "#src/lib/container-cpu-census.js";
import { DEFAULT_WALK_LIMITS, defaultListProcesses, parseProcStat } from "#src/lib/host-memory-ledger.js";
import { createTreePeakSampler, daemonUntrackedWatch } from "#src/lib/host-memory-learning.js";
import { DAEMON_PID_ENV } from "#src/lib/ledger.js";
import { logRequestGuide, parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { THREAD_USE_ROW_MS } from "#src/lib/loop-stall-profiler.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const DAEMON = 900;
const HELPER = 901;
const DAEMON_ENV = { REMUDERO_DAEMON_PROCESS: "1", [DAEMON_PID_ENV]: String(DAEMON) };
/** `ending`: listed, but gone before its command line is read. */
interface Proc { parent: number; argv: string[]; own: number; waited?: number; start?: number; ending?: true }
type Row = Record<string, unknown> & { lines: Array<{ work: string; program: string; cpu_ms: number }> };

/** tini over the daemon, which has its spawn helper. CPU times are in ticks of 10 ms. */
function container(more: Record<number, Proc> = {}): Map<number, Proc> {
  return new Map<number, Proc>([[1, { parent: 0, argv: ["/sbin/tini"], own: 0 }], [DAEMON, { parent: 1, argv: ["node", "/r/dist/run-task.mjs", "daemon"], own: 500 }],
    [HELPER, { parent: DAEMON, argv: ["node", "--max-old-space-size=256", "-e", "code"], own: 5 }], ...Object.entries(more).map(([pid, p]): [number, Proc] => [Number(pid), p])]);
}

function daemonOver(procs: Map<number, Proc>, write?: (row: Row) => void) {
  const rows: Row[] = [];
  let now = 1_000;
  const clock = clockFromMillisFn(() => now);
  let usageMs: number | undefined = 1_000;
  let tick: () => void = () => assert.fail("no timer armed");
  const statOf = (pid: number, p: Proc): string => `${pid} (a b) S ${p.parent} ${"0 ".repeat(9)}${p.own} 0 ${p.waited ?? 0} 0 0 0 0 0 ${p.start ?? pid} 0 0`;
  const readFile = (path: string): string => {
    if (path === "/sys/fs/cgroup/cpu.stat" && usageMs !== undefined) return `usage_usec ${usageMs * 1_000}\nuser_usec 1\n`;
    const pid = Number(/^\/proc\/(\d+)\//.exec(path)?.[1]);
    const p = procs.get(pid);
    if (!p || (p.ending && path.endsWith("/cmdline"))) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    if (path.endsWith("/cmdline")) return `${p.argv.join("\0")}\0`;
    return path.endsWith("/stat") ? statOf(pid, p) : "VmRSS:\t1024 kB\nVmHWM:\t1024 kB\n";
  };
  const sampler = createTreePeakSampler({
    clock, readFile, setTimer: (fn) => { tick = fn; return undefined; }, clearTimer: () => undefined,
    listProcesses: () => defaultListProcesses(DEFAULT_WALK_LIMITS, clock, readFile, () => [...procs.keys()].map(String)),
    untracked: { ...daemonUntrackedWatch(DAEMON_ENV, DAEMON), relayPid: () => HELPER,
      write: (row) => { if (row.step === CONTAINER_CPU_STEP) (write ?? ((r: Row) => void rows.push(r)))(row as unknown as Row); } },
  });
  return { rows, sampler, pass: () => tick(), use: (ms: number | undefined) => { usageMs = ms; },
    /** The pass that is due for a row. */
    due: () => { now += THREAD_USE_ROW_MS; tick(); } };
}
const linesOf = (row: Row): Array<[string, string, number]> => row.lines.map((line) => [line.work, line.program, line.cpu_ms]);

test("the CPU census names each process by the work it belongs to and the program it runs", () => {
  const procs = container();
  const daemon = daemonOver(procs);
  daemon.pass(); // The baseline: what ran before the census began is nobody's use of this window.
  procs.set(10, { parent: DAEMON, argv: ["node", "/r/dist/child-entries/run-child.mjs"], own: 0 });
  daemon.sampler.track("run", 10, { work: "implement", onTestRunner: () => ({ finish: () => undefined }) });
  procs.set(10, { ...procs.get(10)!, own: 100 });
  procs.set(11, { parent: 10, argv: ["claude", "-p"], own: 300 });
  procs.set(12, { parent: 11, argv: ["node", "--test", "test/a.test.ts"], own: 20 });
  procs.set(13, { parent: 12, argv: ["node", "--import", "tsx", "test/a.test.ts"], own: 800 });
  procs.set(20, { parent: HELPER, argv: ["git", "-C", "/r", "-c", "a=b", "fetch", "origin"], own: 40 });
  procs.set(21, { parent: 20, argv: ["git", "index-pack", "--stdin"], own: 60 });
  procs.set(DAEMON, { ...procs.get(DAEMON)!, own: 1_100 });
  daemon.use(21_000);
  daemon.due();
  const [row] = daemon.rows;
  assert.deepEqual(linesOf(row!), [["implement tests", "test file", 8_000], ["daemon", "daemon", 6_000], ["implement", "claude", 3_000],
    ["implement", "run-child.mjs", 1_000], ["git fetch", "git index-pack", 600], ["git fetch", "git fetch", 400], ["implement tests", "node --test", 200]]);
  assert.deepEqual([row!.window_ms, row!.container_ms, row!.attributed_ms, row!.unattributed_ms, row!.omitted_ms], [THREAD_USE_ROW_MS, 20_000, 19_200, 800, 0]);
});

test("the CPU census counts a child it saw once, and gives the rest of an ended child's time to its parent", () => {
  const procs = container({ 30: { parent: DAEMON, argv: ["bash", "/r/scripts/x.sh"], own: 0 }, 31: { parent: 30, argv: ["gh"], own: 1_000 } });
  const daemon = daemonOver(procs);
  daemon.pass();
  procs.set(31, { ...procs.get(31)!, own: 1_100 });
  daemon.pass();
  // gh ends at 1,130 ticks, but its parent has not waited for it yet: nothing is counted, and nothing is forgotten.
  procs.delete(31);
  daemon.pass();
  procs.set(30, { ...procs.get(30)!, waited: 1_130 });
  daemon.pass();
  // A second child came and went between two passes.
  procs.set(30, { ...procs.get(30)!, waited: 1_180 });
  daemon.due();
  assert.deepEqual(linesOf(daemon.rows[0]!), [["x.sh", "gh", 1_000], ["x.sh", "x.sh (ended children)", 800]]);

  // The whole tree ends: the daemon waited for all of it, and only the last 20 ticks were never seen.
  procs.delete(30);
  procs.set(DAEMON, { ...procs.get(DAEMON)!, waited: 1_200 });
  daemon.due();
  assert.deepEqual(linesOf(daemon.rows[1]!), [["daemon", "daemon (ended children)", 200]]);
});

test("the CPU census counts a process that ended before its command line was read, under no name", () => {
  const procs = container();
  const daemon = daemonOver(procs);
  daemon.pass();
  procs.set(50, { parent: DAEMON, argv: ["git", "status"], own: 70, ending: true });
  daemon.due();
  assert.deepEqual(linesOf(daemon.rows[0]!), [["unknown", "unknown", 700]]);
});

test("the CPU census leaves an orphan's time that init waited for in the unattributed rest", () => {
  const procs = container({ 40: { parent: 1, argv: ["bash", "-c", "x"], own: 0 } });
  const daemon = daemonOver(procs);
  daemon.pass();
  procs.set(40, { ...procs.get(40)!, own: 100 });
  procs.set(1, { ...procs.get(1)!, waited: 700 });
  daemon.use(9_000);
  daemon.due();
  assert.deepEqual(linesOf(daemon.rows[0]!), [["bash", "bash", 1_000]]);
  assert.equal(daemon.rows[0]!.unattributed_ms, 7_000);
});

test("the CPU census keeps its window when the row cannot be written, and a pid used again is another process", () => {
  const procs = container({ 50: { parent: DAEMON, argv: ["codex"], own: 0, start: 1 } });
  const kept: Row[] = [];
  let full = true;
  const daemon = daemonOver(procs, (row) => { if (full) throw new Error("ENOSPC"); kept.push(row); });
  daemon.use(undefined);
  daemon.pass();
  procs.set(50, { ...procs.get(50)!, own: 100 });
  daemon.due();
  full = false;
  procs.set(50, { parent: DAEMON, argv: ["rg", "x"], own: 30, start: 2 });
  daemon.due();
  assert.deepEqual(linesOf(kept[0]!), [["codex", "codex", 1_000], ["rg", "rg", 300]]);
  assert.deepEqual([kept[0]!.window_ms, kept[0]!.container_ms, kept[0]!.unattributed_ms], [2 * THREAD_USE_ROW_MS, null, null], "no cgroup v2, so no total");
});

test("a CPU census row holds its costliest lines and the time of the rest", () => {
  const procs = container();
  const daemon = daemonOver(procs);
  daemon.pass();
  for (let i = 1; i <= CONTAINER_CPU_LINES + 2; i++) procs.set(100 + i, { parent: DAEMON, argv: [`tool${i}`], own: i });
  daemon.due();
  const row = daemon.rows[0]!;
  assert.deepEqual([row.lines.length, row.lines[0]!.program, row.omitted_lines, row.omitted_ms], [CONTAINER_CPU_LINES, `tool${CONTAINER_CPU_LINES + 2}`, 2, 30]);
});

test("a program is named without its arguments", () => {
  const named = (line: string): string => cpuProgramName(line.split(" "));
  assert.deepEqual(["node --import tsx src/run-task.ts sweep --x", "git --no-pager -C /secret log", "git", "nodejs -p 1", "node --token=abc", "node scripts/wrap.mjs --test", "/usr/bin/tsc -p ."].map(named),
    ["rmd sweep", "git log", "git", "node -e", "node", "wrap.mjs", "tsc"]);
  assert.equal(cpuProgramName([]), "unknown");
});

test("W1-T19183: a file that Node loads before the program is not the program", () => {
  const named = (line: string): string => cpuProgramName(line.split(" "));
  assert.deepEqual(["node --import tsx --import ./test/setup/tmp-hygiene.ts test/a.test.ts", "node --import tsx --import ./test/setup/tmp-hygiene.ts --test test/a.test.ts",
    "node --require ./setup.js src/run-task.ts sweep", "node --import /r/node_modules/tsx/dist/loader.mjs scripts/census.mjs", "node --import ./setup.ts -e code"].map(named),
    ["test file", "node --test", "rmd sweep", "census.mjs", "node -e"]);
});

test("W1-T19237: the CPU ranking names the spawn helper and its short children", () => {
  const procs = container();
  const daemon = daemonOver(procs);
  daemon.pass();
  procs.set(HELPER, { ...procs.get(HELPER)!, own: 25, waited: 300 });
  daemon.due();
  assert.deepEqual(linesOf(daemon.rows[0]!), [["spawn helper", "spawn helper (ended children)", 3_000], ["spawn helper", "spawn helper", 200]]);
});

test("the process listing carries each process's own CPU and that of the children it waited for", () => {
  const cpu = (): { own: number; waited: number } => defaultListProcesses(DEFAULT_WALK_LIMITS).rows.find((row) => row.pid === process.pid)!.cpu!;
  const before = cpu();
  const end = performance.now() + 60_000;
  while (cpu().own <= before.own) assert.ok(performance.now() < end, "a process that spins uses CPU");
  assert.deepEqual(parseProcStat(`7 (x) y) S 3 ${"0 ".repeat(9)}11 22 33 44 0 0 0 0 99`)?.cpu, { own: 33, waited: 77 });
  assert.equal(parseProcStat(`7 (x) S 3 ${"0 ".repeat(9)}? 22 33 44 0 0 0 0 99`)?.cpu, undefined);
});

test("a log request ranks the container's CPU by work and by program, and withholds a name that is no plain word", async (t) => {
  const at = "2026-12-20T03:00:00.000Z";
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "container_cpu", since: "2026-12-20T00:00:00.000Z" }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const line = (work: string, program: string, cpu_ms: unknown) => ({ work, program, cpu_ms });
  const rows = [
    { step: CONTAINER_CPU_STEP, ts: at, window_ms: 100_000, container_ms: 500_000, attributed_ms: 400_000, omitted_ms: 10_000,
      lines: [line("review", "claude", 300_000), line("daemon", "daemon", 50_000), line("odd", "a\nb@example.com", 1_000)] },
    { step: CONTAINER_CPU_STEP, ts: "2026-12-20T03:30:00.000Z", window_ms: 100_000, container_ms: null, attributed_ms: 100_000, omitted_ms: 0,
      lines: [line("review", "test file", 60_000), line("implement", "claude", "broken"), null] },
  ];
  const [answer] = await answerLogRequests(writeLedger(rows, { scope: t }).dir, [parsed.request]);
  assert.deepEqual(answer!.tables.map((table) => table.title), ["CPU of the container, in seconds", "Work", "Programs", "Programs of each work"]);
  assert.deepEqual(answer!.tables[0]!.rows, [["2", "200.0", "500.0", "500.0", "10.0", "2.50"]]);
  assert.deepEqual(answer!.tables[1]!.rows.slice(0, 2), [["review", "360.0", "72.0%", "1.80"], ["daemon", "50.0", "10.0%", "0.25"]]);
  assert.deepEqual(answer!.tables[2]!.rows[0], ["claude", "300.0", "60.0%", "1.50"]);
  assert.deepEqual(answer!.tables[3]!.rows[1], ["review", "test file", "60.0", "12.0%", "0.30"]);
  assert.ok(answer!.facts.includes("Times that were missing or unusable, counted as 0: 3"));
  assert.doesNotMatch(renderLogAnswer("q-1", "{}", answer!, at), /example\.com/);
  assert.match(logRequestGuide(), /^\| container_cpu \|/m);
  const [none] = await answerLogRequests(writeLedger([{ step: "daemon.memory", ts: at }], { scope: t }).dir, [parsed.request]);
  assert.match(none!.facts[0]!, /No CPU census row is recorded/);
});
