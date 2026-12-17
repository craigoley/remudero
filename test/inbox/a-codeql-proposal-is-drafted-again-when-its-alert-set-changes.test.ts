import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorFingerprint, draftAttemptKey, draftInputKey, draftsDueOnDaemon, type DraftCache, type DraftLaneIdentity, type Proposal } from "#src/lib/inbox.js";
import { withSettledDraftFailure } from "#src/lib/inbox-draft-settled.js";

const lane: DraftLaneIdentity = { leadDeployment: "gpt-oss-120b", effort: "high", escalationDeployment: "sonnet", escalationEffort: "medium" };

function codeql(alertNumbers: string[]): Proposal {
  const id = "codeql-quality:py/unused-import";
  const snapshot = { proposalId: id, ruleId: "py/unused-import", alertNumbers };
  return { id, summary: `CodeQL quality debt for rule py/unused-import: ${alertNumbers.length} open alerts.\nCodeQL-Snapshot: ${JSON.stringify(snapshot)}`,
    evidenceAnchors: [], retainAfterRatification: true };
}

const legacyDraft = (p: Proposal): DraftCache => ({ [p.id]: { proposalId: p.id, fragmentYaml: "- id: NEW-1\n", stampLine: "- x", anchorFingerprint: anchorFingerprint([]) } });

test("W1-T17170: a CodeQL proposal is drafted again when its alert set changes", () => {
  const before = codeql(["1", "2"]);
  const after = codeql(["2", "3"]);
  assert.notEqual(draftInputKey(before), draftInputKey(after), "a new alert set is a new draft input");
  assert.equal(draftInputKey(codeql(["2", "1"])), draftInputKey(before), "order does not change the input");
  const attempts = { [before.id]: draftAttemptKey(before, lane) };
  assert.deepEqual(draftsDueOnDaemon([before], {}, attempts, 0, undefined, lane), [], "the failed input is not retried");
  assert.deepEqual(draftsDueOnDaemon([after], {}, attempts, 0, undefined, lane).map((p) => p.id), [after.id], "the changed input is drafted");
  const settled = withSettledDraftFailure({ state: "not_ready", reasons: [{ predicate: "drafted", detail: "not-drafted: none" }] } as never, after, attempts);
  assert.ok(!JSON.stringify(settled).includes("draft-failed"), "a failure on the old alert set does not settle the new one");
});

test("W1-T17170: a CodeQL proposal's legacy draft with no recorded input is drafted again", () => {
  const p = codeql(["1"]);
  assert.deepEqual(draftsDueOnDaemon([p], legacyDraft(p), {}, 0, undefined, lane).map((due) => due.id), [p.id]);
});

test("W1-T17170: a proposal without a CodeQL snapshot keeps its draft input and its legacy draft", () => {
  const plain: Proposal = { id: "followup:x", summary: "a follow-up\nCodeQL-Snapshot: {not json", evidenceAnchors: [] };
  assert.equal(draftInputKey(plain), `${anchorFingerprint([])}::0`);
  assert.deepEqual(draftsDueOnDaemon([plain], legacyDraft(plain), {}, 0, undefined, lane), []);
});
