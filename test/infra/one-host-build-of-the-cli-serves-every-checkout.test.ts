// @census-reads: bin/rmd scripts/build-child-entries.mjs deploy/install-host-units.sh — the fixture tree holds the real launcher, build script and tick function.
// W1-T17925: each of the host's seven checkouts built the same commit for itself. The first now leaves its build in a
// folder of the host user's own, and the others copy it after checking every file.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "build-child-entries.mjs");
interface Result { built: boolean; copied?: boolean; reason: string }
interface BuildModule {
  HOST_OUT_DIR: string;
  CHILD_ENTRIES: ReadonlyArray<{ name: string; source: string }>;
  WORKER_ENTRIES: readonly string[];
  mainEntry(root: string, verb: string): Promise<{ kind: string; reason: string; bundle?: string }>;
  buildHostEntries(root: string, opts?: { shared?: string; build?: () => Promise<unknown> }): Promise<Result>;
}
const build = createRequire(import.meta.url)(SCRIPT) as BuildModule;

const main = (version: number): string =>
  `console.log(JSON.stringify({ bundled: (globalThis as { __rmd_bundled?: boolean }).__rmd_bundled === true, version: ${version} }));\n`;

/** A daemon checkout: detached, with every entry the build declares, the real launcher and script, and dist/ ignored. */
function checkout() {
  const repo = gitRepo({ kind: "host-entries" });
  const root = repo.dir;
  for (const source of [...build.CHILD_ENTRIES.map((e) => e.source), ...build.WORKER_ENTRIES]) {
    mkdirSync(dirname(join(root, source)), { recursive: true });
    writeFileSync(join(root, source), `export const at = ${JSON.stringify(source)};\n`);
  }
  writeFileSync(join(root, "package.json"), '{ "name": "fixture", "type": "module" }\n');
  writeFileSync(join(root, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  writeFileSync(join(root, ".gitignore"), "dist/\nnode_modules\n");
  mkdirSync(join(root, "bin"));
  mkdirSync(join(root, "scripts"));
  copyFileSync(join(REPO_ROOT, "bin", "rmd"), join(root, "bin", "rmd"));
  copyFileSync(SCRIPT, join(root, "scripts", "build-child-entries.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  const commit = (version: number): void => {
    writeFileSync(join(root, "src", "run-task.ts"), main(version));
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", `version ${version}`);
  };
  repo.git("checkout", "--quiet", "--detach");
  commit(1);
  return { root, commit, cleanup: repo.cleanup };
}

const env = (): NodeJS.ProcessEnv => ({ ...process.env, NODE_V8_COVERAGE: undefined, RMD_SELF_SYNC_DONE: "1", RMD_MAIN_ENTRY: undefined });

const LAUNCHER = readFileSync(join(REPO_ROOT, "deploy", "install-host-units.sh"), "utf8");
/** The tick's own function, cut from the launcher's text, for the checkout at `$1` and the shared folder `$2`. */
const TICK = ((): string => {
  const from = LAUNCHER.indexOf("build_host_entries() {");
  assert.notEqual(from, -1, "the launcher holds build_host_entries");
  return `set -euo pipefail\ndaemon_code_resolve() { :; }\nDAEMON_CODE="$1"; STATE_DIR="$1"; HOST_ENTRIES_SHARED="$2"\n${LAUNCHER.slice(from, LAUNCHER.indexOf("\n}\n", from) + 3)}build_host_entries\n`;
})();
const tick = async (root: string, shared: string): Promise<string> =>
  (await promisify(execFile)("bash", ["-c", TICK, "tick", root, shared], { encoding: "utf8", env: env() })).stdout;

/** `count` checkouts of one commit, and the folder they share. */
function host(t: TestContext, count: number) {
  const trees = Array.from({ length: count }, checkout);
  t.after(() => { for (const tree of trees) tree.cleanup(); });
  return { trees, shared: join(trees[0]!.root, "dist", "shared") };
}
const files = (dir: string): Record<string, string> =>
  Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name), "utf8")]));
const builds = (shared: string): string[] => readdirSync(shared).filter((name) => name !== "lock");
const mustNotBuild = { build: () => Promise.reject(new Error("must not build")) };

test("W1-T17925 criterion 1: one build of a commit serves every checkout, also when their ticks run together", async (t) => {
  const { trees, shared } = host(t, 3);
  const said = (await Promise.all(trees.map((tree) => tick(tree.root, shared)))).join("");
  assert.equal(said.match(/host entries built/g)?.length, 1, said);
  assert.equal(said.match(/host entries copied: same-source-shared/g)?.length, 2, said);
  const [first, ...rest] = trees.map((tree) => join(tree.root, build.HOST_OUT_DIR));
  for (const [i, dir] of rest.entries()) {
    assert.deepEqual(Object.keys(files(dir)), Object.keys(files(first!)));
    assert.deepEqual(Object.keys(files(dir)).filter((name) => files(dir)[name] !== files(first!)[name]), [], `checkout ${i + 1} holds the same bytes`);
  }
  for (const tree of trees) {
    const run = spawnSync("bash", [join(tree.root, "bin", "rmd"), "deploy-run"], { cwd: tree.root, encoding: "utf8", env: env() });
    assert.deepEqual(JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}"), { bundled: true, version: 1 }, run.stderr);
  }
  trees[1]!.commit(2);
  assert.match(await tick(trees[1]!.root, shared), /host entries built/, "control: another commit is never served the shared build");
  assert.equal(await tick(trees[2]!.root, ""), "", "the same commit is not looked up again");
});

test("W1-T17925 criterion 2: a shared build with any file changed, missing or from another source is refused, and the checkout builds", async (t) => {
  const { trees, shared } = host(t, 2);
  const [one, two] = [trees[0]!.root, trees[1]!.root];
  assert.equal((await build.buildHostEntries(one, { shared })).built, true);
  const [hash] = builds(shared);
  const kept = join(shared, hash!);
  const again = async (): Promise<Result> => {
    rmSync(join(two, build.HOST_OUT_DIR), { recursive: true, force: true });
    const result = await build.buildHostEntries(two, { shared });
    assert.equal((await build.mainEntry(two, "deploy-run")).kind, "bundle");
    return result;
  };
  assert.deepEqual(await again(), { built: false, copied: true, reason: "same-source-shared" }, "control: the untouched build is copied");
  const harm: Array<[string, () => void]> = [
    ["a changed bundle", () => appendFileSync(join(kept, "run-task.mjs"), "\n")],
    ["a changed map, which the build's own manifest does not list", () => appendFileSync(join(kept, "run-task.mjs.map"), " ")],
    ["a missing file", () => rmSync(join(kept, "run-task.mjs"))],
    ["no digests", () => rmSync(join(kept, "sha256.json"))],
    ["half-written digests", () => writeFileSync(join(kept, "sha256.json"), "{")],
  ];
  for (const [what, damage] of harm) {
    damage();
    assert.deepEqual(await again(), { built: true, reason: "source-changed" }, what);
    assert.equal((await again()).copied, true, `${what}: the new build replaced the damaged one`);
  }
  trees[1]!.commit(2);
  const other = await build.buildHostEntries(two, { shared });
  assert.equal(other.built, true);
  const newer = builds(shared).find((name) => name !== hash)!;
  rmSync(kept, { recursive: true });
  mkdirSync(kept);
  for (const name of readdirSync(join(shared, newer))) copyFileSync(join(shared, newer, name), join(kept, name));
  rmSync(join(one, build.HOST_OUT_DIR), { recursive: true });
  assert.equal((await build.buildHostEntries(one, { shared })).built, true, "a build filed under another source's hash");
});

test("W1-T17925 criterion 3: the shared folder is used only if it is this user's own, and a checkout gets a copy, never a link", async (t) => {
  const { trees, shared } = host(t, 2);
  const [one, two] = [trees[0]!.root, trees[1]!.root];
  await build.buildHostEntries(one, { shared });
  assert.equal(statSync(shared).mode & 0o077, 0, "made for this user alone");
  const [hash] = builds(shared);
  chmodSync(shared, 0o777);
  assert.equal((await build.buildHostEntries(two, { shared })).built, true, "a folder others can write to is not read");
  chmodSync(shared, 0o700);
  const link = join(one, "dist", "link");
  symlinkSync(shared, link);
  rmSync(join(two, build.HOST_OUT_DIR), { recursive: true });
  assert.equal((await build.buildHostEntries(two, { shared: link })).built, true, "a link to a folder is not followed");
  rmSync(join(two, build.HOST_OUT_DIR), { recursive: true });
  assert.equal((await build.buildHostEntries(two, { shared, ...mustNotBuild })).copied, true);
  for (const root of [one, two]) assert.equal(statSync(join(root, build.HOST_OUT_DIR, "run-task.mjs")).nlink, 1);
  assert.equal(statSync(join(shared, hash!, "run-task.mjs")).nlink, 1);
  assert.match(LAUNCHER, /^HOST_ENTRIES_SHARED="\\\$\{HOME:\+\\\$HOME\/\.cache\/rmd-host-entries\}"$/m, "the installed tick names the service user's own cache folder");
});

test("W1-T17925 criterion 4: a build that cannot be shared still serves its own checkout, and old builds are dropped", async (t) => {
  const { trees, shared } = host(t, 1);
  const { root, commit } = trees[0]!;
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "a-file"), "");
  assert.equal((await build.buildHostEntries(root, { shared: join(root, "dist", "a-file") })).built, true, "the folder cannot be made");
  assert.equal((await build.mainEntry(root, "deploy-run")).kind, "bundle");

  mkdirSync(join(shared, `next-${process.pid}`), { recursive: true, mode: 0o700 });
  chmodSync(shared, 0o700);
  commit(2);
  assert.equal((await build.buildHostEntries(root, { shared })).built, true, "the build could not be left there");
  assert.equal((await build.mainEntry(root, "deploy-run")).kind, "bundle");
  assert.deepEqual(builds(shared), [], "and nothing half-written stays");

  mkdirSync(join(shared, "next-1"));
  for (const version of [3, 4, 5, 6]) {
    commit(version);
    const before = new Set(builds(shared));
    await build.buildHostEntries(root, { shared });
    const made = builds(shared).find((name) => !before.has(name))!;
    utimesSync(join(shared, made), version, version);
  }
  assert.equal(builds(shared).length, 3, "the newest three stay, and a killed build's leftovers go");
  assert.ok(existsSync(join(shared, builds(shared)[0]!, "sha256.json")));
});
