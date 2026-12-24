/**
 * W1-T17911 — a pnpm repo's worktrees and proofs get the dependencies its own pnpm-lock.yaml pins.
 *
 * Every install read package-lock.json alone. A pnpm repo's worktree was linked to core's dependencies, and its review
 * proof ran with none. These tests put a fake `corepack` first on PATH, so the real default installers run end to end
 * without a network. The fake reads the lockfile and writes each pinned package, and logs what it was asked to do.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import { installCommand, installToolError, lockedVersion, resolveInstallTool } from "#src/lib/install-tool.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { vitestCacheCapability } from "#src/lib/proof-cache.js";
import { ensureDeps, ensureDepsAsync, refreshProofToolchain, refreshProofToolchainAsync, registerReviewerCheckout } from "#src/lib/review.js";
import { provisionWorktreeNodeModules, worktreeAdd } from "#src/lib/worker.js";
import { originWithClone } from "#test/helpers/git-repo.js";

const SPEC = "pnpm@10.34.4";
const VITEST = "5.1.2";
interface Call { argv: string[]; cwd: string; files: string[]; env: string[]; envFile?: string }
interface World { root: string; home: string; state: string; log: string; calls(): Call[]; rows(): Record<string, unknown>[] }

const pnpmLock = (vitest: string) =>
  `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n      vitest:\n        specifier: ^5.0.0\n        version: ${vitest}(jsdom@31.3.0)\n`;
const manifest = (name: string, extra: object = { packageManager: SPEC }) =>
  JSON.stringify({ name, version: "1.0.0", devDependencies: { vitest: "^5.0.0" }, ...extra });

const FAKE_COREPACK = (log: string) => `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), files: fs.readdirSync(".").sort(), env: Object.keys(process.env).sort(), envFile: process.env.COREPACK_ENV_FILE }) + "\\n");
if (fs.existsSync(${JSON.stringify(log)} + ".fail")) { console.error(" ERR_PNPM_OUTDATED_LOCKFILE  pnpm-lock.yaml is not up to date\\n\\nNode.js v24.24.0"); process.exit(1); }
// pnpm 10.34.4: use-node-version replaces the Node it checks engines.node against, unless it reads as null.
const node = process.argv.filter((arg) => arg.startsWith("--config.use-node-version=")).map((arg) => arg.split("=")[1]).pop() ?? "null";
if (node !== "null" && !/^\\d+\\.\\d+\\.\\d+$/.test(node) && JSON.parse(fs.readFileSync("package.json", "utf8")).engines?.node) {
  console.error(' ERR_PNPM_INVALID_NODE_VERSION  The nodeVersion setting is "' + node + '", which is not exact semver version'); process.exit(1);
}
const version = /version: ([\\d.]+)/.exec(fs.readFileSync("pnpm-lock.yaml", "utf8"))[1];
fs.mkdirSync("node_modules/vitest", { recursive: true });
fs.writeFileSync("node_modules/vitest/package.json", JSON.stringify({ name: "vitest", version }));
fs.writeFileSync("node_modules/vitest/vitest.mjs", "");
`;

/** A temp HOME, instance root and PATH; `corepack: false` leaves a host that has no corepack at all. */
function world(t: TestContext, opts: { corepack?: boolean } = {}): World {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-pnpm-")));
  const [home, bin, log] = [join(root, "home"), join(root, "bin"), join(root, "corepack.log")];
  const state = join(root, "state");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  mkdirSync(state);
  mkdirSync(bin);
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root }));
  writeFileSync(log, "");
  if (opts.corepack !== false) writeFileSync(join(bin, "corepack"), FAKE_COREPACK(log), { mode: 0o755 });
  const git = dirname(execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim());
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, RMD_DEPENDENCY_SEED_ROOT: process.env.RMD_DEPENDENCY_SEED_ROOT };
  Object.assign(process.env, { HOME: home, PATH: opts.corepack === false ? bin : `${bin}:${git}:/usr/bin:/bin`, GH_TOKEN: "not-for-an-install" });
  delete process.env.RMD_DEPENDENCY_SEED_ROOT;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(root, { recursive: true, force: true });
  });
  const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { root, home, state, log, calls: () => lines(log),
    rows: () => lines(join(state, LEDGER_FILENAME)).filter((row: { step: string }) => row.step === "review.proof_install") };
}

function checkout(w: World, name: string, files: Record<string, string>): string {
  const dir = join(w.root, name);
  mkdirSync(dir);
  for (const [file, body] of Object.entries(files)) writeFileSync(join(dir, file), body);
  return dir;
}
const pnpmFiles = (vitest = VITEST) => ({ "package.json": manifest("word-isles"), "pnpm-lock.yaml": pnpmLock(vitest) });
const installed = (dir: string) => JSON.parse(readFileSync(join(dir, "node_modules/vitest/package.json"), "utf8")).version;

/** Cuts a worker's worktree of a repo seeded with `files`, through the real worktreeAdd. */
function cut(t: TestContext, w: World, files: Record<string, string>): { wt: string; rows: Record<string, unknown>[] } {
  t.mock.method(console, "error", () => {});
  const repo = join(w.root, "repos", "game");
  mkdirSync(join(w.root, "repos"));
  originWithClone(repo, { scope: t, seed: files });
  const rows: Record<string, unknown>[] = [];
  const wt = join(w.root, "worktrees", "a");
  worktreeAdd(repo, wt, "run-a", "origin/main", { log: (step, extra) => rows.push({ step, ...extra }) });
  return { wt, rows };
}

test("W1-T17911: a pnpm repo's worktree links the dependencies its own lockfile pins", (t) => {
  const w = world(t);
  const { wt, rows } = cut(t, w, { ...pnpmFiles(), ".npmrc": "node-linker=hoisted\n", "pnpm-workspace.yaml": "packages: ['.']\n" });
  assert.equal(readlinkSync(join(wt, "node_modules")), join(w.root, "deps", "word-isles", hashInstallInputs(wt), "node_modules"));
  assert.equal(installed(wt), VITEST);
  assert.equal(rows.find((row) => row.step === "worktree.node_modules")?.outcome, "linked");
  const [call] = w.calls();
  assert.deepEqual(call?.argv.slice(0, 3), [SPEC, "install", "--frozen-lockfile"]);
  assert.deepEqual(call?.files, [".npmrc", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"], "only what pnpm reads is staged");
  assert.ok(call?.argv.includes("--package-import-method=copy"), "a worker's edit cannot reach the shared store");
  assert.ok(!call?.argv.includes("--ignore-scripts"), "a worker tree runs install scripts, as npm ci does for an npm repo");
  assert.ok(!call?.env.includes("GH_TOKEN"), "no credential reaches the install");
});

test("W1-T18049: a pnpm repo that names its Node version in engines installs", (t) => {
  const w = world(t);
  const engines = { packageManager: SPEC, engines: { node: "24.x" } };
  const { wt, rows } = cut(t, w, { ...pnpmFiles(), "package.json": manifest("word-isles", engines) });
  assert.equal(rows.find((row) => row.step === "deps.install_failed"), undefined);
  assert.equal(installed(wt), VITEST);
  const proof = checkout(w, "proof", { ...pnpmFiles("5.1.3"), "package.json": manifest("word-isles", engines) });
  registerReviewerCheckout(proof);
  assert.equal(ensureDeps(proof, undefined, join(proof, "node_modules/vitest/vitest.mjs"), { proofTree: true }), true);
  assert.deepEqual(w.rows().map((row) => [row.ok, row.reason]), [[true, null]]);
});

for (const [name, files, stage, reason] of [
  ["two lockfiles", { ...pnpmFiles(), "package-lock.json": "{}" }, "two_lockfiles", /has both package-lock\.json and pnpm-lock\.yaml/],
  ["no lockfile", { "package.json": manifest("word-isles") }, "no_lockfile", /has no package-lock\.json or pnpm-lock\.yaml/],
  ["no declared pnpm version", { "package.json": manifest("word-isles", {}), "pnpm-lock.yaml": pnpmLock(VITEST) }, "pnpm_version_undeclared", /names no exact pnpm version/],
] as const) {
  test(`W1-T17911: a worktree with ${name} records why nothing was installed`, (t) => {
    const w = world(t);
    const { rows } = cut(t, w, files);
    const failed = rows.find((row) => row.step === "deps.install_failed");
    assert.equal(failed?.stage, stage);
    assert.match(String(failed?.reason), reason);
    assert.deepEqual(w.calls(), []);
  });
}

test("W1-T17911: a pnpm version must be exact, never a range, a tag or a URL", (t) => {
  const w = world(t);
  const dir = checkout(w, "specs", pnpmFiles());
  for (const spec of [SPEC, `${SPEC}+sha512.0a1b`]) {
    writeFileSync(join(dir, "package.json"), manifest("x", { packageManager: spec }));
    assert.deepEqual([resolveInstallTool(dir)].map((tool) => (tool.kind === "pnpm" ? tool.spec : tool.kind)), [spec]);
  }
  for (const spec of ["pnpm@^10", "pnpm@latest", "pnpm@https://example.com/pnpm.tgz", "yarn@4.0.0", 10]) {
    writeFileSync(join(dir, "package.json"), manifest("x", { packageManager: spec }));
    assert.equal(resolveInstallTool(dir).kind, "refused", String(spec));
  }
  writeFileSync(join(dir, "package.json"), "{");
  const unreadable = resolveInstallTool(dir);
  assert.match(unreadable.kind === "refused" ? unreadable.reason : "", /unreadable/);
});

test("W1-T17911: a review proof installs a pnpm checkout and runs none of the pull request's code", async (t) => {
  const w = world(t);
  const sync = checkout(w, "sync", pnpmFiles());
  const later = checkout(w, "async", pnpmFiles("5.1.3"));
  for (const dir of [sync, later]) registerReviewerCheckout(dir);
  const runner = (dir: string) => join(dir, "node_modules/vitest/vitest.mjs");
  assert.equal(ensureDeps(sync, undefined, runner(sync), { proofTree: true }), true);
  assert.equal(await ensureDepsAsync(later, runner(later), { proofTree: true }), true);
  assert.deepEqual([installed(sync), installed(later)], [VITEST, "5.1.3"]);
  for (const call of w.calls()) {
    for (const flag of ["--frozen-lockfile", "--ignore-scripts", "--ignore-pnpmfile", "--modules-dir=node_modules", "--config.use-node-version=null"]) assert.ok(call.argv.includes(flag), flag);
    assert.ok(!call.env.includes("GH_TOKEN"));
    assert.equal(call.envFile, "0", "the checkout's .corepack.env cannot choose where pnpm comes from");
  }
  assert.deepEqual(w.rows().map((row) => [row.install, row.ok, row.reason]), [["pnpm", true, null], ["pnpm", true, null]]);
});

test("W1-T17911: a proof install that cannot run records a plain reason", async (t) => {
  const w = world(t);
  writeFileSync(`${w.log}.fail`, "");
  const both = { ...pnpmFiles(), "package-lock.json": "{}" };
  const cases = [["stale", pnpmFiles()], ["both", both], ["both-async", both], ["neither", { "package.json": manifest("x") }]] as const;
  for (const [name, files] of cases) {
    const dir = checkout(w, name, files);
    registerReviewerCheckout(dir);
    if (name === "both-async") await ensureDepsAsync(dir, undefined, { proofTree: true });
    else ensureDeps(dir, undefined, undefined, { proofTree: true });
  }
  const reasons = w.rows().map((row) => String(row.reason));
  assert.equal(reasons[0], "ERR_PNPM_OUTDATED_LOCKFILE  pnpm-lock.yaml is not up to date");
  assert.match(reasons[1]!, /has both/);
  assert.match(reasons[2]!, /has both/);
  assert.match(reasons[3]!, /has no package-lock\.json or pnpm-lock\.yaml/);
  assert.ok(w.rows().every((row) => row.ok === false));
});

test("W1-T17911: a host without corepack says which pnpm is missing", (t) => {
  const w = world(t, { corepack: false });
  const dir = checkout(w, "bare", pnpmFiles());
  registerReviewerCheckout(dir);
  ensureDeps(dir, undefined, undefined, { proofTree: true });
  assert.match(String(w.rows()[0]?.reason), /pnpm@10\.34\.4 is not available on this host: corepack is not on PATH/);
  const npm = { kind: "npm", lockfile: "package-lock.json", inputs: [] } as const;
  const missing = Object.assign(new Error("spawn npm ENOENT"), { code: "ENOENT" });
  assert.equal(installToolError(npm, missing), missing);
  const pnpm = { kind: "pnpm", lockfile: "pnpm-lock.yaml", inputs: [], spec: SPEC } as const;
  const killed = Object.assign(new Error("killed"), { signal: "SIGKILL", stderr: "ERR_PNPM_X" });
  assert.equal(installToolError(pnpm, killed), killed, "a timed-out install keeps its signal");
});

for (const mode of ["sync", "async"] as const) {
  test(`W1-T17911: a stale shared pnpm install is refreshed beside the live tree (${mode})`, async (t) => {
    const w = world(t);
    const shared = checkout(w, "shared", pnpmFiles());
    mkdirSync(join(shared, "node_modules"));
    const proof = checkout(w, "proof", pnpmFiles());
    symlinkSync(join(shared, "node_modules"), join(proof, "node_modules"));
    registerReviewerCheckout(proof);
    assert.equal(mode === "sync" ? refreshProofToolchain(proof) : await refreshProofToolchainAsync(proof), true);
    assert.equal(installed(proof), VITEST);
    assert.equal(readFileSync(installHashMarkerPath(shared), "utf8"), hashInstallInputs(shared));
    assert.notEqual(w.calls()[0]?.cwd, shared, "never installed in place");
  });

  test(`W1-T17911: a refused toolchain refresh says why (${mode})`, async (t) => {
    const w = world(t);
    const errors: string[] = [];
    t.mock.method(console, "error", (message: string) => errors.push(message));
    const dir = checkout(w, "refused", { "package.json": manifest("x") });
    registerReviewerCheckout(dir);
    assert.equal(mode === "sync" ? refreshProofToolchain(dir) : await refreshProofToolchainAsync(dir), false);
    assert.match(errors.join("\n"), /toolchain refresh refused: .* has no package-lock\.json or pnpm-lock\.yaml/);
  });
}

test("W1-T17911: a configured seed store, which reads npm lockfiles only, is not asked to prime a pnpm checkout", async (t) => {
  const w = world(t);
  process.env.RMD_DEPENDENCY_SEED_ROOT = join(w.root, "seeds");
  const wt = checkout(w, "wt", pnpmFiles());
  const source = checkout(w, "tree", pnpmFiles());
  mkdirSync(join(source, "node_modules"));
  const outcome = await provisionWorktreeNodeModules(w.root, wt, {
    resolveSource: () => join(source, "node_modules"),
    execPrime: (async () => { throw new Error("the seed store was asked"); }) as never,
  });
  assert.equal(outcome, "linked");
  assert.ok(lstatSync(join(wt, "node_modules")).isSymbolicLink());
});

test("W1-T17911: the pinned Vitest is read from pnpm-lock.yaml", (t) => {
  const w = world(t);
  const dir = checkout(w, "pin", pnpmFiles());
  mkdirSync(join(dir, "node_modules/vitest"), { recursive: true });
  writeFileSync(join(dir, "node_modules/vitest/vitest.mjs"), "");
  writeFileSync(join(dir, "node_modules/vitest/package.json"), JSON.stringify({ version: VITEST }));
  assert.equal(lockedVersion(dir, "vitest"), VITEST);
  assert.equal(lockedVersion(dir, "react"), undefined);
  assert.equal(vitestCacheCapability(dir).supported, true);
  writeFileSync(join(dir, "pnpm-lock.yaml"), pnpmLock("5.1.1"));
  const moved = vitestCacheCapability(dir);
  assert.match(moved.supported ? "" : moved.reason, /does not match the checkout lockfile pin/);
  rmSync(join(dir, "pnpm-lock.yaml"));
  assert.throws(() => lockedVersion(dir, "vitest"), /has no package-lock\.json or pnpm-lock\.yaml/);
});

test("W1-T17911: an npm checkout hashes and installs exactly as before", (t) => {
  const w = world(t);
  const files = { "package.json": manifest("npm-repo", {}), "package-lock.json": "{\"lockfileVersion\":3}" };
  const dir = checkout(w, "npm", files);
  const before = execFileSync("/bin/sh", ["-c", "{ cat package.json; printf '\\0'; cat package-lock.json; } | sha256sum"], { cwd: dir, encoding: "utf8" });
  assert.equal(hashInstallInputs(dir), before.split(" ")[0]);
  const tool = resolveInstallTool(dir);
  assert.ok(tool.kind === "npm");
  const env = { HOME: w.home };
  assert.deepEqual(installCommand(tool, env, { npmArgs: ["ci"], proof: true }), { command: "npm", args: ["ci"], env });
  const pnpm = checkout(w, "pnpm", pnpmFiles());
  const first = hashInstallInputs(pnpm);
  writeFileSync(join(pnpm, "pnpm-lock.yaml"), pnpmLock("5.1.9"));
  assert.notEqual(hashInstallInputs(pnpm), first, "a changed pnpm lockfile gets its own tree");
});
