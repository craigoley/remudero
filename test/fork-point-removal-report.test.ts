import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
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

test("W1-T4215: a branch removing a symbol main added after the fork is reported", () => {
  assert.deepEqual(removedMainAdditions(
    "export const existing = 1;",
    "export const existing = 1; export async function wiring() {}",
    "export const existing = 2;",
    "src/wiring.ts",
  ), ["wiring"]);
  const report = reportRemovals("d24028a574", "54e7ea38c1");
  assert.equal(report.mergeBase, "c1829b60109ff8179dc7f45f966406f280405c41");
  assert.ok(report.findings.some(({ path, symbol }: { path: string; symbol: string }) =>
    path === "src/run-task.ts" && symbol === "projectRetroReadCost"));
  assert.deepEqual(report.unmeasured, []);
});

test("a failed source read is reported as unmeasured rather than a clean removal scan", () => {
  const failure = new Error("source read failed for src/run-task.ts");
  let failedReads = 0;
  const report = reportRemovals("d24028a574", "54e7ea38c1", REPO_ROOT, (args, options) => {
    if (args[0] === "show" && args[1].endsWith(":src/run-task.ts")) {
      failedReads++;
      throw failure;
    }
    return gitOrThrow(args, options);
  });
  assert.equal(failedReads, 1);
  assert.deepEqual(report.unmeasured, [{ path: "src/run-task.ts", reason: String(failure) }]);
  assert.ok(report.findings.every(({ path }) => path !== "src/run-task.ts"));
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
  const output = execFileSync(process.execPath, [script, "d24028a574", "54e7ea38c1"], { encoding: "utf8", cwd: REPO_ROOT });
  assert.ok(JSON.parse(output).findings.some(({ symbol }: { symbol: string }) => symbol === "projectRetroReadCost"));
  const failed = spawnSync(process.execPath, [script, "refs/heads/w1-t4215-nonexistent"], { encoding: "utf8", cwd: REPO_ROOT });
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /fork-point-removal-report:.*rev-parse/);
});
