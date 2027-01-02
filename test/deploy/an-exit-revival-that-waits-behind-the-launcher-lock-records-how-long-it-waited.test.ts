import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const eventId = "a".repeat(64);

function fixture(t: TestContext) {
  let releaseLock: (() => Promise<void>) | undefined;
  t.after(async () => { await releaseLock?.(); });
  const owned = ownedFixtureDir(t, "exit-lock-wait");
  const { dir } = owned;
  const bin = join(dir, "bin");
  const state = join(dir, "fleet");
  const launcher = join(dir, "relaunch");
  const revivals = join(dir, "revivals");
  const calls = join(dir, "docker-calls");
  const waiting = join(dir, "waiting");
  const epochs = join(dir, "epochs");
  for (const path of [bin, join(state, "state")]) mkdirSync(path, { recursive: true });
  const script = (name: string, body: string) => writeFileSync(join(bin, name),
    `#!/usr/bin/env bash\nset -eu\n${body}\n`, { mode: 0o755 });
  script("git", "exit 1");
  script("systemctl", 'case "$1" in is-enabled|is-active) exit 1 ;; esac');
  script("docker", `printf '%s\\n' "$*" >> "$TEST_DOCKER_CALLS"
case "$1" in
  ps) case "$*" in *status=exited*) ;; *) echo '${eventId}' ;; esac ;;
  *) exit 18 ;;
esac`);
  script("flock", 'echo waiting > "$TEST_WAITING"\nexec /usr/bin/flock "$@"');
  writeFileSync(join(bin, "date"), `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const format = process.argv.slice(2).join(" ");
if (format === "+%s" || format === "+%s%N") {
  const samples = existsSync(process.env.TEST_EPOCHS)
    ? readFileSync(process.env.TEST_EPOCHS, "utf8").trim().split("\\n").length : 0;
  const sequence = process.env.TEST_EPOCH_SEQUENCE_NS?.split(",");
  const epoch = sequence ? sequence[samples] : process.env.TEST_FIXED_EPOCH
    ? String(BigInt(process.env.TEST_FIXED_EPOCH) * 1_000_000_000n)
    : require("node:child_process").execFileSync("/usr/bin/date", ["+%s%N"], { encoding: "utf8" }).trim();
  appendFileSync(process.env.TEST_EPOCHS, epoch + "\\n");
  console.log(format === "+%s" ? String(BigInt(epoch) / 1_000_000_000n) : epoch);
} else {
  require("node:assert/strict").deepEqual(process.argv.slice(2), ["-u", "+%Y-%m-%dT%H:%M:%SZ"]);
  console.log(new Date().toISOString().slice(0, 19) + "Z");
}
`, { mode: 0o755 });
  writeFileSync(join(dir, "meminfo"), "MemTotal: 32768000 kB\n");
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: dir,
    RMD_STATE_DIR: state, RMD_UNIT_DIR: join(dir, "units"), RMD_BIN_DIR: join(dir, "installed-bin"),
    RMD_LAUNCHER_PATH: launcher, RMD_REVIVAL_LOG: revivals, RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_CLAUDE_DIR: join(dir, "claude"), RMD_CODEX_DIR: join(dir, "codex"), RMD_INSTANCE_REGISTRY: "",
    RMD_CONTAINER_CONFIG_DIR: join(dir, "config"), RMD_CASH_SECRET_DIR: join(dir, "no-secrets"),
    RMD_SYSTEMCTL_CMD: join(bin, "systemctl"), RMD_SERVICE_UID: "1000",
    RMD_CLEANUP_PATH: "", RMD_FLEET_CRON: "0", RMD_LEGACY_USER_UNIT_DIR: "",
    RMD_MEMINFO_PATH: join(dir, "meminfo"), RMD_HOST_RESERVE_MIB: "2048",
    TEST_DOCKER_CALLS: calls, TEST_WAITING: waiting, TEST_EPOCHS: epochs,
  };
  const install = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), "--install"], {
    cwd: REPO_ROOT, env, encoding: "utf8", timeout: 30_000,
  });
  assert.equal(install.status, 0, install.stdout + install.stderr);
  const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
  const start = (command: string, args: string[], extra: Record<string, string> = {}) => {
    // Bound kind: physical test-process safety; a stuck child must not hold fixture teardown open.
    const child = spawn(command, args, { env: { ...env, ...extra }, timeout: 15_000 });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const done = new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", code => {
        if (code === 0) resolve(); else reject(new Error(`${command} exited ${code}: ${output}`));
      });
    });
    owned.until(done);
    return { child, done };
  };
  const hold = async () => {
    const holder = start("/usr/bin/flock", [`${launcher}.lock`, "bash", "-c", "echo locked; read -r release"]);
    const release = async () => {
      if (!holder.child.stdin.writableEnded) holder.child.stdin.end("release\n");
      await holder.done;
    };
    releaseLock = release;
    assert.match(String((await once(holder.child.stdout, "data"))[0]), /locked/);
    return release;
  };
  const enter = async (extra: Record<string, string> = {}) => {
    const run = start(launcher, ["--exit-event", eventId], extra);
    // Bound kind: physical test-process safety while awaiting the real flock invocation.
    const deadline = Date.now() + 10_000;
    while (!existsSync(waiting) && Date.now() < deadline) await delay(10);
    assert.ok(existsSync(waiting), "launcher reached flock");
    return run;
  };
  return { revivals, calls, epochs, lines, hold, enter };
}

test("W1-T20617 criterion 1: an exit event held behind a live launcher lock appends its wait to the revival log", async (t) => {
  const fx = fixture(t);
  const release = await fx.hold();
  const { done: event } = await fx.enter();
  // Bound kind: physical acceptance threshold; hold the real flock for more than a whole second.
  await delay(1_200);
  await release();
  await event;
  const rows = fx.lines(fx.revivals);
  assert.equal(rows.length, 1);
  const epochs = fx.lines(fx.epochs).map(BigInt);
  assert.equal(epochs.length, 2);
  const wait = Number((epochs[1] - epochs[0]) / 1_000_000_000n);
  assert.ok(wait >= 1, `waited ${wait} whole seconds`);
  assert.match(rows[0], /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z exit-event lock-wait-s=\d+ id=[a-f0-9]{64}$/);
  assert.ok(rows[0].endsWith(` exit-event lock-wait-s=${wait} id=${eventId}`));
});

test("W1-T20617 criterion 2: an exit event that finds the launcher lock free appends no lock-wait row", async (t) => {
  const fx = fixture(t);
  await (await fx.enter({ TEST_FIXED_EPOCH: "1234567890" })).done;
  assert.deepEqual(fx.lines(fx.revivals), []);
  assert.equal(fx.lines(fx.calls).length, 1, "the event consulted docker");
});

test("W1-T20724 criterion 1: a subsecond lock acquisition crossing an epoch second writes no lock-wait row", async (t) => {
  const fx = fixture(t);
  const epochs = ["1234567890990000000", "1234567891010000000"];
  await (await fx.enter({ TEST_EPOCH_SEQUENCE_NS: epochs.join(",") })).done;
  assert.deepEqual(fx.lines(fx.epochs), epochs);
  assert.deepEqual(fx.lines(fx.revivals), []);
  assert.equal(fx.lines(fx.calls).length, 1, "the event consulted docker after acquiring the free lock");
});

test("W1-T20617 criterion 3: a held launcher lock keeps the exit event away from docker until release", async (t) => {
  const fx = fixture(t);
  const release = await fx.hold();
  const { done: event } = await fx.enter();
  await delay(1_200);
  assert.deepEqual(fx.lines(fx.calls), []);
  await release();
  await event;
  assert.equal(fx.lines(fx.calls).length, 1, "docker is consulted after release");
});

test("W1-T20617 criterion 4: an exit event for a running container is neither restarted nor removed", async (t) => {
  const fx = fixture(t);
  await (await fx.enter({ TEST_FIXED_EPOCH: "1234567890" })).done;
  assert.deepEqual(fx.lines(fx.calls), [
    `ps --no-trunc -aq --filter id=${eventId} --filter status=exited --filter name=^remudero-daemon$`,
  ]);
});
