// W1-T19466: core's container has no seed tool, so the repair of a borrowed, older install must not need one.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pushRepairingBorrowedModules } from "#src/cli/commands/fix.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** A worktree whose lockfile names part@2.0.0 from its own folder, and which borrows an install that holds part@1.0.0. */
function borrowing(t: TestContext) {
  const root = realpathSync(ownedFixtureDir(t, "borrowed-install").dir), donor = join(root, "donor", "node_modules"), worktree = join(root, "wt");
  for (const dir of [join(donor, "part"), join(worktree, "part")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(donor, "part", "package.json"), json({ name: "part", version: "1.0.0" }));
  writeFileSync(join(worktree, "part", "package.json"), json({ name: "part", version: "2.0.0" }));
  const dependencies = { part: "file:part" };
  writeFileSync(join(worktree, "package.json"), json({ name: "fixture", version: "1.0.0", dependencies }));
  writeFileSync(join(worktree, "package-lock.json"), json({ name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true,
    packages: { "": { name: "fixture", version: "1.0.0", dependencies }, part: { version: "2.0.0" }, "node_modules/part": { resolved: "part", link: true } } }));
  const modules = join(worktree, "node_modules"), tool = join(root, "no-home", ".local", "bin", "remudero-dependencies");
  symlinkSync(donor, modules, "dir");
  const refusal = Object.assign(new Error("refused"), { refusal: { censuses: [], text: "pre-push: REFUSED — packages are behind package-lock.json: " +
    `installed package version differs: node_modules/part; node_modules is a whole-directory symlink. Remedy: rm ${modules} (the link only: never -r and no trailing slash), then ${tool} prime ${worktree}` } });
  const version = () => (JSON.parse(readFileSync(join(modules, "part", "package.json"), "utf8")) as { version: string }).version;
  return { donor, worktree, modules, refusal, version };
}

test("W1-T19466 criterion 1: a refused push installs the lockfile's own packages and is pushed again with no seed tool on the host", async (t) => {
  const { worktree, modules, refusal, version } = borrowing(t);
  const seen: string[] = [], recorded: string[] = [];
  const push = () => {
    seen.push(version());
    if (seen.at(-1) !== "2.0.0") throw refusal;
    return "landed";
  };
  assert.equal(await pushRepairingBorrowedModules(push, { worktree, record: ({ text }) => recorded.push(text) }), "landed");
  assert.deepEqual(seen, ["1.0.0", "2.0.0"], "the second push found the lockfile's version");
  assert.equal(lstatSync(modules).isSymbolicLink(), false, "the install is no longer borrowed");
  assert.deepEqual(recorded, [refusal.refusal.text], "the refusal is still recorded");
});

test("W1-T19466 criterion 2: a failed install puts the borrowed link back and the refusal stands", async (t) => {
  const { donor, worktree, modules, refusal } = borrowing(t);
  writeFileSync(join(worktree, "package-lock.json"), "{ not a lockfile");
  let pushes = 0;
  await assert.rejects(pushRepairingBorrowedModules(() => { pushes += 1; throw refusal; }, { worktree, record: () => {} }), refusal);
  assert.equal(pushes, 1, "no second push without a matching install");
  assert.equal(readlinkSync(modules), donor);
  assert.match((refusal as { repairRefused?: string }).repairRefused ?? "", /prime failed/);
});
