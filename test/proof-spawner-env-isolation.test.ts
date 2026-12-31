// test/proof-spawner-env-isolation.test.ts — W1-T499
//
// THE MECHANISM THIS CLOSES: `defaultProofSpawner` (src/lib/review.ts) used to call
// `execFileSync(command, args, { cwd, stdio, timeout, encoding })` — WITH NO `env` KEY — so a
// proof's child process inherited `process.env` ENTIRE, exactly as it happened to be shaped by
// whatever process was running the reviewer (a daemon started from a dev shell, a launchd job, a
// bare CLI invocation, or `node --test` itself under CI). `deploy/host-update.sh` sets
// `RMD_RESTART_THROTTLE_S` on the daemon container; it appears in NO `.github/` workflow. So a
// GitHub Actions runner and a reviewer daemon could evaluate the identical sha in genuinely
// different environments and reach opposite verdicts on the same proof — the PR #1830 incident
// this task's rationale documents.
//
// `defaultProofSpawner` now builds its child env from `buildProofEnv` — an ALLOWLIST
// (`PROOF_ENV_ALLOWLIST`), never `process.env` wholesale. These three tests drive the REAL
// exported `defaultProofSpawner`, not a re-implementation of its decision, matching the house
// discipline every sibling proof-executor suite (test/check-proof-executor-parity.test.ts,
// test/check-proof-base.test.ts) already uses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { buildProofEnv, defaultProofSpawner, PROOF_ENV_ALLOWLIST, proofSandboxStatus } from "#src/lib/review.js";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defaultRunChildSpawn } from "#src/lib/run-child.js";
import { withoutNodeTestContext, withoutTestRunnerGuard } from "#src/lib/node-test-environment.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Run the REAL `defaultProofSpawner` with a tiny node one-liner that dumps its own
 *  `process.env` back out as JSON, and parse the result. */
function spawnAndReadEnv(): Record<string, string | undefined> {
  const out = defaultProofSpawner(
    process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(process.env))"],
    process.cwd(),
    30_000,
  );
  return JSON.parse(out);
}

// A var shaped exactly like the ones this task's rationale names — set by a daemon/deploy
// script, absent from every CI workflow — mutated onto THIS process's own `process.env` to
// stand in for "the orchestrator that happens to be running the reviewer". `defaultProofSpawner`
// takes no env override parameter (matching the real `ProofSpawner` signature every caller uses),
// so exercising the real leak/no-leak boundary means mutating the real `process.env` the way a
// contaminated daemon shell would, and restoring it in `finally`.
const CANARY_VAR = "RMD_RESTART_THROTTLE_S";

// CoreFoundation adds this key below Node's own env handling on macOS, even when the spawn
// receives an explicit `env` object. It is a host-runtime artifact, not a permission granted by
// PROOF_ENV_ALLOWLIST; keep the product allowlist strict and narrow the test's platform exception
// to this one measured key instead of weakening the child environment itself.
//
// Linux likewise: the proof child runs under bubblewrap with `--chdir <cwd>` (proofSandboxArgv), and bwrap
// itself exports `PWD` for that chdir after Node hands it the explicit env. It is the sandbox runner's own
// artifact, not an inherited parent variable; the value is pinned to the proof cwd below so it cannot hide
// a real leak of the orchestrator's PWD.
const PLATFORM_INJECTED_ENV =
  process.platform === "darwin"
    ? new Set(["__CF_USER_TEXT_ENCODING"])
    : process.platform === "linux"
      ? new Set(["PWD"])
      : new Set<string>();

// Under bubblewrap (Linux, where it can start) the sandbox's own `--chdir <cwd>` makes the runner set PWD for the
// child, below the env the spawn hands over. Like the CoreFoundation key, it is a sandbox artifact, not an allowlist
// grant: it is excepted only when the proof really ran under bwrap, and only with the value of the proof's cwd.
const SANDBOX_CHDIR_ENV = "PWD";

function withCanary<T>(value: string | undefined, fn: () => T): T {
  const had = Object.prototype.hasOwnProperty.call(process.env, CANARY_VAR);
  const saved = process.env[CANARY_VAR];
  try {
    if (value === undefined) delete process.env[CANARY_VAR];
    else process.env[CANARY_VAR] = value;
    return fn();
  } finally {
    if (had) process.env[CANARY_VAR] = saved;
    else delete process.env[CANARY_VAR];
  }
}

test("a Darwin CoreFoundation env injection is isolated from the proof allowlist", () => {
  const childEnv = withCanary("2", () => spawnAndReadEnv());
  assert.equal(
    childEnv[CANARY_VAR],
    undefined,
    `${CANARY_VAR} is on the ALLOWLIST for nothing — a proof's child must never see a var the ` +
      "orchestrator merely happens to carry",
  );
  // The controlled temp root is derived below, never inherited. Every other child key must
  // still come from the declared allowlist, however this parent environment is shaped.
  assert.equal(childEnv.TMPDIR, childEnv.HOME, "the temp root is derived only from this owned proof HOME");
  const inherited = { ...childEnv };
  delete inherited.TMPDIR;
  if (proofSandboxStatus().mode === "bwrap") {
    assert.equal(inherited[SANDBOX_CHDIR_ENV], process.cwd(), "bwrap's --chdir sets PWD to the proof's cwd, nothing else");
    delete inherited[SANDBOX_CHDIR_ENV];
  }
  const leaked = Object.keys(inherited).filter(
    (k) => !(PROOF_ENV_ALLOWLIST as readonly string[]).includes(k) && !PLATFORM_INJECTED_ENV.has(k),
  );
  assert.deepEqual(
    leaked,
    [],
    "every inherited child env key must be allowlisted, except the measured CoreFoundation injection",
  );
  if (process.platform === "linux" && childEnv.PWD !== undefined) {
    assert.equal(childEnv.PWD, process.cwd(), "bwrap's injected PWD is the proof cwd, never an inherited value");
  }
  if (process.platform === "darwin") {
    assert.equal(
      PLATFORM_INJECTED_ENV.has("__CF_USER_TEXT_ENCODING"),
      true,
      "the Darwin exception must remain the exact measured CoreFoundation key",
    );
  }
});

test("a bwrap --chdir PWD is the only sandbox-added key, and it names the proof's cwd, not a leaked parent value", () => {
  const parentPwd = process.env.PWD;
  try {
    process.env.PWD = "/rmd-parent-pwd-canary";
    const childEnv = spawnAndReadEnv();
    assert.notEqual(childEnv.PWD, "/rmd-parent-pwd-canary", "the parent's PWD is never forwarded to the child");
    if (proofSandboxStatus().mode === "bwrap") assert.equal(childEnv.PWD, process.cwd());
    else assert.equal(childEnv.PWD, undefined);
  } finally {
    if (parentPwd === undefined) delete process.env.PWD;
    else process.env.PWD = parentPwd;
  }
});

test("the variables these suites genuinely need still reach the child", () => {
  assert.ok(process.env.PATH, "precondition: this process itself has a PATH");
  assert.ok(process.env.HOME, "precondition: this process itself has a HOME");
  const childEnv = spawnAndReadEnv();
  assert.equal(childEnv.PATH, process.env.PATH, "PATH must reach the child unchanged — node/npm/grep/playwright resolve through it");
  // W1-T6124: HOME is SET, but to a throwaway rmd-proof-home-* dir — the daemon's own HOME holds the
  // ~/.gitconfig credential helper a proof must never be able to write.
  assert.match(childEnv.HOME ?? "", /rmd-proof-home-/, "HOME reaches the child as a throwaway dir");
  assert.notEqual(childEnv.HOME, process.env.HOME, "never the orchestrator's own HOME");
  // The declared allowlist itself must actually name PATH and HOME, not merely happen to pass
  // them through some other mechanism.
  assert.ok(PROOF_ENV_ALLOWLIST.includes("PATH"));
  assert.ok(PROOF_ENV_ALLOWLIST.includes("HOME"));
});

test("the same sha reviewed under two different orchestrator environments reaches the same verdict", () => {
  // Orchestrator A: a daemon-shaped environment carrying the exact var deploy/host-update.sh
  // passes into the container (present on no CI runner).
  const envA = withCanary("2", () => buildProofEnv(process.env));
  // Orchestrator B: a CI-shaped environment — GitHub Actions' own ambient vars, and the daemon
  // var absent entirely, matching the MEASURED positive control (GH_TOKEN/GITHUB_TOKEN found in
  // .github/, RMD_RESTART_THROTTLE_S found in none).
  const ciLikeParent: NodeJS.ProcessEnv = {
    ...process.env,
    CI: "true",
    GITHUB_ACTIONS: "true",
    RUNNER_OS: "Linux",
  };
  delete ciLikeParent[CANARY_VAR];
  const envB = buildProofEnv(ciLikeParent);

  assert.deepEqual(
    envA,
    envB,
    "the declared proof env must be BYTE-IDENTICAL whether the orchestrator is a daemon " +
      "carrying its own RMD_* vars or a CI runner carrying GitHub Actions' own ambient vars — " +
      "that identity is what makes the same sha reach the same verdict under either one",
  );

  // And the same holds for what a proof's CHILD PROCESS actually observes end to end, not just
  // the intermediate `buildProofEnv` object: spawn for real under each simulated orchestrator and
  // diff the two observed environments directly.
  const observedA = withCanary("2", () => spawnAndReadEnv());
  const observedB = withCanary(undefined, () => {
    process.env.CI = "true";
    try {
      return spawnAndReadEnv();
    } finally {
      delete process.env.CI;
    }
  });
  // Each spawn gets its OWN HOME and derived temp root; validate their relationship before comparing.
  assert.equal(observedA.TMPDIR, observedA.HOME);
  assert.equal(observedB.TMPDIR, observedB.HOME);
  const withoutHome = ({ HOME: _home, TMPDIR: _tmp, ...rest }: Record<string, string | undefined>) => rest;
  assert.deepEqual(withoutHome(observedA), withoutHome(observedB),
    "a proof's child process must observe the identical declared env either way");
});

test("W1-T10952: default proof children preserve TAP completeness and isolated authentication boundaries", async (t) => {
  const { dir } = ownedFixtureDir(t, "native-proof-context");
  const home = join(dir, "synthetic-home");
  mkdirSync(home);
  const suite = join(dir, "native.test.mjs"), tap = join(dir, "native.tap"), stderr = join(dir, "stderr");
  writeFileSync(suite, `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('native child really executed', () => {
  assert.equal(process.env.GH_TOKEN, 'synthetic-token');
  assert.equal(process.env.HOME, ${JSON.stringify(home)});
  assert.equal(process.env.NODE_OPTIONS, undefined);
});
`);
  assert.ok(existsSync(suite), "verify the file before asking Node to run it");
  const parent = Object.freeze({ PATH: process.env.PATH, HOME: home, GH_TOKEN: "synthetic-token",
    NODE_TEST_CONTEXT: "child-v8", NODE_OPTIONS: "--require=/missing-parent-loader.cjs" });
  const fd = openSync(stderr, "w");
  try {
    const child = defaultRunChildSpawn(process.execPath, ["--test", "--test-reporter=tap",
      `--test-reporter-destination=${tap}`, suite], { cwd: REPO_ROOT, env: parent, stderrFd: fd });
    const [code, signal] = await once(child, "exit");
    assert.equal(signal, null);
    assert.equal(code, 0, readFileSync(stderr, "utf8"));
    const output = readFileSync(tap, "utf8");
    assert.match(output, /ok 1 - native child really executed/);
    assert.match(output, /# tests 1\b/);
    assert.match(output, /# pass 1\b/);
    assert.match(output, /# fail 0\b/);
    const failed = defaultRunChildSpawn(join(dir, "missing-executable"), [], { cwd: dir, env: parent, stderrFd: fd });
    const [error] = await once(failed, "error");
    assert.equal(error.code, "ENOENT", "a failed default spawn remains an error");
  } finally { closeSync(fd); }
  assert.equal(parent.NODE_TEST_CONTEXT, "child-v8");
  assert.equal(parent.NODE_OPTIONS, "--require=/missing-parent-loader.cjs");
  assert.deepEqual(withoutNodeTestContext({}), {});

  // Proofs have a separate credential-free boundary, even when the orchestrator is authenticated.
  const keys = ["HOME", "GH_TOKEN", "GITHUB_TOKEN", "NODE_TEST_CONTEXT", "NODE_OPTIONS"] as const;
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, parent, { GITHUB_TOKEN: "synthetic-github-token" });
    const first = spawnAndReadEnv(), second = spawnAndReadEnv();
    for (const env of [first, second]) {
      assert.equal(env.GH_TOKEN, undefined);
      assert.equal(env.GITHUB_TOKEN, undefined);
      assert.equal(env.NODE_TEST_CONTEXT, undefined);
      assert.equal(env.NODE_OPTIONS, undefined);
      assert.notEqual(env.HOME, home);
      assert.equal(existsSync(env.HOME!), false, "default spawner cleans up its private home");
    }
    assert.notEqual(first.HOME, second.HOME);
    writeFileSync(suite, `
import assert from 'node:assert/strict';
import { test } from 'node:test';
test('isolated proof really executed', () => {
  assert.equal(process.env.GH_TOKEN, undefined);
  assert.equal(process.env.GITHUB_TOKEN, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  assert.notEqual(process.env.HOME, ${JSON.stringify(home)});
});
`);
    const proofTap = defaultProofSpawner(process.execPath, ["--test", "--test-reporter=tap", suite], dir, 30_000);
    assert.match(proofTap, /ok 1 - isolated proof really executed/);
    assert.match(proofTap, /# tests 1\b/);
    assert.match(proofTap, /# fail 0\b/);
    writeFileSync(suite, "import { test } from 'node:test'; test('proof failure', () => { throw Error('intentional proof failure'); });");
    assert.throws(() => defaultProofSpawner(process.execPath, ["--test", "--test-reporter=tap", suite], dir, 30_000), (error: unknown) => {
      const output = String((error as { stdout?: string }).stdout ?? "");
      assert.match(output, /# tests 1\b/);
      assert.match(output, /# fail 1\b/);
      return true;
    });
    assert.throws(() => defaultProofSpawner(process.execPath, ["--test", join(dir, "ghost.test.mjs")], dir, 30_000));
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

for (const [kind, title] of [
  ["run", "W1-T20186 criterion 1: a default run child spawned from a shifted parent reads the shifted clock"],
  ["probe", "W1-T20186 criterion 2: the default probe spawn reads the shifted clock from an inherited preload"],
] as const) {
  test(title, (t) => {
    const { dir } = ownedFixtureDir(t, "inherited-clock");
    const output = join(dir, "clock.json");
    const preload = pathToFileURL(join(REPO_ROOT, "scripts/clock-shift.mjs")).href;
    const module = pathToFileURL(join(REPO_ROOT, "src/lib/run-child.ts")).href;
    const childCode = `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify({now: Date.now(), guard: process.env.NODE_TEST_CONTEXT ?? null}))`;
    const before = performance.timeOrigin + performance.now();
    // Load the TypeScript graph before shifting fs timestamps used by tsx's loader cache.
    // The parent is still shifted before it spawns, and the child gets only the inherited preload.
    execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { once } from 'node:events';
      import { ${kind === "run" ? "defaultRunChildSpawn" : "defaultProbeSpawn"} } from ${JSON.stringify(module)};
      await import(${JSON.stringify(preload)});
      process.env.NODE_TEST_CONTEXT = 'child-v8';
      const args = ['-e', ${JSON.stringify(childCode)}];
      const child = ${kind === "run"
        ? "defaultRunChildSpawn(process.execPath, args, {cwd: process.cwd(), env: process.env, stderrFd: 2})"
        : "defaultProbeSpawn(process.execPath, args, {cwd: process.cwd()})"};
      const [code, signal] = await once(child, 'exit');
      if (code !== 0 || signal !== null) throw Error('child failed: ' + code + '/' + signal);
    `], { cwd: REPO_ROOT, env: { ...withoutNodeTestContext(process.env), FK_SHIFT_DAYS: "7",
      RMD_TEST_LIVE_DENY_ROOT: dir, TMPDIR: dir }, timeout: 30_000, stdio: "pipe" });
    const observed = JSON.parse(readFileSync(output, "utf8"));
    const shift = 7 * 86_400_000;
    assert.ok(observed.now >= before + shift);
    assert.ok(observed.now <= performance.timeOrigin + performance.now() + shift);
    assert.equal(observed.guard, null);
  });
}

test("W1-T20186 criterion 3: a default run child drops NODE_TEST_CONTEXT and runs its own test runner", async (t) => {
  const { dir } = ownedFixtureDir(t, "own-runner");
  const suite = join(dir, "child.test.mjs"), tap = join(dir, "child.tap");
  writeFileSync(suite, "import { test } from 'node:test'; test('child executed', () => {});");
  assert.ok(existsSync(suite));
  const child = defaultRunChildSpawn(process.execPath, ["--test", "--test-reporter=tap",
    `--test-reporter-destination=${tap}`, suite], { cwd: dir,
    env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" }, stderrFd: 2 });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.match(readFileSync(tap, "utf8"), /# tests 1\b/);
  assert.match(readFileSync(tap, "utf8"), /# pass 1\b/);
});

test("W1-T20186 criterion 4: a parent --require preload never reaches a default run child", async (t) => {
  const { dir } = ownedFixtureDir(t, "parent-loader");
  const output = join(dir, "env.json");
  const child = defaultRunChildSpawn(process.execPath, ["-e",
    `require('node:fs').writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.env))`], {
    cwd: dir, env: { ...process.env, NODE_OPTIONS: "--require=/missing-parent-loader.cjs" }, stderrFd: 2,
  });
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.equal(JSON.parse(readFileSync(output, "utf8")).NODE_OPTIONS, undefined);
});

test("W1-T20186 criterion 5: withoutNodeTestContext still drops every NODE_OPTIONS entry", () => {
  const parent = Object.freeze({ NODE_TEST_CONTEXT: "child-v8", NODE_OPTIONS: "--import=file:///clock.mjs --trace-warnings", PATH: "canary" });
  assert.deepEqual(withoutNodeTestContext(parent), { PATH: "canary" });
});

test("the runner guard strips loader forms and preserves other runtime options without mutating the parent", () => {
  for (const loader of ["--require=x", "-r x", "--require x", "--loader=x", "--loader x",
    "--experimental-loader=x", "--experimental-loader x"]) {
    const parent = Object.freeze({ NODE_TEST_CONTEXT: "child-v8", NODE_OPTIONS: `  --trace-warnings ${loader} --import=file:///clock.mjs  ` });
    assert.deepEqual(withoutTestRunnerGuard(parent), { NODE_OPTIONS: "--trace-warnings --import=file:///clock.mjs" });
    assert.deepEqual(withoutTestRunnerGuard({ NODE_OPTIONS: loader }), {});
  }
  assert.deepEqual(withoutTestRunnerGuard({}), {});
});
