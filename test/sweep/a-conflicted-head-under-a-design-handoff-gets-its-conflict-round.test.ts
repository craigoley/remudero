// W1-T13953: a pull request sat conflicted for 16 hours because its task record had been amended under a design handoff.
// The sweep answered the amendment with update-branch, GitHub cannot merge a conflicted head, and no conflict round ran.
// These tests pin the conflict round for such a head, how the amendment is adopted after it, and how each wait ends.
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import {
  CONTRACT_AMENDED_REFRESH_STEP, MERGEABILITY_UNKNOWN_WAIT_BACKSTOP, conflictRoundHeldHead, runSweep, withInheritedMergeState,
  type FixDispatchEvidence, type OpenPrView, type SweepDeps, type UpdateBranchOutcome,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
type Amended = "contract" | "narrative" | "both";
const TASK = "W1-T13953", PR = 19655, PR_URL = `https://github.com/o/r/pull/${PR}`;
const HELD = "3ddaee544d2f1f0d9a3c6b1e7f1a2b3c4d5e6f70", PUSHED = "80aa617193a03c2fdc244b6e4f1e328e650cc4d0";
const ADOPTED = "90aa617193a03c2fdc244b6e4f1e328e650cc4d1", MAIN = "a1".repeat(20), NEXT_MAIN = "b2".repeat(20);
const NARRATIVE_A = `narrative-v1:${"a".repeat(64)}`, NARRATIVE_B = `narrative-v1:${"b".repeat(64)}`;
const FILES = [{ path: "src/lib/example.ts", oursDeleted: 0, theirsDeleted: 2 }];
const EVIDENCE = { files: FILES, oursLog: "branch changes", theirsLog: "main changes" };
const CONFLICTED: Partial<OpenPrView> = { mergeState: "dirty", mergeConflict: EVIDENCE };

/** A pull request whose own conflict round asked a design question at HELD, and whose task record was then amended. */
function fixture(t: TestContext, amended: Amended | "no" = "both", answer: UpdateBranchOutcome = "conflict") {
  const now = systemClock.now(), at = (ms: number) => new Date(now + ms).toISOString();
  const ledgerPath = join(ownedFixtureDir(t, "conflict-under-amended-handoff").dir, "ledger.ndjson");
  const append = (...rows: Row[]) => appendFileSync(ledgerPath, rows.map(row => JSON.stringify(row) + "\n").join(""));
  const actor = { task_id: TASK, host: "fixture-host", actor_pid: 777 };
  // A round the sweep waits for writes its rows under the sweep's own run, before the sweep's disposition row.
  const round = (id: string, head: string, outcome: Row) => {
    const own = { ...actor, run_id: id, round_id: `${id}:1`, head_sha: head, repair_pr_url: PR_URL };
    return [{ ...own, step: "fix.dispatch", ts: at(-3000), mode: "merge-conflict" },
      { ...own, step: "fix.done", ts: at(-1000), subtype: "success", ...outcome }];
  };
  const [start, done] = round("DESIGN-ROUND", HELD, { fix_outcome: "NEEDS_DESIGN" });
  writeFileSync(ledgerPath, "");
  append({ step: "sweep.disposed", ts: at(-4000), run_id: "EARLIER-SWEEP", task_id: TASK, pr_number: PR, head_sha: HELD,
    disposition: "conflicted", acted: true }, start!, { ...actor, step: "fix.needs_design", ts: at(-2000), run_id: "DESIGN-ROUND", head_sha: HELD,
    reason: "choose where the reader lives", contract_revision: "contract-A", task_semantic_revision: NARRATIVE_A }, done!);
  const seen = { rounds: [] as Array<{ head: string; evidence: FixDispatchEvidence }>, updates: [] as string[], escalations: [] as string[] };
  const state = { answer, head: HELD, view: {} as Partial<OpenPrView>, mainTip: MAIN,
    contract: amended === "contract" || amended === "both" ? "contract-B" : "contract-A",
    narrative: amended === "narrative" || amended === "both" ? NARRATIVE_B : NARRATIVE_A,
    // Unless a test says how a round ends, it has started and is still running.
    onRound: (head: string) => append(round("SWEEP-RUNNING", head, {})[0]!) };
  const deps: SweepDeps = { ledgerPath, runId: "SWEEP", now: () => now,
    arm: () => assert.fail("a held pull request cannot arm"), close: () => assert.fail("a held pull request cannot close"),
    dispatchFix: (pr, evidence) => { seen.rounds.push({ head: pr.headSha, evidence }); state.onRound(pr.headSha); },
    escalate: (_pr, why) => { seen.escalations.push(why); },
    claimFixAdmission: () => ({ admitted: true }), readMainTip: () => state.mainTip,
    readTaskContractRevision: () => state.contract, readTaskSemanticRevision: () => state.narrative,
    updateBranch: async pr => { seen.updates.push(pr.headSha); return state.answer; },
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
  };
  const view = (): OpenPrView => ({ prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: state.head,
    headRefName: `run-${TASK}-1792554338769`, autoMergeArmed: false, priorStrikes: 0, reviewState: "none", checksState: "red",
    unmetCriteria: [], lastActivityAt: at(0), createdAt: at(-60_000), mergeState: "clean",
    ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - fixture behavior" }], redRequiredChecks: ["ci-shard (1/8)"],
    ...state.view });
  const rows = () => readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  return { state, seen, append, round, rows, at, disposed: () => rows().findLast(row => row.step === "sweep.disposed")!,
    pass: async (times = 1) => { for (let i = 0; i < times; i++) await runSweep([view()], deps); } };
}

const probe = (verdict: "clean" | "conflict", main = MAIN, head = HELD): Row => ({ step: "sweep.merge_probe", pr_number: PR,
  head_sha: head, main_sha: main, verdict, conflict_paths: verdict === "conflict" ? FILES.map(file => file.path) : [],
  ...(verdict === "conflict" ? { conflict_evidence: EVIDENCE } : {}) });

test("W1-T13953 criterion 1: a conflicted head under an amended design handoff gets one conflict round and no update-branch", async t => {
  for (const amended of ["contract", "narrative", "both"] as const) {
    const f = fixture(t, amended);
    f.state.view = CONFLICTED;
    await f.pass();
    const row = f.disposed();
    assert.deepEqual([row.disposition, row.acted, row.design_hold_kept], ["conflicted", true, true], `${amended}: the first pass dispatches`);
    assert.match(String(row.reason), /amended under the design handoff .* the conflict round runs/);
    assert.deepEqual(f.seen.rounds.map(round => round.evidence.mergeConflict), [EVIDENCE], `${amended}: with the captured files`);
    await f.pass(7);
    assert.equal(f.seen.rounds.length, 1, `${amended}: a round already dispatched at this head is not dispatched again`);
    assert.match(String(f.disposed().stand_down_reason), /fix already dispatched for this head/);
    assert.deepEqual([f.seen.updates, f.seen.escalations], [[], []], `${amended}: GitHub is not asked for a merge it refuses`);
  }
});

test("W1-T13953 criterion 1: the head the conflict round pushes adopts the amendment and gets a fix round", async t => {
  for (const amended of ["contract", "narrative", "both"] as const) {
    for (const answer of ["up-to-date", "updated"] as const) {
      const f = fixture(t, amended, answer), label = `${amended}, ${answer}`;
      f.state.view = CONFLICTED;
      const running = f.state.onRound;
      f.state.onRound = () => f.append(...f.round("SWEEP-CONFLICT", HELD, { fix_outcome: "FIXED", pushed_head_sha: PUSHED }));
      await f.pass();
      Object.assign(f.state, { head: PUSHED, view: {}, onRound: running });
      const held = () => conflictRoundHeldHead({ taskId: TASK, prNumber: PR, prUrl: PR_URL, headSha: PUSHED }, f.rows());
      assert.equal(held(), HELD, `${label}: control: the pushed head still carries the question`);
      await f.pass();
      assert.deepEqual(f.seen.updates, [PUSHED], `${label}: the pushed head takes main in before any fix round`);
      assert.equal(f.seen.rounds.length, 1, label);
      // An accepted update makes a new head; an up-to-date answer means this head already holds the amended record.
      if (answer === "updated") f.state.head = ADOPTED;
      else assert.equal(held(), PUSHED, `${label}: the fix rung reads the same release`);
      await f.pass(3);
      assert.deepEqual(f.seen.rounds.map(round => round.head), [HELD, f.state.head], `${label}: one code round on the amended contract`);
      assert.equal(f.seen.rounds[1]!.evidence.mergeConflict, undefined, label);
      assert.deepEqual([f.seen.updates.length, f.seen.escalations], [1, []], `${label}: the question is not read as unanswered`);
    }
  }
});

test("W1-T13953 criterion 1: a new design question at the adopted head is held again", async t => {
  const f = fixture(t, "both", "up-to-date");
  f.append(...f.round("SWEEP-CONFLICT", HELD, { fix_outcome: "FIXED", pushed_head_sha: PUSHED }));
  f.state.head = PUSHED;
  await f.pass();
  const [start, done] = f.round("SECOND-DESIGN", PUSHED, { fix_outcome: "NEEDS_DESIGN" });
  f.append(start!, { ...start, step: "fix.needs_design", ts: f.at(-2000), reason: "a second question", contract_revision: "contract-B",
    task_semantic_revision: NARRATIVE_B }, done!);
  await f.pass(2);
  assert.deepEqual([f.seen.rounds.length, f.seen.escalations.length], [0, 1], "a person is asked once and no code round runs");
  assert.match(f.seen.escalations[0]!, /a second question/);
});

test("W1-T13953 criterion 1: a conflict round that asks again under the amended record goes to a person, once", async t => {
  for (const amended of ["contract", "narrative", "both"] as const) {
    const f = fixture(t, amended);
    f.state.view = CONFLICTED;
    f.state.onRound = () => {
      const [start, done] = f.round("SWEEP-CONFLICT", HELD, { fix_outcome: "NEEDS_DESIGN" });
      f.append(start!, { ...start, step: "fix.needs_design", ts: f.at(-1500), reason: "a second question", contract_revision: "contract-A" }, done!);
    };
    await f.pass(6);
    assert.deepEqual([f.seen.rounds.length, f.seen.updates.length, f.seen.escalations.length], [1, 0, 1], amended);
    assert.match(f.seen.escalations[0]!, /a second question/, `${amended}: the person reads the question that is open now`);
    assert.equal(f.disposed().design_hold_main_adoption_decision, "conflicted", `${amended}: main is not taken into a conflicted head`);
    // A further amendment is a new answer, so it earns its own conflict round.
    f.state.contract = "contract-C";
    f.state.onRound = head => f.append(f.round("SWEEP-RUNNING", head, {})[0]!);
    await f.pass(3);
    assert.deepEqual([f.seen.rounds.length, f.seen.updates.length, f.seen.escalations.length], [2, 0, 1], `${amended}: amended again`);
  }
});

test("W1-T13953 criterion 1: a round started before the amendment is not doubled, and one that asked before it is not counted", async t => {
  const f = fixture(t);
  f.state.view = CONFLICTED;
  const seed = { step: "sweep.disposed", ts: f.at(-500), run_id: "SWEEP", task_id: TASK, pr_number: PR, head_sha: HELD,
    disposition: "conflicted", acted: true };
  f.append(seed);
  await f.pass(2);
  assert.deepEqual([f.seen.rounds.length, f.seen.updates.length], [0, 0], "its worker has not written a row yet");
  const [start, done] = f.round("SWEEP-HOSTED", HELD, { fix_outcome: "NEEDS_DESIGN" });
  f.append(start!, { ...start, step: "fix.needs_design", ts: f.at(-1500), reason: "asked on the old record" }, done!);
  await f.pass(2);
  assert.deepEqual([f.seen.rounds.length, f.seen.updates.length, f.seen.escalations.length], [1, 0, 0], "that round ended, so the amendment gets its own");
});

test("W1-T13953 criterion 1: a dirty head without captured conflict files waits a bounded time, asks once, then gets its round", async t => {
  const f = fixture(t);
  f.state.view = { mergeState: "dirty", mergeableState: "unknown" };
  await f.pass(MERGEABILITY_UNKNOWN_WAIT_BACKSTOP);
  assert.deepEqual([f.disposed().disposition, f.seen.escalations.length], ["wait", 0]);
  await f.pass(2);
  assert.deepEqual([f.disposed().disposition, f.seen.escalations.length], ["blocked-ambiguous", 1], "the wait ends in one question");
  assert.deepEqual([f.seen.rounds.length, f.seen.updates.length], [0, 0]);
  f.state.view = CONFLICTED;
  await f.pass(2);
  assert.deepEqual([f.seen.rounds.length, f.seen.updates.length], [1, 0], "the first pass that captures the files dispatches the round");
});

test("W1-T13953 criterion 2: a head update-branch refused as conflicted reads conflicted on the next pass", async t => {
  for (const amended of ["contract", "narrative", "both"] as const) {
    for (const mergeState of ["clean", "behind", undefined, "dirty"] as const) {
      const f = fixture(t, amended), label = `${amended}, ${String(mergeState)}`;
      f.append(probe("conflict"));
      await f.pass();
      assert.deepEqual([f.seen.updates, f.seen.rounds.length], [[HELD], 0], `${label}: the refused refresh`);
      assert.match(String(f.disposed().stand_down_reason), /branch refresh conflict; the next pass reads this head as conflicted/);
      f.state.view = { mergeState };
      await f.pass();
      assert.deepEqual([f.disposed().disposition, f.disposed().acted], ["conflicted", true], `${label}: read as conflicted`);
      assert.doesNotMatch(String(f.disposed().reason), /amendment refresh failed/);
      await f.pass(3);
      assert.deepEqual(f.seen.rounds.map(round => round.evidence.mergeConflict?.files), [FILES], `${label}: one round, with the recorded files`);
      assert.deepEqual([f.seen.updates.length, f.seen.escalations.length], [1, 0], `${label}: the refused request is not repeated`);
    }
  }
});

test("W1-T13953 criterion 2: the conflict read ends at a new head, at an accepted refresh and at a clean test merge", async t => {
  const refused = { step: CONTRACT_AMENDED_REFRESH_STEP, ts: "undated", pr_number: PR, head_sha: HELD, task_id: TASK,
    needs_design_round_id: "DESIGN-ROUND:1", outcome: "conflict" };
  const f = fixture(t);
  const pr = (over: Partial<OpenPrView> = {}) => ({ prNumber: PR, headSha: HELD, mergeState: "clean", ...over }) as OpenPrView;
  const read = (rows: Row[], over?: Partial<OpenPrView>) => withInheritedMergeState(pr(over), rows).pr.mergeState;
  assert.equal(read([refused]), "dirty", "control");
  assert.equal(read([{ ...refused, ts: undefined }]), "dirty", "a row with no time still counts");
  assert.equal(read([refused, { ...refused, outcome: "error" }]), "dirty", "a failed request says nothing about the conflict");
  assert.equal(read([refused], { headSha: PUSHED }), "clean", "a new head has no refusal of its own");
  assert.equal(read([{ ...refused, needs_design_round_id: undefined }]), "clean", "another hold's refresh keeps its own rules");
  assert.equal(read([probe("clean"), refused]), "dirty", "an older clean merge does not undo the refusal");
  assert.equal(read([refused, probe("clean", NEXT_MAIN)]), "clean", "main moved and the head merges cleanly");
  for (const outcome of ["updated", "head-moved", "up-to-date"]) assert.equal(read([refused, { ...refused, outcome }]), "clean", outcome);
  assert.deepEqual(withInheritedMergeState(pr({ mergeConflict: EVIDENCE }), [refused]).pr.mergeConflict, EVIDENCE, "captured files stay");

  // In the sweep: once the head merges cleanly again, the amendment takes main in as it does on any clean head.
  await f.pass();
  f.append(probe("clean", NEXT_MAIN));
  Object.assign(f.state, { answer: "updated", mainTip: NEXT_MAIN });
  await f.pass();
  assert.deepEqual([f.seen.updates, f.seen.rounds, f.seen.escalations], [[HELD, HELD], [], []]);
});

test("W1-T13953 criterion 2: a refused head whose view never gains conflict files waits a bounded time and then asks once", async t => {
  const f = fixture(t);
  await f.pass(1 + MERGEABILITY_UNKNOWN_WAIT_BACKSTOP);
  assert.deepEqual([f.disposed().disposition, f.disposed().merge_state, f.seen.escalations.length], ["wait", "dirty", 0]);
  assert.match(String(f.disposed().reason), /update-branch refused this exact head/);
  await f.pass(6);
  assert.deepEqual([f.disposed().disposition, f.seen.escalations.length], ["blocked-ambiguous", 1], "the wait ends in one question");
  assert.match(f.seen.escalations[0]!, /no pass recorded its conflict files/);
  assert.deepEqual([f.seen.updates.length, f.seen.rounds.length], [1, 0]);
  // A head outside the fix lane gets no conflict round, so nothing is waited for: the question is asked on the next pass.
  const foreign = fixture(t);
  foreign.state.view = { headRefName: undefined };
  await foreign.pass(4);
  assert.deepEqual([foreign.disposed().merge_state, foreign.seen.updates.length, foreign.seen.rounds.length, foreign.seen.escalations.length],
    ["dirty", 1, 0, 1]);
});

test("W1-T13953 criterion 2: a refused head gets its conflict round on the first pass that has the conflict files", async t => {
  for (const waited of [1, MERGEABILITY_UNKNOWN_WAIT_BACKSTOP + 1]) {
    for (const source of ["view", "test merge"] as const) {
      const f = fixture(t), label = `${source} after ${waited} pass(es)`;
      await f.pass(1 + waited);
      assert.deepEqual([f.disposed().merge_state, f.seen.rounds.length], ["dirty", 0], `${label}: control: no files, no round`);
      const asked = f.seen.escalations.length;
      if (source === "view") f.state.view = CONFLICTED;
      else f.append(probe("conflict", NEXT_MAIN));
      await f.pass();
      assert.deepEqual([f.disposed().disposition, f.disposed().acted], ["conflicted", true], label);
      await f.pass(3);
      assert.deepEqual(f.seen.rounds.map(round => round.evidence.mergeConflict?.files), [FILES], `${label}: one round`);
      assert.deepEqual([f.seen.updates.length, f.seen.escalations.length], [1, asked], label);
    }
  }
});

test("W1-T13953 criterion 2: a refresh that failed for another reason keeps its hold", async t => {
  const f = fixture(t, "both", "error");
  await f.pass(3);
  assert.deepEqual([f.seen.updates.length, f.seen.rounds.length], [1, 0]);
  assert.match(String(f.disposed().stand_down_reason), /amendment refresh failed; awaiting new evidence\/operator answer/);
});

test("W1-T13953 criterion 3: a clean head under the same handoff still adopts main through update-branch", async t => {
  for (const amended of ["contract", "narrative", "both"] as const) {
    const f = fixture(t, amended, "updated");
    await f.pass();
    assert.deepEqual([f.seen.updates, f.seen.rounds, f.seen.escalations], [[HELD], [], []], amended);
    f.state.head = ADOPTED;
    await f.pass(2);
    assert.deepEqual([f.seen.updates, f.seen.rounds.map(round => round.head), f.seen.escalations], [[HELD], [ADOPTED], []], amended);
  }
});
