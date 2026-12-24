import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import { PARKED_PR_REMEDY_STEP, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import type { Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildSweepEffects, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

// Operator ruling 2026-10-30. On 2026-10-29 seven fleet PRs (#15046, #15133, #15317, #15368, #15404, #15419, #15520) read
// refused-escalate for hours: the fix lane stood down ("fix needs design", "instrument edit only the operator can grant"),
// escalated once, and then every pass deduped that escalation. The SLO ladder only ever looked at blocked-ambiguous PRs,
// so nothing ended the wait. After HELD_ESCALATION_SLO_MS unanswered, the ladder's judged rebuild now acts on them.

const MIN = 60_000;
const NOW = Date.parse("2026-10-30T06:00:00.000Z");
const stamp = (offset = 0) => new Date(NOW + offset).toISOString();
const TASK = "W1-T10661";
const PR = 15404;
const HEAD = "f4a25ce".padEnd(40, "0");
const RUN = "held-escalation-run";
const HOLD_REASON = "the proof needs a PR-body publication path this task's files do not include";

/** A completed NEEDS_DESIGN fix round as the fix lane records it (#15419's shape: dispatch, needs_design, done). */
function designRound(heldForMs: number): Record<string, unknown>[] {
  const who = { task_id: TASK, head_sha: HEAD, run_id: RUN, host: "fleet-host", actor_pid: 4242,
    repair_pr_url: `https://github.com/acme/remudero/pull/${PR}`, round_id: `${RUN}:1:1` };
  return [
    { step: "fix.dispatch", ...who, mode: "reviewer-unmet", ts: stamp(-heldForMs - MIN) },
    { step: "fix.needs_design", ...who, reason: HOLD_REASON, contract_revision: "contract-A", ts: stamp(-heldForMs) },
    { step: "fix.done", ...who, fix_outcome: "NEEDS_DESIGN", ts: stamp(-heldForMs + 1000) },
  ];
}

function fixture(t: { after: (fn: () => void) => void }, heldForMs: number, clock = { now: NOW }, design = false,
  judge?: SweepDeps["fixProgressJudge"]) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}held-escalation-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const heldAt = stamp(-heldForMs);
  const rows: Record<string, unknown>[] = [
    { step: "sweep.disposed", pr_number: PR, head_sha: HEAD, task_id: TASK, run_id: RUN, disposition: "blocked-fixable",
      acted: true, ts: stamp(-heldForMs - 20 * MIN) },
    { step: "fix.dispatch", task_id: TASK, head_sha: HEAD, run_id: RUN, mode: "reviewer-unmet", strike: 1, ts: stamp(-heldForMs - 19 * MIN) },
    ...(design ? designRound(heldForMs) : [{ step: "fix.stood_down", task_id: TASK, head_sha: HEAD, run_id: RUN,
      site: "rung.needs_design", reason: HOLD_REASON, read_head_sha: HEAD, read_contract_revision: "contract-A", ts: heldAt }]),
  ];
  const calls: string[] = [];
  const judged: string[] = [];
  const logged: string[] = [];
  const open: OpenIssue[] = [];
  const closed = new Set<number>();
  const issues: IssueGateway = {
    ensureLabel: () => true, listOpen: () => open,
    create: (title, body) => {
      calls.push("create");
      const url = `https://github.com/acme/remudero/issues/${open.length + 1}`;
      open.push({ number: open.length + 1, url, title, body });
      return url;
    },
    comment: () => { calls.push("comment"); },
  };
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root,
    config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    log: () => undefined, issuesImpl: issues, ghRunImpl: () => undefined, nowMsImpl: () => NOW,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
  const deps: SweepDeps = {
    strikeLadder: effects.strikeLadder,
    fixProgressJudge: judge ?? (async (input) => {
      judged.push(String(input.parkedReason));
      return { verdict: "change-approach", reason: "the same round stood down twice", approach: "publish the proof through the PR body" };
    }),
    withRebuildCloseFence: async (_pr, _head, writeNote, close) => {
      if (!writeNote()) return { closed: false };
      await close();
      return { closed: true };
    },
    readTaskContractRevision: () => "contract-A",
    arm: () => { calls.push("arm"); },
    close: (candidate) => { calls.push("close"); closed.add(candidate.prNumber); },
    updateBranch: () => { calls.push("refresh"); return "updated"; },
    dispatchFix: () => { calls.push("fix"); },
    escalate: () => { calls.push("escalate"); },
    claimFixAdmission: () => ({ admitted: true }),
    readLiveState: (candidate) => ({ ok: true, state: closed.has(candidate.prNumber) ? "CLOSED" : "OPEN", headSha: candidate.headSha }),
    ledgerPath: join(root, "ledger.ndjson"), runId: RUN,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(clock.now).toISOString(), ...row }); }, now: () => clock.now,
    log: (step) => { logged.push(step); },
  } as SweepDeps;
  const pr: OpenPrView = {
    prNumber: PR, prUrl: `https://github.com/acme/remudero/pull/${PR}`, taskId: TASK, headSha: HEAD,
    headRefName: `run-${TASK}-1793254254355`, checksState: "green", reviewState: "failure",
    unmetCriteria: [{ claim: "the harness no longer spends a fix round on check:body-coverage", proof: "unit test: W1-T10661",
      met: false, reason: "the proof skips PR-body publication", proof_exec: "executed_pass" }],
    priorStrikes: 1, autoMergeArmed: false, lastActivityAt: stamp(-heldForMs),
    body: `Builds the remedy.\n\nRemudero-Task: ${TASK}\n`,
  };
  return { rows, calls, judged, logged, effects, pr, open, deps, sweep: () => runSweep([pr], deps) };
}

test("an unanswered fix-lane escalation past its SLO is judged, closed and requeued with the hold in its note", async (t) => {
  assert.equal(HELD_ESCALATION_SLO_MS, 6 * 60 * MIN);
  const f = fixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN);
  await f.sweep();
  assert.deepEqual(f.calls, ["close"], "the ladder rebuilds instead of re-escalating");
  assert.equal(f.logged.includes("sweep.slo_rung"), false, "an expired operator response window is a separate trigger");
  assert.ok(f.rows.some(r => r.step === "sweep.strike_ladder.requeued" && r.pr_number === PR), "the task is requeued");
  assert.equal(f.judged.length, 1, "the fix-progress judge decides before the close");
  assert.match(f.judged[0]!, /held on an unanswered escalation: fix stood down at rung\.needs_design/);
  const all = f.effects.strikeLadder!.readNotes(TASK);
  assert.deepEqual(all.map(note => note.author), ["strike-ladder-pending", "strike-ladder"]);
  const notes = all.filter(note => note.author === "strike-ladder");
  assert.match(notes[0]!.note, /Unanswered escalation it was held on: fix stood down at rung\.needs_design/);
  assert.ok(notes[0]!.note.includes(HOLD_REASON), "the next build reads why the last one stopped");
  assert.match(notes[0]!.note, /approach: publish the proof through the PR body/);
  assert.match(notes[0]!.note, /Unmet claims: the harness no longer spends a fix round on check:body-coverage/);
});

test("the same escalation inside its SLO is escalated once and then held, with no close", async (t) => {
  const f = fixture(t, HELD_ESCALATION_SLO_MS - 10 * MIN);
  await f.sweep();
  assert.deepEqual(f.calls, ["escalate"]);
  for (let pass = 0; pass < 2; pass++) await f.sweep();
  assert.deepEqual(f.calls, ["escalate"], "no second issue and no close inside the SLO");
  assert.equal(f.rows.some(r => r.step === "sweep.strike_ladder.requeued"), false);
});

test("an escalation already delivered inside its SLO reaches the ladder once the SLO passes, without a second issue", async (t) => {
  const clock = { now: NOW };
  const f = fixture(t, HELD_ESCALATION_SLO_MS - 10 * MIN, clock);
  await f.sweep();
  assert.deepEqual(f.calls, ["escalate"]);
  clock.now = NOW + 20 * MIN;
  await f.sweep();
  assert.deepEqual(f.calls, ["escalate", "close"], "the deduped escalation is closed and requeued, not re-escalated");
  assert.ok(f.rows.some(r => r.step === "sweep.strike_ladder.requeued" && r.pr_number === PR));
});

test("a terminal design handoff nobody answered is rebuilt past its SLO, and held inside it", async (t) => {
  const aged = fixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN, { now: NOW }, true);
  await aged.sweep();
  assert.deepEqual(aged.calls, ["close"]);
  const notes = aged.effects.strikeLadder!.readNotes(TASK);
  assert.match(notes[0]!.note, /Unanswered escalation it was held on: fix needs design at this exact head/);
  const fresh = fixture(t, HELD_ESCALATION_SLO_MS - 10 * MIN, { now: NOW }, true);
  await fresh.sweep();
  assert.deepEqual(fresh.calls, ["escalate"]);
});

test("a ladder that holds past the SLO escalates once, records why, and never escalates twice", async (t) => {
  const f = fixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN, { now: NOW }, false, async () => { throw new Error("judge unreachable"); });
  await f.sweep();
  assert.deepEqual(f.calls, ["escalate"], "no verdict, so no close: the person is still asked once");
  const first = f.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;
  assert.equal(typeof first.held_escalation_ladder, "string", "the ladder's hold reason is on the row");
  await f.sweep();
  assert.deepEqual(f.calls, ["escalate"], "the delivered escalation is not sent again while the ladder holds");
  const second = f.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;
  assert.equal(second.acted, false);
  assert.match(String(second.stand_down_reason), /escalated once for this head .*; ladder: /);
});

// W1-T18607. The fix lane asked a person about a merge conflict it may not resolve (core #23625's was in src/lib/review.ts).
const CONFLICT_ISSUE = "https://github.com/acme/remudero/issues/90";

function conflictFixture(t: { after: (fn: () => void) => void }, heldForMs: number, cause = "conflict") {
  const f = fixture(t, heldForMs);
  Object.assign(f.pr, { reviewState: "none", unmetCriteria: [], mergeState: "dirty", mergeable: false,
    mergeConflict: { base: "main", baseSha: "b".repeat(40), oursIntent: "ours", theirsIntent: "theirs",
      files: [{ path: "src/lib/review.ts", oursDeleted: 1, theirsDeleted: 1 }] } });
  f.open.push({ number: 90, url: CONFLICT_ISSUE, title: `[BLOCKED] ${TASK}`,
    body: `**Task:** ${TASK}\n**Class:** BLOCKED\n${f.pr.prUrl}\n**Head:** ${HEAD}\n**Cause:** ${cause}\n` });
  Object.assign(f.rows[0]!, { disposition: "conflicted" });
  Object.assign(f.rows[1]!, { mode: "merge-conflict" });
  Object.assign(f.rows[2]!, { site: "rung.strike",
    reason: `a needs-human escalation for this exact (task, PR, head ${HEAD}, cause) is ALREADY OPEN and awaiting a human (${CONFLICT_ISSUE})` });
  f.deps.readOpenEscalations = async () => f.open;
  return f;
}

const parkedHost = (calls: string[]): ParkedPrHost => ({
  planFilingTarget: { owner: "acme", repo: "remudero", checkoutDir: "/unused" },
  readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }), reserveTaskId: () => "W1-T910661",
  landTaskFiles: async () => ({ prUrl: "https://github.com/acme/remudero/pull/99" }), closePr: async () => { calls.push("parked-close"); },
});

test("W1-T18607 criterion 1: a merge conflict nobody answered for six hours is closed and its task is queued again", async (t) => {
  const f = conflictFixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN);
  await f.sweep();
  assert.deepEqual(f.calls, ["close"], "the ladder rebuilds; no fix round and no second question");
  assert.ok(f.rows.some(r => r.step === "sweep.strike_ladder.requeued" && r.pr_number === PR), "the task is requeued");
  assert.match(f.judged[0]!, /held on an unanswered escalation: fix stood down on an already-open needs-human escalation/);
  assert.equal(f.effects.strikeLadder!.readNotes(TASK).filter(note => note.author === "strike-ladder").length, 1, "the next build reads why the last one stopped");
});

test("W1-T18607 criterion 2: the parked-PR remedy never sends an unanswered merge conflict to a review", async (t) => {
  const f = conflictFixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN);
  f.deps.parkedPr = parkedHost(f.calls);
  await f.sweep();
  assert.deepEqual(f.calls, ["close"]);
  assert.equal(f.rows.some(r => r.step === PARKED_PR_REMEDY_STEP), false, "no fix-on-pr remedy is recorded for the conflict");
});

test("W1-T18607 criterion 3: a merge conflict asked about for less than six hours is not closed", async (t) => {
  const f = conflictFixture(t, HELD_ESCALATION_SLO_MS - 10 * MIN);
  await f.sweep();
  assert.equal(f.calls.includes("close"), false);
  assert.equal(f.judged.length, 0, "no judge is asked about a rebuild");
});

test("W1-T18607 criterion 4: an open question about something other than the conflict never closes a conflicting pull request", async (t) => {
  const f = conflictFixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN, "review");
  await f.sweep();
  assert.deepEqual(f.calls, ["fix"], "the conflict still gets its own round");
});

test("W1-T18607 criterion 5: a person's answer that no round has used yet keeps the pull request open", async (t) => {
  const f = conflictFixture(t, HELD_ESCALATION_SLO_MS + 10 * MIN);
  Object.assign(f.pr, { pendingAnswer: { constraint: "keep both sides", questionTs: stamp(-MIN) } });
  await f.sweep();
  assert.equal(f.calls.includes("close"), false);
});
