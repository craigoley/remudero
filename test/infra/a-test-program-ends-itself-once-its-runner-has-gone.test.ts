// W1-T20397: `node --test` was killed outright and the programs of its test files lived on: two copies of one test were 91
// hours old on an operator's machine. This runs the real runner over a waiting test file, twice, kills both runners, and looks who is left.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import { withoutNodeTestContext } from "#src/lib/node-test-environment.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { isRunnersFileProgram } from "#test/setup/ends-with-its-runner.js";

/** `ps` names no state for a process that has gone, and Z for one that ended and that nobody has collected yet. */
const alive = (pid: number): boolean => /^[^Z\s]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
/** Ends this test's own programs, by the ids they wrote, before their folder goes: hooks run in the order they are given. */
function endsAfter(t: TestContext, ids: () => Array<number | undefined>) {
  t.after(() => {
    for (const id of ids()) if (id !== undefined && id > 0 && alive(id)) process.kill(id, "SIGKILL");
  });
}
const until = async (what: string, holds: () => boolean, ms = 60_000) => {
  for (const end = Date.now() + ms; !holds() && Date.now() < end;) await delay(50);
  assert.ok(holds(), what);
};

const names = ["awaits", "loops", "detached"];
/** Two test files that never end, each of which writes its process id and its temporary folder, and one of which starts a detached program. */
function waitingRun(t: TestContext) {
  const runners: ChildProcess[] = [];
  endsAfter(t, () => [...runners.map((runner) => runner.pid), ...names.map((name) => (existsSync(join(dir, name)) ? said(name)[0] : undefined))]);
  const { dir } = ownedFixtureDir(t, "ends-with-its-runner");
  const says = (name: string) => `writeFileSync(${JSON.stringify(join(dir, name))}, JSON.stringify([process.pid, process.env.HOME]));`;
  const head = 'import { writeFileSync } from "node:fs"; import { fork } from "node:child_process"; import { test } from "node:test";\n';
  writeFileSync(join(dir, "outlives.mjs"), `import { writeFileSync } from "node:fs"; ${says("detached")} setInterval(() => {}, 1000);`);
  writeFileSync(join(dir, "awaits.test.mjs"), `${head}test("awaits", async () => {
    const { NODE_CHANNEL_FD, ...env } = process.env;
    const child = fork(${JSON.stringify(join(dir, "outlives.mjs"))}, { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env });
    await new Promise((up) => child.once("spawn", up));
    child.disconnect(); child.unref(); ${says("awaits")}
    for (;;) await new Promise((next) => setTimeout(next, 50)); });`);
  writeFileSync(join(dir, "loops.test.mjs"), `${head}test("loops", () => { ${says("loops")}
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); });`);
  // A runner for each file: on a busy host a runner's second file waits until its first has ended, and these never end.
  for (const name of ["awaits", "loops"]) runners.push(spawn(process.execPath, ["--test", "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts",
    join(dir, `${name}.test.mjs`)], { cwd: REPO_ROOT, stdio: "ignore", env: { ...withoutNodeTestContext(), NODE_V8_COVERAGE: "" } }));
  const said = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8") || "[]") as [number, string];
  const up = () => names.every((name) => existsSync(join(dir, name)) && said(name).length === 2);
  return { runners, up, pid: (name: string) => said(name)[0], home: (name: string) => said(name)[1] };
}

test("W1-T20397: a test program that waits or loops ends itself once its runner has gone, and one that a test detached lives on", async (t) => {
  const run = waitingRun(t);
  await until("all three programs are up", run.up);
  await delay(2_500); // longer than the time between two looks
  for (const name of ["awaits", "loops", "detached"]) assert.ok(alive(run.pid(name)), `${name} lives as long as its runner`);
  for (const runner of run.runners) runner.kill("SIGKILL");
  await until("the test that awaits has ended", () => !alive(run.pid("awaits")), 20_000);
  await until("the test that loops without a turn of the event loop has ended", () => !alive(run.pid("loops")), 20_000);
  for (const name of ["awaits", "loops"]) assert.equal(existsSync(run.home(name)), false, `${name} removed its temporary folder on the way out`);
  await delay(2_500);
  assert.ok(alive(run.pid("detached")), "a program that a test started to outlive it is left alone");
});

test("W1-T20397: a test program inside a sandbox, whose parent is no test runner, lives as long as that parent", async (t) => {
  let sandbox: ChildProcess | undefined;
  endsAfter(t, () => [sandbox?.pid, pid()]);
  const { dir } = ownedFixtureDir(t, "ends-with-its-runner");
  const file = join(dir, "sandboxed.test.mjs"), noted = join(dir, "pid");
  writeFileSync(file, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(noted)}, String(process.pid) + "\\n"); setInterval(() => {}, 1000);`);
  // A stand-in for the sandbox: a program between the runner and the test, which waits for it, on a machine with no bubblewrap too.
  sandbox = spawn("/bin/sh", ["-c", '"$@"; true', "sandbox", process.execPath, "--import", "tsx", "--import", "./test/setup/tmp-hygiene.ts", file],
    { cwd: REPO_ROOT, stdio: "ignore", env: { ...withoutNodeTestContext(), NODE_TEST_CONTEXT: "child-v8", NODE_V8_COVERAGE: "" } });
  const pid = () => (existsSync(noted) ? Number(readFileSync(noted, "utf8")) : 0);
  await until("the sandboxed test is up", () => pid() > 0);
  await delay(5_000); // two looks and more
  assert.ok(alive(pid()), "its parent never was a test runner, and that is no reason to end");
  sandbox.kill("SIGKILL");
  await until("it ended after the sandbox did", () => !alive(pid()), 20_000);
});

test("W1-T20397: only the program that the runner started for a test file looks for its runner", () => {
  assert.equal(isRunnersFileProgram("child-v8", "/repo/test/a.test.ts", true), true);
  const others: Array<[string, string, string, boolean]> = [
    ["a program that a test started", "child-v8", "/repo/src/run-task.ts", true],
    ["a detached run of rmd", "child-v8", "/repo/dist/run-task.mjs", true],
    ["the runner itself", "", "/repo/test/a.test.ts", true],
    ["a test file run by hand", "test-setup", "/repo/test/a.test.ts", true],
    ["a program with no file", "child-v8", "", true],
    ["a worker thread of the test", "child-v8", "/repo/test/a.test.ts", false],
  ];
  for (const [what, context, main, thread] of others) assert.equal(isRunnersFileProgram(context, main, thread), false, what);
});
