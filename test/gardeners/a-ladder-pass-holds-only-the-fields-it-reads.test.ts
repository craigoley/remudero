// OBSERVED 2026-12-25 on core's digests: 394,784 whole ladder rows took 712 MiB of heap in one read, and 243 MiB with each
// equal text held once. A flow pass read three to ten fields of each; the rest was refusal texts and past price lists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import {
  CI_LESSON_HANDOFF_STEP, FLOW_LADDER, flowGardenSpec, readLadderRecords, type FlowGardenSources, type LadderKind,
} from "#src/lib/flow-remedy-gardener.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import type { LedgerRecord } from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const at = (hoursAgo: number) => fixedClock(NOW - hoursAgo * HOUR).iso();
const url = (pr: number) => `https://github.com/o/r/pull/${pr}`;
/** What real rows carry and no ladder pass reads. */
const UNREAD: Record<string, Record<string, unknown>> = {
  "sweep.disposed": { stand_down_reason: "a long refusal", loop_decision: { a: 1 }, question: "why" },
  "review.posted": { decision_verdict: { reasons: ["a long verdict"] }, head_sha: "e".repeat(40) },
  "fix.dispatch": { diff_stat: "many files" }, "sweep.review_admitted": { lane: "sweep" },
  "flow-remedy.scorecard": { priced: [{ key: "a price" }], ladder: [{ cause: "a cause" }] },
  "fix-lane.scorecard": { priced: [{ key: "a price" }], ladder: [{ cause: "a cause" }] },
};
const row = (step: string, hoursAgo: number, fields: Record<string, unknown>): LedgerRecord =>
  ({ step, ts: at(hoursAgo), ...fields, ...UNREAD[step] }) as unknown as LedgerRecord;
const sweep = (hoursAgo: number, pr: number, blocker: string, owner: string, reason: string, extra: Record<string, unknown> = {}) =>
  row("sweep.disposed", hoursAgo, { pr_number: pr, pr_url: url(pr), head_sha: String(pr).repeat(40).slice(0, 40), blocker, blocker_owner: owner, reason,
    disposition: "blocked", acted: false, ...extra });
const SHA = "f".repeat(40);

/** Each row kind decides something: owner rounds, a hand-off, a failed rule suite, a close, a filing in flight, a fix's cost. */
const ROWS: LedgerRecord[] = [
  sweep(200, 1, "conflict", "conflict-rebase", "merge conflict"), sweep(196, 1, "conflict", "conflict-rebase", "merge conflict"),
  sweep(100, 2, "own-red", "fix-lane", "required checks red"), sweep(97, 2, "own-red", "fix-lane", "required checks red"),
  row("fix.dispatch", 98, { pr_number: 2 }), sweep(90, 3, "own-red", "fix-lane", "required checks red"), sweep(80, 3, "own-red", "fix-lane", "required checks red"),
  row("review.posted", 85, { pr_url: url(3), status_recovered: true }), row("review.posted", 60, { pr_url: url(4) }),
  row("sweep.review_admitted", 55, { repair_pr_url: url(5) }),
  sweep(62, 4, "review-failed", "fix-lane", "review failed"), sweep(58, 4, "review-failed", "fix-lane", "review failed"),
  sweep(56, 5, "review-failed", "fix-lane", "review failed"), sweep(50, 5, "review-failed", "fix-lane", "review failed"),
  sweep(48, 6, "own-red", "fix-lane", "lint failed on 0123456", { head_sha: SHA }), sweep(40, 6, "own-red", "fix-lane", "lint failed on 0123456", { head_sha: SHA }),
  row(CI_LESSON_HANDOFF_STEP, 45, { gate: "lint", red_heads: [{ pr: 6, sha: SHA }] }),
  sweep(30, 7, "own-red", "fix-lane", "", { failed_rule_suites: ["test/rules/a-rule.test.ts"] }), sweep(20, 7, "own-red", "fix-lane", "", { acted: true }),
  sweep(19, 8, "awaiting-ci", "ci", "checks pending", { disposition: "wait" }), sweep(12, 8, "awaiting-ci", "ci", "checks pending", { disposition: "wait" }),
  row("pr.terminal", 70, { pr_number: 3, state: "closed", closed_at: at(70) }),
  row("flow-remedy.scorecard", 150, { pr_url: url(50), next: { origin: "flow-blocker:conflict:merge conflict", rung: 1 } }),
  row("pr.opened", 300, { task_id: "W1-T9", pr_url: url(90), run_id: "r" }),
];

/** The rows in an archive and in the live file, two of them in both. */
const fixture = (t: Parameters<typeof writeLedger>[1] extends { scope?: infer S } | undefined ? S : never, rows: LedgerRecord[]) => {
  const cut = Math.floor(rows.length / 2);
  return writeLedger(rows.slice(cut - 2) as never, { scope: t, rotations: [{ at: at(1), gz: true, rows: rows.slice(0, cut) as never }] }).dir;
};
const heldFields = (records: readonly LedgerRecord[], step: string) => new Set(records.filter((r) => r.step === step).flatMap((r) => Object.keys(r)));

test("W1-T18952 criterion 1: a flow pass holds only the fields it reads, and prices what the whole rows price", (t) => {
  const dir = fixture(t, ROWS);
  const steps = [...new Set(ROWS.map((r) => String(r.step)))];
  const whole = readLadderRecords(dir, FLOW_LADDER, steps, null);
  assert.equal(whole.length, ROWS.length, "control: the whole read keeps every row once");
  const closed = { state: "closed" as const, at: at(5) };
  const inventory = (records: readonly LedgerRecord[] | undefined) => flowGardenSpec(
    { stateDir: dir, repoRoot: dir, clock: fixedClock(NOW), log: () => {} } as unknown as GardenerDeps,
    { owner: "o", repo: "r", planState: () => ({ tasks: [] }), prOutcomes: (prs: readonly number[]) => new Map(prs.map((pr) => [pr, closed])),
      ...(records === undefined ? {} : { ledgerRecords: () => records }) } as unknown as FlowGardenSources).inventory();

  const read = new Map<string, Set<string>>();
  const expected = inventory(whole.map((r) => new Proxy(r, { get: (own, key, self) => {
    const seen = read.get(String(own.step)) ?? new Set<string>();
    read.set(String(own.step), seen.add(String(key)));
    return Reflect.get(own, key, self) as unknown;
  } })));
  assert.ok(expected.priced.length >= 4 && expected.ladder.some((l) => l.state === "in_progress"), "control: these rows price causes and hold one filing");
  for (const [step, fields] of Object.entries(FLOW_LADDER.rowFields!)) {
    // The hand-off reader takes `gate` and `red_heads` off a row before it looks at the step.
    const unkept = [...read.get(step)!].filter((f) => !["step", "gate", "red_heads", ...fields].includes(f));
    assert.deepEqual(unkept, [], `every field a pass reads of ${step} is kept`);
  }
  for (const pass of ["the pass that cuts the archive", "the pass that reads its digest"]) {
    assert.deepEqual(inventory(undefined), expected, `${pass} finds the same`);
    const held = readLadderRecords(dir, FLOW_LADDER, steps);
    assert.equal(held.length, ROWS.length, `${pass} keeps every row once`);
    for (const [step, fields] of Object.entries(FLOW_LADDER.rowFields!)) {
      assert.deepEqual([...heldFields(held, step)].filter((f) => f !== "step" && !fields.includes(f)), [], `${pass} holds no other field of ${step}`);
    }
  }
});

test("W1-T18952 criterion 2: no ladder pass holds the price lists of the passes before it, and it still sees their filings", (t) => {
  for (const kind of [FLOW_LADDER, FIX_LANE_LADDER] as LadderKind[]) {
    const receipt = row(kind.receiptStep, 10, { pr_url: url(60), next: { origin: `${kind.prefix}:a cause`, rung: 1 } });
    const dir = fixture(t, [row(kind.receiptStep, 11, { pr_url: null }), row(kind.receiptStep, 12, { pr_url: null }), receipt, row("pr.terminal", 9, { pr_number: 1 })]);
    const held = readLadderRecords(dir, kind).filter((r) => r.step === kind.receiptStep);
    assert.deepEqual([...heldFields(held, kind.receiptStep)].sort(), ["next", "pr_url", "step", "ts"], kind.name);
    assert.ok(held.some((r) => (r as unknown as { next?: { origin: string } }).next?.origin === `${kind.prefix}:a cause` && r.pr_url === url(60)));
  }
});
