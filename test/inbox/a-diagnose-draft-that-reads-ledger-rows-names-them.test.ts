// W1-T17073: a diagnose task writes its report through the same lanes as a recon task, so a draft of one that measures
// host ledger rows names them too. W1-T15941 was filed without them, and its PR (#22474) failed review twice with an
// empty count table, because a worker cannot read the state directory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lintDraftedFragment } from "#src/lib/inbox.js";

type Parts = { title?: string; design?: string; claim?: string; evidence?: string };
/** A draft in W1-T15941's shape: a forensics report that groups one step's ledger rows over seven days. */
const draft = (type: string, { title, design, claim, evidence }: Parts = {}) => [
  "- id: NEW-1",
  `  title: ${JSON.stringify(title ?? "Determine whether a specific ops-catalog failure still recurs")}`,
  "  repo: remudero",
  "  depends_on: []",
  `  type: ${type}`,
  "  verify: auto",
  "  risk: low",
  "  status: queued",
  "  attempts: 0",
  "  files:",
  "    - docs/forensics/ops-catalog-recurrence.md",
  "  design: |",
  `    ${design ?? "Read the code path that writes the failure."}`,
  "  acceptance:",
  `    - claim: ${JSON.stringify(claim ?? "The report says whether the failure still recurs")}`,
  '      proof: "grep: ## Counts in docs/forensics/ops-catalog-recurrence.md"',
  '  origin: "architect"',
  ...evidence === undefined ? [] : [evidence],
].join("\n");
const COUNTS = "Group the feedback.landing_review.failed ledger rows of the last seven days by cause.";
const EVIDENCE = "  ledger_evidence:\n    steps: [feedback.landing_review.failed]\n    window_days: 7";
const evidenceChecks = (yaml: string) =>
  lintDraftedFragment(yaml, "proposal-1", undefined, undefined, () => true).filter((v) => v.check === "draft-ledger-evidence-missing");

test("W1-T17073 criterion 1: a diagnose draft that reads host ledger rows without ledger_evidence is refused with the field to add, and is called a diagnose task", () => {
  for (const [where, parts] of Object.entries({ title: { title: COUNTS }, design: { design: COUNTS }, claim: { claim: COUNTS } })) {
    const violations = evidenceChecks(draft("diagnose", parts));
    assert.equal(violations.length, 1, `read in the ${where}`);
    assert.equal(violations[0]!.severity, "block");
    assert.match(violations[0]!.message, /: this diagnose task measures host ledger rows but names none\./);
    assert.match(violations[0]!.message, /ledger_evidence: \{steps: \[<exact ledger step names it counts>\], window_days: <whole days>\}/);
  }
});

test("W1-T17073 criterion 2: a diagnose draft that names its ledger rows, and one that reads none, pass this check", () => {
  assert.deepEqual(evidenceChecks(draft("diagnose", { design: COUNTS, evidence: EVIDENCE })), []);
  assert.deepEqual(evidenceChecks(draft("diagnose")), []);
});

test("W1-T17073 criterion 3: a recon draft keeps its verdict and its message, and an implement draft that mentions ledger rows is left alone", () => {
  assert.deepEqual(evidenceChecks(draft("recon", { design: COUNTS })), [{
    check: "draft-ledger-evidence-missing", severity: "block",
    message: "NEW-1: this recon task measures host ledger rows but names none. A worker cannot read the state directory, " +
      "so add `ledger_evidence: {steps: [<exact ledger step names it counts>], window_days: <whole days>}`; the dispatch " +
      "extracts those rows into the worker's checkout before it starts",
  }]);
  assert.deepEqual(evidenceChecks(draft("recon")), []);
  assert.deepEqual(evidenceChecks(draft("recon", { design: COUNTS, evidence: EVIDENCE })), []);
  assert.deepEqual(evidenceChecks(draft("implement", { design: COUNTS })), []);
});
