import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { restoreState, snapshotState } from "#src/lib/ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STAMP = "2026-12-26T04:17:00.000Z";
const NAME = "state-backup.2026-12-26T04-17-00-000Z";
const ROW = '{"step":"run.start","task_id":"snapshot-fixture"}\n';
const DISK_ID = "/subscriptions/test/resourceGroups/rg/providers/Microsoft.Compute/disks/data";

// Only the external Docker/Azure boundaries are faked: the container command runs this
// checkout's snapshotState and the host script handles verification, expiry and receipts.
const DOCKER = `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
const a = process.argv.slice(2), e = process.env;
if (a[0] === 'info') console.log(e.TEST_ROOT);
else if (a[0] === 'ps') console.log('fleet');
else if (a[0] === 'inspect') console.log(a[2].includes('.Name') ? '/fleet|remudero|/home/node/Remudero' : e.RMD_STATE_DIR);
else if (a[0] === 'run') {
  appendFileSync(e.TEST_ROOT + '/snapshots', String(existsSync(e.RMD_RECYCLE_HOST_LOCK + '.reclaim')) + '\\n');
  if (e.TEST_HOLD) {
    writeFileSync(e.TEST_ROOT + '/started', '');
    while (!existsSync(e.TEST_ROOT + '/release')) await delay(20);
  }
  const mounts = [];
  for (let i = 0; i < a.length; i++) if (a[i] === '-v') {
    const [src, dst] = a[++i].split(':'); mounts.push([dst, src]);
  }
  let code = a[a.indexOf('-e') + 1].replaceAll('/app/', e.TEST_REPO + '/');
  for (const [dst, src] of mounts) code = code.replaceAll(dst, src);
  code = code.replace(/snapshotState\\(([^;]+)\\)/, 'snapshotState($1, {now: () => new Date("${STAMP}")})');
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    cwd: e.TEST_REPO, stdio: 'inherit', env: {...e, NODE_V8_COVERAGE: undefined}
  });
  process.exit(child.status ?? 1);
}
`;

const AZ = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv.slice(2), e = process.env, root = e.TEST_ROOT;
const opt = k => a[a.indexOf(k) + 1];
const name = opt('-n');
appendFileSync(root + '/az-calls', JSON.stringify(a) + '\\n');
appendFileSync(root + '/az-locks', String(existsSync(e.RMD_RECYCLE_HOST_LOCK + '.reclaim')) + '\\n');
const file = root + '/remote';
const rows = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [];
const fail = message => { console.error(message); process.exit(1); };
switch (a.slice(0, 2).join(' ')) {
  case 'disk show': console.log('${DISK_ID}|eastus'); break;
  case 'snapshot create': {
    const prior = rows.find(r => r.name === name);
    if (e.TEST_AZ_MODE === 'quota') fail('(QuotaExceeded) full');
    if (e.TEST_AZ_MODE && !existsSync(root + '/collision')) {
      writeFileSync(root + '/collision', '');
      rows.push({name, source: e.TEST_AZ_MODE === 'wrong-disk' ? 'another-disk' : opt('--source'),
        status: e.TEST_AZ_MODE === 'busy' || e.TEST_AZ_MODE === 'retry-fails' ? 'Creating' : 'Succeeded'});
      writeFileSync(file, JSON.stringify(rows));
      fail(e.TEST_AZ_MODE === 'taken' ? '(ResourceAlreadyExists) already exists' : '(OperationNotAllowed) operation holds name');
    }
    if (e.TEST_AZ_MODE === 'retry-fails' || prior) fail('(OperationNotAllowed) operation holds name');
    rows.push({name, source: opt('--source'), status: 'Succeeded'});
    writeFileSync(file, JSON.stringify(rows)); break;
  }
  case 'snapshot show': {
    const row = rows.find(r => r.name === name);
    if (!row) fail('(ResourceNotFound) missing');
    console.log([row.status, 'fleet-state-backup', 'host-update', row.source].join('|')); break;
  }
  case 'snapshot list': for (const row of rows) console.log(row.name); break;
  case 'snapshot delete': writeFileSync(file, JSON.stringify(rows.filter(r => r.name !== name))); break;
  default: fail('unexpected Azure invocation');
}
`;

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-concurrent-snapshots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["bin", "volume/state", "config", "home"]) mkdirSync(join(root, dir), { recursive: true });
  const state = join(root, "volume/state"), backups = join(root, "volume/state-backups");
  writeFileSync(join(state, "ledger.ndjson"), ROW);
  writeFileSync(join(root, "config/settings.json"), '{"workerProviders":["codex"]}\n');
  writeFileSync(join(root, "bin/docker"), DOCKER, { mode: 0o755 });
  writeFileSync(join(root, "bin/az-fake"), AZ, { mode: 0o755 });
  writeFileSync(join(root, "bin/sync"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "bin/sleep"), '#!/usr/bin/env bash\ntouch "$TEST_ROOT/waited"\nexec /bin/sleep "$@"\n', { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: join(root, "home"), XDG_STATE_HOME: join(root, "home/.local/state"),
    PATH: `${join(root, "bin")}:${process.env.PATH}`, TEST_ROOT: root, TEST_REPO: REPO_ROOT,
    NODE_V8_COVERAGE: undefined, RMD_STATE_DIR: join(root, "volume"), RMD_STATE_BACKUP_DIR: backups,
    RMD_CONTAINER_CONFIG_DIR: join(root, "config"), RMD_STATE_SNAPSHOT_RECEIPT: join(root, "receipt"),
    RMD_RECYCLE_HOST_LOCK: join(root, "recycle.lock"), RMD_RECLAIM_LOCK_WAIT_S: "1", RMD_RECYCLE_LOCK_POLL_S: "1",
    RMD_STATE_OFFHOST: "azure-disk-snapshot:rg/data", RMD_STATE_OFFHOST_AZ: join(root, "bin/az-fake"),
    RMD_STATE_BACKUP_KEEP: "2", RMD_STATE_OFFHOST_KEEP: "7", RMD_GIT_RECLAIM_DIRS: join(root, "no-git"),
    RMD_AGENT_HISTORY_DIRS: join(root, "no-history"), RMD_CODEX_DIR: join(root, "no-codex"),
    RMD_CLAUDE_DIR: join(root, "no-claude"), RMD_OP_DIR: join(root, "no-op"),
  };
  const args = [join(REPO_ROOT, "deploy/host-update.sh"), "--reclaim-only"];
  const run = (extra: NodeJS.ProcessEnv = {}) => spawnSync("bash", args, {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...env, ...extra }, timeout: 30_000,
  });
  const archives = () => existsSync(backups) ? readdirSync(backups).filter(n => n.startsWith("state-backup.")).sort() : [];
  const azCalls = () => readFileSync(join(root, "az-calls"), "utf8").trim().split("\n").map(s => JSON.parse(s) as string[]);
  return { root, state, backups, env, args, run, archives, azCalls };
}

function assertVerified(archive: string, restored: string) {
  restoreState(archive, restored);
  assert.equal(readFileSync(join(restored, "ledger.ndjson"), "utf8"), ROW);
}

test("W1-T14009 criterion 1: a concurrent reclaim waits then skips snapshots and off-host work naming the holder", async t => {
  const f = fixture(t);
  const first = spawn("bash", f.args, { cwd: REPO_ROOT, env: { ...f.env, TEST_HOLD: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(first, "close");
  let output = "";
  first.stdout.on("data", b => { output += b; });
  first.stderr.on("data", b => { output += b; });
  try {
    for (let n = 0; n < 500 && !existsSync(join(f.root, "started")); n++) await delay(20);
    assert.ok(existsSync(join(f.root, "started")), output);
    const started = Date.now();
    const second = f.run();
    assert.equal(second.status, 0, second.stderr);
    assert.ok(Date.now() - started >= 1000, "the second invocation must wait the configured interval");
    assert.match(second.stdout, new RegExp(`SKIPPING state snapshot and off-host copy.*host-update --reclaim-only \\(pid ${first.pid}\\)`));
    assert.equal(second.stdout.split("\n").filter(s => s.includes("host reclaim lock")).length, 1);
    assert.equal(readFileSync(join(f.root, "snapshots"), "utf8"), "true\n");
    assert.equal(existsSync(join(f.root, "az-calls")), false);
    assert.equal(existsSync(join(f.root, "receipt")), false, "a skip must not overwrite the holder's receipt");
  } finally {
    writeFileSync(join(f.root, "release"), "");
    const [code] = await exited;
    assert.equal(code, 0, output);
  }
  assert.equal(existsSync(`${f.env.RMD_RECYCLE_HOST_LOCK}.reclaim`), false);
  assert.equal(f.archives().length, 1);
  assert.ok(readFileSync(join(f.root, "az-locks"), "utf8").trim().split("\n").every(s => s === "true"), "the holder keeps its lock through all off-host operations");
});

test("a reclaim waiting on the same host resumes when the holder releases", async t => {
  const f = fixture(t);
  const lock = `${f.env.RMD_RECYCLE_HOST_LOCK}.reclaim`;
  mkdirSync(lock);
  writeFileSync(join(lock, "holder"), `${process.pid} earlier-reclaim\n`);
  const child = spawn("bash", f.args, { cwd: REPO_ROOT, env: { ...f.env, RMD_RECLAIM_LOCK_WAIT_S: "5" }, stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "close");
  let output = "";
  child.stdout.on("data", b => { output += b; });
  child.stderr.on("data", b => { output += b; });
  try {
    for (let n = 0; n < 500 && !existsSync(join(f.root, "waited")); n++) await delay(20);
    assert.ok(existsSync(join(f.root, "waited")), output);
    assert.equal(existsSync(join(f.root, "snapshots")), false, "the live holder excludes snapshots");
  } finally {
    rmSync(lock, { recursive: true });
    const [code] = await exited;
    assert.equal(code, 0, output);
  }
  assert.equal(f.archives().length, 1);
  assert.doesNotMatch(output, /SKIPPING state snapshot/);
});

test("W1-T14009 criterion 2: fixed-clock archives get unique suffixes and verification, expiry and receipts count them", t => {
  const f = fixture(t);
  const first = snapshotState(f.state, f.backups, { now: () => new Date(STAMP) });
  const second = snapshotState(f.state, f.backups, { now: () => new Date(STAMP) });
  assert.equal(basename(first.archiveDir), NAME);
  assert.match(basename(second.archiveDir), new RegExp(`^${NAME.replaceAll(".", "\\.")}-${process.pid}-0000000001$`));
  assertVerified(first.archiveDir, join(f.root, "restore-first"));
  assertVerified(second.archiveDir, join(f.root, "restore-second"));
  for (let n = 2; n <= 12; n++) {
    const archive = snapshotState(f.state, f.backups, { now: () => new Date(STAMP) });
    assert.equal(basename(archive.archiveDir), `${NAME}-${process.pid}-${String(n).padStart(10, "0")}`);
  }
  // An earlier writer can have a larger PID (host PID reuse or a different container).
  // Keep the real archives, giving that prior writer's suffix to each before the shell run.
  const priorPid = process.platform === "darwin" ? 99_999 : 999_999;
  for (const name of f.archives().filter(n => n !== NAME)) {
    renameSync(join(f.backups, name), join(f.backups, name.replace(`-${process.pid}-`, `-${priorPid}-`)));
  }
  const run = f.run();
  assert.equal(run.status, 0, run.stderr);
  const names = f.archives();
  assert.equal(names.length, 2, "expiry must include every suffixed archive");
  assert.ok(!names.includes(NAME), "the oldest bare archive expires");
  assert.ok(!names.includes(basename(second.archiveDir)), "older suffixed archives expire too");
  assert.ok(names.includes(`${NAME}-${priorPid}-0000000012`), "the newest prior archive remains beside this run's archive");
  assert.match(run.stdout, new RegExp(`expired ${NAME.replaceAll(".", "\\.")} \\(keeping the newest 2\\)`));
  assert.equal(run.stdout.split("\n").filter(s => s.includes("state snapshot —") && s.endsWith(" verified")).length, 1);
  assert.match(readFileSync(join(f.root, "receipt"), "utf8"), /result=ok\n.*\narchives=1\noffhost=ok\nreason=\n/);
  for (const name of names) assertVerified(join(f.backups, name), join(f.root, `restore-${name}`));
});

test("W1-T14009 criterion 3: taken or in-use Azure names verify a duplicate or retry once under a fresh name", t => {
  for (const mode of ["taken", "duplicate", "busy", "wrong-disk"]) {
    const f = fixture(t);
    const run = f.run({ TEST_AZ_MODE: mode });
    assert.equal(run.status, 0, `${mode}: ${run.stderr}`);
    assert.doesNotMatch(run.stdout + run.stderr, /STATE SNAPSHOT OFF-HOST COPY FAILED/);
    const creates = f.azCalls().filter(a => a[0] === "snapshot" && a[1] === "create");
    const retry = mode === "busy" || mode === "wrong-disk";
    assert.equal(creates.length, retry ? 2 : 1);
    if (retry) {
      const names = creates.map(a => a[a.indexOf("-n") + 1]);
      assert.ok(names[1].startsWith(names[0] + "-"));
      assert.notEqual(names[0], names[1]);
    } else assert.match(run.stdout, /duplicate verified copy of data/);
    assert.match(readFileSync(join(f.root, "receipt"), "utf8"), /offhost=ok/);
  }
});

test("snapshot publication retries a rename race and propagates unrelated filesystem failures", t => {
  for (const code of ["ENOTEMPTY", "EEXIST", "EACCES"]) {
    const f = fixture(t);
    const rename = fs.renameSync;
    let raced = false;
    const mock = t.mock.method(fs, "renameSync", (from: Parameters<typeof renameSync>[0], to: Parameters<typeof renameSync>[1]) => {
      if (!raced && to === join(f.backups, NAME)) {
        raced = true;
        if (code !== "EACCES") {
          mkdirSync(to);
          writeFileSync(join(to, "ledger.ndjson"), ROW);
        }
        throw Object.assign(new Error(`publication: ${code}`), { code });
      }
      return rename(from, to);
    });
    syncBuiltinESMExports();
    try {
      if (code === "EACCES") {
        assert.throws(() => snapshotState(f.state, f.backups, { now: () => new Date(STAMP) }), /publication: EACCES/);
        assert.deepEqual(readdirSync(f.backups), [], "a failed publication cleans its staging directory");
      } else {
        const result = snapshotState(f.state, f.backups, { now: () => new Date(STAMP) });
        assert.notEqual(basename(result.archiveDir), NAME);
        assert.equal(f.archives().length, 2);
        assertVerified(result.archiveDir, join(f.root, "restored"));
      }
      assert.ok(raced);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  }
});

test("Azure quota errors and a failed collision retry still fail the nightly rung", t => {
  for (const mode of ["quota", "retry-fails"]) {
    const f = fixture(t);
    const run = f.run({ TEST_AZ_MODE: mode });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stderr, /STATE SNAPSHOT OFF-HOST COPY FAILED/);
    assert.equal(f.azCalls().filter(a => a[1] === "create").length, mode === "quota" ? 1 : 2);
    assert.match(readFileSync(join(f.root, "receipt"), "utf8"), /result=failed/);
    assert.equal(existsSync(`${f.env.RMD_RECYCLE_HOST_LOCK}.reclaim`), false);
  }
});

test("W1-T14009 criterion 4: an uncontended nightly run preserves bare names, copies, verification, expiry and receipt", t => {
  const f = fixture(t);
  for (const day of [23, 24]) snapshotState(f.state, f.backups, { now: () => new Date(`2026-12-${day}T04:17:00.000Z`) });
  const run = f.run();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(f.root, "snapshots"), "utf8"), "true\n", "the unchanged archive is now published inside the reclaim lock");
  assert.deepEqual(f.archives(), ["state-backup.2026-12-24T04-17-00-000Z", NAME]);
  assert.match(run.stdout, /state-backup.2026-12-26T04-17-00-000Z verified/);
  assert.match(run.stdout, /expired state-backup.2026-12-23T04-17-00-000Z \(keeping the newest 2\)/);
  assert.equal(readFileSync(join(f.backups, NAME, "container-config/settings.json"), "utf8"), '{"workerProviders":["codex"]}\n');
  assertVerified(join(f.backups, NAME), join(f.root, "restored"));
  assert.match(readFileSync(join(f.root, "receipt"), "utf8"), /^result=ok\nts=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\narchives=1\noffhost=ok\nreason=\n$/);
  const creates = f.azCalls().filter(a => a[1] === "create");
  assert.equal(creates.length, 1);
  assert.match(creates[0][creates[0].indexOf("-n") + 1], /^data-\d{8}T\d{6}Z$/);
  assert.equal(creates[0][creates[0].indexOf("--source") + 1], DISK_ID);
  assert.equal(existsSync(`${f.env.RMD_RECYCLE_HOST_LOCK}.reclaim`), false);
});
