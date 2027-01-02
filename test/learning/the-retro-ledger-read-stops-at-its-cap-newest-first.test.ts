import assert from "node:assert/strict";
import { createReadStream, existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openLedgerUnion, type LedgerUnionStreamIO } from "#src/lib/ledger-union.js";
import {
  buildGather, gatherRuns, parseLedger, readRetroLedgerNdjson, renderGather, reportRetroLedgerTruncation,
  retroLedgerScopeNote, retroLedgerWindowSince, retroRunWindow,
} from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const oldCut = "2026-09-01T00:00:00.000Z";
const newCut = "2026-09-02T00:00:00.000Z";
const liveTs = "2026-09-03T00:00:00.000Z";
const row = (id: string, ts = liveTs) => ({ ts, step: id });
const cost = (line: string) => Buffer.byteLength(line) + 1;
const plain = "ledger.2026-09-02T00-00-00-000Z.ndjson";
const gzip = "ledger.2026-09-01T00-00-00-000Z.ndjson.gz";

function observedIO() {
  const opened: string[] = [];
  const io: LedgerUnionStreamIO = {
    readdirSync: (dir) => readdirSync(dir),
    existsSync,
    statSync: (path) => statSync(path),
    createReadStream: (path, opts) => {
      opened.push(basename(path));
      return createReadStream(path, opts);
    },
  };
  return { opened, io };
}

function corpus(t: TestContext) {
  return writeLedger([row("live")], {
    scope: t,
    rotations: [{ at: oldCut, rows: [row("old", oldCut)], gz: true }, { at: newCut, rows: [row("new", newCut)] }],
  });
}

/** Original retention loop, consuming the union's default oldest-first traversal. */
async function oldestFirst(dir: string, maxBytes: number, maxRows: number, sinceTs?: string) {
  const retained = new Map<string, number>();
  let bytes = 0;
  for await (const record of openLedgerUnion(dir, { sinceTs, dedupe: false })) {
    const line = JSON.stringify(record);
    const prior = retained.get(line);
    if (prior !== undefined) {
      retained.delete(line);
      bytes -= prior;
    }
    const size = cost(line);
    while (retained.size > 0 && (bytes + size > maxBytes || retained.size >= maxRows)) {
      const [oldest, oldSize] = retained.entries().next().value!;
      retained.delete(oldest);
      bytes -= oldSize;
    }
    retained.set(line, size);
    bytes += size;
  }
  return { ndjson: [...retained.keys()].join("\n"), rowsKept: retained.size };
}

test("W1-T10275: the newest-first retro read keeps the rows the oldest-first read kept", async (t) => {
  const repeat = row("repeat", newCut);
  const wide = { ...row("wide", newCut), pad: "🌿".repeat(40) };
  const { dir } = writeLedger([row("live-a"), repeat, row("live-b"), repeat], {
    scope: t,
    rotations: [
      { at: oldCut, gz: true, rows: [row("old", oldCut), row("old-b", oldCut)] },
      { at: newCut, rows: [repeat, wide, row("recent", newCut)] },
    ],
  });
  const { dir: oversizedDir } = writeLedger([wide], { scope: t, rotations: [{ at: oldCut, rows: [row("old", oldCut)] }] });
  for (const [state, maxBytes, maxRows, sinceTs] of [
    [dir, 1000, 100, undefined], [dir, 1000, 4, undefined], [dir, 1000, 100, newCut],
    [dir, 220, 100, undefined], [dir, 1, 100, undefined], [oversizedDir, 1, 100, undefined],
  ] as const) {
    const read = await readRetroLedgerNdjson(state, { maxBytes, maxRows, sinceTs });
    assert.deepEqual({ ndjson: read.ndjson, rowsKept: read.rowsKept }, await oldestFirst(state, maxBytes, maxRows, sinceTs));
    assert.equal(read.order, "newest-first");
  }
});

test("W1-T10275: the retro read opens no rotation older than the one that filled its cap", async (t) => {
  const { dir } = corpus(t);
  for (const limits of [{ maxRows: 2 }, { maxBytes: cost(JSON.stringify(row("live"))) + cost(JSON.stringify(row("new", newCut))) }]) {
    const { io, opened } = observedIO();
    const read = await readRetroLedgerNdjson(dir, limits, io);
    assert.deepEqual(opened, ["ledger.ndjson", plain]);
    assert.equal(read.rowsKept, 2);
    assert.equal(read.rotationsOpened, 1);
  }
  const { io, opened } = observedIO();
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1, sinceTs: newCut }, io);
  assert.deepEqual(opened, ["ledger.ndjson"]);
  assert.equal(read.unreadRotations, 1, "a rotation outside the window is excluded from unread counts");
});

test("W1-T10275: a retro read that stopped early reports the rotations it never opened", async (t) => {
  const { dir, path } = corpus(t);
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1 });
  const skippedBytes = statSync(join(dir, plain)).size + statSync(join(dir, gzip)).size;
  const rows: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  assert.equal(reportRetroLedgerTruncation(read, {
    ledgerPath: path, runId: "RETRO-1", append: (_path, entry) => rows.push(entry), warn: (message) => warnings.push(message),
  }), true);
  assert.equal(rows.length, 2);
  const [scan, truncated] = rows;
  assert.deepEqual(scan, {
    run_id: "RETRO-1", task_id: "RETRO", step: "retro.ledger_read", order: "newest-first", fallback_rotation: undefined,
    unread_rotations: 2, unread_rotation_bytes: skippedBytes, oldest_kept_ts: liveTs, rotations_opened: 0,
    rows_read: 1, rows_kept: 1, bytes_read: cost(JSON.stringify(row("live"))), ms: read.ms,
  });
  assert.ok(read.ms >= 0);
  assert.equal(truncated!.step, "retro.ledger_read.truncated");
  assert.equal(truncated!.unread_rotations, 2);
  assert.equal(truncated!.unread_rotation_bytes, skippedBytes);
  assert.equal(truncated!.oldest_kept_ts, liveTs);
  assert.equal(truncated!.dropped_rows, 0);
  assert.equal(truncated!.dropped_bytes, 0);
  assert.match(warnings[0]!, /2 older rotation\(s\) were not read/);
  assert.match(retroLedgerScopeNote(read), /2 older rotation\(s\) were not read/);
  const gather = buildGather({ ledgerNdjson: JSON.stringify(scan), learningsMd: "" });
  assert.match(renderGather(gather), /Previous ledger read opened 0 rotations, skipped 2/);
});

test("W1-T10275: an unorderable rotation sends the retro read back to oldest-first", async (t) => {
  const { dir, path } = writeLedger([row("live")], {
    scope: t,
    rotations: [{ at: "manual", gz: true, rows: [row("manual", oldCut)] }, { at: newCut, rows: [row("new", newCut)] }],
  });
  const { io, opened } = observedIO();
  const read = await readRetroLedgerNdjson(dir, { maxRows: 2 }, io);
  assert.deepEqual(opened, [plain, "ledger.manual.ndjson.gz", "ledger.ndjson"]);
  assert.equal(read.ndjson, (await oldestFirst(dir, 1000, 2)).ndjson);
  const rows: Array<Record<string, unknown>> = [];
  reportRetroLedgerTruncation(read, { ledgerPath: path, runId: "RETRO-1", append: (_path, entry) => rows.push(entry), warn: () => {} });
  assert.equal(rows.length, 2);
  for (const entry of rows) {
    assert.equal(entry.order, "oldest-first-fallback");
    assert.equal(entry.fallback_rotation, "ledger.manual.ndjson.gz");
    assert.equal(entry.unread_rotations, 0);
  }
});

test("retro keeps the unread count when a skipped rotation's size is unavailable", async (t) => {
  const { dir } = corpus(t);
  const { io, opened } = observedIO();
  io.statSync = (path) => statSync(basename(path) === gzip ? join(dir, "moved") : path);
  const read = await readRetroLedgerNdjson(dir, { maxRows: 1 }, io);
  assert.deepEqual(opened, ["ledger.ndjson"]);
  assert.equal(read.unreadRotations, 2);
  assert.equal(read.unreadRotationBytes, undefined);
});

test("retro restarts in oldest-first order when an archive moves during the newest-first pass", async (t) => {
  const { dir } = corpus(t);
  const { io, opened } = observedIO();
  const open = io.createReadStream;
  const replacement = "ledger.2026-09-02T00-00-01-000Z.ndjson";
  io.createReadStream = (path, options) => {
    if (basename(path) === plain) renameSync(path, join(dir, replacement));
    return open(path, options);
  };
  const read = await readRetroLedgerNdjson(dir, { maxRows: 2 }, io);
  assert.deepEqual(opened, ["ledger.ndjson", plain, gzip, replacement, "ledger.ndjson"]);
  assert.equal(read.ndjson, (await oldestFirst(dir, 1000, 2)).ndjson);
  assert.equal(read.order, "oldest-first-fallback");
  assert.equal(read.fallbackRotation, plain);
  assert.equal(read.rotationsOpened, 3);
});

// W1-T20556: the marker passed runs whose rows the budget had cut off. Each archive below holds one hour.
const marker = "2026-09-10T00:00:00.000Z";
const hour = (n: number, minute = 0) => new Date(Date.parse(marker) + (n * 60 + minute) * 60_000).toISOString();
const pad = (n: number) => "x".repeat(n);

/** One run: its start, its work, its verdict, and the review of its pull request under the reviewer's own run id. */
function runRows(n: number, task = `W1-T${n}`) {
  const own = { run_id: `R${n}`, task_id: task };
  const pr = `https://github.com/o/r/pull/${n}`;
  return [
    { ts: hour(n), step: "run.start", ...own },
    { ts: hour(n, 10), step: "implement.done", num_turns: 7, cost_usd: 1, pad: pad(300), ...own },
    { ts: hour(n, 20), step: "verdict", verdict: "failed", pr_url: pr, ...own },
    { ts: hour(n, 30), step: "review.posted", state: "failure", reasons: [`reason ${n}`], pr_url: pr, head_sha: "a", run_id: `review-PR${n}`, task_id: task },
  ];
}
/** The fleet's other rows, which are what fills the budget. */
const noise = (n: number, size = 2_000) => ({ ts: hour(n, 40), step: "sweep.disposed", task_id: `W1-T${n}`, run_id: "DAEMON", pad: pad(size) });

function history(t: TestContext, count: number, tasks: Record<number, string> = {}, live: Array<Record<string, unknown>> = [
  { ts: hour(count + 1), step: "live", pad: pad(500) },
]) {
  const at = Array.from({ length: count }, (_, i) => i + 1);
  return writeLedger(live, {
    scope: t,
    rotations: [
      { at: hour(-1), rows: [{ ts: hour(-1), step: "before-the-marker", pad: pad(2_000) }] },
      ...at.map((n) => ({ at: hour(n, 59), gz: n % 2 === 0, rows: [...runRows(n, tasks[n]), noise(n)] })),
    ],
  });
}
const windowed = { sinceTs: retroLedgerWindowSince(marker, 0), markerTs: marker };
const runIds = (ndjson: string) => gatherRuns(parseLedger(ndjson)).map((run) => run.runId);

test("W1-T20556 criterion 1: a truncated marker-scoped read pages oldest unread runs and defers the rest", async (t) => {
  const { dir } = history(t, 8);
  const maxBytes = 3_500;
  // CONTROL: the budget alone keeps the newest rows, so the runs the next pass consumes first are not among them.
  const newest = await readRetroLedgerNdjson(dir, { sinceTs: windowed.sinceTs, maxBytes });
  assert.equal(runIds(newest.ndjson).includes("R1"), false);
  assert.equal(newest.unreadRuns, undefined);

  const consumed: string[] = [];
  let markerTs = marker;
  for (let pass = 1; consumed.length < 8; pass++) {
    assert.ok(pass <= 8, `the marker stopped moving after ${consumed.join(", ")}`);
    const read = await readRetroLedgerNdjson(dir, { ...windowed, markerTs, maxBytes });
    const page = runIds(read.ndjson);
    assert.deepEqual(page, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `R${n}`).slice(consumed.length, consumed.length + page.length), "the page is the oldest unread runs");
    assert.equal(read.unreadRuns?.kept, page.length);
    assert.equal(read.unreadRuns?.deferred, 8 - consumed.length - page.length);
    assert.ok(Buffer.byteLength(read.ndjson, "utf8") <= maxBytes);
    const gather = buildGather({ ledgerNdjson: read.ndjson, learningsMd: "", sinceTs: markerTs });
    assert.equal(gather.byType.reduce((sum, row) => sum + row.runs * row.avgTurns, 0), 7 * page.length, "no consumed run lost its work rows");
    assert.deepEqual(gather.failedReviewFeedback.map((one) => one.runId), page, "each run keeps the review written under another run id");
    assert.equal(gather.consumedThroughTs, hour(consumed.length + page.length), "the marker stops at the page's last run");
    consumed.push(...page);
    markerTs = gather.consumedThroughTs!;
  }
  assert.deepEqual(consumed, ["R1", "R2", "R3", "R4", "R5", "R6", "R7", "R8"], "later passes consumed every deferred run once");
});

test("W1-T20556: a deferred run never counts as read because an earlier run has its task", async (t) => {
  const { dir } = history(t, 8, { 8: "W1-T1" });
  const read = await readRetroLedgerNdjson(dir, { ...windowed, maxBytes: 3_500 });
  const page = runIds(read.ndjson);
  assert.equal(page[0], "R1");
  assert.equal(page.includes("R8"), false);
  assert.equal(retroRunWindow(gatherRuns(parseLedger(read.ndjson)), marker).consumedThroughTs, hour(page.length));
});

test("W1-T20556: a deferred run's start row leaves with it, though it is among the newest rows", async (t) => {
  const { dir } = history(t, 8, {}, [runRows(9)[0]!, { ts: hour(9, 1), step: "newest" }]);
  const pageBytes = (await readRetroLedgerNdjson(dir, { ...windowed, maxBytes: 3_500 })).unreadRuns!.bytes;
  const read = await readRetroLedgerNdjson(dir, { ...windowed, maxBytes: pageBytes + 300 });
  assert.match(read.ndjson, /"step":"newest"/, "control: the budget had room for the newest rows");
  const page = runIds(read.ndjson);
  assert.equal(page.includes("R9"), false);
  assert.equal(read.unreadRuns?.deferred, 9 - page.length);
});

test("W1-T20556: unread runs leave room for the newest other rows, in time order, and the report says both", async (t) => {
  const { dir, path } = history(t, 4);
  const read = await readRetroLedgerNdjson(dir, { ...windowed, maxBytes: 7_500 });
  assert.deepEqual(read.unreadRuns && { ...read.unreadRuns, bytes: 0 }, { kept: 4, deferred: 0, rows: 16, bytes: 0 });
  const rows = parseLedger(read.ndjson);
  assert.deepEqual(rows.filter((one) => one.step === "sweep.disposed").map((one) => one.ts), [hour(4, 40)], "only the newest noise fits");
  assert.deepEqual(rows.map((one) => one.ts), rows.map((one) => one.ts).sort(), "rows stay oldest first");
  assert.equal(read.oldestKeptTs, hour(1));
  const logged: Array<Record<string, unknown>> = [];
  const warnings: string[] = [];
  reportRetroLedgerTruncation(read, { ledgerPath: path, runId: "RETRO-1", append: (_path, entry) => logged.push(entry), warn: (text) => warnings.push(text) });
  assert.equal(logged[0]!.unread_runs_kept, 4);
  assert.equal(logged[0]!.unread_runs_deferred, 0);
  assert.equal(logged[0]!.unread_run_rows, 16);
  assert.match(warnings[0]!, /Every row of the oldest 4 run\(s\) started after the marker was kept\./);
  assert.match(retroLedgerScopeNote({ ...read, unreadRuns: { kept: 4, deferred: 2, rows: 16, bytes: 1 } }), /2 newer run\(s\) wait for a later pass/);
});

test("W1-T20556: only the runs one pass consumes are kept whole, and the rest still count as waiting", async (t) => {
  const { dir } = history(t, 8);
  const read = await readRetroLedgerNdjson(dir, { ...windowed, maxBytes: 7_500, maxRuns: 2 });
  assert.deepEqual([read.unreadRuns?.kept, read.unreadRuns?.deferred, read.unreadRuns?.rows], [2, 0, 8]);
  const page = runIds(read.ndjson);
  assert.deepEqual(page.slice(0, 2), ["R1", "R2"]);
  assert.equal(page.at(-1), "R8", "the newest rows kept their room");
  const window = retroRunWindow(gatherRuns(parseLedger(read.ndjson)), marker, 2);
  assert.equal(window.consumedThroughTs, hour(2));
  assert.equal(window.runsDeferred, page.length - 2);
});

test("W1-T20556: a run larger than the whole budget is still kept, so the marker can move", async (t) => {
  const { dir } = history(t, 3);
  const read = await readRetroLedgerNdjson(dir, { ...windowed, maxRows: 2 });
  assert.deepEqual(runIds(read.ndjson), ["R1"]);
  assert.equal(read.unreadRuns?.deferred, 2);
});

test("W1-T20556: a read that fits, or has no usable marker, is the read it was", async (t) => {
  const { dir } = history(t, 4);
  const { ms: _whole, ...whole } = await readRetroLedgerNdjson(dir, windowed);
  const { ms: _plain, ...plainRead } = await readRetroLedgerNdjson(dir, { sinceTs: windowed.sinceTs });
  assert.deepEqual(whole, plainRead);
  const { ms: _cut, ...cut } = await readRetroLedgerNdjson(dir, { sinceTs: windowed.sinceTs, maxBytes: 3_500 });
  const { ms: _bad, ...bad } = await readRetroLedgerNdjson(dir, { sinceTs: windowed.sinceTs, markerTs: "not a time", maxBytes: 3_500 });
  assert.deepEqual(bad, cut);
});
