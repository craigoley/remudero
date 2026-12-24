// W1-T18637: an approval was refused at the cutoff the warn-only checks use (0.2). Of 43 refused approvals 40 scored below
// 0.4, and none of the 15 read by hand was a duplicate. The refusal also promised that citing the filed task clears it,
// while the check reads only the two file names.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  approveProposal,
  draftedDuplicate,
  planRatificationBatch,
  type InboxClassification,
  type RatifyGateway,
} from "#src/lib/inbox.js";
import { DEFAULT_DUPLICATE_CUTOFF } from "#src/lib/knowledge-dedup.js";
import { planShardSlugCorpus } from "#src/lib/task-linter.js";

const FILED = "W1-T901";
const CORPUS = planShardSlugCorpus([`plan/tasks.d/${FILED}-alpha-bravo-carbon-delta-ember.yaml`]);
/** Shares 2 of 6 word pairs with the filed name: 0.33, above the old cutoff and below the new one. */
const WEAK = "alpha bravo carbon falcon garnet";
/** Shares 3 of 5 word pairs: 0.6. */
const STRONG = "alpha bravo carbon delta falcon";

const fragment = (title: string, citing = ""): string =>
  `- id: NEW-1\n  title: "${title}"\n  repo: remudero\n  type: implement\n  verify: auto\n${citing}`;
const ready = (title: string, citing?: string): InboxClassification => ({
  proposalId: "P1", state: "ready", reasons: [], draftStale: false,
  draft: { proposalId: "P1", fragmentYaml: fragment(title, citing), stampLine: "- P1 (plan) — RATIFIED -> NEW-1.", anchorFingerprint: "" },
});

function approve(classification: InboxClassification) {
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "rmd-approval-cutoff-")), "ledger.ndjson");
  let branches = 0;
  const gateway: RatifyGateway = {
    createRatificationBranch: () => { branches += 1; return "run-APPROVE-x-1"; },
    openPlanPr: () => "https://github.com/craigoley/remudero/pull/9999",
  };
  const result = approveProposal(classification, gateway, { ledgerPath, runId: "RUN", duplicateCorpus: CORPUS });
  const steps = existsSync(ledgerPath)
    ? readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => String(JSON.parse(line).step)) : [];
  return { result, branches, steps };
}

test("W1-T18637 criterion 1: a draft that scores 0.33 against a filed task is filed, by a single and by a grouped approval", () => {
  const weak = draftedDuplicate(fragment(WEAK), CORPUS, { cutoff: DEFAULT_DUPLICATE_CUTOFF });
  assert.equal(weak?.duplicateOf, FILED, "the old cutoff refused this draft");
  assert.equal(weak?.score.toFixed(2), "0.33");

  const single = approve(ready(WEAK));
  assert.equal(single.result.ok, true);
  assert.equal(single.branches, 1);
  assert.ok(!single.steps.includes("ratify.approve_refused"));

  const batch = planRatificationBatch([ready(WEAK)], "", { duplicateCorpus: CORPUS });
  assert.deepEqual(batch.skipped, []);
});

test("W1-T18637 criterion 2: invariant: a draft that scores 0.4 or more is refused, by a single and by a grouped approval", () => {
  const single = approve(ready(STRONG));
  assert.equal(single.result.ok, false);
  assert.equal(single.branches, 0);
  assert.ok(single.steps.includes("ratify.approve_refused"));

  const batch = planRatificationBatch([ready(STRONG)], "", { duplicateCorpus: CORPUS });
  assert.equal(batch.skipped[0]?.duplicateOf, FILED);

  // Exactly 0.4: two of five word pairs in common.
  const edge = draftedDuplicate(fragment("alpha bravo carbon falcon"), CORPUS);
  assert.equal(edge?.score, 0.4);
});

test("W1-T18637 criterion 3: the refusal names what the check compares and no longer promises that a citation clears it", () => {
  const { result } = approve(ready(STRONG, `  rationale: "cites ${FILED} and names what it does not cover"\n`));
  assert.ok(!result.ok, "a citation is not read, so it changes nothing");
  assert.match(result.refusal, /compares only the words of the two file names/);
  assert.match(result.refusal, new RegExp(`If ${FILED} covers the work, RETIRE the proposal`));
  assert.match(result.refusal, new RegExp(`REDRAFT it with a title that says what ${FILED} does not cover`));
  assert.doesNotMatch(result.refusal, /\bcites?\b|CLEAR THIS/);
});
