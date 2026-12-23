import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The REAL scripts under deploy/, with `docker` and `az` stubbed on PATH, as in the other recycle suites.
const REASON = "container recycle (deploy/recycle-container.sh)";
const nowS = () => Math.floor(Date.now() / 1000);

const handover = (untilS: number) => `${JSON.stringify({ reason: REASON, requestedAt: new Date().toISOString(), pid: 2 ** 30, host: hostname(),
  container: "c", containerName: "remudero-daemon", writerStart: "Wed Dec 23 19:58:39 2026", phase: "handover", handoverUntil: untilS })}\n`;

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
}

/** One lane that never ends holds the recycle's wait. `slowPollS` is what the worker census of each poll takes. */
function heldRecycle(t: TestContext, slowPollS = 0) {
  const root = mkdtempSync(join(tmpdir(), "rmd-recycle-tick-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state-dir", "state");
  const stubs = join(root, "bin");
  mkdirSync(join(state, "inflight"), { recursive: true });
  mkdirSync(stubs);
  writeFileSync(join(state, "inflight", "W1-T9999.lock"),
    JSON.stringify({ pid: 1, run_id: "run-W1-T9999", host: "fixture-host-not-hex", startedAt: new Date().toISOString() }));
  writeFileSync(join(state, "ledger.ndjson"), "");
  const key = join(root, "openweight-api-key");
  writeFileSync(key, "fixture-durable-openweight-key\n", { mode: 0o600 });
  executable(join(stubs, "az"), "exit 0");
  executable(join(stubs, "docker"), `case "$*" in
  *Config.Image*) echo test-registry/remudero:old ;;
  *Config.Env*) echo GH_TOKEN=captured-token-value ;;
  *Mounts*) printf '%s\\t/home/node/Remudero\\ttrue\\n' "$RMD_STATE_DIR"; printf '%s\\t/home/node/.claude\\ttrue\\n' "\${RMD_CLAUDE_DIR:-$HOME/.claude}" ;;
  "image inspect"*|*.Image}}*) echo sha256:PULLEDID ;;
  *State.Running*) echo "container-1 true" ;;
  "inspect --format {{.Id}}"*) echo container-1 ;;
  exec*) sleep ${slowPollS} ;;
esac
exit 0`);
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${stubs}:${process.env.PATH ?? ""}`, RMD_STATE_DIR: join(root, "state-dir"), RMD_OPENWEIGHT_API_KEY_PATH: key,
    RMD_RECYCLE_FIRST_BOOT: "1", GH_TOKEN: "", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "",
    RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-such-marker"), RMD_RECYCLE_POLL_S: "1", TMPDIR: root,
  };
  const script = join(REPO_ROOT, "deploy", "recycle-container.sh");
  return {
    pause: join(state, "PAUSE"),
    run: (extra: Record<string, string>) => spawnSync("bash", [script], { cwd: REPO_ROOT, env: { ...env, ...extra }, encoding: "utf8", timeout: 60_000 }),
    start: (extra: Record<string, string>, command = 'exec bash "$0"') => spawn("bash", ["-c", command, script], { cwd: REPO_ROOT, env: { ...env, ...extra }, stdio: ["ignore", "pipe", "pipe"] }),
    release: () => spawnSync("bash", [join(REPO_ROOT, "deploy", "release-orphan-recycle-pause.sh"), "--container", "remudero-daemon",
      "--state-dir", join(root, "state-dir")], { env, encoding: "utf8", timeout: 30_000 }),
    ended: () => readFileSync(join(state, "ledger.ndjson"), "utf8").split("\n").filter((line) => line.includes('"recycle.ended"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** Time a recycle keeps back from its caller's limit for the stop and the start. */
const REST_S = 760;

test("a recycle's wait counts the time its polls take", (t) => {
  const h = heldRecycle(t, 1);
  const run = h.run({ RMD_RECYCLE_WAIT_S: "3" });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /still in flight after 3s/);
  const polls = run.stdout.match(/ — polling$/gm) ?? [];
  assert.ok(polls.length >= 1 && polls.length <= 2, `one-second polls that take two seconds fit at most twice in 3s:\n${run.stdout}`);
  assert.ok(Number(h.ended()[0]!.waited_s) >= 3);
});

test("a recycle ends its wait early enough to replace the container before its caller's limit", (t) => {
  const h = heldRecycle(t);
  const run = h.run({ RMD_RECYCLE_WAIT_S: "40000", RMD_RECYCLE_ENDS_AT: String(nowS() + REST_S + 5) });
  assert.equal(run.status, 1, run.stderr);
  const [row] = h.ended();
  assert.ok(Number(row!.wait_s) <= 5, JSON.stringify(row));
  assert.match(String(row!.wait_source), /40000s cut to the \ds its caller has left/);
  assert.equal(row!.outcome, "refused");
  assert.equal(row!.lane_holding, 1);
  assert.equal(existsSync(h.pause), false, "a caller that takes no handover gets its pause back, as before");
  // A limit that leaves room for the whole wait, or no readable limit, changes nothing.
  h.run({ RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_ENDS_AT: String(nowS() + REST_S + 3600) });
  h.run({ RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_ENDS_AT: "soon" });
  assert.deepEqual(h.ended().slice(1).map((r) => [r.wait_s, r.wait_source]), Array(2).fill([1, "caller-supplied RMD_RECYCLE_WAIT_S"]));
});

test("a wait that ran out hands its pause to the next recycle once", (t) => {
  const h = heldRecycle(t);
  const env = { RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_HANDOVER: "1" };
  assert.equal(h.run(env).status, 1);
  const body = JSON.parse(readFileSync(h.pause, "utf8")) as Record<string, unknown>;
  assert.equal(body.reason, REASON);
  assert.equal(body.phase, "handover");
  assert.ok(Number(body.handoverUntil) > nowS());
  assert.equal(h.ended()[0]!.pause, "handed_over");

  assert.match(h.release().stdout, /keep — the recycle PAUSE is handed over/);
  assert.ok(existsSync(h.pause), "the tick between the two recycles leaves it on");

  assert.equal(h.run(env).status, 1);
  assert.equal(existsSync(h.pause), false, "work that outlasts two waits does not hold the fleet");
  assert.equal(h.ended()[1]!.pause, undefined);
});

test("a handed-over pause that no recycle went on from is released", (t) => {
  const h = heldRecycle(t);
  h.run({ RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_HANDOVER: "1" });
  const body = readFileSync(h.pause, "utf8");
  assert.equal((JSON.parse(body) as { host: string }).host, hostname());
  writeFileSync(h.pause, body.replace(/"handoverUntil":\d+/, `"handoverUntil":${nowS() - 1}`));
  assert.match(h.release().stdout, /RELEASED the recycle PAUSE/);
  assert.equal(existsSync(h.pause), false);
});

test("a pause set by a person is never released, whatever phase its text claims", (t) => {
  const h = heldRecycle(t);
  const body = handover(nowS() - 1).replace(REASON, "holding for an incident");
  writeFileSync(h.pause, body);
  h.release();
  assert.equal(readFileSync(h.pause, "utf8"), body);
  h.run({ RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_HANDOVER: "1" });
  assert.equal(readFileSync(h.pause, "utf8"), body, "a recycle under it hands nothing over and takes nothing off");
});

test("a recycle ended by a signal names the work it was waiting for and hands its pause over", async (t) => {
  const h = heldRecycle(t);
  const child = h.start({ RMD_RECYCLE_WAIT_S: "50", RMD_RECYCLE_HANDOVER: "1" });
  let out = "";
  const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
  await new Promise<void>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString(); if (out.includes("— polling")) resolve(); });
    void exited.then(() => reject(new Error(`the recycle ended before its wait:\n${out}`)));
  });
  child.kill("SIGTERM");
  assert.equal(await exited, 143);
  const [row] = h.ended();
  assert.equal(row!.outcome, "aborted");
  assert.match(String(row!.reason), /SIGTERM/);
  assert.deepEqual([row!.lane_holding, row!.lane_less, row!.pause], [1, 0, "handed_over"]);
  const body = readFileSync(h.pause, "utf8");
  assert.match(body, /"phase":"handover","handoverUntil":\d+\}$/m);
  assert.match(h.release().stdout, /keep — the recycle PAUSE is handed over/);
  writeFileSync(h.pause, body.replace(/"handoverUntil":\d+/, `"handoverUntil":${nowS() - 1}`));
  h.release();
  assert.equal(existsSync(h.pause), false, "with no recycle to go on from it, the pause frees itself");
});

for (const [how, command, rc] of [
  ["ends it", 'exec bash "$0"', 141],
  ["is ignored, as under systemd", `trap '' PIPE; exec bash "$0"`, 1],
] as const) {
  test(`a recycle whose reader is gone still hands its pause over and writes its row when SIGPIPE ${how}`, async (t) => {
    const h = heldRecycle(t);
    const child = h.start({ RMD_RECYCLE_WAIT_S: "50", RMD_RECYCLE_HANDOVER: "1" }, command);
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("— polling")) { child.stdout.destroy(); child.stderr.destroy(); }
    });
    assert.equal(await exited, rc, out);
    assert.match(readFileSync(h.pause, "utf8"), /"phase":"handover"/);
    const rows = h.ended();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0]!.outcome, rows[0]!.lane_holding, rows[0]!.pause], ["aborted", 1, "handed_over"]);
  });
}

/** The REAL launcher, as deploy/install-host-units.sh renders it, with a fake rmd (the verdict) and a recycle that records its environment. */
function launcher(t: TestContext, verdict: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "rmd-recycle-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = join(root, "state-root");
  const install = join(stateRoot, "daemon-install", "deploy");
  const stubs = join(root, "stubs");
  for (const dir of [stubs, install, join(stateRoot, "state"), join(stateRoot, "remudero", "bin")]) mkdirSync(dir, { recursive: true });
  const receipt = join(root, "receipt");
  writeFileSync(join(root, "verdict.json"), JSON.stringify(verdict));
  executable(join(stateRoot, "remudero", "bin", "rmd"), 'if [ "$1" = progress-watchdog ]; then cat "$TEST_VERDICT"; fi');
  executable(join(install, "recycle-container.sh"),
    `echo "$RMD_RECYCLE_CALLER|\${RMD_RECYCLE_WAIT_S:-}|\${RMD_RECYCLE_HANDOVER:-}|\${RMD_RECYCLE_ENDS_AT:-}" >> "$TEST_RECEIPT"; exit 1`);
  writeFileSync(join(install, "release-orphan-recycle-pause.sh"), readFileSync(join(REPO_ROOT, "deploy", "release-orphan-recycle-pause.sh")));
  executable(join(stubs, "docker"), 'case "$1" in ps) echo fake-container ;; inspect) echo 1 ;; esac');
  executable(join(stubs, "findmnt"), "exit 0");
  const script = join(root, "rmd-relaunch.sh");
  const units = join(root, "systemd");
  const env: NodeJS.ProcessEnv = {
    ...process.env, PATH: `${stubs}:${process.env.PATH ?? ""}`, RMD_STATE_DIR: stateRoot, RMD_UNIT_DIR: units, RMD_BIN_DIR: join(root, "bin"),
    RMD_LAUNCHER_PATH: script, RMD_REVIVAL_LOG: join(root, "revivals.log"), RMD_CASH_SECRET_DIR: join(root, "no-secrets"),
    RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_RECYCLE_WAIT_S: undefined, TEST_VERDICT: join(root, "verdict.json"), TEST_RECEIPT: receipt,
  };
  const installed = spawnSync("bash", [join(REPO_ROOT, "deploy", "install-host-units.sh"), "--install"], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 30_000 });
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  return {
    script, units, pause: join(stateRoot, "state", "PAUSE"), stamp: join(stateRoot, "state", "watchdog-recycle-at"),
    tick: () => {
      const run = spawnSync("bash", [script], { env, encoding: "utf8", timeout: 30_000 });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      return existsSync(receipt) ? readFileSync(receipt, "utf8").trim().split("\n").map((line) => line.split("|")) : [];
    },
  };
}

test("the next tick goes on from a handed-over pause, whatever the daemon's verdict is, with a wait from history", (t) => {
  const h = launcher(t, { state: "PROGRESSING", action: "none", drainWaitS: 1740 });
  assert.deepEqual(h.tick(), [], "a healthy daemon is not recycled");
  writeFileSync(h.pause, handover(nowS() + 600));
  const before = nowS();
  const [first] = h.tick();
  assert.deepEqual(first!.slice(0, 3), ["watchdog:drain handover", "1740", "1"]);
  const limitS = Number(first![3]) - before;
  assert.ok(limitS > 4300 && limitS <= 4500, `the tick's end, 75 minutes after its start: ${limitS}`);
  assert.ok(existsSync(h.stamp), "the recycle left its stamp");
  assert.equal(h.tick().length, 2, "the 30-minute gap between recycles does not apply while the pause is handed over");
  writeFileSync(h.pause, handover(nowS() - 1));
  assert.equal(h.tick().length, 2, "a handover whose time is over starts no recycle");
});

test("the launcher's tick limit is the watchdog unit's own", (t) => {
  const h = launcher(t, { state: "PROGRESSING", action: "none" });
  const limitS = Number(/^WATCHDOG_TICK_LIMIT_S=(\d+)$/m.exec(readFileSync(h.script, "utf8"))?.[1]);
  const unit = readFileSync(join(h.units, "rmd-fleet-watchdog.service"), "utf8");
  assert.equal(Number(/^TimeoutStartSec=(\d+)min$/m.exec(unit)?.[1]) * 60, limitS);
});
