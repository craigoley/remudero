import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MINUTE_MS = 60_000;
const CAP_S = 120;
const TOP_TIER = 7;
const READ_BUDGET_BYTES = 64 * 1024 * 1024;
const RUN = "DAEMON-crashed";

type Row = Record<string, unknown>;
type World = ReturnType<typeof writeLedger>;

/** The program the supervisor pipes to node, run as the supervisor runs it. */
const SCRIPT = /<<'DAEMON_CRASH_THROTTLE'\n([\s\S]*?)\nDAEMON_CRASH_THROTTLE\n/.exec(
  readFileSync(join(REPO_ROOT, "deploy/entrypoint-supervise.sh"), "utf8"))?.[1];

function decide(world: World): Row & { stderr: string } {
  assert.ok(SCRIPT, "the supervisor holds the crash throttle's program");
  const run = spawnSync(process.execPath, ["--input-type=commonjs", "-", world.path, RUN, String(CAP_S)],
    { input: SCRIPT, encoding: "utf8", timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  const row = JSON.parse(readFileSync(world.path, "utf8").trim().split("\n").at(-1) as string) as Row;
  assert.equal(row.step, "daemon.crash_throttle");
  assert.equal(run.stdout.trim(), `${row.tier} ${row.recent_crashes} ${row.sleep_s} ${row.reason}`);
  return { ...row, stderr: run.stderr };
}

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * MINUTE_MS).toISOString();
const boot = (runId: string, minutes: number): Row => ({ ts: minutesAgo(minutes), run_id: runId, task_id: "DAEMON", step: "daemon.boot" });
const shortCrash = (runId: string, minutes: number): Row =>
  ({ ts: minutesAgo(minutes), run_id: runId, task_id: "DAEMON", step: "daemon.crash_throttle", reason: "short_lifetime" });

/** The row a boot writes for the run before it. */
function lived(priorRunId: string, endedMinutesAgo: number, lifetimeMinutes: number, extra: Row = {}): Row {
  return {
    ts: minutesAgo(endedMinutesAgo), run_id: "DAEMON-later", task_id: "DAEMON", step: "daemon.clean_exit.observed",
    prior_run_id: priorRunId, ended_ts: minutesAgo(endedMinutesAgo), lifetime_ms: lifetimeMinutes * MINUTE_MS, ...extra,
  };
}

function ledger(t: TestContext, rows: Row[], rotations: LedgerRotationFixture[] = []): World {
  return writeLedger(rows, { scope: t, rotations });
}

const archivesOf = (world: World): string[] => readdirSync(world.dir).filter((name) => name.endsWith(".ndjson.gz")).sort();

function longRunWithRotation(t: TestContext): World {
  return ledger(t, [lived("DAEMON-a", 240, 70), lived("DAEMON-b", 170, 74), boot(RUN, 102)],
    [{ at: minutesAgo(60), rows: [boot("DAEMON-b", 244)], gz: true }]);
}

function shortRunWithRotatedStreak(t: TestContext): World {
  return ledger(t, [lived("DAEMON-a", 300, 70), lived("DAEMON-b", 220, 74), boot(RUN, 1)],
    [{ at: minutesAgo(5), rows: [boot("DAEMON-loop", 8), shortCrash("DAEMON-loop", 7)], gz: true }]);
}

/** Pad an archive so that it unpacks to more than the whole read budget. */
function outgrowBudget(world: World, name: string): void {
  const path = join(world.dir, name);
  writeFileSync(path, gzipSync(Buffer.concat([gunzipSync(readFileSync(path)), Buffer.alloc(READ_BUDGET_BYTES + 1, "\n")])));
}

test("W1-T20358 criterion 1: a long run's crash is judged from the live ledger's kept lifetimes", (t) => {
  const world = ledger(t, [lived("DAEMON-a", 240, 70), lived("DAEMON-b", 170, 74, { step: "daemon.crash.abnormal_exit" }), boot(RUN, 102)],
    [{ at: minutesAgo(60), rows: [], gz: true }]);
  outgrowBudget(world, archivesOf(world)[0]);
  const decision = decide(world);
  assert.deepEqual([decision.tier, decision.recent_crashes, decision.sleep_s, decision.reason], [0, 0, 0, "isolated"], decision.stderr);
  assert.equal("error" in decision, false, "a read that did not fail names no error");

  // The median holds the busy runs only. With these two parks of one minute counted in, 50 minutes would read as a long life.
  const parked = ledger(t, [
    lived("DAEMON-a", 240, 70), lived("DAEMON-b", 170, 74),
    lived("DAEMON-park-1", 160, 1, { clean_step: "daemon.idle_starved.enter" }),
    lived("DAEMON-park-2", 150, 1, { step: "daemon.crash.abnormal_exit", exit_code: 78, stop_detail: "confirmed empty PR board and no task that can start" }),
    boot(RUN, 50),
  ]);
  assert.equal(decide(parked).reason, "short_lifetime");
});

test("W1-T20358 criterion 2: an archive over the read budget ends the read", (t) => {
  const world = ledger(t, [boot(RUN, 102)], [
    { at: minutesAgo(200), rows: [], gz: true },
    { at: minutesAgo(90), rows: [boot("DAEMON-a", 240), boot("DAEMON-b", 170)] },
  ]);
  outgrowBudget(world, archivesOf(world)[0]);
  const decision = decide(world);
  assert.deepEqual([decision.tier, decision.sleep_s, decision.reason], [0, 0, "isolated"], decision.stderr);
  assert.equal(decision.stderr, "");
});

test("W1-T20358 criterion 3: the pause rule and its cap are unchanged", (t) => {
  // Not gzip at all: that history can't be read, so the pause stays at the top.
  const broken = ledger(t, [boot(RUN, 102)], [{ at: minutesAgo(90), rows: [], gz: true }]);
  writeFileSync(join(broken.dir, archivesOf(broken)[0]), "not gzip");
  const unread = decide(broken);
  assert.deepEqual([unread.tier, unread.recent_crashes, unread.sleep_s, unread.reason], [TOP_TIER, null, CAP_S, "unreadable_history"]);

  const history = [lived("DAEMON-a", 300, 70), lived("DAEMON-b", 220, 74)];
  // Each earlier short crash doubles the pause, up to the cap, also when no lifetime was kept for those runs.
  for (const [earlier, tier, seconds] of [[0, 1, 1.875], [1, 2, 3.75], [2, 3, 7.5], [6, 7, 120], [7, 7, 120]] as const) {
    const loop = Array.from({ length: earlier }, (_, i) => [boot(`DAEMON-loop-${i}`, 20 - i), shortCrash(`DAEMON-loop-${i}`, 19.5 - i)]).flat();
    const decision = decide(ledger(t, [...history, boot("DAEMON-b", 294), ...loop, boot(RUN, 1)]));
    assert.deepEqual([decision.tier, decision.recent_crashes, decision.sleep_s, decision.reason],
      [tier, earlier + 1, seconds, "short_lifetime"], `after ${earlier} earlier short crashes`);
  }
  // The streak is counted through a rotation, so a loop never looks like a first crash.
  assert.equal(decide(shortRunWithRotatedStreak(t)).recent_crashes, 2);
});

test("W1-T20358 criterion 4: a failed history read names its error on the row", (t) => {
  const world = ledger(t, [boot(RUN, 102)], [{ at: minutesAgo(90), rows: [], gz: true }]);
  writeFileSync(join(world.dir, archivesOf(world)[0]), "not gzip");
  const decision = decide(world);
  assert.equal(decision.reason, "unreadable_history");
  assert.equal(decision.error, "incorrect header check");
  assert.match(decision.stderr, /could not read daemon crash history \(incorrect header check\)/);
});

test("W1-T20417 criterion 1: a long run with two kept lifetimes records archives_read 0", (t) => {
  const decision = decide(longRunWithRotation(t));
  assert.equal(decision.reason, "isolated");
  assert.equal(decision.archives_read, 0);
});

test("W1-T20417 criterion 2: a short run whose streak reads one rotation records archives_read 1", (t) => {
  const decision = decide(shortRunWithRotatedStreak(t));
  assert.equal(decision.reason, "short_lifetime");
  assert.equal(decision.archives_read, 1);
});

test("W1-T20417 criterion 3: a long run with two kept lifetimes never opens an unreadable archive", (t) => {
  const world = longRunWithRotation(t);
  writeFileSync(join(world.dir, archivesOf(world)[0]), "not gzip");
  const decision = decide(world);
  assert.equal(decision.reason, "isolated", decision.stderr);
  assert.equal(decision.stderr, "");
  assert.equal(decision.archives_read, 0);
});

test("W1-T20417 criterion 4: a short run's streak still counts a shortCrash found in a rotation", (t) => {
  const decision = decide(shortRunWithRotatedStreak(t));
  assert.deepEqual([decision.tier, decision.recent_crashes, decision.sleep_s, decision.reason],
    [2, 2, 3.75, "short_lifetime"], decision.stderr);
  assert.equal(decision.archives_read, 1);
});
