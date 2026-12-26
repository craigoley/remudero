/**
 * W1-T19044: core kept 90,000 repair rows open for as long as it ran, 93 MiB, though 97% of them belong to pull requests
 * that have ended. Each archive's rows are now kept compressed, and a reader names its pull requests and gets their rows,
 * every row that says how a pull request ended, and each row that names neither a task nor a pull request.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setFlagsFromString, writeHeapSnapshot } from "node:v8";

import { ledgerMemoHolders, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readPriorRoundHold, readSweepRepairHistory } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// While V8 compiles a function to faster code it holds what that function last saw, the rows included, until that is done.
for (const flag of ["--no-opt", "--no-maglev"]) setFlagsFromString(flag);

type Row = Record<string, unknown>;
const HEAD = "a".repeat(40);
const url = (pr: number) => `https://github.com/o/r/pull/${pr}`;
let clock = 0;
const row = (step: string, more: Row = {}): Row => ({ ts: new Date(Date.UTC(2026, 11, 1) + clock++ * 1000).toISOString(), step, run_id: `r-${clock}`, ...more });
const strict = (dir: string) => readLedgerUnionRecordsSync(dir, { refuseIncomplete: true });

test("W1-T19044 criterion 1: a reader that names its pull requests gets their rows as before, and every row on how a pull request ended", async (scope) => {
  const scoped = row("fix.scope_amendment", { task_id: "W1-T1", pr_number: 1, outcome: "created", amendment_url: url(90) });
  const asked = row("fix.done", { task_id: "W1-T1", head_sha: HEAD, fix_outcome: "NEEDS_SCOPE", round_id: "r1" });
  const ended = row("pr.terminal", { task_id: "SWEEP", pr_number: 90, pr_url: url(90), state: "merged", merged_at: new Date(Date.UTC(2026, 11, 2)).toISOString() });
  const other = row("fix.dispatch", { task_id: "W1-T7", pr_number: 7 });
  const sibling = row("fix.dispatch", { task_id: "W1-T1", pr_number: 3, round_id: "a second pull request of the task" });
  const mine: Row[] = [scoped, sibling, asked,
    row("fix.done", { task_id: "W1-T1", repair_pr_url: url(1), round_id: "r2", head_sha: "b".repeat(40) }),
    row("review.finding", { task_id: "PR-2", pr_url: url(2) }), row("fix.done", { task_id: "PLAN-lint", round_id: "the lane's own task" }),
    row("fix.dispatch", { task_id: "SWEEP", pr_number: 2 }), row("fix.done", { task_id: "PR-2", round_id: "the number alone" })];
  const everyone: Row[] = [ended, row("pr.terminal", { pr_number: 7, state: "closed" }), row("fix.base_refreshed", { note: "names nothing" }), row("fix.done", { task_id: 1 })];
  const others: Row[] = [other, row("review.finding", { task_id: "PR-70", pr_url: url(70) }), row("fix.done", { task_id: "W1-T11", pr_number: 11 })];
  const all = [...mine, ...everyone, ...others].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const live = [row("fix.dispatch", { task_id: "W1-T1", pr_number: 1, round_id: "live" }), row("fix.dispatch", { task_id: "W1-T7", pr_number: 7, round_id: "live" })];
  const ledger = writeLedger(live, { scope, rotations: [
    { at: "2026-12-01T01:00:00.000Z", gz: true, rows: all.slice(0, 5) },
    // An archive can repeat rows of the one before it: they are given once.
    { at: "2026-12-01T02:00:00.000Z", rows: [...all.slice(3, 9), others[0]!] },
    { at: "2026-12-01T03:00:00.000Z", gz: true, rows: all.slice(9) },
    { at: "2026-12-01T04:00:00.000Z", rows: [row("fix.dispatch", { task_id: "W1-T7", pr_number: 7 })] },
  ] });
  const pulls = [{ taskId: "W1-T1", prNumber: 1 }, { prNumber: 2, headRefName: "run-PLAN-lint-1798000000000" }];
  const text = (rows: readonly Row[]) => rows.map((value) => JSON.stringify(value));
  const want = strict(ledger.dir).rows.filter((value) => mine.concat(everyone, live[0]!).some((own) => own.ts === value.ts));
  assert.equal(want.length, mine.length + everyone.length + 1, "control: the archives and the live file hold every wanted row");

  for (const pass of ["first", "second"]) {
    const read = await readSweepRepairHistory(ledger.path, pulls);
    assert.equal(read.ok, true);
    assert.equal(read.archiveCount, 4);
    assert.deepEqual(text(read.rows), text(want), `${pass} read: the same rows in the same order`);
    const facts = { taskId: "W1-T1", prNumber: 1, headSha: HEAD };
    assert.equal(await readPriorRoundHold(read.rows, facts, {}), undefined, "another pull request's merge still releases the hold");
    const without = read.rows.filter((value) => value.step !== "pr.terminal");
    assert.equal((await readPriorRoundHold(without, facts, {}))?.hold, "NEEDS_SCOPE", "control: that row is what releases it");
    ledger.append([row("fix.dispatch", { task_id: "W1-T9", pr_number: 9 })]);
  }
  // Another pull request, then new live rows, then no name at all: no answer is taken for another's.
  const seven = await readSweepRepairHistory(ledger.path, [{ taskId: "W1-T7", prNumber: 7 }]);
  assert.deepEqual(seven.rows.filter((value) => !everyone.some((own) => own.ts === value.ts)).map((value) => value.task_id), ["W1-T7", "W1-T7", "W1-T7"]);
  const added = row("fix.done", { task_id: "W1-T7", pr_number: 7, round_id: "added" });
  ledger.append([added]);
  const grown = await readSweepRepairHistory(ledger.path, [{ taskId: "W1-T7", prNumber: 7 }]);
  assert.deepEqual(text(grown.rows), text([...seven.rows, added]));
  assert.deepEqual(text((await readSweepRepairHistory(ledger.path)).rows), text(strict(ledger.dir).rows), "a reader that names none gets every row");

  // The live file's rows are kept in pieces: many small additions, one of them still being written, and a line that is no row.
  for (let from = 0; from < 700; from += 50) {
    ledger.append(Array.from({ length: 50 }, (_, i) => i % 9 === 0 ? row("pr.terminal", { pr_number: from + i, state: "merged" })
      : row("fix.dispatch", { task_id: `W1-T${i % 4 === 0 ? 7 : 5000 + i}`, pr_number: i % 4 === 0 ? 7 : 5000 + i })));
    if (from === 300) appendFileSync(ledger.path, "{torn\n");
    const added = await readSweepRepairHistory(ledger.path, [{ taskId: "W1-T7", prNumber: 7 }]);
    const whole = strict(ledger.dir);
    assert.deepEqual(text(added.rows), text(whole.rows.filter((value) => value.task_id === "W1-T7" || value.pr_number === 7 || value.task_id === 1 ||
      value.step === "pr.terminal" || value.note !== undefined)), `after ${from + 50} live rows`);
    assert.equal(added.torn, whole.torn);
  }
  const last = row("fix.done", { task_id: "W1-T7", pr_number: 7, round_id: "half written" });
  appendFileSync(ledger.path, JSON.stringify(last));
  const newest = async () => (await readSweepRepairHistory(ledger.path, [{ taskId: "W1-T7", prNumber: 7 }])).rows.at(-1);
  assert.deepEqual(await newest(), last, "a last line without its line break is read");
  appendFileSync(ledger.path, "\n");
  assert.deepEqual(await newest(), last);
  assert.equal((await readSweepRepairHistory(ledger.path)).rows.filter((value) => value.round_id === "half written").length, 1);

  writeFileSync(join(ledger.dir, "ledger.2026-12-03T00-00-00-000Z.ndjson.gz"), "not gzip");
  const broken = await readSweepRepairHistory(ledger.path, pulls);
  assert.equal(broken.ok, false, "an archive that cannot be read still makes the history incomplete");
  assert.equal(broken.rows.length, 0);
});

/** How many longer strings on the heap contain `text`, after a full collection. */
function heldTexts(text: string, dir: string): number {
  // JavaScript holds the last text that any pattern was matched against, here the last line read. This match takes its place.
  assert.match("nothing", /nothing/);
  const path = writeHeapSnapshot(join(dir, "held.heapsnapshot"));
  const { strings } = JSON.parse(readFileSync(path, "utf8")) as { strings: string[] };
  rmSync(path);
  return strings.filter((value) => value.length > text.length + 1 && value.includes(text)).length;
}

test("W1-T19044 criterion 2: between reads only the asked pull requests' rows are held open, and the memory census is told the packed size", async (scope) => {
  const PULLS = 400;
  // Put together at run time, so the source text of this file is not counted.
  const marker = ["kept", "reason"].join("-");
  const reason = (pr: number) => `${marker} ${pr} ${"the same check failed again on this head ".repeat(20)}`;
  const rows = (from: number) => Array.from({ length: PULLS / 4 }, (_, i) => row("fix.progress_judged", { task_id: `W1-T${from + i}`, pr_number: from + i, reason: reason(from + i) }));
  // The live file starts with the rows of 100 pull requests, too.
  const ledger = writeLedger(rows(4000), { scope, rotations: [1, 2, 3].map((n) => ({ at: `2026-12-0${n}T00:00:00.000Z`, rows: rows(n * 1000) })) });
  const census = () => ledgerMemoHolders().find((holder) => holder.name === "sweep.repair-history")!;
  const read = async (pr: number) => (await readSweepRepairHistory(ledger.path, [{ taskId: `W1-T${pr}`, prNumber: pr }])).rows.map((value) => String(value.reason).length);
  const before = census()?.approx_bytes ?? 0, entries = census()?.entries ?? 0;

  assert.deepEqual(await read(2005), [reason(2005).length]);
  assert.equal(heldTexts(marker, ledger.dir), 1, "one of 400 pull requests is open, in the archives and in the live file");
  const text = PULLS * reason(2005).length, counted = census().approx_bytes - before;
  assert.equal(census().entries - entries, PULLS, "every kept row is counted");
  assert.ok(counted > 0 && counted < text / 3, `the census counts ${counted} bytes for ${text} bytes of reasons`);

  assert.deepEqual(await read(3005), [reason(3005).length]);
  assert.equal(heldTexts(marker, ledger.dir), 1, "the next reader's rows take the place of the last one's");
  assert.deepEqual(await read(4005), [reason(4005).length], "a pull request whose rows are in the live file");
  assert.equal(heldTexts(marker, ledger.dir), 1);
  ledger.append([row("fix.progress_judged", { task_id: "W1-T4006", pr_number: 4006, reason: reason(4006) })]);
  assert.deepEqual(await read(4005), [reason(4005).length]);
  assert.equal(heldTexts(marker, ledger.dir), 1, "a row the live file gained is packed as well");
  assert.equal(census().entries - entries, PULLS + 1);
});
