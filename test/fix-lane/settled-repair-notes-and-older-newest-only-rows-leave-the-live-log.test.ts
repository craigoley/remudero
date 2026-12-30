/**
 * W1-T20049 — ten steps kept their newest 200 rows in the live log although no live reader asks for most of them: four are asked
 * for by an open pull request only, and of six the readers take the newest row. The archives keep every row.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { retainedStepEnd, rotateLedger } from "#src/lib/ledger.js";
import { readLedgerUnionRecords } from "#src/lib/ledger-union.js";
import { pinRequestRefusedBefore } from "#src/lib/fix-pin-request.js";
import { queueJudgeAvailability } from "#src/lib/queue-judge-gardener.js";
import { readLedgerLines } from "#src/lib/status.js";
import { fixRungStalledWithoutNewHead, type OpenPrView, refreshAdmissionReading, refreshAdmissionWaiters } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-30T12:00:00Z");
const url = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const head = (n: number): string => String(n).repeat(40).slice(0, 40);
const SPENT = ["fix.learnings_outcome", "fix.pin_request", "fix.self_check", "sweep.fix.dispatch_failed"];
const NEWEST = ["escalation.judged", "host_resource.janitor_pass", "operator.intervention", "queue_judge.packs_left_out", "queue_judge.scorecard",
  "sweep.base_red.refresh_admission"];

let minute = 0;
const row = (step: string, over: Row = {}): Row => ({ ts: fixedClock(NOW - 86_400_000 + 60_000 * minute++).iso(), run_id: "R", task_id: "T", step, ...over });
const about = (n: number, step: string, over: Row = {}): Row => row(step, { task_id: `W1-T${n}`, pr_number: n, head_sha: head(n), ...over });
const admission = (n: number, outcome: string, waiting: Row[] = []): Row =>
  row("sweep.base_red.refresh_admission", { admitted: [{ pr_number: n, head_sha: head(n), outcome }], waiting });

function log(t: TestContext, rows: Row[]) {
  const path = join(ownedFixtureDir(t, "spent-rows").dir, "ledger.ndjson");
  writeFileSync(path, rows.map((each) => `${JSON.stringify(each)}\n`).join(""));
  const live = () => readLedgerLines(path) as Row[];
  return { path, live, rotate: () => assert.equal(rotateLedger(path, { ceilingBytes: 1, now: () => new Date(NOW) }).rotated, true) };
}

test("W1-T20049: a merged pull request's repair notes leave the live log, and an open one keeps them", async (t) => {
  const rows = [
    ...[1, 2].flatMap((n) => SPENT.map((step) => about(n, step, step === "sweep.fix.dispatch_failed" ? {} : { pr_url: url(n) }))),
    about(1, "pr.terminal", { pr_url: url(1), state: "merged" }), about(2, "sweep.disposed", { pr_url: url(2), disposition: "awaiting-ci" }),
  ];
  const f = log(t, rows);
  f.rotate();
  const kept = (n: number) => f.live().filter((each) => each.pr_number === n && SPENT.includes(String(each.step))).map((each) => each.step).sort();
  assert.deepEqual([kept(1), kept(2)], [[], SPENT]);
  const all = await readLedgerUnionRecords(dirname(f.path), { step: SPENT });
  assert.equal(all.length, 8, "the archives keep every row");
  for (const step of SPENT) assert.equal(retainedStepEnd(step), "merge", step);
});

test("W1-T20049: of six steps the live log keeps the newest row for each thing a reader asks about", async (t) => {
  const rows = [1, 2, 3].flatMap((n) => [
    row("queue_judge.scorecard", { n }), row("queue_judge.packs_left_out", { n, task_ids: [`W1-T${n}`] }), row("operator.intervention", { n }),
    row("escalation.judged", { n }), ...["host-a", "host-b"].map((host) => row("host_resource.janitor_pass", { n, host })), { ...admission(n, "updated"), n },
  ]);
  const f = log(t, rows);
  f.rotate();
  const kept = f.live().filter((each) => NEWEST.includes(String(each.step)));
  assert.deepEqual(kept.map((each) => each.step).sort(), [...NEWEST, "host_resource.janitor_pass"].sort());
  assert.deepEqual([...new Set(kept.map((each) => each.n))], [3]);
  const all = await readLedgerUnionRecords(dirname(f.path), { step: NEWEST });
  assert.equal(all.length, rows.length, "the archives keep every row");
  for (const step of NEWEST) assert.equal(retainedStepEnd(step), "newer_row", step);
});

test("W1-T20049: the live readers of these rows answer the same after a rotation", (t) => {
  const key = "k", view = { prNumber: 5, prUrl: url(5), headSha: head(5), checksState: "pending" } as OpenPrView;
  const f = log(t, [
    about(4, "fix.pin_request", { pr_url: url(4), outcome: "refused", request_key: key }), about(4, "pr.terminal", { pr_url: url(4), state: "merged" }),
    about(5, "fix.pin_request", { pr_url: url(5), outcome: "refused", request_key: key }),
    // One task, two pull requests: the refusal of the merged one still tells how that task's last round ended.
    about(4, "fix.dispatch", { task_id: "W1-T9" }), about(4, "fix.commit_refused", { task_id: "W1-T9", pr_url: url(4) }),
    row("queue_judge.scorecard"), row("queue_judge.scorecard"),
    admission(5, "updated"), admission(6, "value-skip"), admission(6, "held-by-review"), admission(7, "value-skip", [{ pr_number: 8, head_sha: head(8) }]),
  ]);
  const answers = () => {
    const rows = f.live();
    const reading = refreshAdmissionReading([view], rows);
    return {
      pin: pinRequestRefusedBefore(rows, { taskId: "W1-T5", prNumber: 5, headSha: head(5), key }),
      stalled: fixRungStalledWithoutNewHead(rows, "W1-T9"),
      judge: queueJudgeAvailability(rows, NOW),
      cohort: reading.cohort, signal: reading.signal, waiters: [...refreshAdmissionWaiters(rows)],
    };
  };
  const before = answers();
  assert.deepEqual([before.pin, before.stalled, before.cohort, before.waiters], [true, true, 1, [`8@${head(8)}`]], "each reader has something to find");
  f.rotate();
  assert.deepEqual(answers(), before);
});
