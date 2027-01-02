import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { createFixRungWorktreeWithToolchain } from "#test/helpers/run-task-test.js";

// A repair of a pull request that upgraded fast-check was reviewed with the old version installed, and could not pass.
// Every install below is a real `npm ci` of a package kept in the fixture, so none reaches the network.

const BRANCH = "upgrade";

interface PackageFiles { name?: string; version?: string; scripts?: Record<string, string> }

function fixture(t: TestContext, branch: PackageFiles, main: PackageFiles = {}) {
  const root = ownedFixtureDir(t, "repair-of-a-package-upgrade").dir;
  const archive = (version: string) => join(root, `dep-${version}.tgz`);
  for (const version of ["1.0.0", "2.0.0"]) {
    const from = join(root, `pack-${version}`);
    mkdirSync(join(from, "package"), { recursive: true });
    writeFileSync(join(from, "package", "package.json"), JSON.stringify({ name: "dep", version }));
    execFileSync("tar", ["-czf", archive(version), "-C", from, "package"]);
  }
  const files = ({ name = "remudero", version = "1.0.0", scripts = {} }: PackageFiles): Record<string, string> => {
    const dependencies = { dep: `file:${archive(version)}` };
    return {
      "package.json": JSON.stringify({ name, version: "0.0.0", scripts, dependencies }),
      "package-lock.json": JSON.stringify({ name, version: "0.0.0", lockfileVersion: 3, requires: true, packages: {
        "": { name, version: "0.0.0", dependencies }, "node_modules/dep": { version, resolved: dependencies.dep },
      } }),
    };
  };

  const repoDir = join(root, "repos", "core");
  mkdirSync(join(root, "repos"));
  const { clone } = originWithClone(repoDir, { scope: t, seed: files(main) });
  clone.git("checkout", "-q", "-b", BRANCH);
  for (const [path, text] of Object.entries(files(branch))) writeFileSync(join(repoDir, path), text);
  clone.git("add", "-A");
  clone.git("commit", "-q", "--allow-empty", "-m", "chore: upgrade dep");
  clone.git("push", "-q", "origin", BRANCH);
  clone.git("checkout", "-q", "main");

  const home = join(root, "home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: process.execPath, root }));
  const realHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome; });

  const checkout = join(root, "worktrees", "sweep-1");
  return {
    checkout, archive, setsRoot: join(root, "deps"),
    /** The packages core itself runs on: main's, installed. */
    installCore: () => { execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: repoDir, stdio: "pipe" }); return realpathSync(join(repoDir, "node_modules")); },
    cut: () => createFixRungWorktreeWithToolchain(repoDir, checkout, BRANCH),
    installed: (): string => (createRequire(join(checkout, "package.json"))("dep/package.json") as { version: string }).version,
    rows: () => {
      const path = ledgerPathFor({ root });
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((row) => String(row.step).startsWith("deps."));
    },
  };
}

test("W1-T20748 criterion 1: a repair checkout of a package upgrade resolves the version its lockfile names", async (t) => {
  const f = fixture(t, { version: "2.0.0" });
  const core = f.installCore();
  await f.cut();
  assert.equal(f.installed(), "2.0.0");
  assert.equal(JSON.parse(readFileSync(join(core, "dep", "package.json"), "utf8")).version, "1.0.0", "core's own packages are untouched");
  assert.ok(realpathSync(join(f.checkout, "node_modules")).startsWith(realpathSync(f.setsRoot)), "the set is shared, not installed in the checkout");
  assert.deepEqual(f.rows().map((row) => [row.step, row.task_id]), [["deps.installed", "HARNESS"], ["deps.reprovisioned", "HARNESS"]]);
  assert.equal(execFileSync("git", ["-C", f.checkout, "status", "--porcelain"], { encoding: "utf8" }), "", "the link is not a change to commit");
});

test("W1-T20748 criterion 2: a failed install keeps the link and the repair still starts", async (t) => {
  const f = fixture(t, { version: "2.0.0" });
  const core = f.installCore();
  rmSync(f.archive("2.0.0"));
  await f.cut();
  assert.equal(realpathSync(join(f.checkout, "node_modules")), core);
  assert.equal(f.installed(), "1.0.0");
  const rows = f.rows();
  assert.deepEqual(rows.map((row) => [row.step, row.stage]), [["deps.install_failed", "install"]]);
  // npm's own text is absent when the runner asked npm to be silent; the failed command is always named.
  assert.match(String(rows[0]!.reason), /^Command failed: npm ci/, "the row says why");
});

test("W1-T20748 criterion 3: a branch with the same locked packages installs nothing", async (t) => {
  for (const branch of [{}, { scripts: { build: "tsc" } }]) {
    const f = fixture(t, branch);
    const core = f.installCore();
    await f.cut();
    assert.equal(realpathSync(join(f.checkout, "node_modules")), core, JSON.stringify(branch));
    assert.deepEqual([f.rows(), existsSync(f.setsRoot)], [[], false], JSON.stringify(branch));
  }
});

test("another repository's package set that could not be installed is not tried a second time", async (t) => {
  const f = fixture(t, { name: "site", version: "2.0.0" }, { name: "site" });
  rmSync(f.archive("2.0.0"));
  await f.cut();
  assert.deepEqual(f.rows().map((row) => row.step), ["deps.install_failed"]);
});
