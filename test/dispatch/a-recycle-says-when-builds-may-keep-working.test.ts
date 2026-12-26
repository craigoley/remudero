/**
 * A recycle waits for fix rounds and live reviews, which cannot step aside. While it does, it keeps a small file beside its
 * PAUSE that lets builds go on working, and takes that file away once only builds are left. OBSERVED 2026-12-25: eight build
 * lanes stood empty for 31 minutes behind one fix round. Drives the real script with `docker`, `az` and `mv` stubbed on PATH.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import * as recycleYield from "#src/lib/recycle-yield.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STAY = "recycle-builds-stay.json";
const FIX = "fix-branch--o--r--run-W1-T1-1";
const FIX_RUN = "daemon-1:fix-claim:77:1798246460193";
type Stay = { requestedAt: string; pid: number; until: number };

const DOCKER = `case "$*" in
  *Config.Image*) echo test-registry/remudero:old ;;
  *Config.Env*) echo GH_TOKEN=captured-token-value ;;
  *Config.Hostname*) echo core-host ;;
  *Mounts*) printf '%s\\t/home/node/Remudero\\ttrue\\n' "$RMD_STATE_DIR"; printf '%s\\t/home/node/.claude\\ttrue\\n' "$HOME/.claude" ;;
  "image inspect"*|*.Image}}*) echo sha256:PULLEDID ;;
  *State.Running*) echo "container-1 true" ;;
  "inspect --format {{.Id}}"*) echo container-1 ;;
  exec*PRESENT*) echo PRESENT ;;
esac
exit 0`;
/** Notes whether the PAUSE was there each time the file is put in place, and can refuse to put it there. */
const MV = `for last; do :; done
case "$last" in *${STAY})
  if [ -e "$RMD_STATE_DIR/state/PAUSE" ]; then echo after; else echo before; fi >> "$MV_LOG"
  [ -z "\${MV_FAILS:-}" ] || exit 1 ;;
esac
exec /bin/mv "$@"`;

async function until(what: string, holds: () => boolean, detail: () => string): Promise<void> {
  for (let i = 0; i < 1200; i++) {
    if (holds()) return;
    await sleep(50);
  }
  assert.fail(`never came: ${what}\n${detail()}`);
}

/** A recycle that waits for `locks` (a lock's path under state/inflight, and its run id). */
function recycle(t: TestContext, locks: Record<string, string>, extra: Record<string, string> = {}, heldBy?: string) {
  // Registered first, so it runs before the folder's own clean-up waits for the script to end.
  let child: ChildProcess | undefined;
  t.after(() => { child?.kill("SIGKILL"); });
  const owned = ownedFixtureDir(t, "recycle-builds-stay");
  const root = owned.dir;
  const config = join(root, "core");
  const state = join(config, "state");
  const inflight = join(state, "inflight");
  mkdirSync(join(inflight, "reviews"), { recursive: true });
  mkdirSync(join(root, "bin"));
  const take = (name: string, runId: string) => writeFileSync(join(inflight, `${name}.lock`),
    JSON.stringify({ pid: 4242, run_id: runId, host: name.startsWith("reviews/") ? "core-host" : "fixture-host-not-hex", startedAt: new Date().toISOString() }));
  for (const [name, runId] of Object.entries(locks)) take(name, runId);
  writeFileSync(join(state, "ledger.ndjson"), "");
  if (heldBy) writeFileSync(join(state, "PAUSE"), JSON.stringify({ reason: heldBy }));
  writeFileSync(join(root, "key"), "fixture-key\n", { mode: 0o600 });
  for (const [name, body] of [["docker", DOCKER], ["az", "exit 0"], ["mv", MV]] as const) {
    writeFileSync(join(root, "bin", name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const running = child = spawn("bash", [join(REPO_ROOT, "deploy", "recycle-container.sh")], {
    cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env, HOME: root, PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`, RMD_STATE_DIR: config, RMD_CLAUDE_DIR: undefined,
      RMD_OPENWEIGHT_API_KEY_PATH: join(root, "key"), RMD_RECYCLE_FIRST_BOOT: "1", GH_TOKEN: "", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "",
      GH_APP_PRIVATE_KEY_PATH: "", RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-such-marker"), RMD_RECYCLE_POLL_S: "1", RMD_RECYCLE_WAIT_S: "90",
      TMPDIR: root, MV_LOG: join(root, "mv.log"), ...extra,
    },
  });
  let out = "";
  running.stdout.on("data", (chunk: Buffer) => { out += String(chunk); });
  running.stderr.on("data", (chunk: Buffer) => { out += String(chunk); });
  const exited = new Promise<number | null>((resolve) => running.on("close", resolve));
  owned.until(exited);
  const stayPath = join(state, STAY);
  return {
    child: running, exited, take, out: () => out, root: config, stateFiles: () => readdirSync(state),
    drop: (name: string) => rmSync(join(inflight, `${name}.lock`)),
    /** The script prints this line at the end of each poll, after it has settled the file. */
    counted: (n: number) => until(`a poll that counts ${n}`, () => out.includes(`${n} lane-holding + 0 lane-less`), () => out),
    stay: () => existsSync(stayPath) ? JSON.parse(readFileSync(stayPath, "utf8")) as Stay : undefined,
    pause: () => existsSync(join(state, "PAUSE")) ? JSON.parse(readFileSync(join(state, "PAUSE"), "utf8")) as Record<string, unknown> : undefined,
    mvLog: () => existsSync(join(root, "mv.log")) ? readFileSync(join(root, "mv.log"), "utf8").trim().split("\n") : [],
    ended: () => readFileSync(join(state, "ledger.ndjson"), "utf8").split("\n").filter((line) => line.includes('"recycle.ended"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)[0],
  };
}

test("a recycle lets builds keep working while it waits for a fix round and calls them in once the round ends", async (t) => {
  const h = recycle(t, { [FIX]: FIX_RUN, "W1-T2": "run-W1-T2-1" });
  await h.counted(2);
  const [stay, pause] = [h.stay(), h.pause()];
  assert.ok(stay, "the file is there while the fix round runs");
  assert.deepEqual([stay.requestedAt, stay.pid], [pause?.requestedAt, pause?.pid], "it names this recycle's own PAUSE");
  assert.equal(h.mvLog()[0], "before", "it is in place before any build can read the PAUSE");
  assert.equal(recycleYield.recycleStepAsideDetail(h.root), undefined, "the build's own reader keeps working");
  h.drop(FIX);
  await h.counted(1);
  assert.equal(h.stay(), undefined, "the first poll that counts only the build takes it away");
  assert.match(String(recycleYield.recycleStepAsideDetail(h.root)), /container recycle/);
  // A review let in later is waited for, as before, but does not send the builds back to work.
  h.take("reviews/review-late", "review-late");
  const before = h.out().length;
  await until("a poll that counts the late review", () => h.out().slice(before).includes("2 lane-holding"), h.out);
  assert.equal(h.stay(), undefined);
  h.drop("reviews/review-late");
  h.drop("W1-T2");
  assert.equal(await h.exited, 0, h.out());
  assert.equal(h.ended()?.outcome, "replaced");
  assert.ok(Number(h.ended()?.builds_kept_s) >= 0 && Number(h.ended()?.builds_kept_s) <= Number(h.ended()?.waited_s) + 1, JSON.stringify(h.ended()));
});

test("a recycle lets builds keep working for a live review and renews the file as it polls", async (t) => {
  // The first `until` is one second away here, so only a renewal can move it on.
  const h = recycle(t, { "reviews/review-a": "review-a", "W1-T2": "run-W1-T2-1" }, { RMD_RECYCLE_DOCKER_TIMEOUT_S: "1" });
  await h.counted(2);
  const first = h.stay()?.until;
  assert.ok(first, "the file is there while the review runs");
  await until("a renewed end", () => Number(h.stay()?.until) >= first + 2, h.out);
  h.drop("reviews/review-a");
  await h.counted(1);
  assert.equal(h.stay(), undefined);
  h.child.kill("SIGTERM");
  assert.equal(await h.exited, 143);
  assert.ok(Number(h.ended()?.builds_kept_s) >= 1, "the ended row says how long builds were kept working");
});

test("a recycle that waits only for builds calls them in at its first poll", async (t) => {
  // A build holds its own branch's fix lock while it repairs its PR, under its own run id: it must not wait for itself.
  const h = recycle(t, { "W1-T2": "run-W1-T2-1", [FIX]: "run-W1-T2-1" });
  await h.counted(2);
  assert.equal(h.mvLog()[0], "before");
  assert.equal(h.stay(), undefined);
  h.child.kill("SIGTERM");
  await h.exited;
});

for (const [how, extra, end, code, paused] of [
  ["a refusal", { RMD_RECYCLE_WAIT_S: "1" }, undefined, 1, undefined],
  ["a signal", {}, "SIGTERM", 143, undefined],
  ["a handover", { RMD_RECYCLE_WAIT_S: "1", RMD_RECYCLE_HANDOVER: "1" }, undefined, 1, "handover"],
  ["a signal that hands over", { RMD_RECYCLE_HANDOVER: "1" }, "SIGTERM", 143, "handover"],
] as const) {
  test(`${how} takes the builds' file away with the recycle that wrote it`, async (t) => {
    const h = recycle(t, { [FIX]: FIX_RUN }, extra);
    await h.counted(1);
    if (end) h.child.kill(end);
    assert.equal(await h.exited, code, h.out());
    assert.ok(h.mvLog().length >= 2, "the file was written, then renewed by a poll");
    assert.equal(h.pause()?.phase, paused);
    assert.deepEqual(h.stateFiles().filter((name) => name.startsWith(STAY)), []);
  });
}

test("a file that cannot be written never stops the recycle, and builds step aside", async (t) => {
  const h = recycle(t, { [FIX]: FIX_RUN }, { MV_FAILS: "1" });
  await h.counted(1);
  assert.ok(h.mvLog().length >= 1);
  assert.deepEqual(h.stateFiles().filter((name) => name.startsWith(STAY)), []);
  assert.match(String(recycleYield.recycleStepAsideDetail(h.root)), /container recycle/);
  h.drop(FIX);
  assert.equal(await h.exited, 0, h.out());
});

test("a recycle under an operator's pause leaves no file for builds", async (t) => {
  const h = recycle(t, { [FIX]: FIX_RUN }, { RMD_RECYCLE_WAIT_S: "0" });
  await h.exited;
  assert.ok(h.mvLog().length > 0, "with its own PAUSE this recycle writes the file");
  const held = recycle(t, { [FIX]: FIX_RUN }, { RMD_RECYCLE_WAIT_S: "1" }, "holding for an incident");
  await held.exited;
  assert.match(held.out(), /PAUSE already engaged by someone else/);
  assert.deepEqual(held.mvLog(), []);
});
