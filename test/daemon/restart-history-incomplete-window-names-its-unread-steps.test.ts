// W1-T15807: an incomplete restart-history read named only the unread files, so the refusal could not be attributed to a window.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { readRestartHistoryLines, RESTART_HISTORY_STEPS, RESTART_HISTORY_WINDOW_MS } from "#src/lib/daemon.js";
import type { LedgerRotationHook } from "#src/lib/ledger-union.js";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const EXTRA = ["ops.example_refreshed"];
/** Every archive parsed from disk, so a damaged one is read and refused. */
const fromDisk: LedgerRotationHook = (_entry, parse) => parse();
const row = (at: string, step: string, extra: Record<string, unknown> = {}): string => JSON.stringify({ ts: `2026-11-24T${at}.000Z`, step, ...extra });

function ledger(t: TestContext): { dir: string; archive: string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1t15807-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, "ledger.2026-11-24T09-00-00-000Z.ndjson.gz");
  writeFileSync(archive, gzipSync([row("08:00:00", "run.start", { run_id: "R1", task_id: "A" }), row("08:00:01", "daemon.tick"),
    row("08:00:02", EXTRA[0]!), row("08:00:03", "verdict", { run_id: "R1" })].join("\n") + "\n"));
  writeFileSync(join(dir, "ledger.ndjson"), [row("11:00:00", "run.start", { run_id: "R2", task_id: "B" }), row("11:00:01", "daemon.tick"),
    row("11:00:02", "verdict", { run_id: "R2" })].join("\n") + "\n");
  return { dir, archive };
}

test("W1-T15807 criterion 1: an incomplete restart-history window refusal names its window start and step set", (t) => {
  const { dir, archive } = ledger(t);
  writeFileSync(archive, "damaged");
  let message = "";
  try { readRestartHistoryLines(dir, NOW, fromDisk, EXTRA); } catch (error) { message = (error as Error).message; }
  assert.match(message, /^restart history unreadable: /, "control: the read refused");
  assert.ok(message.includes(archive), "the unread file is still named");
  assert.ok(message.includes(`window start ${new Date(NOW - RESTART_HISTORY_WINDOW_MS).toISOString()}`), message);
  for (const step of [...RESTART_HISTORY_STEPS, ...EXTRA]) assert.ok(message.includes(step), `names step ${step}`);
  assert.ok(message.includes("steps run.start, verdict,"), "the step set is listed in the order it was asked for");
  // The refusal names the steps this read asked for, not a longer or shorter list.
  const plain = (): void => { readRestartHistoryLines(dir, NOW, fromDisk); };
  assert.throws(plain, (error: Error) => !error.message.includes(EXTRA[0]!));
});

test("W1-T15807 criterion 2: a complete restart-history window returns the same rows in the same order", (t) => {
  const { dir } = ledger(t);
  const lines = readRestartHistoryLines(dir, NOW, fromDisk, EXTRA);
  assert.deepEqual(lines.map((line) => (JSON.parse(line) as { ts: string; step: string }).step),
    ["run.start", EXTRA[0], "verdict", "run.start", "verdict"]);
  assert.deepEqual(lines.map((line) => (JSON.parse(line) as { ts: string }).ts.slice(11, 19)),
    ["08:00:00", "08:00:02", "08:00:03", "11:00:00", "11:00:02"]);
  assert.deepEqual(readRestartHistoryLines(dir, NOW, undefined, EXTRA), lines, "a kept-rows read agrees with a read from disk");
});
