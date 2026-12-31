// A sweep judges every leftover worker home against the ledger. It used to read and parse the whole file once per home, so
// its cost grew with the number of homes times the length of the ledger, at the start of every build.
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { sweepStaleWorkerHomes, sweepStaleWorkerHomesAsync, type WorkerHomeSweepSummary } from "#src/lib/worker-home.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const LEDGER = "ledger.ndjson";

function homes(t: TestContext, names: readonly string[], rows: string, locked: readonly string[] = []): { root: string; stateRoot: string } {
  const base = ownedFixtureDir(t, "worker-home-sweep").dir;
  fs.mkdirSync(join(base, "state", "inflight"), { recursive: true });
  for (const run_id of locked) fs.writeFileSync(join(base, "state", "inflight", `${run_id}.lock`), JSON.stringify({ pid: 1, run_id }));
  fs.writeFileSync(join(base, "state", LEDGER), rows);
  for (const name of names) fs.mkdirSync(join(base, `worker-home-${name}`));
  return { root: join(base, "worker-home"), stateRoot: base };
}

/** Both forms of the sweep over the same homes: what each decided, and how often each read the ledger. */
async function sweepBoth(t: TestContext, ...of: [names: readonly string[], rows: string, locked?: readonly string[]]) {
  const counts = { sync: 0, awaited: 0 };
  const asksForIt = (path: unknown): boolean => String(path).endsWith(LEDGER);
  const a = homes(t, ...of);
  const sync = sweepStaleWorkerHomes(a.root, { stateRoot: a.stateRoot, fsImpl: { readFileSync: ((path: string, options: "utf8") => {
    if (asksForIt(path)) counts.sync += 1;
    return fs.readFileSync(path, options);
  }) as never } });
  const b = homes(t, ...of);
  const awaited = await sweepStaleWorkerHomesAsync(b.root, { stateRoot: b.stateRoot, fsAsync: { readFile: ((path: string, options: "utf8") => {
    if (asksForIt(path)) counts.awaited += 1;
    return fsp.readFile(path, options);
  }) as never } });
  const sorted = ({ removed, kept }: WorkerHomeSweepSummary) => ({ removed: [...removed].sort(), kept: [...kept].sort() });
  assert.deepEqual(sorted(awaited), sorted(sync), "the two forms decide the same");
  return { counts, ...sorted(sync) };
}

const row = (fields: Record<string, unknown>): string => JSON.stringify(fields);

test("a sweep over several worker homes reads the ledger once", async (t) => {
  const read = await sweepBoth(t, ["ended-1", "running-1", "ended-2", "unknown-1"],
    [row({ step: "run.start", run_id: "ended-1" }), row({ step: "verdict", run_id: "ended-1" }), row({ step: "verdict", run_id: "ended-2" }), ""].join("\n"),
    ["running-1"]);
  assert.deepEqual(read.counts, { sync: 1, awaited: 1 });
  assert.deepEqual(read.removed, ["worker-home-ended-1", "worker-home-ended-2"]);
  assert.deepEqual(read.kept, ["worker-home-running-1", "worker-home-unknown-1"]);
});

test("a sweep whose homes all have a live lock reads no ledger", async (t) => {
  const read = await sweepBoth(t, ["running-1", "running-2"], `${row({ step: "verdict", run_id: "running-1" })}\n`, ["running-1", "running-2"]);
  assert.deepEqual(read.counts, { sync: 0, awaited: 0 });
  assert.deepEqual(read.removed, [], "a live lock keeps its home whatever the ledger says");
});

test("only a whole verdict row of its own run ends a worker home", async (t) => {
  const names = ["torn", "worded", "first", "last", "listed"];
  const read = await sweepBoth(t, names, [
    row({ step: "verdict", run_id: "first" }),
    `{"step":"verdict","run_id":"torn"`,
    row({ step: "review.posted", run_id: "worded", reason: "its verdict is in" }),
    `["verdict","listed"]`,
    row({ step: "verdict", run_id: 7 }),
    "null verdict",
    `  ${row({ step: "verdict", run_id: "last" })}\r`,
  ].join("\n"));
  assert.deepEqual(read.removed, ["worker-home-first", "worker-home-last"]);
  assert.deepEqual(read.kept, ["worker-home-listed", "worker-home-torn", "worker-home-worded"]);
});
