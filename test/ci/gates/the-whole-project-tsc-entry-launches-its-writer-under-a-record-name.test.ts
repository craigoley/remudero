import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore plain-node executable module, without TypeScript declarations.
import { runTscEntry } from "#scripts/tsc-entry.mjs";

const loader = join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
const launcher = join(REPO_ROOT, "src", "lib", "static-record-launch.ts");
const writer = join(REPO_ROOT, "scripts", "typecheck.mjs");
const compiler = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const launchedArgs = (extra: string[] = []) => [
  "--import", loader, launcher, "--", process.execPath, "--import", loader, writer, ...extra,
];

function environment(t: TestContext) {
  for (const key of ["RMD_TSC_ENTRY", "GOMEMLIMIT"]) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    delete process.env[key];
  }
}

function capture(argv: string[], result: { status: number | null; signal?: NodeJS.Signals; error?: Error } = { status: 0 }) {
  const calls: Array<{ file: string; args: string[]; options: { cwd: string; stdio: string; env: NodeJS.ProcessEnv } }> = [];
  const status = runTscEntry(argv, REPO_ROOT, (file: string, args: string[], options: typeof calls[number]["options"]) => {
    calls.push({ file, args, options });
    return result;
  });
  assert.equal(calls.length, 1);
  return { status, ...calls[0]! };
}

test("W1-T19093 criterion 1: a whole-project check runs its typecheck.mjs writer through the record launcher", t => {
  environment(t);
  const extra = ["--pretty", "false"];
  const call = capture(["--noEmit", "-p", ".", ...extra]);
  assert.equal(call.status, 0);
  assert.equal(call.file, process.execPath);
  assert.deepEqual(call.args, launchedArgs(extra));
  assert.equal(call.options.cwd, REPO_ROOT);
  assert.equal(call.options.stdio, "inherit");
  assert.equal(call.options.env.RMD_TSC_ENTRY, "1");
});

test("W1-T19093 criterion 2: the launched writer runs under GOMEMLIMIT 3GiB, and an explicit limit wins", t => {
  environment(t);
  for (const limit of [undefined, "512MiB", "off"]) {
    if (limit !== undefined) process.env.GOMEMLIMIT = limit;
    const call = capture(["--noEmit"]);
    assert.deepEqual(call.args, launchedArgs());
    assert.equal(call.options.env.GOMEMLIMIT, limit ?? "3GiB");
    assert.equal(call.options.env.RMD_TSC_ENTRY, "1");
  }
});

test("W1-T19093 criterion 3: a routed check returns its writer exit status and a spawn error still returns 127", t => {
  environment(t);
  for (const status of [0, 2, 7, 127]) {
    const call = capture(["--noEmit"], { status });
    assert.deepEqual(call.args, launchedArgs());
    assert.equal(call.status, status);
  }
  const killed = capture(["--noEmit"], { status: null, signal: "SIGTERM" });
  assert.deepEqual(killed.args, launchedArgs());
  assert.equal(killed.status, 128 + constants.signals.SIGTERM);
  const failed = capture(["--noEmit"], { status: null, error: new Error("spawn ENOENT") });
  assert.deepEqual(failed.args, launchedArgs());
  assert.equal(failed.status, 127);
});

test("W1-T19093 criterion 4: a raw tsc argv is spawned straight at the compiler, not through the launcher", t => {
  environment(t);
  assert.deepEqual(capture(["--noEmit"]).args, launchedArgs(), "positive control: whole-project routing is active");
  for (const argv of [["--version"], ["--noEmit", "--incremental"], ["--noEmit", "scripts/example.ts"]]) {
    const call = capture(argv);
    assert.equal(call.file, process.execPath);
    assert.deepEqual(call.args, [compiler, ...argv]);
    assert.equal(call.options.env.GOMEMLIMIT, "3GiB");
    assert.equal(call.options.env.RMD_TSC_ENTRY, undefined);
  }
  process.env.RMD_TSC_ENTRY = "1";
  assert.deepEqual(capture(["--noEmit"]).args, [compiler, "--noEmit"]);
});

test("W1-T19093 criterion 5: the entry starts under plain node and imports no tsx", t => {
  environment(t);
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { registerHooks } from "node:module";
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier.includes("tsx")) throw new Error("entry tried to import tsx: " + specifier);
      return nextResolve(specifier, context);
    } });
    const { runTscEntry } = await import("#scripts/tsc-entry.mjs");
    process.exitCode = runTscEntry(["--noEmit"], process.cwd(), (file, args) => {
      console.log(JSON.stringify({ file, args }));
      return { status: 0 };
    });
  `], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { file: process.execPath, args: launchedArgs() });
});
