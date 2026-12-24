// @census-reads: bin/rmd — copied into executable fixture trees.
//
// W1-T15576: bin/rmd starts src/run-task.ts under node with the tsx loader (`node --import <loader>`), not through the
// tsx CLI binary, which opens a unix socket the worker sandbox refuses (docs/forensics/rmd-launcher-worker-sandbox-eperm.md).
// Every case runs a COPY of the real bin/rmd in a fixture tree whose src/run-task.ts is a TypeScript stub that records
// what it was started with: only a working tsx loader can load it, and only the final launch reaches it. The tree's
// node_modules/tsx links the repository's real tsx; its node_modules/.bin either holds a recording stub that fails or
// does not exist, so a launch through the tsx CLI can never pass as one through node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Observed { by: string; argv: string[]; cwd: string; entry: string | null; execArgv: string[]; pid: number }
interface Fixture { pkg: string; home: string; elsewhere: string; out: string; tsxCliMarker: string }
interface Launch { status: number | null; stderr: string; fd3: string; pid: number; observed: Observed | null }

/** The stub entry: a type annotation only the tsx loader can strip, then what this process was started with. */
const RUN_TASK_STUB = [
  `import { writeFileSync } from "node:fs";`,
  `const observed: { by: string; argv: string[]; cwd: string; entry: string | null; execArgv: string[]; pid: number } = {`,
  `  by: "run-task", argv: process.argv, cwd: process.cwd(), entry: process.env.RMD_MAIN_ENTRY ?? null, execArgv: process.execArgv, pid: process.pid };`,
  `writeFileSync(process.env.FIXTURE_OUT as string, JSON.stringify(observed));`,
].join("\n");
const BUNDLE_STUB = [
  `import { writeFileSync } from "node:fs";`,
  `writeFileSync(process.env.FIXTURE_OUT, JSON.stringify({ by: "bundle", argv: process.argv, cwd: process.cwd(),`,
  `  entry: process.env.RMD_MAIN_ENTRY ?? null, execArgv: process.execArgv, pid: process.pid }));`,
].join("\n");
/** The entry resolver: answers what FIXTURE_CHOICE says, a bundle at this tree's main.mjs by default. */
const RESOLVER_STUB = [
  `const root = process.argv[process.argv.indexOf("--root") + 1];`,
  `const [kind, reason, file] = (process.env.FIXTURE_CHOICE ?? "bundle\\tfixture-hit\\tmain.mjs").split("\\t");`,
  `process.stdout.write([kind, reason, file === undefined ? "" : root + "/" + file].join("\\t"));`,
].join("\n");

function fixture(t: TestContext, o: { tsxCli: "recording-stub" | "absent"; tsxPackage?: boolean }): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15576-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, "pkg"), home = join(root, "home"), elsewhere = join(root, "elsewhere");
  for (const dir of [join(pkg, "bin"), join(pkg, "src"), join(pkg, "scripts"), join(pkg, "node_modules"), home, elsewhere]) mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO_ROOT, "bin", "rmd"), join(pkg, "bin", "rmd"));
  chmodSync(join(pkg, "bin", "rmd"), 0o755);
  writeFileSync(join(pkg, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(pkg, "src", "run-task.ts"), RUN_TASK_STUB);
  writeFileSync(join(pkg, "main.mjs"), BUNDLE_STUB);
  writeFileSync(join(pkg, "scripts", "build-child-entries.mjs"), RESOLVER_STUB);
  if (o.tsxPackage !== false) symlinkSync(join(REPO_ROOT, "node_modules", "tsx"), join(pkg, "node_modules", "tsx"));
  const tsxCliMarker = join(root, "tsx-cli-ran");
  if (o.tsxCli === "recording-stub") {
    mkdirSync(join(pkg, "node_modules", ".bin"));
    writeFileSync(join(pkg, "node_modules", ".bin", "tsx"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > ${JSON.stringify(tsxCliMarker)}\nexit 97\n`, { mode: 0o755 });
  }
  return { pkg, home, elsewhere, out: join(root, "observed.json"), tsxCliMarker };
}

/** Run the copied bin/rmd from `cwd` (the fixture's `elsewhere` by default) with a clean environment. */
function launch(f: Fixture, args: string[], o: { cwd?: string; env?: Record<string, string> } = {}): Launch {
  rmSync(f.out, { force: true });
  const r = spawnSync(join(f.pkg, "bin", "rmd"), args, {
    cwd: o.cwd ?? f.elsewhere, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"],
    env: { PATH: process.env.PATH ?? "", HOME: f.home, TMPDIR: tmpdir(), NODE_V8_COVERAGE: "", FIXTURE_OUT: f.out, ...o.env },
  });
  return {
    status: r.status, stderr: String(r.stderr ?? ""), fd3: String(r.output[3] ?? ""), pid: r.pid ?? -1,
    observed: existsSync(f.out) ? JSON.parse(readFileSync(f.out, "utf8")) as Observed : null,
  };
}

/** The loader the launch must name: tsx resolved from the tree's own package.json, as HARNESS_LOADER resolves it. */
const loaderOf = (f: Fixture): string => pathToFileURL(createRequire(join(f.pkg, "package.json")).resolve("tsx")).href;
const runTaskOf = (f: Fixture): string => join(f.pkg, "src", "run-task.ts");

test("W1-T15576 criterion 1: rmd starts run-task through node --import", (t) => {
  const f = fixture(t, { tsxCli: "recording-stub" });
  const r = launch(f, ["status", "--flag"]);
  assert.equal(r.status, 0, `the launch must reach run-task, not the tsx CLI stub (exit 97): ${r.stderr}`);
  assert.equal(existsSync(f.tsxCliMarker), false, "the tsx CLI binary in node_modules/.bin is never executed");
  assert.equal(r.observed?.by, "run-task", "the TypeScript entry ran, so the tsx loader was in force");
  assert.deepEqual(r.observed?.execArgv, ["--import", loaderOf(f)], "node carries exactly the tsx loader, resolved from node_modules/tsx");
  assert.ok(!r.observed?.execArgv.some((arg) => arg.includes("preflight.cjs")), "no tsx CLI preflight: the CLI never spawned this node");
  assert.equal(r.observed?.pid, r.pid, "the spawned pid IS run-task: bin/rmd execs node, with no tsx CLI process interposed");
});

test("W1-T15576 criterion 2: rmd runs run-task without the tsx CLI binary", (t) => {
  const f = fixture(t, { tsxCli: "absent" });
  assert.equal(existsSync(join(f.pkg, "node_modules", ".bin")), false, "positive control: the tree has no tsx CLI binary at all");
  const r = launch(f, ["status"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.observed?.by, "run-task");
  assert.equal(r.observed?.argv[1], runTaskOf(f));
  assert.deepEqual(r.observed?.argv.slice(2), ["status"]);
});

test("W1-T15576: a tree whose node_modules holds no tsx refuses with the reason instead of starting", (t) => {
  const f = fixture(t, { tsxCli: "absent", tsxPackage: false });
  const r = launch(f, ["status"]);
  assert.equal(r.status, 1);
  assert.equal(r.observed, null, "nothing started");
  assert.match(r.stderr, /Cannot find module 'tsx'/, "node's own resolution failure is passed on");
  assert.ok(r.stderr.includes(`rmd: cannot resolve the tsx loader from ${f.pkg}/node_modules/tsx`), r.stderr);
});

test("W1-T15576 criterion 3: rmd launch keeps run-task as argv1 with order, cwd and RMD_MAIN_ENTRY", (t) => {
  const f = fixture(t, { tsxCli: "absent" });
  const args = ["status", "two words", "", "--flag=x", "-n", "*", "$HOME", "--", "last"];
  const plain = launch(f, args, { env: { RMD_MAIN_ENTRY: "inherited:kept" } });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.observed?.argv[1], runTaskOf(f), "src/run-task.ts is argv[1], which its main-module guard compares");
  assert.deepEqual(plain.observed?.argv.slice(2), args, "every argument passes on, in order, unexpanded");
  assert.equal(plain.observed?.cwd, f.elsewhere, "the working directory is the caller's, not the package's");
  assert.equal(plain.observed?.entry, "inherited:kept", "a verb that names no entry leaves an inherited RMD_MAIN_ENTRY alone");

  const review = launch(f, ["review", "7", "a b"], { env: { FIXTURE_CHOICE: "tsx\tfixture-miss" } });
  assert.equal(review.status, 0, review.stderr);
  assert.equal(review.observed?.by, "run-task");
  assert.equal(review.observed?.argv[1], runTaskOf(f));
  assert.deepEqual(review.observed?.argv.slice(2), ["review", "7", "a b"]);
  assert.equal(review.observed?.entry, "tsx:fixture-miss", "the entry bin/rmd named for the review reaches run-task");
  assert.equal(review.observed?.cwd, f.elsewhere);
});

test("W1-T15576 criterion 4: rmd daemon and review bundle branches keep their behaviour above the final launch", (t) => {
  const f = fixture(t, { tsxCli: "absent" });
  const daemon = launch(f, ["daemon", "--once"]);
  assert.equal(daemon.status, 0, daemon.stderr);
  assert.equal(daemon.observed?.by, "bundle", "a current bundle still starts the daemon under plain node");
  assert.deepEqual(daemon.observed?.execArgv, ["--enable-source-maps"], "the bundle runs with no tsx loader");
  assert.deepEqual(daemon.observed?.argv.slice(1), [join(f.pkg, "main.mjs"), "daemon", "--once"]);
  assert.equal(daemon.observed?.entry, "bundle:fixture-hit");

  const review = launch(f, ["review", "7"]);
  assert.equal(review.status, 0, review.stderr);
  assert.equal(review.fd3, "bundle\tfixture-hit\n", "the review still reports its entry on descriptor 3");
  assert.equal(review.observed?.by, "bundle");
  assert.equal(review.observed?.entry, "bundle:fixture-hit");

  const approve = launch(f, ["approve", "W1-T1"], { env: { RMD_SELF_SYNC_DONE: "1" } });
  assert.equal(approve.observed?.by, "bundle", "a watchdog verb past self-sync still takes the bundle");

  const missing = launch(f, ["daemon"], { env: { FIXTURE_CHOICE: "bundle\tfixture-hit\tgone.mjs" } });
  assert.equal(missing.status, 0, missing.stderr);
  assert.equal(missing.observed?.by, "run-task", "a named bundle that is not on disk falls through to the final launch");
  assert.equal(missing.observed?.entry, "tsx:bundle-missing");

  const fallback = launch(f, ["review", "8"], { env: { FIXTURE_CHOICE: "tsx\tfixture-miss" } });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.equal(fallback.fd3, "tsx\tfixture-miss\n", "a review without a bundle still reports tsx and its reason");
  assert.equal(fallback.observed?.by, "run-task", "and reaches run-task through the final launch");
  assert.deepEqual(fallback.observed?.execArgv, ["--import", loaderOf(f)]);
});
