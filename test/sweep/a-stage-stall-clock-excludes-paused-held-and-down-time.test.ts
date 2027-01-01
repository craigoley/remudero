import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const now = Date.now();
const minute = 60_000;
const ago = (minutes: number) => new Date(now - minutes * minute).toISOString();
const pause = "review-only pause pass: repair lanes closed until the PAUSE lifts";
const pr: OpenPrView = {
  prNumber: 14465, prUrl: "https://github.com/craigoley/remudero/pull/14465", taskId: "W1-T10135",
  headSha: "3b421f3", headRefName: "run-W1-T10135-1", reviewState: "pending", checksState: "red",
  unmetCriteria: [], priorStrikes: 0, lastActivityAt: ago(1), autoMergeArmed: false,
  ciFailures: [{ name: "ci", logTail: "not ok 1 - test/x.test.ts" }],
};

function pass(age: number, since: number, extra: Record<string, unknown> = {}) {
  return { ts: ago(age), run_id: "DAEMON-old", task_id: pr.taskId, step: "sweep.disposed",
    pr_number: pr.prNumber, head_sha: pr.headSha, disposition: "blocked-fixable", acted: false,
    blocker: "own-red", blocker_since: ago(since), ...extra };
}

function daemon(age: number, run: string, step: string, extra: Record<string, unknown> = {}) {
  return { ts: ago(age), run_id: `DAEMON-${run}`, task_id: "DAEMON", step, ...extra };
}

async function sweep(t: TestContext, rows: Record<string, unknown>[], view = pr, rotate = false) {
  const ledger = writeLedger(rows, { scope: t });
  if (rotate) assert.equal(rotateLedger(ledger.path, {
    ceilingBytes: 1, smoothingWindowMs: 0, now: () => new Date(now),
  }).rotated, true);
  const escalations: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "DAEMON-current", now: () => now,
    repairAdmissionSurface: "light", actionable: () => false,
    arm: () => "hold-refused", close: () => {}, dispatchFix: () => {}, postReview: () => {},
    escalate: (_view, reason) => { escalations.push(reason); },
  };
  await runSweep([view], deps);
  return { stuck: readLedgerLines(ledger.path).filter(row => row.step === "pr.stuck"), escalations };
}

test("W1-T10736: an own-red held by review-only pause passes is not escalated at its backstop", async t => {
  const start = pass(60, 60);
  const held = [55, 40, 20].map(age => pass(age, 60, { light_pass_scope: "pause", stand_down_reason: pause }));
  const control = await sweep(t, [start]);
  assert.equal(control.stuck.length, 1, "the unheld fixture must reach the backstop");
  assert.equal(control.stuck[0].bound_minutes, 45);
  assert.equal(control.escalations.length, 1);
  for (const rotate of [false, true]) {
    const quiet = await sweep(t, [start, ...held], pr, rotate);
    assert.deepEqual(quiet.stuck, []);
    assert.deepEqual(quiet.escalations, []);
  }
  const acted = await sweep(t, [start, ...held.map(row => ({ ...row, acted: true }))]);
  assert.equal(acted.escalations.length, 1, "acted light passes are owner time");
});

test("W1-T10736: a stage whose age is mostly an instance outage or a held boot is not escalated", async t => {
  const view: OpenPrView = { ...pr, checksState: "green", ciFailures: [] };
  const start = pass(40, 40, { blocker: "awaiting-review", disposition: "post-review" });
  const running = [daemon(50, "old", "daemon.start"), daemon(49, "old", "daemon.boot"), start];
  const control = await sweep(t, running, view);
  assert.equal(control.stuck.length, 1);
  assert.equal(control.stuck[0].bound_minutes, 30);
  assert.equal(control.escalations.length, 1, "running unheld throughout must escalate");
  const outage = [daemon(38, "old", "daemon.paths"), daemon(5, "current", "daemon.paths"),
    daemon(4, "current", "daemon.boot_held", { control: "PAUSE", detail: "PAUSE requested: resize" })];
  for (const rotate of [false, true]) {
    const quiet = await sweep(t, [...running, ...outage], view, rotate);
    assert.deepEqual(quiet.stuck, []);
    assert.deepEqual(quiet.escalations, []);
  }
  // A held boot alone must be sufficient, including when it predates the stage.
  const heldBoot = [daemon(50, "current", "daemon.start"),
    daemon(45, "current", "daemon.boot_held", { control: "STOP" }), { ...start, run_id: "DAEMON-current" }];
  for (const rotate of [false, true]) {
    assert.deepEqual((await sweep(t, heldBoot, view, rotate)).escalations, []);
  }
  for (const step of ["daemon.admission_held", "daemon.sweep_light.held"]) {
    const held = [...running, daemon(38, "old", step, { detail: "fleet PAUSE hold: resize" })];
    assert.deepEqual((await sweep(t, held, view, true)).escalations, []);
    const unrelated = [...running, daemon(38, "old", step, { control: "HEAP", detail: "heap admission" })];
    assert.equal((await sweep(t, unrelated, view)).escalations.length, 1);
  }
  // No successor run means a silent running instance, not an inferred outage.
  assert.equal((await sweep(t, [...running, outage[0]], view)).escalations.length, 1);
  for (const step of ["daemon.boot", "sweep.pass"]) {
    const resumed = [...heldBoot, daemon(35, "current", step)];
    assert.equal((await sweep(t, resumed, view)).escalations.length, 1, step);
  }
});

test("W1-T10736: the stuck row names the paused, held and down time it excluded", async t => {
  const rows = [daemon(130, "old", "daemon.start"), daemon(125, "old", "daemon.boot"), pass(120, 120),
    pass(115, 120, { light_pass_scope: "pause", stand_down_reason: pause }),
    daemon(100, "old", "daemon.paths"),
    pass(85, 120, { run_id: "SWEEP-observer" }),
    daemon(70, "current", "daemon.paths"), daemon(65, "current", "daemon.boot_held", { control: "PAUSE" }),
    daemon(60, "current", "sweep.pass", { surface: "light" }), daemon(45, "current", "daemon.boot")];
  for (const rotate of [false, true]) {
    const result = await sweep(t, rows, pr, rotate);
    assert.equal(result.stuck.length, 1, "summing overlapping intervals would hide this stall");
    assert.equal(result.stuck[0].held_ms, 65 * minute);
    assert.deepEqual(result.stuck[0].excluded_ms, {
      pr_withheld: 30 * minute, instance_down: 15 * minute, instance_held: 20 * minute,
    });
    assert.equal(result.escalations.length, 1);
    assert.match(result.escalations[0], /the fleet itself withheld the repair for 65 of those minutes/);
    assert.match(result.escalations[0], /pr_withheld=30.*instance_down=15.*instance_held=20/);
  }
  const control = await sweep(t, [pass(120, 120)]);
  assert.equal(control.stuck[0].held_ms, 0);
  assert.deepEqual(control.stuck[0].excluded_ms, { pr_withheld: 0, instance_down: 0, instance_held: 0 });
  assert.doesNotMatch(control.escalations[0], /excluded minutes/);
});

test("W1-T10736: rotation keeps fleet holds and preserves existing admission retention", t => {
  const ledger = writeLedger([
    daemon(65, "old", "daemon.start"),
    daemon(60, "old", "daemon.boot_held", { control: "PAUSE" }),
    daemon(55, "old", "daemon.admission_held", { control: "STOP" }),
    daemon(50, "old", "daemon.sweep_light.held", { detail: "PAUSE requested: resize" }),
    daemon(45, "old", "daemon.admission_held", { control: "HEAP", detail: "heap admission" }),
    daemon(40, "old", "daemon.sweep_light.held", { reason: "passes_in_flight" }),
  ], { scope: t });
  assert.equal(rotateLedger(ledger.path, {
    ceilingBytes: 1, smoothingWindowMs: 0, now: () => new Date(now),
  }).rotated, true);
  const rows = readLedgerLines(ledger.path);
  assert.equal(rows.filter(row => row.step === "daemon.boot_held").length, 0);
  assert.equal(rows.filter(row => row.step === "daemon.sweep_light.held").length, 2);
  assert.equal(rows.filter(row => row.step === "daemon.admission_held").length, 2);
  assert.ok(rows.some(row => row.control === "HEAP"), "existing admission retention is preserved");
  assert.equal(rows.some(row => row.reason === "passes_in_flight"), true);
  assert.equal(rows.some(row => row.step === "daemon.start"), false, "the existing render window is unchanged");
});
