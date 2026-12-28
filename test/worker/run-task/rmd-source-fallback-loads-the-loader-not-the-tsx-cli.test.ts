// @census-reads: bin/rmd — copied into a launcher fixture and checked for its exec and receipt lines.
// @source-text-subject: criteria 2, 4 and 5 require literal launcher lines.
// @not-a-rule-suite: exercises one launcher and checks its branch lines.
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const launcher = join(REPO_ROOT, "bin/rmd");
const entry = join(REPO_ROOT, "src/run-task.ts");
const loader = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href;
const inspectHelp = ["inspect", "--help"];
const cacheDir = makeTempDir("w1-t18459-cache");
after(() => rmSync(cacheDir, { recursive: true, force: true }));

function scratch(t: TestContext) {
  const root = realpathSync(makeTempDir("w1-t18459"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "target");
  mkdirSync(cwd);
  const env = { PATH: process.env.PATH, HOME: cwd, TMPDIR: cacheDir, NODE_V8_COVERAGE: "" };
  return { root, options: { cwd, env, encoding: "utf8" as const, timeout: 90_000 } };
}

function assertInspectUsage(result: SpawnSyncReturns<string>): void {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^usage:\n {2}rmd inspect --state-dir <absolute-dir>/);
}

test("W1-T18459 criterion 1: bin/rmd inspect --help prints usage although a poisoned tsx CLI sits at node_modules/.bin/tsx", (t) => {
  const { root, options } = scratch(t);
  const install = join(root, "install #1");
  const copiedLauncher = join(install, "bin/rmd");
  const tsxPackage = join(install, "node_modules/tsx");
  const poisonedCli = join(install, "node_modules/.bin/tsx");
  mkdirSync(join(install, "bin"), { recursive: true });
  mkdirSync(join(install, "node_modules/.bin"), { recursive: true });
  copyFileSync(launcher, copiedLauncher);
  copyFileSync(join(REPO_ROOT, "package.json"), join(install, "package.json"));
  symlinkSync(join(REPO_ROOT, "src"), join(install, "src"), "dir");
  symlinkSync(join(REPO_ROOT, "node_modules/tsx"), tsxPackage, "dir");
  writeFileSync(poisonedCli, '#!/bin/sh\n: > "$0.ran"\nexit 97\n', { mode: 0o755 });
  assertInspectUsage(spawnSync(copiedLauncher, inspectHelp, options));

  // Give the installed package a different export path for the same loader.
  rmSync(tsxPackage);
  mkdirSync(tsxPackage);
  writeFileSync(join(tsxPackage, "package.json"), JSON.stringify({ name: "tsx", exports: "./entry.mjs" }));
  const exportedLoader = join(tsxPackage, "entry.mjs");
  writeFileSync(exportedLoader, `import ${JSON.stringify(loader)};\n`);
  rmSync(join(install, "src"));
  mkdirSync(join(install, "src"));
  writeFileSync(join(install, "src/run-task.ts"), "console.log(JSON.stringify(process.execArgv));\n");
  const relocated = spawnSync(copiedLauncher, inspectHelp, options);
  assert.ifError(relocated.error);
  assert.equal(relocated.status, 0, relocated.stderr);
  assert.deepEqual(JSON.parse(relocated.stdout), ["--import", pathToFileURL(exportedLoader).href]);
  assert.equal(existsSync(`${poisonedCli}.ran`), false);
});

test("W1-T18459 criterion 2: the last exec line of bin/rmd names node --import and no node_modules/.bin/tsx", () => {
  const lastExec = readFileSync(launcher, "utf8").split("\n").filter((line) => /^\s*exec /.test(line)).at(-1) ?? "";
  assert.match(lastExec, /^exec node .*--import "\$RMD_TSX_LOADER" "\$RMD_SOURCE_DIR\/run-task\.ts" "\$@"$/);
  assert.doesNotMatch(lastExec, /node_modules\/\.bin\/tsx/);
});

test("W1-T18459 criterion 3: the loader form alone reaches inspect --help main() and exits 0", (t) => {
  const { options } = scratch(t);
  assertInspectUsage(spawnSync(process.execPath, ["--import", loader, entry, ...inspectHelp], options));
});

test("W1-T18459 criterion 4: bin/rmd keeps the bundle exec line and the bundle and tsx receipt lines verbatim", () => {
  const lines = readFileSync(launcher, "utf8").split("\n");
  for (const line of [
    '      printf \'bundle\\t%s\\n\' "$RMD_MAIN_REASON" 2>/dev/null >&3 || true',
    '    export RMD_MAIN_ENTRY="bundle:$RMD_MAIN_REASON"',
    '    exec node --enable-source-maps "$RMD_MAIN_BUNDLE" "$@"',
    '    printf \'tsx\\t%s\\n\' "${RMD_MAIN_REASON:-resolver-gave-no-answer}" 2>/dev/null >&3 || true',
    '    export RMD_MAIN_ENTRY="tsx:${RMD_MAIN_REASON:-resolver-gave-no-answer}"',
  ]) {
    assert.ok(lines.includes(line), `expected launcher line ${line}`);
  }
});

test("W1-T18459 criterion 5: bin/rmd exports RMD_MAIN_ENTRY only on the bundle branch and the daemon/review branch", () => {
  const source = readFileSync(launcher, "utf8");
  assert.deepEqual(source.match(/^[ \t]*export RMD_MAIN_ENTRY=.*$/gm), [
    '    export RMD_MAIN_ENTRY="bundle:$RMD_MAIN_REASON"',
    '    export RMD_MAIN_ENTRY="tsx:${RMD_MAIN_REASON:-resolver-gave-no-answer}"',
  ]);
  assert.match(source, /if \[ "\$RMD_MAIN_KIND" = "bundle" \] && \[ -f "\$RMD_MAIN_BUNDLE" \]; then\n(?:[^\n]*\n){3}    export RMD_MAIN_ENTRY="bundle:/);
  assert.ok(source.includes([
    '  if [ "$RMD_MAIN_VERB" = daemon ] || [ "$RMD_MAIN_VERB" = review ]; then',
    '    export RMD_MAIN_ENTRY="tsx:${RMD_MAIN_REASON:-resolver-gave-no-answer}"',
    "  fi",
  ].join("\n")));
});

test("W1-T18459 criterion 6: bin/rmd inspect --help from a bare directory prints usage and exits 0", (t) => {
  const { options } = scratch(t);
  assert.equal(existsSync(join(options.cwd, "node_modules")), false);
  assertInspectUsage(spawnSync(launcher, inspectHelp, options));
});
