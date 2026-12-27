import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { judgeAfterCheck, type StepHours } from "#src/lib/after-check.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import * as retro from "#src/lib/retro.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const MERGED = Date.parse("2026-12-10T00:00:00Z");

const record = (extra: Record<string, unknown>): string => JSON.stringify([{
  id: "W1-T1", title: "repair the fixture symptom", repo: "remudero", type: "implement", ...extra,
}]);

/** `before` rows over the 7 days before the merge, `after` rows over the 7 days from 12 hours after it. */
function hoursOf(step: string, before: number, after: number, into: Map<number, number>): void {
  const spread = (from: number, n: number): void => {
    for (let i = 0; i < n; i++) {
      const hour = Math.floor((from + Math.floor(((i + 0.5) * 7 * DAY) / n)) / HOUR);
      into.set(hour, (into.get(hour) ?? 0) + 1);
    }
  };
  spread(MERGED - 7 * DAY, before);
  spread(MERGED + 12 * HOUR, after);
}

test("W1-T19274 criterion 1: one outcome check criterion 1: a record that sets symptom_query is refused and told to use after_check", () => {
  const stale = { pattern: "fixture.failed", direction: "decrease" };
  assert.throws(() => parseTasksFromYaml(record({ symptom_query: stale }), "fixture"), /symptom_query.*after_check/);
  assert.throws(() => parseTasksFromYaml(record({ symptom_query: null }), "fixture"), /after_check/, "a null value is still a set field");
  assert.equal(parseTasksFromYaml(record({}), "fixture")[0]?.id, "W1-T1", "a record without it loads");
});

test("W1-T19274 criterion 2: one outcome check criterion 2: the retro harvest writes no re-measured row and adds no remedy candidate", t => {
  const ledgerPath = join(ownedFixtureDir(t, "no-remeasure").dir, "ledger.ndjson");
  const harvest = retro.mineFollowups([]);
  // A harvest still carrying the removed context, as a stale caller would build it, is not read.
  const stale = { ...harvest, fixRemeasurement: {
    tasks: [{ id: "W1-T1", repo: "remudero", symptom_query: { pattern: "fixture.failed", direction: "decrease" } }],
    github: { findMergedByTrailer: () => { throw new Error("the harvest must not look up a merged fix"); } },
    now: Date.now(),
  } };
  retro.recordFollowupHarvest(stale, { ledgerPath });
  const written = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  assert.doesNotMatch(written, /fix\.remeasured|fix\.unmeasured/);
  assert.equal(stale.candidates.length, 0);
});

test("W1-T19274 criterion 3: one outcome check criterion 3: invariant:after-check-untouched, an after_check record loads and is judged as before", () => {
  const [task] = parseTasksFromYaml(record({ after_check: { step: "build.refused" } }), "fixture");
  assert.deepEqual(task?.after_check, { step: "build.refused" });
  const steps = new Map<string, Map<number, number>>();
  hoursOf("build.refused", 20, 2, steps.set("build.refused", new Map()).get("build.refused")!);
  for (let i = 0; i < 24; i++) hoursOf(`other.step_${i}`, 20, i < 2 ? 1 : 20, steps.set(`other.step_${i}`, new Map()).get(`other.step_${i}`)!);
  const hours: StepHours = { steps, matched: new Map(), appeared: new Map(), unread: [] };
  assert.deepEqual(judgeAfterCheck({ id: "W1-T1", mergedMs: MERGED, check: task!.after_check! }, [], hours),
    { verdict: "fell", before: 20, after: 2, compared: 24, fell_as_far: 2, shared_with: [] });
});
