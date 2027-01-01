/**
 * src/lib/serve-slots.ts (arch-phase3-design.md §2, P3-05): the next serve generation is checked out
 * and installed in the INACTIVE slot before any swap, so a lockfile merge never costs serving time.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listProcesses, reclaimStaleGitLocks, type StaleLockReclaimOptions } from "#src/lib/git-lock-reclaim.js";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import { createSlotPreparer, linkTree, prepareSlotDeps, runCommand, type RunCommand } from "#src/lib/serve-slots.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function slotDir(lock: string, installed?: { marker: boolean }): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slot-`));
  writeFileSync(join(dir, "package.json"), '{"name":"slot"}\n');
  writeFileSync(join(dir, "package-lock.json"), lock);
  if (installed) {
    mkdirSync(join(dir, "node_modules", "pkg", "dist"), { recursive: true });
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "dist", "index.js"), "export {};\n");
    symlinkSync("../pkg/dist/index.js", join(dir, "node_modules", ".bin", "pkg"));
    if (installed.marker) writeFileSync(installHashMarkerPath(dir), hashInstallInputs(dir));
  }
  return dir;
}

/** The real runner, except that an `npm` call is recorded and answered without touching the network. */
function recordingRun(calls: string[], npm: (cwd: string) => void = (cwd) => {
  mkdirSync(join(cwd, "node_modules", "fresh"), { recursive: true });
}): RunCommand {
  return async (command, args, cwd) => {
    calls.push(`${command} ${args.join(" ")} @${cwd}`);
    if (command !== "npm") return runCommand(command, args, cwd);
    npm(cwd);
    return "";
  };
}

test("a slot whose lockfile hash matches reuses node_modules without npm ci", async () => {
  const active = slotDir("lock-1", { marker: true });
  const slot = slotDir("lock-1", { marker: true });
  const calls: string[] = [];
  assert.equal(await prepareSlotDeps(slot, active, recordingRun(calls)), "reused");
  assert.deepEqual(calls, [], "nothing ran: the install already matches");
  assert.ok(existsSync(join(slot, "node_modules", "pkg", "dist", "index.js")));
});

test("a changed lockfile runs npm ci in the inactive slot only", async () => {
  const active = slotDir("lock-1", { marker: true });
  const slot = slotDir("lock-2", { marker: false });
  const activeMarker = readFileSync(installHashMarkerPath(active), "utf8");
  const calls: string[] = [];
  assert.equal(await prepareSlotDeps(slot, active, recordingRun(calls)), "installed");
  assert.deepEqual(calls.filter((c) => c.startsWith("npm")), [`npm ci --no-audit --no-fund @${slot}`], "npm ci ran once, in the inactive slot");
  assert.equal(readFileSync(installHashMarkerPath(slot), "utf8"), hashInstallInputs(slot), "the slot now reads as fresh to serve's own install gate");
  assert.equal(readFileSync(installHashMarkerPath(active), "utf8"), activeMarker, "the serving slot was not touched");
  assert.ok(existsSync(join(active, "node_modules", "pkg", "dist", "index.js")));
});

test("a slot with the active slot's lockfile is hard-linked from it, never symlinked", async () => {
  const active = slotDir("lock-1", { marker: true });
  const slot = slotDir("lock-1");
  const calls: string[] = [];
  assert.equal(await prepareSlotDeps(slot, active, recordingRun(calls)), "linked");
  assert.ok(!calls.some((c) => c.startsWith("npm")), "no install when the hashes match");
  const file = join("node_modules", "pkg", "dist", "index.js");
  assert.equal(statSync(join(slot, file)).ino, statSync(join(active, file)).ino, "the file is a hard link: no copy, no extra disk");
  assert.equal(lstatSync(join(slot, "node_modules")).isSymbolicLink(), false, "a real tree, which ensureInstallFresh accepts");
  assert.equal(readlinkSync(join(slot, "node_modules", ".bin", "pkg")), "../pkg/dist/index.js", "bin links keep their relative targets");
  assert.notEqual(statSync(installHashMarkerPath(slot)).ino, statSync(installHashMarkerPath(active)).ino, "the marker is replaced, so a later write never reaches the other slot");
});

test("the in-process link is the fallback when cp cannot hard-link", async () => {
  const active = slotDir("lock-1", { marker: true });
  const slot = slotDir("lock-1");
  const calls: string[] = [];
  const noCp: RunCommand = async (command, args, cwd) => {
    calls.push(command);
    if (command === "cp") throw new Error("cp: illegal option -- l");
    return runCommand(command, args, cwd);
  };
  assert.equal(await prepareSlotDeps(slot, active, noCp), "linked");
  assert.ok(calls.includes("cp"));
  const file = join("node_modules", "pkg", "dist", "index.js");
  assert.equal(statSync(join(slot, file)).ino, statSync(join(active, file)).ino);
});

test("a slot on another mount than the active one installs when neither link can cross it", async () => {
  const active = slotDir("lock-1", { marker: true });
  const slot = slotDir("lock-1");
  const calls: string[] = [];
  const noCp: RunCommand = async (command, args, cwd) => {
    if (command === "cp") throw new Error("cp: cannot create hard link: Invalid cross-device link");
    return recordingRun(calls)(command, args, cwd);
  };
  const crossDevice = (): void => {
    throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
  };
  assert.equal(await prepareSlotDeps(slot, active, noCp, crossDevice), "installed");
  assert.deepEqual(calls.filter((c) => c.startsWith("npm")), [`npm ci --no-audit --no-fund @${slot}`]);
  assert.equal(readFileSync(installHashMarkerPath(slot), "utf8"), hashInstallInputs(slot));
});

test("linkTree mirrors directories, files and symlinks", () => {
  const from = slotDir("x", { marker: false });
  const to = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}link-`)), "nm");
  linkTree(join(from, "node_modules"), to);
  assert.ok(lstatSync(join(to, ".bin", "pkg")).isSymbolicLink());
  assert.equal(readFileSync(join(to, "pkg", "dist", "index.js"), "utf8"), "export {};\n");
});

test("the slot preparer checks out origin's newest main in the slot that is not serving", async () => {
  const origin = gitRepo({ kind: "slots-origin" });
  writeFileSync(join(origin.dir, "package.json"), '{"name":"slot"}\n');
  writeFileSync(join(origin.dir, "package-lock.json"), "lock-1");
  writeFileSync(join(origin.dir, "VERSION"), "1\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "v1");
  const serving = gitRepo({ kind: "slots-serving", cloneFrom: origin.dir });
  mkdirSync(join(serving.dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(serving.dir, "node_modules", "pkg", "index.js"), "1");
  writeFileSync(installHashMarkerPath(serving.dir), hashInstallInputs(serving.dir));
  const gensDir = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gens-`)), "gens");
  const calls: string[] = [];
  const prepare = createSlotPreparer({ repoDir: serving.dir, gensDir, run: recordingRun(calls, () => assert.fail("no npm: every lockfile matches")) });

  writeFileSync(join(origin.dir, "VERSION"), "2\n");
  origin.git("commit", "--quiet", "-am", "v2");
  const first = await prepare(serving.dir);
  assert.equal(first.sha, origin.git("rev-parse", "HEAD"), "the newest main, fetched");
  assert.equal(first.dir, join(gensDir, "a"));
  assert.equal(first.deps, "linked");
  assert.equal(readFileSync(join(first.dir, "VERSION"), "utf8"), "2\n");
  assert.equal(serving.git("rev-parse", "HEAD"), origin.git("rev-parse", "HEAD~1"), "the serving checkout itself never moves");

  writeFileSync(join(origin.dir, "VERSION"), "3\n");
  origin.git("commit", "--quiet", "-am", "v3");
  const second = await prepare(first.dir);
  assert.equal(second.dir, join(gensDir, "b"), "never the slot that is serving");
  assert.equal(readFileSync(join(second.dir, "VERSION"), "utf8"), "3\n");

  writeFileSync(join(first.dir, "VERSION"), "local edit");
  writeFileSync(join(origin.dir, "VERSION"), "4\n");
  origin.git("commit", "--quiet", "-am", "v4");
  const third = await prepare(second.dir);
  assert.equal(third.dir, first.dir, "the two slots alternate, so disk holds two, ever");
  assert.equal(third.deps, "reused");
  assert.equal(readFileSync(join(third.dir, "VERSION"), "utf8"), "4\n", "a reused slot is reset to the target, local edits and all");
  assert.equal(calls.filter((c) => c.includes("worktree add")).length, 2, "each slot is created once and then reused");
});

test("a failing command rejects with what it printed", async () => {
  await assert.rejects(runCommand("git", ["-C", join(tmpdir(), "rmd-no-such-dir-at-all"), "status"], tmpdir()), /git -C .* status failed in/);
});

/** An origin with one commit, a serving clone of it with a fresh install, and an empty gens dir. */
function slotsFixture(lockReclaim?: StaleLockReclaimOptions): { origin: ReturnType<typeof gitRepo>; serving: ReturnType<typeof gitRepo>; gensDir: string; calls: string[]; steps: Array<{ step: string; extra?: Record<string, unknown> }>; prepare: ReturnType<typeof createSlotPreparer> } {
  const origin = gitRepo({ kind: "slots-origin" });
  writeFileSync(join(origin.dir, "package.json"), '{"name":"slot"}\n');
  writeFileSync(join(origin.dir, "package-lock.json"), "lock-1");
  writeFileSync(join(origin.dir, "VERSION"), "1\n");
  origin.git("add", "-A");
  origin.git("commit", "--quiet", "-m", "v1");
  const serving = gitRepo({ kind: "slots-serving", cloneFrom: origin.dir });
  mkdirSync(join(serving.dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(serving.dir, "node_modules", "pkg", "index.js"), "1");
  writeFileSync(installHashMarkerPath(serving.dir), hashInstallInputs(serving.dir));
  const gensDir = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gens-`)), "gens");
  const steps: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const calls: string[] = [];
  const prepare = createSlotPreparer({ repoDir: serving.dir, gensDir, run: recordingRun(calls), log: (step, extra) => steps.push({ step, extra }), lockReclaim });
  return { origin, serving, gensDir, calls, steps, prepare };
}

function bump(origin: ReturnType<typeof gitRepo>, version: string): string {
  writeFileSync(join(origin.dir, "VERSION"), `${version}\n`);
  origin.git("commit", "--quiet", "-am", `v${version}`);
  return origin.git("rev-parse", "HEAD");
}

test("W1-T20525 criterion 1: a named target sha is checked out and reported after main advances", async () => {
  const { origin, serving, steps, calls, prepare } = slotsFixture();
  const target = bump(origin, "2");
  const newest = bump(origin, "3");
  const first = await prepare(serving.dir, target);
  assert.equal(first.sha, target);
  assert.equal(serving.git("-C", first.dir, "rev-parse", "HEAD"), target);
  assert.equal(readFileSync(join(first.dir, "VERSION"), "utf8"), "2\n");
  assert.equal(serving.git("rev-parse", "refs/remotes/origin/main"), newest, "main was still fetched");
  assert.equal(steps.find((s) => s.step === "serve.slot_prepare")?.extra?.sha, target);
  writeFileSync(join(first.dir, "VERSION"), "local edit");
  bump(origin, "4");
  const reused = await prepare(serving.dir, target.toUpperCase());
  assert.equal(reused.dir, first.dir);
  assert.equal(reused.sha, target);
  assert.equal(serving.git("-C", reused.dir, "rev-parse", "HEAD"), target);
  assert.equal(readFileSync(join(reused.dir, "VERSION"), "utf8"), "2\n");
  assert.ok(calls.some((c) => c.includes(`checkout --quiet --detach --force ${target}`)));
  assert.ok(calls.some((c) => c.includes(`reset --quiet --hard ${target}`)));
});

test("W1-T20525 criterion 2: a malformed or unresolvable target sha rejects before any checkout", async () => {
  const { origin, serving, calls, prepare } = slotsFixture();
  const target = bump(origin, "2");
  const slot = await prepare(serving.dir);
  writeFileSync(join(slot.dir, "VERSION"), "keep local edit");
  bump(origin, "3");
  const malformed = ["", "main", "HEAD", target.slice(0, 12), `${target}0`, "g".repeat(40), `${target}\n`, "--help"];
  for (const bad of [...malformed, "0".repeat(40), origin.git("rev-parse", "HEAD:VERSION")]) {
    calls.length = 0;
    await assert.rejects(prepare(serving.dir, bad), malformed.includes(bad) ? /target sha.*40-hex/i : /rev-parse.*failed/);
    assert.ok(!calls.some((c) => / checkout | reset | worktree add /.test(c)), `no checkout for ${JSON.stringify(bad)}`);
    assert.equal(serving.git("-C", slot.dir, "rev-parse", "HEAD"), slot.sha);
    assert.equal(readFileSync(join(slot.dir, "VERSION"), "utf8"), "keep local edit");
  }
  assert.ok(calls.some((c) => c.includes(" fetch ")), "an unresolvable full sha still fetches before resolving");
});

test("W1-T20525 criterion 3: a preparer with no target still checks out origin's newest main", async () => {
  const { origin, serving, prepare } = slotsFixture();
  const firstSha = bump(origin, "2");
  const first = await prepare(serving.dir);
  assert.equal(first.sha, firstSha);
  const newest = bump(origin, "3");
  const second = await prepare(first.dir);
  assert.equal(second.sha, newest);
  assert.equal(serving.git("-C", second.dir, "rev-parse", "HEAD"), newest);
  assert.equal(readFileSync(join(second.dir, "VERSION"), "utf8"), "3\n");
});

test("a slot whose git link points at a pruned admin dir is recreated and the prepare succeeds", async () => {
  const { origin, serving, gensDir, steps, prepare } = slotsFixture();
  bump(origin, "2");
  const first = await prepare(serving.dir);
  assert.equal(first.dir, join(gensDir, "a"));
  rmSync(join(serving.dir, ".git", "worktrees", "a"), { recursive: true, force: true });
  assert.match(readFileSync(join(first.dir, ".git"), "utf8"), /gitdir: .*worktrees\/a/, "the slot still carries its now-dangling link");
  let probeDetail = "";
  await assert.rejects(runCommand("git", ["-C", first.dir, "rev-parse", "--git-dir"], first.dir), (error: unknown) => {
    assert.ok(error instanceof Error);
    probeDetail = error.message;
    return true;
  });
  const sha = bump(origin, "3");
  const again = await prepare(join(gensDir, "b"));
  assert.equal(again.dir, first.dir);
  assert.equal(again.sha, sha);
  assert.equal(readFileSync(join(again.dir, "VERSION"), "utf8"), "3\n", "the recreated slot is at the newest main");
  assert.equal(serving.git("-C", again.dir, "rev-parse", "HEAD"), sha);
  const last = steps.filter((s) => s.step === "serve.slot_prepare").at(-1);
  assert.equal(last?.extra?.path, "recreated");
  assert.equal(last?.extra?.reason, "dangling_git_link");
  assert.equal(last?.extra?.detail, probeDetail, "the failed probe's complete diagnostic is preserved across Git versions");
});

test("a slot that is a worktree of a different clone is recreated in the serve clone", async () => {
  const { origin, serving, gensDir, steps, prepare } = slotsFixture();
  const sha = bump(origin, "2");
  const other = gitRepo({ kind: "slots-other", cloneFrom: origin.dir });
  mkdirSync(gensDir, { recursive: true });
  other.git("worktree", "add", "--quiet", "--detach", join(gensDir, "a"), sha);
  const slot = await prepare(serving.dir);
  assert.equal(slot.dir, join(gensDir, "a"));
  assert.equal(readFileSync(join(slot.dir, "VERSION"), "utf8"), "2\n");
  assert.ok(serving.git("worktree", "list", "--porcelain").includes(`worktree ${realpathSync(slot.dir)}`), "the slot now belongs to the serve clone");
  const last = steps.filter((s) => s.step === "serve.slot_prepare").at(-1);
  assert.deepEqual([last?.extra?.path, last?.extra?.reason], ["recreated", "foreign_worktree"]);
});

test("a healthy slot of the serve clone is reused and ledgered as reused", async () => {
  const { origin, serving, gensDir, steps, prepare } = slotsFixture();
  bump(origin, "2");
  await prepare(serving.dir);
  const marker = join(gensDir, "a", "untracked-keepsake");
  writeFileSync(marker, "kept");
  bump(origin, "3");
  const again = await prepare(join(gensDir, "b"));
  assert.equal(readFileSync(join(again.dir, "VERSION"), "utf8"), "3\n");
  assert.ok(existsSync(marker), "the slot dir was not removed and re-added");
  assert.deepEqual(steps.filter((s) => s.step === "serve.slot_prepare").map((s) => s.extra?.path), ["created", "reused"]);
});

const TWO_HOURS_MS = 2 * 60 * 60_000;

/** Write `content` at `path` under the serving clone's .git dir, its mtime `agoMs` in the past. */
function leftover(gitDir: string, path: string, agoMs: number, content = ""): string {
  const full = join(gitDir, path);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  const when = new Date(Date.now() - agoMs);
  utimesSync(full, when, when);
  return full;
}

const noGitRunning: StaleLockReclaimOptions = { listProcesses: async () => [{ pid: 1, args: "/sbin/init" }] };

test("a killed gc's stale maintenance.lock and another host's gc.pid are reclaimed before the slot fetch, and the event names them", async () => {
  const { origin, serving, steps, prepare } = slotsFixture(noGitRunning);
  const gitDir = join(serving.dir, ".git");
  const lock = leftover(gitDir, "objects/maintenance.lock", TWO_HOURS_MS);
  const pidFile = leftover(gitDir, "gc.pid", TWO_HOURS_MS, "2327 51b559d2fff2");
  const logLock = leftover(gitDir, "gc.log.lock", TWO_HOURS_MS);
  const sha = bump(origin, "2");
  const slot = await prepare(serving.dir);
  assert.equal(slot.sha, sha, "the fetch still ran after the reclaim");
  assert.ok(!existsSync(lock) && !existsSync(pidFile) && !existsSync(logLock), "every stale leftover is gone");
  const events = steps.filter((s) => s.step === "serve.slot_git_lock_reclaimed");
  assert.equal(events.length, 1, "ONE event per reclaim");
  const removed = events[0].extra?.removed as Array<{ path: string; age_ms: number; why: string }>;
  assert.deepEqual(removed.map((r) => r.path).sort(), ["gc.log.lock", "gc.pid", "objects/maintenance.lock"]);
  assert.ok(removed.every((r) => r.age_ms >= TWO_HOURS_MS - 60_000), "each removal carries its age");
  assert.match(removed.find((r) => r.path === "gc.pid")?.why ?? "", /pid 2327 on host 51b559d2fff2, not this host/);
});

test("a fresh maintenance lock is kept while a stale gc.log beside it is removed", async () => {
  const { origin, serving, steps, prepare } = slotsFixture(noGitRunning);
  const gitDir = join(serving.dir, ".git");
  const fresh = leftover(gitDir, "objects/maintenance.lock", 60_000);
  const gcLog = leftover(gitDir, "gc.log", TWO_HOURS_MS, "warning: There are too many unreachable loose objects");
  bump(origin, "2");
  await prepare(serving.dir);
  assert.ok(existsSync(fresh), "a lock a live command may hold is never taken from it");
  assert.ok(!existsSync(gcLog), "a stale gc.log no longer suppresses automatic gc");
  const removed = steps.find((s) => s.step === "serve.slot_git_lock_reclaimed")?.extra?.removed as Array<{ path: string }>;
  assert.deepEqual(removed.map((r) => r.path), ["gc.log"]);
});

test("a stale ref lock left by a killed gc is removed so the slot fetch can update the ref", async () => {
  const { origin, serving, steps, prepare } = slotsFixture(noGitRunning);
  const refLock = leftover(join(serving.dir, ".git"), "refs/remotes/origin/main.lock", TWO_HOURS_MS);
  const sha = bump(origin, "2");
  const slot = await prepare(serving.dir);
  assert.equal(slot.sha, sha, "the fetch updated refs/remotes/origin/main");
  assert.ok(!existsSync(refLock));
  const removed = steps.find((s) => s.step === "serve.slot_git_lock_reclaimed")?.extra?.removed as Array<{ path: string }>;
  assert.deepEqual(removed.map((r) => r.path), [join("refs", "remotes", "origin", "main.lock")]);
});

test("no stale git lock is removed while a live git gc process exists, and the refusal is ledgered", async () => {
  const { origin, serving, steps, prepare } = slotsFixture({ listProcesses: async () => [{ pid: 4242, args: "git gc --auto --quiet" }] });
  const lock = leftover(join(serving.dir, ".git"), "objects/maintenance.lock", TWO_HOURS_MS);
  bump(origin, "2");
  await prepare(serving.dir);
  assert.ok(existsSync(lock), "a live gc keeps its lock however old");
  assert.equal(steps.filter((s) => s.step === "serve.slot_git_lock_reclaimed").length, 0);
  const refused = steps.find((s) => s.step === "serve.slot_git_lock_reclaim_refused")?.extra;
  assert.deepEqual(refused?.paths, ["objects/maintenance.lock"]);
  assert.match(String(refused?.reason), /live git maintenance process 4242: git gc --auto/);
});

test("a stale gc.pid naming a live git process on this host is kept", async () => {
  const { origin, serving, steps, prepare } = slotsFixture({ hostname: () => "this-host", listProcesses: async () => [{ pid: 4242, args: "/usr/bin/git fetch origin" }] });
  const pidFile = leftover(join(serving.dir, ".git"), "gc.pid", TWO_HOURS_MS, "4242 this-host");
  bump(origin, "2");
  await prepare(serving.dir);
  assert.ok(existsSync(pidFile));
  assert.match(String(steps.find((s) => s.step === "serve.slot_git_lock_reclaim_refused")?.extra?.reason), /gc\.pid names live git process 4242 on this host/);
});

test("a stale gc.pid on this host whose pid is not a live git process is reclaimed", async () => {
  const { origin, serving, steps, prepare } = slotsFixture({ hostname: () => "this-host", listProcesses: async () => [{ pid: 4242, args: "node serve.js" }] });
  const pidFile = leftover(join(serving.dir, ".git"), "gc.pid", TWO_HOURS_MS, "4242 this-host");
  bump(origin, "2");
  await prepare(serving.dir);
  assert.ok(!existsSync(pidFile));
  const removed = steps.find((s) => s.step === "serve.slot_git_lock_reclaimed")?.extra?.removed as Array<{ why: string }>;
  assert.match(removed[0].why, /gc\.pid names pid 4242, not a live git process/);
});

test("stale git locks are kept when the process list cannot be read", async () => {
  const { origin, serving, steps, prepare } = slotsFixture({ listProcesses: async () => Promise.reject(new Error("spawn ps ENOENT")) });
  const lock = leftover(join(serving.dir, ".git"), "objects/maintenance.lock", TWO_HOURS_MS);
  const sha = bump(origin, "2");
  assert.equal((await prepare(serving.dir)).sha, sha, "a refused reclaim never blocks the prepare");
  assert.ok(existsSync(lock));
  assert.match(String(steps.find((s) => s.step === "serve.slot_git_lock_reclaim_refused")?.extra?.reason), /process list unavailable.*spawn ps ENOENT/);
});

test("a stale git lock that cannot be removed is ledgered as failed and the prepare continues", async () => {
  const { origin, serving, steps, prepare } = slotsFixture({ ...noGitRunning, remove: async () => Promise.reject(new Error("EACCES: permission denied")) });
  leftover(join(serving.dir, ".git"), "gc.log.lock", TWO_HOURS_MS);
  const sha = bump(origin, "2");
  assert.equal((await prepare(serving.dir)).sha, sha);
  const event = steps.find((s) => s.step === "serve.slot_git_lock_reclaimed")?.extra;
  assert.deepEqual(event?.removed, []);
  assert.deepEqual(event?.failed, [{ path: "gc.log.lock", error: "EACCES: permission denied" }]);
});

test("the git lock reclaimer's real process list includes this process", async () => {
  const processes = await listProcesses();
  assert.ok(processes.length > 1, "ps listed more than one process");
  assert.ok(processes.some((entry) => entry.pid === process.pid && entry.args.length > 0), "and this test's own pid among them");
});

test("a git dir with no refs and an unreadable gc.pid is reclaimed from without throwing", async () => {
  const gitDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}gitdir-`));
  mkdirSync(join(gitDir, "gc.pid"));
  const when = new Date(Date.now() - TWO_HOURS_MS);
  utimesSync(join(gitDir, "gc.pid"), when, when);
  const result = await reclaimStaleGitLocks(gitDir, noGitRunning);
  assert.deepEqual(result.removed, [], "no refs dir and a gc.pid that reads as nothing: no crash, no removal");
  assert.deepEqual(result.failed?.map((f) => f.path), ["gc.pid"], "the attempt is reported, not swallowed");
});
