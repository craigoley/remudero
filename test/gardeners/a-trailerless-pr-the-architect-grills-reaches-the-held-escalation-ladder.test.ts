import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { NEW_FINDINGS_REDESIGN_REASON, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { REDESIGN_AFTER_MS, REDESIGN_JUDGED_STEP, redesignCandidates, redesignInventory, type RedesignSources } from "#src/lib/redesign-gardener.js";
import { DEFAULT_SWEEP_POLICY, HELD_ESCALATION_SLO_MS, REDESIGN_ANSWER_MARKER, runSweep, type OpenPrView, type StrikeLadderEffects,
  type SweepDeps } from "#src/lib/sweep.js";

// W1-T15384 sends a trailerless PR whose every review round finds a new issue to the redesign Architect, and the
// Architect is told to answer GRILL with a threat model, because the PR has no task record to amend. Nothing read that
// GRILL, so the PR sat on its redesign hold for good. Here the GRILL moves the PR onto the held-escalation ladder.

const PR = 21047;
const KEY = `PR-${PR}`;
const TASK = "W1-T15005";
const PR_URL = `https://github.com/o/r/pull/${PR}`;
const CLAIM = "two concurrent writers of one lease never both commit";
const THREAT = "identity key: the lease id; single writer: the lease holder; lease on the last-read tip; locked re-read before write";
const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const MIN = 60_000;
type Row = Record<string, unknown>;

/** Three fix rounds head-0 -> head-3, each review raising a lineage key no earlier review raised. */
function newEachRound(taskId: string): Row[] {
  const finding = (head: string, key: string): Row => ({ step: "review.finding", task_id: taskId, pr_url: PR_URL, head_sha: head,
    finding_id: `${key}@${head}`, lineage_key: key, category: "race", severity: "high" });
  const rows: Row[] = [finding("head-0", "race-0")];
  for (let i = 0; i < 3; i++) {
    rows.push(
      { task_id: taskId, step: "fix.dispatch", round_id: `round-${i}`, head_sha: `head-${i}`, unmet_claims: [CLAIM] },
      { task_id: taskId, step: "fix.done", round_id: `round-${i}`, head_sha: `head-${i}`, pushed_head_sha: `head-${i + 1}`,
        fix_outcome: "FIXED", subtype: "success" },
      finding(`head-${i + 1}`, `race-${i + 1}`),
    );
  }
  return rows.map((row, index) => ({ ...row, ts: new Date(NOW - 60 * MIN + index).toISOString() }));
}

const view = (taskId: string | undefined): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId, headSha: "head-3", checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: lease writers", met: false, reason: "a new race", proof_exec: "executed_fail" }],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

const changeApproach: FixProgressJudge = async () =>
  ({ verdict: "change-approach", approach: "redesign the lease around one writer", reason: "every round found a new race" });

function fixture(taskId: string | undefined) {
  let now = NOW;
  const rows = newEachRound(taskId ?? KEY);
  const escalated: Array<{ reason: string; prNumber: number; headSha: string }> = [];
  const dispatched: unknown[] = [];
  const prompts: string[] = [];
  const ladderReads: string[] = [];
  const strikeLadder: StrikeLadderEffects = {
    readNotes: () => [], appendNote: () => true, readAuthor: async () => undefined,
    readMergeBase: async () => { ladderReads.push("merge-base"); return undefined; },
    digest: () => ({ outcome: "hold", reason: "fixture digest" }),
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/grill-ledger", runId: "grill-test", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(now).toISOString(), ...row }); },
    readTaskContractRevision: () => "contract-A",
    fixProgressJudge: changeApproach,
    arm: () => {}, close: () => {},
    escalate: (pr, reason) => { escalated.push({ reason, prNumber: pr.prNumber, headSha: pr.headSha }); },
    dispatchFix: (_pr, evidence) => { dispatched.push(evidence); },
    strikeLadder,
  };
  const pr = view(taskId);
  const sources = (answer: string): RedesignSources => ({
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    plan: () => ({ open: [], all: [], shards: new Map() }),
    readShard: () => assert.fail("a trailerless PR has no shard to read"),
    ledger: (steps: readonly string[], since: string) => rows.filter(r => steps.includes(String(r.step)) && String(r.ts) >= since),
    settled: () => new Set<string>(),
    judgeText: async (prompt: string) => { prompts.push(prompt); return answer; },
  } as unknown as RedesignSources);
  const garden = async (answer: string) => {
    const log = (step: string, fields: Row) => void rows.push({ ts: new Date(now).toISOString(), step, ...fields });
    return redesignInventory(sources(answer), { log } as never);
  };
  return {
    rows, deps, pr, escalated, dispatched, prompts, ladderReads, garden, sources,
    advance: (ms: number) => { now += ms; },
    pass: (at: OpenPrView = pr) => runSweep([at], deps, DEFAULT_SWEEP_POLICY),
    disposed: () => rows.filter(r => r.step === "sweep.disposed" && r.pr_number === PR),
  };
}

/** The redesign hold, aged past the gardener's hour: two passes, the second a review-only one as W1-T15384 drives it. */
async function heldPastTheHour(taskId: string | undefined) {
  const f = fixture(taskId);
  await f.pass();
  const hold = f.disposed().at(-1)!;
  assert.equal(hold.disposition, "refused-escalate");
  assert.ok(String(hold.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(hold.reason));
  f.advance(REDESIGN_AFTER_MS + MIN);
  await f.pass();
  assert.equal(f.dispatched.length, 0, "the redesign hold dispatches no fix round");
  return { ...f, hold: String(hold.reason) };
}

const grill = `REDESIGN: ${JSON.stringify({ verdict: "grill", reason: THREAT })}`;

describe("a trailerless PR the redesign Architect grills reaches the held-escalation ladder", () => {
  test("held trailerless PR handoff uses the PR body's Acceptance block as its contract", async () => {
    const f = await heldPastTheHour(undefined);
    const inventory = await f.garden(grill);
    assert.equal(f.prompts.length, 1);
    const [prompt] = f.prompts;
    assert.ok(prompt!.includes(`${KEY} is the case and ledger key only, never a plan task ID`));
    assert.match(prompt!, /Do not invent a W1-T ID or infer a contract from a missing task record/);
    assert.ok(prompt!.includes(`The contract is the PR body's Acceptance block at held head ${f.pr.headSha}`));
    assert.match(prompt!, /Answer GRILL/);
    assert.deepEqual(inventory.actions, []);
    const judged = f.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    assert.equal(judged.task_id, KEY);
    assert.equal(judged.head_sha, f.pr.headSha);
  });

  test("held trailerless PR remediation uses a NEW-* placeholder until rmd approve", async () => {
    const f = await heldPastTheHour(undefined);
    await f.garden(grill);
    await f.pass();
    assert.equal(f.escalated.length, 1);
    const handoffs = [f.prompts[0]!, f.escalated[0]!.reason];
    for (const handoff of handoffs) {
      assert.match(handoff, /If the operator chooses to file remediation work/);
      assert.match(handoff, /ratification candidate with a NEW-\* placeholder/);
      assert.match(handoff, /rmd approve reserves the real task ID/);
    }
    const reason = f.escalated[0]!.reason;
    assert.ok(reason.includes(`${KEY} is the case and ledger key only, never a plan task ID`));
    assert.ok(reason.includes(`The contract is the PR body's Acceptance block at held head ${f.pr.headSha}`));
    assert.match(reason, /Do not invent a W1-T ID or infer a contract from a missing task record/);
    assert.ok(reason.includes(THREAT));
    assert.equal(f.dispatched.length, 0);
  });

  test("W1-T15489 criterion 1: a GRILL for a PR-<n> candidate escalates the PR once per head, naming the PR, head and threat model", async () => {
    const f = await heldPastTheHour(undefined);
    const before = f.escalated.length;
    assert.equal(before, 0, "the redesign hold alone opens no escalation");

    const inventory = await f.garden(grill);
    assert.equal(inventory.outcomes[0]?.outcome, "grill");
    const judged = f.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    assert.equal(judged.task_id, KEY);
    assert.equal(judged.outcome, "grill");
    assert.equal(judged.reason, THREAT, "the threat model is the grill's recorded reason");
    assert.equal(judged.pr_number, PR, "the grill is recorded against the PR");
    assert.equal(judged.head_sha, "head-3", "the grill is recorded against the head it was asked about");
    assert.equal(judged.pr_url, PR_URL);

    f.advance(MIN);
    await f.pass();
    assert.equal(f.escalated.length, 1, "the next sweep opens one escalation");
    const [escalation] = f.escalated;
    assert.equal(escalation!.prNumber, PR);
    assert.match(escalation!.reason, new RegExp(`PR #${PR}`));
    assert.match(escalation!.reason, /at head head-3/);
    assert.ok(escalation!.reason.includes(THREAT), escalation!.reason);
    assert.match(escalation!.reason, /answered GRILL/);
    const row = f.disposed().at(-1)!;
    assert.equal(row.disposition, "refused-escalate");
    assert.equal(row.acted, true, "the escalation is delivered, not a bare hold");
    assert.equal(row.redesign_grill_escalation, "delivered");
    assert.equal(row.redesign_answer_signature, judged.signature);
    assert.equal(row.blocker, "escalated");
    assert.equal(f.dispatched.length, 0);

    // Once per head: later passes name the escalation and open no second one.
    f.advance(MIN);
    await f.pass();
    assert.equal(f.escalated.length, 1, "a second pass at the same head opens no second escalation");
    const deduped = f.disposed().at(-1)!;
    assert.equal(deduped.redesign_grill_escalation, "deduped");
    assert.equal(deduped.held_escalation_ladder, undefined, "the ladder waits for the held-escalation SLO");
    assert.ok(String(deduped.reason).includes(THREAT));

    // Past the held-escalation SLO, the ladder reads the escalation's own row and acts, still with no second issue.
    f.advance(HELD_ESCALATION_SLO_MS + MIN);
    await f.pass();
    assert.equal(f.escalated.length, 1);
    const laddered = f.disposed().at(-1)!;
    assert.equal(typeof laddered.held_escalation_ladder, "string", JSON.stringify(laddered));
    assert.equal(laddered.redesign_grill_escalation, "deduped");
    assert.equal(f.dispatched.length, 0);

    // The answer names itself on the hold row, but it is not new evidence: the Architect is not asked about it again.
    assert.equal(String(laddered.reason).split(REDESIGN_ANSWER_MARKER).length, 2, "the answer is appended once, never stacked");
    assert.deepEqual(redesignCandidates(f.sources(grill)), []);
  });

  test("W1-T15489 criterion 2: a task-backed hold, a superseded head's grill and an unparseable answer leave the hold", async () => {
    // A held PR with a task record keeps its routing: a grill row for its PR and head changes nothing.
    const control = await heldPastTheHour(TASK);
    await control.pass();
    const routed = control.disposed().at(-1)!;
    const backed = await heldPastTheHour(TASK);
    backed.rows.push({ ts: new Date(NOW + REDESIGN_AFTER_MS + 2 * MIN).toISOString(), step: REDESIGN_JUDGED_STEP, task_id: TASK,
      outcome: "grill", reason: THREAT, pr_number: PR, head_sha: "head-3", signature: "0123456789abcdef" });
    await backed.pass();
    const kept = backed.disposed().at(-1)!;
    assert.equal(backed.escalated.length, 0, "a task-backed hold opens no grill escalation");
    assert.equal(kept.disposition, routed.disposition);
    assert.equal(kept.reason, routed.reason, "the task-backed hold reads as it does on origin/main");
    assert.equal(kept.reason, backed.hold);
    assert.equal(kept.acted, routed.acted);
    assert.equal(kept.redesign_answer_outcome, undefined);
    assert.equal(kept.redesign_grill_escalation, undefined);

    // A grill recorded for a head the PR has since moved off changes nothing at the new head.
    const moved = await heldPastTheHour(undefined);
    await moved.garden(grill);
    const judged = moved.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    judged.head_sha = "head-2";
    await moved.pass();
    const unchanged = moved.disposed().at(-1)!;
    assert.equal(moved.escalated.length, 0, "a superseded head's grill opens no escalation");
    assert.equal(unchanged.reason, moved.hold);
    assert.equal(unchanged.redesign_answer_outcome, undefined);
    assert.equal(unchanged.redesign_grill_escalation, undefined);

    // An unparseable answer keeps the hold, and the hold's row says why.
    const garbled = await heldPastTheHour(undefined);
    const inventory = await garbled.garden("I would rather not answer in the format.");
    assert.equal(inventory.outcomes[0]?.outcome, "unparseable");
    const answer = garbled.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    assert.equal(answer.pr_number, PR);
    assert.equal(answer.head_sha, "head-3");
    for (let i = 0; i < 2; i++) {
      garbled.advance(MIN);
      await garbled.pass();
      const row = garbled.disposed().at(-1)!;
      assert.equal(garbled.escalated.length, 0, "an unparseable answer opens no escalation");
      assert.equal(row.disposition, "refused-escalate");
      assert.equal(row.acted, false);
      assert.ok(String(row.reason).startsWith(garbled.hold), "the hold stays");
      assert.match(String(row.reason), /unparseable \(no REDESIGN: line\)/, "the row says why");
      assert.equal(row.redesign_answer_outcome, "unparseable");
      assert.equal(String(row.reason).split(REDESIGN_ANSWER_MARKER).length, 2);
    }
    assert.equal(garbled.dispatched.length, 0);
  });

  test("W1-T15489 criterion 3: invariant:no-silent-hold — no hold outlives a parsed grill verdict without a row naming it", async () => {
    const f = await heldPastTheHour(undefined);
    await f.garden(grill);
    const judged = f.rows.findLast(r => r.step === REDESIGN_JUDGED_STEP)!;
    const after = f.rows.length;
    // A review-only pass may not escalate, a full pass escalates, later passes dedup, and the ladder takes the SLO.
    const passes: Array<{ actionable: boolean; advance: number }> = [
      { actionable: false, advance: MIN }, { actionable: true, advance: MIN }, { actionable: false, advance: MIN },
      { actionable: true, advance: MIN }, { actionable: true, advance: HELD_ESCALATION_SLO_MS + MIN },
    ];
    for (const { actionable, advance } of passes) {
      f.deps.actionable = () => actionable;
      f.advance(advance);
      await f.pass();
    }
    const held = f.rows.slice(after).filter(r => r.step === "sweep.disposed" && r.pr_number === PR && r.head_sha === "head-3");
    assert.equal(held.length, passes.length);
    for (const row of held) {
      assert.equal(row.redesign_answer_signature, judged.signature, `every hold row names the grill: ${JSON.stringify(row)}`);
      assert.equal(row.redesign_answer_outcome, "grill");
      assert.ok(String(row.reason).includes(THREAT), String(row.reason));
      assert.ok(["awaiting-full-pass", "delivered", "deduped"].includes(String(row.redesign_grill_escalation)), String(row.redesign_grill_escalation));
    }
    assert.deepEqual(held.map(r => r.redesign_grill_escalation), ["awaiting-full-pass", "delivered", "deduped", "deduped", "deduped"]);
    assert.equal(f.escalated.length, 1, "exactly one escalation for the head");
    assert.equal(typeof held.at(-1)!.held_escalation_ladder, "string", "past the SLO the hold is on the ladder");

    // The hold ends with its head: at a new head the old grill names nothing and the PR is judged afresh.
    f.deps.actionable = () => true;
    f.advance(MIN);
    await f.pass({ ...f.pr, headSha: "head-4" });
    const next = f.disposed().at(-1)!;
    assert.equal(next.head_sha, "head-4");
    assert.equal(next.redesign_answer_outcome, undefined);
    assert.equal(next.redesign_grill_escalation, undefined);
    assert.equal(f.escalated.length, 1);
  });
});
