import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const policyPath = join(REPO_ROOT, "deploy/resource-policy.sh");
const installerPath = join(REPO_ROOT, "deploy/install-host-units.sh");
const defaultWeight = 100;
const baselineUserWeight = 30;
const memoryHigh = "--annotation=org.systemd.property.MemoryHigh=uint64 ";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-session-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const units = join(root, "systemd");
  const calls = join(root, "systemctl-calls");
  const systemctl = join(root, "systemctl");
  const cgroups = join(root, "cgroup");
  const systemWeight = join(cgroups, "system.slice/cpu.weight");
  mkdirSync(join(cgroups, "system.slice"), { recursive: true });
  writeFileSync(systemWeight, "100\n");
  writeFileSync(join(root, "meminfo"), "MemTotal: 32856064 kB\n");
  writeFileSync(systemctl, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$RMD_TEST_CALLS"
case "$1" in
  list-units)
    [ "$RMD_TEST_SCOPE_FAILURE" != list ] || exit 1
    printf '%s\\n' 'session-11.scope loaded active running Session 11' 'session-c12.scope loaded active running Session c12' ;;
  show)
    case "$2:$4" in
      user.slice:CPUWeight) printf '%s\\n' "$RMD_TEST_LIVE_USER_WEIGHT" ;;
      user-1000.slice:MemoryHigh) printf '%s\\n' infinity ;;
    esac ;;
  set-property) [ "$3" != "$RMD_TEST_SCOPE_FAILURE" ] ;;
esac
`, { mode: 0o755 });
  const env = {
    ...process.env,
    BASH_ENV: "",
    RMD_UNIT_DIR: units,
    RMD_BIN_DIR: join(root, "bin"),
    RMD_LAUNCHER_PATH: join(root, "rmd-relaunch.sh"),
    RMD_REVIVAL_LOG: join(root, "revivals.log"),
    RMD_STATE_DIR: join(root, "state"),
    RMD_SERVICE_UID: "1000",
    RMD_SERVICE_USER: "rmd-fixture",
    RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_CLEANUP_PATH: "",
    RMD_FLEET_CRON: "0",
    RMD_LEGACY_USER_UNIT_DIR: "",
    RMD_NODESOURCE_PATH: join(root, "absent-nodesource"),
    RMD_MEMINFO_PATH: join(root, "meminfo"),
    RMD_CGROUP_ROOT: cgroups,
    RMD_SYSTEMCTL_CMD: systemctl,
    RMD_TEST_CALLS: calls,
    RMD_TEST_LIVE_USER_WEIGHT: String(defaultWeight),
    RMD_TEST_SCOPE_FAILURE: "",
    RMD_BUILD_CPU_SHARES: "",
    RMD_SERVE_CPU_SHARES: "",
    RMD_SESSION_CPU_WEIGHT: "",
    RMD_SERVE_MEMORY_LIMIT_MIB: "",
    RMD_SITE_MEMORY_LIMIT_MIB: "",
    RMD_MEMORY_HIGH_TUNED_DIR: join(root, "untuned"),
    RMD_MEMORY_WEIGHTS: "remudero-daemon=16 remudero-serve=10 remudero-console-daemon=3 remudero-site-daemon=2",
  };
  const bash = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync("bash", args, { cwd: REPO_ROOT, env: { ...env, ...extra }, encoding: "utf8" });
  const policy = (body: string, extra?: Record<string, string>) => {
    const result = bash(["-eu", "-c", `. "$1"; ${body}`, "policy", policyPath], extra);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const run = (mode: "--install" | "--check", extra?: Record<string, string>) => {
    writeFileSync(calls, "");
    const result = bash([installerPath, mode], extra);
    return { ...result, calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) };
  };
  return {
    policy, run, units, systemWeight,
    scope: join(units, "session-.scope.d/50-rmd-cap.conf"),
    parent: join(units, "user.slice.d/50-rmd-cap.conf"),
    uid: join(units, "user-1000.slice.d/50-rmd-cap.conf"),
  };
}

const directives = (text: string) => text.split("\n").filter(line => line && !line.startsWith("#"));

function cpuWeight(text: string): number {
  const match = /^CPUWeight=(\d+)$/m.exec(text);
  assert.ok(match, text);
  return Number(match[1]);
}

test("W1-T13977 criterion 1: install converges the prefix drop-in and applies it to live session scopes", (t) => {
  const fx = fixture(t);
  const missing = fx.run("--check");
  assert.equal(missing.status, 1);
  assert.ok(missing.stdout.includes(`MISSING ${fx.scope}`));
  assert.equal(existsSync(fx.scope), false);
  assert.deepEqual(missing.calls, []);

  const rendered = fx.policy("resource_policy_session_scope_dropin");
  assert.deepEqual(directives(rendered), ["[Scope]", "CPUWeight=12"]);
  assert.equal(cpuWeight(fx.policy("resource_policy_session_scope_dropin", { RMD_BUILD_CPU_SHARES: "1024" })), 25);
  assert.equal(cpuWeight(fx.policy("resource_policy_session_scope_dropin", { RMD_SERVE_CPU_SHARES: "8192" })), 6);
  assert.equal(cpuWeight(fx.policy("resource_policy_session_scope_dropin", { RMD_BUILD_CPU_SHARES: "2" })), 1);

  const first = fx.run("--install");
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(fx.scope, "utf8"), rendered);
  assert.equal(statSync(fx.scope).mode & 0o777, 0o644);
  const list = first.calls.findIndex(call => call.startsWith("list-units "));
  assert.ok(first.calls.includes("daemon-reload") && list > first.calls.indexOf("daemon-reload"));
  assert.match(first.calls[list]!, /--type=scope .*--state=active .*session-\*\.scope$/);
  const expectedCalls = [
    "set-property --runtime session-11.scope CPUWeight=12",
    "set-property --runtime session-c12.scope CPUWeight=12",
  ];
  assert.deepEqual(first.calls.slice(list + 1).filter(call => call.startsWith("set-property --runtime session-")), expectedCalls);
  assert.ok(first.calls.includes("set-property --runtime user.slice CPUWeight=15"));

  const before = statSync(fx.scope).mtimeMs;
  const repeat = fx.run("--install", { RMD_TEST_LIVE_USER_WEIGHT: "15" });
  assert.equal(repeat.status, 0, repeat.stderr);
  assert.equal(statSync(fx.scope).mtimeMs, before);
  assert.ok(!repeat.calls.includes("daemon-reload"));
  assert.ok(!repeat.calls.some(call => call.startsWith("set-property --runtime user.slice")));
  assert.deepEqual(repeat.calls.filter(call => call.startsWith("set-property --runtime session-")), expectedCalls);
  assert.equal(fx.run("--check").status, 0);

  const stale = "[Scope]\nCPUWeight=100\n";
  writeFileSync(fx.scope, stale);
  const drift = fx.run("--check");
  assert.equal(drift.status, 1);
  assert.ok(drift.stdout.includes(`DRIFTED ${fx.scope}`));
  assert.deepEqual(drift.calls, []);
  assert.equal(readFileSync(fx.scope, "utf8"), stale);
  const repair = fx.run("--install", { RMD_BUILD_CPU_SHARES: "1024" });
  assert.equal(repair.status, 0, repair.stderr);
  assert.deepEqual(directives(readFileSync(fx.scope, "utf8")), ["[Scope]", "CPUWeight=25"]);
  assert.ok(repair.calls.includes("set-property --runtime session-11.scope CPUWeight=25"));
  assert.ok(repair.calls.includes("set-property --runtime user.slice CPUWeight=17"));
});

test("W1-T13977 criterion 2: the smallest whole parent weight preserves the user manager's contended share", (t) => {
  const fx = fixture(t);
  for (const [configured, peer, expected] of [
    [baselineUserWeight, defaultWeight, 15],
    [20, defaultWeight, 11],
    [100, defaultWeight, 39],
    [baselineUserWeight, 20, 8],
  ] as const) {
    writeFileSync(fx.systemWeight, `${peer}\n`);
    const installed = fx.run("--install", { RMD_SESSION_CPU_WEIGHT: String(configured) });
    assert.equal(installed.status, 0, installed.stderr);
    const weight = cpuWeight(readFileSync(fx.parent, "utf8"));
    const scope = cpuWeight(readFileSync(fx.scope, "utf8"));
    const baseline = Math.min(configured, peer - 1);
    const userShare = (parent: number, child: number, count: number) =>
      parent / (parent + peer) * defaultWeight / (defaultWeight + count * child);
    const sessionsShare = (parent: number, child: number, count: number) =>
      parent / (parent + peer) * (count * child) / (defaultWeight + count * child);

    const scenario = `configured weight ${configured}, system.slice weight ${peer}`;
    assert.ok(
      userShare(weight - 1, scope, 1) < userShare(baseline, defaultWeight, 1),
      `one less is too low (${scenario})`,
    );
    // One session binds. As count grows, the new-to-old ratio for the manager increases.
    for (let count = 1; count <= 100; count++) {
      assert.ok(
        userShare(weight, scope, count) >= userShare(baseline, defaultWeight, count),
        `manager share with ${count} busy session(s) (${scenario})`,
      );
      assert.ok(
        sessionsShare(weight, scope, count) < sessionsShare(baseline, defaultWeight, count),
        `combined share of ${count} busy session(s) (${scenario})`,
      );
    }
    assert.equal(weight, expected, scenario);
    assert.ok(installed.calls.includes(`set-property --runtime user.slice CPUWeight=${expected}`));
  }
});

test("W1-T13977 criterion 3: keep UID slice directives and fleet CPU and memory limits", (t) => {
  const fx = fixture(t);
  const installed = fx.run("--install");
  assert.equal(installed.status, 0, installed.stderr);
  const artifacts = readdirSync(fx.units);
  assert.deepEqual(artifacts.filter(name => name.endsWith(".d")).sort(), [
    "session-.scope.d", "user-1000.slice.d", "user.slice.d",
  ]);
  assert.ok(!artifacts.some(name => name === "system.slice" || name.startsWith("user@")));
  assert.deepEqual(directives(readFileSync(fx.uid, "utf8")), ["[Slice]", "CPUWeight=30", "MemoryHigh=13056M"]);
  assert.ok(installed.calls.includes("set-property --runtime user-1000.slice MemoryHigh=13056M CPUWeight=30"));
  assert.ok(!installed.calls.some(call => /^set-property --runtime (system\.slice|user@)/.test(call)));
  assert.equal(readFileSync(fx.systemWeight, "utf8"), "100\n");

  const limitArgs = (output: string) => output.trim().split("\n")
    .filter(arg => /^(--cpu-shares=|--memory=|--memory-swap=)/.test(arg) || arg.startsWith(memoryHigh));
  // Capture the arguments the launchers use for memory.max, memory.high and CPU shares.
  for (const [name, shares, max, swap, high] of [
    ["remudero-daemon", 2800, 20054, 28246, 16256073728],
    ["remudero-console-daemon", 232, 13910, 18006, 3047161856],
    ["remudero-site-daemon", 232, 14166, 18262, 2415919104],
  ] as const) {
    const args = fx.policy(`resource_policy_build_args ${name}; printf '%s\\n' "\${RESOURCE_POLICY_BUILD_ARGS[@]}"`);
    assert.deepEqual(limitArgs(args), [`--cpu-shares=${shares}`, `--memory=${max}m`, `--memory-swap=${swap}m`, memoryHigh + high]);
  }
  const serve = fx.policy('resource_policy_serve_args; printf "%s\\n" "${RESOURCE_POLICY_SERVE_ARGS[@]}"');
  assert.deepEqual(limitArgs(serve), ["--cpu-shares=4096", "--memory=17494m", "--memory-swap=19542m", memoryHigh + 10159652864]);
});

test("incompatible weights fail before the installer writes or calls systemd", (t) => {
  const fx = fixture(t);
  for (const [overrides, diagnostic] of [
    [{ RMD_SERVE_CPU_SHARES: "512" }, /RMD_BUILD_CPU_SHARES < RMD_SERVE_CPU_SHARES/],
    [{ RMD_SESSION_CPU_WEIGHT: "0" }, /RMD_SESSION_CPU_WEIGHT must be a positive integer/],
  ] as const) {
    const result = fx.run("--install", overrides);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stderr, diagnostic);
    assert.equal(existsSync(fx.units), false);
    assert.deepEqual(result.calls, []);
  }
});

test("session scope runtime failures are reported without dropping the persistent policy", (t) => {
  const fx = fixture(t);
  const ended = fx.run("--install", { RMD_TEST_SCOPE_FAILURE: "session-11.scope" });
  assert.equal(ended.status, 0, ended.stderr);
  assert.match(ended.stderr, /WARNING .*session-11\.scope/);
  assert.ok(ended.calls.includes("set-property --runtime session-c12.scope CPUWeight=12"));
  const unreadable = fx.run("--install", { RMD_TEST_SCOPE_FAILURE: "list" });
  assert.equal(unreadable.status, 0, unreadable.stderr);
  assert.match(unreadable.stderr, /WARNING .*list.*session scopes/);
  assert.equal(cpuWeight(readFileSync(fx.scope, "utf8")), 12);
});
