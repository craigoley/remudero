import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture, run } from "#test/helpers/host-cleanup-fixture.js";

const day = 86_400;
const contents = '{"type":"fixture","text":"private synthetic transcript"}\n';
const digest = createHash("sha256").update(contents).digest("hex");

function setup() {
  const fx = fixture();
  const disk = join(fx.root, "state-disk");
  const source = join(disk, "agent-claude", "projects");
  const root = join(source, "sample project");
  const archive = join(fx.root, "fleet-archive");
  const scratchDisk = join(fx.root, "temporary-disk");
  const bin = join(fx.root, "bin");
  mkdirSync(root, { recursive: true });
  mkdirSync(scratchDisk);
  function useCommand(name: string, code: string): string {
    const path = join(bin, name);
    writeFileSync(path, "#!/bin/bash\n" + code + "\n");
    chmodSync(path, 0o700);
    return path;
  }
  useCommand("ps", 'case "$*" in "-axww -o command=") exit 0;; *) exit 1;; esac');
  useCommand("sync", 'test "$1" = -- && test -e "$2"');
  const fsid = useCommand("mount-id", [
    'case "$1" in',
    '  "$TEST_STATE_DISK"|"$TEST_STATE_DISK"/*) echo 11;;',
    '  "$TEST_SCRATCH_DISK"|"$TEST_SCRATCH_DISK"/*) echo 12;;',
    '  *) echo 13;;',
    'esac',
  ].join("\n"));
  const env = {
    PATH: bin + ":" + process.env.PATH,
    TEST_STATE_DISK: disk,
    TEST_SCRATCH_DISK: scratchDisk,
    RMD_CLEANUP_STATE_DISK: disk,
    RMD_SCRATCH_ROOT: scratchDisk,
    RMD_CLEANUP_FSID: fsid,
    RMD_CLEANUP_FLEET_TRANSCRIPT_ARCHIVE_ROOT: archive,
    RMD_CLEANUP_ONLY_TMP: "0",
    RMD_CLEANUP_PRESERVE_ROOTS: "",
    RMD_CLEANUP_DUMP_ROOTS: "",
    RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "",
    RMD_CLEANUP_RETAIN_ROOTS: "",
    RMD_CLEANUP_AGENT_SCRATCH: "",
    RMD_CLEANUP_INFLIGHT_DIRS: "",
  };
  // A fixed whole second behind the run's real clock gives stable gap arithmetic and boundary margin.
  const now = Math.floor(Date.now() / 1000) - 3_600;
  function transcript(name: string, daysAgo: number, content = contents): string {
    const file = join(root, name + ".jsonl");
    writeFileSync(file, content);
    const mtime = now - daysAgo * day;
    utimesSync(file, mtime, mtime);
    return file;
  }
  return { fx, disk, source, archive, scratchDisk, env, useCommand, transcript };
}

test("W1-T15017 criterion 1: archive a verified copy and manifest before removing the original", () => {
  const { fx, archive, env, useCommand, transcript } = setup();
  const source = transcript("idle", 21);
  const active = transcript("recent", 13);
  const object = join(archive, "files", digest + ".jsonl");
  const manifest = join(archive, "MANIFEST");
  useCommand("rm", [
    'if [ "${!#}" = "$TEST_ORIGINAL" ]; then',
    '  test -s "$TEST_MANIFEST" && cmp -s -- "$TEST_ORIGINAL" "$TEST_OBJECT" || exit 91',
    'fi',
    'exec /bin/rm "$@"',
  ].join("\n"));
  const result = run(fx, { ...env, TEST_ORIGINAL: source, TEST_MANIFEST: manifest, TEST_OBJECT: object });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(source), false, result.stdout);
  assert.equal(existsSync(active), true);
  assert.equal(readFileSync(object, "utf8"), contents);
  assert.deepEqual(readFileSync(manifest, "utf8").trimEnd().split("\t"), [
    digest, String(Buffer.byteLength(contents)), "sample project/idle.jsonl",
  ]);
});

test("W1-T15017 criterion 2: the largest recorded resume gap doubles the idle window beyond the floor", () => {
  const { fx, env, transcript } = setup();
  const observed = transcript("observed", 45);
  writeFileSync(fx.lsofList, observed + "\n");
  const first = run(fx, env);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes("idle window seconds=1209600"), first.stdout);
  assert.equal(existsSync(observed), true, first.stdout);
  writeFileSync(fx.lsofList, "");
  transcript("observed", 15, contents + '{"type":"resumed"}\n');
  const inside = transcript("inside-learned-window", 59);
  const outside = transcript("outside-learned-window", 61);
  const second = run(fx, env);
  assert.equal(second.status, 0, second.stderr);
  assert.ok(second.stdout.includes("idle window seconds=5184000"), second.stdout);
  assert.equal(existsSync(observed), true, second.stdout);
  assert.equal(existsSync(inside), true, second.stdout);
  assert.equal(existsSync(outside), false, second.stdout);
  assert.ok(run(fx, env).stdout.includes("idle window seconds=5184000"));
});

test("W1-T15017 criterion 3: refuse both the state disk and the temporary scratch disk", () => {
  const { fx, disk, scratchDisk, env, transcript } = setup();
  const source = transcript("idle", 50);
  for (const mount of [disk, scratchDisk]) {
    const archive = join(mount, "rejected-archive");
    const result = run(fx, { ...env, RMD_CLEANUP_FLEET_TRANSCRIPT_ARCHIVE_ROOT: archive });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^REFUSE fleet transcripts:/m);
    assert.equal(existsSync(source), true);
    assert.equal(existsSync(archive), false);
  }
});

test("W1-T15017 criterion 4: a short copy leaves the original and writes no receipt", () => {
  const { fx, archive, env, useCommand, transcript } = setup();
  const source = transcript("idle", 24);
  useCommand("cp", [
    'if [ "$2" = "$TEST_ORIGINAL" ]; then printf short > "$3"; exit 0; fi',
    'exec /bin/cp "$@"',
  ].join("\n"));
  const result = run(fx, { ...env, TEST_ORIGINAL: source });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /KEEP .*archive copy did not verify/);
  assert.equal(readFileSync(source, "utf8"), contents);
  assert.equal(existsSync(join(archive, "MANIFEST")), false);
  assert.equal(existsSync(join(archive, "files", digest + ".jsonl")), false);
});

test("an open container alias keeps its old fleet transcript and dry run writes nothing", () => {
  const { fx, source, archive, env, useCommand, transcript } = setup();
  const alias = join(fx.home, ".claude");
  symlinkSync(join(source, ".."), alias);
  const docker = useCommand("mounts", [
    'case "$1:$2" in',
    '  ps:-q) echo fixture-daemon;;',
    '  inspect:--format) if [[ "$3" == *Destination* ]]; then printf "%s\\t/home/node/.claude\\n" "$TEST_CLAUDE_ALIAS"; else printf "%s\\n" "$TEST_CLAUDE_ALIAS"; fi;;',
    '  *) exit 1;;',
    'esac',
  ].join("\n"));
  const open = transcript("container-open", 35);
  const idle = transcript("would-move", 40);
  writeFileSync(fx.lsofList, "/home/node/.claude/projects/sample project/container-open.jsonl\n");
  const settings = { ...env, RMD_CLEANUP_DOCKER: docker, TEST_CLAUDE_ALIAS: alias };
  const dry = run(fx, { ...settings, DRY_RUN: "1" });
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(dry.stdout.includes("KEEP " + open + ": held open by a process"), dry.stdout);
  assert.match(dry.stdout, /^SUMMARY class=fleet-transcripts bytes_freed=[1-9]\d* /m);
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(idle), true);
  const live = run(fx, settings);
  assert.equal(live.status, 0, live.stderr);
  assert.equal(existsSync(open), true, live.stdout);
  assert.equal(existsSync(idle), false, live.stdout);
});

test("a retry after a refused unlink reuses the verified object and the receipt", () => {
  const { fx, archive, env, useCommand, transcript } = setup();
  const source = transcript("retry", 24);
  useCommand("rm", [
    'if [ "${!#}" = "$TEST_ORIGINAL" ] && [ "$TEST_REFUSE_UNLINK" = 1 ]; then exit 91; fi',
    'exec /bin/rm "$@"',
  ].join("\n"));
  const settings = { ...env, TEST_ORIGINAL: source };
  const first = run(fx, { ...settings, TEST_REFUSE_UNLINK: "1" });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(readFileSync(source, "utf8"), contents);
  const manifest = join(archive, "MANIFEST");
  const received = readFileSync(manifest, "utf8");
  const retry = run(fx, settings);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(existsSync(source), false, retry.stdout);
  assert.equal(readFileSync(manifest, "utf8"), received);
});

test("an open host bind alias protects the same transcript even without a running container", () => {
  const { fx, source, env, transcript } = setup();
  const alias = join(fx.home, ".claude");
  symlinkSync(join(source, ".."), alias);
  const open = transcript("host-open", 40);
  writeFileSync(fx.lsofList, join(alias, "projects", "sample project", "host-open.jsonl") + "\n");
  const result = run(fx, env);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes("KEEP " + open + ": held open by a process"), result.stdout);
  assert.equal(readFileSync(open, "utf8"), contents);
});

test("an original changed after the receipt remains beside its verified historical copy", () => {
  const { fx, archive, env, useCommand, transcript } = setup();
  const source = transcript("writing-while-published", 40);
  const replacement = contents.replace("private", "working");
  useCommand("sync", [
    'test "$1" = -- && test -e "$2" || exit 1',
    'if [ "$2" = "$TEST_MANIFEST" ]; then printf "%s" "$TEST_REPLACEMENT" > "$TEST_ORIGINAL"; fi',
  ].join("\n"));
  const result = run(fx, {
    ...env,
    TEST_ORIGINAL: source,
    TEST_MANIFEST: join(archive, "MANIFEST"),
    TEST_REPLACEMENT: replacement,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /KEEP .*transcript became active or changed after archive copy/);
  assert.equal(readFileSync(source, "utf8"), replacement);
  assert.equal(readFileSync(join(archive, "files", digest + ".jsonl"), "utf8"), contents);
});

test("an empty fleet transcript root exits cleanly and creates no archive", () => {
  const { fx, archive, env } = setup();
  const result = run(fx, env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(archive), false);
});
