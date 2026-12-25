/**
 * W1-T18932: two leaks came through shared readers no holder on the `daemon.memory` row named: a waiting function kept a
 * whole live ledger (W1-T18813) and another kept a whole plan (W1-T18904). Each shared reader now enters its result in one
 * book, so any function that keeps one while it waits is named by the census, with no test of its own.
 *
 * @not-a-rule-suite: "census" here is the daemon's own memory census; this suite walks no population of the repository.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import type { Config } from "#src/lib/config.js";
import { createPlanCopyBook, daemonHolderSource, type DaemonMemoryHolder } from "#src/lib/daemon-memory-census.js";
import { loadTargetPlanForReload, loadTargetPlanOrEmptyWhenAbsent } from "#src/lib/drain.js";
import { enterKeptRead, keptLedgerReads, keptReads, readCaller } from "#src/lib/kept-reads.js";
import { bookRecordReadsWith, readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { readReleaseLedgerLines } from "#src/lib/operator-release.js";
import { loadPlan, loadPlanForLayout, loadPlanQuarantiningDuplicates, loadPlanReusingParses, PlanBlobCache } from "#src/lib/plan.js";
import { resolveRepoLayout } from "#src/lib/repo-layout.js";
import { readLedgerLines } from "#src/lib/status.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { daemonCommand, loadDaemonPlan } from "#test/helpers/run-task-test.js";

const ROWS = Array.from({ length: 50 }, (_, i) => JSON.stringify({ ts: "2026-12-04T08:00:00.000Z", step: "a.row", i }));
const TEXT_BYTES = ROWS.join("\n").length + 1;
const ROW_BYTES = ROWS.reduce((sum, row) => sum + row.length, 0);

function stateDir(t: TestContext): { dir: string; ledger: string; plan: string } {
  const dir = makeTempDir("kept-reads");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "plan"), { recursive: true });
  const ledger = join(dir, "ledger.ndjson"), plan = join(dir, "plan", "tasks.yaml");
  writeFileSync(ledger, `${ROWS.join("\n")}\n`);
  writeFileSync(plan, ["T1", "T2", "T3"].map((id) =>
    `- id: ${id}\n  title: fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  risk: medium\n  status: queued\n`).join(""));
  return { dir, ledger, plan };
}

async function collect(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  // A WeakRef's target is kept to the end of the job that created or read it, so collect on a later turn.
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    gc();
  }
}

/** The census's own holders of a daemon that keeps nothing else. */
const holders = (): DaemonMemoryHolder[] => daemonHolderSource({ keptReads: keptLedgerReads,
  planCopies: createPlanCopyBook({ refs: () => [], reads: () => keptReads("plan-read") }) })();
const holder = (name: string) => holders().find((h) => h.name === name)?.size?.();

/** Each keeps one read while it waits, as an async function does with every local. */
async function waitsBesideItsLiveRows(path: string, wait: Promise<void>): Promise<number> {
  // ledger-read-intent: live
  const rows = readLedgerLines(path);
  await wait;
  return rows.length;
}
async function waitsBesideItsLines(path: string, wait: Promise<void>): Promise<number> {
  const lines = readReleaseLedgerLines(path);
  await wait;
  return lines.length;
}
async function waitsBesideItsRecords(dir: string, wait: Promise<void>): Promise<number> {
  const read = readLedgerUnionRecordsSync(dir, { step: "a.row" });
  await wait;
  return read.rows.length;
}
async function waitsBesideItsPlan(path: string, wait: Promise<void>): Promise<number> {
  const plan = loadPlan(path);
  await wait;
  return plan.tasks.length;
}

test("W1-T18932: a ledger read a waiting function still holds is on the row under its caller, and leaves it once dropped", async (t) => {
  const { dir, ledger } = stateDir(t);
  bookRecordReadsWith((rows, size) => enterKeptRead("record-read", rows, size));
  let release = (): void => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const waiting = [waitsBesideItsLiveRows(ledger, wait), waitsBesideItsLines(ledger, wait), waitsBesideItsRecords(dir, wait)];
  await collect();
  assert.deepEqual(holder("live-read:waitsBesideItsLiveRows"), { entries: 50, bytes: ROW_BYTES, basis: "accounted" });
  assert.deepEqual(holder("live-read:waitsBesideItsLines"), { entries: 50, bytes: TEXT_BYTES, basis: "accounted" }, "cut lines keep the whole text");
  assert.deepEqual(holder("record-read:waitsBesideItsRecords"), { entries: 50, bytes: ROW_BYTES, basis: "accounted" });
  release();
  assert.deepEqual(await Promise.all(waiting), [50, 50, 50]);
  waiting.length = 0;
  await collect();
  assert.deepEqual(holders().map((h) => h.name).filter((name) => name.includes("waitsBeside")), [], "a dropped read leaves the row");
});

test("W1-T18932: a plan a waiting function still holds is counted with the plan copies and names its caller", async (t) => {
  const { plan } = stateDir(t);
  let release = (): void => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const waiting = [waitsBesideItsPlan(plan, wait), waitsBesideItsPlan(plan, wait)];
  await collect();
  const size = holder("plan-copies");
  assert.equal(size?.entries, 2);
  assert.equal(size?.parts?.distinct_tasks, 6, "each load hands out its own tasks");
  assert.equal(size?.parts?.["read_by:waitsBesideItsPlan"], 6);
  // Not async, so this test keeps nothing of it.
  const besideAKnownPlan = (known: object) =>
    createPlanCopyBook({ refs: () => [known], reads: () => keptReads("plan-read") }).holder().size?.();
  const both = besideAKnownPlan(loadPlan(plan));
  assert.deepEqual([both?.entries, both?.parts?.pinned, both?.parts?.distinct_tasks], [3, 1, 9], "a plan the daemon names itself counts once");
  release();
  assert.deepEqual(await Promise.all(waiting), [3, 3]);
  waiting.length = 0;
  await collect();
  assert.equal(holder("plan-copies")?.entries, 0);
});

test("W1-T18932: a caller is the first named function outside the shared readers", (t) => {
  const frame = (fn: string | null, file = "/app/run-task.mjs") => ({ getFunctionName: () => fn, getFileName: () => file });
  assert.equal(readCaller([frame("readMergedPlan"), frame("loadPlan"), frame("openPrViewSteps"), frame("runDaemon")]), "openPrViewSteps");
  assert.equal(readCaller([frame("readLedgerLines2"), frame("runStepsAsync2")]), "runStepsAsync", "a bundle's number is not part of the name");
  assert.equal(readCaller([frame("readLedgerLines"), frame(null), frame("runDaemon")]), "runDaemon (callback)");
  assert.equal(readCaller([frame(null), frame("loadPlanAtRefAsync"), frame("processTicksAndRejections", "node:internal/process/task_queues")]),
    "loadPlanAtRefAsync", "a reader that went on after a wait names itself");
  assert.equal(readCaller([]), "unknown");
  // Every loader that hands its plan on as it got it, asked for real.
  const { plan } = stateDir(t);
  const layout = { ...resolveRepoLayout(dirname(dirname(plan))), planMonolith: plan, planDir: dirname(plan) };
  const loaders: Record<string, () => object> = {
    loadPlan: () => loadPlan(plan),
    loadPlanForLayout: () => loadPlanForLayout(layout),
    loadPlanReusingParses: () => loadPlanReusingParses(plan, new PlanBlobCache()),
    loadPlanQuarantiningDuplicates: () => loadPlanQuarantiningDuplicates(plan),
    loadTargetPlanForReload: () => loadTargetPlanForReload(plan, "remudero"),
    loadTargetPlanOrEmptyWhenAbsent: () => loadTargetPlanOrEmptyWhenAbsent(plan, "remudero", () => {}),
    loadDaemonPlan: () => loadDaemonPlan(plan, () => {}, () => ""),
  };
  for (const [loader, load] of Object.entries(loaders)) {
    const before = new Set(keptReads("plan-read"));
    function asksForThePlan(): object {
      const got = load();
      return got;
    }
    const held = asksForThePlan();
    const callers = keptReads("plan-read").filter((read) => !before.has(read)).map((read) => read.caller);
    assert.ok(held);
    assert.deepEqual([...new Set(callers)], ["asksForThePlan"], `${loader} is a reader, not the caller`);
  }
});

test("W1-T18932: the daemon's own census lists the reads its process still holds", async (t) => {
  const { dir, ledger, plan } = stateDir(t);
  bookRecordReadsWith((rows) => rows); // the daemon's own boot puts the book in place
  const root = makeTempDir("kept-reads-daemon");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"), { recursive: true });
  let census: (() => readonly DaemonMemoryHolder[]) | undefined;
  let names: string[] = [];
  let release = (): void => {};
  const wait = new Promise<void>((resolve) => { release = resolve; });
  const waiting = [waitsBesideItsLiveRows(ledger, wait), waitsBesideItsPlan(plan, wait)];
  await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" } as Config,
    startMemoryCensus: (deps: { holders: () => readonly DaemonMemoryHolder[] }) => { census = deps.holders; return () => {}; },
    runDaemon: async () => {
      waiting.push(waitsBesideItsRecords(dir, wait));
      const listed = census!();
      names = [...listed.map((h) => h.name), ...Object.keys(listed.find((h) => h.name === "plan-copies")?.size?.()?.parts ?? {})];
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  } as Parameters<typeof daemonCommand>[1]);
  release();
  await Promise.all(waiting);
  assert.ok(names.includes("live-read:waitsBesideItsLiveRows"), names.join(", "));
  assert.ok(names.includes("record-read:waitsBesideItsRecords"), names.join(", "));
  assert.ok(names.includes("read_by:waitsBesideItsPlan"), names.join(", "));
});
