// An idle product daemon parks: it writes that it has no work, stops, and the entrypoint records exit 78. On 2026-12-23
// two products parked twice in a row and each opened a crash-loop alert. These tests replay parks, and the crashes that
// look like them, through the real sentinel and the real ledger.

import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import { DAEMON_EXIT_IDLE_STARVED } from "#src/lib/daemon.js";
import {
  DAEMON_ABNORMAL_EXIT_STEP, DAEMON_PARK_EXIT_CODE, DAEMON_PARK_STEP, DAEMON_PARK_STOP_DETAIL, runDaemonCrashSentinel,
} from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { systemClock } from "#src/lib/clock.js";
import { drainEscalationSpool } from "#src/lib/host-escalation-spool.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
type Row = Record<string, unknown>;
type End = (at: string, runId: string) => Row[];

const exit = (code: number): End => (ts, run_id) => [{ ts, run_id, task_id: "DAEMON", step: "daemon.process.exit", exit_code: code, clean_exit: code === 75 }];
const parkRow: End = (ts, run_id) => [{ ts, run_id, task_id: "DAEMON", step: DAEMON_PARK_STEP }];
const parkSummary: End = (ts, run_id) => [{ ts, run_id, task_id: "DAEMON", step: "daemon.summary", stopReason: "idle_starved", stopDetail: DAEMON_PARK_STOP_DETAIL }];
const all = (...ends: End[]): End => (ts, runId) => ends.flatMap((end) => end(ts, runId));
const PARK = all(parkRow, parkSummary, exit(DAEMON_PARK_EXIT_CODE));

/** A ledger on a clock of its own: six healthy processes of 50-100 minutes, then whatever the test runs. */
function fleet(t: TestContext) {
  const path = writeLedger([], { scope: t }).path;
  const created: string[] = [];
  const closed: string[] = [];
  const issues: IssueGateway = {
    create(title) { created.push(title); return `https://github.com/o/r/issues/${created.length}`; },
    comment() { /* the status comment is another test's subject */ },
    closeWithComment(url) { closed.push(url); },
  };
  let at = Date.parse("2026-12-23T00:00:00.000Z");
  let n = 0;
  const lines = (): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  /** The next daemon boots and judges every process before it; the rows it writes take its own time. */
  const boot = (runId = `DAEMON-${n}`) => {
    const before = lines();
    const verdict = runDaemonCrashSentinel(before, iso(at), { owner: "o", repo: "r", ledgerPath: path, runId, issues });
    writeFileSync(path, lines().map((r, i) => JSON.stringify(i < before.length ? r : { ...r, ts: iso(at) }) + "\n").join(""));
    return verdict;
  };
  const live = (minutes: number, end: End): string => {
    const runId = `DAEMON-${n}`;
    boot(runId);
    const rows: Row[] = [{ ts: iso(at), run_id: runId, task_id: "DAEMON", step: "daemon.boot" }];
    rows.push(...end(iso(at + minutes * MIN), runId));
    appendFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""));
    at += minutes * MIN + 30_000;
    n++;
    return runId;
  };
  for (const minutes of [50, 60, 70, 80, 90, 100]) live(minutes, exit(75));
  const add = (rows: Row[]) => appendFileSync(path, rows.map((r) => JSON.stringify(r) + "\n").join(""));
  return { path, created, closed, lines, boot, live, add, now: () => at };
}

test("a daemon that parks because it has no work is not reported as a crash loop", (t) => {
  assert.equal(DAEMON_PARK_EXIT_CODE, DAEMON_EXIT_IDLE_STARVED, "the sentinel and the daemon name one exit code");
  const f = fleet(t);
  const learned = f.boot().summary!.learned;
  f.live(3, PARK);
  f.live(11, PARK);
  f.live(2, all(parkSummary, exit(DAEMON_PARK_EXIT_CODE)));
  f.live(2, all(parkRow, exit(DAEMON_PARK_EXIT_CODE)));
  f.live(2, all(parkRow, parkSummary));
  const { summary, incident } = f.boot();
  assert.deepEqual(f.created, []);
  assert.equal(incident, undefined);
  assert.deepEqual([summary!.runLength, summary!.incident], [0, "none"]);
  assert.deepEqual(summary!.learned, learned, "short parks teach nothing about how long a busy daemon lives");
  assert.equal(f.lines().some((r) => r.step === DAEMON_ABNORMAL_EXIT_STEP), false);
});

test("a real crash loop is still reported, and so is exit 78 without the record of a park", (t) => {
  const crash = fleet(t);
  crash.live(3, PARK);
  crash.live(3, exit(134));
  crash.live(3, exit(134));
  assert.equal(crash.boot().summary!.incident, "opened", "a park before the crashes does not hide them");
  assert.equal(crash.created.length, 1);

  const unexplained = fleet(t);
  unexplained.live(3, exit(DAEMON_PARK_EXIT_CODE));
  unexplained.live(3, exit(DAEMON_PARK_EXIT_CODE));
  assert.equal(unexplained.boot().summary!.incident, "opened", "the code alone proves nothing");

  const died = fleet(t);
  died.live(3, all(parkRow, parkSummary, exit(134)));
  died.live(3, all(parkRow, parkSummary, exit(134)));
  assert.equal(died.boot().summary!.incident, "opened", "a daemon that dies while parking crashed");
});

test("an alert opened for a park closes itself, and one opened for a crash stays open", async (t) => {
  /** What the sentinel wrote before parks were told apart: two abnormal exits and the alert for them. */
  const before = (f: ReturnType<typeof fleet>, code: number) => {
    for (const run of ["DAEMON-old-0", "DAEMON-old-1"]) {
      f.add([{ ts: iso(f.now()), run_id: "DAEMON-old", task_id: "DAEMON", step: DAEMON_ABNORMAL_EXIT_STEP, prior_run_id: run,
        ended_ts: iso(f.now()), lifetime_ms: 3 * MIN, exit_code: code, stop_detail: DAEMON_PARK_STOP_DETAIL }]);
    }
    f.add([{ ts: iso(f.now()), run_id: "DAEMON-old", task_id: "DAEMON", step: "daemon.crashloop.escalated", basis: "learned",
      run_first: "DAEMON-old-0", issue_url: "https://github.com/o/r/issues/239", cause: DAEMON_PARK_STOP_DETAIL }]);
  };
  const drain = (f: ReturnType<typeof fleet>) => drainEscalationSpool(dirname(f.path), {
    clock: systemClock,
    escalate: async () => { throw new Error("no escalation expected"); },
    comment: async () => { throw new Error("no comment expected"); },
    close: async (url) => { f.closed.push(url); },
  });

  const parked = fleet(t);
  before(parked, DAEMON_PARK_EXIT_CODE);
  const verdict = parked.boot();
  assert.equal(verdict.summary!.incident, "cleared");
  assert.equal(verdict.incident, undefined);
  await drain(parked);
  assert.deepEqual(parked.closed, ["https://github.com/o/r/issues/239"]);
  assert.deepEqual(parked.created, []);

  const crashed = fleet(t);
  before(crashed, 134);
  assert.equal(crashed.boot().incident?.runFirst, "DAEMON-old-0");
  await drain(crashed);
  assert.deepEqual(crashed.closed, []);
});
