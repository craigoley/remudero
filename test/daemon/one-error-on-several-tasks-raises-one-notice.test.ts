// W1-T18045 — the same error on several tasks is the fleet's fault, and one notice says so.
//
// 2026-12-22: every build sent to one provider ended on the same refusal, on five instances. It was noticed only because it
// stopped daemons. These tests replay that refusal over a real ledger and through the real daemon command.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import { defaultInstance } from "#src/lib/host-memory-ledger.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { childIdentity, RUN_CHILD_SCHEMA, toRunChildFailure, writeSpec, writeStatus } from "#src/lib/run-child-contract.js";
import { createSharedRunFailureWatch, sharedFailureKey, SHARED_RUN_FAILURE_STEP } from "#src/lib/shared-run-failure.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

const MIN = 60_000;
const REFUSAL = "refusing a Codex spawn with no model";
const BOOT = "0a4d75776c0e6a1f5d8f5b1f8a9f4b6c2d3e4f50";
type Row = Record<string, unknown>;

const NOW = systemClock.now();
const at = (minutesAgo: number): string => new Date(NOW - minutesAgo * MIN).toISOString();
const failed = (task: string, minutesAgo: number, reason = REFUSAL): Row => ({ ts: at(minutesAgo), run_id: `${task}-1`, task_id: task,
  step: "verdict", verdict: "failed", stage: "run", cause: "error", reason });
const booted = (headSha: string, minutesAgo: number): Row => ({ ts: at(minutesAgo), run_id: "d", task_id: "DAEMON", step: "daemon.boot", head_sha: headSha });
const rowsOf = (path: string): Row[] => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row) : [];
const markers = (path: string): Row[] => rowsOf(path).filter((row) => row.step === SHARED_RUN_FAILURE_STEP);

function gateway(opts: { down?: boolean } = {}): { issues: AsyncIssueGateway; created: Array<{ title: string; body: string }> } {
  const created: Array<{ title: string; body: string }> = [];
  return { created, issues: {
    create: async (title, body) => { if (opts.down) throw new Error("HTTP 502"); created.push({ title, body }); return `https://github.com/o/r/issues/${created.length}`; },
    comment: async () => {}, closeWithComment: async () => {}, listOpen: async () => [], ensureLabel: async () => true,
  } };
}

/** Lets `task`'s run reject under a watch over `ledger`, and waits until the watch has finished with it. */
async function rejectOn(ledger: LedgerFixture, tasks: string[], issues: AsyncIssueGateway, error: unknown = new Error(REFUSAL)): Promise<void> {
  const watch = createSharedRunFailureWatch({ owner: "o", repo: "r", ledgerPath: ledger.path, runId: "d", issues, clock: { now: () => NOW } });
  for (const task of tasks) await assert.rejects(watch.watch(task, async () => { throw error; }), (seen) => seen === error, "the run's own caller still sees its error");
  await watch.settled();
}

test("W1-T18045: the same error on three tasks within an hour raises one escalation that names the error and the first commit it was seen on", async (t) => {
  const ledger = writeLedger([failed("PORTAL-T118", 10), failed("WRECK-T28", 0)], { scope: t, rotations: [{ at: at(20), gz: true,
    rows: [booted("1111111111111111111111111111111111111111", 40 * 60), booted(BOOT, 25 * 60), failed("W1-T18039", 90), failed("T1", 30)] }] });
  const { issues, created } = gateway();
  await rejectOn(ledger, ["WRECK-T28"], issues);
  assert.equal(created.length, 1);
  assert.match(created[0]!.title, new RegExp(REFUSAL));
  assert.match(created[0]!.body, /T1, PORTAL-T118, WRECK-T28/);
  assert.ok(created[0]!.body.includes(BOOT), created[0]!.body);
  const [marker] = markers(ledger.path);
  assert.equal(marker?.first_head_sha, BOOT);
  assert.equal(marker?.first_seen, at(90), "the first sighting is older than the hour, its boot older than a day, and both are in a rotated file");
  assert.equal(marker?.delivered, true);
});

test("W1-T18045: a daemon that has run for days, and a fault that lasts for days, still name the first commit", async (t) => {
  const day = 24 * 60;
  const notice: Row = { ts: at(day + 60), run_id: "d", task_id: "DAEMON", step: SHARED_RUN_FAILURE_STEP, error_key: sharedFailureKey(REFUSAL),
    first_seen: at(day + 90), first_head_sha: BOOT, delivered: true };
  const cases: Record<string, { older: Row[]; firstSeen: string }> = {
    "the daemon booted three days ago": { older: [booted(BOOT, 3 * day)], firstSeen: at(20) },
    "the first notice is over a day old, and the daemon has restarted since": { older: [notice, booted("2".repeat(40), day + 30)], firstSeen: at(day + 90) },
  };
  for (const [name, { older, firstSeen }] of Object.entries(cases)) {
    const ledger = writeLedger([failed("A-T1", 20), failed("A-T2", 10), failed("A-T3", 0)], { scope: t, rotations: [{ at: at(day), gz: true, rows: older }] });
    const { issues, created } = gateway();
    await rejectOn(ledger, ["A-T3"], issues);
    assert.ok(created[0]?.body.includes(BOOT), `${name}: ${created[0]?.body}`);
    const marker = markers(ledger.path).at(-1);
    assert.deepEqual([marker?.first_seen, marker?.first_head_sha], [firstSeen, BOOT], name);
  }
});

test("W1-T18045: two lanes that fail together, and a later run on the same error, raise no second notice", async (t) => {
  const ledger = writeLedger([failed("A-T1", 20), failed("A-T2", 10), failed("A-T3", 0), failed("A-T4", 0)], { scope: t });
  const { issues, created } = gateway();
  await rejectOn(ledger, ["A-T3", "A-T4"], issues);
  await rejectOn(ledger, ["A-T4"], issues);
  assert.equal(created.length, 1);
  assert.equal(markers(ledger.path).length, 1);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(SHARED_RUN_FAILURE_STEP), "the marker outlives a ledger rotation");
});

test("W1-T18045: two tasks, one task that fails three times, an older failure and different errors raise nothing", async (t) => {
  const quiet: Record<string, Row[]> = {
    "two tasks": [failed("A-T1", 5), failed("A-T9", 0)],
    "one task three times": [failed("A-T9", 40), failed("A-T9", 20), failed("A-T9", 0)],
    "a failure over an hour old": [failed("A-T1", 61), failed("A-T2", 5), failed("A-T9", 0)],
    "different errors": [failed("A-T1", 5, "git push refused: main moved"), failed("A-T2", 5, "no space left on device"), failed("A-T9", 0)],
    "a run that ended without throwing": [{ ...failed("A-T1", 5), stage: undefined }, failed("A-T2", 5), failed("A-T9", 0)],
    "no verdict from the run that rejected": [failed("A-T1", 5), failed("A-T2", 5), failed("A-T3", 5)],
  };
  for (const [name, rows] of Object.entries(quiet)) {
    const ledger = writeLedger(rows, { scope: t });
    const { issues, created } = gateway();
    await rejectOn(ledger, ["A-T9"], issues);
    assert.equal(created.length, 0, name);
    assert.equal(markers(ledger.path).length, 0, name);
  }
});

test("W1-T18045: a blocked toolchain keeps its own notice", async (t) => {
  const ledger = writeLedger([failed("A-T1", 5), failed("A-T2", 5), failed("A-T3", 0)], { scope: t });
  const { issues, created } = gateway();
  await rejectOn(ledger, ["A-T3"], issues, Object.assign(new Error(REFUSAL), { reasonClass: "blocked_toolchain" }));
  assert.equal(created.length, 0);
});

test("W1-T18045: an error reads the same on every task, and two different errors stay apart", () => {
  const push = (task: string, sha: string, n: number, why: string): string =>
    `Command failed: git push origin run-${task}-17979840401${n}\n/home/rmd/state/wt/${task}/x.ts: ${why} at ${sha}`;
  const one = sharedFailureKey(push("W1-T18039", "0a4d75776", 52, "rejected"));
  assert.equal(one, sharedFailureKey(push("PORTAL-T118", "6a389b0f76cee020", 99, "rejected")));
  assert.notEqual(one, sharedFailureKey(push("W1-T18039", "0a4d75776", 52, "permission denied")), "the whole text counts, not its first line");
});

test("W1-T18045: an undelivered notice is recorded, waits an hour and is then tried again", async (t) => {
  const failures = [failed("A-T1", 5), failed("A-T2", 5), failed("A-T3", 0)];
  const ledger = writeLedger(failures, { scope: t });
  await rejectOn(ledger, ["A-T3"], gateway({ down: true }).issues);
  const [marker] = markers(ledger.path);
  assert.equal(marker?.delivered, false);
  assert.equal(marker?.first_head_sha, null, "no boot row, so no commit is claimed");
  for (const [minutesAgo, notices] of [[30, 0], [61, 1]] as const) {
    const later = writeLedger([{ ...marker, ts: at(minutesAgo) }, ...failures], { scope: t });
    const { issues, created } = gateway();
    await rejectOn(later, ["A-T3"], issues);
    assert.equal(created.length, notices, `${minutesAgo} minutes after`);
  }
});

test("W1-T18045: a check that fails leaves a row and never reaches the daemon", async (t) => {
  const ledger = writeLedger([], { scope: t });
  const watch = createSharedRunFailureWatch({ owner: "o", repo: "r", ledgerPath: ledger.path, runId: "d",
    clock: { now: () => { throw new Error("no clock"); } } });
  await assert.rejects(watch.watch("A-T1", async () => { throw new Error(REFUSAL); }), /no model/);
  await watch.settled();
  const row = rowsOf(ledger.path).find((each) => each.step === "daemon.shared_run_failure.check_failed");
  assert.equal(row?.error, "no clock");
  assert.equal(row?.task, "A-T1");
});

test("W1-T18045: the daemon command watches the runs it starts and the runs it adopted at boot", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-shared-failure-"));
  const shim = ghShim([{ when: "", exit: 97, stderr: "forbidden external fixture GitHub effect" }], { kind: "shared-failure-deny" });
  const oldHome = process.env.HOME, oldPath = process.env.PATH;
  process.env.HOME = root;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const state = join(root, "state"), plan = join(root, "tasks.yaml"), dir = join(state, "runs", "A-T3-1"), ledgerPath = join(state, "ledger.ndjson");
  mkdirSync(join(root, ".config", "remudero"), { recursive: true });
  writeFileSync(join(root, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  writeFileSync(plan, "[]\n");
  writeSpec(dir, { schema: RUN_CHILD_SCHEMA, runId: "A-T3-1", taskId: "A-T3", instance: defaultInstance(root).name,
    engine: { sha: "abc", sourceHash: "hash" }, planSnapshotPath: join(state, "plan.json"), reservationId: "", options: {} });
  const status = { schema: RUN_CHILD_SCHEMA, runId: "A-T3-1", identity: childIdentity(process.pid)!, engineSha: "abc", entryKind: "bundle",
    phase: "implement", heartbeatAt: systemClock.now(), state: "running" } as const;
  writeStatus(dir, status);
  // Each error is already on two other tasks, so one watched rejection is enough to raise its notice.
  const LOST = "the provider answered with an empty stream";
  writeFileSync(ledgerPath, [REFUSAL, LOST].flatMap((reason) => ["A-T8", "A-T9"].map((task) => `${JSON.stringify(failed(task, 5, reason))}\n`)).join(""));
  // The run's own half: a thrown run writes its failed verdict before it rejects.
  const record = (task: string, reason: string): void =>
    writeFileSync(ledgerPath, `${JSON.stringify({ ...failed(task, 0, reason), ts: systemClock.iso() })}\n`, { flag: "a" });
  const noticed = async (count: number): Promise<unknown> => {
    for (let i = 0; i < 400 && markers(ledgerPath).length < count; i++) await delay(5);
    return markers(ledgerPath)[count - 1]?.tasks;
  };
  let started: unknown, adoptedRun: unknown;
  assert.equal(await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    readRunChildMode: () => "on", checkStop: () => undefined, checkPause: () => undefined, startGithubAppRefresh: () => ({ armed: false }),
    runTask: async (task) => { record(task, REFUSAL); throw new Error(REFUSAL); },
    runDaemon: async (_plan, deps) => {
      const [adopted] = deps.adoptRunChildren!();
      await assert.rejects(deps.runOne("A-T1"), /no model/);
      started = await noticed(1);
      record("A-T3", LOST);
      writeStatus(dir, { ...status, state: "failed", failure: toRunChildFailure(new Error(LOST)) });
      await assert.rejects(adopted!.settled);
      adoptedRun = await noticed(2);
      return { attempted: [], merged: [], costUsd: 0, ticks: 0, stopReason: "max_reached" };
    },
  }), 0);
  assert.deepEqual(started, ["A-T8", "A-T9", "A-T1"]);
  assert.deepEqual(adoptedRun, ["A-T8", "A-T9", "A-T3"]);
});
