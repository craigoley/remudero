import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import * as wip from "#src/lib/adaptive-wip.js";
import * as blockers from "#src/lib/pr-blocker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T15382 — one fixed 45-minute clock was every blocker class's deadline, though awaiting-ci clears in minutes and a
 * conflict in hours. Each class's deadline is now the nearest-rank p95 of its own cleared dwell episodes in the ledger
 * lines the pass already holds; the sweep's SLO rung and the WIP governor's ageing count read that one figure.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
type Row = Record<string, unknown>;

const disposed = (pr: number, blocker: string, atMs: number, sinceMs = atMs, extra: Row = {}): Row => ({
  ts: iso(atMs), step: "sweep.disposed", pr_number: pr, blocker, blocker_since: iso(sinceMs),
  blocker_age_ms: Math.max(0, atMs - sinceMs), ...extra,
});

/** One cleared episode of `blocker` per duration, each on its own PR, ended by a row naming the next blocker. */
function cleared(blocker: string, durationsMs: readonly number[], firstPr: number): Row[] {
  return durationsMs.flatMap((d, i) => {
    const start = NOW - 30 * 24 * HOUR + i * 24 * HOUR;
    return [disposed(firstPr + i, blocker, start), disposed(firstPr + i, blocker, start + d / 2, start),
      disposed(firstPr + i, blocker === "awaiting-arm" ? "armed-idle" : "awaiting-arm", start + d)];
  });
}
const range = (n: number, unit: number) => Array.from({ length: n }, (_, i) => (i + 1) * unit);
const sloInput = (blocker: blockers.PrBlocker, blockerAgeMs: number, deadlineMs: number | undefined): blockers.SloRungInput => ({
  blocker, owner: blockers.PR_BLOCKER_OWNERS[blocker], reasonClass: "other", blockerAgeMs, rungHistory: [], nowMs: NOW,
  deadlineMs,
});

test("W1-T15382 criterion 1: each blocker class's deadline is the p95 of its own cleared dwell", () => {
  const lines = [...cleared("conflict", range(20, HOUR), 100), ...cleared("awaiting-ci", range(20, MIN), 200)];
  const dwell = blockers.blockerDwellFromLedger(lines);
  assert.deepEqual([...(dwell.get("conflict") ?? [])].sort((a, b) => a - b), range(20, HOUR),
    "an episode runs from its first row until the blocker changes; a middle row of the same blocker does not split it");
  assert.equal(dwell.get("awaiting-arm"), undefined, "the open episode each PR ends on is not a cleared one");
  const conflict = blockers.blockerDeadlineMs(dwell, "conflict");
  const ci = blockers.blockerDeadlineMs(dwell, "awaiting-ci");
  assert.equal(conflict, 19 * HOUR, "nearest-rank p95 of 1..20 hours");
  assert.equal(ci, 19 * MIN, "nearest-rank p95 of 1..20 minutes");
  assert.notEqual(conflict, ci, "two classes with different histories get different deadlines from one ledger");

  const twoHours = 2 * HOUR;
  const slow = blockers.decideSloRung(sloInput("conflict", twoHours, conflict));
  const fast = blockers.decideSloRung(sloInput("awaiting-ci", twoHours, ci));
  assert.equal(slow.rung, "none", "two hours is inside a conflict's measured dwell");
  assert.equal(slow.deadlineMs, conflict);
  assert.equal(fast.rung, "refresh", "the same two hours is far past awaiting-ci's measured dwell");
  assert.equal(fast.deadlineMs, ci);
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict!, conflict)).rung, "none", "the rung waits at the deadline");
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict! + 1, conflict)).rung, "refresh", "the rung is due past the deadline");
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict! - 1, conflict)).rung, "none");

  // Terminal receipts can be written after the actual close. A clock restart on the same class
  // leaves that class's dwell open until the class changes or the PR ends.
  const ended = [
    disposed(300, "own-red", NOW - 5 * HOUR),
    { ts: iso(NOW), step: "pr.terminal", pr_number: 300, state: "merged", merged_at: iso(NOW - 2 * HOUR) },
  ];
  assert.deepEqual(blockers.blockerDwellFromLedger(ended).get("own-red"), [3 * HOUR]);
  const restarted = [
    disposed(301, "awaiting-review", NOW - 5 * HOUR),
    disposed(301, "awaiting-review", NOW - 4 * HOUR),
  ];
  assert.equal(blockers.blockerDwellFromLedger(restarted).get("awaiting-review"), undefined);
  const changed = [...restarted, disposed(301, "awaiting-arm", NOW - 2 * HOUR)];
  assert.deepEqual(blockers.blockerDwellFromLedger(changed).get("awaiting-review"), [3 * HOUR]);
});

test("W1-T15382 criterion 2: a cold class falls back to the pooled p95, never a literal", () => {
  assert.equal(blockers.BLOCKER_DEADLINE_MIN_EPISODES, Math.ceil(1 / (1 - blockers.BLOCKER_DEADLINE_QUANTILE)),
    "the sample-size floor is derived from the quantile");
  assert.equal(blockers.BLOCKER_DEADLINE_QUANTILE, 0.95);
  const warm = cleared("awaiting-ci", range(20, MIN), 100);
  const cold = cleared("conflict", [100 * MIN, 200 * MIN, 300 * MIN], 200);
  const dwell = blockers.blockerDwellFromLedger([...warm, ...cold]);
  // Pooled: 1..20 minutes, then 100, 200 and 300; the 22nd of 23 is 200. The class's own three would read 300.
  assert.equal(blockers.blockerDeadlineMs(dwell, "conflict"), 200 * MIN, "a cold class reads the pooled p95");
  assert.equal(blockers.blockerDeadlineMs(dwell, "awaiting-ci"), 19 * MIN, "a warm class keeps its own");
  assert.equal(blockers.blockerDeadlineMs(dwell, "other"), 200 * MIN, "a class never seen also reads the pooled p95");
  const doubled = blockers.blockerDwellFromLedger(cleared("conflict", [200 * MIN, 400 * MIN, 600 * MIN], 200)
    .concat(cleared("awaiting-ci", range(20, 2 * MIN), 100)));
  assert.equal(blockers.blockerDeadlineMs(doubled, "conflict"), 400 * MIN, "the cold deadline follows the history, with no floor");
  // One episode short of the floor pools; at the floor the class stands on its own.
  const nineteen = blockers.blockerDwellFromLedger([...cleared("conflict", range(19, HOUR), 300), ...warm]);
  assert.notEqual(blockers.blockerDeadlineMs(nineteen, "conflict"), 19 * HOUR);
  const twenty = blockers.blockerDwellFromLedger([...cleared("conflict", range(20, HOUR), 300), ...warm]);
  assert.equal(blockers.blockerDeadlineMs(twenty, "conflict"), 19 * HOUR);

  // No cleared episode anywhere: unmeasured, and nothing is ruled stuck by age.
  const empty = blockers.blockerDwellFromLedger([disposed(1, "conflict", NOW - 30 * 24 * HOUR)]);
  assert.equal(blockers.blockerDeadlineMs(empty, "conflict"), undefined);
  const unmeasured = blockers.decideSloRung(sloInput("conflict", 30 * 24 * HOUR, undefined));
  assert.equal(unmeasured.rung, "none", "an unmeasured deadline takes no rung by age");
  assert.equal(unmeasured.deadlineMs, undefined);
  assert.match(unmeasured.reason, /deadline is unmeasured/);
  const ageing = [disposed(1, "conflict", NOW, NOW - 30 * 24 * HOUR)];
  assert.equal(wip.deriveStuckOwnedCount(ageing, [1], NOW), 0, "the WIP governor rules no ageing PR stuck by age either");
  assert.equal(wip.deriveStuckOwnedCount([disposed(1, "escalated", NOW)], [1], NOW), 1, "a parked PR is stuck at any age");
});

test("W1-T15382 criterion 3: adaptive WIP and the sweep rung read one dwell deadline", () => {
  const history = [...cleared("conflict", range(20, HOUR), 100), ...cleared("other", range(20, 3 * MIN), 200)];
  const dwell = blockers.blockerDwellFromLedger(history);
  for (const blocker of ["conflict", "other"] as const) {
    assert.equal(wip.WIP_BLOCKER_CLASS[blocker], "ageing");
    assert.ok(blockers.SLO_CLIMBING_BLOCKERS.includes(blocker), blocker);
    const deadline = blockers.blockerDeadlineMs(dwell, blocker)!;
    const since = NOW - deadline + MIN;
    const lines = [...history, disposed(900, blocker, NOW, since)];
    const ageNow = NOW - since;
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow, deadline)).rung, "none", `${blocker} under its deadline`);
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW), 0, `${blocker}: WIP agrees it is not stuck yet`);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW), 0);
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow + MIN, deadline)).rung, "none", `${blocker} at its deadline`);
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW + MIN), 0);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW + MIN), 0);
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow + MIN + 1, deadline)).rung, "refresh");
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW + MIN + 1), 1, `${blocker}: WIP turns stuck at the same instant`);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW + MIN + 1), 1);
  }
  const flow = wip.assembleAdaptiveQueueFlow({
    lines: [...history, disposed(900, "other", NOW, NOW - HOUR)], ownedPrNumbers: [900], nowMs: NOW, baseLimit: 4,
    trailingMergedCount: 0, readHeadroom: () => 0.5,
  });
  assert.deepEqual([flow.stuckOwnedCount, flow.movableStuckOwnedCount], [1, 1],
    "an hour is past other's measured dwell of 57 minutes");
});

test("W1-T15382 criterion 4: no SLO path carries a fixed time constant", async () => {
  for (const file of ["src/lib/pr-blocker.ts", "src/lib/adaptive-wip.ts", "src/lib/sweep.ts"]) {
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    assert.equal(/\bBLOCKER_SLO_MS\b/.test(source), false, `${file} names the fixed blocker clock`);
    assert.equal(/\b45\s*\*\s*60_?000\b/.test(source), false, `${file} carries a 45-minute literal`);
  }
  assert.equal(Object.hasOwn(blockers, "BLOCKER_SLO_MS"), false, "pr-blocker.ts exports no fixed blocker clock");
  // Unchanged: rung order, the climbing set, the parked and moving classes, and the progress judge's role.
  assert.deepEqual(blockers.SLO_RUNGS, ["refresh", "rebuild", "digest"]);
  assert.deepEqual(blockers.SLO_CLIMBING_BLOCKERS,
    ["awaiting-ci", "strikes-exhausted", "escalated", "conflict", "plan-proof-unrunnable", "other"]);
  const byClass = (cls: string) => Object.entries(wip.WIP_BLOCKER_CLASS).filter(([, c]) => c === cls).map(([b]) => b).sort();
  assert.deepEqual(byClass("parked"), ["escalated", "held-draft", "operator-hold", "plan-proof-unrunnable",
    "stale-reviewer-withheld", "strikes-exhausted"]);
  assert.deepEqual(byClass("moving"), ["armed-idle", "awaiting-arm", "awaiting-ci", "awaiting-review"]);
  const noOp = { ...sloInput("strikes-exhausted", 2 * HOUR, HOUR), reasonClass: "no-op-hold" as const };
  assert.equal(blockers.decideSloRung(noOp).rung, "rebuild", "a no-op hold still enters at rebuild");
  const facts = { prNumber: 1, headSha: "head", rounds: [], signals: [] } as unknown as Parameters<typeof blockers.judgeSloRebuild>[1];
  let asked = 0;
  const judged = await blockers.judgeSloRebuild(noOp, facts, async () => { asked++; return { verdict: "escalate", loop: "same", reason: "no cure" }; });
  assert.deepEqual([asked, judged.rung, judged.deadlineMs], [1, "digest", HOUR], "past its deadline the judge decides the rebuild");
  const inside = await blockers.judgeSloRebuild({ ...noOp, blockerAgeMs: HOUR - 1 }, facts, async () => { asked++; return undefined; });
  assert.deepEqual([asked, inside.rung], [1, "none"], "inside its deadline the judge is not asked");
  const cold = await blockers.judgeSloRebuild({ ...noOp, deadlineMs: undefined }, facts, async () => { asked++; return undefined; });
  assert.deepEqual([asked, cold.rung], [1, "none"], "an unmeasured deadline asks no judge");
});
