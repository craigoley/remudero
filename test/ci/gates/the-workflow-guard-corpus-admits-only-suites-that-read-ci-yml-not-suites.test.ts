// @source-text-subject: test/ — suite source is the workflow corpus selector's input.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error — executable mjs has no declaration file
import { ciReadingSuites, classifyGuard, enumerateSkipGuards, main, mutateGuardLine, redCorpus, suiteVerdictFrom } from "#scripts/workflow-guard-mutation-ratchet.mjs";

const WORKFLOW = ".github/workflows/ci.yml";
const LINKED = "test/a-skip-guard-reached-through-a-class-variable-is-enumerated.test.ts";
const OWN = "test/a-ci-skip-guard-can-fire-unconditionally.test.ts";

function fixture(t: TestContext, files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t15237-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // Reuse the read-only index for git grep's --untracked scan; no git init, staging or commits.
  const gitDir = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "--absolute-git-dir"], { encoding: "utf8" }).trim();
  writeFileSync(join(root, ".git"), `gitdir: ${gitDir}\n`);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries(files)) put(path, text);
  return { root, put };
}

const mentionOnly = {
  "test/path.test.ts": `validatePath("${WORKFLOW}");`,
  "test/api.test.ts": 'fetch("https://api.github.com/repos/o/r/actions/workflows/ci.yml/runs");',
  "test/comment.test.ts": `// readFileSync("${WORKFLOW}")\n`,
  "test/string.test.ts": `const source = 'readFileSync("${WORKFLOW}")';`,
  "test/fixture.test.ts": `writeFileSync("${WORKFLOW}", "fixture");`,
  "test/other-read.test.ts": `const workflow = "${WORKFLOW}"; readFileSync("README.md");`,
  "test/unread-parameter.test.ts": `function inspect(path) { return readFileSync("README.md"); } inspect("${WORKFLOW}");`,
  "test/url-read.test.ts": 'readFileSync("https://api.github.com/repos/o/r/actions/workflows/ci.yml/runs");',
};

test("ciReadingSuites leaves out a suite that names the workflow file only as a path argument or an API URL", (t) => {
  const f = fixture(t, {
    ...mentionOnly,
    "test/control.test.ts": `readFileSync("${WORKFLOW}");`,
  });
  assert.deepEqual(ciReadingSuites(f.root), ["test/control.test.ts"]);
});

test("ciReadingSuites selects exactly the suites that read the workflow file in a mixed fixture", (t) => {
  const readers = {
    "test/direct.test.ts": `readFileSync("${WORKFLOW}");`,
    "test/helper.test.ts": `import { REPO_ROOT } from "#test/helpers/repo-root.js";
      const workflow = (path: string) => parseYaml(readFileSync(join(REPO_ROOT, path), "utf8"));
      workflow("${WORKFLOW}");`,
    "test/function.test.ts": `function workflow(path: string) { return readFileSync(path, "utf8"); } workflow("${WORKFLOW}");`,
    "test/constant.test.ts": `const path = "${WORKFLOW}"; readFile(path, "utf8");`,
    "test/url.test.ts": `readFileSync(new URL("../${WORKFLOW}", import.meta.url));`,
    "test/split.test.ts": `readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "ci.yml")); // workflows/ci.yml`,
    "test/loop.test.ts": `const paths = [{ path: "${WORKFLOW}" }]; const workflow = p => readFileSync(p);
      for (const { path } of paths) workflow(path);`,
    "test/map.test.ts": `const paths = ["${WORKFLOW}"]; paths.map(path => readFileSync(path));`,
    "test/async.test.ts": `await readFile("${WORKFLOW}", "utf8");`,
    "test/spread.test.ts": `const workflows = ["${WORKFLOW}"]; for (const path of [...workflows, "README.md"]) readFileSync(path);`,
    "test/copy.test.ts": `copyFileSync("${WORKFLOW}", "/tmp/ci.yml");`,
  };
  const f = fixture(t, {
    ...mentionOnly, ...readers,
    [OWN]: readers["test/direct.test.ts"], [LINKED]: readers["test/direct.test.ts"],
    "test/not-a-suite.ts": readers["test/direct.test.ts"],
    "test/temp-only.test.ts": `const path = "${WORKFLOW}"; const root = mkdtempSync("/tmp/fixture-"); readFileSync(join(root, path));`,
    "test/shadow.test.ts": `const path = "${WORKFLOW}"; function inspect(path) { readFileSync(path); } inspect("README.md");`,
  });
  assert.deepEqual(ciReadingSuites(f.root), Object.keys(readers).sort());
  f.put("test/unstaged.test.ts", `readFileSync("${WORKFLOW}");`);
  assert.ok(ciReadingSuites(f.root).includes("test/unstaged.test.ts"));
});

const original = 'jobs:\n  build:\n    steps:\n      - run: |\n          if [ "$A" = "skip" ]; then\n            exit 0\n          fi\n          if [ "$B" = "skip" ]; then\n            exit 0\n          fi\n';
const executable = (body: string) => `import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
test("guard", () => { ${body} });\n`;

test("the mention-only suites are dropped from the red corpus and every covered guard verdict is unchanged", (t) => {
  const f = fixture(t, {
    [WORKFLOW]: original,
    "test/a-reader.test.ts": executable(`assert.ok(readFileSync("${WORKFLOW}", "utf8").includes('if [ "$A" = "skip" ]; then'));`),
    "test/b-reader.test.ts": executable(`const workflow = path => readFileSync(path, "utf8"); assert.ok(workflow("${WORKFLOW}").includes('if [ "$B" = "skip" ]; then'));`),
    "test/path.test.ts": executable(`assert.equal("${WORKFLOW}", "${WORKFLOW}");`),
    "test/api.test.ts": executable('assert.ok("/actions/workflows/ci.yml/runs".endsWith("runs"));'),
  });
  const all = ["test/a-reader.test.ts", "test/api.test.ts", "test/b-reader.test.ts", "test/path.test.ts"];
  const selected = ciReadingSuites(f.root);
  assert.deepEqual(selected, ["test/a-reader.test.ts", "test/b-reader.test.ts"]);
  const run = (suite: string) => {
    const result = spawnSync(process.execPath, ["--test", "--test-reporter=tap", suite], {
      cwd: f.root, encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
    });
    assert.ifError(result.error);
    const out = result.stdout + result.stderr;
    assert.match(out, /^# tests 1$/m, out);
    const failed = suiteVerdictFrom(out);
    assert.notEqual(failed, undefined, out);
    return { failed };
  };
  assert.deepEqual(redCorpus(all, run), []);
  const guards = enumerateSkipGuards(original);
  assert.equal(guards.length, 2);
  const apply = (guard: unknown, text: string, fn: () => unknown) => {
    f.put(WORKFLOW, mutateGuardLine(text, guard));
    try { return fn(); } finally { f.put(WORKFLOW, text); }
  };
  for (const guard of guards) {
    const before = classifyGuard(guard, original, all, run, apply);
    const after: { covered: boolean; by: string | undefined } = classifyGuard(guard, original, selected, run, apply);
    assert.equal(before.covered, true);
    assert.deepEqual(after, before);
  }
  f.put("test/path.test.ts", executable(`assert.fail("${WORKFLOW}");`));
  assert.deepEqual(redCorpus(all, run).map((row: { suite: string }) => row.suite), ["test/path.test.ts"]);
  assert.deepEqual(redCorpus(selected, run), []);
  const baseline = readFileSync(join(REPO_ROOT, "scripts/workflow-guard-mutation-baseline.json"), "utf8");
  assert.equal(main([], {
    root: f.root, createScratch: () => ({ root: f.root, cleanup() {} }),
    readBaseline: () => ({ guards: {} }), runSuite: run,
    writeBaseline: () => assert.fail("covered guards cannot rewrite the baseline"),
    log() {}, err: (message: string) => assert.fail(message),
  }), 0);
  assert.equal(readFileSync(join(REPO_ROOT, "scripts/workflow-guard-mutation-baseline.json"), "utf8"), baseline);
});

test("the real workflow corpus leaves out every suite that only names the path and keeps every suite that reads it", () => {
  const suites: string[] = ciReadingSuites(REPO_ROOT);
  for (const path of [
    "test/a-red-main-is-attributed-by-running-ci-on-its-cancelled-commits.test.ts",
    "test/a-flake-verdict-in-a-selector-shadow-record-is-read-not-thrown.test.ts",
    "test/a-main-commit-no-workflow-ran-on-is-re-run.test.ts",
    "test/docs-awareness-does-not-read-a-ledger-as-a-surface.test.ts",
  ]) assert.ok(!suites.includes(path), `${path} only names the workflow`);
  assert.ok(!suites.includes(OWN));
  assert.ok(!suites.includes(LINKED));
  // Audited readers at 6f7439c7: cover every direct-read and helper-read suite, including
  // directory readers and helpers invoked from a literal collection. New readers may join.
  for (const path of REAL_READERS) assert.ok(suites.includes(path), `lost workflow reader: ${path}`);
  assert.ok(suites.length >= REAL_READERS.length);
});

const REAL_READERS = [
  "test/ci-control-plane-precheck-refuses-before-push.test.ts",
  "test/ledger/a-worker-reports-the-tool-friction-it-hit.test.ts",
  "test/real-coverage-precheck.test.ts",
  "test/a-cancelled-matrix-and-a-failing-test-render-as-the-same-red-check.test.ts",
  "test/a-cancelled-shard-is-not-a-broken-diff.test.ts",
  "test/a-ci-friction-workflow-owner-is-discovered.test.ts",
  "test/a-ci-yml-mutant-never-touches-the-working-tree.test.ts",
  "test/a-coverage-skip-message-names-the-diff-class.test.ts",
  "test/a-diff-with-no-src-path-skips-coverage-but-not-its-tests.test.ts",
  "test/a-github-503-retries-posted-gate-checks.test.ts",
  "test/a-hung-shard-does-not-read-as-a-broken-diff.test.ts",
  "test/a-main-bisection-probe-is-judged-on-the-red-it-bisects.test.ts",
  "test/a-moving-base-attributes-another-lanes-lines.test.ts",
  "test/a-posted-gate-check-stays-rerunnable.test.ts",
  "test/a-shard-that-produced-no-summary-is-not-a-failure-set.test.ts",
  "test/a-shard-that-will-skip-installs-nothing.test.ts",
  "test/a-slow-tier-suite-is-never-re-measured.test.ts",
  "test/a-superseded-dependabot-red-is-re-run.test.ts",
  "test/a-test-a-pull-request-adds-is-run-again-and-again-before-merge.test.ts",
  "test/a-test-helper-change-runs-the-slow-tier.test.ts",
  "test/ci-filed-fold-debt-reaches-the-daemon.test.ts",
  "test/ci-shard-admission.test.ts",
  "test/ci-sharding.test.ts",
  "test/ci/a-cancelled-coverage-ledger-names-itself-in-the-coverage-gate.test.ts",
  "test/ci/a-cancelled-coverage-shard-names-the-step-it-ended-in.test.ts",
  "test/ci/a-cancelled-light-gate-is-posted-as-cancelled-not-failure.test.ts",
  "test/ci/a-plan-only-diff-whose-coverage-matrix-was-skipped-passes-as-not-applicable.test.ts",
  "test/ci/a-stalled-checkout-fetch-aborts-and-retries.test.ts",
  "test/ci/a-superseded-coverage-run-never-requires-vanished-artifacts.test.ts",
  "test/ci/coverage/a-coverage-shard-makes-its-line-report-from-packed-data.test.ts",
  "test/ci/gates/a-ci-gate-run-through-an-npm-script-gets-a-pre-push-verdict.test.ts",
  "test/ci/parity/a-hosted-plan-lint-credits-a-merged-dependency.test.ts",
  "test/ci/parity/a-source-pr-has-one-test-verdict.test.ts",
  "test/ci/parity/an-empty-plan-reading-assignment-reaches-its-runner.test.ts",
  "test/ci/suites/a-hung-coverage-test-fails-by-name.test.ts",
  "test/ci/suites/the-rule-checks-lane-is-sharded-by-measured-duration.test.ts",
  "test/ci/suites/the-slow-tier-shard-count-is-derived-from-recorded-durations.test.ts",
  "test/ci/the-author-preflight-is-advisory-and-its-static-step-runs-only-checks-ci-does-not.test.ts",
  "test/ci/the-coverage-shard-count-is-one-number-everywhere.test.ts",
  "test/cycle-ratchet.test.ts",
  "test/doctrine-and-root-markdown-are-docs.test.ts",
  "test/every-ci-census-is-asked-before-the-push.test.ts",
  "test/every-ci-script-ratchet-has-a-pre-push-verdict.test.ts",
  "test/every-coverage-shard-weighs-the-one-ledger-the-run-resolved.test.ts",
  "test/fast-lane-classifier.test.ts",
  "test/light-pass-requeue-admission.test.ts",
  "test/main-builds-the-test-impact-map-the-shadow-arm-reads.test.ts",
  "test/main-comment-load-gate-cannot-inherit-its-own-crossing.test.ts",
  "test/mkdtemp-callsite-ci-wiring.test.ts",
  "test/plan-reading-fast-lane-sharding.test.ts",
  "test/preflight-ci-parity.test.ts",
  "test/push-ci-on-main.test.ts",
  "test/rules/a-stalled-shard-checkout-times-out-and-retries.test.ts",
  "test/rules/every-workflow-job-runs-on-a-pinned-runner-image.test.ts",
  "test/rules/the-guard-mutation-has-its-own-job.test.ts",
  "test/rules/the-mutation-ratchet-timeout-fits-the-current-stryker-command.test.ts",
  "test/slow-tier-shard-contract.test.ts",
  "test/source-size-baseline-is-enforced.test.ts",
  "test/the-affected-suite-selector-runs-in-shadow.test.ts",
  "test/the-ci-gate-does-not-hold-a-runner.test.ts",
  "test/the-contract-census-lives-with-its-consumer.test.ts",
  "test/the-coverage-lane-critical-path-is-its-slowest-shard-plus-a-serial-merge.test.ts",
  "test/the-coverage-lane-retries-a-flake.test.ts",
  "test/the-local-coverage-shard-count-equals-cis.test.ts",
  "test/the-merge-group-confirms-the-combination-rather-than-repeating-the-pr-run.test.ts",
  "test/the-retired-dashboard-runs-nowhere.test.ts",
  "test/the-rule-checks-run-first.test.ts",
  "test/the-slow-tier-runs-on-main.test.ts",
  "test/the-test-shards-are-sized-by-wall-time.test.ts",
  "test/title-edit-commitlint-workflow.test.ts",
  "test/workflow-harness-import-parity.test.ts",
  "test/workflow-single-suite-run.test.ts",
];
