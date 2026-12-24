/**
 * W1-T18524: the job that closes finished asks completed no pass from 2026-12-20 09:27Z to 2026-12-23. It added up the
 * ledger rows of every registered ask and called its ledger incomplete past 512 KiB; on the host 3,995 asks came to
 * 545,452 bytes. The old asks it should close were the ones that stopped it, so it could not recover. No total counts now.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { readInboxGardenerLedger } from "#src/lib/inbox-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SCOPE = { repository: "craigoley/remudero", instance: "core", root: "/r" };
const NOW = Date.parse("2026-12-23T21:11:00.000Z");
/** The most the job used to accept: 512 KiB of rows, 4,096 rows, 8,192 asks. */
const OLD = { bytes: 512 * 1024, rows: 4096, asks: 8192 };
const askId = (i: number) => `verify-human:W1-T${String(i).padStart(5, "0")}`;
const line = (ask: string, step: string, i: number, reason = "") =>
  JSON.stringify({ ts: fixedClock(NOW - 86_400_000 + i * 100).iso(), run_id: "R1", step, task_id: ask, proposal_id: ask, reason });

function stateDir(t: TestContext, lines: string[]): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18524-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "state");
  mkdirSync(dir);
  writeFileSync(join(dir, "ledger.ndjson"), lines.join("\n") + "\n");
  return dir;
}
const read = (dir: string, asks: string[]) => readInboxGardenerLedger(dir, SCOPE, asks, fixedClock(NOW));
const last = (rows: Array<Record<string, any>>, ask: string) => rows.filter((r) => r.proposal_id === ask).map((r) => r.step);

test("W1-T18524 criterion 1: the size and number of the asks' rows no longer stop the clean-up", (t) => {
  // The host's shape: few rows, many bytes.
  const heavy = Array.from({ length: 1297 }, (_, i) => line(askId(i), "panel.proposal_declined", i, "x".repeat(400)));
  assert.ok(Buffer.byteLength(heavy.join("")) > OLD.bytes, "positive control: past the old size limit");
  const asks = heavy.map((_, i) => askId(i));
  const big = read(stateDir(t, heavy), asks);
  assert.deepEqual([big.state, big.rows.length], ["observed", 1297]);
  assert.deepEqual(last(big.rows, askId(1296)), ["panel.proposal_declined"], "the last ask's answer is there");

  // Many small rows.
  const steps = ["ratify.approved", "panel.proposal_declined", "panel.proposal_restored"];
  const many = Array.from({ length: OLD.rows + 2 }, (_, i) => line(askId(Math.floor(i / 3)), steps[i % 3]!, i));
  const count = read(stateDir(t, many), Array.from({ length: Math.ceil(many.length / 3) }, (_, i) => askId(i)));
  assert.deepEqual([count.state, count.rows.length], ["observed", many.length]);
});

test("W1-T18524 criterion 2: the number of open asks no longer stops the clean-up", (t) => {
  const asks = Array.from({ length: OLD.asks + 1 }, (_, i) => askId(i));
  const result = read(stateDir(t, [line(asks.at(-1)!, "panel.proposal_declined", 1)]), asks);
  assert.equal(result.state, "observed");
  assert.deepEqual(last(result.rows, asks.at(-1)!), ["panel.proposal_declined"], "an ask past the old limit is read like any other");
});

test("W1-T18524 criterion 3: a ledger that is not fully read still stops the clean-up", (t) => {
  const asks = [askId(1)];
  const dir = stateDir(t, [line(asks[0]!, "panel.proposal_declined", 1)]);
  assert.equal(read(dir, asks).state, "observed", "positive control");
  appendFileSync(join(dir, "ledger.ndjson"), line(asks[0]!, "panel.proposal_restored", 2).slice(0, 60));
  assert.equal(read(dir, asks).state, "partial", "a row still being written may be the operator's answer");
  assert.equal(readFileSync(join(dir, "ledger.ndjson"), "utf8").endsWith("\n"), false);

  const large = stateDir(t, [line(asks[0]!, "panel.proposal_restored", 1, "x".repeat(20 * 1024))]);
  assert.equal(read(large, asks).state, "partial", "a row past the size of one row is not read, so the source isn't whole");
});
