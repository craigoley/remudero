// W1-T18448: a task whose containment or isolation check could not be proven waits 6 h, then 12 h, 24 h, 48 h and so on,
// even after the fault is fixed and other tasks pass the same check. A later proven check of the same kind now brings
// the wait back to 6 h. It shortens a wait only: the next run still proves its own sandbox, and is refused without proof.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { probeContainment } from "#src/lib/containment.js";
import { probeIsolation } from "#src/lib/isolation.js";
import { buildLedgerIndex, ENVIRONMENTAL_BLOCK_COOLDOWN_MS as COOLDOWN, independentFailureLatch } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const TASK = "W1-T1";
const HOUR = 60 * 60 * 1000;
const T0 = Date.parse("2026-12-18T00:00:00.000Z");
const at = (ms: number): string => new Date(ms).toISOString();

/** The two preflight checks: the verdict each writes when it refuses a run, its row, and that row's field for a pass. */
const CHECKS = [
  { verdict: "blocked_containment", step: "containment.probe", field: "contained" },
  { verdict: "blocked_isolation", step: "isolation.probe", field: "isolated" },
] as const;
type Check = (typeof CHECKS)[number];
const [CONTAINMENT, ISOLATION] = CHECKS;

/** One run of the task that a preflight check refused, with that check's own row. */
const refusedRun = (ms: number, run: string, c: Check): Row[] => [
  { ts: at(ms), step: "run.start", task_id: TASK, run_id: run },
  { ts: at(ms + 1), step: c.step, task_id: TASK, run_id: run, [c.field]: false, provider: "claude" },
  { ts: at(ms + 2), step: "verdict", task_id: TASK, run_id: run, verdict: c.verdict },
  { ts: at(ms + 3), step: "dispatch.blocked_independent", task_id: "DAEMON", task: TASK, run_id: run, verdict: c.verdict },
];
const GAP = 60 * HOUR;
const blockAt = (n: number): number => T0 + (n - 1) * GAP + 3;
const runs = (checks: readonly Check[]): Row[] => checks.flatMap((c, i) => refusedRun(T0 + i * GAP, `r${i + 1}`, c));
const streak = (n: number, c: Check = CONTAINMENT): Row[] => runs(Array.from({ length: n }, () => c));
const proof = (ms: number, over: Row = {}, c: Check = CONTAINMENT): Row =>
  ({ ts: at(ms), step: c.step, task_id: "W1-T2", run_id: "other", [c.field]: true, provider: "claude", ...over });

/** The rule's answer, which must be the same with and without the ledger index. */
function latch(rows: Row[], nowMs: number): ReturnType<typeof independentFailureLatch> {
  const plain = independentFailureLatch(rows, TASK, undefined, nowMs);
  assert.deepEqual(independentFailureLatch(rows, TASK, buildLedgerIndex(rows), nowMs), plain, "the index gives the same answer");
  return plain;
}

test("W1-T18448: a check proven for another task ends the doubled wait after one cooldown", () => {
  for (const c of CHECKS) {
    for (const n of [3, 4, 5]) {
      const due = blockAt(n) + COOLDOWN;
      assert.equal(latch(streak(n, c), due).blocked, true, `control: ${c.verdict} ${n} waits longer than one cooldown without a proven check`);
      const proven = [...streak(n, c), proof(blockAt(n) + HOUR, {}, c)];
      assert.deepEqual(latch(proven, due - 1), { blocked: true, retryAtMs: due }, "the first cooldown is still served, and the retry time says so");
      assert.equal(latch(proven, due).blocked, false, `${c.verdict} ${n} is offered again after one cooldown`);
    }
  }
});

test("W1-T18448: a proven check of one kind does not end a wait for the other", () => {
  const due = blockAt(5) + COOLDOWN;
  const after = blockAt(5) + HOUR;
  for (const [refused, other] of [[CONTAINMENT, ISOLATION], [ISOLATION, CONTAINMENT]] as const) {
    // The blocks before the last are of the other kind, as on CONSOLE-T299: the last block says which check must pass.
    const mixed = runs([other, other, other, refused, refused]);
    assert.equal(latch([...mixed, proof(after, {}, other)], due).blocked, true, `${other.step} says nothing about ${refused.verdict}`);
    assert.equal(latch([...mixed, proof(after, {}, refused)], due).blocked, false, `${refused.step} ends the wait for ${refused.verdict}`);
  }
  const transient = streak(5).map((row) => (row.verdict ? { ...row, verdict: "blocked_transient" } : row));
  assert.equal(latch([...transient, proof(after), proof(after, {}, ISOLATION)], due).blocked, true, "a block for another reason keeps its wait");
});

test("W1-T18448: only a later proven check on the refused provider counts", () => {
  const due = blockAt(4) + COOLDOWN;
  const after = blockAt(4) + HOUR;
  for (const c of CHECKS) {
    const held: Array<[string, Row]> = [
      ["a check that was refused", proof(after, { [c.field]: false }, c)],
      ["a check with no result", proof(after, { [c.field]: undefined }, c)],
      ["a check proven before the block", proof(blockAt(4) - 1, {}, c)],
      ["a check proven at the moment of the block", proof(blockAt(4), {}, c)],
      ["another provider's check", proof(after, { provider: "codex" }, c)],
      ["a check that names no provider", proof(after, { provider: undefined }, c)],
      ["a row with no time", proof(after, { ts: undefined }, c)],
    ];
    for (const [what, row] of held) assert.equal(latch([...streak(4, c), row], due).blocked, true, `${c.verdict}: ${what}`);
    const rowGone = streak(4, c).filter((row) => row.step !== c.step);
    assert.equal(latch([...rowGone, proof(after, { provider: "codex" }, c)], due).blocked, false, "with the refused check's row gone, any proven check counts");
  }
});

test("W1-T18448: a run whose own check is not proven is still blocked after a proven check elsewhere", async (t) => {
  const settingsFile = join(ownedFixtureDir(t, "containment-wait").dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({
    sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
    permissions: { deny: [], allow: [], ask: [] },
  }));
  const offeredAt = blockAt(4) + COOLDOWN;
  type Log = (step: string, extra?: Record<string, unknown>) => void;
  const ownCheck = new Map<Check, (log: Log) => Promise<unknown>>([
    [CONTAINMENT, (log) => probeContainment({
      settingsFile, log,
      exec: async () => ({ transcript: "inside write completed", outsideWriteCreated: false, insideWriteCreated: true, provider: "claude" }),
    })],
    [ISOLATION, (log) => probeIsolation({
      settingsFile, log, exec: async () => ({ transcript: "aliases: 7", aliasCount: 7, functionCount: 0, provider: "claude" }),
    })],
  ]);
  for (const [c, run] of ownCheck) {
    const rows = [...streak(4, c), proof(blockAt(4) + HOUR, {}, c)];
    assert.equal(latch(rows, offeredAt).blocked, false, "control: the proven check offers the task again");

    let ms = offeredAt;
    rows.push({ ts: at(ms), step: "run.start", task_id: TASK, run_id: "r5" });
    await assert.rejects(run((step, extra) => rows.push({ ts: at(++ms), step, task_id: TASK, run_id: "r5", ...extra })), /FAIL CLOSED/);
    assert.equal(rows.some((row) => row.run_id === "r5" && row.step === c.step && row[c.field] === false), true, "the check wrote its refused row");
    rows.push(
      { ts: at(++ms), step: "verdict", task_id: TASK, run_id: "r5", verdict: c.verdict },
      { ts: at(++ms), step: "dispatch.blocked_independent", task_id: "DAEMON", task: TASK, run_id: "r5", verdict: c.verdict },
    );
    assert.equal(latch(rows, ms + 1).blocked, true, "the run is refused and the task is blocked again");
    assert.equal(latch(rows, ms + COOLDOWN).blocked, true, "the older proven check does not shorten the new wait");
  }
});
