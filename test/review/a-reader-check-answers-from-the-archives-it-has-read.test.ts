import assert from "node:assert/strict";
import { mkdirSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { checkReaderAgreement, rowIsAbout, type ReaderAgreementOptions } from "#src/lib/reader-agreement.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * A READER CHECK ANSWERS FROM THE ARCHIVES IT HAS READ. Its queued count unpacked and searched a week of archives again at
 * every check, and every figure did so after each restart of the daemon.
 *
 * An archive is SPOILED by overwriting it in place with bytes that are not gzip, at the same size and mtime. A check that
 * opens a spoiled archive cannot read it, so an answer afterwards proves that it was not opened. A restarted process is
 * modelled by moving the state directory: what a process holds in memory is filed under the log's path.
 */

type Row = Record<string, unknown>;
const WAITING = "W1-T8000";
const HELD = "W1-T8001";
const LATER = "W1-T8002";
const CREDITED = "W1-T8003";
const at = (hour: number, minute = 0): string => `2026-10-10T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
/** The rows of a build that failed for data it cannot fetch: they turn a queued task's status to blocked. */
const blocked = (hour: number, field: "task_id" | "task", id: string): Row[] => [
  { ts: at(hour), [field]: id, run_id: `r-${id}`, step: "run.start" },
  { ts: at(hour, 10), [field]: id, run_id: `r-${id}`, step: "verdict", verdict: "blocked_external_data" },
  { ts: at(hour, 15), [field]: id, run_id: `r-${id}`, step: "dispatch.blocked_independent", verdict: "blocked_external_data" },
];
const deploy = (hour: number, instance: string): Row => ({ ts: at(hour), task_id: "DEPLOY", run_id: `d-${hour}`, step: "deploy.ok", instance });
const noise = (hour: number): Row[] => Array.from({ length: 30 }, (_, i) => ({ ts: at(hour, i), task_id: "DAEMON", run_id: `n-${hour}-${i}`, step: "daemon.alive" }));
const encode = (rows: Row[]): string => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

function archive(dir: string, hour: number, rows: Row[] | string): string {
  const path = join(dir, `ledger.2026-10-10T${String(hour).padStart(2, "0")}-00-00-000Z.ndjson.gz`);
  writeFileSync(path, gzipSync(typeof rows === "string" ? rows : encode(rows)));
  // A whole-second stamp, which `spoil` can set again exactly.
  utimesSync(path, 864_000 + hour * 3_600, 864_000 + hour * 3_600);
  return path;
}

function spoil(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, 0x78));
  utimesSync(path, mtimeMs / 1_000, mtimeMs / 1_000);
}

const spoilAll = (dir: string): void => {
  for (const name of readdirSync(dir)) if (name.endsWith(".gz")) spoil(join(dir, name));
};

function setUp(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "reader-check-archives");
  const state = join(dir, "state");
  mkdirSync(state);
  mkdirSync(join(dir, "plan"));
  archive(state, 4, [...blocked(1, "task_id", WAITING), ...blocked(2, "task_id", LATER), ...noise(3)]);
  archive(state, 8, [...blocked(5, "task", HELD), ...blocked(6, "task_id", CREDITED), deploy(6, "W1"), ...noise(7)]);
  writeFileSync(join(state, "ledger.ndjson"), encode([deploy(9, "W2")]));
  writeFileSync(join(state, "status.json"), JSON.stringify({ tasks: {} }));
  return { dir, state };
}

/** One check whose board answers nothing real, so each independent figure comes back in a finding. */
async function check(state: string, ids: string[], extra: Partial<ReaderAgreementOptions> = {}) {
  let counts: unknown[] = [];
  const found = await checkReaderAgreement({
    ledgerPath: join(state, "ledger.ndjson"), runId: "SWEEP-archives", owner: "o", repo: "r", openPrCount: 0,
    plan: loadPlanFromYaml(ids.map(id =>
      `- id: ${id}\n  title: fixture ${id}\n  repo: r\n  type: implement\n  depends_on: []\n  status: queued\n`).join(""), "fixture"),
    queueGithub: () => ({ ...buildBatchedGithub("o", "reader-check-archives", {
      fetchAll: () => [], fetchAllIssues: () => [], commitTrailerIndex: () => new Map(), ttlMs: 3_600_000,
    }), changedFiles: () => undefined }),
    boardReader: () => ({ dispatchStreaks: {}, queuedTaskCount: -1, healthyDeploys: { W1: "none", W2: "none" } }),
    appendLine: (_path, row) => { if (row.step === "reader.agreement") counts = [row.lines_scanned, row.rows_kept]; },
    ...extra,
  });
  const value = (figure: string, subject: string): unknown => found.find(f => f.figure === figure && f.subject === subject)?.independent_value;
  return { queued: value("queued_task_count", "repository"), deploys: [value("last_healthy_deploy", "W1"), value("last_healthy_deploy", "W2")], counts };
}

/** The same figures from a reader that opens every archive and keeps nothing. */
const fresh = (state: string, ids: string[]) => check(state, ids, { independentCorpus: readLedgerUnionRawLinesAsync });

test("a later check counts the queued tasks without opening an archive again", async t => {
  const { state } = setUp(t);
  const ids = [WAITING, HELD];
  // The window's newest row, whose time is the projection's "now", is in an archive and is about no task.
  archive(state, 12, noise(11));
  const expected = await fresh(state, ids);
  assert.equal(expected.queued, 0, "both tasks are held by their own rows, one in each archive");
  assert.deepEqual(await check(state, ids), expected, "the first check");
  spoilAll(state);
  assert.deepEqual(await check(state, ids), expected, "the second check, with every archive unreadable");
  await assert.rejects(fresh(state, ids), /independent ledger corpus is incomplete/, "control: opening one would refuse the read");
});

test("a restarted process answers every figure from the archives an earlier one read", async t => {
  const { dir, state } = setUp(t);
  const ids = [WAITING, HELD];
  const expected = await check(state, ids);
  assert.deepEqual(expected.deploys, [at(6), at(9)]);
  const moved = join(dir, "restarted");
  renameSync(state, moved);
  spoilAll(moved);
  assert.deepEqual(await check(moved, ids), expected);
});

test("a task filed after an archive was read is counted from its own rows there", async t => {
  const { state } = setUp(t);
  await check(state, [WAITING, HELD]);
  const ids = [WAITING, HELD, LATER];
  const expected = await fresh(state, ids);
  assert.equal(expected.queued, 0, "the later task is held by rows in the oldest archive");
  assert.deepEqual(await check(state, ids), expected);
  spoilAll(state);
  assert.deepEqual(await check(state, ids), expected, "and its rows are kept from then on");
});

test("a task whose saved credit is refused is read once and then kept", async t => {
  const { dir, state } = setUp(t);
  const ids = [WAITING, CREDITED];
  writeFileSync(join(state, "merge-credit.json"), JSON.stringify({
    [CREDITED]: { trailer: { source: "trailer", prUrl: "https://github.com/o/r/pull/1", prNumber: 1, prState: "MERGED" } },
  }));
  writeFileSync(join(dir, "plan", "credit-overrides.yaml"), `- task: ${CREDITED}\n  pr: 1\n  action: remove-credit\n` +
    "  reason: the pull request did other work\n  author_class: operator\n");
  assert.equal((await check(state, ids)).queued, 0, "both are held by their own rows");
  // The restarted process knows of no refused credit, so its first read asks for less than what was kept.
  const moved = join(dir, "restarted");
  mkdirSync(moved);
  renameSync(state, join(moved, "state"));
  renameSync(join(dir, "plan"), join(moved, "plan"));
  spoilAll(join(moved, "state"));
  assert.equal((await check(join(moved, "state"), ids)).queued, 0);
});

test("a new, a changed and a malformed archive are each read", async t => {
  const { state } = setUp(t);
  const ids = [WAITING, HELD, LATER];
  await check(state, ids);
  const added = archive(state, 12, [...blocked(11, "task_id", CREDITED), deploy(11, "W1"), ...noise(11)]);
  assert.deepEqual((await check(state, [...ids, CREDITED])).deploys, [at(11), at(9)]);
  archive(state, 8, [deploy(7, "W1"), ...noise(7), ...noise(8)]);
  const changed = await check(state, ids);
  assert.equal(changed.queued, 1, "the changed archive no longer holds the rows that held one task");
  assert.deepEqual(changed, await fresh(state, ids));
  writeFileSync(added, gzipSync(`${encode(noise(11))}{"ts":"torn\n`));
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(check(state, ids), `malformed, check ${attempt}`);
});

test("a row is about its own task, wherever the field stands, and a mention is not one", () => {
  assert.deepEqual(rowIsAbout(JSON.stringify({ ts: at(1), task_id: "A", n: 1.5e-7, ok: true, none: null, task: "B" })), ["A", "B"]);
  assert.deepEqual(rowIsAbout(JSON.stringify({ ts: at(1), list: [{ task: "C" }], task_id: "A" })), ["A"]);
  assert.deepEqual(rowIsAbout(JSON.stringify({ ts: at(1), task_id: "A", text: 'says "task": "C"' })), ["A"]);
  assert.deepEqual(rowIsAbout(JSON.stringify({ ts: at(1), task_id: "A\"B", task: 7 })), ["A\"B"]);
  assert.deepEqual(rowIsAbout('{"ts":"x","list":[{"task":'), []);
  const original = JSON.parse;
  JSON.parse = () => { throw new Error("parsed"); };
  try {
    assert.deepEqual(rowIsAbout('{"ts":"x","task_id":"A","step":"s","list":[1,2]}'), ["A"], "a plain row is not parsed");
  } finally {
    JSON.parse = original;
  }
});
