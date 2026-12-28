// OBSERVED 2026-12-28 on the fleet host: one read of this history parsed 759 MiB of kept rows (491,092 of them). 701 MiB were two
// steps whose rows were kept whole: 446,573 sweep rows, 98% of which name no red check, and the garden's own scorecards.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  CI_FRICTION_LEDGER_STEPS, ciFrictionCostReading, ciFrictionRoundRow, ciFrictionRoundsFromLedger, headPrIndex, landedCiFrictionOrigins, readCiFrictionLedgerRecords,
} from "#src/lib/ci-friction-gardener.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const at = (minute: number): string => new Date(Date.parse("2026-09-20T12:00:00Z") + minute * 60_000).toISOString();
const url = (pr: number): string => `https://github.com/a/b/pull/${pr}`;
const sweep = (minute: number, head: string, rest: Row = {}): Row => ({ ts: at(minute), run_id: "DAEMON-1", step: "sweep.disposed", head_sha: head,
  pr_number: 7, pr_url: url(7), stand_down_reason: "waits for its checks", question: "which one?", loop_decision: { rung: 2 }, ...rest });

// head-a is first seen waiting, twice, then red on two different checks; head-b is only ever named in a reason; head-c is first
// seen with a number alone, then with its link.
const early: Row[] = [
  { ts: at(0), run_id: "run-a", step: "pr.opened", pr_url: url(1) },
  sweep(1, "head-a", { reason: "waits for checks" }),
  sweep(2, "head-a", { reason: "waits for checks" }),
  sweep(3, "head-a", { red_checks: ["lint"], reason: "red" }),
  sweep(4, "head-a", { red_checks: ["typecheck"], reason: "red" }),
  sweep(5, "head-b", { pr_number: 8, pr_url: url(8), reason: "held — coverage-shard (3/16) failed on abcdef1" }),
  sweep(6, "head-c", { pr_number: 9, pr_url: undefined, reason: "waits for checks" }),
  sweep(7, "head-c", { pr_number: 9, pr_url: url(9), reason: "waits for checks" }),
];
const late: Row[] = [
  sweep(8, "head-a", { reason: "waits for checks" }),
  ...["head-a", "head-b", "head-c"].map((head, i): Row => ({ ts: at(20 + i), run_id: "DAEMON-1", step: "fix.dispatch", head_sha: head, mode: "ci-log",
    elapsed_ms: 120_000, ci_failures: i === 2 ? [{ check: "lint", excerpt: "boom", tests: ["one"] }] : undefined })),
  { ts: at(30), run_id: "DAEMON-1", step: "ci-friction.scorecard", untracked: "check:lint", pr_url: url(40), priced: [{ cause: "check:lint", minutes: 90 }],
    causes: ["check:lint"], cost_floor: { minutes: 30, remedies: 5, causes: { "check:lint": 90 } }, ownership_reconsiderations: [{ origin: "ci-friction:check:lint" }] },
];

function fixture(t: TestContext, live: Row[]) {
  const made = writeLedger(live, { rotations: [{ at: at(10), gz: true, rows: early }, { at: at(40), gz: true, rows: late }] });
  t.after(() => rmSync(made.dir, { recursive: true, force: true }));
  const read = (): LedgerRecord[] => readCiFrictionLedgerRecords(made.dir);
  const kept = (): Row[] => {
    const dir = join(made.dir, "cache", "rotation-digests", "ci-friction-steps");
    return readdirSync(dir).sort().flatMap((name) => (JSON.parse(readFileSync(join(dir, name), "utf8")) as { read: { rows: Row[] } }).read.rows);
  };
  return { dir: made.dir, read, kept };
}

test("W1-T19686: a kept sweep row holds only what is read, and one that says nothing new is not kept", (t) => {
  const { read, kept } = fixture(t, []);
  read();
  const rows = kept().filter((row) => row.step === "sweep.disposed");
  assert.deepEqual([...new Set(rows.flatMap((row) => Object.keys(row)))].sort(), ["head_sha", "pr_number", "pr_url", "reason", "red_checks", "run_id", "step", "ts"]);
  assert.deepEqual(rows.map((row) => row.ts), [1, 3, 4, 5, 6, 7, 8].map(at), "the second wait for head-a adds nothing; each archive names its heads once");
  assert.deepEqual(rows.filter((row) => row.reason !== undefined).map((row) => row.ts), [at(5)], "a reason stays only where it names a check");
  assert.ok(rows.every((row) => Object.keys(row)[0] === "ts"), "the union finds a replay by its leading time");
});

test("W1-T19686: a kept scorecard holds its cost, its filing and its reconsiderations, not its price list", (t) => {
  const { read, kept } = fixture(t, []);
  read();
  assert.deepEqual(kept().filter((row) => row.step === "ci-friction.scorecard").map((row) => Object.keys(row).sort()),
    [["cost_floor", "ownership_reconsiderations", "pr_url", "run_id", "step", "ts", "untracked"]]);
});

test("the CI friction history gives every reader what whole rows give", (t) => {
  // The live file repeats rows an archive holds: head-a's EARLIER check and the scorecard. The later check still names head-a.
  const { dir, read } = fixture(t, [early[3]!, late.at(-1)!, sweep(50, "head-d", { pr_number: 11, pr_url: url(11), red_checks: ["lint"] })]);
  const whole = readLedgerUnionRecordsSync(dir, { step: CI_FRICTION_LEDGER_STEPS }).rows as LedgerRecord[];
  const views = (rows: readonly LedgerRecord[]) => ({
    rounds: ciFrictionRoundsFromLedger(rows), heads: [...headPrIndex(rows)], landed: landedCiFrictionOrigins(rows),
    cost: ciFrictionCostReading(rows, "check:lint", Date.parse(at(60))),
    reconsidered: rows.filter((row) => row.step === "ci-friction.scorecard").map((row) => row.ownership_reconsiderations),
  });
  const expected = views(whole);
  assert.deepEqual(expected.rounds.map((round) => round.cause.name), ["ci-log:typecheck", "ci-log:coverage-shard", "ci-log:lint"], "the control: all three heads are priced");
  assert.equal(expected.cost?.minutes, 90);
  for (const pass of ["first", "from the kept files"]) assert.deepEqual(views(read()), expected, pass);
  assert.deepEqual(ciFrictionRoundsFromLedger(readCiFrictionLedgerRecords(dir, undefined, undefined, ciFrictionRoundRow)), expected.rounds, "and so does the overseer's cut");
});
