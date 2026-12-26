/**
 * W1-T19087: the scout garden and the machine-filing judge keep the rows they need of each archived ledger file, so a
 * later pass opens only the archives cut since. Every answer is compared with a read that keeps nothing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { installLedgerRotationReadSink, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { TASK_ACTIVITY_STEPS, taskActivity } from "#src/lib/mechanical-rulings.js";
import { isFailureShapedStep, scoutGardenSpec, SCOUT_WINDOW_MS } from "#src/lib/scout-gardener.js";
import { FAILURE_ROW, readScoutLedgerRows, readTaskActivityRows } from "#src/lib/scout-ledger-rows.js";
import { fixedClock } from "#src/lib/clock.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-11-15T00:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const SINCE = iso(NOW - SCOUT_WINDOW_MS);
const TASKS = ["W1-T1", "W1-T2", "W1-T3", "W1-T4"];
const FAILED = "garden.filing_failed", OVER = "serve.core_share", PLAIN = "sweep.disposed";

/** One archive's rows: failures, an alarm over and under its target, a step with no failure word, and the four activity steps. */
function archiveRows(from: number, n: number): Row[] {
  const at = (i: number): string => iso(from + i * 60_000);
  return [
    { ts: at(1), run_id: `r${n}`, step: FAILED, reason: "no \"quoted\" id", pr_number: n },
    { ts: at(2), run_id: `r${n}`, step: OVER, core_share: 0.4 + n / 10, target_share: 0.5 },
    { ts: at(3), run_id: `r${n}`, step: OVER, note: "no target on this row" },
    { ts: at(4), run_id: `r${n}`, step: PLAIN, pr_number: n, text: "names \"step\":\"x.failed\" in a text" },
    { ts: at(5), run_id: `r${n}`, step: "dispatch.claim", task_id: TASKS[n % 4], outcome: "created" },
    { ts: at(6), run_id: `r${n}`, step: "run.start", task_id: TASKS[n % 4] },
    ...(n % 2 === 0 ? [{ ts: at(7), run_id: `r${n}`, step: "verdict", task_id: TASKS[n % 4], verdict: n % 3 === 0 ? "handed_off" : "done" }] : []),
    ...(n === 3 ? [{ ts: at(8), run_id: `r${n}`, step: "pr.opened", task_id: TASKS[3], pr_url: "https://example.invalid/pull/3" }] : []),
    { ts: at(9), run_id: `r${n}`, step: "daemon.tick", task_id: TASKS[n % 4] },
  ];
}
const text = (rows: Row[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const archiveName = (ms: number): string => `ledger.${iso(ms).replace(/[:.]/g, "-")}.ndjson.gz`;

/** A state folder with an archive older than the scout's week, three inside it (one replays a row, one holds a torn line) and a live file. */
function bed(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-rows-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cut = (hoursAgo: number, body: string): string => {
    const path = join(dir, archiveName(NOW - hoursAgo * HOUR));
    writeFileSync(path, gzipSync(body));
    return path;
  };
  const old = cut(20 * 24, text(archiveRows(NOW - 20 * 24 * HOUR - HOUR, 1)));
  const second = archiveRows(NOW - 60 * HOUR, 2);
  cut(59, text(second));
  cut(30, text([second[0]!, ...archiveRows(NOW - 31 * HOUR, 3)]));
  cut(5, `${text(archiveRows(NOW - 6 * HOUR, 4))}{"ts":"torn\n`);
  writeFileSync(join(dir, "ledger.ndjson"), text(archiveRows(NOW - HOUR, 5)));
  return { dir, cut, old };
}

/** How many archives `run` unpacks, by the ledger reader's own count. */
function opened(run: () => void): number {
  let now = 0, count = 0;
  const restore = installLedgerRotationReadSink((reads) => { count += reads.sites.reduce((sum, site) => sum + site.inflates, 0); }, () => (now += HOUR));
  try { run(); } finally { restore(); }
  return count;
}

const QUERIES: Array<readonly string[] | undefined> = [undefined, [FAILED], [OVER], [PLAIN], [FAILED, OVER, PLAIN, "daemon.memory_unavailable"], []];
const inOrder = (rows: readonly Row[]): string[] => rows.map((row) => JSON.stringify(row)).sort();
const direct = (dir: string, steps?: readonly string[]) => readLedgerUnionRecordsSync(dir, steps === undefined
  ? { sinceTs: SINCE, pattern: FAILURE_ROW, refuseIncomplete: true } : { sinceTs: SINCE, step: steps, refuseIncomplete: true });
const directActivity = (dir: string) => readLedgerUnionRecordsSync(dir, { step: [...TASK_ACTIVITY_STEPS], refuseIncomplete: true });
const kept = (dir: string, steps?: readonly string[]) => readScoutLedgerRows(readLedgerUnionRecordsSync, dir, SINCE, steps);
const activity = (dir: string) => readTaskActivityRows(readLedgerUnionRecordsSync, dir, new Set(TASKS));

/** Every query and every task's "is it still running" answer, against a read that keeps nothing. */
function sameAnswers(dir: string, when: string): void {
  for (const steps of QUERIES) {
    const was = direct(dir, steps), is = kept(dir, steps);
    assert.deepEqual([is.ok, inOrder(is.rows)], [was.ok, inOrder(was.rows)], `${when}: ${String(steps)}`);
  }
  const was = directActivity(dir), is = activity(dir);
  assert.equal(is.ok, was.ok, when);
  for (const id of TASKS) assert.equal(taskActivity(is.rows, id), taskActivity(was.rows, id), `${when}: ${id}`);
}

test("W1-T19087: the scout and the judge get the same rows from kept archives as from the archives themselves", (t) => {
  const { dir } = bed(t);
  sameAnswers(dir, "first pass");
  sameAnswers(dir, "later pass");
  assert.deepEqual(kept(dir, [OVER]).rows.length, 8, "both the rows with a target and those without one");
  assert.deepEqual(TASKS.map((id) => taskActivity(activity(dir).rows, id) !== undefined), [false, true, false, true], "busy and idle tasks are both present");
});

test("W1-T19087: a later pass opens no archive it has read, and one that was cut since", (t) => {
  const { dir, cut } = bed(t);
  const pass = (): void => { kept(dir); kept(dir, [FAILED, PLAIN]); activity(dir); };
  assert.ok(opened(pass) > 0, "the first pass reads the archives");
  assert.equal(opened(pass), 0);
  assert.equal(opened(() => { kept(dir, [FAILED, PLAIN, "review.post_failed"]); }), 0, "a newly filed failure step reads none again");
  cut(2, text(archiveRows(NOW - 3 * HOUR, 6)));
  assert.equal(opened(pass), 3, "the new archive, once for each of the three kept sets");
  sameAnswers(dir, "after a new archive");
});

test("W1-T19087: the scout's own read keeps its rows", (t) => {
  const { dir } = bed(t);
  const scout = (): void => {
    scoutGardenSpec({ repoRoot: dir, stateDir: dir, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
      clock: fixedClock(NOW), plan: () => ({ open: [], all: [], shards: new Map() } as never), mergedTasks: () => new Map(), mergedLastDay: () => 5,
      pricedSteps: () => new Set(), fileExists: () => true, mintTaskId: () => "W1-T9",
    }).inventory();
  };
  assert.ok(opened(scout) > 0);
  assert.equal(opened(scout), 0);
});

test("W1-T19087: an archive that cannot be read, or is still being written, refuses the read until it is whole", (t) => {
  const { dir, cut } = bed(t);
  activity(dir);
  const body = gzipSync(text(archiveRows(NOW - 3 * HOUR, 7)));
  const path = cut(2, "");
  for (const [why, bytes] of [["still being written", body.subarray(0, body.length - 20)], ["not an archive", Buffer.from("damaged")]] as const) {
    writeFileSync(path, bytes);
    for (const read of [kept(dir), kept(dir, [FAILED]), kept(dir, [PLAIN]), activity(dir)]) assert.deepEqual([read.ok, read.rows, read.unread.length], [false, [], 1], why);
    sameAnswers(dir, why);
  }
  writeFileSync(path, body);
  assert.equal(activity(dir).ok, true);
  sameAnswers(dir, "once it is whole");
});

test("W1-T19087: a kept file that is damaged or out of date is made again from its archive", (t) => {
  const { dir, old } = bed(t);
  sameAnswers(dir, "first pass");
  const store = join(dir, "cache", "rotation-digests");
  const files = readdirSync(store, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json")).map((name) => join(store, name));
  assert.ok(files.length > 0);
  for (const damage of ["", "{", "{\"schema\":1}"]) {
    for (const file of files) writeFileSync(file, damage);
    sameAnswers(dir, `damaged: ${damage}`);
  }
  assert.ok(files.every((file) => readFileSync(file, "utf8").length > 20), "each one is whole again");
  // The archive itself is replaced: another size and time make its kept rows out of date.
  writeFileSync(old, gzipSync(text([{ ts: iso(NOW - 20 * 24 * HOUR), run_id: "r-new", step: "run.start", task_id: "W1-T1" }])));
  utimesSync(old, new Date(NOW), new Date(NOW));
  assert.equal(taskActivity(activity(dir).rows, "W1-T1"), "a run is in flight (r-new)");
  sameAnswers(dir, "a replaced archive");
});

test("W1-T19087: every step named like a failure is one the shared kept rows hold", () => {
  for (const step of [FAILED, "inbox.draft_error", "inbox.draft_escalation_error", "author_preflight.refused", "a.unavailable", "b.escalated", "c.unhealthy", "d.x_refused_twice"]) {
    assert.ok(isFailureShapedStep(step), step);
    assert.ok(FAILURE_ROW.test(JSON.stringify({ ts: SINCE, step })), step);
  }
});
