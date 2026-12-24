import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { gardenPacingDue, gardenPacingDueAsync, gardenPacingPath } from "#src/lib/garden-registry.js";
import { machineJudgeInputs, machineJudgeInputsAsync, OPERATOR_RELEASES_FILE } from "#src/lib/machine-filing-judge.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function stateDirectory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-machine-judge-ops-stamp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ops catalog identity changes the machine judge pacing stamp and makes a quiet pass due", async (t) => {
  const stateDir = stateDirectory(t);
  const clock = fixedClock(Date.now());
  const original = { outcome: "ok", opsCommit: "commit-a", identityDigest: "digest-a" };
  let snapshot = original;
  const ops = () => snapshot;
  const inputs = () => machineJudgeInputs(REPO_ROOT, stateDir, "HEAD", ops);
  const inputsAsync = () => machineJudgeInputsAsync(REPO_ROOT, stateDir, "HEAD", ops);
  const before = inputs();
  const legacy = machineJudgeInputs(REPO_ROOT, stateDir);
  assert.equal(before, `${legacy}:ops=ok:commit-a:digest-a`);
  writeFileSync(gardenPacingPath(stateDir, "machine-judge"), JSON.stringify({
    inputs: before, lastPassAt: clock.iso(), lastNewAt: fixedClock(clock.now() - 3_600_000).iso(),
  }));
  assert.equal(gardenPacingDue(stateDir, "machine-judge", { clock, inputs }), false);
  assert.equal(await gardenPacingDueAsync(stateDir, "machine-judge", { clock, inputs: inputsAsync }), false);
  for (const changed of [
    { outcome: "stale" }, { outcome: "malformed" },
    { opsCommit: "commit-b" }, { identityDigest: "digest-b" },
  ]) {
    snapshot = { ...original, ...changed };
    assert.equal(machineJudgeInputs(REPO_ROOT, stateDir), legacy, "the public inputs did not move");
    assert.notEqual(inputs(), before);
    assert.equal(await inputsAsync(), inputs());
    assert.equal(gardenPacingDue(stateDir, "machine-judge", { clock, inputs }), true);
    assert.equal(await gardenPacingDueAsync(stateDir, "machine-judge", { clock, inputs: inputsAsync }), true);
  }
});

test("an absent ops snapshot and an absent ops getter stamp differently, and a refused snapshot stamps its outcome", async (t) => {
  const stateDir = stateDirectory(t);
  for (const inputs of [machineJudgeInputs, machineJudgeInputsAsync]) {
    const legacy = await inputs(REPO_ROOT, stateDir);
    const pending = await inputs(REPO_ROOT, stateDir, "HEAD", () => undefined);
    assert.equal(pending, `${legacy}:ops=pending`);
    assert.notEqual(pending, legacy);
    const refused = await inputs(REPO_ROOT, stateDir, "HEAD", () => ({ outcome: "malformed" }));
    assert.equal(refused, `${legacy}:ops=malformed:-:-`);
    assert.notEqual(refused, pending);
    assert.equal(await inputs(REPO_ROOT, stateDir, "HEAD", () => ({ outcome: "ok", opsCommit: "commit" })),
      `${legacy}:ops=ok:commit:-`);
    assert.equal(await inputs(REPO_ROOT, stateDir, "HEAD", () => ({ outcome: "ok", identityDigest: "digest" })),
      `${legacy}:ops=ok:-:digest`);
  }
});

test("the ops-aware pacing stamp reads its getter once and spawns no git process", async (t) => {
  const stateDir = stateDirectory(t);
  const children: unknown[] = [];
  const names = ["execFileSync", "execSync", "spawnSync", "execFile", "exec", "spawn", "fork"] as const;
  for (const name of names) {
    const original = childProcess[name];
    t.mock.method(childProcess, name, function (this: unknown, ...args: unknown[]) {
      children.push([name, args[0], Array.isArray(args[1]) ? args[1] : undefined]);
      return Reflect.apply(original, this, args);
    });
  }
  const prototype = childProcess.ChildProcess.prototype as unknown as {
    spawn: (options: { file: string; args: string[] }) => unknown;
  };
  const spawn = prototype.spawn;
  t.mock.method(prototype, "spawn", function (this: unknown, options: { file: string; args: string[] }) {
    children.push(["child.spawn", options.file, options.args]);
    return Reflect.apply(spawn, this, [options]);
  });
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("unexpected network read"); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const inputs of [machineJudgeInputs, machineJudgeInputsAsync]) {
    children.length = 0;
    const legacy = await inputs(REPO_ROOT, stateDir);
    const publicReads = [...children];
    assert.ok(publicReads.length > 0, "positive control: public tree resolution still runs git");
    children.length = 0;
    let calls = 0;
    const result = inputs(REPO_ROOT, stateDir, "HEAD", () => {
      calls++;
      return calls === 1 ? { outcome: "ok", opsCommit: "commit", identityDigest: "digest" } : undefined;
    });
    assert.equal(calls, 1, "the getter runs synchronously, before awaiting the result");
    assert.equal(await result, `${legacy}:ops=ok:commit:digest`);
    assert.equal(calls, 1);
    assert.deepEqual(children, publicReads, "the ops segment adds no child process to the public read");
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("with no ops getter the machine judge inputs are byte-identical to today", async (t) => {
  const stateDir = stateDirectory(t);
  const plan = childProcess.execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD:plan"], { encoding: "utf8" }).trim();
  for (const released of [false, true]) {
    if (released) writeFileSync(join(stateDir, OPERATOR_RELEASES_FILE), '{"releases":{}}\n');
    const releases = statSync(join(stateDir, OPERATOR_RELEASES_FILE), { throwIfNoEntry: false });
    const suffix = releases ? `${releases.size}:${releases.mtimeMs}` : "absent";
    for (const inputs of [machineJudgeInputs, machineJudgeInputsAsync]) {
      assert.equal(await inputs(REPO_ROOT, stateDir), `${plan}:${suffix}`);
      assert.equal(await inputs(REPO_ROOT, stateDir, "HEAD", undefined), `${plan}:${suffix}`);
      assert.equal(await inputs(join(stateDir, "missing"), stateDir), `unreadable:${suffix}`);
    }
  }
});
