// W1-T17106: a worker cannot read the ledger, so a report task gets its rows only from ledger_evidence. The draft prompt
// never said so, and the refusal knew few wordings: W1-T16248 asked for "refusal rows ... in the ledger", passed, and its
// PR (#22497) failed review twice and was closed, while the five rows were on the host.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  INBOX_DRAFT_FRAGMENT_SCHEMA,
  inboxDraftPrompt,
  lintDraftedFragment,
  parseDraftedCandidate,
  type Proposal,
} from "#src/lib/inbox.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";

type Parts = { type?: string; title?: string; design?: string };
const draft = ({ type = "recon", title, design }: Parts = {}) => ({
  id: "NEW-1", title: title ?? "Record what the named code does", repo: "remudero", depends_on: [], type, verify: "auto",
  risk: "low", status: "queued", attempts: 0, files: ["docs/audits/README.md"], design: design ?? "Read-only recon.",
  acceptance: [{ claim: "The report names each reason", proof: "grep: ## Reasons in docs/audits/README.md" }], origin: "architect",
});
const refusals = (parts: Parts) =>
  lintDraftedFragment(JSON.stringify([draft(parts)]), "proposal-1", undefined, undefined, () => true)
    .filter((violation) => violation.check === "draft-ledger-evidence-missing");

/** W1-T16248 as it was filed: the record whose worker never got its five rows. */
const FIVE_ROWS: Parts = {
  title: "Record the five fix-dispatch refusal reasons and assess their cause and scope",
  design: "Read-only recon. Read the five fix-dispatch refusal rows from the W1-T13123 fix run in the ledger. Add a report " +
    "section to docs/audits/README.md with one row per refusal, including its step, time and verbatim reason.",
};

test("W1-T17106 criterion 1: the draft prompt and its schema say how a report task asks for ledger rows, in the refusal's own form", () => {
  const proposal = { id: "P-rows", summary: "count some rows", reframeHistory: [] } as unknown as Proposal;
  const prompt = inboxDraftPrompt(proposal, "- id: W1-T1\n", "run-1");
  const output = prompt.slice(prompt.indexOf("=== OUTPUT"), prompt.indexOf("=== EXAMPLE FRAGMENT START"));
  const [refusal] = refusals({ design: "Count the deps.installed ledger rows." });
  const form = /add `([^`]+)`/.exec(refusal!.message)?.[1];
  assert.match(form ?? "", /^ledger_evidence: \{steps: \[.*\], window_days: .*\}$/);
  assert.ok(output.includes(`MUST carry \`${form}\``), "the OUTPUT rules require the form the refusal names");
  assert.match(output, /`type: recon` or `type: diagnose` task that reads host ledger rows MUST carry/);

  const field = (INBOX_DRAFT_FRAGMENT_SCHEMA.items.properties as Record<string, any>).ledger_evidence;
  assert.deepEqual(Object.keys(field?.properties ?? {}).sort(), ["run_ids", "step_pattern", "steps", "window_days"]);
  // A draft that follows the schema reaches the plan with the field intact, and is not refused.
  const evidence = { steps: ["fix.round_reapply_refused"], window_days: 30 };
  const parsed = parseDraftedCandidate(["=== FRAGMENT JSON START ===",
    JSON.stringify([{ ...draft(FIVE_ROWS), ledger_evidence: evidence }]), "=== FRAGMENT JSON END ===",
    "STAMP: record the five refusal reasons"].join("\n"));
  assert.ok(parsed);
  assert.deepEqual(parseTasksFromYaml(parsed.fragmentYaml, "draft")[0]?.ledger_evidence, evidence);
  assert.deepEqual(lintDraftedFragment(parsed.fragmentYaml, "proposal-1", undefined, undefined, () => true)
    .filter((violation) => violation.check === "draft-ledger-evidence-missing"), []);
});

test("W1-T17106 criterion 2: a report draft that asks for ledger rows in other words is refused without ledger_evidence", () => {
  assert.equal(refusals(FIVE_ROWS).length, 1, "W1-T16248 as filed");
  assert.equal(refusals({ ...FIVE_ROWS, type: "diagnose" }).length, 1, "the same text on a diagnose task");
  for (const design of [
    "Record the gate reasons on the five named pull requests from the ledger.",
    "From the fleet ledger, list each latch episode's first and last hold.",
    "Read the core ledger the running daemon writes and group its errors.",
    "Count the unattributed lane entries from the live ledger.",
    "Read the gate reason for each pull request with `rmd ledger-grep`.",
  ]) assert.equal(refusals({ design }).length, 1, design);
});

test("W1-T17106 criterion 3: a report draft that only reads code about the ledger, and an implement draft, are left alone", () => {
  for (const design of [
    "Name both of its ledger steps, fix.hold_engaged and fix.hold_released, with their writers in src/lib/review.ts.",
    "Name the live ledger path as derived by ledgerPathFor in src/lib/ledger-path.ts, and its rotation and retention.",
    "Record how sweep rows reach the ledger retention registry in src/lib/ledger.ts.",
    "The run ledger is not present in this checkout, so live state must come from gh.",
  ]) assert.deepEqual(refusals({ design }), [], design);
  assert.deepEqual(refusals({ ...FIVE_ROWS, type: "implement" }), []);
});
