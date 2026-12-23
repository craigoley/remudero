import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { hostResourceStatePath, parseHeartbeatPayload, runHostResourcePass, type HostResourcePorts } from "#src/lib/host-resource-gardener.js";
import { STATE_BACKUP_EXCLUDED_RELPATHS } from "#src/lib/ledger.js";
import { runBeat, REPO_ROOT } from "#test/helpers/fleet-heartbeat-harness.js";

const PROOF = "test/a-failed-nightly-backup-alarms-the-fleet.test.ts";
const NOW = Date.parse("2026-10-05T12:00:00Z");
const HOUR = 3_600_000;
const DATE = `#!/bin/sh
case "$*" in
  '-u +%s') echo 1791201600 ;;
  '-u +%Y-%m-%dT%H:%M:%SZ') echo 2026-10-05T12:00:00Z ;;
  *) exec /bin/date "$@" ;;
esac
`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "rmd-backup-alarm-"));
  const home = join(dir, "home");
  const root = join(dir, "volume");
  const bin = join(dir, "bin");
  const config = join(dir, "container-config");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(home);
  mkdirSync(bin);
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, "config.json"), '{"workerProviders":["claude"]}\n', { mode: 0o600 });
  writeFileSync(join(root, "state", "ledger.ndjson"), '{"step":"run.start"}\n');
  writeFileSync(join(bin, "docker"), `#!/bin/bash
case "$1 $2" in
  'info --format') echo "$BACKUP_ROOT"; exit 0 ;;
  'system df') exit 0 ;;
esac
case "$1" in
  ps)
    if [ "$BACKUP_MODE" = ps-failed ] && [ -f "$BACKUP_ROOT/ps-called" ]; then exit 1; fi
    touch "$BACKUP_ROOT/ps-called"
    echo c0ffee ;;
  inspect) case "$*" in *.Source*) echo "$BACKUP_ROOT" ;; *) echo '/daemon|rmd-local:latest|/home/node/Remudero ' ;; esac ;;
  run)
    case "$*" in *STATE_SNAPSHOT_LINKS_EVERY_UNCHANGED_FILE*) exit "\${BACKUP_LINKS_RC:-0}" ;; esac
    printf '%s\\n' "$@" > "$BACKUP_ROOT/snapshot-run-args"
    case "$BACKUP_MODE" in
      failed) echo 'image unavailable' >&2; exit 125 ;;
      silent) exit 0 ;;
    esac
    night=0
    while :; do
      archive=$(printf 'state-backup.2026-10-05T12-00-00-%03dZ' "$night")
      [ -d "$BACKUP_ROOT/state-backups/$archive" ] || break
      night=$((night + 1))
    done
    mkdir -p "$BACKUP_ROOT/state-backups/$archive"
    cp "$BACKUP_ROOT/state/ledger.ndjson" "$BACKUP_ROOT/state-backups/$archive/ledger.ndjson"
    echo "RMD_STATE_SNAPSHOT $archive 1 0 0 0" ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "az"), `#!/bin/sh
case "$1 $2" in
  'disk show') echo '/disk/id|eastus' ;;
  'snapshot create') if [ "$OFFHOST_MODE" = failed ]; then echo 'expired Azure login' >&2; exit 1; fi ;;
  'snapshot show') echo 'Succeeded|fleet-state-backup|host-update|/disk/id' ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "date"), DATE, { mode: 0o755 });
  const receipt = join(home, ".local/state/remudero/state-snapshot.receipt");
  const rung = (mode = "ok", extra: NodeJS.ProcessEnv = {}, args = ["--reclaim-only"]) => spawnSync("bash", [join(REPO_ROOT, "deploy/host-update.sh"), ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_STATE_HOME: "", PATH: `${bin}:${process.env.PATH}`, BACKUP_ROOT: root, BACKUP_MODE: mode,
      OFFHOST_MODE: "ok", RMD_STATE_DIR: root, RMD_STATE_OFFHOST: "", RMD_STATE_BACKUP_DIR: "", RMD_STATE_SNAPSHOT_RECEIPT: "",
      RMD_CONTAINER_CONFIG_DIR: config,
      RMD_STATE_OFFHOST_AZ: join(bin, "az"), RMD_STATE_BACKUP_KEEP: "7", RMD_STATE_OFFHOST_KEEP: "7", ...extra },
  });
  const beat = (path = receipt) => {
    const b = runBeat({ dateStub: DATE, env: { RMD_STATE_SNAPSHOT_RECEIPT: path } });
    assert.equal(b.status, 0, b.stderr);
    return b.published;
  };
  return { dir, root, receipt, rung, beat, read: () => parseHeartbeatPayload(readFileSync(receipt, "utf8")) };
}

function gardener(dir: string) {
  let beats: Array<{ host: string; payload: string }> = [];
  const escalations: Escalation[] = [];
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const ports: HostResourcePorts = {
    stateDir: dir, clock: fixedClock(NOW), readHeartbeats: () => beats, planOrigins: () => [],
    log: (step, extra) => rows.push({ step, extra }), escalate: (e) => { escalations.push(e); return "https://issue/backup"; },
  };
  return { ports, escalations, rows, pass: (payload: string, host = "azure") => { beats = [{ host, payload }]; return runHostResourcePass(ports); } };
}

function seedReceipt(path: string, ageMs: number, result = "ok", offhost = "not-configured") {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `result=${result}\nts=${new Date(NOW - ageMs).toISOString()}\narchives=1\noffhost=${offhost}\nreason=seeded failure\n`);
}

test(`${PROOF}: a failed nightly run reaches the beat, alarms once per host, and recovers`, () => {
  const f = fixture();
  try {
    const g = gardener(f.dir);
    const failed = f.rung("failed");
    assert.equal(failed.status, 1, failed.stderr);
    assert.ok(existsSync(f.receipt), "the nightly writer must publish a receipt even on failure");
    const receipt = f.read();
    assert.equal(receipt.result, "failed");
    assert.equal(receipt.archives, "0");
    assert.equal(receipt.offhost, "not-configured");
    assert.match(receipt.reason!, /STATE SNAPSHOT FAILED.*exited 125/);
    const beat = f.beat();
    const fields = parseHeartbeatPayload(beat);
    assert.equal(fields.backup_verdict, `FAILED: ${receipt.reason}`);
    assert.equal(fields.backup_ts, receipt.ts);
    assert.equal(fields.backup_offhost, receipt.offhost);
    g.pass(beat);
    g.pass(beat);
    g.pass(beat, "mini");
    assert.equal(g.escalations.length, 2);
    assert.deepEqual(g.escalations.map((e) => e.taskId).sort(), ["host-state-backup-azure", "host-state-backup-mini"]);
    assert.match(g.escalations[0]!.detail, /exited 125/);
    assert.equal(g.escalations[0]!.headDedup, "independent");
    const persisted = JSON.parse(readFileSync(hostResourceStatePath(f.dir), "utf8"));
    assert.equal(persisted.stateBackup.azure.verdict, fields.backup_verdict);
    assert.ok(persisted.stateBackup.azure.escalatedAt);
    runHostResourcePass({ ...g.ports, readHeartbeats: () => [{ host: "azure", payload: beat }] });
    assert.equal(g.escalations.length, 2, "a restarted pass must retain the episode");
    assert.equal(f.rung().status, 0);
    const ok = f.beat();
    assert.equal(parseHeartbeatPayload(ok).backup_verdict, "ok");
    assert.equal(f.read().archives, "1");
    g.pass(ok);
    g.pass(ok);
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 1);
    assert.equal(JSON.parse(readFileSync(hostResourceStatePath(f.dir), "utf8")).stateBackup.azure.verdict, "ok");
    assert.equal(g.escalations.length, 2);
    g.pass(beat);
    assert.equal(g.escalations.length, 3, "recovery permits a subsequent failure episode");
    assert.equal(readFileSync(join(f.root, "state/ledger.ndjson"), "utf8"), '{"step":"run.start"}\n');
    assert.deepEqual(readdirSync(join(f.receipt, "..")).sort(), ["state-snapshot.receipt"], "atomic write leaves no temporary receipt");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: an Azure copy failure travels through the same alarm and a verified copy recovers`, () => {
  const f = fixture();
  try {
    const env = { RMD_STATE_OFFHOST: "azure-disk-snapshot:rg/disk", OFFHOST_MODE: "failed" };
    assert.equal(f.rung("ok", env).status, 1);
    assert.equal(f.read().result, "failed");
    assert.equal(f.read().offhost, "failed");
    assert.equal(f.read().archives, "1");
    assert.match(f.read().reason!, /OFF-HOST COPY FAILED.*snapshot create/);
    const g = gardener(f.dir);
    g.pass(f.beat());
    assert.equal(g.escalations.length, 1);
    assert.match(g.escalations[0]!.detail, /Off-host: failed/);
    assert.equal(f.rung("ok", { ...env, OFFHOST_MODE: "ok" }).status, 0);
    assert.equal(f.read().offhost, "ok");
    assert.equal(f.read().reason, "");
    g.pass(f.beat());
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 1);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: a missed run ages past 26 hours and alarms once while unknown stays silent`, () => {
  const f = fixture();
  try {
    const g = gardener(f.dir);
    const unknown = f.beat();
    assert.equal(parseHeartbeatPayload(unknown).backup_verdict, "unknown — no snapshot receipt");
    g.pass(unknown);
    assert.equal(g.escalations.length, 0);
    seedReceipt(f.receipt, 26 * HOUR);
    assert.equal(parseHeartbeatPayload(f.beat()).backup_verdict, "ok", "26 hours is still fresh");
    seedReceipt(f.receipt, 26 * HOUR + 1000);
    const stale = f.beat();
    assert.match(parseHeartbeatPayload(stale).backup_verdict!, /^STALE — last nightly snapshot run 26h0m ago$/);
    g.pass(stale);
    g.pass(stale);
    assert.equal(g.escalations.length, 1);
    g.pass(unknown);
    g.pass(stale);
    assert.equal(g.escalations.length, 1, "unknown cannot clear an alarm");
    seedReceipt(f.receipt, 0);
    g.pass(f.beat());
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 1);
    g.pass(stale);
    assert.equal(g.escalations.length, 1, "an older receipt cannot reopen a recovered episode");
    seedReceipt(f.receipt, 27 * HOUR, "failed", "failed");
    assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, /^STALE/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: dry runs and runs that die before 4c cannot refresh the receipt`, () => {
  const f = fixture();
  try {
    seedReceipt(f.receipt, 27 * HOUR);
    const before = readFileSync(f.receipt, "utf8");
    assert.equal(f.rung("ok", {}, ["--reclaim-only", "--dry-run"]).status, 0);
    assert.equal(readFileSync(f.receipt, "utf8"), before);
    assert.equal(f.rung("ok", { RMD_STATE_BACKUP_KEEP: "0" }).status, 2);
    assert.equal(readFileSync(f.receipt, "utf8"), before);
    assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, /^STALE/);
    f.rung("ok", {}, ["--print-daemon-run"]);
    assert.equal(readFileSync(f.receipt, "utf8"), before);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: the first failure headline survives a later off-host failure`, () => {
  const f = fixture();
  try {
    const r = f.rung("silent", { RMD_STATE_OFFHOST: "invalid-target" });
    assert.equal(r.status, 1);
    assert.equal(f.read().offhost, "failed");
    assert.match(f.read().reason!, /^host-update: STATE SNAPSHOT FAILED.*published no archive/);
    assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, /^FAILED: .*published no archive/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: unreadable or malformed receipts never invent a healthy backup`, () => {
  const f = fixture();
  try {
    const g = gardener(f.dir);
    for (const content of ["", "result=ok\nts=not-a-date\noffhost=ok\n", "result=ok\n", "result=garbage\nts=2026-10-05T12:00:00Z\n", "result=ok\nts=2026-10-05T13:00:00Z\noffhost=ok\n"]) {
      mkdirSync(join(f.receipt, ".."), { recursive: true });
      writeFileSync(f.receipt, content);
      const beat = f.beat();
      assert.match(parseHeartbeatPayload(beat).backup_verdict!, /^unknown/);
      g.pass(beat);
    }
    assert.equal(g.escalations.length, 0);
    assert.match(parseHeartbeatPayload(f.beat(f.dir)).backup_verdict!, /^unknown/);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: both scripts share the XDG default and receipt overrides`, () => {
  const f = fixture();
  try {
    const xdg = join(f.dir, "xdg");
    assert.equal(f.rung("ok", { XDG_STATE_HOME: xdg }).status, 0);
    const path = join(xdg, "remudero/state-snapshot.receipt");
    assert.equal(parseHeartbeatPayload(readFileSync(path, "utf8")).result, "ok");
    const b = runBeat({ dateStub: DATE, env: { RMD_STATE_SNAPSHOT_RECEIPT: "", XDG_STATE_HOME: xdg } });
    assert.equal(b.status, 0, b.stderr);
    assert.equal(parseHeartbeatPayload(b.published).backup_verdict, "ok");
    assert.equal(f.rung().status, 0);
    const homeBeat = runBeat({ dateStub: DATE, env: { HOME: join(f.dir, "home"), XDG_STATE_HOME: "", RMD_STATE_SNAPSHOT_RECEIPT: "" } });
    assert.equal(homeBeat.status, 0, homeBeat.stderr);
    assert.equal(parseHeartbeatPayload(homeBeat.published).backup_verdict, "ok");
    const override = join(f.dir, "override.receipt");
    assert.equal(f.rung("ok", { RMD_STATE_SNAPSHOT_RECEIPT: override }).status, 0);
    assert.equal(parseHeartbeatPayload(f.beat(override)).backup_verdict, "ok");
    assert.equal(f.read().result, "ok");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: a receipt write failure preserves the previous receipt and fails the rung`, () => {
  const f = fixture();
  try {
    seedReceipt(f.receipt, 27 * HOUR);
    const previous = readFileSync(f.receipt, "utf8");
    const blocked = join(f.dir, "blocked");
    writeFileSync(blocked, "not a directory");
    const r = f.rung("ok", { RMD_STATE_SNAPSHOT_RECEIPT: join(blocked, "receipt") });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot prepare state snapshot receipt/);
    assert.equal(readFileSync(f.receipt, "utf8"), previous);
    assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, /^STALE/);
    const directory = f.rung("ok", { RMD_STATE_SNAPSHOT_RECEIPT: f.dir });
    assert.equal(directory.status, 1);
    assert.match(directory.stderr, /cannot prepare state snapshot receipt/);
    writeFileSync(join(f.dir, "bin/mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const rename = f.rung();
    assert.equal(rename.status, 1);
    assert.match(rename.stderr, /cannot publish state snapshot receipt/);
    assert.equal(readFileSync(f.receipt, "utf8"), previous);
    assert.deepEqual(readdirSync(join(f.receipt, "..")).sort(), ["state-snapshot.receipt"]);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: every local snapshot failure records its own headline`, () => {
  for (const mode of ["ps-failed", "mkdir-failed", "missing-ledger"]) {
    const f = fixture();
    try {
      const extra: NodeJS.ProcessEnv = {};
      if (mode === "mkdir-failed") {
        const blocked = join(f.dir, "blocked");
        writeFileSync(blocked, "not a directory");
        extra.RMD_STATE_BACKUP_DIR = join(blocked, "backups");
      } else if (mode === "missing-ledger") {
        rmSync(join(f.root, "state/ledger.ndjson"));
        mkdirSync(`${f.root}2/state`, { recursive: true });
        writeFileSync(`${f.root}2/state/ledger.ndjson`, "a live sibling\n");
      }
      const r = f.rung(mode, extra);
      assert.equal(r.status, 1, r.stderr);
      assert.equal(f.read().result, "failed");
      const expected = mode === "ps-failed" ? /docker ps did not answer/ : mode === "mkdir-failed" ? /cannot create/ : /ledger.ndjson does not exist or is empty/;
      assert.match(f.read().reason!, expected);
      assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, expected);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }
});

test(`${PROOF}: consecutive failed nights remain one episode until a newer receipt recovers`, () => {
  const f = fixture();
  try {
    const g = gardener(f.dir);
    for (let night = 0; night < 6; night++) {
      seedReceipt(f.receipt, (6 - night) * HOUR, "failed", "failed");
      g.pass(f.beat());
    }
    assert.equal(g.escalations.length, 1);
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_failed").length, 1);
    seedReceipt(f.receipt, 7 * HOUR);
    g.pass(f.beat());
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 0);
    seedReceipt(f.receipt, 0);
    g.pass(f.beat());
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 1);
    seedReceipt(f.receipt, 0, "failed", "failed");
    g.pass(f.beat());
    assert.equal(g.escalations.length, 2);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: a failed backup without an escalation port remains eligible for a later alarm`, () => {
  const f = fixture();
  try {
    assert.equal(f.rung("failed").status, 1);
    const beat = f.beat();
    const g = gardener(f.dir);
    runHostResourcePass({ ...g.ports, escalate: undefined, readHeartbeats: () => [{ host: "azure", payload: beat }] });
    assert.equal(g.escalations.length, 0);
    assert.equal(JSON.parse(readFileSync(hostResourceStatePath(f.dir), "utf8")).stateBackup.azure.verdict, parseHeartbeatPayload(beat).backup_verdict);
    g.pass(beat);
    assert.equal(g.escalations.length, 1);
    g.pass("backup_verdict=ok\nbackup_ts=not-a-date\n");
    assert.equal(g.rows.filter((r) => r.step === "host_resource.state_backup_recovered").length, 0);
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

const MIB = 1024 * 1024;
const ARCHIVE_STAMPS = ["2026-10-03T12-00-00-000Z", "2026-10-04T12-00-00-000Z"];

function seedArchives(root: string, rotation?: { name: string; bytes: number; priorBytes: number }) {
  for (const stamp of ARCHIVE_STAMPS) {
    const archive = join(root, "state-backups", `state-backup.${stamp}`);
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "ledger.ndjson"), `{"night":"${stamp}"}\n`);
  }
  if (rotation) {
    writeFileSync(join(root, "state", rotation.name), Buffer.alloc(rotation.bytes, 97));
    const newest = join(root, "state-backups", `state-backup.${ARCHIVE_STAMPS[ARCHIVE_STAMPS.length - 1]}`);
    writeFileSync(join(newest, rotation.name), Buffer.alloc(rotation.priorBytes, 97));
    // W1-T16222: the archive's copy keeps the source's mtime, as snapshotState's copy does.
    const { mtime } = statSync(join(root, "state", rotation.name));
    utimesSync(join(newest, rotation.name), mtime, mtime);
  }
}

function stubFreeSpace(dir: string, freeKb: number) {
  writeFileSync(join(dir, "bin", "df"), `#!/bin/sh
echo 'Filesystem 1024-blocks Used Available Capacity Mounted on'
echo "/dev/fixture 1000000000 1 ${freeKb} 99% /fixture"
`, { mode: 0o755 });
}

const archivesOf = (root: string) => readdirSync(join(root, "state-backups")).filter((n) => n.startsWith("state-backup.")).sort();

test(`${PROOF}: W1-T14396 criterion 1: too little free space writes no archive, expires none and alarms with both numbers`, () => {
  const f = fixture();
  try {
    seedArchives(f.root);
    stubFreeSpace(f.dir, 1024);
    const before = archivesOf(f.root);
    const r = f.rung("ok", { RMD_STATE_BACKUP_KEEP: "1" });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(archivesOf(f.root), before, "no archive is written and none is expired");
    const receipt = f.read();
    assert.equal(receipt.result, "failed");
    assert.equal(receipt.archives, "0");
    const m = /not enough free space: .* needs about (\d+) bytes, .* has (\d+) free; nothing written, nothing expired/.exec(receipt.reason!);
    assert.ok(m, `the alarm names the estimate and the free bytes: ${receipt.reason}`);
    assert.equal(Number(m[2]), 1024 * 1024);
    assert.ok(Number(m[1]) >= 64 * MIB, "the estimate carries the margin");
    assert.match(parseHeartbeatPayload(f.beat()).backup_verdict!, /^FAILED: .*not enough free space/);
    assert.equal(readFileSync(join(f.root, "state/ledger.ndjson"), "utf8"), '{"step":"run.start"}\n');
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: W1-T14396 criterion 2: with enough free space the snapshot and its retention run as before`, () => {
  const f = fixture();
  try {
    const rotation = { name: "ledger.2026-10-04T00-00-00Z.ndjson", bytes: 2 * MIB, priorBytes: 2 * MIB };
    seedArchives(f.root, rotation);
    // 65 MiB free: enough once the rotation the newest archive already holds is left out of the
    // estimate (64 MiB margin plus the live ledger), not enough if it were counted.
    stubFreeSpace(f.dir, 65 * 1024);
    const r = f.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(r.status, 0, r.stderr);
    const after = archivesOf(f.root);
    assert.deepEqual(after, [`state-backup.${ARCHIVE_STAMPS[1]}`, "state-backup.2026-10-05T12-00-00-000Z"], "the new archive lands and the oldest expires");
    assert.equal(f.read().result, "ok");
    assert.equal(f.read().archives, "1");
    // The same rotation at a different size in the newest archive is copied, not linked, so it counts.
    const g = fixture();
    try {
      seedArchives(g.root, { ...rotation, priorBytes: MIB });
      stubFreeSpace(g.dir, 65 * 1024);
      const refused = g.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(g.read().reason!, /not enough free space/);
      assert.equal(archivesOf(g.root).length, ARCHIVE_STAMPS.length);
    } finally { rmSync(g.dir, { recursive: true, force: true }); }
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: W1-T14396 criterion 2: only an engine root's evidence counts toward the estimate, as snapshotState copies only that`, () => {
  const engine = (root: string) => join(root, "state", "engines", "a".repeat(64));
  const f = fixture();
  try {
    seedArchives(f.root);
    mkdirSync(engine(f.root), { recursive: true });
    writeFileSync(join(engine(f.root), "engine.json"), '{"engine":"fixture"}\n');
    // A large file the snapshot leaves out: counting it would refuse a backup that fits.
    writeFileSync(join(engine(f.root), "build-cache.bin"), Buffer.alloc(4 * MIB, 98));
    stubFreeSpace(f.dir, 65 * 1024);
    const r = f.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(f.read().result, "ok");
    assert.deepEqual(archivesOf(f.root), [`state-backup.${ARCHIVE_STAMPS[1]}`, "state-backup.2026-10-05T12-00-00-000Z"], "retention runs");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
  const g = fixture();
  try {
    seedArchives(g.root);
    mkdirSync(engine(g.root), { recursive: true });
    // The same bytes in an evidence file are copied, so they count.
    writeFileSync(join(engine(g.root), "package-lock.json"), Buffer.alloc(4 * MIB, 98));
    stubFreeSpace(g.dir, 65 * 1024);
    const refused = g.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(g.read().reason!, /not enough free space/);
    assert.equal(archivesOf(g.root).length, ARCHIVE_STAMPS.length);
  } finally { rmSync(g.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: every path snapshotState leaves out is left out of the free-space estimate, as a file or as a directory`, () => {
  // Walks the TypeScript set itself, so a path added to STATE_BACKUP_EXCLUDED_RELPATHS and not to
  // host-update.sh fails here. On 2026-12-05 the estimate still counted proof-dependency-seeds, which
  // PR #21603 had left out of the copy, and refused the nightly backup for space.
  const excluded = [...STATE_BACKUP_EXCLUDED_RELPATHS];
  assert.ok(excluded.includes("proof-dependency-seeds"), "the set this walks is the live one");
  const place = (root: string, shape: "file" | "directory" | "sibling") => {
    for (const rel of excluded) {
      const at = join(root, "state", shape === "sibling" ? `${rel}-kept` : rel);
      const file = shape === "file" ? at : join(at, "blob.bin");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, Buffer.alloc(4 * MIB, 99));
    }
  };
  for (const shape of ["file", "directory"] as const) {
    const f = fixture();
    try {
      seedArchives(f.root);
      place(f.root, shape);
      // 65 MiB free: the 64 MiB margin and the live ledger fit; any one 4 MiB excluded path counted would not.
      stubFreeSpace(f.dir, 65 * 1024);
      const r = f.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
      assert.equal(r.status, 0, `each of ${excluded.join(", ")} as a ${shape} must be left out of the estimate: ${r.stderr}`);
      assert.equal(f.read().result, "ok");
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  }
  // Positive control: a sibling that only shares a prefix is copied, so it counts and the same disk refuses.
  const g = fixture();
  try {
    seedArchives(g.root);
    place(g.root, "sibling");
    stubFreeSpace(g.dir, 65 * 1024);
    const refused = g.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(g.read().reason!, /not enough free space/);
    assert.equal(archivesOf(g.root).length, ARCHIVE_STAMPS.length);
  } finally { rmSync(g.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: the copy cannot see a left-out directory, whichever image runs it`, () => {
  // The copy runs a cached image that may predate the newest excluded path, while the estimate already leaves that
  // path out: without the cover it would copy bytes the free-space check never counted.
  const f = fixture();
  try {
    for (const rel of ["cache/rotation-digests", "cache/rotation-digests-kept", "cache/board", "daemon-slots"]) mkdirSync(join(f.root, "state", rel), { recursive: true });
    const r = f.rung();
    assert.equal(r.status, 0, r.stderr);
    const args = readFileSync(join(f.root, "snapshot-run-args"), "utf8").split("\n");
    const hidden = args.flatMap((arg, i) => (args[i - 1] === "--tmpfs" ? [arg.split(":")[0]] : []));
    assert.deepEqual(hidden.sort(), ["/rmd-snapshot/state/cache/rotation-digests", "/rmd-snapshot/state/daemon-slots"],
      "only listed directories that exist are covered: a missing one has no mount point under the read-only state");
    assert.ok(args.includes(`${join(f.root, "state")}:/rmd-snapshot/state:ro`), "the state stays read-only");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test(`${PROOF}: W1-T16222 criterion 2: the free-space estimate leaves out every file the newest archive holds at the same path, size and mtime`, () => {
  const place = (root: string, priorMtime: "same" | "older") => {
    seedArchives(root);
    const newest = join(root, "state-backups", `state-backup.${ARCHIVE_STAMPS[ARCHIVE_STAMPS.length - 1]}`);
    for (const rel of ["review-records/o/r/pr-1/aaaa.json", "cache/blob.bin"]) {
      for (const base of [join(root, "state"), newest]) {
        mkdirSync(join(base, rel, ".."), { recursive: true });
        writeFileSync(join(base, rel), Buffer.alloc(4 * MIB, 100));
      }
      const { mtime } = statSync(join(root, "state", rel));
      const prior = priorMtime === "same" ? mtime : new Date(mtime.getTime() - 3_600_000);
      utimesSync(join(newest, rel), prior, prior);
    }
  };
  const f = fixture();
  try {
    place(f.root, "same");
    // 65 MiB free: the margin and the live ledger fit; either 4 MiB file counted would not.
    stubFreeSpace(f.dir, 65 * 1024);
    const r = f.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(r.status, 0, `an unchanged file the newest archive holds is linked, not counted: ${r.stderr}`);
    assert.equal(f.read().result, "ok");
  } finally { rmSync(f.dir, { recursive: true, force: true }); }
  // The same bytes at an older mtime are copied, so they count and the same disk refuses.
  const g = fixture();
  try {
    place(g.root, "older");
    stubFreeSpace(g.dir, 65 * 1024);
    const refused = g.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(g.read().reason!, /not enough free space/);
    assert.equal(archivesOf(g.root).length, ARCHIVE_STAMPS.length);
  } finally { rmSync(g.dir, { recursive: true, force: true }); }
  // A cached image that predates linking every unchanged file still copies them, so they count and the disk refuses.
  const h = fixture();
  try {
    place(h.root, "same");
    stubFreeSpace(h.dir, 65 * 1024);
    const older = h.rung("ok", { RMD_STATE_BACKUP_KEEP: "2", BACKUP_LINKS_RC: "1" });
    assert.equal(older.status, 1, older.stderr);
    assert.match(h.read().reason!, /not enough free space/);
    assert.equal(archivesOf(h.root).length, ARCHIVE_STAMPS.length);
  } finally { rmSync(h.dir, { recursive: true, force: true }); }
  // A state past 2 GiB is counted in full: an awk that formats %d as a 32-bit int would cap it and admit the copy.
  const k = fixture();
  try {
    seedArchives(k.root);
    writeFileSync(join(k.root, "state", "big.bin"), "");
    truncateSync(join(k.root, "state", "big.bin"), 3 * 1024 * MIB);
    stubFreeSpace(k.dir, 2.5 * 1024 * 1024);
    const big = k.rung("ok", { RMD_STATE_BACKUP_KEEP: "2" });
    assert.equal(big.status, 1, big.stderr);
    const need = Number(/needs about (\d+) bytes/.exec(k.read().reason!)?.[1]);
    assert.ok(need > 3 * 1024 * MIB, `the estimate counts every byte of a 3 GiB file: ${need}`);
  } finally { rmSync(k.dir, { recursive: true, force: true }); }
});
