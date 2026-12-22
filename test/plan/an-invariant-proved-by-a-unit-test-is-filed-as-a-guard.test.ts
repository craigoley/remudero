// W1-T14817. On 2026-12-21, 8 finished builds had no pull request because the opener refused a proof that already passes on
// main. Six of those proofs were `invariant:` claims filed without `kind: guard`, by a drafter whose worked example showed
// that shape, whose JSON schema had no `kind`, and whose lint only warned. The records below are the refused criteria as
// filed, so each case is a draft the lint once let through.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INBOX_DRAFT_FRAGMENT_SCHEMA,
  inboxDraftExampleFragmentYaml,
  inboxDraftPrompt,
  renderDraftFragmentYaml,
  validateDraftFragmentData,
  type Proposal,
} from "#src/lib/inbox.js";
import { MACHINE_SHARD_LINT_OPTIONS } from "#src/lib/machine-filing.js";
import { parseTasksFromYaml, type Task } from "#src/lib/plan.js";
import { PLAN_FILING_RULES } from "#src/lib/plan-architect.js";
import { FILED_SHARD_PROMOTED_CHECKS } from "#src/lib/relint.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics } from "#src/lib/task-linter.js";

type Criterion = { claim: string; proof: string; kind?: "guard" };
const NEW_BEHAVIOUR: Criterion = { claim: "the build adds the new behaviour", proof: "unit test: W1-T9914817 criterion 1: the new behaviour" };

function record(acceptance: readonly Criterion[], over: Partial<Task> = {}): Task {
  const slugs = acceptance.flatMap((c) => /\binvariant:([a-z0-9-]+)/.exec(c.claim)?.[1] ?? []);
  return {
    id: "W1-T9914817", title: "guard fixture", repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "medium",
    status: "queued", attempts: 0, files: ["src/lib/plan.ts"], origin: "fixture", acceptance: [...acceptance],
    design: slugs.length === 0 ? "NO-INVARIANTS: fixture" : slugs.map((s) => `INVARIANT ${s}: it holds`).join("\n"), ...over,
  } as Task;
}
/** The two checks this task adds, as the plan pull request of a NEW record reads them (or of an edit, with `base`). */
const filed = (t: Task, base?: Task) =>
  promoteIntroducedPlanOnlyDiagnostics(lintTask(t, MACHINE_SHARD_LINT_OPTIONS).violations,
    base && lintTask(base, MACHINE_SHARD_LINT_OPTIONS).violations, base === undefined)
    .filter((v) => v.check === "invariant-unguarded" || v.check === "guards-only");

const REFUSED_INVARIANTS: Readonly<Record<string, Criterion>> = {
  "W1-T16675": { claim: "invariant:a-valid-verify-parses-as-before — auto, human and an absent verify parse to the same Task as before",
    proof: "unit test: parseTasksFromYaml parses verify auto, verify human and an absent verify to the same task as before" },
  "W1-T16480": { claim: "invariant:a-resolvable-record-prompt-is-unchanged — a task whose record resolves renders the recon prompt byte-identically to before",
    proof: "unit test: a resolvable record renders the recon prompt unchanged" },
  "W1-T16437": { claim: "invariant:public-trailer-verdict-unchanged — a public-plan trailer keeps its defect slug and message",
    proof: "unit test: a public-plan trailer keeps its follow-up-implementation-trailer defect and message" },
  "W1-T16421": { claim: "invariant:complete-overlay-row-installs-unchanged - a complete overlay row passes the required-field check with no missing-field refusal",
    proof: "unit test: a complete overlay row passes the field check unchanged" },
  "W1-T16705": { claim: "invariant:plan-without-rebuilds-parses-as-before - a shard with no rebuilds field loads to the same Task it loads to today",
    proof: "unit test: a shard without a rebuilds field loads exactly as before" },
  "W1-T15755": { claim: "invariant:census-ratchet-intact — a dropped recorded fixture file is still refused by the population ratchet",
    proof: "unit test: the recorded population ratchet still refuses a dropped fixture file" },
};

test("W1-T14817 criterion 1: a unit-test invariant without kind guard is blocked on a new shard", () => {
  for (const [id, refused] of Object.entries(REFUSED_INVARIANTS)) {
    const got = filed(record([NEW_BEHAVIOUR, refused]));
    assert.deepEqual(got.map((v) => [v.check, v.severity]), [["invariant-unguarded", "block"]], id);
    assert.match(got[0]!.message, /declare `kind: guard` or prove it with a grep on text the build adds/, `${id}: the fix is named`);
    assert.match(got[0]!.message, /only when the behaviour already holds on main/, `${id}: and when the guard is wrong`);
    assert.deepEqual(filed(record([NEW_BEHAVIOUR, { ...refused, kind: "guard" }])), [], `${id}: declaring the guard clears it`);
  }
  // A record filed before this rule keeps its warn when something else in it is edited.
  const legacy = record([NEW_BEHAVIOUR, REFUSED_INVARIANTS["W1-T16675"]!]);
  assert.deepEqual(filed({ ...legacy, risk: "low" }, legacy).map((v) => v.severity), ["warn"]);
  for (const check of ["invariant-unguarded", "guards-only"]) assert.ok(FILED_SHARD_PROMOTED_CHECKS.has(check), `the triage and plan redraft loop blocks ${check}`);
});

test("W1-T14817 criterion 2: the task drafter is told how to mark a guard and its JSON form can carry one", () => {
  const prompt = inboxDraftPrompt({ id: "P-guards", summary: "a proposal", reframeHistory: [] } as unknown as Proposal, "- id: W1-T1\n", "run-1");
  assert.match(prompt, /Every proof must fail on main, except a `kind: guard` criterion's/);
  assert.match(prompt, /MUST carry `kind: guard`: every such `invariant:` claim, and any\nother claim of that sort/, "labelled or not (W1-T14507)");
  assert.match(prompt, /Behaviour the task creates is never a guard, whatever its label/);
  assert.match(PLAN_FILING_RULES.join("\n"), /`unit test:` criterion for behaviour main ALREADY has carries `kind: guard`/);

  // The worked example every drafter copies carries the guard on its invariant, and on nothing else.
  const [example] = parseTasksFromYaml(inboxDraftExampleFragmentYaml(), "worked example");
  assert.deepEqual((example!.acceptance as Criterion[]).map((c) => c.kind), [undefined, "guard"]);
  assert.deepEqual(filed(example!), []);

  // The preferred JSON form offers the field, and the rendered YAML keeps it.
  assert.deepEqual(INBOX_DRAFT_FRAGMENT_SCHEMA.items.properties.acceptance.items.properties.kind, { enum: ["guard"] });
  const data = (kind: unknown) => [{ ...record([NEW_BEHAVIOUR]), acceptance: [NEW_BEHAVIOUR, { ...REFUSED_INVARIANTS["W1-T16675"], kind }] }];
  assert.deepEqual(validateDraftFragmentData(data("guard")), []);
  assert.deepEqual(validateDraftFragmentData(data("invariant")), ['task[0].acceptance[1].kind must be "guard" or absent']);
  const [rendered] = parseTasksFromYaml(renderDraftFragmentYaml(data("guard")), "rendered draft");
  assert.equal((rendered!.acceptance as Criterion[])[1]!.kind, "guard");
});

test("W1-T14817 criterion 3: a source task whose every criterion is a guard is blocked on a new shard", () => {
  const guard = { ...REFUSED_INVARIANTS["W1-T16675"]!, kind: "guard" as const };
  const got = filed(record([guard]));
  assert.deepEqual(got.map((v) => [v.check, v.severity]), [["guards-only", "block"]]);
  assert.match(got[0]!.message, /a proof that fails on main/);
  // New behaviour cannot dodge the comparison by taking the label or the kind: one criterion must still fail on main.
  assert.equal(filed(record([{ ...NEW_BEHAVIOUR, claim: "invariant:new — the build adds this", kind: "guard" }])).length, 1);
  // W1-T14507's refused criterion has no `invariant:` label. Nothing in its text proves it already holds, so lint stays quiet
  // on it unmarked (the drafter's rule covers it), and marked it is accepted only beside a criterion that is not a guard.
  const unlabelled = { claim: "The same row writes no numeric zero for any worker count and no tokens, cost, duration or billing mode",
    proof: "unit test: a dispatch fallback with no worker result writes no zero for any worker count" };
  assert.deepEqual(filed(record([NEW_BEHAVIOUR, unlabelled])), []);
  assert.deepEqual(filed(record([NEW_BEHAVIOUR, { ...unlabelled, kind: "guard" }])), []);
  assert.equal(filed(record([{ ...unlabelled, kind: "guard" }])).length, 1);
  // Exempt: a test-only task, whose regression test is the deliverable, and a type that builds nothing.
  // The product repos keep theirs under `tests/` or beside the source.
  for (const file of ["test/plan/a.test.ts", "tests/lib/a.test.ts", "src/lib/a.test.ts"]) assert.deepEqual(filed(record([guard], { files: [file] })), [], file);
  assert.deepEqual(filed(record([guard], { type: "recon" })), []);
});

test("W1-T14817 criterion 4: a grep invariant is linted as today", () => {
  const grep: Criterion = { claim: "invariant:keep-a — a stays", proof: 'grep: test("a stays" in test/plan/a.test.ts' };
  assert.deepEqual(filed(record([NEW_BEHAVIOUR, grep])), []);
  assert.deepEqual(filed(record([grep])), [], "a grep on text the build adds still has to miss on main");
});
