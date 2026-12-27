// @census-reads: bin/rmd — the real launcher is run for its `inspect --help` and `review --help` output.
//
// @not-a-rule-suite: runs the real bin/rmd for two verbs; it walks no population of this repository.
//
// W1-T18493: a source launch of rmd loads tsx through `node --import`, not the tsx CLI whose IPC socket directory the
// worker sandbox refuses. Where the temp directory is not usable (a TMPDIR that is a regular file), the CLI exits 1 on
// its socket directory, and the loader launch must still reach the verb's own usage line from main().
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const RMD = join(REPO_ROOT, "bin", "rmd");
const TSX_CLI = join(REPO_ROOT, "node_modules", ".bin", "tsx");
const INSPECT_USAGE = /^usage:\n {2}rmd inspect --state-dir <absolute-dir>/;

interface Scratch { root: string; home: string; notADirectory: string }

function scratch(t: TestContext): Scratch {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18493-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const notADirectory = join(root, "not-a-directory");
  writeFileSync(notADirectory, "");
  return { root, home: join(root, "home"), notADirectory };
}

function env(s: Scratch, tmp: string): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "", HOME: s.home, TMPDIR: tmp, NODE_V8_COVERAGE: "", RMD_SELF_SYNC_DONE: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
  };
}

test("W1-T18493 criterion 1: inspect --help reaches usage when TMPDIR is a regular file", (t) => {
  const s = scratch(t);
  const cli = spawnSync(TSX_CLI, [join(REPO_ROOT, "src", "run-task.ts"), "inspect", "--help"], {
    cwd: s.root, encoding: "utf8", env: env(s, s.notADirectory),
  });
  assert.equal(cli.status, 1, `positive control: the tsx CLI exits 1 on its socket directory: ${cli.stderr}`);
  assert.match(cli.stderr, /ENOTDIR/, cli.stderr);

  const r = spawnSync(RMD, ["inspect", "--help"], { cwd: s.root, encoding: "utf8", env: env(s, s.notADirectory) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^usage:/, r.stdout);
});

test("W1-T18493 criterion 2: inspect --help prints the usage line through the source entry guard", (t) => {
  const s = scratch(t);
  const r = spawnSync(RMD, ["inspect", "--help"], { cwd: REPO_ROOT, encoding: "utf8", env: env(s, tmpdir()) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, INSPECT_USAGE, r.stdout);
  assert.equal(r.stderr, "", "a healthy source launch writes nothing to stderr");
});

test("W1-T18493 criterion 3: review help writes its launch receipt on descriptor 3 first", (t) => {
  const s = scratch(t);
  const r = spawnSync(RMD, ["review", "--help"], {
    cwd: REPO_ROOT, encoding: "utf8", env: env(s, tmpdir()), stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  assert.equal(r.status, 0, r.stderr);
  const receipt = String(r.output?.[3] ?? "");
  assert.match(receipt, /^(bundle|tsx)\t[^\t\n]+\n$/, `the receipt is one tab-separated line: ${JSON.stringify(receipt)}`);
  assert.match(r.stdout, /^usage:\n {2}rmd review <pr-number>/, r.stdout);
});

test("W1-T18493 criterion 4: inspect --help from an unrelated cwd still loads tsx from the checkout", (t) => {
  const s = scratch(t);
  // The cwd carries no node_modules/tsx at any level, so only the checkout's own copy can supply the loader.
  const r = spawnSync(RMD, ["inspect", "--help"], { cwd: s.root, encoding: "utf8", env: env(s, tmpdir()) });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, INSPECT_USAGE, r.stdout);
});
