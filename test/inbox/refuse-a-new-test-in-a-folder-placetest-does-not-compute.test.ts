import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "yaml";
import {
  inboxDraftExampleFragmentYaml, lintDraftedFragment, lintDraftedFragmentWithRepair, type DraftRepoFacts,
} from "#src/lib/inbox.js";
import { repairDraftedFragment } from "#src/lib/draft-repair.js";

const STAMP = "- P9 (tighten the guard) — RATIFIED 2026-01-01 -> NEW-1.";
const SLUG = "tighten-the-empty-input-guard-in-parsetasksfromyaml";
const WRONG = `test/infra/${SLUG}.test.ts`;
const EXPECTED = `test/inbox/${SLUG}.test.ts`;
const facts: DraftRepoFacts = {
  moduleExists: (path) => ["src/lib/inbox.ts", "src", "test"].includes(path),
  pathExistsAtBase: () => false,
  pathIsDirectory: (path) => path === "src" || path === "test",
  readGrepProofFile: () => undefined,
  baseTestTitles: () => [],
};
function fragment(path = WRONG): string {
  return inboxDraftExampleFragmentYaml()
    .replace("src/lib/plan.ts", `src/lib/inbox.ts\n    - ${path}`)
    .replace("  design: |", `  design: |\n    CREATES: ${path}`)
    .replace("every non-empty input parses as before.", `every non-empty input parses as before, pinned by ${path}.`)
    .replace("an empty input is rejected, not a TypeError", `an empty input is rejected in ${path}`);
}
const lint = (yaml: string, repoFacts = facts) => lintDraftedFragment(yaml, "P9", STAMP, undefined,
  repoFacts.moduleExists, repoFacts.readGrepProofFile, repoFacts.pathIsDirectory, repoFacts.pathExistsAtBase, repoFacts.baseTestTitles);

test("W1-T17590 criterion 1: a new test prescribed under test/infra/ for a src/lib/inbox.ts draft is refused draft-test-unplaced with test/inbox/ in its message", () => {
  const violations = lint(fragment());
  assert.deepEqual(violations.map((v) => v.check), ["draft-test-unplaced"]);
  assert.equal(violations[0].severity, "block");
  assert.ok(violations[0].message.includes(EXPECTED), violations[0].message);
});

test("W1-T17590 criterion 2: draft repair renames the misplaced new test to the computed folder path and the repaired draft lints clean", () => {
  const dirty = fragment();
  const fixed = repairDraftedFragment(dirty, lint(dirty), {
    pathExists: facts.moduleExists,
    expectedTestPath: () => EXPECTED,
  });
  assert.deepEqual(fixed.repaired, ["test-path:NEW-1"]);
  const integrated = lintDraftedFragmentWithRepair(dirty, "P9", STAMP, facts);
  assert.deepEqual(integrated.repaired, ["test-path:NEW-1"]);
  assert.equal(integrated.fragmentYaml, fixed.fragmentYaml);
  assert.deepEqual(integrated.violations, []);
  assert.deepEqual(lint(integrated.fragmentYaml), []);
  const [task] = parse(integrated.fragmentYaml);
  assert.deepEqual(task.files, ["src/lib/inbox.ts", EXPECTED]);
  assert.ok(task.design.includes(`CREATES: ${EXPECTED}`));
  assert.ok(task.acceptance[0].proof.includes(EXPECTED));
  assert.ok(!integrated.fragmentYaml.includes(WRONG));
});

test("computed paths and existing tests keep their placement", () => {
  assert.deepEqual(lint(fragment(EXPECTED)), []);
  for (const atBase of [false, true]) {
    const existing = {
      ...facts,
      moduleExists: (path: string) => facts.moduleExists(path) || (!atBase && path === WRONG),
      pathExistsAtBase: (path: string) => atBase && path === WRONG,
    };
    assert.deepEqual(lint(fragment(), existing), []);
  }
});

test("a named folder with no placement signal is left alone", () => {
  const yaml = fragment().replaceAll("Tighten the empty-input guard in parseTasksFromYaml", "zzz qqq")
    .replace("    - src/lib/inbox.ts\n", "");
  assert.ok(!lint(yaml).some((v) => v.check === "draft-test-unplaced"));
});

test("a different basename in the computed folder still needs the computed path", () => {
  assert.deepEqual(lint(fragment("test/inbox/another-name.test.ts")).filter((v) => v.check === "draft-test-unplaced").map((v) => v.check), ["draft-test-unplaced"]);
});
