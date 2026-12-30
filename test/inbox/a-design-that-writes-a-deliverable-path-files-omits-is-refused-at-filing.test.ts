import assert from "node:assert/strict";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { checkoutRepoFacts, inboxDraftExampleFragmentYaml, lintDraftedFragment } from "#src/lib/inbox.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const facts = checkoutRepoFacts(REPO_ROOT);
const absent = "docs/audits/w1-t20021-undelivered.md";
const fragment = (design: string, files: string[] = ["src/lib/plan.ts"]): string => {
  const [task] = parse(inboxDraftExampleFragmentYaml());
  return stringify([{ ...task, design: `${task.design}\n${design}`, files }]);
};
const written = (yaml: string) => lintDraftedFragment(yaml, "P9").filter((v) => v.check === "written-path-undeclared");

test("W1-T20021 criterion 1: a design that writes an absent path with no files entry is refused by the draft lint", () => {
  assert.equal(facts.moduleExists(absent), false);
  assert.equal(facts.pathExistsAtBase!(absent), false);
  for (const verb of ["writes", "creates", "adds", "authors", "Writes"]) {
    const violations = written(fragment(`The task ${verb} \`${absent}\`.`));
    assert.equal(violations.length, 1, verb);
    assert.equal(violations[0].severity, "block");
    assert.ok(violations[0].message.includes(absent), violations[0].message);
  }
  assert.equal(written(fragment("It authors W1-T20021-deliverable.md.")).length, 1, "a known extension needs no slash");
});

test("W1-T20021 criterion 2: the written-path refusal names the path and asks for files:", () => {
  const other = "docs/audits/w1-t20021-second.md";
  const violations = written(fragment(`It writes '${absent}'; then adds \"${other}\".\nIt authors ${absent}.`));
  assert.equal(violations.length, 1);
  assert.ok(violations[0].message.includes(absent), violations[0].message);
  assert.ok(violations[0].message.includes(other), violations[0].message);
  assert.match(violations[0].message, /add each to files:/);
});

test("W1-T20021 criterion 3: a CREATES line naming an uncovered path is still refused as created-path-undeclared", () => {
  const violations = lintDraftedFragment(fragment(`It writes ${absent}.\nCREATES: ${absent}`), "P9");
  const created = violations.filter((v) => v.check === "created-path-undeclared");
  assert.equal(created.length, 1);
  assert.equal(created[0].severity, "block");
  assert.ok(created[0].message.includes(absent), created[0].message);
  assert.deepEqual(violations.filter((v) => v.check === "written-path-undeclared"), [], "CREATES owns this refusal");
});

test("W1-T20021 criterion 4: a design writing a path the checkout already holds is not refused", () => {
  const path = "src/lib/inbox.ts";
  assert.equal(facts.moduleExists(path), true);
  assert.deepEqual(written(fragment(`It writes ${path}.`)), []);
  const baseOnly = lintDraftedFragment(fragment(`It writes ${path}.`), "P9", undefined, undefined,
    () => false, facts.readGrepProofFile, facts.pathIsDirectory, facts.pathExistsAtBase);
  assert.equal(facts.pathExistsAtBase!(path), true);
  assert.deepEqual(baseOnly.filter((v) => v.check === "written-path-undeclared"), [], "origin/main holds a path missing locally");
});

test("W1-T20021 criterion 5: a written path that files: covers is not refused", () => {
  for (const entry of [absent, "docs/audits", "docs/audits/", "docs/audits/*.md", "docs/**"]) {
    assert.deepEqual(written(fragment(`It writes ${absent}.`, ["src/lib/plan.ts", entry])), [], entry);
  }
  assert.equal(written(fragment(`It writes ${absent}.`, ["src/lib/plan.ts", "docs/audit/"])).length, 1, "a sibling does not cover it");
});

test("written-path lint ignores mentions and non-path tokens and keeps write verbs on their line", () => {
  const design = `See ${absent}.\nIt writes a summary about ${absent}.\nIt adds safeguards.\nIt overwrites ${absent}.\nIt writes https://example.com/audit.md.\nIt creates <path>.\nIt authors\n${absent}`;
  assert.deepEqual(written(fragment(design)), []);
});
