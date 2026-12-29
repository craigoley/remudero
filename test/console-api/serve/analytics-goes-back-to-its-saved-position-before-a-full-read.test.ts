/**
 * MEASURED 2026-12-27 on core: at 11:08Z the log rotated during an analytics refresh, so the position in memory was
 * refused, and serve began to read all 560 archives again beside a usable position on disk. The two servers that
 * started later could use that one and still went on with the unfinished read, whose saved part was its first minute.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import * as analytics from "#src/lib/analytics-route.js";
import { clockFromMillisFn, fixedClock } from "#src/lib/clock.js";

const CHECKPOINT = ".analytics-console-v1.checkpoint.json";
const PROGRESS = ".analytics-console-v1.progress.json";
const start = Date.parse("2026-10-06T21:00:00.000Z");

const row = (verb: string, ts: string): string => `${JSON.stringify({ ts, task_id: "CLI", run_id: `CLI-${verb}`, step: "cli.invoked", verb })}\n`;

function rotation(dir: string, hour: number, verb: string): void {
  const at = String(hour).padStart(2, "0");
  writeFileSync(join(dir, `ledger.2026-10-06T${at}-00-00-000Z.ndjson.gz`), gzipSync(row(verb, `2026-10-06T${at}:00:00.000Z`)));
}

function corpus(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-analytics-saved-position-"));
  ["alpha", "bravo", "charlie"].forEach((verb, index) => rotation(dir, 1 + index, verb));
  writeFileSync(join(dir, "ledger.ndjson"), row("live", "2026-10-06T04:00:00.000Z"));
  return dir;
}

function engineOver(dir: string) {
  let nowMs = start;
  const clock = clockFromMillisFn(() => nowMs);
  const engine = analytics.createAnalyticsRefreshEngine(dir, clock,
    (stateDir, at, signal, prior, scan) => analytics.scanAnalyticsLedger(stateDir, at, signal, prior, { ...scan }));
  return {
    engine,
    /** One refresh a minute on, inside the hour that holds back the next save; `budgetMs` below zero stops after one archive. */
    refresh: (budgetMs = 60_000) => {
      nowMs += 60_000;
      return engine.refresh(new AbortController().signal, nowMs + budgetMs);
    },
  };
}

/** The live log's own bytes change under the position in memory, as a rotation during a refresh leaves it. */
function refuseTheHeldPosition(dir: string): void {
  const live = join(dir, "ledger.ndjson");
  const held = readFileSync(live, "utf8").split("\n")
    .filter((line) => line.length > 0 && !line.includes('"step":"analytics.checkpoint_written"'))
    .join("\n") + "\n";
  const cut = held.lastIndexOf("\n", held.length - 2) + 1;
  rotation(dir, 6, "echo");
  writeFileSync(live, `${held.slice(0, cut)}${row("later", "2026-10-06T07:00:00.000Z")}`);
}

async function sameAsFromNothing(dir: string, outcome: analytics.AnalyticsRefreshOutcome): Promise<void> {
  assert.equal(outcome.kind, "snapshot");
  if (outcome.kind !== "snapshot") return;
  const scratch = await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, fixedClock(Date.parse(outcome.snapshot.asOf!)));
  assert.deepEqual(outcome.snapshot, scratch.snapshot, "the same figures as a read from nothing");
}

test("W1-T19413: a refused position in memory gives way to the saved one", async () => {
  const dir = corpus();
  const { engine, refresh } = engineOver(dir);
  await refresh();
  const saved = readFileSync(join(dir, CHECKPOINT), "utf8");
  rotation(dir, 5, "delta");
  appendFileSync(join(dir, "ledger.ndjson"), row("newest", "2026-10-06T05:30:00.000Z"));
  await refresh();
  assert.equal(readFileSync(join(dir, CHECKPOINT), "utf8"), saved, "control: the newer position is in memory only");

  refuseTheHeldPosition(dir);
  const outcome = await refresh();
  assert.deepEqual([outcome.scan?.mode, outcome.scan?.reason, outcome.scan?.rotationsRead], ["resume", "live-rotation-unreconciled", 2],
    "it reads the two archives since the saved position, and names why");
  await sameAsFromNothing(dir, outcome);
  const next = await refresh();
  assert.deepEqual([next.scan?.mode, next.scan?.reason, next.scan?.rotationsRead], ["resume", undefined, 0], "the next one is an ordinary refresh");
  engine.flush();
  assert.notEqual(readFileSync(join(dir, CHECKPOINT), "utf8"), saved, "and its position is the one a stop saves");
});

test("W1-T19413: a stop does not save a refused position over the usable one", async () => {
  const dir = corpus();
  const { engine, refresh } = engineOver(dir);
  await refresh();
  const saved = readFileSync(join(dir, CHECKPOINT), "utf8");
  rotation(dir, 5, "delta");
  appendFileSync(join(dir, "ledger.ndjson"), row("newest", "2026-10-06T05:30:00.000Z"));
  await refresh();
  refuseTheHeldPosition(dir);
  assert.equal((await refresh(-1)).kind, "partial", "control: the refresh stops after one archive");
  engine.flush();
  assert.equal(readFileSync(join(dir, CHECKPOINT), "utf8"), saved);
});

test("W1-T19413: a starting serve takes the position with the least left to read", async () => {
  const dir = corpus();
  const unfinished = (await analytics.scanAnalyticsLedger(dir, fixedClock(start), undefined, undefined, { yieldAtMs: 0 })) as { progress: analytics.AnalyticsResumePoint };
  await engineOver(dir).refresh();
  writeFileSync(join(dir, PROGRESS), JSON.stringify(unfinished.progress));
  rotation(dir, 5, "delta");
  const outcome = await engineOver(dir).refresh();
  assert.deepEqual([outcome.scan?.mode, outcome.scan?.rotationsRead], ["resume", 1], "the finished position, not the unfinished read's first archive");
  await sameAsFromNothing(dir, outcome);
});

test("W1-T19413: an unfinished read that is further than the saved position goes on", async () => {
  const dir = corpus();
  await engineOver(dir).refresh();
  const prior = JSON.parse(readFileSync(join(dir, CHECKPOINT), "utf8")) as analytics.AnalyticsCheckpoint;
  rotation(dir, 5, "delta");
  rotation(dir, 6, "echo");
  const unfinished = (await analytics.scanAnalyticsLedger(dir, fixedClock(start), undefined, prior, { yieldAtMs: 0 })) as { progress: analytics.AnalyticsResumePoint };
  writeFileSync(join(dir, PROGRESS), JSON.stringify(unfinished.progress));
  const outcome = await engineOver(dir).refresh();
  assert.deepEqual([outcome.scan?.mode, outcome.scan?.rotationsRead], ["continue", 1]);
  await sameAsFromNothing(dir, outcome);
});

test("W1-T19413: with the saved position refused too, one full read goes on without asking the disk again", async () => {
  const dir = corpus();
  const { engine, refresh } = engineOver(dir);
  await refresh();
  refuseTheHeldPosition(dir);
  const asked: number[] = [];
  const first = await refresh(-1);
  assert.deepEqual([first.kind, first.scan?.mode, first.scan?.reason], ["partial", "full", "live-rotation-unreconciled"]);
  let nowMs = start + 600_000;
  const second = await analytics.createAnalyticsRefreshEngine(dir, clockFromMillisFn(() => nowMs), (stateDir, at, signal, prior, scan) =>
    analytics.scanAnalyticsLedger(stateDir, at, signal, prior, { ...scan, savedCheckpoint: () => {
      const saved = scan?.savedCheckpoint?.();
      if (saved !== undefined) asked.push(nowMs);
      return saved;
    } })).refresh(new AbortController().signal, (nowMs += 1) + 60_000);
  assert.equal(second.scan?.mode, "continue");
  assert.deepEqual(asked, [], "the position it holds is the one on disk");
  await sameAsFromNothing(dir, second);
  engine.shed();
});
