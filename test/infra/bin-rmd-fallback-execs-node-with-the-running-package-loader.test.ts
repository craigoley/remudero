// @census-reads: bin/rmd — executed directly and copied into a launcher fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const launcher = join(REPO_ROOT, "bin/rmd");
const entry = join(REPO_ROOT, "src", "run-task.ts");
const tsxPackage = join(REPO_ROOT, "node_modules/tsx");
const loader = pathToFileURL(realpathSync(join(tsxPackage, "dist/loader.mjs"))).href;
const sourceWitness = ["--main-entry-source", JSON.stringify({ hash: "0".repeat(64), signature: "0".repeat(64) })];

function scratch(t: TestContext) {
  const cwd = realpathSync(makeTempDir("w1-t18343"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      TMPDIR: cwd,
      NODE_V8_COVERAGE: "",
      RMD_SELF_SYNC_DONE: "1",
    },
  };
}

function direct(args: string[], options: ReturnType<typeof scratch>) {
  return spawnSync(process.execPath, ["--import", loader, entry, ...args], options);
}

test("W1-T18343 criterion 1: the bin/rmd fallback execs node with the package's tsx loader, never the tsx CLI binary", (t) => {
  const options = scratch(t);
  const pkg = join(options.cwd, "checkout #1");
  const copiedLauncher = join(pkg, "bin/rmd");
  const fixtureEntry = join(pkg, "src", "run-task.ts");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "src"));
  mkdirSync(join(pkg, "node_modules/.bin"), { recursive: true });
  copyFileSync(launcher, copiedLauncher);
  chmodSync(copiedLauncher, 0o755);
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}\n');
  const tsxCli = join(pkg, "node_modules/.bin/tsx");
  writeFileSync(tsxCli, '#!/bin/sh\n: > "$0.ran"\nexit 97\n', { mode: 0o755 });
  writeFileSync(fixtureEntry, "console.log(JSON.stringify({ pid: process.pid, argv: process.argv.slice(1), flags: process.execArgv }));\n");
  mkdirSync(join(options.cwd, "node_modules"));
  symlinkSync(tsxPackage, join(options.cwd, "node_modules/tsx"));

  const missing = spawnSync(copiedLauncher, ["inspect", "--help"], options);
  assert.equal(missing.status, 1, "a tsx installation in the parent directory cannot substitute for the package's loader");
  assert.match(missing.stderr.toString(), /Cannot find module 'tsx'/);
  assert.equal(missing.stdout.length, 0);

  symlinkSync(tsxPackage, join(pkg, "node_modules/tsx"));
  const started = spawnSync(copiedLauncher, ["inspect", "--help"], options);
  assert.equal(started.status, 0, started.stderr.toString());
  assert.equal(existsSync(`${tsxCli}.ran`), false, "neither launch invoked the CLI binary");
  assert.deepEqual(JSON.parse(started.stdout.toString()), {
    pid: started.pid,
    argv: [fixtureEntry, "inspect", "--help"],
    flags: ["--import", loader],
  });
});

test("W1-T18343 criterion 2: bin/rmd inspect --help launches from an outside cwd with no node_modules", (t) => {
  const options = scratch(t);
  assert.equal(existsSync(join(options.cwd, "node_modules")), false);
  const started = spawnSync(launcher, ["inspect", "--help"], options);
  assert.equal(started.status, 0, started.stderr.toString());
  assert.match(started.stdout.toString(), /^usage:\n {2}rmd inspect --state-dir/);
});

test("W1-T18343 criterion 3: bin/rmd inspect --help matches a direct loader launch byte for byte", (t) => {
  const options = scratch(t);
  for (const verb of ["inspect", "review"]) {
    const args = [verb, "--help"];
    const started = spawnSync(launcher, verb === "review" ? [...sourceWitness, ...args] : args, options);
    const expected = direct(args, options);
    assert.equal(started.status, 0, started.stderr.toString());
    assert.equal(expected.status, 0, expected.stderr.toString());
    assert.match(expected.stdout.toString(), new RegExp(`^usage:\\n {2}rmd ${verb} `));
    assert.deepEqual(started.stdout, expected.stdout, verb);
  }
});

test("W1-T18343 criterion 4: the daemon and review fallback still export RMD_MAIN_ENTRY as tsx with the reason", (t) => {
  const options = scratch(t);
  const preload = join(options.cwd, "report-entry.cjs");
  writeFileSync(preload, `
if (process.argv[1] === ${JSON.stringify(entry)}) {
  require("node:fs").writeSync(4, String(process.env.RMD_MAIN_ENTRY));
}
`);
  for (const verb of ["daemon", "review", "inspect"]) {
    const args = verb === "inspect" ? [verb, "--help"] : [...sourceWitness, verb, "--help"];
    const started = spawnSync(launcher, args, {
      ...options,
      env: { ...options.env, NODE_OPTIONS: `--require ${JSON.stringify(preload)}` },
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
    });
    assert.equal(started.status, 0, started.stderr.toString());
    assert.equal(started.output[4]?.toString(), verb === "inspect" ? "undefined" : "tsx:source-signature-changed", verb);
    assert.equal(started.output[3]?.toString(), verb === "review" ? "tsx\tsource-signature-changed\n" : "", verb);
  }
});

test("W1-T18343 criterion 5: bin/rmd propagates a refused verb's exit status unchanged", (t) => {
  const options = scratch(t);
  const args = ["inspect", "--state-dir", options.cwd, "unsupported-diagnostic"];
  const expected = direct(args, options);
  assert.equal(expected.status, 2, expected.stderr.toString());
  assert.match(expected.stderr.toString(), /not an allowlisted read-only diagnostic/);
  const started = spawnSync(launcher, args, options);
  assert.equal(started.status, expected.status, started.stderr.toString());
});
