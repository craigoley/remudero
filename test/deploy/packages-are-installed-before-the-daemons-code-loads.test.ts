import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { hashInstallInputs, installHashMarkerPath } from "#src/lib/install-hash.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OLD_MARKER = "0".repeat(64);
const COPIED = ["bin/rmd", "scripts/install-checkout-refresh.mjs", "scripts/lib/argv.mjs",
  "src/lib/staged-install.ts", "src/lib/install-hash.ts", "src/lib/clock.ts", "src/lib/errors.ts"];
/** Writes a node_modules that holds the real tsx and a scanner package whose only export is `subpath`. */
const FILL = `
const fs = require("node:fs"), path = require("node:path");
module.exports = (dir, subpath) => {
  const modules = path.join(dir, "node_modules"), real = ${JSON.stringify(join(REPO_ROOT, "node_modules"))};
  fs.mkdirSync(path.join(modules, "scanner"), { recursive: true });
  fs.symlinkSync(path.join(real, "tsx"), path.join(modules, "tsx"));
  fs.symlinkSync(path.join(real, ".bin"), path.join(modules, ".bin"));
  fs.writeFileSync(path.join(modules, "scanner", "package.json"), JSON.stringify({ name: "scanner", type: "module", exports: { [subpath]: "./index.js" } }));
  fs.writeFileSync(path.join(modules, "scanner", "index.js"), "export const name = " + JSON.stringify(subpath) + ";");
};`;

/** A checkout with new code (it imports scanner/ast) over old packages (they export scanner/old alone). */
function checkout(t: TestContext, code = 'import { name } from "scanner/ast"; console.log("started " + process.argv[2] + " on " + name);\n') {
  const root = mkdtempSync(join(tmpdir(), "rmd-install-first-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "tree"), stub = join(root, "stub"), calls = join(root, "npm-calls"), broken = join(root, "npm-broken");
  for (const file of COPIED) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    copyFileSync(join(REPO_ROOT, file), join(tree, file));
  }
  mkdirSync(stub);
  writeFileSync(join(tree, "src", "run-task.ts"), code);
  writeFileSync(join(tree, "package.json"), '{"name":"tree","type":"module","dependencies":{"scanner":"2.0.0"}}\n');
  writeFileSync(join(tree, "package-lock.json"), '{"name":"tree","lockfileVersion":3}\n');
  writeFileSync(join(root, "fill.cjs"), FILL);
  const npm = join(stub, "npm");
  writeFileSync(npm, `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(calls)}, process.cwd() + "\\n");
if (fs.existsSync(${JSON.stringify(broken)})) { console.error("ETIMEDOUT registry"); process.exit(1); }
require(${JSON.stringify(join(root, "fill.cjs"))})(process.cwd(), "./ast");
`);
  chmodSync(npm, 0o755);
  const fill = (subpath: string) => {
    const done = spawnSync(process.execPath, ["-e", `require(${JSON.stringify(join(root, "fill.cjs"))})(${JSON.stringify(tree)}, ${JSON.stringify(subpath)})`], { encoding: "utf8" });
    assert.equal(done.status, 0, done.stderr);
  };
  fill("./old");
  writeFileSync(installHashMarkerPath(tree), OLD_MARKER);
  const start = (verb: string) => spawnSync(join(tree, "bin", "rmd"), [verb], { cwd: root, encoding: "utf8",
    env: { ...process.env, PATH: `${stub}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`, HOME: root } });
  const npmCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  return { root, tree, broken, start, npmCalls };
}

test("W1-T18440 criterion 1: a daemon start installs changed packages before its code loads", (t) => {
  const c = checkout(t);
  const run = c.start("daemon");
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "started daemon on ./ast\n", "the install writes nothing to the daemon's own stdout");
  assert.match(run.stderr, /rmd daemon: the packages in .* do not match its lock file; installing them before the code loads/);
  assert.equal(readFileSync(installHashMarkerPath(c.tree), "utf8"), hashInstallInputs(c.tree));
  // The daemon's checkout is its own mount in the container, so a tree staged beside it could not be renamed in.
  assert.equal(c.npmCalls().length, 1);
  assert.ok(c.npmCalls()[0]!.endsWith(join("tree", "dist", ".rmd-staged-install", "stage")), c.npmCalls()[0]);
  assert.deepEqual(readdirSync(join(c.tree, "dist")), [], "the staging folder is removed");
});

test("W1-T18440 criterion 1: a serve start does the same", (t) => {
  assert.equal(checkout(t).start("serve").stdout, "started serve on ./ast\n");
});

test("W1-T18440 criterion 2: a matching install starts with no install step", (t) => {
  const c = checkout(t, 'console.log("started");\n');
  writeFileSync(installHashMarkerPath(c.tree), hashInstallInputs(c.tree));
  const run = c.start("daemon");
  assert.deepEqual([run.stdout, run.stderr, c.npmCalls()], ["started\n", "", []]);
});

test("W1-T18440 criterion 3: a failed install is named and the start goes on", (t) => {
  const c = checkout(t, 'import { name } from "scanner/old"; console.log("started on " + name);\n');
  writeFileSync(c.broken, "");
  const run = c.start("daemon");
  assert.equal(run.stdout, "started on ./old\n", run.stderr);
  assert.match(run.stderr, /ETIMEDOUT registry/);
  assert.match(run.stderr, /rmd daemon: the package install in .* failed \(reason above\); starting with the packages it has/);
  assert.equal(readFileSync(installHashMarkerPath(c.tree), "utf8"), OLD_MARKER, "the next start tries again");
});

test("W1-T18440 criterion 3: a staged tree that lacks a package is not swapped in because the old tree above it has one", (t) => {
  const c = checkout(t, 'import { name } from "scanner/old"; console.log("started on " + name);\n');
  writeFileSync(join(c.root, "fill.cjs"), 'module.exports = (dir) => require("node:fs").mkdirSync(dir + "/node_modules");\n');
  const run = c.start("daemon");
  assert.equal(run.stdout, "started on ./old\n", run.stderr);
  assert.match(run.stderr, /staged tree does not resolve scanner/);
});

test("W1-T18440 criterion 4: invariant:other-verbs-unchanged — no other verb installs, and a symlink is left alone", (t) => {
  const c = checkout(t, 'console.log("started");\n');
  for (const verb of ["status", "review", "progress-watchdog"]) assert.equal(c.start(verb).stdout, "started\n");
  renameSync(join(c.tree, "node_modules"), join(c.root, "shared"));
  symlinkSync(join(c.root, "shared"), join(c.tree, "node_modules"));
  assert.equal(c.start("daemon").stdout, "started\n");
  // A tree nothing ever marked (a first install, a CI checkout) is left to ensureInstallFresh.
  const fresh = checkout(t, 'console.log("started");\n');
  rmSync(installHashMarkerPath(fresh.tree));
  assert.equal(fresh.start("daemon").stdout, "started\n");
  assert.deepEqual([c.npmCalls(), fresh.npmCalls()], [[], []]);
});
