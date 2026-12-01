/**
 * W1-T15462 — A MERGED FIX WHOSE DECLARED INCIDENT RECURS BEFORE THE DAEMON LOADS IT RECORDS THE BLOCKED TIME.
 *
 * W1-T15410 wants the restart cycle to price the time work waited for a merged daemon fix to load, and the RECON found
 * no measured signal of such work: no review, dispatch, fix or arm decision is gated on the daemon's boot sha, and
 * pricing the whole load wait as wall time collapses the restart horizon to about the restart cost. The signal built
 * here: a fix's task declares the incidents it ends (`ends_incidents`), and the stale daemon writes one
 * `daemon.blocked_on_loaded_code` row for each recurrence of one of them after the fix's commit was first read stale.
 * The cycle records the union of those intervals as `blocked_on_loaded_code_ms`, and prices nothing.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// NAMESPACE imports: the W1-T15462 exports do not exist at the merge base, and a named import would fail the whole
// file at load, which reads as "never ran" rather than as a red.
import * as cli from "#src/cli/commands/daemon.js";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import type { DeployWorthChange } from "#src/lib/deploy-judge.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { loadPlan, loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import * as cycle from "#src/lib/restart-cycle.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";

const MINUTE = 60_000;
const START = Date.parse("2026-12-01T10:00:00Z");
const STEP = "daemon.blocked_on_loaded_code";
const FULL = "0123456789abcdef".repeat(4);
const SHORT = "fedcba9876543210";
const SHORT_FULL = SHORT + "0".repeat(48);
const OTHER = "a".repeat(64);
const OLD = "a".repeat(40);
const NEW = "f".repeat(40);

const record = (id: string, extra: string) =>
  `- id: ${id}\n  title: t\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n${extra}`;
const catalog = (yaml: string): Plan => loadPlanFromYaml(yaml, "test-catalog.yaml");
const incident = (atMs: number, fingerprint: string, step = "incident.event") =>
  JSON.stringify({ ts: new Date(atMs).toISOString(), run_id: `INCIDENT-${atMs}`, task_id: "INCIDENT", step, fingerprint });

/** The replayed lifetime's clock, for a dependency a case overrides. */
const clock = { nowMs: START };
type Logged = { step: string; atMs: number; extra: Record<string, unknown> };

/** One lifetime that reads fresh for two minutes, then stale with `changes`, and replays `ledger` up to the clock. */
async function oneLifetime(changes: readonly DeployWorthChange[],
  ledger: readonly string[], extra: Partial<DaemonDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}blocked-on-loaded-code-`));
  try {
    const path = join(dir, "tasks.yaml");
    writeFileSync(path, record("A", ""));
    let nowMs = START;
    clock.nowMs = nowMs;
    const rows: Logged[] = [];
    await runDaemon(loadPlan(path), {
      ...hostIndependentDaemonDeps(),
      refreshMerged: () => () => true,
      runOne: async (taskId) => ({ taskId, runId: "unused", merged: true, costUsd: 0, verdict: "merged" }),
      now: () => new Date(nowMs),
      sleep: async () => { nowMs += MINUTE; clock.nowMs = nowMs; },
      sweep: async () => ({}),
      checkStop: () => (nowMs >= START + 12 * MINUTE ? "twelve minutes replayed" : undefined),
      checkFreshness: (): DaemonFreshness => nowMs < START + 2 * MINUTE ? { stale: false }
        : { stale: true, oldSha: OLD, newSha: NEW, changes },
      // The replayed ledger grows with the clock; a torn line is always in it.
      readLedgerLines: () => ledger.filter((line) => !line.startsWith("{\"") || Date.parse(String(JSON.parse(line).ts)) <= nowMs),
      log: (step, row = {}) => rows.push({ step, atMs: nowMs, extra: row }),
      ...extra,
    }, { sweepWallClockBoundMs: 24 * 60 * MINUTE, freshnessStalenessHorizonMs: 240 * MINUTE, freshnessMinLifetimeMs: 180 * MINUTE,
      freshnessQuietWindowMs: 60 * MINUTE });
    return rows;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const LEDGER = [
  incident(START + 1 * MINUTE, FULL), // before the fix's first stale reading at START + 2 min: no row
  incident(START + 5 * MINUTE, FULL),
  incident(START + 6 * MINUTE, SHORT_FULL, "incident.sampled"), // declared by its 16-hex feedback id
  incident(START + 7 * MINUTE, OTHER), // declared by no pending task
  "{torn",
];
const PLAN = catalog(record("W1-T900", `  ends_incidents: ["${FULL}", "${SHORT}"]\n`) + record("W1-T901", ""));
const FIX = [{ sha: "c".repeat(40), subject: "fix: x", files: ["src/lib/daemon.ts"], tasks: ["W1-T900"] }];

test("W1-T15462 criterion 1: a task record declares the incidents it ends, and a malformed declaration is refused", () => {
  assert.deepEqual(PLAN.byId.get("W1-T900")?.ends_incidents, [FULL, SHORT]);
  assert.equal("ends_incidents" in PLAN.byId.get("W1-T901")!, false, "absent stays absent");
  for (const bad of ["x", "[1]", `["${FULL.toUpperCase()}"]`, `["${FULL.slice(0, 20)}"]`, `"${FULL}"`]) {
    assert.throws(() => catalog(record("W1-T902", `  ends_incidents: ${bad}\n`)), /ends_incidents must be a list of incident fingerprints/, bad);
  }
  const fromPublic = cli.catalogTaskEndsIncidents(() => PLAN, () => undefined);
  assert.deepEqual(fromPublic("W1-T900"), [FULL, SHORT]);
  assert.equal(fromPublic("W1-T901"), undefined);
  const ops = catalog(record("W1-T903", `  ends_incidents: ["${OTHER}"]\n`));
  assert.deepEqual(cli.catalogTaskEndsIncidents(() => PLAN, () => ({ outcome: "ok", plan: ops }))("W1-T903"), [OTHER],
    "an ok ops snapshot is read for a task the public plan does not declare");
  for (const outcome of ["unreadable", "stale", "malformed", "auth_missing"] as const) {
    assert.equal(cli.catalogTaskEndsIncidents(() => PLAN, () => ({ outcome, plan: ops }))("W1-T903"), undefined, outcome);
  }
});

test("W1-T15462 criterion 2: the stale daemon writes one blocked row for each recurrence of an incident a pending fix ends", async () => {
  const rows = await oneLifetime(FIX, LEDGER, { taskEndsIncidents: cli.catalogTaskEndsIncidents(() => PLAN, () => undefined) });
  assert.ok(rows.filter((row) => row.step === "daemon.freshness_decision").length > 3, "the control: the stale daemon decided on many ticks");
  const blocked = rows.filter((row) => row.step === STEP);
  assert.deepEqual(blocked.map((row) => row.extra), [
    { what: "incident", fingerprint: FULL, incident_step: "incident.event", since_ms: START + 2 * MINUTE, until_ms: START + 5 * MINUTE,
      fix_task_ids: ["W1-T900"], fix_shas: ["c".repeat(40)], code_sha: OLD, origin_sha: NEW,
      lifetime_blocked_intervals: [[START + 2 * MINUTE, START + 5 * MINUTE]] },
    { what: "incident", fingerprint: SHORT_FULL, incident_step: "incident.sampled", since_ms: START + 2 * MINUTE, until_ms: START + 6 * MINUTE,
      fix_task_ids: ["W1-T900"], fix_shas: ["c".repeat(40)], code_sha: OLD, origin_sha: NEW,
      lifetime_blocked_intervals: [[START + 2 * MINUTE, START + 6 * MINUTE]] },
  ], "one row per recurrence, though every later tick reads it again; each carries the lifetime's union so far");
  assert.deepEqual(blocked.map((row) => row.atMs >= START + 5 * MINUTE), [true, true], "written once the recurrence is in the ledger");

  // Unread is named on its own row, once per error, and never read as no recurrence.
  const unreadable = await oneLifetime(FIX, LEDGER, { taskEndsIncidents: cli.catalogTaskEndsIncidents(() => PLAN, () => undefined),
    readLedgerLines: () => { if (clock.nowMs >= START + 2 * MINUTE) throw new Error("ledger: EIO"); return []; } });
  assert.deepEqual(unreadable.filter((row) => row.step === `${STEP}_unreadable`).map((row) => row.extra),
    [{ error: "ledger: EIO", fix_task_ids: ["W1-T900"] }]);
  assert.equal(unreadable.filter((row) => row.step === STEP).length, 0);
});

test("W1-T15462 criterion 2: no blocked row without a declared fix recurring after its first stale reading", async () => {
  const lookup = cli.catalogTaskEndsIncidents(() => PLAN, () => undefined);
  const cases: [string, typeof FIX, Partial<DaemonDeps>][] = [
    ["no catalog reader", FIX, {}],
    ["no pending commit names a task", [{ ...FIX[0]!, tasks: [] }], { taskEndsIncidents: lookup }],
    ["the named task declares no incident", [{ ...FIX[0]!, tasks: ["W1-T901"] }], { taskEndsIncidents: lookup }],
    ["the catalog throws", FIX, { taskEndsIncidents: () => { throw new Error("catalog unreadable"); } }],
  ];
  for (const [label, changes, extra] of cases) {
    const rows = await oneLifetime(changes, LEDGER, extra);
    assert.ok(rows.some((row) => row.step === "daemon.freshness_decision"), `the control: ${label} still decided`);
    assert.deepEqual(rows.filter((row) => row.step.startsWith(STEP)), [], label);
  }

  const fixes = cycle.pendingIncidentFixes(FIX, lookup);
  assert.deepEqual(fixes, [{ sha: "c".repeat(40), taskId: "W1-T900", fingerprints: [FULL, SHORT] }]);
  const read = (sha: string) => (sha === FIX[0]!.sha ? START + 2 * MINUTE : undefined);
  assert.deepEqual(cycle.blockedOnLoadedCodeRows([incident(START + 2 * MINUTE, FULL), incident(START + MINUTE, FULL)], fixes, read), [],
    "a recurrence at or before the fix's first stale reading is not blocked on it");
  assert.deepEqual(cycle.blockedOnLoadedCodeRows([incident(START + 9 * MINUTE, FULL)], fixes, () => undefined), [],
    "a fix never read stale blocks nothing");
  assert.deepEqual(cycle.blockedOnLoadedCodeRows([incident(START + 9 * MINUTE, OTHER), incident(START + 9 * MINUTE, FULL, "incident.filed")],
    fixes, read), [], "another fingerprint or another step is no recurrence");
});

const epoch = START;
const at = (ms: number) => new Date(epoch + ms).toISOString();
const row = (ms: number, step: string, fields: Record<string, unknown> = {}) => ({ ts: at(ms), step, ...fields });
function lifetime(blocked: readonly Record<string, unknown>[]) {
  return [
    row(0, "daemon.boot", { run_id: "old" }),
    row(50, "review.posted", { pr_url: "https://github.com/o/r/pull/9" }),
    row(110, "daemon.freshness_decision", { action: "defer", stale_since_ms: epoch + 100 }),
    row(120, "review.skipped_stale_reviewer_code", { pr: "1" }),
    ...blocked,
    row(200, "daemon.freshness_decision", { action: "restart", reason: "upper_age", old_sha: "old", new_sha: "new", stale_since_ms: epoch + 100 }),
    row(290, "daemon.freshness_drain.completed", { abandoned_in_flight_reviews: 0, waited_on: [] }),
    row(300, "daemon.freshness_exit", { phases_ms: { drain: 90, total: 100 } }),
    row(400, "daemon.boot", { run_id: "new" }),
    row(450, STEP, { since_ms: epoch + 400, until_ms: epoch + 440 }), // the successor's own lifetime: not this cycle's
    row(500, "review.posted", { pr_url: "https://github.com/o/r/pull/1" }),
  ];
}
const BLOCKED = [
  row(150, STEP, { since_ms: epoch + 50, until_ms: epoch + 150 }), // clipped to start at the material change, 100
  row(180, STEP, { since_ms: epoch + 120, until_ms: epoch + 180 }), // overlaps the first: the union counts 100..180 once
  row(190, STEP, { since_ms: epoch + 250, until_ms: epoch + 450 }), // clipped to end at the successor's start, 400
  row(195, STEP, { since_ms: epoch + 260, until_ms: epoch + 300 }), // inside the third
  row(196, STEP, { since_ms: "x", until_ms: epoch + 300 }), // malformed: read as no interval
];

test("W1-T15462 criterion 3: the restart cycle records the union of the blocked rows clipped to the cycle", () => {
  const with_ = cycle.restartCycleRow(lifetime(BLOCKED), epoch + 400);
  assert.ok(with_);
  assert.equal(with_.first_material_change_at, at(100), "the control: the cycle starts at the material change");
  assert.equal(with_.blocked_on_loaded_code_ms, 80 + 150, "100..180 and 250..400, each counted once");
  const without = cycle.restartCycleRow(lifetime([]), epoch + 400);
  assert.equal(without?.blocked_on_loaded_code_ms, 0, "no blocked row is 0, never null");
  assert.equal(cycle.blockedOnLoadedCodeMs([{ step: STEP, since_ms: 10, until_ms: 10 }, { step: "other", since_ms: 0, until_ms: 9 }], 0, 20), 0);
});

test("W1-T15462 criterion 3: the blocked time is record only and leaves waiting_cost_ms unchanged", () => {
  const with_ = cycle.restartCycleRow(lifetime(BLOCKED), epoch + 400);
  const without = cycle.restartCycleRow(lifetime([]), epoch + 400);
  assert.ok(with_ && without);
  assert.ok(with_.blocked_on_loaded_code_ms > 0, "the control: the blocked rows were read");
  assert.equal(with_.waiting_cost_ms, without.waiting_cost_ms);
  assert.equal(with_.restart_cost_ms, without.restart_cost_ms);
  assert.deepEqual({ ...with_, blocked_on_loaded_code_ms: 0 }, without, "nothing else in the row moves");
});

// W1-T15507 hardens the W1-T15462 code above: a blocked row's own start, and a union that a rotation cannot shorten.
test("W1-T15507 criterion 1: a blocked row runs from the fix's own first stale reading, never a live-edit restore's start", async () => {
  // A live-edit restore re-reads stale carrying the earlier edit episode's start (withLiveEditLadders' staleSinceMs). The
  // fix is first read at minute 4, so its recurrence at minute 5 is blocked from minute 4, never from the episode's 1.
  const restored = await oneLifetime(FIX, [incident(START + 5 * MINUTE, FULL)], {
    taskEndsIncidents: cli.catalogTaskEndsIncidents(() => PLAN, () => undefined),
    checkFreshness: (): DaemonFreshness => clock.nowMs < START + 4 * MINUTE ? { stale: false }
      : { stale: true, oldSha: OLD, newSha: NEW, changes: FIX, staleSinceMs: START + MINUTE } });
  assert.ok(restored.some((row) => row.step === "daemon.freshness_decision" && row.extra.stale_since_ms === START + MINUTE),
    "the control: the restore's earlier episode start still dates the restart decision");
  assert.deepEqual(restored.filter((row) => row.step === STEP).map((row) => [row.extra.since_ms, row.extra.until_ms]),
    [[START + 4 * MINUTE, START + 5 * MINUTE]], "since_ms is the fix's own first stale reading");

  // An ingest-route incident.event at minute 2 precedes the fix's first stale reading at minute 4, though a live-edit
  // restore dates the stale episode from minute 1: no row.
  const early = await oneLifetime(FIX, [incident(START + 2 * MINUTE, FULL)], {
    taskEndsIncidents: cli.catalogTaskEndsIncidents(() => PLAN, () => undefined),
    checkFreshness: (): DaemonFreshness => clock.nowMs < START + 4 * MINUTE ? { stale: false }
      : { stale: true, oldSha: OLD, newSha: NEW, changes: FIX, staleSinceMs: START + MINUTE } });
  assert.ok(early.some((row) => row.step === "daemon.freshness_decision"), "the control: the restored lifetime decided");
  assert.deepEqual(early.filter((row) => row.step.startsWith(STEP)), [], "a recurrence before the fix's own first read");
});

test("W1-T15507 criterion 2: each blocked row carries the lifetime's union of blocked intervals so far", async () => {
  const rows = await oneLifetime(FIX, LEDGER, { taskEndsIncidents: cli.catalogTaskEndsIncidents(() => PLAN, () => undefined) });
  const blocked = rows.filter((row) => row.step === STEP);
  assert.equal(blocked.length, 2, "the control: both recurrences wrote a row");
  assert.deepEqual(blocked.map((row) => row.extra.lifetime_blocked_intervals),
    [[[START + 2 * MINUTE, START + 5 * MINUTE]], [[START + 2 * MINUTE, START + 6 * MINUTE]]],
    "the newest row's union covers every earlier row of the lifetime");
});

test("W1-T15507 criterion 3: the cycle's blocked time survives a rotation that keeps only a step's newest rows", () => {
  // Rotation keeps only the newest rows of a step. 201 blocked rows, the earliest disjoint from the rest: after a real
  // rotation the earliest is gone, and the newest row's carried union still covers it.
  const early: [number, number] = [epoch + 110, epoch + 130];
  const many = [row(130, STEP, { since_ms: early[0], until_ms: early[1], lifetime_blocked_intervals: [early] }),
    ...Array.from({ length: 200 }, (_, i) => row(190, STEP, { since_ms: epoch + 250, until_ms: epoch + 251 + i,
      lifetime_blocked_intervals: [early, [epoch + 250, epoch + 251 + i]] }))];
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}blocked-rotation-`));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const core = lifetime(many).map((line) => JSON.stringify(line)).join("\n") + "\n";
    // Unretained noise puts the file over a ceiling the retained core fits under, so rotation sheds none of the core.
    const ceilingBytes = 2 * Buffer.byteLength(core);
    writeFileSync(ledgerPath, JSON.stringify(row(5, "noise.tick", { pad: "x".repeat(ceilingBytes) })) + "\n" + core);
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes, smoothingWindowMs: 0, now: () => new Date(epoch + 600) }).rotated, true);
    const live = cycle.restartCycleLedgerRows(readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)).rows;
    assert.equal(live.some((kept) => kept.step === STEP && kept.since_ms === early[0]), false, "the control: rotation dropped the earliest row");
    assert.equal(cycle.restartCycleRow(live, epoch + 400)?.blocked_on_loaded_code_ms, 20 + 150, "110..130 and 250..400, after rotation");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(cycle.unionIntervals([[5, 9], [1, 3], [2, 4], [7, 7], [9, 8]]), [[1, 4], [5, 9]],
    "sorted disjoint pairs; an empty or inverted span covers nothing");
});
