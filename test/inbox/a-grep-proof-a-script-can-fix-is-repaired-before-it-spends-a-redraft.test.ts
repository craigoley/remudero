import assert from "node:assert/strict";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
import { inboxDraftExampleFragmentYaml, lintDraftedFragment, lintDraftedFragmentWithRepair } from "#src/lib/inbox.js";
import { repairDraftedFragment, repairedGrepProof, type DraftRepairFacts } from "#src/lib/draft-repair.js";

// Measured 2026-11-28..12-04 after the first draft repairs: of 125 first-attempt relints, about 45 were `grep:` proofs
// with no file target, and of 65 second-attempt messages, 41 were `^`/`$` anchors the redraft added. These pin that a
// script fixes both before a redraft is spent, and leaves every proof whose remedy needs the author's intent alone.

const STAMP = "- P9 (tighten the guard) — RATIFIED 2026-01-01 -> NEW-1.";
const BASE = inboxDraftExampleFragmentYaml();
const OLD_PROOF = 'proof: "unit test: parseTasksFromYaml parses a non-empty input to the same tasks"';
const withProof = (proof: string): string => BASE.replace(OLD_PROOF, `proof: ${JSON.stringify(proof)}`);
const proofOf = (yaml: string): unknown =>
  ((parseYaml(yaml) as Record<string, unknown>[])[0].acceptance as Record<string, unknown>[])[1].proof;
const facts: DraftRepairFacts = {
  pathExists: (path) => path === "src/lib/plan.ts" || path === "src/lib/inbox.ts",
  expectedTestPath: () => "test/plan/x.test.ts",
};

test("a grep proof with no file target gets the task's one declared file, so the draft needs no redraft", () => {
  const dirty = withProof("grep: emptyInputGuard(");
  const first = lintDraftedFragment(dirty, "P9", STAMP).map((v) => v.check);
  assert.ok(first.includes("proof-resolvability") && first.includes("proof-dialect"), `fixture: the proof names no file (${first})`);
  const result = lintDraftedFragmentWithRepair(dirty, "P9", STAMP);
  assert.deepEqual(result.violations, [], "the repaired draft lints clean, so no redraft is spent");
  assert.deepEqual(result.repaired, ["grep-target:NEW-1"]);
  assert.equal(proofOf(result.fragmentYaml), "grep: emptyInputGuard( in src/lib/plan.ts");
  assert.ok(result.fragmentYaml.includes("    - src/lib/plan.ts\n  design:"), "bytes outside the proof are kept");
});

test("a grep proof's line anchors are dropped, so the BRE check passes without a redraft", () => {
  const dirty = withProof("grep: ^export function emptyInputGuard($ in src/lib/plan.ts");
  assert.deepEqual(lintDraftedFragment(dirty, "P9", STAMP).map((v) => v.check), ["proof-grep-safety"], "fixture: only the anchors are dirty");
  const result = lintDraftedFragmentWithRepair(dirty, "P9", STAMP);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.repaired, ["grep-anchor:NEW-1"]);
  assert.equal(proofOf(result.fragmentYaml), "grep: export function emptyInputGuard( in src/lib/plan.ts");
  // A report heading, the shape the redraft writes: both fixes in one pass.
  const declared = ["docs/recon/escalation-matrix.md"];
  assert.deepEqual(repairedGrepProof("grep: ^## Check evidence and unknowns$", declared),
    { proof: "grep: ## Check evidence and unknowns in docs/recon/escalation-matrix.md", fixes: ["grep-target", "grep-anchor"] });
});

test("an anchored removed heading still hits the draft absence lint after anchor repair", () => {
  const anchors = repairedGrepProof("grep: ^## Legacy configuration was removed$ in src/lib/plan.ts", ["src/lib/plan.ts"]);
  assert.equal(anchors.proof, "grep: ## Legacy configuration was removed in src/lib/plan.ts");
  const lint = lintDraftedFragment(withProof(anchors.proof), "P9", STAMP);
  assert.ok(lint.some((v) => v.check === "draft-absence-proof"),
    "the separate absence lint still rejects a positive search for a literal heading ending in 'removed'");
});

test("a grep proof aimed at a directory gets the one declared file under it", () => {
  const declared = ["plan/feedback/coverage-ratchet-21137.md", "src/lib/plan.ts", "test/plan/x.test.ts"];
  assert.deepEqual(repairedGrepProof("grep: 03cc7b7098 in plan/feedback", declared),
    { proof: "grep: 03cc7b7098 in plan/feedback/coverage-ratchet-21137.md", fixes: ["grep-target"] });
  assert.deepEqual(repairedGrepProof("grep: 03cc7b7098 in ./plan/feedback/", declared).proof,
    "grep: 03cc7b7098 in plan/feedback/coverage-ratchet-21137.md");
  const dirty = withProof("grep: emptyInputGuard( in src/lib");
  const fixed = repairDraftedFragment(dirty, lintDraftedFragment(dirty, "P9", STAMP), facts);
  assert.deepEqual(fixed.repaired, ["grep-target:NEW-1"]);
  assert.equal(proofOf(fixed.fragmentYaml), "grep: emptyInputGuard( in src/lib/plan.ts");
});

test("directory resolution uses checkout facts, including dotted and bare directory names", () => {
  const declared = ["plan/tasks.d/task-1.md", "src/lib/plan.ts"];
  const facts: Pick<DraftRepairFacts, "pathExists" | "pathIsDirectory"> = {
    pathExists: (path) => declared.includes(path),
    pathIsDirectory: (path) => path === "plan/tasks.d" || path === "test",
  };
  assert.deepEqual(repairedGrepProof("grep: task heading in plan/tasks.d", declared, facts), {
    proof: "grep: task heading in plan/tasks.d/task-1.md", fixes: ["grep-target"],
  });
  assert.deepEqual(repairedGrepProof("grep: parseTasksFromYaml( in test", ["src/lib/plan.ts"], {
    pathExists: () => true,
    pathIsDirectory: (path) => path === "test",
  }), { proof: "grep: parseTasksFromYaml( in test", fixes: [] },
  "an explicit directory with no declared descendant is preserved");
  assert.deepEqual(repairedGrepProof("grep: task heading in plan/tasks.d", ["plan/tasks.d/task-1.md", "plan/tasks.d/task-2.md"], {
    pathExists: () => true,
    pathIsDirectory: (path) => path === "plan/tasks.d",
  }), { proof: "grep: task heading in plan/tasks.d", fixes: [] }, "ambiguous descendants are preserved");
});

test("a grep proof the declared files and its own text cannot settle is left for the redraft", () => {
  const two = ["src/lib/plan.ts", "src/lib/inbox.ts"];
  for (const [proof, declared] of [
    ["grep: emptyInputGuard(", two], // two candidate files
    ["grep: emptyInputGuard( in src/lib", two], // two files under the directory
    ["grep: emptyInputGuard(", ["test/plan/x.test.ts"]], // only a test file is declared
    ["grep: emptyInputGuard( in ../src/lib", ["src/lib/plan.ts"]], // traversal is refused, never retargeted
    ["grep: emptyInputGuard( in src/*", ["src/lib/plan.ts"]], // a glob too
    ["grep: a^b in src/lib/plan.ts", ["src/lib/plan.ts"]], // a caret inside the pattern is not an anchor
    ["grep: ^[guard]* in src/lib/plan.ts", ["src/lib/plan.ts"]], // another blocking metacharacter remains
    ["grep: price \\$ in src/lib/plan.ts", ["src/lib/plan.ts"]], // an escaped dollar is the text
    ["grep: ^$ in src/lib/plan.ts", ["src/lib/plan.ts"]], // nothing is left without the anchors
    ["grep: FROM node:", ["deploy/Dockerfile"]], // extensionless files are not yet parser-approved repair targets
    ["grep: FROM node: in deploy/Dockerfile", ["deploy/Dockerfile"]], // parser cannot yet accept a verified extensionless file
    ["unit test: parseTasksFromYaml parses", ["src/lib/plan.ts"]],
  ] as const) {
    assert.deepEqual(repairedGrepProof(proof, declared), { proof, fixes: [] }, proof);
  }
  const dirty = withProof("grep: emptyInputGuard(").replace("    - src/lib/plan.ts\n", "    - src/lib/plan.ts\n    - src/lib/inbox.ts\n");
  assert.deepEqual(repairDraftedFragment(dirty, lintDraftedFragment(dirty, "P9", STAMP), facts).repaired, [],
    "a draft whose proof could target two files is left for the redraft");
});
