/**
 * W1-T15461: a hand fix pushed to a PR can race a fleet fix round. The operator merge hold stops arm and merge only, and
 * the fleet pause ref stops every PR. `rmd merge-hold --fix` holds the fix lane off ONE PR: while a confirmed fix hold
 * stands, neither sweep surface claims a fix round on it. With no hold, or after its release, nothing changes.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { appendLedger, DECISION_RELEVANT_LEDGER_STEPS, ledgerExceedsRotationCeiling, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import {
  applyOperatorMergeHold,
  authorizeMergeHoldWrite,
  gatherMergeHoldActor,
  humanTerminalActorProbe,
  parseOperatorMergeHoldArgs,
  type OperatorMergeHoldInput,
} from "#src/lib/operator-merge-hold.js";
import { automergeHoldFromLedger, fixHoldFromLedger, type MergeHoldActor } from "#src/lib/review.js";
import { FIX_CLAIM_YIELDED_STEP, fixRoundsInFlight } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  DEFAULT_SWEEP_POLICY,
  drainDetachedSweepActions,
  runSweep,
  runSweepLightPass,
  withFullSweepRepairAdmission,
  type OpenPrView,
  type SweepDeps,
  type SweepPolicy,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const RECENT = "2026-12-01T11:00:00Z";
type Row = Record<string, unknown>;

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15461-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function parsed(args: string[]): OperatorMergeHoldInput {
  const result = parseOperatorMergeHoldArgs(args);
  assert.ok(result.ok, `parses: ${JSON.stringify(result)}`);
  return result.input;
}

const HUMAN: MergeHoldActor = gatherMergeHoldActor(humanTerminalActorProbe());
const AGENT: MergeHoldActor = { ...HUMAN, kind: "agent", agent_markers: ["CLAUDECODE"], session: "s-15461" };

const engageArgs = (pr: number, by = "craig") =>
  ["--fix", "engage", "--pr", String(pr), "--by", by, "--reason", "hand fix landing", "--confirm"];
const releaseArgs = (pr: number) => ["--fix", "release", "--pr", String(pr), "--by", "craig", "--reason", "landed", "--confirm"];

/** The row a confirmed writer leaves, as `applyOperatorMergeHold` writes it. */
function holdRow(pr: number, step: "fix.hold_engaged" | "fix.hold_released", authority = "interactive-cli"): Row {
  return { ts: RECENT, run_id: `OPERATOR-FIX-HOLD-${pr}`, task_id: `PR-${pr}`, step, lane: "operator", by: "craig",
    reason: "hand fix landing", authority, pr_number: pr };
}

function writeLedger(path: string, rows: Row[]): void {
  writeFileSync(path, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

function pr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 1, prUrl: "https://github.com/o/r/pull/1", taskId: "W1-T15461-FIXTURE", reviewState: "pending",
    checksState: "pending", unmetCriteria: [], priorStrikes: 0, lastActivityAt: RECENT, createdAt: RECENT, headSha: "head-1",
    autoMergeArmed: false, ...over,
  };
}

/** A PR the fix lane would repair: a failing review with an executed-fail criterion on green CI. */
function fixablePr(n: number): OpenPrView {
  return pr({
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`, headSha: `fix-${n}`, reviewState: "failure",
    checksState: "green",
    unmetCriteria: [{ claim: "repair it", proof: "unit test: repair", met: false, reason: "not done", proof_exec: "executed_fail" }],
  });
}

function reviewPr(n: number): OpenPrView {
  return pr({ prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-R${n}`, headSha: `review-${n}`,
    reviewState: "none", checksState: "green" });
}

function policy(): SweepPolicy {
  return { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 1, reviewLaneMax: 3,
    reviewCapacity: { ...DEFAULT_SWEEP_POLICY.reviewCapacity, hostWorkerBudget: 4 } };
}

interface Pass { fixed: number[]; reviewed: number[]; armed: number[]; logged: Row[] }

function passDeps(path: string, seen: Pass, runId: string): SweepDeps {
  return {
    arm: (candidate: OpenPrView) => { seen.armed.push(candidate.prNumber); },
    close: () => {}, escalate: () => {},
    dispatchFix: (candidate: OpenPrView) => { seen.fixed.push(candidate.prNumber); },
    postReview: (candidate: OpenPrView) => { seen.reviewed.push(candidate.prNumber); },
    log: (step: string, fields: Row = {}) => { seen.logged.push({ step, ...fields }); },
    ledgerPath: path, runId, now: () => NOW, readActiveWorkerCount: () => 0,
  } as unknown as SweepDeps;
}

/** One full pass (the production wrapper) and one light pass over `prs`, against the ledger at `path`. */
async function bothSurfaces(path: string, prs: OpenPrView[]): Promise<{ full: Pass; light: Pass }> {
  const full: Pass = { fixed: [], reviewed: [], armed: [], logged: [] };
  const light: Pass = { fixed: [], reviewed: [], armed: [], logged: [] };
  try {
    await runSweep(prs, withFullSweepRepairAdmission(passDeps(path, full, "SWEEP-T15461")), policy());
    await drainDetachedSweepActions();
    // A fresh head per surface, so the light pass is not deduped behind the full pass's own claim.
    const lightPrs = prs.map((p) => ({ ...p, headSha: `${p.headSha}-light` }));
    await runSweepLightPass(lightPrs, passDeps(path, light, "LIGHT-T15461"), policy());
  } finally {
    await drainDetachedSweepActions();
  }
  return { full, light };
}

const yieldedTo = (logged: Row[], cause: string) =>
  logged.filter((row) => row.step === FIX_CLAIM_YIELDED_STEP && row.cause === cause);

test("W1-T15461 criterion 1: `merge-hold --fix` engage and release each write one fix.hold row under a confirmed authority", (t) => {
  const path = join(tempDir(t), "ledger.ndjson");
  // The real default reader and appender (no deps), against a real file.
  const engaged = applyOperatorMergeHold(path, parsed(engageArgs(42)), { actor: HUMAN });
  assert.equal(engaged.written, true);
  assert.equal(engaged.scope, "PR #42 (fix lane)");
  let rows = readLedgerLines(path);
  assert.deepEqual(rows.map((row) => [row.step, row.authority, row.pr_number, row.by]),
    [["fix.hold_engaged", "interactive-cli", 42, "craig"]], "THE CLAIM: one fix.hold_engaged row, interactive-cli");
  assert.match(String(rows[0].run_id), /^OPERATOR-FIX-HOLD-/);
  assert.equal(fixHoldFromLedger(rows, 42)?.by, "craig", "the reader holds the PR");
  assert.equal(automergeHoldFromLedger(rows, 42), undefined, "a fix hold is not a merge hold");

  const released = applyOperatorMergeHold(path, parsed(releaseArgs(42)), { actor: HUMAN });
  assert.equal(released.written, true);
  rows = readLedgerLines(path);
  assert.deepEqual(rows.map((row) => [row.step, row.authority]),
    [["fix.hold_engaged", "interactive-cli"], ["fix.hold_released", "interactive-cli"]], "THE CLAIM: one fix.hold_released row");
  assert.equal(fixHoldFromLedger(rows, 42), undefined);
  assert.equal(applyOperatorMergeHold(path, parsed(releaseArgs(42))).written, false, "a second release writes nothing");
  assert.equal(readLedgerLines(path).length, 2);

  // The console's confirmed path is the merge hold's second authority, and the fix reader honours it the same way.
  const consolePath = join(tempDir(t), "console.ndjson");
  applyOperatorMergeHold(consolePath, { ...parsed(engageArgs(43)), authority: "console-confirmed" });
  assert.equal(fixHoldFromLedger(readLedgerLines(consolePath), 43)?.reason, "hand fix landing");

  // An agent that declares itself writes an audit row the reader never takes as a hold.
  const agentInput = parsed(engageArgs(44, "agent:s-15461"));
  const authorized = authorizeMergeHoldWrite(agentInput, AGENT);
  assert.ok(authorized.ok);
  assert.equal(authorized.input.authority, "agent-cli");
  const agentPath = join(tempDir(t), "agent.ndjson");
  assert.equal(applyOperatorMergeHold(agentPath, authorized.input, { actor: AGENT }).written, true);
  const agentRows = readLedgerLines(agentPath);
  assert.deepEqual(agentRows.map((row) => [row.step, row.authority]), [["fix.hold_engaged", "agent-cli"]], "recorded for audit");
  assert.equal(fixHoldFromLedger(agentRows, 44), undefined, "THE CLAIM: an agent-cli row is never read as a hold");
  assert.equal(authorizeMergeHoldWrite(parsed(engageArgs(44, "craig")), AGENT).ok, false, "an agent naming a human is refused");

  // The parser: a fix hold names one PR, and `--fix` must precede the action.
  const fleet = parseOperatorMergeHoldArgs(["--fix", "engage", "--by", "craig", "--reason", "r", "--confirm"]);
  assert.equal(fleet.ok, false);
  assert.match(fleet.ok ? "" : fleet.error, /requires `--pr <n>`/);
  const noAction = parseOperatorMergeHoldArgs(["--fix", "hold", "--pr", "1"]);
  assert.match(noAction.ok ? "" : noAction.error, /`--fix` must be followed by `engage` or `release`/);
  assert.equal(parseOperatorMergeHoldArgs(["engage", "--fix", "--pr", "1", "--by", "c", "--reason", "r", "--confirm"]).ok, false,
    "`--fix` after the action is an unknown flag");
  assert.equal(parsed(engageArgs(1)).scope, "fix");
  assert.equal(parsed(["engage", "--pr", "1", "--by", "c", "--reason", "r", "--confirm"]).scope, undefined, "the merge hold is unchanged");
  assert.throws(() => applyOperatorMergeHold(path, { ...parsed(engageArgs(1)), prNumber: undefined }), /a fix hold is per PR/);
});

test("W1-T15461 criterion 2: while a confirmed fix hold stands, neither sweep surface starts a fix round on the PR", async (t) => {
  const path = join(tempDir(t), "ledger.ndjson");
  writeLedger(path, [holdRow(501, "fix.hold_engaged")]);
  const { full, light } = await bothSurfaces(path, [fixablePr(501), fixablePr(502)]);
  for (const [surface, seen] of [["full", full], ["light", light]] as const) {
    assert.deepEqual(seen.fixed, [502], `THE CLAIM (${surface}): the held PR gets no fix round; its unheld peer does`);
    assert.deepEqual(yieldedTo(seen.logged, "fix_hold").map((row) => [row.surface, row.pr_number, row.held_by]),
      [[surface, 501, "craig"]], `THE CLAIM (${surface}): the claim yields with cause fix_hold, naming who held it`);
    assert.match(String(yieldedTo(seen.logged, "fix_hold")[0].reason), /fix hold on #501 by craig/);
  }
  assert.equal(readLedgerLines(path).some((row) => row.step === "fix.dispatch" && row.task_id === "W1-T501"), false,
    "THE CLAIM: no fix.dispatch row for the held PR");
  assert.equal(fixRoundsInFlight(), 0, "THE CLAIM: no fix child is queued or running");
});

test("W1-T15461 criterion 3: with no fix hold, or after its release, the sweep behaves as main, and a hold never blocks review, arm or merge", async (t) => {
  // invariant:no-hold-no-change
  const none = join(tempDir(t), "none.ndjson");
  writeLedger(none, []);
  const clear = await bothSurfaces(none, [fixablePr(601)]);
  const releasedPath = join(tempDir(t), "released.ndjson");
  writeLedger(releasedPath, [holdRow(601, "fix.hold_engaged"), holdRow(601, "fix.hold_released")]);
  const released = await bothSurfaces(releasedPath, [fixablePr(601)]);
  for (const seen of [clear.full, clear.light, released.full, released.light]) {
    assert.deepEqual(seen.fixed, [601], "THE CLAIM: the fix round starts exactly as with no hold row");
    assert.deepEqual(yieldedTo(seen.logged, "fix_hold"), []);
  }
  // A hold on another PR, a fleet-shaped row and an agent row hold nothing here.
  const otherPath = join(tempDir(t), "other.ndjson");
  writeLedger(otherPath, [holdRow(999, "fix.hold_engaged"), { ...holdRow(601, "fix.hold_engaged"), pr_number: undefined },
    holdRow(601, "fix.hold_engaged", "agent-cli")]);
  assert.equal(fixHoldFromLedger(readLedgerLines(otherPath), 601), undefined);
  assert.deepEqual((await bothSurfaces(otherPath, [fixablePr(601)])).full.fixed, [601]);

  // A held PR is still reviewed, and a held PR that is ready is still armed: the fix hold is not a merge hold.
  const heldPath = join(tempDir(t), "held.ndjson");
  const ready = pr({ prNumber: 603, prUrl: "https://github.com/o/r/pull/603", taskId: "W1-T603", headSha: "ready-603",
    reviewState: "success", checksState: "green", mergeState: "clean" } as Partial<OpenPrView>);
  // The live verdict the arm reads, for both surfaces' heads.
  const verdicts = ["ready-603", "ready-603-light"].map((head) => ({ ts: RECENT, run_id: "review-603", task_id: "W1-T603",
    step: "review.posted", head_sha: head, pr_url: ready.prUrl, state: "success", capped: false }));
  writeLedger(heldPath, [...verdicts, holdRow(602, "fix.hold_engaged"), holdRow(603, "fix.hold_engaged")]);
  const held = await bothSurfaces(heldPath, [reviewPr(602), ready]);
  assert.ok(held.full.reviewed.includes(602), "THE CLAIM: a fix hold never blocks review");
  const unheldPath = join(tempDir(t), "unheld.ndjson");
  writeLedger(unheldPath, verdicts);
  const unheld = await bothSurfaces(unheldPath, [reviewPr(602), ready]);
  assert.ok(unheld.full.armed.includes(603), "positive control: the ready PR arms with no hold");
  assert.deepEqual(held.full.armed, unheld.full.armed, "THE CLAIM: a fix hold never blocks arm");
  assert.deepEqual(held.light.armed, unheld.light.armed, "on either surface");
  assert.equal(automergeHoldFromLedger(readLedgerLines(heldPath), 603), undefined, "THE CLAIM: nor merge");
});

test("W1-T15461 criterion 4: fix.hold rows survive ledger rotation and carry-pruning the way automerge hold rows do", (t) => {
  const path = join(tempDir(t), "ledger.ndjson");
  const unbounded = { ceilingBytes: Number.MAX_SAFE_INTEGER };
  const prUrl = "https://github.com/o/r/pull/701";
  const steps = ["fix.hold_engaged", "fix.hold_released", "automerge.hold_engaged", "automerge.hold_released"];
  for (const step of steps) assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step} is carried`);
  appendLedger(path, { run_id: "op-1", task_id: "PR-701", step: "fix.hold_engaged", by: "craig", reason: "hand fix landing",
    authority: "interactive-cli", pr_number: 701, pr_url: prUrl } as LedgerLine, unbounded);
  appendLedger(path, { run_id: "op-2", task_id: "PR-702", step: "fix.hold_engaged", by: "craig", reason: "r",
    authority: "interactive-cli", pr_number: 702 } as LedgerLine, unbounded);
  appendLedger(path, { run_id: "op-3", task_id: "PR-702", step: "fix.hold_released", by: "craig", reason: "r",
    authority: "interactive-cli", pr_number: 702 } as LedgerLine, unbounded);
  appendLedger(path, { run_id: "op-4", task_id: "PR-701", step: "automerge.hold_engaged", by: "craig", reason: "r",
    authority: "interactive-cli", pr_number: 701, pr_url: prUrl } as LedgerLine, unbounded);
  // Carry-pruning drops a merged PR's sweep rows; the hold rows of that PR are not sweep rows.
  appendLedger(path, { run_id: "sw-1", task_id: "W1-T701", step: "sweep.disposed", pr_url: prUrl, pr_number: 701,
    disposition: "awaiting-review", acted: false } as LedgerLine, unbounded);
  appendLedger(path, { run_id: "sw-2", task_id: "W1-T701", step: "pr.terminal", pr_url: prUrl, state: "merged" } as LedgerLine, unbounded);
  appendLedger(path, { run_id: "c-1", task_id: "PR-701", step: "fix.hold_unregistered_control", pr_number: 701 } as LedgerLine, unbounded);
  for (let n = 0; n < 250; n++) {
    appendFileSync(path, `${JSON.stringify({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) })}\n`);
  }
  const before = readLedgerLines(path);
  assert.ok(ledgerExceedsRotationCeiling(path, 2000), "setup: padded past the ceiling");
  assert.equal(rotateLedger(path, { ceilingBytes: 2000 }).rotated, true);
  const after = readLedgerLines(path);
  const kept = (step: string) => after.filter((row) => row.step === step).map((row) => row.pr_number);
  assert.deepEqual(kept("fix.hold_engaged"), [701, 702], "THE CLAIM: engaged rows survive");
  assert.deepEqual(kept("fix.hold_released"), [702], "THE CLAIM: released rows survive");
  assert.deepEqual(kept("automerge.hold_engaged"), [701], "as the automerge hold row does");
  assert.equal(after.some((row) => row.step === "sweep.disposed" && row.pr_url === prUrl), false,
    "positive control: carry-pruning ran and dropped the merged PR's sweep row");
  assert.equal(after.some((row) => row.step === "fix.hold_unregistered_control"), false,
    "positive control: an unregistered step of the same shape is evicted");
  assert.deepEqual(fixHoldFromLedger(after, 701), fixHoldFromLedger(before, 701), "the hold reads the same after rotation");
  assert.equal(fixHoldFromLedger(after, 702), undefined, "and the release still stands");
});
