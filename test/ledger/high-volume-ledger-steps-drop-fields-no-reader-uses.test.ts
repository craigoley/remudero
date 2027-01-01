import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { RemedyEffect } from "#src/lib/ci-friction-remedy.js";
import { fixLaneGardenSpec } from "#src/lib/fix-lane-gardener.js";
import { briefCause } from "#src/lib/flow-remedy-gardener.js";
import { overseerRowCut } from "#src/lib/gardener-overseer.js";
import { gardenRowIsFinding } from "#src/lib/garden-registry.js";

// W1-T16509: a `fix-lane.scorecard` row was 51 KB on the host on 2026-12-31 and 28 KB of it was its ladder: one line for each of
// 172 causes, each with the rung, the origin and the whole effect of its remedy. The readers of the row are
//   - the gardener overseer: a ladder line's cause, key, state, minutes and hours (its PRICE_LINE_FIELDS), the prices, the counts,
//     `results`, and the pass's flags;
//   - the record of a refused cause (W1-T20379): a ladder line's `reason`;
//   - the fix-lane garden's receipt read: `pr_url` and `next.origin`;
//   - the registry's finding test and the field-trials flow: `pr_url` and the flags.
// No reader reads a line's rung, origin or effect. The garden's own report is written from the inventory, not the row.
// The other four steps of the task (`spawn.routed`, `github.delivery`, `daemon.loop_stall_profile`, `measurement_cadence.ran`) hold
// no field that no reader reads: their summary rows are pinned field by field by the tests of the changes that made them.

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 31, 12);
type Row = Record<string, unknown>;
const iso = (hours: number): string => new Date(NOW + hours * HOUR).toISOString();
const CAUSE = "commit-refused:the change touches lines it may not touch";
const EFFECT = { verdict: "unmeasurable", before: { k: 0, n: 369.3 }, after: { k: 64.4, n: 406.1 }, windowDays: 14, z: 0,
  reason: "no-before-evidence: no PR-hour in the 14-day window before the merge, so no fall can be measured" } as unknown as RemedyEffect;

function pass(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t16509-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const records = ["alpha", "beta"].flatMap((what, i) => [
    { step: "fix.commit_refused", pr_url: `https://github.com/acme/remudero/pull/${10 + i}`, ts: iso(-10 + i), reason: `${CAUSE} ${what}` },
    { step: "sweep.disposed", pr_number: 10 + i, ts: iso(-7 + i), blocker: "awaiting-ci", reason: "ci", blocker_owner: "ci", head_sha: `head${i}` },
  ]);
  const spec = fixLaneGardenSpec({ repoRoot: root, stateDir: root, clock: fixedClock(NOW), log: () => undefined,
    openWorkspace: () => { throw new Error("no filing is requested"); } }, {
    owner: "acme", repo: "remudero", mintTaskId: () => "W1-T9101", ledgerRecords: () => records, planState: () => ({ tasks: [] }), prOutcomes: () => new Map(),
    interventions: () => ({ ok: true, interventions: [] }), ownerSearch: { filesContaining: () => [{ file: "src/lib/sweep.ts", hits: 1 }], fileExists: () => true } });
  const inventory = spec.inventory();
  // Every line of the ladder carries the rung, origin and effect that the lane writes for a remedy in flight.
  const ladder = [
    { cause: CAUSE, state: "escalated", rung: 1, origin: `fix-lane:${CAUSE}`, reason: "a remedy was filed and is measured", effect: EFFECT },
    { cause: "hand-repair:code of its own", state: "retired", rung: 2, origin: "fix-lane:hand-repair:code of its own#r2", reason: "retired by hand" },
    ...inventory.ladder,
  ];
  return { spec, inventory: { ...inventory, ladder }, ladder };
}

/** The row a pass writes: the garden's own fields beside the scorecard (gardener.ts). */
const rowOf = (card: Row, prUrl: string | null = null): Row => ({ step: "fix-lane.scorecard", ts: iso(0), ...card, acting: [], actions: 0, pr_url: prUrl });

test("W1-T16509 every field a reader of a trimmed step reads is still written", (t) => {
  const { spec, inventory, ladder } = pass(t);
  const card = spec.scorecard(inventory, { actions: [], acting: [] });
  const written = rowOf(card, "https://github.com/acme/remudero/pull/900");
  // What the row would hold before the change: the same ladder, every field of every line.
  const before = rowOf({ ...card, ladder: ladder.map((line) => ({ ...line, cause: briefCause(line.cause) })) }, "https://github.com/acme/remudero/pull/900");

  // The overseer reads the row through its own cut: the cut of the written row is the cut of the whole one, line for line.
  assert.deepEqual(overseerRowCut()(written), overseerRowCut()(before));
  // ...and it reads all of that from a row that is smaller than the whole one: what the change drops, no reader had taken.
  assert.ok(JSON.stringify(written).length < JSON.stringify(before).length, "the written row is smaller than the whole one");
  assert.ok(JSON.stringify(written.ladder).length < JSON.stringify(before.ladder).length, "the ladder is where it shrinks");
  const lines = (written.ladder as Row[]);
  assert.equal(lines.length, ladder.length, "no line of the ladder is dropped");
  assert.deepEqual(lines.map((line) => [line.cause, line.state, line.reason]), ladder.map((line) => [briefCause(line.cause), line.state, line.reason]));

  // The receipt read of the garden and the counts the overseer reads keep every value they had.
  assert.equal(written.pr_url, "https://github.com/acme/remudero/pull/900");
  assert.equal((written.next as Row).origin, `fix-lane:${inventory.priced[0]!.key}`);
  assert.equal(written.causes, inventory.priced.length);
  assert.equal(written.total_pr_hours, inventory.priced.reduce((sum, p) => sum + p.hours, 0));
  assert.deepEqual((written.priced as Row[]).map((p) => [p.key, p.hours]), inventory.priced.map((p) => [briefCause(p.key), p.hours]));
  assert.equal(gardenRowIsFinding("fix-lane.scorecard", written), true);
  assert.equal(gardenRowIsFinding("fix-lane.scorecard", rowOf(card)), false);
});

test("W1-T16509 trimmed steps drop only fields no reader reads (or none)", (t) => {
  const { spec, inventory } = pass(t);
  const card = spec.scorecard(inventory, { actions: [], acting: [] });
  const lines = card.ladder as Row[];
  assert.ok(lines.length >= 2);
  // A line names its cause and state, and a price or a reason when it has one: nothing a reader does not read is left on it.
  const READ = new Set(["cause", "key", "state", "minutes", "hours", "reason"]);
  for (const line of lines) {
    assert.deepEqual(Object.keys(line).filter((field) => !READ.has(field)), [], JSON.stringify(line));
    assert.equal(typeof line.cause, "string");
    assert.equal(typeof line.state, "string");
  }
  for (const gone of ["rung", "origin", "effect"]) assert.ok(lines.every((line) => !(gone in line)), gone);
  // The row is smaller for it, and no other field of the scorecard is touched.
  assert.ok(JSON.stringify(lines).length < JSON.stringify(inventory.ladder).length);
  assert.deepEqual(Object.keys(card).filter((field) => field !== "ladder").sort(),
    ["causes", "next", "priced", "total_pr_hours", ...("results" in card ? ["results"] : [])].sort());
});

test("W1-T16509 the scorecard reader inventory covers every ladder line field read", () => {
  const lineReads = new Set<string>();
  const sourceLine = { cause: CAUSE, key: CAUSE, state: "escalated", minutes: 4, hours: 2,
    reason: "filing refused", rung: 1, origin: `fix-lane:${CAUSE}`, effect: EFFECT };
  const line = new Proxy(sourceLine, { get(target, field, receiver) {
    lineReads.add(String(field));
    return Reflect.get(target, field, receiver) as unknown;
  } });
  const row = { step: "fix-lane.scorecard", ts: iso(0), causes: 1, total_pr_hours: 2,
    ladder: [line], priced: [{ key: CAUSE, hours: 2 }], pr_url: null, filing_failed: undefined };

  // The source sweep found the generic overseer and registry readers for scorecards. Receipt lookup
  // is exercised above through the garden inventory, including its `pr_url` and `next.origin` read.
  overseerRowCut()(row);
  gardenRowIsFinding("fix-lane.scorecard", row);

  assert.deepEqual([...lineReads].sort(), ["cause", "hours", "key", "minutes", "state"].sort(),
    "the reader census proves rung/origin/effect are not read from scorecard ladder lines");
});
