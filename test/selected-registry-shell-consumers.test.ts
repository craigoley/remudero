// @source-text-subject: qualification mutants delete rendered transport arms and execute the resulting launcher.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { selectedRegistryShadowMain } from "#src/selected-registry-shadow-main.js";
import { selectedRegistryShadowChild } from "#src/lib/child-entry-argv.js";
import { SELECTED_REGISTRY_LAUNCH_WRAPPER, selectedRegistryLifecycleExec } from "#src/lib/selected-registry-consumers.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { hermeticToolPath, mountSources, registryShellFixture, within } from "#test/helpers/registry-shell-fixture.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { deadHostSwitchEnv } from "#test/setup/no-live-remote.js"; // W1-T14646: host switch seams at dead paths

type Row = Record<string, unknown>;

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-shell-shadow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registry = join(root, "selected-private.yaml");
  const session = join(root, "session.json");
  const text = "instances:\n  core:\n    github_repo: craigoley/remudero\n    mode: shadow\n";
  writeFileSync(registry, text, { mode: 0o600 });
  const rows = () => readFileSync(session + ".observations", "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  return { root, registry, session, text, rows };
}

async function capture(session: string, envPath?: string): Promise<string> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.join(" ")); };
  try {
    assert.equal(await selectedRegistryShadowMain(["--shadow", "--capture", "--session", session],
      envPath === undefined ? {} : { RMD_INSTANCE_REGISTRY: envPath }), 0);
  } finally { console.log = original; }
  assert.match(lines[0] ?? "", /^[a-f0-9]{64}$/);
  return lines[0]!;
}

async function observe(session: string, pin: string, consumer: string, instance = "core") {
  return selectedRegistryShadowMain(["--shadow", "--session", session, "--pin", pin,
    "--consumer", consumer, "--instance", instance, "--repository", "craigoley/remudero", "--namespace", "host"]);
}

function refreshFixture(t: { after(fn: () => void): void }) {
  const f = fixture(t);
  const names = ["core", "site", "console"];
  const legacyRegistry = join(f.root, "legacy.yaml");
  const lines = ["instances:"];
  for (const name of names) {
    const stateRoot = join(f.root, name);
    mkdirSync(join(stateRoot, "state"), { recursive: true });
    writeFileSync(join(stateRoot, "state", "ledger.ndjson"), "");
    lines.push(`  ${name}:`, `    github_repo: craigoley/remudero${name === "core" ? "" : `-${name}`}`,
      "    mode: shadow", `    state_dir: ${stateRoot}`);
  }
  writeFileSync(legacyRegistry, lines.join("\n") + "\n");
  const bin = join(f.root, "bin"); mkdirSync(bin);
  const calls = join(f.root, "docker.calls");
  writeFileSync(join(bin, "docker"), `#!/bin/sh
printf '%s\\n' "$*" >> "$DOCKER_CALLS"
case "$*" in
  'inspect remudero-daemon --format '* ) printf '%s\\n' sha256:fixture ;;
  *'printenv GH_APP_ID'*) printf '%s\\n' fixture-app ;;
  *'printenv GH_APP_INSTALLATION_ID'*) printf '%s\\n' fixture-installation ;;
  *'printenv GH_APP_PRIVATE_KEY_PATH'*) printf '%s\\n' /fixture-key ;;
esac
`, { mode: 0o700 });
  chmodSync(join(bin, "docker"), 0o700);
  const cron = join(f.root, "crontab.snapshot"); writeFileSync(cron, "");
  writeFileSync(join(bin, "crontab"), `#!/bin/sh
if [ "$1" = -l ]; then cat "$CRONTAB_SNAPSHOT"; else cat > "$CRONTAB_SNAPSHOT"; fi
`, { mode: 0o700 });
  const trustedState = join(f.root, "trusted-state");
  mkdirSync(join(trustedState, "daemon-install"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "deploy"), join(trustedState, "daemon-install/deploy"));
  const cases = join(f.root, "cases.json"); writeFileSync(cases, "{}\n");
  const env = { ...process.env, HOME: f.root, PATH: hermeticToolPath(f.root, bin),
    RMD_STATE_DIR: trustedState, CRONTAB_SNAPSHOT: cron,
    DOCKER_CALLS: calls, RMD_INSTANCE_REGISTRY: legacyRegistry, RMD_FIELD_TRIALS_CASE_FILES: cases };
  const run = (args: string[] = [], script = join(REPO_ROOT, "deploy", "field-trials-refresh.sh"),
    shell = "bash", extra: NodeJS.ProcessEnv = {}) => {
    writeFileSync(calls, "");
    const result = spawnSync(shell, [script, ...args],
      { env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
    assert.equal(result.error, undefined);
    return { status: result.status, stdout: result.stdout, stderr: result.stderr,
      calls: readFileSync(calls, "utf8").trim().split("\n") };
  };
  return { ...f, legacyRegistry, run };
}

/**
 * A real historical Bash 3.2, never vendored and never substituted: the host's /bin/bash when it reports 3.2 (macOS),
 * else an absolute RMD_TEST_BASH32 executable whose BASH_VERSION is 3.2. Undefined otherwise; every 3.2 leg then
 * skips under {@link BASH32_SKIP}, so a current bash is never counted as a 3.2 qualification. With
 * RMD_TEST_BASH32_REQUIRED=1 (W1-T11263: each ci.yml job that builds the pinned 3.2 exports it beside RMD_TEST_BASH32)
 * an unresolved leg throws instead of skipping; CI alone does not, so a nightly that builds no 3.2 is unaffected.
 */
const BASH32_SKIP = "needs a real bash 3.2 (native /bin/bash 3.2 or RMD_TEST_BASH32); W1-T11263 builds one in CI";
function bash32(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform):
  { shell: string; env: NodeJS.ProcessEnv; version: string } | undefined {
  const candidates = [platform === "darwin" ? "/bin/bash" : undefined, env.RMD_TEST_BASH32]
    .filter((shell): shell is string => typeof shell === "string" && isAbsolute(shell));
  for (const shell of candidates) {
    const version = spawnSync(shell, ["-c", 'printf "%s" "$BASH_VERSION"'], { encoding: "utf8" });
    if (version.status === 0 && /^3\.2\./.test(version.stdout)) return { shell, env: {} as NodeJS.ProcessEnv, version: version.stdout };
  }
  if (env.RMD_TEST_BASH32_REQUIRED === "1") {
    throw new Error(`the bash 3.2 leg is unmeasured in CI: neither native /bin/bash nor RMD_TEST_BASH32=${
      env.RMD_TEST_BASH32 ?? "(unset)"} reports 3.2 (ci.yml's W1-T11263 build step exports it)`);
  }
  return undefined;
}
test("bash 3.2 resolution (W1-T11263 criterion 2): with RMD_TEST_BASH32_REQUIRED=1 an unmeasured or non-3.2 leg fails; without it, CI included, it stays UNMEASURED", t => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}bash32-resolver-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = (name: string, version: string) => {
    const path = join(root, name);
    writeFileSync(path, `#!/bin/sh\nprintf '%s' '${version}'\n`, { mode: 0o700 });
    return path;
  };
  const old = fake("bash-3.2", "3.2.57(1)-release"), current = fake("bash-current", "5.2.37(1)-release");
  const unmeasured = /the bash 3\.2 leg is unmeasured in CI/;
  for (const value of [undefined, current, "bash-3.2", join(root, "absent")]) {
    assert.throws(() => bash32({ CI: "true", RMD_TEST_BASH32_REQUIRED: "1", RMD_TEST_BASH32: value }, "linux"), unmeasured,
      `required with RMD_TEST_BASH32=${value}`);
    for (const env of [{ RMD_TEST_BASH32: value }, { CI: "true", RMD_TEST_BASH32: value }, { RMD_TEST_BASH32_REQUIRED: "0", RMD_TEST_BASH32: value }]) {
      assert.equal(bash32(env, "linux"), undefined, `${JSON.stringify(env)} reads UNMEASURED, as on main`);
    }
  }
  for (const env of [{ RMD_TEST_BASH32_REQUIRED: "1", RMD_TEST_BASH32: old }, { RMD_TEST_BASH32: old }]) {
    assert.deepEqual(bash32(env, "linux"), { shell: old, env: {}, version: "3.2.57(1)-release" }, "a binary reporting 3.2 is measured");
  }
});
const CURRENT_BASH = { shell: "bash", env: {} as NodeJS.ProcessEnv };
type Interpreter = { shell: string; env: NodeJS.ProcessEnv };
/**
 * Design constraint 5: every 3.2 leg is its own named node:test subtest. It runs only on a verified real 3.2 and is
 * otherwise SKIPPED by name, naming W1-T11263, so the run's skip count shows each unmeasured leg instead of the leg
 * disappearing from an interpreter loop; it never runs under the current bash.
 */
async function eachInterpreter(t: TestContext, body: (st: TestContext, interpreter: Interpreter) => void | Promise<void>) {
  await t.test("current bash", st => body(st, CURRENT_BASH));
  const historical = bash32();
  await t.test("bash 3.2", { skip: historical ? false : BASH32_SKIP }, st => body(st, historical!));
}

test("selected shell capability probe reads the whole trusted child script", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-shadow-supports-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deep = join(root, "deep.sh"), old = join(root, "old.sh");
  writeFileSync(deep, "#!/usr/bin/env bash\n" + "# filler\n".repeat(300) + "case \"$1\" in\n  --selected-registry-shadow) shift ;;\n  --selected-registry-pin) shift ;;\nesac\n");
  const half = join(root, "half.sh");
  writeFileSync(half, "#!/usr/bin/env bash\n" + "# filler\n".repeat(300) + "case \"$1\" in\n  --selected-registry-shadow) shift ;;\nesac\n");
  writeFileSync(old, "#!/usr/bin/env bash\n" + "# filler\n".repeat(300) + "echo legacy\n");
  const supports = (script: string) => spawnSync("bash", ["-c", '. "$1" && registry_shadow_supports "$2"', "_",
    join(REPO_ROOT, "deploy/registry-shadow.sh"), script], { encoding: "utf8" }).status;
  assert.equal(supports(deep), 0, "a maintained child is recognized wherever its case is");
  assert.equal(supports(old), 1, "an older child without the grammar keeps its original arguments");
  assert.equal(supports(half), 1, "a child that accepts only the session, not its pin, keeps its original arguments");
  assert.equal(supports(join(REPO_ROOT, "deploy/recycle-container.sh")), 0, "the maintained recycler (case past line 256 since #15532) is recognized");
  assert.equal(supports(join(root, "absent.sh")), 1);
});

test("selected shell defaults and failures remain shadow only without live effects: supervisor transports under the active selection wrapper", t => {
  const f = fixture(t), deploy = join(f.root, "deploy"); mkdirSync(deploy);
  const recycler = join(deploy, "recycle-container.sh"), serve = join(deploy, "serve-container.sh");
  // The maintained recycler's option cases sit past line 256 and 16 KiB since #15532; place the stub's deeper still.
  const filler = "# filler line kept so the option cases sit far past any fixed header window\n".repeat(400);
  const cases = 'case "${1:-}" in --selected-registry-shadow) : ;; --selected-registry-pin) : ;; esac\n';
  for (const script of [recycler, serve]) writeFileSync(script, "#!/usr/bin/env bash\n" + filler + cases + "printf '%s\\n' \"$@\"\n");
  assert.ok(readFileSync(recycler, "utf8").indexOf("--selected-registry-shadow)") > 16384, "the cases sit past 16 KiB");
  const binding = { session: f.session, pin: "b".repeat(64) };
  const exec = selectedRegistryLifecycleExec(f.root, binding);
  const captured = { session: binding.session, pin: binding.pin };
  binding.session = "changed after capture"; binding.pin = "c".repeat(64);
  const shadow = ["--selected-registry-shadow", captured.session, "--selected-registry-pin", captured.pin];
  const packet = ["/private/selected.yaml", "d".repeat(64), "binding-fixture"];
  const lines = (out: string) => out.trim().split("\n");
  assert.deepEqual(lines(exec("bash", [recycler, "--instance", "core"])), ["--instance", "core", ...shadow],
    "a deep option case is still recognized");
  assert.deepEqual(lines(exec("bash", ["-c", SELECTED_REGISTRY_LAUNCH_WRAPPER, "selected-registry-launch", ...packet,
    recycler, "--instance", "core"])), ["--instance", "core", ...shadow], "the exact active-selection wrapper forwards the captured binding");
  assert.deepEqual(lines(exec("bash", ["-c", SELECTED_REGISTRY_LAUNCH_WRAPPER, "selected-registry-launch", ...packet,
    "-c", 'export RMD_RECYCLE_WAIT_S="${RMD_RECYCLE_WAIT_S:-$1}"; shift; exec bash "$@"', "recycle-wait", "15", recycler, "--instance", "core"])),
  ["--instance", "core", ...shadow], "the wrapper around the derived-wait wrapper forwards too");
  assert.deepEqual(lines(exec("bash", ["-c", 'printf "%s\\n" "$@"; exit 0', "selected-registry-launch", ...packet, recycler])),
    ["selected-registry-launch", ...packet, recycler].slice(1), "any other -c text under the same label is not the maintained wrapper");
  const old = join(f.root, "old/deploy"); mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "recycle-container.sh"), "#!/usr/bin/env bash\n" + filler + "printf '%s\\n' \"$@\"\n");
  const olderExec = selectedRegistryLifecycleExec(join(f.root, "old"), { session: f.session, pin: "b".repeat(64) });
  assert.deepEqual(lines(olderExec("bash", ["-c", SELECTED_REGISTRY_LAUNCH_WRAPPER, "selected-registry-launch", ...packet,
    join(old, "recycle-container.sh"), "--instance", "core"])), ["--instance", "core"], "an older child without the grammar keeps its arguments");
});

test("selected shell defaults and failures remain shadow only without live effects: supervisor transports", t => {
  const f = fixture(t), deploy = join(f.root, "deploy"); mkdirSync(deploy);
  const recycler = join(deploy, "recycle-container.sh"), serve = join(deploy, "serve-container.sh");
  const header = "# --selected-registry-shadow)\n# --selected-registry-pin)\n";
  const body = "printf '%s\\n' \"$@\"\n";
  writeFileSync(recycler, header + body); writeFileSync(serve, header + body);
  const binding = { session: f.session, pin: "a".repeat(64) };
  const exec = selectedRegistryLifecycleExec(f.root, binding);
  binding.session = "changed after capture";
  const expected = ["--selected-registry-shadow", f.session, "--selected-registry-pin", binding.pin];
  assert.deepEqual(exec("bash", [recycler, "--instance", "core"]).trim().split("\n"), ["--instance", "core", ...expected]);
  assert.deepEqual(exec("bash", ["-c", 'shift; exec bash "$@"', "recycle-wait", "15", recycler]).trim().split("\n"), expected);
  assert.deepEqual(exec("env", ["RMD_STATE_DIR=fixture", "bash", serve, "--replace"]).trim().split("\n"), ["--replace", ...expected]);
  const legacy = selectedRegistryLifecycleExec(f.root, {});
  assert.equal(legacy("bash", [recycler, "--instance", "core"]), "--instance\ncore\n");
  assert.equal(selectedRegistryLifecycleExec(f.root, { pin: binding.pin })("bash", [recycler, "--instance", "core"]), "--instance\ncore\n");
  assert.equal(selectedRegistryLifecycleExec(f.root, { session: f.session })("bash", [recycler, "--instance", "core"]), "--instance\ncore\n");
  assert.equal(exec(process.execPath, ["-e", "console.log(process.argv.slice(1).join(','))", recycler]), recycler + "\n",
    "a matching path in an unrelated command never admits the private transport");
  const other = join(f.root, "other/deploy"); mkdirSync(other, { recursive: true });
  const otherRecycler = join(other, "recycle-container.sh"); writeFileSync(otherRecycler, header + body);
  assert.equal(exec("bash", [otherRecycler, "--instance", "core"]), "--instance\ncore\n",
    "the same child name in another checkout is outside this binding");
  writeFileSync(recycler, "# --selected-registry-shadow)\n" + body);
  assert.equal(exec("bash", [recycler, "--instance", "core"]), "--instance\ncore\n", "both transport options must be supported");
  writeFileSync(recycler, body);
  assert.equal(exec("bash", [recycler, "--instance", "core"]), "--instance\ncore\n", "old grammar keeps legacy argv");
  rmSync(recycler); symlinkSync(serve, recycler);
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  assert.equal(exec("bash", [recycler, "--instance", "core"]), "--instance\ncore\n", "unadmitted file symlink stays legacy");
  rmSync(recycler); mkdirSync(recycler);
  assert.throws(() => exec("bash", [recycler]));
  rmSync(recycler, { recursive: true });
  assert.throws(() => exec("bash", [recycler]));
  assert.equal(errors.length, 3, "header failures have an explicit unrecorded diagnostic");
  writeFileSync(recycler, header + `printf '%s\\n' "$*" >&2\nprintf '%s\\n' "$*"\nexit 75\n`);
  assert.throws(() => exec("bash", [recycler]), (error: unknown) => {
    const failure = error as Error & { status: number; stdout: string; stderr: string };
    assert.equal(failure.status, 75, "serve admission/refusal status must survive redaction");
    for (const value of [failure.message, failure.stdout, failure.stderr]) {
      assert.ok(!value.includes(f.session) && !value.includes(binding.pin));
    }
    return true;
  });
  assert.throws(() => exec("bash", [recycler], { env: { PATH: join(f.root, "absent-bin") } }),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT", "a real spawn refusal retains its OS code");
  const read = t.mock.method(fs, "readSync", () => { throw "private read error"; });
  const spawn = t.mock.method(childProcess, "execFileSync", () => "legacy");
  syncBuiltinESMExports();
  try { assert.equal(exec("bash", [recycler]), "legacy"); }
  finally { read.mock.restore(); spawn.mock.restore(); syncBuiltinESMExports(); }
  const failure = t.mock.method(childProcess, "spawnSync", () => { throw null; });
  syncBuiltinESMExports();
  try { assert.throws(() => exec("bash", [recycler]), /trusted lifecycle child failed/); }
  finally { failure.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(!JSON.stringify(errors).includes(f.session));
});

/** Serve's scratch plan inside the fixture, and a serve run from the fixture's checkout (W1-T12455). */
function serveFixture(f: ReturnType<typeof registryShellFixture>) {
  const scratch = f.env.RMD_SCRATCH_ROOT!, mounts = join(f.root, "mounts");
  mkdirSync(scratch);
  writeFileSync(mounts, `/dev/fixture ${scratch} ext4 rw 0 0\n`);
  f.env.RMD_SCRATCH = "on"; f.env.RMD_SCRATCH_MOUNTS_FILE = mounts;
  // W1-T10573 (#15532) makes RMD_INSTANCE_REGISTRY serve's ACTIVE selection; the legacy control is its genuine absence.
  const serve = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) =>
    f.run(join(f.checkout, "deploy/serve-container.sh"), ["--replace", ...args], { RMD_INSTANCE_REGISTRY: undefined, ...extra });
  const launches = () => f.receipts().filter(c => c.bin === "docker" && c.args[0] === "run" && c.args.includes("remudero-serve"));
  return { scratch, serve, launches };
}

test("selected shell shadow reaches real lifecycle and heartbeat consumers (W1-T12455 criterion 1: on an empty HOME)", async t => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}empty-home-`)), realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = realHome; rmSync(home, { recursive: true, force: true }); });
  const f = registryShellFixture(t), pin = f.capture();
  const installed = f.install();
  assert.equal(installed.status, 0, installed.stderr);
  const launched = f.run(join(f.output, "launcher"), ["--boot"]);
  assert.equal(launched.status, 0, launched.stdout + launched.stderr);
  const beat = f.run(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), ["--selected-registry-shadow", f.session]);
  assert.equal(beat.status, 0, beat.stderr);
  assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === "run"), "rendered launcher really launches a child");
  assert.ok(f.receipts().some(c => c.bin === "git" && c.args.includes("push")), "real heartbeat reaches publication");
  assert.match(readFileSync(f.payload, "utf8"), /mem_remudero-daemon_current_mib=1/);
  for (const action of ["install", "launcher", "heartbeat"]) assert.ok(f.rows().some(row => row.action === action), action);
  assert.ok(f.rows().every(row => row.binding_digest === createHash("sha256").update(f.text).digest("hex")));
  assert.equal(createHash("sha256").update(readFileSync(f.session)).digest("hex"), pin);
  const refresh = refreshFixture(t), result = refresh.run(["--selected-registry-shadow", refresh.session]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(call => call.startsWith("run ")));
  assert.ok(refresh.rows().some(row => row.action === "field-trials"));
  const s = serveFixture(f), serve = s.serve();
  assert.equal(serve.status, 0, serve.stdout + serve.stderr);
  const selectedServe = s.serve(["--selected-registry-shadow", f.session]);
  assert.equal(selectedServe.status, 0, selectedServe.stdout + selectedServe.stderr);
  assert.ok(f.rows().some(row => row.action === "serve"));
  const serveLaunch = s.launches().at(-1);
  assert.ok(serveLaunch && mountSources(serveLaunch.args).some(source => within(source, s.scratch)),
    "the actual serve launcher mounts its real scratch plan during qualification");
  const host = f.run(join(REPO_ROOT, "deploy/host-update.sh"), ["--print-daemon-run", "--selected-registry-shadow", f.session]);
  assert.equal(host.status, 0, host.stdout + host.stderr);
  assert.ok(f.rows().some(row => row.action === "host-update"));
});

test("selected shell shadow reaches real lifecycle and heartbeat consumers: W1-T12455 criterion 2 serve reads a known foreign placement under the fixture root", t => {
  const f = registryShellFixture(t), s = serveFixture(f), serve = s.serve();
  assert.equal(serve.status, 0, serve.stdout + serve.stderr);
  assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === "inspect" && c.args[1] === "remudero-other-daemon" &&
    c.args.includes("{{json .Mounts}}")), "serve reads the second instance's mount list from the docker stub");
  const sources = mountSources(s.launches().at(-1)?.args ?? []);
  assert.ok(sources.some(source => within(source, f.foreign)), "serve mounts the second instance's fixture state");
  const outside = sources.filter(source => !within(source, f.root));
  assert.equal(outside.length, 0, `serve mounts only fixture folders: ${outside.join(", ")}`);
});

test("selected shell shadow reaches real lifecycle and heartbeat consumers: W1-T12455 criterion 3 serve still refuses an empty or unknown mount list", t => {
  const f = registryShellFixture(t), s = serveFixture(f);
  for (const [mode, reason] of [["empty", /Unexpected end of JSON input/], ["unknown", /ambiguous or unsupported repos placement/]] as const) {
    const refused = s.serve([], { FIXTURE_MOUNTS: mode });
    assert.equal(refused.status, 1, mode + ": " + refused.stdout + refused.stderr);
    assert.match(refused.stderr, /REFUSING — foreign repos placement unavailable/, mode);
    assert.match(refused.stderr, reason, mode);
    assert.equal(s.launches().length, 0, `${mode}: a refused replace launches no serve`);
  }
  const accepted = s.serve();
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  assert.equal(s.launches().length, 1, "the same fixture launches serve once its mount list is known");
});

test("selected shell shadow reaches real lifecycle and heartbeat consumers: installed field trials command", async t => {
  await eachInterpreter(t, (st, interpreter) => {
    const f = refreshFixture(st);
    const installer = join(REPO_ROOT, "deploy/install-field-trials-refresh.sh");
    const installed = join(f.root, ".local/bin/rmd-field-trials-refresh");
    const install = f.run(["--install"], installer, interpreter.shell, interpreter.env);
    assert.equal(install.status, 0, install.stderr);
    assert.equal(f.run(["--check"], installer, interpreter.shell, interpreter.env).status, 0);
    const trap = join(f.root, "untrusted-sibling-ran");
    writeFileSync(join(f.root, ".local/bin/registry-shadow.sh"), `touch '${trap}'\nexit 91\n`);
    const legacy = f.run([], installed, interpreter.shell, interpreter.env);
    const qualified = f.run(["--selected-registry-shadow", f.session], installed, interpreter.shell, interpreter.env);
    assert.equal(qualified.status, 0, qualified.stderr);
    assert.equal(qualified.stdout, legacy.stdout);
    assert.equal(qualified.stderr, legacy.stderr);
    assert.deepEqual(qualified.calls, legacy.calls, "installed qualification preserves actual Docker arguments");
    assert.equal(existsSync(trap), false, "installed command never sources a sibling from the command directory");
    const rows = f.rows();
    assert.equal(rows.filter(row => row.action === "field-trials").length, 3,
      "the installed command observes routing, credential and snapshot boundaries through the real entry");
    assert.ok(rows.every(row => row.binding_digest === createHash("sha256")
      .update(readFileSync(f.legacyRegistry)).digest("hex")));
    for (const stateDir of [join(f.root, "missing-trusted-checkout"), "relative-unsupported"]) {
      const missing = f.run(["--selected-registry-shadow", f.session], installed, interpreter.shell,
        { ...interpreter.env, RMD_STATE_DIR: stateDir });
      assert.equal(missing.status, legacy.status, missing.stderr);
      assert.equal(missing.stdout, legacy.stdout);
      assert.deepEqual(missing.calls, legacy.calls);
      assert.match(missing.stderr, /instance_registry\.shell_shadow_unrecorded/);
      assert.equal(f.rows().length, rows.length, "missing or unsupported trusted checkout stays unrecorded");
      assert.equal(existsSync(trap), false);
    }
  });
});

test("selected shell qualification preserves mixed version legacy effects: a healthy observer slower than five seconds still records", t => {
  // #15638's review on the CPU-saturated host lost this suite's observations to a five-second deadline. The
  // default is a backstop for a hung observer, so a healthy but slow cold start must still land its rows.
  const root = mkdtempSync(join(tmpdir(), "rmd-shell-slow-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const registry = join(root, "selected-private.yaml"), session = join(root, "session.json"), bin = join(root, "bin");
  writeFileSync(registry, "instances:\n  core:\n    github_repo: craigoley/remudero\n    mode: shadow\n", { mode: 0o600 });
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/sh\nsleep 6\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, RMD_INSTANCE_REGISTRY: registry };
  delete env.RMD_REGISTRY_SHADOW_DEADLINE_S;
  const shadow = spawnSync("bash", ["-c", '. "$1"; registry_shadow_start --selected-registry-shadow "$2"; ' +
    'registry_shadow_observe field-trials core craigoley/remudero host', "_", join(REPO_ROOT, "deploy/registry-shadow.sh"), session],
  { env, encoding: "utf8", timeout: 120_000 });
  assert.equal(shadow.status, 0, shadow.stderr);
  assert.doesNotMatch(shadow.stderr, /instance_registry\.shell_shadow_unrecorded/, "a slow healthy observer is not killed");
  const rows = readFileSync(session + ".observations", "utf8").trim().split("\n");
  assert.equal(rows.length, 1, "the observation landed");
});

for (const phase of ["capture", "observation"] as const) {
test(`selected shell defaults and failures remain shadow only without live effects: observer deadlines (${phase})`, async t => {
  await eachInterpreter(t, (st, base) => {
      // The production backstop is 20 s; pinning 5 s keeps this hung-observer proof fast.
      const interpreter = { ...base, env: { ...base.env, RMD_REGISTRY_SHADOW_DEADLINE_S: "5" } };
      const f = registryShellFixture(st);
      const script = join(REPO_ROOT, "deploy/host-update.sh");
      const legacy = f.run(script, ["--print-daemon-run"], interpreter.env, interpreter.shell);
      assert.equal(legacy.status, 0, legacy.stderr);
      const calls = join(f.root, "observer.calls");
      const released = join(f.root, "observer-released");
      // The unhealthy transport releases itself after 15s so deleting the deadline
      // fails assertions without leaving a permanently hung test or descendant.
      writeFileSync(join(f.root, "transports/node"), `#!${process.execPath}
const fs = require('node:fs'), cp = require('node:child_process');
const args = process.argv.slice(2);
const phase = args.includes('--capture') ? 'capture' : 'observation';
fs.appendFileSync(${JSON.stringify(calls)}, phase + '\\n');
if (phase === ${JSON.stringify(phase)}) {
  cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {stdio:'inherit'});
  setTimeout(() => { fs.writeFileSync(${JSON.stringify(released)}, phase); process.exit(93); }, 15000);
} else {
  const result = cp.spawnSync(process.execPath, args, {stdio:'inherit'});
  process.exit(result.status ?? 94);
}
`, { mode: 0o700 });
      const qualified = f.run(script, ["--print-daemon-run", "--selected-registry-shadow", f.session],
        interpreter.env, interpreter.shell);
      assert.equal(qualified.status, legacy.status, qualified.stdout + qualified.stderr);
      assert.equal(qualified.stdout, legacy.stdout, "legacy output continues after an observer deadline");
      assert.ok(readFileSync(calls, "utf8").split("\n").includes(phase), "the intended unhealthy observer actually ran");
      assert.equal(existsSync(released), false, `${phase} must be killed before the fixture releases itself`);
      assert.match(qualified.stderr, /instance_registry\.shell_shadow_unrecorded/);
      assert.ok(!qualified.stderr.includes(f.session) && !qualified.stderr.includes(f.selected));
      if (phase === "observation") {
        rmSync(join(f.root, "transports/node"));
        f.capture();
        assert.equal(f.install().status, 0);
        // Reuse the hung transport at the independently executed generated boundary.
        writeFileSync(join(f.root, "transports/node"), `#!/bin/sh\nexec sleep 15\n`, { mode: 0o700 });
        const launched = f.run(join(f.output, "launcher"), ["--boot"], interpreter.env, interpreter.shell);
        assert.equal(launched.status, 0, launched.stdout + launched.stderr);
        assert.match(launched.stderr, /instance_registry\.shell_shadow_unrecorded/);
        assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === "run"),
          "a hung observer cannot prevent the generated launcher's actual legacy child effect");
      }
  });
});
}

test("selected shell shadow reaches real lifecycle and heartbeat consumers across generated sudo convergence", t => {
  const f = registryShellFixture(t), pin = f.capture();
  assert.equal(f.install().status, 0);
  writeFileSync(join(f.output, "systemd/rmd-fleet.service"), "drifted\n");
  const offset = f.rows().length;
  const launch = f.run(join(f.output, "launcher"), [], { FIXTURE_RUNNING: "1", FIXTURE_MUTATE: "fetch" });
  assert.equal(launch.status, 0, launch.stdout + launch.stderr);
  assert.match(launch.stdout, /units DRIFTED/);
  const elevated = f.receipts().filter(c => c.bin === "sudo");
  assert.ok(elevated.some(c => c.args.includes("--install") && c.args.includes(f.session)), "generated installer argv crosses elevation");
  assert.ok(elevated.some(c => c.args.includes("-u") && c.args.includes(`#${f.env.FIXTURE_UID}`)
    && c.args.includes("node")), "elevated observer returns to the session owner");
  const writes = f.rows().slice(offset).filter(r => r.action === "install");
  assert.ok(writes.length > 0, "the child installer itself records its write boundaries");
  assert.ok(writes.every(r => r.reason === "digest_mismatch"), "mutation during fetch reaches the independently launched installer");
  assert.equal(createHash("sha256").update(readFileSync(f.session)).digest("hex"), pin);
  assert.match(readFileSync(join(f.output, "systemd/rmd-fleet.service"), "utf8"), /\[Service\]/, "legacy converge still repairs units");
  writeFileSync(join(f.output, "systemd/rmd-fleet.service"), "drifted after observer failure\n");
  const failed = f.run(join(f.output, "launcher"), [], { FIXTURE_RUNNING: "1", FIXTURE_DROP_FAIL: "1" });
  assert.equal(failed.status, 0, failed.stdout + failed.stderr);
  assert.match(failed.stderr, /shell_shadow_unrecorded/);
  assert.match(readFileSync(join(f.output, "systemd/rmd-fleet.service"), "utf8"), /\[Service\]/,
    "even failed owner delegation cannot suppress the elevated legacy write");
});

/** W1-T14778 removed the refresh's GitHub page bound on purpose. The pinned old revision still passes
 *  `--max-pages 24`, and that argument and the one below are the only effects in which the two versions may differ. */
const withoutRetiredPageBound = (call: string) => call.replace(" --max-pages 24 ", " ");
/** W1-T18273 gave the refresh's hours-long steps a /tmp of their own, which the pinned old revision lacks. */
const withoutOwnTmp = (call: string) => call.replace(" --mount type=volume,dst=/tmp ", " ");
/** W1-T19873: the refresh first asks the daemon's container for one copy of its code. This stand-in gives none, so the steps run
 *  from the installation, exactly as the pinned old revision does: one extra command and the line that says so. */
const withoutCodeCopy = (calls: string[]) => calls.join("\n").replace(/exec remudero-daemon \/bin\/sh -c umask 077; rm -rf [^]*? code-copy .*\n/, "").split("\n");
const withoutCodeLine = (stdout: string) => stdout.replace(/^field-trials-refresh: no copy of the code, .*\n/, "");

const withoutCashKeyEnv = (calls: string[]) => calls.map(call => call.replace(/ --env RMD_OPENWEIGHT_API_KEY(?= |$)/g, ""));

test("W1-T19983 criterion 1: the cash-key normaliser removes only the --env option and leaves other arguments in place", () => {
  const calls = [
    "run --rm --env GH_APP_ID=app --env RMD_OPENWEIGHT_API_KEY --workdir /checkout image field-trials --offline",
    "run image --env RMD_OPENWEIGHT_API_KEY",
    "run --env RMD_OPENWEIGHT_API_KEY --env RMD_OPENWEIGHT_API_KEY image",
    "exec daemon printenv RMD_OPENWEIGHT_API_KEY",
    "run --env RMD_OPENWEIGHT_API_KEY_SUFFIX --env RMD_OPENWEIGHT_API_KEY=value image",
  ];
  assert.deepEqual(withoutCashKeyEnv(calls), [
    "run --rm --env GH_APP_ID=app --workdir /checkout image field-trials --offline",
    "run image",
    "run image",
    calls[3],
    calls[4],
  ]);
});

test("W1-T19983 criterion 2: a difference in any other argument survives the cash-key normaliser", () => {
  const old = "run --rm --network host --env GH_APP_ID=app --workdir /checkout image field-trials --offline";
  const args = old.split(" ");
  for (let index = 0; index < args.length; index++) {
    const changed = args.map((arg, i) => i === index ? `${arg}-changed` : arg).join(" ");
    assert.deepEqual(withoutCashKeyEnv([`${changed} --env RMD_OPENWEIGHT_API_KEY`]), [changed]);
    assert.notDeepEqual(withoutCashKeyEnv([`${changed} --env RMD_OPENWEIGHT_API_KEY`]), [old], `argument ${index}`);
  }
});

test("W1-T19983 criterion 3: the refresh with no cash key still matches the pinned old script call for call", t => {
  const f = refreshFixture(t);
  const pinned = join(REPO_ROOT, "test/fixtures/selected-registry-old");
  const provenance = JSON.parse(readFileSync(join(pinned, "PROVENANCE.json"), "utf8"));
  for (const [path, digest] of Object.entries(provenance.files)) {
    assert.equal(createHash("sha256").update(readFileSync(join(pinned, path))).digest("hex"), digest);
  }
  t.diagnostic(`old shell revision ${provenance.revision}`);
  const old = f.run([], join(pinned, "deploy/field-trials-refresh.sh"));
  const before = f.run();
  const after = f.run(["--selected-registry-shadow", f.session]);
  assert.equal(before.status, 0, before.stderr);
  assert.equal(after.status, before.status);
  assert.equal(after.stdout, before.stdout);
  assert.deepEqual(after.calls, before.calls, "qualification cannot change Docker arguments or effects");
  assert.equal(old.status, before.status, old.stderr);
  assert.equal(old.stdout, withoutCodeLine(before.stdout));
  const withoutVersionReceipt = (calls: string[], script: string) => {
    const bytes = readFileSync(script);
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    assert.ok(calls.at(-1)?.endsWith(`--refresh-script-blob ${blob}`), "each version reports its own actual script blob");
    if (script === join(REPO_ROOT, "deploy/field-trials-refresh.sh")) calls = withoutCashKeyEnv(calls);
    return withoutCodeCopy(calls).map(call => withoutOwnTmp(withoutRetiredPageBound(call.replace(`--refresh-script-blob ${blob}`, "--refresh-script-blob VERIFIED_VERSION"))));
  };
  assert.deepEqual(withoutVersionReceipt(old.calls, join(pinned, "deploy/field-trials-refresh.sh")),
    withoutVersionReceipt(before.calls, join(REPO_ROOT, "deploy/field-trials-refresh.sh")),
    "legacy effects agree apart from the separately verified script-version receipt");
  assert.ok(f.rows().length > 0);
  const host = registryShellFixture(t);
  host.capture();
  assert.equal(host.install(false).status, 0);
  const launcher = join(host.output, "launcher");
  const legacy = host.run(launcher, ["--boot"]);
  const oldEffects = host.receipts().filter(c => c.bin === "docker");
  writeFileSync(join(host.root, "calls.ndjson"), "");
  assert.equal(host.install().status, 0);
  const qualified = host.run(launcher, ["--boot"]);
  assert.equal(qualified.status, legacy.status, qualified.stderr);
  assert.equal(qualified.stdout, legacy.stdout);
  assert.deepEqual(host.receipts().filter(c => c.bin === "docker"), oldEffects);
  // Execute the generated convergence against a real older installer. Dependencies
  // remain the maintained public templates; the older executable's bytes are pinned.
  const oldDeploy = join(host.root, "old-deploy"); mkdirSync(oldDeploy);
  for (const name of readdirSync(join(REPO_ROOT, "deploy"))) symlinkSync(
    join(name === "install-host-units.sh" ? pinned : REPO_ROOT, "deploy", name), join(oldDeploy, name));
  rmSync(join(host.state, "daemon-install/deploy"));
  symlinkSync(oldDeploy, join(host.state, "daemon-install/deploy"));
  writeFileSync(join(host.output, "systemd/rmd-fleet.service"), "drifted\n");
  const offset = host.receipts().length;
  const mixed = host.run(launcher, [], { FIXTURE_RUNNING: "1" });
  assert.equal(mixed.status, 0, mixed.stdout + mixed.stderr);
  assert.match(mixed.stdout, /units DRIFTED/);
  const install = host.receipts().slice(offset).find(c => c.bin === "sudo" && c.args.includes("--install"));
  assert.ok(install, "generated launcher must execute the older child, never just probe it");
  assert.ok(!install.args.includes("--selected-registry-shadow") && !install.args.includes(host.session));
  assert.match(readFileSync(join(host.output, "systemd/rmd-fleet.service"), "utf8"), /\[Service\]/);
});

test("selected shell defaults and failures remain shadow only without live effects: input matrix and healthy stop", t => {
  const github = ghShim([{ when: "", exit: 97 }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const cases = ["absent", "empty", "missing", "malformed", "truncated", "symlink", "contract", "capability"] as const;
  for (const kind of cases) {
    const f = registryShellFixture(t);
    f.env.PATH = `${github.dir}:${f.env.PATH}`;
    let options = ["--registry", f.selected];
    if (kind === "absent") options = [];
    if (kind === "empty") options = ["--registry", ""];
    if (kind === "missing") rmSync(f.selected);
    if (kind === "malformed") writeFileSync(f.selected, "instances:\n  core:\n    mode: invalid\n");
    if (kind === "truncated") writeFileSync(f.selected, "instances:\n  core:\n    github_repo:");
    if (kind === "symlink") { rmSync(f.selected); symlinkSync(f.legacy, f.selected); }
    if (kind === "contract") options.push("--contract-version", "2");
    if (kind === "capability") options.push("--require-capability", "future-unsupported");
    f.capture(options);
    const legacy = f.run(join(REPO_ROOT, "deploy/host-update.sh"), ["--print-daemon-run"]);
    assert.equal(legacy.status, 0, legacy.stderr);
    assert.equal(existsSync(f.session + ".observations"), false, "environment path and a session file alone do not opt in");
    const selected = f.run(join(REPO_ROOT, "deploy/host-update.sh"),
      ["--print-daemon-run", "--selected-registry-shadow", f.session]);
    assert.equal(selected.status, legacy.status, selected.stderr);
    assert.equal(selected.stdout, legacy.stdout, kind);
    assert.equal(selected.stderr, legacy.stderr, kind);
    assert.equal(f.rows().at(-1)?.selected_state, kind === "absent" ? "absent" : "unknown", kind);
    assert.equal(f.rows().at(-1)?.selected_outcome, "would-refuse", kind);
    assert.ok(!f.receipts().some(c => ["mount", "umount", "az"].includes(c.bin)));
    assert.deepEqual(github.calls(), [], "no GitHub operation may escape the input matrix");
  }
  const githubControl = spawnSync("sh", ["-c", "gh --version"], {
    env: { ...deadHostSwitchEnv(), PATH: `${github.dir}:${process.env.PATH ?? ""}` }, encoding: "utf8",
  });
  assert.equal(githubControl.status, 97, "the shared GitHub guard must intercept and refuse commands");
  assert.deepEqual(github.calls(), ["--version"], "the empty call census above has a recording control");
  const stopped = registryShellFixture(t); stopped.capture();
  assert.equal(stopped.install().status, 0);
  writeFileSync(join(stopped.state, "state/STOP"), "operator hold\n");
  const offset = stopped.receipts().length;
  const stop = stopped.run(join(stopped.output, "launcher"), ["--boot"]);
  assert.equal(stop.status, 0, stop.stderr);
  assert.match(stop.stdout, /state\/STOP present/);
  assert.ok(stopped.rows().some(r => r.action === "launcher"));
  const stopDocker = stopped.receipts().slice(offset).filter(c => c.bin === "docker");
  assert.ok(stopDocker.every(c => ["inspect", "ps", "info"].includes(c.args[0]!)
    || (["container", "image", "network"].includes(c.args[0]!) && c.args[1] === "inspect")),
    `STOP permits only legacy read probes, never child effects: ${JSON.stringify(stopDocker)}`);
  assert.equal(readFileSync(join(stopped.state, "state/STOP"), "utf8"), "operator hold\n");
});

test("bash 3.2 runs the old and maintained shell consumers and launchers with unchanged no-option effects", t => {
  const historical = bash32();
  if (!historical) { t.skip(BASH32_SKIP); return; }
  const f = refreshFixture(t);
  const pinned = join(REPO_ROOT, "test/fixtures/selected-registry-old");
  const before = f.run();
  assert.equal(before.status, 0, before.stderr);
  const withoutVersionReceipt = (calls: string[], script: string) => {
    const bytes = readFileSync(script);
    const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
    assert.ok(calls.at(-1)?.endsWith(`--refresh-script-blob ${blob}`), "each version reports its own actual script blob");
    if (script === join(REPO_ROOT, "deploy/field-trials-refresh.sh")) calls = withoutCashKeyEnv(calls);
    return withoutCodeCopy(calls).map(call => withoutOwnTmp(withoutRetiredPageBound(call.replace(`--refresh-script-blob ${blob}`, "--refresh-script-blob VERIFIED_VERSION"))));
  };
  for (const script of [join(pinned, "deploy/field-trials-refresh.sh"), join(REPO_ROOT, "deploy/field-trials-refresh.sh")]) {
    const result = f.run([], script, historical.shell, historical.env);
    assert.equal(result.status, before.status, result.stderr);
    assert.equal(withoutCodeLine(result.stdout), withoutCodeLine(before.stdout));
    assert.deepEqual(withoutVersionReceipt(result.calls, script),
      withoutVersionReceipt(before.calls, join(REPO_ROOT, "deploy/field-trials-refresh.sh")));
  }
  const qualified32 = f.run(["--selected-registry-shadow", f.session], undefined,
    historical.shell, historical.env);
  assert.equal(qualified32.status, before.status, qualified32.stderr);
  assert.equal(qualified32.stdout, before.stdout);
  assert.deepEqual(qualified32.calls, before.calls);
  const h32 = registryShellFixture(t); h32.capture();
  const maintainedPath = h32.env.PATH;
  const historicalBin = join(h32.root, "historical-bin"); mkdirSync(historicalBin);
  symlinkSync(historical.shell, join(historicalBin, "bash"));
  h32.env.PATH = `${historicalBin}:${h32.env.PATH}`;
  h32.env.LD_LIBRARY_PATH = historical.env.LD_LIBRARY_PATH;
  const oldDeploy32 = join(h32.root, "old-deploy"); mkdirSync(oldDeploy32);
  for (const name of readdirSync(join(REPO_ROOT, "deploy"))) symlinkSync(
    join(name === "install-host-units.sh" ? pinned : REPO_ROOT, "deploy", name), join(oldDeploy32, name));
  // W1-T11263 step 3: since #20624 (W1-T14611) a no-instance install names the ONE registry row matching its container
  // and state dir, which the pinned pre-#20624 installer cannot. The strict old-vs-new equality therefore runs against
  // a registry whose only row matches neither side (both render INSTANCE_ENV_ARGS=()); the matching row is proven below.
  const unmatched = join(h32.root, "unmatched-registry.yaml");
  writeFileSync(unmatched, readFileSync(h32.legacy, "utf8").replace(`state_dir: ${h32.state}\n`,
    `state_dir: ${join(h32.root, "no-matching-state")}\n`));
  assert.notEqual(readFileSync(unmatched, "utf8"), readFileSync(h32.legacy, "utf8"), "the unmatched registry moves the row's state_dir");
  const noRow = { RMD_INSTANCE_REGISTRY: unmatched };
  const launcherText = () => readFileSync(join(h32.output, "launcher"), "utf8");
  const namesInstance = (calls: ReturnType<typeof h32.receipts>) => JSON.stringify(calls).includes("RMD_INSTANCE_NAME");
  const oldInstall32 = h32.run(join(oldDeploy32, "install-host-units.sh"), ["--install"], noRow, historical.shell);
  assert.equal(oldInstall32.status, 0, oldInstall32.stdout + oldInstall32.stderr);
  const oldBoot32 = h32.run(join(h32.output, "launcher"), ["--boot"], noRow, historical.shell);
  assert.equal(oldBoot32.status, 0, oldBoot32.stdout + oldBoot32.stderr);
  const oldDocker32 = h32.receipts().filter(c => c.bin === "docker");
  writeFileSync(join(h32.root, "calls.ndjson"), "");
  const newInstall32 = h32.run(join(REPO_ROOT, "deploy/install-host-units.sh"), ["--install"], noRow, historical.shell);
  assert.equal(newInstall32.status, oldInstall32.status, newInstall32.stdout + newInstall32.stderr);
  assert.match(launcherText(), /^INSTANCE_ENV_ARGS=\(\)$/m, "the maintained installer finds no matching row to name");
  const newBoot32 = h32.run(join(h32.output, "launcher"), ["--boot"], noRow, historical.shell);
  assert.equal(newBoot32.status, oldBoot32.status, newBoot32.stdout + newBoot32.stderr);
  assert.equal(newBoot32.stdout, oldBoot32.stdout);
  const newDocker32 = h32.receipts().filter(c => c.bin === "docker");
  assert.ok(newDocker32.some(c => c.args[0] === "run") && !namesInstance(newDocker32), "no launch names an instance without a matching row");
  assert.deepEqual(newDocker32, oldDocker32,
    "Bash 3.2 old and new installers and rendered launchers keep no-option Docker effects");
  const qualifiedOffset = h32.receipts().length;
  const install32 = h32.run(join(REPO_ROOT, "deploy/install-host-units.sh"),
    ["--install", "--selected-registry-shadow", h32.session], noRow, historical.shell);
  assert.equal(install32.status, 0, install32.stderr);
  const boot32 = h32.run(join(h32.output, "launcher"), ["--boot"], noRow, historical.shell);
  assert.equal(boot32.status, oldBoot32.status, boot32.stdout + boot32.stderr);
  assert.equal(boot32.stdout, oldBoot32.stdout);
  assert.deepEqual(h32.receipts().slice(qualifiedOffset).filter(c => c.bin === "docker"), newDocker32,
    "Bash 3.2 qualification leaves generated launcher Docker arguments and effects unchanged");
  assert.ok(h32.receipts().some(c => c.bin === "docker" && c.args[0] === "run"));
  assert.ok(h32.rows().some(r => r.action === "launcher"));
  // The matching row (the fixture's own registry): bash 3.2 gives exactly the Docker effects, -e RMD_INSTANCE_NAME
  // included, that the maintained bash gives for the same install and boot. Nothing is stripped before comparing.
  const matchedRun = (shell: string, path: string) => {
    writeFileSync(join(h32.root, "calls.ndjson"), "");
    const install = h32.run(join(REPO_ROOT, "deploy/install-host-units.sh"), ["--install"], { PATH: path }, shell);
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.match(launcherText(), /^INSTANCE_ENV_ARGS=\(-e RMD_INSTANCE_NAME=core\)$/m, `${shell}: the matching row names its instance`);
    const boot = h32.run(join(h32.output, "launcher"), ["--boot"], { PATH: path }, shell);
    assert.equal(boot.status, 0, boot.stdout + boot.stderr);
    return { stdout: boot.stdout, docker: h32.receipts().filter(c => c.bin === "docker") };
  };
  const matched32 = matchedRun(historical.shell, h32.env.PATH!);
  const matchedMaintained = matchedRun("bash", maintainedPath!);
  assert.ok(matched32.docker.some(c => c.args[0] === "run" && c.args.some((arg, i) => arg === "-e" && c.args[i + 1] === "RMD_INSTANCE_NAME=core")),
    "the bash 3.2 launch passes -e RMD_INSTANCE_NAME=core");
  assert.equal(matched32.stdout, matchedMaintained.stdout);
  assert.deepEqual(matched32.docker, matchedMaintained.docker,
    "Bash 3.2 gives exactly the maintained bash's Docker effects, -e RMD_INSTANCE_NAME included, for a matching row");
  t.diagnostic(`old/new scripts and generated launchers executed with Bash ${historical.version}`);
});

test("selected shell qualification does not disclose private inputs: actual scratch plan sources survive changed defaults", async t => {
  await eachInterpreter(t, (st, interpreter) => {
    const f = registryShellFixture(st), scratch = f.env.RMD_SCRATCH_ROOT!;
    const mounts = join(f.root, "mounts");
    mkdirSync(scratch);
    writeFileSync(mounts, `/dev/fixture ${scratch} ext4 rw 0 0\n`);
    const dir = join(scratch, "rmd", "state-root", "worker-homes", "private-session");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const session = join(dir, "session.json");
    const pin = f.cli(["--shadow", "--capture", "--session", session, "--registry", f.selected], { RMD_INSTANCE_REGISTRY: undefined });
    const run = (register: boolean) => spawnSync(interpreter.shell, ["-uc", `
      . "$1/deploy/registry-shadow.sh"
      . "$1/deploy/scratch-mounts.sh"
      scratch_plan "$2" remudero-daemon || exit 91
      ${register ? 'registry_shadow_mount_args "${SCRATCH_ARGS[@]}"' : ':'}
      unset RMD_SCRATCH_ROOT
      registry_shadow_session="$3"; registry_shadow_pin="$4"
      registry_shadow_observe launcher core craigoley/remudero host
    `, "fixture", REPO_ROOT, f.state, session, pin], {
      env: { ...f.env, ...interpreter.env, RMD_SCRATCH: "on", RMD_SCRATCH_MOUNTS_FILE: mounts },
      encoding: "utf8", timeout: 30_000,
    });
    const refused = run(true);
    assert.equal(refused.status, 0, refused.stderr);
    assert.match(refused.stderr, /instance_registry\.shell_shadow_unrecorded/);
    assert.equal(existsSync(session + ".observations"), false, "the actual scratch source remains forbidden after defaults change");
    const removed = run(false);
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(JSON.parse(readFileSync(session + ".observations", "utf8")).selected_outcome, "would-observe",
      "deleting registration exposes the sink inside the real scratch bind");
    rmSync(session + ".observations");
    assert.equal(run(true).status, 0);
    assert.equal(existsSync(session + ".observations"), false, "exact restoration refuses it again");
  });
});

function qualifyPackageTransports(t: { after(fn: () => void): void }, shell: string,
  shellEnv: NodeJS.ProcessEnv, failure: string, existing?: ReturnType<typeof registryShellFixture>) {
  const pin = readFileSync(join(REPO_ROOT, ".nvmrc"), "utf8").trim().replace(/^v/, "");
  const f = existing ?? registryShellFixture(t);
  const source = join(f.root, "nodesource.sources"), node = join(f.root, "transports/node");
  assert.equal(f.env.RMD_NODESOURCE_PATH, source, "NodeSource must be bound before any installer runs");
  assert.equal(existsSync(source), true, "the bound NodeSource input is disposable fixture data");
  for (const bin of ["apt-get", "apt-cache"]) {
    assert.equal(existsSync(join(f.root, "transports", bin)), true, `${bin} must never fall through to the host`);
    const guard = f.run("-c", [`${bin} --fixture-guard`]);
    assert.equal(guard.status, 97, guard.stderr);
    assert.ok(f.receipts().some(c => c.bin === bin && c.args[0] === "--fixture-guard"));
  }
  // Only version discovery is simulated; all observer/CLI calls still execute real Node.
  writeFileSync(node, `#!/bin/sh
if [ "\${1:-}" = --version ]; then printf '%s\\n' v0.0.0; exit 0; fi
exec '${process.execPath.replaceAll("'", "'\\''")}' "$@"
`, { mode: 0o700 });
  Object.assign(f.env, shellEnv, { RMD_HOST_NODE_PATH: node,
    FIXTURE_APT_RECORD: "1", FIXTURE_APT_FAIL: failure, FIXTURE_NODE_PIN: pin });
  f.capture();
  const outcomes = [];
  for (const shadow of existing ? [true] : [false, true]) {
    writeFileSync(source, "URIs: https://deb.nodesource.com/node_0.x\n");
    const offset = f.receipts().length;
    const installed = f.run(join(REPO_ROOT, "deploy/install-host-units.sh"),
      ["--install", ...(shadow ? ["--selected-registry-shadow", f.session] : [])], {}, shell);
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    assert.equal(readFileSync(source, "utf8"), `URIs: https://deb.nodesource.com/node_${pin.split(".")[0]}.x\n`,
      "managed source rewrites stay inside the fixture");
    const apt = f.receipts().slice(offset).filter(c => ["apt-get", "apt-cache"].includes(c.bin))
      .map(({ bin, args }) => ({ bin, args }));
    const expected = [{ bin: "apt-get", args: ["update"] }];
    if (failure !== "update") expected.push({ bin: "apt-cache", args: ["madison", "nodejs"] });
    if (!["update", "madison"].includes(failure)) {
      expected.push({ bin: "apt-get", args: ["install", "-y", "--allow-downgrades", "--allow-change-held-packages", `nodejs=${pin}-1nodesource1`] });
    }
    assert.deepEqual(apt, expected, `${shell}: ${failure} has exact recording package receipts`);
    if (failure === "none") assert.match(installed.stdout, /install returned success but node is still 0\.0\.0/);
    else assert.match(installed.stdout, new RegExp(`apt-${failure === "madison" ? "cache madison" : `get ${failure}`} failed`));
    outcomes.push(installed.stdout.split("\n").filter(line => line.startsWith("host-node:")));
  }
  if (!existing) assert.deepEqual(outcomes[1], outcomes[0], "shadow qualification preserves the actual legacy apt outcome");
  assert.ok(f.rows().some(row => row.action === "install"), "the default observer really executed");
}

test("selected shell installer package failures use disposable recording transports", async t => {
  await eachInterpreter(t, (st, interpreter) => {
    for (const failure of ["none", "update", "madison", "install"]) {
      qualifyPackageTransports(st, interpreter.shell, interpreter.env, failure);
    }
  });
});

test("selected shell defaults and failures remain shadow only without live effects", async t => {
  // Never substituted (design constraint 5): this proof runs under the current bash; its 3.2 leg is the named
  // "bash 3.2" subtest of "selected shell installer package failures use disposable recording transports".
  const interpreter = CURRENT_BASH;
  const absent = fixture(t);
  const absentPin = await capture(absent.session);
  assert.equal(await observe(absent.session, absentPin, "install"), 0);
  assert.equal(absent.rows().at(-1)?.selected_state, "absent");
  const invalid = fixture(t);
  const invalidPin = await capture(invalid.session, "relative-invalid-path");
  assert.equal(await observe(invalid.session, invalidPin, "install"), 0);
  assert.equal(invalid.rows().at(-1)?.selected_state, "unknown");
  const sink = fixture(t);
  const sinkPin = await capture(sink.session, sink.registry);
  symlinkSync(join(sink.root, "elsewhere"), sink.session + ".observations");
  const errors: string[] = [], original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try { assert.equal(await observe(sink.session, sinkPin, "install"), 1); }
  finally { console.error = original; }
  assert.equal(errors.length, 1);
  assert.doesNotMatch(errors[0]!, /selected-private\.yaml|session\.json|relative-invalid-path/);
  for (const failure of ["sink", "session", "observer"] as const) {
    const f = registryShellFixture(t);
    if (failure !== "sink") {
      f.capture();
      assert.equal(f.install().status, 0);
    } else {
      qualifyPackageTransports(t, interpreter.shell, interpreter.env, "none", f);
      rmSync(join(f.root, "transports/node"));
    }
    if (failure === "sink") {
      rmSync(f.session + ".observations");
      symlinkSync(join(f.root, "never-written"), f.session + ".observations");
    } else if (failure === "session") writeFileSync(f.session, "{");
    else writeFileSync(join(f.root, "transports", "node"), "#!/bin/sh\nexit 93\n", { mode: 0o700 });
    const launch = f.run(join(f.output, "launcher"), ["--boot"]);
    assert.equal(launch.status, 0, launch.stdout + launch.stderr);
    assert.match(launch.stderr, /shell_shadow_unrecorded/);
    assert.ok(f.receipts().some(c => c.bin === "docker" && c.args[0] === "run"), `${failure}: legacy child still starts`);
    const beat = f.run(join(REPO_ROOT, "scripts/fleet-heartbeat.sh"), ["--selected-registry-shadow", f.session]);
    assert.equal(beat.status, 0, beat.stderr);
    assert.ok(f.receipts().some(c => c.bin === "git" && c.args.includes("push")), `${failure}: legacy beat still publishes`);
    assert.equal(existsSync(join(f.root, "never-written")), false);
  }
});

test("selected shell child default launches the maintained entry and captures the selected bytes", async t => {
  const f = fixture(t);
  assert.equal(await selectedRegistryShadowChild(REPO_ROOT,
    ["--shadow", "--capture", "--registry", f.registry, "--session", f.session]), 0);
  const session = JSON.parse(readFileSync(f.session, "utf8"));
  assert.equal(session.initial, "ready");
  assert.equal(session.input.cliPath, f.registry);
  assert.equal(session.input.expectedDigest, createHash("sha256").update(f.text).digest("hex"));
});

for (const failure of ["synchronous", "asynchronous"] as const) {
  test(`selected shell child reports ${failure} spawn failure without leaking the transport error`, async t => {
    const f = fixture(t);
    const errors: unknown[][] = [];
    const calls: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
    const spawn = t.mock.method(childProcess, "spawn", ((...args: unknown[]) => {
      calls.push(args);
      const error = new Error(`private-material-sentinel ${f.registry}`);
      if (failure === "synchronous") throw error;
      const child = new EventEmitter();
      process.nextTick(() => child.emit("error", error));
      return child;
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
    try {
      assert.equal(await selectedRegistryShadowChild(REPO_ROOT,
        ["--shadow", "--capture", "--session", f.session]), 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.[0], process.execPath);
      assert.deepEqual((calls[0]?.[1] as string[]).slice(-4), ["--shadow", "--capture", "--session", f.session]);
      assert.deepEqual(calls[0]?.[2], { stdio: "inherit" });
      assert.deepEqual(errors, [["instance_registry.shell_shadow_unrecorded", "child_launch_failed"]]);
      assert.equal(existsSync(f.session), false);
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test("selected shell unsafe session closes its opened handle before reporting observer failure", async t => {
  const f = fixture(t);
  const pin = await capture(f.session, f.registry);
  rmSync(f.session);
  mkdirSync(f.session);
  const realOpen = fsPromises.open;
  let opened: Awaited<ReturnType<typeof realOpen>> | undefined;
  const open = t.mock.method(fsPromises, "open", async (...args: Parameters<typeof realOpen>) => {
    const handle = await realOpen(...args);
    opened = handle;
    return handle;
  });
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
  syncBuiltinESMExports();
  try {
    assert.equal(await observe(f.session, pin, "heartbeat"), 1);
    assert.ok(opened, "the unsafe file must have been opened before its metadata was rejected");
    await assert.rejects(opened.stat(), { code: "EBADF" }, "the rejected session handle must be closed");
    assert.deepEqual(errors, [["instance_registry.shell_shadow_unrecorded", "observer_or_sink_failed"]]);
    assert.equal(existsSync(f.session + ".observations"), false);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
    await opened?.close();
  }
});

/**
 * W1-T19909: bash 3.2 ends a command substitution at the first unpaired `)`, so a bare `case` pattern inside a
 * multi-line `$( ... )` breaks there when the line RUNS; `bash -n` accepts it. Returns each such pattern, by line number.
 */
function bareCasePatternsInSubstitutions(source: string): string[] {
  const found: string[] = [];
  let close: string | undefined, patternNext = false;
  source.split("\n").forEach((line, i) => {
    if (close === undefined) {
      if (/"?\$\($/.test(line)) { close = /^\s*/.exec(line)![0]; patternNext = false; }
      return;
    }
    if (line.startsWith(`${close})`)) { close = undefined; return; }
    if (/^\s*(#|$)/.test(line)) return;
    const head = /^\s*case .* in(?:\s+(.*))?$/.exec(line);
    const pattern = head ? head[1] : patternNext ? line.trim() : undefined;
    if (pattern && !pattern.startsWith("(") && !pattern.startsWith("esac")) found.push(`${i + 1}: ${line.trim()}`);
    patternNext = head ? !head[1] : /;;\s*$/.test(line);
  });
  return found;
}
test("W1-T19909: no case pattern inside a command substitution of the safety hook is one bash 3.2 cannot read", () => {
  const hook = readFileSync(join(REPO_ROOT, "hooks", "deny-floor.sh"), "utf8");
  assert.ok(/"\$\($/m.test(hook), "the hook still has a multi-line command substitution for this check to read");
  assert.deepEqual(bareCasePatternsInSubstitutions(hook), []);
  const bare = ['x="$(', '  case "$a" in */b*) echo 1 ;; esac', '  case "$a" in', "    c|d)", "      echo 2 ;;", "    e) echo 3 ;;", "  esac", ')"', 'case "$a" in f) ;; esac'];
  assert.deepEqual(bareCasePatternsInSubstitutions(bare.join("\n")).map((row) => row.split(":")[0]), ["2", "4", "6"]);
  assert.deepEqual(bareCasePatternsInSubstitutions(bare.join("\n").replace("*/b*)", "(*/b*)").replace("c|d)", "(c|d)").replace("e)", "(e)")), []);
});

test("W1-T19909: the safety hook writes no regex with a parenthesis inline, which bash 3.2.0 cannot read", () => {
  const inline = (source: string) => source.split("\n").filter((line) => /=~\s+(?!["']?\$)[^\]]*\(/.test(line) && !/^\s*#/.test(line));
  assert.deepEqual(inline(readFileSync(join(REPO_ROOT, "hooks", "deny-floor.sh"), "utf8")), []);
  assert.deepEqual(inline('[[ "$a" =~ (^|b)c ]]\n[[ "$a" =~ $re ]] && f=$(x)'), ['[[ "$a" =~ (^|b)c ]]']);
});

test("W1-T19909: the safety hook allows and refuses the same commands under a real bash 3.2", async (t) => {
  const old = bash32();
  const cases: [string, 0 | 2, string][] = [
    ["git status", 0, ""],
    ["echo 'gh auth login'", 0, ""],
    ["git stash", 2, "git stash"],
    ["gh auth login", 2, "gh auth mutation"],
    ["gh api -X POST repos/a/b/statuses/abc -f state=success", 2, "commit-status endpoint"],
  ];
  const fire = (shell: string, command: string) => {
    const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hook-bash32-`));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const r = spawnSync(shell, [join(REPO_ROOT, "hooks", "deny-floor.sh")], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }), encoding: "utf8",
      env: { ...deadHostSwitchEnv(), PATH: process.env.PATH, HOME: home, RMD_GH_CACHE_HOME: home, XDG_CACHE_HOME: home },
    });
    return { status: r.status, stderr: r.stderr };
  };
  for (const [name, shell] of [["the current bash", "bash"], ["bash 3.2", old?.shell]] as const) {
    await t.test(name, { skip: shell === undefined ? BASH32_SKIP : false }, () => {
      for (const [command, status, says] of cases) {
        const got = fire(shell!, command);
        assert.equal(got.status, status, `${command}: ${got.stderr}`);
        if (says === "") assert.equal(got.stderr, "", command);
        else assert.ok(got.stderr.startsWith("deny-floor: blocked") && got.stderr.includes(says), got.stderr);
      }
    });
  }
});
