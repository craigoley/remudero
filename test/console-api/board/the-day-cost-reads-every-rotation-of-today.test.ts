import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { computeBoardSnapshot, createBoardSnapshotCache, type BoardDeps } from "#src/lib/board.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { computeGlanceSpend, glanceSpendScanCount } from "#src/lib/glance.js";
import { createLedgerDayRowsReader, isLedgerDayCostRow, LEDGER_DAY_ROW_FIELDS, ledgerDayRowsMemoSize, readLedgerDayRows } from "#src/lib/ledger-day-rows.js";
import { readLedgerUnionRecordsSync, realLedgerFs } from "#src/lib/ledger-union.js";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { readSkillEvalSpendFit } from "#src/lib/skill-eval-command.js";
import { noteLedgerGeneration, readLedgerLines, type GitHub } from "#src/lib/status.js";
import { checkCostGovernor, DEFAULT_SWEEP_POLICY, deriveDayCostUsd, deriveDayUnpricedRows, deriveWeekCostUsd } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// W1-T14632: today's cost is read from every rotation cut today and the live file, not the live file alone.
// The governor-gate halves of criteria 2, 5 and 6 are in test/cost-governor.test.ts: a suite that imports src/run-task.ts
// joins the affected-suite reach ceiling, and this one reads the day rows without it. Criteria 2 and 6 are also proven
// here at the day reader, the figures and the incremental read the gate consumes.

const NOW_MS = Date.parse("2026-11-24T12:00:00.000Z");
const today = (hhmm: string): string => `2026-11-24T${hhmm}:00.000Z`;
const yesterday = (hhmm: string): string => `2026-11-23T${hhmm}:00.000Z`;
const ndjson = (rows: Array<Record<string, unknown>>): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

const YESTERDAY_ROTATION = "ledger.2026-11-23T23-59-59-000Z.ndjson.gz";
const MORNING_ROTATION = "ledger.2026-11-24T03-00-00-000Z.ndjson.gz";
const DAWN_ROTATION = "ledger.2026-11-24T06-00-00-000Z.ndjson.gz";
/** One exact line in both the 06:00 rotation and the live file: a replay the union counts once. */
const REPLAYED = { ts: today("05:30"), run_id: "R4", task_id: "W1-T4", step: "fix.done", model: "m", cost_usd: 5 };

interface DayFixture { root: string; stateDir: string; livePath: string; config: Config }

/** A state dir with a rotation cut yesterday at 23:59:59Z, two cut today (rows at 00:10Z and 05:00Z) and a live file.
 *  Union day cost: R1 40 + R2 30 + R4 5 + R3 20 = 95, with two unpriced produced rows (J1, CAL1). The live file
 *  alone: R4 5 + R3 20 = 25, none unpriced. */
function dayFixture(opts: { unpriced?: boolean; rotations?: boolean } = {}): DayFixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}day-cost-rotations-`));
  const stateDir = join(root, "state");
  const unpriced = opts.unpriced !== false;
  const rotations = opts.rotations === false ? [] : [
    { at: "2026-11-23T23:59:59.000Z", gz: true, rows: [
      { ts: yesterday("20:00"), run_id: "Y1", task_id: "W1-T9", step: "verdict", cost_usd: 1000 },
    ] },
    { at: "2026-11-24T03:00:00.000Z", gz: true, rows: [
      { ts: yesterday("23:59"), run_id: "Y2", task_id: "W1-T8", step: "verdict", cost_usd: 500 },
      { ts: today("00:10"), run_id: "R1", task_id: "W1-T1", step: "run.start" },
      { ts: today("00:10"), run_id: "R1", task_id: "W1-T1", step: "verdict", verdict: "merged", cost_usd: 40 },
      ...(unpriced ? [{ ts: today("00:10"), run_id: "J1", task_id: "J", step: "risk_judge.decision", model: "judge" }] : []),
    ] },
    { at: "2026-11-24T06:00:00.000Z", gz: true, rows: [
      { ts: today("05:00"), run_id: "R2", task_id: "W1-T2", step: "verdict", verdict: "no_pr", cost_usd: 30 },
      // A model named under a step no list declares is produced spend: the reader keeps it whatever its step.
      ...(unpriced ? [{ ts: today("05:00"), run_id: "CAL1", task_id: "CALIBRATION", step: "review.calibration.case", model: "reviewer" }] : []),
      REPLAYED,
    ] },
  ];
  const fixture = writeLedger([
    REPLAYED,
    { ts: today("11:00"), run_id: "R3", task_id: "W1-T3", step: "implement.done", model: "sonnet", total_cost_usd: 20 },
    { ts: today("11:00"), run_id: "R3", task_id: "W1-T3", step: "verdict", verdict: "merged", cost_usd: 20 },
  ], { dir: stateDir, rotations });
  return { root, stateDir, livePath: fixture.path, config: { root } as Config };
}

/** The plain union (every rotation, replay-deduped), the reference the day reader must agree with. */
function unionRows(stateDir: string): Array<Record<string, unknown>> {
  return readLedgerUnionRecordsSync(stateDir).rows;
}

const liveRows = (fixture: DayFixture): Array<Record<string, unknown>> => [...readLedgerLines(fixture.livePath)];

const GITHUB = {
  prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => "",
  listOpenHeadBranches: () => [], reviewState: () => undefined, readFailed: () => false,
  readFailureReason: () => undefined, readTruncated: () => false, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [],
} as unknown as GitHub;
const boardDeps = (fixture: DayFixture, extra: Partial<BoardDeps> = {}): BoardDeps =>
  ({ plan: { tasks: [], byId: new Map() }, ledgerPath: fixture.livePath, github: GITHUB, now: () => NOW_MS, ...extra });

test("W1-T14632 criterion 1: the day reader returns today's rows from every rotation cut today and the live file, once each", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const opened: string[] = [];
  const reader = createLedgerDayRowsReader("day-rows-criterion-1", {
    ...realLedgerFs, readFileSync: (path) => { opened.push(path); return realLedgerFs.readFileSync(path); },
  });
  const day = reader(fixture.stateDir, NOW_MS);

  assert.deepEqual(day.rows.map((row) => [row.ts, row.run_id, row.step]), [
    [today("00:10"), "R1", "verdict"], [today("00:10"), "J1", "risk_judge.decision"],
    [today("05:00"), "R2", "verdict"], [today("05:00"), "CAL1", "review.calibration.case"], [today("05:30"), "R4", "fix.done"],
    [today("11:00"), "R3", "implement.done"], [today("11:00"), "R3", "verdict"],
  ], "today's cost rows, each once (R4 is in a rotation and the live file), in time order, none from yesterday");
  const times = day.rows.map((row) => String(row.ts));
  assert.deepEqual(times, [...times].sort());
  assert.deepEqual(day.read.rotations, [MORNING_ROTATION, DAWN_ROTATION]);
  assert.deepEqual(day.read.unread, []);
  assert.ok(!opened.some((path) => path.endsWith(YESTERDAY_ROTATION)), "the rotation cut before the day starts is never opened");
  assert.ok(opened.some((path) => path.endsWith(MORNING_ROTATION)) && opened.some((path) => path.endsWith(DAWN_ROTATION)));

  // The same rows, fields and figures as the full union, de-duplicated and filtered to the day.
  const union = unionRows(fixture.stateDir);
  const [start, end] = [Date.parse(today("00:00")), Date.parse(today("00:00")) + 86_400_000];
  const unionDay = union.filter((row) => Date.parse(String(row.ts)) >= start && Date.parse(String(row.ts)) < end);
  const pick = (row: Record<string, unknown>) =>
    Object.fromEntries(LEDGER_DAY_ROW_FIELDS.filter((field) => Object.hasOwn(row, field)).map((field) => [field, row[field]]));
  assert.deepEqual(day.rows, unionDay.filter(isLedgerDayCostRow).map(pick));
  assert.equal(deriveDayCostUsd(day.rows, NOW_MS), deriveDayCostUsd(union, NOW_MS));
  assert.equal(deriveDayCostUsd(day.rows, NOW_MS), 95);
  assert.equal(deriveDayUnpricedRows(day.rows, NOW_MS), deriveDayUnpricedRows(union, NOW_MS));
  assert.equal(deriveDayUnpricedRows(day.rows, NOW_MS), 2);
});

test("W1-T14632 criterion 2: the governor's day figures are the union's, so a day over the ceiling across rotations defers while the live file alone does not", (t) => {
  // The gate itself (costGovernorGateFor, its dispatch_deferred_budget and cost_governor.uncertain rows) is proven in
  // test/cost-governor.test.ts under this same title; here, the figures the gate consumes and the rule it applies.
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const policy = { ...DEFAULT_SWEEP_POLICY, dailyCostCeilingUsd: 50 };
  const union = unionRows(fixture.stateDir);
  const unionDayCost = deriveDayCostUsd(union, NOW_MS);
  const unionUnpriced = deriveDayUnpricedRows(union, NOW_MS);
  assert.deepEqual([unionDayCost, unionUnpriced], [95, 2]);

  // The live file alone is under the ceiling: origin/main's governor read only it and would have dispatched.
  const live = liveRows(fixture);
  assert.equal(deriveDayCostUsd(live, NOW_MS), 25);
  assert.deepEqual(checkCostGovernor(deriveDayCostUsd(live, NOW_MS), policy, deriveDayUnpricedRows(live, NOW_MS)),
    { deferred: false, observedDayCostUsd: 25, ceilingUsd: 50 });

  // The day rows the gate reads carry the union's figures, and the unchanged rule defers on them.
  const day = readLedgerDayRows(fixture.stateDir, NOW_MS).rows;
  assert.equal(deriveDayCostUsd(day, NOW_MS), unionDayCost);
  assert.equal(deriveDayUnpricedRows(day, NOW_MS), unionUnpriced);
  assert.deepEqual(checkCostGovernor(deriveDayCostUsd(day, NOW_MS), policy, deriveDayUnpricedRows(day, NOW_MS)),
    { deferred: true, observedDayCostUsd: unionDayCost, ceilingUsd: 50, unpricedRows: 2, costState: "uncertain" });
});

test("W1-T14632 criterion 6: invariant:the-tick-read-stays-incremental", (t) => {
  // The gate's consultations (costGovernorGateFor over the process reader) are proven in test/cost-governor.test.ts under
  // this same title; here, the reader they share, on a reader of its own so no other test's read moves its counters.
  const fixture = dayFixture({ unpriced: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const reader = createLedgerDayRowsReader("day-rows-criterion-6");
  const dayCost = () => deriveDayCostUsd(reader(fixture.stateDir, NOW_MS).rows, NOW_MS);
  const liveSize = statSync(fixture.livePath).size;

  assert.equal(dayCost(), 95);
  const first = reader.lastRead()!;
  assert.deepEqual(first.rotationsLoaded, [MORNING_ROTATION, DAWN_ROTATION]);
  assert.equal(first.liveBytesRead, liveSize);

  // An unchanged ledger: no rotation opened, no live byte read.
  assert.equal(dayCost(), 95);
  const again = reader.lastRead()!;
  assert.equal(again.unchanged, true);
  assert.deepEqual(again.rotationsLoaded, []);
  assert.equal(again.liveBytesRead, 0);
  assert.equal(again.anchorBytesRead, 0);

  // Live growth: only the appended bytes (beyond a bounded anchor proving the earlier bytes unchanged).
  const appended = ndjson([{ ts: today("11:10"), run_id: "R5", task_id: "W1-T5", step: "verdict", cost_usd: 7 }]);
  appendFileSync(fixture.livePath, appended);
  assert.equal(dayCost(), 95 + 7);
  const growth = reader.lastRead()!;
  assert.deepEqual(growth.rotationsLoaded, []);
  assert.equal(growth.liveBytesRead, Buffer.byteLength(appended));
  assert.ok(growth.anchorBytesRead > 0 && growth.anchorBytesRead <= 64);

  // A rotation cut after the first read: read once, its rows counted once.
  const cutName = "ledger.2026-11-24T11-59-00-000Z.ndjson";
  renameSync(fixture.livePath, join(fixture.stateDir, cutName));
  writeFileSync(fixture.livePath, ndjson([{ ts: today("11:59"), run_id: "R6", task_id: "W1-T6", step: "verdict", cost_usd: 3 }]));
  const expected = deriveDayCostUsd(unionRows(fixture.stateDir), NOW_MS);
  assert.equal(expected, 95 + 7 + 3);
  assert.equal(dayCost(), expected, "the rotated live rows are counted once, from their rotation");
  assert.deepEqual(reader.lastRead()!.rotationsLoaded, [cutName]);
  assert.equal(dayCost(), expected);
  assert.deepEqual(reader.lastRead()!.rotationsLoaded, [], "each rotation is parsed at most once per process");
});

test("W1-T14632 criterion 3: the skill-eval spend fit reads today's cost and unpriced rows across rotations", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const union = unionRows(fixture.stateDir);
  const fit = readSkillEvalSpendFit(fixture.config, { billing: "subscription", model: "m" }, fixedClock(NOW_MS), loadDefaultPolicy());
  assert.equal(fit.dayCostUsd, deriveDayCostUsd(union, NOW_MS));
  assert.equal(fit.dayCostUsd, 95);
  assert.equal(fit.unpricedRows, deriveDayUnpricedRows(union, NOW_MS));
  assert.equal(fit.unpricedRows, 2);
});

test("W1-T14632 criterion 4: the board's glance spend today sums every rotation of today on the default reader and the live tail", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const unionDayCost = deriveDayCostUsd(unionRows(fixture.stateDir), NOW_MS);
  assert.equal(computeBoardSnapshot(boardDeps(fixture)).spend.spendTodayUsd, unionDayCost);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture)).spend.spendTodayUsd, unionDayCost);
  assert.equal(unionDayCost, 95);
});

test("W1-T18758 criterion 2: the board snapshot's mergedToday counts a merge that lives only in a rotation cut today", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  assert.equal(liveRows(fixture).filter(row => row.verdict === "merged").length, 1);
  const archived = readLedgerDayRows(fixture.stateDir, NOW_MS).rows.find(row => row.verdict === "merged" && row.run_id === "R1");
  assert.ok(archived);
  assert.equal(computeBoardSnapshot(boardDeps(fixture)).spend.mergedToday, 2);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture)).spend.mergedToday, 2);
});

test("W1-T18758 criterion 5: invariant:part-archive-spend-counted-once, a compacted part archive's spend is counted once", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const part = join(fixture.stateDir, DAWN_ROTATION.replace(".ndjson.gz", "-part-000001.ndjson.gz"));
  renameSync(join(fixture.stateDir, DAWN_ROTATION), part);
  const day = readLedgerDayRows(fixture.stateDir, NOW_MS);
  assert.deepEqual(day.read.unread, []);
  assert.equal(day.rows.filter(row => row.run_id === REPLAYED.run_id).length, 1);
  assert.ok(day.rows.some(row => row.run_id === "R2" && row.cost_usd === 30));
  assert.equal(computeBoardSnapshot(boardDeps(fixture)).spend.spendTodayUsd, 95);
});

test("W1-T14632 criterion 5: invariant:a-day-under-the-ceiling-dispatches-as-today", (t) => {
  // The gate's half (a day under the ceiling dispatches, no deferral row; no rotation, origin/main's governor figures)
  // is in test/cost-governor.test.ts. Here: no rotation, and every other reader's figure is origin/main's.
  const live = dayFixture({ rotations: false });
  t.after(() => rmSync(live.root, { recursive: true, force: true }));
  live.config = { root: live.root } as Config;
  appendFileSync(live.livePath, ndjson([{ ts: today("11:30"), run_id: "U1", task_id: "U", step: "risk_judge.decision", model: "judge" }]));
  const origin = liveRows(live);
  const originCost = deriveDayCostUsd(origin, NOW_MS);
  const originUnpriced = deriveDayUnpricedRows(origin, NOW_MS);
  assert.equal(originCost, 25);
  assert.equal(originUnpriced, 1);
  const fit = readSkillEvalSpendFit(live.config, { billing: "subscription", model: "m" }, fixedClock(NOW_MS), loadDefaultPolicy());
  assert.equal(fit.dayCostUsd, originCost);
  assert.equal(fit.unpricedRows, originUnpriced);
  const originBoard = computeGlanceSpend(liveRows(live), NOW_MS);
  assert.equal(computeBoardSnapshot(boardDeps(live)).spend.spendTodayUsd, originBoard.spendTodayUsd);
  assert.equal(createBoardSnapshotCache().get(boardDeps(live)).spend.spendTodayUsd, originBoard.spendTodayUsd);

  // checkCostGovernor's rule is unchanged: at or over the ceiling defers, and unpriced rows mark the result uncertain.
  assert.deepEqual(checkCostGovernor(95, { ...DEFAULT_SWEEP_POLICY, dailyCostCeilingUsd: 50 }, 2),
    { deferred: true, observedDayCostUsd: 95, ceilingUsd: 50, unpricedRows: 2, costState: "uncertain" });
  assert.deepEqual(checkCostGovernor(49.99, { ...DEFAULT_SWEEP_POLICY, dailyCostCeilingUsd: 50 }),
    { deferred: false, observedDayCostUsd: 49.99, ceilingUsd: 50 });
});

test("W1-T14632 criterion 7: invariant:other-cost-readers-unchanged", (t) => {
  const fixture = dayFixture();
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const lines = readLedgerLines(fixture.livePath);
  const snapshot = computeBoardSnapshot(boardDeps(fixture));
  // W1-T14650: the week figure on the default reader and the live tail is the union's (every rotation of the week:
  // yesterday, Monday, is in it); the live rows alone give 25.
  const unionWeekCost = deriveWeekCostUsd(unionRows(fixture.stateDir), NOW_MS);
  assert.equal(unionWeekCost, 1000 + 500 + 95);
  assert.equal(deriveWeekCostUsd([...lines], NOW_MS), 25);
  assert.equal(snapshot.spend.spendWeekUsd, unionWeekCost);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture)).spend.spendWeekUsd, unionWeekCost);

  // A caller injecting readLedger (the now view among them) keeps its own rows' figures, the week's among them.
  const injected = computeBoardSnapshot(boardDeps(fixture, { readLedger: () => [...lines] }));
  assert.deepEqual(injected.spend, computeGlanceSpend([...lines], NOW_MS));
  assert.equal(injected.spend.spendTodayUsd, 25);
  assert.equal(injected.spend.spendWeekUsd, 25);
  assert.equal(createBoardSnapshotCache().get(boardDeps(fixture, { readLedger: () => [...lines] })).spend.spendTodayUsd, 25);

  // The glance memo still sums once per generation and window, with or without the day rows.
  const dayRows = readLedgerDayRows(fixture.stateDir, NOW_MS).rows;
  // A generation-registered array, as the board's projector rows are; the memo keys on it.
  const generated = [...lines];
  noteLedgerGeneration(generated, 1);
  const before = glanceSpendScanCount();
  const first = computeGlanceSpend(generated, NOW_MS, dayRows);
  const second = computeGlanceSpend(generated, NOW_MS, dayRows);
  const plain = computeGlanceSpend(generated, NOW_MS);
  assert.equal(glanceSpendScanCount() - before, 1);
  assert.deepEqual(second, first);
  assert.equal(first.spendTodayUsd, 95);
  assert.equal(first.mergedToday, 2);
  assert.equal(plain.mergedToday, 1);
  assert.deepEqual({ ...first, spendTodayUsd: plain.spendTodayUsd, mergedToday: plain.mergedToday }, plain);
  assert.equal(plain.spendTodayUsd, deriveDayCostUsd([...lines], NOW_MS));
});

test("W1-T14632: the day reader's edges: torn, unterminated and rewritten live lines, unreadable files and a new day", (t) => {
  const fixture = dayFixture({ unpriced: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const reader = createLedgerDayRowsReader("day-rows-edges");
  const cost = (nowMs = NOW_MS) => deriveDayCostUsd(reader(fixture.stateDir, nowMs).rows, nowMs);
  assert.equal(cost(), 95);

  // A torn line is skipped; an unterminated last line counts now and is not counted twice once it ends.
  appendFileSync(fixture.livePath, "{not json\n");
  appendFileSync(fixture.livePath, JSON.stringify({ ts: today("11:20"), run_id: "R7", step: "verdict", cost_usd: 1 }));
  assert.equal(cost(), 96);
  appendFileSync(fixture.livePath, "\n");
  assert.equal(cost(), 96);

  // A rewrite in place (same inode, earlier bytes changed) is read again from the start.
  const rewritten = ndjson([{ ts: today("11:00"), run_id: "R8", task_id: "W1-T8", step: "verdict", cost_usd: 2 }]);
  writeFileSync(fixture.livePath, rewritten + " ".repeat(readFileSync(fixture.livePath).length));
  assert.equal(cost(), 70 + 5 + 2, "the rotations' R1 R2 R4 and the rewritten live file's R8");
  assert.equal(reader.lastRead()!.liveBytesRead, statSync(fixture.livePath).size);

  // An unstattable in-day rotation is named unread, the rest still counts, and the answer is never cached.
  const dangling = "ledger.2026-11-24T09-00-00-000Z.ndjson";
  symlinkSync(join(fixture.stateDir, "missing-target"), join(fixture.stateDir, dangling));
  assert.equal(cost(), 77);
  assert.deepEqual(reader.lastRead()!.unread, [dangling]);
  reader(fixture.stateDir, NOW_MS);
  assert.equal(reader.lastRead()!.unchanged, false);
  rmSync(join(fixture.stateDir, dangling));

  // A new UTC day drops yesterday's rotations unopened and keeps only the new day's rows.
  assert.equal(cost(Date.parse("2026-11-25T01:00:00.000Z")), 0);
  assert.deepEqual(reader.lastRead()!.rotations, []);
  assert.ok(reader.size().entries > 0, "the live file's rows are held");

  // No live file: no rows from it, and no live state.
  rmSync(fixture.livePath);
  assert.equal(cost(), 70 + 5);

  // An unreadable live file throws, as readLedgerLines does, rather than answering a partial day.
  mkdirSync(fixture.livePath);
  assert.throws(() => reader(fixture.stateDir, NOW_MS), /EISDIR/);
  rmSync(fixture.livePath, { recursive: true });
});

test("W1-T14632: an unstattable live file is read but never answered from the last read", (t) => {
  const fixture = dayFixture({ unpriced: false });
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }));
  const reader = createLedgerDayRowsReader("day-rows-unstattable-live", {
    ...realLedgerFs,
    statSync: (path) => {
      if (path === fixture.livePath) throw Object.assign(new Error("EACCES: stat refused"), { code: "EACCES" });
      return realLedgerFs.statSync(path);
    },
  });
  assert.equal(deriveDayCostUsd(reader(fixture.stateDir, NOW_MS).rows, NOW_MS), 95);
  assert.equal(deriveDayCostUsd(reader(fixture.stateDir, NOW_MS).rows, NOW_MS), 95);
  assert.equal(reader.lastRead()!.unchanged, false);
  assert.equal(processReaderIsMeasured(), true);
});

function processReaderIsMeasured(): boolean {
  const size = ledgerDayRowsMemoSize();
  return Number.isSafeInteger(size.entries) && size.entries > 0 && size.approx_bytes > 0;
}
