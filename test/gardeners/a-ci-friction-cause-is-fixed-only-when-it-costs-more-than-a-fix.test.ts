import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyCreditedMerges, CI_FRICTION_COST_FLOOR_MIN_REMEDIES, ciFrictionCostReading, ciFrictionLadder, ciFrictionPaybackMinutes, ciFrictionRemedyCostFloor, priceCiFrictionCauses } from "#src/lib/ci-friction-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import { mechanicalRetirementReason, mechanicalRuling, queuedStoppedCauseRuling, retirementReopensAt, type MechanicalEvidence } from "#src/lib/mechanical-rulings.js";
import type { LedgerRecord } from "#src/lib/retro.js";

const NOW = Date.parse("2026-12-21T12:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ms: number) => fixedClock(ms).iso();
const KEY = "check:ci-log:slow";
const record = (row: Record<string, unknown>) => row as unknown as LedgerRecord;

const opening = (task: number, pr: number, ms: number) =>
  record({ step: "pr.opened", ts: at(ms), run_id: `W1-T${task + 1}-${ms}`, pr_url: `https://github.com/o/r/pull/${pr}` });

/** Merged remedies whose pull requests were open for these many minutes, and the ledger rows that opened them. */
function remedies(minutes: readonly number[]) {
  const merged = NOW - 48 * HOUR;
  return {
    tasks: minutes.map((_, i) => ({ id: `W1-T${i + 1}`, origin: `ci-friction:check:other-${i}`, status: "merged", retired: false, files: [], mergedAt: at(merged), mergedPr: 100 + i })),
    rows: minutes.flatMap((m, i) => [
      opening(i, 100 + i, merged - m * MINUTE),
      opening(i, 100 + i, merged - MINUTE),
    ]),
  };
}

/** Where the cause stands when it lost `minutes` over the payback period, whatever its recent price says. */
const ladder = (minutes: number, costFloor?: { minutes: number; remedies: number }, extra: Partial<Parameters<typeof ciFrictionLadder>[0]> = {}) => ciFrictionLadder({
  priced: [{ cause: { kind: "check", name: "ci-log:slow" }, minutes: 5, rounds: 3, prs: 2 }],
  rounds: [], tasks: [], receipts: new Set(), escalated: new Set(), nowMs: NOW, ...(costFloor ? { costFloor: { ...costFloor, causes: { [KEY]: minutes } } } : {}),
  ownerSearch: { fileExists: () => false, filesContaining: () => [] }, ...extra,
});

test("the cost of a fix is the median time merged fixes spent open, and is unmeasured below five of them", () => {
  const five = remedies([10, 400, 60, 30, 90]);
  assert.deepEqual(ciFrictionRemedyCostFloor(five.rows, five.tasks), { minutes: 60, remedies: 5 }, "the first opening counts");
  const merged = Date.parse(five.tasks[0]!.mergedAt);
  const closed = [0, 2, 3].map((task) => opening(task, 50 + task, merged - 30 * HOUR));
  assert.deepEqual(ciFrictionRemedyCostFloor([...closed, ...five.rows], five.tasks), { minutes: 60, remedies: 5 },
    "an earlier pull request for the task that closed unmerged adds nothing");
  assert.equal(ciFrictionRemedyCostFloor(five.rows, five.tasks.map(({ mergedPr: _, ...task }) => task)), undefined,
    "a merge known only from the record's status dates no pull request");
  const log = ["newer (#9)", "fix: a remedy (#7)", "a push with no pull request (see #5)"].map((subject, i) =>
    `\x1e2026-12-2${3 - i}T00:00:00Z\x1f${subject}\n\nbody (#4)\n\nRemudero-Task: W1-T${i < 2 ? 1 : 2}\n`).join("");
  assert.deepEqual([...bodyCreditedMerges(() => log, "origin/main", ["W1-T1", "W1-T2"])],
    [["W1-T1", { at: "2026-12-22T00:00:00Z", pr: 7 }], ["W1-T2", { at: "2026-12-21T00:00:00Z" }]], "the build's own commit names the pull request that merged");
  const four = remedies([10, 400, 60, 30]);
  assert.equal(four.tasks.length, CI_FRICTION_COST_FLOOR_MIN_REMEDIES - 1);
  assert.equal(ciFrictionRemedyCostFloor(four.rows, four.tasks), undefined);
  assert.equal(ciFrictionRemedyCostFloor([], five.tasks), undefined, "a fix with no recorded opening is unmeasured");
  assert.equal(ciFrictionRemedyCostFloor(five.rows, five.tasks.map((t) => ({ ...t, origin: "architect" }))), undefined);
});

test("a cause that costs less than a fix is neither drafted nor sent to a person, and stays on record with its cost", () => {
  const floor = { minutes: 60, remedies: 5 };
  const cheap = ladder(59.9, floor);
  assert.equal(cheap.next, undefined);
  assert.deepEqual(cheap.ladder, [{ cause: KEY, minutes: 5, state: "below_cost" }]);
  assert.equal(ladder(60, floor).next?.origin, `ci-friction:${KEY}`, "at the cost of a fix it is acted on");
  assert.equal(ladder(1).next?.origin, `ci-friction:${KEY}`, "with no measured floor every cause is acted on");
  const other = ladder(1, floor, { priced: [{ cause: { kind: "check", name: "ci-log:other" }, minutes: 1, rounds: 1, prs: 1 }] });
  assert.equal(other.next?.origin, "ci-friction:check:ci-log:other", "a cause with no measured cost is acted on");
});

test("a small steady cause adds up over 90 days until a fix repays it, though its recent price never grows", () => {
  const floor = { minutes: 60, remedies: 5 };
  const DAY = 24 * HOUR;
  const slow = { kind: "check" as const, name: "ci-log:slow" };
  const weekly = (weeks: number) => Array.from({ length: weeks }, (_, i) => ({ pr: i + 1, cause: slow, minutes: 20, at: at(NOW - i * 7 * DAY) }));
  const lost = (weeks: number) => ciFrictionPaybackMinutes(weekly(weeks), undefined, NOW)[KEY]!;
  assert.deepEqual([1, 2, 3, 12].map(lost), [20, 40, 60, 240]);
  assert.ok(priceCiFrictionCauses(weekly(12), undefined, NOW)[0]!.minutes < floor.minutes, "the recent price stays under the floor for ever");
  assert.deepEqual([1, 2, 3, 12].map((weeks) => ladder(lost(weeks), floor).next !== undefined), [false, false, true, true]);

  const measured = ciFrictionPaybackMinutes([
    { pr: 1, cause: slow, minutes: 500, at: at(NOW - 91 * DAY) }, { pr: 2, cause: slow, minutes: 7 },
    { pr: 3, cause: { kind: "hand_fix", name: "src/a.ts" }, minutes: 2, at: at(NOW) },
    { pr: 4, cause: { kind: "check", name: "lint" }, minutes: 2, at: at(NOW) },
  ], { status: "measured", gates: [{ gate: "lint", redRuns: 1, redPrs: 1, redMinutes: 40 }] } as never, NOW);
  assert.deepEqual(measured, { [KEY]: 7 }, "a cost older than the period is left out, an undated one counts, and a proxy or gate price is unmeasured");
});

const CHEAP = { minutes: 5.5, floor: 60, remedies: 5, at: at(NOW) };
const evidence = (cost?: typeof CHEAP, extra: Partial<MechanicalEvidence> = {}): MechanicalEvidence => ({ operatorReleased: false, shipped: false, declined: false, familyCounts: [3],
  symptom: { count: 3, windowMs: 7 * 24 * HOUR, ...(cost ? { cost } : {}) }, ...extra });
const task = { id: "W1-T9", origin: `ci-friction:${KEY}`, title: "slow", files: ["scripts/x.mjs"], risk: "low" as const };

test("the judge retires a filed remedy whose cause is measured below the cost of a fix, parked or queued", () => {
  for (const rule of [mechanicalRuling, queuedStoppedCauseRuling]) {
    const ruling = rule(task, evidence(CHEAP));
    assert.ok(ruling !== undefined && "rule" in ruling && ruling.rule === 5 && ruling.verdict === "retire", rule.name);
    assert.match(ruling.evidence, /cost 5\.5 PR minute\(s\) in the last 90 days and one fix costs 60, the median of 5 merged fix\(es\)/);
    const gate = rule({ ...task, origin: "ci-friction:check:ci-log:codeql", files: [".github/workflows/ci.yml"] }, evidence(CHEAP));
    assert.ok(gate !== undefined && "rule" in gate && gate.rule === 5, "not building a fix leaves a gate as it is");
  }
});

test("a remedy whose cost is unmeasured, or whose cause costs as much as a fix, is never retired for its cost", () => {
  for (const cost of [undefined, { ...CHEAP, minutes: 60 }, { ...CHEAP, minutes: 0 }]) {
    const parked = mechanicalRuling(task, evidence(cost));
    assert.ok(parked !== undefined && "rule" in parked && parked.rule === 3, JSON.stringify(cost));
    assert.equal(queuedStoppedCauseRuling(task, evidence(cost)), undefined);
  }
  for (const extra of [{ operatorReleased: true }, { declined: true }, { shipped: true }]) {
    assert.equal(queuedStoppedCauseRuling(task, evidence(CHEAP, extra)), undefined, JSON.stringify(extra));
  }
  assert.equal(mechanicalRuling(task, evidence(CHEAP, { operatorReleased: true })), undefined);
});

test("a cause retired for its cost is filed again once new rounds make it cost more than a fix", () => {
  const ruling = mechanicalRuling(task, evidence(CHEAP));
  assert.ok(ruling !== undefined && "rule" in ruling);
  const shard = `- id: W1-T9\n  status: blocked\n  retirement: retired  # ${mechanicalRetirementReason(ruling, at(NOW))}\n`;
  const reopensAt = retirementReopensAt(shard);
  assert.equal(reopensAt, at(NOW));
  const tasks = [{ id: "W1-T9", origin: `ci-friction:${KEY}`, status: "blocked", retired: true, files: ["scripts/x.mjs"], reopensAt }];
  const rounds = [{ pr: 1, cause: { kind: "check" as const, name: "ci-log:slow" }, minutes: 80, at: at(NOW + HOUR) }];
  const floor = { minutes: 60, remedies: 5 };
  assert.equal(ladder(80, floor, { tasks, rounds }).next?.origin, `ci-friction:${KEY}#r2`);
  const still = ladder(20, floor, { tasks, rounds });
  assert.equal(still.next, undefined, "new rounds that still cost less than a fix file nothing");
  assert.equal(still.ladder[0]?.state, "below_cost");
  assert.equal(ladder(80, floor, { tasks }).ladder[0]?.state, "retired", "with no new round it stays retired");
});

test("the judge reads both costs from the gardener's newest scorecard, and an old or partial one is unmeasured", () => {
  const scorecard = (ts: number, row: Record<string, unknown> = {}) => record({ step: "ci-friction.scorecard", ts: at(ts),
    cost_floor: { minutes: 60, remedies: 5, causes: { [KEY]: 5.5 } }, ...row });
  const read = (rows: LedgerRecord[], key = KEY) => ciFrictionCostReading(rows, key, NOW);
  assert.deepEqual(read([scorecard(NOW - HOUR), scorecard(NOW - 2 * HOUR, { cost_floor: { minutes: 1, remedies: 9, causes: { [KEY]: 1 } } })]), { minutes: 5.5, floor: 60, remedies: 5, at: at(NOW - HOUR) });
  assert.equal(read([]), undefined);
  assert.equal(read([scorecard(NOW - 25 * HOUR)]), undefined, "a stopped gardener measures nothing");
  assert.equal(read([scorecard(NOW - HOUR, { cost_floor: undefined })]), undefined);
  assert.equal(read([scorecard(NOW - HOUR, { cost_floor: { minutes: 60, remedies: 5 } })]), undefined);
  assert.equal(read([scorecard(NOW - HOUR)], "check:ci-log:other"), undefined, "a cause it did not measure");
});
