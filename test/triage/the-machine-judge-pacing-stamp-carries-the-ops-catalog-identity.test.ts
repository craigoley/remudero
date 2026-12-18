import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { gardenPacingDue, gardenPacingDueAsync, recordGardenPacing } from "#src/lib/garden-registry.js";
import { machineJudgeInputs, machineJudgeInputsAsync } from "#src/lib/machine-filing-judge.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function stateDirectory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-machine-ops-stamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("test/triage/the-machine-judge-pacing-stamp-carries-the-ops-catalog-identity.test.ts: ops identity changes make a quiet pass due", async (t) => {
  const dir = stateDirectory(t);
  let now = Date.now();
  const clock = clockFromMillisFn(() => now);
  const initial = { outcome: "ok", opsCommit: "a".repeat(40), identityDigest: "1".repeat(64) };
  let snapshot = initial;
  const ops = () => snapshot;
  const inputs = () => machineJudgeInputs(REPO_ROOT, dir, "HEAD", ops);
  const inputsAsync = () => machineJudgeInputsAsync(REPO_ROOT, dir, "HEAD", ops);
  const stamp = inputs();
  assert.ok(stamp.endsWith(`:ops=ok:${initial.opsCommit}:${initial.identityDigest}`));
  recordGardenPacing(dir, "machine-judge", true, { clock, inputs: stamp });
  now += 3_600_000;
  recordGardenPacing(dir, "machine-judge", false, { clock, inputs: stamp });
  assert.equal(gardenPacingDue(dir, "machine-judge", { clock, inputs }), false);
  assert.equal(await gardenPacingDueAsync(dir, "machine-judge", { clock, inputs: inputsAsync }), false);
  for (const change of [
    { outcome: "stale" }, { outcome: "auth_missing" },
    { opsCommit: "b".repeat(40) }, { identityDigest: "2".repeat(64) },
  ]) {
    snapshot = { ...initial, ...change };
    assert.notEqual(inputs(), stamp);
    assert.equal(await inputsAsync(), inputs());
    assert.equal(gardenPacingDue(dir, "machine-judge", { clock, inputs }), true);
    assert.equal(await gardenPacingDueAsync(dir, "machine-judge", { clock, inputs: inputsAsync }), true);
  }
});

test("an absent ops snapshot and an absent ops getter stamp differently, and a refused snapshot stamps its outcome", async (t) => {
  const dir = stateDirectory(t);
  for (const read of [machineJudgeInputs, machineJudgeInputsAsync]) {
    const legacy = await read(REPO_ROOT, dir);
    assert.equal(await read(REPO_ROOT, dir, "HEAD", () => undefined), `${legacy}:ops=pending`);
    assert.equal(await read(REPO_ROOT, dir, "HEAD", () => ({ outcome: "auth_missing" })), `${legacy}:ops=auth_missing:-:-`);
    assert.equal(await read(REPO_ROOT, dir, "HEAD", () => ({ outcome: "ok", opsCommit: "commit" })), `${legacy}:ops=ok:commit:-`);
    assert.equal(await read(REPO_ROOT, dir, "HEAD", () => ({ outcome: "ok", identityDigest: "digest" })), `${legacy}:ops=ok:-:digest`);
  }
});

test("the ops-aware pacing stamp reads its getter once and spawns no git process", async (t) => {
  const dir = stateDirectory(t);
  // Warm the existing git leaf's config cache before comparing its process calls.
  machineJudgeInputs(REPO_ROOT, dir);
  await machineJudgeInputsAsync(REPO_ROOT, dir);
  const calls: unknown[][] = [];
  for (const name of ["execFileSync", "execSync", "spawnSync", "execFile", "exec", "spawn", "fork"] as const) {
    const original = childProcess[name];
    t.mock.method(childProcess, name, (...args: unknown[]) => {
      calls.push([name, args[0], args[1]]);
      return Reflect.apply(original, childProcess, args);
    });
  }
  const proto = childProcess.ChildProcess.prototype as unknown as { spawn: (...args: unknown[]) => unknown };
  const spawn = proto.spawn;
  t.mock.method(proto, "spawn", function (this: unknown, ...args: unknown[]) {
    const options = args[0] as { file: string; args: string[] };
    calls.push(["ChildProcess.spawn", options.file, [...options.args]]);
    return Reflect.apply(spawn, this, args);
  });
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected GitHub read"); });
  syncBuiltinESMExports();
  try {
    for (const read of [machineJudgeInputs, machineJudgeInputsAsync]) {
      calls.length = 0;
      const legacy = await read(REPO_ROOT, dir);
      const legacyCalls = calls.splice(0);
      assert.ok(legacyCalls.length > 0, "positive control: the public plan still uses its git reader");
      let reads = 0;
      let snapshot = { outcome: "ok", opsCommit: "before", identityDigest: "digest" };
      const result = read(REPO_ROOT, dir, "HEAD", () => { reads++; return snapshot; });
      assert.equal(reads, 1, "the getter runs before the async function yields");
      snapshot = { ...snapshot, opsCommit: "after" };
      assert.equal(await result, `${legacy}:ops=ok:before:digest`);
      assert.equal(reads, 1);
      assert.deepEqual(calls, legacyCalls, "the ops segment adds no process, including git or gh");
    }
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("with no ops getter the machine judge inputs are byte-identical to today", async (t) => {
  const dir = stateDirectory(t);
  const plan = childProcess.execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD:plan"], { encoding: "utf8" }).trim();
  for (const root of [REPO_ROOT, join(dir, "missing")]) {
    const tree = root === REPO_ROOT ? plan : "unreadable";
    assert.equal(machineJudgeInputs(root, dir), `${tree}:absent`);
    assert.equal(await machineJudgeInputsAsync(root, dir), `${tree}:absent`);
  }
  mkdirSync(join(dir, "state"));
  const state = join(dir, "state");
  const releasesPath = join(state, "operator-releases.json");
  writeFileSync(releasesPath, "{}\n");
  const releases = statSync(releasesPath);
  for (const root of [REPO_ROOT, join(dir, "missing")]) {
    const tree = root === REPO_ROOT ? plan : "unreadable";
    const expected = `${tree}:${releases.size}:${releases.mtimeMs}`;
    assert.equal(machineJudgeInputs(root, state), expected);
    assert.equal(await machineJudgeInputsAsync(root, state), expected);
  }
});
