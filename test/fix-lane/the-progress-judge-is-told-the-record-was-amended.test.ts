import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { taskContractRevision } from "#src/lib/escalate.js";
import { buildFixProgressInput, NEW_FINDINGS_REDESIGN_REASON, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildFixProgressInputWithHostedProofs, CONTRACT_AMENDED_REFRESH_STEP, DEFAULT_SWEEP_POLICY, productionFixProgressJudge,
  readSweepRepairHistory, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// A hold is released by taking main into the branch, which moves the head and nothing else: the judge of the new head reads
// the same rounds as before, so it needs telling that they worked on a record that has since changed. The row shapes below
// are the core ledger's own, 2026-12-01 to 2026-12-16 (#22106 took main for an amendment on 2026-12-12).

const TASK = "W1-T16367";
const PR = 22106;
const prUrl = (pr: number) => `https://github.com/o/remudero/pull/${pr}`;
const sha = (seed: string) => seed.padEnd(40, "0");
const HEADS = ["a0", "a1", "a2", "a3"].map(sha);
const HELD = HEADS[2]!;
const RELEASED = sha("7325d90c");
const NOW = Date.now();
const MIN = 60_000;
const CLAIM = "two concurrent writers of one lease never both commit";
type Row = Record<string, unknown>;

/** The record as the plan loader reads it, so each revision is one the daemon would compute. */
const record = (files: string) => parseTasksFromYaml([
  `- id: ${TASK}`, "  title: lease writers", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
  "  status: queued", "  attempts: 0", `  files: [${files}]`, "  acceptance:", `    - claim: ${JSON.stringify(CLAIM)}`,
  '      proof: "unit test: lease writers"',
].join("\n") + "\n", "fixture.yaml")[0]!;
const BEFORE = record("src/lib/lease.ts");
const AMENDED = record("src/lib/lease.ts, src/lib/lease-tip.ts");

const stamp = (rows: Row[], from: number): Row[] => rows.map((row, index) =>
  ({ ts: new Date(from + index * 1000).toISOString(), host: "c59351b8549f", actor_pid: 3065676, run_id: "DAEMON-1797341206145", ...row }));
const finding = (head: number, pr = PR): Row => ({ step: "review.finding", task_id: TASK, pr_url: prUrl(pr), head_sha: HEADS[head],
  finding_id: `race-${head}@${HEADS[head]}`, lineage_key: `race-${head}`, category: "race", severity: "high" });
/** Fix round `n` takes head n to head n + 1, whose review raises a finding no earlier head had. */
const round = (n: number, pr = PR): Row[] => {
  const common = { task_id: TASK, lane: "sweep-fix", pr_number: pr, repair_pr_url: prUrl(pr), head_sha: HEADS[n], round_id: `work-fix-${pr}:${n}` };
  return [
    { ...common, step: "fix.dispatch", mode: "reviewer-unmet", strike: 1, unmet_claims: [CLAIM], ci_failures: [], diff_digest: `digest-${n}` },
    { ...common, step: "fix.done", pushed_head_sha: HEADS[n + 1], fix_outcome: "FIXED", subtype: "success" },
    finding(n + 1, pr),
  ];
};
const twoRounds = (pr = PR) => stamp([finding(0, pr), ...round(0, pr), ...round(1, pr)], NOW - 300 * MIN);

/** The row the sweep writes when it takes main into an amended record's held head. */
const release = (over: Row = {}): Row => stamp([{ task_id: TASK, step: CONTRACT_AMENDED_REFRESH_STEP, pr_number: PR, head_sha: HELD,
  escalated_under: taskContractRevision(BEFORE), contract_revision: taskContractRevision(AMENDED), outcome: "updated", actor: "daemon", ...over }],
  NOW - 60 * MIN)[0]!;
const without = (row: Row, key: string): Row => Object.fromEntries(Object.entries(row).filter(([name]) => name !== key));

const facts = (ledger: Row[]) => ({ taskId: TASK, prNumber: PR, headSha: RELEASED, strikesSpent: 2, currentRed: [`review:${CLAIM}`], ledger });
const inputOf = (ledger: Row[]): FixProgressInput => buildFixProgressInput(facts(ledger));
const amendedAfter = (ledger: Row[]) => inputOf(ledger).signals.recordAmendedAfterRounds;

const changeApproach: FixProgressJudge = async () =>
  ({ verdict: "change-approach", approach: "redesign the lease around one writer", reason: "every round found a new race" });
const view = (headSha: string): OpenPrView => ({
  prNumber: PR, prUrl: prUrl(PR), taskId: TASK, headSha, checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: lease writers", met: false, reason: "a new race", proof_exec: "executed_fail" }],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

/** The sweep's own passes: it escalates the held head, reads the amended record, takes main, then judges the head that made. */
async function releasedBySweep(answer: FixProgressJudge) {
  const rows = twoRounds();
  const judged: FixProgressInput[] = [];
  const state = { task: BEFORE, dispatched: 0, judge: (async () =>
    ({ verdict: "escalate", loop: "new-findings", reason: "each round found another race" })) as FixProgressJudge };
  const deps: SweepDeps = {
    ledgerPath: "/unused/amended-record-ledger", runId: "DAEMON-1797341206145", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    readTaskContractRevision: () => taskContractRevision(state.task),
    fixProgressJudge: async input => { judged.push(input); return state.judge(input); },
    updateBranch: async () => "updated" as const,
    arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => { state.dispatched++; },
  };
  await runSweep([view(HELD)], deps, DEFAULT_SWEEP_POLICY);
  state.task = AMENDED;
  await runSweep([view(HELD)], deps, DEFAULT_SWEEP_POLICY);
  const receipt = rows.findLast(row => row.step === CONTRACT_AMENDED_REFRESH_STEP);
  assert.deepEqual([receipt?.escalated_under, receipt?.contract_revision, receipt?.outcome],
    [taskContractRevision(BEFORE), taskContractRevision(AMENDED), "updated"], "the sweep released the hold for the amendment");
  const asked = judged.length;
  state.judge = answer;
  await runSweep([view(RELEASED)], deps, DEFAULT_SWEEP_POLICY);
  assert.equal(judged.length, asked + 1, "the head the release made is judged afresh, not answered from an earlier ruling");
  return { rows, judged, state, before: judged[0]!, after: judged.at(-1)! };
}

async function promptFor(input: FixProgressInput): Promise<string> {
  let prompt = "";
  const judge = productionFixProgressJudge({ cwd: ".", settingsFile: "settings/worker.json",
    mount: { model: "test-model", effort: "low", maxTurns: 1, contextBudget: 10000 }, spawn: async args => {
      prompt = args.prompt;
      return { text: 'FIX_PROGRESS: {"verdict":"continue","reason":"the amended record is untried"}' } as never;
    } });
  await judge(input);
  return prompt;
}

describe("the fix progress judge is told that the task record was amended after the last round", () => {
  test("W1-T17083 criterion 1: the judge of a released head is told how many rounds came before the amendment", async () => {
    const { rows, before, after } = await releasedBySweep(async () => ({ verdict: "continue", reason: "the amended record is untried" }));
    assert.equal(before.headSha, HELD);
    assert.equal(before.signals.recordAmendedAfterRounds, undefined, "not before the release");
    assert.equal(after.headSha, RELEASED);
    assert.equal(after.signals.recordAmendedAfterRounds, 2);
    assert.equal(after.signals.newFindingRounds, 2);
    // The fix lane reads the same rows from its own ledger snapshot, after the sweep wrote them.
    assert.equal((await buildFixProgressInputWithHostedProofs(facts(rows))).signals.recordAmendedAfterRounds, 2);

    // A hold released for the design alone names only the semantic revision it stood on.
    const semantic = { ...without(release(), "escalated_under"), escalated_under_semantic: `narrative-v1:${"a".repeat(64)}` };
    assert.equal(amendedAfter([...twoRounds(), semantic]), 2);
    // A later amendment, after a round that tried the first, counts every round before it.
    const again = stamp([...round(2), { ...without(release(), "ts"), head_sha: HEADS[3] }], NOW - 30 * MIN);
    assert.equal(amendedAfter([...twoRounds(), release(), ...again]), 3);
  });

  test("W1-T17083 criterion 1: the rounds are counted from the archive when the live ledger no longer holds them", async (t) => {
    // Rotation sheds the oldest rows first, so a pull request that waited days for its amendment loses its rounds before
    // the release that came after them: 40 of 210 judgements in those two weeks counted more finding rounds than the live file held.
    const ledger = writeLedger([release()], { scope: t, rotations: [
      { at: new Date(NOW - 200 * MIN).toISOString(), rows: twoRounds(), gz: true }] });
    const live = readLedgerLines(ledger.path) as Row[];
    assert.equal(amendedAfter(live), undefined, "live-only control");
    const read = await buildFixProgressInputWithHostedProofs(facts(live), undefined, () => readSweepRepairHistory(ledger.path));
    assert.equal(read.signals.newFindingRounds, 2);
    assert.equal(read.signals.recordAmendedAfterRounds, 2);
    ledger.append(stamp(round(2), NOW - 30 * MIN));
    const after = await buildFixProgressInputWithHostedProofs(facts(readLedgerLines(ledger.path) as Row[]), undefined,
      () => readSweepRepairHistory(ledger.path));
    assert.equal(after.signals.newFindingRounds, 3);
    assert.equal(after.signals.recordAmendedAfterRounds, undefined, "a round after the release ends it here too");
    const unread = await buildFixProgressInputWithHostedProofs(facts([...twoRounds(), release()]), undefined,
      async () => ({ ...(await readSweepRepairHistory(ledger.path)), ok: false }));
    assert.equal(unread.signals.recordAmendedAfterRounds, 2, "an unreadable archive leaves what the live file says");
  });

  test("W1-T17083 criterion 2: the judge's prompt explains the signal beside the rounds it is about", async () => {
    const prompt = await promptFor(inputOf([...twoRounds(), release()]));
    const line = prompt.split("\n").find(text => text.startsWith("recordAmendedAfterRounds "));
    assert.ok(line, "one line of the prompt is about the signal");
    assert.match(line, /rounds worked on the old record/);
    assert.match(line, /new findings they raised \(newFindingRounds\) are not evidence against the amended one/);
    assert.match(line, /the next round is the first to use it/);
    assert.match(prompt, /"recordAmendedAfterRounds":2/);
    assert.match(prompt, /Pre-signals are evidence, never automatic decisions/);
  });

  test("W1-T17083 criterion 3: the signal ends with the first fix round dispatched after the release", () => {
    const released = [...twoRounds(), release()];
    assert.equal(amendedAfter(released), 2);
    const next = stamp(round(2), NOW - 30 * MIN);
    assert.equal(amendedAfter([...released, next[0]!]), undefined, "as soon as it is dispatched");
    assert.equal(amendedAfter([...released, ...next]), undefined, "and once it is done");
    // The proof-amendment receipt has a dispatch's step but is no round.
    assert.equal(amendedAfter([...released, { ...next[0]!, kind: "proof_amendment" }]), 2);
    assert.equal(amendedAfter([release()]), undefined, "with no round before it there is nothing to explain");
  });

  test("W1-T17083 criterion 3: only this pull request's own release that updated the branch sets the signal", () => {
    const signalOf = (row: Row) => amendedAfter([...twoRounds(), row]);
    assert.equal(signalOf(release()), 2, "control");
    assert.equal(signalOf(release({ pr_number: 22107 })), undefined, "another pull request of the same task");
    assert.equal(signalOf(release({ task_id: "W1-T16837" })), undefined, "another task");
    for (const outcome of ["conflict", "error", "error: HTTP 502", "up-to-date", "head-moved", "held-by-review"])
      assert.equal(signalOf(release({ outcome })), undefined, outcome);
    // An ops scope refresh writes the same step with a digest of its amendment and no revision the hold stood on.
    assert.equal(signalOf(without(release({ contract_revision: "ce90a92e".padEnd(64, "5") }), "escalated_under")), undefined);
    // A failed try after a release that landed does not take the release back.
    assert.equal(amendedAfter([...twoRounds(), release(), release({ head_sha: RELEASED, outcome: "conflict" })]), 2);
  });

  test("W1-T17083 criterion 4: with no such release the input keeps its bytes and the prompt its text", async () => {
    const plain = inputOf(twoRounds());
    assert.equal(JSON.stringify(plain.signals), '{"noOpRounds":0,"identicalRedSets":2,"identicalDiffs":0,"oscillating":false,' +
      '"refusedRounds":0,"incompleteRounds":0,"reviewerOnlyFailurePersists":0,"newFindingRounds":2}');
    assert.deepEqual(Object.keys(plain), ["taskId", "prNumber", "headSha", "strikesSpent", "currentRed", "redClass", "failureEvidence", "rounds",
      "operatorAnswer", "formerCeiling", "parkedReason", "signals"]);
    const unrelated = [without(release(), "escalated_under"), release({ outcome: "head-moved" }), release({ pr_number: 22107 })];
    for (const row of unrelated) assert.equal(JSON.stringify(inputOf([...twoRounds(), row])), JSON.stringify(plain));
    assert.doesNotMatch(await promptFor(plain), /recordAmendedAfterRounds|amended/);
    // A release adds the one fact: every count, round and red beside it is unchanged.
    const released = inputOf([...twoRounds(), release()]);
    assert.deepEqual({ ...released, signals: without(released.signals, "recordAmendedAfterRounds") }, plain);
  });

  test("W1-T17083 criterion 4: a redesign answer sends the released pull request one fix round", async () => {
    // W1-T17185: this answer held the released head until then, so the amended record was never tried.
    const { rows, state } = await releasedBySweep(changeApproach);
    const disposed = rows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR);
    assert.equal(disposed?.head_sha, RELEASED);
    assert.notEqual(disposed?.disposition, "refused-escalate");
    assert.ok(!String(disposed?.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(disposed?.reason));
    assert.equal(state.dispatched, 1);
  });
});
