// @census-reads: bin/rmd — executed directly and copied into a launcher fixture.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const launcher = join(REPO_ROOT, "bin/rmd");
const entry = join(REPO_ROOT, "src", "run-task.ts");
const tsxPackage = join(REPO_ROOT, "node_modules/tsx");
const loader = pathToFileURL(realpathSync(join(tsxPackage, "dist/loader.mjs"))).href;
// A stale witness makes the real resolver select source even when a current bundle exists.
const staleSourceArgs = ["--main-entry-source", JSON.stringify({ hash: "0".repeat(64), signature: "0".repeat(64) })];
const cacheDir = makeTempDir("w1-t18343-cache");
after(() => rmSync(cacheDir, { recursive: true, force: true }));

function scratch(t: TestContext) {
  const cwd = realpathSync(makeTempDir("w1-t18343"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      TMPDIR: cacheDir,
      NODE_V8_COVERAGE: "",
      RMD_SELF_SYNC_DONE: "1",
    },
  };
}

function direct(args: string[], options: ReturnType<typeof scratch>) {
  return spawnSync(process.execPath, ["--import", loader, entry, ...args], options);
}

function copiedSourceLauncher(t: TestContext) {
  const options = scratch(t);
  const pkg = join(options.cwd, "checkout #1");
  const copiedLauncher = join(pkg, "bin/rmd");
  const fixtureEntry = join(pkg, "src", "run-task.ts");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  mkdirSync(join(pkg, "src"));
  mkdirSync(join(pkg, "node_modules"));
  copyFileSync(launcher, copiedLauncher);
  chmodSync(copiedLauncher, 0o755);
  return { options, pkg, copiedLauncher, fixtureEntry };
}

test("W1-T18343 criterion 1: the bin/rmd fallback execs node with the package's tsx loader, never the tsx CLI binary", (t) => {
  const { options, pkg, copiedLauncher, fixtureEntry } = copiedSourceLauncher(t);
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}\n');
  mkdirSync(join(pkg, "node_modules/.bin"));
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
    const expected = direct(args, options);
    assert.equal(expected.status, 0, expected.stderr.toString());
    assert.match(expected.stdout.toString(), new RegExp(`^usage:\\n {2}rmd ${verb} `));
    const launches = verb === "review" ? [args, [...staleSourceArgs, ...args]] : [args];
    for (const launchArgs of launches) {
      const started = spawnSync(launcher, launchArgs, options);
      assert.equal(started.status, 0, started.stderr.toString());
      assert.deepEqual(started.stdout, expected.stdout, verb);
    }
  }
});

test("W1-T18343 criterion 4: the daemon and review fallback still export RMD_MAIN_ENTRY as tsx with the reason", (t) => {
  const options = scratch(t);
  const preload = join(options.cwd, "report-entry.cjs");
  writeFileSync(preload, `
if (process.argv[1] === ${JSON.stringify(entry)}) {
  require("node:fs").writeSync(4, String(process.env.RMD_MAIN_ENTRY));
  process.exit(0);
}
`);
  for (const verb of ["daemon", "review", "inspect"]) {
    const args = verb === "inspect" ? [verb, "--help"] : [...staleSourceArgs, verb, "--help"];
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

test("bin/rmd resolves package imports and honors cwd and explicit tsconfig paths", (t) => {
  const { options, pkg, copiedLauncher, fixtureEntry } = copiedSourceLauncher(t);
  const namespaces = ["src", "scripts", "test"];
  const imports = Object.fromEntries(namespaces.map((dir) => [`#${dir}/*`, `./${dir}/*`]));
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ type: "module", imports }));
  for (const dir of namespaces) {
    mkdirSync(join(pkg, dir), { recursive: true });
    writeFileSync(join(pkg, dir, "label.ts"), `export default ${JSON.stringify(dir)};\n`);
  }
  writeFileSync(fixtureEntry, `
import src from "#src/label.js";
import scripts from "#scripts/label.js";
import tests from "#test/label.js";
import config from "configured-label";
console.log(src, scripts, tests, config);
`);
  symlinkSync(tsxPackage, join(pkg, "node_modules/tsx"));
  for (const [config, label] of [["tsconfig.json", "cwd"], ["explicit.json", "explicit"]] as const) {
    const target = `./${label}.mts`;
    writeFileSync(join(options.cwd, target), `export default ${JSON.stringify(label)};\n`);
    writeFileSync(join(options.cwd, config), JSON.stringify({ compilerOptions: { paths: { "configured-label": [target] } } }));
  }

  const cwdConfig = spawnSync(copiedLauncher, ["inspect", "--help"], options);
  assert.equal(cwdConfig.status, 0, cwdConfig.stderr.toString());
  assert.equal(cwdConfig.stdout.toString(), "src scripts test cwd\n");

  const explicitConfig = spawnSync(copiedLauncher, ["inspect", "--help"], {
    ...options,
    env: { ...options.env, TSX_TSCONFIG_PATH: join(options.cwd, "explicit.json") },
  });
  assert.equal(explicitConfig.status, 0, explicitConfig.stderr.toString());
  assert.equal(explicitConfig.stdout.toString(), "src scripts test explicit\n");
});
