// The daemon asks on every pass whether to compact the ledger. On the host 472 of a day's 611 answers were "wait", yet
// each one opened every gzip archive to learn what a pass would select, which only a check about to fire can use.
import assert from "node:assert/strict";
import * as nodeFs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { compactedArchiveName } from "#src/lib/ledger.js";
import { DEFAULT_LEDGER_COMPACTION_TRIGGER } from "#src/lib/ledger-compaction-rung.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildLedgerCompactionDaemonHooks } from "#test/helpers/run-task-test.js";

const NOW = Date.parse("2026-12-13T12:00:00.000Z");
const MINUTE = 60_000;

/** A state directory over the byte bound, with two old gzip archives and a pass that last fired a minute before `NOW`. */
function waitingRoot(t: TestContext): string {
  const { dir: root } = ownedFixtureDir(t, "compaction-wait");
  const stateDir = join(root, "state");
  const row = (ts: string, step: string): Record<string, unknown> => ({ ts, run_id: "run-1", task_id: "W1-T1", step });
  writeLedger([row(new Date(NOW - MINUTE).toISOString(), "ledger_compaction.fired")], { dir: stateDir, rotations: [
    { at: "2026-12-03T20:10:00.000Z", rows: [row("2026-12-03T20:00:00.000Z", "run.start")], gz: true },
    { at: "2026-12-03T21:10:00.000Z", rows: [row("2026-12-03T21:00:00.000Z", "run.start")], gz: true },
  ] });
  const recent = join(stateDir, compactedArchiveName("2026-12-13T11:40:00.000Z").replace(/\.gz$/, ""));
  nodeFs.writeFileSync(recent, "");
  nodeFs.truncateSync(recent, DEFAULT_LEDGER_COMPACTION_TRIGGER.maxArchiveBytes + 1);
  return root;
}

/** The archives under `root` that `work` opened. */
function archivesOpened(t: TestContext, root: string, work: () => void): string[] {
  const opened: string[] = [];
  const fs = process.getBuiltinModule("node:fs");
  const real = fs.openSync;
  const watched = t.mock.method(fs, "openSync", (...args: Parameters<typeof real>) => {
    const path = String(args[0]);
    if (dirname(path) === join(root, "state") && path.endsWith(".gz")) opened.push(path);
    return real(...args);
  });
  syncBuiltinESMExports();
  try {
    work();
  } finally {
    watched.mock.restore();
    syncBuiltinESMExports();
  }
  return opened;
}

test("a compaction check that waits out its interval opens no archive", (t) => {
  const root = waitingRoot(t);
  const config = { root } as Config;
  const waiting = buildLedgerCompactionDaemonHooks({ config, clock: fixedClock(NOW) });
  const opened = archivesOpened(t, root, () => {
    const decision = waiting.checkLedgerCompaction();
    assert.equal(decision.fire, false);
    assert.match(decision.reason, /but throttled/);
  });
  assert.deepEqual(opened, []);

  const due = buildLedgerCompactionDaemonHooks({ config, clock: fixedClock(NOW + 60 * MINUTE) });
  const read = archivesOpened(t, root, () => assert.equal(due.checkLedgerCompaction().fire, true));
  assert.equal(read.length, 2, "positive control: a check about to fire reads both archives");
});
