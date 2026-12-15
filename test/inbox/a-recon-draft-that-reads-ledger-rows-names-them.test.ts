// W1-T16961: a recon draft that measures host ledger rows names them in ledger_evidence, so the class of recon PRs that
// stall on "unmeasured" (a worker cannot read the state directory) stays closed for newly filed tasks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lintDraftedFragment } from "#src/lib/inbox.js";

const draft = (extra: string, type = "recon", design = "Count the deps.installed ledger rows over one UTC day from the ledger union.") => [
  "- id: NEW-1",
  '  title: "Measure one day of dependency installs"',
  "  repo: remudero",
  "  depends_on: []",
  `  type: ${type}`,
  "  verify: auto",
  "  risk: low",
  "  status: queued",
  "  attempts: 0",
  "  files:",
  "    - docs/forensics/npm-cpu-attribution.md",
  "  design: |",
  `    ${design}`,
  "  acceptance:",
  '    - claim: "The report counts installs per repository"',
  '      proof: "grep: ## Installs in docs/forensics/npm-cpu-attribution.md"',
  '  origin: "architect"',
  ...extra === "" ? [] : [extra],
].join("\n");
const evidenceChecks = (yaml: string) =>
  lintDraftedFragment(yaml, "proposal-1", undefined, undefined, () => true).filter((v) => v.check === "draft-ledger-evidence-missing");

test("W1-T16961 criterion 1: a recon draft that reads ledger rows without ledger_evidence is refused with the field to add", () => {
  const [violation, ...rest] = evidenceChecks(draft(""));
  assert.equal(rest.length, 0);
  assert.equal(violation?.severity, "block");
  assert.match(violation!.message, /ledger_evidence: \{steps: \[/);
  const wrapped = evidenceChecks(draft("", "recon", "Count deps.installed ledger\n    rows over one day."));
  assert.equal(wrapped.length, 1, "a design block scalar that wraps the phrase across lines is still caught");
});

test("W1-T16961 criterion 2: a recon draft that names its ledger steps passes this check", () => {
  assert.deepEqual(evidenceChecks(draft("  ledger_evidence:\n    steps: [deps.installed]\n    window_days: 1")), []);
});

test("W1-T16961 criterion 3: a draft that reads no ledger rows, or is not a recon task, is left alone", () => {
  assert.deepEqual(evidenceChecks(draft("", "recon", "Read src/lib/worker.ts and name each install call site.")), []);
  assert.deepEqual(evidenceChecks(draft("", "implement")), []);
});
