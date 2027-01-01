import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { readLedgerUnionRawLinesSync } from "#src/lib/ledger-union.js";
import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import * as agreement from "#src/lib/reader-agreement.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/**
 * W1-T20441 — THE QUEUED COUNT HOLDS ONLY THE ROWS IT CAN LOOK UP. It kept every line that mentions a waiting task or one of
 * its steps, anywhere: 566 MiB on the core host, of which the projection could look up 116. It looks a row up by its own
 * step, or by its own `task_id` or `task`. FIXTURES ONLY: rows marked "report" mention tasks and steps and answer nothing.
 */

type Row = Record<string, unknown>;
const WAITING = "W1-T8000";
const HELD = "W1-T8001";
const NAMED = "W1-T8002";
const at = (hour: number, minute = 0): string => `2026-10-10T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`;
const blocked = (hour: number, field: "task_id" | "task", id: string): Row[] => [
  { ts: at(hour), [field]: id, run_id: `r-${id}`, step: "run.start" },
  { ts: at(hour, 10), [field]: id, run_id: `r-${id}`, step: "verdict", verdict: "blocked_external_data" },
  { ts: at(hour, 15), [field]: id, run_id: `r-${id}`, step: "dispatch.blocked_independent", verdict: "blocked_external_data" },
];
const REPORTS: Row[] = [
  { ts: at(4), task_id: "DAEMON", run_id: "g-1", step: "ci-friction.scorecard", fixture: "report", ladder: [{ cause: "a", task: WAITING }] },
  { ts: at(4, 1), task_id: "DAEMON", run_id: "g-1", step: "dispatch.expiring_budget", fixture: "report", waits_on: "verdict" },
  { ts: at(4, 2), task_id: "DAEMON", run_id: "g-1", step: "dispatch.frontier_summary", fixture: "report", ready: [HELD, NAMED], subject: { task_id: HELD } },
];
const encode = (rows: Row[]): string => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
const sentinel: agreement.ReaderFigures = { dispatchStreaks: {}, queuedTaskCount: -1, healthyDeploys: {} };
const plan = (): Plan => loadPlanFromYaml([WAITING, HELD, NAMED].map(id =>
  `\n- id: ${id}\n  title: fixture task ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n`).join(""), "fixture");

/** The queued count of one state dir, and the lines its last read of the log held. */
async function count(t: TestContext, archived: Row[], live = "", everyLine = false): Promise<{ queued: unknown; held: string[]; failed: boolean }> {
  const { dir } = ownedFixtureDir(t, "w1-t20441-queued");
  writeFileSync(join(dir, "ledger.2026-10-10T07-30-00-000Z.ndjson.gz"), gzipSync(encode(archived)));
  writeFileSync(join(dir, "ledger.ndjson"), encode([{ ts: at(9), task_id: "DAEMON", run_id: "newest", step: "daemon.alive" }]) + live);
  writeFileSync(join(dir, "status.json"), JSON.stringify({ tasks: {} }));
  let held: string[] = [];
  const options: agreement.ReaderAgreementOptions = {
    ledgerPath: join(dir, "ledger.ndjson"), runId: "SWEEP-t20441", owner: "o", repo: "r", plan: plan(),
    boardReader: () => sentinel, appendLine: () => {},
    queueGithub: () => buildBatchedGithub("o", `w1-t20441-${process.pid}`, {
      fetchAll: () => [], fetchAllIssues: () => [], commitTrailerIndex: () => new Map(), ttlMs: 3_600_000,
    }),
    independentCorpus: (root, opts, fs) => {
      const read = readLedgerUnionRawLinesSync(root, everyLine ? { ...opts, keep: raw => { opts?.keep?.(raw); return true; } } : opts, fs);
      held = read.rawLines;
      return read;
    },
  };
  try {
    const found = await agreement.checkReaderAgreement(options);
    return { queued: found.find(f => f.figure === "queued_task_count")?.independent_value, held, failed: false };
  } catch {
    // deliberate: a refused read is an outcome that one test asserts.
    return { queued: undefined, held, failed: true };
  }
}

const TASK_ROWS = [...blocked(1, "task_id", WAITING), ...blocked(2, "task", HELD)];

test("W1-T20441: a row that only mentions a waiting task or a step is not held for the queued count", async t => {
  const { queued, held } = await count(t, [...TASK_ROWS, ...REPORTS]);
  assert.equal(typeof queued, "number", "the projection ran");
  assert.deepEqual(held.filter(line => line.includes('"report"')), [], "no report that only mentions a task is held");
  for (const row of TASK_ROWS) assert.ok(held.includes(JSON.stringify(row)), `the tasks' own row stays: ${JSON.stringify(row)}`);
});

test("W1-T20441: a line that mentions no task and no step is never parsed", () => {
  const keep = agreement.projectionLines(plan().tasks);
  const original = JSON.parse;
  let parsed = 0;
  JSON.parse = ((text: string) => { parsed++; return original(text) as unknown; }) as typeof JSON.parse;
  try {
    assert.equal(keep(JSON.stringify({ ts: at(1), task_id: "DAEMON", step: "daemon.alive" })), false);
    assert.equal(parsed, 0, "a line with nothing to look up costs a search only");
    assert.equal(keep(JSON.stringify(TASK_ROWS[0])), true);
    assert.equal(parsed, 0, "a task's own row is known by its leading fields, so only the read parses it");
    assert.equal(keep(JSON.stringify(REPORTS[0])), false);
    assert.equal(parsed, 1, "control: a line that only mentions a task is judged by its own fields");
    // The leading fields only ever keep a row. One whose own fields come later, or are escaped, is parsed in full.
    for (const late of [{ n: 1, list: [], task_id: WAITING }, { n: 1, why: { a: "b" }, task: HELD }, { why: "a \"quote\"", step: "verdict" }]) {
      assert.equal(keep(JSON.stringify(late)), true, JSON.stringify(late));
    }
    assert.equal(parsed, 4, "each of the three was parsed");
  } finally {
    JSON.parse = original;
  }
});

test("W1-T20618 criterion 2: a line that mentions no task and no step is never parsed", async t => {
  const unrelated = { ts: at(1), task_id: "DAEMON", step: "daemon.alive", fixture: "unrelated" };
  const ownRows = blocked(2, "task", HELD).map(({ ts, ...row }) => ({ ts, actor_pid: process.pid, ...row, fixture: "own" }));
  const original = JSON.parse;
  let unrelatedParses = 0;
  let ownParses = 0;
  t.mock.method(JSON, "parse", (...args: Parameters<typeof JSON.parse>) => {
    if (args[0].includes('"unrelated"')) unrelatedParses++;
    if (args[0].includes('"own"')) ownParses++;
    return original(...args) as unknown;
  });
  const result = await count(t, [unrelated, ...ownRows, ...REPORTS]);
  assert.equal(result.queued, 2, "the task's rows still mark it blocked");
  assert.deepEqual(result.held.filter(line => line.includes('"own"')), ownRows.map(row => JSON.stringify(row)));
  assert.equal(unrelatedParses, 0);
  assert.equal(ownParses, ownRows.length, "the rows that affect the count are parsed once");
});

test("W1-T20441: invariant: the queued count is the one that every line gives, and a torn row is still refused", async t => {
  const rows = [...TASK_ROWS, ...REPORTS];
  const filtered = await count(t, rows);
  const whole = await count(t, rows, "", true);
  assert.ok(whole.held.some(line => line.includes('"report"')), "the control read holds the reports");
  assert.equal(filtered.queued, whole.queued);
  const untouched = await count(t, REPORTS);
  assert.notEqual(untouched.queued, filtered.queued, "the count depends on the tasks' own rows");
  for (const header of ["", `"actor_pid":${process.pid},`]) {
    const torn = `{"ts":"${at(8)}",${header}"task_id":"${NAMED}","step":"verdict",,}\n`;
    assert.equal((await count(t, rows, torn)).failed, true, "a row that names a task and does not parse refuses the count");
  }
});
