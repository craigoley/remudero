// 2026-12-26: main took a new package-lock.json at 06:00Z and core's checkout kept its old install until a restart at 10:09Z.
// In between, every run of a test on main answered "linked-lockfile-mismatch", so six proofs of a main fix, on five pull
// requests, could not be made. The probe tree now gets the install its own lockfile names.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";

type Ports = NonNullable<Parameters<typeof buildBaseReproductionProbe>[4]>;
const FILE = "test/a.test.ts";

/** A checkout whose install is at tsx 1.0.0, and a newer main commit whose lockfile names 2.0.0. Both come from a local folder. */
function world(t: TestContext) {
  const repo = gitRepo();
  t.after(() => repo.cleanup());
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const git = (...args: string[]): string => repo.git(...args).trim();
  const locks = (version: string): void => {
    const dependencies = { tsx: "file:vendor/tsx" };
    write("package.json", JSON.stringify({ name: "fixture", version, dependencies }));
    write("package-lock.json", JSON.stringify({ name: "fixture", version, lockfileVersion: 3, requires: true, packages: {
      "": { name: "fixture", version, dependencies }, "node_modules/tsx": { resolved: "vendor/tsx", link: true }, "vendor/tsx": { name: "tsx", version } } }));
    write("vendor/tsx/package.json", JSON.stringify({ name: "tsx", version }));
  };
  write(FILE, "// a test\n");
  write(".gitignore", "node_modules\nworktrees\n");
  locks("2.0.0");
  git("add", "-f", "package.json", "package-lock.json", "vendor", FILE, ".gitignore");
  git("commit", "-q", "-m", "main locks 2.0.0");
  const main = git("rev-parse", "HEAD");
  locks("1.0.0");
  write("node_modules/tsx/package.json", JSON.stringify({ name: "tsx", version: "1.0.0" }));
  const seen: string[] = [];
  const probe = (ports: Ports = {}) => buildBaseReproductionProbe({ root: repo.dir } as Config, repo.dir, join(repo.dir, "ledger.ndjson"), () => {}, {
    readLedger: () => [], fresh: true, timeout: () => 60_000,
    execute: async (_proof, cwd) => {
      seen.push(JSON.parse(readFileSync(join(cwd, "node_modules/tsx/package.json"), "utf8")).version);
      return "pass";
    }, ...ports,
  })({ prNumber: 1, headSha: main } as OpenPrView, [FILE], main);
  const left = (): string[] => existsSync(join(repo.dir, "worktrees")) ? readdirSync(join(repo.dir, "worktrees")) : [];
  return { dir: repo.dir, main, probe, seen, left, git };
}

test("W1-T19287 criterion 1: a test runs on main with the packages main's lockfile names while the checkout's install is older", async (t) => {
  const w = world(t);
  const [file] = await w.probe();
  assert.equal(file?.outcome, "passes", JSON.stringify(file));
  assert.deepEqual(w.seen, ["2.0.0"]);
  assert.equal(JSON.parse(readFileSync(join(w.dir, "node_modules/tsx/package.json"), "utf8")).version, "1.0.0", "the checkout keeps its own install");
  assert.deepEqual(w.left(), [], "no tree is left behind");
  assert.equal(w.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1, "no tree stays registered");
});

test("W1-T19287 criterion 2: the same commit is run again in the same process", async (t) => {
  const w = world(t);
  for (let i = 0; i < 2; i++) assert.equal((await w.probe())[0]?.outcome, "passes", `run ${i + 1}`);
  assert.deepEqual(w.seen, ["2.0.0", "2.0.0"]);
});

test("W1-T19287 criterion 3: with no matching install the answer is still that the test could not run", async (t) => {
  const w = world(t);
  const result = await w.probe({ install: async (tree) => {
    assert.throws(() => lstatSync(join(tree, "node_modules")), "the older install is out of the way");
    return false;
  } });
  assert.equal(result.setup_error, "Error: probe node_modules: linked-lockfile-mismatch");
  assert.deepEqual([result[0]?.outcome, w.seen, w.left()], ["unrunnable", [], []]);
});

test("W1-T19287 criterion 4: an install that already matches is linked and nothing is installed", async (t) => {
  const w = world(t);
  w.git("checkout", "-q", "--", "package.json", "package-lock.json");
  const [file] = await w.probe({ install: async () => assert.fail("no install is asked for") });
  assert.equal(file?.outcome, "passes");
  assert.deepEqual(w.seen, ["1.0.0"], "it used the checkout's own install");
});
