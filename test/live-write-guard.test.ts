// The live-write guard (operator ruling 2026-07-30, recon-AQ option 2).
//
// recon-AQ established that test/mounts-wiring.test.ts reaches the LIVE repo: over three
// days it pushed 6 branches, opened 5 PRs, filed 3 needs-human issues, and left one PR
// with auto-merge ARMED, at real model spend. These tests lock the four outward boundaries
// shut under the test runner, and lock them OPEN everywhere else so the daemon is unaffected.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ghExec, ghExecFile, ghJson } from "#src/lib/github-transport.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ghRefusalCount } from "#test/setup/tmp-hygiene.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { buildWorkerEnv } from "#src/lib/env.js";
import { main } from "#src/run-task.js";
import { formatReservationAnchorMessage, gitRemoteRefReserver } from "#src/lib/task-id-reservation.js";
import { gitTriageClaimReserver } from "#src/lib/auto-triage.js";
import { gitDispatchClaimReserver, gitRepairClaimReserver } from "#src/lib/dispatch-claim.js";
import { configPath } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  assertClaimRefPushAllowed,
  assertConfigPathNotLive,
  assertLedgerPathNotLive,
  assertLiveWriteAllowed,
  isNetworkRemoteUrl,
  discoverLiveLedgerRoot,
  isTestRunner,
  LiveWriteBlockedError,
  LIVE_WRITE_OVERRIDE_ENV,
  LIVE_LEDGER_DENY_ROOT_ENV,
  LIVE_WRITE_SENTINEL_TOKEN,
  liveWritesExempt,
  withLiveWritesAllowed,
  type LiveWriteBoundary,
} from "#src/lib/live-write-guard.js";

test("W1-T14116 criterion 1: test signals refuse the operator config, including aliases and overrides", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}config-guard-operator-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const configDir = join(home, ".config", "remudero");
  const path = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  const aliasHome = mkdtempSync(join(home, "alias-home-"));
  const finalAlias = join(home, "config-file-alias");
  mkdirSync(join(aliasHome, ".config"));
  symlinkSync(configDir, join(aliasHome, ".config", "remudero"));
  symlinkSync(path, finalAlias);
  const signals: { env: NodeJS.ProcessEnv; argv1: string }[] = [
    { env: { NODE_TEST_CONTEXT: "child-v8" }, argv1: "daemon.js" },
    { env: {}, argv1: "guard.test.ts" },
    { env: { NODE_TEST_CONTEXT: "future-runner", [LIVE_WRITE_OVERRIDE_ENV]: "1" }, argv1: "daemon.js" },
    ...["ts", "cts", "mts", "tsx", "js", "cjs", "mjs", "jsx"].map((ext) => ({
      env: { NODE_TEST_CONTEXT: "", [LIVE_WRITE_OVERRIDE_ENV]: "1" }, argv1: join(home, `guard.test.${ext}`),
    })),
  ];
  for (const { env, argv1 } of signals) {
    for (const candidate of [path, join(aliasHome, ".config", "remudero", "config.json"), finalAlias]) {
      assert.throws(() => withLiveWritesAllowed(() => assertConfigPathNotLive(candidate, env, { operatorHome: () => home, argv1 })),
        (error: unknown) => {
          assert.ok(error instanceof LiveWriteBlockedError);
          assert.equal(error.boundary, "instance-config");
          assert.match(error.message, /REFUSED instance-config.*W1-T14116/);
          assert.match(error.message, /--import .\/test\/setup\/tmp-hygiene.ts or set HOME in the test/);
          return true;
        });
    }
  }
  await writeFile(path, "{}");
  assert.throws(() => assertConfigPathNotLive(path, { NODE_TEST_CONTEXT: "child-v8" }, { operatorHome: () => home }),
    LiveWriteBlockedError, "an existing config is also protected");
});

test("W1-T14116 criterion 2: a scratch HOME is allowed under tests and the operator path is allowed outside tests", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}config-guard-controls-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = mkdtempSync(join(root, "operator-"));
  const scratchHome = mkdtempSync(join(root, "fixture-"));
  const operatorHome = () => home;
  assert.doesNotThrow(() => assertConfigPathNotLive(join(scratchHome, ".config", "remudero", "config.json"),
    { HOME: scratchHome, NODE_TEST_CONTEXT: "child-v8" }, { operatorHome, argv1: "guard.test.ts" }));
  for (const argv1 of ["daemon.js", "cli.ts", "guard.test.ts.backup", join("directory.test.ts", "daemon.js"), ""]) {
    assert.doesNotThrow(() => assertConfigPathNotLive(join(home, ".config", "remudero", "config.json"),
      { HOME: home, NODE_TEST_CONTEXT: "" }, { operatorHome, argv1 }));
  }
});

test("W1-T14116 criterion 3: configPath refuses the account home before a config write can happen", async (t) => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}config-guard-resolver-`));
  const originalHome = process.env.HOME;
  const config = join(home, ".config", "remudero", "config.json");
  t.mock.method(os, "userInfo", () => ({ uid: 0, gid: 0, username: "fixture", homedir: home, shell: null }));
  syncBuiltinESMExports();
  process.env.HOME = home;
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    await assert.rejects(async () => writeFile(configPath(), "{}"),
      (error: unknown) => error instanceof LiveWriteBlockedError && error.boundary === "instance-config");
    assert.equal(existsSync(config), false);
  } finally {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  }
});

test("W1-T14116 criterion 7: every config-writing test assigns its own HOME", () => {
  const writesConfig = (source: string): boolean => /\bwriteFile(?:Sync)?\s*\(\s*configPath\s*\(/.test(source);
  const assignsHome = (source: string): boolean => /process\.env\.HOME\s*=(?!=)/.test(source);
  for (const suffix of ["", "Sync"]) {
    assert.equal(writesConfig(`writeFile${suffix}(configPath(), '{}')`), true);
  }
  assert.equal(writesConfig("writeFile(otherPath(), '{}')"), false);
  const homeExpression = ["process", "env", "HOME"].join(".");
  assert.equal(assignsHome(`${homeExpression} = scratch`), true);
  assert.equal(assignsHome("const saved = process.env.HOME"), false);
  assert.equal(assignsHome("process.env.HOME === scratch"), false);
  const testDir = join(REPO_ROOT, "test");
  const suites = readdirSync(testDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".test.ts"))
    .map((entry) => join(entry.parentPath, entry.name));
  assert.ok(suites.length > 0, "the census must inspect test suites");
  const writers = suites.filter((file) => writesConfig(readFileSync(file, "utf8")));
  assert.ok(writers.includes(join(testDir, "live-write-guard.test.ts")), "the census must see its config-write control");
  const missingHome = writers.filter((file) => !assignsHome(readFileSync(file, "utf8")));
  assert.deepEqual(missingHome, [], "each config-writing test must assign process.env.HOME");
});

test("the cli test harness never resolves the live ledger path", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "rmd-ledger-guard-home-"));
  const root = join(home, "operator-root");
  const configDir = join(home, ".config", "remudero");
  mkdirSync(configDir, { recursive: true });
  await writeFile(join(configDir, "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  assert.equal(discoverLiveLedgerRoot({ HOME: home }), root);
  assert.ok(process.env[LIVE_LEDGER_DENY_ROOT_ENV], "the shared setup must export a deny root before tests load");
  assert.notEqual(ledgerPathFor({ root: home } as never), ledgerPathFor({ root } as never));
  const originalHome = process.env.HOME;
  const originalDenyRoot = process.env[LIVE_LEDGER_DENY_ROOT_ENV];
  const originalArgv = process.argv;
  // The scratch config stands in for a live config. main() must reach cli.invoked, but
  // appendLedger must refuse it before creating even the state directory.
  process.env.HOME = home;
  process.env[LIVE_LEDGER_DENY_ROOT_ENV] = root;
  process.argv = [process.execPath, "run-task.js", "--help"];
  t.mock.method(process, "exit", ((code?: number): never => { throw new Error(`expected exit ${code}`); }) as typeof process.exit);
  t.mock.method(console, "log", () => {});
  try {
    await assert.rejects(main(), /expected exit 0/);
    assert.equal(existsSync(ledgerPathFor({ root } as never)), false);
    assert.equal(existsSync(join(root, "state")), false);
  } finally {
    process.argv = originalArgv;
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalDenyRoot === undefined) delete process.env[LIVE_LEDGER_DENY_ROOT_ENV];
    else process.env[LIVE_LEDGER_DENY_ROOT_ENV] = originalDenyRoot;
  }
});

async function exerciseConfigClaimPublisher(startupDelayMs = 0): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "rmd-ledger-publish-home-"));
  const root = join(home, "published-root");
  const configDir = join(home, ".config", "remudero");
  const config = join(configDir, "config.json");
  mkdirSync(configDir, { recursive: true });
  const publisher = spawn(process.execPath, ["-e", `
    const fs = require("node:fs");
    const startupDelayMs = Number(process.argv[4]);
    if (startupDelayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, startupDelayMs);
    process.once("message", (message) => {
      if (message !== "publish") { process.exitCode = 2; process.disconnect(); return; }
      setTimeout(async () => {
        try {
          await fs.promises.writeFile(process.argv[2], JSON.stringify({ root: process.argv[3] }));
          fs.renameSync(process.argv[2], process.argv[1]);
        } catch (error) { process.stderr.write(String(error)); process.exitCode = 1; }
        finally { process.disconnect(); }
      }, 50);
    });
    process.send("ready");
  `, config, `${config}.publish`, root, String(startupDelayMs)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  let finished = false;
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null; error?: Error }>((resolve) => {
    publisher.once("error", (error) => { finished = true; resolve({ code: null, signal: null, error }); });
    publisher.once("exit", (code, signal) => { finished = true; resolve({ code, signal }); });
  });
  const ready = new Promise<void>((resolve) => publisher.once("message", (message) => { if (message === "ready") resolve(); }));
  try {
    await Promise.race([ready, closed.then((result) => { throw result.error ?? new Error(`publisher exited before ready: ${result.code}/${result.signal}`); })]);
    await writeFile(config, "");
    await new Promise<void>((resolve, reject) => publisher.send("publish", (error) => error ? reject(error) : resolve()));
    assert.equal(discoverLiveLedgerRoot({ HOME: home }), root);
    const result = await closed;
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
  } finally {
    if (!finished) publisher.kill("SIGTERM");
    await closed;
  }
}

test("the live-write guard waits for an in-progress config claim to publish its root", async () => {
  await exerciseConfigClaimPublisher();
});

test("config claim wait excludes a cold publisher start", async () => {
  await exerciseConfigClaimPublisher(1500);
});

test("an append under the live state root from the suite is refused before writing", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-ledger-deny-"));
  const alias = join(mkdtempSync(join(tmpdir(), "rmd-ledger-alias-")), "state-link");
  mkdirSync(join(root, "state"));
  symlinkSync(join(root, "state"), alias);
  const finalAlias = join(mkdtempSync(join(tmpdir(), "rmd-ledger-final-alias-")), "ledger-link");
  symlinkSync(join(root, "state", "ledger.ndjson"), finalAlias);
  const previous = process.env[LIVE_LEDGER_DENY_ROOT_ENV];
  process.env[LIVE_LEDGER_DENY_ROOT_ENV] = root;
  try {
    for (const path of [join(root, "state", "ledger.ndjson"), join(alias, "ledger.ndjson"), finalAlias]) {
      assert.throws(() => appendLedger(path, { run_id: "test", task_id: "TEST", step: "should-not-write" }),
        (error: unknown) => error instanceof LiveWriteBlockedError && error.boundary === "ledger-append" && /W1-T4923/.test(error.message));
    }
    assert.equal(existsSync(join(root, "state", "ledger.ndjson")), false);
    const fixture = join(mkdtempSync(join(tmpdir(), "rmd-ledger-allowed-")), "state", "ledger.ndjson");
    appendLedger(fixture, { run_id: "test", task_id: "TEST", step: "fixture-write" });
    assert.match(readFileSync(fixture, "utf8"), /fixture-write/);
    assert.doesNotThrow(() => assertLedgerPathNotLive(join(root, "state", "ledger.ndjson"), {}),
      "a real daemon process with no test marker must remain unaffected");
  } finally {
    if (previous === undefined) delete process.env[LIVE_LEDGER_DENY_ROOT_ENV];
    else process.env[LIVE_LEDGER_DENY_ROOT_ENV] = previous;
  }
});

test("a spawned child inherits the live ledger deny root", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-ledger-child-deny-"));
  const path = join(root, "state", "ledger.ndjson");
  const moduleUrl = new URL("../src/lib/ledger.ts", import.meta.url).href;
  const code = `import { appendLedger } from ${JSON.stringify(moduleUrl)}; appendLedger(${JSON.stringify(path)}, { run_id: "child", task_id: "TEST", step: "should-not-write" });`;
  const previous = process.env[LIVE_LEDGER_DENY_ROOT_ENV];
  process.env[LIVE_LEDGER_DENY_ROOT_ENV] = root;
  try {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined },
    });
    assert.notEqual(child.status, 0);
    assert.match(child.stderr, /W1-T4923/);
    assert.equal(existsSync(path), false);
    const worker = buildWorkerEnv({ [LIVE_LEDGER_DENY_ROOT_ENV]: "/forged" }, {
      HOME: "/fixture", [LIVE_LEDGER_DENY_ROOT_ENV]: root,
    });
    assert.equal(worker[LIVE_LEDGER_DENY_ROOT_ENV], root, "even an extra env cannot widen a test worker's ledger access");
  } finally {
    if (previous === undefined) delete process.env[LIVE_LEDGER_DENY_ROOT_ENV];
    else process.env[LIVE_LEDGER_DENY_ROOT_ENV] = previous;
  }
});

test("W1-T4944: shifted clock cannot write the live-root stand-in", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-shifted-live-stand-in-"));
  const livePath = join(root, "state", "ledger.ndjson");
  const fixturePath = join(mkdtempSync(join(tmpdir(), "rmd-shifted-ledger-fixture-")), "state", "ledger.ndjson");
  const ledgerUrl = new URL("../src/lib/ledger.ts", import.meta.url).href;
  const clockUrl = new URL("../scripts/clock-shift.mjs", import.meta.url).href;
  const code = `
    import { appendLedger } from ${JSON.stringify(ledgerUrl)};
    appendLedger(${JSON.stringify(fixturePath)}, { run_id: "clock", task_id: "TEST", step: "fixture-write" });
    // W1-T6035: the preload moves fs stat times too, so the real clock is read from performance.timeOrigin.
    if (Date.now() - (performance.timeOrigin + performance.now()) < 399 * 86_400_000) throw new Error("clock was not shifted");
    console.log("shift-active");
    appendLedger(${JSON.stringify(livePath)}, { run_id: "clock", task_id: "TEST", step: "should-not-write" });
  `;
  const previous = process.env[LIVE_LEDGER_DENY_ROOT_ENV];
  process.env[LIVE_LEDGER_DENY_ROOT_ENV] = root;
  try {
    const child = spawnSync(process.execPath, ["--import", "tsx", "--import", clockUrl, "--input-type=module", "-e", code], {
      cwd: process.cwd(), encoding: "utf8", env: { ...process.env, FK_SHIFT_DAYS: "400", NODE_TEST_CONTEXT: undefined },
    });
    assert.notEqual(child.status, 0);
    assert.match(child.stdout, /shift-active/);
    assert.match(child.stderr, /W1-T4923/);
    assert.match(readFileSync(fixturePath, "utf8"), /"step":"fixture-write"/);
    assert.equal(existsSync(livePath), false);
  } finally {
    if (previous === undefined) delete process.env[LIVE_LEDGER_DENY_ROOT_ENV];
    else process.env[LIVE_LEDGER_DENY_ROOT_ENV] = previous;
  }
});

/** The env a real daemon/operator process carries: no runner variable at all. */
const REAL_RUN: NodeJS.ProcessEnv = { PATH: "/usr/bin", HOME: "/Users/x" };
/** The env node's own test runner sets — measured, not assumed (see the module header). */
const TEST_RUN: NodeJS.ProcessEnv = { ...REAL_RUN, NODE_TEST_CONTEXT: "child-v8" };

const BOUNDARIES: LiveWriteBoundary[] = ["git-push", "gh-pr-create", "gh-pr-merge", "gh-issue-create"];

test("the signal is NODE_TEST_CONTEXT, and NODE_ENV is deliberately NOT used", () => {
  // NODE_ENV is unset in BOTH contexts on this host, so a guard keyed on it would never
  // fire — the inert-module trap this repo already fell into twice.
  assert.equal(isTestRunner(REAL_RUN), false, "a real daemon run must not look like a test");
  assert.equal(isTestRunner(TEST_RUN), true, "a node --test run must be detected");
  assert.equal(isTestRunner({ ...REAL_RUN, NODE_ENV: "test" }), false, "NODE_ENV must NOT arm the guard");
});

test("the signal is presence-tested, so a future runner value cannot silently disarm it", () => {
  assert.equal(isTestRunner({ ...REAL_RUN, NODE_TEST_CONTEXT: "child-v8" }), true);
  assert.equal(isTestRunner({ ...REAL_RUN, NODE_TEST_CONTEXT: "some-future-value" }), true);
  assert.equal(isTestRunner({ ...REAL_RUN, NODE_TEST_CONTEXT: "" }), false, "empty is not a runner");
});

test("every outward boundary REFUSES under the test runner, naming itself", () => {
  for (const b of BOUNDARIES) {
    assert.throws(
      () => assertLiveWriteAllowed(b, "detail here", TEST_RUN),
      (e: unknown) => {
        assert.ok(e instanceof LiveWriteBlockedError, `${b} must throw LiveWriteBlockedError`);
        assert.equal(e.boundary, b, "the error must NAME the boundary it refused");
        assert.match(e.message, /REFUSED/, "the refusal must be loud, not a silent no-op");
        assert.match(e.message, new RegExp(b), "the message must carry the boundary name");
        return true;
      },
      `${b} must refuse under the test runner`,
    );
  }
});

test("REGRESSION LOCK: with the signal absent every boundary behaves exactly as before", () => {
  // The daemon must be completely unaffected. Not "throws something else" — returns cleanly.
  for (const b of BOUNDARIES) {
    assert.doesNotThrow(() => assertLiveWriteAllowed(b, "detail here", REAL_RUN), `${b} must be a no-op in a real run`);
  }
});

test("a deliberate override lets an intended live write through, so the guard is narrow", () => {
  const opted: NodeJS.ProcessEnv = { ...TEST_RUN, [LIVE_WRITE_OVERRIDE_ENV]: "1" };
  for (const b of BOUNDARIES) {
    assert.doesNotThrow(() => assertLiveWriteAllowed(b, "detail here", opted));
  }
  // Only the exact opt-in value counts — a stray truthy string must NOT disarm it.
  assert.throws(() => assertLiveWriteAllowed("git-push", "d", { ...TEST_RUN, [LIVE_WRITE_OVERRIDE_ENV]: "yes" }));
});

test("STRUCTURAL: every outward-effect call site in src/ is guarded — this is what keeps containment total", () => {
  // The four boundaries have NO single choke point (8 push sites, 5 merge, 4 pr-create,
  // 1 issue-create across five files), so "remember to guard" would decay into partial
  // containment — which is worse than none because it invites false confidence. This test
  // is the replacement for a choke point: a NEW unguarded outward call fails the build.
  const SHAPES = [
    // impl-BA: git-push now has a LEAF (src/lib/git-push.ts). The old marker was the exact
    // substring '"push", "origin", "HEAD"', which MISSED spike.ts's `push -u` variant — that
    // call site sat UNGUARDED and this test still reported clean. `PUSH_SHAPE` below is
    // checked structurally instead, so both variants are caught and the only surviving
    // inlined push (the leaf's own) must carry the guard.
    '"pr", "create"',
    '"pr", "merge"',
    '"issue", "create"',
    "refs/heads/${LANDING_BRANCH}",
  ];
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((e) => {
      const p = join(dir, e);
      return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
    });

  // Any inlined `execFileSync("git", [... "push" ...])` anywhere in src/, regardless of the
  // exact argv — this is what the old exact-substring marker could not see.
  const isInlinedPush = (line: string): boolean =>
    line.includes('execFileSync("git"') && line.includes('"push"');

  const unguarded: string[] = [];
  for (const file of walk("src")) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      if (!SHAPES.some((s) => line.includes(s)) && !isInlinedPush(line)) return;
      if (line.includes("assertLiveWriteAllowed")) return;
      // guarded when the assert appears on the preceding line, or anywhere in the
      // enclosing few lines above (a builder guard at the top of its function).
      const window = lines.slice(Math.max(0, i - 8), i).join("\n");
      if (!window.includes("assertLiveWriteAllowed")) unguarded.push(`${file}:${i + 1} ${line.trim().slice(0, 60)}`);
    });
  }
  assert.deepEqual(unguarded, [], `these outward call sites are NOT guarded:\n${unguarded.join("\n")}`);

  // THE LEAF ITSELF. After impl-BA the push goes out through an indirection
  // (`(opts.exec ?? defaultPushExec)(...)`), so the argv-substring scan above can no longer
  // see it — which means the scan alone would NOT notice the leaf losing its guard. Assert
  // it directly: this is the single line that guards all nine former call sites.
  const leaf = readFileSync("src/lib/git-push.ts", "utf8");
  assert.ok(
    leaf.includes('assertLiveWriteAllowed("git-push"'),
    "src/lib/git-push.ts is THE git-push leaf and has lost its guard — every push in the " +
      "codebase routes through it, so nothing is guarded",
  );
});

// ── The per-test opt-out (operator ruling 2026-07-30, option 2) ─────────────────────
// Five suites legitimately drive these boundaries against their OWN containment, so the
// guard has to be suspendable at TEST granularity. These lock the two ways such a
// mechanism leaks, plus the regression that matters most: not wrapping is still refused.

test("REGRESSION LOCK: a boundary that does NOT wrap is still refused, so the opt-out did not make the guard inert", () => {
  assert.equal(liveWritesExempt(), false, "no exemption may be in effect before this test");
  assert.throws(
    () => assertLiveWriteAllowed("git-push", "unwrapped push", TEST_RUN),
    (e: unknown) => e instanceof LiveWriteBlockedError,
    "an unwrapped boundary must still throw",
  );
});

test("the opt-out suspends the guard only INSIDE the wrapped section", () => {
  assert.equal(liveWritesExempt(), false);
  const seen = withLiveWritesAllowed(() => {
    assert.equal(liveWritesExempt(), true, "exempt inside");
    assertLiveWriteAllowed("git-push", "wrapped push", TEST_RUN); // must NOT throw
    return "ran";
  });
  assert.equal(seen, "ran", "the wrapped section's return value passes through");
  assert.equal(liveWritesExempt(), false, "re-armed immediately after");
  assert.throws(() => assertLiveWriteAllowed("git-push", "after", TEST_RUN), LiveWriteBlockedError);
});

test("TRAP 1 throw: a wrapped section that THROWS leaves the guard armed again afterwards", () => {
  assert.throws(
    () =>
      withLiveWritesAllowed(() => {
        assert.equal(liveWritesExempt(), true, "exempt while inside");
        throw new Error("boom");
      }),
    /boom/,
    "the original error must propagate unchanged",
  );
  // Assert the RE-ARMED STATE directly, not merely the absence of an effect.
  assert.equal(liveWritesExempt(), false, "the exemption must not survive a throw");
  assert.throws(() => assertLiveWriteAllowed("gh-pr-create", "after throw", TEST_RUN), LiveWriteBlockedError);
});

test("TRAP 1 async: a wrapped ASYNC section stays exempt for the whole await and re-arms only after it settles", async () => {
  let exemptDuringAwait: boolean | undefined;
  const p = withLiveWritesAllowed(async () => {
    await new Promise((r) => setTimeout(r, 25));
    // If the restore ran synchronously, the guard would already be re-armed HERE and the
    // boundary would be refused mid-section — the exact early-restore bug.
    exemptDuringAwait = liveWritesExempt();
    assertLiveWriteAllowed("gh-pr-merge", "inside awaited work", TEST_RUN); // must NOT throw
    return "async-done";
  });
  assert.equal(liveWritesExempt(), true, "still exempt while the promise is pending");
  assert.equal(await p, "async-done");
  assert.equal(exemptDuringAwait, true, "exempt for the DURATION of the awaited work");
  assert.equal(liveWritesExempt(), false, "re-armed once the promise settles");
});

test("TRAP 1 async reject: a wrapped ASYNC section that REJECTS still re-arms the guard", async () => {
  await assert.rejects(
    withLiveWritesAllowed(async () => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error("async-boom");
    }),
    /async-boom/,
  );
  assert.equal(liveWritesExempt(), false, "the exemption must not survive an async rejection");
});

test("the opt-out NESTS without an inner section re-arming the guard for the outer one", () => {
  withLiveWritesAllowed(() => {
    withLiveWritesAllowed(() => {
      assert.equal(liveWritesExempt(), true);
    });
    // A boolean flag would have re-armed here; a depth counter must not.
    assert.equal(liveWritesExempt(), true, "the OUTER exemption survives the inner one ending");
    assertLiveWriteAllowed("git-push", "outer still exempt", TEST_RUN);
  });
  assert.equal(liveWritesExempt(), false);
});

// ── W1-T4805: process-level containment (test/setup/no-live-remote.ts) ─────────────────────────
// The per-call fence above can fire AFTER an effect it does not know about. These canaries prove
// the suite's own process cannot reach live GitHub at all: dead push URLs, a sentinel token the
// transport refuses, no App key. They rely on the shared `--import tmp-hygiene.ts` setup only.

const GITHUB_PUSH_URLS = [
  "https://github.com/craigoley/remudero.git",
  "git@github.com:craigoley/remudero.git",
  "ssh://git@github.com/craigoley/remudero.git",
];

test("W1-T4805: a real push to github from the suite fails on the dead rewrite", () => {
  const repo = gitRepo({ kind: "canary-push" });
  // every github.com push URL form resolves to the dead path, before any network is involved
  for (const url of GITHUB_PUSH_URLS) {
    repo.addRemote("canary", url);
    const pushUrl = repo.git("remote", "get-url", "--push", "canary");
    assert.match(pushUrl, /W1-T4805-live-github-push-blocked/, `${url} must rewrite to the dead path`);
    repo.git("remote", "remove", "canary");
  }
  // and a real `git push` fails loudly, naming the dead rewrite
  repo.addRemote("origin", GITHUB_PUSH_URLS[0]!);
  const pushed = spawnSync("git", ["-C", repo.dir, "push", "origin", "HEAD:refs/heads/w1-t4805-canary"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.notEqual(pushed.status, 0, "a push to github.com must fail under the suite");
  assert.match(pushed.stderr, /W1-T4805-live-github-push-blocked/, "the failure must name the dead rewrite");
  // a LOCAL bare fixture remote is a plain path: the rewrite must not touch it
  const bare = gitRepo({ bare: true, kind: "canary-bare" });
  repo.addRemote("local", bare.dir);
  repo.git("push", "local", "HEAD:refs/heads/main");
  assert.equal(bare.git("rev-parse", "main"), repo.git("rev-parse", "HEAD"));
});

test("W1-T4805: the transport refuses the sentinel token before gh runs", () => {
  assert.equal(process.env.GH_TOKEN, LIVE_WRITE_SENTINEL_TOKEN, "the shared setup must install the sentinel");
  assert.equal(process.env.GITHUB_TOKEN, LIVE_WRITE_SENTINEL_TOKEN);
  const before = ghRefusalCount();
  const refused = (fn: () => unknown): void =>
    assert.throws(fn, (e: unknown) => {
      assert.ok(e instanceof LiveWriteBlockedError, "must be LiveWriteBlockedError, never the CLI's own 401");
      assert.equal(e.boundary, "gh-transport");
      assert.match(e.message, /W1-T4805/);
      assert.match(e.message, /gh pr create 1/, "the refusal must name the command");
      return true;
    });
  // PATH resolves no gh under the temp dir, so the only gh a spawn could reach is a real one
  const originalPath = process.env.PATH;
  process.env.PATH = "/nonexistent-w1-t4805";
  try {
    refused(() => ghExec(["pr", "create", "1", "--fill"], { encoding: "utf8" }));
    refused(() => ghExecFile("gh", ["pr", "create", "1"], { encoding: "utf8" }));
    refused(() => ghJson(["pr", "create", "1"]));
  } finally {
    process.env.PATH = originalPath;
  }
  // the shared refusing stub `gh` was never spawned: the transport's refusal came first
  assert.equal(ghRefusalCount(), before, "gh must not have been spawned");
});

test("W1-T4805: a test's own PATH-stubbed gh still runs under the sentinel", () => {
  const shim = ghShim([{ when: "pr view", stdout: "stubbed" }], { kind: "sentinel-own-stub" });
  const originalPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${originalPath}`;
  try {
    assert.equal(ghExec(["pr", "view", "1"], { encoding: "utf8" }).trim(), "stubbed");
  } finally {
    process.env.PATH = originalPath;
  }
  assert.deepEqual(shim.calls(), ["pr view 1"]);
});

test("W1-T4805: a spawned child inherits the sentinel and no app key", () => {
  const probe =
    "const e = process.env; console.log(JSON.stringify({ t: e.GH_TOKEN, g: e.GITHUB_TOKEN, k: e.GH_APP_PRIVATE_KEY_PATH ?? null," +
    " id: e.GH_APP_ID ?? null, inst: e.GH_APP_INSTALLATION_ID ?? null, cfg: e.GH_CONFIG_DIR ?? null }));";
  const out = JSON.parse(execFileSync(process.execPath, ["-e", probe], { encoding: "utf8" })) as Record<string, string | null>;
  assert.equal(out.t, LIVE_WRITE_SENTINEL_TOKEN);
  assert.equal(out.g, LIVE_WRITE_SENTINEL_TOKEN);
  assert.equal(out.k, null);
  assert.equal(out.id, null);
  assert.equal(out.inst, null);
  assert.ok(out.cfg !== null && out.cfg.includes("rmd-test-gh-config-"), "GH_CONFIG_DIR must be the empty per-process dir");
  assert.deepEqual(readdirSync(out.cfg), [], "the gh config dir must be empty — no keyring login reachable");
});

// W1-T4447: every claim-ref push (rmd-id, rmd-triage, rmd-dispatch, rmd-repair) passes ONE destination-based guard.
type GitRun = (args: string[]) => { status: number; stdout: string; stderr: string };
const NETWORK_ORIGINS = ["https://github.com/craigoley/remudero.git", "git@github.com:craigoley/remudero.git", "ssh://git@github.com/craigoley/remudero.git"];

/** A fake git run whose origin resolves to `url`; every other argv succeeds, and each argv is recorded. */
function fakeOriginRun(url: string): { run: GitRun; calls: string[][]; pushes: () => string[][] } {
  const calls: string[][] = [];
  const run: GitRun = (args) => {
    calls.push(args);
    if (args[0] === "remote" && args[1] === "get-url") return { status: 0, stdout: `${url}\n`, stderr: "" };
    // W1-T12525: the dispatch attempt reads its claim ref first; a free ref lets it reach the push.
    if (args[0] === "ls-remote" && args[2]?.startsWith("refs/rmd-dispatch/")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "deadbeef\n", stderr: "" };
  };
  return { run, calls, pushes: () => calls.filter((c) => c[0] === "push") };
}

/** Every claim-ref push path of the four reservers, each as a thunk over one fake run. */
function claimPushPaths(run: GitRun): Record<string, () => unknown> {
  const id = gitRemoteRefReserver({ run, filingBranch: "run-W1-T4447-1", anchor: () => "anchor" });
  const triage = gitTriageClaimReserver({ run, anchor: () => "anchor" });
  const dispatch = gitDispatchClaimReserver({ run, anchor: () => "anchor" });
  const repair = gitRepairClaimReserver({ run });
  return {
    "id attempt": () => id.attempt("W1-T9000", "anchor"),
    "triage attempt": () => triage.attempt("fb-1", "anchor"),
    "triage drop": () => triage.drop("fb-1"),
    "dispatch attempt": () => dispatch.attempt("W1-T9000", "anchor"),
    "dispatch drop": () => dispatch.drop("W1-T9000", { expect: "abc" }),
    "repair attempt": () => repair.attempt(7, "anchor"),
    "repair drop": () => repair.drop(7, "abc"),
  };
}

test("a claim-ref push to a network origin is refused under the test runner", () => {
  for (const url of NETWORK_ORIGINS) {
    const fake = fakeOriginRun(url);
    for (const [name, path] of Object.entries(claimPushPaths(fake.run))) {
      assert.throws(
        path,
        (e: unknown) => e instanceof LiveWriteBlockedError && e.boundary === "git-push" && e.detail.includes(url),
        `${name} must refuse a push to ${url}`,
      );
    }
    assert.deepEqual(fake.pushes(), [], `no push may reach ${url}`);
  }
  // the reclaim and amend pushes of the id reserver are claim-ref pushes too
  const reclaim = fakeOriginRun(NETWORK_ORIGINS[0]!);
  const heldByDeadBranch: GitRun = (args) => {
    if (args[0] === "ls-remote") return { status: 2, stdout: "", stderr: "" };
    if (args[0] === "log") return { status: 0, stdout: formatReservationAnchorMessage({ branch: "gone", pid: 1, host: "h", startedAt: "2026-01-01T00:00:00Z", source: "automatic" }), stderr: "" };
    return reclaim.run(args);
  };
  const reserver = gitRemoteRefReserver({ run: heldByDeadBranch, filingBranch: "run-W1-T4447-1", anchor: () => "anchor" });
  assert.throws(() => reserver.reclaim!("W1-T9000"), LiveWriteBlockedError);
  assert.deepEqual(reclaim.pushes(), []);
  // the amend that records the filing branch: won against a local origin, then the origin turns out to be a network one
  let origin = "/tmp/some-origin.git";
  const flipping: GitRun = (args) => (args[0] === "remote" ? { status: 0, stdout: origin, stderr: "" } : { status: 0, stdout: "deadbeef", stderr: "" });
  const won = gitRemoteRefReserver({ run: flipping, filingBranch: "run-W1-T4447-1", anchor: () => "anchor" });
  assert.equal(won.attempt("W1-T9000", "anchor"), "created");
  origin = NETWORK_ORIGINS[0]!;
  assert.throws(() => won.recordFilingBranch!("W1-T9000", "run-W1-T4447-2"), LiveWriteBlockedError);
});

test("a claim-ref push to a local origin is still allowed under the test runner", () => {
  for (const url of ["/tmp/some-origin.git", "file:///tmp/some-origin.git", "../relative/origin.git"]) {
    const fake = fakeOriginRun(url);
    for (const [name, path] of Object.entries(claimPushPaths(fake.run))) assert.doesNotThrow(path, `${name} must reach a local origin`);
    assert.equal(fake.pushes().length, 7, `every claim push to ${url} must run`);
  }
  // an unresolvable origin cannot leak: the push itself fails, so the guard does not pre-empt it
  const noOrigin: GitRun = (args) => (args[0] === "remote" ? { status: 2, stdout: "", stderr: "no such remote" } : { status: 1, stdout: "", stderr: "x" });
  assert.doesNotThrow(() => claimPushPaths(noOrigin)["id attempt"]!());
  // the real thing: a bare tmpdir origin, driven through a real git run, is reserved on
  const origin = gitRepo({ bare: true, kind: "claim-guard-origin" });
  const work = gitRepo({ cloneFrom: origin.dir, kind: "claim-guard-work" });
  const run: GitRun = (args) => ({ status: 0, stdout: work.git(...args), stderr: "" });
  const reserver = gitDispatchClaimReserver({ run });
  assert.equal(reserver.attempt("W1-T9000", reserver.mintAnchor()), "created");
  assert.ok(origin.git("for-each-ref", "refs/rmd-dispatch/").includes("W1-T9000"));
});

test("a claim-ref push is never guarded outside the test runner", () => {
  const throwing: GitRun = () => {
    throw new Error("a real process must not even resolve the origin");
  };
  assert.doesNotThrow(() => assertClaimRefPushAllowed(throwing, "refs/rmd-id/W1-T9000", REAL_RUN));
  const fake = fakeOriginRun(NETWORK_ORIGINS[0]!);
  assert.throws(() => assertClaimRefPushAllowed(fake.run, "refs/rmd-id/W1-T9000", TEST_RUN), LiveWriteBlockedError);
  assert.doesNotThrow(() => assertClaimRefPushAllowed(fake.run, "refs/rmd-id/W1-T9000", { ...TEST_RUN, [LIVE_WRITE_OVERRIDE_ENV]: "1" }));
  withLiveWritesAllowed(() => assert.doesNotThrow(() => assertClaimRefPushAllowed(fake.run, "refs/rmd-id/W1-T9000", TEST_RUN)));
  // and a reserver in a REAL process (no runner variable) reaches its push without any origin lookup
  const child = spawnSync(process.execPath, ["--import", "tsx", "-e",
    `import("./src/lib/dispatch-claim.ts").then(({ gitDispatchClaimReserver }) => {
       const calls = [];
       const run = (a) => { calls.push(a[0]); return { status: 0, stdout: a[0] === "ls-remote" ? "" : "x", stderr: "" }; };
       gitDispatchClaimReserver({ run }).attempt("W1-T9000", "anchor");
       console.log(JSON.stringify(calls));
     });`],
  { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  assert.equal(child.stdout.trim(), '["ls-remote","push"]', child.stderr);
});

test("isNetworkRemoteUrl separates a network remote from a filesystem one", () => {
  for (const url of NETWORK_ORIGINS) assert.equal(isNetworkRemoteUrl(url), true, url);
  for (const url of ["https://example.com/r.git", "git://example.com/r.git", "host:path/r.git"]) assert.equal(isNetworkRemoteUrl(url), true, url);
  for (const url of ["/abs/origin.git", "file:///abs/origin.git", "./rel.git", "../rel.git", "origin.git", ""]) assert.equal(isNetworkRemoteUrl(url), false, url);
});
