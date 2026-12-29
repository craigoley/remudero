import test from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { configuredDependencySeedRoot, defaultDependencySeedRoot, dependencySeedConfigPath, dependencySeedIdentity, DEPENDENCY_SEED_MIN_IDLE_MS, legacyHostNamespace, materializeDependencySeed, seedMethod, sweepDependencySeeds } from "#src/lib/dependency-seeds.js";
// @ts-expect-error -- the author preflight library has no declaration file.
import { authorDependencyProvenance } from "#scripts/lib/author-dependency-provenance.mjs";

function writable(path: string): void {
  const s = lstatSync(path);
  if (s.isSymbolicLink()) return;
  chmodSync(path, s.mode | 0o700);
  if (s.isDirectory()) for (const name of readdirSync(path)) writable(join(path, name));
}
function fixture(body: (root: string, donor: string, checkout: string) => void): void {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-seed-test-")));
  const donor = join(root, "donor"), checkout = join(root, "checkout");
  for (const dir of [donor, checkout]) {
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0", dependencies: { dep: "1.0.0" } }));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" }, "node_modules/dep": { version: "1.0.0" } } }));
  }
  mkdirSync(join(donor, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(donor, "node_modules", "dep", "package.json"), '{"name":"dep","version":"1.0.0"}');
  writeFileSync(join(donor, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  mkdirSync(join(donor, "node_modules", ".bin"));
  writeFileSync(join(donor, "node_modules", ".bin", "fixture"), "#!/bin/sh\n");
  try { body(root, donor, checkout); }
  finally { writable(root); rmSync(root, { recursive: true, force: true }); }
}
const identityOptions = { npmVersion: "11.19.0", env: {}, platform: "linux" as const };

test("W1-T10949: repeated commands reuse the correct immutable dependency generation without an independent install", () => fixture((root, donor, checkout) => {
  let installs = 0;
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor,
    runInstall: () => { installs++; throw new Error("independent install forbidden"); } };
  const first = materializeDependencySeed(checkout, opts);
  assert.equal(first.status, "materialized");
  if (first.status !== "materialized") throw new Error("seed required");
  const seedFile = join(first.seed, "node_modules/dep/index.js");
  const inode = statSync(seedFile).ino;
  for (let n = 0; n < 3; n++) {
    assert.deepEqual(materializeDependencySeed(checkout, opts), { status: "present" });
    assert.equal(execFileSync(process.execPath, ["-e", "console.log(require('dep'))"], { cwd: checkout, encoding: "utf8" }).trim(), "1");
  }
  const second = join(root, "second"); mkdirSync(second);
  for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(second, name), readFileSync(join(checkout, name)));
  const reused = materializeDependencySeed(second, opts);
  assert.equal(reused.status, "materialized");
  if (reused.status !== "materialized") throw new Error("reuse required");
  assert.equal(reused.seed, first.seed); assert.equal(reused.installed, false);
  assert.equal(statSync(seedFile).ino, inode); assert.equal(installs, 0);
  assert.throws(() => materializeDependencySeed(checkout, { ...opts, npmVersion: "different" }), /identity mismatch/);
  // A generation whose payload became writable is unsafe even when its key still matches.
  chmodSync(seedFile, 0o644);
  assert.throws(() => materializeDependencySeed(checkout, opts), /immutable/);
  rmSync(join(second, "node_modules"), { recursive: true });
  assert.throws(() => materializeDependencySeed(second, opts), /immutable/);
  assert.equal(installs, 0); assert.equal(readFileSync(seedFile, "utf8"), "module.exports = 1;\n");
  chmodSync(seedFile, 0o444);
  chmodSync(join(donor, "node_modules/dep/index.js"), 0o444);
  chmodSync(dirname(seedFile), 0o755);
  const escaped = join(first.seed, "node_modules/dep/escape"); symlinkSync(join(donor, "node_modules/dep/index.js"), escaped);
  chmodSync(dirname(seedFile), 0o555);
  assert.throws(() => materializeDependencySeed(checkout, opts), /escapes/);
  chmodSync(dirname(seedFile), 0o755);
  rmSync(escaped);
  const metadataLink = join(first.seed, "node_modules/dep/metadata"); symlinkSync(join(first.seed, "ready.json"), metadataLink);
  chmodSync(dirname(seedFile), 0o555);
  assert.throws(() => materializeDependencySeed(checkout, opts), /immutable/);
  chmodSync(dirname(seedFile), 0o755);
  rmSync(metadataLink);
  chmodSync(dirname(seedFile), 0o555);
  const input = join(first.seed, "package.json"), original = readFileSync(input, "utf8");
  chmodSync(input, 0o644); writeFileSync(input, '{"name":"changed-input"}'); chmodSync(input, 0o444);
  assert.throws(() => materializeDependencySeed(checkout, opts), /inputs changed/);
  chmodSync(input, 0o644); writeFileSync(input, original); chmodSync(input, 0o444);
}));

test("dependency seed identity separates workspace manifests, toolchains and proof policy", () => fixture((root, donor, checkout) => {
  const first = dependencySeedIdentity(checkout, identityOptions).key;
  assert.equal(first, dependencySeedIdentity(donor, identityOptions).key);
  assert.notEqual(first, dependencySeedIdentity(checkout, { ...identityOptions, proof: true }).key);
  assert.notEqual(first, dependencySeedIdentity(checkout, { ...identityOptions, npmVersion: "12" }).key);
  assert.notEqual(first, dependencySeedIdentity(checkout, { ...identityOptions, platform: "darwin" }).key);
  assert.notEqual(first, dependencySeedIdentity(checkout, { ...identityOptions, env: { npm_config_omit: "dev" } }).key);
  mkdirSync(join(checkout, "packages", "local"), { recursive: true });
  writeFileSync(join(checkout, "packages", "local", "package.json"), '{"name":"local"}');
  writeFileSync(join(checkout, "package-lock.json"), '{"packages":{"packages/local":{}}}');
  const workspace = dependencySeedIdentity(checkout, identityOptions).key;
  writeFileSync(join(checkout, "packages", "local", "package.json"), '{"name":"local","dependencies":{"dep":"2"}}');
  assert.notEqual(workspace, dependencySeedIdentity(checkout, identityOptions).key);
  writeFileSync(join(checkout, ".npmrc"), "legacy-peer-deps=true\n");
  assert.ok(dependencySeedIdentity(checkout, identityOptions).files[".npmrc"]);
  writeFileSync(join(checkout, ".npmrc"), "//registry.npmjs.org/:_authToken=secret\n");
  assert.throws(() => dependencySeedIdentity(checkout, identityOptions), /credential/);
}));

test("dependency seed rejects missing, unreadable and escaping install inputs", () => fixture((root, donor, checkout) => {
  rmSync(join(checkout, "package-lock.json"));
  assert.throws(() => dependencySeedIdentity(checkout, identityOptions), /ENOENT/);
  symlinkSync(join(donor, "package-lock.json"), join(checkout, "package-lock.json"));
  assert.throws(() => dependencySeedIdentity(checkout, identityOptions), /escapes/);
  rmSync(join(checkout, "package-lock.json"));
  writeFileSync(join(checkout, "package-lock.json"), '{"packages":{"../escape":{}}}');
  assert.throws(() => dependencySeedIdentity(checkout, identityOptions), /escaping/);
}));

test("dependency seed preserves occupied installs while refusing incomplete and dangling node_modules", () => fixture((root, donor, checkout) => {
  mkdirSync(join(checkout, "node_modules"));
  assert.throws(() => materializeDependencySeed(checkout), /missing dep/);
  assert.ok(lstatSync(join(checkout, "node_modules")).isDirectory());
  rmSync(join(checkout, "node_modules"), { recursive: true });
  symlinkSync(join(root, "missing"), join(checkout, "node_modules"));
  assert.throws(() => materializeDependencySeed(checkout), /ENOENT/);
  assert.ok(lstatSync(join(checkout, "node_modules")).isSymbolicLink());
}));

test("occupied seed validates its generation before reuse and never installs over a stale consumer", () => fixture((root, donor, checkout) => {
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, proof: true };
  const first = materializeDependencySeed(checkout, opts);
  assert.equal(first.status, "materialized");
  if (first.status !== "materialized") throw new Error("fixture seed absent");
  const file = join(checkout, "node_modules", "dep", "index.js");
  const inode = statSync(file).ino;
  const refuseInstall = () => { throw new Error("must not install over occupied dependencies"); };
  assert.deepEqual(materializeDependencySeed(checkout, { ...opts, runInstall: refuseInstall }), { status: "present" });
  assert.throws(() => materializeDependencySeed(checkout, { ...opts, npmVersion: "changed", runInstall: refuseInstall }), /identity mismatch/);
  assert.equal(statSync(file).ino, inode);
  assert.equal(readFileSync(file, "utf8"), "module.exports = 1;\n");
  writeFileSync(join(first.seed, "ready.json"), JSON.stringify({ version: 1, key: "wrong" }));
  assert.throws(() => materializeDependencySeed(checkout, opts), /not ready/);
}));

test("dependency seed Linux materialization keeps package storage shared and caches private", () => fixture((root, donor, checkout) => {
  mkdirSync(join(donor, "node_modules", ".cache"));
  writeFileSync(join(donor, "node_modules", ".cache", "live"), "private");
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor };
  const result = materializeDependencySeed(checkout, opts);
  assert.equal(result.status, "materialized");
  if (result.status !== "materialized") return;
  assert.equal(result.method, "readonly-links");
  assert.equal(result.installed, false);
  assert.ok(lstatSync(join(checkout, "node_modules")).isDirectory());
  assert.ok(lstatSync(join(checkout, "node_modules", "dep")).isSymbolicLink());
  assert.equal(statSync(join(result.seed, "node_modules", "dep", "index.js")).mode & 0o222, 0);
  assert.ok(!existsSync(join(checkout, "node_modules", ".cache")));
  mkdirSync(join(checkout, "node_modules", ".cache"));
  writeFileSync(join(checkout, "node_modules", ".cache", "local"), "mine");
  assert.ok(!existsSync(join(result.seed, "node_modules", ".cache")));
  const second = join(root, "second"); mkdirSync(second);
  for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(second, name), readFileSync(join(checkout, name)));
  const reused = materializeDependencySeed(second, { ...opts, runInstall: () => { throw new Error("must reuse"); } });
  assert.equal(reused.status, "materialized");
  if (reused.status === "materialized") assert.equal(reused.seed, result.seed);
}));

/** W1-T11820: a donor holding the three tools the author dependency precheck resolves, with npm's relative .bin links. */
function toolDonor(root: string, donor: string, checkout: string): void {
  const tools = ["tsx", "typescript", "commitlint"];
  const pkg = { name: "fixture", version: "1.0.0", dependencies: { dep: "1.0.0" }, devDependencies: Object.fromEntries(tools.map(n => [n, "1.0.0"])) };
  const lock = { name: "fixture", lockfileVersion: 3, packages: { "": { name: "fixture" }, "node_modules/dep": { version: "1.0.0" },
    ...Object.fromEntries(tools.map(n => [`node_modules/${n}`, { version: "1.0.0" }])) } };
  for (const dir of [donor, checkout]) {
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
  }
  for (const name of tools) {
    mkdirSync(join(donor, "node_modules", name, "lib"), { recursive: true });
    writeFileSync(join(donor, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    writeFileSync(join(donor, "node_modules", name, "lib", "cli.mjs"), `// ${name}\n`);
  }
  for (const [bin, name] of [["tsx", "tsx"], ["tsc", "typescript"], ["commitlint", "commitlint"]]) symlinkSync(`../${name}/lib/cli.mjs`, join(donor, "node_modules", ".bin", bin));
}

/** Every regular file under `dir`, relative to it. */
function regularFiles(dir: string, prefix = ""): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap(entry => {
    const rel = join(prefix, entry.name);
    return entry.isDirectory() ? regularFiles(dir, rel) : entry.isFile() ? [rel] : [];
  });
}

test("W1-T11820 criterion 1: a Linux proof install hard-links every regular file to the seed's inode in real directories, the precheck admits tsx, and the method is hardlink-copy", () => fixture((root, donor, checkout) => {
  toolDonor(root, donor, checkout);
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, proof: true });
  assert.equal(result.status, "materialized");
  if (result.status !== "materialized") return;
  assert.equal(result.method, "hardlink-copy");
  const modules = join(checkout, "node_modules"), seedModules = join(result.seed, "node_modules");
  const marker = JSON.parse(readFileSync(join(modules, ".rmd-dependency-seed.json"), "utf8"));
  assert.equal(marker.method, "hardlink-copy");
  const consumer = createHash("sha256").update(checkout).digest("hex");
  assert.equal(JSON.parse(readFileSync(join(result.seed, "consumers", `${consumer}.json`), "utf8")).provisioning.method, "hardlink-copy");
  const files = regularFiles(seedModules);
  assert.ok(files.includes(join("tsx", "lib", "cli.mjs")), "positive control: the walk saw the seed's files");
  for (const rel of files) {
    const local = statSync(join(modules, rel)), seeded = statSync(join(seedModules, rel));
    assert.equal(local.ino, seeded.ino, `${rel} shares the seed's inode`);
    assert.equal(local.dev, seeded.dev);
  }
  for (const dir of ["", "tsx", join("tsx", "lib"), ".bin", "dep"]) {
    const st = lstatSync(join(modules, dir));
    assert.ok(st.isDirectory() && !st.isSymbolicLink(), `${dir || "node_modules"} is a real directory`);
    assert.notEqual(st.mode & 0o200, 0, `${dir || "node_modules"} is writable`);
  }
  assert.equal(readlinkSync(join(modules, ".bin", "tsx")), "../tsx/lib/cli.mjs");
  const provenance = authorDependencyProvenance(checkout);
  assert.equal(provenance.state, "present", provenance.reason);
  assert.deepEqual(materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), proof: true }), { status: "present" });
}));

test("W1-T11820 criterion 2: a hard-linked file is read-only, so an in-place write fails and leaves the seed unchanged, while a new file can still be created", () => fixture((root, donor, checkout) => {
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, proof: true });
  assert.equal(result.status, "materialized");
  if (result.status !== "materialized") return;
  const local = join(checkout, "node_modules", "dep", "index.js"), seeded = join(result.seed, "node_modules", "dep", "index.js");
  const modeBefore = statSync(seeded).mode;
  assert.equal(statSync(local).ino, statSync(seeded).ino);
  assert.equal(statSync(local).mode & 0o222, 0);
  assert.throws(() => writeFileSync(local, "changed"), /EACCES/);
  assert.equal(readFileSync(seeded, "utf8"), "module.exports = 1;\n");
  assert.equal(statSync(seeded).mode, modeBefore);
  writeFileSync(join(checkout, "node_modules", "dep", "new.js"), "mine");
  assert.ok(!existsSync(join(result.seed, "node_modules", "dep", "new.js")));
  rmSync(join(checkout, "node_modules"), { recursive: true });
  assert.ok(existsSync(seeded));
  assert.equal(statSync(seeded).mode, modeBefore);
}));

test("W1-T11820 criterion 3: a link the filesystem refuses falls back to a private copy for that install and records private-copy", () => fixture((root, donor, checkout) => {
  const store = join(root, "seeds");
  for (const code of ["EXDEV", "EMLINK", "EPERM"]) {
    const target = join(root, `checkout-${code}`); mkdirSync(target);
    for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(target, name), readFileSync(join(checkout, name)));
    let links = 0;
    // The second link fails, so a partial farm exists when the error arrives.
    const link = (existing: string, path: string): void => {
      if (++links === 2) throw Object.assign(new Error(`${code}: link refused`), { code });
      linkSync(existing, path);
    };
    const result = materializeDependencySeed(target, { ...identityOptions, root: store, sourceDir: donor, proof: true, link });
    assert.equal(result.status, "materialized");
    if (result.status !== "materialized") return;
    assert.ok(links >= 2, "the link seam was reached");
    assert.equal(result.method, "private-copy", code);
    assert.equal(JSON.parse(readFileSync(join(target, "node_modules", ".rmd-dependency-seed.json"), "utf8")).method, "private-copy");
    const local = join(target, "node_modules", "dep", "index.js"), seeded = join(result.seed, "node_modules", "dep", "index.js");
    assert.notEqual(statSync(local).ino, statSync(seeded).ino);
    assert.equal(statSync(seeded).mode & 0o222, 0, "removing the partial farm left the seed read-only");
    assert.deepEqual(readdirSync(target).filter(name => name.startsWith(".rmd-dependency-stage-")), []);
  }
  const other = join(root, "checkout-eio"); mkdirSync(other);
  for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(other, name), readFileSync(join(checkout, name)));
  const failing = () => { throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); };
  assert.throws(() => materializeDependencySeed(other, { ...identityOptions, root: store, proof: true, link: failing }), /EIO/);
  assert.ok(!existsSync(join(other, "node_modules")));
}));

test("W1-T11820 criterion 4: macOS still clones, a non-proof Linux install still links packages, and only the Linux proof install changes", () => fixture((root, donor, checkout) => {
  assert.equal(seedMethod("darwin", true), "apfs-clone");
  assert.equal(seedMethod("darwin", false), "apfs-clone");
  assert.equal(seedMethod("linux", false), "readonly-links");
  assert.equal(seedMethod("linux", undefined), "readonly-links");
  assert.equal(seedMethod("linux", true), "hardlink-copy");
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), sourceDir: donor });
  assert.equal(result.status, "materialized");
  if (result.status !== "materialized") return;
  assert.equal(result.method, "readonly-links");
  assert.ok(lstatSync(join(checkout, "node_modules", "dep")).isSymbolicLink());
  assert.equal(JSON.parse(readFileSync(join(checkout, "node_modules", ".rmd-dependency-seed.json"), "utf8")).method, "readonly-links");
}));

test("dependency seed APFS clones have independent inodes and survive checkout reinstall", { skip: process.platform !== "darwin" }, () => fixture((root, donor, checkout) => {
  const result = materializeDependencySeed(checkout, { ...identityOptions, platform: "darwin", root: join(root, "seeds"), sourceDir: donor });
  assert.equal(result.status, "materialized");
  if (result.status !== "materialized") return;
  assert.equal(result.method, "apfs-clone");
  const seedFile = join(result.seed, "node_modules", "dep", "index.js");
  const localFile = join(checkout, "node_modules", "dep", "index.js");
  assert.notEqual(statSync(seedFile).ino, statSync(localFile).ino);
  writeFileSync(localFile, "changed");
  assert.equal(readFileSync(seedFile, "utf8"), "module.exports = 1;\n");
  rmSync(join(checkout, "node_modules"), { recursive: true });
  assert.ok(existsSync(seedFile));
}));

test("dependency seed workspace links resolve the consuming checkout rather than the donor", () => fixture((root, donor, checkout) => {
  for (const dir of [donor, checkout]) {
    mkdirSync(join(dir, "packages", "local"), { recursive: true });
    writeFileSync(join(dir, "packages", "local", "package.json"), '{"name":"@fixture/local"}');
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ packages: { "packages/local": {}, "node_modules/dep": {}, "node_modules/@fixture/local": { link: true, resolved: "packages/local" } } }));
  }
  mkdirSync(join(donor, "node_modules", "@fixture"));
  symlinkSync("../../packages/local", join(donor, "node_modules", "@fixture", "local"));
  mkdirSync(join(donor, "packages", "local", "node_modules", "nested"), { recursive: true });
  writeFileSync(join(donor, "packages", "local", "node_modules", "nested", "package.json"), '{"name":"nested"}');
  materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, now: 0 });
  assert.equal(realpathSync(join(checkout, "node_modules", "@fixture", "local")), join(checkout, "packages", "local"));
  assert.ok(existsSync(join(checkout, "packages", "local", "node_modules", "nested", "package.json")));
  rmSync(join(checkout, "node_modules"), { recursive: true });
  assert.equal(sweepDependencySeeds(join(root, "seeds"), { now: DEPENDENCY_SEED_MIN_IDLE_MS + 1, apply: true, isOpen: () => false })[0].reason, "referenced by checkout");
  assert.ok(existsSync(join(checkout, "packages", "local", "node_modules", "nested", "package.json")));
}));

test("dependency seed fails closed on mismatched or incomplete donors and install failures", () => fixture((root, donor, checkout) => {
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor };
  writeFileSync(join(donor, "package.json"), '{"name":"other"}');
  assert.throws(() => materializeDependencySeed(checkout, opts), /do not match/);
  assert.ok(!existsSync(join(checkout, "node_modules")));
  writeFileSync(join(donor, "package.json"), readFileSync(join(checkout, "package.json")));
  writeFileSync(join(donor, "node_modules", "dep", "package.json"), '{"name":"dep","version":"2.0.0"}');
  assert.throws(() => materializeDependencySeed(checkout, opts), /version mismatch/);
  rmSync(join(donor, "node_modules", "dep"), { recursive: true });
  assert.throws(() => materializeDependencySeed(checkout, opts), /missing dep/);
  assert.throws(() => materializeDependencySeed(checkout, { ...opts, sourceDir: undefined, runInstall: () => { throw new Error("install failed"); } }), /install failed/);
  assert.equal(readdirSync(opts.root).filter(name => name.endsWith(".lock") || name.startsWith(".stage")).length, 0);
}));

test("dependency seed npm installs disable lifecycle scripts and publish only a verified generation", () => fixture((root, donor, checkout) => {
  let installs = 0;
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), proof: true, runInstall: (stage, args, env) => {
    installs++;
    assert.deepEqual(args, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"]);
    assert.equal(env.npm_config_cache, join(root, "seeds", ".npm-cache"));
    mkdirSync(join(stage, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(stage, "node_modules", "dep", "package.json"), '{"name":"dep","version":"1.0.0"}');
  } });
  assert.equal(installs, 1);
  if (result.status === "materialized") assert.equal(result.installed, true);
}));

test("dependency seed GC keeps referenced, recent, locked, open and unverified generations", () => fixture((root, donor, checkout) => {
  const store = join(root, "seeds"); const now = Date.now();
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: store, sourceDir: donor, now: now - DEPENDENCY_SEED_MIN_IDLE_MS - 1 });
  if (result.status !== "materialized") throw new Error("missing seed");
  assert.equal(sweepDependencySeeds(store, { now, apply: true, isOpen: () => false })[0].reason, "referenced by checkout");
  rmSync(join(checkout, "node_modules"), { recursive: true });
  assert.equal(sweepDependencySeeds(store, { now })[0].reason, "open-file scan unavailable");
  assert.equal(sweepDependencySeeds(store, { now, isOpen: () => true })[0].reason, "open file or process");
  assert.match(sweepDependencySeeds(store, { now, isOpen: () => { throw new Error("blind"); } })[0].reason, /unverified/);
  mkdirSync(`${result.seed}.lock`);
  assert.match(sweepDependencySeeds(store, { now })[0].reason, /lock/);
  rmSync(`${result.seed}.lock`, { recursive: true });
  assert.equal(sweepDependencySeeds(store, { now: now - 2, isOpen: () => false })[0].reason, "used within six hours");
  assert.equal(sweepDependencySeeds(store, { now, isOpen: () => false })[0].action, "remove");
  assert.ok(existsSync(result.seed));
  assert.equal(sweepDependencySeeds(store, { now, apply: true, isOpen: () => false })[0].action, "remove");
  assert.ok(!existsSync(result.seed));
}));

test("dependency seed store cannot be a symlink and busy locks are never stolen", () => fixture((root, donor, checkout) => {
  const store = join(root, "seeds"); mkdirSync(store); symlinkSync(store, join(root, "alias"));
  assert.throws(() => materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "alias"), sourceDir: donor }), /account-owned/);
  const key = dependencySeedIdentity(checkout, identityOptions).key; mkdirSync(join(store, `${key}.lock`));
  assert.throws(() => materializeDependencySeed(checkout, { ...identityOptions, root: store, sourceDir: donor, lockWaitMs: 0 }), /EEXIST/);
  assert.ok(existsSync(join(store, `${key}.lock`)));
}));

test("a URL-encoded seed root is refused instead of starting a second store", () => {
  assert.throws(() => configuredDependencySeedRoot("/account", { RMD_DEPENDENCY_SEED_ROOT: "/account/Library/Application%20Support/Remudero/dependencies" }), /URL-encoded/);
  assert.equal(configuredDependencySeedRoot("/account", { RMD_DEPENDENCY_SEED_ROOT: "/account/Library/Application Support/Remudero/dependencies" }),
    "/account/Library/Application Support/Remudero/dependencies");
});

test("dependency seed defaults are separate per account and platform", () => {
  assert.equal(dependencySeedConfigPath("/account"), "/account/.config/remudero/dependency-seeds.json");
  assert.equal(defaultDependencySeedRoot("/account", "darwin"), "/account/Library/Application Support/Remudero/dependencies");
  assert.equal(defaultDependencySeedRoot("/account", "linux"), "/account/.local/share/remudero/dependencies");
  const previous = process.env.RMD_DEPENDENCY_SEED_ROOT;
  try {
    process.env.RMD_DEPENDENCY_SEED_ROOT = "/seed-root"; assert.equal(configuredDependencySeedRoot(), "/seed-root");
    process.env.RMD_DEPENDENCY_SEED_ROOT = "relative"; assert.throws(configuredDependencySeedRoot, /absolute/);
  } finally { if (previous === undefined) delete process.env.RMD_DEPENDENCY_SEED_ROOT; else process.env.RMD_DEPENDENCY_SEED_ROOT = previous; }
});

test("generic janitors protect seed stores and ancestors regardless of age", () => fixture((root, donor, checkout) => {
  const store = join(root, "seeds"); mkdirSync(store); writeFileSync(join(store, ".rmd-dependency-seed-root.json"), '{}');
  const guard = join(process.cwd(), "deploy", "dependency-seed-guard.sh");
  for (const path of [root, store, join(store, "generation")]) {
    const output = execFileSync("bash", ["-c", 'source "$1"; rmd_dependency_seed_risk "$2"', "guard", guard, path], { encoding: "utf8" });
    assert.match(output, /dependency seed store/);
  }
  assert.throws(() => execFileSync("bash", ["-c", 'source "$1"; rmd_dependency_seed_risk "$2"', "guard", guard, checkout]), /Command failed/);
  assert.match(execFileSync("bash", ["-c", 'source "$1"; rmd_dependency_seed_risk ./seeds', "guard", guard], { cwd: root, encoding: "utf8", timeout: 3000 }), /dependency seed store/);
}));

test("dependency seed account configuration is optional and invalid configuration is refused", () => fixture((root) => {
  assert.equal(configuredDependencySeedRoot(root, {}), undefined);
  const file = dependencySeedConfigPath(root); mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '{"enabled":false}'); assert.equal(configuredDependencySeedRoot(root, {}), undefined);
  writeFileSync(file, '{"enabled":true,"root":"/durable/seeds"}'); assert.equal(configuredDependencySeedRoot(root, {}), "/durable/seeds");
  assert.equal(configuredDependencySeedRoot(root, { RMD_DEPENDENCY_SEED_ROOT: "" }), undefined);
  writeFileSync(file, '{"enabled":true,"root":"relative"}'); assert.throws(() => configuredDependencySeedRoot(root, {}), /absolute/);
  writeFileSync(file, '{"enabled":true,"root":"/a/Application%20Support/seeds"}'); assert.throws(() => configuredDependencySeedRoot(root, {}), /URL-encoded/);
  writeFileSync(file, 'broken json'); assert.throws(() => configuredDependencySeedRoot(root, {}), /JSON/);
}));

test("dependency seed real npm default primes an empty project without lifecycle execution", () => fixture((root, donor, checkout) => {
  symlinkSync(join(root, "missing-npm-cache"), join(root, ".npm"));
  writeFileSync(join(checkout, "package.json"), '{"name":"empty","version":"1.0.0","scripts":{"prepare":"exit 99"}}');
  writeFileSync(join(checkout, "package-lock.json"), '{"name":"empty","version":"1.0.0","lockfileVersion":3,"packages":{"":{"name":"empty","version":"1.0.0"}}}');
  const result = materializeDependencySeed(checkout, { root: join(root, "seeds"), proof: true,
    env: { PATH: process.env.PATH, HOME: root, npm_config_offline: "true" } });
  assert.equal(result.status, "materialized");
  if (result.status === "materialized") assert.equal(result.installed, true);
}));

test("dependency seed GC refuses malformed readiness and malformed consumer evidence", () => fixture((root, donor, checkout) => {
  const store = join(root, "seeds");
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: store, sourceDir: donor, now: 0 });
  if (result.status !== "materialized") throw new Error("missing seed");
  const ready = join(result.seed, "ready.json"), original = readFileSync(ready);
  writeFileSync(ready, '{}'); assert.match(sweepDependencySeeds(store, { now: Date.now() })[0].reason, /unverified/);
  const third = join(root, "third"); mkdirSync(third);
  for (const name of ["package.json", "package-lock.json"]) writeFileSync(join(third, name), readFileSync(join(checkout, name)));
  assert.throws(() => materializeDependencySeed(third, { ...identityOptions, root: store, sourceDir: donor }), /metadata mismatch/);
  writeFileSync(ready, original);
  const consumer = join(result.seed, "consumers", readdirSync(join(result.seed, "consumers"))[0]);
  writeFileSync(consumer, JSON.stringify({ checkout, mountNamespace: "another container" }));
  assert.equal(sweepDependencySeeds(store, { now: Date.now(), isOpen: () => false })[0].reason, "foreign or unverified consumer mount namespace");
  writeFileSync(join(result.seed, "consumers", "invalid.json"), '{"checkout":"relative"}');
  assert.match(sweepDependencySeeds(store, { now: Date.now(), isOpen: () => false })[0].reason, /unverified/);
}));

test("dependency seed concurrent builders install once and never expose a partial generation", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-seed-concurrent-")));
  try {
    const first = join(root, "first"), second = join(root, "second"), calls = join(root, "calls");
    for (const dir of [first, second]) {
      mkdirSync(dir); writeFileSync(join(dir, "package.json"), '{"name":"empty"}'); writeFileSync(join(dir, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}');
    }
    const module = pathToFileURL(join(process.cwd(), "src/lib/dependency-seeds.ts")).href;
    const code = `import {materializeDependencySeed} from ${JSON.stringify(module)}; import fs from 'node:fs';
      const r=materializeDependencySeed(process.argv[1], {root:process.argv[2],npmVersion:'11.19.0',env:{},runInstall:(stage)=>{
        fs.appendFileSync(process.argv[3],'install\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,200);
        fs.mkdirSync(stage+'/node_modules'); }}); console.log(JSON.stringify(r));`;
    const run = promisify(execFile);
    const results = await Promise.all([first, second].map(dir => run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", code, dir, join(root, "seeds"), calls], { timeout: 10_000 })));
    const a = JSON.parse(results[0].stdout), b = JSON.parse(results[1].stdout);
    assert.equal(a.seed, b.seed); assert.equal(readFileSync(calls, "utf8"), "install\n");
    assert.equal([a.installed, b.installed].filter(Boolean).length, 1);
  } finally { writable(root); rmSync(root, { recursive: true, force: true }); }
});

test("dependency seed installer publishes complete immutable tools and preserves existing configuration", () => fixture((root) => {
  const home = join(root, "home"); mkdirSync(home);
  const installer = join(process.cwd(), "deploy", "install-dependency-seeds.sh");
  const env = { ...process.env, HOME: home, RMD_SEED_NODE: process.execPath, RMD_DEPENDENCY_SEED_ROOT: join(home, "store") };
  execFileSync("bash", [installer], { env });
  const wrapper = join(home, ".local", "bin", "remudero-dependencies");
  const saved = readFileSync(wrapper), config = readFileSync(dependencySeedConfigPath(home));
  const versions = join(home, ".local", "share", "remudero", "dependency-seed-tools");
  const version = readdirSync(versions).find(name => /^[a-f0-9]{64}$/.test(name))!;
  assert.ok(existsSync(join(versions, version, "src", "lib", "clock.ts")));
  assert.throws(() => execFileSync(process.execPath, [join(versions, version, "scripts", "dependency-seeds.mjs"), "enable"], { env, stdio: "pipe" }), /existing seed configuration/);
  assert.deepEqual(readFileSync(dependencySeedConfigPath(home)), config);
  const fresh = join(home, "fresh"); mkdirSync(fresh);
  writeFileSync(join(fresh, "package.json"), '{"name":"empty","version":"1.0.0"}');
  writeFileSync(join(fresh, "package-lock.json"), '{"name":"empty","version":"1.0.0","lockfileVersion":3,"packages":{}}');
  const cold = JSON.parse(execFileSync(wrapper, ["prime", fresh], { env: { ...env, PATH: "/usr/bin:/bin", npm_config_offline: "true" }, encoding: "utf8" }));
  assert.equal(cold.status, "materialized", "SSH/cron's minimal PATH still resolves the pinned npm toolchain");
  execFileSync("bash", [installer], { env });
  assert.deepEqual(readFileSync(wrapper), saved);
  assert.deepEqual(readFileSync(dependencySeedConfigPath(home)), config);
  rmSync(join(versions, version, "scripts", "dependency-seeds.mjs"));
  assert.throws(() => execFileSync("bash", [installer], { env, stdio: "pipe" }), /Command failed/);
  assert.deepEqual(readFileSync(wrapper), saved);
}));

test("a pre-namespace consumer record on a macOS host path is read from the host; other legacy records stay retained", () => fixture((root, donor, checkout) => {
  assert.equal(legacyHostNamespace("/Users/someone/Remudero/run", "darwin"), "host");
  assert.equal(legacyHostNamespace("/private/var/folders/x/T/run", "darwin"), "host");
  assert.equal(legacyHostNamespace("/workspace/run", "darwin"), undefined, "a container-only path stays unverified");
  assert.equal(legacyHostNamespace("/Users/someone/run", "linux"), undefined, "Linux has real mount namespaces");
  const store = join(root, "seeds");
  const result = materializeDependencySeed(checkout, { ...identityOptions, root: store, sourceDir: donor, now: 0 });
  if (result.status !== "materialized") throw new Error("missing seed");
  const consumer = join(result.seed, "consumers", readdirSync(join(result.seed, "consumers"))[0]);
  writeFileSync(consumer, JSON.stringify({ checkout }));
  writable(join(checkout, "node_modules")); rmSync(join(checkout, "node_modules"), { recursive: true });
  const [row] = sweepDependencySeeds(store, { now: Date.now(), isOpen: () => false });
  assert.equal(row.reason, process.platform === "darwin" ? "unreferenced and idle for six hours" : "foreign or unverified consumer mount namespace");
}));

/** Gives both trees this repository's shape: a workspace package the lockfile links to, linked by the donor install. */
function addWorkspace(donor: string, checkout: string): void {
  for (const dir of [donor, checkout]) {
    mkdirSync(join(dir, "packages", "api-client"), { recursive: true });
    writeFileSync(join(dir, "packages", "api-client", "package.json"), '{"name":"@fixture/api-client","version":"1.0.0"}');
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    lock.packages["packages/api-client"] = { name: "@fixture/api-client", version: "1.0.0" };
    lock.packages["node_modules/@fixture/api-client"] = { resolved: "packages/api-client", link: true };
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify(lock));
  }
  mkdirSync(join(donor, "node_modules", "@fixture"));
  symlinkSync("../../packages/api-client", join(donor, "node_modules", "@fixture", "api-client"), "dir");
}
/** Every path under `dir` with its mode and bytes. */
function snapshot(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const path = join(dir, name), s = lstatSync(path);
    return [name, s.mode.toString(8), s.isFile() ? readFileSync(path, "utf8") : s.isSymbolicLink() ? realpathSync(path) : ""].join(" ");
  });
}
/** Turns a checkout and its generation into what the provisioner left before seals had an identity of their own. */
function beforeSealing(store: string, seed: string, checkout: string): string {
  if (existsSync(join(seed, "packages"))) writable(join(seed, "packages")); // the older provisioner sealed only node_modules
  const { key: _key, lastUsed, sealing: _sealing, ...identity } = JSON.parse(readFileSync(join(seed, "ready.json"), "utf8"));
  const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex"), old = join(store, key);
  writeFileSync(join(seed, "ready.json"), JSON.stringify({ ...identity, key, lastUsed }));
  renameSync(seed, old);
  const marker = join(checkout, "node_modules", ".rmd-dependency-seed.json");
  writeFileSync(marker, JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), key, seed: old }));
  return old;
}

test("W1-T12062 criterion 1: a new generation's linked workspace package is read-only before it is published", () => fixture((root, donor, checkout) => {
  addWorkspace(donor, checkout);
  // npm can link a package whose own lockfile entry is absent, so no manifest names its directory.
  const lock = JSON.parse(readFileSync(join(checkout, "package-lock.json"), "utf8"));
  lock.packages["node_modules/tool"] = { resolved: "vendor/tool", link: true };
  writeFileSync(join(checkout, "package-lock.json"), JSON.stringify(lock));
  mkdirSync(join(checkout, "vendor", "tool"), { recursive: true });
  writeFileSync(join(checkout, "vendor", "tool", "index.js"), "1;\n");
  const made = materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), proof: true, runInstall: stage => {
    execFileSync("/bin/cp", ["-RP", join(donor, "node_modules"), join(stage, "node_modules")]);
    mkdirSync(join(stage, "vendor", "tool"), { recursive: true });
    writeFileSync(join(stage, "vendor", "tool", "index.js"), "1;\n");
    symlinkSync("../vendor/tool", join(stage, "node_modules", "tool"), "dir");
  } });
  if (made.status !== "materialized") throw new Error("seed required");
  for (const name of ["packages/api-client", "packages/api-client/package.json", "vendor/tool", "vendor/tool/index.js"]) {
    assert.equal(lstatSync(join(made.seed, name)).mode & 0o222, 0, `${name} is writable in the published generation`);
  }
  assert.deepEqual(materializeDependencySeed(checkout, { ...identityOptions, root: join(root, "seeds"), proof: true }), { status: "present" });
}));

test("W1-T12062 criterion 2: a workspace link that leaves the staged generation is refused before any mode changes", () => fixture((root, donor, checkout) => {
  const outside = join(root, "outside"), store = join(root, "seeds");
  mkdirSync(outside); writeFileSync(join(outside, "keep.js"), "1;\n");
  const before = snapshot(outside), outsideMode = lstatSync(outside).mode;
  for (const [how, resolved] of [["by its path", "../../outside"], ["through a link", "node_modules/way-out"]] as const) {
    const lock = JSON.parse(readFileSync(join(donor, "package-lock.json"), "utf8"));
    lock.packages["node_modules/inside"] = { resolved: "vendor/inside", link: true };
    lock.packages["node_modules/leaves"] = { resolved, link: true };
    writeFileSync(join(checkout, "package-lock.json"), JSON.stringify(lock));
    let stage = "";
    assert.throws(() => materializeDependencySeed(checkout, { ...identityOptions, root: store, proof: true, runInstall: dir => {
      stage = dir;
      execFileSync("/bin/cp", ["-RP", join(donor, "node_modules"), join(dir, "node_modules")]);
      symlinkSync(outside, join(dir, "node_modules", "way-out"), "dir");
    } }), /workspace link target escapes its generation/, how);
    assert.notEqual(stage, "", how);
    assert.deepEqual([snapshot(outside), lstatSync(outside).mode], [before, outsideMode], how);
    assert.deepEqual(readdirSync(store).filter(name => /^[0-9a-f]{64}$/.test(name)), [], `${how}: nothing is published`);
    assert.equal(existsSync(join(checkout, "node_modules")), false, how);
  }
}));

test("W1-T12062 criterion 3: a new checkout gets a fresh generation, and an unsealed older one and its borrower stay as they were", () => fixture((root, donor, checkout) => {
  addWorkspace(donor, checkout);
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, proof: true };
  const first = materializeDependencySeed(checkout, opts);
  if (first.status !== "materialized") throw new Error("seed required");
  const old = beforeSealing(opts.root, first.seed, checkout);
  assert.notEqual(lstatSync(join(old, "packages", "api-client")).mode & 0o222, 0, "the older provisioner left the package writable");
  const before = [snapshot(old), snapshot(join(checkout, "node_modules"))];

  const review = join(root, "review"); mkdirSync(join(review, "packages", "api-client"), { recursive: true });
  for (const name of ["package.json", "package-lock.json", "packages/api-client/package.json"]) writeFileSync(join(review, name), readFileSync(join(checkout, name)));
  const fresh = materializeDependencySeed(review, opts);
  if (fresh.status !== "materialized") throw new Error("a reviewer's checkout needs its own install");
  assert.notEqual(fresh.seed, old);
  assert.equal(lstatSync(join(fresh.seed, "packages", "api-client")).mode & 0o222, 0);
  assert.equal(JSON.parse(readFileSync(join(fresh.seed, "ready.json"), "utf8")).version, 1);
  assert.deepEqual([snapshot(old), snapshot(join(checkout, "node_modules"))], before);
}));

test("W1-T12062 criterion 3: a checkout filled before the new identity still counts as present, and a changed toolchain still does not", () => fixture((root, donor, checkout) => {
  const opts = { ...identityOptions, root: join(root, "seeds"), sourceDir: donor, proof: true };
  const first = materializeDependencySeed(checkout, opts);
  if (first.status !== "materialized") throw new Error("seed required");
  beforeSealing(opts.root, first.seed, checkout);
  const before = snapshot(join(checkout, "node_modules"));
  assert.deepEqual(materializeDependencySeed(checkout, opts), { status: "present" });
  assert.throws(() => materializeDependencySeed(checkout, { ...opts, npmVersion: "changed" }), /identity mismatch/);
  assert.deepEqual(snapshot(join(checkout, "node_modules")), before);
}));
