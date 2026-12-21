import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";

import { taskContractRevision, taskSemanticRevision } from "#src/lib/escalate.js";
import { FIX_PROGRESS_REDESIGN_SITE, NEW_FINDINGS_REDESIGN_REASON, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { CONTRACT_AMENDED_REFRESH_STEP, DEFAULT_SWEEP_POLICY, runSweep, UPDATE_BRANCH_HELD_BY_REVIEW, type OpenPrView, type SweepDeps,
  type UpdateBranchOutcome } from "#src/lib/sweep.js";

// Core #22474 was held at 10:18Z because its round drew a new finding. Its record gained `ledger_evidence` at 10:37Z, the
// answer the hold asked for, and at 11:20Z the sweep was still writing the same hold: it read no revision. 39 pull
// requests were held for this reason in two weeks and none was released by its amendment. The row shapes below are those
// rows' own (2026-12-16): the hold rows carry no revision, the ruling carries the contract's, and only the round's
// fix.needs_design row, at the head before, carries the design's.

const TASK = "W1-T15941";
const PR = 22474;
const URL = `https://github.com/o/remudero/pull/${PR}`;
const ROUND_HEAD = "44b66907".padEnd(40, "0");
const HEAD = "045bfee3".padEnd(40, "0");
/** W1-T17639: the hold needs two new-finding rounds, so the history starts one round earlier, at FIRST_HEAD. */
const FIRST_HEAD = "1f2a3b4c".padEnd(40, "0");
const NOW = Date.now();
const MIN = 60_000;
const CLAIM = "the report groups the rows by reason and counts each group";
const PROOF = "grep: COUNTS-BY-REASON in docs/recon/report.md";
type Row = Record<string, unknown>;
type RecordEdit = { files?: string[]; claim?: string; design?: string; amendment?: string; ledgerEvidence?: string };

/** The record as the plan loader reads it, so every revision below is one the daemon would compute. */
const record = (edit: RecordEdit = {}) => parseTasksFromYaml([
  `- id: ${TASK}`, "  title: report which failure still recurs", "  repo: remudero", "  depends_on: []", "  type: recon",
  "  verify: auto", "  risk: low", "  status: queued", "  attempts: 0", `  files: ${JSON.stringify(edit.files ?? ["docs/recon/report.md"])}`,
  "  acceptance:", `    - claim: ${JSON.stringify(edit.claim ?? CLAIM)}`, `      proof: ${JSON.stringify(PROOF)}`,
  `  design: ${JSON.stringify(edit.design ?? "count the rows the ledger holds")}`,
  ...(edit.amendment === undefined ? [] : [`  amendment: ${JSON.stringify(edit.amendment)}`]),
  ...(edit.ledgerEvidence === undefined ? [] : [`  ledger_evidence: ${edit.ledgerEvidence}`]),
].join("\n") + "\n", "fixture.yaml")[0]!;
const EVIDENCE = "{steps: [ops.catalog.read_failed], window_days: 7}";
const AMENDMENTS: Array<[string, RecordEdit]> = [
  ["files", { files: ["docs/recon/report.md", "docs/recon/rows.md"] }], ["criteria", { claim: `${CLAIM} over seven days` }],
  ["design", { design: "count the rows the daemon staged" }], ["amendment", { amendment: "the rows are staged for the worker" }],
];

const changeApproach: FixProgressJudge = async () =>
  ({ verdict: "change-approach", approach: "have the rows staged first", reason: "the round drew a finding no earlier round had" });
const holdReason = `${NEW_FINDINGS_REDESIGN_REASON} — 2 round(s) each raised a review finding no earlier round had; the judge's approach: x (y)`;

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: PR, prUrl: URL, taskId: TASK, headSha: HEAD, checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: PROOF, met: false, reason: "the table has no rows", proof_exec: "executed_fail" }],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(), ...over,
});

/** Two fix rounds FIRST_HEAD -> ROUND_HEAD -> HEAD and the review of each head; each later review raises a finding no
 *  earlier one did (W1-T17639: one such round no longer holds). */
function round(pr = PR, url = URL, revisions = true, rounds: 1 | 2 = 2): Row[] {
  const held = record();
  const contract = taskContractRevision(held);
  const finding = (head: string, key: string): Row => ({ step: "review.finding", task_id: TASK, pr_url: url, head_sha: head,
    finding_id: `${key}@${head}`, lineage_key: key, category: "proof", severity: "high" });
  const common = { task_id: TASK, lane: "sweep-fix", pr_number: pr, head_sha: ROUND_HEAD, read_head_sha: ROUND_HEAD };
  const first = { task_id: TASK, lane: "sweep-fix", pr_number: pr, head_sha: FIRST_HEAD, read_head_sha: FIRST_HEAD };
  return [
    ...(rounds === 2 ? [finding(FIRST_HEAD, "missing-report"),
      { ...first, step: "fix.dispatch", round_id: "round-first", repair_pr_url: url, unmet_claims: [CLAIM] },
      { ...first, step: "fix.done", round_id: "round-first", repair_pr_url: url, pushed_head_sha: ROUND_HEAD, fix_outcome: "FIXED",
        subtype: "success" }] : []),
    finding(ROUND_HEAD, "empty-table"),
    { task_id: TASK, step: "fix.progress_judged", pr_number: pr, head_sha: ROUND_HEAD, site: "fix-strike", verdict: "continue",
      reason: "first round", ...(revisions ? { contract_revision: contract } : {}) },
    { ...common, step: "fix.dispatch", round_id: "round-0", repair_pr_url: url, unmet_claims: [CLAIM] },
    { ...common, step: "fix.needs_design", reason: "the rows are not readable here", covers_criteria: [CLAIM], covers_checks: [],
      needs_design_kind: "design", needs_design_remedy: "escalate", kept_head_sha: HEAD,
      ...(revisions ? { read_contract_revision: contract, contract_revision: contract, task_semantic_revision: taskSemanticRevision(held) } : {}) },
    { ...common, step: "fix.done", round_id: "round-0", repair_pr_url: url, pushed_head_sha: HEAD, fix_outcome: "NEEDS_DESIGN", subtype: "success" },
    finding(HEAD, "keyword-only-proof"),
  ].map((row, index) => ({ ts: new Date(NOW - 60 * MIN + index).toISOString(), ...row }));
}

/** The hold as origin/main's sweep writes it: the ruling, then a hold row that names no revision. */
const unstampedHold = (contract?: string): Row[] => [
  { step: "fix.progress_judged", task_id: TASK, pr_number: PR, head_sha: HEAD, site: "fix-strike", verdict: "change-approach",
    approach: "x", reason: "y", ...(contract === undefined ? {} : { contract_revision: contract }) },
  { step: "sweep.disposed", task_id: TASK, pr_number: PR, pr_url: URL, disposition: "refused-escalate", blocker: "escalated",
    acted: false, reason: holdReason, stand_down_reason: holdReason, head_sha: HEAD, spent: false },
].map((row, index) => ({ ts: new Date(NOW - 30 * MIN + index).toISOString(), ...row }));

function fixture(rows: Row[], outcomes: Array<UpdateBranchOutcome | Error> = []) {
  let now = NOW;
  const state = { task: record(), refreshed: [] as string[], dispatched: 0, escalated: [] as string[],
    judge: changeApproach };
  const deps: SweepDeps = {
    ledgerPath: "/unused/new-findings-hold-ledger", runId: "DAEMON-1797412459377", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(now).toISOString(), ...row }); },
    fixProgressJudge: (input) => state.judge(input),
    readTaskContractRevision: (id) => id === TASK ? taskContractRevision(state.task) : undefined,
    readTaskSemanticRevision: (id) => id === TASK ? taskSemanticRevision(state.task) : undefined,
    updateBranch: async (pr) => {
      state.refreshed.push(`${pr.prNumber}@${pr.headSha}`);
      const outcome = outcomes.shift() ?? "updated";
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    arm: () => {}, close: () => {},
    escalate: (_pr, reason) => { state.escalated.push(reason); },
    dispatchFix: () => { state.dispatched++; },
  };
  return { rows, deps, state, advance: (ms: number) => { now += ms; }, now: () => now,
    pass: (prs: OpenPrView[] = [view()], over: Partial<SweepDeps> = {}) => runSweep(prs, { ...deps, ...over }, DEFAULT_SWEEP_POLICY),
    disposed: (pr = PR) => rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === pr)!,
    refreshes: () => rows.filter(row => row.step === CONTRACT_AMENDED_REFRESH_STEP) };
}

/** The hold, ruled by this sweep's own judge and written by its own writer. */
async function ruled() {
  const f = fixture(round());
  await f.pass();
  const hold = f.disposed();
  assert.equal(hold.disposition, "refused-escalate");
  assert.ok(String(hold.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(hold.reason));
  assert.deepEqual([f.state.refreshed.length, f.state.dispatched], [0, 0]);
  return f;
}
const assertStillHeld = (f: ReturnType<typeof fixture>, what: string, pr = PR) => {
  assert.equal(f.disposed(pr).disposition, "refused-escalate", what);
  assert.ok(String(f.disposed(pr).reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), `${what}: ${String(f.disposed(pr).reason)}`);
  assert.equal(f.state.dispatched, 0, `${what}: no fix at the held head`);
};

describe("a pull request held on new findings each round is released when its task record is amended", () => {
  test("W1-T17081 criterion 1: an amended record takes main once and no fix is dispatched at the old head", async () => {
    for (const [what, edit] of AMENDMENTS) {
      const f = await ruled();
      const before = [taskContractRevision(record()), taskSemanticRevision(record())];
      const hold = f.disposed();
      f.state.task = record(edit);
      const after = [taskContractRevision(f.state.task), taskSemanticRevision(f.state.task)];
      assert.notDeepEqual(after, before);
      await f.pass();
      assert.deepEqual(f.state.refreshed, [`${PR}@${HEAD}`], `${what}: main is taken into the branch`);
      assertStillHeld(f, what);
      assert.deepEqual([hold.progress_contract_revision, hold.progress_task_semantic_revision], before,
        `${what}: the hold's own row recorded both revisions it stands on`);
      assert.equal(f.disposed().acted, true);
      assert.match(String(f.disposed().stand_down_reason), /amended .* took main into the branch \(updated\)/);
      const receipt = f.refreshes()[0]!;
      assert.deepEqual([receipt.escalated_under, receipt.escalated_under_semantic], before);
      assert.deepEqual([receipt.contract_revision, receipt.task_semantic_revision, receipt.outcome], [...after, "updated"]);
      // A snapshot read before GitHub moved the head still shows the old one: it is neither updated again nor worked on.
      await f.pass();
      assert.equal(f.state.refreshed.length, 1, `${what}: once`);
      assertStillHeld(f, `${what}: a stale snapshot`);
      assert.deepEqual(f.state.escalated, []);
      // The hold is the old head's alone: the head the update made takes the next round.
      f.state.judge = async () => ({ verdict: "continue", reason: "the record was amended" });
      await f.pass([view({ headSha: "9".repeat(40) })]);
      assert.equal(f.state.dispatched, 1, `${what}: the next round runs at the new head`);
      assert.equal(f.state.refreshed.length, 1);
    }
  });

  test("W1-T17081 criterion 1: a hold the fix rung wrote is released the same way", async () => {
    const contract = taskContractRevision(record());
    const f = fixture([...round(), { step: "fix.stood_down", task_id: TASK, lane: "sweep-fix", pr_number: PR, read_head_sha: HEAD,
      read_contract_revision: contract, site: FIX_PROGRESS_REDESIGN_SITE, repair_pr_url: URL, head_sha: HEAD, reason: holdReason }]);
    await f.pass();
    assert.equal(f.state.refreshed.length, 0);
    assertStillHeld(f, "the rung's hold, unamended");
    f.state.task = record({ files: ["docs/recon/report.md", "docs/recon/rows.md"] });
    await f.pass();
    assert.equal(f.state.refreshed.length, 1);
    assert.equal(f.refreshes()[0]!.escalated_under, contract);
    assertStillHeld(f, "the rung's hold, amended");
  });

  test("W1-T17081 criterion 2: ledger_evidence is part of the semantic revision, and a record without it keeps its digest", async () => {
    const digest = (value: unknown) => `narrative-v1:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
    for (const edit of [{}, { amendment: "narrow it" }, { design: "" }] as RecordEdit[]) {
      const task = record(edit);
      assert.equal(task.ledger_evidence, undefined);
      assert.equal(taskSemanticRevision(task), digest({ design: task.design ?? "", amendment: task.amendment ?? "" }));
    }
    assert.equal(taskSemanticRevision({}), "narrative-v1:2f21650e4815ec6b3803fea6e6ddc91b17d4384919daba97191de696f9202ace");
    const revisions = [record(), record({ ledgerEvidence: EVIDENCE }), record({ ledgerEvidence: EVIDENCE.replace("7", "14") }),
      record({ ledgerEvidence: EVIDENCE.replace("read_failed", "read") })].map(taskSemanticRevision);
    assert.equal(new Set(revisions).size, 4, "adding and changing it are both amendments");
    assert.equal(taskSemanticRevision(record({ ledgerEvidence: EVIDENCE })), revisions[1], "the same rows give the same revision");
    assert.equal(taskContractRevision(record({ ledgerEvidence: EVIDENCE })), taskContractRevision(record()),
      "the contract revision does not see it, so only the semantic one can release");

    const f = await ruled();
    f.state.task = record({ ledgerEvidence: EVIDENCE });
    await f.pass();
    assert.equal(f.state.refreshed.length, 1, "adding it releases the hold");
    const g = fixture(round());
    g.state.task = record({ ledgerEvidence: EVIDENCE });
    g.rows.splice(0, g.rows.length, ...g.rows.map(row => row.task_semantic_revision === undefined ? row
      : { ...row, task_semantic_revision: taskSemanticRevision(g.state.task) }));
    await g.pass();
    await g.pass();
    assert.equal(g.state.refreshed.length, 0, "a record that already had it is not an amendment");
    g.state.task = record({ ledgerEvidence: EVIDENCE.replace("7", "14") });
    await g.pass();
    assert.equal(g.state.refreshed.length, 1, "changing it releases the hold");
    assertStillHeld(g, "changed ledger_evidence");
  });

  test("W1-T17081 criterion 3: a hold whose rows name no revision stands on the newest one an earlier round recorded", async () => {
    // #22474's rows: unstamped holds, an unchanged contract, the design's revision only at the head before.
    const contract = taskContractRevision(record());
    const f = fixture([...round(), ...unstampedHold(contract)]);
    f.state.task = record({ ledgerEvidence: EVIDENCE });
    await f.pass();
    assert.deepEqual(f.state.refreshed, [`${PR}@${HEAD}`]);
    assert.equal(f.refreshes()[0]!.escalated_under_semantic, taskSemanticRevision(record()));
    assertStillHeld(f, "#22474");

    // The ruling reads the record after the round ended, so an amendment between the two is still one.
    const between = record({ claim: `${CLAIM} over seven days` });
    const g = fixture([...round(), ...unstampedHold(taskContractRevision(between))]);
    g.state.task = between;
    await g.pass();
    assert.equal(g.state.refreshed.length, 1);
    assert.equal(g.refreshes()[0]!.escalated_under, contract, "compared with the round's revision, not the ruling's");

    // A release the branch took is newer than the round: the same amendment does not release the next head again.
    const next = "8".repeat(40);
    f.rows.push(...unstampedHold(contract).map(row => ({ ...row, head_sha: next })));
    await f.pass([view({ headSha: next })]);
    assert.equal(f.state.refreshed.length, 1, "the new head already works on the amended record");
    f.state.task = record({ ledgerEvidence: EVIDENCE, amendment: "and name the window" });
    await f.pass([view({ headSha: next })]);
    assert.deepEqual(f.state.refreshed, [`${PR}@${HEAD}`, `${PR}@${next}`], "a later amendment does");

    // With none recorded there is nothing to compare: the current record is adopted, and only a later change releases.
    const h = fixture([...round(PR, URL, false), ...unstampedHold()]);
    h.state.task = record({ design: "a design no row can be compared with" });
    await h.pass();
    assert.equal(h.state.refreshed.length, 0);
    assert.deepEqual([h.disposed().progress_contract_revision, h.disposed().progress_task_semantic_revision],
      [taskContractRevision(h.state.task), taskSemanticRevision(h.state.task)], "adopted on the hold's own row");
    h.state.task = record({ design: "a second design" });
    await h.pass();
    assert.equal(h.state.refreshed.length, 1);

    // An ops scope refresh writes the release's step with a digest of its amendment, which is no task revision.
    const scope = fixture([...round(), ...unstampedHold(contract), { step: CONTRACT_AMENDED_REFRESH_STEP, task_id: TASK, pr_number: PR,
      head_sha: HEAD, contract_revision: "b".repeat(64), outcome: "updated" }]);
    await scope.pass();
    assert.equal(scope.state.refreshed.length, 0, "an unchanged record is not released by it");
    assertStillHeld(scope, "after an ops scope refresh");
  });

  test("W1-T17081 criterion 4: an unchanged, unreadable or foreign record releases nothing", async () => {
    const unchanged = await ruled();
    for (let pass = 0; pass < 3; pass++) await unchanged.pass();
    assert.equal(unchanged.state.refreshed.length, 0);
    assertStillHeld(unchanged, "unchanged");

    const amended = record({ design: "another design", files: ["docs/recon/other.md"] });
    const boom = () => { throw new Error("ops catalog unreadable"); };
    for (const [what, over] of [["absent", { readTaskContractRevision: () => undefined, readTaskSemanticRevision: () => undefined }],
      ["contract throws", { readTaskContractRevision: boom }], ["semantic throws", { readTaskSemanticRevision: boom }]] as const) {
      const f = await ruled();
      f.state.task = amended;
      await f.pass(undefined, over);
      assert.equal(f.state.refreshed.length, 0, what);
      assertStillHeld(f, what);
      assert.equal(f.disposed().redesign_hold_record_unreadable, what === "absent" ? undefined : "Error: ops catalog unreadable", what);
      await f.pass();
      assert.equal(f.state.refreshed.length, 1, `${what}: the hold still stands on the round's revisions once the record reads`);
    }

    // Another task's or another pull request's revisions are not this hold's.
    const f = fixture([...round(PR, URL, false), ...unstampedHold(),
      { step: "fix.needs_design", task_id: "W1-T9999", pr_number: PR, head_sha: ROUND_HEAD, contract_revision: "c".repeat(64) },
      { step: "fix.needs_design", task_id: TASK, pr_number: 9, head_sha: ROUND_HEAD, contract_revision: "d".repeat(64) }]);
    await f.pass();
    assert.equal(f.state.refreshed.length, 0);
    assertStillHeld(f, "foreign rows");
  });

  test("W1-T17081 criterion 4: an amendment is tried once per head and revision, one held head a pass", async () => {
    for (const outcome of ["conflict", "error", "up-to-date", "head-moved", new Error("HTTP 502")] as const) {
      const f = await ruled();
      f.state.task = record({ design: "another design" });
      const tried = fixture(f.rows, [outcome]);
      tried.state.task = f.state.task;
      for (let pass = 0; pass < 3; pass++) await tried.pass();
      assert.equal(tried.state.refreshed.length, 1, `${String(outcome)}: not retried each pass`);
      assertStillHeld(tried, String(outcome));
      assert.equal(tried.refreshes().length, 1);
      tried.state.task = record({ design: "a third design" });
      await tried.pass();
      assert.equal(tried.state.refreshed.length, 2, `${String(outcome)}: a further amendment is tried`);
    }

    // A press a live review held asked GitHub for nothing, and a light pass has no press: neither spends the release.
    const waiting = fixture((await ruled()).rows, [UPDATE_BRANCH_HELD_BY_REVIEW, "updated"]);
    waiting.state.task = record({ files: ["docs/recon/other.md"] });
    await waiting.pass(undefined, { updateBranch: undefined, actionable: () => false });
    assert.equal(waiting.state.refreshed.length, 0);
    assert.match(String(waiting.disposed().stand_down_reason), /deferred to full sweep/);
    await waiting.pass(undefined, { dryRun: true });
    assert.equal(waiting.state.refreshed.length, 0);
    await waiting.pass();
    assert.match(String(waiting.disposed().stand_down_reason), /a live review holds this head/);
    assert.equal(waiting.disposed().acted, false);
    await waiting.pass();
    assert.deepEqual([waiting.state.refreshed.length, waiting.disposed().acted], [2, true]);
    await waiting.pass();
    assert.equal(waiting.state.refreshed.length, 2);
    assertStillHeld(waiting, "after a held press");

    // Every release re-runs a head's CI, so heads amended together take main one pass at a time.
    const other = { prNumber: 22475, prUrl: "https://github.com/o/remudero/pull/22475" };
    const two = fixture([...round(), ...round(other.prNumber, other.prUrl)]);
    const prs = () => [view(), view(other)];
    await two.pass(prs());
    two.state.task = record({ design: "another design" });
    for (const released of [1, 2, 2]) {
      await two.pass(prs());
      assert.equal(two.state.refreshed.length, released);
      for (const number of [PR, other.prNumber]) assertStillHeld(two, `paced, ${released} released`, number);
    }
    assert.equal(new Set(two.state.refreshed).size, 2);
  });

  test("W1-T17081 criterion 4: the hold's reason is unchanged and a refusal or GRILL still climbs the ladder", async () => {
    const f = await ruled();
    const reason = f.disposed().reason;
    await f.pass();
    // The redesign gardener signs this text as its evidence, so a changed reason would ask the Architect again.
    assert.equal(f.disposed().reason, reason);
    for (const outcome of ["refused", "grill"]) {
      const held = fixture([...f.rows, { ts: new Date(NOW).toISOString(), step: "redesign.judged", task_id: TASK, outcome,
        reason: "no edit of this record answers the finding", held_heads: [HEAD], signature: "0123456789abcdef" }]);
      held.advance(MIN);
      await held.pass();
      assert.equal(held.state.escalated.length, 1, `${outcome}: an unchanged record still reaches a person`);
      assert.equal(held.disposed().redesign_grill_escalation, "delivered");
      assert.equal(held.disposed().progress_contract_revision, taskContractRevision(record()), "its rows keep the revisions too");
      assert.equal(held.state.refreshed.length, 0);
      held.state.task = record({ design: "a person's design" });
      await held.pass();
      assert.equal(held.state.refreshed.length, 1, `${outcome}: a person's amendment releases it`);
      assert.equal(held.state.escalated.length, 1);
      assert.equal(held.disposed().reason, reason);
      assertStillHeld(held, outcome);
    }
  });
});

test("W1-T17639 criterion 1: a sweep whose only new-finding round is one dispatches the judge's approach, not the redesign hold", async () => {
  const f = fixture(round(PR, URL, true, 1));
  await f.pass();
  assert.notEqual(f.disposed().disposition, "refused-escalate", String(f.disposed().reason));
  assert.ok(!String(f.disposed().reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(f.disposed().reason));
  assert.equal(f.state.dispatched, 1, "the change-approach round is dispatched");
});
