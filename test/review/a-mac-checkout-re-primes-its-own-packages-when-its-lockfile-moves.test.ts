/**
 * W1-T17101: a pull that moves package-lock.json on a Mac re-primes a node_modules the seed tool made for
 * that checkout. The store, the generations and every marker are written by the real
 * scripts/dependency-seeds.mjs, and a real `git merge` runs the hook; only `uname` is a stand-in.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MARKER = "node_modules/.rmd-dependency-seed.json";
const TOOLS = { tsx: "4.20.0", typescript: "5.9.0", "@commitlint/cli": "19.8.0" };

function writeInputs(dir: string, playwright: string): void {
  const dependencies = { ...TOOLS, playwright };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", dependencies }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, packages: {
    "": { name: "fixture", version: "1.0.0", dependencies },
    ...Object.fromEntries(Object.entries(dependencies).map(([name, version]) => [`node_modules/${name}`, { version }])),
  } }));
}

function writeModules(dir: string, playwright: string): void {
  for (const [name, version] of Object.entries({ ...TOOLS, playwright })) {
    mkdirSync(join(dir, "node_modules", name), { recursive: true });
    writeFileSync(join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
  }
}

const installed = (dir: string): string =>
  (JSON.parse(readFileSync(join(dir, "node_modules/playwright/package.json"), "utf8")) as { version: string }).version;

/** A committed checkout on lock 1.65.0, and a seed store holding a generation for 1.65.0 and for 1.65.1. */
function mac(t: TestContext) {
  const side = realpathSync(makeTempDir("mac-lockfile-moves")), home = join(side, "home"), bin = join(side, "bin");
  // Generations are read-only on purpose, so a plain recursive delete cannot remove them.
  t.after(() => { spawnSync("chmod", ["-R", "u+w", side]); rmSync(side, { recursive: true, force: true }); });
  mkdirSync(home);
  mkdirSync(bin);
  const repo = gitRepo({ kind: "mac-lockfile-moves" });
  t.after(() => { spawnSync("chmod", ["-R", "u+w", repo.dir]); repo.cleanup(); });
  const top = realpathSync(repo.dir);
  const env = { ...process.env, HOME: home, RMD_DEPENDENCY_SEED_ROOT: "", PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const script = (name: string, text: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${text}\n`, { mode: 0o755 });
  script("uname", "echo Darwin");
  script("remudero-dependencies", `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(REPO_ROOT, "scripts/dependency-seeds.mjs"))} "$@"`);
  const prime = (...args: string[]) => {
    const run = spawnSync(join(bin, "remudero-dependencies"), ["prime", ...args], { env, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  };
  for (const version of ["1.65.0", "1.65.1"]) {
    const donor = join(side, `donor-${version}`), user = join(side, `user-${version}`);
    writeInputs(donor, version);
    writeModules(donor, version);
    writeInputs(user, version);
    prime(user, "--source", donor);
  }
  mkdirSync(join(top, "hooks"));
  copyFileSync(join(REPO_ROOT, "hooks/post-merge"), join(top, "hooks/post-merge"));
  chmodSync(join(top, "hooks/post-merge"), 0o755);
  writeFileSync(join(top, ".gitignore"), "node_modules\n");
  writeInputs(top, "1.65.0");
  const git = (...args: string[]) => {
    const run = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", `core.hooksPath=${join(top, "hooks")}`, ...args],
      { cwd: top, env, encoding: "utf8" });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
    return run.stderr;
  };
  git("add", "-A");
  git("commit", "--quiet", "-m", "lock 1.65.0");
  /** Fast-forwards main onto a commit that makes `change`, as `git pull --ff-only` does. */
  const pull = (branch: string, change: () => void): string => {
    git("checkout", "--quiet", "-b", branch);
    change();
    git("add", "-A");
    git("commit", "--quiet", "-m", branch);
    git("checkout", "--quiet", "-");
    return git("merge", "--ff-only", branch);
  };
  return { top, side, prime, pull };
}

test("W1-T17101 criterion 1: on a Mac a pull that moves package-lock.json replaces this checkout's own seed copy with the new lockfile's packages", (t) => {
  const f = mac(t);
  f.prime(f.top);
  assert.equal(installed(f.top), "1.65.0");
  const inode = statSync(join(f.top, "node_modules")).ino;
  assert.doesNotMatch(f.pull("docs-only", () => writeFileSync(join(f.top, "README.md"), "no lock change\n")), /post-merge:/);
  assert.equal(statSync(join(f.top, "node_modules")).ino, inode, "a pull that leaves the lockfile alone touches nothing");

  assert.match(f.pull("lock-moves", () => writeInputs(f.top, "1.65.1")), /post-merge: package-lock\.json changed; re-priming/);
  assert.equal(installed(f.top), "1.65.1");
  assert.equal((JSON.parse(readFileSync(join(f.top, MARKER), "utf8")) as { checkout: string }).checkout, f.top, "the next pull can replace this one too");
});

test("W1-T17101 criterion 2: on a Mac packages this checkout did not get from the seed tool are left alone, with the command that fixes them", (t) => {
  for (const [layout, make] of [
    ["a plain npm install", (f: ReturnType<typeof mac>) => writeModules(f.top, "1.65.0")],
    ["a copy of another checkout's", (f: ReturnType<typeof mac>) =>
      cpSync(join(f.side, "user-1.65.0/node_modules"), join(f.top, "node_modules"), { recursive: true, verbatimSymlinks: true })],
  ] as Array<[string, (f: ReturnType<typeof mac>) => void]>) {
    const f = mac(t);
    make(f);
    const modules = join(f.top, "node_modules"), inode = statSync(modules).ino;
    const said = f.pull("lock-moves", () => writeInputs(f.top, "1.65.1"));
    assert.match(said, /Remedy: mv .*node_modules\.before-prime .*then .*remudero-dependencies prime /, layout);
    assert.equal(installed(f.top), "1.65.0", layout);
    assert.equal(statSync(modules).ino, inode, layout);
    rmSync(modules, { recursive: true, force: true });
    f.pull("lock-moves-back", () => writeInputs(f.top, "1.65.0"));
    assert.equal(existsSync(modules), false, "an absent node_modules stays absent");
  }
});
