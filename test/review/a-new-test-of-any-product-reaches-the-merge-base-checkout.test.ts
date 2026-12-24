/**
 * W1-T18472. A review re-runs each new test at the merge base, where it must not pass. The builder copied the diff's
 * new tests there from `test/` alone, so a product with its tests in `tests/` or `__tests__/` never had them at the
 * base: each base run searched the product's whole suite for a title that was not there, and proved nothing.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { reviewCommand, type ReviewCommandDeps, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { buildBaseProofDir, buildBaseProofDirAsync, type BaseProofDir } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import { execWhitelistedProof, judgeCriterion } from "#src/lib/review.js";
import { targetProfiles } from "#src/lib/target-profiles.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NEEDS_THE_CHANGE = "the widget says two";
const PASSES_ANYWAY = "the widget exists";
const CRITERIA = [{ proof: `unit test: ${NEEDS_THE_CHANGE}` }, { proof: `unit test: ${PASSES_ANYWAY}` }];

/** Stands in for the product's pinned Vitest: it notes the files it was given and answers in Vitest's TAP shape. */
const FAKE_VITEST = [
  'import { appendFileSync, readFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  'const title = args[args.indexOf("-t") + 1];',
  'const files = args.slice(args.indexOf("-t") + 2);',
  'appendFileSync("vitest-calls", JSON.stringify(files) + "\\n");',
  'const two = readFileSync("lib/widget.ts", "utf8").includes("2");',
  "console.log(`TAP version 13\\n1..${files.length}`);",
  "let failed = false;",
  "files.forEach((file, i) => {",
  '  const has = readFileSync(file, "utf8").includes(title);',
  `  const ok = !has || two || title !== ${JSON.stringify(NEEDS_THE_CHANGE)};`,
  "  failed ||= !ok;",
  '  console.log(`${ok ? "ok" : "not ok"} ${i + 1} - ${file} # time=1ms {\\n    1..1`);',
  '  console.log(`    ${ok ? "ok" : "not ok"} 1 - ${title}${has ? " # time=1ms" : " # SKIP"}\\n}`);',
  "});",
  "process.exit(failed ? 1 : 0);",
].join("\n");

function write(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

/** A product whose head changes the widget and adds the given test files over an `origin/main` base. */
function product(root: string, added: Record<string, string>): GitRepo {
  const repo = gitRepo({ kind: "new-test-at-the-base" });
  write(repo, "lib/widget.ts", "export const widget = 1;\n");
  write(repo, "node_modules/vitest/vitest.mjs", FAKE_VITEST);
  for (const n of [1, 2]) write(repo, `${root}old-${n}.test.ts`, `test("an older behaviour ${n}", () => {});\n`);
  repo.git("add", "-Af");
  repo.git("commit", "--quiet", "-m", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(repo, "lib/widget.ts", "export const widget = 2;\n");
  for (const [path, text] of Object.entries(added)) write(repo, path, text);
  repo.git("add", "-Af");
  repo.git("commit", "--quiet", "-m", "head");
  return repo;
}

const bothTitles = `test("${NEEDS_THE_CHANGE}", () => {});\ntest("${PASSES_ANYWAY}", () => {});\n`;

function release(repo: GitRepo, built: BaseProofDir | undefined): void {
  if (built?.baseIsCheckout) repo.git("worktree", "remove", "--force", built.baseCheckoutDir!);
}

const vitestTargets = targetProfiles().filter((t) => t.suiteRoots.every((r) => r.runner === "vitest"));

test("W1-T18472: a new test in each registered product's own test folder runs alone at the merge base", async () => {
  assert.ok(new Set(vitestTargets.map((t) => t.suiteRoots[0]!.root)).size >= 2, "control: the products use more than one folder");
  for (const target of vitestTargets) {
    const file = `${target.suiteRoots[0]!.root}unit/new-widget.test.tsx`;
    const repo = product(target.suiteRoots[0]!.root, { [file]: bothTitles });
    let built: BaseProofDir | undefined;
    try {
      built = await buildBaseProofDirAsync(CRITERIA, repo.dir);
      assert.deepEqual([...built.addedTestFiles], [file], target.repo);
      assert.equal(built.namedTestsNotCopied, undefined);
      const judge = (proof: string) => judgeCriterion({ claim: "the widget is frobnicated", proof }, new Set(), undefined, {
        cwd: repo.dir, exec: execWhitelistedProof, target, baseCwd: built!.baseCheckoutDir,
        baseIsCheckout: true, addedTestFiles: built!.addedTestFiles,
      });
      const real = judge(CRITERIA[0]!.proof);
      assert.equal(real.proof_exec, "executed_pass", real.reason);
      assert.match(real.reason, /the proof discriminates/);
      const empty = judge(CRITERIA[1]!.proof);
      assert.equal(empty.proof_exec, "executed_stale", empty.reason);
      const baseCalls = readFileSync(join(built.baseCheckoutDir!, "vitest-calls"), "utf8").trim().split("\n");
      assert.deepEqual(baseCalls, [JSON.stringify([file]), JSON.stringify([file])], "the base runs load one file, not the suite");
    } finally {
      release(repo, built);
    }
  }
});

test("W1-T18472: the awaited builder and the blocking one copy the same new tests", async () => {
  const added = { "test/a.test.ts": "a", "tests/b.test.ts": "b", "tests/helpers/c.ts": "c", "__tests__/d.spec.tsx": "d" };
  const repo = product("tests/", added);
  const built: BaseProofDir[] = [];
  try {
    built.push(buildBaseProofDir(CRITERIA, repo.dir), await buildBaseProofDirAsync(CRITERIA, repo.dir));
    for (const b of built) {
      assert.deepEqual([...b.addedTestFiles].sort(), Object.keys(added).sort());
      for (const path of Object.keys(added)) assert.ok(existsSync(join(b.baseCheckoutDir!, path)), path);
    }
  } finally {
    for (const b of built) release(repo, b);
  }
});

test("W1-T18472: a named new test that does not reach the merge base is reported with its file and the reason", async () => {
  const repo = product("tests/", {
    "spec/elsewhere.test.ts": bothTitles, "spec/unnamed.test.ts": 'test("nobody names this", () => {});\n', "tests/refused.test.ts": bothTitles,
    "tests/gone.test.ts": bothTitles,
  });
  rmSync(join(repo.dir, "tests/gone.test.ts"));
  let built: BaseProofDir | undefined;
  try {
    built = await buildBaseProofDirAsync([CRITERIA[0]!, { proof: "grep: widget in lib/widget.ts" }, {}], repo.dir, {
      copyFile: () => { throw new Error("disk full\nmore"); },
    });
    assert.deepEqual([...built.addedTestFiles], []);
    const missed = built.namedTestsNotCopied!;
    assert.deepEqual(missed.map((m) => [m.file, m.title]).sort(), [
      ["spec/elsewhere.test.ts", NEEDS_THE_CHANGE], ["tests/gone.test.ts", NEEDS_THE_CHANGE], ["tests/refused.test.ts", NEEDS_THE_CHANGE],
    ]);
    const why = (file: string): string => missed.find((m) => m.file === file)!.why;
    assert.match(why("spec/elsewhere.test.ts"), /none of the registered test folders \(test\/, tests\/, __tests__\/, src\/audio\/__tests__\/, .*src\/zen\/__tests__\/\)/);
    assert.equal(why("tests/refused.test.ts"), "the copy failed: disk full");
    assert.match(why("tests/gone.test.ts"), /could not be read: ENOENT/);
  } finally {
    release(repo, built);
  }
});

test("W1-T18472: the review writes one ledger row that names each new test missing at the merge base", async () => {
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const url = "https://github.com/craigoley/remudero/pull/9997";
  const body = "## Acceptance\n- the review command is defined | grep: export async function reviewCommand( in src/cli/commands/review.ts\n";
  const view = { number: 9997, html_url: url, updated_at: "t", body, state: "open", merged: false, head: { ref: "a-branch", sha: head } };
  const root = mkdtempSync(join(tmpdir(), "rmd-t18472-review-"));
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" }, { when: "/commits/", stdout: '{"statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify(view) },
    { when: "pr diff", stdout: "diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n" },
    { when: "api ", stdout: "{}" },
  ]);
  const tests = [{ file: "spec/elsewhere.test.ts", title: NEEDS_THE_CHANGE, why: "it is elsewhere" }];
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    liveWorkerRunIds: new Set<string>(), readHeadShaRest: () => head, reviewWorkerLockId: (id: string) => id,
    realDeps: () => ({ reviewWorktree: { fetch: () => {} } }), acceptedReviewAttemptId: () => undefined, reviewerClockBoundMs: () => 60_000,
  } as unknown as ReviewCommandHost;
  const [oldPath, oldLog, oldError] = [process.env.PATH, console.log, console.error];
  const errors: string[] = [];
  try {
    process.env.PATH = `${shim.dir}:${oldPath}`;
    console.log = () => {};
    console.error = (...parts: unknown[]) => { errors.push(parts.map(String).join(" ")); };
    await reviewCommand(host, "9997", ["--repo", "craigoley/remudero", "--execution-mode", "deterministic"], {
      fetchView: (args) => args.join(" ").endsWith("/pulls/9997") ? view : { headRefOid: head, headRefName: "a-branch", body, url, number: 9997 },
      fetchHead: () => {},
      loadConfig: () => ({ root, installRoot: REPO_ROOT, claudeBin: "/bin/true", enabledProviders: ["claude"] }) as Config,
      postReviewPending: async () => ({ posted: true }),
      materialize: () => ({ worktreePath: REPO_ROOT }),
      withMaterialized: async (_path, _repo, run) => run(),
      buildBaseProof: () => ({ baseCheckoutDir: undefined, baseUnreadablePaths: new Set<string>(), baseIsCheckout: false,
        addedTestFiles: new Set<string>(), namedTestsNotCopied: tests }),
      runReview: async () => ({ state: "success", headSha: head, reviewerOutcome: "success", criteria: [] }) as never,
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: head, originMainSha: head, advance: "none" }),
    } satisfies ReviewCommandDeps);
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "review.base_tests_not_copied");
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.tests, tests);
    assert.equal(rows[0]!.head_sha, head);
    assert.match(errors.join("\n"), /"the widget says two" in spec\/elsewhere\.test\.ts was not copied to the merge-base checkout: it is elsewhere/);
  } finally {
    process.env.PATH = oldPath;
    console.log = oldLog;
    console.error = oldError;
    rmSync(root, { recursive: true, force: true });
    rmSync(shim.dir, { recursive: true, force: true });
  }
});
