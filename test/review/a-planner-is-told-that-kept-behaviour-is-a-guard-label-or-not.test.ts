// W1-T18627. PORTAL-T145 and WORDISLES-T22 were filed on 2026-12-24 with `kind: guard` on each `invariant:` claim and
// none on a plain "still" claim. The pull request opener refused both finished builds. The planner's prompt had the rule
// in one abstract sentence, the triage prompt had none, and only the inbox drafter's prompt covered an unlabelled claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxDraftPrompt, type Proposal } from "#src/lib/inbox.js";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { GUARD_CRITERION_RULES } from "#src/lib/proof-grammar.js";
import { triagePrompt } from "#src/lib/triage.js";

const ENTRY: Parameters<typeof triagePrompt>[0] = {
  id: "fb-1700000000000-abc123",
  ts: "2026-12-24T00:00:00.000Z",
  raw: "a request",
  attachments: [],
  origin: "cli",
  status: "new",
  proposal_pr: null,
};
const PROMPTS: Readonly<Record<string, () => string>> = {
  "plan --mode=expand": () => planArchitectPrompt("expand", "a brief", "run-1"),
  "plan --mode=create": () => planArchitectPrompt("create", "a brief", "run-1"),
  triage: () => triagePrompt(ENTRY, "run-1", "W1-T9918627"),
  "inbox drafter": () => inboxDraftPrompt({ id: "P-1", summary: "a proposal", reframeHistory: [] } as unknown as Proposal, "- id: W1-T1\n", "run-1"),
};

test("W1-T18627 criterion 1: every prompt that files a task says kept behaviour is a guard with or without a label", () => {
  for (const [lane, prompt] of Object.entries(PROMPTS)) {
    const text = prompt();
    for (const line of GUARD_CRITERION_RULES) assert.equal(text.split(line).length, 2, `${lane} carries this line once: ${line}`);
  }
});

test("W1-T18627 criterion 2: the rule shows an unlabelled guard and splits a claim that joins new and kept behaviour", () => {
  const rules = GUARD_CRITERION_RULES.join("\n");
  assert.match(rules, /Example of a guard with no `invariant:` label: "a score from the current hour's puzzle is still sent"/);
  assert.match(rules, /Never join new and kept behaviour in one claim .*: write two criteria, the kept one a guard/);
});

test("W1-T18627 criterion 3: the inbox drafter is still told that new behaviour is never a guard", () => {
  const prompt = PROMPTS["inbox drafter"]!();
  assert.match(prompt, /Behaviour the task creates is never a guard, whatever its label,\s+and at least one criterion of a task that changes source must not be a guard/);
});

test("a planner is told that a claim that the new thing stays absent is a guard", () => {
  for (const [lane, prompt] of Object.entries(PROMPTS)) {
    const text = prompt().replace(/\s+/g, " ");
    assert.match(text, /the new thing stays ABSENT in some case is a guard too, .*"a word through no marked island shows no mark"/, lane);
    assert.match(text, /The claim that it appears where it should is the one that proves the work/, lane);
  }
});
