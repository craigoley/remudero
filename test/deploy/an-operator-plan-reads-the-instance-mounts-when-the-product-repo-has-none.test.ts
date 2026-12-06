import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadMounts, loadMountsWithFallback, MountsMissingError } from "#src/lib/mounts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T15901. A product checkout (remudero-site, oley-arcade) carries no .remudero/; its instance's mounts live
// in the install root (<root>/daemon-install/.remudero/mounts.yaml), where the daemon reads them. `rmd plan` (planCommand)
// loads its table with loadMountsWithFallback(<checkout>, resolveInstallRoot(config)).
const SOURCE_TABLE = join(REPO_ROOT, ".remudero", "mounts.yaml");

test("an operator plan reads the instance mounts when the product repo has none", (t) => {
  const root = ownedFixtureDir(t, "plan-instance-mounts").dir;
  const checkout = join(root, "repos", "product");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(join(root, "daemon-install", ".remudero"), { recursive: true });
  copyFileSync(SOURCE_TABLE, join(root, "daemon-install", ".remudero", "mounts.yaml"));

  const table = loadMountsWithFallback(checkout, join(root, "daemon-install"));

  assert.deepEqual(table, loadMounts(SOURCE_TABLE));
  assert.ok(table.architect.effort.length > 0, "the architect seat comes from the install root's table");
});

test("an operator plan with no mounts table anywhere still refuses", (t) => {
  const root = ownedFixtureDir(t, "plan-no-mounts").dir;
  const checkout = join(root, "repos", "product");
  mkdirSync(checkout, { recursive: true });
  const installRoot = join(root, "elsewhere");

  assert.throws(() => loadMountsWithFallback(checkout, installRoot), (error: unknown) => {
    assert.ok(error instanceof MountsMissingError);
    assert.match(error.message, new RegExp(join(checkout, ".remudero", "mounts.yaml").replaceAll("/", "\\/")));
    assert.match(error.message, new RegExp(join(installRoot, ".remudero", "mounts.yaml").replaceAll("/", "\\/")));
    return true;
  });
});

test("a product checkout's own mounts table still wins over the install root's", (t) => {
  const root = ownedFixtureDir(t, "plan-own-mounts").dir;
  const checkout = join(root, "repos", "product");
  mkdirSync(join(checkout, ".remudero"), { recursive: true });
  copyFileSync(SOURCE_TABLE, join(checkout, ".remudero", "mounts.yaml"));

  // The install root holds no table: a checkout that has one never needs it.
  assert.deepEqual(loadMountsWithFallback(checkout, join(root, "absent")), loadMounts(SOURCE_TABLE));
});
