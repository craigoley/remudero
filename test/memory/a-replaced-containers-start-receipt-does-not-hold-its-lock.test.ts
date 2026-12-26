/**
 * W1-T19161: a recycled container's start receipt stays fresh for two maintenance intervals, and held a lock left under it for that long.
 * The recycle now lists each container it removed, and the daemon stops counting a listed container's receipt. The recycle script runs whole
 * here, against a stand-in `docker`, and each maintenance pass runs over a real git directory with receipts the daemon wrote itself.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import * as maintenance from "#src/lib/object-reaper.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const policy = { intervalMs: 86400000, probeIntervalMs: 60000, timeoutMs: 300000,
  backoffMs: 60000, maxBackoffMs: 3600000, maxFailures: 3, maxActiveLanes: 1 };
const HOUR = 3600000;
const NOW = Date.UTC(2026, 9, 27, 12, 0, 0);
/** The order seen on the ops store: the old container starts, the lock is left, the old container's last pass, the new container starts. */
const OLD_START = NOW - 42 * HOUR;
const LOCK_TIME = NOW - 31 * HOUR;
const OLD_LAST_PASS = NOW - 9 * HOUR;
const NEW_START = NOW - 8 * HOUR;
const LOCK = "objects/maintenance.lock";
const PACK = "objects/pack/tmp_pack_X";
const OLD_ID = "96bf579a9fad".padEnd(64, "0");
/** Docker names a container's host after the first 12 characters of its id. */
const OLD_HOST = OLD_ID.slice(0, 12);
const NEW_HOST = "c1d0fa957b3c";

type Deps = Partial<Parameters<typeof maintenance.runRepositoryMaintenance>[4]>;

/** An instance's folder with a `state` directory inside, as the recycle and the daemon both see it. */
function instance(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}removed-containers-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  return root;
}

const listOf = (root: string): string => join(root, "state", maintenance.REMOVED_CONTAINERS_FILE);
const listed = (root: string): string[] => existsSync(listOf(root)) ? readFileSync(listOf(root), "utf8").trim().split("\n") : [];

/** One whole run of deploy/recycle-container.sh for `root`. The stand-in docker answers `id` for the old container and `rm` with `rmExit`. */
function recycle(root: string, opts: { id?: string; rmExit?: number } = {}) {
  const bin = join(root, "bin");
  for (const path of [bin, join(root, "home"), join(root, "tmp")]) mkdirSync(path, { recursive: true });
  rmSync(join(root, "removed"), { force: true });
  writeFileSync(join(root, "key"), "fixture-openweight-key\n", { mode: 0o600 });
  writeFileSync(join(bin, "az"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash
case "$1" in
  image) echo sha256:fixture ;;
  pull) echo 'Status: Downloaded newer image' ;;
  inspect)
    case "$3" in
      '{{.Id}}') echo '${opts.id ?? OLD_ID}' ;;
      *Config.Image*) echo fixture/remudero:old ;;
      *Config.Env*) echo GH_TOKEN=fixture-token ;;
      *Mounts*)
        printf '%s\\t/home/node/Remudero\\ttrue\\n' "$RMD_STATE_DIR"
        printf '%s\\t/home/node/.claude\\ttrue\\n' "$HOME/.claude" ;;
      *.Image}}*) echo sha256:fixture ;;
    esac ;;
  rm)
    if [ "$2" = remudero ]; then
      cat "$RMD_STATE_DIR/state/${maintenance.REMOVED_CONTAINERS_FILE}" > "$RMD_STATE_DIR/listed-before-rm" 2>/dev/null
      touch "$RMD_STATE_DIR/removed"
      exit ${opts.rmExit ?? 0}
    fi ;;
esac
exit 0
`, { mode: 0o755 });
  const result = spawnSync("bash", [join(REPO_ROOT, "deploy/recycle-container.sh")], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 20_000,
    env: { ...process.env, HOME: join(root, "home"), PATH: `${bin}:${process.env.PATH}`, TMPDIR: join(root, "tmp"),
      RMD_STATE_DIR: root, RMD_DAEMON_CONTAINER: "remudero", RMD_OPENWEIGHT_API_KEY_PATH: join(root, "key"),
      RMD_RECYCLE_FIRST_BOOT: "1", RMD_RECYCLE_DOCKERENV_PATH: join(root, "no-dockerenv"), RMD_RECYCLE_WAIT_S: "0",
      GH_TOKEN: "", GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "" },
  });
  assert.equal(existsSync(join(root, "removed")), true, `the recycle reaches docker rm\n${result.stdout}\n${result.stderr}`);
  return result;
}

function plant(path: string, mtimeMs: number, content = ""): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, mtimeMs / 1000, mtimeMs / 1000);
}

async function pass(repo: string, root: string, now: number, host: string, start: number, deps: Deps = {}) {
  const rows: Array<Record<string, unknown>> = [];
  await maintenance.runRepositoryMaintenance(repo, join(root, "state", `maintenance-${host}.json`), policy, (_step, fields) => rows.push(fields), {
    clock: fixedClock(now), random: () => 0, hostname: () => host, listProcesses: () => [],
    context: () => ({ activeLanes: 0, disk: "healthy" }),
    survey: async () => ({ readable: true, looseCount: 6000, looseBytes: 12000, gcLog: null, activeLanes: 0, disk: "healthy" }),
    run: async () => ({ ok: true, stdout: "" }),
    readStart: () => start, readDaemonStart: () => start + 60000, ...deps,
  } as Parameters<typeof maintenance.runRepositoryMaintenance>[4]);
  return rows.at(-1) ?? {};
}

/** A store after `host`'s last pass, with the lock and the temporary pack left under it. */
async function storeLeftBy(root: string, host: string, kind: string) {
  // No seed commit: it can start a detached git maintenance that takes the lock planted here.
  const store = gitRepo({ kind: `replaced-container-${kind}`, seedCommit: false });
  const gitDir = join(store.dir, ".git");
  await pass(store.dir, root, OLD_LAST_PASS, host, OLD_START);
  const receipt = join(gitDir, maintenance.BOOT_RECEIPT_DIR, host);
  plant(receipt, OLD_LAST_PASS, readFileSync(receipt, "utf8"));
  plant(join(gitDir, LOCK), LOCK_TIME);
  plant(join(gitDir, PACK), LOCK_TIME);
  return store.dir;
}

const present = (repo: string): string[] => [LOCK, PACK].filter((rel) => existsSync(join(repo, ".git", rel)));

async function assertHeld(repo: string, root: string, message: string): Promise<void> {
  // Each check is a first pass: a state file from an earlier one would make this one wait its turn.
  rmSync(join(root, "state", `maintenance-${NEW_HOST}.json`), { force: true });
  const row = await pass(repo, root, NOW, NEW_HOST, NEW_START);
  assert.deepEqual(present(repo), [LOCK, PACK], message);
  assert.match((row.leftovers_kept as string[]).join("\n"), /maintenance\.lock: mtime .* does not predate daemon start/, message);
}

test("W1-T19161 criterion 1: a lock left under a container the recycle removed is cleared while its receipt is fresh", async (t) => {
  const root = instance(t);
  const repo = await storeLeftBy(root, OLD_HOST, "removed");
  const result = recycle(root);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const row = await pass(repo, root, NOW, NEW_HOST, NEW_START);
  assert.deepEqual([...row.leftovers_reclaimed as string[]].sort(), [LOCK, PACK]);
  assert.deepEqual(present(repo), []);
});

test("W1-T19161 criterion 2: the fresh receipt of another live instance still keeps the lock", async (t) => {
  const root = instance(t);
  const other = await storeLeftBy(root, "0123456789ab", "other");
  assert.equal(recycle(root).status, 0);
  await assertHeld(other, root, "the recycle removed this instance's container, not the other one");
});

test("W1-T19161 criterion 3: a container is listed only after docker removed it, so an overlapping one still keeps the lock", async (t) => {
  const root = instance(t);
  const repo = await storeLeftBy(root, OLD_HOST, "overlap");
  await assertHeld(repo, root, "nothing says the old container is gone");
  assert.notEqual(recycle(root, { rmExit: 1 }).status, 0, "a failed docker rm ends the recycle");
  assert.deepEqual(listed(root), []);
  await assertHeld(repo, root, "docker rm failed");
  assert.equal(recycle(root).status, 0);
  assert.equal(readFileSync(join(root, "listed-before-rm"), "utf8"), "", "the id is not listed before docker rm");
  assert.deepEqual(listed(root), [OLD_ID]);
});

test("W1-T19161 criterion 4: a live git process keeps the lock of a removed container", async (t) => {
  const root = instance(t);
  const repo = await storeLeftBy(root, OLD_HOST, "live");
  writeFileSync(listOf(root), `${OLD_ID}\n`);
  const row = await pass(repo, root, NOW, NEW_HOST, NEW_START,
    { listProcesses: () => [{ pid: 77, args: "/usr/lib/git-core/git maintenance run --auto --quiet" }] });
  assert.deepEqual(present(repo), [LOCK, PACK]);
  assert.match((row.leftovers_kept as string[]).join("\n"), /live git process 77/);
});

test("W1-T19161: the recycle keeps earlier ids, records no unreadable id, and is never stopped by its list", (t) => {
  const root = instance(t);
  const earlier = Array.from({ length: 250 }, (_, i) => i.toString(16).padStart(64, "a"));
  writeFileSync(listOf(root), `${earlier.join("\n")}\n`);
  assert.equal(recycle(root).status, 0);
  assert.deepEqual(listed(root), [...earlier.slice(-199), OLD_ID]);
  assert.equal(recycle(root, { id: "" }).status, 0);
  assert.equal(listed(root).at(-1), OLD_ID, "an unreadable id adds nothing");

  const blocked = instance(t);
  mkdirSync(listOf(blocked));
  const result = recycle(blocked);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /could not record the removed container/);
  assert.deepEqual(readdirSync(join(blocked, "state")).filter((name) => /^removed-containers\./.test(name)), [], "no half-written list stays");
});

test("W1-T19161: a list that is missing, unreadable or malformed proves no container gone", (t) => {
  const root = instance(t);
  const state = join(root, "state");
  assert.equal(maintenance.removedContainerCheck(state)(OLD_HOST), false, "missing");
  writeFileSync(listOf(root), `${OLD_HOST}\n${OLD_ID}x\n\n`);
  assert.equal(maintenance.removedContainerCheck(state)(OLD_HOST), false, "only whole ids count");
  writeFileSync(listOf(root), `${OLD_ID}\n`);
  const removed = maintenance.removedContainerCheck(state);
  assert.equal(removed(OLD_HOST), true);
  for (const host of ["", "9", "96bf579a9fa", NEW_HOST, "written-host"]) assert.equal(removed(host), false, `host ${host}`);
  rmSync(listOf(root));
  mkdirSync(listOf(root));
  assert.equal(maintenance.removedContainerCheck(state)(OLD_HOST), false, "unreadable");
});
