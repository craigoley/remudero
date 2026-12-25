// W1-T18930. OBSERVED 2026-12-25 on core: a fix round's process held 423 to 458 MiB of live heap while it only waited for
// its agent. Part of it is ledger rows and plan parses, which the next read rebuilds from disk. These tests pin that a run
// child drops them as its agent starts, that every answer read afterwards is the same, and what is never dropped.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { collectAtAgentWait } from "#src/lib/agent-wait-heap.js";
import { fullCollection } from "#src/lib/daemon-memory-policy.js";
import {
  createIncrementalLedgerUnion, createLedgerRotationMemo, readLedgerUnionRecordsMemoized, type LedgerRotationMemo,
} from "#src/lib/ledger-union.js";
import { loadPlan, mergePlanBlobsQuarantiningDuplicates, PlanBlobCache, planFileParseCountsForTests } from "#src/lib/plan.js";
import { forgetRebuildableCaches } from "#src/lib/rebuildable-caches.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const STEP = "fixture.kept";
const at = (minute: number): string => new Date(Date.parse("2026-10-01T00:00:00.000Z") + minute * 60_000).toISOString();
const rowsFrom = (minute: number): Array<Record<string, unknown>> => [0, 1, 2].map((n) =>
  ({ ts: at(minute + n), run_id: `R${minute}`, task_id: "W1-T1", step: n === 1 ? "fixture.other" : STEP, n }));

function corpus(t: TestContext) {
  const fixture = writeLedger(rowsFrom(200), { rotations: [{ at: at(50), gz: true, rows: rowsFrom(0) }, { at: at(150), gz: false, rows: rowsFrom(100) }] });
  t.after(() => rmSync(fixture.dir, { recursive: true, force: true }));
  return fixture;
}

const wanted = (rows: Array<Record<string, unknown>>) => rows.filter((row) => row.step === STEP);
const memoRead = (dir: string, memo: LedgerRotationMemo) => readLedgerUnionRecordsMemoized(dir, memo, { step: [STEP], refuseIncomplete: true });
/** `names` among the caches a drop says it let go of. */
const named = (forgotten: { largest_forgotten_caches: string }, name: string): boolean =>
  forgotten.largest_forgotten_caches.split(",").some((cache) => cache.startsWith(`${name}=`));

test("W1-T18930: every ledger cache with a digest is dropped, and the next read gives the same answer", async (t) => {
  const { dir, append } = corpus(t);
  const memo = createLedgerRotationMemo(wanted, { holder: "test.memo", durableDigest: { reducerVersion: "1" } });
  const union = createIncrementalLedgerUnion({ holder: "test.union", reducerVersion: "1" });
  const reader = createEscalationTriageHistoryReader({ slice: { holder: "test.reader", steps: [STEP] } });
  const read = async () => ({
    memo: (await memoRead(dir, memo)).rows, union: [...union(dir, { step: [STEP], refuseIncomplete: true }).rows], reader: [...(await reader(dir)).rows],
  });
  const before = await read();
  assert.equal(before.memo.length, 6, "control: every file was read");
  assert.deepEqual(before.union, before.memo);
  assert.deepEqual(before.reader, before.memo);

  const forgotten = forgetRebuildableCaches();
  assert.ok(["test.memo", "test.union", "test.reader"].every((name) => named(forgotten, name)), forgotten.largest_forgotten_caches);
  assert.ok(forgotten.forgotten_cache_bytes > 0);
  assert.ok(forgotten.cache_load_ms >= 0);
  assert.deepEqual([memo.size(), union.size().entries], [0, 0]);

  assert.deepEqual(await read(), before);
  assert.equal(reader.lastLoad().rotations, 2, "the reader loads its rotations off the loop again, not inside its union");
  assert.equal(reader.lastLoad().digestHits, 2, "from their digests, without unpacking an archive");
  append([{ ts: at(300), run_id: "R300", task_id: "W1-T1", step: STEP, n: 9 }]);
  assert.deepEqual((await read()).reader.map((row) => row.n), [0, 2, 0, 2, 0, 2, 9], "and what was written since is seen");
});

test("W1-T18930: nothing holds the dropped rows any more", async (t) => {
  const { dir } = corpus(t);
  const union = createIncrementalLedgerUnion({ holder: "test.held", reducerVersion: "1" });
  union(dir, { step: [STEP] }); // the digests exist from here on, as on the host
  forgetRebuildableCaches();
  const refs = (() => union(dir, { step: [STEP] }).rows.map((row) => new WeakRef(row)))();
  const held = async (): Promise<number> => {
    // A WeakRef's target lives until the job that made the reference ends.
    await new Promise((resolve) => setImmediate(resolve));
    fullCollection();
    return refs.filter((ref) => ref.deref() !== undefined).length;
  };
  assert.equal(await held(), 6, "control: the cache holds them");
  forgetRebuildableCaches();
  assert.equal(await held(), 0);
});

test("W1-T18930: a cache with no digest, and one that is being loaded, keep what they hold", async (t) => {
  const { dir } = corpus(t);
  const plain = createLedgerRotationMemo(wanted, { holder: "test.plain" });
  await memoRead(dir, plain);
  let reading!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  let go!: () => void;
  const gate = new Promise<void>((resolve) => { go = resolve; });
  const loading = createLedgerRotationMemo(wanted, {
    holder: "test.loading", durableDigest: { reducerVersion: "1" },
    readFile: async (path) => { reading(); await gate; return readFile(path); },
  });
  const pending = memoRead(dir, loading);
  await started;
  const forgotten = forgetRebuildableCaches();
  assert.equal(named(forgotten, "test.plain"), false);
  assert.equal(named(forgotten, "test.loading"), false);
  assert.equal(plain.size(), 2, "it would have to unpack every archive again");
  go();
  assert.equal((await pending).rows.length, 6);
});

test("W1-T18930: the plan's kept parses are dropped, a plan already handed out is not", (t) => {
  const { dir } = ownedFixtureDir(t, "w18926-plan");
  mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
  const record = (id: string): string => `- id: ${id}\n  title: Test task ${id}\n  repo: remudero\n  type: implement\n  files: [src/a.ts]\n`;
  writeFileSync(join(dir, "plan", "tasks.yaml"), record("W1-T900001"));
  writeFileSync(join(dir, "plan", "tasks.d", "W1-T900002-fixture.yaml"), record("W1-T900002"));
  const load = () => {
    const before = planFileParseCountsForTests().parsedBlobs;
    const plan = loadPlan(join(dir, "plan", "tasks.yaml"));
    return { plan, parsed: planFileParseCountsForTests().parsedBlobs - before };
  };
  const pinned = load();
  const text = JSON.stringify(pinned.plan.tasks);
  assert.equal(load().parsed, 0, "control: the second load parsed nothing");
  assert.ok(named(forgetRebuildableCaches(), "plan-parses"));
  assert.equal(JSON.stringify(pinned.plan.tasks), text);
  const again = load();
  assert.ok(again.parsed > 0, "the parses were gone");
  assert.deepEqual(again.plan, pinned.plan);
});

test("W1-T18930: the row of an agent's start names what was dropped and what loading it had cost", async (t) => {
  const { dir } = corpus(t);
  forgetRebuildableCaches();
  const clock = { ms: 0 };
  t.mock.method(performance, "now", () => clock.ms);
  /** Reads one ledger file, which takes `ms` on the mocked clock. */
  const takes = (ms: number) => async (path: string) => { clock.ms += ms; return readFile(path); };
  // A review reads a pending claim's heartbeats this way: no digest, so the rows stay and their load is not a drop's cost.
  const kept = createLedgerRotationMemo(wanted, { holder: "test.kept", readFile: takes(1000) });
  await memoRead(dir, kept);
  const dropped = createLedgerRotationMemo(wanted, { holder: "test.dropped", durableDigest: { reducerVersion: "1" }, readFile: takes(30) });
  await memoRead(dir, dropped);
  const reader = createEscalationTriageHistoryReader({ slice: { holder: "test.read", steps: [STEP] }, readFile: takes(5) });
  await reader(dir);

  const order: string[] = [];
  const atStart = () => collectAtAgentWait({
    forget: () => { order.push("forget"); return forgetRebuildableCaches(); }, collect: () => { order.push("collect"); },
  });
  const row = await atStart();
  assert.deepEqual(order, ["forget", "collect"], "dropped first, so that the collection frees it");
  assert.match(row.largest_forgotten_caches, /test\.dropped=\d+\.\d/);
  assert.match(row.largest_forgotten_caches, /test\.read=\d+\.\d/);
  assert.equal(named(row, "test.kept"), false);
  assert.ok(row.forgotten_cache_bytes > 0);
  assert.equal(row.cache_load_ms, 70, "two files at 30 ms and two at 5 ms; the kept cache's 2,000 ms are not in it");
  assert.equal(kept.size(), 2);
  assert.deepEqual([(await atStart()).cache_load_ms, (await atStart()).forgotten_cache_bytes], [0, 0], "nothing is counted twice");
});

test("W1-T18930: parses that another plan cache keeps are not in the row", (t) => {
  forgetRebuildableCaches();
  let ticks = 0;
  t.mock.method(performance, "now", () => ticks++);
  const other = new PlanBlobCache();
  mergePlanBlobsQuarantiningDuplicates([{ label: "origin/main:plan/tasks.yaml", text: "- id: W1-T900003\n  title: Test task\n  repo: remudero\n  type: implement\n  files: [src/a.ts]\n" }], other);
  assert.ok(other.parseMs > 0, "control: the parse took time");
  assert.deepEqual(forgetRebuildableCaches(), { forgotten_cache_bytes: 0, largest_forgotten_caches: "", cache_load_ms: 0 });
});
