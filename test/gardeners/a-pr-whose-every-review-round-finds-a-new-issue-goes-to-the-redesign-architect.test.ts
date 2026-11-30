import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { buildFixProgressInput, NEW_FINDINGS_REDESIGN_REASON, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { REDESIGN_AFTER_MS, redesignCandidates, redesignPrompt, type RedesignSources } from "#src/lib/redesign-gardener.js";
import { DEFAULT_SWEEP_POLICY, productionFixProgressJudge, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

// W1-T15005 (core #21047) took 15 commits and about 23 hours of fix rounds, and each review found a NEW race under the
// same claim. The judge saw only `review:<claim>` in the red set, which looked identical round after round, so its
// change-approach verdicts only constrained the next fix round instead of sending the design to the Architect.

const TASK = "W1-T15005";
const PR = 21047;
const PR_URL = `https://github.com/o/r/pull/${PR}`;
const CLAIM = "two concurrent writers of one lease never both commit";
const NOW = Date.now();
const MIN = 60_000;
type Row = Record<string, unknown>;

const finding = (head: string, key: string): Row => ({
  step: "review.finding", task_id: TASK, pr_url: PR_URL, head_sha: head,
  finding_id: `${key}@${head}`, lineage_key: key, category: "race", severity: "high",
});

/** Three fix rounds head-0 -> head-1 -> head-2 -> head-3, each re-reviewed; `keyAt(head)` names that review's findings. */
function history(keyAt: (head: number) => string[]): Row[] {
  const rows: Row[] = keyAt(0).map(key => finding("head-0", key));
  for (let i = 0; i < 3; i++) {
    rows.push(
      { task_id: TASK, step: "fix.dispatch", round_id: `round-${i}`, head_sha: `head-${i}`, unmet_claims: [CLAIM] },
      { task_id: TASK, step: "fix.done", round_id: `round-${i}`, head_sha: `head-${i}`, pushed_head_sha: `head-${i + 1}`,
        fix_outcome: "FIXED", subtype: "success" },
      ...keyAt(i + 1).map(key => finding(`head-${i + 1}`, key)),
    );
  }
  return rows;
}
const newEachRound = () => history(head => [`race-${head}`]);
const repeating = () => history(() => ["race-0"]);

const inputOf = (ledger: Row[]): FixProgressInput => buildFixProgressInput({ taskId: TASK, prNumber: PR, headSha: "head-3",
  strikesSpent: 3, currentRed: [`review:${CLAIM}`], ledger });

const pr = (priorStrikes = 3): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: "head-3", checksState: "green", reviewState: "failure",
  unmetCriteria: [{ claim: CLAIM, proof: "unit test: lease writers", met: false, reason: "a new race", proof_exec: "executed_fail" }],
  priorStrikes, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
});

function sweepFixture(rows: Row[], judge: FixProgressJudge, priorStrikes?: number) {
  let now = NOW;
  const dispatched: unknown[] = [];
  const judged: FixProgressInput[] = [];
  const deps: SweepDeps = {
    ledgerPath: "/unused/new-findings-ledger", runId: "new-findings-test", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(now).toISOString(), ...row }); },
    readTaskContractRevision: () => "contract-A",
    fixProgressJudge: async input => { judged.push(input); return judge(input); },
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: (_pr, evidence) => { dispatched.push(evidence); },
  };
  return { rows, deps, dispatched, judged, advance: (ms: number) => { now += ms; }, pass: () => runSweep([pr(priorStrikes)], deps, DEFAULT_SWEEP_POLICY) };
}

const changeApproach: FixProgressJudge = async () =>
  ({ verdict: "change-approach", approach: "redesign the lease around one writer", reason: "every round found a new race" });
const keepGoing: FixProgressJudge = async () => ({ verdict: "continue", reason: "the next round can act on the named race" });

const SHARD = `plan/tasks.d/${TASK}-lease.yaml`;
const shardText = [
  `- id: ${TASK}`, '  title: "lease writers"', "  repo: remudero", "  depends_on: []", "  type: implement",
  "  verify: auto", "  risk: low", "  priority: 1", "  status: queued", "  attempts: 0",
  "  files:", "    - src/lib/lease.ts", "  acceptance:", `    - claim: "${CLAIM}"`, '      proof: "unit test: lease writers"', "",
].join("\n");

/** Feed the gardener the actual dispositions from both sweeps. */
function candidateFor(rows: Row[], now: number) {
  const tasks = parseTasksFromYaml(shardText, SHARD);
  const sources = {
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    plan: () => ({ open: tasks, all: tasks, shards: new Map([[TASK, SHARD]]) }),
    readShard: () => shardText,
    ledger: (steps: readonly string[], since: string) => rows.filter(r => steps.includes(String(r.step)) && String(r.ts) >= since),
    settled: () => new Set<string>(),
  } as unknown as RedesignSources;
  const candidates = redesignCandidates(sources);
  assert.equal(candidates.length, 1, "the hold is the Architect's after its hour");
  return candidates[0]!;
}

describe("a PR whose every review round finds a new issue goes to the redesign Architect", () => {
  test("W1-T15384 criterion 1: new findings each round are told apart from the same findings repeating", () => {
    const fresh = inputOf(newEachRound());
    assert.equal(fresh.signals.newFindingRounds, 3, "each round's review raised a lineage key no earlier round had");
    assert.equal(fresh.signals.repeatedFindingRounds, undefined);
    const same = inputOf(repeating());
    assert.equal(same.signals.repeatedFindingRounds, 3, "each round's review re-raised the same lineage key");
    assert.equal(same.signals.newFindingRounds, undefined);
    // The red set alone cannot tell them apart: both read as the identical `review:<claim>` every round.
    assert.equal(fresh.signals.identicalRedSets, same.signals.identicalRedSets);
    assert.deepEqual(fresh.rounds.map(r => r.redBefore), same.rounds.map(r => r.redBefore));
    // Another PR's findings, or a history with none, adds no key, so earlier judge-input digests are unchanged.
    const none = inputOf(history(() => []));
    assert.equal("newFindingRounds" in none.signals, false);
    assert.equal("repeatedFindingRounds" in none.signals, false);
    const foreign = inputOf(newEachRound().map(r => r.step === "review.finding"
      ? { ...r, task_id: "W1-T1", pr_url: "https://github.com/o/r/pull/1" } : r));
    assert.equal("newFindingRounds" in foreign.signals, false);
  });

  test("W1-T15384 criterion 1: the judge's prompt reads new findings each round as an unsound design", async () => {
    let prompt = "";
    const judge = productionFixProgressJudge({ cwd: ".", settingsFile: "settings/worker.json",
      mount: { model: "test-model", effort: "low", maxTurns: 1, contextBudget: 10000 }, spawn: async args => {
        prompt = args.prompt;
        return { text: `FIX_PROGRESS: ${JSON.stringify({ verdict: "continue", reason: "fixture" })}` } as never;
      } });
    await judge(inputOf(newEachRound()));
    assert.match(prompt, /newFindingRounds > 0 means/);
    assert.match(prompt, /change-approach should say redesign/);
    assert.match(prompt, /"newFindingRounds":3/);
  });

  test("W1-T15384 criterion 2: a change-approach on new findings each round routes to redesign with a threat-model prompt", async () => {
    const rows = newEachRound();
    const f = sweepFixture(rows, changeApproach, 1);
    await f.pass();
    assert.equal(f.judged.at(-1)?.signals.newFindingRounds, 3);
    assert.equal(f.dispatched.length, 0, "no fix round is dispatched for this head");
    const held = rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;
    assert.equal(held.disposition, "refused-escalate");
    assert.equal(held.head_sha, "head-3");
    assert.ok(String(held.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(held.reason));
    assert.equal(NEW_FINDINGS_REDESIGN_REASON, "fix needs design at this exact head (new findings each round)");
    assert.match(String(held.reason), /redesign the lease around one writer/, "the judge's approach rides the hold");
    // A review-only pass still reports the same hold, so it can age into the gardener's queue.
    f.deps.actionable = () => false;
    f.advance(REDESIGN_AFTER_MS + MIN);
    await f.pass();
    assert.equal(f.dispatched.length, 0);
    assert.equal(f.judged.length, 1, "the recorded hold needs no new judgment");
    const laterHold = rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR);
    assert.equal(laterHold?.reason, held.reason);
    assert.equal(laterHold?.disposition, "refused-escalate");
    // The same hold is reported when the judge runs in the pre-pass at the former ceiling.
    const prepass = sweepFixture(newEachRound(), changeApproach);
    await prepass.pass();
    assert.equal(prepass.judged.length, 1);
    assert.equal(prepass.dispatched.length, 0);
    const prepassHeld = prepass.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR);
    assert.equal(prepassHeld?.disposition, "refused-escalate");
    assert.equal(prepassHeld?.reason, held.reason);

    const gardenNow = NOW + REDESIGN_AFTER_MS + MIN;
    const prompt = redesignPrompt(candidateFor(rows, gardenNow));
    assert.match(prompt, /THREAT MODEL/);
    for (const asked of [/identity key/, /single writer/, /lease on the last-read tip/, /locked re-read/]) assert.match(prompt, asked);
    // An ordinary design hold keeps today's smallest-amendment prompt, with no threat-model ask.
    const ordinaryRows = rows.map(row => row.step === "sweep.disposed"
      ? { ...row, reason: "fix needs design at this exact head (round R:1:1) — a worker report" } : row);
    const ordinary = redesignPrompt(candidateFor(ordinaryRows, gardenNow));
    assert.doesNotMatch(ordinary, /THREAT MODEL/);
  });

  test("W1-T15384 criterion 3: repeating findings or a continue verdict still dispatch a fix round", async () => {
    const repeat = sweepFixture(repeating(), changeApproach);
    await repeat.pass();
    assert.equal(repeat.judged.at(-1)?.signals.newFindingRounds, undefined);
    assert.equal(repeat.dispatched.length, 1, "a change-approach on repeating findings constrains the next round as today");
    assert.equal((repeat.dispatched[0] as { progressApproach?: string }).progressApproach, "redesign the lease around one writer");

    const proceed = sweepFixture(newEachRound(), keepGoing);
    await proceed.pass();
    assert.equal(proceed.judged.at(-1)?.signals.newFindingRounds, 3);
    assert.equal(proceed.dispatched.length, 1, "the judge decides: a continue verdict dispatches whatever the count");
  });
});
