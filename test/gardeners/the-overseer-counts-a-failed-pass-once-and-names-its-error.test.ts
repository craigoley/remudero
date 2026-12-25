// W1-T18951: an alert said "6 failures" after three failed fix-lane passes and gave "garden.pass exited 1" as the error.
// Each failed pass writes its garden's own failure row and then the registry's `garden.pass` row; both were counted, and
// the newer row carries the error only in its stderr.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { overseerRowCut, productionGardenerOverseerPorts, runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { makeTempDir } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 25, 12);
type Row = Record<string, unknown>;
const row = (step: string, hoursAgo: number, extra: Row = {}): Row => ({ step, ts: fixedClock(NOW - hoursAgo * HOUR).iso(), ...extra });
const ERROR = "GardenPassError: garden fix-lane pass failed: fix-lane.gardener_failed: gh api graphql refused: token_expired";
const STDERR = `[gh] a retry\n${ERROR}\n    at runPass (/app/dist/run-task.js:1:1)\n    at Error handling (/app/dist/run-task.js:2:1)\n`;
/** One failed pass that ran an hour: the garden's own row a minute before its end, and the registry's row at the end. */
const failedPass = (hoursAgo: number, extra: Row = {}): Row[] => [
  row("fix-lane.gardener_failed", hoursAgo + 1 / 60, { error: "the native row's own words" }),
  row("garden.pass", hoursAgo, { name: "fix-lane", exit: 1, executionMs: HOUR, stderr: STDERR, ...extra }),
];

/** A failure row its garden wrote outside any failed pass. */
const native = (hoursAgo: number) => row("fix-lane.gardener_failed", hoursAgo, { error: "boom" });

/** What the overseer first writes about the fix-lane garden, read from a ledger on disk as production reads it. */
function noticed(rows: Row[]): { failures: unknown; last_error: unknown } {
  const root = makeTempDir("overseer-counts-passes"), stateDir = join(root, "state"), log: Row[] = [];
  mkdirSync(stateDir);
  writeFileSync(join(stateDir, "ledger.ndjson"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const ports = productionGardenerOverseerPorts({ stateDir, repoRoot: root, owner: "o", repo: "r", fetch: () => ({}), log: () => {} });
  runGardenerOverseer({ stateDir, clock: fixedClock(NOW), readRows: ports.readRows, stateMtime: () => undefined, log: (step, extra) => log.push({ step, ...extra }) });
  const first = log.find((r) => r.step === "gardener_overseer.noticed" && r.gardener === "fix-lane");
  assert.ok(first, "the control: the overseer saw the failures");
  return { failures: first.failures, last_error: first.last_error };
}

test("W1-T18951 criterion 1: three failed passes that each wrote two failure rows count as three", () => {
  assert.equal(noticed([...failedPass(9), ...failedPass(6), ...failedPass(3)]).failures, 3);
  assert.equal(noticed([native(8), ...failedPass(3)]).failures, 2, "a row from before the failed pass began");
});

test("W1-T18951 criterion 2: the alert names the error in the pass's stderr, not only its exit code", () => {
  assert.equal(noticed(failedPass(3)).last_error, ERROR);
  assert.equal(noticed(failedPass(3, { stderr: "x\nTypeError: a is undefined\n    at f (a.js:1:1)\n" })).last_error, "TypeError: a is undefined");
  assert.equal(noticed(failedPass(3, { stderr: "killed\n" })).last_error, "killed");
  for (const stderr of [undefined, "\n"]) assert.equal(noticed(failedPass(3, { stderr })).last_error, "garden.pass exited 1");
});

test("W1-T18951 criterion 3: a failure row that no failed pass covers still counts on its own", () => {
  assert.equal(noticed([native(9), native(6)]).failures, 2, "a garden the registry wrote no row for");
  assert.equal(noticed([native(3.5), ...failedPass(3, { executionMs: null })]).failures, 3, "a pass that names no running time covers nothing");
});

test("W1-T18951 criterion 4: a kept row holds one line of its stderr, however long the output was", () => {
  const cut = overseerRowCut();
  assert.equal(cut(row("garden.pass", 1, { stderr: `${"noise\n".repeat(50_000)}${ERROR}\n` })).stderr, ERROR);
  assert.equal(String(cut(row("garden.pass", 1, { stderr: "y".repeat(9_000) })).stderr).length, 500);
  assert.equal("stderr" in cut(row("garden.pass", 1)), false);
});
