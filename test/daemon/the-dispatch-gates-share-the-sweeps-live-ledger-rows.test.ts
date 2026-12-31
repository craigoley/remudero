/**
 * W1-T18962: THE DISPATCH GATES SHARE THE SWEEP'S LIVE LEDGER ROWS.
 *
 * The dispatch breaker kept its own parse of the live ledger and the file's whole text until the next selection pass,
 * and the queue governor kept a third parse. Both now decide on the rows the sweep already holds. Every decision here
 * is compared with one made on a separate read of the file, so a shared copy that lags or doubles a row fails.
 */
import assert from "node:assert/strict";
import fs, { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createDispatchBreakerCache, evaluateDispatchBreakerCorroboratedDetailed, readLedgerLines } from "#src/lib/status.js";
import { deriveQueueGovernorTrailingFlow, readLiveLedgerRows } from "#src/lib/sweep.js";
import { auditedLifetimeTalliesFromArchives, breakerGateFor, queueGovernorGateFor } from "#test/helpers/run-task-test.js"; // the shared run-task seam

type Row = Record<string, unknown>;
// The governor stamps its rows with the real time, and a run is orphaned by its distance from the newest row.
const NOW = Date.now();
const TASKS = ["W1-TA", "W1-TB", "W1-TC"];
let clock = 0;
const row = (fields: Row): Row => ({ ts: new Date(NOW - 600_000 + clock++ * 1000).toISOString(), ...fields });
const start = (task: string): Row => row({ task_id: task, run_id: `${task}-${clock}`, step: "run.start" });
const opened = (pr: number): Row => row({ task_id: "W1-TC", run_id: `pr-${pr}`, step: "pr.opened", pr_number: pr });
const merged = (pr: number): Row => row({ task_id: "W1-TC", run_id: `pr-${pr}`, step: "verdict", verdict: "merged", pr_number: pr });
const encode = (rows: readonly Row[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");

function fixture(t: TestContext, rows: readonly Row[]) {
  const root = mkdtempSync(join(tmpdir(), "rmd-dispatch-gates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const path = join(stateDir, "ledger.ndjson");
  writeFileSync(join(stateDir, "ledger.2026-12-24T00-00-00-000Z.ndjson"), encode([start("W1-TB")]));
  writeFileSync(path, encode(rows));
  return { stateDir, path };
}

async function gates(t: TestContext, stateDir: string, path: string) {
  const audit = await auditedLifetimeTalliesFromArchives(stateDir, path);
  assert.ok(audit.history, "positive control: the archive gave a lifetime history");
  t.after(() => audit.history?.close?.());
  const breaker = breakerGateFor(path, [], audit.history);
  const governor = queueGovernorGateFor(() => ({ owned: 1, foreign: 0, ownedPrNumbers: [1] }), path, "run-gate", undefined, () => NOW,
    () => undefined as never);
  t.after(() => governor.settledAssignmentHistory?.());
  return {
    /** What a selection pass is told about each task. */
    dispatch: () => {
      breaker.beginSelectionPass();
      return TASKS.map((id) => ({ id, tripped: breaker.isTripped(id), fresh: breaker.detailFor(id).freshCount, repeated: breaker.isLifetimeCapExceeded(id) }));
    },
    /** The flow the queue governor decided on, from the row it writes. */
    flow: () => {
      governor();
      const observed = readLedgerLines(path).filter((r) => r.step === "dispatch_wip_observed").at(-1);
      return { trailingMergedCount: observed?.trailing_merged_count, trailingOpenedCount: observed?.trailing_opened_count };
    },
  };
}

/** The same answers from gates that start now and from a separate read of the file. `held` is a breaker memory that has
 *  watched every step, as a running gate's has: it still counts a run whose row a rotation removed. */
async function expected(t: TestContext, stateDir: string, path: string, held: ReturnType<typeof createDispatchBreakerCache>) {
  const lines = readLedgerLines(path);
  const cache = createDispatchBreakerCache();
  const fresh = (await gates(t, stateDir, path)).dispatch();
  for (const answer of fresh) {
    const detail = evaluateDispatchBreakerCorroboratedDetailed(path, answer.id, cache, []);
    assert.deepEqual([answer.tripped, answer.fresh], [detail.state === "tripped", detail.freshCount], `${answer.id}: a gate that starts now reads the file`);
  }
  const dispatch = fresh.map((answer) => {
    const detail = evaluateDispatchBreakerCorroboratedDetailed(path, answer.id, held, []);
    return { ...answer, tripped: detail.state === "tripped", fresh: detail.freshCount };
  });
  return { dispatch, flow: deriveQueueGovernorTrailingFlow(lines, NOW) };
}

const tripped = (answers: ReadonlyArray<{ id: string; tripped: boolean }>) => answers.filter((a) => a.tripped).map((a) => a.id);
const repeated = (answers: ReadonlyArray<{ id: string; repeated: boolean }>) => answers.filter((a) => a.repeated).map((a) => a.id);

test("W1-T18962 criterion 1: both gates decide on the sweep's rows, never read the file again, and change no row", async (t) => {
  const f = fixture(t, [...Array.from({ length: 5 }, () => start("W1-TA")), opened(1), merged(2)]);
  const g = await gates(t, f.stateDir, f.path);
  const shared = readLiveLedgerRows(f.path);
  Object.freeze(shared);
  for (const r of shared) Object.freeze(r);
  const before = JSON.stringify(shared);
  const realOpen = fs.openSync;
  const realRead = fs.readSync;
  const realReadFile = fs.readFileSync;
  const fds = new Set<unknown>();
  let bytes = 0;
  let wholeReads = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof realOpen>) => {
    const fd = Reflect.apply(realOpen, fs, args);
    if (args[0] === f.path) fds.add(fd); else fds.delete(fd);
    return fd;
  });
  t.mock.method(fs, "readSync", (...args: unknown[]) => {
    const n = Reflect.apply(realRead as (...a: unknown[]) => number, fs, args);
    if (fds.has(args[0])) bytes += n;
    return n;
  });
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof realReadFile>) => {
    if (args[0] === f.path || fds.has(args[0])) wholeReads++;
    return Reflect.apply(realReadFile, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const answers = g.dispatch();
  assert.equal(bytes, 0, "the breaker reads no byte the sweep already read");
  t.mock.restoreAll();
  syncBuiltinESMExports();
  assert.equal(wholeReads, 0, "the breaker keeps no text of the file");
  assert.deepEqual(tripped(answers), ["W1-TA"]);
  assert.deepEqual(g.flow(), { trailingMergedCount: 1, trailingOpenedCount: 1 }, "the governor works on frozen rows");
  assert.equal(JSON.stringify(shared), before);
  assert.equal(readLiveLedgerRows(f.path)[0], shared[0], "the rows are still the sweep's");
});

test("W1-T18962 criterion 2: a row added between two checks, a half-written line and a rotation give the decisions of a fresh read", async (t) => {
  const f = fixture(t, [...Array.from({ length: 4 }, () => start("W1-TA")), opened(1)]);
  const g = await gates(t, f.stateDir, f.path);
  const held = createDispatchBreakerCache();
  const agree = async (step: string) => {
    const want = await expected(t, f.stateDir, f.path, held);
    const dispatch = g.dispatch();
    const flow = g.flow();
    assert.deepEqual(dispatch, want.dispatch, `breaker, ${step}`);
    assert.deepEqual(flow, want.flow, `governor, ${step}`);
    return { dispatch, flow };
  };
  const first = await agree("first check");
  assert.deepEqual(tripped(first.dispatch), [], "four starts do not trip");
  assert.deepEqual(repeated(first.dispatch), ["W1-TA"], "the archived start of W1-TB is one, not two");

  appendFileSync(f.path, encode([start("W1-TA"), start("W1-TB"), merged(3)]));
  const added = await agree("after an append");
  assert.deepEqual(tripped(added.dispatch), ["W1-TA"], "the fifth start trips");
  assert.deepEqual(repeated(added.dispatch), ["W1-TA", "W1-TB"], "the archived start and the new one are two");
  assert.deepEqual(added.flow, { trailingMergedCount: 1, trailingOpenedCount: 1 });

  // The governor writes rows too, so the half line is the last one only while the breaker looks.
  const half = JSON.stringify(start("W1-TC"));
  appendFileSync(f.path, half.slice(0, 40));
  assert.deepEqual(repeated(g.dispatch()), ["W1-TA", "W1-TB"], "a torn half counts for nothing");
  appendFileSync(f.path, half.slice(40));
  assert.equal(g.dispatch().find((a) => a.id === "W1-TC")?.fresh, 1, "a whole row with no newline is a row for the streak");
  appendFileSync(f.path, "\n");
  assert.deepEqual(repeated(g.dispatch()), ["W1-TA", "W1-TB"], "and once finished it is counted once, not twice");
  appendFileSync(f.path, JSON.stringify(start("W1-TC")));
  assert.deepEqual(repeated(g.dispatch()), ["W1-TA", "W1-TB"], "the lifetime history waits for the end of a line");
  appendFileSync(f.path, "\n");
  assert.deepEqual(repeated(g.dispatch()), TASKS, "and then charges the second start");
  await agree("after the half line is finished");

  // A rotation renames the file away, and the new one starts with rows the old one ended with.
  const kept = readLedgerLines(f.path).slice(-3);
  renameSync(f.path, join(f.stateDir, "ledger.2026-12-25T11-00-00-000Z.ndjson"));
  writeFileSync(f.path, encode([...kept, merged(4), start("W1-TC")]));
  const rotated = await agree("after a rotation");
  assert.deepEqual(repeated(rotated.dispatch), TASKS, "the kept start is not charged again and the new one is");
  assert.equal(rotated.dispatch.find((a) => a.id === "W1-TB")?.fresh, 1, "a start the rotation removed still counts for the streak");
});

test("W1-T18962 criterion 3: when the shared copy cannot be read each gate reads the file itself, and refuses to answer if it cannot", async (t) => {
  const f = fixture(t, [...Array.from({ length: 5 }, () => start("W1-TA")), opened(1)]);
  const g = await gates(t, f.stateDir, f.path);
  const healthy = g.dispatch();
  const flow = g.flow();
  assert.deepEqual(tripped(healthy), ["W1-TA"]);
  let failures = 0;
  const realOpen = fs.openSync;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof realOpen>) => {
    if (args[0] === f.path && args[1] === "r" && failures > 0) {
      failures--;
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    }
    return Reflect.apply(realOpen, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  failures = 1;
  assert.deepEqual(g.dispatch(), healthy, "the breaker's own read trips the same task and charges no start twice");
  assert.equal(failures, 0, "positive control: the shared copy failed");
  failures = 1;
  assert.deepEqual(g.flow(), flow, "the governor's own read sees the same flow");

  failures = Number.POSITIVE_INFINITY;
  assert.throws(() => g.dispatch(), /EIO/, "an unreadable ledger never reads as an untripped breaker");
  assert.throws(() => g.flow(), /EIO/, "an unreadable ledger never reads as an open queue");
  failures = 0;
  assert.deepEqual(g.dispatch(), healthy, "the next check that can read decides as before");
});
