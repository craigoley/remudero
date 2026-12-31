import assert from "node:assert/strict";
import { mkdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement, namesPlanTask } from "#src/lib/reader-agreement.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** W1-T20441: the reader-agreement check counts the queued tasks from a week of log archives. It unpacked all of them
 *  for every count. An archive is SPOILED by overwriting it in place with bytes that are not gzip, at the same size and
 *  mtime: a read that opens it reports it unread, so the same answer afterwards proves that it stayed closed. */

type Row = Record<string, unknown>;
const at = (hour: number, minute = 0): string => `2026-10-10T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
const encode = (rows: Row[]): string => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
/** The rows of a build that failed for data it cannot fetch: they turn a queued task's status to blocked. */
const blocked = (id: string, hour: number): Row[] => [
  { ts: at(hour, 1), task_id: id, run_id: `run-${id}`, step: "run.start" },
  { ts: at(hour, 2), task_id: id, run_id: `run-${id}`, step: "verdict", verdict: "blocked_external_data" },
  { ts: at(hour, 3), task_id: id, run_id: `run-${id}`, step: "dispatch.blocked_independent", verdict: "blocked_external_data" },
];
const noise = (hour: number): Row[] => Array.from({ length: 30 }, (_, i) => ({ ts: at(hour, i), task_id: "DAEMON", run_id: "d", step: "daemon.alive", n: i }));

function archive(dir: string, hour: number, rows: Row[]): string {
  const path = join(dir, `ledger.2026-10-10T${String(hour).padStart(2, "0")}-55-00-000Z.ndjson.gz`);
  writeFileSync(path, gzipSync(encode(rows)));
  utimesSync(path, hour * 3_600, hour * 3_600);
  return path;
}

function spoil(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x78));
  utimesSync(path, mtimeMs / 1_000, mtimeMs / 1_000);
}

let instances = 0;
function counter(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "queued-count");
  const state = join(dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "ledger.ndjson"), encode([{ ts: at(20), task_id: "DAEMON", run_id: "d", step: "daemon.alive" }]));
  writeFileSync(join(state, "status.json"), JSON.stringify({ tasks: {} }));
  const github = { ...buildBatchedGithub("o", `queued-count-${process.pid}-${instances++}`, {
    fetchAll: () => [] as never, fetchAllIssues: () => [], commitTrailerIndex: () => new Map(), ttlMs: 3_600_000,
  }), changedFiles: () => undefined };
  const rows: Row[] = [];
  /** The queued count over `ids`, or the reason the check gave none. */
  const count = async (ids: string[]): Promise<unknown> => {
    const findings = await checkReaderAgreement({
      ledgerPath: join(state, "ledger.ndjson"), runId: "SWEEP-queued", owner: "o", repo: "r", openPrCount: 0,
      appendLine: (_path, row) => { rows.push(row); }, queueGithub: () => github,
      plan: loadPlanFromYaml(ids.map(id =>
        `- id: ${id}\n  title: fixture ${id}\n  repo: r\n  type: implement\n  depends_on: []\n  status: queued\n`).join(""), "fixture"),
      boardReader: () => ({ dispatchStreaks: {}, healthyDeploys: {}, queuedTaskCount: -1 }),
    });
    return findings.find(finding => finding.figure === "queued_task_count")?.independent_value;
  };
  return { state, count, rows };
}

test("W1-T20441: a second count opens no archive again, and still reads one cut since", async (t) => {
  const { state, count, rows } = counter(t);
  const old = archive(state, 8, [...blocked("W1-T1", 8), ...noise(8)]);
  assert.equal(await count(["W1-T1", "W1-T2", "W1-T3"]), 2);
  spoil(old);
  assert.equal(await count(["W1-T1", "W1-T2", "W1-T3"]), 2, "the spoiled archive is not opened");
  archive(state, 9, blocked("W1-T2", 9));
  assert.equal(await count(["W1-T1", "W1-T2", "W1-T3"]), 1, "the new archive blocks a second task");
  const last = rows.filter(row => row.step === "reader.agreement").at(-1)!;
  assert.equal((last.queue_lines_held as { archives: number }).archives, 2);
});

test("W1-T20441: a task new to the plan is counted from an old archive that names only it, and no other archive is opened", async (t) => {
  const { state, count } = counter(t);
  const other = archive(state, 7, [...blocked("W1-T1", 7), ...noise(7)]);
  archive(state, 8, blocked("W1-T9", 8));
  assert.equal(await count(["W1-T1", "W1-T2"]), 1);
  spoil(other);
  assert.equal(await count(["W1-T1", "W1-T2", "W1-T9"]), 1, "the new task is blocked by its rows in the old archive");
  // Control: a task that an opened archive cannot rule out makes the check open it, and the spoiled one refuses the read.
  await assert.rejects(count(["W1-T1", "W1-T2", "X9-T1"]), /corpus is incomplete/);
});

test("W1-T20441: past its memory limit the oldest archives are read again, and every read gives the lines of a whole one", async (t) => {
  const { HeldTaskLines } = await import("#src/lib/held-task-lines.js");
  const { dir } = ownedFixtureDir(t, "held-task-lines");
  const id = (n: number): string => (n % 7 === 0 ? `CONSOLE-T${n}` : n % 11 === 0 ? `odd${n}` : `W1-T${n}`);
  for (let hour = 1; hour <= 6; hour++) {
    archive(dir, hour, Array.from({ length: 60 }, (_, i) => ({ ts: at(hour, i % 60), n: i, step: i % 13 === 0 ? "verdict" : "worker.turn",
      task_id: id((i * hour) % 29), ...(i % 5 === 0 ? { task: id((i + hour) % 29) } : {}) })));
  }
  writeFileSync(join(dir, "ledger.ndjson"), encode([{ ts: at(20), task_id: id(3), step: "verdict" }]));
  const always = (line: string): boolean => line.includes('"verdict"');
  for (const [limit, archives] of [[undefined, 6], [1_500, 2], [0, 0]] as const) {
    const held = limit === undefined ? new HeldTaskLines(always) : new HeldTaskLines(always, limit);
    for (const wanted of [[1, 2, 3], [2, 3, 4, 14], [2, 3, 4, 14, 22], [22, 5], [], [5, 6, 7, 8, 9, 10, 11, 12]]) {
      const ids = wanted.map(id), scan = { scanned: 0 }, whole = { scanned: 0 };
      const pass = held.pass(new Set(ids), scan);
      const window = { liveFirst: true, order: "newest-first" as const, refuseIncomplete: true };
      const read = await readLedgerUnionRawLinesAsync(dir, { ...window, keep: pass.keep, heldLines: pass.heldLines });
      await pass.finish(read.unread);
      const names = namesPlanTask({ tasks: ids.map(task => ({ id: task })) as never });
      const expected = await readLedgerUnionRawLinesAsync(dir, { ...window, keep: line => { whole.scanned++; return always(line) || names(line); } });
      assert.deepEqual(read.rawLines, expected.rawLines, `limit ${limit}, tasks ${ids.join(" ")}`);
      assert.deepEqual(scan, whole);
      if (archives !== 2) assert.equal(held.held.archives, archives);
      else assert.ok(held.held.archives > 0 && held.held.archives < 6 && held.held.bytes <= 1_500, JSON.stringify(held.held));
    }
  }
});
