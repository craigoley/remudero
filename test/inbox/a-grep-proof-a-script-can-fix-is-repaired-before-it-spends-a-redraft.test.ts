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
const facts: DraftRepairFacts = { pathExists: (path) => path === "src/lib/plan.ts", expectedTestPath: () => "test/plan/x.test.ts" };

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
  // A heading's last word can read like an absence ("removed"). It is the line's literal text, so it lints clean unanchored.
  const heading = withProof("grep: ^## Legacy configuration was removed$ in src/lib/plan.ts");
  const healed = lintDraftedFragmentWithRepair(heading, "P9", STAMP);
  assert.deepEqual(healed.violations, []);
  assert.deepEqual(healed.repaired, ["grep-anchor:NEW-1"]);
  assert.equal(proofOf(healed.fragmentYaml), "grep: ## Legacy configuration was removed in src/lib/plan.ts");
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
  // The checkout, not the name, says what a directory is: `plan/tasks.d` has a dot, and `docs` is a bare word.
  const checkout = { pathIsDirectory: (path: string) => path === "plan/tasks.d" || path === "docs" };
  assert.deepEqual(repairedGrepProof("grep: W1-T1 in plan/tasks.d", ["plan/tasks.d/w1.yaml"], checkout),
    { proof: "grep: W1-T1 in plan/tasks.d/w1.yaml", fixes: ["grep-target"] });
  assert.deepEqual(repairedGrepProof("grep: Legacy configuration in docs", ["docs/config.md", "src/lib/plan.ts"], checkout),
    { proof: "grep: Legacy configuration in docs/config.md", fixes: ["grep-target"] });
  const shard = withProof("grep: emptyInputGuard( in plan/tasks.d");
  const sharded = repairDraftedFragment(shard, [{ check: "draft-directory-grep" }],
    { ...facts, pathIsDirectory: (path) => path === "plan/tasks.d" });
  assert.deepEqual(sharded.repaired, [], "no declared file is under plan/tasks.d, so nothing is retargeted");
  // A proposed doc sentence ending `in src`, where the task declares nothing under src/, is the sentence: it gets the doc.
  const isSrc = { pathIsDirectory: (path: string) => path === "src" };
  assert.deepEqual(repairedGrepProof("grep: Keep generated fixtures in src", ["docs/cli-reference.md"], isSrc),
    { proof: "grep: Keep generated fixtures in src in docs/cli-reference.md", fixes: ["grep-target"] });
  const sentence = withProof("grep: Keep generated fixtures in src").replace("    - src/lib/plan.ts\n", "    - docs/cli-reference.md\n");
  const sentenceFixed = repairDraftedFragment(sentence, lintDraftedFragment(sentence, "P9", STAMP), { ...facts, pathIsDirectory: (p) => p === "src" });
  assert.equal(proofOf(sentenceFixed.fragmentYaml), "grep: Keep generated fixtures in src in docs/cli-reference.md");
  assert.deepEqual(lintDraftedFragment(sentenceFixed.fragmentYaml, "P9", STAMP), [], "the repaired sentence lints clean");
  // After a code fragment the same directory is the author's target, so a docs-only task does not swallow it.
  const isTest = { pathIsDirectory: (path: string) => path === "test" };
  assert.deepEqual(repairedGrepProof("grep: parseTasksFromYaml( in test", ["docs/cli-reference.md"], isTest),
    { proof: "grep: parseTasksFromYaml( in test", fixes: [] });
  // A backticked directory name is still the author's directory target.
  assert.deepEqual(repairedGrepProof("grep: parseTasksFromYaml( in `test`", ["src/lib/plan.ts"], isTest),
    { proof: "grep: parseTasksFromYaml( in `test`", fixes: [] });
  // An unresolved last word of a sentence aimed at a doc is the sentence's own word.
  const narrate = "grep: Narrate a ledger window in plain text: what the fleet decided, in sequence";
  assert.deepEqual(repairedGrepProof(narrate, ["docs/cli-reference.md"], { pathExists: () => false }),
    { proof: `${narrate} in docs/cli-reference.md`, fixes: ["grep-target"] });
  // An `in` inside a quoted source string is no path clause: its final word is not path-shaped.
  const thrown = 'grep: throw new ProviderRoutingPolicyError("preferred provider must be in enabledProviders");';
  assert.deepEqual(repairedGrepProof(thrown, ["src/lib/provider-routing-policy.ts"], { pathExists: () => false }),
    { proof: `${thrown} in src/lib/provider-routing-policy.ts`, fixes: ["grep-target"] });
  // `.` is the checkout root: every declared file is under it.
  assert.deepEqual(repairedGrepProof("grep: emptyInputGuard( in .", ["src/lib/plan.ts"], { pathIsDirectory: (p) => p === "." }),
    { proof: "grep: emptyInputGuard( in src/lib/plan.ts", fixes: ["grep-target"] });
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
    ["unit test: parseTasksFromYaml parses", ["src/lib/plan.ts"]],
    ["grep: FROM node:", ["deploy/Dockerfile"]], // the proof dialect refuses an extensionless target, so no repair lints clean
    ["grep: ^the legacy flag was removed$ in src/lib/plan.ts", ["src/lib/plan.ts"]], // bare, it would read as an absence
  ] as const) {
    assert.deepEqual(repairedGrepProof(proof, declared), { proof, fixes: [] }, proof);
  }
  // A trailing `in <name>` naming a checkout directory is the author's target, never pattern text to grep elsewhere.
  const isTest = { pathIsDirectory: (path: string) => path === "test" };
  assert.deepEqual(repairedGrepProof("grep: parseTasksFromYaml( in test", ["src/lib/plan.ts"], isTest),
    { proof: "grep: parseTasksFromYaml( in test", fixes: [] });
  // An unresolved trailing name like `Dockerfile` reads as the author's target in a script, so no other file is guessed.
  assert.deepEqual(repairedGrepProof("grep: FROM node: in Dockerfile", ["deploy/entrypoint.sh"], { pathExists: () => false }),
    { proof: "grep: FROM node: in Dockerfile", fixes: [] });
  const inTest = withProof("grep: emptyInputGuard( in test");
  assert.deepEqual(lintDraftedFragmentWithRepair(inTest, "P9", STAMP).repaired, [], "the harness checkout's test/ is a directory");
  const dirty = withProof("grep: emptyInputGuard(").replace("    - src/lib/plan.ts\n", "    - src/lib/plan.ts\n    - src/lib/inbox.ts\n");
  assert.deepEqual(repairDraftedFragment(dirty, lintDraftedFragment(dirty, "P9", STAMP), facts).repaired, [],
    "a draft whose proof could target two files is left for the redraft");
});

test("a declared extensionless file is a candidate, so a pathless grep proof is never retargeted past it", () => {
  // `deploy/Dockerfile` is a real file the task declares. Dropping it from the candidates aimed the proof at the other
  // declared file, a guess the author never made.
  for (const declared of [["deploy/Dockerfile", "src/lib/plan.ts"], ["Makefile", "src/lib/plan.ts"]]) {
    assert.deepEqual(repairedGrepProof("grep: FROM node:", declared), { proof: "grep: FROM node:", fixes: [] }, declared[0]);
  }
  const dirty = withProof("grep: FROM node:").replace("    - src/lib/plan.ts\n", "    - deploy/Dockerfile\n    - src/lib/plan.ts\n");
  assert.deepEqual(repairDraftedFragment(dirty, lintDraftedFragment(dirty, "P9", STAMP), facts).repaired, [],
    "two declared files: the proof is left for the redraft, not aimed at src/lib/plan.ts");
  // The one file under a directory target is no repair either when the proof dialect refuses it.
  assert.deepEqual(repairedGrepProof("grep: FROM node: in deploy", ["deploy/Dockerfile"], { pathIsDirectory: (p) => p === "deploy" }).fixes, []);
});
