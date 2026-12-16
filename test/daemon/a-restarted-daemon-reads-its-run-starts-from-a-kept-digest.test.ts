/**
 * W1-T17139: a restarted daemon reads the last day's run starts from a kept digest.
 *
 * The tick's machine share needs the run.start rows of the trailing 24 hours. The memo of the ledger archives died
 * with the process, so on 2026-12-15 and 2026-12-16 the first pick of 21 daemon starts waited 14 to 304 s while the
 * day's archives (15 at one start) were unpacked again.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { gzipSync } from "node:zlib";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { MACHINE_SHARE_STEP } from "#src/lib/drain.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
const dirs: string[] = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function twoTaskPlan(): Plan {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17139-plan-`));
  dirs.push(dir);
  const file = join(dir, "tasks.yaml");
  const record = (id: string, extra: string) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  depends_on: []\n  verify: auto\n  status: queued\n  files: [src/${id}.ts]\n${extra}`;
  writeFileSync(file, record("W1-T1", "  priority: 1\n") + record("W1-T40", "  priority: 3\n  author_class: machine\n"));
  return loadPlan(file);
}

/** Run starts, `machine` of them by the machine task. Other rows around them, as a real archive has. */
const starts = (label: string, hoursAgo: number, machine: number, operator: number): Array<Record<string, unknown>> =>
  Array.from({ length: machine + operator }, (_, i) => [
    { ts: iso(NOW - hoursAgo * HOUR + i * 60_000), step: "run.start", task_id: i < machine ? "W1-T40" : "W1-T7", run_id: `${label}-${i}` },
    { ts: iso(NOW - hoursAgo * HOUR + i * 60_000), step: "cost.tick", run_id: `${label}-${i}`, note: "x".repeat(200) },
  ]).flat();

/** Two archives hold 1 machine start of 10. The live file holds none, so the archives alone decide the share. */
function ledgerDir() {
  const fixture = writeLedger([{ ts: iso(NOW - HOUR), step: "daemon.boot" }], {
    rotations: [
      { at: iso(NOW - 10 * HOUR), gz: true, rows: starts("older", 12, 1, 3) },
      { at: iso(NOW - 4 * HOUR), gz: true, rows: starts("newer", 6, 0, 6) },
    ],
  });
  dirs.push(fixture.dir);
  const archives = readdirSync(fixture.dir).filter((name) => name.endsWith(".gz")).sort().map((name) => join(fixture.dir, name));
  for (const path of archives) stamp(path, NOW - 3 * HOUR);
  return { dir: fixture.dir, live: readFileSync(fixture.path, "utf8").trim().split("\n"), archives };
}
const stamp = (path: string, ms: number) => utimesSync(path, ms / 1000, ms / 1000);

/** One daemon process: a new runDaemon call holds no memory of an earlier one's archives. */
async function startDaemon(ledger: { dir: string; live: string[] }) {
  const spawned: string[] = [];
  const rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  let polls = 0;
  await runDaemon(twoTaskPlan(), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    runOne: async (id) => { spawned.push(id); return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" }; },
    sleep: async () => {},
    checkStop: () => (++polls > 3 ? "test stop" : undefined),
    log: (step, extra = {}) => rows.push({ step, extra }),
    now: () => new Date(NOW),
    readLedgerLines: () => ledger.live,
    plainBackfill: { stateDir: ledger.dir, readProposals: () => [] },
  } as DaemonDeps, { headroomEnabled: false, max: 1 });
  const move = rows.find((row) => row.step === MACHINE_SHARE_STEP)?.extra;
  return {
    spawned, unreadable: rows.filter((row) => row.step === "dispatch.machine_share_unreadable").length,
    share: move && { machine: move.machine_starts, of: move.starts },
  };
}

/** Same size and time, other bytes: a reader that opens the archive fails, one that trusts its digest does not. */
function spoil(path: string): void {
  const { size, mtimeMs } = statSync(path);
  writeFileSync(path, Buffer.alloc(size, "x"));
  stamp(path, mtimeMs);
  assert.deepEqual([statSync(path).size, statSync(path).mtimeMs], [size, mtimeMs], "the archive looks unchanged");
}

const DECIDED = { spawned: ["W1-T40"], unreadable: 0, share: { machine: 1, of: 10 } };
const UNDECIDED = { spawned: ["W1-T1"], unreadable: 1, share: undefined };

test("W1-T17139 criterion 1: a restarted daemon decides the machine share without opening an archive an earlier one read", async () => {
  const ledger = ledgerDir();
  assert.deepEqual(await startDaemon(ledger), DECIDED, "the first start reads both archives");
  for (const path of ledger.archives) spoil(path);
  assert.deepEqual(await startDaemon(ledger), DECIDED, "the second start has the same starts and opened neither");

  const unread = ledgerDir();
  for (const path of unread.archives) spoil(path);
  assert.deepEqual(await startDaemon(unread), UNDECIDED, "positive control: a daemon that opens a spoiled archive says so");
});

test("W1-T17139 criterion 2: a changed archive or a damaged digest is read again, and an unreadable archive leaves the share undecided", async () => {
  const ledger = ledgerDir();
  assert.deepEqual(await startDaemon(ledger), DECIDED);
  const holders = readdirSync(join(ledger.dir, "cache", "rotation-digests"));
  assert.equal(holders.length, 1);
  const digests = join(ledger.dir, "cache", "rotation-digests", holders[0]!);
  const kept = JSON.parse(readFileSync(join(digests, readdirSync(digests).sort()[0]!), "utf8"));
  assert.deepEqual(kept.read.rows.map((row: { step: string }) => row.step), Array(4).fill("run.start"), "a digest keeps run starts only");

  writeFileSync(ledger.archives[1]!, gzipSync(starts("rewritten", 6, 1, 14).map((row) => JSON.stringify(row)).join("\n") + "\n"));
  stamp(ledger.archives[1]!, NOW - 2 * HOUR);
  assert.deepEqual(await startDaemon(ledger), { ...DECIDED, share: { machine: 2, of: 19 } }, "the rewritten archive's starts count");

  for (const name of readdirSync(digests)) writeFileSync(join(digests, name), '{"schema":1,"read":{"rows":[]');
  assert.deepEqual(await startDaemon(ledger), { ...DECIDED, share: { machine: 2, of: 19 } }, "damaged digests cost a read, not the starts");

  writeFileSync(ledger.archives[0]!, "not a gzip file");
  assert.deepEqual(await startDaemon(ledger), UNDECIDED, "its old digest does not answer for an archive that cannot be read");
});
