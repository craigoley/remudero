/**
 * W1-T18634 — A TASK START OPENS NO LEDGER ARCHIVE THAT AN EARLIER ONE READ FOR THE PAGES IT CLOSES.
 *
 * On 2026-12-24 the core daemon unpacked 44 GiB of finished archives in 4.2 hours for 18 marker rows of two weeks: every
 * task start read all archives that hold one. The real page functions run here over a scratch ledger and a fake gateway.
 */
import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import type { IssueGateway } from "#src/lib/escalate.js";
import { escalateClaimStallCleared, escalateNoTaskStarted, escalateNoTaskStartedCleared, escalateSreLaneUnresolvedCleared } from "#src/lib/escalation-catalogue.js";
import { ledgerRotationEntries } from "#src/lib/ledger-union.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;

const HOUR = 60 * 60_000;
const start = Math.floor((Date.now() - 24 * HOUR) / 1_000) * 1_000;
const iso = (hours: number): string => new Date(start + hours * HOUR).toISOString();
const url = (n: number): string => `https://github.com/o/r/issues/${n}`;
const STATE_ROOT = "/srv/state";

/** One open page of each kind, numbered from `n`. */
const pages = (hours: number, n: number): Row[] => [
  { ts: iso(hours), run_id: `a${n}`, task_id: "daemon", step: "dispatch.no_start.escalated", issue_url: url(n), delivered: true },
  { ts: iso(hours), run_id: `b${n}`, task_id: "daemon", step: "dispatch.claim_stall.escalated", issue_url: url(n + 1), delivered: true },
  { ts: iso(hours), run_id: `c${n}`, task_id: "daemon", step: "sre_lane.unresolved_escalated", state_root: STATE_ROOT, primary: "p",
    issue_url: url(n + 2), delivered: true },
];
const starts = (hours: number): Row[] => Array.from({ length: 40 }, (_, i) => [
  { ts: iso(hours), run_id: `W1-T${i}-run`, task_id: `W1-T${i}`, step: "run.start" },
  { ts: iso(hours), run_id: `W1-T${i}-run`, task_id: `W1-T${i}`, step: "dispatch.claim", outcome: "created", proceed: true },
]).flat();

const setTime = (path: string, seconds = start / 1_000): void => utimesSync(path, seconds, seconds);
const archivesOf = (dir: string): string[] => ledgerRotationEntries(readdirSync(dir), dir).map((entry) => entry.path);
const pack = (path: string, rows: Row[]): void => writeFileSync(path, gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n"));

function ledger(t: TestContext): string {
  const { dir } = writeLedger([{ ts: iso(3), run_id: "live", task_id: "daemon", step: "daemon.tick" }], { scope: t, rotations: [
    { at: iso(1), gz: true, rows: [...starts(0), ...pages(0, 10)] },
    { at: iso(2), gz: true, rows: [...starts(1), ...pages(1, 20)] },
  ] });
  for (const path of archivesOf(dir)) setTime(path);
  return dir;
}

/** The state directory as a restarted daemon finds it, without the rows the earlier read wrote to the live file. */
function restarted(t: TestContext, dir: string): string {
  const next = join(ownedFixtureDir(t, "restarted").dir, "state");
  cpSync(dir, next, { recursive: true, preserveTimestamps: true });
  writeFileSync(join(next, "ledger.ndjson"), JSON.stringify({ ts: iso(3), run_id: "live", task_id: "daemon", step: "daemon.tick" }) + "\n");
  for (const path of archivesOf(next)) setTime(path);
  return next;
}

/** Each kind of page's cleared half; the answer is the issues it closes. */
const clears: Record<string, (dir: string) => Promise<string[]>> = Object.fromEntries(Object.entries({
  "no task started": (ctx: Parameters<typeof escalateNoTaskStartedCleared>[1]) => escalateNoTaskStartedCleared({ taskId: "W1-T1", sinceLastStartMs: 1 }, ctx),
  "claims refused": (ctx: Parameters<typeof escalateNoTaskStartedCleared>[1]) => escalateClaimStallCleared({}, ctx),
  "sre lane": (ctx: Parameters<typeof escalateNoTaskStartedCleared>[1]) => escalateSreLaneUnresolvedCleared({ stateRoot: STATE_ROOT, instance: null }, ctx),
}).map(([name, clear]) => [name, async (dir: string): Promise<string[]> => {
  const closed: string[] = [];
  const issues: IssueGateway = { create: () => { throw new Error("a clear opens no page"); }, closeWithComment: (issue) => { closed.push(issue); } };
  await clear({ owner: "o", repo: "r", ledgerPath: join(dir, "ledger.ndjson"), runId: "DAEMON-1", issues });
  return closed;
}]));
const OPEN: Record<string, string[]> = { "no task started": [url(10), url(20)], "claims refused": [url(21)], "sre lane": [url(22)] };

for (const [name, closedBy] of Object.entries(clears)) {
  test(`W1-T18634 criterion 1: a start opens no archive that an earlier one read, and closes the same pages: ${name}`, async (t) => {
    const dir = ledger(t);
    assert.deepEqual(await closedBy(dir), OPEN[name]);
    const next = restarted(t, dir);
    // Archives that can no longer be unpacked but look untouched: a start that opens one loses its pages.
    for (const path of archivesOf(next)) {
      writeFileSync(path, Buffer.alloc(statSync(path).size, 0x2e));
      setTime(path);
    }
    assert.deepEqual(await closedBy(next), OPEN[name]);
  });
}

test("W1-T18634 criterion 2: one start's read serves the other pages too, and keeps no run.start or dispatch.claim row", async (t) => {
  const dir = ledger(t);
  await clears["no task started"]!(dir);
  const store = join(dir, "cache", "rotation-digests", "dispatch-pages");
  const saved = readdirSync(store).map((file) => JSON.parse(readFileSync(join(store, file), "utf8")) as { lines: string[] });
  assert.deepEqual(saved.map(({ lines }) => lines.map((line) => (JSON.parse(line) as Row).step)),
    Array.from({ length: 2 }, () => ["dispatch.no_start.escalated", "dispatch.claim_stall.escalated", "sre_lane.unresolved_escalated"]));
});

test("W1-T18634 criterion 3: a rewritten, new or removed archive is answered from what is there now", async (t) => {
  const dir = ledger(t);
  await clears["no task started"]!(dir);
  const next = restarted(t, dir);
  const [oldest, newest] = archivesOf(next) as [string, string];
  pack(oldest, [...starts(0), ...pages(0, 30)]);
  setTime(oldest, start / 1_000 + 60);
  rmSync(newest);
  pack(join(next, `ledger.${iso(2.5).replace(/[:.]/g, "-")}.ndjson.gz`), pages(2, 40));
  assert.deepEqual(await clears["no task started"]!(next), [url(30), url(40)]);
});

test("W1-T18634 criterion 4: a page is still opened once per episode, judged on the task starts in every archive", async (t) => {
  const info = { ticksWithoutStart: 2, sinceLastStartMs: HOUR, lastStartAt: iso(1), boundMs: 1, source: "fallback", samples: 0,
    freeLanes: 1, dispatchable: 1, endStep: null } as unknown as Parameters<typeof escalateNoTaskStarted>[0];
  const openedBy = async (dir: string): Promise<number> => {
    let opened = 0;
    const issues: IssueGateway = { create: () => { opened += 1; return url(99); }, closeWithComment: () => {} };
    await escalateNoTaskStarted(info, { owner: "o", repo: "r", ledgerPath: join(dir, "ledger.ndjson"), runId: "DAEMON-1", issues });
    return opened;
  };
  const reported = ledger(t);
  await clears["claims refused"]!(reported);
  assert.equal(await openedBy(reported), 0, "the page after the newest start already reports this episode");
  const passed = restarted(t, ledger(t));
  pack(join(passed, `ledger.${iso(2.5).replace(/[:.]/g, "-")}.ndjson.gz`), starts(2));
  assert.equal(await openedBy(passed), 1, "a start in a newer archive ended the reported episode");
});
