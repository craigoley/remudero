// W1-T13418. On the fleet host every usage read has weekly windows and no five-hour window: the CLI
// /usage panel prints "Current week" lines only, and the SDK answer it is rendered from (same function in
// CLI 2.1.337) carries `five_hour: null`. The daemon probe asked the SDK, dropped that answer, and spawned
// the CLI for every read. And with the governor off an unreadable read wrote nothing, so the last good
// `daemon.headroom` row stood as current. These tests feed the probe's production pieces (the SDK
// mapping, the CLI parse half and their composition) with readings and outputs shaped as the host's.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HEADROOM_SAMPLE_MAX_AGE_MS, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import * as headroom from "#src/lib/headroom.js";
import {
  NO_USAGE_PANEL_REASON,
  SDK_NO_USABLE_WINDOWS_REASON,
  SDK_WEEKLY_ONLY_REASON,
  USAGE_READ_NO_REASON,
  headroomExhausted,
  parseUsage,
  readUsagePreferringSdk,
  usageOutputShape,
  sdkProbeSnapshot,
  type UsageProbeStage,
  type UsageSnapshot,
} from "#src/lib/headroom.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { RunResult } from "#src/lib/run-result.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WEEKLY_ONLY_OUTPUT = readFileSync(join(REPO_ROOT, "test/fixtures/usage/usage-weekly-only-no-session.txt"), "utf8");
const NO_PANEL_OUTPUT = readFileSync(join(REPO_ROOT, "test/fixtures/usage/usage-no-account-panel.txt"), "utf8");

// The `shape` the host's own rows carried for these two outputs (core ledger, 2026-12-13 06:31Z and 23:26Z).
const LIVE_WEEKLY_ONLY_SHAPE = "14 lines: You are currently using your sub |  | Current week (all models) | Current week (Fable) |  | What's contributing to your usag | Approximate · sessions on this m |  | Last ##h · #### requests · ### s | ##%  * * sessions * * · * to ##  |  | Last #d · ##### requests · ####  | ##%  * * sessions * * · * to ##  | ##%  * * * you * * · * /*";
const LIVE_NO_PANEL_SHAPE = "11 lines: You are currently using your sub |  | What's contributing to your usag | Approximate · sessions on this m |  | Last ##h · #### requests · ### s | ##%  * * sessions * * · * to # * |  | Last #d · ##### requests · ####  | ##%  * * sessions * * · * to ##  | ##%  * * * you * * · * /*";

/** The SDK 0.3.337 `get_usage` answer, whole, as the probe session returns it (`behaviors` is skipped). */
function sdkAnswer(rateLimits: unknown): unknown {
  return {
    session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 812, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: rateLimits,
    behaviors: null,
  };
}

/** The host's answer: weekly windows, no five-hour window. */
const weeklyOnlyAnswer = (allModels = 7, fiveHour: unknown = null): unknown => sdkAnswer({
  five_hour: fiveHour,
  seven_day: { utilization: allModels, utilization_precise: allModels + 0.2, resets_at: "2026-12-20T05:00:00.000Z" },
  seven_day_oauth_apps: null,
  seven_day_opus: null,
  seven_day_sonnet: null,
  model_scoped: [{ display_name: "Fable", utilization: 0, utilization_precise: 0, resets_at: "2026-12-20T05:00:00.000Z" }],
  extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null },
});

/** The host's answer since 2026-12-13 ~23:26Z, beside the CLI output with no account panel. */
const NO_LIMITS_ANSWER = sdkAnswer(null);

interface ProbeRow { stage: UsageProbeStage; reason: string; shape?: string }

/**
 * A STAND-IN for run-task.ts's private `parseUsageReporting`, which this suite may not import. The parse
 * and the shape are the production `parseUsage` and `usageOutputShape`; only the stage labels are restated.
 * No assertion here rests on it alone: the production reader's rows for a no-panel output are pinned by
 * test/routing/the-usage-probe-reads-the-current-usage-output.test.ts (W1-T12153 criterion 3).
 */
function cliHalfStandIn(out: string, sink: (stage: UsageProbeStage, reason: string, shape?: string) => void): UsageSnapshot | undefined {
  let snap: UsageSnapshot;
  try {
    snap = parseUsage(out);
  } catch (e) {
    sink("parse", (e as Error).message, usageOutputShape(out));
    return undefined;
  }
  if (!snap.session) sink("weekly-only", "no 'Current session:' line in /usage output; read the weekly windows only", usageOutputShape(out));
  return snap;
}

/** The daemon's probe as `readUsageSnapshotPreferSdk` composes it: the SDK half maps the answer, the CLI
 *  half parses the output, every report goes to the row sink and to the daemon's reporter. */
function probe(answers: () => { sdk: unknown; cli: string }, seen: { rows: ProbeRow[]; cliRuns: number; at: number[] }, now?: () => number) {
  return (onUnreadable?: (stage: string, reason: string) => void): Promise<UsageSnapshot | undefined> => {
    if (now) seen.at.push(now());
    const { sdk, cli } = answers();
    return readUsagePreferringSdk(
      async (sink) => sdkProbeSnapshot(sdk, sink),
      (sink) => { seen.cliRuns++; return cliHalfStandIn(cli, sink); },
      (stage, reason, shape) => { seen.rows.push({ stage, reason, ...(shape !== undefined ? { shape } : {}) }); onUnreadable?.(stage, reason); },
      () => false,
    );
  };
}

const newSeen = () => ({ rows: [] as ProbeRow[], cliRuns: 0, at: [] as number[] });

// The sdk half is sdkProbeSnapshot's own report; the parse half is the stand-in's report of parseUsage's message.
const BOTH_UNREADABLE_REASON = `sdk: ${SDK_NO_USABLE_WINDOWS_REASON}; parse: ${NO_USAGE_PANEL_REASON}`;

function fixturePlan(): { plan: Plan; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t13418-`));
  const file = join(dir, "tasks.yaml");
  writeFileSync(file, "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n");
  return { plan: loadPlan(file), dir };
}

type Line = { step: string; extra: Record<string, unknown> };
const newClock = () => ({ nowMs: Date.parse("2026-12-13T23:00:00.000Z") });

/** An idle daemon whose every tick is past the sampling bound, stopped after `reads` usage reads. */
async function idleDaemon(readUsage: NonNullable<DaemonDeps["readUsage"]>, reads: () => number, stopAfter: number, opts: { headroomEnabled: boolean; unreadableDegradedLimit?: number; headroomParkCeilingMs?: number }, clock = newClock(), sweep?: () => Promise<void>) {
  const { plan, dir } = fixturePlan();
  const lines: Line[] = [];
  let spawned = 0;
  try {
    const summary = await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async (id) => { spawned++; return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" } as RunResult; },
      sweepLight: async () => {},
      ...(sweep ? { sweep } : {}),
      readUsage,
      now: () => new Date(clock.nowMs),
      sleep: async () => { clock.nowMs += HEADROOM_SAMPLE_MAX_AGE_MS + 1_000; },
      checkStop: () => (reads() >= stopAfter ? "W1-T13418 proof done" : undefined),
      log: (step, extra = {}) => lines.push({ step, extra }),
    }, opts);
    return { summary, lines, spawned };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** One long in-flight phase: `runOne` waits for six sleeps, each past the sampling bound. */
async function longPhase(readUsage: NonNullable<DaemonDeps["readUsage"]>, headroomEnabled: boolean, clock: { nowMs: number }) {
  const { plan, dir } = fixturePlan();
  const lines: Line[] = [];
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let sleeps = 0;
  try {
    await runDaemon(plan, {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => false,
      runOne: async (id) => { await gate; return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" } as RunResult; },
      sweepLight: async () => {},
      readUsage,
      now: () => new Date(clock.nowMs),
      sleep: async () => { sleeps++; clock.nowMs += HEADROOM_SAMPLE_MAX_AGE_MS + 1_000; if (sleeps >= 6) release?.(); },
      log: (step, extra = {}) => lines.push({ step, extra }),
    }, { max: 1, headroomEnabled });
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── criterion 1 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T13418 criterion 1: the host's weekly-only SDK answer is read as its weekly windows, with no CLI spawned for it", async () => {
  for (const fiveHour of [null, { utilization: null, utilization_precise: null, resets_at: null }]) {
    const seen = newSeen();
    const snap = await probe(() => ({ sdk: weeklyOnlyAnswer(7, fiveHour), cli: NO_PANEL_OUTPUT }), seen)();
    assert.deepEqual(snap, {
      billingMode: "subscription",
      weekly: [
        { label: "all models", percentUsed: 7, resetsAt: "2026-12-20T05:00:00.000Z" },
        { label: "Fable", percentUsed: 0, resetsAt: "2026-12-20T05:00:00.000Z" },
      ],
    }, `five_hour ${JSON.stringify(fiveHour)}`);
    assert.equal(snap && "session" in snap, false, "no session window is made up");
    assert.equal(seen.cliRuns, 0, "the CLI probe is not spawned for a readable SDK answer");
    assert.deepEqual(seen.rows.map((r) => [r.stage, r.reason]), [["weekly-only", SDK_WEEKLY_ONLY_REASON]]);
  }
});

test("W1-T13418 criterion 1: the weekly-only row carries the answer's shape, key names and which are null, and no value", async () => {
  const seen = newSeen();
  await probe(() => ({ sdk: weeklyOnlyAnswer(63), cli: NO_PANEL_OUTPUT }), seen)();
  const shape = seen.rows[0]?.shape ?? "";
  assert.match(shape, /^keys session,subscription_type,rate_limits_available,rate_limits,behaviors; rate_limits\{five_hour=null,seven_day\{utilization,utilization_precise,resets_at\},/);
  assert.match(shape, /seven_day_opus=null/);
  assert.match(shape, /model_scoped\[1\]\{display_name,utilization,utilization_precise,resets_at\}/);
  assert.match(shape, /extra_usage\{is_enabled,monthly_limit=null,used_credits=null,utilization=null\}/);
  for (const value of ["63", "max", "Fable", "2026", "true", "812"]) assert.equal(shape.includes(value), false, `no value in the shape: ${value}`);
});

test("W1-T13418 criterion 1: the weekly-only reading is what the governor decides on", async () => {
  const read = async (pct: number) => (await probe(() => ({ sdk: weeklyOnlyAnswer(pct), cli: NO_PANEL_OUTPUT }), newSeen())())!;
  assert.equal(headroomExhausted(await read(10), headroom.HEADROOM_LIMIT_PCT), null);
  const held = headroomExhausted(await read(99), headroom.HEADROOM_LIMIT_PCT);
  assert.equal(held?.window, "weekly (all models)");
  assert.equal(held?.percentUsed, 99);
});

test("W1-T13418 criterion 1: an answer with a usable five-hour window still reads as before, with its session window", async () => {
  const seen = newSeen();
  const snap = await probe(() => ({ sdk: weeklyOnlyAnswer(7, { utilization: 18, utilization_precise: 18.4, resets_at: "2026-12-13T20:00:00.000Z" }), cli: NO_PANEL_OUTPUT }), seen)();
  assert.deepEqual(snap?.session, { percentUsed: 18, resetsAt: "2026-12-13T20:00:00.000Z" });
  assert.equal(snap?.weekly.length, 2);
  assert.deepEqual(seen.rows, [], "a full reading writes no probe row");
  assert.equal(seen.cliRuns, 0);
});

// ── criterion 2 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T13418 criterion 2: with the governor off, each unreadable episode of the main loop writes one row, and a readable read ends it", async () => {
  const seen = newSeen();
  const clock = newClock();
  // good, three unreadable, good, unreadable: the host's two answers in the order a day can bring them.
  const script = [true, false, false, false, true, false];
  const readUsage = probe(() => (script[seen.at.length - 1] ?? false)
    ? { sdk: weeklyOnlyAnswer(41), cli: WEEKLY_ONLY_OUTPUT }
    : { sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }, seen, () => clock.nowMs);
  const { summary, lines, spawned } = await idleDaemon(readUsage, () => seen.at.length, script.length, { headroomEnabled: false }, clock);
  assert.ok(seen.at.length >= script.length, `control: the daemon read usage ${seen.at.length} times`);
  const rows = lines.filter((l) => l.step === "daemon.headroom.unavailable");
  assert.equal(rows.length, 2, "one row per episode, not one per unreadable read");
  for (const row of rows) {
    assert.equal(row.extra.enforced, false);
    assert.equal(row.extra.reason, BOTH_UNREADABLE_REASON, "the reason names both halves and the no-panel case");
  }
  assert.deepEqual(rows.map((r) => r.extra.last_good_age_ms), [seen.at[1] - seen.at[0], seen.at[5] - seen.at[4]], "the age of the last good reading");
  assert.ok((rows[0].extra.last_good_age_ms as number) > 0);
  assert.equal(lines.filter((l) => l.step === "daemon.headroom" && l.extra.window === "weekly (all models)").length >= 2, true, "control: both good reads wrote their reading");
  assert.equal(lines.some((l) => /^daemon\.headroom\.(degraded|park_ceiling)/.test(l.step)), false, "never a hold or a park");
  assert.equal(summary.stopReason, "stopped");
  assert.equal(spawned, 0, "control: nothing was runnable, so the loop only idled");
});

test("W1-T13418 criterion 2: with the governor off and the full pass running beside the reads, an episode is still one row", async () => {
  const seen = newSeen();
  const clock = newClock();
  let passes = 0;
  const readUsage = probe(() => seen.at.length === 1 ? { sdk: weeklyOnlyAnswer(41), cli: WEEKLY_ONLY_OUTPUT } : { sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }, seen, () => clock.nowMs);
  const { lines } = await idleDaemon(readUsage, () => seen.at.length, 4, { headroomEnabled: false }, clock, async () => { passes++; });
  assert.ok(passes >= 1, `control: the full pass ran (${passes})`);
  const rows = lines.filter((l) => l.step === "daemon.headroom.unavailable");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].extra.reason, BOTH_UNREADABLE_REASON);
  assert.equal(rows[0].extra.last_good_age_ms, seen.at[1] - seen.at[0]);
});

test("W1-T13418 criterion 2: with no readable read in this process the row's age is null, never 0", async () => {
  const never = newSeen();
  const { lines: blind } = await idleDaemon(probe(() => ({ sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }), never), () => never.cliRuns, 3, { headroomEnabled: false });
  const blindRows = blind.filter((l) => l.step === "daemon.headroom.unavailable");
  assert.equal(blindRows.length, 1, "three unreadable reads with no good one are one episode");
  assert.equal(blindRows[0].extra.last_good_age_ms, null, "no good reading in this process: null, never 0");
  assert.equal(never.cliRuns, 3, "control: the CLI half ran for each unreadable SDK answer");
});

test("W1-T13418 criterion 2: with the governor off, the in-flight sampler's unreadable read writes the episode's row", async () => {
  const clock = { nowMs: Date.parse("2026-12-13T23:00:00.000Z") };
  const seen = newSeen();
  const readUsage = probe(() => seen.at.length === 1 ? { sdk: weeklyOnlyAnswer(41), cli: WEEKLY_ONLY_OUTPUT } : { sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }, seen, () => clock.nowMs);
  const lines = await longPhase(readUsage, false, clock);
  assert.ok(seen.at.length >= 3, `control: the in-flight sampler read usage (${seen.at.length} reads)`);
  const rows = lines.filter((l) => l.step === "daemon.headroom.unavailable");
  assert.equal(rows.length, 1, "one row for the episode, however many in-flight reads stay unreadable");
  assert.equal(rows[0].extra.source, "in-flight");
  assert.equal(rows[0].extra.enforced, false);
  assert.equal(rows[0].extra.reason, BOTH_UNREADABLE_REASON);
  assert.equal(rows[0].extra.last_good_age_ms, seen.at[1] - seen.at[0]);
  assert.equal(lines.filter((l) => l.step === "daemon.headroom" && l.extra.source === "in-flight").length, 0, "no reading is made up for it");
});

test("W1-T13418 criterion 2: an in-flight read that throws is an unreadable read, named by its error", async () => {
  const clock = { nowMs: Date.parse("2026-12-13T23:00:00.000Z") };
  let calls = 0;
  const good = probe(() => ({ sdk: weeklyOnlyAnswer(41), cli: WEEKLY_ONLY_OUTPUT }), newSeen());
  const lines = await longPhase(async (report) => {
    calls++;
    if (calls === 1) return good(report);
    throw new Error("usage probe session closed");
  }, false, clock);
  assert.ok(calls >= 3, `control: the sampler read (${calls} reads)`);
  const rows = lines.filter((l) => l.step === "daemon.headroom.unavailable");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].extra.reason, "read threw: usage probe session closed");
  assert.equal(rows[0].extra.source, "in-flight");
});

test("W1-T13418 criterion 2: a read that reports no reason is named as such, never left blank", () => {
  const episode = new headroom.UnreadableUsageEpisode();
  assert.deepEqual(episode.unreadable(5, []), { enforced: false, reason: USAGE_READ_NO_REASON, last_good_age_ms: null });
  assert.equal(episode.unreadable(6, ["sdk: x"]), undefined, "inside an episode");
  episode.readable(10);
  assert.deepEqual(episode.unreadable(25, ["sdk: x"]), { enforced: false, reason: "sdk: x", last_good_age_ms: 15 });
});

// ── criterion 3 ──────────────────────────────────────────────────────────────────────────────────────

test("W1-T13418 criterion 3: an SDK answer with no usable weekly percentage gives no snapshot and falls back, never 0 percent", async () => {
  const answers: unknown[] = [
    NO_LIMITS_ANSWER,
    { ...(sdkAnswer(null) as object), subscription_type: null, rate_limits_available: false },
    sdkAnswer({ five_hour: null, seven_day: null }),
    sdkAnswer({ five_hour: null, seven_day: { utilization: null, resets_at: null }, model_scoped: [{ display_name: "Fable", utilization: null, resets_at: null }] }),
    sdkAnswer({ five_hour: { utilization: 30, resets_at: null }, seven_day: null, model_scoped: [] }),
    sdkAnswer({ five_hour: null, seven_day: { utilization: Number.NaN, resets_at: null } }),
    sdkAnswer({ five_hour: null, model_scoped: [{ utilization: 40, resets_at: null }] }),
    undefined,
    null,
    "",
  ];
  for (const answer of answers) {
    const rows: ProbeRow[] = [];
    assert.equal(sdkProbeSnapshot(answer, (stage, reason) => rows.push({ stage, reason })), undefined, JSON.stringify(answer));
    assert.deepEqual(rows, [{ stage: "sdk", reason: SDK_NO_USABLE_WINDOWS_REASON }]);
    const seen = newSeen();
    assert.equal(await probe(() => ({ sdk: answer, cli: NO_PANEL_OUTPUT }), seen)(), undefined);
    assert.equal(seen.cliRuns, 1, "the CLI is still asked when the SDK gives nothing");
  }
});

test("W1-T13418 criterion 3: the two CLI outputs decide as on origin/main through the production parser, each under its own reason", () => {
  const snap = parseUsage(WEEKLY_ONLY_OUTPUT);
  assert.equal(snap.session, undefined, "the weekly-only panel is read, with no session");
  assert.deepEqual(snap.weekly.map((w) => [w.label, w.percentUsed]), [["all models", 41], ["Fable", 0]]);
  assert.equal(usageOutputShape(WEEKLY_ONLY_OUTPUT), LIVE_WEEKLY_ONLY_SHAPE, "control: the fixture has the live output's shape");
  assert.throws(() => parseUsage(NO_PANEL_OUTPUT), { message: NO_USAGE_PANEL_REASON });
  assert.equal(usageOutputShape(NO_PANEL_OUTPUT), LIVE_NO_PANEL_SHAPE, "control: the fixture has the live output's shape");
});

test("W1-T13418 criterion 3: the change adds no percent constant and no limit", () => {
  const numbers = Object.entries(headroom).filter(([, v]) => typeof v === "number");
  assert.deepEqual(Object.fromEntries(numbers), { HEADROOM_LIMIT_PCT: 95, UNREADABLE_DEGRADED_LIMIT: 3 });
});

test("W1-T13418 criterion 3: with the governor on, the allowance, the park and the park ceiling decide as on origin/main", async () => {
  const seen = newSeen();
  const readUsage = probe(() => ({ sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }), seen);
  const { lines } = await idleDaemon(readUsage, () => seen.cliRuns, 6, { headroomEnabled: true, unreadableDegradedLimit: 2, headroomParkCeilingMs: 2 * (HEADROOM_SAMPLE_MAX_AGE_MS + 1_000) });
  const steps = lines.filter((l) => l.step.startsWith("daemon.headroom")).map((l) => [l.step, l.extra.consecutive_unreadable]);
  assert.deepEqual(steps, ORIGIN_MAIN_ENABLED_SEQUENCE);
  for (const row of lines.filter((l) => l.step === "daemon.headroom.unavailable")) {
    assert.equal("reason" in row.extra || "enforced" in row.extra, false, "the governor's own row is unchanged");
  }

  const clock = { nowMs: Date.parse("2026-12-13T23:00:00.000Z") };
  let calls = 0;
  const good = probe(() => ({ sdk: weeklyOnlyAnswer(41), cli: WEEKLY_ONLY_OUTPUT }), newSeen());
  const inFlight = await longPhase(async (report) => (++calls === 1 ? good(report) : probe(() => ({ sdk: NO_LIMITS_ANSWER, cli: NO_PANEL_OUTPUT }), newSeen())(report)), true, clock);
  assert.ok(calls >= 2, `control: reads happened (${calls})`);
  assert.equal(inFlight.filter((l) => l.step === "daemon.headroom.unavailable" && l.extra.source === "in-flight").length, 0, "the sampler stays silent with the governor on");
});

// Recorded by running the scenario above against origin/main 0127505ef's daemon.ts and headroom.ts.
const ORIGIN_MAIN_ENABLED_SEQUENCE: Array<[string, unknown]> = [
  ["daemon.headroom.unavailable", 1],
  ["daemon.headroom.unavailable", 2],
  ["daemon.headroom.degraded", 3],
  ["daemon.headroom.degraded", 4],
  ["daemon.headroom.park_ceiling_forced", 5],
  ["daemon.headroom.unavailable", 5],
  ["daemon.headroom.degraded", 6],
];
