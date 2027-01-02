import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const minute = 60_000;
const day = 24 * 60 * minute;
const ago = (minutes: number) => new Date(now - minutes * minute).toISOString();
const pr: OpenPrView = {
  prNumber: 14465, prUrl: "https://github.com/craigoley/remudero/pull/14465", taskId: "W1-T10135",
  headSha: "3b421f3", headRefName: "run-W1-T10135-1", reviewState: "pending", checksState: "red",
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: ago(1), autoMergeArmed: false,
  ciFailures: [{ name: "ci", logTail: "not ok 1 - test/x.test.ts" }],
};
const filler = "a long account of the pass ".repeat(200);

function pass(age: number, extra: Record<string, unknown> = {}) {
  return { ts: ago(age), run_id: "DAEMON-old", task_id: pr.taskId, step: "sweep.disposed",
    pr_number: pr.prNumber, head_sha: pr.headSha, disposition: "blocked-fixable", acted: false,
    blocker: "own-red", blocker_since: ago(120), ...extra };
}

function daemon(age: number, run: string, step: string, extra: Record<string, unknown> = {}) {
  return { ts: ago(age), run_id: `DAEMON-${run}`, task_id: "DAEMON", step, ...extra };
}

interface SliceFile { rotations: Array<{ name: string; read: { rows: Array<Record<string, unknown>> } }> }

/** One sweep over `rows`, left in the live file or moved into an archive first. */
async function sweep(t: TestContext, rows: Record<string, unknown>[], rotate: boolean, archives: Record<string, unknown[]> = {}) {
  const ledger = writeLedger(rows, { scope: t });
  const stateDir = dirname(ledger.path);
  if (rotate) assert.equal(rotateLedger(ledger.path, {
    ceilingBytes: 1, smoothingWindowMs: 0, now: () => new Date(now),
  }).rotated, true);
  for (const [name, archived] of Object.entries(archives)) {
    writeFileSync(join(stateDir, name), gzipSync(archived.map(row => JSON.stringify(row)).join("\n") + "\n"));
  }
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "DAEMON-current", now: () => now,
    repairAdmissionSurface: "light", actionable: () => false,
    arm: () => "hold-refused", close: () => {}, dispatchFix: () => {}, postReview: () => {}, escalate: () => {},
  };
  await runSweep([pr], deps);
  const path = join(stateDir, "cache", "rotation-slices", "sweep-stage-stall.json");
  const slice = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as SliceFile : { rotations: [] };
  return { stuck: readLedgerLines(ledger.path).filter(row => row.step === "pr.stuck"), slice };
}

test("W1-T20710 criterion 1: an archived pass is kept without the prose and fields the stall clock never reads", async t => {
  const { stuck, slice } = await sweep(t, [
    daemon(130, "old", "daemon.start"),
    daemon(125, "old", "daemon.alive", { threads: [filler], note: filler }),
    pass(120, { reason: filler, stand_down_reason: filler }),
  ], true);
  assert.equal(stuck.length, 1, "the fixture must reach the report, or no slice is written");
  const rows = slice.rotations.flatMap(rotation => rotation.read.rows);
  assert.ok(rows.some(row => row.step === "sweep.disposed"), "the pass itself is kept");
  assert.ok(rows.some(row => row.step === "daemon.start"), "a run's first row is kept");
  for (const row of rows) for (const field of ["reason", "stand_down_reason", "threads", "note", "head_sha", "disposition"]) {
    assert.equal(field in row, false, `${String(row.step)} keeps ${field}`);
  }
  assert.ok(JSON.stringify(rows).length < filler.length, "the slice is smaller than one of the texts it left out");
});

test("W1-T20710 criterion 2: archived rows give the stall clock the same held, paused and down time as whole rows", async t => {
  const withheld: Array<Record<string, unknown>> = [
    { stand_down_reason: "fleet PAUSE hold: resize" },
    { reason: "deferred to full sweep (light pass)" },
    { stand_down_reason: "not admitted this pass: plan-lane bound 2, in-flight 2" },
    { light_pass_scope: "pause", reason: filler },
    { cause: "fleet-held", probe_result: "present" },
  ];
  for (const extra of withheld) {
    const rows = [
      daemon(130, "old", "daemon.start"), pass(120), pass(110, extra), pass(90, { reason: filler }),
      daemon(80, "old", "daemon.paths"),
      daemon(70, "current", "daemon.paths"),
      daemon(65, "current", "daemon.admission_held", { detail: "PAUSE requested: resize" }),
      daemon(60, "current", "sweep.pass", { surface: "light" }), daemon(50, "current", "sweep.pass", { surface: "full" }),
      daemon(45, "current", "daemon.sweep_light.held", { control: "HEAP", detail: "heap admission" }),
    ];
    const expected = { pr_withheld: 20 * minute, instance_down: 10 * minute, instance_held: 15 * minute };
    for (const rotate of [false, true]) {
      const { stuck } = await sweep(t, rows, rotate);
      assert.equal(stuck.length, 1, JSON.stringify(extra).slice(0, 80));
      assert.deepEqual(stuck[0].excluded_ms, expected, `${rotate ? "archived" : "live"} ${JSON.stringify(extra).slice(0, 80)}`);
    }
  }
});

test("W1-T20710 criterion 3: the slice holds the archives of the last 14 days and no older one", async t => {
  const name = (ageDays: number) => `ledger.${new Date(now - ageDays * day).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;
  const old = name(20), recent = name(10);
  const { slice } = await sweep(t, [pass(120)], true, {
    [old]: [daemon(20 * 24 * 60, "ancient", "daemon.start")], [recent]: [daemon(10 * 24 * 60, "earlier", "daemon.start")],
  });
  const names = slice.rotations.map(rotation => rotation.name);
  assert.ok(names.includes(recent), "an archive inside the window is kept");
  assert.equal(names.includes(old), false, "an archive outside the window is not");
});
