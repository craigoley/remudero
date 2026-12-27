import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { constants, hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { HOST_SCRATCH_RMD_DIR, sharedTestSlotDir, spawnWithStaticRecordName } from "#src/lib/static-record-launch.js";
import { TEST_SLOT_DIR_ENV, TEST_SLOT_PARENT_ENV } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const loader = join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs");
const launcher = join(REPO_ROOT, "src/lib/static-record-launch.ts");
const recordName = /^static-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;
const admission = `
  import { admitStaticWork } from "#src/lib/test-slot.js";
  import { readdirSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
  import { join } from "node:path";
  const dir = process.env.RMD_TEST_SLOT_DIR;
  const requested = process.env.RMD_STATIC_RECORD_NAME;
  const records = () => readdirSync(dir).filter(name => name.startsWith("static-") && name.endsWith(".json"));
  const admit = () => admitStaticWork("launched test writer", {
    memoryBytes: 1024, memoryHeadroom: () => 4096, memoryTotal: () => 4096, waitBoundMs: 0,
  });
  const report = data => console.log(JSON.stringify(data));
`;
const observe = `
  const held = admit();
  const [name] = records();
  const path = join(dir, name);
  const record = JSON.parse(readFileSync(path, "utf8"));
  report({ requested, name, pid: process.pid, record, outcome: held.outcome,
    hasLaunchName: Object.hasOwn(process.env, "RMD_STATIC_RECORD_NAME"), arg: process.argv[1] });
`;

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19092-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, [TEST_SLOT_DIR_ENV]: dir, [TEST_SLOT_PARENT_ENV]: undefined, RMD_STATIC_RECORD_NAME: undefined };
  const args = (source: string) => ["--import", loader, "--input-type=module", "-e", admission + source, "--", "arg with spaces;literal"];
  const run = (argv: string[], extra: NodeJS.ProcessEnv = {}) => {
    const child = spawnSync(process.execPath, argv, { cwd: REPO_ROOT, env: { ...env, ...extra }, encoding: "utf8", timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.signal, null, child.stderr);
    return child;
  };
  return {
    dir, env, args, run,
    launch: (source: string) => run(["--import", loader, launcher, "--", process.execPath, ...args(source)]),
  };
}

test("W1-T19092 criterion 1: a launched writer publishes its static record under the name the launcher chose", t => {
  const f = fixture(t);
  const names = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const child = f.launch(observe);
    assert.equal(child.status, 0, child.stderr);
    const row = JSON.parse(child.stdout);
    assert.match(row.requested, recordName);
    assert.equal(row.name, row.requested);
    assert.equal(row.record.pid, row.pid);
    assert.equal(row.record.host, hostname());
    assert.equal(row.outcome, "admitted");
    assert.equal(row.arg, "arg with spaces;literal");
    names.add(row.name);
  }
  assert.equal(names.size, 2);
});

test("W1-T19092 criterion 2: a normal exit releases the launched record and a signal death keeps it", t => {
  const f = fixture(t);
  // Bypass writer cleanup so only the launcher can release the normal-exit record.
  const normal = f.launch(observe + 'process.removeAllListeners("exit"); process.exit(7);');
  assert.equal(normal.status, 7, normal.stderr);
  const named = JSON.parse(normal.stdout);
  assert.equal(named.name, named.requested);
  assert.deepEqual(readdirSync(f.dir), []);

  const killed = f.launch(observe + 'process.kill(process.pid, "SIGKILL");');
  assert.equal(killed.status, 128 + constants.signals.SIGKILL, killed.stderr);
  const row = JSON.parse(killed.stdout);
  assert.equal(row.name, row.requested);
  assert.deepEqual(readdirSync(f.dir), [row.name]);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, row.name), "utf8")), row.record);
  assert.ok(killed.stderr.includes(`static-record-launch: kept ${row.name} after child ${row.pid} died from SIGKILL`), killed.stderr);
});

test("W1-T19092 criterion 3: a foreign record under the chosen name is not removed by the launcher", t => {
  const f = fixture(t);
  for (const overrides of [{ pid: process.pid }, { host: "other.invalid" }]) {
    const child = f.launch(observe + `
      writeFileSync(path, JSON.stringify({ ...record, ...${JSON.stringify(overrides)} }));
    `);
    assert.equal(child.status, 0, child.stderr);
    const row = JSON.parse(child.stdout);
    assert.deepEqual(JSON.parse(readFileSync(join(f.dir, row.name), "utf8")), { ...row.record, ...overrides });
    rmSync(join(f.dir, row.name));
  }
});

test("W1-T19092 criterion 4: the admitted writer environment no longer carries the launcher record name", t => {
  const f = fixture(t);
  const child = f.launch(observe);
  assert.equal(child.status, 0, child.stderr);
  const row = JSON.parse(child.stdout);
  assert.equal(row.name, row.requested);
  assert.equal(row.hasLaunchName, false);
});

test("W1-T19092 criterion 5: a writer without the launcher name still gets a fresh record and removes it at its exit", t => {
  const f = fixture(t);
  const names = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const child = f.run(f.args(observe));
    assert.equal(child.status, 0, child.stderr);
    const row = JSON.parse(child.stdout);
    assert.equal(row.requested, undefined);
    assert.match(row.name, recordName);
    assert.equal(row.record.pid, row.pid);
    assert.deepEqual(readdirSync(f.dir), []);
    names.add(row.name);
  }
  assert.equal(names.size, 2);
});

test("W1-T19092 criterion 6: a static record replaced after judgement is not unlinked", async t => {
  const f = fixture(t);
  const realLstat = fs.lstatSync;
  let observations = 0;
  let replacement: string | undefined;
  const mock = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    const path = args[0];
    const observed = realLstat(...args);
    if (typeof path === "string" && path.startsWith(f.dir) && recordName.test(path.slice(f.dir.length + 1)) && ++observations === 2) {
      // Replace the record after its bytes and path have been observed for the ownership judgment.
      writeFileSync(`${path}.replacement`, readFileSync(path));
      renameSync(`${path}.replacement`, path);
      replacement = path;
    }
    return observed;
  });
  syncBuiltinESMExports();
  try {
    const status = await spawnWithStaticRecordName(process.execPath, f.args('admit(); process.removeAllListeners("exit");'), { cwd: REPO_ROOT, env: f.env });
    assert.equal(status, 0);
    assert.ok(replacement, "the record was replaced after the original was observed");
    assert.equal(realLstat(replacement).isFile(), true);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("W1-T19092 criterion 7: a child of an admitted ancestor adds no second static record", t => {
  const f = fixture(t);
  const nested = admission + 'const held = admit(); report({ outcome: held.outcome, names: records(), requested });';
  const child = f.launch(`
    const { spawnSync } = await import("node:child_process");
    const parent = admit();
    const names = records();
    const child = spawnSync(process.execPath, ["--import", ${JSON.stringify(loader)}, "--input-type=module", "-e", ${JSON.stringify(nested)}],
      { encoding: "utf8", timeout: 10_000, env: { ...process.env, ...parent.childEnvironment } });
    report({ names, requested, status: child.status, error: child.error?.message, child: child.stdout, stderr: child.stderr });
  `);
  assert.equal(child.status, 0, child.stderr);
  const row = JSON.parse(child.stdout);
  assert.equal(row.status, 0, row.error ?? row.stderr);
  assert.match(row.requested, recordName);
  assert.deepEqual(row.names, [row.requested]);
  assert.deepEqual(JSON.parse(row.child), { outcome: "inherited", names: row.names });
});

test("an invalid launch name is refused once and the writer uses a fresh record", t => {
  const f = fixture(t);
  const invalid = "../out-of-slot-directory.json";
  const child = f.run(f.args(observe), { RMD_STATIC_RECORD_NAME: invalid });
  assert.equal(child.status, 0, child.stderr);
  const row = JSON.parse(child.stdout);
  assert.equal(row.requested, invalid);
  assert.equal(row.hasLaunchName, false);
  assert.match(row.name, recordName);
  assert.match(child.stderr, /"step":"test_slot.static_record_name_refused"/);
  assert.deepEqual(readdirSync(f.dir), []);
});

test("an existing symlink at the launch name survives both writer and launcher cleanup", t => {
  const f = fixture(t);
  const child = f.launch(`
    const target = join(dir, "target");
    writeFileSync(target, "untouched");
    symlinkSync(target, join(dir, requested));
    const held = admit();
    report({ requested, note: held.note });
  `);
  assert.equal(child.status, 0, child.stderr);
  const row = JSON.parse(child.stdout);
  assert.match(row.note, /UNRECORDED/);
  assert.equal(lstatSync(join(f.dir, row.requested)).isSymbolicLink(), true);
  assert.equal(readFileSync(join(f.dir, "target"), "utf8"), "untouched");
});

test("the launcher reports a malformed record and preserves the child exit status", t => {
  const f = fixture(t);
  const child = f.launch(observe + 'writeFileSync(path, "{"); process.exit(3);');
  assert.equal(child.status, 3, child.stderr);
  const row = JSON.parse(child.stdout);
  assert.equal(readFileSync(join(f.dir, row.name), "utf8"), "{");
  assert.match(child.stderr, /"step":"test_slot.static_release_failed"/);
});

test("the CLI reports usage and an unavailable executable with distinct statuses", t => {
  const f = fixture(t);
  const usage = f.run(["--import", loader, launcher]);
  assert.equal(usage.status, 2);
  assert.match(usage.stderr, /usage: static-record-launch/);
  const missing = join(f.dir, "missing");
  const failed = f.run(["--import", loader, launcher, "--", missing]);
  assert.equal(failed.status, 127);
  assert.ok(failed.stderr.includes(`static-record-launch: could not start ${JSON.stringify(missing)}`), failed.stderr);
  assert.match(failed.stderr, /ENOENT/);
  assert.deepEqual(readdirSync(f.dir), []);
});

test("the default slot directory probe falls back on ENOENT and uses host scratch when present", t => {
  const { dir } = fixture(t);
  const scratch = join(dir, "host-scratch");
  const realStat = fs.statSync;
  // Redirect just the host scratch lookup so the default probe uses real stats on either host.
  const stat = t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
    const [path, options] = args;
    return realStat(path === HOST_SCRATCH_RMD_DIR ? scratch : path, options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(sharedTestSlotDir({}), { dir: "/tmp/rmd-test-slots", scope: "local" });
    mkdirSync(scratch);
    assert.deepEqual(sharedTestSlotDir({}), { dir: join(HOST_SCRATCH_RMD_DIR, "test-slots"), scope: "host-scratch" });
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
});
