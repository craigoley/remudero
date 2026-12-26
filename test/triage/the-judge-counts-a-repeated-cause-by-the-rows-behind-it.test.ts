// The scout files an error that comes back all day under a name of its own, `scout:repeat.<step>`, because no single ledger
// step stands for it. On 2026-12-26 the machine-filing judge counted ledger rows under that name, read 0 for both records of
// this kind and retired them as stopped, while one of the errors landed 103 times that day.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { mechanicalRuling, type SymptomReading } from "#src/lib/mechanical-rulings.js";
import type { Task } from "#src/lib/plan.js";
import { repeatCause, REPEATS_READ_STEP } from "#src/lib/scout-repeats.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { productionMechanicalPort } from "#test/helpers/run-task-test.js";

const NOW = Date.parse("2026-12-26T09:50:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STEP = "sweep.check_requeue.error";
const iso = (ms: number): string => fixedClock(ms).iso();
const dayOf = (daysAgo: number): string => iso(NOW - daysAgo * DAY).slice(0, 10);
const TASK = { id: "W1-T9104", origin: `scout:${repeatCause(STEP, "")}`, title: "the error came back all day", files: ["src/lib/sweep.ts"], risk: "low" } as unknown as Task;

/** The scout's row of one answer: what one daemon's error step did on one day, up to `hours`. */
function answer(instance: string, daysAgo: number, rows: number, hours = 24): Record<string, unknown> {
  const day = dayOf(daysAgo);
  return { step: REPEATS_READ_STEP, ts: iso(Math.min(NOW, Date.parse(day) + hours * HOUR + 10 * 60_000)), request: `${day}-${hours}-${instance}`, day, through_hour: hours, instance, answered: true, ends: {},
    endings: rows === 0 ? [] : [{ step: STEP, ending: "HTTP 403", rows, subjects: 9, most: 1, subject: `${day}T08` }] };
}
/** Every answer of a whole window: each finished day, and the running day up to six o'clock. */
const week = (instance: string, rowsOn: (daysAgo: number) => number): Record<string, unknown>[] =>
  [...Array.from({ length: 8 }, (_, i) => answer(instance, i + 1, rowsOn(i + 1))), answer(instance, 0, rowsOn(0), 6)];

function reading(t: TestContext, rows: Record<string, unknown>[]): SymptomReading {
  const { dir } = writeLedger(rows, { scope: t });
  return productionMechanicalPort({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), ciFrictionRecords: () => [] }).read([TASK]).symptom(TASK)!;
}
const ruled = (symptom: SymptomReading) => mechanicalRuling(TASK, { operatorReleased: false, shipped: false, declined: false, symptom, familyCounts: [symptom.count] });

test("the judge counts a repeated cause by the rows behind it, so a live one is not retired as stopped", (t) => {
  const symptom = reading(t, [answer("core", 1, 50), answer("core", 0, 60, 6), answer("core", 0, 40, 3), answer("site", 1, 0), answer("site", 0, 70, 6)]);
  assert.equal(symptom.count, 180, "each daemon's day counts once, with its latest answer");
  assert.equal(symptom.lastSeen, `${dayOf(0)}T06:00:00.000Z`);
  assert.deepEqual(ruled(symptom), { rule: 3, verdict: "release",
    evidence: `the symptom is live, 180 occurrence(s) across 7 day(s), last seen ${dayOf(0)}T06:00:00.000Z, and the record declares no privileged path` });
});

test("a repeated cause is retired as stopped only when every daemon answered for the whole window", (t) => {
  const quiet = [...week("core", () => 0), ...week("site", (daysAgo) => daysAgo === 8 ? 90 : 0)];
  assert.match(String((ruled(reading(t, quiet)) as { evidence: string }).evidence), /^the symptom had 0 occurrence\(s\) across 7 day\(s\)/);
  const unproven: Record<string, Record<string, unknown>[]> = {
    "nobody answered": [{ step: REPEATS_READ_STEP, ts: iso(NOW - DAY), day: dayOf(1), through_hour: 24, instance: "core", answered: false }],
    "the scout began to ask two days ago": [answer("core", 2, 0), answer("core", 1, 0), answer("core", 0, 0, 6)],
    "one daemon missed a day in the middle": [...week("core", () => 0), ...week("site", () => 0).filter((row) => row.day !== dayOf(4))],
    "one day in the middle was never answered to its end": [...week("core", () => 0).filter((row) => row.day !== dayOf(4)), answer("core", 4, 0, 18)],
    "one answer in the middle was incomplete": week("core", () => 0).map((row) => row.day === dayOf(4) ? { ...row, incomplete: true } : row),
    "one daemon's answers could not be read": [...week("core", () => 0), { step: REPEATS_READ_STEP, ts: iso(NOW - DAY), day: dayOf(1), through_hour: 24, instance: "site", answered: false }],
    "one daemon stopped answering": [...week("core", () => 0), ...week("site", () => 0).filter((row) => row.day !== dayOf(0) && row.day !== dayOf(1))],
  };
  for (const [why, rows] of Object.entries(unproven)) assert.equal(ruled(reading(t, rows)), undefined, why);
});
