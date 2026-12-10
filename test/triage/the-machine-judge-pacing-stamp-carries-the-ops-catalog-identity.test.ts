import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { machineJudgeInputs, machineJudgeInputsAsync } from "#src/lib/machine-filing-judge.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Identity = { outcome: string; opsCommit?: string; identityDigest?: string } | undefined;

function fixture(t: { after: (fn: () => void) => void }) {
  const repo = gitRepo({ kind: "ops-identity-stamp" });
  t.after(() => repo.cleanup());
  for (const area of ["plan", "state"]) mkdirSync(join(repo.dir, area), { recursive: true });
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  writeFileSync(join(repo.dir, "plan/policy.yaml"), "rules: []\n");
  repo.git("add", ".gitignore", "plan");
  repo.git("commit", "-m", "fixture: plan tree");
  return { dir: repo.dir, stateDir: join(repo.dir, "state") };
}

/** Count the synchronous child processes started while `run` executes. */
function countSpawns<T>(run: () => T): { value: T; spawns: number } {
  const names = ["execFileSync", "execSync", "spawnSync"] as const;
  const original = Object.fromEntries(names.map((name) => [name, childProcess[name]]));
  let spawns = 0;
  for (const name of names) {
    childProcess[name] = ((...args: unknown[]) => { spawns++; return (original[name] as (...a: unknown[]) => unknown)(...args); }) as never;
  }
  syncBuiltinESMExports();
  try { return { value: run(), spawns }; }
  finally {
    for (const name of names) childProcess[name] = original[name] as never;
    syncBuiltinESMExports();
  }
}

test("W1-T15245 criterion 1: the judge pacing stamp moves when only the ops catalog identity moves", async (t) => {
  const { dir, stateDir } = fixture(t);
  const at = (ops: Identity) => machineJudgeInputs(dir, stateDir, "HEAD", () => ops);
  const base = at({ outcome: "ok", opsCommit: "c1", identityDigest: "d1" });
  assert.notEqual(at({ outcome: "ok", opsCommit: "c2", identityDigest: "d1" }), base, "a moved ops commit");
  assert.notEqual(at({ outcome: "ok", opsCommit: "c1", identityDigest: "d2" }), base, "a moved identity digest");
  assert.notEqual(at({ outcome: "stale", opsCommit: "c1", identityDigest: "d1" }), base, "a changed outcome");
  assert.equal(at({ outcome: "ok", opsCommit: "c1", identityDigest: "d1" }), base, "the same identity is the same stamp");
  assert.ok(base.endsWith(":ops=ok:c1:d1"), base);
  const asyncStamp = await machineJudgeInputsAsync(dir, stateDir, "HEAD", () => ({ outcome: "ok", opsCommit: "c1", identityDigest: "d1" }));
  assert.equal(asyncStamp, base, "the async stamp agrees with the sync one");
});

test("W1-T15245 criterion 2: an absent ops snapshot and an absent ops getter stamp differently, and a refused snapshot stamps its outcome", async (t) => {
  const { dir, stateDir } = fixture(t);
  const none = machineJudgeInputs(dir, stateDir, "HEAD");
  const pending = machineJudgeInputs(dir, stateDir, "HEAD", () => undefined);
  const refused = machineJudgeInputs(dir, stateDir, "HEAD", () => ({ outcome: "refused" }));
  assert.ok(pending.endsWith(":ops=pending"), pending);
  assert.ok(!none.includes(":ops="), none);
  assert.notEqual(pending, none);
  assert.ok(refused.endsWith(":ops=refused:-:-"), refused);
  assert.notEqual(refused, pending);
  assert.equal(await machineJudgeInputsAsync(dir, stateDir, "HEAD", () => undefined), pending);
  assert.equal(await machineJudgeInputsAsync(dir, stateDir, "HEAD", () => ({ outcome: "refused" })), refused);
});

test("W1-T15245 criterion 3: the ops-aware pacing stamp reads its getter once and spawns no git process", async (t) => {
  const { dir, stateDir } = fixture(t);
  const without = countSpawns(() => machineJudgeInputs(dir, stateDir, "HEAD"));
  let reads = 0;
  const withOps = countSpawns(() => machineJudgeInputs(dir, stateDir, "HEAD", () => (reads++, { outcome: "ok", opsCommit: "c", identityDigest: "d" })));
  assert.equal(reads, 1, "the getter is read exactly once");
  assert.ok(without.spawns > 0, "control: the plan-tree read does spawn git");
  assert.equal(withOps.spawns, without.spawns, "the ops segment adds no process");
  let asyncReads = 0;
  await machineJudgeInputsAsync(dir, stateDir, "HEAD", () => (asyncReads++, undefined));
  assert.equal(asyncReads, 1, "the async stamp reads its getter once too");
});

test("W1-T15245 criterion 4: with no ops getter the machine judge inputs are byte-identical to today", async (t) => {
  const { dir, stateDir } = fixture(t);
  const tree = repoTree(dir);
  const sync = machineJudgeInputs(dir, stateDir);
  assert.equal(sync, `${tree}:absent`, "today's stamp: <plan tree>:<releases>");
  assert.equal(await machineJudgeInputsAsync(dir, stateDir), sync);
  writeFileSync(join(stateDir, "operator-releases.json"), "{}\n");
  assert.match(machineJudgeInputs(dir, stateDir), new RegExp(`^${tree}:\\d+:[\\d.]+$`));
  assert.ok(machineJudgeInputs(join(dir, "missing"), stateDir).startsWith("unreadable:"));
});

function repoTree(dir: string): string {
  return childProcess.execFileSync("git", ["rev-parse", "HEAD:plan"], { cwd: dir, encoding: "utf8" }).trim();
}
