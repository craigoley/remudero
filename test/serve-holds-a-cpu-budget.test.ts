/**
 * W1-T13304: serve's container averaged 1.58 cores on 2026-11-17 while a thin API layer should idle near zero, and
 * nothing recorded it. The supervisor now writes serve.cpu_budget each hour (boots left out), and the serve-cpu-budget
 * invariant fires when two hours in a row pass SERVE_STEADY_CPU_BUDGET_CORES.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  evaluateIncidentInvariants, SERVE_CPU_BUDGET_RULE_ID, SERVE_CPU_BUDGET_STEP, SERVE_STEADY_CPU_BUDGET_CORES,
} from "#src/lib/incident-invariants.js";
import { readServeCpuLevel, SERVE_CPU_LEVEL_FILE } from "#src/lib/serve-cpu-level.js";
import { cgroupCpuUsageUsec, procCpuConsumers, SERVE_CPU_PROFILE_OVER_CORES } from "#src/lib/serve-cpu-meter.js";
import { createServeSupervisor, type GenerationProcess, type PreparedSlot, type ServeSupervisorOptions } from "#src/lib/serve-supervisor.js";
import { GENERATION_MESSAGES, type GenerationMessage } from "#src/lib/serve-generation.js";
import { SERVE_THREAD_PROFILE_STEP } from "#src/lib/serve-thread-profile.js";

const MIN = 60_000;
const CORE_USEC_PER_MIN = 60 * 1e6;

/** A supervisor whose generations promote at once; a boot costs `boot.ms` of clock and `boot.usec` of CPU. */
function world(blind = false, shares: Array<[string, number]> = [["node", 0.5], ["children", 0.3], ["libuv-worker", 0.2], ["V8 Worker", 0]], level?: NonNullable<ServeSupervisorOptions["cpuBudget"]>["level"]) {
  const state = { now: 0, usec: 0, boot: { ms: 0, usec: 0 } };
  const slots = new Map<string, PreparedSlot>();
  let forks = 0;
  const sent: GenerationMessage[] = [];
  const spawn: ServeSupervisorOptions["spawn"] = (command, env) => {
    slots.set(env.RMD_SERVE_READY_SOCKET!, JSON.parse(command.args[0]!) as PreparedSlot);
    forks += 1;
    const onMessage: Array<(m: GenerationMessage) => void> = [];
    const onExit: Array<(c: number | null, s: string | null) => void> = [];
    const generation: GenerationProcess = {
      pid: 1_000_000 + forks,
      send(message) {
        sent.push(message);
        if (message.type === "rmd.promote") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.promoted" })));
        if (message.type === "rmd.shed_workers") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.shed_workers_done", workers: 0 })));
        if (message.type === "rmd.drain") queueMicrotask(() => onExit.forEach((l) => l(0, null)));
      },
      onMessage: (l) => void onMessage.push(l),
      onExit: (l) => void onExit.push(l),
      kill: () => onExit.forEach((l) => l(null, "SIGKILL")),
    };
    return generation;
  };
  const get: ServeSupervisorOptions["get"] = async (socketPath, path) => {
    if (path === "/v1/version") {
      // The boot's cost lands while the new generation comes up.
      state.now += state.boot.ms;
      state.usec += state.boot.usec;
      state.boot = { ms: 0, usec: 0 };
      return { status: 200, body: JSON.stringify({ sha: slots.get(socketPath)?.sha }) };
    }
    return { status: 200, body: JSON.stringify({ ready: true, criteria: [] }) };
  };
  const ticks: Array<() => void> = [];
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let sha = 1;
  const supervisor = createServeSupervisor({
    coldSlot: { dir: "/cold", sha: "sha-1" },
    prepare: async (activeDir) => ({ dir: activeDir === "/slot-a" ? "/slot-b" : "/slot-a", sha: `sha-${++sha}` }),
    spawn, get,
    command: (slot) => ({ exec: "gen", execArgv: [], args: [JSON.stringify(slot)], cwd: slot.dir }),
    log: (step, extra) => void logs.push({ step, extra }),
    exit: () => {},
    clock: { now: () => state.now, iso: () => "" } as never,
    sleep: () => new Promise<void>(() => {}),
    freeMemory: () => undefined, rss: () => undefined, peakRss: () => 1_000,
    hostPressure: async () => ({ atMs: state.now, memAvailableBytes: 2 ** 40, swapInPagesPerSec: 0, psiSomeAvg10: 0, psiFullAvg10: 0, unread: [] }),
    upgradeThresholds: () => ({ hostReserveBytes: 0, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, staleMs: 600_000 }),
    socketPathFor: (n) => `/sock/${n}`,
    cpuBudget: {
      usageUsec: () => (blind ? undefined : state.usec),
      consumers: () => new Map(shares.map(([name, share]) => [name, state.usec / 1e6 * share])),
      every: (_ms, fn) => (ticks.push(fn), () => {}),
      ...(level ? { level } : {}),
    },
  });
  const rows = () => logs.filter((l) => l.step === SERVE_CPU_BUDGET_STEP).map((l) => l.extra!);
  return { supervisor, state, ticks, rows, logs, sent };
}

test("W1-T13304 criterion 1: the hourly row leaves boots out: steady_cores is usage outside boots over seconds outside boots", async () => {
  const w = world();
  await w.supervisor.start();
  assert.equal(w.ticks.length, 1, "the budget timer starts once serve is ready");
  // Hour one: a 10-minute boot at 2 cores, then 50 minutes at 0.1 core.
  w.state.boot = { ms: 10 * MIN, usec: 10 * 2 * CORE_USEC_PER_MIN };
  await w.supervisor.requestHandoff();
  assert.equal(w.logs.filter((l) => l.step === "serve.handoff_done").length, 1, "positive control: the handoff ran");
  w.state.now += 50 * MIN;
  w.state.usec += 50 * 0.1 * CORE_USEC_PER_MIN;
  w.ticks[0]!();
  const [row] = w.rows();
  assert.equal(row!.window_ms, 60 * MIN);
  assert.equal(row!.boot_ms, 10 * MIN);
  assert.equal(row!.usage_usec, (20 + 5) * CORE_USEC_PER_MIN);
  assert.equal(row!.steady_cores, 0.1, "the boot's 2 cores are not steady CPU (with it, 0.417)");
  assert.equal(row!.prev_steady_cores, null);
  assert.deepEqual((row!.top as Array<{ name: string }>).map((c) => c.name), ["node", "children", "libuv-worker"]);
  // Hour two carries hour one's reading.
  w.state.now += 60 * MIN;
  w.state.usec += 60 * 0.5 * CORE_USEC_PER_MIN;
  w.ticks[0]!();
  assert.equal(w.rows()[1]!.steady_cores, 0.5);
  assert.equal(w.rows()[1]!.prev_steady_cores, 0.1);
});

const at = (ms: number) => new Date(Date.parse("2026-11-17T00:00:00.000Z") + ms).toISOString();
const budgetRow = (hour: number, steady: number | null, prev: number | null) => ({
  ts: at(hour * 60 * MIN), step: SERVE_CPU_BUDGET_STEP, steady_cores: steady, prev_steady_cores: prev,
  top: [{ name: "node", cores: 0.9 }, { name: "children", cores: 0.4 }, { name: "libuv-worker", cores: 0.2 }, { name: "V8 Worker", cores: 0.1 }],
});
const fired = (rows: Record<string, unknown>[], hour: number) =>
  evaluateIncidentInvariants(rows, Date.parse(at(hour * 60 * MIN + MIN))).filter((f) => f.ruleId === SERVE_CPU_BUDGET_RULE_ID);

test("W1-T13441 criterion 3: serve.cpu_budget lists every named thread over the floor, not only the top three", async () => {
  // 1 core for the hour: views 0.54, main 0.36, then three more named threads and one under the floor.
  const w = world(false, [["rmd-rm-views", 0.54], ["MainThread", 0.36], ["rmd-board", 0.05], ["rmd-rm-txn-wrtr", 0.03], ["V8Worker", 0.018], ["rmd-plan-reload", 0.002]]);
  await w.supervisor.start();
  w.state.now += 60 * MIN;
  w.state.usec += 60 * CORE_USEC_PER_MIN;
  w.ticks[0]!();
  const row = w.rows().at(-1)!;
  assert.deepEqual((row.top as Array<{ name: string }>).map((c) => c.name), ["rmd-rm-views", "MainThread", "rmd-board"], "top stays three: the serve-cpu-budget rule reads it");
  assert.deepEqual(row.threads, [
    { name: "rmd-rm-views", cores: 0.54 }, { name: "MainThread", cores: 0.36 }, { name: "rmd-board", cores: 0.05 },
    { name: "rmd-rm-txn-wrtr", cores: 0.03 }, { name: "V8Worker", cores: 0.018 },
  ], "every thread at or over SERVE_CPU_BUDGET_THREAD_FLOOR_CORES, hottest first; rmd-plan-reload's 0.002 is under it");
});

test("W1-T13304 criterion 2: serve-cpu-budget fires on two hours in a row over budget and names the top three consumers", () => {
  assert.equal(SERVE_STEADY_CPU_BUDGET_CORES, 0.3);
  assert.equal(fired([budgetRow(1, 1.2, null)], 1).length, 0, "one hour over budget is not enough");
  assert.equal(fired([budgetRow(1, 0.2, null), budgetRow(2, 1.2, 0.2)], 2).length, 0, "the hour before was under budget");
  const findings = fired([budgetRow(1, 1.2, null), budgetRow(2, 1.1, 1.2)], 2);
  assert.equal(findings.length, 1, "positive control: two hours over budget fire");
  assert.match(findings[0]!.message, /node=0\.9, children=0\.4, libuv-worker=0\.2;?/);
  assert.doesNotMatch(findings[0]!.message, /V8 Worker/);
});

test("W1-T13304 criterion 3: an unreadable cgroup writes steady_cores null and never fires", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cpu-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(cgroupCpuUsageUsec(join(dir, "absent")), undefined, "a missing cpu.stat is unknown, not zero");
  writeFileSync(join(dir, "cpu.stat"), "usage_usec 1234\nuser_usec 1000\n");
  assert.equal(cgroupCpuUsageUsec(join(dir, "cpu.stat")), 1234, "positive control: a readable cpu.stat");
  const blind = world(true);
  await blind.supervisor.start();
  for (let hour = 0; hour < 2; hour += 1) {
    blind.state.now += 60 * MIN;
    blind.state.usec += 60 * 2 * CORE_USEC_PER_MIN;
    blind.ticks[0]!();
  }
  const rows = blind.rows();
  assert.deepEqual(rows.map((r) => [r.usage_usec, r.steady_cores]), [[null, null], [null, null]]);
  assert.equal(fired(rows.map((r, i) => ({ ...r, ts: at((i + 1) * 60 * MIN) })), 2).length, 0);
  assert.equal(fired([budgetRow(1, null, null), budgetRow(2, null, null)], 2).length, 0);
  mkdirSync(join(dir, "proc"));
  assert.equal(procCpuConsumers([999_999], join(dir, "proc")).size, 0, "a pid that is gone adds no consumer");
});

test("W1-T17589 criterion 1: an hour over budget asks the active generation for a thread profile; an hour under it does not", async () => {
  const w = world();
  await w.supervisor.start();
  const asks = () => w.sent.filter((m) => m.type === GENERATION_MESSAGES.threadProfile);
  w.state.now += 60 * MIN;
  w.state.usec += 60 * 0.2 * CORE_USEC_PER_MIN;
  w.ticks[0]!();
  assert.equal(w.rows()[0]!.steady_cores, 0.2, "positive control: the hour was read");
  assert.equal(asks().length, 0, "an hour under budget asks for nothing");
  w.state.now += 60 * MIN;
  w.state.usec += 60 * 0.8 * CORE_USEC_PER_MIN;
  w.ticks[0]!();
  assert.equal(asks().length, 1, "an hour over budget asks once");
  assert.equal(asks()[0]!.reason, "over_budget");
  assert.equal(asks()[0]!.steadyCores, 0.8);
  assert.ok(w.logs.some((l) => l.step === "serve.thread_profile_asked" && l.extra?.steady_cores === 0.8), "the ask is ledgered");
});

test("W1-T17589 criterion 2: invariant:one-budget: the supervisor's profile threshold is the incident rule's budget", () => {
  assert.equal(SERVE_CPU_PROFILE_OVER_CORES, SERVE_STEADY_CPU_BUDGET_CORES);
});

test("W1-T17589 criterion 1: the serve-cpu-budget incident quotes each process's newest thread profile", () => {
  const profile = (hour: number, processName: string, thread: string, fn: string) => ({
    ts: at(hour * 60 * MIN + 30_000), step: SERVE_THREAD_PROFILE_STEP, process: processName, ok: true, ms: 60_000,
    threads: [{ thread, sampledMs: 60_000, idleMs: 9_000, busyMs: 51_000, self: [{ function: fn, module: "src/lib/board-projection.ts", line: 1252, ms: 22_000 }], inclusive: [] }],
  });
  const rows = [budgetRow(1, 0.8, 0.7), profile(1, "read-model", "rmd-rm-heavy-vw", "ingest"), budgetRow(2, 0.9, 0.8),
    profile(2, "generation", "MainThread", "ndjsonLines")];
  const [finding] = fired(rows, 2);
  assert.ok(finding, "positive control: two hours over budget fire");
  assert.match(finding.message, /read-model @[^:]+:\d\d:\d\d\.\d+Z: rmd-rm-heavy-vw 85% busy \[ingest src\/lib\/board-projection\.ts:1252 22000ms\]/);
  assert.match(finding.message, /generation @.*MainThread 85% busy \[ndjsonLines/);
  const [bare] = fired([budgetRow(1, 0.8, 0.7), budgetRow(2, 0.9, 0.8)], 2);
  assert.doesNotMatch(bare!.message, /profile:/, "with no profile row the message is as before");
});

// W1-T17581: OBSERVED 2026-12-20, the read-model child (the generation's own child process) ran 0.36 of the serve
// container's 0.88 cores and serve.cpu_budget's top list never named it.
function procStat(pid: number, comm: string, utime: number, cutime = 0): string {
  // Fields 3.. after "(comm) ": state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime cutime cstime
  return `${pid} (${comm}) S 1 1 1 0 -1 0 0 0 0 0 ${utime} 0 ${cutime} 0 20 0 1 0\n`;
}

function fakeProcess(proc: string, pid: number, threads: Array<[tid: number, comm: string, utime: number, children?: number[]]>,
  opts: { cmdline?: string[]; comm?: string; cutime?: number } = {}): void {
  mkdirSync(join(proc, String(pid), "task"), { recursive: true });
  writeFileSync(join(proc, String(pid), "stat"), procStat(pid, opts.comm ?? "node", 0, opts.cutime ?? 0));
  writeFileSync(join(proc, String(pid), "comm"), `${opts.comm ?? "node"}\n`);
  writeFileSync(join(proc, String(pid), "cmdline"), `${(opts.cmdline ?? ["node"]).join("\0")}\0`);
  for (const [tid, comm, utime, children] of threads) {
    mkdirSync(join(proc, String(pid), "task", String(tid)), { recursive: true });
    writeFileSync(join(proc, String(pid), "task", String(tid), "stat"), procStat(tid, comm, utime));
    if (children !== undefined) writeFileSync(join(proc, String(pid), "task", String(tid), "children"), children.map((c) => `${c} `).join(""));
  }
}

test("W1-T17581 criterion 1: serve.cpu_budget's consumers name a live child of the generation by its process marker, thread by thread", (t) => {
  const proc = mkdtempSync(join(tmpdir(), "rmd-cpu-budget-children-"));
  t.after(() => rmSync(proc, { recursive: true, force: true }));
  fakeProcess(proc, 1, [[1, "node", 10, [10]]], { cutime: 5 });
  fakeProcess(proc, 10, [[10, "MainThread", 500, [20, 30]], [11, "rmd-board", 60]], { cutime: 40 });
  fakeProcess(proc, 20, [[20, "MainThread", 300], [21, "rmd-rm-slowlane", 700, [40]]],
    { cmdline: ["node", "/srv/dist/child-entries/worker-lib-read-model-worker.mjs", "--rmd-read-model-process"] });
  fakeProcess(proc, 30, [[30, "git", 9]], { comm: "git", cmdline: ["git", "status"] });
  fakeProcess(proc, 40, [[40, "tsc", 3]], { comm: "tsc" });
  const consumers = procCpuConsumers([1, 10], proc);
  assert.equal(consumers.get("read-model/rmd-rm-slowlane"), 7, "the child's slow lane is named under its marker");
  assert.equal(consumers.get("read-model/MainThread"), 3);
  assert.equal(consumers.get("git/git"), 0.09, "an unmarked child is named by its comm");
  assert.equal(consumers.get("tsc/tsc"), 0.03, "a grandchild is walked too");
  assert.equal(consumers.get("MainThread"), 5, "the generation keeps its own unprefixed names");
  assert.equal(consumers.get("node/MainThread"), undefined, "a named pid found as a child is not counted twice");
  assert.equal(consumers.get("children"), 0.45, "reaped children still come from the named pids' own stat");
});

test("W1-T17581 criterion 2: invariant:named-pids-unchanged — a kernel without task children files gives exactly the named pids' threads", (t) => {
  const proc = mkdtempSync(join(tmpdir(), "rmd-cpu-budget-nochildren-"));
  t.after(() => rmSync(proc, { recursive: true, force: true }));
  fakeProcess(proc, 10, [[10, "MainThread", 500], [11, "rmd-board", 60]], { cutime: 40 });
  assert.deepEqual([...procCpuConsumers([10, 999_999], proc)].sort(), [["MainThread", 5], ["children", 0.4], ["rmd-board", 0.6]]);
});

test("W1-T19215: serve is compared with its own level: twice that for two hours fires, and 0.3 cores alone does not", async () => {
  const own = (hour: number, steady: number, prev: number, grew: string | null = null) => ({ ...budgetRow(hour, steady, prev), own_level_cores: 0.6, grew });
  assert.equal(fired([own(1, 0.9, 0.9), own(2, 0.9, 0.9)], 2).length, 0, "over 0.3 cores, but no jump");
  assert.equal(fired([own(1, 0.6, 0.6), own(2, 1.3, 0.6)], 2).length, 0, "one hour is not enough");
  const [jump] = fired([own(1, 1.3, 0.6), own(2, 1.3, 1.3)], 2);
  assert.match(jump!.message, /^steady 1\.3 cores \(previous hour 1\.3; its own level 0\.6\), budget 0\.3; top: node=0\.9/);
  const [rise] = fired([own(1, 0.7, 0.7, "serve: thread: views is dearer")], 1);
  assert.match(rise!.message, /its own level 0\.6, and it grew: serve: thread: views is dearer\)/);
});

test("W1-T19215: the hourly row carries serve's own level, and an unread or old one leaves the fixed budget in force", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cpu-level-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-12-26T12:00:00.000Z"), file = join(dir, SERVE_CPU_LEVEL_FILE);
  assert.equal(readServeCpuLevel(dir, now), undefined, "no file");
  writeFileSync(file, '{"day":');
  assert.equal(readServeCpuLevel(dir, now), undefined, "a torn file");
  writeFileSync(file, '{"day":"2026-12-22","cores":0.6}');
  assert.equal(readServeCpuLevel(dir, now), undefined, "an old level");
  const level = { day: "2026-12-25", cores: 0.6, grew: "serve: total is dearer" };
  writeFileSync(file, JSON.stringify(level));
  assert.deepEqual(readServeCpuLevel(dir, now), level);
  for (const [read, cores, grew] of [[() => readServeCpuLevel(dir, now), 0.6, level.grew], [() => undefined, null, null]] as const) {
    const w = world(false, undefined, read);
    await w.supervisor.start();
    w.state.now += 60 * MIN;
    w.ticks[0]!();
    assert.deepEqual([w.rows()[0]!.own_level_cores, w.rows()[0]!.grew], [cores, grew]);
  }
  const unknown = (hour: number) => ({ ...budgetRow(hour, 0.9, 0.9), own_level_cores: null, grew: null });
  assert.equal(fired([unknown(1), unknown(2)], 2).length, 1, "with no level known, 0.3 cores is the bound as before");
});
