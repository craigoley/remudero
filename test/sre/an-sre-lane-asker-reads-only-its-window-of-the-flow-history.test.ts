/**
 * W1-T16869 — an SRE lane asker reads only its window of the flow history.
 *
 * Measured 2026-12-13 on the core host: the lane's flow-history slice held 251,396 rows, and each of the four askers
 * of a pass (Idle-capacity, Stranded-task, Foreign-pause, Operator-intervention) ran Date.parse over every one of
 * them, though no window is longer than 12 days. The rows are not strictly ordered by time: rows a few minutes out
 * of order inside a rotation, consecutive rotations whose times overlap, and rows dated 2027-10-14 in an old one.
 *
 * Every slice here is read by the daemon's own reader (createEscalationTriageHistoryReader with SRE_LANE_FLOW_SLICE)
 * from a state dir of gzip and plain rotations and a live file, whose rows copy the host rows' shapes. Each asker's
 * window is the one its detector passes, recorded from a real runSreLanePass.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { FleetFlowAsker, FleetFlowInput } from "#src/lib/fleet-flow-detectors.js";
import type { LedgerUnionRecordRead } from "#src/lib/ledger-union.js";
import { runSreLanePass, sliceFlowRows, SRE_LANE_DETECTORS, SRE_LANE_FLOW_SLICE, type SreLaneInput } from "#src/lib/sre-lane.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
type ReadRows = NonNullable<FleetFlowInput["readRows"]>;

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const NOW = Date.parse("2026-12-13T22:20:00.000Z");
const iso = (ms: number): string => fixedClock(ms).iso();

// ── rows as the host writes them (core ledger, 2026-12-05..12) ──────────────────────────────────────

const idleSummary = (ms: number): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 2859380, run_id: "DAEMON-1797096147661", task_id: "DAEMON", step: "lane.idle_summary",
  lane: "daemon", window_start_ms: ms - 44 * MIN, window_end_ms: ms, idle_minutes: 44.68,
  minutes_by_cause: { governor: 16.69, restart: 4.21, freshness_drain: 3.55, selection_empty: 20.23, unknown: 0 },
  largest_cause: "selection_empty", capacity: 8,
  slot_minutes_by_cause: { governor: 116.81, restart: 33.71, freshness_drain: 24.82, selection_empty: 141.64, unknown: 0 },
  holds: { freshness_drain: { reason: "lane target" }, governor: { reason: "lane target" } }, partial: true, actor: "daemon",
});
const SELECTION_REFUSED = "selection refused: open-pr=8, verify-not-auto=632, blocked=69, retired=243, unmet-deps=121";
const idleChanged = (ms: number): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 2987725, run_id: "DAEMON-1797098849624", task_id: "DAEMON", step: "lane.idle_changed",
  lane: "daemon", at_ms: ms, checkpoint: true, cause: "selection_empty", idle_slots: 8, capacity: 8, dispatchable: 441,
  hold: { reason: SELECTION_REFUSED },
  open_window: { window_start_ms: ms - 26 * MIN, idle_ms_by_cause: { selection_empty: 1603693 }, slot_ms_by_cause: { selection_empty: 12829544 },
    holds: { selection_empty: { reason: SELECTION_REFUSED } }, capacity: 8 },
  actor: "daemon",
});
const runStart = (ms: number, task: string): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 3714857, run_id: `${task}-${ms}`, task_id: task, step: "run.start", lane: "run-task",
  repo: "remudero", type: "implement", risk: "high", task_class: "src", mount_class: "routine",
  task_shape: { version: "task-shape-v1", declaredFiles: { state: "observed", value: { count: 3, bucket: "2-3" } },
    attemptNumber: { state: "observed", value: { count: 1, bucket: "1", basis: "live-ledger" } } },
  worker_role: "implementer", budget_usd: 100, soft_threshold_usd: 25,
  mount: { model: "sonnet", effort: "high", max_turns: 400, context_budget: 200000 }, actor: "run_child",
});
const cli = (ms: number, step: "cli.invoked" | "cli.completed"): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 168776, run_id: `CLI-${ms}`, task_id: "CLI", step, verb: "garden",
  ...(step === "cli.invoked" ? { argv_shape: ["<arg>", "<arg>"] } : { recognised: true, dispatched: true, exit_code: 0 }),
  gardener_origin: { state: "linked", version: 1, name: "plan", passId: "6a2b4f3d-fc63-4d77-a6cb-c42aa072b535" }, actor: "daemon",
});
/** As `rmd pause --instance` appends it (src/run-task.ts), and the matching resume. */
const pause = (ms: number, step: "fleet.pause" | "fleet.resume"): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 4120, run_id: `FLEET-${ms}`, task_id: "FLEET", step, scope: "instance", instance: "core",
  root: "/home/remudero/core", resolved_by: "env",
  ...(step === "fleet.pause" ? { reason: "maintenance: supervised serve restoration window (core only)", session_id: `op-${ms}`,
    expires_at: iso(ms + 4 * 60 * MIN), requested_by_pid: 4120 } : {}),
  actor: "operator_human",
});
/** A step no asker names. Its line names `run.start`, so it reaches the slice's reducer, which drops it. */
const terminal = (ms: number): Row => ({
  ts: iso(ms), host: "01e123df887d", actor_pid: 158, run_id: "DAEMON-1796946807778-6", task_id: "SWEEP", step: "pr.terminal", lane: "daemon",
  pr_url: "https://github.com/craigoley/remudero/pull/22003", pr_number: 22003, state: "merged", merged_at: iso(ms),
  source: "automerge.direct_merge", note: "merged after run.start", actor: "daemon",
});

function hostRow(ms: number, i: number): Row {
  switch (i % 9) {
    case 0: return idleSummary(ms);
    case 1: case 2: return idleChanged(ms);
    case 3: return runStart(ms, `W1-T${13000 + i}`);
    case 4: return cli(ms, "cli.invoked");
    case 5: return cli(ms, "cli.completed");
    case 6: return pause(ms, "fleet.pause");
    case 7: return pause(ms, "fleet.resume");
    default: return terminal(ms);
  }
}

const HISTORY_DAYS = 20;
const ROWS_A_ROTATION = 72;
const FIRST = NOW - HISTORY_DAYS * DAY;

/**
 * A day's rotation, stamped with the start of the next day. Its rows run 25 minutes into the next day's (the host had
 * 52 consecutive rotations whose ranges overlapped), and every 11th row is dated five and a half minutes before the
 * row it follows (the host's inversions reached 330 s).
 */
function rotationRows(day: number): Row[] {
  const start = FIRST + day * DAY;
  const step = (DAY + 25 * MIN) / ROWS_A_ROTATION;
  return Array.from({ length: ROWS_A_ROTATION }, (_, j) => {
    const ms = Math.round(start + j * step - (j % 11 === 10 ? 2 * step + 330_000 : 0));
    return hostRow(ms, day * ROWS_A_ROTATION + j);
  });
}

interface Fixture {
  stateDir: string;
  /** The live file's path, for appending. */
  live: string;
}

/** HISTORY_DAYS rotations (gzip but for the newest two) and a live file of the last hours, with the odd rows the host
 *  holds: a row dated 2027-10-14 in an old rotation, a row whose ts does not parse, and a row with no ts. Each odd row
 *  sits in a rotation inside the slice's window, as only those are read. */
function fixture(kind: string): Fixture {
  const stateDir = join(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w16869-${kind}-`)), "state");
  mkdirSync(stateDir, { recursive: true });
  const rotations = Array.from({ length: HISTORY_DAYS }, (_, day) => {
    const rows = rotationRows(day);
    if (day === 10) rows.splice(30, 0, { ...idleChanged(FIRST + 10 * DAY), ts: "unknown" });
    if (day === 11) rows.splice(40, 0, { ...pause(Date.parse("2027-10-14T03:12:00.000Z"), "fleet.pause") });
    if (day === 12) {
      const { ts: _ts, ...noTs } = runStart(FIRST + 12 * DAY, "W1-T9999");
      rows.splice(10, 0, noTs);
    }
    return { at: iso(FIRST + (day + 1) * DAY), rows, gz: day < HISTORY_DAYS - 2 };
  });
  const liveRows = Array.from({ length: 30 }, (_, j) => hostRow(NOW - 6 * 60 * MIN + j * 11 * MIN, j));
  const written = writeLedger(liveRows, { dir: stateDir, rotations });
  return { stateDir, live: written.path };
}

const daemonReader = () => createEscalationTriageHistoryReader({ slice: SRE_LANE_FLOW_SLICE });

/** The asks of one real pass at NOW: each asker's reader name, steps and window, as its detector passes them. */
async function realAsks(): Promise<Array<{ sinceMs: number; asker: FleetFlowAsker }>> {
  const asks: Array<{ sinceMs: number; asker: FleetFlowAsker }> = [];
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w16869-asks-`));
  mkdirSync(join(home, "checkout"));
  const input: SreLaneInput = {
    stateDir: home, root: join(home, "checkout"), clock: fixedClock(NOW), mergedLastDay: () => 0, log: () => {},
    readEvents: () => [], hasOpenTask: () => false, framesFor: () => [], mergedPrsSince: () => [],
    readFlowRows: (sinceMs, nowMs, asker) => {
      assert.equal(nowMs, NOW);
      asks.push({ sinceMs, asker });
      return [];
    },
  };
  await runSreLanePass(input);
  assert.deepEqual(asks.map((a) => a.asker.reader), ["Idle-capacity", "Stranded-task", "Foreign-pause", "Operator-intervention"]);
  return asks;
}

/** origin/main's filter, the rows each asker was answered with before this task. */
function oracle(slice: LedgerUnionRecordRead, sinceMs: number, asker: FleetFlowAsker): Row[] {
  return slice.rows.filter((row) => typeof row.ts === "string" && !(Date.parse(row.ts) < sinceMs) &&
    typeof row.step === "string" && asker.inputs.includes(row.step));
}

function seam(slice: LedgerUnionRecordRead, stateDir: string, reads = { count: 0 }): ReadRows {
  const readRows = sliceFlowRows({ stateDir, flowHistory: async () => { reads.count += 1; return slice; } }, SRE_LANE_DETECTORS);
  assert.ok(readRows, "the daemon's detectors are all read through the slice");
  return readRows;
}

/** Counts Date.parse calls made while `body` runs, and only then. */
async function countParses<T>(body: () => Promise<T>): Promise<{ value: T; parses: number }> {
  const original = Date.parse;
  let parses = 0;
  Date.parse = (text: string) => {
    parses += 1;
    return original(text);
  };
  try {
    return { value: await body(), parses };
  } finally {
    Date.parse = original;
  }
}

test("W1-T16869 criterion 1: four askers of a pass parse each row's ts at most once, and a later pass parses only the rows appended since", async () => {
  const asks = await realAsks();
  const fx = fixture("parse-once");
  const reader = daemonReader();
  const first = await reader(fx.stateDir);
  assert.equal(first.ok, true, first.unread.join(", "));
  const n = first.rows.length;
  assert.ok(n >= HISTORY_DAYS * ROWS_A_ROTATION / 2, `the slice holds the history's flow rows (${n})`);

  const pass1 = await countParses(async () => {
    const readRows = seam(first, fx.stateDir);
    return Promise.all(asks.map(({ sinceMs, asker }) => readRows(sinceMs, NOW, asker)));
  });
  for (const [i, rows] of pass1.value.entries()) assert.ok(rows.length > 0, `${asks[i].asker.reader} is answered with rows`);
  assert.ok(pass1.parses > 0, "the count sees the seam's parses");
  assert.ok(pass1.parses <= n, `first pass: ${pass1.parses} Date.parse calls over ${n} rows and ${asks.length} askers`);

  const appended = Array.from({ length: 12 }, (_, j) => hostRow(NOW + (j + 1) * MIN, j));
  appendFileSync(fx.live, appended.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const second = await reader(fx.stateDir);
  assert.equal(second.ok, true, second.unread.join(", "));
  const k = second.rows.length - n;
  assert.ok(k > 0 && first.rows.every((row, i) => second.rows[i] === row), "the second read is the first's rows, then the appended ones");

  const pass2 = await countParses(async () => {
    const readRows = seam(second, fx.stateDir);
    return Promise.all(asks.map(({ sinceMs, asker }) => readRows(sinceMs, NOW, asker)));
  });
  const fresh = new Set(second.rows.slice(n));
  assert.ok(pass2.value.some((rows) => rows.some((row) => fresh.has(row))), "an appended row reaches its asker");
  assert.ok(pass2.parses <= k, `second pass: ${pass2.parses} Date.parse calls for ${k} appended rows (of ${n + k})`);
});

test("W1-T16869 criterion 2: each asker gets the same row objects in the same order as origin/main's filter over a host-shaped slice", async () => {
  const asks = await realAsks();
  const fx = fixture("same-rows");
  const slice = await daemonReader()(fx.stateDir);
  assert.equal(slice.ok, true, slice.unread.join(", "));

  // The host's oddities reached the slice, so the windows below are judged over them.
  const times = slice.rows.map((row) => (typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN));
  assert.ok(slice.rows.some((row) => row.ts === "unknown"), "a row whose ts does not parse is in the slice");
  assert.ok(slice.rows.some((row) => !("ts" in row)), "a row with no ts is in the slice");
  assert.ok(times.some((ms) => ms > NOW + 300 * DAY), "a row months in the future is in the slice");
  assert.ok(times.some((ms, i) => i > 0 && ms < times[i - 1] - 5 * MIN), "rows are out of order by minutes");
  assert.equal(slice.rows.filter((row) => row.step === "pr.terminal").length, 0, "the reducer keeps only the slice's steps");

  const index = new Map(slice.rows.map((row, i) => [row, i]));
  const at = (rows: readonly Row[]) => rows.map((row) => index.get(row) ?? -1);
  const readRows = seam(slice, fx.stateDir);

  // Each asker at the window its detector passes: the unparseable row is kept, the row with no ts never is.
  for (const { sinceMs, asker } of asks) {
    const got = await readRows(sinceMs, NOW, asker);
    const want = oracle(slice, sinceMs, asker);
    assert.ok(want.length > 0, `${asker.reader} has rows in its window`);
    assert.deepEqual(at(got), at(want), `${asker.reader} at its own window`);
    assert.ok(got.every((row, i) => row === want[i]), `${asker.reader}: the same objects`);
  }
  const unparsed = slice.rows.find((row) => row.ts === "unknown");
  const idleAsk = asks.find((a) => a.asker.inputs.includes(String(unparsed?.step)));
  assert.ok(idleAsk && (await readRows(idleAsk.sinceMs, NOW, idleAsk.asker)).includes(unparsed as Row), "the unparseable row is in every window");

  // And at every window start the history can draw a line at, inside the slice's window: each row's own time, and the
  // instant after it.
  const starts = [...new Set(times.filter((ms) => Number.isFinite(ms) && NOW - ms <= SRE_LANE_FLOW_SLICE.rotationWindowMs)
    .flatMap((ms) => [ms, ms + 1]))];
  for (const { asker } of asks) {
    for (const sinceMs of starts) {
      const got = await readRows(sinceMs, NOW, asker);
      const want = oracle(slice, sinceMs, asker);
      if (got.length !== want.length || got.some((row, i) => row !== want[i])) {
        assert.deepEqual(at(got), at(want), `${asker.reader} from ${iso(sinceMs)}`);
      }
    }
  }
});

test("W1-T16869 criterion 3: a slice that is not whole still stops every asker with its own text, and the history is read once a pass", async () => {
  const asks = await realAsks();
  const fx = fixture("unread");
  // A rotation that is not gzip, as a torn copy leaves it: the reader cannot load it.
  const torn = join(fx.stateDir, "ledger.2026-12-08T00-00-00-000Z.ndjson.gz");
  writeFileSync(torn, Buffer.from('{"ts":"2026-12-07T23:59:00.000Z","step":"run.start"'));
  const slice = await daemonReader()(fx.stateDir);
  assert.equal(slice.ok, false);
  assert.ok(slice.unread.length > 0 && slice.unread.some((path) => path.endsWith(".gz")), `unread: ${slice.unread.join(", ")}`);

  const reads = { count: 0 };
  for (const pass of [1, 2]) {
    const readRows = seam(slice, fx.stateDir, reads);
    for (const { sinceMs, asker } of asks) {
      await assert.rejects(Promise.resolve().then(() => readRows(sinceMs, NOW, asker)),
        (error: Error) => error.message === `${asker.reader} ledger unreadable: ${slice.unread.join(", ")}`);
    }
    assert.equal(reads.count, pass, `pass ${pass} read the history once`);
  }
});
