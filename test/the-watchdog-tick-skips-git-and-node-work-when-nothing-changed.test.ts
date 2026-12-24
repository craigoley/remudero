import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function host(t: TestContext, instance = "core", legacy = false) {
  const root = mkdtempSync(join(tmpdir(), "rmd-watchdog-unchanged-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, instance);
  const bin = join(root, "stubs");
  const calls = join(root, "calls");
  const launcher = join(root, "relaunch.sh");
  const snapshot = join(state, "state", "watchdog-tick-snapshot");
  const ledger = join(state, "state", "ledger.ndjson");
  const registry = join(root, "instances.yaml");
  writeFileSync(registry, "instances:\n" + ["core", "console", "site"].map(name => [
    `  ${name}:`, "    repo: remudero", `    state_dir: ${state}`,
    `    container_name: daemon-${name}`, "    service_user: fixture",
    "    image: example.invalid/remudero:fixture", "    max_old_space_mb: 8192",
    `    service_name: rmd-${name}-fleet.service`, `    watchdog_service_name: rmd-${name}-watchdog.service`,
    `    watchdog_timer_name: rmd-${name}-watchdog.timer`, `    launcher_path: ${launcher}`,
    `    revival_log: ${root}/revivals`, "    gh_app_id: 1234", "    gh_app_installation_id: 5678",
    "    gh_app_private_key_path: /home/node/.claude/fixture.pem", `    claude_dir: ${root}/claude`,
    `    codex_dir: ${root}/codex`, `    container_config_dir: ${root}/config`,
  ].join("\n")).join("\n") + "\n");
  for (const dir of [bin, join(state, "state"), join(state, "daemon-install", ".git"),
    join(state, "daemon-install", "deploy"), join(state, "remudero", ".git"),
    join(state, "remudero", "bin"), join(state, "remudero", "src")]) mkdirSync(dir, { recursive: true });
  const put = (name: string, value: string) => writeFileSync(join(root, name), value + "\n");
  const executable = (path: string, body: string) => {
    writeFileSync(path, "#!/usr/bin/env bash\nset -eu\n" + body + "\n");
    chmodSync(path, 0o755);
  };
  put("remote", "a".repeat(40));
  put("head", "a".repeat(40));
  put("container", "container-one running 0 started-one");
  put("verdict", '{"state":"PROGRESSING","action":"none"}');
  put("dirty", "");
  put("offline", "0");
  put("deploy-exit", "0");
  put("deploy-output", "### rmd deploy-run — no-op: up-to-date (install HEAD == origin/main, daemon alive and running it)");
  put("calls", "");
  writeFileSync(ledger, "fixture\n");
  writeFileSync(join(state, "remudero", "src", "run-task.ts"), "// fixture\n");
  // The launcher targets Linux and asks GNU stat for %Y. This fixture already replaces
  // docker/git; provide that Linux observation from real filesystem metadata on every host.
  // Do not change the production fast-path predicate to accommodate a test machine's stat.
  executable(join(bin, "stat"), `
if [ "$1" = -c ] && [ "$2" = %Y ]; then
  exec ${JSON.stringify(process.execPath)} -e 'console.log(Math.floor(require("node:fs").statSync(process.argv[1]).mtimeMs / 1000))' "$3"
fi
exec /usr/bin/stat "$@"`);
  executable(join(bin, "git"), `
code=""
if [ "$1" = -C ]; then code="$2"; shift 2; fi
echo "git \${code##*/} $*" >> "$FIXTURE/calls"
case "$1" in
  ls-remote) [ "$(cat "$FIXTURE/offline")" = 0 ] || exit 1
    printf '%s\\trefs/heads/main\\n' "$(cat "$FIXTURE/remote")" ;;
  rev-parse) cat "$FIXTURE/head" ;;
  symbolic-ref) echo main ;;
  status) cat "$FIXTURE/dirty" ;;
  merge) cp "$FIXTURE/remote" "$FIXTURE/head" ;;
esac`);
  executable(join(bin, "docker"), `
echo "docker $*" >> "$FIXTURE/calls"
case "$1" in
  ps) echo container-one ;;
  inspect) cat "$FIXTURE/container" ;;
  top) printf 'PID COMMAND\\n1 node daemon\\n' ;;
esac`);
  executable(join(state, "remudero", "bin", "rmd"), `
echo "rmd $*" >> "$FIXTURE/calls"
if [ "$1" = progress-watchdog ]; then cat "$FIXTURE/verdict"; else
  cat "$FIXTURE/deploy-output"; exit "$(cat "$FIXTURE/deploy-exit")"
fi`);
  executable(join(state, "daemon-install", "deploy", "install-host-units.sh"),
    'echo "units $*" >> "$FIXTURE/calls"');
  const env = {
    ...process.env, FIXTURE: root, PATH: `${bin}:${process.env.PATH ?? ""}`,
    RMD_INSTANCE_REGISTRY: registry,
    RMD_STATE_DIR: state, RMD_UNIT_DIR: join(root, "units"), RMD_BIN_DIR: join(root, "installed-bin"),
    RMD_LAUNCHER_PATH: launcher, RMD_REVIVAL_LOG: join(root, "revivals"),
    RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_DAEMON_CONTAINER: `daemon-${instance}`,
  };
  const rendered = spawnSync("bash", ["deploy/install-host-units.sh", "--install", ...(legacy ? [] : ["--instance", instance])], { env, encoding: "utf8" });
  assert.equal(rendered.status, 0, rendered.stderr);
  let ledgerTime = Math.floor(Date.now() / 1000) - 3600;
  const advance = () => { ledgerTime++; utimesSync(ledger, ledgerTime, ledgerTime); };
  const tick = (args: string[] = []) => {
    put("calls", "");
    const result = spawnSync("bash", [launcher, ...args], { env, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
    return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  };
  const installEdgeHeal = () => executable(join(state, "daemon-install", "deploy", "edge-heal.sh"),
    'echo "edge-heal state=$RMD_STATE_DIR" >> "$FIXTURE/calls"; exit "$(cat "$FIXTURE/edge-exit")"');
  const installTuner = () => {
    put("tuner-exit", "0");
    executable(join(state, "daemon-install", "deploy", "memory-high-tuner.sh"),
      'echo "tuner $*" >> "$FIXTURE/calls"; exit "$(cat "$FIXTURE/tuner-exit")"');
  };
  const statMtime = () => {
    const result = spawnSync(join(bin, "stat"), ["-c", "%Y", ledger], { env, encoding: "utf8" });
    assert.equal(result.status, 0, `${result.error ?? ""}\n${result.stderr}`);
    return Number(result.stdout.trim());
  };
  return { state, snapshot, ledger, put, advance, tick, installEdgeHeal, installTuner, statMtime };
}

test("the core watchdog tunes serve on full and unchanged ticks through the existing controller", t => {
  for (const legacy of [false, true]) {
    const h = host(t, "core", legacy);
    h.installTuner();
    h.advance();
    const first = h.tick();
    fullTick(first);
    const expected = [`tuner --container daemon-core --state-dir ${h.state}`,
      `tuner --container remudero-serve --state-dir ${h.state}`];
    assert.deepEqual(first.filter(line => line.startsWith("tuner ")), expected);
    h.advance();
    const unchanged = h.tick();
    assert.deepEqual(unchanged.filter(line => line.startsWith("tuner ")), expected);
    assert.equal(unchanged.some(line => line.startsWith("rmd ")), false, "unchanged ticks do no model or daemon CLI work");
  }
});

test("satellite watchdogs tune only their own daemon and never compete for serve", t => {
  for (const instance of ["console", "site"]) {
    const h = host(t, instance);
    h.installTuner();
    h.advance();
    fullTick(h.tick());
    h.advance();
    assert.deepEqual(h.tick().filter(line => line.startsWith("tuner ")),
      [`tuner --container daemon-${instance} --state-dir ${h.state}`]);
  }
});

test("boot and operator STOP suppress both daemon and serve tuning", t => {
  const h = host(t);
  h.installTuner();
  assert.deepEqual(h.tick(["--boot"]).filter(line => line.startsWith("tuner ")), []);
  writeFileSync(join(h.state, "state", "STOP"), "operator stop\n");
  assert.deepEqual(h.tick(), []);
});

test("a failed daemon tuning request cannot skip serve tuning or the remaining watchdog tick", t => {
  const h = host(t);
  h.installTuner();
  h.put("tuner-exit", "7");
  h.advance();
  const calls = h.tick();
  assert.deepEqual(calls.filter(line => line.startsWith("tuner ")), [
    `tuner --container daemon-core --state-dir ${h.state}`,
    `tuner --container remudero-serve --state-dir ${h.state}`,
  ]);
  fullTick(calls);
});

function fullTick(calls: string[]) {
  assert.ok(calls.includes("git remudero status --porcelain --untracked-files=all"), calls.join("\n"));
  assert.ok(calls.some((line) => line.startsWith("git remudero merge-base ")), calls.join("\n"));
  assert.ok(calls.some((line) => line.startsWith("rmd progress-watchdog ")), calls.join("\n"));
  assert.ok(calls.some((line) => line.startsWith("rmd deploy-run ")), calls.join("\n"));
}

test("the watchdog fixture observes real changed mtimes through its GNU stat shim", (t) => {
  const h = host(t);
  const before = Math.floor(Date.now() / 1000) - 60;
  utimesSync(h.ledger, before, before);
  assert.equal(h.statMtime(), before);
  utimesSync(h.ledger, before + 1, before + 1);
  assert.equal(h.statMtime(), before + 1);
});

test("W1-T6361: an unchanged tick skips the checkout walk", (t) => {
  for (const instance of ["core", "console", "site"]) {
    const h = host(t, instance);
    h.advance();
    fullTick(h.tick());
    h.advance();
    const calls = h.tick();
    assert.deepEqual(calls.filter((line) => line.startsWith("git ")), [
      "git daemon-install ls-remote --exit-code origin refs/heads/main", "git daemon-install rev-parse HEAD",
    ]);
    assert.deepEqual(calls.filter((line) => /^(rmd |units |docker top)/.test(line)), []);
    assert.ok(calls.some((line) => line.startsWith(`docker inspect daemon-${instance} `)));
    assert.match(readFileSync(h.snapshot, "utf8"), /\|PROGRESSING\|[0-9]+\|1\n$/);
  }
});

test("an unchanged core tick still heals the edge without checkout or node work", (t) => {
  const h = host(t);
  h.put("edge-exit", "0");
  h.installEdgeHeal();
  h.advance();
  const initial = h.tick();
  fullTick(initial);
  assert.deepEqual(initial.filter((line) => line.startsWith("edge-heal ")), [`edge-heal state=${h.state}`]);
  for (const exit of ["0", "1"]) {
    h.put("edge-exit", exit);
    h.advance();
    const calls = h.tick();
    assert.deepEqual(calls.filter((line) => line.startsWith("edge-heal ")), [`edge-heal state=${h.state}`]);
    assert.deepEqual(calls.filter((line) => line.startsWith("git ")), [
      "git daemon-install ls-remote --exit-code origin refs/heads/main", "git daemon-install rev-parse HEAD",
    ]);
    assert.deepEqual(calls.filter((line) => /^(rmd |units |docker top)/.test(line)), []);
  }
});

test("W1-T6361: any change runs the full tick", (t) => {
  const mutations = [
    (h: ReturnType<typeof host>) => h.put("remote", "b".repeat(40)),
    (h: ReturnType<typeof host>) => h.put("head", "b".repeat(40)),
    (h: ReturnType<typeof host>) => h.put("container", "container-two running 0 started-one"),
    (h: ReturnType<typeof host>) => h.put("container", "container-one running 1 started-two"),
    (h: ReturnType<typeof host>) => h.put("container", "container-one paused 0 started-one"),
    (h: ReturnType<typeof host>) => h.put("container", ""),
    (h: ReturnType<typeof host>) => writeFileSync(h.snapshot,
      readFileSync(h.snapshot, "utf8").replace("|PROGRESSING|", "|STALLED|")),
    (h: ReturnType<typeof host>) => writeFileSync(h.snapshot, "corrupt\n"),
    (h: ReturnType<typeof host>) => writeFileSync(h.snapshot,
      readFileSync(h.snapshot, "utf8") + "extra line\n"),
    (h: ReturnType<typeof host>) => writeFileSync(h.snapshot,
      readFileSync(h.snapshot, "utf8").replace(/\|0\n$/, "|999\n")),
    (h: ReturnType<typeof host>) => rmSync(h.snapshot),
    (h: ReturnType<typeof host>) => h.put("offline", "1"),
  ];
  for (const mutate of mutations) {
    const h = host(t);
    h.advance();
    fullTick(h.tick());
    mutate(h);
    h.advance();
    fullTick(h.tick());
  }
});

test("unchanged ticks still check progress every third tick despite advancing ledger pulses", (t) => {
  const h = host(t);
  h.advance();
  fullTick(h.tick());
  assert.match(readFileSync(h.snapshot, "utf8"), /\|PROGRESSING\|[0-9]+\|0\n$/);
  for (let i = 0; i < 2; i++) {
    h.advance();
    assert.equal(h.tick().filter((line) => line.startsWith("rmd ")).length, 0);
  }
  h.advance();
  const periodic = h.tick();
  assert.equal(periodic.filter((line) => line.startsWith("rmd progress-watchdog ")).length, 1);
  assert.equal(periodic.filter((line) => line.startsWith("rmd deploy-run ")).length, 0);
  assert.equal(periodic.filter((line) => /git .* (status|fetch|merge-base|diff|merge) /.test(line)).length, 0);
  assert.match(readFileSync(h.snapshot, "utf8"), /\|PROGRESSING\|[0-9]+\|0\n$/);
});

test("a stopped ledger precheck reads the verdict and keeps unhealthy ticks on the full path", (t) => {
  const h = host(t);
  h.advance();
  fullTick(h.tick());
  h.put("verdict", '{"state":"STALLED","action":"capture-diagnostics","dir":"fixture-bundle"}');
  const stalled = h.tick();
  fullTick(stalled);
  assert.equal(stalled.filter((line) => line.startsWith("rmd progress-watchdog ")).length, 1);
  h.advance();
  fullTick(h.tick());
});

test("unreadable verdicts and failed deploys cannot seed a healthy fast path", (t) => {
  for (const unhealthy of ["UNKNOWN", "CRASH_LOOP", "STALLED", "garbage"]) {
    const h = host(t);
    h.put("verdict", JSON.stringify({ state: unhealthy, action: "none" }));
    h.advance();
    fullTick(h.tick());
    h.advance();
    fullTick(h.tick());
  }
  const h = host(t);
  h.put("deploy-exit", "1");
  h.advance();
  fullTick(h.tick());
  h.advance();
  fullTick(h.tick());
});

test("boot and STOP guards bypass the fast path", (t) => {
  const h = host(t);
  h.advance();
  fullTick(h.tick());
  h.advance();
  assert.equal(h.tick(["--boot"]).filter((line) => /^(git |rmd |units )/.test(line)).length, 0);
  writeFileSync(join(h.state, "state", "STOP"), "stop\n");
  assert.deepEqual(h.tick(), []);
});

test("an idle verdict can seed the fast path but a healthy state with an action cannot", (t) => {
  const h = host(t);
  h.put("verdict", '{"state":"IDLE","action":"none"}');
  h.advance();
  fullTick(h.tick());
  assert.match(readFileSync(h.snapshot, "utf8"), /\|IDLE\|/);
  h.advance();
  assert.equal(h.tick().filter((line) => line.startsWith("rmd ")).length, 0);
  rmSync(h.snapshot);
  h.put("verdict", '{"state":"PROGRESSING","action":"capture-diagnostics"}');
  h.advance();
  fullTick(h.tick());
  h.advance();
  fullTick(h.tick());
});

test("a pending image build or deploy request keeps the supervisor reachable", (t) => {
  const h = host(t);
  h.put("deploy-output", "### rmd deploy-run — no-op: the new image is not published yet — waiting for the build");
  h.advance();
  fullTick(h.tick());
  h.advance();
  fullTick(h.tick());
  h.put("deploy-output", "### rmd deploy-run — no-op: up-to-date (install HEAD == origin/main, daemon alive and running it)");
  h.advance();
  fullTick(h.tick());
  writeFileSync(join(h.state, "state", "DEPLOY_REQUESTED"), "operator request\n");
  h.advance();
  fullTick(h.tick());
});

/** The supervisor writes the marker each time it starts the daemon, before the daemon can decide to park. */
function startDaemon(h: ReturnType<typeof host>, ageS = 0) {
  writeFileSync(join(h.state, "state", "idle-starved.marker"), new Date(Date.now() - ageS * 1000).toISOString() + "\n");
}
/** Puts the fixture's daemon in the parked state: started two hours ago, and its newest pulse this many seconds old. */
function park(h: ReturnType<typeof host>, pulseAgeS = 60) {
  const ts = new Date(Date.now() - pulseAgeS * 1000).toISOString();
  startDaemon(h, 7200);
  writeFileSync(h.ledger, JSON.stringify({ ts, run_id: "IDLE-1", task_id: "DAEMON", step: "daemon.idle_starved.pulse", lane: "daemon" }) + "\n");
}
const heavy = (calls: string[]) => calls.filter((line) => /^(git |rmd |units |docker top)/.test(line));
const fullCheckFile = (h: ReturnType<typeof host>) => join(h.state, "state", "watchdog-full-check");

test("W1-T18350: a parked daemon with a fresh pulse costs no git and no node work, also when main moved", (t) => {
  const h = host(t, "site");
  park(h);
  fullTick(h.tick());
  h.put("remote", "b".repeat(40));
  park(h);
  assert.deepEqual(heavy(h.tick()), []);
  assert.deepEqual(heavy(h.tick()), []);
});

test("W1-T18350: a parked daemon gets the full check once an hour", (t) => {
  for (const mainMoves of [false, true]) {
    const h = host(t, "site");
    park(h);
    fullTick(h.tick());
    const [, identity] = readFileSync(fullCheckFile(h), "utf8").trim().split("|");
    writeFileSync(fullCheckFile(h), `${Math.floor(Date.now() / 1000) - 3601}|${identity}\n`);
    if (mainMoves) h.put("remote", "b".repeat(40));
    fullTick(h.tick());
    assert.deepEqual(heavy(h.tick()), []);
  }
});

test("W1-T18350: a daemon that woke gets the full check at once, while its last parked pulse is still fresh", (t) => {
  const h = host(t, "site");
  park(h);
  fullTick(h.tick());
  assert.deepEqual(heavy(h.tick()), []);
  startDaemon(h);
  h.put("remote", "b".repeat(40));
  fullTick(h.tick());
});

test("W1-T18350: a pulse that is missing, old, ahead of the clock or unreadable gets the full check at once", (t) => {
  const breaks: ((h: ReturnType<typeof host>) => void)[] = [
    (h) => writeFileSync(h.ledger, "fixture\n"),
    (h) => park(h, 700),
    (h) => park(h, -120),
    (h) => writeFileSync(h.ledger, '{"ts":"soon","step":"daemon.idle_starved.pulse"}\n'),
    (h) => rmSync(join(h.state, "state", "idle-starved.marker")),
    (h) => writeFileSync(join(h.state, "state", "idle-starved.marker"), "soon\n"),
    (h) => rmSync(fullCheckFile(h)),
    (h) => writeFileSync(fullCheckFile(h), "corrupt\n"),
    (h) => h.put("container", "container-one running 1 started-two"),
    (h) => writeFileSync(join(h.state, "state", "DEPLOY_REQUESTED"), "operator request\n"),
  ];
  for (const [i, breakIt] of breaks.entries()) {
    const h = host(t, "site");
    park(h);
    fullTick(h.tick());
    h.put("remote", "b".repeat(40));
    park(h);
    breakIt(h);
    const calls = h.tick();
    assert.ok(calls.some((line) => line.startsWith("rmd progress-watchdog ")), `case ${i}: ${calls.join("\n")}`);
  }
});

test("W1-T18350: an unhealthy full check is asked again on the next tick", (t) => {
  for (const [name, value] of [["verdict", '{"state":"STALLED","action":"capture-diagnostics"}'], ["deploy-exit", "1"]] as const) {
    const h = host(t, "site");
    park(h);
    h.put(name, value);
    fullTick(h.tick());
    park(h);
    fullTick(h.tick());
  }
  // A full check that finds a problem also ends the rest that an earlier healthy one gave.
  const h = host(t, "site");
  park(h);
  fullTick(h.tick());
  park(h, 700);
  h.put("verdict", '{"state":"STALLED","action":"capture-diagnostics"}');
  fullTick(h.tick());
  park(h);
  fullTick(h.tick());
});

test("W1-T18350: the core instance keeps every full check, because its tick also looks after serve", (t) => {
  const h = host(t, "core");
  park(h);
  fullTick(h.tick());
  h.put("remote", "b".repeat(40));
  park(h);
  fullTick(h.tick());
});
