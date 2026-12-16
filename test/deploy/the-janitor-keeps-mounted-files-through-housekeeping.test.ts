import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { age, enrollTranscriptStore, fixture, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";

function mount(fx: Fixture, path: string): void {
  const docker = join(fx.root, "docker-mounted");
  writeFileSync(docker, `#!/usr/bin/env bash
case "$1" in
  ps) printf 'fixture-container\\n' ;;
  inspect) case "$*" in *.Name*) printf '/fixture-container\\n' ;; *) printf '%s\\n' '${path}' ;; esac ;;
  *) exit 64 ;;
esac
`, { mode: 0o755 });
  fx.env.RMD_CLEANUP_DOCKER = docker;
}

function file(path: string, body = "fixture\n", hours = 13): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, body);
  age(path, hours);
}

function scope(fx: Fixture): Record<string, string> {
  assert.equal(fx.env.RMD_CLEANUP_PRESERVE_ROOT, join(fx.root, "preserved"), "the fixture must not inherit a host preservation root");
  return { ...fx.env, RMD_CLEANUP_PRESERVE_ROOTS: "", RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_DUMP_RESUMABLE_ROOTS: "", RMD_CLEANUP_RETAIN_ROOTS: "", RMD_CLEANUP_NESTED_COVERAGE_ROOTS: "" };
}

test("container mounts keep generic temp units, tsx entries and nested coverage while unmounted peers are reaped", () => {
  const fx = fixture();
  const mounted = join(fx.root, "mounted"), peer = join(fx.root, "peer"), locks = join(fx.root, "locks");
  mkdirSync(locks);
  for (const root of [mounted, peer]) {
    for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-123456789abc"]) {
      file(join(root, unit, "payload"));
      age(join(root, unit));
    }
  }
  mount(fx, mounted);
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_TMP_ROOTS: `${mounted}:${peer}`, RMD_CLEANUP_TMP_GLOBS: "rmd-idle", RMD_CLEANUP_NESTED_COVERAGE_ROOTS: `${mounted}:${peer}`, RMD_CLEANUP_COVERAGE_LOCK_DIR: locks });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-123456789abc"]) {
    assert.equal(readFileSync(join(mounted, unit, "payload"), "utf8"), "fixture\n", unit);
    assert.equal(existsSync(join(peer, unit, "payload")), false, `unmounted ${unit} is a positive cleanup control`);
  }
});

test("container mounts keep expiring and compressible dumps and retained archives while unmounted peers are reclaimed", () => {
  const fx = fixture();
  const mounted = join(fx.root, "mounted"), peer = join(fx.root, "peer");
  const body = JSON.stringify({ fixture: "x".repeat(6 * 1024 * 1024) }) + "\n";
  for (const root of [mounted, peer]) {
    file(join(root, "dumps", "idle.json"), body);
    file(join(root, "dumps", "expired.log"), body, 20 * 24);
    file(join(root, "retained", "old.txt"), "saved evidence\n", 20 * 24);
    mkdirSync(join(root, "retained", "empty")); age(join(root, "retained", "empty"));
    file(join(root, "preserved", ".incoming-idle", "payload")); age(join(root, "preserved", ".incoming-idle"));
  }
  mount(fx, mounted);
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_PRESERVE_ROOT: join(mounted, "preserved"), RMD_CLEANUP_DUMP_ROOTS: `${mounted}:${peer}`, RMD_CLEANUP_RETAIN_ROOTS: `${join(mounted, "retained")}:${join(peer, "retained")}` });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const name of ["idle.json", "expired.log"]) assert.equal(readFileSync(join(mounted, "dumps", name), "utf8"), body);
  assert.equal(existsSync(join(mounted, "dumps", "idle.json.gz")), false);
  assert.equal(readFileSync(join(mounted, "retained", "old.txt"), "utf8"), "saved evidence\n");
  assert.equal(existsSync(join(peer, "dumps", "idle.json")), false);
  assert.equal(existsSync(join(peer, "dumps", "idle.json.gz")), true, "unmounted compression control");
  assert.equal(existsSync(join(peer, "dumps", "expired.log")), false, "unmounted dump-expiry control");
  assert.equal(existsSync(join(peer, "retained", "old.txt")), false, "unmounted retention control");
  assert.equal(existsSync(join(mounted, "retained", "empty")), true, "mounted empty directory is kept");
  assert.equal(existsSync(join(peer, "retained", "empty")), false, "unmounted empty directory control");
  assert.equal(readFileSync(join(mounted, "preserved", ".incoming-idle", "payload"), "utf8"), "fixture\n");
  const next = run(fx, { ...scope(fx), RMD_CLEANUP_PRESERVE_ROOT: join(peer, "preserved") });
  assert.equal(next.status, 0, next.stdout + next.stderr);
  assert.equal(existsSync(join(peer, "preserved", ".incoming-idle")), false, "unmounted interrupted-copy control");
});

test("container mounts keep source transcripts while unmounted transcripts are archived", () => {
  const fx = fixture();
  const mounted = join(fx.home, "mounted-agent", ".claude"), peer = join(fx.home, "peer-agent", ".claude");
  const a = join(mounted, "projects", "session", "history.jsonl"), b = join(peer, "projects", "session", "history.jsonl");
  file(a, "{}\n"); file(b, "{}\n"); mount(fx, mounted);
  // Only an enrolled store is archived (W1-T15446), so enroll both and let the mount decide.
  enrollTranscriptStore(fx, mounted);
  const { env } = enrollTranscriptStore(fx, peer);
  const r = run(fx, { ...scope(fx), ...env });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(a, "utf8"), "{}\n");
  assert.equal(existsSync(join(fx.archive, relative(fx.home, a))), false);
  assert.equal(existsSync(b), false, "unmounted source was archived");
  assert.equal(readFileSync(join(fx.archive, relative(fx.home, b)), "utf8"), "{}\n");
});

test("container mounts keep archive destinations untouched and leave source transcripts in place", () => {
  const fx = fixture(); const source = join(fx.home, "agent", ".claude", "projects", "session", "history.jsonl");
  file(source, "{}\n"); mkdirSync(fx.archive); mount(fx, fx.archive);
  const r = run(fx, scope(fx));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(source, "utf8"), "{}\n");
  assert.equal(existsSync(join(fx.archive, relative(fx.home, source))), false);
});

test("an unavailable Docker snapshot keeps temp units, tsx files and nested coverage", () => {
  const fx = fixture(); const locks = join(fx.root, "locks"); mkdirSync(locks);
  for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-123456789abc"]) { file(join(fx.scratch, unit, "payload")); age(join(fx.scratch, unit)); }
  const docker = join(fx.root, "docker-unavailable"); writeFileSync(docker, "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_DOCKER: docker, RMD_CLEANUP_TMP_GLOBS: "rmd-idle", RMD_CLEANUP_NESTED_COVERAGE_ROOTS: fx.scratch, RMD_CLEANUP_COVERAGE_LOCK_DIR: locks });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-123456789abc"]) assert.equal(readFileSync(join(fx.scratch, unit, "payload"), "utf8"), "fixture\n");
  assert.match(r.stdout, /Docker mount snapshot failed \(fail closed\)/);
});

test("filesystem aliases of container mounts remain protected while unmounted peers are reclaimed", () => {
  const fx = fixture();
  const physical = join(fx.root, "physical-mounted"), logical = join(fx.root, "logical-mounted"), peer = join(fx.root, "alias-peer"), locks = join(fx.root, "alias-locks");
  mkdirSync(physical); mkdirSync(locks); symlinkSync(physical, logical, "dir");
  const body = JSON.stringify({ fixture: "x".repeat(6 * 1024 * 1024) }) + "\n";
  for (const root of [physical, peer]) {
    for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-abcdef012345"]) { file(join(root, unit, "payload")); age(join(root, unit)); }
    file(join(root, "dumps", "idle.json"), body);
  }
  mount(fx, logical);
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_TMP_ROOTS: `${physical}:${peer}`, RMD_CLEANUP_TMP_GLOBS: "rmd-idle", RMD_CLEANUP_NESTED_COVERAGE_ROOTS: `${physical}:${peer}`, RMD_CLEANUP_COVERAGE_LOCK_DIR: locks, RMD_CLEANUP_DUMP_ROOTS: `${physical}:${peer}` });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  for (const unit of ["rmd-idle", "tsx-1000", "rmd-c-abcdef012345"]) {
    assert.equal(readFileSync(join(physical, unit, "payload"), "utf8"), "fixture\n");
    assert.equal(existsSync(join(peer, unit, "payload")), false, `unmounted ${unit} control`);
  }
  assert.equal(readFileSync(join(physical, "dumps", "idle.json"), "utf8"), body);
  assert.equal(existsSync(join(physical, "dumps", "idle.json.gz")), false);
  assert.equal(existsSync(join(peer, "dumps", "idle.json.gz")), true, "unmounted compression control");
  assert.match(r.stdout, /running container mount through filesystem identity/);
});

test("an unreadable container mount identity keeps file candidates instead of trusting an incomplete snapshot", () => {
  const fx = fixture();
  file(join(fx.scratch, "rmd-idle", "payload")); age(join(fx.scratch, "rmd-idle"));
  const missing = join(fx.root, "missing-mount-source");
  mount(fx, missing);
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_TMP_GLOBS: "rmd-idle" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(join(fx.scratch, "rmd-idle", "payload"), "utf8"), "fixture\n");
  assert.ok(r.stdout.includes(`HOLD ALL: Docker mount identity unreadable: container=fixture-container source=${missing} read=`), r.stdout);
  assert.ok(r.stdout.includes(`KEEP ${join(fx.scratch, "rmd-idle")}: Docker mount identity unreadable (see HOLD ALL)`), r.stdout);
});

test("an unreadable archive destination identity leaves its source transcript while an unmounted peer is reaped", () => {
  const fx = fixture();
  const source = join(fx.home, "agent", ".claude", "projects", "session", "history.jsonl");
  const mounted = join(fx.root, "mounted-elsewhere"); mkdirSync(mounted); mount(fx, mounted);
  file(source, "{}\n");
  symlinkSync(join(fx.root, "missing-archive-target"), fx.archive, "dir");
  file(join(fx.scratch, "rmd-idle", "payload")); age(join(fx.scratch, "rmd-idle"));
  const r = run(fx, { ...scope(fx), RMD_CLEANUP_TMP_GLOBS: "rmd-idle" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(source, "utf8"), "{}\n");
  assert.equal(existsSync(join(fx.scratch, "rmd-idle")), false, "unmounted positive control");
  assert.ok(r.stdout.includes(`dangling symlink ${fx.archive} (read=`), r.stdout);
});

// ── W1-T17028: the writer-lock proof under GNU and BSD stat ─────────────────────────────────────

/** A `stat` that is the same on every host. `gnu` answers only -c, as coreutils does. `bsd` refuses -c and answers -f,
 *  reading standard input when no file is named. `blind` is the BSD form when it cannot read a device and inode. */
type Stat = "gnu" | "bsd" | "blind";
const STAT_PORT = String.raw`#!/usr/bin/env perl
use strict; use warnings;
my ($kind) = $0 =~ m{/stat-(\w+)/stat$};
my $opt = shift @ARGV; my $format = shift @ARGV; shift @ARGV if @ARGV && $ARGV[0] eq "--";
my ($follow, $letter) = $opt =~ /^-(L?)([cf])$/ or exit 64;
if ($letter ne ($kind eq "gnu" ? "c" : "f")) { print STDERR "stat: illegal option -- $letter\n"; exit 1 }
exit 1 if $kind eq "blind" && $format =~ /%i/;
my $bad = 0;
for my $file (@ARGV ? @ARGV : undef) {
  my @s = !defined $file ? stat(STDIN) : $follow ? stat($file) : lstat($file);
  if (!@s) { $bad = 1; next }
  my $mode = sprintf("%o", $s[2] & 07777); my $name = defined $file ? $file : "(stdin)";
  my %v = $kind eq "gnu" ? (d => $s[0], i => $s[1], u => $s[4], s => $s[7], Y => $s[9], a => $mode, n => $name)
    : (d => $s[0], i => $s[1], u => $s[4], z => $s[7], m => $s[9], Lp => $mode, N => $name);
  my $keys = join "|", sort { length $b <=> length $a } keys %v;
  (my $line = $format) =~ s/%($keys)/$v{$1}/g;
  print "$line\n";
}
exit $bad;
`;

/** One idle transcript in an enrolled store, and a janitor pass over it whose stat is `kind`. */
function enrolledStore(kind: Stat) {
  const fx = fixture();
  const store = join(fx.home, "agent", ".claude"), transcript = join(store, "projects", "session", "history.jsonl");
  file(transcript, "{}\n");
  const { lock, pin, env } = enrollTranscriptStore(fx, store);
  const port = join(fx.root, `stat-${kind}`);
  mkdirSync(port); writeFileSync(join(port, "stat"), STAT_PORT, { mode: 0o755 });
  const pass = (extra: Record<string, string> = {}) => {
    const r = run(fx, { ...scope(fx), ...env, TEST_HOST_PATH: `${port}:${env.TEST_HOST_PATH}`, ...extra });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { kept: existsSync(transcript), archived: existsSync(join(fx.archive, relative(fx.home, transcript))), out: r.stdout };
  };
  return { fx, store, lock, pin, env, pass };
}
const repin = (pin: string, ids: string): void => { rmSync(pin); writeFileSync(pin, `${ids}\n`, { mode: 0o444 }); };
const identity = (path: string): string => { const s = statSync(path); return `${s.dev}:${s.ino}`; };

test("W1-T17028 criterion 1: a stat that refuses -c and answers -f still proves an enrolled store, so its idle transcript is archived", () => {
  const r = enrolledStore("bsd").pass();
  assert.doesNotMatch(r.out, /not enrolled for writer coordination/);
  assert.deepEqual({ kept: r.kept, archived: r.archived }, { kept: false, archived: true }, r.out);
});

test("W1-T17028 criterion 2: under GNU and BSD stat, a store with another inode pinned, a lock replaced after the claim, or an unreadable identity keeps its transcripts", () => {
  const keeps = (why: string, r: { kept: boolean; archived: boolean; out: string }): void => {
    assert.deepEqual({ kept: r.kept, archived: r.archived }, { kept: true, archived: false }, `${why}\n${r.out}`);
    assert.match(r.out, /KEEP .*history\.jsonl: transcript store is not enrolled for writer coordination/, why);
  };
  for (const kind of ["gnu", "bsd"] as const) {
    const pinned = enrolledStore(kind);
    repin(pinned.pin, `${identity(pinned.store)} ${identity(pinned.pin)}`);
    keeps(`${kind}: the pin names another inode`, pinned.pass());

    // The lock and its pin are both replaced once the claim is held, so the pin matches the lock now in place and only
    // the comparison with the claimed descriptor can tell that the claim is on a file no writer takes any more.
    const replaced = enrolledStore(kind);
    const claim = join(replaced.fx.root, "claim-then-replace"), next = join(replaced.store, "next-lock");
    writeFileSync(next, "", { mode: 0o444 });
    const nextIds = `${identity(replaced.store)} ${identity(next)}`;
    writeFileSync(claim, ["#!/bin/bash", `"${replaced.fx.flock}" "$@" || exit $?`,
      `if [ "\${@: -1}" = 6 ]; then mv -f "${next}" "${replaced.lock}"; rm -f "${replaced.pin}"; (umask 0333; echo "${nextIds}" > "${replaced.pin}"); echo replaced > "${claim}.ran"; fi`,
    ].join("\n") + "\n", { mode: 0o755 });
    const darwin = join(replaced.fx.root, "darwin"); mkdirSync(darwin);
    writeFileSync(join(darwin, "uname"), "#!/bin/sh\necho Darwin\n", { mode: 0o755 });
    // The BSD case also answers as macOS does, so its standard-input comparison is the one that refuses.
    const path: Record<string, string> = kind === "bsd" ? { PATH: `${darwin}:${replaced.env.PATH}` } : {};
    keeps(`${kind}: the lock was replaced after the claim`, replaced.pass({ ...path, RMD_CLEANUP_FLOCK: claim }));
    assert.equal(existsSync(`${claim}.ran`), true, `${kind}: the lock really was replaced under a held claim`);
    assert.equal(readFileSync(replaced.pin, "utf8"), `${identity(replaced.store)} ${identity(replaced.lock)}\n`, "the new pin matches the new lock");
  }
  keeps("no readable identity", enrolledStore("blind").pass());
});
