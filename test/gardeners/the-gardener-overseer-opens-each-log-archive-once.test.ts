/**
 * The gardener overseer opens each log archive once.
 *
 * Each pass runs in its own process and unpacked the fourteen days of archives it reads, hour after hour, to find the
 * same few rows in them. What it takes from an archive is now kept beside the archive.
 */
import assert from "node:assert/strict";
import { readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { fixedClock } from "#src/lib/clock.js";
import { overseerRowCut, productionGardenerOverseerPorts } from "#src/lib/gardener-overseer.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const STAMP = new Date(NOW);
const row = (step: string, hoursAgo: number, extra: Row = {}): Row =>
  ({ step, ts: new Date(NOW - hoursAgo * HOUR).toISOString(), run_id: `DAEMON-${hoursAgo}`, ...extra });
const at = (hoursAgo: number): string => new Date(NOW - hoursAgo * HOUR).toISOString();

const PASS = row("garden.pass", 9, { name: "scout", exit: 1, stderr: "noise\nTypeError: a is undefined\n    at f (a.js:1:1)\n", host: "unread" });
const QUIET = row("flow.credit_lookup", 8, { reason: "the lookup is unreadable", gardener_origin: { state: "linked", name: "flow" }, detail: 7 });
const CARD = row("fix-lane.scorecard", 7, { causes: 1, ladder: [{ cause: "settled", state: "draft", effect: "unread" }], priced: [{ key: "settled", hours: 3 }] });
/** Two rows that differ only in a field the overseer does not read: they are two rows. */
const TWINS = ["a", "b"].map((branch) => row("plan_pr.preflight_refused", 6, { lane: "flow", failures: [{ check: "lint" }], branch }));
const LIVE = row("garden.pass", 1, { name: "scout", exit: 0 });

const archives = (dir: string): string[] => readdirSync(dir).filter((name) => /^ledger\..+\.ndjson\.gz$/.test(name)).sort().map((name) => join(dir, name));
function settle(dir: string): void {
  for (const path of archives(dir)) utimesSync(path, STAMP, STAMP);
}
/** Same size, same time, unreadable bytes: a read that opens the archive now refuses the ledger. */
function scramble(dir: string): void {
  for (const path of archives(dir)) writeFileSync(path, Buffer.alloc(statSync(path).size, 0x2a));
  settle(dir);
}
/** What a pass in a process of its own reads. */
const read = (dir: string): Row[] => productionGardenerOverseerPorts({ stateDir: dir, repoRoot: dir, owner: "o", repo: "r",
  clock: fixedClock(NOW), fetch: () => ({}), log: () => {} }).readRows();

function ledger(t: TestContext, live: Row[], archived: Row[]): string {
  const { dir } = ownedFixtureDir(t, "overseer-archives");
  writeLedger(live, { dir, rotations: [{ at: at(5), gz: true, rows: archived }] });
  settle(dir);
  return dir;
}

test("the gardener overseer opens each log archive once, and reads the same rows from what it kept", (t) => {
  const noise = row("ci.polling", 6);
  // As after a rotation, the live file still holds one archived row, and the archive holds one row twice.
  const dir = ledger(t, [CARD, LIVE], [PASS, QUIET, noise, CARD, ...TWINS, PASS]);
  const cut = overseerRowCut();
  const whole = [PASS, QUIET, CARD, ...TWINS, LIVE].map(cut);
  assert.deepEqual(read(dir), whole);
  scramble(dir);
  assert.deepEqual(read(dir), whole);
});

test("an archive that changed is read again, and one that cannot be read still refuses the pass", (t) => {
  const dir = ledger(t, [LIVE], [PASS]);
  assert.equal(read(dir).length, 2);
  writeLedger([LIVE], { dir, rotations: [{ at: at(5), gz: true, rows: [PASS, QUIET] }] });
  assert.equal(read(dir).length, 3);
  writeFileSync(archives(dir)[0]!, "not an archive");
  assert.throws(() => read(dir), /incomplete: 1 file/);
});

test("the rows a pass takes from what was kept hold one copy of each cause name", (t) => {
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;
  const heapAfterGc = (): number => { collect(); collect(); return process.memoryUsage().heapUsed; };
  const name = "commit-refused: a refused line of the change\n".repeat(4_000), passes = 20;
  const dir = ledger(t, [], Array.from({ length: passes }, (_, i) => [
    row("fixlane.report", 9 - i / 10, { class: name, hours: i }),
    row("fix-lane.scorecard", 9 - i / 10, { ladder: [{ cause: name }], priced: [{ key: name, hours: i }, { cause: { kind: "check", name }, minutes: i }] }),
  ]).flat());
  read(dir);
  scramble(dir);
  const held = { rows: read(dir) };
  assert.equal(held.rows.filter((r) => JSON.stringify(r).includes(JSON.stringify(name))).length, 2 * passes, "the control: every row still names it whole");
  const withRows = heapAfterGc();
  held.rows = [];
  const freed = withRows - heapAfterGc();
  assert.ok(freed < 5 * name.length, `${passes} passes name one cause of ${name.length} characters in four places each, and their rows held ${freed} bytes`);
});

test("what the overseer takes from a row is what the rows kept beside the archives hold", () => {
  const cut = overseerRowCut();
  const said = "a change here needs a new OVERSEER_CUT_VERSION in src/lib/gardener-overseer.ts, or passes go on reading rows cut the old way";
  assert.deepEqual(cut(PASS), { step: "garden.pass", ts: PASS.ts, name: "scout", exit: 1, stderr: "TypeError: a is undefined" }, said);
  assert.deepEqual(cut(CARD), { step: "fix-lane.scorecard", ts: CARD.ts, causes: 1, ladder: [{ cause: "settled", state: "draft" }], priced: [{ key: "settled", hours: 3 }] }, said);
  assert.deepEqual(cut(QUIET), { step: "flow.credit_lookup", ts: QUIET.ts, reason: "the lookup is unreadable", gardener_origin: QUIET.gardener_origin,
    quiet: { same: '{"reason":"the lookup is unreadable","detail":#}', shown: "the lookup is unreadable" } }, said);
});
