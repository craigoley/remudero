import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { cpuHistory, foldCpuDays, runCpuWaste, SERVE_THREAD_FLOOR_CORES, type CpuDay, type CpuWastePorts } from "#src/lib/cpu-waste.js";
import { daemonBoot } from "#src/lib/daemon.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { gitMemoryHistory, MEMORY_WASTE_OFF } from "#src/lib/memory-waste.js";
import { readServeCpuLevel } from "#src/lib/serve-cpu-level.js";
import { SERVE_CPU_BUDGET_THREAD_FLOOR_CORES } from "#src/lib/serve-cpu-meter.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST = Date.UTC(2026, 11, 1);
const LANDING = "src/lib/feedback-landing.ts";
const LEDGER = "src/lib/ledger-union.ts";

/** One day of the fleet: seconds of the daemon's main thread an hour by function, and the runs and passes it started. */
interface Day { daemon?: Record<string, number>; load?: number; triage?: number; triageMs?: number; garden?: number; container?: Record<string, number>; serve?: number; trials?: number; bootEvery?: number; supervisor?: string }
const NORMAL = { [`sweep ${LANDING}`]: 300, [`parse ${LEDGER}`]: 600 };

function fleet(t: TestContext) {
  const stateDir = makeTempDir("cpu-waste");
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const rows: Row[] = [];
  const events: Array<{ step: string; fields: Row }> = [];
  let days = 0;
  const control = { unread: false, underWay: undefined as string | undefined, changed: async (_from: string, _to: string, _files: readonly string[]) => false };
  const ports: CpuWastePorts = {
    stateDir, log: (step, fields) => void events.push({ step, fields }),
    changed: (from, to, files) => control.changed(from, to, files), underWay: async () => control.underWay,
    clock: { now: () => FIRST + days * DAY + HOUR },
    rows: async function* (_dir, since, onUnread) {
      if (control.unread) onUnread("ledger.1.ndjson.gz");
      yield* rows.filter((row) => String(row.ts) >= since);
    },
  };
  const add = ({ daemon = NORMAL, load = 80, triage = 16, triageMs = 30_000, garden = 60_000, container = { "daemon / daemon": 900, "builds / test file": 1500 },
    serve = 0.2, trials = 9_000_000, bootEvery = 24, supervisor = days === 0 ? "sup0" : undefined }: Day = {}): void => {
    const start = FIRST + days * DAY;
    const row = (ms: number, step: string, fields: Row): void => void rows.push({ ts: new Date(start + ms).toISOString(), step, ...fields });
    const frames = (seconds: Record<string, number>, share: number): Row[] => Object.entries(seconds).sort((a, b) => b[1] - a[1])
      .map(([name, s]) => ({ function: name.split(" ")[0], url: name.split(" ")[1], line: 1, self_ms: s * 1_000 * share }));
    const total = (seconds: Record<string, number>): number => Object.values(seconds).reduce((sum, s) => sum + s, 0) * 1_000;
    // The daemon, the engine of its children and serve each run a commit of their own, and serve's supervisor stays up.
    if (supervisor !== undefined) row(0, "serve.supervisor_start", { sha: supervisor });
    row(1, "serve.handoff_done", { fromSha: `srv${days - 1}`, toSha: `srv${days}` });
    for (let hour = 0; hour < 24; hour++) {
      if (hour % bootEvery === 0) row(hour * HOUR, "daemon.boot", { head_sha: `sha${days}` });
      const started = bootEvery < 24 && hour % bootEvery === 0;
      row(hour * HOUR + 2, "serve.cpu_budget", { steady_cores: serve * (started ? 2 : 1), window_ms: HOUR, boot_ms: started ? 60_000 : 0,
        threads: [started ? { name: "children", cores: serve * 5 } : { name: "read-model", cores: serve / 2 }] });
      for (const half of [0, 1]) {
        const young = hour % bootEvery === 0 && half === 0;
        row(hour * HOUR + half * HOUR / 2 + 10 * 60_000, "daemon.main_thread_cpu", { profiled_ms: HOUR / 2, busy_ms: young ? 1_500_000 : total(daemon) / 2, top_callers: frames(daemon, 0.5) });
        row(hour * HOUR + half * HOUR / 2 + 10 * 60_000, "daemon.container_cpu", { window_ms: HOUR / 2, container_ms: total(container) / 2,
          lines: Object.entries(container).map(([name, s]) => ({ work: name.split(" / ")[0], program: name.split(" / ")[1], cpu_ms: s * 500 })), omitted_lines: 0 });
      }
    }
    for (let i = 0; i < load; i++) row(i * DAY / load + 5, "run_child.spawned", { engine_sha: `eng${days}`, child_pid: i });
    for (let i = 0; i < triage; i++) row(i * DAY / triage + 6, "run_child.main_thread_cpu", { actor_pid: i, kind: "triage", cpu_ms: triageMs, children_cpu_ms: 0, top_callers: [{ function: "read", url: LEDGER, self_ms: triageMs }] });
    row(DAY - HOUR, "garden.pass", { name: "judge", cpuMs: garden, descendantCpuMs: 0 });
    // A garden pass and a measurement write a run child's row too. Both are counted elsewhere, so neither is a kind here.
    for (const kind of ["garden judge", "measurement"]) for (let i = 0; i < 20; i++) row(i * HOUR + 7, "run_child.main_thread_cpu", { kind, cpu_ms: garden, children_cpu_ms: 0, top_callers: [] });
    row(DAY - 2 * HOUR, "field-trials.refresh", { cpuMs: trials, descendantCpuMs: 60_000, elapsedMs: trials });
    row(DAY - 2 * HOUR + 1, "field-trials.refresh", { snapshotAsOf: null });
    rows.sort((a, b) => String(a.ts) < String(b.ts) ? -1 : 1);
    days += 1;
  };
  const steps = (step: string): Row[] => events.filter((event) => event.step === step).map((event) => event.fields);
  const next = async (day?: Day): Promise<Row> => { add(day); await runCpuWaste(ports); return steps("cpu_waste.found").at(-1)!; };
  /** Eight ordinary days, enough for a level and a best week. */
  const settle = async (): Promise<void> => { for (let i = 0; i < 8; i++) add(); await runCpuWaste(ports); };
  return { ports, control, add, next, settle, steps, stateDir };
}
const grown = (found: Row): string[] => (found.would_file as string[]).filter((line) => /dearer|more often/.test(line));

test("W1-T19182: a source file that costs more on two days running is named with its rise and the commits between, and one dear day is not", async (t) => {
  const { next, settle, steps } = fleet(t);
  await settle();
  const dear = { daemon: { ...NORMAL, [`sweep ${LANDING}`]: 900 } };
  assert.deepEqual(grown(await next(dear)), []);
  assert.deepEqual(grown(await next(dear)), [`daemon: ${LANDING} is dearer, 300.0 s to 900.0 s each hour, 0.17 cores, sha7..sha9`]);
  const day = steps("cpu_waste.day").at(-1) as unknown as CpuDay;
  assert.equal(day.load, 80);
  assert.deepEqual(day.kinds.daemon, { unit: "hour", runs: 24, unseen: 0, shas: ["sha9"], parts: { total: 1_500_000, [LANDING]: 900_000, [LEDGER]: 600_000 } });
  assert.deepEqual(Object.keys(day.kinds), ["Field Trials", "child: triage", "container", "daemon", "garden: judge", "serve"]);
});

test("W1-T19182: a rise that lifts the recent days with it still stands above the best week", async (t) => {
  const { next, settle } = fleet(t);
  await settle();
  let found: Row = {};
  for (let i = 1; i <= 14; i++) found = await next({ daemon: { ...NORMAL, [`sweep ${LANDING}`]: 300 + 40 * i } });
  assert.match(grown(found)[0]!, /feedback-landing\.ts is dearer, 300\.0 s to 860\.0 s/);
});

test("W1-T19182: a function that is renamed, split or moved to another file is no growth", async (t) => {
  const { next, settle } = fleet(t);
  await settle();
  const renamed = { daemon: { [`sweepOnce ${LANDING}`]: 180, [`sweepRest ${LANDING}`]: 120, [`parse ${LEDGER}`]: 600 } };
  await next(renamed);
  assert.deepEqual(grown(await next(renamed)), []);
  const moved = { daemon: { "sweep src/lib/landing-pass.ts": 900 } };
  await next(moved);
  const found = await next(moved);
  assert.deepEqual(grown(found), []);
  assert.ok((found.not_findings as string[]).some((note) => /landing-pass\.ts is dearer.*its whole process did not grow/.test(note)));
});

test("W1-T19182: a function that was always just below the list's cut does not seem to come from nothing", async (t) => {
  const { add, next, ports } = fleet(t);
  const many = (own: number, first = 400): Day => ({ daemon: { ...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i} src/lib/f${i}.ts`, i === 0 ? first : 400])), [own < 390 ? "last src/lib/last.ts" : `sweep ${LANDING}`]: Math.max(own, 390) } });
  for (let i = 0; i < 8; i++) add(many(0));
  await runCpuWaste(ports);
  // Read as nothing before, its 470 s would be a rise, and the whole thread did rise.
  await next(many(470, 700));
  assert.deepEqual(grown(await next(many(470, 700))), []);
});

test("W1-T19182: more children at the same cost are named as more runs, and a busier daemon is no finding", async (t) => {
  const { next, settle } = fleet(t);
  await settle();
  const busy = { load: 240, triage: 90, daemon: { [`sweep ${LANDING}`]: 900, [`parse ${LEDGER}`]: 1800 } };
  await next(busy);
  const found = await next(busy);
  assert.deepEqual(grown(found), ["child: triage runs more often: 128 to 720 a day, 0.21 cores, eng7..eng9"]);
  assert.ok((found.not_findings as string[]).some((note) => /ledger-union\.ts is dearer.*no more than the day's work grew/.test(note)));
});

test("W1-T19182: with nothing grown the costliest part is named, once no work on it is under way", async (t) => {
  const { control, next, settle, steps } = fleet(t);
  await settle();
  assert.deepEqual(steps("cpu_waste.found").at(-1)!.would_file, ["container: builds / test file, 1500.0 s each hour, 0.42 cores"]);
  control.underWay = "W1-T1";
  const found = await next();
  assert.deepEqual(found.would_file, []);
  assert.deepEqual((found.held as string[])[0], "container: builds / test file, 1500.0 s each hour, 0.42 cores, held by W1-T1");
});

test("W1-T19182: a garden pass and a serve thread are judged like any other work", async (t) => {
  const { next, settle } = fleet(t);
  await settle();
  // A pass a day that costs 2,000 s more is worth 0.02 cores, which is no finding.
  await next({ garden: 2_060_000 });
  assert.deepEqual(grown(await next({ garden: 2_060_000 })), []);
  const dear = { garden: 3_600_000, serve: 0.5 };
  await next(dear);
  assert.deepEqual(grown(await next(dear)), ["serve: thread: read-model is dearer, 378.0 s to 900.0 s each hour, 0.14 cores, srv9..srv11",
    "garden: judge: its own process is dearer, 60.0 s to 3600.0 s each pass, 0.04 cores, sha7..sha11"]);
});

test("W1-T19182: a start is left out, so a day of many restarts is no dear day", async (t) => {
  const { next, settle, steps } = fleet(t);
  await settle();
  await next({ bootEvery: 2 });
  assert.deepEqual(grown(await next({ bootEvery: 2 })), []);
  // Serve's row of an hour with a start books the ended processes to "children", and that hour is left out whole.
  const day = steps("cpu_waste.day").at(-1) as unknown as CpuDay;
  assert.deepEqual(Object.keys(day.kinds.serve!.parts), ["total", "thread: read-model"]);
});

test("W1-T19182: days counted by older code are forgotten for that kind alone", async (t) => {
  /** The code that counts changed between the seventh and the eighth commit of one program. */
  const changedIn = (program: string, file: string) => async (from: string, to: string, files: readonly string[]): Promise<boolean> =>
    files.includes(file) && from.startsWith(program) && Number(from.slice(3)) < 8 && Number(to.slice(3)) >= 8;
  const profiler = "src/lib/loop-stall-profiler.ts";
  const { control, next, settle } = fleet(t);
  await settle();
  control.changed = changedIn("sha", profiler);
  const dear = { daemon: { ...NORMAL, [`sweep ${LANDING}`]: 900 }, garden: 9_600_000 };
  assert.deepEqual((await next(dear)).recounted, ["daemon to 2026-12-08"]);
  assert.deepEqual(grown(await next(dear)).map((line) => line.split(" is dearer")[0]), ["garden: judge: its own process"]);
  // The children's engine moved first: the daemon's days were still counted as before.
  const other = fleet(t);
  await other.settle();
  other.control.changed = changedIn("eng", profiler);
  assert.deepEqual((await other.next()).recounted, ["child: triage to 2026-12-08"]);
  // A newer serve does not count itself: its supervisor does, and that one still runs its old commit.
  other.control.changed = changedIn("srv", "src/lib/serve-cpu-meter.ts");
  assert.deepEqual((await other.next()).recounted, []);
});

/** A code change between the seventh and the eighth commit of every program; serve's supervisor was replaced that day too. */
const everyProgramChanged = (...changed: string[]) => async (from: string, to: string, files: readonly string[]): Promise<boolean> =>
  files.some((file) => changed.includes(file)) && Number(from.slice(3)) < 8 && Number(to.slice(3)) >= 8;

test("W1-T19541: a change to serve's supervisor or to the log request form forgets no day of any kind", async (t) => {
  const { control, next, settle } = fleet(t);
  await settle();
  control.changed = everyProgramChanged("src/lib/serve-supervisor.ts", "src/lib/log-request.ts");
  assert.deepEqual((await next({ supervisor: "sup8" })).recounted, []);
});

test("W1-T19541: a change to serve's meter or to the naming of a frame's file still forgets the days before it", async (t) => {
  const serve = fleet(t);
  await serve.settle();
  serve.control.changed = everyProgramChanged("src/lib/serve-cpu-meter.ts");
  assert.deepEqual((await serve.next({ supervisor: "sup8" })).recounted, ["serve to 2026-12-08"]);
  const places = fleet(t);
  await places.settle();
  places.control.changed = everyProgramChanged("src/lib/frame-place.ts");
  assert.deepEqual((await places.next()).recounted, ["child: triage to 2026-12-08", "daemon to 2026-12-08"]);
});

test("W1-T19541: every file whose change forgets days exists, so a moved file cannot silently stop counting", async (t) => {
  const { control, next, settle } = fleet(t);
  await settle();
  const watched = new Set<string>();
  control.changed = async (_from, _to, files) => { for (const file of files) watched.add(file); return false; };
  await next({ supervisor: "sup8" });
  assert.ok(watched.has("src/lib/loop-stall-profiler.ts"), "positive control: the watched files were seen");
  assert.deepEqual([...watched].filter((file) => !existsSync(join(REPO_ROOT, file))), []);
});

test("W1-T19182: each kind of work names the commit that ran it, from the rows the programs write", async () => {
  const at = (minute: number): string => new Date(FIRST + minute * 60_000).toISOString();
  const boot: Row[] = [];
  await daemonBoot((step, extra = {}) => void boot.push({ ts: at(0), step, ...extra }), { PATH: "/usr/bin:/bin", HOME: "/home/op", RMD_SPAWN_HELPER: "off" },
    undefined, undefined, undefined, undefined, undefined, false, undefined, "dddd");
  const child = (minute: number, actor_pid: number): Row => ({ ts: at(minute), step: "run_child.main_thread_cpu", kind: "triage", actor_pid, cpu_ms: 1, children_cpu_ms: 0, top_callers: [] });
  const hour = (h: number): Row[] => [{ ts: at(h * 60 + 50), step: "daemon.main_thread_cpu", profiled_ms: HOUR, busy_ms: 1, top_callers: [] },
    { ts: at(h * 60 + 51), step: "serve.cpu_budget", steady_cores: 0.2, window_ms: HOUR, boot_ms: 0, threads: [] }];
  const running = { supervisor: "ssss", serve: "aaaa" };
  const [day] = await foldCpuDays((async function* () {
    yield* boot;
    yield { ts: at(1), step: "run_child.spawned", engine_sha: "e111", child_pid: 1 };
    yield { ts: at(2), step: "run_child.spawned", engine_sha: "e222", child_pid: 2 };
    // Started before the engine moved, and ended after it.
    for (let i = 0; i < 10; i++) yield child(3 + i, 1);
    for (let h = 0; h < 6; h++) {
      yield* hour(h);
      if (h === 2) yield { ts: at(h * 60 + 55), step: "serve.handoff_done", fromSha: "aaaa", toSha: "bbbb" };
    }
  })(), "2026-12-01", "2026-12-01", running);
  assert.deepEqual(Object.fromEntries(Object.entries(day!.kinds).map(([kind, { shas, countedBy }]) => [kind, { shas, countedBy }])), {
    "child: triage": { shas: ["e111"], countedBy: undefined }, daemon: { shas: ["dddd"], countedBy: undefined }, serve: { shas: ["aaaa", "bbbb"], countedBy: ["ssss"] },
  });
  assert.deepEqual(running, { supervisor: "ssss", serve: "bbbb", daemon: "dddd", child: "e222" });
});

test("W1-T19182: a day is judged once, and a ledger that was not read whole, a running pass or the off switch judges nothing", async (t) => {
  const { add, control, ports, settle, stateDir, steps } = fleet(t);
  await settle();
  await runCpuWaste(ports);
  assert.equal(steps("cpu_waste.found").length, 1);
  add();
  control.unread = true;
  await runCpuWaste(ports);
  assert.deepEqual(steps("cpu_waste.declined").at(-1), { reason: "ledger read incomplete", unread: 1, failed: true });
  control.unread = false;
  const lock = acquireDrainLock(join(stateDir, "cpu-waste-state.lock"));
  await runCpuWaste(ports);
  lock.release();
  assert.deepEqual(steps("cpu_waste.declined").at(-1), { reason: "another CPU pass is running", failed: false });
  assert.equal(SERVE_THREAD_FLOOR_CORES, SERVE_CPU_BUDGET_THREAD_FLOOR_CORES, "the loop restates the floor and the switch below");
  writeFileSync(join(stateDir, MEMORY_WASTE_OFF), "");
  await runCpuWaste(ports);
  assert.equal(steps("cpu_waste.found").length, 1);
  rmSync(join(stateDir, MEMORY_WASTE_OFF));
  await runCpuWaste(ports);
  assert.equal(steps("cpu_waste.found").at(-1)!.day, "2026-12-09");
});

test("W1-T19182: without rows of its own the loop reads the real ledger", async (t) => {
  const stateDir = makeTempDir("cpu-waste");
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  writeFileSync(join(stateDir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-12-01T05:00:00.000Z", step: "garden.pass", name: "judge", cpuMs: 1_000 })}\n`);
  const events: string[] = [];
  await runCpuWaste({ stateDir, log: (step) => void events.push(step), changed: async () => false, underWay: async () => undefined, clock: { now: () => FIRST + DAY } });
  assert.deepEqual(events, ["cpu_waste.day", "cpu_waste.found"]);
  assert.ok(existsSync(join(stateDir, "cpu-waste-state.json")));
});

test("W1-T19182: a landed cut, an open CPU task or an open CPU pull request on the same file counts as under way", async (t) => {
  const repo = gitRepo({ kind: "cpu-history" });
  t.after(repo.cleanup);
  const commit = (file: string, subject: string): string => {
    writeFileSync(join(repo.dir, file), subject);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", subject);
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    return repo.git("rev-parse", "HEAD").trim();
  };
  const first = commit("a.ts", "feat: a");
  const second = commit("b.ts", "perf: b costs less");
  commit("e.ts", "fix: reduce CPU use");
  commit("f.ts", "fix(f): spend less cpu on f");
  commit("g.ts", "fix: hold 40 MiB less");
  const calls: string[] = [];
  const asked = (path: string): boolean => calls.some((call) => call.includes(path));
  const { changed, underWay } = cpuHistory(gitMemoryHistory(repo.dir, async () => []), { repo: "o/r",
    tasks: async () => [{ id: "W1-T1", title: "Rename a", files: ["a.ts"] }, { id: "W1-T2", title: "Less CPU in c", files: ["c.ts"] }, { id: "W1-T3", title: "CPU, no files" },
      { id: "W1-T4", title: "reduce cpu use", files: ["h.ts"] }],
    github: async (args) => {
      calls.push(args[1]!);
      return args[1]!.includes("/files") ? [{ filename: args[1]!.includes("/9/") ? "i.ts" : "d.ts" }] : [{ number: 7, title: "fix: words", body: null }, { number: 8, title: "perf(x): d", body: "" }, { number: 9, title: "fix: i", body: "Reduces cpu use" }];
    } });
  const ask = (file: string, since = first) => underWay({ reason: "dearer", kind: "daemon", part: file, unit: "hour", now: 1, level: 0, cores: 1, day: "" }, file === "" ? [] : [file], since);
  assert.equal(await changed(first, second, ["b.ts"]), true);
  assert.equal(await changed(first, second, ["a.ts"]), false);
  assert.equal(await ask(""), undefined);
  assert.equal(await ask("b.ts"), "perf: b costs less");
  assert.equal(await ask("c.ts"), "W1-T2");
  assert.equal(await ask("e.ts"), "fix: reduce CPU use");
  assert.equal(await ask("f.ts"), "fix(f): spend less cpu on f");
  assert.equal(await ask("h.ts"), "W1-T4");
  assert.equal(calls.length, 0);
  assert.equal(await ask("d.ts"), "#8");
  assert.equal(await ask("i.ts"), "#9");
  assert.equal(await ask("g.ts"), undefined, "a cut of memory is no cut of CPU");
  assert.equal(await ask("a.ts"), undefined);
  assert.ok(asked("/8/files"));
  assert.ok(!asked("/7/files"));
});

test("W1-T19215: the loop leaves serve's own level for the hourly alarm, and says when serve grew", async (t) => {
  const { add, ports, next, stateDir } = fleet(t);
  const now = (): number => ports.clock!.now();
  for (let i = 0; i < 4; i++) add();
  await runCpuWaste(ports);
  assert.equal(readServeCpuLevel(stateDir, now()), undefined, "four days are no level");
  for (let i = 0; i < 4; i++) await next();
  assert.deepEqual(readServeCpuLevel(stateDir, now()), { day: "2026-12-08", cores: 0.2 });
  await next({ serve: 0.3 });
  assert.equal(readServeCpuLevel(stateDir, now())!.grew, undefined, "one dear day");
  await next({ serve: 0.3 });
  assert.deepEqual(readServeCpuLevel(stateDir, now()), { day: "2026-12-10", cores: 0.2, grew: "serve: thread: read-model is dearer, 378.0 s to 540.0 s each hour, 0.05 cores" });
});

test("W1-T19204: a Field Trials refresh that costs more on two days running is named", async (t) => {
  const { next, settle } = fleet(t);
  await settle();
  // The row of a pass that only recorded a failure carries no CPU, and counts as no pass.
  await next({ trials: 18_000_000 });
  assert.deepEqual(grown(await next({ trials: 18_000_000 })).map((line) => line.split(", sha")[0]),
    ["Field Trials: its own process is dearer, 9000.0 s to 18000.0 s each pass, 0.1 cores"]);
});
