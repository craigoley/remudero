import assert from "node:assert/strict";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";
import { readHandoffRows } from "#src/lib/fleet-lane.js";
import { hostAlarmRowReaders } from "#src/lib/host-alarm-rows.js";
import { ACR_LOGIN_FAILED_STEP, BACKUP_FAILED_STEP } from "#src/lib/host-resource-gardener.js";
import { createThreadEventSync } from "#src/lib/inbox-responder.js";
import { EMERGENCY_STOP_ISSUED_LEDGER_STEP } from "#src/lib/ledger.js";
import { ledgerLineDigests, ledgerRotationEntries, readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { emergencyStopRows, prewarmOperatorAgentReads } from "#src/lib/operator-agent.js";
import { OPS_PR_RED_STALLED_STEP, OPS_PR_WATCH_UNREADABLE_STEP, readOpsPullRequestWatchLines } from "#src/lib/ops-pr-watch.js";
import { attentionLedgerMemo, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { readWipeTestPairRowsAsync, WIPE_TEST_PAIR_STEP } from "#src/lib/wipe-test.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// W1-T18008: on 2026-12-22 the core host unpacked about 900 GiB of finished ledger archives in six hours. Most of it was
// a few readers that opened all ~509 archives once per process, for a few rare rows, and forgot them at the next restart.

type Row = Record<string, unknown>;

const HOUR = 60 * 60_000;
const start = Math.floor((Date.now() - 24 * HOUR) / 1_000) * 1_000;
const iso = (hours: number): string => new Date(start + hours * HOUR).toISOString();
const REPOSITORY = "test/remudero";
const PROPOSAL = "verify-human:W1-T900";

const wanted = (hours: number, n: number): Row[] => [
  { ts: iso(hours), run_id: `a${n}`, task_id: "DAEMON", step: OPS_PR_RED_STALLED_STEP, pr_number: n, head_sha: `h${n}` },
  { ts: iso(hours), run_id: `b${n}`, task_id: "DAEMON", step: WIPE_TEST_PAIR_STEP, pair: n },
  { ts: iso(hours), run_id: `c${n}`, task_id: "W1-T900", step: "ratify.approved", released: "verify-human" },
  { ts: iso(hours), run_id: `d${n}`, task_id: PROPOSAL, step: "panel.proposal_declined", proposal_id: PROPOSAL, reason: `reason ${n}` },
  { ts: iso(hours), run_id: `e${n}`, task_id: "HOST", step: BACKUP_FAILED_STEP, host: "azure" },
  { ts: iso(hours), run_id: `f${n}`, task_id: "HOST", step: ACR_LOGIN_FAILED_STEP, host: "azure" },
  { ts: iso(hours), run_id: `g${n}`, task_id: "PANEL", step: EMERGENCY_STOP_ISSUED_LEDGER_STEP, stop_id: `s${n}` },
  ...[1, 2, 3].map((m) => ({ ts: iso(hours), run_id: `h${n}${m}`, task_id: "daemon", repository: REPOSITORY,
    step: "dispatch.host_headroom.recovered", duration_ms: m * 60_000 })),
];
const filler = (hours: number): Row[] => Array.from({ length: 40 }, (_, i) => ({ ts: iso(hours), run_id: `z${i}`, task_id: "W1-T1", step: "run.start" }));

/** Archives keep whole-second times, so a copy or a rewrite can carry the same one. */
const setTime = (path: string, seconds = start / 1_000): void => utimesSync(path, seconds, seconds);
const archivesOf = (dir: string): string[] => ledgerRotationEntries(readdirSync(dir), dir).map((entry) => entry.path);

function ledger(t: TestContext): string {
  const { dir } = writeLedger(wanted(3, 3), { scope: t, rotations: [
    { at: iso(1), gz: true, rows: [...filler(0), ...wanted(0, 1)] },
    { at: iso(2), gz: true, rows: [...filler(1), ...wanted(1, 2)] },
  ] });
  writeFileSync(join(dir, "inbox-proposals.json"), JSON.stringify({ proposals: [{ id: PROPOSAL, summary: "needs a person", evidenceAnchors: [] }] }));
  for (const path of archivesOf(dir)) setTime(path);
  return dir;
}

/** The state directory as a restarted process finds it: a new path, so nothing this process remembers answers for it. */
function restarted(t: TestContext, dir: string): string {
  const next = join(ownedFixtureDir(t, "restarted").dir, "state");
  cpSync(dir, next, { recursive: true, preserveTimestamps: true });
  rmSync(join(next, "threads"), { recursive: true, force: true });
  for (const path of archivesOf(next)) setTime(path);
  return next;
}

/** Archives that can no longer be unpacked but look untouched: a reader that opens one loses its rows. */
function spoilArchives(dir: string): void {
  for (const path of archivesOf(dir)) {
    writeFileSync(path, Buffer.alloc(statSync(path).size, 0x2e));
    setTime(path);
  }
}

const readers: Record<string, (dir: string) => Promise<unknown>> = {
  "ops pull request watch": async (dir) => { const read = await readOpsPullRequestWatchLines(dir); return { ok: read.ok, lines: read.rawLines }; },
  "wipe-test pairs": readWipeTestPairRowsAsync,
  "fleet lane hand-offs": async (dir) => readHandoffRows(join(dir, "ledger.ndjson"), iso(-1), ["ratify.approved"]),
  "thread events": async (dir) => createThreadEventSync({ ledgerPath: join(dir, "ledger.ndjson"), threadStorePath: join(dir, "threads", "t.ndjson") }).backfill(),
  "backup alarm": async (dir) => (await hostAlarmRowReaders(dir).readBackupRows(undefined)).rawLines,
  "registry login alarm": async (dir) => (await hostAlarmRowReaders(dir).readAcrLoginRows(undefined)).rawLines,
  "host headroom page": async (dir) => {
    const page = createHostHeadroomPage({ repository: REPOSITORY, ledgerPath: join(dir, "ledger.ndjson") });
    await page.load(Date.now());
    return page.loaded();
  },
  "operator agent rows": async (dir) => {
    await prewarmOperatorAgentReads(join(dir, "ledger.ndjson"));
    return emergencyStopRows(join(dir, "ledger.ndjson"));
  },
  "Inbox attention": async (dir) => {
    const memo = attentionLedgerMemo({ ledgerPath: join(dir, "ledger.ndjson") } as PanelGraphDeps);
    const entries = ledgerRotationEntries(readdirSync(dir), dir);
    await memo.load(entries);
    const pass = memo.pass();
    return entries.map((entry) => pass.rotationRecords(entry, () => { throw new Error("the archive was opened"); }).rows);
  },
};

for (const [name, read] of Object.entries(readers)) {
  test(`W1-T18008 criterion 1: after a restart no seen archive is opened and the answer is the same: ${name}`, async (t) => {
    const dir = ledger(t);
    const first = await read(dir);
    assert.ok(first === true || (typeof first === "number" ? first > 3 : JSON.stringify(first).length > 150), `the first read answers from both archives: ${JSON.stringify(first)}`);
    const next = restarted(t, dir);
    spoilArchives(next);
    assert.deepEqual(await read(next), first);
  });

  test(`W1-T18008 criterion 2: a rewritten, new or removed archive is answered from what is there now: ${name}`, async (t) => {
    const dir = ledger(t);
    await read(dir);
    // As compaction does: one archive is rewritten under its own name, one is removed and one is new.
    const next = restarted(t, dir);
    const [oldest, newest] = archivesOf(next) as [string, string];
    writeFileSync(oldest, gzipSync([...filler(0), ...wanted(0, 7)].map((row) => JSON.stringify(row)).join("\n") + "\n"));
    setTime(oldest, start / 1_000 + 60);
    rmSync(newest);
    const added = join(next, "ledger." + iso(2.5).replace(/[:.]/g, "-") + ".ndjson.gz");
    writeFileSync(added, gzipSync(wanted(2, 8).map((row) => JSON.stringify(row)).join("\n") + "\n"));
    // The same files with nothing saved give the true answer.
    const plain = restarted(t, next);
    rmSync(join(plain, "cache"), { recursive: true, force: true });
    utimesSync(join(plain, oldest.slice(next.length + 1)), start / 1_000 + 60, start / 1_000 + 60);
    assert.deepEqual(await read(next), await read(plain));
  });

  test(`W1-T18008 criterion 3: a missing, damaged or half-written saved file means a read of the archive: ${name}`, async (t) => {
    const dir = ledger(t);
    const first = await read(dir);
    const saved = join("cache", "rotation-digests");
    const files = readdirSync(join(dir, saved), { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".json"));
    assert.ok(files.length >= 2, "one saved file per archive");
    for (const spoil of [
      (path: string) => rmSync(path),
      (path: string) => writeFileSync(path, "not json"),
      (path: string) => writeFileSync(path, readFileSync(path).subarray(0, 60)),
      (path: string) => writeFileSync(path, "{}"),
    ]) {
      const next = restarted(t, dir);
      for (const file of files) spoil(join(next, saved, file));
      assert.deepEqual(await read(next), first);
    }
  });
}

test("W1-T18008 criterion 4: a reader that asks for a new kind of row reads each old archive again, once", async (t) => {
  const dir = ledger(t);
  const lines = async (at: string, steps: string[]) => {
    const rotationLines = ledgerLineDigests(at, { holder: "ops-pr-watch", version: "1", steps });
    const read = await readLedgerUnionRawLinesAsync(at, { step: steps, refuseIncomplete: true, rotationLines });
    return { read: read.rawLines, ...rotationLines.counts() };
  };
  const watch = [OPS_PR_RED_STALLED_STEP, OPS_PR_WATCH_UNREADABLE_STEP];
  assert.equal((await lines(dir, watch)).parsed, 2);
  const wider = await lines(dir, [...watch, WIPE_TEST_PAIR_STEP]);
  assert.deepEqual([wider.parsed, wider.hits, wider.read.length], [2, 0, 6], "both archives are read again for the new step");
  const again = await lines(dir, [...watch, WIPE_TEST_PAIR_STEP]);
  assert.deepEqual([again.parsed, again.hits], [0, 2]);
  assert.deepEqual(again.read, wider.read);
});

test("W1-T18008: a stored read answers only the steps asked, and refuses a step or a pattern the store cannot serve", async (t) => {
  const dir = ledger(t);
  const rotationLines = ledgerLineDigests(dir, { holder: "narrow", version: "1", steps: [OPS_PR_RED_STALLED_STEP, WIPE_TEST_PAIR_STEP] });
  for (const pass of ["read", "stored"]) {
    const read = await readLedgerUnionRawLinesAsync(dir, { step: WIPE_TEST_PAIR_STEP, keep: (line) => !line.includes("\"pair\":2"), rotationLines });
    assert.deepEqual(read.rawLines.map((line) => (JSON.parse(line) as Row).pair), [1, 3], pass);
  }
  await assert.rejects(readLedgerUnionRawLinesAsync(dir, { step: "run.start", rotationLines }), /must hold every step/);
  await assert.rejects(readLedgerUnionRawLinesAsync(dir, { rotationLines }), /must hold every step/);
  await assert.rejects(readLedgerUnionRawLinesAsync(dir, { step: WIPE_TEST_PAIR_STEP, pattern: /pair/, rotationLines }), /cannot serve a pattern/);
});

test("W1-T18008: an archive that cannot be read whole is reported unread and nothing is saved for it", async (t) => {
  const dir = ledger(t);
  const [oldest] = archivesOf(dir) as [string];
  writeFileSync(oldest, readFileSync(oldest).subarray(0, statSync(oldest).size - 20));
  const read = await readOpsPullRequestWatchLines(dir);
  assert.deepEqual([read.ok, read.unread, read.rawLines], [false, [oldest], []]);
  const saved = join(dir, "cache", "rotation-digests", "ops-pr-watch");
  assert.ok(existsSync(dirname(saved)));
  assert.equal(readdirSync(saved).length, 1, "only the whole archive has a saved file");
});
