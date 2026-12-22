import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { childHeapPolicyArgs } from "#src/lib/daemon-memory-policy.js";
import { GARDEN_CHILD_NICENESS } from "#src/lib/garden-registry.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { INSTALLATION_SHARE_DIVISOR_ENV, runChildInstallationEnv } from "#src/lib/installation-budget-start.js";
import { harnessTypecheck } from "#src/lib/merge-probe.js";
import {
  RUN_CHILD_PRIORITY_DEGRADED_STEP, RUN_CHILD_ENTRY, RUN_CHILD_STDERR_FILE,
  rankChildForOutOfMemory, spawnRunChild, type OutOfMemoryPriorityPorts,
} from "#src/lib/run-child.js";
import { DEFAULT_SWEEP_POLICY } from "#src/lib/sweep.js";
import { lowPriorityCommand, TEST_RUN_NICENESS } from "#src/lib/test-slot.js";

const PID = 424242;
const scorePath = (pid: number) => `/proc/${pid}/oom_score_adj`;
const scratch = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-oom-rank-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const noop = () => {};

function memoryPorts(parent = 0, child = parent, daemon = parent) {
  const writes: Array<[string, string]> = [];
  const ports: OutOfMemoryPriorityPorts = {
    platform: "linux", noted: new Set(),
    read: path => {
      if (path.endsWith("/cmdline")) return daemon === parent ? "node\0caller.mjs\0" : "node\0/engine/run-child.mjs\0--run-dir\0/run\0";
      if (path.endsWith("/status")) return `PPid:\t${daemon === parent ? 0 : PID - 1}\n`;
      if (path === scorePath(PID - 1)) return String(daemon);
      return path === scorePath(process.pid) ? String(parent) : String(child);
    },
    write: (path, value) => { writes.push([path, value]); },
  };
  return { ports, writes };
}

class FakeChild extends EventEmitter {
  pid = PID;
  unref() {}
}

async function runFixture(t: TestContext, memory: OutOfMemoryPriorityPorts, real = false) {
  const root = scratch(t);
  const stateRoot = join(root, "state");
  const sha = "b".repeat(40);
  const hash = "a".repeat(64);
  const engine = join(stateRoot, "engines", hash);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha, sourceHash: hash, builtAt: Date.now() }));
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  const rows: Array<Record<string, unknown>> = [];
  const priorities: number[][] = [];
  const bound: number[] = [];
  const events: string[] = [];
  const env = { PATH: process.env.PATH, OOM_RANK_FIXTURE: "kept" };
  const reservation = { id: "oom-fixture", estimateMib: 1, releaseOccupancy: noop,
    bindRoot: (pid: number) => { events.push("bind"); bound.push(pid); } } as unknown as LearnedReservation;
  const entryArgv = [`/engine/${RUN_CHILD_ENTRY.name}.mjs`];
  const launch = await spawnRunChild({
    root, repoDir: root, stateRoot, taskId: "T-1", options: {},
    plan: async () => ({ plan: { tasks: [{ id: "T-1" }] } }),
    log: (step, fields) => { rows.push({ step, ...fields }); },
  }, {
    mainSha: async () => sha, engine: { isCurrent: () => true },
    launch: () => ({ argv: entryArgv, cwd: engine, engineRoot: engine, kind: "bundle", reason: "test" }),
    reserve: async () => reservation, workerAdmissionHold: () => undefined, env, watch: false,
    spawn: (command, args, options) => {
      events.push("spawn");
      calls.push({ command, args, options });
      if (!real) return new FakeChild() as unknown as ChildProcess;
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const closed = once(child, "close"); child.kill(); await closed;
        }
      });
      return child;
    },
    priority: { setPriority: (pid, nice) => { events.push("nice"); priorities.push([pid, nice]); }, ionice: null },
    outOfMemory: { ...memory, write: memory.write && ((path, value) => { events.push("oom"); memory.write!(path, value); }) },
  });
  assert.ok(launch.started, JSON.stringify(launch));
  launch.settled.catch(noop);
  launch.detach?.();
  return { launch, calls, rows, bound, priorities, env, engine, entryArgv, events };
}

test("W1-T13982 criterion 1: a spawned run child is raised before reservation binding and CPU priority", async t => {
  const memory = memoryPorts();
  const fx = await runFixture(t, memory.ports);
  assert.deepEqual(memory.writes, [[scorePath(PID), String(Math.floor(1000 / 3))]]);
  assert.deepEqual(fx.events, ["spawn", "oom", "nice", "bind"]);
  assert.deepEqual(fx.bound, [PID]);
});

test("W1-T13982 criterion 1: the real Linux writer raises a live run child and leaves its parent alone", async t => {
  if (process.platform !== "linux") return t.skip("Linux procfs required");
  const own = readFileSync(scorePath(process.pid), "utf8");
  if (Number(own) > 997) return t.skip("parent has exhausted the worker raise range");
  const fx = await runFixture(t, {}, true);
  assert.equal(Number(readFileSync(scorePath(fx.launch.pid), "utf8")), Number(own) + Math.floor((1000 - Number(own)) / 3));
  assert.equal(readFileSync(scorePath(process.pid), "utf8"), own);
});

test("W1-T13982 criterion 2: ranks divide the available raise range by redo cost without lowering inherited scores", () => {
  for (const daemon of [-1000, 0, 500]) {
    const worker = memoryPorts(daemon);
    assert.equal(rankChildForOutOfMemory(PID, "worker", noop, worker.ports), undefined);
    const workerScore = Number(worker.writes[0]![1]);
    const runner = memoryPorts(workerScore, workerScore, daemon);
    const typecheck = memoryPorts(workerScore);
    rankChildForOutOfMemory(PID, "test", noop, runner.ports);
    rankChildForOutOfMemory(PID, "typecheck", noop, typecheck.ports);
    const runnerScore = Number(runner.writes[0]![1]);
    const compilerScore = Number(typecheck.writes[0]![1]);
    assert.ok(workerScore > daemon && runnerScore > workerScore && compilerScore > runnerScore);
    const step = (1000 - daemon) / 3;
    for (const width of [workerScore - daemon, runnerScore - workerScore, compilerScore - runnerScore]) {
      assert.ok(Math.abs(width - step) <= 1, "integer rounding is the only difference between rank spacings");
    }
    assert.equal(compilerScore, 1000);
    const nested = memoryPorts(runnerScore, runnerScore, daemon);
    assert.equal(rankChildForOutOfMemory(PID, "test", noop, nested.ports), undefined);
    assert.deepEqual(nested.writes, []);
  }
});

test("W1-T13982 criterion 2: lowPriorityCommand ranks real wrapped and unwrapped spawns from a daemon", async t => {
  if (process.platform !== "linux") return t.skip("Linux procfs required");
  const own = readFileSync(scorePath(process.pid), "utf8");
  if (Number(own) > 997) return t.skip("parent has exhausted the raise range");
  const args = ["-e", 'process.stdout.write(require("node:fs").readFileSync("/proc/self/oom_score_adj", "utf8")); process.exitCode = 7;'];
  for (const exists of [() => false, (path: string) => path.endsWith("/nice"), undefined]) {
    const command = lowPriorityCommand(process.execPath, args, exists);
    for (let reuse = 0; reuse < 2; reuse++) {
      const child = spawn(command.file, command.args, { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      const [code] = await once(child, "close");
      assert.equal(code, 7);
      assert.equal(Number(output), Number(own) + Math.floor((1000 - Number(own)) * 2 / 3));
      assert.deepEqual(child.spawnargs, [command.file, ...command.args]);
    }
  }
  assert.equal(readFileSync(scorePath(process.pid), "utf8"), own);
});

test("W1-T13982 criterion 2: a real run-entry ancestor supplies the daemon baseline through CLI descendants", async t => {
  if (process.platform !== "linux") return t.skip("Linux procfs required");
  const own = Number(readFileSync(scorePath(process.pid), "utf8"));
  if (own > 997) return t.skip("parent has exhausted the raise range");
  const root = scratch(t);
  const entry = join(root, "run-child.mjs");
  const slotUrl = pathToFileURL(join(REPO_ROOT, "src/lib/test-slot.ts")).href;
  writeFileSync(entry, `
    import { spawn } from 'node:child_process';
    import { readFileSync } from 'node:fs';
    import { once } from 'node:events';
    import { lowPriorityCommand } from ${JSON.stringify(slotUrl)};
    const worker = Number(readFileSync('/proc/self/oom_score_adj', 'utf8'));
    const cli = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', ${JSON.stringify(`
      import { spawn } from 'node:child_process';
      import { lowPriorityCommand } from ${JSON.stringify(slotUrl)};
      const command = lowPriorityCommand(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync("/proc/self/oom_score_adj", "utf8"))']);
      const child = spawn(command.file, command.args, { stdio: ['ignore', 'inherit', 'inherit'] });
      child.on('close', code => { process.exitCode = code; });
    `)}], { stdio: ['ignore', 'pipe', 'inherit'] });
    let runner = '';
    cli.stdout.on('data', chunk => { runner += chunk; });
    const [code] = await once(cli, 'close');
    console.log(JSON.stringify({ worker, runner: Number(runner), code }));
  `);
  const worker = spawn(process.execPath, ["--import", "tsx", entry, "--run-dir", root], {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_V8_COVERAGE: undefined },
  });
  assert.equal(rankChildForOutOfMemory(worker.pid, "worker", noop), undefined);
  let output = "", error = "";
  worker.stdout.on("data", chunk => { output += chunk; });
  worker.stderr.on("data", chunk => { error += chunk; });
  const [code] = await once(worker, "close");
  assert.equal(code, 0, error);
  assert.deepEqual(JSON.parse(output), {
    worker: own + Math.floor((1000 - own) / 3), runner: own + Math.floor((1000 - own) * 2 / 3), code: 0,
  });
});

test("W1-T13982 criterion 2: the harness typecheck spawn receives its disposable rank and keeps its result", async t => {
  if (process.platform !== "linux") return t.skip("Linux procfs required");
  const root = scratch(t);
  const tree = join(root, "tree"); mkdirSync(tree);
  writeFileSync(join(tree, "tsconfig.json"), "{}");
  const compiler = join(root, "compiler.cjs");
  writeFileSync(compiler, 'const p = String.fromCharCode(47,112,114,111,99,47,115,101,108,102,47,111,111,109,95,115,99,111,114,101,95,97,100,106); console.log(require("node:fs").readFileSync(p, "utf8").trim()); process.exitCode = 7;');
  const own = readFileSync(scorePath(process.pid), "utf8");
  const check = harnessTypecheck(compiler, root, (file, args, options) => spawn(file, [...args], options),
    { tsVersion: "fixture" }, noop, () => 1, {
      dir: join(root, "slots"), slots: 1, queue: false, memoryHeadroom: () => 1e12,
      load: () => ({ cores: 8, load1: 0 }), log: noop, ledger: noop,
    });
  const result = await check(tree, root);
  assert.deepEqual(result, { status: 7, output: "1000\n", timedOut: false });
  assert.equal(readFileSync(scorePath(process.pid), "utf8"), own);
});

test("W1-T13982 criterion 3: each refused write kind is noted once and every run still starts", async t => {
  const noted = new Set<string>();
  const rows: Array<Record<string, unknown>> = [];
  for (const code of ["EPERM", "EPERM", "ENOENT", "ENOENT", "EACCES", "ESRCH"]) {
    const memory = memoryPorts();
    const fx = await runFixture(t, { ...memory.ports, noted,
      write: () => { throw Object.assign(new Error(`host refused: ${code}`), { code }); } });
    assert.equal(fx.launch.started, true);
    assert.deepEqual(fx.bound, [PID]);
    rows.push(...fx.rows.filter(row => row.how === "oom_score_adj"));
  }
  assert.deepEqual(rows.map(row => row.reason), ["EPERM", "ENOENT", "EACCES", "ESRCH"]);
  for (const row of rows) {
    assert.equal(row.step, RUN_CHILD_PRIORITY_DEGRADED_STEP);
    assert.match(String(row.error), /host refused/);
  }
});

test("W1-T13982 criterion 3: unsupported hosts, read failures, exhausted ranges and ledger errors are best effort", () => {
  const memory = memoryPorts();
  let reads = 0;
  const rows: Array<Record<string, unknown>> = [];
  const log = (step: string, fields?: Record<string, unknown>) => { rows.push({ step, ...fields }); };
  const offLinux = { ...memory.ports, platform: "darwin" as const, read: () => { reads++; return "0"; } };
  assert.equal(rankChildForOutOfMemory(PID, "worker", log, offLinux), "unsupported-platform");
  assert.equal(rankChildForOutOfMemory(PID, "worker", log, offLinux), "unsupported-platform");
  assert.equal(reads, 0); assert.equal(rows.length, 1);
  for (const [read, reason] of [
    [() => { throw Object.assign(new Error("gone"), { code: "ENOENT" }); }, "ENOENT"],
    [() => { throw new Error("unavailable"); }, "unavailable"],
    [() => "not a score", "invalid-score"],
    [() => "1000", "raise-range-exhausted"],
  ] as const) {
    assert.equal(rankChildForOutOfMemory(PID, "test", log, { ...memory.ports, read }), reason);
  }
  assert.deepEqual(memory.writes, []);
  assert.equal(rankChildForOutOfMemory(PID, "worker", () => { throw new Error("ledger unavailable"); },
    { ...offLinux, noted: new Set() }), "unsupported-platform");
});

test("W1-T13982 criterion 3: an exited child's real proc entry is unavailable and the process default deduplicates it", async t => {
  if (process.platform !== "linux") return t.skip("Linux procfs required");
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "close");
  const rows: Array<Record<string, unknown>> = [];
  const log = (step: string, fields?: Record<string, unknown>) => { rows.push({ step, ...fields }); };
  assert.equal(rankChildForOutOfMemory(child.pid, "worker", log), "ENOENT");
  assert.equal(rankChildForOutOfMemory(child.pid, "worker", log), "ENOENT");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.reason, "ENOENT");
});

test("W1-T13982 criterion 4: launch arguments, environment, niceness, reservation and test wrapper stay unchanged", async t => {
  const memory = memoryPorts();
  const fx = await runFixture(t, memory.ports);
  const call = fx.calls[0]!;
  assert.equal(call.command, process.execPath);
  assert.deepEqual(call.args, [...childHeapPolicyArgs(), ...fx.entryArgv, "--run-dir", fx.launch.dir]);
  assert.deepEqual(call.options.env, { ...fx.env,
    [INSTALLATION_SHARE_DIVISOR_ENV]: String(DEFAULT_SWEEP_POLICY.reviewCapacity.hostWorkerBudget), ...runChildInstallationEnv() });
  assert.equal(call.options.cwd, fx.engine);
  assert.equal(typeof call.options.stderrFd, "number");
  assert.equal(readFileSync(join(fx.launch.dir, RUN_CHILD_STDERR_FILE), "utf8"), "");
  assert.deepEqual(fx.priorities, [[PID, GARDEN_CHILD_NICENESS]]);
  assert.deepEqual(fx.bound, [PID]);
  assert.deepEqual(lowPriorityCommand("node", ["--test"], () => true), {
    file: "/usr/bin/ionice", args: ["-c", "2", "-n", "7", "/usr/bin/nice", "-n", String(TEST_RUN_NICENESS), "node", "--test"], priority: "nice+ionice",
  });
  assert.deepEqual(lowPriorityCommand("node", ["--test"], () => false), { file: "node", args: ["--test"], priority: "none" });
  for (const pid of [process.pid, 0, -1, 1.5, NaN, undefined]) {
    const guarded = memoryPorts();
    assert.equal(rankChildForOutOfMemory(pid, "worker", noop, guarded.ports), undefined);
    assert.deepEqual(guarded.writes, []);
  }
  const higher = memoryPorts(333, 900);
  assert.equal(rankChildForOutOfMemory(PID, "test", noop, higher.ports), undefined);
  assert.deepEqual(higher.writes, []);
  assert.deepEqual(memory.writes, [[scorePath(PID), String(Math.floor(1000 / 3))]]);
});
