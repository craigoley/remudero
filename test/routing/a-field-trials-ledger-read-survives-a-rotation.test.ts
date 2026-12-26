/**
 * W1-T16361 — a field-trials ledger read survives a rotation during the pass.
 *
 * A rotation can list an archive and take it away before the union opens it. The read retries once from a fresh listing;
 * only a source the retry also leaves unread is partial, and it names what it could not read.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readFieldTrialsLedger } from "#src/lib/field-trials-flow.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-08T06:00:00.000Z");
const ARCHIVE = "ledger.2026-12-07T09-39-45-830Z.ndjson.gz";
const row = (n: number) => JSON.stringify({ step: "review.posted", ts: `2026-12-08T0${n}:00:00.000Z`, run_id: `r-${n}`, pr_url: `u-${n}` });

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16361-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "ledger.ndjson"), `${row(1)}\n${row(2)}\n`);
  // Not gzip: the union cannot read it, exactly as when a listed archive is gone before it is opened.
  writeFileSync(join(dir, ARCHIVE), "not a gzip stream");
  return dir;
}

test("W1-T16361 criterion 1: a rotated archive that vanishes during the read is retried once, and a clean retry reads as observed with every row", async (t) => {
  const dir = stateDir(t);
  let calls = 0;
  const read = await readFieldTrialsLedger(dir, NOW, new Set(), () => 0, (attempt) => {
    calls += 1;
    // The rotation finishes between the two reads: the listed archive is gone.
    if (attempt === 1) rmSync(join(dir, ARCHIVE));
  });
  assert.equal(calls, 2, "one retry");
  assert.deepEqual([read.state, read.reason, read.unreadSources, read.unreadArchives], ["observed", null, 0, undefined]);
  assert.equal(read.newestTs, "2026-12-08T02:00:00.000Z");
});

test("W1-T16361 criterion 2: invariant:partial-is-named — a source still unreadable after the retry reads as observed-partial with the unread archive named", async (t) => {
  const dir = stateDir(t);
  let calls = 0;
  const read = await readFieldTrialsLedger(dir, NOW, new Set(), () => 0, () => { calls += 1; });
  assert.equal(calls, 2, "retried once, never more");
  assert.deepEqual([read.state, read.reason, read.unreadSources, read.unreadArchives],
    ["observed-partial", "ledger-source-unreadable", 1, [ARCHIVE]]);
  // A clean first read is never retried.
  rmSync(join(dir, ARCHIVE));
  calls = 0;
  await readFieldTrialsLedger(dir, NOW, new Set(), () => 0, () => { calls += 1; });
  assert.equal(calls, 1);
  // The default reader takes the same path.
  assert.equal((await readFieldTrialsLedger(dir, NOW, new Set())).state, "observed");
});

/** Each read finds one listed archive unreadable, and `merge` runs after it, as compaction does during a long read. */
async function readWhileMerging(t: TestContext, merges: number, minutesPerRead: number) {
  const dir = stateDir(t);
  const archive = (n: number) => join(dir, ARCHIVE.replace("09-39", `09-4${n}`));
  let calls = 0;
  const read = await readFieldTrialsLedger(dir, NOW, new Set(), () => calls * minutesPerRead * 60_000, (attempt) => {
    calls = attempt;
    rmSync(attempt === 1 ? join(dir, ARCHIVE) : archive(attempt - 1), { force: true });
    if (attempt < merges) writeFileSync(archive(attempt), "not a gzip stream");
  });
  return { calls, read };
}

test("W1-T18979 criterion 1: a read starts over as long as a listed archive was merged away", async (t) => {
  const { calls, read } = await readWhileMerging(t, 3, 1);
  assert.equal(calls, 4, "three merges and one clean read");
  assert.deepEqual([read.state, read.unreadSources, read.newestTs], ["observed", 0, "2026-12-08T02:00:00.000Z"]);
});

test("W1-T18979 criterion 2: a read that started an hour ago stops and stays partial", async (t) => {
  const { calls, read } = await readWhileMerging(t, 9, 25);
  assert.equal(calls, 3, "50 minutes in it starts over and after 75 it stops");
  assert.deepEqual([read.state, read.reason, read.unreadSources], ["observed-partial", "ledger-source-unreadable", 1]);
});
