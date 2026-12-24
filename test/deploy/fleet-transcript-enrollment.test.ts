import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { enrollTranscriptStore } from "#test/helpers/host-cleanup-fixture.js";

const script = join(REPO_ROOT, "deploy", "rmd-transcript-enrollment.sh");
const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");
const linux = { skip: process.platform !== "linux", timeout: 30_000 };
const SENTINEL = ".rmd-enrollment-sentinel";
const OPENED = "RMD-SENTINEL-OPENED";
const DENIED = "bash: sentinel: Permission denied";

const SHIMS: Record<string, string> = {
  stat: [
    'if [ "$1" = -c ] && [ "$3" = -- ]; then',
    '  key="${4//\\//_}"',
    '  if [ -f "$TEST_FAKE/stat/$key" ]; then',
    '    read -r u g m < "$TEST_FAKE/stat/$key"',
    '    case "$2" in %u:%g:%a) echo "$u:$g:$m"; exit 0 ;; %u:%a) echo "$u:$m"; exit 0 ;; esac',
    "  fi",
    '  if [ "$2" = %u:%a ]; then case "${4##*/}" in .rmd-transcript-writers.lock|.rmd-transcript-writers.lock-id) echo 0:444; exit 0 ;; esac; fi',
    "fi",
    'PATH="$TEST_HOST_PATH" exec stat "$@"',
  ].join("\n"),
  getfacl: '[ -f "$TEST_FAKE/no-getfacl" ] && exit 127\ncat "$TEST_FAKE/acl"',
  getent: '[ "$1 $2" = "group rmd-transcripts" ] || exit 2\necho "rmd-transcripts:x:4242:"',
  id: 'cat "$TEST_FAKE/uid"',
  setpriv: [
    'echo "setpriv $*" >> "$TEST_FAKE/calls.log"',
    'for a in "$@"; do [ "$a" = --reuid=65534 ] && { cat "$TEST_FAKE/raw-host"; exit 0; }; done',
    // What an archiver would see while the guarded writer runs: its exclusive claim must be refused.
    'flock -n -E 73 "$TEST_LOCK" true; echo "guarded-claim $?" >> "$TEST_FAKE/calls.log"',
    // With TEST_REAL_WRITER the approved launcher itself runs, as the real setpriv would run it.
    'if [ -n "${TEST_REAL_WRITER:-}" ]; then while [ "$1" != -- ]; do shift; done; shift; exec "$@"; fi',
    'cat "$TEST_FAKE/guarded-host"',
  ].join("\n"),
  docker: [
    'echo "docker $*" >> "$TEST_FAKE/calls.log"',
    'if [ "$1" = inspect ]; then',
    '  flock -n -E 73 "$TEST_LOCK" true; echo "claim-probe $?" >> "$TEST_FAKE/calls.log"',
    '  case "$3" in *Mounts*) cat "$TEST_FAKE/mount-source" ;; *) cat "$TEST_FAKE/runtime" ;; esac',
    "  exit 0",
    "fi",
    "shift",
    'user=""; if [ "$1" = -u ]; then user="$2"; shift 2; fi',
    "shift",
    'if [ "$1" = sha256sum ]; then echo "$(cat "$TEST_FAKE/container-sha")  $3"; exit 0; fi',
    'if [ "$user" = 65534:65534 ]; then cat "$TEST_FAKE/raw-container"; exit 0; fi',
    'flock -n -E 73 "$TEST_LOCK" true; echo "guarded-claim $?" >> "$TEST_FAKE/calls.log"',
    // A writer that starts while the guarded probe runs takes the shared lock on its own descriptor.
    'if [ -f "$TEST_FAKE/sneak" ]; then',
    '  (flock -s "$TEST_LOCK" sh -c \': > "$TEST_FAKE/sneaked"; sleep 4\' >/dev/null 2>&1 </dev/null &)',
    '  for _ in $(seq 100); do [ -f "$TEST_FAKE/sneaked" ] && break; sleep 0.05; done',
    "fi",
    'if [ -n "${TEST_REAL_WRITER:-}" ]; then exec "$@"; fi',
    'cat "$TEST_FAKE/guarded-container"',
  ].join("\n"),
};

function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-enroll-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  mkdirSync(join(store, "projects"), { recursive: true });
  const { lock, probes, env: probeEnv } = enrollTranscriptStore({ root }, store);
  const fake = join(root, "fake");
  mkdirSync(join(fake, "stat"), { recursive: true });
  for (const [name, body] of Object.entries(SHIMS)) writeFileSync(join(probes, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const put = (name: string, text: string) => writeFileSync(join(fake, name), text);
  const fakeStat = (path: string, meta: string) => writeFileSync(join(fake, "stat", path.replaceAll("/", "_")), `${meta}\n`);
  const launcher = writer;
  const rollback = join(root, "rollback.sh");
  writeFileSync(rollback, '#!/bin/bash\n[ "$1" = verify ] && [ "$(cat "$(dirname "$0")/fake/rollback")" = ok ]\n', { mode: 0o755 });
  const proc = join(root, "proc");
  mkdirSync(join(proc, "1", "fd"), { recursive: true });
  symlinkSync("/dev/null", join(proc, "1", "fd", "0"));
  const cgroup = join(root, "cg");
  mkdirSync(join(cgroup, "child"), { recursive: true });
  writeFileSync(join(cgroup, "cgroup.procs"), "");
  writeFileSync(join(cgroup, "child", "cgroup.procs"), "");
  const alias = join(root, "alias");
  symlinkSync(store, alias);
  const archive = join(root, "archive");
  mkdirSync(archive);
  const bootFile = join(root, "boot_id");
  writeFileSync(bootFile, "0a1b2c3d-1111-2222-3333-444455556666\n");
  writeFileSync(join(store, SENTINEL), "", { mode: 0o660 });
  const sha = spawnSync("sha256sum", [launcher], { encoding: "utf8" }).stdout.split(" ")[0]!;
  fakeStat(store, "0 4242 2770");
  fakeStat(join(store, SENTINEL), "0 4242 660");
  fakeStat(launcher, "0 0 755");
  fakeStat(rollback, "0 0 755");
  put("acl", "user::rwx\ngroup::rwx\nother::---\n");
  put("uid", "0\n");
  put("rollback", "ok");
  put("runtime", "sha256:image-1 2026-12-24T10:00:00Z\n");
  put("mount-source", `${store}\n`);
  put("container-sha", sha);
  put("raw-host", `${DENIED}\n`);
  put("raw-container", `${DENIED}\n`);
  put("guarded-host", `${OPENED}\n`);
  put("guarded-container", `${OPENED}\n`);
  put("calls.log", "");
  const args = [
    "--store", store, "--label", "active", "--archive-root", archive, "--group", "rmd-transcripts", "--writer-uid", "1000",
    "--alias", alias, "--container", "writer-1", "--container", "writer-2", "--container-store", "/home/node/.claude/fleet-auth/claude",
    "--host-launch", launcher, "--container-launch", "/opt/rmd/rmd-claude-transcript-writer.sh", "--cgroup", cgroup,
    "--rollback", rollback, "--proc", proc, "--boot-id-file", bootFile,
  ];
  const env: NodeJS.ProcessEnv = { ...process.env, ...probeEnv, TEST_FAKE: fake, TEST_LOCK: lock };
  const run = (mode: string, extra: readonly string[] = [], overrides: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync(script, [mode, ...args, ...extra], { env: { ...env, ...overrides }, encoding: "utf8", timeout: 20_000 });
    assert.ifError(r.error);
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  const runtime = () => /^RUNTIME (\S+)$/m.exec(run("report").out)![1]!;
  const receipt = join(archive, "active", "enrollment-receipt");
  const calls = () => readFileSync(join(fake, "calls.log"), "utf8");
  return { root, store, lock, probes, fake, put, fakeStat, run, runtime, receipt, archive, proc, cgroup, bootFile, rollback, args, env, calls };
}

// Hold the store's exclusive lock in another process and return only once that process says it has it.
// Probing the lock to find out would itself take it for a moment and make the holder's own -n fail.
async function holdLock(t: TestContext, lock: string): Promise<void> {
  const holder = spawn("flock", ["-n", lock, "sh", "-c", "echo held; exec sleep 30"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => { try { process.kill(-holder.pid!, "SIGKILL"); } catch { /* already gone */ } });
  await new Promise<void>((resolve, reject) => {
    holder.stdout!.once("data", () => resolve());
    holder.once("exit", () => reject(new Error("the lock holder exited without taking the lock")));
  });
}

function listing(dir: string): string[] {
  return readdirSync(dir, { recursive: true }).map(String).sort();
}

test("W1-T15451 criterion 1: a report checks both writer namespaces and records the scope read-only", linux, (t) => {
  const s = setup(t);
  const before = { store: listing(s.store), archive: listing(s.archive), meta: statSync(s.store) };
  const r = s.run("report");
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, new RegExp(`^SCOPE store=${s.store} id=\\d+:\\d+ namespaces=host,container containers=writer-1 writer-2 aliases=${s.root}/alias$`, "m"));
  assert.match(r.out, /^RESULT eligible \(report only: nothing changed, no receipt written\)$/m);
  for (const name of ["scope", "group", "mode", "acl", "launch", "cgroup", "descriptor", "runtime", "raw", "guarded", "rollback"]) {
    assert.match(r.out, new RegExp(`^CHECK ${name} ok `, "m"), `${name} must be checked`);
  }
  // The host namespace and each current writer container both saw the raw and the guarded probe.
  const log = s.calls();
  assert.match(log, /^setpriv --reuid=65534 --regid=65534 --clear-groups bash/m);
  assert.match(log, /^setpriv --reuid=1000 --regid=4242 --groups=4242 -- /m);
  for (const c of ["writer-1", "writer-2"]) {
    assert.match(log, new RegExp(`^docker exec -u 65534:65534 ${c} bash`, "m"));
    assert.match(log, new RegExp(`^docker exec -u 1000:4242 ${c} /opt/rmd/rmd-claude-transcript-writer.sh`, "m"));
  }
  // Raw access is judged before the guarded path.
  assert.ok(log.indexOf("--reuid=65534") < log.indexOf("--reuid=1000"));
  // Nothing was changed: no group, mode, listing, receipt or archive folder.
  assert.deepEqual(listing(s.store), before.store);
  assert.deepEqual(listing(s.archive), before.archive);
  assert.equal(existsSync(s.receipt), false);
  assert.equal(statSync(s.store).mode, before.meta.mode);
  assert.equal(statSync(s.store).gid, before.meta.gid);
  assert.doesNotMatch(log, /chgrp|chmod|setfacl|usermod/);
});

test("W1-T15451 criterion 1: a report of an ineligible store says so and still writes nothing", linux, (t) => {
  const s = setup(t);
  s.put("acl", "user::rwx\nuser:mallory:rwx\ngroup::rwx\nmask::rwx\nother::---\n");
  const r = s.run("report");
  assert.equal(r.status, 1);
  assert.match(r.out, /^RESULT ineligible \(\d+ failed\)$/m);
  assert.equal(existsSync(s.receipt), false);
  assert.deepEqual(listing(s.archive), []);
});

test("W1-T15451 criterion 1: a report that really shells out to the host refuses a store it cannot verify", linux, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-enroll-real-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store");
  mkdirSync(store);
  const real = spawnSync(script, ["report", "--store", store], { encoding: "utf8", timeout: 20_000 });
  assert.ifError(real.error);
  assert.equal(real.status, 1, real.stdout + real.stderr);
  assert.match(real.stdout, /^CHECK (group|mode|launch|cgroup|runtime|raw|rollback) fail /m);
  assert.match(real.stdout, /^RESULT ineligible/m);
  assert.deepEqual(readdirSync(store), []);
  const usage = spawnSync(script, ["report"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(usage.status, 64);
  assert.match(usage.stderr, /Usage: rmd-transcript-enrollment\.sh/);
});

test("W1-T15451 criterion 1: a mount alias that is not the store makes the scope ineligible", linux, (t) => {
  const s = setup(t);
  const other = join(s.root, "other-store");
  mkdirSync(other);
  const r = s.run("report", ["--alias", other]);
  assert.equal(r.status, 1);
  assert.match(r.out, /^CHECK scope fail alias .*other-store is not this store/m);
  assert.equal(existsSync(s.receipt), false);
});

const unsafe: Array<{ name: string; check: string; mutate: (s: ReturnType<typeof setup>) => void }> = [
  { name: "an unexpected ACL entry", check: "acl", mutate: (s) => s.put("acl", "user::rwx\nuser:mallory:rwx\ngroup::rwx\nmask::rwx\nother::---\n") },
  { name: "a default ACL entry", check: "acl", mutate: (s) => s.put("acl", "user::rwx\ngroup::rwx\nother::---\ndefault:other::r-x\n") },
  { name: "an ACL that cannot be read", check: "acl", mutate: (s) => s.put("no-getfacl", "") },
  { name: "a store directory mode that is not the protected one", check: "mode", mutate: (s) => s.fakeStat(s.store, "0 4242 2777") },
  { name: "raw write access from the host", check: "raw", mutate: (s) => s.put("raw-host", `${OPENED}\n`) },
  { name: "raw write access from a writer container", check: "raw", mutate: (s) => s.put("raw-container", `${OPENED}\n`) },
  { name: "a raw probe that gives no verdict", check: "raw", mutate: (s) => s.put("raw-host", "setpriv: not found\n") },
  { name: "a guarded writer that cannot open the sentinel", check: "guarded", mutate: (s) => s.put("guarded-container", `${DENIED}\n`) },
  { name: "a missing sentinel", check: "raw", mutate: (s) => rmSync(join(s.store, SENTINEL)) },
  { name: "a retained descriptor", check: "descriptor", mutate: (s) => { mkdirSync(join(s.proc, "77", "fd"), { recursive: true }); symlinkSync(join(s.store, "projects", "a.jsonl"), join(s.proc, "77", "fd", "5")); } },
  { name: "a retained descriptor reached through a container path", check: "descriptor", mutate: (s) => { mkdirSync(join(s.proc, "78", "fd"), { recursive: true }); symlinkSync("/home/node/.claude/fleet-auth/claude/projects/b.jsonl", join(s.proc, "78", "fd", "9")); } },
  { name: "a current directory inside the store", check: "descriptor", mutate: (s) => { mkdirSync(join(s.proc, "79"), { recursive: true }); symlinkSync(join(s.store, "projects"), join(s.proc, "79", "cwd")); } },
  { name: "a populated cgroup", check: "cgroup", mutate: (s) => writeFileSync(join(s.cgroup, "child", "cgroup.procs"), "4321\n") },
  { name: "an unreadable cgroup", check: "cgroup", mutate: (s) => rmSync(s.cgroup, { recursive: true }) },
  { name: "a container that does not mount this store", check: "runtime", mutate: (s) => s.put("mount-source", "/somewhere/else\n") },
  { name: "a container launch path that is not the approved writer", check: "launch", mutate: (s) => s.put("container-sha", "0".repeat(64)) },
  { name: "a rollback that does not verify", check: "rollback", mutate: (s) => s.put("rollback", "broken") },
  { name: "a host launch path anyone could rewrite", check: "launch", mutate: (s) => s.fakeStat(writer, "0 0 777") },
];

for (const c of unsafe) {
  test(`W1-T15451 criterion 2: ${c.name} refuses enrollment and no receipt exists`, linux, (t) => {
    const s = setup(t);
    const runtime = s.runtime();
    c.mutate(s);
    const report = s.run("report");
    assert.equal(report.status, 1, report.out);
    assert.match(report.out, new RegExp(`^CHECK ${c.check} fail `, "m"));
    const r = s.run("enroll", ["--runtime", runtime]);
    assert.equal(r.status, 1, r.out + r.err);
    assert.match(r.out, new RegExp(`^CHECK ${c.check} fail `, "m"));
    assert.match(r.out, /^RESULT ineligible .*no receipt written$/m);
    assert.equal(existsSync(s.receipt), false);
    assert.deepEqual(listing(s.archive).filter((e) => e.includes("receipt")), []);
  });
}

test("W1-T15451 criterion 2: a changed runtime refuses enrollment", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  s.put("runtime", "sha256:image-2 2026-12-24T11:00:00Z\n");
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^RESULT ineligible: the runtime changed since the report/m);
  assert.equal(existsSync(s.receipt), false);
  // The same fingerprint, taken afresh, is the one an enrollment may then name.
  const again = s.run("enroll", ["--runtime", s.runtime()]);
  assert.equal(again.status, 0, again.out + again.err);
});

test("W1-T15451 criterion 2: an enrollment that names no report runtime is refused before any probe", linux, (t) => {
  const s = setup(t);
  for (const extra of [[], ["--runtime", "not-a-hash"]]) {
    const r = s.run("enroll", extra);
    assert.equal(r.status, 78, r.out + r.err);
    assert.match(r.err, /--runtime must be the RUNTIME a report printed/);
  }
  assert.equal(s.calls(), "");
  assert.equal(existsSync(s.receipt), false);
});

test("W1-T15451 criterion 3: only root enrolls, and under the exclusive claim it publishes one exact receipt", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  s.put("calls.log", "");
  const before = Math.floor(Date.now() / 1000);
  const r = s.run("enroll", ["--runtime", runtime, "--ttl", "600"]);
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /^RESULT enrolled: receipt .*\/active\/enrollment-receipt valid until \d+$/m);
  // Every live fact was rechecked while this process held the store lock.
  assert.match(s.calls(), /^claim-probe 73$/m);
  assert.doesNotMatch(s.calls(), /^claim-probe 0$/m);
  const lines = readFileSync(s.receipt, "utf8").trimEnd().split("\n");
  const pin = readFileSync(join(s.store, ".rmd-transcript-writers.lock-id"), "utf8").trim().split(" ");
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "rmd-enrollment-receipt v1");
  assert.equal(lines[1], `store=${pin[0]}`);
  assert.equal(lines[2], `lock=${pin[1]}`);
  assert.equal(lines[3], "boot=0a1b2c3d-1111-2222-3333-444455556666");
  assert.equal(lines[4], `runtime=${runtime}`);
  const issued = Number(lines[5]!.slice("issued=".length));
  const expires = Number(lines[6]!.slice("expires=".length));
  assert.ok(issued >= before && issued <= before + 20);
  assert.equal(expires - issued, 600);
  assert.equal(statSync(s.receipt).mode & 0o777, 0o600);
  assert.deepEqual(listing(join(s.archive, "active")), ["enrollment-receipt"]);
  // Verification accepts it only with the root-owned metadata an enrollment leaves.
  s.fakeStat(s.receipt, "0 0 600");
  const ok = s.run("verify");
  assert.equal(ok.status, 0, ok.out + ok.err);
  assert.match(ok.out, /^receipt valid until \d+$/m);
});

test("W1-T15451 criterion 3: a caller that is not root publishes nothing", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  s.put("uid", "1000\n");
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 77, r.out + r.err);
  assert.match(r.err, /only root may publish a receipt/);
  assert.equal(existsSync(s.receipt), false);
  assert.deepEqual(listing(s.archive), []);
});

test("W1-T15451 criterion 3: a store whose exclusive claim is held by a writer gets no receipt", linux, async (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  await holdLock(t, s.lock);
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 75, r.out + r.err);
  assert.match(r.err, /the exclusive claim on the store is not available/);
  assert.equal(existsSync(s.receipt), false);
});

// The approved launcher itself, not a stand-in, opens the sentinel on the host and in each container.
const realWriter = (s: ReturnType<typeof setup>): NodeJS.ProcessEnv => ({ TEST_REAL_WRITER: "1", CLAUDE_CONFIG_DIR: s.store });
const realWriterArgs = (s: ReturnType<typeof setup>): string[] => ["--container-store", s.store, "--container-launch", writer];

test("W1-T15451 criterion 3: enrollment through the real shared-lock writer publishes a receipt and keeps the archiver out", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  s.put("calls.log", "");
  // The launcher blocks on the store's shared lock, so a claim held exclusively by enrollment would hang here.
  const r = s.run("enroll", ["--runtime", runtime, ...realWriterArgs(s)], realWriter(s));
  assert.equal(r.status, 0, r.out + r.err);
  assert.match(r.out, /^CHECK guarded ok host and 2 container\(s\) open the sentinel through the launcher$/m);
  assert.match(r.out, /^RESULT enrolled: receipt /m);
  assert.equal(existsSync(s.receipt), true);
  // While each guarded writer ran, an exclusive claim (the archiver's) was still refused.
  const claims = s.calls().split("\n").filter((l) => l.startsWith("guarded-claim"));
  assert.deepEqual(claims, ["guarded-claim 73", "guarded-claim 73", "guarded-claim 73"]);
  // The claim was won back before the receipt: a probe taken after enrollment finds it free again.
  assert.equal(spawnSync("flock", ["-n", "-E", "73", s.lock, "true"]).status, 0);
});

test("W1-T15451 criterion 3: a writer that starts during the guarded probe costs the store its receipt", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  s.put("sneak", "");
  const r = s.run("enroll", ["--runtime", runtime, ...realWriterArgs(s)], realWriter(s));
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^CHECK guarded fail the exclusive claim could not be regained after the probes/m);
  assert.match(r.out, /^RESULT ineligible \(\d+ failed\): no receipt written$/m);
  assert.equal(existsSync(s.receipt), false);
});

test("W1-T15451 criterion 3: a report does not hang on a store whose exclusive claim is held", linux, async (t) => {
  const s = setup(t);
  await holdLock(t, s.lock);
  const r = s.run("report", realWriterArgs(s), { ...realWriter(s), RMD_ENROLLMENT_PROBE_TIMEOUT: "1" });
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /^CHECK guarded fail host: the guarded writer could not open the sentinel/m);
  assert.equal(existsSync(s.receipt), false);
});

test("W1-T15451 criterion 3: a store that is not enrolled for writer coordination gets no receipt", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  rmSync(join(s.store, ".rmd-transcript-writers.lock-id"));
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 75, r.out + r.err);
  assert.match(r.err, /not enrolled for writer coordination/);
  assert.equal(existsSync(s.receipt), false);
});

test("W1-T15451 criterion 3: an archive root inside the store or a receipt lifetime above the bound is refused", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  const inside = join(s.store, "archive");
  mkdirSync(inside);
  const a = spawnSync(script, ["enroll", ...s.args.map((v) => (v === s.archive ? inside : v)), "--runtime", runtime], { env: s.env, encoding: "utf8" });
  assert.equal(a.status, 78, a.stdout + a.stderr);
  assert.match(a.stderr, /archive root is inside the store/);
  const b = s.run("enroll", ["--runtime", runtime, "--ttl", "7200"]);
  assert.equal(b.status, 64);
  assert.equal(existsSync(s.receipt), false);
});

test("W1-T15451 criterion 3: an unexpired receipt of another store is never replaced", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  mkdirSync(join(s.archive, "active"));
  const future = Math.floor(Date.now() / 1000) + 600;
  writeFileSync(s.receipt, [
    "rmd-enrollment-receipt v1", "store=9:9", "lock=9:10", "boot=0a1b2c3d-1111-2222-3333-444455556666",
    `runtime=${"a".repeat(64)}`, `issued=${future - 600}`, `expires=${future}`, "",
  ].join("\n"), { mode: 0o600 });
  s.fakeStat(s.receipt, "0 0 600");
  const before = readFileSync(s.receipt, "utf8");
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /an unexpired receipt of another store holds this label/);
  assert.equal(readFileSync(s.receipt, "utf8"), before);
});

test("W1-T15451 criterion 3: a receipt is rejected once expired, moved to another store, another boot or altered", linux, (t) => {
  const s = setup(t);
  const enrolled = s.run("enroll", ["--runtime", s.runtime()]);
  assert.equal(enrolled.status, 0, enrolled.out + enrolled.err);
  const good = readFileSync(s.receipt, "utf8");
  s.fakeStat(s.receipt, "0 0 600");
  assert.equal(s.run("verify").status, 0);
  const rewrite = (text: string) => writeFileSync(s.receipt, text, { mode: 0o600 });
  const now = Math.floor(Date.now() / 1000);

  // Expiry.
  rewrite(good.replace(/issued=\d+/, `issued=${now - 700}`).replace(/expires=\d+/, `expires=${now - 100}`));
  let r = s.run("verify");
  assert.equal(r.status, 1);
  assert.match(r.out, /receipt is expired or not yet valid/);
  // A lifetime beyond the bound is not short-lived.
  rewrite(good.replace(/issued=\d+/, `issued=${now - 10}`).replace(/expires=\d+/, `expires=${now + 5000}`));
  r = s.run("verify");
  assert.match(r.out, /receipt lifetime is out of bounds/);
  // Another boot.
  rewrite(good);
  writeFileSync(s.bootFile, "ffffffff-0000-0000-0000-000000000000\n");
  r = s.run("verify");
  assert.equal(r.status, 1);
  assert.match(r.out, /receipt belongs to another boot/);
  writeFileSync(s.bootFile, "0a1b2c3d-1111-2222-3333-444455556666\n");
  // Another store: a receipt copied under a second store's label names the first store's identity.
  const second = join(s.root, "second");
  mkdirSync(second);
  enrollTranscriptStore({ root: s.root }, second);
  mkdirSync(join(s.archive, "older"));
  writeFileSync(join(s.archive, "older", "enrollment-receipt"), good, { mode: 0o600 });
  s.fakeStat(join(s.archive, "older", "enrollment-receipt"), "0 0 600");
  const swapped = s.args.map((v) => (v === s.store ? second : v === "active" ? "older" : v));
  const other = spawnSync(script, ["verify", ...swapped], { env: s.env, encoding: "utf8" });
  assert.equal(other.status, 1, other.stdout + other.stderr);
  assert.match(other.stdout, /receipt names another store/);
  // Tampering: an extra line, a malformed field, a non-root owner or a symlink.
  rewrite(good + "extra=1\n");
  assert.match(s.run("verify").out, /receipt missing or malformed/);
  rewrite(good.replace(/runtime=.*/, "runtime=short"));
  assert.match(s.run("verify").out, /receipt missing or malformed/);
  rewrite(good);
  s.fakeStat(s.receipt, "1000 1000 600");
  assert.match(s.run("verify").out, /receipt missing or malformed/);
  s.fakeStat(s.receipt, "0 0 600");
  rmSync(s.receipt);
  writeFileSync(join(s.root, "elsewhere"), good, { mode: 0o600 });
  symlinkSync(join(s.root, "elsewhere"), s.receipt);
  assert.match(s.run("verify").out, /receipt missing or malformed/);
  rmSync(s.receipt);
  assert.match(s.run("verify").out, /receipt missing or malformed/);
});

test("W1-T15451 criterion 3: a receipt is not published when its atomic write fails", linux, (t) => {
  const s = setup(t);
  const runtime = s.runtime();
  // A directory where the receipt belongs cannot be replaced by the final rename.
  mkdirSync(join(s.archive, "active", "enrollment-receipt"), { recursive: true });
  const r = s.run("enroll", ["--runtime", runtime]);
  assert.equal(r.status, 1, r.out + r.err);
  assert.match(r.out, /the receipt could not be written atomically: no receipt written/);
  assert.deepEqual(listing(join(s.archive, "active")), ["enrollment-receipt"]);
  assert.equal(statSync(s.receipt).isDirectory(), true);
});
