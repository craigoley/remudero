/**
 * W1-T17056 — a restarted daemon keeps the tick-read interval it learned.
 *
 * A lane refill reuses the tick's published read only when that read is younger than the median gap between tick
 * reads. The gaps used to live in memory, so each restart had none until its second tick read, and every refill
 * before that read every pull request again.
 *
 * Each "daemon" below is a run of the real daemon command over a temporary root: only the read plane's thread, the
 * boot side effects and the loop body are replaced. A second run over the same root is the restart.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonCommand } from "#src/cli/commands/daemon.js";
import { clockFromMillisFn } from "#src/lib/clock.js";
import type { DaemonDeps, DaemonSummary } from "#src/lib/daemon.js";
import { lastClosedWakePath, sweepWakeMarkerPath, writeSweepWakeMarkerAtomic } from "#src/lib/github-event-wake.js";
import type { Plan } from "#src/lib/plan.js";
import { createRefillReader } from "#src/lib/refill-snapshot-reuse.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommandHost } from "#test/helpers/run-task-test.js";

type Deps = NonNullable<Parameters<typeof daemonCommand>[1]>;
type Row = Record<string, unknown> & { step: string };
type Merged = (id: string) => boolean;

const GAPS_FILE = "refill-read-gaps.json";
const INTERVAL = 60_000;
const DOWNTIME = 6 * 60 * 60_000;
const STARTED_AT = Date.parse("2026-12-16T05:49:00Z");
const stopped: DaemonSummary = { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };

function daemonRoot(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17056-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const clock = { ms: STARTED_AT };
  let reads = 0;
  const deps: Deps = {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, now: () => clock.ms,
    startGithubAppRefresh: () => ({ armed: false }),
    applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    startGitCredentialSocket: async () => undefined, startMemoryCensus: () => () => {},
    startReadPlane: (() => ({
      // Read n credits task R<n>, so the merged set a refill returns names the read it came from.
      read: async ({ plan }: { plan: unknown }) => {
        const id = `R${++reads}`;
        return { generation: reads, source: "inline", readStartedAtMs: clock.ms, settledAtMs: clock.ms, facts: { plan, openBranches: [],
          projection: [[id, { taskId: id, merged: true, status: "merged", source: "credit" }]], creditUpdates: [], openPrViews: [] } };
      },
      stop: async () => {},
    })) as never,
  };
  const state = join(root, "state");
  return {
    root, state, clock, reads: () => reads,
    refillRows: (): Row[] => readFileSync(join(state, "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line) as Row).filter((row) => row.step === "dispatch.refill_read"),
    run: async (loop: (ports: { tick: () => Promise<Merged>; refill: () => Promise<Merged> }) => Promise<void>) => {
      let looped = false;
      const code = await daemonCommand(["--allow-self-target", "--plan", planPath], { ...deps,
        runDaemon: async (plan: Plan, ports: DaemonDeps) => {
          await loop({ tick: async () => ports.refreshMergedAsync!(plan), refill: async () => ports.refreshMergedForRefill!(plan) });
          looped = true;
          return stopped;
        } }, daemonCommandHost());
      assert.equal(code, 0);
      assert.equal(looped, true, "the loop body ran to its end");
    },
  };
}

/** A daemon that learns one gap of INTERVAL, then is gone for DOWNTIME. */
async function predecessorRan(f: ReturnType<typeof daemonRoot>): Promise<void> {
  await f.run(async ({ tick }) => {
    await tick();
    f.clock.ms += INTERVAL;
    await tick();
  });
  assert.equal(f.reads(), 2, "positive control: the predecessor made two tick reads");
  f.clock.ms += DOWNTIME;
}

function picked(row: Row | undefined) {
  return row && Object.fromEntries(["decision", "reason", "snapshot_age_ms", "read_interval_ms", "read_interval_from", "read_interval_history"]
    .map((key) => [key, row[key]]));
}

/** A reader over `stateDir` alone, its snapshot always `ageMs` old. */
function readerOver(stateDir: string, ageMs = 5_000) {
  const rows: Row[] = [];
  let reads = 0;
  const reader = createRefillReader<string>({
    read: async () => { reads++; return () => false; },
    published: () => ({ atMs: STARTED_AT, merged: new Set(["snap"]) }),
    clock: clockFromMillisFn(() => STARTED_AT + ageMs), log: (step, extra) => { rows.push({ step, ...extra }); }, stateDir,
  });
  return { reader, rows, reads: () => reads };
}

function stateDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t17056-state-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("W1-T17056 criterion 1: a restarted daemon's first refill reuses the read its one tick just published", async (t) => {
  const f = daemonRoot(t);
  await predecessorRan(f);
  await f.run(async ({ tick, refill }) => {
    await tick();
    assert.equal(f.reads(), 3, "the restarted daemon made one tick read of its own");
    f.clock.ms += 5_000;
    const merged = await refill();
    assert.deepEqual(picked(f.refillRows().at(-1)), { decision: "reuse", reason: "fresh", snapshot_age_ms: 5_000,
      read_interval_ms: INTERVAL, read_interval_from: "predecessor", read_interval_history: "restored" });
    assert.equal(f.reads(), 3, "THE CLAIM: the refill read nothing");
    assert.equal(merged("R3"), true, "it selects against this daemon's own tick read");
    assert.equal(merged("R2"), false, "never against a read the predecessor made");
  });
});

test("W1-T17056 criterion 1: the saved history keeps the most recent gaps, and a row says whose gaps the interval rests on", async (t) => {
  const dir = stateDir(t);
  const first = readerOver(dir);
  let atMs = STARTED_AT;
  first.reader.observeRead(atMs);
  for (let i = 0; i < 40; i++) first.reader.observeRead(atMs += i < 8 ? 1_000 : INTERVAL);
  await first.reader.refill("plan");
  assert.equal(first.rows.at(-1)?.read_interval_from, "this-run");
  assert.equal(first.rows.at(-1)?.read_interval_history, "fresh");
  assert.deepEqual(JSON.parse(readFileSync(join(dir, GAPS_FILE), "utf8")), { gapsMs: Array(32).fill(INTERVAL) }, "the eight oldest gaps are gone");
  assert.deepEqual(readdirSync(dir), [GAPS_FILE], "each save left only the finished file");

  const second = readerOver(dir);
  const from = async () => { await second.reader.refill("plan"); return second.rows.at(-1)?.read_interval_from; };
  second.reader.observeRead(atMs = STARTED_AT + DOWNTIME);
  assert.equal(await from(), "predecessor");
  second.reader.observeRead(atMs += 2 * INTERVAL);
  assert.equal(await from(), "both");
  assert.equal(second.reader.readIntervalMs(), INTERVAL);
  for (let i = 0; i < 31; i++) second.reader.observeRead(atMs += 2 * INTERVAL);
  assert.equal(await from(), "this-run", "32 gaps of its own push out every restored one");
  assert.equal(second.reader.readIntervalMs(), 2 * INTERVAL);
});

test("W1-T17056 criterion 2: the time a daemon was down is never a gap", async (t) => {
  const f = daemonRoot(t);
  await predecessorRan(f);
  const saved = () => JSON.parse(readFileSync(join(f.state, GAPS_FILE), "utf8"));
  await f.run(async ({ tick, refill }) => {
    assert.deepEqual(saved(), { gapsMs: [INTERVAL] }, "the predecessor saved its one gap, and no read time");
    await tick();
    assert.deepEqual(saved(), { gapsMs: [INTERVAL] }, "this daemon's first read closes no gap");
    f.clock.ms += INTERVAL + 1;
    await refill();
    assert.equal(f.refillRows().at(-1)?.read_interval_ms, INTERVAL, "the six hours between the daemons are not in the median");
    assert.equal(f.refillRows().at(-1)?.reason, "stale", "so a read older than the real interval is not reused");
    f.clock.ms += INTERVAL - 1;
    await tick();
    assert.deepEqual(saved(), { gapsMs: [INTERVAL, 2 * INTERVAL] }, "its own second read closes its first gap");
  });
});

test("W1-T17056 criterion 3: a missing, malformed or unreadable history reads afresh, and the row says why it was not used", async (t) => {
  const fresh = readerOver(stateDir(t));
  fresh.reader.observeRead(STARTED_AT);
  await fresh.reader.refill("plan");
  assert.equal(fresh.reads(), 1);
  assert.deepEqual(picked(fresh.rows.at(-1)), { decision: "read", reason: "no-interval", snapshot_age_ms: 5_000,
    read_interval_ms: null, read_interval_from: null, read_interval_history: "fresh" });

  const malformed = /^unreadable: not a tick-read gap history$/;
  const cases: Array<[string, RegExp]> = [
    ["", /^unreadable: .*JSON/], [`{"gapsMs":[${INTERVAL}`, /^unreadable: .*JSON/], ["null", malformed], ["[60000]", malformed],
    ["{}", malformed], [`{"gapsMs":${INTERVAL}}`, malformed], [`{"gapsMs":[${INTERVAL},"${INTERVAL}"]}`, malformed],
    [`{"gapsMs":[${INTERVAL},null]}`, malformed], [`{"gapsMs":[${INTERVAL},0]}`, malformed], [`{"gapsMs":[${INTERVAL},-1]}`, malformed],
    [`{"gapsMs":[${INTERVAL},1e999]}`, malformed],
  ];
  for (const [text, why] of cases) {
    const dir = stateDir(t);
    writeFileSync(join(dir, GAPS_FILE), text);
    const { reader, rows, reads } = readerOver(dir);
    reader.observeRead(STARTED_AT);
    await reader.refill("plan");
    assert.equal(reads(), 1, `${JSON.stringify(text)} reads afresh`);
    assert.equal(rows.at(-1)?.reason, "no-interval");
    assert.match(String(rows.at(-1)?.read_interval_history), why, JSON.stringify(text));
    reader.observeRead(STARTED_AT + INTERVAL);
    const next = readerOver(dir);
    await next.reader.refill("plan");
    assert.equal(next.rows.at(-1)?.read_interval_history, "restored", "the next learned gap replaces the bad file");
    assert.equal(next.reads(), 0);
  }
});

test("W1-T17056 criterion 3: a daemon that can neither read nor save its history still ticks and refills, and logs both", async (t) => {
  const f = daemonRoot(t);
  // A directory in the file's place refuses the read and the save, as a real file system error would.
  mkdirSync(join(f.state, GAPS_FILE, "in-the-way"), { recursive: true });
  await f.run(async ({ tick, refill }) => {
    await tick();
    f.clock.ms += 5_000;
    assert.equal((await refill())("R2"), true);
    assert.equal(f.refillRows().at(-1)?.reason, "no-interval");
    assert.match(String(f.refillRows().at(-1)?.read_interval_history), /^unreadable: EISDIR/);
    f.clock.ms += INTERVAL;
    assert.equal((await tick())("R3"), true, "the tick's read is published though the save fails");
    const failed = f.refillRows().at(-1);
    assert.match(String(failed?.read_interval_save_failed), /refill-read-gaps\.json/);
    assert.equal(failed?.decision, undefined, "the failed save's row claims no refill decision");
    f.clock.ms += 5_000;
    assert.equal((await refill())("R3"), true);
    assert.equal(f.reads(), 3, "the gap the daemon learned itself still lets a refill reuse the read");
    assert.equal(f.refillRows().at(-1)?.read_interval_from, "this-run");
  });
});

test("W1-T17056 criterion 4: with a restored interval a missing, outdated or merged-past snapshot still reads afresh", async (t) => {
  const f = daemonRoot(t);
  await predecessorRan(f);
  const markerPath = sweepWakeMarkerPath(f.root);
  await f.run(async ({ tick, refill }) => {
    const refused = async (reason: string) => {
      const before = f.refillRows().length, merged = await refill(), rows = f.refillRows();
      assert.equal(rows.length, before + 1);
      assert.deepEqual([rows.at(-1)?.decision, rows.at(-1)?.reason, rows.at(-1)?.read_interval_ms], ["read", reason, INTERVAL]);
      assert.equal(merged(`R${f.reads()}`), true, `${reason}: the refill selects against the read it just made`);
    };
    const reused = async () => {
      const before = f.reads();
      await refill();
      assert.equal(f.refillRows().at(-1)?.decision, "reuse", "positive control: the restored interval is in force");
      assert.equal(f.reads(), before);
    };
    await refused("no-snapshot");
    await tick();
    f.clock.ms += INTERVAL - 1;
    await reused();
    f.clock.ms += 1;
    const atTheInterval = f.reads();
    await refused("stale");
    assert.equal(f.reads(), atTheInterval + 1);

    // As serve leaves them: the closed wake kept apart, and a later check_run over the coalesced marker.
    f.clock.ms += 1_000;
    const wake = (deliveryId: string, event: string, action: string) =>
      ({ deliveryId, repository: "o/r", event, action, receivedAtIso: new Date(f.clock.ms).toISOString() });
    writeSweepWakeMarkerAtomic(lastClosedWakePath(markerPath), wake("d-merge", "pull_request", "closed"));
    f.clock.ms += 1_000;
    writeSweepWakeMarkerAtomic(markerPath, wake("d-check", "check_run", "completed"));
    const beforeTheMerge = f.reads();
    await refused("merge-wake");
    assert.equal(f.reads(), beforeTheMerge + 1);
    f.clock.ms += 1_000;
    await reused();
  });
});
