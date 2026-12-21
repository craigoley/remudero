/**
 * W1-T14817 — an `invariant:` criterion proved by a unit test passes at the merge base by design, so proof-discrimination
 * refuses its build unless the criterion is filed `kind: guard`. The warn W1-T14915 added now blocks a new or changed
 * shard, the drafters are told how to mark a guard, and `guards-only` blocks a source task with nothing left to judge.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  filingBlockers,
  INBOX_DRAFT_FRAGMENT_SCHEMA,
  inboxDraftExampleFragmentYaml,
  inboxDraftPrompt,
  lintDraftedFragment,
  renderDraftFragmentYaml,
  validateDraftFragmentData,
} from "#src/lib/inbox.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { PLAN_FILING_RULES } from "#src/lib/plan-architect.js";
import { FILED_SHARD_PROMOTED_CHECKS, lintFiledTasks } from "#src/lib/relint.js";
import {
  guardsOnlyViolations,
  lintTask,
  PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS,
  promoteIntroducedPlanOnlyDiagnostics,
  type LintViolation,
} from "#src/lib/task-linter.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NEW_CHECKS = new Set(["invariant-unguarded", "guards-only"]);
const TEST_FILE = "test/plan/an-invariant-proved-by-a-unit-test-is-filed-as-a-guard.test.ts";

interface Criterion { claim: string; proof: string; kind?: string; satisfiedBy?: string }

/** One single-record shard: a source task whose design declares `keep-a`. */
function record(id: string, criteria: readonly Criterion[], files: readonly string[] = ["src/lib/relint.ts", TEST_FILE]): string {
  return [
    `- id: ${id}`,
    "  title: \"a filed record for the guard fixture\"",
    "  repo: remudero",
    "  origin: \"operator-session#w1-t14817-fixture\"",
    "  depends_on: []",
    "  type: implement",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    `  files: [${files.join(", ")}]`,
    "  design: |",
    "    INVARIANT keep-a: an existing reader keeps its rows.",
    "  acceptance:",
    ...criteria.flatMap((c) => [
      `    - claim: ${JSON.stringify(c.claim)}`,
      `      proof: ${JSON.stringify(c.proof)}`,
      ...(c.kind === undefined ? [] : [`      kind: ${c.kind}`]),
      ...(c.satisfiedBy === undefined ? [] : [`      satisfied_by: ${JSON.stringify(c.satisfiedBy)}`]),
    ]),
    "",
  ].join("\n");
}

const NEW_BEHAVIOUR: Criterion = { claim: "the reader accepts the widened row", proof: `grep: test("W1-T912 criterion 1: the widened row in ${TEST_FILE}` };
const unitInvariant = (kind?: string): Criterion => ({
  claim: "invariant:keep-a — an existing reader keeps its rows", proof: "unit test: W1-T912 criterion 2: an existing reader keeps its rows",
  ...(kind === undefined ? {} : { kind }),
});
const grepInvariant: Criterion = {
  claim: "invariant:keep-a — an existing reader keeps its rows", proof: `grep: test("W1-T912 criterion 2: an existing reader keeps its rows in ${TEST_FILE}`,
};

function planWith(t: TestContext, shards: Record<string, string>): string {
  const root = ownedFixtureDir(t, "w1-t14817-guard").dir;
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  for (const [id, text] of Object.entries(shards)) writeFileSync(join(root, "plan", "tasks.d", `${id}-fixture.yaml`), text);
  return root;
}

const only = (violations: readonly LintViolation[], check: string): LintViolation[] => violations.filter((v) => v.check === check);
const taskOf = (text: string) => parseTasksFromYaml(text, "fixture.yaml")[0]!;
const ON = { requireDesignInvariantDeclaration: true } as const;

test("W1-T14817 criterion 1: a unit-test invariant without kind guard is blocked on a new shard", (t) => {
  const unguarded = record("W1-T912", [NEW_BEHAVIOUR, unitInvariant()]);
  const guarded = record("W1-T913", [NEW_BEHAVIOUR, unitInvariant("guard")]);
  const root = planWith(t, { "W1-T912": unguarded, "W1-T913": guarded });

  // The filing lanes' self-lint (triage, plan) blocks the new shard before its plan PR opens.
  const filed = only(lintFiledTasks(root, ["W1-T912"]), "invariant-unguarded");
  assert.equal(filed.length, 1, JSON.stringify(lintFiledTasks(root, ["W1-T912"])));
  assert.equal(filed[0]!.severity, "block");
  assert.match(filed[0]!.message, /acceptance claim 2 is an invariant proved by a unit test with no kind/);
  assert.match(filed[0]!.message, /declare `kind: guard`/, "the message names the guard remedy");
  assert.match(filed[0]!.message, /only for behaviour that already holds on main/);
  assert.match(filed[0]!.message, /prove it with a grep on text the build adds/, "and the grep remedy");
  assert.match(filed[0]!.message, /introduced by this plan-only shard/);
  // The plan-only gate (lint-plan --base) and the inbox's filing lint read the same promotion.
  const raw = lintTask(taskOf(unguarded), ON).violations;
  assert.equal(only(raw, "invariant-unguarded")[0]!.severity, "warn", "lintTask alone still warns");
  assert.equal(only(promoteIntroducedPlanOnlyDiagnostics(raw, undefined, true), "invariant-unguarded")[0]!.severity, "block");
  assert.equal(only(filingBlockers(raw, undefined, true), "invariant-unguarded").length, 1);
  // A shard whose own edit changed it is blocked too; an unedited one that inherits the finding keeps its warn.
  assert.equal(only(promoteIntroducedPlanOnlyDiagnostics(raw, [], false), "invariant-unguarded")[0]!.severity, "block");
  assert.equal(only(promoteIntroducedPlanOnlyDiagnostics(raw, raw, false), "invariant-unguarded")[0]!.severity, "warn");
  // CONTROL: the same shard with the invariant filed as a guard carries no such finding.
  assert.deepEqual(only(lintFiledTasks(root, ["W1-T913"]), "invariant-unguarded"), []);
  assert.ok(PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS.has("invariant-unguarded") && FILED_SHARD_PROMOTED_CHECKS.has("invariant-unguarded"));
});

test("W1-T14817 criterion 2: the task drafter is told how to mark a guard and its JSON form can carry one", () => {
  const prompt = inboxDraftPrompt({ id: "P-14817", summary: "keep a reader working", evidenceAnchors: [] }, "- id: W1-T1\n", "run-1");
  assert.match(prompt, /mark it\n`kind: guard` on the line after its proof \(JSON: "kind": "guard"\)/);
  assert.match(prompt, /Every `invariant:<slug>` claim proved by a\n`unit test:` is one/);
  assert.match(prompt, /labelled `invariant:` or not/, "the rule covers an unlabelled preservation criterion too");
  assert.match(prompt, /Every proof must fail on main, except a guard's\./);
  // The worked example files its unit-test invariant as a guard, and it lints clean with the plan-only promotion.
  const example = inboxDraftExampleFragmentYaml();
  const [task] = parseTasksFromYaml(example, "example");
  const invariant = task!.acceptance!.find((c) => c.claim.startsWith("invariant:"))!;
  assert.equal((invariant as { kind?: unknown }).kind, "guard");
  assert.equal(task!.acceptance!.filter((c) => (c as { kind?: unknown }).kind !== "guard").length, 1, "its new behaviour stays judged");
  assert.deepEqual(lintDraftedFragment(example, "P-EXAMPLE", undefined, new Set(["remudero"]), () => true, () => undefined, () => false, () => true), []);
  // The JSON schema the drafter is shown carries the field, and the rendered YAML keeps it.
  const item = INBOX_DRAFT_FRAGMENT_SCHEMA.items.properties.acceptance.items.properties;
  assert.deepEqual(item.kind, { const: "guard" });
  assert.ok(prompt.includes(JSON.stringify(INBOX_DRAFT_FRAGMENT_SCHEMA)));
  const data = [{ ...task!, acceptance: task!.acceptance!.map((c) => ({ ...c })) }];
  const rendered = renderDraftFragmentYaml(data);
  assert.match(rendered, /^ {6}kind: guard$/m);
  assert.equal((parseTasksFromYaml(rendered, "rendered")[0]!.acceptance![1] as { kind?: unknown }).kind, "guard");
  const wrong = [{ ...data[0]!, acceptance: [{ claim: "x", proof: "unit test: x", kind: "preserve" }] }];
  assert.deepEqual(validateDraftFragmentData(wrong), ['task[0].acceptance[0].kind must be "guard" when present']);
  // The plan lane's filing rules say the same.
  const rules = PLAN_FILING_RULES.join("\n");
  assert.match(rules, /^GUARDS: a criterion whose proof passes on main by design/m);
  assert.match(rules, /Every\n`invariant:<slug>` claim proved by a `unit test:` is a guard/);
  assert.match(rules, /marks every criterion a guard is refused/);
});

test("W1-T14817 criterion 3: a source task whose every criterion is a guard is blocked on a new shard", (t) => {
  const allGuards = record("W1-T914", [{ ...NEW_BEHAVIOUR, kind: "guard" }, unitInvariant("guard")]);
  const testOnly = record("W1-T915", [{ ...NEW_BEHAVIOUR, kind: "guard" }, unitInvariant("guard")], [TEST_FILE]);
  const oneJudged = record("W1-T916", [NEW_BEHAVIOUR, unitInvariant("guard")]);
  const credited = record("W1-T917", [{ ...NEW_BEHAVIOUR, satisfiedBy: "PR-1" }, unitInvariant("guard")]);
  const root = planWith(t, { "W1-T914": allGuards, "W1-T915": testOnly, "W1-T916": oneJudged, "W1-T917": credited });

  const filed = only(lintFiledTasks(root, ["W1-T914"]), "guards-only");
  assert.equal(filed.length, 1, JSON.stringify(lintFiledTasks(root, ["W1-T914"])));
  assert.equal(filed[0]!.severity, "block");
  assert.match(filed[0]!.message, /changes source \(src\/lib\/relint\.ts\) but marks every judged criterion `kind: guard`/);
  assert.match(filed[0]!.message, /introduced by this plan-only shard/);
  const raw = lintTask(taskOf(allGuards), ON).violations;
  assert.equal(only(raw, "guards-only")[0]!.severity, "warn", "lintTask alone still warns");
  assert.equal(only(filingBlockers(raw, undefined, true), "guards-only").length, 1, "the inbox's filing lint blocks it");
  // A satisfied_by criterion is not judged, so a credited source task whose rest are guards has nothing judged left.
  assert.equal(only(lintFiledTasks(root, ["W1-T917"]), "guards-only").length, 1);
  // CONTROLS: a test-only task, and a source task keeping one judged criterion, are not refused by this check.
  assert.deepEqual(only(lintFiledTasks(root, ["W1-T915"]), "guards-only"), []);
  assert.deepEqual(only(lintFiledTasks(root, ["W1-T916"]), "guards-only"), []);
  // The kind is read as declared, never inferred from the label: an unguarded invariant is not a guard here.
  assert.deepEqual(guardsOnlyViolations(taskOf(record("W1-T918", [unitInvariant()]))), []);
});

test("W1-T14817 criterion 4: a grep invariant is linted as today", (t) => {
  const text = record("W1-T919", [NEW_BEHAVIOUR, grepInvariant]);
  const root = planWith(t, { "W1-T919": text });
  const raw = lintTask(taskOf(text), ON).violations;
  assert.deepEqual(raw.filter((v) => NEW_CHECKS.has(v.check)), [], "neither new check reads a grep invariant");
  // The plan-only promotion blocks only what it blocked before this task, the checks it already promoted.
  const before = new Set([...PLAN_ONLY_NEW_TASK_DIAGNOSTIC_CHECKS].filter((c) => !NEW_CHECKS.has(c)));
  const promoted = promoteIntroducedPlanOnlyDiagnostics(raw, undefined, true);
  assert.deepEqual(promoted.filter((v, i) => v.severity !== raw[i]!.severity && !before.has(v.check)), []);
  // The filing self-lint likewise: no new check, and its promoted blocks are the three it promoted before.
  const filed = lintFiledTasks(root, ["W1-T919"]);
  assert.deepEqual(filed.filter((v) => NEW_CHECKS.has(v.check)), []);
  assert.deepEqual(filed.filter((v) => FILED_SHARD_PROMOTED_CHECKS.has(v.check) && !["shared-proof", "call-site", "proof-scope"].includes(v.check)), []);
  // CONTROL: the same record with its invariant proved by a unit test is the one the new check reads.
  assert.equal(only(lintTask(taskOf(record("W1-T919", [NEW_BEHAVIOUR, unitInvariant()])), ON).violations, "invariant-unguarded").length, 1);
});
