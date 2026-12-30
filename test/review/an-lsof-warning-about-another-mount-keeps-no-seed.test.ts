import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error The .mjs CLI has no declaration file.
import { seedIsOpen, warnsOnlyElsewhere } from "#scripts/dependency-seeds.mjs";
import { DEPENDENCY_SEED_MIN_IDLE_MS, sweepDependencySeeds } from "#src/lib/dependency-seeds.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-22T17:00:00Z");
/** What an unprivileged lsof on the Azure host printed for each running container, 2026-12-22. */
const containerWarnings = (id: string) => [
  `lsof: WARNING: can't stat() overlay file system /mnt/scratch/docker/rootfs/overlayfs/${id}`,
  "      Output information may be incomplete.",
  `lsof: WARNING: can't stat() nsfs file system /run/docker/netns/${id.slice(0, 12)}`,
  "      Output information may be incomplete.",
  "",
].join("\n");
const HOST_WARNINGS = containerWarnings("c7bc0ba3b0a870bc") + containerWarnings("ce3b69e6222a1f04");

function idleSeed(t: TestContext) {
  const root = realpathSync(makeTempDir("seed-warnings"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = join(root, "store"), key = "a".repeat(64), seed = join(store, key);
  mkdirSync(join(seed, "consumers"), { recursive: true });
  writeFileSync(join(store, ".rmd-dependency-seed-root.json"), '{"version":1}');
  writeFileSync(join(seed, "ready.json"), JSON.stringify({ version: 1, key, lastUsed: NOW - DEPENDENCY_SEED_MIN_IDLE_MS - 1 }));
  return { root, store, seed, lock: `${seed}.lock` };
}

/** lsof's own answer when nothing is open: exit 1, no output, and whatever it warned about. */
const nothingOpen = (stderr: string) => (): never => { throw Object.assign(new Error("lsof said"), { status: 1, stdout: "", stderr }); };

test("W1-T17937: a sweep removes an unused seed although lsof warns about each container's own mounts", (t) => {
  const { store, seed } = idleSeed(t);
  const sweep = (stderr: string) => sweepDependencySeeds(store, { now: NOW, apply: true, isOpen: (path) => seedIsOpen(path, 0, nothingOpen(stderr)) })[0]!;
  assert.equal(sweep("lsof: WARNING: something new\n").action, "keep", "positive control: a warning it does not know keeps the seed");
  assert.equal(sweep(HOST_WARNINGS).action, "remove");
  assert.equal(existsSync(seed), false);
});

test("a sweep removes an unused seed although macOS lsof names the device it assumed for another mount", (t) => {
  const { store, seed } = idleSeed(t);
  const assumed = '      assuming "dev=30000004" from mount table\n';
  const macWarning = (path: string) => `lsof: WARNING: can't stat() devicefs file system ${path}\n      Output information may be incomplete.\n${assumed}`;
  const elsewhere = macWarning("/Users/other/Library/Developer/CoreDevice/DeviceFS");
  for (const [why, stderr] of [
    ["the store's own mount", macWarning(store)],
    ["the device line with no warning before it", assumed],
    ["a second device line after one warning", elsewhere + assumed],
  ] as const) assert.equal(warnsOnlyElsewhere(stderr, seed), false, why);
  const sweep = sweepDependencySeeds(store, { now: NOW, apply: true, isOpen: (path) => seedIsOpen(path, 0, nothingOpen(elsewhere)) })[0]!;
  assert.equal(sweep.action, "remove", sweep.reason);
  assert.equal(existsSync(seed), false);
});

test("W1-T17937: a warning about the store or an unknown message keeps the seed", (t) => {
  const { root, store, seed } = idleSeed(t);
  const alias = join(root, "alias");
  symlinkSync(store, alias);
  const about = (path: string) => `lsof: WARNING: can't stat() overlay file system ${path}\n      Output information may be incomplete.\n`;
  assert.equal(warnsOnlyElsewhere("", seed), true);
  assert.equal(warnsOnlyElsewhere(HOST_WARNINGS, seed), true);
  assert.equal(warnsOnlyElsewhere(about(`${store}-other`), seed), true, "a sibling that only shares the name's start");
  for (const [why, stderr, path] of [
    ["the store itself", about(store), seed],
    ["a folder that holds the store", about(root), seed],
    ["the root of every file system", about("/"), seed],
    ["a mount inside the store", about(join(seed, "node_modules")), seed],
    ["the store's real path, reached through a link", about(store), join(alias, "a".repeat(64))],
    ["an escaped path", about("/mnt/a\\x20b"), seed],
    ["the incomplete line with no warning before it", "      Output information may be incomplete.\n", seed],
    ["a second incomplete line after one warning", about("/elsewhere") + "      Output information may be incomplete.\n", seed],
    ["another message among known ones", HOST_WARNINGS + "lsof: no pwd entry for UID 1000\n", seed],
    ["a permission error", "lsof: status error on /x: Permission denied\n", seed],
    ["a store that is gone", HOST_WARNINGS, join(root, "gone", "a".repeat(64))],
  ] as const) assert.equal(warnsOnlyElsewhere(stderr, path), false, why);
});

test("W1-T17937: an open file still answers open, and a failed scan still throws, beside those warnings", (t) => {
  const { seed } = idleSeed(t);
  assert.equal(seedIsOpen(seed, 0, () => "node 42 a file"), true);
  for (const evidence of [{ status: 1, stdout: "partial" }, { status: 2, stdout: "" }, { status: null, signal: "SIGTERM", stdout: "" }])
    assert.throws(() => seedIsOpen(seed, 0, () => { throw Object.assign(new Error("unknown"), { ...evidence, stderr: HOST_WARNINGS }); }), /unknown/);
});

test("W1-T17937: a sweep that died no longer locks its seed for good, and a lock nobody can judge stays", (t) => {
  const { store, seed, lock } = idleSeed(t);
  // The child sweeps and is killed inside its open-file scan, so it leaves a real owner's lock behind.
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
    `import { sweepDependencySeeds } from "#src/lib/dependency-seeds.js";
     sweepDependencySeeds(${JSON.stringify(store)}, { now: ${NOW}, isOpen: () => { process.kill(process.pid, "SIGKILL"); for (;;); } });`],
  { encoding: "utf8", cwd: REPO_ROOT });
  assert.equal(child.signal, "SIGKILL", child.stderr);
  assert.equal(readdirSync(lock).length, 1, "the dead sweep's lock names its owner");
  const sweep = () => sweepDependencySeeds(store, { now: NOW, isOpen: () => false })[0]!;
  assert.equal(sweep().action, "remove");
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  assert.equal(sweep().reason, "installer or sweeper lock", "an empty lock may be one that is just being taken");
  assert.equal(existsSync(lock), true);
  assert.equal(existsSync(seed), true);
});
