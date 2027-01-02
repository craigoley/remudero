import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseInstanceRegistry } from "#src/lib/instance-registry.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const deadId = "a".repeat(64);
const liveId = "b".repeat(64);

function fixture(t: TestContext, instance = "") {
  const { dir } = ownedFixtureDir(t, "fleet-exit-watch");
  const state = join(dir, "fleet");
  const bin = join(dir, "stubs");
  const units = join(dir, "units");
  const launcher = join(dir, "relaunch");
  const calls = join(dir, "docker-calls");
  const runs = join(dir, "runs");
  const revivals = join(dir, "revivals");
  const events = join(dir, "events");
  const observed = join(dir, "observed");
  const container = instance ? `remudero-${instance}-daemon` : "remudero-daemon";
  for (const path of [bin, join(state, "state"), join(state, "daemon-install/deploy")]) mkdirSync(path, { recursive: true });
  writeLedger([{ step: "daemon.idle" }], { dir: join(state, "state") });
  const script = (path: string, body: string) => writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  script(join(bin, "git"), "exit 1");
  script(join(bin, "findmnt"), 'exit "${TEST_UNMOUNTED:-0}"');
  script(join(bin, "systemctl"), `printf '%s\\n' "$*" >> "$TEST_SYSTEMCTL"
case "$1" in is-enabled|is-active) exit 1 ;; esac`);
  script(join(bin, "docker"), `printf '%s\\n' "$*" >> "$TEST_DOCKER_CALLS"
. "$TEST_OBSERVED"
case "$1" in
  events)
    for field in $(grep -oE '[{][{][.][A-Za-z.]+' <<< "$*" | tr -d '{'); do
      case "$field" in
        .Type|.Action|.Scope|.Time|.TimeNano|.Actor.ID|.Actor.Attributes.*) ;;
        *) echo "Error parsing format: template: :1:2: executing \\"\\" at <$field>: can't evaluate field \${field#.} in type *events.Message" >&2
          exit 1 ;;
      esac
    done
    cat "$TEST_EVENTS"
    if [ "\${TEST_KEEP_STREAM:-0}" = 1 ]; then
      for attempt in {1..200}; do
        [ ! -s "$TEST_RUNS" ] || break
        sleep 0.02
      done
      [ -s "$TEST_RUNS" ] || exit 19
    fi
    exit "\${TEST_STREAM_EXIT:-0}" ;;
  ps)
    case "$*" in
      *status=exited*)
        if [ "$status" = exited ] && [[ "$*" = *"id=$id"* ]]; then echo "$id"; fi ;;
      *) if [ "$status" = running ] || [ "$status" = restarting ]; then echo "$id"; fi ;;
    esac ;;
  inspect)
    case "$*" in
      *'{{.State.ExitCode}} {{.RestartCount}}'*)
        [ "\${TEST_INSPECT_FAIL:-0}" = 0 ] || exit 1
        printf '%s %s\\n' "$exit_code" "$restarts" ;;
      *'{{.State.ExitCode}}'*) echo "$exit_code" ;;
      *'{{.RestartCount}}'*) echo "$restarts" ;;
      *'{{.State.Status}}'*) echo "$status" ;;
    esac ;;
  logs) echo 'last crash output' ;;
  run)
    sleep 0.1
    printf '%s\\n' "$*" >> "$TEST_RUNS"
    printf 'status=running\\nexit_code=0\\nrestarts=0\\nid=${liveId}\\n' > "$TEST_OBSERVED"
    echo '${liveId}' ;;
esac`);
  writeFileSync(join(state, "daemon-install/deploy/scratch-mounts.sh"),
    "SCRATCH_NOTE=fixture\nscratch_live_checkout() { return 1; }\nscratch_plan() { return 1; }\n");
  writeFileSync(join(dir, "meminfo"), "MemTotal: 32768000 kB\n");
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir,
    RMD_STATE_DIR: state, RMD_UNIT_DIR: units, RMD_BIN_DIR: join(dir, "installed-bin"),
    RMD_LAUNCHER_PATH: launcher, RMD_REVIVAL_LOG: revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_CLAUDE_DIR: join(dir, "claude"), RMD_CODEX_DIR: join(dir, "codex"),
    RMD_INSTANCE_REGISTRY: "",
    RMD_CONTAINER_CONFIG_DIR: join(dir, "config"), RMD_CASH_SECRET_DIR: join(dir, "no-secrets"),
    RMD_SYSTEMCTL_CMD: join(bin, "systemctl"), RMD_SERVICE_UID: "1000",
    RMD_CLEANUP_PATH: "", RMD_FLEET_CRON: "0", RMD_LEGACY_USER_UNIT_DIR: "",
    RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_HOST_RESERVE_MIB: "2048",
    TEST_SYSTEMCTL: join(dir, "systemctl-calls"), TEST_DOCKER_CALLS: calls,
    TEST_OBSERVED: observed, TEST_EVENTS: events, TEST_RUNS: runs,
  };
  if (instance) {
    env.RMD_INSTANCE_REGISTRY = join(dir, "instances.yaml");
    const fields = {
      repo: "remudero", github_repo: "fixture/remudero", state_dir: state, container_name: container, service_user: "fixture",
      image: "fixture.invalid/remudero:latest", max_old_space_mb: "8192",
      service_name: `rmd-fleet-${instance}.service`, watchdog_service_name: `rmd-fleet-${instance}-watchdog.service`,
      watchdog_timer_name: `rmd-fleet-${instance}-watchdog.timer`, launcher_path: launcher, revival_log: revivals,
      gh_app_id: "1", gh_app_installation_id: "2", gh_app_private_key_path: join(dir, "no-key"),
      claude_dir: env.RMD_CLAUDE_DIR, codex_dir: env.RMD_CODEX_DIR, container_config_dir: env.RMD_CONTAINER_CONFIG_DIR,
    };
    writeFileSync(env.RMD_INSTANCE_REGISTRY, `instances:\n  ${instance}:\n` +
      Object.entries(fields).map(([key, value]) => `    ${key}: ${value}\n`).join(""));
    assert.deepEqual(parseInstanceRegistry(readFileSync(env.RMD_INSTANCE_REGISTRY, "utf8")).instances.map(row => row.name), [instance]);
  }
  const install = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), "--install",
    ...(instance ? ["--instance", instance] : [])], {
    cwd: REPO_ROOT, env, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const observe = (status = "exited", exitCode = 137, restarts = 5, id = deadId) => {
    writeFileSync(observed, `status=${status}\nexit_code=${exitCode}\nrestarts=${restarts}\nid=${id}\n`);
    writeFileSync(events, `${deadId} ${container}\n`);
  };
  observe();
  const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean) : [];
  const watch = (extra: Record<string, string> = {}) => spawnSync(launcher, ["--watch-exits"], {
    env: { ...env, ...extra }, encoding: "utf8", timeout: 15_000,
  });
  const unit = (name: string) => readFileSync(join(units, name), "utf8");
  return { dir, state, env, launcher, calls, runs, revivals, events, observe, lines, watch, unit };
}

test("test/deploy/an-exhausted-container-is-revived-on-its-exit.test.ts: W1-T11138 criterion 1: the installed exit service revives before the events stream ends", (t) => {
  const fx = fixture(t);
  const service = fx.unit("rmd-fleet-exit-watch.service");
  assert.ok(service.includes(`ExecStart=${fx.launcher} --watch-exits`));
  assert.match(service, /^Restart=always$/m);
  assert.match(service, /^RestartSec=5s$/m);
  assert.match(service, /^After=docker.service$/m);
  assert.match(service, /^WantedBy=multi-user.target$/m);
  const systemctl = fx.lines(join(fx.dir, "systemctl-calls"));
  assert.ok(systemctl.includes("enable --no-reload --now rmd-fleet-exit-watch.service"));
  assert.ok(systemctl.indexOf("daemon-reload") < systemctl.indexOf("enable --no-reload --now rmd-fleet-exit-watch.service"));
  assert.match(fx.unit("rmd-fleet-watchdog.timer"), /^OnUnitActiveSec=5min$/m);
  assert.ok(systemctl.includes("enable --no-reload --now rmd-fleet-watchdog.timer"));
  writeFileSync(fx.events, `${deadId} remudero-daemon\n${deadId} remudero-daemon\n`);
  const result = fx.watch({ TEST_KEEP_STREAM: "1" });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fx.lines(fx.runs).length, 1, "duplicate die events cannot revive the replacement");
  assert.match(fx.lines(fx.runs)[0], /--restart=on-failure:5/);
  assert.equal(fx.lines(fx.revivals).length, 1);
  assert.match(fx.lines(fx.revivals)[0], /revive boot=0 prev_status=exited prev_exit=137 prev_restarts=5 log=\//);
  assert.ok(fx.lines(fx.calls).includes("events --filter type=container --filter event=die --filter container=remudero-daemon --format {{.Actor.ID}} {{.Actor.Attributes.name}}"));
  assert.ok(fx.lines(fx.calls).includes(`inspect ${deadId} --format {{.State.ExitCode}} {{.RestartCount}}`));
});

test("W1-T20757 criterion 1: the watcher revives from an event that has only Docker 29's fields", (t) => {
  const fx = fixture(t);
  const refused = spawnSync("docker", ["events", "--format", "{{.ID}}"], { env: fx.env, encoding: "utf8" });
  assert.equal(refused.status, 1, "Docker 29 events have no top-level ID");
  assert.match(refused.stderr, /can't evaluate field ID in type \*events\.Message/);
  const result = fx.watch();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stderr, /can't evaluate field/);
  assert.equal(fx.lines(fx.runs).length, 1, "the exhausted container is revived from its exit event");
  assert.ok(fx.lines(fx.calls).includes(`inspect ${deadId} --format {{.State.ExitCode}} {{.RestartCount}}`));
});

test("W1-T11138 criterion 2: clean exits, STOP, Docker retries and stale events never revive", async (t) => {
  for (const scenario of ["clean", "STOP", "retrying", "last retry pending", "live", "stale", "unmounted", "inspect failed", "another container"]) {
    await t.test(scenario, (t) => {
      const fx = fixture(t);
      if (scenario === "clean") fx.observe("exited", 0);
      if (scenario === "STOP") writeFileSync(join(fx.state, "state/STOP"), "operator stop\n");
      if (scenario === "retrying") fx.observe("exited", 137, 4);
      if (scenario === "last retry pending") fx.observe("restarting");
      if (scenario === "live") fx.observe("running");
      if (scenario === "stale") fx.observe("exited", 137, 5, liveId);
      if (scenario === "another container") writeFileSync(fx.events, `${deadId} remudero-daemon-worker\n`);
      const result = fx.watch({ TEST_UNMOUNTED: scenario === "unmounted" ? "1" : "0",
        TEST_INSPECT_FAIL: scenario === "inspect failed" ? "1" : "0" });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.deepEqual(fx.lines(fx.runs), []);
      assert.deepEqual(fx.lines(fx.revivals), []);
      assert.ok(!fx.lines(fx.calls).some(line => line.startsWith("rm ")));
      assert.ok(fx.lines(fx.calls).filter(line => line.startsWith("inspect ")).every(
        line => line === `inspect ${deadId} --format {{.State.ExitCode}} {{.RestartCount}}`));
    });
  }
});

test("W1-T11138 criterion 2: the exit trigger and watchdog share the launcher lock", async (t) => {
  const fx = fixture(t);
  assert.ok(fx.unit("rmd-fleet-watchdog.service").includes(`ExecStart=${fx.launcher}\n`));
  const run = (args: string[]) => new Promise<void>((resolve, reject) => {
    const child = spawn(fx.launcher, args, { env: fx.env, stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(); else reject(new Error(`launcher exited ${code}: ${output}`));
    });
  });
  const outcomes = await Promise.allSettled([run(["--exit-event", deadId]), run([])]);
  for (const outcome of outcomes) assert.equal(outcome.status, "fulfilled", outcome.status === "rejected" ? String(outcome.reason) : "");
  assert.equal(fx.lines(fx.runs).length, 1);
  assert.equal(fx.lines(fx.revivals).filter(line => line.includes(" revive ")).length, 1);
});

test("the exit stream propagates a disconnect so systemd reconnects", (t) => {
  const fx = fixture(t);
  fx.observe("exited", 0);
  assert.equal(fx.watch({ TEST_STREAM_EXIT: "17" }).status, 17);
  assert.deepEqual(fx.lines(fx.runs), []);
});

test("a registry instance installs its own watcher and watches its own container", (t) => {
  const fx = fixture(t, "site");
  assert.ok(fx.unit("rmd-fleet-site-exit-watch.service").includes(`ExecStart=${fx.launcher} --watch-exits`));
  assert.ok(fx.lines(join(fx.dir, "systemctl-calls")).includes("enable --no-reload --now rmd-fleet-site-exit-watch.service"));
  const result = fx.watch();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(fx.lines(fx.runs).length, 1);
  assert.match(fx.lines(fx.runs)[0], /--name remudero-site-daemon /);
  assert.ok(fx.lines(fx.calls).some(line => line.startsWith("events ") && line.includes("--filter container=remudero-site-daemon")));
});
