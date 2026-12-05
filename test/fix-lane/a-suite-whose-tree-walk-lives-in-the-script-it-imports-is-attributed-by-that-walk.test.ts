import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CENSUS_MEMBERSHIP_SUITES, censusCandidateWalks, censusWalksOf } from "#src/lib/ci-parity.js";
import { decideFixOutcomeAction, readRedAttribution } from "#src/lib/fix-outcome.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const importedCensuses = [
  "test/fixture-copy-census.test.ts",
  "test/rules/a-generic-or-async-fixture-builder-is-counted-by-the-fixture-copy-census.test.ts",
];
const sourceOf = (file: string) => readFileSync(join(REPO_ROOT, file), "utf8");

test("a census whose walk is in its imported script is reported as walking test/", () => {
  assert.ok(censusCandidateWalks(sourceOf("scripts/fixture-copy-census.mjs")).includes("test/"));
  for (const file of importedCensuses) {
    const text = sourceOf(file);
    assert.deepEqual(censusCandidateWalks(text), [], "the suite itself supplies no walk");
    assert.deepEqual(censusWalksOf(file, text), ["test/"], file);
  }
});

test("a new test file that reds the imported census reaches it", async () => {
  const changed = "test/fix-lane/new-fixture-builder.test.ts";
  for (const file of importedCensuses) {
    const attribution = await readRedAttribution({
      failingTestFiles: [file], headSha: "head", prNumber: 1,
      ledger: [{ step: "sweep.base_reproduction", head_sha: "head", files: [{ file, outcome: "passes" }] }],
      rerunReproduced: false, isHarnessPath: () => false,
      mainTip: () => "main", changedPaths: () => [changed],
      closure: async () => new Map([[file, new Set([file, "scripts/fixture-copy-census.mjs"])]]),
      namedInClosure: () => new Set<string>(),
      readTestText: (head, path) => {
        assert.equal(head, "head");
        assert.equal(path, file);
        return sourceOf(path);
      },
    });
    assert.equal(attribution.kind, "diff-reaches", file);
    assert.deepEqual(attribution.reached, [changed]);
    assert.ok(attribution.reason.includes(`census ${file} walks ${changed}`), attribution.reason);
    const action = decideFixOutcomeAction(
      { kind: "NEEDS_SCOPE", paths: ["scripts/fixture-copy-census.mjs"] },
      { admitTests: true, attribution },
    );
    assert.equal(action.kind, "scope-needed");
  }
});

test("suites that walk in their own text keep their walks", () => {
  // This proof also pins the two rows this change adds: without them the imported
  // fixture-copy walks disappear at the merge base, so the proof discriminates.
  for (const file of importedCensuses) {
    const suite = CENSUS_MEMBERSHIP_SUITES.find((candidate) => candidate.testFile === file);
    assert.ok(suite, `${file} is recorded as a census membership suite`);
    assert.deepEqual(suite.walks, ["test/"], file);
    assert.deepEqual(censusWalksOf(file, sourceOf(file)), ["test/"], file);
  }

  const previousWalks: Record<string, readonly string[]> = {
    "test/bound-kind-declared.test.ts": ["src/"],
    "test/ledger-literal-census.test.ts": ["src/"],
    "test/catch-erasure-ratchet.test.ts": ["src/"],
    "test/negative-reachability-ratchet.test.ts": ["src/", "test/"],
    "test/authority-ratchet.test.ts": ["src/"],
    "test/no-shallowing-of-the-canonical-checkout.test.ts": ["src/", "scripts/", "deploy/", ".github/workflows/"],
    "test/no-draft-pull-request-ever-sits-on-the-board.test.ts": ["src/", "scripts/", "deploy/", ".github/"],
    "test/enforcement-data-carveout.test.ts": ["src/", "scripts/"],
    "test/help-renders-a-summary-not-a-paragraph.test.ts": ["src/run-task.ts"],
    "test/policy.test.ts": ["src/lib/policy.ts", "plan/policy.yaml"],
    "test/source-text-assertion-census.test.ts": ["test/"],
    "test/config-reader-seams.test.ts": ["src/"],
  };
  for (const [file, walks] of Object.entries(previousWalks)) {
    assert.ok(CENSUS_MEMBERSHIP_SUITES.some((suite) => suite.testFile === file), file);
    assert.deepEqual(censusWalksOf(file, sourceOf(file)), walks, file);
    assert.deepEqual(censusWalksOf(file, undefined), walks, file);
  }
  let ownWalks = 0;
  for (const file of globSync("test/**/*.test.ts", { cwd: REPO_ROOT })) {
    const text = sourceOf(file);
    if (!/ls-files|readdirSync|globSync/.test(text)) continue;
    const walks = censusCandidateWalks(text);
    if (walks.length === 0) continue;
    ownWalks++;
    assert.deepEqual(censusWalksOf(file, text), previousWalks[file] ?? walks, file);
  }
  assert.ok(ownWalks > 20, `the preservation check saw ${ownWalks} suites with their own walks`);
  assert.deepEqual(censusWalksOf("test/ordinary.test.ts", "export {};"), []);
  assert.deepEqual(censusWalksOf("test/unreadable.test.ts", undefined), []);
});
