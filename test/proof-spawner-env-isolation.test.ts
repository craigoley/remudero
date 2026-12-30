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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { spawnRunChild } from "#src/lib/run-child.js";
import { withoutNodeTestContext } from "#src/lib/node-test-environment.js";
import { test } from "node:test";
import { buildProofEnv, defaultProofSpawner, PROOF_ENV_ALLOWLIST, proofSandboxStatus } from "#src/lib/review.js";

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


test("W1-T10952: default proof children preserve TAP completeness and isolated authentication boundaries", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-native-context-"));
  const state = join(root, "state"), hash = "a".repeat(64), sha = "b".repeat(40);
  const engine = join(state, "engines", hash), home = join(root, "synthetic-home");
  const parent = { PATH: process.env.PATH, HOME: home, GH_TOKEN: "synthetic-provider-token",
    NODE_TEST_CONTEXT: "child-v8", NODE_OPTIONS: "--require=/missing-parent-preload.cjs" };
  const saved = { ...parent };
  try {
    mkdirSync(engine, { recursive: true });
    mkdirSync(join(home, ".codex"), { recursive: true });
    mkdirSync(join(root, "test"));
    writeFileSync(join(home, ".codex/auth.json"), "synthetic credential canary");
    writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha, sourceHash: hash, builtAt: Date.now() }));
    writeFileSync(join(root, "test/isolated.test.mjs"), `
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
test("isolated child assertion", () => {
  assert.equal(process.env.GH_TOKEN, undefined);
  assert.equal(process.env.GITHUB_TOKEN, undefined);
  assert.equal(existsSync(join(process.env.HOME, ".codex/auth.json")), false);
  assert.equal(process.env.TMPDIR, process.env.HOME);
});
`);
    writeFileSync(join(root, "test/partial.test.mjs"), 'process.exit(0);');
    const reviewUrl = pathToFileURL(join(REPO_ROOT, "src/lib/review.ts")).href;
    const contractUrl = pathToFileURL(join(REPO_ROOT, "src/lib/run-child-contract.ts")).href;
    const driver = join(root, "driver.mjs");
    writeFileSync(driver, `
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { defaultProofSpawner, execWhitelistedProof } from ${JSON.stringify(reviewUrl)};
import { RUN_CHILD_SCHEMA, childIdentity, readSpec, writeStatus } from ${JSON.stringify(contractUrl)};
const dir = process.argv[process.argv.indexOf("--run-dir") + 1];
const root = ${JSON.stringify(root)};
const proof = file => ({ kind: "test", command: "node", args: ["--test", "--test-reporter=tap", file], label: file });
const output = defaultProofSpawner("node", ["--test", "--test-reporter=tap", "test/isolated.test.mjs"], root, 30000);
const complete = execWhitelistedProof(proof("test/isolated.test.mjs"), root);
const partial = execWhitelistedProof(proof("test/partial.test.mjs"), root);
let ghost;
try { ghost = execWhitelistedProof(proof("test/ghost.test.mjs"), root); }
catch (error) { ghost = error.message; }
writeFileSync(join(root, "observed.json"), JSON.stringify({ output, complete, partial, ghost,
  context: process.env.NODE_TEST_CONTEXT, options: process.env.NODE_OPTIONS, token: process.env.GH_TOKEN, home: process.env.HOME }));
const spec = readSpec(dir).value;
writeStatus(dir, { schema: RUN_CHILD_SCHEMA, runId: basename(dir), engineSha: spec.engine.sha, entryKind: "tsx",
  identity: childIdentity(process.pid), state: "done", phase: "done", heartbeatAt: Date.now(),
  result: { taskId: spec.taskId, runId: basename(dir), merged: false, costUsd: 0, verdict: "no_pr" } });
`);
    let released = 0;
    const input = { taskId: "W1-T10952", stateRoot: state, repoDir: root, root, options: {},
      plan: async () => ({ plan: { tasks: [] } }), log: () => {} };
    const ports = { mainSha: async () => sha, engine: { isCurrent: () => true },
      workerAdmissionHold: () => undefined, pollMs: 10, watch: false as const, env: parent,
      reserve: async () => ({ id: "synthetic-reservation", bindRoot() {}, releaseOccupancy() { released++; } }) as never,
      launch: (engine: { root: string }, args: readonly string[]) => ({ kind: "tsx" as const, reason: "isolated native test",
        argv: ["--import", "tsx", driver, ...args], cwd: REPO_ROOT, engineRoot: engine.root }) };
    const handle = await spawnRunChild(input, ports);
    assert.ok(handle.started, JSON.stringify(handle));
    try { await handle.settled; }
    catch (error) { throw new Error(`${String(error)}: ${readFileSync(join(handle.dir, "stderr.log"), "utf8")}`); }
    const observed = JSON.parse(readFileSync(join(root, "observed.json"), "utf8"));
    assert.equal(observed.context, undefined, "the default production spawn removes the parent runner's IPC marker");
    assert.equal(observed.options, undefined, "the default spawn removes parent preloads");
    assert.equal(observed.token, parent.GH_TOKEN, "ordinary run children retain their explicitly supplied authentication");
    assert.equal(observed.home, home);
    assert.match(observed.output, /^ok 1 - isolated child assertion$/m);
    assert.match(observed.output, /^# tests 1$/m);
    assert.match(observed.output, /^# pass 1$/m);
    assert.match(observed.output, /^# fail 0$/m);
    assert.match(observed.output, /^# duration_ms /m);
    assert.equal(observed.complete, "pass");
    assert.equal(observed.partial, "fail", "an exit-zero run without file summaries cannot approve");
    assert.equal(observed.ghost, "fail", "a ghost path is an observed failed proof");
    assert.equal(released, 1);
    const failed = await spawnRunChild(input, { ...ports,
      launch: (engine, args) => ({ kind: "tsx", reason: "failing native child", argv: ["--invalid-native-context-control", ...args],
        cwd: REPO_ROOT, engineRoot: engine.root }) });
    assert.ok(failed.started, JSON.stringify(failed));
    await assert.rejects(failed.settled, /child exited|lost/i);
    assert.equal(released, 2, "the default child failure also releases its own reservation");
    assert.deepEqual(parent, saved, "cleaning a child environment never mutates its caller");
    assert.deepEqual(withoutNodeTestContext({ HOME: home }), { HOME: home });
    assert.equal(existsSync(join(home, ".codex/auth.json")), true, "the owned synthetic parent credential is preserved");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
