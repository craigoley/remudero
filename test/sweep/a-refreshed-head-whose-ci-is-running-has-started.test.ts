/**
 * W1-T16911 — A REFRESHED HEAD WHOSE CI IS RUNNING COUNTS AS STARTED IN THE REFRESH ADMISSION.
 *
 * W1-T9595's admission holds every candidate until the latest admitted cohort's CI has started. A cohort PR used to
 * read as started only on a green or red required gate, or on a PENDING REQUIRED check with a start time. This
 * repository requires remudero-review (excluded from the gate), ci-gate (needs-ordered last, W1-T4400) and
 * security-merge-policy (green within minutes). Between the policy going green and ci-gate appearing, a refreshed
 * head with dozens of running checks read "not started". Core 2026-12-14: #22226 waited behind #22213 and #22215 from
 * 18:58Z until an operator refreshed it at about 19:25Z.
 *
 * The views come from the real producer, buildOpenPrViewsAsync, over a fake REST read answering with GitHub's wire
 * shapes; the ledger rows are copied from the core ledger.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import {
  BASE_FIXED_REFRESH_STEP,
  BASE_RED_REFRESH_ADMISSION_STEP,
  refreshAdmissionReading,
  runLightPassRefreshAdmission,
  type OpenPrView,
  type SweepDeps,
} from "#src/lib/sweep.js";
import { buildOpenPrViewsAsync } from "#src/lib/tick-read-worker.js";
import { makeTempDir, removeOwnedTree } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const O = "craigoley";
const R = "remudero";
const NO_PLAN: Plan = { tasks: [], byId: new Map() };
const REQUIRED = ["remudero-review", "ci-gate", "security-merge-policy"];

const H22213_BEFORE = "dbbaf4310446d90dc926bd39316c3f49048034bd";
const H22213_AFTER = "dbebbb4880bd64413e64f6c139dd6d829b830416";
const H22215_BEFORE = "dc505be9e927f7883aeab84a2791f72c39a64c83";
const H22215_AFTER = "adcc1a9cf3f1e519f11eef9b05877e98c70e0528";
const H22226 = "8f2134e825a92ec5f923ed5f37fa1414e905bded";
const RED_FILE = "test/fix-lane/fix-arms-learn-by-kind-of-red-round-and-pr.test.ts";

// ── GitHub's REST wire shapes ───────────────────────────────────────────────────────────────────────

let nextId = 60_000_000_000;
/** One Actions check run as `/commits/<sha>/check-runs` returns it. */
function checkRun(name: string, runId: number, startedAt: string, completed?: { at: string; conclusion: string }): Row {
  const id = (nextId += 1);
  return {
    id, name, external_id: `${id}`.padStart(36, "0"), head_sha: "", status: completed === undefined ? "in_progress" : "completed",
    conclusion: completed?.conclusion ?? null, started_at: startedAt, completed_at: completed?.at ?? null,
    details_url: `https://github.com/${O}/${R}/actions/runs/${runId}/job/${id}`, output: { title: null },
  };
}
/** One commit status as `/commits/<sha>/status` returns it. */
function status(context: string, state: string, createdAt: string, description: string): Row {
  return { context, state, created_at: createdAt, updated_at: createdAt, description, target_url: `https://github.com/${O}/${R}/actions/runs/1` };
}

/** A refreshed head's rollup while its CI runs: the policy status is green, the CI run's jobs are in progress, ci-gate has
 *  no check run yet (it is needs-ordered last) and remudero-review has posted nothing. Times as GitHub reported #22215. */
function runningRollup(earliest: string, policyAt: string, runId: number): { runs: Row[]; statuses: Row[] } {
  const at = (seconds: number) => new Date(Date.parse(earliest) + seconds * 1000).toISOString().replace(".000Z", "Z");
  const runs: Row[] = [checkRun("ci-shard (1/8)", runId, at(0))];
  for (let shard = 2; shard <= 8; shard += 1) runs.push(checkRun(`ci-shard (${shard}/8)`, runId, at(shard)));
  runs.push(checkRun("light-gates", runId, at(9), { at: at(160), conclusion: "success" }));
  runs.push(checkRun("leak-grep", runId, at(11), { at: at(40), conclusion: "success" }));
  runs.push(checkRun("test-slow-plan", runId, at(12), { at: at(70), conclusion: "success" }));
  for (let shard = 1; shard <= 16; shard += 1) runs.push(checkRun(`coverage-shard (${shard}/16)`, runId, at(20 + shard)));
  for (let shard = 1; shard <= 4; shard += 1) runs.push(checkRun(`test-slow-shard (${shard}/4)`, runId, at(80 + shard)));
  runs.push(checkRun("security-policy-producer", runId + 7, at(300), { at: policyAt, conclusion: "success" }));
  return { runs, statuses: [status("security-merge-policy", "success", policyAt, "success: exact-head policy satisfied")] };
}

/** #22226's head as it stood: red on one coverage shard (a test main fixed at 17:33Z), so ci-gate is red. */
function redRollup(): { runs: Row[]; statuses: Row[] } {
  const runs = [
    checkRun("ci-shard (1/8)", 20_200_000_001, "2026-12-14T16:40:02Z", { at: "2026-12-14T16:52:40Z", conclusion: "success" }),
    checkRun("coverage-shard (6/16)", 20_200_000_001, "2026-12-14T16:40:20Z", { at: "2026-12-14T17:01:11Z", conclusion: "failure" }),
    checkRun("ci-gate", 20_200_000_001, "2026-12-14T17:14:31Z", { at: "2026-12-14T17:14:49Z", conclusion: "failure" }),
  ];
  return { runs, statuses: [status("security-merge-policy", "success", "2026-12-14T16:47:13Z", "success: exact-head policy satisfied")] };
}

function pullRow(number: number, head: string, taskId: string, createdAt: string): Row {
  return {
    number, html_url: `https://github.com/${O}/${R}/pull/${number}`, state: "open", draft: false, auto_merge: null,
    title: `feat: ${taskId}`, body: `Remudero-Task: ${taskId}`, created_at: createdAt, updated_at: "2026-12-14T19:12:00Z",
    head: { ref: `run-${taskId}-1797200000000`, sha: head },
  };
}

interface Head { pr: Row; rollup: { runs: Row[]; statuses: Row[] } }

/** The REST read the producer makes, answered per head from `heads`. */
function restRead(heads: readonly Head[]) {
  const bySha = new Map(heads.map((h) => [String((h.pr.head as Row).sha), h]));
  const byNumber = new Map(heads.map((h) => [Number(h.pr.number), h]));
  return async (args: string[]): Promise<unknown> => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (path.includes("/pulls?") && path.includes("state=open")) return heads.map((h) => h.pr);
    if (path.includes("/pulls?") || path.includes("/issues")) return [];
    const sha = /\/commits\/([0-9a-f]{40})\//.exec(path)?.[1];
    if (sha !== undefined && path.includes("/check-runs")) {
      const runs = bySha.get(sha)?.rollup.runs ?? [];
      return { total_count: runs.length, check_runs: runs.map((run) => ({ ...run, head_sha: sha })) };
    }
    if (sha !== undefined && path.endsWith("/status")) {
      const statuses = bySha.get(sha)?.rollup.statuses ?? [];
      return { state: "pending", sha, total_count: statuses.length, statuses };
    }
    if (path.endsWith("/statuses") || path.includes("/statuses?")) return [];
    if (path.includes("actions/runs")) return { total_count: 0, workflow_runs: [] };
    const files = /\/pulls\/(\d+)\/files/.exec(path);
    if (files) return [{ filename: "src/lib/sweep.ts", status: "modified" }];
    const single = /\/pulls\/(\d+)$/.exec(path);
    if (single) return { ...byNumber.get(Number(single[1]))?.pr, mergeable_state: "clean" };
    if (path.includes("/compare/")) return { ahead_by: 1, behind_by: 0, files: [] };
    return {};
  };
}

async function views(ledgerPath: string, heads: readonly Head[]): Promise<OpenPrView[]> {
  return buildOpenPrViewsAsync(O, R, ledgerPath, {
    fetchAsync: restRead(heads), requiredContexts: () => REQUIRED, readCiGateRequired: () => [], readMainPlan: () => NO_PLAN,
    fetchCiFailureEvidence: () => [{ name: "coverage-shard (6/16)", logTail: `not ok 4 - ${RED_FILE}`, conclusion: "FAILURE" }],
  });
}

// ── The core ledger rows (2026-12-14), as the daemon wrote them ─────────────────────────────────────

const ADMISSION_1858: Row = {
  ts: "2026-12-14T18:58:13.368Z", host: "f7a35113f9e8", actor_pid: 210817, run_id: "DAEMON-1797273151776-7", task_id: "SWEEP",
  step: "sweep.base_red.refresh_admission", surface: "full", signal: "clear", width: 2,
  admitted: [
    { pr_number: 22213, head_sha: H22213_BEFORE, arm: "base-red", held_since: "2026-12-14T17:45:22.532Z", outcome: "updated" },
    { pr_number: 22215, head_sha: H22215_BEFORE, arm: "base-red", held_since: "2026-12-14T17:45:22.532Z", outcome: "updated",
      refreshed_head: H22215_AFTER },
  ],
  waiting: [
    { pr_number: 22226, head_sha: H22226, arm: "base-fixed", held_since: "2026-12-14T18:15:59.998Z", behind: [22213, 22215],
      refresh_row: { run_id: "DAEMON-1797273151776-7", task_id: "W1-T16878", step: "sweep.base_fixed.refresh", pr_number: 22226,
        head_sha: H22226, main_sha: "d0e570671662be1fcdd843bb79951853bf7b6a39", test_files: [RED_FILE], check_names: ["coverage-shard (6/16)"] } },
    { pr_number: 22191, head_sha: "b0e54d0c9dc59c94dc0158444d8284ccbeb9e122", arm: "base-fixed", held_since: "2026-12-14T18:15:59.999Z",
      behind: [22213, 22215],
      refresh_row: { run_id: "DAEMON-1797273151776-7", task_id: "W1-T15743", step: "sweep.base_fixed.refresh", pr_number: 22191,
        head_sha: "b0e54d0c9dc59c94dc0158444d8284ccbeb9e122", main_sha: "d0e570671662be1fcdd843bb79951853bf7b6a39", test_files: [RED_FILE],
        check_names: ["coverage-shard (6/16)"] } },
  ],
  refused: [], ci_not_started: [], ci_unreadable: [],
  ci_started: [{ pr_number: 22235, head_sha: "f27e08314330a6e1c7b5ae3a92ff3e4e5d6f8acc" }],
  oldest_held_since: "2026-12-14T17:45:22.532Z", actor: "daemon",
};
/** Trimmed of its long check-name lists; the fields the sweep reads are as written. */
const MAIN_GREEN_1912: Row = {
  ts: "2026-12-14T19:12:01.702Z", host: "f7a35113f9e8", actor_pid: 210817, run_id: "DAEMON-1797273151776-7", task_id: "DAEMON",
  step: "main.health.observed", lane: "daemon", branch: "main", sha: "2f782c6c36ad8e26d5c5da83c4eecce4d1e2c604", state: "green",
  failing_checks: [], decided_by_sha: "d0e570671662be1fcdd843bb79951853bf7b6a39", actor: "daemon",
};
const STAND_DOWN = `failing test file(s) ${RED_FILE} already fixed on main 2f782c6c36ad8e26d5c5da83c4eecce4d1e2c604; ` +
  "the branch refresh waits for the light pass's refresh admission — no fix dispatched";
const HANDOFF_1917: Row = {
  ts: "2026-12-14T19:17:04.703Z", host: "f7a35113f9e8", actor_pid: 210817, run_id: "DAEMON-1797273151776-7", task_id: "W1-T16878",
  step: "sweep.disposed", pr_number: 22226, pr_url: `https://github.com/${O}/${R}/pull/22226`, disposition: "blocked-fixable",
  blocker: "own-red", blocker_owner: "fix-lane", blocker_since: "2026-12-14T18:15:59.998Z", blocker_age_ms: 3638950, acted: false,
  reason: `required checks red — ci-log fix, strike 1/2 — NOT DISPATCHED this pass: ${STAND_DOWN}`, head_sha: H22226, stage_stuck: true,
  merge_state: "clean", merge_main_sha: "2f782c6c36ad8e26d5c5da83c4eecce4d1e2c604", snapshot_age_ms: 25755, list_age_ms: 506045,
  stand_down_reason: STAND_DOWN, repeat_streak: 6,
  refresh_handoff: { cause: "base-fixed-main", held_since: "2026-12-14T18:15:59.998Z",
    refresh_row: { run_id: "DAEMON-1797273151776-7", task_id: "W1-T16878", step: "sweep.base_fixed.refresh", pr_number: 22226, head_sha: H22226,
      main_sha: "2f782c6c36ad8e26d5c5da83c4eecce4d1e2c604", test_files: [RED_FILE], check_names: ["coverage-shard (6/16)"], cause: "base-fixed-main" } },
  slo_blocker: "own-red", slo_blocker_since: "2026-12-14T18:15:59.998Z", slo_deadline_ms: 15830117, actor: "daemon",
};

const pr22213 = (rollup = runningRollup("2026-12-14T18:46:12Z", "2026-12-14T18:54:10Z", 20_212_000_001)): Head =>
  ({ pr: pullRow(22213, H22213_AFTER, "W1-T14032", "2026-12-14T15:02:11Z"), rollup });
const pr22215 = (rollup = runningRollup("2026-12-14T18:46:45Z", "2026-12-14T18:52:23Z", 20_215_000_001)): Head =>
  ({ pr: pullRow(22215, H22215_AFTER, "W1-T15296", "2026-12-14T15:20:40Z"), rollup });
const pr22226 = (): Head => ({ pr: pullRow(22226, H22226, "W1-T16878", "2026-12-14T16:38:55Z"), rollup: redRollup() });

/** The core ledger at 19:17Z, written where the producer reads it, and the light admission's seams over it. */
function harness(rows: Row[] = [ADMISSION_1858, MAIN_GREEN_1912, HANDOFF_1917]) {
  const dir = makeTempDir("t16911");
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const ledger = [...rows];
  const pressed: string[] = [];
  const deps: Parameters<typeof runLightPassRefreshAdmission>[1] = {
    ledgerPath, runId: "DAEMON-1797273151776-7", now: () => Date.parse("2026-12-14T19:17:17Z"), readLedger: () => [...ledger],
    appendLine: (_path, row) => { ledger.push({ ts: "2026-12-14T19:17:17.000Z", ...row }); },
    updateBranch: ((pr: OpenPrView) => { pressed.push(`${pr.prNumber}@${pr.headSha}`); return "updated"; }) as SweepDeps["updateBranch"],
  };
  return { ledgerPath, ledger, pressed, deps, cleanup: () => removeOwnedTree(dir),
    admissions: () => ledger.filter((row) => row.step === BASE_RED_REFRESH_ADMISSION_STEP).slice(rows.filter((r) => r.step === BASE_RED_REFRESH_ADMISSION_STEP).length) };
}
const view = (all: readonly OpenPrView[], prNumber: number) => {
  const found = all.find((v) => v.prNumber === prNumber);
  assert.ok(found, `positive control: the producer built #${prNumber}`);
  return found as OpenPrView & { ciStartedAt?: string };
};

test("W1-T16911 criterion 1: the producer dates a refreshed head's running CI from its earliest non-review check, while no required check is pending", async () => {
  const h = harness();
  try {
    const built = await views(h.ledgerPath, [pr22215()]);
    const v = view(built, 22215);
    assert.equal(v.headSha, H22215_AFTER);
    assert.equal(v.checksState, "pending", "ci-gate has not registered, so the required gate is pending");
    assert.equal(v.checksPendingSince, undefined, "no pending required check has a start time");
    assert.equal(v.ciStartedAt, "2026-12-14T18:46:45Z", "the earliest check run on the head dates the CI's start");
  } finally { h.cleanup(); }
});

test("W1-T16911 criterion 2: with the 18:58Z cohort's CI running, the light pass's admission opens and refreshes #22226 once", async () => {
  const h = harness();
  try {
    const built = await views(h.ledgerPath, [pr22213(), pr22215(), pr22226()]);
    assert.equal(view(built, 22226).checksState, "red", "positive control: #22226 is the red head the hand-off names");
    const reading = refreshAdmissionReading(built, h.ledger);
    assert.deepEqual(reading.notStarted, [], "neither cohort PR reads as not started");
    assert.equal(reading.signal, "clear");
    assert.deepEqual(reading.started, [{ pr_number: 22213, head_sha: H22213_BEFORE }, { pr_number: 22215, head_sha: H22215_BEFORE }]);

    assert.deepEqual(await runLightPassRefreshAdmission(built, h.deps), [22226]);
    assert.deepEqual(h.pressed, [`22226@${H22226}`], "update-branch is pressed for #22226 once");
    const [row, ...more] = h.admissions();
    assert.deepEqual(more, [], "one admission row");
    assert.equal(row?.surface, "light");
    assert.deepEqual((row?.admitted as Row[]).map((e) => [e.pr_number, e.head_sha, e.arm, e.outcome]), [[22226, H22226, "base-fixed", "updated"]]);
    assert.deepEqual(h.ledger.filter((r) => r.step === BASE_FIXED_REFRESH_STEP && r.pr_number === 22226).map((r) => [r.head_sha, r.outcome, r.surface]),
      [[H22226, "updated", "light"]]);

    // The head is spent: the next light pass over the same snapshot presses nothing more.
    await runLightPassRefreshAdmission(built, h.deps);
    assert.deepEqual(h.pressed, [`22226@${H22226}`]);
  } finally { h.cleanup(); }
});

test("W1-T16911 criterion 3: invariant:unstarted-refresh-still-holds — a post-refresh head with no CI start still holds the admission", async () => {
  // (a) Nothing registered on the refreshed head yet, beyond a pending review status: the producer reads none.
  const h = harness();
  try {
    const review = { runs: [], statuses: [status("remudero-review", "pending", "2026-12-14T18:59:02Z", "review in progress")] };
    const built = await views(h.ledgerPath, [pr22213(), pr22215(review), pr22226()]);
    const v = view(built, 22215);
    assert.equal(v.checksState, "none");
    assert.equal(v.ciStartedAt, undefined, "a review status is no CI start");
    const reading = refreshAdmissionReading(built, h.ledger);
    assert.equal(reading.signal, "waiting");
    assert.ok(reading.notStarted.includes(22215), `#22215 is named: ${reading.notStarted.join(", ")}`);
    assert.deepEqual(await runLightPassRefreshAdmission(built, h.deps), []);
    assert.deepEqual(h.pressed, [], "nothing is pressed");
    assert.deepEqual(h.admissions(), [], "and no admission row is written");
  } finally { h.cleanup(); }

  // (b) A pending gate with no start time, as the W1-T9595 and W1-T9949 fixtures build it.
  const g = harness();
  try {
    const built = await views(g.ledgerPath, [pr22213(), pr22215(), pr22226()]);
    const held = built.map((v): OpenPrView => (v.prNumber !== 22213 ? v
      : { prNumber: 22213, prUrl: v.prUrl, taskId: v.taskId, reviewState: "pending", checksState: "pending", unmetCriteria: [], priorStrikes: 0,
        createdAt: v.createdAt, lastActivityAt: v.lastActivityAt, headSha: H22213_AFTER, headRefName: v.headRefName, autoMergeArmed: false }));
    const reading = refreshAdmissionReading(held, g.ledger);
    assert.equal(reading.signal, "waiting");
    assert.ok(reading.notStarted.includes(22213), `#22213 is named: ${reading.notStarted.join(", ")}`);
    assert.deepEqual(await runLightPassRefreshAdmission(held, g.deps), []);
    assert.deepEqual(g.pressed, []);
    assert.deepEqual(g.admissions(), []);
  } finally { g.cleanup(); }
});
