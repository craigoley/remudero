import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeBoardSnapshot, createBoardSnapshotCache, type BoardDeps } from "#src/lib/board.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { computeGlanceSpend, glanceSpendScanCount } from "#src/lib/glance.js";
import {
  createLedgerDayRowsReader, createLedgerWeekRowsReader, isLedgerDayCostRow, LEDGER_DAY_ROW_FIELDS, ledgerWeekRowsLastRead,
  readLedgerDayRows, readLedgerWeekRows,
} from "#src/lib/ledger-day-rows.js";
import { readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { readSkillEvalSpendFit } from "#src/lib/skill-eval-command.js";
import { noteLedgerGeneration, readLedgerLines, type GitHub } from "#src/lib/status.js";
import { deriveDayCostUsd, deriveDayUnpricedRows, deriveWeekCostUsd } from "#src/lib/sweep.js";
import { utcWeekWindowMs } from "#src/lib/time-window.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// W1-T14650: the board glance's week-to-date spend is read from every rotation cut in the UTC week and the live file,
// through W1-T14632's rows reader given the week's start, not from the live file alone.

/** Wednesday; its UTC week began Monday 2026-11-23T00:00:00Z. */
const NOW_MS = Date.parse("2026-11-25T12:00:00.000Z");
const WEEK_START_MS = Date.parse("2026-11-23T00:00:00.000Z");
const sunday = (hhmm: string): string => `2026-11-22T${hhmm}:00.000Z`;
const monday = (hhmm: string): string => `2026-11-23T${hhmm}:00.000Z`;
const tuesday = (hhmm: string): string => `2026-11-24T${hhmm}:00.000Z`;
const wednesday = (hhmm: string): string => `2026-11-25T${hhmm}:00.000Z`;
const ndjson = (rows: Array<Record<string, unknown>>): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

const SUNDAY_ROTATION = "ledger.2026-11-22T23-59-59-000Z.ndjson.gz";
const MONDAY_ROTATION = "ledger.2026-11-23T18-00-00-000Z.ndjson.gz";
const TUESDAY_ROTATION = "ledger.2026-11-24T18-00-00-000Z.ndjson.gz";
/** One exact line in both Tuesday's rotation and the live file: a replay the union counts once. */
const REPLAYED = { ts: tuesday("17:30"), run_id: "R4", task_id: "W1-T4", step: "fix.done", model: "m", cost_usd: 5 };

interface WeekFixture { root: string; stateDir: string; livePath: string; config: Config }

/** A state dir with a rotation cut on the Sunday before the week (23:59:59Z), rotations cut on Monday and Tuesday of the
 *  week and a live file. Union week cost: R1 40 + R2 30 + R4 5 + R3 20 = 95 (Y2, in Monday's rotation, is stamped
 *  Sunday). The live file alone: R4 5 + R3 20 = 25. Today (Wednesday): R3 20 + J1 unpriced. */
function weekFixture(opts: { rotations?: boolean } = {}): WeekFixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}week-cost-rotations-`));
  const stateDir = join(root, "state");
  const rotations = opts.rotations === false ? [] : [
    { at: "2026-11-22T23:59:59.000Z", gz: true, rows: [
      { ts: sunday("20:00"), run_id: "Y1", task_id: "W1-T9", step: "verdict", cost_usd: 1000 },
    ] },
    { at: "2026-11-23T18:00:00.000Z", gz: true, rows: [
      { ts: sunday("23:59"), run_id: "Y2", task_id: "W1-T8", step: "verdict", cost_usd: 500 },
      { ts: monday("00:10"), run_id: "R1", task_id: "W1-T1", step: "run.start" },
      { ts: monday("00:10"), run_id: "R1", task_id: "W1-T1", step: "verdict", verdict: "merged", cost_usd: 40 },
    ] },
    { at: "2026-11-24T18:00:00.000Z", gz: true, rows: [
      { ts: tuesday("05:00"), run_id: "R2", task_id: "W1-T2", step: "verdict", verdict: "no_pr", cost_usd: 30 },
      REPLAYED,
    ] },
  ];
  const fixture = writeLedger([
    REPLAYED,
    { ts: wednesday("09:00"), run_id: "J1", task_id: "J", step: "risk_judge.decision", model: "judge" },
    { ts: wednesday("11:00"), run_id: "R3", task_id: "W1-T3", step: "implement.done", model: "sonnet", total_cost_usd: 20 },
    { ts: wednesday("11:00"), run_id: "R3", task_id: "W1-T3", step: "verdict", verdict: "merged", cost_usd: 20 },
  ], { dir: stateDir, rotations });
  return { root, stateDir, livePath: fixture.path, config: { root } as Config };
}

/** The plain union (every rotation, replay-deduped), the reference the week reader must agree with. */
const unionRows = (stateDir: string): Array<Record<string, unknown>> => readLedgerUnionRecordsSync(stateDir).rows;
const liveRows = (fixture: WeekFixture): Array<Record<string, unknown>> => [...readLedgerLines(fixture.livePath)];

const GITHUB = {
  prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => "",
  listOpenHeadBranches: () => [], reviewState: () => undefined, readFailed: () => false,
  readFailureReason: () => undefined, readTruncated: () => false, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [],
} as unknown as GitHub;
const boardDeps = (fixture: WeekFixture, extra: Partial<BoardDeps> = {}): BoardDeps =>
  ({ plan: { tasks: [], byId: new Map() }, ledgerPath: fixture.livePath, github: GITHUB, now: () => NOW_MS, ...extra });

test("W1-T14650 criterion 1: the rows reader from the week's start returns every row of the week to date once, in time order, from every rotation of the week", (t) => {
  const fixture = weekFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  assert.equal(utcWeekWindowMs(NOW_MS)[0], WEEK_START_MS);
  const opened: string[] = [];
  const spyFs = { ...realLedgerFs, readFileSync: (path: string) => { opened.push(path); return realLedgerFs.readFileSync(path); } };
  const week = createLedgerWeekRowsReader("week-rows-criterion-1", spyFs)(fixture.stateDir, NOW_MS);

  assert.deepEqual(week.rows.map((row) => [row.ts, row.run_id, row.step]), [
    [monday("00:10"), "R1", "verdict"], [tuesday("05:00"), "R2", "verdict"], [tuesday("17:30"), "R4", "fix.done"],
    [wednesday("09:00"), "J1", "risk_judge.decision"], [wednesday("11:00"), "R3", "implement.done"],
    [wednesday("11:00"), "R3", "verdict"],
  ], "the week's cost rows, each once (R4 is in a rotation and the live file), none stamped before the week");
  const times = week.rows.map((row) => String(row.ts));
  assert.deepEqual(times, [...times].sort());
  assert.ok(week.rows.every((row) => Date.parse(String(row.ts)) >= WEEK_START_MS));
  assert.equal(week.read.dayStart, new Date(WEEK_START_MS).toISOString());
  assert.deepEqual(week.read.rotations, [MONDAY_ROTATION, TUESDAY_ROTATION]);
  assert.deepEqual(week.read.unread, []);
  assert.ok(!opened.some((path) => path.endsWith(SUNDAY_ROTATION)), "the rotation cut before the week starts is never opened");
  assert.ok(opened.some((path) => path.endsWith(MONDAY_ROTATION)) && opened.some((path) => path.endsWith(TUESDAY_ROTATION)));

  // The reader takes the window: the day reader given utcWeekWindowMs reads the same rows.
  const windowed = createLedgerDayRowsReader("week-rows-criterion-1-window", realLedgerFs, utcWeekWindowMs)(fixture.stateDir, NOW_MS);
  assert.deepEqual(windowed.rows, week.rows);

  // The same rows, fields and figure as the full de-duplicated union, filtered to the week to date.
  const union = unionRows(fixture.stateDir);
  const unionWeek = union.filter((row) => Date.parse(String(row.ts)) >= WEEK_START_MS && Date.parse(String(row.ts)) <= NOW_MS);
  const pick = (row: Record<string, unknown>) =>
    Object.fromEntries(LEDGER_DAY_ROW_FIELDS.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]));
  assert.deepEqual(week.rows, unionWeek.filter(isLedgerDayCostRow).map(pick));
  assert.equal(deriveWeekCostUsd(week.rows, NOW_MS), deriveWeekCostUsd(union, NOW_MS));
  assert.equal(deriveWeekCostUsd(week.rows, NOW_MS), 95);
  assert.equal(readLedgerWeekRows(fixture.stateDir, NOW_MS).rows.length, week.rows.length);
});

test("W1-T14650 criterion 2: the board's week spend is the union's on the default reader and the live tail, while the live file alone gives less", (t) => {
  const fixture = weekFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const unionWeekCost = deriveWeekCostUsd(unionRows(fixture.stateDir), NOW_MS);
  assert.equal(unionWeekCost, 95);
  const liveWeekCost = deriveWeekCostUsd(liveRows(fixture), NOW_MS);
  assert.equal(liveWeekCost, 25);
  assert.ok(liveWeekCost < unionWeekCost);
  assert.equal(computeBoardSnapshot(boardDeps(fixture)).spend.spendWeekUsd, unionWeekCost);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture)).spend.spendWeekUsd, unionWeekCost);
});

test("W1-T14650 criterion 3: invariant:one-read-per-generation-and-window", (t) => {
  const fixture = weekFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const lines = [...readLedgerLines(fixture.livePath)];

  // The glance memo still sums `lines` once per generation and window, with the day and week rows handed in.
  const generated = [...lines];
  noteLedgerGeneration(generated, 1);
  const dayRows = readLedgerDayRows(fixture.stateDir, NOW_MS).rows;
  const weekRows = readLedgerWeekRows(fixture.stateDir, NOW_MS).rows;
  const before = glanceSpendScanCount();
  const first = computeGlanceSpend(generated, NOW_MS, dayRows, weekRows);
  const second = computeGlanceSpend(generated, NOW_MS, dayRows, weekRows);
  const plain = computeGlanceSpend(generated, NOW_MS);
  assert.equal(glanceSpendScanCount() - before, 1);
  assert.deepEqual(second, first);
  assert.equal(first.spendWeekUsd, 95);
  assert.deepEqual({ ...first, spendWeekUsd: plain.spendWeekUsd }, plain);
  assert.equal(plain.spendWeekUsd, 25);

  // A repeat board read over an unchanged ledger opens no rotation and reads no live byte.
  const other = weekFixture();
  t.after(() => rmSync(other.root, { recursive: true, force: true }));
  assert.equal(computeBoardSnapshot(boardDeps(other)).spend.spendWeekUsd, 95);
  const firstRead = ledgerWeekRowsLastRead()!;
  assert.deepEqual(firstRead.rotationsLoaded, [MONDAY_ROTATION, TUESDAY_ROTATION]);
  assert.equal(firstRead.liveBytesRead, statSync(other.livePath).size);
  assert.equal(computeBoardSnapshot(boardDeps(other)).spend.spendWeekUsd, 95);
  const again = ledgerWeekRowsLastRead()!;
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.rotationsLoaded, []);
  assert.equal(again.liveBytesRead, 0);

  // Live growth reads only the appended bytes (beyond a bounded anchor proving the earlier bytes unchanged).
  const appended = ndjson([{ ts: wednesday("11:10"), run_id: "R5", task_id: "W1-T5", step: "verdict", cost_usd: 7 }]);
  appendFileSync(other.livePath, appended);
  assert.equal(computeBoardSnapshot(boardDeps(other)).spend.spendWeekUsd, 95 + 7);
  const growth = ledgerWeekRowsLastRead()!;
  assert.deepEqual(growth.rotationsLoaded, []);
  assert.equal(growth.liveBytesRead, Buffer.byteLength(appended));
  assert.ok(growth.anchorBytesRead > 0 && growth.anchorBytesRead <= 64);
});

test("W1-T14650 criterion 4: invariant:day-figure-and-injected-readers-unchanged", (t) => {
  const fixture = weekFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const union = unionRows(fixture.stateDir);
  const lines = [...readLedgerLines(fixture.livePath)];

  // The day figure is still today's rows across the day's rotations (none cut today here): the union's day cost.
  const snapshot = computeBoardSnapshot(boardDeps(fixture));
  assert.equal(snapshot.spend.spendTodayUsd, deriveDayCostUsd(union, NOW_MS));
  assert.equal(snapshot.spend.spendTodayUsd, 20);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture)).spend.spendTodayUsd, 20);

  // W1-T14632's day readers keep the UTC day as their window: the governor's and the skill-eval fit's figures.
  const day = createLedgerDayRowsReader("week-rows-criterion-4-day")(fixture.stateDir, NOW_MS);
  assert.equal(day.read.dayStart, wednesday("00:00"));
  assert.deepEqual(day.read.rotations, []);
  assert.deepEqual(day.rows.map((row) => row.run_id), ["J1", "R3", "R3"]);
  assert.equal(deriveDayCostUsd(readLedgerDayRows(fixture.stateDir, NOW_MS).rows, NOW_MS), 20);
  const fit = readSkillEvalSpendFit(fixture.config, { billing: "subscription", model: "m" }, fixedClock(NOW_MS), loadDefaultPolicy());
  assert.equal(fit.dayCostUsd, deriveDayCostUsd(union, NOW_MS));
  assert.equal(fit.unpricedRows, deriveDayUnpricedRows(union, NOW_MS));
  assert.equal(fit.unpricedRows, 1);

  // A caller injecting readLedger keeps its own rows' figures, both of them.
  const injected = computeBoardSnapshot(boardDeps(fixture, { readLedger: () => [...lines] }));
  assert.deepEqual(injected.spend, computeGlanceSpend([...lines], NOW_MS));
  assert.equal(injected.spend.spendWeekUsd, 25);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture, { readLedger: () => [...lines] })).spend.spendWeekUsd, 25);

  // No rotation: the week figure is origin/main's live-file figure on the default reader and the live tail.
  const live = weekFixture({ rotations: false });
  t.after(() => rmSync(live.root, { recursive: true, force: true }));
  const originWeek = computeGlanceSpend(liveRows(live), NOW_MS).spendWeekUsd;
  assert.equal(originWeek, 25);
  assert.equal(computeBoardSnapshot(boardDeps(live)).spend.spendWeekUsd, originWeek);
  assert.equal(createBoardSnapshotCache().get(boardDeps(live)).spend.spendWeekUsd, originWeek);
});
