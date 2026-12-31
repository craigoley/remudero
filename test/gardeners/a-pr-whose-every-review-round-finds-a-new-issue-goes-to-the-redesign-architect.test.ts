import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { fixCommandHelpers, runFixRung } from "#src/cli/commands/fix.js";
import { runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";

import { buildFixProgressInput, NEW_FINDINGS_REDESIGN_REASON, type FixProgressInput, type FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { REDESIGN_AFTER_MS, redesignCandidates, redesignInventory, redesignPrompt, type RedesignSources } from "#src/lib/redesign-gardener.js";
import { buildFixProgressInputWithHostedProofs, DEFAULT_SWEEP_POLICY, productionFixProgressJudge, readSweepRepairHistory,
  runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { buildFixRungDispatchArgs, fixCommandHost } from "#test/helpers/run-task-test.js";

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

const inputFacts = (ledger: Row[]) => ({ taskId: TASK, prNumber: PR, headSha: "head-3",
  strikesSpent: 3, currentRed: [`review:${CLAIM}`], ledger });
const inputOf = (ledger: Row[]): FixProgressInput => buildFixProgressInput(inputFacts(ledger));

function rotatedFindings(t: TestContext) {
  const ledgerPath = join(gitRepo({ scope: t, kind: "redesign-rotation" }).dir, "ledger.ndjson");
  const [first, ...rounds] = repeating();
  const otherFindings = Array.from({ length: 205 }, (_, index) =>
    ({ ...finding(`other-head-${index}`, `other-key-${index}`), task_id: "W1-T1", pr_url: "https://github.com/o/r/pull/1" }));
  const rows = [first, ...otherFindings, ...rounds].map((row, index) =>
    ({ ...row, ts: new Date(NOW - 1000 + index).toISOString(), run_id: "rotation-fixture" }));
  writeFileSync(ledgerPath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 10_000, smoothingWindowMs: 0 }).rotated, true);
  const live = readFileSync(ledgerPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Row);
  const retained = live.filter(row => row.step === "review.finding" && row.task_id === TASK);
  assert.deepEqual(retained.map(row => row.head_sha), ["head-1", "head-2", "head-3"]);
  return { ledgerPath, live };
}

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
  test("W1-T15384 criterion 1: new findings each round are told apart from the same findings repeating", async (t) => {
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

    const manualReview = { step: "review.posted", task_id: TASK, pr_number: PR, head_sha: "manual-head",
      review_decision_digest: "manual-review", finding_verified_count: 1, finding_unverified_count: 0 };
    const manualFinding = { ...finding("manual-head", "race-1"), review_decision_digest: "manual-review" };
    const laterManualReview = [...newEachRound(), manualReview, manualFinding];
    const after = inputOf(laterManualReview);
    assert.equal(after.signals.newFindingRounds, 3, "a later hand-pushed review cannot make an earlier key repeat");
    assert.equal(after.signals.repeatedFindingRounds, undefined);
    const earlierManualReview = [manualReview, ...newEachRound(), manualFinding];
    const before = inputOf(earlierManualReview);
    assert.equal(before.signals.newFindingRounds, 2);
    assert.equal(before.signals.repeatedFindingRounds, 1, "an earlier hand-pushed review counts even if its receipt arrived late");
    const pending = inputOf(earlierManualReview.slice(0, -1));
    assert.equal(pending.signals.newFindingRounds, undefined, "an incomplete review cannot certify novelty");
    assert.equal(pending.signals.repeatedFindingRounds, undefined);

    const manualLedgerPath = join(gitRepo({ scope: t, kind: "redesign-manual-review" }).dir, "ledger.ndjson");
    const unrelated = Array.from({ length: 205 }, (_, index) => ({
      ...finding(`other-head-${index}`, `other-key-${index}`), task_id: "W1-T1", pr_url: "https://github.com/o/r/pull/1",
    }));
    const manualRows = [manualReview, ...unrelated, ...earlierManualReview.slice(1)].map((row, index) =>
      ({ ...row, ts: new Date(NOW - 1000 + index).toISOString(), run_id: "manual-review-fixture" }));
    writeFileSync(manualLedgerPath, manualRows.map(row => JSON.stringify(row)).join("\n") + "\n");
    assert.equal(rotateLedger(manualLedgerPath, { ceilingBytes: 10_000, smoothingWindowMs: 0 }).rotated, true);
    // An earlier rotation, before W1-T19707, could leave this review in the archive alone.
    const manualLive = readLedgerLines(manualLedgerPath).filter(row => !(row.step === "review.posted" && row.head_sha === "manual-head"));
    writeFileSync(manualLedgerPath, manualLive.map(row => JSON.stringify(row)).join("\n") + "\n");
    const readManualHistory = () => readSweepRepairHistory(manualLedgerPath);
    const manualUnion = await buildFixProgressInputWithHostedProofs(inputFacts(manualLive), undefined, readManualHistory);
    assert.equal(manualUnion.signals.newFindingRounds, 2);
    assert.equal(manualUnion.signals.repeatedFindingRounds, 1);
    assert.ok((await readManualHistory()).rows.some(row => row.step === "review.posted" && row.head_sha === "manual-head"));

    const { ledgerPath, live } = rotatedFindings(t);
    assert.equal(inputOf(live).signals.newFindingRounds, 1, "live-only control misreads the first retained finding");
    const readHistory = () => readSweepRepairHistory(ledgerPath);
    const fromHistory = await buildFixProgressInputWithHostedProofs(inputFacts(live), undefined, readHistory);
    assert.equal(fromHistory.signals.newFindingRounds, undefined);
    assert.equal(fromHistory.signals.repeatedFindingRounds, 3);
    const incomplete = await buildFixProgressInputWithHostedProofs(inputFacts(live), undefined,
      async () => ({ ...(await readHistory()), ok: false }));
    assert.equal(incomplete.signals.newFindingRounds, undefined);
    assert.equal(incomplete.signals.repeatedFindingRounds, undefined);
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

  test("W1-T15384 criterion 2: a change-approach on new findings each round routes to redesign with a threat-model prompt", async (t) => {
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

    const { dir, git } = gitRepo({ scope: t, kind: "redesign-ci-resume" });
    const head = git("rev-parse", "HEAD");
    const ledgerPath = join(dir, "ledger.ndjson");
    const resumeRows = newEachRound().map<Row>(row => ({
      ...row, head_sha: row.head_sha === "head-3" ? head : row.head_sha,
      ...(row.pushed_head_sha === "head-3" ? { pushed_head_sha: head } : {}),
    }));
    writeFileSync(ledgerPath, resumeRows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
    const view = { ...pr(), headSha: head };
    const args = buildFixRungDispatchArgs({
      task: { id: TASK, title: "lease writers" }, runId: "resume-redesign", prUrl: PR_URL,
      branch: `run-${TASK}-1795967766352`, worktreePath: dir, mount, settingsFile: join(dir, "settings.json"),
      config: { root: dir } as Config, budgetUsd: 5, strikeCap: 3, evidence: { unmetCriteria: view.unmetCriteria },
      pr: view, reviewBase: { owner: "o", repo: "r", headCheckoutDir: dir, reviewerMount: mount },
    });
    let judgedResume = false;
    const rungDeps: Parameters<typeof runFixRung>[0]["deps"] = {
      ledgerPath, ledgerLines: () => resumeRows,
      log: (step, fields) => void resumeRows.push({ task_id: TASK, step, ...fields }),
      fixProgressJudge: async input => {
        judgedResume = true;
        assert.equal(input.headSha, head);
        assert.equal(input.signals.newFindingRounds, 3);
        return changeApproach(input);
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      runReview: async () => args.initialReview,
      fetchPrBody: async () => "Current PR body",
      issues: { listOpen: () => [], create: () => assert.fail("unexpected escalation"), comment: () => {}, closeWithComment: () => {} },
      spawn: async () => assert.fail("the resumed rung must not start another worker"),
      push: () => assert.fail("unexpected push"), waitForCiGreen: async () => assert.fail("unexpected CI wait"),
      account: result => result, say: () => {},
    };
    const resumed = await runFixRung({
      ...args,
      resumeCi: { handoff: { roundId: "round-2", headSha: head, priorHeadSha: "head-2", strikes: 3, retriggers: 0, mode: "review" },
        state: "green" },
      beginCiWaitResume: async () => undefined, deps: rungDeps,
    }, fixCommandHost());
    assert.equal(judgedResume, true);
    assert.equal(resumed.outcome, "stood_down");
    const rerun = await runFixRung({ ...args, deps: { ...rungDeps,
      fixProgressJudge: async () => assert.fail("the rung already recorded its exact-head hold"),
    } }, fixCommandHost());
    assert.equal(rerun.outcome, "stood_down");
    assert.equal(rerun.reason, resumed.reason);
    const afterResume = sweepFixture(resumeRows, async () => assert.fail("the sweep should retain the rung's hold"));
    await runSweep([view], afterResume.deps, DEFAULT_SWEEP_POLICY);
    const rungHold = resumeRows.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR);
    assert.equal(rungHold?.disposition, "refused-escalate");
    assert.equal(rungHold?.head_sha, head);
    assert.equal(rungHold?.reason, held.reason);
    assert.equal(afterResume.dispatched.length, 0);

    const { routeFix } = fixCommandHelpers(fixCommandHost());
    const operatorRows = newEachRound();
    const operatorDeps = {
      dispatchFix: async () => assert.fail("the operator route must not start a worker after the redesign verdict"),
      escalate: async () => assert.fail("the redesign hold goes to the gardener"),
      ledgerLines: () => operatorRows,
      fixProgressJudge: changeApproach,
      log: (step: string, fields?: Row) => void operatorRows.push({ step, ...fields }),
    };
    assert.equal((await routeFix("OPEN", pr(), operatorDeps)).reason, held.reason);
    assert.equal((await routeFix("OPEN", pr(), { ...operatorDeps,
      fixProgressJudge: async () => assert.fail("the recorded operator hold needs no new judgment"),
    })).reason, held.reason);

    const cappedRows = newEachRound();
    cappedRows.push({ step: "review.posted", task_id: TASK, pr_url: PR_URL, head_sha: "head-3",
      state: "success", capped: true, decision_verdict: { state: "success", capped: true,
        criteria: [{ ...pr().unmetCriteria[0]!, met: true, proof_exec: "executed_stale" }] } });
    const capped = sweepFixture(cappedRows, changeApproach);
    const cappedView: OpenPrView = { ...pr(), reviewState: "success", unmetCriteria: [] };
    await runSweep([cappedView], capped.deps, DEFAULT_SWEEP_POLICY);
    await runSweep([cappedView], capped.deps, DEFAULT_SWEEP_POLICY);
    assert.equal(capped.judged.length, 1);
    assert.equal(capped.dispatched.length, 0);
    assert.equal(cappedRows.findLast(row => row.step === "sweep.disposed")?.reason, held.reason);
  });

  test("W1-T15384 criterion 2: a trailerless PR's new-findings hold reaches the Architect with a threat-model prompt", async () => {
    // A PR with no Remudero-Task trailer runs its review and fix rounds under `PR-<n>`, and the sweep writes its
    // disposition under task "SWEEP": the gardener must still see the hold, under the PR's own key.
    const key = `PR-${PR}`;
    const rows = newEachRound().map<Row>(row => ({ ...row, task_id: key }));
    const f = sweepFixture(rows, changeApproach, 1);
    const trailerless: OpenPrView = { ...pr(1), taskId: undefined };
    await runSweep([trailerless], f.deps, DEFAULT_SWEEP_POLICY);
    assert.equal(f.judged.at(-1)?.signals.newFindingRounds, 3);
    assert.equal(f.dispatched.length, 0, "no fix round is dispatched for this head");
    const held = rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;
    assert.equal(held.disposition, "refused-escalate");
    assert.ok(String(held.reason).startsWith(NEW_FINDINGS_REDESIGN_REASON), String(held.reason));
    f.deps.actionable = () => false;
    f.advance(REDESIGN_AFTER_MS + MIN);
    await runSweep([trailerless], f.deps, DEFAULT_SWEEP_POLICY);
    assert.equal(f.dispatched.length, 0);

    const now = NOW + REDESIGN_AFTER_MS + 2 * MIN;
    const sources = {
      clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
      plan: () => ({ open: [], all: [], shards: new Map() }),
      readShard: () => assert.fail("a trailerless PR has no shard to read"),
      ledger: (steps: readonly string[], since: string) => rows.filter(r => steps.includes(String(r.step)) && String(r.ts) >= since),
      settled: () => new Set<string>(),
      judgeText: async (prompt: string) => {
        assert.match(prompt, /THREAT MODEL/);
        return `REDESIGN: ${JSON.stringify({ verdict: "amend", reason: "one writer", files_add: [], proofs: [], amendment: "x" })}`;
      },
    } as unknown as RedesignSources;
    const candidates = redesignCandidates(sources);
    assert.deepEqual(candidates.map(c => c.id), [key], "the Architect is asked about the trailerless PR's hold");
    const prompt = redesignPrompt(candidates[0]!);
    for (const asked of [/THREAT MODEL/, /identity key/, /single writer/, /lease on the last-read tip/, /locked re-read/, /NO TASK RECORD/]) {
      assert.match(prompt, asked);
    }
    assert.match(prompt, new RegExp(`PR ${key}:`));
    const logged: Row[] = [];
    const inventory = await redesignInventory(sources, { log: (step: string, fields: Row) => void logged.push({ step, ...fields }) } as never);
    assert.equal(inventory.actions.length, 0, "nothing lands for a PR with no record");
    assert.equal(inventory.outcomes[0]?.task_id, key);
    assert.equal(inventory.outcomes[0]?.outcome, "refused");
    assert.equal(logged.at(-1)?.step, "redesign.judged", "the verdict is recorded, so the hold is not asked again");
    // An ordinary trailerless design hold is not widened into the Architect's queue.
    const ordinary = rows.map<Row>(row => row.step === "sweep.disposed" ? { ...row, reason: "fix needs design at this exact head — a report" } : row);
    assert.deepEqual(redesignCandidates({ ...sources, ledger: (steps: readonly string[], since: string) =>
      ordinary.filter(r => steps.includes(String(r.step)) && String(r.ts) >= since) }), []);
  });

  test("W1-T15384 criterion 1: a review appends its findings before its settled verdict", async (t) => {
    // The sweep treats a `review.posted` row as settled, and the judge counts the findings of every settled head. A
    // review whose findings landed after its verdict let a judge in between read the next round's re-raise as new.
    const repo = gitRepo({ scope: t, kind: "redesign-findings-before-verdict" });
    const root = repo.dir;
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "lease.ts"), "export const lease = true;\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "fixture");
    const headSha = repo.git("rev-parse", "HEAD");
    const diff = "diff --git a/src/lease.ts b/src/lease.ts\n+++ b/src/lease.ts\n@@ -0,0 +1 @@\n+export const lease = true;\n";
    const prUrl = "https://github.com/acme/remudero/pull/1";
    const ledgerPath = join(root, "ledger.ndjson");
    const shim = ghShim([
      { when: "pulls/", stdout: JSON.stringify({ number: 1, html_url: prUrl, updated_at: "t", body: "lease", state: "open", head: { ref: "b", sha: headSha } }) },
      { when: "pr diff", stdout: diff },
      { when: "pr view", stdout: '{"state":"OPEN"}' },
      { when: "/statuses?", stdout: "[[]]" },
      { when: "api ", stdout: "{}" },
    ], { kind: "redesign-findings-before-verdict" });
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim.dir}:${oldPath}`;
    t.after(() => { process.env.PATH = oldPath; rmSync(shim.dir, { recursive: true, force: true }); });
    const raised = `REVIEW_FINDING ${JSON.stringify({ criterion: 1, category: "race", severity: "high",
      mechanism: "two writers both commit", remedy: "one writer", anchor: { path: "src/lease.ts", line: 1, kind: "changed" } })}`;
    const unexpected = (): never => { throw new Error("unexpected review fixture dependency"); };
    // The review command's own host, as test/review/a-capped-code-review-does-not-post-success.test.ts builds it.
    const host: ReviewCommandHost = {
      GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
      JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
      acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
      attributeWorkerStreamEvent: (event) => event,
      ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
      lintPlanForReview: unexpected,
      liveWorkerRunIds: new Set<string>(),
      materializeReviewWorktree: unexpected,
      readHeadShaRest: () => headSha,
      readMainPlanTreeSha: unexpected,
      realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
      reviewPostedDescription: (verdict) => verdict.summary,
      reviewWorkerLockId: (runId) => runId,
      reviewerClockBoundMs: () => 60_000,
      reviewSubjectGit: unexpected,
    };
    const result = await runReview(host, {
      owner: "acme", repo: "remudero", prUrl,
      task: { id: TASK, files: ["src/lease.ts"], acceptance: [{ claim: "lease exists", proof: "grep: lease in src/lease.ts" }] },
      report: "lease", settingsFile: join(root, "settings.json"), config: { root, claudeBin: "/unused" } as never,
      log: (step: string, extra: Record<string, unknown> = {}) =>
        appendLedger(ledgerPath, { run_id: "findings-first", task_id: TASK, step, ...extra }),
      say: () => {}, account: (worker: WorkerResult) => worker,
      spawnReviewer: true,
      reviewerSpawnWorker: (async (_args: SpawnWorkerArgs): Promise<WorkerResult> => ({
        sessionId: "finding-order", costUsd: 0, numTurns: 1, text: `REVIEW_VERDICT 1: PASS\n${raised}`,
        blocks: [], stderr: "", subtype: "success", isError: false, apiError: false,
        permissionDenials: [], childEnvKeys: [], model: "sonnet", provider: "codex", servedModel: "reviewer", effort: "high",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
      })) as typeof import("#src/lib/worker.js").spawnWorker,
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120_000 },
      headCheckoutDir: root, ledgerPath, runId: "findings-first",
      disarm: () => "not-armed" as const, arm: () => ({ armed: false, reason: "test" }),
    } as never);
    assert.equal(result.state, "success");
    const steps = readLedgerLines(ledgerPath).map(row => String(row.step));
    const finding = steps.indexOf("review.finding"), posted = steps.indexOf("review.posted");
    assert.ok(finding >= 0 && posted >= 0, steps.join(","));
    assert.ok(finding < posted, `the findings precede the settled verdict: ${steps.join(",")}`);
  });

  test("W1-T15384 criterion 3: a baseline finding received after round 1 still reads as repeating", async (t) => {
    // A review publishes its verdict before it appends its findings, so head-0's baseline finding can reach the ledger
    // after round 1 re-raised it. Earlier means an earlier ROUND, never an earlier receipt.
    const delayed = (): Row[] => [
      { task_id: TASK, step: "fix.dispatch", round_id: "round-0", head_sha: "head-0", unmet_claims: [CLAIM] },
      { task_id: TASK, step: "fix.done", round_id: "round-0", head_sha: "head-0", pushed_head_sha: "head-1",
        fix_outcome: "FIXED", subtype: "success" },
      finding("head-1", "race-0"),
      finding("head-0", "race-0"),
      { task_id: TASK, step: "fix.dispatch", round_id: "round-1", head_sha: "head-1", unmet_claims: [CLAIM] },
      { task_id: TASK, step: "fix.done", round_id: "round-1", head_sha: "head-1", pushed_head_sha: "head-2",
        fix_outcome: "FIXED", subtype: "success" },
      finding("head-2", "race-0"),
    ];
    const facts = (ledger: Row[]) => ({ ...inputFacts(ledger), headSha: "head-2", strikesSpent: 2 });
    const live = buildFixProgressInput(facts(delayed()));
    assert.equal(live.signals.newFindingRounds, undefined, "both rounds re-raised the baseline key");
    assert.equal(live.signals.repeatedFindingRounds, 2);
    // The archive union orders by receipt time too; it must count the same.
    const ledgerPath = join(gitRepo({ scope: t, kind: "redesign-delayed-baseline" }).dir, "ledger.ndjson");
    writeFileSync(ledgerPath, delayed().map((row, index) =>
      JSON.stringify({ ...row, ts: new Date(NOW - 1000 + index).toISOString(), run_id: "delayed-fixture" })).join("\n") + "\n");
    const union = await buildFixProgressInputWithHostedProofs(facts(delayed()), undefined, () => readSweepRepairHistory(ledgerPath));
    assert.equal(union.signals.newFindingRounds, undefined);
    assert.equal(union.signals.repeatedFindingRounds, 2);
    // The in-order control and the delayed receipt dispatch the same one fix round on a change-approach.
    for (const rows of [history(() => ["race-0"]).slice(0, 7), delayed()]) {
      const f = sweepFixture(rows, changeApproach);
      await runSweep([{ ...pr(2), headSha: "head-2" }], f.deps, DEFAULT_SWEEP_POLICY);
      assert.equal(f.judged.at(-1)?.signals.newFindingRounds, undefined);
      assert.equal(f.judged.at(-1)?.signals.repeatedFindingRounds, 2);
      assert.equal(f.dispatched.length, 1, "a change-approach on repeating findings dispatches one fix round");
    }
  });

  test("W1-T15384 criterion 3: repeating findings or a continue verdict still dispatch a fix round", async (t) => {
    const repeat = sweepFixture(repeating(), changeApproach);
    await repeat.pass();
    assert.equal(repeat.judged.at(-1)?.signals.newFindingRounds, undefined);
    assert.equal(repeat.dispatched.length, 1, "a change-approach on repeating findings constrains the next round as today");

    const { ledgerPath, live } = rotatedFindings(t);
    const rotated = sweepFixture(live, changeApproach);
    rotated.deps.ledgerPath = ledgerPath;
    delete rotated.deps.readLedger;
    await rotated.pass();
    assert.equal(rotated.judged.at(-1)?.signals.newFindingRounds, undefined);
    assert.equal(rotated.judged.at(-1)?.signals.repeatedFindingRounds, 3);
    assert.equal(rotated.dispatched.length, 1, "rotation does not divert a repeating finding to redesign");

    const { routeFix } = fixCommandHelpers(fixCommandHost());
    const operator = await routeFix("OPEN", pr(), {
      ledgerPath, ledgerLines: () => live, escalate: () => assert.fail("unexpected escalation"),
      fixProgressJudge: async input => {
        assert.equal(input.signals.newFindingRounds, undefined);
        assert.equal(input.signals.repeatedFindingRounds, 3);
        return changeApproach(input);
      },
      dispatchFix: async () => true,
    });
    assert.equal(operator.outcome, "fixed");
    assert.equal((repeat.dispatched[0] as { progressApproach?: string }).progressApproach, "redesign the lease around one writer");

    const proceed = sweepFixture(newEachRound(), keepGoing);
    await proceed.pass();
    assert.equal(proceed.judged.at(-1)?.signals.newFindingRounds, 3);
    assert.equal(proceed.dispatched.length, 1, "the judge decides: a continue verdict dispatches whatever the count");
  });
});
