import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { defaultAsyncProofSpawner, defaultProofSpawner } from "#src/lib/review.js";
import * as tmp from "#src/lib/tmp.js";
import { usePassThroughProofSandbox } from "#test/helpers/pass-through-proof-sandbox.js";

const runTaskModule = "#src/run-task" + ".js";
const { coveragePrecheck } = await import(runTaskModule);

usePassThroughProofSandbox();

const TREE = `
const fs = require('node:fs');
const path = require('node:path');
const root = process.env.HOME;
const dirs = [root];
fs.mkdirSync(root, { recursive: true });
for (let depth = 0; depth < 3; depth++) {
  const next = path.join(dirs.at(-1), 'nested');
  fs.mkdirSync(next);
  dirs.push(next);
}
for (const dir of dirs) {
  const file = path.join(dir, 'seed');
  fs.writeFileSync(file, 'immutable seed\\n');
  fs.chmodSync(file, 0o444);
}
for (const dir of dirs.reverse()) fs.chmodSync(dir, 0o555);
`;

function restoreModes(dir: string): void {
  if (!fs.existsSync(dir)) return;
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink()) return;
  fs.chmodSync(dir, st.mode | 0o700);
  if (st.isDirectory()) for (const name of fs.readdirSync(dir)) restoreModes(join(dir, name));
}

function fixture(t: TestContext): string {
  const dir = tmp.makeTempDir("readonly-proof-test");
  t.after(() => {
    restoreModes(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function readonlyTree(dir: string): void {
  execFileSync(process.execPath, ["-e", TREE], { env: { ...process.env, HOME: dir, NODE_V8_COVERAGE: "" } });
}

function privateTempRoot(t: TestContext): string {
  const dir = fixture(t);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  return dir;
}

const spawners = [
  { name: "sync", spawn: defaultProofSpawner },
  { name: "async", spawn: defaultAsyncProofSpawner },
] as const;

function childProgram(exit: number, blocked = false): string {
  return TREE + `
fs.writeFileSync(path.join(process.cwd(), 'home'), process.env.HOME);
process.stdout.write('child stdout\\n');
process.stderr.write('child stderr\\n');
${blocked ? "fs.chmodSync(path.dirname(process.env.HOME), 0o555);" : ""}
process.exit(${exit});
`;
}

function assertChildFailure(error: unknown, name: string): boolean {
  const child = error as { status?: number; code?: number; stdout?: string; stderr?: string };
  assert.equal(child.status, 1, name);
  assert.equal(child.stdout, "child stdout\n");
  assert.equal(child.stderr, "child stderr\n");
  return true;
}

test("W1-T13819 criterion 1: removeOwnedTree removes a three-deep read-only tree", t => {
  const root = fixture(t);
  const dir = join(root, "owned");
  readonlyTree(dir);
  assert.equal(fs.statSync(join(dir, "nested", "nested", "nested")).mode & 0o777, 0o555);
  assert.equal(fs.statSync(join(dir, "nested", "nested", "nested", "seed")).mode & 0o777, 0o444);
  assert.deepEqual(tmp.removeOwnedTree(dir), { ok: true });
  assert.equal(fs.existsSync(dir), false);
  assert.deepEqual(tmp.removeOwnedTree(dir), { ok: true });
});

test("W1-T13819 criterion 2: both real spawners retain stdout and remove read-only homes", async t => {
  const root = privateTempRoot(t);
  for (const { spawn } of spawners) {
    assert.equal(await spawn(process.execPath, ["-e", childProgram(0)], root, 10_000), "child stdout\n");
    const home = fs.readFileSync(join(root, "home"), "utf8");
    assert.match(basename(home), /^rmd-proof-home-/);
    assert.equal(fs.existsSync(home), false);
  }
});

test("W1-T13819 criterion 3: a proof failure stays the proof failure in both spawners", async t => {
  const root = privateTempRoot(t);
  for (const { name, spawn } of spawners) {
    await assert.rejects(async () => spawn(process.execPath, ["-e", childProgram(1)], root, 10_000),
      error => assertChildFailure(error, name));
    const home = fs.readFileSync(join(root, "home"), "utf8");
    assert.equal(fs.existsSync(home), false);
  }
});

test("W1-T13819 criterion 4: only the owned tree changes, never a symlink's target", t => {
  const root = fixture(t);
  const outside = join(root, "outside");
  const owned = join(root, "owned");
  readonlyTree(outside);
  fs.mkdirSync(owned);
  fs.symlinkSync(outside, join(owned, "outside"), "dir");
  readonlyTree(join(owned, "readonly"));
  const snapshot = (dir: string): unknown[] => fs.readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    const st = fs.lstatSync(path);
    return [name, st.mode, st.isDirectory() ? snapshot(path) : fs.readFileSync(path)];
  });
  const before = [fs.statSync(outside).mode, snapshot(outside)];
  assert.deepEqual(tmp.removeOwnedTree(owned), { ok: true });
  assert.equal(fs.existsSync(owned), false);
  assert.deepEqual([fs.statSync(outside).mode, snapshot(outside)], before);
});

test("W1-T13819 criterion 5: a read-only parent yields a path and code without throwing", t => {
  if (process.getuid?.() === 0) return t.skip("uid 0 bypasses a read-only parent's permission denial");
  const root = fixture(t);
  const dir = join(root, "owned");
  readonlyTree(dir);
  fs.chmodSync(root, 0o555);
  const result = tmp.removeOwnedTree(dir);
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("a read-only parent must prevent removal");
  assert.ok(result.reason.includes(dir), result.reason);
  assert.match(result.reason, /EACCES|EPERM/);
  assert.equal(fs.statSync(root).mode & 0o777, 0o555);
  assert.equal(fs.existsSync(dir), true);
});

test("W1-T13819 criterion 5: failed cleanup warns and preserves both spawners' child results", async t => {
  if (process.getuid?.() === 0) return t.skip("uid 0 bypasses a read-only parent's permission denial");
  const root = privateTempRoot(t);
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (reason: string | Error) => { warnings.push(String(reason)); });
  for (const { name, spawn } of spawners) {
    for (const exit of [0, 1]) {
      const run = () => spawn(process.execPath, ["-e", childProgram(exit, true)], root, 10_000);
      try {
        if (exit === 0) assert.equal(await run(), "child stdout\n");
        else await assert.rejects(async () => run(), error => assertChildFailure(error, name));
        const home = fs.readFileSync(join(root, "home"), "utf8");
        assert.equal(fs.existsSync(home), true);
        assert.equal(warnings.length, 1);
        assert.ok(warnings[0]!.includes(home), warnings[0]);
        assert.match(warnings[0]!, /EACCES|EPERM/);
        assert.doesNotMatch(warnings[0]!, /[\r\n]/);
        warnings.length = 0;
      } finally {
        restoreModes(root);
      }
    }
  }
});

test("W1-T13819 criterion 6: the stale sweep removes and counts a read-only owned tree", t => {
  const root = fixture(t);
  const dir = join(root, "rmd-stale-proof-home");
  readonlyTree(dir);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(dir, old, old);
  const summary = tmp.sweepStaleTempDirs({ root, maxAgeMs: 1000 });
  assert.deepEqual(summary, { removed: [basename(dir)], kept: [], oldestKeptAgeMs: null });
  assert.equal(fs.existsSync(dir), false);
});

test("coverage precheck preserves its result when removing a read-only proof home", async t => {
  const root = privateTempRoot(t);
  const work = join(root, "work");
  fs.mkdirSync(join(work, "scripts"), { recursive: true });
  const warnings: string[] = [];
  t.mock.method(process, "emitWarning", (reason: string | Error) => { warnings.push(String(reason)); });
  for (const blocked of [false, true]) {
    if (blocked && process.getuid?.() === 0) continue;
    fs.writeFileSync(join(work, "scripts", "diff-coverage-local.mjs"),
      "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);\n" +
      childProgram(0, blocked).replace("child stdout", "diff-coverage: OK"));
    try {
      const result = await coveragePrecheck(work, {
        changedFiles: () => ["src/feature.ts"],
        select: () => ({ suites: ["test/feature.test.ts"], fullRun: false, reasons: [], recentOnly: { floor: [] } }),
        manifest: () => ({ thresholdMs: 30_000, files: { "test/feature.test.ts": 1 } }),
      });
      assert.equal(result.outcome, "covered", JSON.stringify(result));
      const home = fs.readFileSync(join(work, "home"), "utf8");
      assert.match(basename(home), /^rmd-proof-home-/);
      assert.equal(fs.existsSync(home), blocked);
      assert.equal(warnings.length, blocked ? 1 : 0);
      if (blocked) {
        assert.ok(warnings[0]!.includes(home), warnings[0]);
        assert.match(warnings[0]!, /EACCES|EPERM/);
      }
    } finally {
      restoreModes(root);
    }
  }
});

test("removeOwnedTree reports a non-permission filesystem error without modifying its parent", t => {
  const root = fixture(t);
  const file = join(root, "file");
  fs.writeFileSync(file, "preserved");
  const dir = join(root, "owned");
  const remove = t.mock.method(fs, "rmSync", () => { throw Object.assign(new Error("disk I/O failure"), { code: "EIO" }); });
  const result = tmp.removeOwnedTree(dir);
  remove.mock.restore();
  assert.equal(result.ok, false);
  if (result.ok) assert.fail("a disk I/O failure must be reported");
  assert.equal(remove.mock.callCount(), 1);
  assert.match(result.reason, /EIO/);
  assert.ok(result.reason.includes(dir), result.reason);
  assert.equal(fs.readFileSync(file, "utf8"), "preserved");
});
