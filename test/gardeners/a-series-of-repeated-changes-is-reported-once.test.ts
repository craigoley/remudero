// W1-T18890: the overseer reports a gardener that keeps merging near-identical changes. It forgets a change after 30 days,
// and its "reported" mark stood on the first change of the series alone: when that one was forgotten, a month-old series
// was reported again, change by change.
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T = Date.parse("2026-11-01T00:00:00Z");
const iso = (at: number): string => new Date(at).toISOString();
const urlOf = (n: number): string => `https://github.com/o/r/pull/${n}`;

/** An overseer over one gardener whose near-identical changes merge at the given times. */
function overseer(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "w1-t18890");
  const merges = new Map<string, number>();
  const rows: Record<string, unknown>[] = Array.from({ length: 6 }, (_, i) => ({ step: "test.scorecard", ts: iso(T - (12 - i) * HOUR) }));
  const reports: Escalation[] = [];
  const statePath = join(dir, "gardener-overseer.json");
  return {
    merge: (n: number, at: number): void => {
      merges.set(urlOf(n), at);
      rows.push({ step: "test.scorecard", ts: iso(at), pr_url: urlOf(n), acting: ["refresh"] });
    },
    pass: (now: number): number => {
      runGardenerOverseer({
        stateDir: dir, clock: fixedClock(now), log: () => {}, stateMtime: () => undefined,
        // The production reader hands over the last 14 days.
        readRows: () => rows.filter((r) => Date.parse(String(r.ts)) > now - 14 * DAY),
        escalate: (e) => { reports.push(e); return `https://github.com/o/r/issues/${reports.length}`; },
        prInfo: (url) => ({ state: "merged", mergedAt: iso(merges.get(url)!), title: "chore(test): refresh recorded inputs", paths: ["a.json"] }),
      });
      return reports.filter((e) => e.taskId === "test-gardener-churn").length;
    },
    marks: (): Record<string, string> => (JSON.parse(readFileSync(statePath, "utf8")) as { churnEscalated: Record<string, string> }).churnEscalated,
    setMarks: (churnEscalated: Record<string, string>): void =>
      writeFileSync(statePath, JSON.stringify({ ...(JSON.parse(readFileSync(statePath, "utf8")) as object), churnEscalated })),
  };
}

/** Five near-identical merges an hour apart, with a pass after each, as the ledger showed them on 2026-11-25. */
function reportedSeries(t: TestContext) {
  const o = overseer(t);
  for (let n = 1; n <= 5; n++) {
    o.merge(n, T + n * HOUR);
    assert.equal(o.pass(T + n * HOUR + 60_000), n < 3 ? 0 : 1, `after merge ${n}`);
  }
  return o;
}

test("W1-T18890 criterion 1: a reported series is not reported again when its first change is forgotten", (t) => {
  const o = reportedSeries(t);
  assert.deepEqual(Object.keys(o.marks()), [1, 2, 3, 4, 5].map(urlOf), "every change of the series carries the mark");
  for (let n = 1; n <= 5; n++) assert.equal(o.pass(T + 30 * DAY + n * HOUR + 60_000), 1, `after change ${n} is forgotten`);
  assert.deepEqual(o.marks(), {}, "a mark goes with its change");
});

test("W1-T18890 criterion 2: a mark the older code left on the first change alone covers the whole series", (t) => {
  const forgotten = (o: ReturnType<typeof overseer>, from: number): void => {
    for (let n = from; n <= 5; n++) assert.equal(o.pass(T + 30 * DAY + n * HOUR + 60_000), 1, `after change ${n} is forgotten`);
  };
  const early = reportedSeries(t);
  early.setMarks({ [urlOf(1)]: iso(T + 3 * HOUR) });
  assert.equal(early.pass(T + DAY), 1);
  forgotten(early, 1);

  // The first pass of the new code is the very pass that forgets the marked change.
  const late = reportedSeries(t);
  late.setMarks({ [urlOf(1)]: iso(T + 3 * HOUR) });
  forgotten(late, 1);

  // And after days without a pass it forgets the marked change together with the ones that follow it.
  const away = reportedSeries(t);
  away.setMarks({ [urlOf(1)]: iso(T + 3 * HOUR) });
  forgotten(away, 2);
});

test("W1-T18890 criterion 3: a new series is reported and also when the overseer was away for days", (t) => {
  const o = reportedSeries(t);
  const later = T + 5 * DAY;
  for (let n = 11; n <= 13; n++) { o.merge(n, later + n * HOUR); o.pass(later + n * HOUR + 60_000); }
  assert.equal(o.pass(later + 14 * HOUR), 2, "a second series after a quiet time is news");

  const away = overseer(t);
  for (const n of [1, 2]) { away.merge(n, T + n * HOUR); assert.equal(away.pass(T + n * HOUR + 60_000), 0); }
  for (const n of [3, 4]) away.merge(n, T + n * HOUR);
  assert.equal(away.pass(T + 10 * DAY), 1, "ten days without a pass hide no series");
});
