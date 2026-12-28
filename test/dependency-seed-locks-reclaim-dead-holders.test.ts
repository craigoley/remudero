import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { makeTempDir } from "#src/lib/tmp.js";
import { dependencySeedIdentity, materializeDependencySeed, sweepDependencySeeds } from "#src/lib/dependency-seeds.js";

const evidence = {
  hostname: () => "seed-host",
  bootIdentity: () => "this-boot",
  pidNamespace: () => "pid:[100]",
  processStart: () => "100",
  isPidAlive: (pid: number) => pid === process.pid,
  namespaceAlive: (ns: string) => ns !== "pid:[gone]",
};
const holder = (extra = {}) => ({ pid: process.pid, hostname: "seed-host", boot_id: "this-boot",
  pid_namespace: "pid:[100]", process_start: "100", nonce: "holder", command: "prime", started_at_ms: Date.now(), ...extra });

function fixture(t: TestContext) {
  const root = realpathSync(makeTempDir("w1-t10508-locks"));
  const writable = (path: string) => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    chmodSync(path, stat.mode | 0o700);
    if (stat.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
  };
  t.after(() => { writable(root); rmSync(root, { recursive: true, force: true }); });
  const store = join(root, "store"), checkout = join(root, "checkout");
  mkdirSync(store); mkdirSync(checkout);
  writeFileSync(join(store, ".rmd-dependency-seed-root.json"), '{"version":1}');
  writeFileSync(join(checkout, "package.json"), '{"name":"empty"}');
  writeFileSync(join(checkout, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
  const opts = { root: store, npmVersion: "11", env: {}, lockWaitMs: 0, lockEvidence: evidence,
    runInstall: (stage: string) => { mkdirSync(join(stage, "node_modules")); } };
  const key = dependencySeedIdentity(checkout, opts).key;
  const lock = join(store, `${key}.lock`);
  const hold = (record: unknown) => {
    mkdirSync(lock);
    if (record !== null) writeFileSync(join(lock, "owner.json"), typeof record === "string" ? record : JSON.stringify(record));
  };
  return { root, store, checkout, opts, key, lock, hold };
}

test("W1-T10508: a prime reclaims a seed lock whose holder is provably dead and waits on a live one", async (t) => {
  for (const [label, record] of [
    ["no-holder", null], ["other-boot", holder({ boot_id: "previous-boot" })],
    ["dead-pid", holder({ pid: 123 })], ["reused-pid", holder({ process_start: "99" })],
    ["namespace-gone", holder({ pid_namespace: "pid:[gone]" })],
    ["other-host-and-boot", holder({ hostname: "previous-host", boot_id: "previous-boot" })],
  ] as const) await t.test(`W1-T10508: ${label}`, (t) => {
    const f = fixture(t); f.hold(record);
    const result = materializeDependencySeed(f.checkout, f.opts);
    assert.equal(result.status, "materialized");
    assert.equal((result as { lockReclaimed?: boolean }).lockReclaimed, true, label);
    assert.equal(existsSync(f.lock), false);
    assert.equal(existsSync(join(f.checkout, "node_modules")), true);
  });
  for (const [label, record, probes] of [
    ["live", holder(), evidence],
    ["unverifiable", holder({ pid_namespace: "pid:[foreign]" }), evidence],
    ["unverifiable", holder(), { ...evidence, isPidAlive: () => undefined }],
    ["unverifiable", "{broken", evidence],
    ["unverifiable", holder(), { ...evidence, processStart: () => undefined }],
    ["unverifiable", holder(), { ...evidence, processStart: () => { throw new Error("cannot read stat"); } }],
    ["unverifiable", holder({ process_start: "101" }), evidence],
    ["unverifiable", holder({ pid_namespace: "pid:[foreign]" }), { ...evidence, namespaceAlive: () => undefined }],
    ["unverifiable", holder({ pid_namespace: "pid:[foreign]" }), { ...evidence, namespaceAlive: () => { throw new Error("cannot enumerate proc"); } }],
    ["unverifiable", holder(), { ...evidence, bootIdentity: () => { throw new Error("cannot read boot"); } }],
  ] as const) await t.test(`W1-T10508: keeps ${label} ${typeof record === "string" ? record : record.pid_namespace}`, (t) => {
    const f = fixture(t); f.hold(record);
    const before = readFileSync(join(f.lock, "owner.json"));
    assert.throws(() => materializeDependencySeed(f.checkout, { ...f.opts, lockEvidence: probes, lockWaitMs: label === "live" ? 50 : 0 }),
      (error: Error) => error.message.includes(label) && error.message.includes("pid=") && error.message.includes("host="));
    assert.deepEqual(readFileSync(join(f.lock, "owner.json")), before);
    assert.equal(existsSync(join(f.checkout, "node_modules")), false);
  });
  await t.test("W1-T10508: the Linux namespace scanner keeps unreadable evidence and distinguishes account processes", (t) => {
    if (process.platform !== "linux") { t.skip("Linux procfs namespace evidence"); return; }
    const readdir = fs.readdirSync, stat = fs.statSync, readlink = fs.readlinkSync, read = fs.readFileSync;
    let mode = "live";
    const directoryProbe = t.mock.method(fs, "readdirSync", ((path: string, ...args: unknown[]) => {
      if (path !== "/proc") return Reflect.apply(readdir, fs, [path, ...args]);
      if (mode === "unreadable-proc") throw Object.assign(new Error("proc denied"), { code: "EACCES" });
      return ["111", "self"];
    }) as typeof fs.readdirSync);
    const accountProbe = t.mock.method(fs, "statSync", ((path: string, ...args: unknown[]) => path === "/proc/111"
      ? { uid: mode === "root-reader" ? 1001 : mode === "masked-owner" ? 0 : process.getuid!() + (mode === "other-account" ? 1 : 0) }
      : Reflect.apply(stat, fs, [path, ...args])) as typeof fs.statSync);
    const identityProbe = t.mock.method(fs, "readFileSync", ((path: string, ...args: unknown[]) => {
      if (path !== "/proc/111/status") return Reflect.apply(read, fs, [path, ...args]);
      if (mode === "unreadable-status") throw Object.assign(new Error("status denied"), { code: "EACCES" });
      if (mode === "malformed-status") return "Name:\tnode\n";
      const uid = mode === "root-reader" ? 1001 : process.getuid!() + (mode === "other-account" ? 1 : 0);
      return `Uid:\t${uid}\t${uid}\t${uid}\t${uid}\n`;
    }) as typeof fs.readFileSync);
    const namespaceProbe = t.mock.method(fs, "readlinkSync", ((path: string, ...args: unknown[]) => {
      if (path !== "/proc/111/ns/pid") return Reflect.apply(readlink, fs, [path, ...args]);
      if (mode === "unreadable" || mode === "vanished") throw Object.assign(new Error(mode), { code: mode === "vanished" ? "ENOENT" : "EACCES" });
      return ["live", "masked-owner", "root-reader", "other-account"].includes(mode) ? "pid:[foreign]" : "pid:[another]";
    }) as typeof fs.readlinkSync);
    syncBuiltinESMExports();
    try {
      for (mode of ["live", "masked-owner", "unreadable", "unreadable-proc", "unreadable-status", "malformed-status", "gone", "vanished", "other-account", "root-reader"]) {
        const f = fixture(t); f.hold(holder({ pid_namespace: "pid:[foreign]" }));
        const { namespaceAlive: _injectedScan, ...probes } = evidence;
        const prime = () => materializeDependencySeed(f.checkout, { ...f.opts, lockEvidence: probes });
        if (mode === "root-reader") {
          writeFileSync(join(f.lock, "owner.json"), JSON.stringify(holder({ uid: 1001, pid_namespace: "pid:[foreign]" })));
          const rootIdentity = t.mock.method(process, "getuid", () => 0, {});
          try { assert.throws(prime, /verdict=unverifiable/, "an administrator scans the holder's account, not root's"); }
          finally { rootIdentity.mock.restore(); }
        } else if (["live", "masked-owner", "unreadable", "unreadable-proc", "unreadable-status", "malformed-status"].includes(mode)) {
          assert.throws(prime, /verdict=unverifiable/, mode);
          assert.equal(existsSync(f.lock), true);
        } else {
          assert.equal(prime().status, "materialized", mode);
          assert.equal(existsSync(f.lock), false);
        }
      }
    } finally {
      directoryProbe.mock.restore(); accountProbe.mock.restore(); identityProbe.mock.restore(); namespaceProbe.mock.restore(); syncBuiltinESMExports();
    }
  });
  await t.test("W1-T10508: a live pre-change reclaimer's token takes precedence over the dead record it claimed", (t) => {
    const f = fixture(t);
    f.hold(holder({ pid: 123, nonce: undefined, boot_id: undefined, command: undefined }));
    const scope = createHash("sha256").update(JSON.stringify([evidence.hostname(), evidence.pidNamespace()])).digest("hex");
    const name = `owner.${process.pid}.${scope}.100.${randomUUID()}`;
    fs.renameSync(join(f.lock, "owner.json"), join(f.lock, name));
    const before = readFileSync(join(f.lock, name));
    assert.throws(() => materializeDependencySeed(f.checkout, f.opts), /verdict=live/);
    assert.deepEqual(readFileSync(join(f.lock, name)), before);
  });
  await t.test("W1-T10508: the real liveness probe reclaims ESRCH and keeps EPERM and unknown failures", (t) => {
    let code = "ESRCH";
    const kill = process.kill;
    const liveness = t.mock.method(process, "kill", ((pid: number, signal?: number | NodeJS.Signals) => {
      assert.equal(signal, 0);
      if (pid !== 123) return kill(pid, 0);
      throw Object.assign(new Error(code), { code });
    }) as typeof process.kill);
    try {
      for (code of ["ESRCH", "EPERM", "EIO"]) {
        const f = fixture(t); f.hold(holder({ pid: 123 }));
        const { isPidAlive: _injectedLiveness, ...probes } = evidence;
        const prime = () => materializeDependencySeed(f.checkout, { ...f.opts, lockEvidence: probes });
        if (code === "ESRCH") {
          assert.equal(prime().status, "materialized");
          assert.equal(existsSync(f.lock), false);
        } else {
          assert.throws(prime, /verdict=unverifiable/, code);
          assert.equal(existsSync(f.lock), true);
        }
      }
    } finally { liveness.mock.restore(); }
  });
});

test("W1-T10508: a seed lock is published with its holder and reclaimed by exactly one waiter", (t) => {
  const f = fixture(t);
  const symlink = fs.symlinkSync;
  let publications = 0;
  const publication = t.mock.method(fs, "symlinkSync", ((target: string, path: string, ...rest: unknown[]) => {
    if (path !== f.lock) return Reflect.apply(symlink, fs, [target, path, ...rest]);
    publications++;
    const record = JSON.parse(readFileSync(join(target, readdirSync(target)[0]!), "utf8"));
    assert.equal(record.pid, process.pid);
    assert.equal(record.uid, process.getuid?.());
    for (const field of ["process_start", "hostname", "boot_id", "pid_namespace", "nonce", "command"]) assert.ok(record[field], field);
    if (publications === 1) {
      mkdirSync(f.lock);
      const inode = lstatSync(f.lock).ino;
      assert.throws(() => Reflect.apply(symlink, fs, [target, path, ...rest]), { code: "EEXIST" });
      assert.equal(lstatSync(f.lock).ino, inode, "publication cannot replace an empty legacy lock");
      throw Object.assign(new Error("existing legacy lock"), { code: "EEXIST" });
    }
    return Reflect.apply(symlink, fs, [target, path, ...rest]);
  }) as typeof fs.symlinkSync);
  syncBuiltinESMExports();
  t.after(() => { publication.mock.restore(); syncBuiltinESMExports(); });
  materializeDependencySeed(f.checkout, f.opts);
  assert.equal(publications, 2, "the first attempt saw and reclaimed the legacy lock");
  publication.mock.restore(); syncBuiltinESMExports();

  const second = fixture(t);
  second.hold(holder({ pid: 123 }));
  let raced = false, installs = 0;
  const runInstall = (stage: string) => {
    installs++;
    const names = readdirSync(second.lock);
    assert.equal(names.length, 1, "exactly one holder while the winning waiter installs");
    const record = JSON.parse(readFileSync(join(second.lock, names[0]!), "utf8"));
    assert.equal(record.pid, process.pid); assert.equal(record.command, "prime");
    mkdirSync(join(stage, "node_modules"));
  };
  const probes = { ...evidence, isPidAlive: (pid: number) => {
    if (pid === 123 && !raced) {
      raced = true;
      const other = join(second.root, "other"); mkdirSync(other);
      for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(other, name), readFileSync(join(second.checkout, name)));
      materializeDependencySeed(other, { ...second.opts, runInstall });
    }
    return pid === process.pid;
  } };
  materializeDependencySeed(second.checkout, { ...second.opts, lockEvidence: probes, runInstall });
  assert.equal(raced, true); assert.equal(installs, 1);
  assert.equal(existsSync(second.lock), false);
  assert.deepEqual(readdirSync(second.store).filter(name => name.includes("reclaimed") || name.startsWith(".lock-holder-")), []);

  const claiming = fixture(t); claiming.hold(holder({ pid: 123 }));
  const rename = fs.renameSync;
  let sawClaim = false;
  const claimingRace = t.mock.method(fs, "renameSync", ((from: string, to: string) => {
    if (from === claiming.lock && to.startsWith(`${claiming.lock}.reclaimed-`)) {
      sawClaim = true;
      assert.throws(() => materializeDependencySeed(claiming.checkout, claiming.opts), /verdict=live/,
        "another waiter sees the reclaimer's live identity even before the directory moves");
      assert.equal(readdirSync(claiming.lock).length, 1);
      const [row] = sweepDependencySeeds(claiming.store, { lockEvidence: { ...evidence, hostname: () => "renamed-host" } });
      assert.equal(row?.holder?.hostname, "seed-host", "the claimant's complete staged record retains its hostname");
    }
    return rename(from, to);
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { materializeDependencySeed(claiming.checkout, claiming.opts); }
  finally { claimingRace.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(sawClaim, true);

  const changed = fixture(t); changed.hold(holder({ pid: 123 }));
  const replacement = holder({ nonce: "replacement" });
  assert.throws(() => materializeDependencySeed(changed.checkout, { ...changed.opts,
    lockEvidence: { ...evidence, isPidAlive: (pid) => {
      if (pid === 123) writeFileSync(join(changed.lock, "owner.json"), JSON.stringify(replacement));
      return pid === process.pid;
    } },
  }), /verdict=live/, "a changed record is restored, then judged again");
  assert.deepEqual(JSON.parse(readFileSync(join(changed.lock, "owner.json"), "utf8")), replacement);

  const moved = fixture(t); moved.hold(holder({ pid: 123 }));
  let changedAfterMove = false;
  const moveRace = t.mock.method(fs, "renameSync", ((from: string, to: string) => {
    rename(from, to);
    if (from === moved.lock && to.startsWith(`${moved.lock}.reclaimed-`)) {
      changedAfterMove = true;
      writeFileSync(join(to, readdirSync(to)[0]!), JSON.stringify(replacement));
    }
  }) as typeof fs.renameSync);
  syncBuiltinESMExports();
  try { assert.throws(() => materializeDependencySeed(moved.checkout, moved.opts), /verdict=live/); }
  finally { moveRace.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(changedAfterMove, true, "the reclaimer re-reads the moved record before deleting it");
  assert.deepEqual(JSON.parse(readFileSync(join(moved.lock, "owner.json"), "utf8")), replacement);

  const releasing = fixture(t);
  materializeDependencySeed(releasing.checkout, { ...releasing.opts, runInstall: stage => {
    const name = readdirSync(releasing.lock)[0]!;
    rmSync(releasing.lock);
    mkdirSync(releasing.lock);
    writeFileSync(join(releasing.lock, name), JSON.stringify(replacement));
    mkdirSync(join(stage, "node_modules"));
  } });
  assert.equal(existsSync(releasing.lock), true, "release never removes another nonce's lock");
  assert.deepEqual(JSON.parse(readFileSync(join(releasing.lock, readdirSync(releasing.lock)[0]!), "utf8")), replacement);

  const lost = fixture(t);
  assert.equal(materializeDependencySeed(lost.checkout, { ...lost.opts, runInstall: stage => {
    rmSync(lost.lock); lost.opts.runInstall(stage);
  } }).status, "materialized", "a pre-change finally removing the lock does not make release throw");

  const failed = fixture(t), write = fs.writeFileSync;
  const failedKey = dependencySeedIdentity(failed.checkout, { ...failed.opts, proof: true }).key;
  const failedWrite = t.mock.method(fs, "writeFileSync", ((path: string, ...args: unknown[]) => {
    if (String(path).startsWith(join(failed.store, ".lock-holder-"))) throw Object.assign(new Error("holder write failed"), { code: "ENOSPC" });
    return Reflect.apply(write, fs, [path, ...args]);
  }) as typeof fs.writeFileSync);
  syncBuiltinESMExports();
  try {
    assert.throws(() => materializeDependencySeed(failed.checkout, { ...failed.opts, proof: true }), (error: NodeJS.ErrnoException) =>
      error.code === "ENOSPC" && error.message.startsWith(`[seed ${failedKey}]`));
  } finally { failedWrite.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(existsSync(join(failed.store, `${failedKey}.lock`)), false, "a failed record write never publishes a lock");
  assert.deepEqual(readdirSync(failed.store).filter(name => name.startsWith(".lock-holder-")), []);
});

test("W1-T10508: sweep reports stale seed locks and reclaims them only with --apply", (t) => {
  const f = fixture(t);
  const seed = join(f.store, f.key);
  mkdirSync(join(seed, "consumers"), { recursive: true });
  const now = Date.now();
  writeFileSync(join(seed, "ready.json"), JSON.stringify({ version: 1, key: f.key, lastUsed: now - 7 * 3600_000 }));
  const unlockedKey = "c".repeat(64), unlockedSeed = join(f.store, unlockedKey);
  mkdirSync(join(unlockedSeed, "consumers"), { recursive: true });
  writeFileSync(join(unlockedSeed, "ready.json"), JSON.stringify({ version: 1, key: unlockedKey, lastUsed: now - 7 * 3600_000 }));
  f.hold(null);
  const orphan = join(f.store, `${"a".repeat(64)}.lock`); mkdirSync(orphan);
  const live = join(f.store, `${"b".repeat(64)}.lock`); mkdirSync(live);
  const liveHolder = holder();
  writeFileSync(join(live, "owner.json"), JSON.stringify(liveHolder));
  const before = readdirSync(f.store);
  const modified = statSync(f.store).mtimeMs;
  const opts = { now, isOpen: () => false, lockEvidence: evidence };
  const dry = sweepDependencySeeds(f.store, opts);
  assert.deepEqual(dry.filter(row => "lock" in row).map(row => [row.lock, row.action, row.reason, row.holder]).sort(),
    [[f.lock, "reclaim", "no-holder", null], [orphan, "reclaim", "no-holder", null], [live, "keep", "live", liveHolder]].sort(),
    "every lock has an evidence row, including a seedless lock");
  assert.deepEqual(readdirSync(f.store), before);
  assert.equal(statSync(f.store).mtimeMs, modified, "dry sweep does not create temporary locks");
  assert.equal(dry.find(row => row.seed === unlockedSeed)?.action, "remove");
  assert.equal(existsSync(unlockedSeed), true, "a dry sweep leaves even an unlocked collectable generation");
  assert.equal(dry.find(row => "seed" in row && row.seed === seed)?.action, "keep");
  assert.match(dry.find(row => "seed" in row && row.seed === seed)!.reason, /no-holder/);
  const applied = sweepDependencySeeds(f.store, { ...opts, apply: true });
  assert.equal(applied.find(row => "seed" in row && row.seed === seed)?.action, "remove");
  assert.equal(existsSync(seed), false); assert.equal(existsSync(f.lock), false); assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(unlockedSeed), false);
  assert.equal(existsSync(live), true);
  assert.ok(JSON.parse(JSON.stringify(applied)).every((row: { action: unknown }) => typeof row.action === "string"));

  const contested = fixture(t); contested.hold(holder({ pid: 123 }));
  const newHolder = holder({ nonce: "another-holder" });
  const raced = sweepDependencySeeds(contested.store, { apply: true, lockEvidence: { ...evidence, isPidAlive: pid => {
    if (pid === 123) writeFileSync(join(contested.lock, "owner.json"), JSON.stringify(newHolder));
    return pid === process.pid;
  } } });
  assert.deepEqual(raced, [{ lock: contested.lock, action: "keep", reason: "live", holder: newHolder }],
    "a lost reclaim re-reads the lock and reports the new holder's evidence");
  assert.equal(existsSync(contested.lock), true);
});
