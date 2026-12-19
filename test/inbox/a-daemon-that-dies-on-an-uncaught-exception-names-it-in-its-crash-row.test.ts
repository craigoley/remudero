// W1-T17385 — a daemon that dies on an uncaught exception ledgers the error, and its crash row names it.
//
// 2026-12-12 to 2026-12-18: fleet daemons ended five times with daemon.crash.abnormal_exit, exit_code 1, stop_detail
// null and no error row, each losing the runs it had in flight. A promise rejection nothing handled already had a
// ledger row and a named exit code; an exception nothing caught ended Node with exit code 1 and only a stack on the
// container's stderr. Criterion 1 throws one in a real child process with the real listener and the real ledger append;
// criterion 2 feeds the rows that child wrote to the real classifier; criterion 3 holds every other ending as it was.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  classifyEndedDaemonProcesses,
  LEARNED_CRASHLOOP_SUMMARY,
  runDaemonCrashSentinel,
  type CrashSentinelCtx,
} from "#src/lib/escalation-catalogue.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The step the daemon's listener writes, spelled as a reader of the ledger sees it. */
const UNCAUGHT_STEP = "cli.uncaught_exception";
/** An environment value the child holds. No row may carry it. */
const ENV_SENTINEL = "uncaught-fixture-env-value-7f3a";

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}uncaught-exception-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function rowsOf(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * A daemon process in miniature: it marks itself as the daemon (as daemonCommand does), writes its daemon.boot row
 * through the real appendLedger (as daemonCommand's `log` does), installs the real listener against the real process,
 * twice, as a re-entered main() would, and then throws from a timer callback, where nothing can catch it. `depth` frames
 * sit under the throw. With `unwritable`, the listener's ledger path runs through a regular file, so its append fails.
 */
function crashingDaemon(t: TestContext, opts: { message: string; depth: number; thrown?: "error" | "string"; unwritable?: boolean }) {
  const dir = scratch(t);
  const ledger = join(dir, "state", "ledger.ndjson");
  writeFileSync(join(dir, "a-regular-file"), "");
  const listenerLedger = opts.unwritable ? join(dir, "a-regular-file", "ledger.ndjson") : ledger;
  const runId = `DAEMON-${Date.now()}`;
  const program = `
    import { appendLedger, markDaemonProcessActor } from "#src/lib/ledger.js";
    import { CLI_UNCAUGHT_EXCEPTION_STEP, installUncaughtExceptionLedger } from "#src/lib/escalation-catalogue.js";
    const ledger = process.env.FIXTURE_LEDGER;
    markDaemonProcessActor();
    appendLedger(ledger, { run_id: process.env.FIXTURE_RUN_ID, task_id: "DAEMON", step: "daemon.boot", lane: "daemon" });
    const installs = [1, 2].map(() => installUncaughtExceptionLedger({ step: CLI_UNCAUGHT_EXCEPTION_STEP, ledgerPath: () => process.env.FIXTURE_LISTENER_LEDGER }));
    process.stdout.write("installs " + JSON.stringify(installs) + "\\n");
    Error.stackTraceLimit = 200;
    const message = process.env.FIXTURE_MESSAGE;
    function dive(n) {
      if (n === 0) { if (process.env.FIXTURE_THROWN === "string") throw message; throw new Error(message); }
      return dive(n - 1) + 1;
    }
    setTimeout(() => dive(Number(process.env.FIXTURE_DEPTH)), 0);
  `;
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
    FIXTURE_LEDGER: ledger, FIXTURE_LISTENER_LEDGER: listenerLedger, FIXTURE_RUN_ID: runId, FIXTURE_MESSAGE: opts.message, FIXTURE_DEPTH: String(opts.depth),
    FIXTURE_THROWN: opts.thrown ?? "error", UNCAUGHT_FIXTURE_SENTINEL: ENV_SENTINEL,
    ...(process.env.NODE_V8_COVERAGE ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE } : {}),
  };
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", program], {
    cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000,
  });
  return { ledger, runId, child };
}

test("W1-T17385 criterion 1: an uncaught exception in a daemon process writes one row naming its error and stack top, and the exit code stays 1", (t) => {
  const message = "fixture defect: cannot read properties of undefined (reading 'headSha')";
  const { ledger, runId, child } = crashingDaemon(t, { message, depth: 40 });
  const rows = rowsOf(ledger);
  const uncaught = rows.filter((row) => row.step === UNCAUGHT_STEP);
  assert.equal(uncaught.length, 1, `one ${UNCAUGHT_STEP} row; stderr:\n${child.stderr}`);
  assert.match(child.stdout, /installs \[true,false\]/, "a second install in the same process adds no second listener");
  const row = uncaught[0]!;
  assert.equal(row.error, message);
  assert.equal(row.origin, "uncaughtException");
  assert.equal(row.actor, "daemon", "the row is stamped as the daemon process's own");
  assert.equal(row.actor_pid, child.pid, "the row carries the pid of the process that died");
  assert.equal(row.actor_pid, rows.find((r) => r.step === "daemon.boot" && r.run_id === runId)?.actor_pid);
  const stack = String(row.stack);
  assert.match(stack, /^Error: fixture defect/, "the stack opens with the error line");
  assert.match(stack, /at dive /, "the stack names the frame that threw");
  // The error was thrown 40 calls deep under a stack trace limit of 200, so its own stack holds more than 40 frames.
  const frames = stack.split("\n").filter((line) => /^\s+at /.test(line)).length;
  assert.ok(frames >= 1 && frames < 40, `only the top of the stack is kept: ${frames} frames`);
  assert.ok(!JSON.stringify(row).includes(ENV_SENTINEL), "the process environment is never written into the row");
  // Node's own handling is untouched: the same exit code, no signal, and its stack still on stderr.
  assert.equal(child.signal, null);
  assert.equal(child.status, 1, `exit code as on origin/main; stderr:\n${child.stderr}`);
  assert.match(child.stderr, /fixture defect: cannot read properties/);
});

test("W1-T17385 criterion 1: a thrown non-Error value and a very long message are both written, cut to a bounded length", (t) => {
  const long = `fixture long message ${"x".repeat(20_000)}`;
  const { ledger, child } = crashingDaemon(t, { message: long, depth: 1, thrown: "string" });
  const row = rowsOf(ledger).find((r) => r.step === UNCAUGHT_STEP);
  assert.ok(row, `the row is written for a thrown string; stderr:\n${child.stderr.slice(0, 400)}`);
  const error = String(row.error);
  assert.ok(error.startsWith("fixture long message xxx"), error.slice(0, 80));
  assert.ok(error.length < long.length, `the message is cut: ${error.length} of ${long.length}`);
  assert.ok(String(row.stack).length < long.length, "the stack text is cut too");
  assert.equal(child.status, 1);
});

test("W1-T17385 criterion 1: a ledger that cannot be written is said on stderr, and the exit code still stays 1", (t) => {
  const message = "fixture defect with an unwritable ledger";
  const { ledger, child } = crashingDaemon(t, { message, depth: 1, unwritable: true });
  assert.equal(rowsOf(ledger).filter((r) => r.step === UNCAUGHT_STEP).length, 0, "nothing reached the ledger");
  assert.match(child.stderr, /rmd: the uncaught exception was not ledgered -- E[A-Z]+: /);
  assert.match(child.stderr, /Error: fixture defect with an unwritable ledger/, "Node still reports the exception itself");
  assert.equal(child.signal, null);
  assert.equal(child.status, 1);
});

test("W1-T17385 criterion 1: in this process, the listener writes its row and a failed write never throws", async (t) => {
  const { CLI_UNCAUGHT_EXCEPTION_STEP, installUncaughtExceptionLedger } = await import("#src/lib/escalation-catalogue.js");
  const dir = scratch(t);
  writeFileSync(join(dir, "a-regular-file"), "");
  let ledger = join(dir, "ledger.ndjson");
  const before = process.listenerCount("uncaughtExceptionMonitor");
  assert.equal(installUncaughtExceptionLedger({ step: CLI_UNCAUGHT_EXCEPTION_STEP, ledgerPath: () => ledger }), true);
  assert.equal(installUncaughtExceptionLedger({ step: CLI_UNCAUGHT_EXCEPTION_STEP, ledgerPath: () => ledger }), false);
  assert.equal(process.listenerCount("uncaughtExceptionMonitor"), before + 1);
  // Emitting the monitor event only calls its listeners: this process does not end.
  (process as NodeJS.EventEmitter).emit("uncaughtExceptionMonitor", new Error("fixture in-process"), "uncaughtException");
  const row = rowsOf(ledger).find((r) => r.step === CLI_UNCAUGHT_EXCEPTION_STEP);
  assert.equal(row?.error, "fixture in-process");
  ledger = join(dir, "a-regular-file", "ledger.ndjson");
  const said: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => { said.push(String(chunk)); return true; });
  assert.doesNotThrow(() => (process as NodeJS.EventEmitter).emit("uncaughtExceptionMonitor", new Error("fixture"), "uncaughtException"));
  t.mock.restoreAll();
  assert.equal(said.length, 1);
  assert.match(said[0]!, /not ledgered -- E[A-Z]+: /);
});

test("W1-T17385 criterion 2: the next boot's abnormal-exit row carries the error the dead process ledgered", (t) => {
  const message = "fixture defect: dispatch pick returned no lane";
  const { ledger, runId, child } = crashingDaemon(t, { message, depth: 3 });
  const rows = rowsOf(ledger);
  assert.ok(rows.some((r) => r.step === UNCAUGHT_STEP), `the child wrote its row; stderr:\n${child.stderr}`);
  assert.ok(!rows.some((r) => r.step === "daemon.summary"), "the dead process wrote no daemon.summary");
  const nextBoot = iso(Date.now() + MIN);
  const ended = classifyEndedDaemonProcesses(rows, nextBoot);
  assert.equal(ended.length, 1);
  assert.equal(ended[0]!.runId, runId);
  assert.equal(ended[0]!.cleanStep, undefined, "it is an abnormal exit");
  assert.equal(ended[0]!.stopDetail, message);
  // The row the next boot writes, through the real sentinel and the real ledger append.
  const ctx: CrashSentinelCtx = { owner: "o", repo: "r", ledgerPath: ledger, runId: "DAEMON-NEXT" };
  runDaemonCrashSentinel(rows, nextBoot, ctx);
  const crash = rowsOf(ledger).find((r) => r.step === "daemon.crash.abnormal_exit" && r.prior_run_id === runId);
  assert.ok(crash, "the next boot wrote the abnormal-exit row");
  assert.equal(crash.stop_detail, message);
});

test("W1-T17385 criterion 2: a summary's own stopDetail still wins over the uncaught row", () => {
  const start = Date.parse("2026-12-18T15:55:00.000Z");
  const daemon = (ms: number, step: string, extra: Record<string, unknown> = {}) =>
    ({ ts: iso(ms), host: "fleet-core", actor_pid: 7, run_id: "DAEMON-1797609275159-7", task_id: "DAEMON", step, lane: "daemon", actor: "daemon", ...extra });
  const rows = [
    daemon(start, "daemon.boot"),
    daemon(start + MIN, "daemon.summary", { stopReason: "error", stopDetail: "the summary's own cause" }),
    { ts: iso(start + MIN), host: "fleet-core", actor_pid: 7, run_id: "CLI-1", task_id: "CLI", step: UNCAUGHT_STEP, error: "the exception" },
  ];
  assert.equal(classifyEndedDaemonProcesses(rows, iso(start + 2 * MIN))[0]!.stopDetail, "the summary's own cause");
});

/** Real-shaped rows for a fleet history: host and actor_pid stamped by appendLedger, as every live row has them. */
function fleetHistory() {
  const start = Date.parse("2026-12-18T09:00:00.000Z");
  const rows: Array<Record<string, unknown>> = [];
  const add = (ms: number, runId: string, pid: number, step: string, extra: Record<string, unknown> = {}) =>
    rows.push({ ts: iso(ms), host: "fleet-core", actor_pid: pid, run_id: runId, task_id: "DAEMON", step, lane: "daemon", ...extra, gardener_origin: null, actor: "daemon" });
  // A: a clean long life. B: an abnormal exit with no rows to explain it. C: a supervisor's failed exit with a summary
  // cause. D: abnormal, and a CLI process that reused D's pid ledgers an unhandled rejection in D's window. E: abnormal,
  // on another host, while a process with E's pid on THIS host died of an uncaught exception after the next boot.
  add(start, "DAEMON-A", 7, "daemon.boot");
  add(start + 60 * MIN, "DAEMON-A", 7, "daemon.summary", { stopReason: "stale" });
  add(start + 61 * MIN, "DAEMON-B", 7, "daemon.boot");
  add(start + 70 * MIN, "DAEMON-B", 7, "daemon.tick");
  add(start + 72 * MIN, "DAEMON-C", 8, "daemon.boot");
  add(start + 80 * MIN, "DAEMON-C", 8, "daemon.summary", { stopReason: "error", stopDetail: "fixture summary cause" });
  add(start + 80 * MIN, "DAEMON-C", 8, "daemon.process.exit", { exit_code: 1, clean_exit: false });
  add(start + 81 * MIN, "DAEMON-D", 9, "daemon.boot");
  rows.push({ ts: iso(start + 85 * MIN), host: "fleet-core", actor_pid: 9, run_id: "CLI-2", task_id: "CLI", step: "cli.unhandled_rejection", verb: "status", error: "fixture rejection", actor: "unknown" });
  add(start + 90 * MIN, "DAEMON-E", 10, "daemon.boot", { host: "other-host" });
  add(start + 95 * MIN, "DAEMON-E", 10, "daemon.tick", { host: "other-host" });
  add(start + 100 * MIN, "DAEMON-F", 11, "daemon.boot");
  rows.push({ ts: iso(start + 101 * MIN), host: "fleet-core", actor_pid: 10, run_id: "CLI-3", task_id: "CLI", step: UNCAUGHT_STEP, error: "another process's exception", actor: "daemon" });
  rows.push({ ts: iso(start + 102 * MIN), host: "fleet-core", actor_pid: 7, run_id: "CLI-4", task_id: "CLI", step: UNCAUGHT_STEP, error: "a later pid-7 process's exception", actor: "daemon" });
  return { start, rows, now: iso(start + 110 * MIN) };
}

test("W1-T17385 criterion 3: a process that ended without an uncaught-exception row gets the same lifetime row as on origin/main", () => {
  const { start, rows, now } = fleetHistory();
  const ended = classifyEndedDaemonProcesses(rows, now);
  assert.deepEqual(ended.map((e) => ({ runId: e.runId, clean: e.cleanStep ?? null, stop: e.stopDetail ?? null, exit: e.exitCode ?? null, lifetime: e.lifetimeMs })), [
    { runId: "DAEMON-A", clean: "daemon.summary", stop: null, exit: null, lifetime: 60 * MIN },
    { runId: "DAEMON-B", clean: null, stop: null, exit: null, lifetime: 9 * MIN },
    { runId: "DAEMON-C", clean: null, stop: "fixture summary cause", exit: 1, lifetime: 8 * MIN },
    { runId: "DAEMON-D", clean: null, stop: null, exit: null, lifetime: 0 },
    { runId: "DAEMON-E", clean: null, stop: null, exit: null, lifetime: 5 * MIN },
    { runId: "DAEMON-F", clean: null, stop: null, exit: null, lifetime: 0 },
  ]);
  assert.equal(ended[1]!.endedTs, iso(start + 70 * MIN));
});

test("W1-T17385 criterion 3: a crash loop with no uncaught-exception row raises the same causeless incident as on origin/main", (t) => {
  const dir = scratch(t);
  const ledgerPath = join(dir, "ledger.ndjson");
  const created: string[] = [];
  const issues: IssueGateway = {
    create(title) { created.push(title); return `https://github.com/o/r/issues/${created.length}`; },
    comment() {},
    closeWithComment() {},
  };
  const start = Date.parse("2026-12-18T00:00:00.000Z");
  const rows: Array<Record<string, unknown>> = [];
  const life = (runId: string, pid: number, at: number, minutes: number, clean: boolean) => {
    const stamp = { host: hostname(), actor_pid: pid, task_id: "DAEMON", lane: "daemon", actor: "daemon" };
    rows.push({ ...stamp, ts: iso(at), run_id: runId, step: "daemon.boot" });
    rows.push({ ...stamp, ts: iso(at + minutes * MIN), run_id: runId, step: clean ? "daemon.summary" : "daemon.tick", ...(clean ? { stopReason: "stale" } : {}) });
  };
  life("DAEMON-1", 21, start, 120, true);
  life("DAEMON-2", 22, start + 121 * MIN, 120, true);
  life("DAEMON-3", 23, start + 242 * MIN, 5, false);
  life("DAEMON-4", 24, start + 248 * MIN, 5, false);
  life("DAEMON-5", 25, start + 254 * MIN, 5, false);
  const ctx: CrashSentinelCtx = { owner: "o", repo: "r", ledgerPath, runId: "DAEMON-6", issues };
  const result = runDaemonCrashSentinel(rows, iso(start + 260 * MIN), ctx);
  assert.equal(result.summary?.abnormalExits, 3);
  assert.equal(result.summary?.incident, "opened");
  assert.deepEqual(created, [`[BLOCKED] DAEMON: ${LEARNED_CRASHLOOP_SUMMARY}`]);
  const crashRows = rowsOf(ledgerPath).filter((r) => r.step === "daemon.crash.abnormal_exit");
  assert.deepEqual(crashRows.map((r) => [r.prior_run_id, r.stop_detail]), [["DAEMON-3", null], ["DAEMON-4", null], ["DAEMON-5", null]]);
});
