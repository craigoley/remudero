import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const require = createRequire(import.meta.url);
const { gitOrThrow } = require("#scripts/lib/git.mjs") as {
  gitOrThrow(args: string[], options: { cwd: string }): string;
};
const { exportedSymbols, removedMainAdditions, reportRemovals } = require("#scripts/fork-point-removal-report.mjs") as {
  exportedSymbols(source: string, path?: string): Set<string>;
  removedMainAdditions(base: string, main: string, branch: string, path: string): string[];
  reportRemovals(mainRef?: string, branchRef?: string, root?: string, runGit?: typeof gitOrThrow): {
    mergeBase: string;
    findings: { path: string; symbol: string }[];
    unmeasured: { path: string; reason: string }[];
  };
};

// One history, which every test only reads: a base commit, a `main` commit that adds exports,
// and a `topic` commit without them.
const repo = gitRepo({ kind: "fork-point" });
let fork: { base: string; main: string; branch: string };

after(() => repo.cleanup());
before(() => {
  mkdirSync(join(repo.dir, "src"));
  const commit = (message: string, files: Record<string, string>) => {
    for (const [path, source] of Object.entries(files)) writeFileSync(join(repo.dir, path), source);
    repo.git("add", "-A");
    repo.git("commit", "--quiet", "-m", message);
    return repo.git("rev-parse", "HEAD");
  };
  const base = commit("base", {
    "src/other.ts": "export const kept = 1;\n",
    "src/wiring.ts": "export const existing = 1;\n",
  });
  repo.git("branch", "topic");
  const main = commit("main adds exports", {
    "src/other.ts": "export const kept = 1;\nexport const extra = 2;\n",
    "src/wiring.ts": "export const existing = 1;\nexport async function wiring() {}\n",
  });
  repo.git("checkout", "--quiet", "topic");
  const branch = commit("topic work", { "src/wiring.ts": "export const existing = 2;\n" });
  fork = { base, main, branch };
});

const FINDINGS = [
  { path: "src/other.ts", symbol: "extra" },
  { path: "src/wiring.ts", symbol: "wiring" },
];

test("W1-T20523 criterion 1: finding-named command test asserts exit status and findings; " +
  "W1-T4215: a branch removing a symbol main added after the fork is reported", () => {
  assert.deepEqual(removedMainAdditions(
    "export const existing = 1;",
    "export const existing = 1; export async function wiring() {}",
    "export const existing = 2;",
    "src/wiring.ts",
  ), ["wiring"]);
  const command = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/fork-point-removal-report.mjs"), fork.main, fork.branch], {
    encoding: "utf8",
    cwd: repo.dir,
  });
  assert.equal(command.status, 0, "W1-T4215 finding-named command exits successfully");
  const report = JSON.parse(command.stdout);
  assert.equal(report.mergeBase, fork.base);
  assert.deepEqual(report.findings, FINDINGS);
  assert.deepEqual(report.unmeasured, []);
});

test("a failed source read is reported as unmeasured rather than a clean removal scan", () => {
  const failure = new Error("source read failed for src/wiring.ts");
  let failedReads = 0;
  const report = reportRemovals(fork.main, fork.branch, repo.dir, (args, options) => {
    if (args[0] === "show" && args[1].endsWith(":src/wiring.ts")) {
      failedReads++;
      throw failure;
    }
    return gitOrThrow(args, options);
  });
  assert.equal(failedReads, 1);
  assert.equal(report.mergeBase, fork.base);
  assert.deepEqual(report.unmeasured, [{ path: "src/wiring.ts", reason: String(failure) }]);
  assert.deepEqual(report.findings, [{ path: "src/other.ts", symbol: "extra" }]);
});

test("retained exports and exports already present at the fork are preserved", () => {
  assert.deepEqual(removedMainAdditions(
    "export const old = 1;", "export const old = 2; export const added = 3;",
    "export const added = 4;", "src/example.ts",
  ), []);
  assert.deepEqual(removedMainAdditions("", "export const added = 1;", "", "src/deleted.ts"), ["added"]);
});

test("export syntax is parsed without treating comments, strings or local names as exports", () => {
  assert.deepEqual([...exportedSymbols(`
    // export const fake = 1;
    const text = "export const fake = 1";
    export const { a, b: renamed, ...rest } = value, [first, , last = 2] = values;
    export function fn() {} export class C {} export interface I {} export type T = string;
    export { fn as alias }; export { other as forwarded } from "other";
    export * as namespace from "other"; export default 3;
  `)].sort(), ["C", "I", "T", "a", "alias", "default", "first", "fn", "forwarded", "last", "namespace", "renamed", "rest"].sort());
  assert.deepEqual([...exportedSymbols("export const view = <div/>;", "view.jsx")], ["view"]);
  assert.throws(() => exportedSymbols("export const = ;"));
});

test("the command reports findings with a successful exit and names invalid refs as errors", () => {
  const script = join(REPO_ROOT, "scripts/fork-point-removal-report.mjs");
  // execFileSync throws on any non-zero exit, so returning at all is the exit-0 assertion.
  // The command runs from a subdirectory: the paths it reports stay repository-relative.
  const output = execFileSync(process.execPath, [script, fork.main, fork.branch], {
    encoding: "utf8",
    cwd: join(repo.dir, "src"),
  });
  const report = JSON.parse(output);
  assert.equal(report.mergeBase, fork.base);
  assert.deepEqual(report.findings, FINDINGS);
  assert.deepEqual(report.unmeasured, []);
  const failed = spawnSync(process.execPath, [script, "refs/heads/w1-t4215-nonexistent"], { encoding: "utf8", cwd: repo.dir });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /fork-point-removal-report:.*rev-parse/);
});
