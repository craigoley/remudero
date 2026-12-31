import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  PARKED_PR_REMEDY_STEP, takeParkedPrRemedy,
  type HeldRebuild, type ParkedPrContext, type ParkedPrDecision, type ParkedPrHost,
} from "#src/lib/parked-pr-remedy.js";
import { DESIGN_HOLD_MAIN_ADOPTION_FIELD, runSweep, type LiveStateResult, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T19925: core #25351, 2026-12-29. The close was decided at 14:25:19Z on head 112892ec52, the fix 84c7914b31 was pushed by
// 14:28:10Z while the held rebuild landed, and the pull request was closed at 14:28:33Z. The head was read once, at the start.

type Row = { step: string } & Record<string, unknown>;

const TASK = "W1-T19925-FIXTURE";
const PR = 25351;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const HEAD_A = "112892ec52".padEnd(40, "0");
const HEAD_B = "84c7914b31".padEnd(40, "0");
const DECIDED_AT = Date.parse("2026-12-29T14:25:19Z");
const CLAIM = "the diff stays inside the task's declared files";
const REASON = "canonical-task-scope-exceeded: scripts/a-fixture-baseline.json is not in the task's files";
const FILES = ["src/lib/a-fixture.ts", "test/ledger/a-fixture.test.ts"];
const SHARD = { relPath: `plan/tasks.d/${TASK}-a-fixture-task.yaml`, text: [`- id: ${TASK}`, "  title: \"A fixture task\"", "  repo: remudero",
  "  files:", ...FILES.map(f => `    - ${f}`), "  status: queued", "  attempts: 0", "  acceptance:",
  `    - claim: "${CLAIM}"`, `      proof: "grep: fixture in ${FILES[0]}"`, "  rationale: |", "    WHY: a fixture.", ""].join("\n") };

/** A host whose landing and held-rebuild read can each see the branch move, as a push during the landing does. */
function parkedHost(t: TestContext, opts: { rebuilds?: readonly HeldRebuild[]; onLand?: () => void; onHeldRead?: () => void } = {}) {
  const closed: string[] = [];
  const landed: string[] = [];
  const host: ParkedPrHost = {
    readTaskShard: async (id) => id === TASK
      ? { outcome: "read", shard: SHARD, target: { owner: "o", repo: "remudero", checkoutDir: "/unused/checkout" } }
      : { outcome: "refused", reason: "task-absent" },
    reserveTaskId: () => "W1-T19990",
    landTaskFiles: async (files) => {
      landed.push(...files.map(f => f.relPath));
      opts.onLand?.();
      return { prUrl: "https://github.com/o/remudero-ops/pull/9330", staged: files.map(f => f.relPath) };
    },
    closePr: async (prUrl) => { closed.push(prUrl); },
    readPrFiles: async () => FILES,
    readHeldRebuilds: () => { opts.onHeldRead?.(); return opts.rebuilds ?? []; },
    heldFollowUpClaimRoot: ownedFixtureDir(t, "w1-t19925-claims").dir,
  };
  return { host, closed, landed };
}

const unmet = [{ claim: CLAIM, proof: "review", reason: REASON }];
const subject = { prNumber: PR, prUrl: PR_URL, headSha: HEAD_A, taskId: TASK, unmetCriteria: unmet };
const close: ParkedPrDecision = { remedy: "close-and-rebuild", reason: "no part of the pull request can merge without operator input",
  inputCriteria: [{ claim: CLAIM, reason: REASON, needsInput: true, ladderSpent: true }] };
const context = (rows: Row[], readLiveHead: ParkedPrContext["readLiveHead"]): ParkedPrContext => ({ runId: "sweep-fixture", ledgerTaskId: TASK,
  nowIso: new Date(DECIDED_AT).toISOString(), cause: "needs-design", text: REASON, append: (row) => { rows.push(row); }, readLiveHead });
const takenRows = (rows: readonly Row[]) => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP);

test("W1-T19925 criterion 1: a head that moves during the landing closes nothing", async t => {
  let head = HEAD_A;
  const moving = parkedHost(t, { onLand: () => { head = HEAD_B; } });
  const rows: Row[] = [];
  const outcome = await takeParkedPrRemedy(subject, close, [], moving.host, context(rows, () => head));
  assert.ok(moving.landed.length > 0, "the held rebuild landed before the head was read again");
  assert.deepEqual(moving.closed, [], "the pull request stays open");
  assert.deepEqual(takenRows(rows), [], "no taken row says it was closed");
  assert.equal(outcome.liveHeadSha, HEAD_B);
  assert.equal(outcome.heldTaskId, undefined, "the caller does not read a rebuild as taken");
  assert.equal(outcome.error, undefined);

  // Control: the same landing with an unmoved head closes and says so.
  const still = parkedHost(t);
  const stillRows: Row[] = [];
  await takeParkedPrRemedy(subject, close, [], still.host, context(stillRows, () => HEAD_A));
  assert.deepEqual(still.closed, [PR_URL]);
  assert.deepEqual(takenRows(stillRows).map(r => [r.outcome, r.closed]), [["taken", true]]);
});

test("W1-T19925 criterion 2: a head that moves before the reused rebuild closes nothing", async t => {
  const rebuilds: HeldRebuild[] = [{ id: "W1-T19989", prUrl: PR_URL, headSha: HEAD_A }];
  let head = HEAD_A;
  const moving = parkedHost(t, { rebuilds, onHeldRead: () => { head = HEAD_B; } });
  const rows: Row[] = [];
  const outcome = await takeParkedPrRemedy(subject, close, [], moving.host, context(rows, () => head));
  assert.deepEqual(moving.closed, []);
  assert.deepEqual(moving.landed, [], "nothing new is filed either");
  assert.deepEqual(rows.map(r => [r.step, r.held_task_id]), [["sweep.head_moved", "W1-T19989"]]);
  assert.equal(outcome.liveHeadSha, HEAD_B);

  const still = parkedHost(t, { rebuilds });
  const stillRows: Row[] = [];
  await takeParkedPrRemedy(subject, close, [], still.host, context(stillRows, () => HEAD_A));
  assert.deepEqual(still.closed, [PR_URL]);
  assert.equal(takenRows(stillRows).at(-1)?.reused, true);
});

test("W1-T19925 criterion 3: the stand-down row names both heads and the held task", async t => {
  let head = HEAD_A;
  const moving = parkedHost(t, { onLand: () => { head = HEAD_B; } });
  const rows: Row[] = [];
  const outcome = await takeParkedPrRemedy(subject, close, [], moving.host, context(rows, () => head));
  assert.deepEqual(rows, [{ run_id: "sweep-fixture", task_id: TASK, step: "sweep.head_moved", pr_number: PR, pr_url: PR_URL,
    snapshot_head_sha: HEAD_A, live_head_sha: HEAD_B, remedy: "close-and-rebuild", held_task_id: "W1-T19990" }]);
  assert.match(outcome.reason, new RegExp(`${HEAD_A.slice(0, 8)} to ${HEAD_B.slice(0, 8)}.*W1-T19990 stays held`));
});

test("W1-T19925 criterion 5: a sweep's close reads the head fresh, not from a saved answer", async t => {
  // GitHub's answer is kept for up to a minute, so a read that does not ask for a fresh one still names the replaced head.
  const rows: Row[] = [
    { step: "fix.dispatch", ts: "2026-12-29T13:40:02Z", mode: "review" },
    { step: "fix.needs_design", ts: "2026-12-29T13:53:31Z", contract_revision: "contract-A", reason: REASON, covers_criteria: [CLAIM], covers_checks: [] },
    { step: "fix.done", ts: "2026-12-29T13:53:32Z", fix_outcome: "NEEDS_DESIGN", subtype: "success" },
  ].map(row => ({ ...row, task_id: TASK, head_sha: HEAD_A, run_id: "DESIGN-ROUND", host: "fixture-host", actor_pid: 777, round_id: "DESIGN-ROUND:1",
    repair_pr_url: PR_URL }));
  // The hold has already taken main once at this head, so the pass goes on to the parked remedy.
  rows.push({ step: "sweep.disposed", ts: "2026-12-29T14:00:00Z", task_id: TASK, pr_number: PR, head_sha: HEAD_A, disposition: "wait",
    [DESIGN_HOLD_MAIN_ADOPTION_FIELD]: "updated" });
  const sweep = async (pushedWhileLanding: boolean) => {
    const ledger: Row[] = [...rows];
    let head = HEAD_A;
    const parked = parkedHost(t, { onLand: () => { if (pushedWhileLanding) head = HEAD_B; } });
    const read = (_pr: OpenPrView, fresh?: true): LiveStateResult => ({ ok: true, state: "OPEN", headSha: fresh === true ? head : HEAD_A });
    const deps: SweepDeps = {
      ledgerPath: "/unused/w1-t19925-ledger", runId: "sweep-fixture", now: () => DECIDED_AT, readLedger: () => ledger,
      readHeadContractRefreshHistory: async () => ({ complete: true, lines: ledger }), appendLine: (_path, row) => { ledger.push(row as Row); },
      fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
      readTaskContractRevision: () => "contract-A", readMainTip: async () => "a".repeat(40), behindMainByPr: new Map([[PR, 4]]),
      updateBranch: async () => "updated" as const,
      arm: () => {}, close: () => {}, escalate: () => {}, dispatchFix: () => {}, claimFixAdmission: () => ({ admitted: true }),
      parkedPr: parked.host, readLiveState: read,
    };
    const view = { prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD_A, checksState: "green", reviewState: "failure", ciFailures: [],
      unmetCriteria: [{ ...unmet[0]!, met: false }] as OpenPrView["unmetCriteria"], priorStrikes: 2, autoMergeArmed: false,
      lastActivityAt: new Date(DECIDED_AT - 60_000).toISOString() } as OpenPrView;
    await runSweep([view], deps);
    return { closed: parked.closed, landed: parked.landed.length, moved: ledger.filter(r => r.step === "sweep.head_moved" && r.remedy === "close-and-rebuild") };
  };
  const pushed = await sweep(true);
  assert.ok(pushed.landed > 0, "the held rebuild landed first");
  assert.deepEqual(pushed.closed, [], "the saved answer's old head closes nothing");
  assert.equal(pushed.moved.length, 1);
  assert.deepEqual((await sweep(false)).closed, [PR_URL], "control: an unmoved head is still closed");
});
