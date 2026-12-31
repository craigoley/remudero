import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createFullPreludeTimer, DEFAULT_SWEEP_POLICY, drainInFlightReviews, FIX_CI_WAIT_HANDOFF_STEP, runSweep, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";

// The host ledger of 2026-12-13/14: refills reserved by a light pass reached runReview 75-118 min later, and the light
// pass's own selected heads waited too, yet no row between a reservation and its sweep.review_admitted row said where
// that time went. These tests drive one light pass, its refill and one full pass with a clock that moves only inside
// the awaited fakes (each ledger read, and the refill's live head read), and read the rows as runReview writes them.

const NOW = Date.parse("2026-12-14T00:27:09.000Z");
const LEDGER_READ_MS = 1_000;
const HEAD_READ_MS = 7_000;
const oneLane = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 1, reviewLaneMin: 1, reviewLaneMax: 1 };
type Row = Record<string, unknown>;

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
async function eventually(predicate: () => boolean, message: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return;
    await settle();
  }
  assert.fail(message);
}

function pr(n: number): OpenPrView {
  return {
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`,
    headSha: `head-${n}`, reviewInputDigest: `review-input-${n}`, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW - 60_000 * n).toISOString(),
    createdAt: new Date(NOW - 60_000 * (10 - n)).toISOString(),
  };
}

/** The width-1 light pass selects #1 and defers #5's fix. The refill skips moved #2 and admits #3.
 *  A full pass then reviews #4 with the CLI's prelude timer. */
async function lightPassRefillAndFullPass(withCiHandoff = false) {
  let clock = NOW;
  const ledger: Row[] = [];
  const fix: OpenPrView = { ...pr(5), checksState: "red", redRequiredChecks: ["ci"], reviewState: "pending" };
  const handoff = {
    step: FIX_CI_WAIT_HANDOFF_STEP, task_id: fix.taskId, pr_number: fix.prNumber,
    pr_url: fix.prUrl, head_sha: fix.headSha, round_id: "round-5",
    handoff: { roundId: "round-5", headSha: fix.headSha, priorHeadSha: "prior-5", strikes: 1, retriggers: 0, mode: "ci-log" },
  };
  const writtenAt = new Map<Row, number>();
  const headReadAt = new Map<number, number>();
  const started: number[] = [];
  let freeFirstLane!: () => void;
  const firstReview = new Promise<void>((resolve) => { freeFirstLane = resolve; });
  const deps: SweepDeps = {
    ledgerPath: "/unused", runId: "DAEMON-1797188199051-7", now: () => clock,
    // The pass reads back the rows it wrote, as it reads the live ledger in production.
    readLedger: () => {
      clock += LEDGER_READ_MS;
      return withCiHandoff ? [handoff, ...ledger] : [...ledger];
    },
    // Each row as the ledger file holds it: one JSON line.
    appendLine: (_path, line) => {
      const row = JSON.parse(JSON.stringify(line)) as Row;
      ledger.push(row);
      writtenAt.set(row, clock);
    },
    readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    readLiveHeadSha: async (p) => {
      headReadAt.set(p.prNumber, clock);
      await settle();
      clock += HEAD_READ_MS;
      return p.prNumber === 2 ? "moved-head" : p.headSha;
    },
    postReview: async (p) => {
      started.push(p.prNumber);
      if (p.prNumber === 1) await firstReview;
    },
  };
  try {
    await runSweepLightPass([pr(1), pr(2), pr(3), fix], {
      ...deps, actionable: (d) => d !== "blocked-fixable",
    }, oneLane);
    await eventually(() => started.includes(1), "the selected head's review never started");
    freeFirstLane();
    await eventually(() => started.includes(3), "the freed lane was never refilled");
  } finally {
    freeFirstLane();
    await drainInFlightReviews({ boundMs: 1000 });
  }
  const lightRows = ledger.length;
  const prelude = createFullPreludeTimer((fields) => ledger.push({ step: "sweep.full_prelude", ...fields }), () => clock);
  await runSweep([pr(4)], { ...deps, markPrelude: prelude.mark }, DEFAULT_SWEEP_POLICY);
  return { light: ledger.slice(0, lightRows), full: ledger.slice(lightRows), writtenAt, headReadAt, started };
}

const admittedRow = (rows: Row[], n: number): Row => {
  const row = rows.find((r) => r.step === "sweep.review_admitted" && r.pr_number === n);
  assert.ok(row, `#${n} wrote no sweep.review_admitted row`);
  return row;
};
/** When runReview wrote the row, read back from the row's own fields. */
const startedAtMs = (row: Row): number => Date.parse(String(row.queued_at)) + Number(row.wait_ms);
const stagesOf = (row: Row): Record<string, number> => {
  const stages = row.start_stages_ms;
  assert.equal(typeof stages, "object", `#${String(row.pr_number)} has no start_stages_ms`);
  assert.notEqual(stages, null);
  return stages as Record<string, number>;
};
const sum = (stages: Record<string, number>): number => Object.values(stages).reduce((a, b) => a + b, 0);

test("W1-T16879 criterion 1: a reserved review's sweep.review_admitted row names its wait from reservation and the stages it went to", async () => {
  const { light, writtenAt, headReadAt } = await lightPassRefillAndFullPass();

  // The refill reserves #3 before it reads #3's head live; its review_refilled row follows that read.
  const refill = admittedRow(light, 3);
  const refillStages = stagesOf(refill);
  assert.equal(refill.reserved_to_start_ms, startedAtMs(refill) - headReadAt.get(3)!);
  assert.equal(sum(refillStages), refill.reserved_to_start_ms, "the stages account for the whole wait");
  assert.equal(refillStages.head_read, HEAD_READ_MS, "the act-time head read is its own stage");
  assert.ok(refillStages.claim >= LEDGER_READ_MS, "claimReview's fresh ledger read is the claim stage");
  const refillKeys = Object.keys(refillStages);
  assert.deepEqual(refillKeys.slice(0, 2), ["head_read", "sweep_entry"]);
  assert.deepEqual(refillKeys.slice(-4), ["walk_setup", "walk", "claim", "start_check"]);
  assert.ok(refillKeys.includes("ledger_fold"), "each prelude stage the per-PR sweep reached is named");
  for (const [stage, ms] of Object.entries(refillStages)) assert.ok(Number.isInteger(ms) && ms >= 0, `${stage}: ${ms}`);

  // The light pass reserves #1 right after it writes its selection rows (the review order shadow is the last).
  const selected = admittedRow(light, 1);
  const selectedStages = stagesOf(selected);
  const selectionWrittenAt = writtenAt.get(light.find((r) => r.step === "sweep.review_order_shadow")!)!;
  assert.ok(Number(selected.reserved_to_start_ms) > 0, "the selected head waited on its pass's ledger reads");
  assert.equal(selected.reserved_to_start_ms, startedAtMs(selected) - selectionWrittenAt);
  assert.equal(sum(selectedStages), selected.reserved_to_start_ms);
  const selectedKeys = Object.keys(selectedStages);
  assert.equal(selectedKeys[0], "sweep_entry", "a selected head reads no live head before its sweep");
  assert.equal(selectedKeys.includes("head_read"), false);
  assert.deepEqual(selectedKeys.slice(-4), ["walk_setup", "walk", "claim", "start_check"]);
});

// The three passes' ledger rows in key order, with hold_class on the light-pass deferrals.
// Attempt UUIDs and review-start timing are checked separately.
const EXPECTED_LIGHT_ROWS: string[] = [
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T1","step":"sweep.review_eligible","pr_number":1,"pr_url":"https://github.com/o/r/pull/1","head_sha":"head-1","review_key":"input:[\"W1-T1\",\"https://github.com/o/r/pull/1\",\"head-1\",\"review-input-1\"]","review_input_digest":"review-input-1","surface":"light","observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T2","step":"sweep.review_eligible","pr_number":2,"pr_url":"https://github.com/o/r/pull/2","head_sha":"head-2","review_key":"input:[\"W1-T2\",\"https://github.com/o/r/pull/2\",\"head-2\",\"review-input-2\"]","review_input_digest":"review-input-2","surface":"light","observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T3","step":"sweep.review_eligible","pr_number":3,"pr_url":"https://github.com/o/r/pull/3","head_sha":"head-3","review_key":"input:[\"W1-T3\",\"https://github.com/o/r/pull/3\",\"head-3\",\"review-input-3\"]","review_input_digest":"review-input-3","surface":"light","observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"SWEEP","step":"sweep.review_order_shadow","pass":"light","width":1,"actual":[1],"shadow":[1],"terms":[],"would_wait_ms":{"1":0,"2":0,"3":0}},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T2","step":"sweep.disposed","pr_number":2,"pr_url":"https://github.com/o/r/pull/2","disposition":"post-review","blocker":"awaiting-review","blocker_owner":"review-lane","blocker_since":"2026-12-14T00:27:10.000Z","blocker_age_ms":0,"blocker_since_source":"first-seen","acted":false,"reason":"checks green, review never posted — running the review lane on #2","head_sha":"head-2","snapshot_age_ms":4000,"list_age_ms":null,"stand_down_reason":"not admitted this pass: semantic post-review admission bound 1; admitted #1 ahead","repeat_streak":1,"hold_class":"capacity","slo_blocker":"awaiting-review","slo_blocker_since":"2026-12-14T00:27:10.000Z","slo_deadline_ms":null},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T3","step":"sweep.disposed","pr_number":3,"pr_url":"https://github.com/o/r/pull/3","disposition":"post-review","blocker":"awaiting-review","blocker_owner":"review-lane","blocker_since":"2026-12-14T00:27:10.000Z","blocker_age_ms":0,"blocker_since_source":"first-seen","acted":false,"reason":"checks green, review never posted — running the review lane on #3","head_sha":"head-3","snapshot_age_ms":4000,"list_age_ms":null,"stand_down_reason":"not admitted this pass: semantic post-review admission bound 1; admitted #1 ahead","repeat_streak":1,"hold_class":"capacity","slo_blocker":"awaiting-review","slo_blocker_since":"2026-12-14T00:27:10.000Z","slo_deadline_ms":null},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T1","step":"sweep.review_admitted","pr_number":1,"pr_url":"https://github.com/o/r/pull/1","head_sha":"head-1","review_key":"input:[\"W1-T1\",\"https://github.com/o/r/pull/1\",\"head-1\",\"review-input-1\"]","review_input_digest":"review-input-1","review_mode":"full-review","review_attempt_id":"review-PR1-<uuid>","host_gap_rereview":false,"surface":"light","expedited":false,"queued_at":"2026-12-14T00:18:09.000Z","wait_ms":546000,"observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T1","step":"sweep.disposed","pr_number":1,"pr_url":"https://github.com/o/r/pull/1","disposition":"post-review","blocker":"awaiting-review","blocker_owner":"review-lane","blocker_since":"2026-12-14T00:27:10.000Z","blocker_age_ms":0,"blocker_since_source":"first-seen","acted":true,"reason":"checks green, review never posted — running the review lane on #1","head_sha":"head-1","snapshot_age_ms":5000,"list_age_ms":null,"repeat_streak":1,"slo_blocker":"awaiting-review","slo_blocker_since":"2026-12-14T00:27:10.000Z","slo_deadline_ms":null},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T5","step":"sweep.disposed","pr_number":5,"pr_url":"https://github.com/o/r/pull/5","disposition":"blocked-fixable","blocker":"own-red","blocker_owner":"fix-lane","blocker_since":"2026-12-14T00:27:10.000Z","blocker_age_ms":0,"blocker_since_source":"first-seen","acted":false,"reason":"required checks red — ci-log fix, strike 1/2 — NOT DISPATCHED this pass: deferred to full sweep (light pass)","head_sha":"head-5","snapshot_age_ms":5000,"list_age_ms":null,"stand_down_reason":"deferred to full sweep (light pass)","repeat_streak":1,"hold_class":"other","slo_blocker":"own-red","slo_blocker_since":"2026-12-14T00:27:10.000Z","slo_deadline_ms":null},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T2","pr_number":2,"pr_url":"https://github.com/o/r/pull/2","head_sha":"head-2","width":1,"in_flight":0,"snapshot_age_ms":6000,"view_age_ms":6000,"step":"sweep.review_refill.skipped","reason":"head moved to moved-he"},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T3","pr_number":3,"pr_url":"https://github.com/o/r/pull/3","head_sha":"head-3","width":1,"in_flight":0,"snapshot_age_ms":13000,"view_age_ms":13000,"step":"sweep.review_refilled"},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T3","step":"sweep.review_admitted","pr_number":3,"pr_url":"https://github.com/o/r/pull/3","head_sha":"head-3","review_key":"input:[\"W1-T3\",\"https://github.com/o/r/pull/3\",\"head-3\",\"review-input-3\"]","review_input_digest":"review-input-3","review_mode":"full-review","review_attempt_id":"review-PR3-<uuid>","host_gap_rereview":false,"surface":"light","expedited":false,"queued_at":"2026-12-14T00:20:09.000Z","wait_ms":442000,"observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T3","step":"sweep.disposed","pr_number":3,"pr_url":"https://github.com/o/r/pull/3","disposition":"post-review","blocker":"awaiting-review","blocker_owner":"review-lane","blocker_since":"2026-12-14T00:27:10.000Z","blocker_age_ms":19000,"blocker_since_source":"first-seen","acted":true,"reason":"checks green, review never posted — running the review lane on #3","head_sha":"head-3","snapshot_age_ms":2000,"list_age_ms":null,"repeat_streak":2,"slo_blocker":"awaiting-review","slo_blocker_since":"2026-12-14T00:27:10.000Z","slo_deadline_ms":null},
].map((row) => JSON.stringify(row));
const MAIN_FULL_ROWS: string[] = [
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T4","step":"sweep.review_eligible","pr_number":4,"pr_url":"https://github.com/o/r/pull/4","head_sha":"head-4","review_key":"input:[\"W1-T4\",\"https://github.com/o/r/pull/4\",\"head-4\",\"review-input-4\"]","review_input_digest":"review-input-4","surface":"full","observation_version":1},
  {"step":"sweep.full_prelude","elapsed_ms":1000,"walk_reached":true,"stages":{"sweep_entry":0,"reader_agreement":0,"armed_body_guard":0,"ledger_fold":1000,"main_repair":0,"stale_releases":0,"anomaly_sentinels":0,"fleet_state":0,"mutation_verdicts":0,"fold_debt":0,"refusal_amendments":0,"walk_setup":0}},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T4","step":"sweep.review_admitted","pr_number":4,"pr_url":"https://github.com/o/r/pull/4","head_sha":"head-4","review_key":"input:[\"W1-T4\",\"https://github.com/o/r/pull/4\",\"head-4\",\"review-input-4\"]","review_input_digest":"review-input-4","review_mode":"full-review","review_attempt_id":"review-PR4-<uuid>","host_gap_rereview":false,"surface":"full","expedited":false,"queued_at":"2026-12-14T00:21:09.000Z","wait_ms":391000,"observation_version":1},
  {"run_id":"DAEMON-1797188199051-7","task_id":"W1-T4","step":"sweep.disposed","pr_number":4,"pr_url":"https://github.com/o/r/pull/4","disposition":"post-review","blocker":"awaiting-review","blocker_owner":"review-lane","blocker_since":"2026-12-14T00:27:31.000Z","blocker_age_ms":0,"blocker_since_source":"first-seen","acted":true,"reason":"checks green, review never posted — running the review lane on #4","head_sha":"head-4","snapshot_age_ms":9000,"list_age_ms":null,"repeat_streak":1,"slo_blocker":"awaiting-review","slo_blocker_since":"2026-12-14T00:27:31.000Z","slo_deadline_ms":null},
].map((row) => JSON.stringify(row));

/** A review attempt id is `review-PR<n>-<random UUID>`: keep its PR part, mask the UUID. */
function maskAttemptId(row: Row): Row {
  if (row.review_attempt_id === undefined) return row;
  const id = String(row.review_attempt_id);
  assert.match(id, /^review-PR\d+-[0-9a-f-]{36}$/);
  return { ...row, review_attempt_id: id.replace(/-[0-9a-f-]{36}$/, "-<uuid>") };
}

test("W1-T20020 criterion 1: the light pass's own stand-down rows record their hold classes", async () => {
  const { light } = await lightPassRefillAndFullPass();
  assert.deepEqual(light.filter((row) => row.step === "sweep.disposed" && row.stand_down_reason !== undefined)
    .map((row) => [row.pr_number, row.acted, row.hold_class]), [[2, false, "capacity"], [3, false, "capacity"], [5, false, "other"]]);
  const withHandoff = await lightPassRefillAndFullPass(true);
  const handoff = withHandoff.light.find((row) => row.step === "sweep.disposed" && row.pr_number === 5);
  assert.equal(handoff?.stand_down_reason, "CI handoff deferred by this pass");
  assert.equal(handoff?.hold_class, "other");
});

test("W1-T16879 criterion 2: the light pass, its refill and a full pass admit, skip and write exactly origin/main's rows / W1-T20020 criterion 2: hold-class recording preserves light pass reasons and admission order", async () => {
  const { light, full, started } = await lightPassRefillAndFullPass();
  assert.deepEqual(started, [1, 3, 4], "the same heads are admitted, in the same order");
  const lightRows = light.map(({ reserved_to_start_ms: _wait, start_stages_ms: _stages, ...row }) => maskAttemptId(row));
  assert.deepEqual(lightRows.map((row) => JSON.stringify(row)), EXPECTED_LIGHT_ROWS);
  assert.deepEqual(full.map((row) => JSON.stringify(maskAttemptId(row))), MAIN_FULL_ROWS);
});
