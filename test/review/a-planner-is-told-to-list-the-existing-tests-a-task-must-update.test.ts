// WRECK-T72 was filed without the test that its own change breaks. A build may change only the listed paths, so each build
// was refused, and the task could not finish. No filing prompt said to look for such tests.
import assert from "node:assert/strict";
import { test } from "node:test";
import { inboxDraftPrompt, type Proposal } from "#src/lib/inbox.js";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { EXISTING_TEST_SCOPE_RULES } from "#src/lib/proof-grammar.js";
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
  triage: () => triagePrompt(ENTRY, "run-1", "W1-T9918628"),
  "inbox drafter": () => inboxDraftPrompt({ id: "P-1", summary: "a proposal", reframeHistory: [] } as unknown as Proposal, "- id: W1-T1\n", "run-1"),
};

test("every prompt that files a task says to list the existing tests its change has to update", () => {
  for (const [lane, prompt] of Object.entries(PROMPTS)) {
    const text = prompt();
    for (const line of EXISTING_TEST_SCOPE_RULES) assert.equal(text.split(line).length, 2, `${lane} carries this line once: ${line}`);
  }
});

test("the rule covers a test that a proof names and leaves out a test that passes unchanged", () => {
  const rules = EXISTING_TEST_SCOPE_RULES.join("\n");
  assert.match(rules, /List each existing test whose input or expected value the change makes different\. That includes a test that a `proof:` names\./);
  assert.match(rules, /Leave out a test that only imports the module and still passes unchanged\./);
});
