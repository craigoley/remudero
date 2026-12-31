// W1-T19974: from 03:40Z on 2026-12-29 six `retro-proposal:` findings waited behind about 860 `followup:` ones, because the
// draft queue was ordered by id. None was drafted in 21 hours, and none ever would have been.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DAEMON_DRAFT_BATCH_CAP, draftAttemptKey, draftsDueOnDaemon, type DraftAttemptCache, type Proposal } from "#src/lib/inbox.js";

const finding = (id: string): Proposal => ({ id, summary: `finding ${id}`, evidenceAnchors: [] });
const waiting = (kind: string, count: number): Proposal[] =>
  Array.from({ length: count }, (_, i) => finding(`${kind}:${String(i).padStart(3, "0")}`));

/** Runs one batch after another, as the daemon does: each clean draft leaves a receipt with its time. */
function drain(proposals: Proposal[], batches: number, receipts: Record<string, unknown>[] = []): string[][] {
  const attempts: DraftAttemptCache = {};
  const context = { isRatified: () => false, grepAnchorTrue: () => true, openProposalIds: new Set<string>(), draftLedgerRows: receipts };
  return Array.from({ length: batches }, (_, batch) => {
    const due = draftsDueOnDaemon(proposals, {}, attempts, DAEMON_DRAFT_BATCH_CAP, context);
    for (const proposal of due) {
      attempts[proposal.id] = draftAttemptKey(proposal);
      receipts.push({ step: "inbox.drafted", lint_clean: true, proposal_id: proposal.id, draft_input_key: "drafted",
        ts: `2026-12-30T${String(batch).padStart(2, "0")}:00:00.000Z` });
    }
    return due.map(({ id }) => id);
  });
}

test("W1-T19974 criterion 1: a finding of a small kind is drafted in the first batch although hundreds of another kind wait", () => {
  const [first] = drain([...waiting("followup", 860), ...waiting("retro-proposal", 6)], 1);
  assert.ok(first!.includes("retro-proposal:000"), first!.join(", "));
  assert.equal(first!.length, DAEMON_DRAFT_BATCH_CAP);
});

test("W1-T19974 criterion 2: with more kinds than places in a batch, the kind that waited longest goes first", () => {
  const kinds = ["adoption", "codeql-quality", "followup", "proof-debt", "retro-proposal", "skill-draft", "verify-human-automate"];
  const batches = drain(kinds.flatMap((kind) => waiting(kind, 20)), 3);
  assert.deepEqual(new Set(batches.flat().map((id) => id.split(":")[0])), new Set(kinds));
});

test("a kind's own findings keep their order, and one kind alone fills the batch", () => {
  assert.deepEqual(drain(waiting("followup", 5), 2), [["followup:000", "followup:001", "followup:002"], ["followup:003", "followup:004"]]);
});
