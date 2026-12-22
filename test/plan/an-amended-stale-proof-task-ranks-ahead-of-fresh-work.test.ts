// W1-T17657. On 2026-12-21, 20 stale-proof tasks had "merged amendments" and waited behind 2,146 fresh tasks. Those
// amendments only added a pointer comment, so their proofs were unchanged and a rebuild would be refused the same way.
// An amendment that REPLACES the proof now expedites its task, and the triage's plan_amendment_pr action writes the
// opener's verified W1-T10355 proposal as that replacement. These cases drive the real candidate builders, the real
// writer and the real plan loader's expedite reading.
import assert from "node:assert/strict";
import { test } from "node:test";
import { declaredExpediteReason } from "#src/lib/drain.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import {
  commentOnlyStaleProofCandidates,
  draftRefusalAmendment,
  STALE_PROOF_AMENDMENT_STEP,
  STALE_PROOF_EXPEDITE_REASON,
  triageAmendmentCandidate,
  verifiedProofProposal,
  type RefusalAmendmentIo,
} from "#src/lib/refusal-amendment.js";

const TASK_ID = "W1-T9917657";
const OLD_PROOF = "unit test: the old title already passes";
const NEW_PROOF = "unit test: the new behaviour holds after the change";
const HEAD = "d".repeat(40);

const SHARD = [
  `- id: ${TASK_ID}`,
  "  title: a fixture task",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: medium",
  "  status: queued",
  "  files: [src/x.ts]",
  "  acceptance:",
  "    - claim: the feature holds",
  `      proof: "${OLD_PROOF}"`,
  "",
].join("\n");

function recordingIo(text = SHARD): { io: RefusalAmendmentIo; opened: Array<Parameters<RefusalAmendmentIo["openAmendmentPr"]>[0]> } {
  const opened: Array<Parameters<RefusalAmendmentIo["openAmendmentPr"]>[0]> = [];
  return {
    opened,
    io: {
      readShard: () => ({ relPath: `plan/tasks.d/${TASK_ID}-a-fixture-task.yaml`, text }),
      probeExisting: () => undefined,
      openAmendmentPr: (input) => (opened.push(input), { prUrl: "https://example.invalid/pull/3" }),
      nowIso: () => "2026-12-21T20:00:00.000Z",
    },
  };
}

/** The task the amended shard loads as, through the plan's own parser. */
const amendedTask = (text: string) => parseTasksFromYaml(text, "fixture").find((t) => t.id === TASK_ID)!;

const proposalRow = (extra: Record<string, unknown> = {}) => ({
  ts: "2026-12-21T19:59:00.000Z", run_id: `${TASK_ID}-1`, step: STALE_PROOF_AMENDMENT_STEP, task_id: TASK_ID,
  branch: `run-${TASK_ID}-1`, head_sha: HEAD, proof: OLD_PROOF, proposed_proof: NEW_PROOF, ...extra,
});

const ESCALATION = { taskId: TASK_ID, runId: `${TASK_ID}-1`, headSha: HEAD,
  summary: `${TASK_ID}: a filed proof already passes at the merge base, so branch run-${TASK_ID}-1 cannot open a PR`,
  detail: "The run pushed branch ..." };

/** What the triage runtime builds from the rows its evidence step read. The runtime wiring itself is pinned in
 *  test/an-escalation-is-triaged-before-it-reaches-the-operator.test.ts. */
const triagedCandidate = (rows: Record<string, unknown>[]) =>
  triageAmendmentCandidate(ESCALATION, verifiedProofProposal(rows, TASK_ID, ESCALATION.headSha));

test("W1-T17657 criterion 1: a stale-proof amendment writes an expedite reason on the record", async () => {
  const [candidate] = commentOnlyStaleProofCandidates([proposalRow({ comment_only: true })], Date.parse("2026-12-21T20:00:00.000Z"));
  const { io, opened } = recordingIo();
  assert.equal((await draftRefusalAmendment(candidate!, io)).outcome, "drafted");
  const task = amendedTask(opened[0]!.amendedText);
  assert.equal(declaredExpediteReason(task), STALE_PROOF_EXPEDITE_REASON, "the dispatch expedite lane reads the reason");
  assert.equal(task.acceptance?.[0]?.proof, NEW_PROOF);

  // A reason someone already wrote is kept, never overwritten.
  const declared = SHARD.replace("  status: queued", '  expedite: "operator asked"\n  status: queued');
  const kept = recordingIo(declared);
  await draftRefusalAmendment(candidate!, kept.io);
  assert.equal(declaredExpediteReason(amendedTask(kept.opened[0]!.amendedText)), "operator asked");
  assert.equal(kept.opened[0]!.amendedText.split("\n").filter((l) => /^\s*expedite:/.test(l)).length, 1);
});

test("W1-T17657 criterion 2: the triage amendment replaces the proof with the verified proposal", async () => {
  const rows = [proposalRow({ head_sha: "e".repeat(40), proposed_proof: "unit test: an older head's proposal" }), proposalRow()];
  const candidate = triagedCandidate(rows);
  assert.deepEqual(candidate.proofReplacement,
    { oldProof: OLD_PROOF, newProof: NEW_PROOF, branch: `run-${TASK_ID}-1`, headSha: HEAD }, "the proposal for the escalated head");
  const { io, opened } = recordingIo();
  assert.equal((await draftRefusalAmendment(candidate, io)).outcome, "drafted");
  const task = amendedTask(opened[0]!.amendedText);
  assert.equal(task.acceptance?.[0]?.proof, NEW_PROOF, "the proof itself is replaced, not pointed at");
  assert.equal(declaredExpediteReason(task), STALE_PROOF_EXPEDITE_REASON);
  assert.doesNotMatch(opened[0]!.title, /comment-only/);

  // A comment-only row is the refusal-amendment pass's own, never the triage's.
  assert.equal(triagedCandidate([proposalRow({ comment_only: true })]).proofReplacement, undefined);
});

test("W1-T17657 invariant: a pointer-only amendment is unchanged", async () => {
  // No verified proposal for this head: the triage writes the pointer comment it always wrote.
  const candidate = triagedCandidate([proposalRow({ head_sha: "f".repeat(40) })]);
  assert.equal(candidate.proofReplacement, undefined);
  assert.deepEqual(candidate.refusals, [{ criterion: 1, refusalClass: "proof-unexecutable-at-head", detail: ESCALATION.summary }]);
  const { io, opened } = recordingIo();
  assert.equal((await draftRefusalAmendment(candidate, io)).outcome, "drafted");
  const text = opened[0]!.amendedText;
  const task = amendedTask(text);
  assert.equal(task.acceptance?.[0]?.proof, OLD_PROOF, "the proof is not edited");
  assert.equal(declaredExpediteReason(task), "", "no expedite line is written");
  const added = text.split("\n").filter((line) => !SHARD.split("\n").includes(line));
  assert.ok(added.length > 0 && added.every((line) => /^\s*#/.test(line)), "only comment lines are added");
});
