// @census-reads: bin/rmd scripts/build-child-entries.mjs deploy/install-host-units.sh — the fixture tree holds the real launcher, build script and tick function.
// W1-T17861: the daemon bundles its checkout only when it boots from it, and the watchdog's tick moves the checkout's
// code between boots, so every host verb compiled the CLI. The tick now builds its own copy once per commit.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "build-child-entries.mjs");
const VERBS = ["progress-watchdog", "deploy-run", "host-alert", "live-edits"] as const;
interface BuildModule {
  OUT_DIR: string;
  HOST_OUT_DIR: string;
  CHILD_ENTRIES: ReadonlyArray<{ name: string; source: string }>;
  WORKER_ENTRIES: readonly string[];
  mainEntry(root: string, verb: string): Promise<{ kind: string; reason: string; bundle?: string }>;
  buildHostEntries(root: string, opts?: { build?: (opts: { outDir: string }) => Promise<unknown> }): Promise<{ built: boolean; reason: string }>;
  buildChildEntries(opts: { root: string }): Promise<unknown>;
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

/** The tick's own function, cut from the launcher's text, for the checkout at `root`. */
const TICK = ((): string => {
  const text = readFileSync(join(REPO_ROOT, "deploy", "install-host-units.sh"), "utf8");
  const from = text.indexOf("build_host_entries() {");
  assert.notEqual(from, -1, "the launcher holds build_host_entries");
  return `set -uo pipefail\ndaemon_code_resolve() { :; }\nDAEMON_CODE="$1"; STATE_DIR="$1"\n${text.slice(from, text.indexOf("\n}\n", from) + 3)}build_host_entries\n`;
})();
const tick = (root: string): string => {
  const run = spawnSync("bash", ["-c", TICK, "tick", root], { encoding: "utf8", env: env() });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
};
const start = (root: string, verb: string): { bundled: boolean; version: number } => {
  const run = spawnSync("bash", [join(root, "bin", "rmd"), verb], { cwd: root, encoding: "utf8", env: env() });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}") as { bundled: boolean; version: number };
};
const dist = (root: string): string[] => readdirSync(join(root, "dist")).sort();
const HOST_FILES = ["host-entries", "host-entries.head", "host-entries.lock"];

test("W1-T17861 criterion 1: after the checkout moves, one build serves every watchdog verb of the new commit", () => {
  const tree = checkout();
  try {
    assert.match(tick(tree.root), /host entries built: source-changed/);
    for (const verb of VERBS) assert.deepEqual(start(tree.root, verb), { bundled: true, version: 1 }, `${verb} compiles nothing`);
    assert.equal(tick(tree.root), "", "the same commit is not built, or even hashed, again");
    tree.commit(2);
    assert.deepEqual(start(tree.root, "deploy-run"), { bundled: false, version: 2 }, "control: a moved checkout never runs the old build");
    assert.match(tick(tree.root), /host entries built/);
    for (const verb of VERBS) assert.deepEqual(start(tree.root, verb), { bundled: true, version: 2 });
    assert.deepEqual(dist(tree.root), HOST_FILES, "the old build is gone, and the daemon's own bundle folder was never made");
  } finally {
    tree.cleanup();
  }
});

test("W1-T17861 criterion 2: two ticks at the same moment build once", async () => {
  const tree = checkout();
  try {
    const both = await Promise.all([1, 2].map(() => new Promise<string>((done, fail) => {
      const child = spawn("bash", ["-c", TICK, "tick", tree.root], { env: env(), stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => { out += String(chunk); });
      child.on("error", fail).on("close", () => done(out));
    })));
    assert.equal(both.join("").match(/host entries built/g)?.length, 1, both.join(""));
    assert.deepEqual(start(tree.root, "progress-watchdog"), { bundled: true, version: 1 });
  } finally {
    tree.cleanup();
  }
});

test("W1-T17861 criterion 3: a build killed halfway leaves nothing a verb runs, and the next tick replaces it", async () => {
  const tree = checkout();
  try {
    const started = join(tree.root, "started");
    // A real process that writes a whole bundle into its stage, but no manifest, and is then killed by SIGKILL.
    const halfway = `const m = await import(${JSON.stringify(SCRIPT)}); const fs = await import("node:fs");
      await m.buildHostEntries(${JSON.stringify(tree.root)}, { build: async (o) => { await m.buildChildEntries(o);
        fs.rmSync(o.outDir + "/manifest.json"); fs.writeFileSync(${JSON.stringify(started)}, ""); await new Promise((r) => setTimeout(r, 60000)); } });`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", halfway], { env: env(), stdio: "ignore" });
    const closed = new Promise((done) => child.on("close", done));
    while (!existsSync(started) && child.exitCode === null) await new Promise((done) => setTimeout(done, 20));
    child.kill("SIGKILL");
    await closed;
    assert.match(dist(tree.root).join(" "), /^host-entries-stage-\d+$/, "control: the killed build left its stage behind");
    assert.deepEqual(start(tree.root, "progress-watchdog"), { bundled: false, version: 1 });
    assert.match(tick(tree.root), /host entries built/);
    assert.deepEqual(dist(tree.root), HOST_FILES, "the stage is cleaned up");
    assert.deepEqual(start(tree.root, "progress-watchdog"), { bundled: true, version: 1 });
  } finally {
    tree.cleanup();
  }
});

test("W1-T17861 criterion 4: a current daemon bundle is used as it is, and a failed build changes nothing", async () => {
  const tree = checkout();
  try {
    await assert.rejects(build.buildHostEntries(tree.root, { build: () => Promise.reject(new Error("no esbuild")) }), /no esbuild/);
    assert.deepEqual(dist(tree.root), [], "a failed build leaves nothing");
    assert.equal((await build.mainEntry(tree.root, "deploy-run")).kind, "tsx");

    await build.buildChildEntries({ root: tree.root });
    assert.deepEqual(await build.buildHostEntries(tree.root, { build: () => Promise.reject(new Error("must not build")) }), { built: false, reason: "current" });
    const choice = await build.mainEntry(tree.root, "deploy-run");
    assert.equal(choice.bundle, join(tree.root, build.OUT_DIR, "run-task.mjs"));
    writeFileSync(join(tree.root, build.OUT_DIR, "main-entry.off"), "");
    tree.commit(2);
    assert.deepEqual(await build.buildHostEntries(tree.root), { built: false, reason: "switched-off" });
    assert.equal((await build.mainEntry(tree.root, "review")).kind, "tsx", "a review never takes the host's copy");

    // A checkout whose script has no such flag would build into the daemon's own folder, so the tick never asks it.
    writeFileSync(join(tree.root, "scripts", "build-child-entries.mjs"), "throw new Error('asked');\n");
    assert.equal(tick(tree.root), "");
  } finally {
    tree.cleanup();
  }
});
