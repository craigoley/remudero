import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { recordBranchUpdate } from "#src/lib/branch-update.js";
import {
  actOnParkedPr, PARKED_PR_REMEDY_STEP, parkedPrFacts, parkedPrRemedy, takeParkedPrRemedy,
  type HeldRebuild, type ParkedPrContext, type ParkedPrDecision, type ParkedPrHost,
} from "#src/lib/parked-pr-remedy.js";
import {
  DESIGN_HOLD_MAIN_ADOPTION_FIELD, runSweep, type LiveStateResult, type OpenPrView, type SweepDeps, type UpdateBranchOutcome,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T16834: core #22133 (W1-T16794), 2026-12-13. Review failed twice at head 1ba4180b9 on one criterion (the diff
// stayed outside the task's declared files, an ops amendment declared the path minutes after the review's merge base).
// The fix round handed back NEEDS_DESIGN. At 08:13:28Z the design hold took main (update-branch via sweep:refresh, new
// head 2415b6503). At 08:26:39Z a pass whose open-PR list was 16.3 min old still saw 1ba4180b9, read the adoption as
// spent, closed the pull request at that head and filed a held rebuild; 08:27:50Z a second pass reused it and closed again.
// A close-and-rebuild now reads the live head first, and a head the sweep already moved files nothing and closes nothing.

type Row = { step: string } & Record<string, unknown>;

const TASK = "W1-T16834-FIXTURE";
const PR = 22133;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const HEAD_A = "1ba4180b9".padEnd(40, "0");
const HEAD_B = "2415b6503".padEnd(40, "0");
const MAIN = "c8d04192b".padEnd(40, "0");
const ADOPTED_AT = Date.parse("2026-12-13T08:13:28Z");
const CLOSED_AT = Date.parse("2026-12-13T08:26:39Z");
const SCOPE_CLAIM = "the diff stays inside the task's declared files";
const SCOPE_REASON = "canonical-task-scope-exceeded: scripts/write-only-ledger-step-baseline.json is not in the task's files";
const CLAIMS = ["a write-only ledger step needs a reader or a record-only reason", "the baseline only shrinks", SCOPE_CLAIM];
const TASK_FILES = ["src/lib/ledger-step-census.ts", "test/ledger/a-write-only-step-fails-the-census.test.ts"];
const PR_FILES = [...TASK_FILES, "scripts/write-only-ledger-step-baseline.json"];
const SHARD_REL = `plan/tasks.d/${TASK}-a-fixture-task.yaml`;
const shard = [`- id: ${TASK}`, "  title: \"A write-only ledger step fails the census\"", "  repo: remudero", "  files:",
  ...TASK_FILES.map(f => `    - ${f}`), "  status: queued", "  attempts: 0", "  acceptance:",
  ...CLAIMS.flatMap(c => [`    - claim: "${c}"`, `      proof: "grep: ${c.split(" ")[1]} in ${TASK_FILES[0]}"`]),
  "  rationale: |", "    WHY: a fixture.", ""].join("\n");
const HOLD_TEXT = `fix needs design at this exact head (round DESIGN-ROUND:1) — the diff needs ${PR_FILES[2]} declared, which the ` +
  "task's files do not name";

/** The production host's shape: a claim root on disk, the held-rebuild read, the pull request's own files. */
function parkedHost(t: TestContext, rebuilds: readonly HeldRebuild[] = []) {
  const calls = { reserve: 0, land: 0, shard: 0 };
  const landed: { relPath: string; content: string }[][] = [];
  const closed: string[] = [];
  const claimRoot = ownedFixtureDir(t, "w1-t16834-claims").dir;
  let next = 16814;
  const h: ParkedPrHost = {
    readTaskShard: async (id) => {
      calls.shard++;
      return id === TASK
        ? { outcome: "read", shard: { relPath: SHARD_REL, text: shard }, target: { owner: "o", repo: "remudero", checkoutDir: "/unused/checkout" } }
        : { outcome: "refused", reason: "task-absent" };
    },
    reserveTaskId: () => { calls.reserve++; return `W1-T${++next}`; },
    landTaskFiles: async (files) => {
      calls.land++;
      landed.push(files.map(f => ({ relPath: f.relPath, content: f.content })));
      return { prUrl: "https://github.com/o/remudero-ops/pull/4100", staged: files.map(f => f.relPath) };
    },
    closePr: async (prUrl) => { closed.push(prUrl); },
    readPrFiles: async () => PR_FILES,
    readHeldRebuilds: () => rebuilds,
    heldFollowUpClaimRoot: claimRoot,
  };
  return { h, calls, landed, closed, claims: () => listTree(join(claimRoot, "state")) };
}

function listTree(dir: string): string[] {
  try {
    return readdirSync(dir, { recursive: true }).map(String).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

const subject = { prNumber: PR, prUrl: PR_URL, headSha: HEAD_A, taskId: TASK,
  unmetCriteria: [{ claim: SCOPE_CLAIM, proof: "review", reason: SCOPE_REASON }] };

/** The decision actOnParkedPr reaches for #22133: the split's follow-up would declare paths the pull request changes. */
const closeDecision: ParkedPrDecision = { remedy: "close-and-rebuild",
  inputCriteria: [{ claim: SCOPE_CLAIM, reason: SCOPE_REASON, needsInput: true, ladderSpent: true }],
  reason: `the held follow-up of ${TASK} would declare 2 path(s) this pull request changes (${TASK_FILES.join(", ")}), so it ` +
    "could not dispatch while the pull request is open and the split would hold both; the pull request is closed and " +
    "rebuilt as a held task (W1-T16226)" };

function ctx(rows: Row[], readLiveHead?: ParkedPrContext["readLiveHead"]): ParkedPrContext {
  return { runId: "sweep-2026-12-13T08:26:39Z", ledgerTaskId: TASK, nowIso: new Date(CLOSED_AT).toISOString(),
    cause: "needs-design", text: HOLD_TEXT, append: (row) => { rows.push(row); },
    ...(readLiveHead === undefined ? {} : { readLiveHead }) };
}

test("W1-T16834 criterion 1: a close-and-rebuild whose live head moved reserves nothing, lands nothing and closes nothing", async t => {
  const host = parkedHost(t);
  const rows: Row[] = [];
  const reads: number[] = [];
  const outcome = await takeParkedPrRemedy(subject, closeDecision, [], host.h,
    ctx(rows, async () => { reads.push(1); return HEAD_B; }));
  assert.deepEqual(host.closed, [], "closePr is never called");
  assert.equal(host.calls.reserve, 0, "no task id is reserved");
  assert.equal(host.calls.land, 0, "no task file lands");
  assert.equal(host.calls.shard, 0, "the task file is not even read");
  assert.equal(reads.length, 1, "the live head is read once");
  assert.deepEqual(host.claims(), [], "no rebuild claim is taken");
  assert.deepEqual(rows.filter(r => r.step === PARKED_PR_REMEDY_STEP), [], "no parked_pr.remedy row");
  assert.deepEqual(rows, [{ run_id: "sweep-2026-12-13T08:26:39Z", task_id: TASK, step: "sweep.head_moved", pr_number: PR,
    pr_url: PR_URL, snapshot_head_sha: HEAD_A, live_head_sha: HEAD_B, remedy: "close-and-rebuild" }], "one sweep.head_moved row");
  assert.equal(outcome.heldTaskId, undefined);
  assert.equal(outcome.error, undefined);
  assert.match(outcome.reason, new RegExp(`${HEAD_A.slice(0, 8)}.*${HEAD_B.slice(0, 8)}`), "the reason names both heads");

  // Through actOnParkedPr, the split it starts from turns into this close (W1-T16226) and the pull request waits.
  const acted = parkedHost(t);
  const actedRows: Row[] = [];
  const facts = await parkedPrFacts(subject, { redChecks: [], designQuestion: HOLD_TEXT, fixModelOrder: ["fix"],
    designCoverage: { criteria: [SCOPE_CLAIM], checks: [] } }, [], acted.h);
  const split = parkedPrRemedy(facts);
  assert.equal(split.remedy, "split-follow-up", "the hold covers one of three criteria, so the ladder starts at a split");
  const answer = await actOnParkedPr(subject, split, facts, [], acted.h, ctx(actedRows, () => HEAD_B));
  assert.equal(answer.remedy, "close-and-rebuild");
  assert.equal(answer.disposition, "wait");
  assert.deepEqual(acted.closed, []);
  assert.equal(acted.calls.reserve + acted.calls.land, 0);
  assert.deepEqual(actedRows.map(r => r.step), ["sweep.head_moved"]);
});

test("W1-T16834 criterion 2: a queued held rebuild for the old head is not reused to close a pull request whose head moved", async t => {
  const queued: HeldRebuild[] = [{ id: "W1-T16815", prUrl: PR_URL, headSha: HEAD_A }];
  const host = parkedHost(t, queued);
  const rows: Row[] = [];
  const outcome = await takeParkedPrRemedy(subject, closeDecision, [], host.h, ctx(rows, () => HEAD_B));
  assert.deepEqual(host.closed, [], "closePr is never called for the reused rebuild");
  assert.equal(rows.some(r => r.step === PARKED_PR_REMEDY_STEP), false, "no reused parked_pr.remedy row");
  assert.deepEqual(rows.map(r => r.step), ["sweep.head_moved"]);
  assert.equal(outcome.heldTaskId, undefined);

  // Control: the same queue at an unmoved head reuses the rebuild and closes, as on origin/main.
  const same = parkedHost(t, queued);
  const sameRows: Row[] = [];
  const reused = await takeParkedPrRemedy(subject, closeDecision, [], same.h, ctx(sameRows, () => HEAD_A));
  assert.deepEqual(same.closed, [PR_URL]);
  assert.equal(reused.heldTaskId, "W1-T16815");
  assert.equal(sameRows.at(-1)?.reused, true);
});

/** Two passes of #22133: the design hold takes main, then a pass deciding from the list read before that update. */
function sweepWorld(rows: Row[], parked: ParkedPrHost, now: number, live: LiveStateResult | (() => never) | undefined) {
  const state = { escalated: 0, refreshed: 0, liveReads: 0 };
  const read = (): LiveStateResult => {
    state.liveReads++;
    if (typeof live === "function") return live();
    return live ?? { ok: false };
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t16834-ledger", runId: `sweep-${new Date(now).toISOString()}`, now: () => now,
    readLedger: () => rows, readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
    appendLine: (_path, row) => { rows.push(row as Row); },
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
    readTaskContractRevision: () => "contract-A",
    readMainTip: async () => MAIN,
    behindMainByPr: new Map([[PR, 4]]),
    // The production updater (updateBranchViaGh) writes its own branch.update_requested row.
    updateBranch: async (pr): Promise<UpdateBranchOutcome> => {
      state.refreshed++;
      recordBranchUpdate({ repo: "o/remudero", prNumber: pr.prNumber, via: "sweep:refresh", expectedHeadSha: pr.headSha, outcome: "updated" },
        row => { rows.push({ run_id: "branch-update", task_id: "SWEEP", step: String(row.step), ...row }); });
      return "updated";
    },
    arm: () => {}, close: () => {},
    escalate: () => { state.escalated++; },
    dispatchFix: () => {},
    claimFixAdmission: () => ({ admitted: true }),
    parkedPr: parked,
    snapshotPublishedAtMs: now - 978_812,
    listReadStartedAtMs: now - 978_812,
  };
  if (live !== undefined) {
    deps.readLiveState = read;
    deps.readLiveStateAtAct = read;
  }
  return { deps, state };
}

/** The review that failed at head A on the scope criterion, and the fix round that handed back NEEDS_DESIGN. */
function heldAtHeadA(): Row[] {
  const common = { task_id: TASK, head_sha: HEAD_A, run_id: "DESIGN-ROUND", host: "fixture-host", actor_pid: 777 };
  const round = { ...common, round_id: "DESIGN-ROUND:1", repair_pr_url: PR_URL };
  return [
    { ...round, step: "fix.dispatch", ts: "2026-12-13T04:40:02Z", mode: "review" },
    { ...common, step: "fix.needs_design", ts: "2026-12-13T04:53:31Z", contract_revision: "contract-A",
      reason: `the diff needs ${PR_FILES[2]} declared, which the task's files do not name`, covers_criteria: [SCOPE_CLAIM], covers_checks: [] },
    { ...round, step: "fix.done", ts: "2026-12-13T04:53:32Z", fix_outcome: "NEEDS_DESIGN", subtype: "success" },
  ];
}

const view = (): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD_A, checksState: "green", reviewState: "failure", ciFailures: [],
  unmetCriteria: [{ claim: SCOPE_CLAIM, proof: "review", met: false, reason: SCOPE_REASON }] as OpenPrView["unmetCriteria"],
  priorStrikes: 2, autoMergeArmed: false, lastActivityAt: new Date(ADOPTED_AT - 60_000).toISOString(),
});

const disposedOf = (rows: Row[], from: number) => rows.slice(from).findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;

/** Pass one takes main; returns the ledger it leaves, as the next pass reads it. */
async function adoptMain(t: TestContext): Promise<Row[]> {
  const rows = heldAtHeadA();
  const first = parkedHost(t);
  const adopt = sweepWorld(rows, first.h, ADOPTED_AT, { ok: true, state: "OPEN", headSha: HEAD_A });
  await runSweep([view()], adopt.deps);
  assert.equal(adopt.state.refreshed, 1, "the design hold takes main once");
  assert.equal(disposedOf(rows, 0)[DESIGN_HOLD_MAIN_ADOPTION_FIELD], "updated", "the adoption is recorded on sweep.disposed");
  assert.deepEqual(rows.filter(r => r.step === "branch.update_requested").map(r => [r.via, r.expected_head_sha, r.outcome]),
    [["sweep:refresh", HEAD_A, "updated"]]);
  assert.deepEqual(first.closed, []);
  return rows;
}

test("W1-T16834 criterion 3: runSweep deciding from a list read before the design hold's update closes nothing", async t => {
  const rows = await adoptMain(t);
  const from = rows.length;
  const parked = parkedHost(t);
  const pass = sweepWorld(rows, parked.h, CLOSED_AT, { ok: true, state: "OPEN", headSha: HEAD_B });
  await runSweep([view()], pass.deps);
  assert.ok(pass.state.liveReads > 0, "the pass read the live state");
  assert.deepEqual(parked.closed, [], "closePr is never called");
  assert.equal(parked.calls.reserve + parked.calls.land, 0, "no held rebuild is filed");
  assert.equal(rows.slice(from).some(r => r.step === PARKED_PR_REMEDY_STEP && r.closed === true), false,
    "no parked_pr.remedy row with closed true");
  const moved = rows.slice(from).find(r => r.step === "sweep.head_moved" && r.remedy === "close-and-rebuild");
  assert.deepEqual([moved?.snapshot_head_sha, moved?.live_head_sha], [HEAD_A, HEAD_B]);
  const disposed = disposedOf(rows, from);
  assert.equal(disposed.disposition, "wait");
  assert.match(String(disposed.reason), new RegExp(`^parked-pr remedy close-and-rebuild \\(W1-T12709\\): head moved from ` +
    `${HEAD_A.slice(0, 8)} to ${HEAD_B.slice(0, 8)}`), "the wait names the moved head");
  assert.equal(pass.state.escalated, 0);

  // Positive control: the same pass whose live read still shows head A closes and files the rebuild, as on origin/main.
  const control = await adoptMain(t);
  const controlFrom = control.length;
  const unmoved = parkedHost(t);
  await runSweep([view()], sweepWorld(control, unmoved.h, CLOSED_AT, { ok: true, state: "OPEN", headSha: HEAD_A }).deps);
  assert.deepEqual(unmoved.closed, [PR_URL], "an unmoved head is closed and rebuilt");
  assert.ok(control.slice(controlFrom).some(r => r.step === PARKED_PR_REMEDY_STEP && r.remedy === "close-and-rebuild" && r.closed === true));
});

test("W1-T16834 criterion 4: invariant:unmoved-close-unchanged, an unmoved, absent or unreadable live head closes as before", async t => {
  // The base: no live read at all, today's close-and-rebuild.
  const base = parkedHost(t);
  const baseRows: Row[] = [];
  const baseOutcome = await takeParkedPrRemedy(subject, closeDecision, [], base.h, ctx(baseRows));
  assert.deepEqual(base.closed, [PR_URL]);
  assert.equal(base.calls.reserve, 1);
  assert.equal(base.calls.land, 1);
  assert.equal(baseRows.at(-1)?.closed, true);

  const reads: Record<string, ParkedPrContext["readLiveHead"]> = {
    "the live head is the decided head": () => HEAD_A,
    "the read answers undefined": () => undefined,
    "the read resolves undefined": async () => undefined,
    "the read throws": () => { throw new Error("gh: HTTP 502"); },
    "the read rejects": async () => { throw new Error("gh: secondary rate limit"); },
  };
  for (const [name, read] of Object.entries(reads)) {
    const host = parkedHost(t);
    const rows: Row[] = [];
    const outcome = await takeParkedPrRemedy(subject, closeDecision, [], host.h, ctx(rows, read));
    assert.deepEqual(host.closed, base.closed, `${name}: closes as before`);
    assert.deepEqual(host.calls, base.calls, `${name}: reserves and lands as before`);
    assert.deepEqual(host.landed, base.landed, `${name}: lands the same files`);
    assert.deepEqual(rows, baseRows, `${name}: writes the same row`);
    assert.deepEqual(outcome, baseOutcome, `${name}: the same outcome`);
  }

  // A queued rebuild at an unmoved head is reused and closed as before.
  const queued: HeldRebuild[] = [{ id: "W1-T16815", prUrl: PR_URL, headSha: HEAD_A }];
  const reuseBase = parkedHost(t, queued);
  const reuseBaseRows: Row[] = [];
  await takeParkedPrRemedy(subject, closeDecision, [], reuseBase.h, ctx(reuseBaseRows));
  const reuse = parkedHost(t, queued);
  const reuseRows: Row[] = [];
  await takeParkedPrRemedy(subject, closeDecision, [], reuse.h, ctx(reuseRows, () => HEAD_A));
  assert.deepEqual([reuse.closed, reuseRows], [reuseBase.closed, reuseBaseRows]);

  // fix-on-pr and split-follow-up make no live read, whatever it would answer.
  const fixOnPr: ParkedPrDecision = { remedy: "fix-on-pr", inputCriteria: [], reason: "a fix round acts on 1 unmet criteria" };
  const splitFollowUp: ParkedPrDecision = { remedy: "split-follow-up", inputCriteria: closeDecision.inputCriteria,
    reason: "1 of the task's 3 criteria need operator input" };
  for (const decision of [fixOnPr, splitFollowUp]) {
    const plain = parkedHost(t);
    const plainRows: Row[] = [];
    const plainOutcome = await takeParkedPrRemedy(subject, decision, [], plain.h, ctx(plainRows));
    const host = parkedHost(t);
    const rows: Row[] = [];
    let readCount = 0;
    const outcome = await takeParkedPrRemedy(subject, decision, [], host.h, ctx(rows, () => { readCount++; return HEAD_B; }));
    assert.equal(readCount, 0, `${decision.remedy} makes no live read`);
    assert.deepEqual([rows, host.closed, host.calls, host.landed, outcome], [plainRows, plain.closed, plain.calls, plain.landed, plainOutcome],
      `${decision.remedy} is unchanged`);
  }
});
