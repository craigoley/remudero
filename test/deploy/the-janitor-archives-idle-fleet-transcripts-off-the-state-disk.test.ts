/**
 * Runs the real Azure janitor (deploy/rmd-host-cleanup.sh) over fixture fleet Claude stores (W1-T15017): with an
 * archive root named, idle transcripts are copied to another disk, verified, listed in a private MANIFEST and only then
 * removed, under the writer lock's exclusive claim, and the active and older stores each keep their own history.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { age, enrollTranscriptStore, fixture, run, SCRIPT, type Fixture } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";
import { fixedClock } from "#src/lib/clock.js";
import { parseHeartbeatPayload, runHostResourcePassAsync } from "#src/lib/host-resource-gardener.js";

assert.ok(existsSync(join(REPO_ROOT, SCRIPT)), "the janitor under test exists");

const DAY = 24;
const QUIET = { RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_AGENT_SCRATCH: "" };
const LOCK = ".rmd-transcript-writers.lock";

function put(path: string, body: string): string {
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path;
}
interface World {
  fx: Fixture;
  active: string;
  older: string;
  archive: string;
  cgroups: string;
  shims: string;
  env: Record<string, string>;
  /** A transcript `hours` idle in the store (`active` or `older`). */
  session(store: "active" | "older", name: string, hours: number, body?: string): string;
  enroll(store: "active" | "older"): void;
}
/** The two stores at their default places under the fixture home, an archive root on its own fake disk, and
 *  one empty protected writer cgroup. Disks: archive 2 (FAKE_ARCH_FSID), scratch 3, everything else the state disk, 1. */
function world(): World {
  const fx = fixture();
  const active = join(fx.home, ".claude/fleet-auth/claude");
  const older = join(fx.home, ".claude-fleet");
  const archive = join(fx.root, "offdisk/archive");
  const scratchDisk = join(fx.root, "scratch-disk");
  const cgroups = join(fx.root, "cg/writers");
  const shims = join(fx.root, "shims");
  for (const d of [join(active, "projects"), join(older, "projects"), scratchDisk, shims, join(fx.root, "offdisk"), join(cgroups, "child")]) mkdirSync(d, { recursive: true });
  for (const p of [join(cgroups, "cgroup.procs"), join(cgroups, "child/cgroup.procs")]) writeFileSync(p, "");
  const fsid = join(fx.root, "bin/fsid-disks");
  writeFileSync(fsid, [
    "#!/usr/bin/env bash",
    `case "$1" in "${join(fx.root, "offdisk")}"*) echo "\${FAKE_ARCH_FSID:-2}" ;;`,
    `  "${scratchDisk}"*) echo 3 ;; "${join(fx.home)}"*) echo "\${FAKE_HOME_FSID:-1}" ;; *) echo 1 ;; esac`,
  ].join("\n") + "\n", { mode: 0o755 });
  const bootIdFile = put(join(fx.root, "boot-id"), "12345678-abcd-1234-abcd-123456789abc\n");
  const enrolled = enrollTranscriptStore(fx, active);
  rmSync(enrolled.lock, { force: true }); rmSync(enrolled.pin, { force: true }); // each test enrolls the stores it wants
  const env = {
    ...QUIET,
    RMD_CLEANUP_BOOT_ID_FILE: bootIdFile,
    ...enrolled.env,
    PATH: `${shims}:${enrolled.env.PATH}`,
    RMD_CLEANUP_FSID: fsid,
    RMD_SCRATCH_ROOT: scratchDisk,
    RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: archive,
    RMD_CLEANUP_CLAUDE_WRITER_CGROUPS: cgroups,
  };
  const dirs = { active, older };
  return {
    fx, active, older, archive, cgroups, shims, env,
    session: (store, name, hours, body = `{"session":"${name}"}\n`) => {
      const p = put(join(dirs[store], "projects/-home-node-run-a", `${name}.jsonl`), body);
      age(p, hours);
      return p;
    },
    enroll: store => { enrollTranscriptStore(fx, dirs[store], { archiveRoot: archive, label: store, bootIdFile }); },
  };
}
function withWorld(body: (w: World) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const w = world();
    try { await body(w); } finally { rmSync(w.fx.root, { recursive: true, force: true }); }
  };
}
function shim(w: World, name: string, body: string): void {
  writeFileSync(join(w.shims, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}
const probeShared = (lock: string): string =>
  `perl -MFcntl=:flock -e 'open(F, "<", $ARGV[0]) or exit 2; exit(flock(F, LOCK_SH | LOCK_NB) ? 0 : 1)' "${lock}"`;
function go(w: World, extra: Record<string, string> = {}) {
  const r = run(w.fx, { ...w.env, ...extra });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  return r;
}
const manifest = (w: World, store: "active" | "older"): string[] => {
  const p = join(w.archive, store, "MANIFEST");
  return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean) : [];
};
const archived = (lines: string[]): string[][] => lines.filter(l => l.startsWith("ARCHIVED\t")).map(l => l.split("\t"));
const sha = (body: string): string => createHash("sha256").update(body).digest("hex");
const gapOf = (w: World, store: "active" | "older"): number => Number(readFileSync(join(w.archive, store, "resume-gap"), "utf8"));
/** Resume a transcript: append to it now, as the CLI does when a session is resumed. */
const resume = (p: string): void => { const t = new Date(); writeFileSync(p, readFileSync(p, "utf8") + '{"resumed":true}\n'); utimesSync(p, t, t); };

test("W1-T18585 criterion 1: a full pass logs its fleet-transcript mode and device IDs once", withWorld(w => {
  const cases: [Record<string, string>, string, string, string][] = [
    [{}, "archive", "7", "0:2"],
    [{ RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS: "0" }, "archive", "0", "0:2"],
    [{ RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: "" }, "delete", "7", "none"],
    [{ RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: "", RMD_CLEANUP_CLAUDE_FLEET_TRANSCRIPT_DAYS: "0" }, "off", "0", "none"],
  ];
  for (const [env, mode, days, archive] of cases) {
    const result = go(w, env);
    assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("rmd-host-cleanup: fleet-transcripts ")), [
      `rmd-host-cleanup: fleet-transcripts mode=${mode} transcript_days=${days} store_dev=0:1 archive_dev=${archive} state_dev=0:1 scratch_dev=0:3`,
    ]);
  }
  const unknown = go(w, { RMD_CLEANUP_FSID: "false" });
  assert.ok(unknown.stdout.includes("fleet-transcripts mode=archive transcript_days=7 store_dev=unknown archive_dev=unknown state_dev=unknown scratch_dev=unknown"));
  const native = go(w, { RMD_CLEANUP_FSID: "", RMD_CLEANUP_STATE_DISK: w.fx.root });
  const nativeDev = execFileSync("stat", [process.platform === "darwin" ? "-f" : "-c", "%Hd:%Ld", w.active], { encoding: "utf8" }).trim();
  assert.ok(native.stdout.includes(`fleet-transcripts mode=archive transcript_days=7 store_dev=${nativeDev} archive_dev=${nativeDev} state_dev=${nativeDev} scratch_dev=${nativeDev}`));
  assert.equal(go(w, { RMD_CLEANUP_ONLY_TMP: "1" }).stdout.includes("fleet-transcripts mode="), false);
}));

test("W1-T18585 criterion 4: an archive pass still moves the same idle files and logs the same ARCHIVE and reclaim-total lines", withWorld(w => {
  w.enroll("active");
  const body = '{"session":"idle"}\n';
  const idle = w.session("active", "idle", 20 * DAY, body);
  const bytes = statSync(idle).blocks * 512;
  const fresh = w.session("active", "fresh", 2 * DAY);
  const dest = join(w.archive, "active/files/-home-node-run-a/idle.jsonl");
  const result = go(w);
  assert.equal(existsSync(idle), false, result.stdout);
  assert.equal(existsSync(fresh), true);
  assert.equal(readFileSync(dest, "utf8"), body);
  assert.deepEqual(archived(manifest(w, "active")).map(row => row[4]), ["-home-node-run-a/idle.jsonl"]);
  assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("ARCHIVE ")), [`ARCHIVE ${idle} -> ${dest}: fleet Claude transcript idle past its active window`]);
  assert.deepEqual(result.stdout.split("\n").filter(line => line.startsWith("rmd-host-cleanup: reclaim-total ")), [
    `rmd-host-cleanup: reclaim-total claude-fleet-archive ${join(w.active, "projects")}: reclaimed 0 MB (${bytes} bytes) in 1 entries`,
  ]);
  assert.ok(result.stdout.includes("fleet-transcripts mode=archive transcript_days=7 store_dev=0:1 archive_dev=0:2 state_dev=0:1 scratch_dev=0:3"));
}));

test("W1-T18585 criterion 5: a dry run's fleet-transcripts line is never published as a janitor pass", withWorld(async w => {
  w.enroll("active");
  const idle = w.session("active", "dry-idle", 20 * DAY);
  const dry = go(w, { DRY_RUN: "1" });
  assert.ok(dry.stdout.includes("fleet-transcripts mode=archive"));
  assert.equal(existsSync(idle), true);
  const log = join(w.fx.root, "host-cleanup.log");
  const rows: Record<string, unknown>[] = [];
  const publish = async (output: string) => {
    writeFileSync(log, output);
    const beat = runBeat({ env: { RMD_JANITOR_LOGS: log }, stateFiles: { "heartbeat-count.txt": "1\n" } });
    assert.equal(beat.status, 0, beat.stderr);
    const fields = parseHeartbeatPayload(beat.published);
    await runHostResourcePassAsync({
      stateDir: join(w.fx.root, "gardener-state"), clock: fixedClock(Date.parse(fields.beat_ts)),
      readHeartbeats: async () => [{ host: "azure", payload: beat.published }], planOrigins: () => [],
      log: (step, row) => { if (step === "host_resource.janitor_pass") rows.push(row!); },
    });
    return fields;
  };
  const absent = await publish(dry.stdout);
  assert.equal(absent.janitor_last_ts, "unknown");
  assert.equal(absent.janitor_fleet_mode, undefined);
  assert.equal(rows.length, 0);
  const applied = go(w).stdout;
  const laterDry = go(w, { DRY_RUN: "1", RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: "" }).stdout;
  const fields = await publish(applied + laterDry);
  assert.equal(fields.janitor_fleet_mode, "archive", "the later delete-mode dry run cannot replace the completed pass");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fleet_mode, "archive");
  assert.deepEqual(rows[0].fleet_devices, { store: "0:1", archive: "0:2", state: "0:1", scratch: "0:3" });
}));

test("W1-T18710 criterion 4: an enrolled idle transcript still archives as before; W1-T15017 criterion 1: an idle fleet transcript under verified writer exclusion is copied to another disk, verified, listed in the MANIFEST, then removed", withWorld(w => {
  w.enroll("active");
  const body = '{"session":"idle-one"}\n'.repeat(40);
  const idle = w.session("active", "11111111-idle", 15 * DAY, body);
  const fresh = w.session("active", "22222222-fresh", 2 * DAY);
  const lock = join(w.active, LOCK);
  const log = join(w.fx.root, "rm-probe.log");
  const dest = join(w.archive, "active/files/-home-node-run-a/11111111-idle.jsonl");
  shim(w, "rm", `last="\${@: -1}"
if [ "$last" = "${idle}" ]; then
  echo "copy=$([ -f "${dest}" ] && cmp -s "${dest}" "${idle}" && echo same || echo missing) manifest=$(grep -c "ARCHIVED" "${join(w.archive, "active/MANIFEST")}") shared=$(${probeShared(lock)}; echo $?)" >> "${log}"
fi
PATH="$TEST_HOST_PATH" exec rm "$@"`);
  const dry = go(w, { DRY_RUN: "1" });
  assert.ok(existsSync(idle), "a dry run moves nothing");
  assert.ok(dry.stdout.includes(`DRYRUN would: archive ${idle} to ${dest}`), dry.stdout);
  assert.match(dry.stdout, /^rmd-host-cleanup: reclaim-total claude-fleet-archive .*: would reclaim \d+ MB \(\d+ bytes\) in 1 entries$/m);
  assert.deepEqual(readdirSync(join(w.archive, "active")), ["enrollment-receipt"], "a dry run writes nothing in the archive root");
  const r = go(w);
  assert.equal(existsSync(idle), false, r.stdout);
  assert.ok(existsSync(fresh), "a two-day-old transcript stays");
  assert.equal(readFileSync(dest, "utf8"), body, "the archived bytes are the original's");
  const rows = archived(manifest(w, "active"));
  assert.equal(rows.length, 1, manifest(w, "active").join("\n"));
  const [, , digest, size, rel, target, label] = rows[0];
  assert.deepEqual([digest, Number(size), rel, target, label], [sha(body), Buffer.byteLength(body), "-home-node-run-a/11111111-idle.jsonl", dest, "active"]);
  assert.equal(readFileSync(log, "utf8").trim(), "copy=same manifest=1 shared=1", "at removal the copy was verified, listed, and the writer claim still held");
  assert.equal(statSync(join(w.archive, "active/MANIFEST")).mode & 0o777, 0o600, "the manifest is private");
  assert.equal(statSync(join(w.archive, "active")).mode & 0o777, 0o700, "the store's receipt folder is private");
  assert.match(r.stdout, new RegExp(`^ARCHIVE ${idle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} -> `, "m"));
  assert.doesNotMatch(r.stdout, new RegExp(`^REMOVE ${idle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "m"), "archived, not deleted");
  assert.deepEqual(readdirSync(join(w.archive, "active/files/-home-node-run-a")), ["11111111-idle.jsonl"], "no partial copy is left");
}));

test("W1-T15017 criterion 2: the idle window is twice the largest measured resume gap and never under 14 days", withWorld(w => {
  w.enroll("active"); w.enroll("older");
  // No history: the floor. Ten days is past the old seven-day deletion and still kept; thirteen kept; fifteen goes.
  const ten = w.session("active", "ten", 10 * DAY), thirteen = w.session("active", "thirteen", 13 * DAY);
  const fifteen = w.session("active", "fifteen", 15 * DAY);
  go(w);
  assert.ok(existsSync(ten) && existsSync(thirteen), "under 14 days is never archived");
  assert.equal(existsSync(fifteen), false);
  assert.equal(gapOf(w, "active"), 0, "no resume has been observed yet");
  // Observed resumes: a 3-day one and a 12-day one. The window is twice the larger, 24 days.
  const small = w.session("active", "small-gap", 3 * DAY), big = w.session("active", "big-gap", 12 * DAY);
  go(w);
  assert.ok(existsSync(small) && existsSync(big), "both recorded and still idle under the floor");
  resume(small); resume(big);
  const twenty = w.session("active", "twenty", 20 * DAY), twentyFive = w.session("active", "twenty-five", 25 * DAY);
  go(w);
  const gap = gapOf(w, "active");
  assert.ok(gap >= 12 * 86400 && gap < 12 * 86400 + 600, `the largest gap is the 12-day resume, not ${gap}`);
  assert.ok(existsSync(twenty), "twenty days is inside twice the 12-day gap");
  assert.equal(existsSync(twentyFive), false, "twenty-five days is past it");
  assert.ok(existsSync(small) && existsSync(big), "the resumed transcripts are fresh again");
  // A tiny gap never lowers the window below the floor.
  const tinyW = world();
  try {
    tinyW.enroll("active");
    const tiny = tinyW.session("active", "tiny", 2);
    go(tinyW);
    resume(tiny);
    const t13 = tinyW.session("active", "t13", 13 * DAY), t15 = tinyW.session("active", "t15", 15 * DAY);
    go(tinyW);
    assert.ok(gapOf(tinyW, "active") < 600 + 2 * 3600);
    assert.ok(existsSync(t13), "twice a two-hour gap is still held to 14 days");
    assert.equal(existsSync(t15), false);
  } finally { rmSync(tinyW.fx.root, { recursive: true, force: true }); }
}));

test("W1-T18710 criterion 5: a relative archive root and one on the state disk are still refused and nothing moves; W1-T15017 criterion 3: an archive root on the state disk is refused and nothing moves", withWorld(w => {
  w.enroll("active");
  const idle = w.session("active", "idle", 20 * DAY);
  const alias = join(w.fx.root, "archive-link");
  symlinkSync(w.archive, alias);
  const refusals: [string, Record<string, string>, RegExp][] = [
    ["a symlink", { RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: alias }, /^REFUSE claude fleet archive: root .* is a symlink/m],
    ["the state disk", { FAKE_ARCH_FSID: "1" }, /^REFUSE claude fleet archive: root .* is on the state disk .*\(nothing moved\)$/m],
    ["scratch storage", { FAKE_ARCH_FSID: "3" }, /^REFUSE claude fleet archive: root .* is on scratch storage .*\(nothing moved\)$/m],
    ["a relative path", { RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: "relative/archive" }, /^REFUSE claude fleet archive: root 'relative\/archive' is not an absolute path/m],
  ];
  for (const [why, extra, pattern] of refusals) {
    const r = go(w, extra);
    assert.match(r.stdout, pattern, why + r.stdout);
    assert.ok(existsSync(idle), `${why}: the transcript stays`);
    assert.deepEqual(readdirSync(join(w.archive, "active")), ["enrollment-receipt"], `${why}: nothing was written there`);
    assert.equal(existsSync(join(w.active, "projects")), true);
  }
  // The store's own disk may not be the archive's, even when the archive is clear of the state disk.
  const same = go(w, { FAKE_HOME_FSID: "2" });
  assert.match(same.stdout, /^KEEP .*projects: the store shares a disk with the archive root$/m, same.stdout);
  assert.ok(existsSync(idle));
  // Control: the same store and file, with the archive on its own disk, is archived.
  const ok = go(w);
  assert.equal(existsSync(idle), false, ok.stdout);
  assert.equal(archived(manifest(w, "active")).length, 1);
}));

test("W1-T15017 criterion 4: a copy that does not verify leaves the original in place", withWorld(w => {
  w.enroll("active");
  const body = '{"session":"precious"}\n'.repeat(30);
  const idle = w.session("active", "precious", 20 * DAY, body);
  const cases: [string, string, RegExp][] = [
    ["a truncated copy", 'PATH="$TEST_HOST_PATH" cp "$@" || exit $?\ncase "${@: -1}" in *.partial.*) : > "${@: -1}" ;; esac', /did not verify against the original/],
    ["a failed copy", 'case "${@: -1}" in *.partial.*) exit 1 ;; esac\nPATH="$TEST_HOST_PATH" exec cp "$@"', /did not verify against the original/],
  ];
  for (const [why, script, expected] of cases) {
    shim(w, "cp", script);
    const r = go(w);
    assert.equal(readFileSync(idle, "utf8"), body, `${why}: the original is untouched`);
    assert.match(r.stdout, expected, why + r.stdout);
    assert.deepEqual(archived(manifest(w, "active")), [], `${why}: nothing was listed`);
    const left = readdirSync(join(w.archive, "active/files/-home-node-run-a"));
    assert.deepEqual(left, [], `${why}: no partial copy is kept`);
    assert.equal(lineCount(r.stdout, `ARCHIVE ${idle}`), 0, r.stdout);
  }
  rmSync(join(w.shims, "cp"));
  // A MANIFEST that cannot be written keeps the original too, and the unlisted copy goes.
  mkdirSync(join(w.archive, "active/MANIFEST"));
  const blocked = go(w);
  assert.equal(readFileSync(idle, "utf8"), body);
  assert.match(blocked.stdout, /the active archive MANIFEST could not be written and synced/);
  assert.deepEqual(readdirSync(join(w.archive, "active/files/-home-node-run-a")), []);
  rmSync(join(w.archive, "active/MANIFEST"), { recursive: true });
  // Control: unobstructed, the same file is archived and removed.
  const ok = go(w);
  assert.equal(existsSync(idle), false, ok.stdout);
  assert.equal(readFileSync(join(w.archive, "active/files/-home-node-run-a/precious.jsonl"), "utf8"), body);
}));
function lineCount(stdout: string, prefix: string): number { return stdout.split("\n").filter(l => l.startsWith(prefix)).length; }

test("W1-T15017 criterion 5: without verified enrollment the original and a raw writer's append are preserved and no MANIFEST entry is written", withWorld(w => {
  // The store has no writer lock at all, as when an operator runs Claude directly.
  const idle = w.session("active", "raw", 20 * DAY);
  const appended = w.session("active", "raw-appended", 20 * DAY);
  writeFileSync(appended, readFileSync(appended, "utf8") + "raw writer's latest append\n");
  const before = [readFileSync(idle, "utf8"), readFileSync(appended, "utf8")];
  let r = go(w);
  assert.deepEqual([readFileSync(idle, "utf8"), readFileSync(appended, "utf8")], before, r.stdout);
  assert.ok(readFileSync(appended, "utf8").endsWith("raw writer's latest append\n"));
  assert.match(r.stdout, /^KEEP .*projects: transcript store is not enrolled for writer coordination$/m, r.stdout);
  assert.equal(existsSync(join(w.archive, "active/MANIFEST")), false, "no MANIFEST entry without enrollment");
  // A lock whose metadata is no longer root-owned and immutable is not enrollment either.
  w.enroll("active");
  r = go(w, { TEST_MUTABLE_LOCK: "1" });
  assert.ok(existsSync(idle) && existsSync(appended));
  assert.match(r.stdout, /not enrolled for writer coordination/);
  // Nor is a pin that names another store: stale enrollment.
  const pin = join(w.active, `${LOCK}-id`);
  rmSync(pin, { force: true });
  writeFileSync(pin, "1:1 1:1\n", { mode: 0o444 });
  r = go(w);
  assert.ok(existsSync(idle) && existsSync(appended));
  assert.match(r.stdout, /not enrolled for writer coordination/);
  assert.deepEqual(archived(manifest(w, "active")), []);
  // No protected writer cgroup named, or one still holding a process: an uncoordinated writer route.
  rmSync(pin, { force: true });
  const st = statSync(w.active);
  writeFileSync(pin, `${st.dev}:${st.ino} ${statSync(join(w.active, LOCK)).dev}:${statSync(join(w.active, LOCK)).ino}\n`, { mode: 0o444 });
  r = go(w, { RMD_CLEANUP_CLAUDE_WRITER_CGROUPS: "" });
  assert.ok(existsSync(idle));
  assert.match(r.stdout, /no protected writer cgroup is named/);
  writeFileSync(join(w.cgroups, "child/cgroup.procs"), "4242\n");
  r = go(w);
  assert.ok(existsSync(idle) && existsSync(appended));
  assert.match(r.stdout, /a writer process is still in protected cgroup /);
  assert.deepEqual(archived(manifest(w, "active")), []);
  // Control: the cgroup emptied, the same enrolled store archives the idle file; the appended one is fresh again.
  writeFileSync(join(w.cgroups, "child/cgroup.procs"), "");
  r = go(w);
  assert.equal(existsSync(idle), false, r.stdout);
  assert.ok(existsSync(appended), "an append makes the transcript active again");
  assert.equal(archived(manifest(w, "active")).length, 1);
}));

test("W1-T15017 criterion 5: a detached descendant holding the writer lock prevents removal", { skip: process.platform !== "linux" }, withWorld(async w => {
  w.enroll("active");
  const idle = w.session("active", "busy", 20 * DAY);
  const holder = spawn("perl", ["-MFcntl=:flock", "-e",
    'open(F, "<", $ARGV[0]) or exit 2; flock(F, LOCK_SH) or exit 3; $| = 1; print "ready\\n"; sleep 120', join(w.active, LOCK)],
  { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  try {
    await new Promise<void>((ok, bad) => {
      holder.stdout.once("data", () => ok());
      holder.once("exit", c => bad(new Error(`holder exited ${c}`)));
    });
    const r = go(w);
    assert.ok(existsSync(idle), r.stdout);
    assert.ok(r.stdout.includes("a coordinated writer holds the transcript store"), r.stdout);
    assert.deepEqual(archived(manifest(w, "active")), []);
  } finally {
    try { process.kill(-(holder.pid as number), "SIGKILL"); } catch { holder.kill("SIGKILL"); }
  }
  const free = go(w);
  assert.equal(existsSync(idle), false, "the same file goes once the writer is gone\n" + free.stdout);
}));

test("W1-T15017 criterion 5: the exclusive claim blocks new guarded writers through the final removal, and a late append keeps the original", withWorld(w => {
  w.enroll("active");
  const lock = join(w.active, LOCK);
  const log = join(w.fx.root, "claim.log");
  const idle = w.session("active", "claimed", 20 * DAY);
  shim(w, "cp", `case "\${@: -1}" in *.partial.*) echo "copy shared=$(${probeShared(lock)}; echo $?)" >> "${log}" ;; esac
PATH="$TEST_HOST_PATH" exec cp "$@"`);
  shim(w, "rm", `[ "\${@: -1}" = "${idle}" ] && echo "remove shared=$(${probeShared(lock)}; echo $?)" >> "${log}"
PATH="$TEST_HOST_PATH" exec rm "$@"`);
  go(w);
  assert.equal(existsSync(idle), false);
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), ["copy shared=1", "remove shared=1"], "a shared (writer) claim is refused at copy and at removal");
  // A raw writer appends while the copy is made: the copy no longer matches, so the original stays and is not listed.
  const racing = w.session("active", "racing", 20 * DAY);
  shim(w, "cp", `PATH="$TEST_HOST_PATH" cp "$@" || exit $?\ncase "\${@: -1}" in *.partial.*) echo late >> "${racing}" ;; esac`);
  rmSync(join(w.shims, "rm"));
  let r = go(w);
  assert.ok(readFileSync(racing, "utf8").endsWith("late\n"), "the late append is preserved\n" + r.stdout);
  assert.match(r.stdout, /did not verify against the original/);
  assert.equal(archived(manifest(w, "active")).filter(row => row[4].endsWith("racing.jsonl")).length, 0);
  // An append after the copy was listed is caught by the final validation: RETAINED, copy dropped, original kept.
  // The racing append above reads as a 20-day resume, so this store's window is now about 40 days.
  const late = w.session("active", "late", 60 * DAY);
  rmSync(join(w.shims, "cp"));
  shim(w, "sync", `if [ ! -e "${join(w.fx.root, "synced")}" ] && [ -s "${join(w.archive, "active/MANIFEST")}" ] && grep -q "late.jsonl" "${join(w.archive, "active/MANIFEST")}"; then : > "${join(w.fx.root, "synced")}"; echo late >> "${late}"; fi
PATH="$TEST_HOST_PATH" exec sync "$@"`);
  r = go(w);
  assert.ok(existsSync(late) && readFileSync(late, "utf8").endsWith("late\n"), r.stdout);
  const lines = manifest(w, "active");
  assert.ok(lines.some(l => l.startsWith("RETAINED\t") && l.includes("late.jsonl")), lines.join("\n"));
  assert.match(r.stdout, /changed or writer-held after its active archive copy was listed/);
  assert.equal(existsSync(join(w.archive, "active/files/-home-node-run-a/late.jsonl")), false, "the retained original's copy is dropped");
}));

test("W1-T15017 criterion 6: the older and active stores learn resume history and retain their archive receipts independently", withWorld(w => {
  w.enroll("active"); w.enroll("older");
  const activeResumed = w.session("active", "a-resumed", 12 * DAY), olderResumed = w.session("older", "o-resumed", 3 * DAY);
  go(w);
  resume(activeResumed); resume(olderResumed);
  const activeIdle = w.session("active", "a-idle", 20 * DAY), olderIdle = w.session("older", "o-idle", 20 * DAY);
  const r = go(w);
  const [a, o] = [gapOf(w, "active"), gapOf(w, "older")];
  assert.ok(a >= 12 * 86400 && a < 12 * 86400 + 600, `active learned its own 12-day gap, not ${a}`);
  assert.ok(o >= 3 * 86400 && o < 3 * 86400 + 600, `older learned its own 3-day gap, not ${o}`);
  assert.ok(existsSync(activeIdle), "the active store's window is 24 days\n" + r.stdout);
  assert.equal(existsSync(olderIdle), false, "the older store's window stayed at the 14-day floor");
  assert.equal(archived(manifest(w, "active")).length, 0);
  assert.deepEqual(archived(manifest(w, "older")).map(row => row[4]), ["-home-node-run-a/o-idle.jsonl"]);
  const ids = [readFileSync(join(w.archive, "active/store-id"), "utf8"), readFileSync(join(w.archive, "older/store-id"), "utf8")];
  assert.notEqual(ids[0], ids[1], "each store has its own receipt identity");
  // A receipt that belongs to another store keeps only that store; the other is still archived.
  writeFileSync(join(w.archive, "older/store-id"), "9:9\n");
  const olderMore = w.session("older", "o-more", 30 * DAY), activeMore = w.session("active", "a-more", 30 * DAY);
  const r2 = go(w);
  assert.ok(existsSync(olderMore), r2.stdout);
  assert.match(r2.stdout, /^KEEP .*\.claude-fleet\/projects: the older archive receipts belong to another store \(9:9, not /m, r2.stdout);
  assert.equal(existsSync(activeMore), false, "the active store is unaffected\n" + r2.stdout);
  assert.deepEqual(archived(manifest(w, "active")).map(row => row[4]), ["-home-node-run-a/a-more.jsonl"]);
  assert.equal(archived(manifest(w, "older")).length, 1, "the older receipts gained nothing");
}));

test("W1-T15017 criterion 6: without an archive root the fleet store keeps its seven-day deletion", withWorld(w => {
  const idle = w.session("active", "legacy", 8 * DAY);
  const r = go(w, { RMD_CLEANUP_CLAUDE_FLEET_ARCHIVE_ROOT: "" });
  assert.equal(existsSync(idle), false, r.stdout);
  assert.equal(existsSync(w.archive), false);
}));

function assertKept(w: World, idle: string, body: string, label: "active" | "older" = "active"): void {
  assert.equal(readFileSync(idle, "utf8"), body);
  assert.deepEqual(manifest(w, label), []);
  for (const name of ["MANIFEST", "files", "resume-history", "resume-gap", "store-id"]) {
    assert.equal(existsSync(join(w.archive, label, name)), false, `${name} must not be written`);
  }
}

test("W1-T18710 criterion 1: a store without an enrollment receipt keeps its idle transcript and writes no MANIFEST entry", withWorld(w => {
  w.enroll("active");
  rmSync(join(w.archive, "active/enrollment-receipt"));
  const idle = w.session("active", "no-receipt", 20 * DAY);
  const body = readFileSync(idle, "utf8");
  for (const DRY_RUN of ["1", "0"]) {
    const r = go(w, { DRY_RUN });
    assertKept(w, idle, body);
    assert.ok(r.stdout.includes(`KEEP ${w.active} (active): receipt invalid: receipt missing or malformed`), r.stdout);
    assert.doesNotMatch(r.stdout, /^(ARCHIVE|REMOVE) .*no-receipt/m);
  }
}));

test("W1-T18710 criterion 2: each invalid receipt keeps the store, logs the verifier's reason and moves nothing", withWorld(w => {
  w.enroll("active");
  const receipt = join(w.archive, "active/enrollment-receipt");
  const valid = readFileSync(receipt, "utf8");
  const idle = w.session("active", "invalid-receipt", 20 * DAY);
  const body = readFileSync(idle, "utf8");
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    [valid.replace(/^issued=.*$/m, `issued=${now - 120}`).replace(/^expires=.*$/m, `expires=${now - 60}`), "receipt is expired or not yet valid"],
    [valid.replace(/^store=.*$/m, "store=1:1"), "receipt names another store"],
    [valid.replace(/^boot=.*$/m, "boot=deadbeef-dead-beef-dead-beefdeadbeef"), "receipt belongs to another boot"],
    ["malformed\n", "receipt missing or malformed"],
  ];
  for (const [bytes, reason] of cases) {
    writeFileSync(receipt, bytes);
    const verifier = spawnSync("bash", [join(REPO_ROOT, "deploy/rmd-transcript-enrollment.sh"), "verify",
      "--store", w.active, "--label", "active", "--archive-root", w.archive,
      "--boot-id-file", w.env.RMD_CLEANUP_BOOT_ID_FILE],
    { encoding: "utf8", env: { ...process.env, ...w.fx.env, ...w.env } });
    assert.equal(verifier.status, 1, verifier.stderr);
    assert.equal(verifier.stdout.trim(), `receipt invalid: ${reason}`);
    for (const DRY_RUN of ["1", "0"]) {
      const r = go(w, { DRY_RUN });
      assertKept(w, idle, body);
      assert.ok(r.stdout.includes(`KEEP ${w.active} (active): ${verifier.stdout.trim()}`), r.stdout);
      assert.equal(readFileSync(receipt, "utf8"), bytes, "verification never rewrites a receipt");
    }
  }
  // The same store can archive after a fresh receipt: refusal released the claim.
  writeFileSync(receipt, valid);
  const r = go(w);
  assert.equal(existsSync(idle), false, r.stdout);
}));

test("W1-T18710 criterion 3: a janitor without its enrollment verifier beside it keeps the store and names the verifier", withWorld(w => {
  const dir = join(w.fx.root, "isolated-janitor");
  mkdirSync(dir);
  const script = join(dir, "rmd-host-cleanup.sh");
  writeFileSync(script, readFileSync(join(REPO_ROOT, SCRIPT)));
  for (const guard of ["dependency-seed-guard.sh", "workspace-retirement-guard.sh"]) {
    writeFileSync(join(dir, guard), readFileSync(join(REPO_ROOT, "deploy", guard)));
  }
  const paths = ["active", "older"] as const;
  const transcripts = paths.map(label => {
    w.enroll(label);
    const idle = w.session(label, "missing-verifier", 20 * DAY);
    return [idle, readFileSync(idle, "utf8")];
  });
  const r = spawnSync("bash", [script], { encoding: "utf8", env: { ...process.env, ...w.fx.env, ...w.env } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  paths.forEach((label, i) => {
    assertKept(w, transcripts[i][0], transcripts[i][1], label);
    assert.ok(r.stdout.includes(`KEEP ${w[label]} (${label}): enrollment verifier ${dir}/rmd-transcript-enrollment.sh is missing`), r.stdout);
  });
}));
