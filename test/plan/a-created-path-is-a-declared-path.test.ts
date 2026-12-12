import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { repairDraftedFragment, type DraftRepairFacts } from "#src/lib/draft-repair.js";
import { inboxDraftExampleFragmentYaml, lintDraftedFragment } from "#src/lib/inbox.js";
import { designCreatedPaths, filesCoverPath, lintTask } from "#src/lib/task-linter.js";
import type { Task } from "#src/lib/plan.js";

// A path the design says the task CREATES is a path it touches. Draft repair appends it to files:, and the plan lint
// refuses a changed record that leaves it out.

const STAMP = "- P9 (tighten the guard) — RATIFIED 2026-01-01 -> NEW-1.";
const BASE = inboxDraftExampleFragmentYaml();
const facts: DraftRepairFacts = {
  pathExists: (path) => path === "src/lib/plan.ts" || path === "DECISIONS.md",
  expectedTestPath: (title) => `test/plan/${title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}.test.ts`,
};
const withDesign = (yaml: string, lines: string): string => yaml.replace("  design: |\n", `  design: |\n${lines.split("\n").map((l) => `    ${l}\n`).join("")}`);
const task = (yaml: string): Record<string, unknown> => (parseYaml(yaml) as Record<string, unknown>[])[0];
const undeclared = [{ check: "created-path-undeclared" }];
const recordOf = (design: string, files: string[], extra: Partial<Task> = {}): Task =>
  ({ id: "W1-T1", title: "x", type: "implement", status: "queued", verify: "auto", files, design, acceptance: [], ...extra }) as unknown as Task;
const blocked = (t: Task) => lintTask(t, { requireDesignInvariantDeclaration: true }).violations.filter((v) => v.check === "created-path-undeclared");

test("W1-T16628 criterion 1: repairDraftedFragment appends a CREATES path that files does not cover", () => {
  const dirty = withDesign(BASE, "CREATES: docs/audits/x.md");
  assert.deepEqual(task(dirty).files, ["src/lib/plan.ts"], "fixture: files omits the created path");
  assert.ok(lintDraftedFragment(dirty, "P9", STAMP).some((v) => v.check === "created-path-undeclared"), "the draft lint reports it");
  const fixed = repairDraftedFragment(dirty, undeclared, facts);
  assert.deepEqual(fixed.repaired, ["created-path:NEW-1"]);
  assert.deepEqual(task(fixed.fragmentYaml).files, ["src/lib/plan.ts", "docs/audits/x.md"]);
  assert.ok(!lintDraftedFragment(fixed.fragmentYaml, "P9", STAMP).some((v) => v.check === "created-path-undeclared"));
  // A line with trailing prose, and a flow-style files list, are repaired the same way.
  const prose = repairDraftedFragment(withDesign(BASE, "CREATES: docs/audits/y.md (the audit this task writes)"), undeclared, facts);
  assert.deepEqual(task(prose.fragmentYaml).files, ["src/lib/plan.ts", "docs/audits/y.md"]);
  const flow = repairDraftedFragment(withDesign(BASE, "CREATES: docs/audits/z.md").replace(/files:\n\s+- src\/lib\/plan\.ts/, "files: [src/lib/plan.ts]"), undeclared, facts);
  assert.deepEqual(task(flow.fragmentYaml).files, ["src/lib/plan.ts", "docs/audits/z.md"]);
  // A second pass changes nothing.
  assert.deepEqual(repairDraftedFragment(fixed.fragmentYaml, undeclared, facts).repaired, []);
});

test("W1-T16628 criterion 2: the plan lint blocks a changed record whose CREATES path no files entry covers", () => {
  const record = recordOf("Writes the audit.\nCREATES: docs/audits/x.md\nCREATES: docs/audits/w.md", ["src/lib/plan.ts"]);
  const found = blocked(record);
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, "block");
  assert.ok(found[0].message.includes("docs/audits/x.md") && found[0].message.includes("docs/audits/w.md"), found[0].message);
  assert.deepEqual(blocked(recordOf("CREATES: docs/audits/x.md", ["src/lib/plan.ts", "docs/audits/x.md"])), [], "declared");
  assert.deepEqual(lintTask(record).violations.filter((v) => v.check === "created-path-undeclared"), [], "only the changed-task pass asks");
});

test("W1-T16628 criterion 3: only a created path is added, covered paths are not, and a merged record is not reported", () => {
  // INVARIANT only-a-created-path-is-added: the first token of a line opening with CREATES: is the path, nothing else.
  assert.deepEqual(designCreatedPaths("CREATES: a/one.md and also a/two.md\nSee b/three.md.\nNote CREATES: c/four.md\n  CREATES: d/five.md."),
    ["a/one.md", "d/five.md"]);
  assert.deepEqual(designCreatedPaths("CREATES: <path>\nCREATES:"), [], "a template and an empty line name no path");
  const later = repairDraftedFragment(withDesign(BASE, "CREATES: docs/audits/x.md then docs/audits/later.md\nIt also mentions docs/audits/elsewhere.md."), undeclared, facts);
  assert.deepEqual(task(later.fragmentYaml).files, ["src/lib/plan.ts", "docs/audits/x.md"], "a later or elsewhere path is not added");
  assert.deepEqual(blocked(recordOf("CREATES: docs/audits/x.md then docs/audits/later.md", ["docs/audits/x.md"])), [], "a later path is not reported");
  // A glob and a directory cover; a sibling directory does not.
  assert.ok(filesCoverPath(["docs/audits/"], "docs/audits/x.md") && filesCoverPath(["docs/audits"], "docs/audits/x.md"));
  assert.ok(filesCoverPath(["docs/**"], "docs/audits/x.md") && filesCoverPath(["docs/audits/*.md"], "docs/audits/x.md"));
  assert.ok(!filesCoverPath(["docs/audits/*.md"], "docs/audits/deep/x.md") && !filesCoverPath(["docs/audit"], "docs/audits/x.md"));
  assert.deepEqual(blocked(recordOf("CREATES: docs/audits/x.md", ["docs/audits/*.md"])), []);
  assert.deepEqual(blocked(recordOf("CREATES: docs/audits/x.md", ["docs/"])), []);
  // A path holding .. is never added.
  const escape = repairDraftedFragment(withDesign(BASE, "CREATES: ../outside/x.md"), undeclared, facts);
  assert.deepEqual(escape.repaired, []);
  assert.deepEqual(task(escape.fragmentYaml).files, ["src/lib/plan.ts"]);
  // A merged record is not reported.
  assert.deepEqual(blocked(recordOf("CREATES: docs/audits/x.md", ["src/lib/plan.ts"], { status: "merged" })), []);
  assert.equal(blocked(recordOf("CREATES: docs/audits/x.md", ["src/lib/plan.ts"], { status: "queued" })).length, 1);
  // A credited merged shard that still reads status: queued is not reported either.
  const credited = recordOf("CREATES: docs/audits/x.md", ["src/lib/plan.ts"], { status: "queued" });
  const creditedBlocks = (opts: Parameters<typeof lintTask>[1]) =>
    lintTask(credited, { requireDesignInvariantDeclaration: true, ...opts }).violations.filter((v) => v.check === "created-path-undeclared");
  assert.deepEqual(creditedBlocks({ mergedTaskIds: new Set(["W1-T1"]) }), [], "mergedTaskIds credit");
  assert.deepEqual(creditedBlocks({ postMergeAmendment: { statusResolvable: true, merged: true, followUpFiled: false } }), [], "amendment credit");
  assert.equal(creditedBlocks({ postMergeAmendment: { statusResolvable: true, merged: false, followUpFiled: false } }).length, 1, "unmerged still blocks");
  assert.equal(creditedBlocks({ mergedTaskIds: new Set(["W1-T2"]) }).length, 1, "another id's credit does not exempt");
});
