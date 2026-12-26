// W1-T17862: a fix-lane pass reads every sweep row the ledger kept, and scanned all of them once per skip, event and
// hand edit. It now looks them up by pull request and must report exactly what the scans did.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { defectEventsOf, FIX_LANE_LADDER, fixLaneInventoryOf, type OperatorIntervention } from "#src/lib/fix-lane-gardener.js";
import { readLadderRecords } from "#src/lib/flow-remedy-gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 9, 30, 12);
const at = (minute: number): string => new Date(NOW + minute * 60_000).toISOString();
const row = (step: string, minute: number, pr: unknown, extra: Record<string, unknown> = {}): LedgerRecord =>
  ({ step, ts: at(minute), pr_number: pr, ...extra }) as LedgerRecord;
const sweep = (minute: number, pr: unknown, extra: Record<string, unknown> = {}): LedgerRecord =>
  row("sweep.disposed", minute, pr, { disposition: "mergeable", acted: true, arm_outcome: "armed", blocker: "awaiting-arm", blocker_owner: "arm", reason: "arming", ...extra });
const skip = (minute: number, pr: number, extra: Record<string, unknown> = {}): LedgerRecord =>
  row("automerge.arm_skipped", minute, pr, { lane: "sweep", reason: "plan-pr-held", ...extra });
const edit = (minute: number, pr: number): OperatorIntervention => ({ pr, at: at(minute), kind: "push", actor: "person", detail: "pushed", ref: `${pr}@${minute}` });

/** `count` rows of other pull requests that count every read of the fields a scan tests. */
function otherRows(count: number): { rows: LedgerRecord[]; reads: () => number } {
  let reads = 0;
  const rows = Array.from({ length: count }, (_, i) => {
    const target = sweep(-60 + (i % 50), 9_000 + (i % 7));
    return new Proxy(target, { get: (own, key, self) => {
      if (key === "step" || key === "pr_number") reads += 1;
      return Reflect.get(own, key, self) as unknown;
    } });
  });
  return { rows, reads: () => reads };
}

test("W1-T17862 criterion 1: another pull request's rows are not read again for each skip, event or hand edit", () => {
  const readsWith = (repeats: number): number => {
    const other = otherRows(100);
    const mine = Array.from({ length: repeats }, (_, i) => i).flatMap((i) => [
      skip(-50 + i, 11), row("fix.stood_down", -50 + i, 11, { site: "rung.strike", reason: "stopped" }),
      row("fix.done", -50 + i, 11, { round_id: `r${i}`, fix_outcome: "FLAKE" }),
    ]);
    const edits = Array.from({ length: repeats }, (_, i) => edit(-55, 20 + i));
    const inventory = fixLaneInventoryOf([...other.rows, ...mine], [], new Map(), { ok: true, interventions: edits }, NOW);
    assert.equal(inventory.interventions.total, repeats, "every hand edit was classified");
    return other.reads();
  };
  const once = readsWith(1);
  assert.ok(once >= 200, "control: the pass did read the other pull requests' rows");
  assert.equal(readsWith(40), once, "forty times the lookups read the other rows no more often");
});

/** One pass's worth of rows, with the cases where the first or the last match decides. */
function mixedRows(): LedgerRecord[] {
  return [
    // Two rows of one PR at one time, a PR number written as text, and rows with no run or head: the first match still wins.
    sweep(-30, "11", { run_id: "a", head_sha: "h1", acted: false }), sweep(-30, 11, { run_id: "a", head_sha: "h1" }),
    skip(-31, 11, { run_id: "a", head_sha: "h1", reason: "first match did not act" }),
    sweep(-20, 12, { arm_outcome: undefined }), sweep(-19, 11, { acted: false }), skip(-18, 12, { reason: "legacy receipt" }),
    sweep(-9, 13, { run_id: "b" }), skip(-10, 13, { run_id: "b", reason: "same run" }), skip(-10, 14, { run_id: "b", reason: "no receipt" }),
    row("fix.dispatch", -29, 11, { round_id: "r1", ci_failures: [{ check: "one" }] }), row("fix.done", -28, 11, { round_id: "r1", fix_outcome: "FLAKE" }),
    row("fix.dispatch", -27, 11, { round_id: "r2", ci_failures: [{ check: "two" }] }), row("fix.dispatch", -26, 12, { round_id: "r2", ci_failures: [{ check: "one" }] }),
    row("fix.done", -25, 11, { round_id: "r2", fix_outcome: "FLAKE" }),
    row("fix.stood_down", -40, 11, { site: "rung.strike", reason: "stopped" }), sweep(-39, 12, { blocker_owner: "review" }),
    sweep(-38, 11, { blocker_owner: "fix-lane" }), row("fix.stood_down", -5, 0, { site: "rung.strike", reason: "no pull request" }),
  ];
}

test("W1-T17862 criterion 2: the findings are the ones a scan of every row gives", () => {
  const rows = mixedRows();
  const events = defectEventsOf(rows, NOW).map((e) => [e.key, e.pr, (e.at - NOW) / 60_000, e.evidence.split(": ").at(-1)]);
  assert.deepEqual(events.filter(([key]) => key === "disposition-disagrees-with-arm"), [
    ["disposition-disagrees-with-arm", 12, -18, "legacy receipt"], ["disposition-disagrees-with-arm", 13, -10, "same run"],
  ]);
  assert.deepEqual(events.filter(([key]) => key === "flake-repeated").map(([, pr, minute]) => [pr, minute]), [[11, -25]],
    "the first dispatch of a round names its failing set");

  const inventory = fixLaneInventoryOf(rows, [], new Map(), { ok: true, interventions: [edit(-17, 12), edit(-1, 14)] }, NOW);
  const stood = inventory.episodes.filter((e) => e.key.startsWith("stood-down:")).map((e) => [e.pr, (e.start - NOW) / 60_000, (e.end - NOW) / 60_000]);
  assert.deepEqual(stood, [[11, -40, -30], [0, -5, -5]], "an event ends at its own pull request's first row the fix lane does not own");
  assert.deepEqual([...inventory.interventions.byClass], [["disposition-disagrees-with-arm", 1], ["undisposed:none", 1]]);
});

test("W1-T17862 criterion 3: a pass holds only the fields it reads of a sweep row, and finds what the whole rows give", (t) => {
  const FIXED = "a".repeat(40);
  const rows = [...mixedRows(),
    // A FIXED push still red on the next sweep, and a wait the fix lane owns past the 90th percentile of cleared ones.
    row("fix.done", -37, 15, { round_id: "r9", fix_outcome: "FIXED", pushed_head_sha: FIXED }),
    sweep(-36, 15, { head_sha: FIXED, blocker: "own-red", blocker_owner: "fix-lane", disposition: "own-red", reason: "", red_checks: ["unit"] }),
    // A pull request that a failed rule suite holds, then pushed by hand.
    sweep(-9, 40, { head_sha: "c".repeat(40), blocker: "own-red", blocker_owner: "fix-lane", reason: "", failed_rule_suites: ["test/rules/a-rule.test.ts"] }),
    ...[1, 2, 3].flatMap((i) => [
      sweep(-600 + i, 20 + i, { blocker: "own-red", blocker_owner: "fix-lane", reason: "required checks red" }), sweep(-590 + i, 20 + i)]),
    sweep(-580, 30, { blocker: "own-red", blocker_owner: "fix-lane", reason: "required checks red" }),
    sweep(-3, 30, { blocker: "own-red", blocker_owner: "fix-lane", reason: "required checks red" }),
  ].map((r): LedgerRecord => r.step === "sweep.disposed" ? { ...r, snapshot_age_ms: 5, stand_down_reason: "x".repeat(500), conflict_files: ["a", "b"] } : r);
  const cut = Math.floor(rows.length / 2);
  // Rows 3 to 8 are in an archive and in the live file: a replay stays one row.
  const { dir } = writeLedger([...rows.slice(3, 9), ...rows.slice(cut)], { rotations: [{ at: at(-1), gz: true, rows: rows.slice(0, cut) }] });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const steps = [...new Set(rows.map((r) => String(r.step)))];
  const whole = readLadderRecords(dir, FIX_LANE_LADDER, steps, null);
  assert.equal(whole.length, rows.length, "control: the whole read keeps every row once");
  assert.ok(whole.some((r) => "stand_down_reason" in r), "control: whole rows carry fields the pass never reads");

  const findings = (records: readonly LedgerRecord[]) => ({ events: defectEventsOf(records, NOW),
    inventory: fixLaneInventoryOf(records, [], new Map(), { ok: true, interventions: [edit(-17, 12), edit(-1, 14), edit(-2, 30), edit(-8, 40)] }, NOW) });
  const expected = findings(whole);
  assert.ok([...expected.inventory.interventions.byClass.keys()].some((key) => key.includes("rule suite a-rule")), "control: a failed rule suite is found");
  for (const key of ["fixed-still-red", "blocked-past-slo:"]) assert.ok(expected.inventory.priced.some((p) => p.key.startsWith(key)), `control: ${key} is found`);

  const read = new Set<string>();
  findings(whole.map((r) => r.step !== "sweep.disposed" ? r : new Proxy(r, { get: (own, key, self) => {
    read.add(String(key));
    return Reflect.get(own, key, self) as unknown;
  } })));
  assert.ok(read.has("blocker_owner"), "control: the reads are seen");
  const allowed = new Set(["step", ...FIX_LANE_LADDER.rowFields!["sweep.disposed"]!]);
  // `gate` and `red_heads` belong to CI hand-off rows; the reader takes them off a row before it looks at the step.
  assert.deepEqual([...read].filter((field) => !allowed.has(field)).sort(), ["gate", "red_heads"], "every field the findings read is kept");

  for (const pass of ["the pass that cuts the archive", "the pass that reads its digest"]) {
    const held = readLadderRecords(dir, FIX_LANE_LADDER, steps);
    assert.equal(held.length, rows.length, `${pass} keeps every row once`);
    const fields = new Set(held.flatMap((r) => r.step === "sweep.disposed" ? Object.keys(r) : []));
    assert.deepEqual([...fields].filter((field) => !allowed.has(field)), [], `${pass} holds no other field`);
    assert.deepEqual(findings(held), expected, `${pass} finds the same`);
  }
});
