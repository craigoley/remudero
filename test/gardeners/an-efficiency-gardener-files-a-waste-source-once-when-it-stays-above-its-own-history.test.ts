import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import {
  fileEfficiencyVia, runEfficiencyGardener, type EfficiencyFinding, type EfficiencyPorts,
} from "#src/lib/efficiency-gardener.js";
import { REGISTERED_GARDEN_NAMES, gardenSchedule } from "#src/lib/garden-registry.js";
import { GARDEN_LEDGER_BUCKET_MS as HOUR, GardenMintTimedOutError } from "#src/lib/gardener.js";
import { NEAR_PASSES } from "#src/lib/host-resource-gardener.js";
import { machineSplitChildJudge } from "#src/lib/machine-filing-judge.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";

type Row = Record<string, unknown>;
const start = Date.UTC(2026, 0, 1);
const source = "garden:config";
const origin = `efficiency:${source}`;

function scratch(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "rmd-efficiency-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

function fixture(t: TestContext, overrides: Partial<EfficiencyPorts> = {}) {
  const stateDir = scratch(t);
  const rows: Row[] = [];
  const events: Array<{ step: string; fields: Row }> = [];
  const filings: EfficiencyFinding[] = [];
  const reads: Array<{ since?: string; steps?: readonly string[] }> = [];
  const catalog = new Map<string, string>();
  let now = start + 48 * HOUR;
  const row = (ms: number, step: string, fields: Row = {}) => rows.push({ ts: new Date(ms).toISOString(), step, ...fields });
  const addHour = (hour: number, minutes: number) => {
    row(hour, "daemon.tick");
    row(hour + 1, "garden.lifecycle", { name: "config", phase: "completed", executionMs: minutes * 60_000 });
  };
  for (let i = 0; i < 48; i++) addHour(start + i * HOUR, [8, 10, 12][i % 3]!);
  const ports: EfficiencyPorts = {
    stateDir,
    log: (step, fields) => events.push({ step, fields }),
    rows: async (_dir, query) => {
      reads.push(query);
      return { rows, archivesOpened: [], archivesSkipped: 0, unindexed: [], manifestsBuilt: 0, unread: [], ok: true };
    },
    planOrigins: () => catalog,
    file: proposal => { filings.push(proposal); return "waiting:task-file"; },
    clock: { now: () => now },
    ...overrides,
  };
  const next = async (minutes: number) => {
    addHour(now, minutes);
    now += HOUR;
    await runEfficiencyGardener(ports);
  };
  return { stateDir, row, reads, events, filings, catalog, ports, next, rows };
}

test("W1-T13976 criterion 1: the keyed read records one sample for a source within its own noise", async t => {
  const f = fixture(t);
  for (let i = 0; i < NEAR_PASSES; i++) await f.next(12);
  assert.ok(f.reads.every(query => query.steps?.includes("garden.lifecycle") && query.since));
  assert.equal(f.reads.length, NEAR_PASSES);
  assert.deepEqual(f.events.map(e => [e.step, e.fields.source, e.fields.waste_minutes]), Array.from({ length: NEAR_PASSES },
    () => ["efficiency.sample", source, 12]));
  assert.deepEqual(f.filings, []);
});

test("W1-T13976 criterion 2: only sustained excess files and the same source is filed once", async t => {
  const f = fixture(t);
  for (let i = 0; i < NEAR_PASSES - 1; i++) await f.next(30);
  assert.equal(f.filings.length, 0);
  await f.next(30);
  assert.equal(f.filings.length, 1);
  const filed = f.filings[0]!;
  assert.equal(filed.origin, origin);
  assert.equal(filed.source, source);
  assert.equal(filed.minutesPerHour, 30);
  assert.ok(filed.baseline < filed.minutesPerHour);
  assert.deepEqual(filed.steps, ["garden.lifecycle"]);
  await runEfficiencyGardener(f.ports);
  await f.next(30);
  assert.equal(f.filings.length, 1);
  assert.equal(f.events.filter(e => e.step === "efficiency.filed").length, 1);
});

test("a replacement state recovers the filing and source samples from ledger receipts", async t => {
  const f = fixture(t);
  for (let i = 0; i < NEAR_PASSES; i++) await f.next(30);
  const latest = start + (48 + NEAR_PASSES) * HOUR;
  for (const { step, fields } of f.events) f.row(latest, step, fields);
  rmSync(join(f.stateDir, "efficiency-state.json"));
  for (let i = 0; i < NEAR_PASSES; i++) await f.next(30);
  assert.equal(f.filings.length, 1);
  const state = JSON.parse(readFileSync(join(f.stateDir, "efficiency-state.json"), "utf8"));
  assert.equal(state.sources[source].filed, "waiting:task-file");
});

test("W1-T13976 criterion 3: an open catalog origin records the task that already carries it", async t => {
  const f = fixture(t);
  f.catalog.set(origin, "W1-T9000");
  for (let i = 0; i < NEAR_PASSES; i++) await f.next(30);
  assert.deepEqual(f.filings, []);
  assert.deepEqual(f.events.filter(e => e.step === "efficiency.declined").map(e => e.fields),
    [{ source, origin, task: "W1-T9000", reason: "open task carries this origin" }]);
});

test("W1-T13976 criterion 4: the off switch declines once per invocation without reading or filing", async t => {
  const f = fixture(t);
  for (let i = 0; i < NEAR_PASSES - 1; i++) await f.next(30);
  writeFileSync(join(f.stateDir, "EFFICIENCY_OFF"), "");
  const before = new Map(readdirSync(f.stateDir).map(name => [name, readFileSync(join(f.stateDir, name), "utf8")]));
  const priorReads = f.reads.length;
  f.events.length = 0;
  await f.next(30);
  await f.next(30);
  assert.deepEqual(f.filings, []);
  assert.equal(f.reads.length, priorReads);
  assert.deepEqual(f.events, Array.from({ length: 2 }, () => ({ step: "efficiency.declined", fields: { reason: "EFFICIENCY_OFF" } })));
  assert.deepEqual(new Map(readdirSync(f.stateDir).map(name => [name, readFileSync(join(f.stateDir, name), "utf8")])), before);
});

test("production ledger rows join review spend and price fix, stall, garden and bracketed recycle time", async t => {
  const f = fixture(t);
  const now = start + 48 * HOUR;
  const review = { pr_url: "https://github.com/example/project/pull/1", head_sha: "a".repeat(40) };
  f.row(now + 1, "review.reviewer.rerun", { pr_url: review.pr_url, run_id: "review-PR1-1", worker_duration_ms: 30_000 });
  f.row(now + 10, "review.reviewer", { ...review, run_id: "review-PR1-1", worker_duration_ms: 60_000 });
  f.row(now + 20, "review.posted", { ...review, run_id: "review-PR1-1", proof_exec: ["executed_pass"] });
  f.row(now + 30, "review.reviewer", { ...review, run_id: "review-PR1-2", worker_duration_ms: 120_000 });
  f.row(now + 40, "review.posted", { ...review, run_id: "review-PR1-2", proof_exec: ["inconclusive_load"] });
  f.row(now + 50, "review.reviewer", { ...review, run_id: "review-PR1-3", worker_duration_ms: 180_000 });
  f.row(now + 60, "review.semantic_incomplete", { ...review, run_id: "review-PR1-3" });
  f.row(now + 100, "fix.done", { subtype: "success", worker_duration_ms: 240_000 });
  f.row(now + 200, "fix.done", { subtype: "commit_refused", worker_duration_ms: 120_000 });
  f.row(now + 300, "sweep.fix.dispatch_failed", { pr_number: 1, error: "child ended lost" });
  f.row(now + 400, "daemon.loop_stall_profile", { top_frames: [{ module: "src/lib/ledger-union.ts", function: "scan", self_ms: 30_000 }] });
  const detail = "PAUSE requested: container recycle (deploy/recycle-container.sh)";
  f.row(now + 500, "daemon.pause", { detail, run_id: "daemon", drain_episode: "a" });
  f.row(now + 501, "daemon.admission_held", { detail, run_id: "daemon", control: "PAUSE", surface: "dispatch" });
  f.row(now + 60_500, "daemon.pause", { detail, run_id: "daemon", drain_episode: "a" });
  f.row(now + 120_500, "daemon.pause", { detail, run_id: "daemon", drain_episode: "b" });
  const ledger = join(f.stateDir, "ledger.ndjson");
  appendFileSync(ledger, f.rows.map(row => JSON.stringify(row) + "\n").join(""));
  f.ports.rows = undefined;
  await f.next(10);
  const minutes = Object.fromEntries(f.events.filter(e => e.step === "efficiency.sample").map(e => [String(e.fields.source), e.fields.waste_minutes]));
  assert.deepEqual(minutes, {
    "garden:config": 0,
    "review:repeat-or-withheld": 5.5,
    "fix:commit-refused": 2,
    "stall:ledger-union-ts:scan": 0.5,
    "recycle:pause": 1,
  });
});

test("a plan landing carries only the judged auto-verification shard and the observation evidence", async t => {
  const root = scratch(t);
  let landed = false;
  let disposed = false;
  const judge = machineSplitChildJudge({
    clock: systemClock,
    log: () => {},
    riskJudge: async () => ({ verdict: "low", confidence: 1, reasons: ["The proposed task only adds an observation to its own record"] }),
  });
  const file = fileEfficiencyVia(() => ({
    root, branch: "efficiency-garden-fixture",
    land: ({ paths, body }) => {
      assert.equal(paths.length, 1);
      const path = paths[0]!;
      assert.match(path, /^plan\/tasks\.d\/W1-T9000-.*\.yaml$/);
      const contents = readFileSync(join(root, path), "utf8");
      assert.doesNotMatch(contents, /efficiency-observation\.W1-T9000/, "the build proof needs a new observation note");
      const draft = loadPlanFromYaml(contents, path).tasks[0]!;
      assert.equal(draft.verify, "auto");
      assert.equal(draft.risk_ruling?.action, "proceed");
      assert.equal(draft.origin, origin);
      assert.deepEqual(draft.files, [path]);
      assert.match(draft.rationale ?? "", /garden:config used 30\.00 minutes per hour against a fitted baseline of 12\.00/);
      assert.match(body, /Ledger steps: garden\.lifecycle/);
      landed = true;
      return "https://github.com/example/project/pull/123";
    },
    dispose: () => { disposed = true; },
  }), () => "W1-T9000", judge, () => {}, root);
  const ref = await file({ source, origin, minutesPerHour: 30, baseline: 12, noise: 1, steps: ["garden.lifecycle"],
    since: "2026-01-01T01:00:00Z", through: "2026-01-01T02:00:00Z" });
  assert.ok(landed && disposed);
  assert.equal(ref, "https://github.com/example/project/pull/123");
});

test("an unavailable filing judgment reports its reason and releases the reservation", async t => {
  const root = scratch(t);
  let disposed = false;
  const file = fileEfficiencyVia(() => ({
    root, branch: "efficiency-garden-fixture",
    land: () => { throw new Error("unavailable judgments must not land"); },
    dispose: () => { disposed = true; },
  }), () => "W1-T9000", async task => ({ kind: "unavailable", task, reason: "judge offline" }), () => {}, root);
  await assert.rejects(async () => file({ source, origin, minutesPerHour: 30, baseline: 12, noise: 1, steps: ["garden.lifecycle"],
    since: "2026-01-01T01:00:00Z", through: "2026-01-01T02:00:00Z" }), /judge offline/);
  assert.equal(disposed, true);
});

test("a filing reservation timeout is recorded and the original error is rethrown", async t => {
  const root = scratch(t);
  let disposed = false;
  const events: Array<{ step: string; fields: Row }> = [];
  const timeout = new GardenMintTimedOutError(123, 100);
  const file = fileEfficiencyVia(() => ({
    root, branch: "efficiency-garden-fixture",
    land: () => { throw new Error("timed out reservations must not land"); },
    dispose: () => { disposed = true; },
  }), () => "W1-T9000", async () => { throw timeout; }, (step, fields) => { events.push({ step, fields }); }, root);
  await assert.rejects(async () => file({ source, origin, minutesPerHour: 30, baseline: 12, noise: 1, steps: ["garden.lifecycle"],
    since: "2026-01-01T01:00:00Z", through: "2026-01-01T02:00:00Z" }), (error: unknown) => error === timeout);
  assert.deepEqual(events, [{ step: "garden.mint_timed_out", fields: { spec: "efficiency", elapsed_ms: 123, bound_ms: 100 } }]);
  assert.equal(disposed, true);
});

test("the efficiency garden is registered with hourly pacing", () => {
  assert.ok(REGISTERED_GARDEN_NAMES.includes("efficiency"));
  assert.equal(gardenSchedule("efficiency").minIntervalMs, HOUR);
});
