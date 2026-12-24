import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { recycleWaitAdmission } from "#src/lib/daemon.js";
import { pauseDetail } from "#src/lib/fleet-control.js";
import { resetTaskHolds } from "#src/lib/held-task-comment.js";
import { DEFAULT_SWEEP_POLICY, drainInFlightReviews, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const RECYCLE = "container recycle (deploy/recycle-container.sh)";
const REVIEW_MS = 300_000;
const T0 = Date.parse("2026-12-23T20:50:03.000Z");
type Row = Record<string, unknown>;
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
afterEach(() => resetTaskHolds());

/** Three past builds of 1800 s, 2400 s and 3000 s, as the build's own end row records them. */
const buildHistory = [1800, 2400, 3000].map((s, i) => JSON.stringify({ ts: new Date(T0 - 86_400_000).toISOString(),
  run_id: `old-${i}`, step: "implement.done", worker_duration_ms: s * 1000 }));

/** One light pass over pull requests that turned eligible just now. `holdRead`: each head's hold is read for the first time,
 *  and the read settles while the pass walks the head, as a GitHub read does. */
async function lightPass(t: TestContext, firstPr: number, opts: {
  pause?: string; buildRun: boolean; holdRead: boolean; predicate?: boolean; endRunDuringWalk?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}recycle-hold-read-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const lock = join(state, "inflight", "W1-T1.lock");
  mkdirSync(join(state, "inflight"), { recursive: true });
  if (opts.buildRun) writeFileSync(lock, JSON.stringify({ run_id: "build-1", startedAt: new Date(T0 - 600_000).toISOString() }));
  if (opts.pause) writeFileSync(join(state, "PAUSE"), JSON.stringify({ reason: opts.pause, requestedAt: new Date(T0).toISOString(), pid: 1, host: "h" }));
  const daemonRows: Row[] = [];
  const rows: Row[] = [];
  const started: number[] = [];
  let clockMs = T0;
  const reads: Array<() => void> = [];
  const prs: OpenPrView[] = [firstPr, firstPr + 1].map((n) => ({
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`, headSha: `head-${n}`, headRefName: `run-W1-T${n}-1`,
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(T0 - 600_000).toISOString(), lastActivityAt: new Date(T0 - 60_000).toISOString(),
  }));
  const deps: SweepDeps = {
    ledgerPath: join(state, "ledger.ndjson"), runId: "DAEMON-1", now: () => clockMs,
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row); },
    readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ...(opts.predicate === false ? {} : { restartAdmission: recycleWaitAdmission({ ledgerLines: buildHistory, stateDir: state, nowMs: () => clockMs,
      lengthsMs: { review: REVIEW_MS, "plan-review": REVIEW_MS }, paused: () => pauseDetail(root) },
    (step, extra = {}) => { daemonRows.push({ step, ...extra }); }) }),
    ...(opts.holdRead ? { taskHoldWatch: {
      read: () => new Promise((resolve) => { reads.push(() => resolve({ outcome: "clear" })); }), tell: async () => {},
    } } : {}),
    // A pass that decides from a served list reads each head live before it acts, as the sweep command wires it. The hold
    // reads settle, and a run may end, while that read is out.
    guardEveryHeadAtAct: true,
    readLiveStateAtAct: async (pr) => {
      if (opts.endRunDuringWalk) { rmSync(lock, { force: true }); clockMs = T0 + 2_000; }
      for (const done of reads.splice(0)) done();
      for (let i = 0; i < 5; i++) await settle();
      return { ok: true, state: "OPEN", headSha: pr.headSha };
    },
    postReview: async (pr) => { started.push(pr.prNumber); },
  };
  t.after(() => drainInFlightReviews({ boundMs: 1000, closeRefills: false }));
  await runSweepLightPass(prs, deps, { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 2, reviewLaneMax: 2 });
  for (let i = 0; i < 20; i++) await settle();
  return { started: started.sort((a, b) => a - b), daemonRows, rows, prs: prs.map((pr) => pr.prNumber),
    admissions: rows.filter((r) => r.step === "sweep.review_admitted") };
}

test("W1-T18517: a head whose hold was still being read starts no review in a recycle wait with no run left", async (t) => {
  const pass = await lightPass(t, 501, { pause: RECYCLE, buildRun: false, holdRead: true });
  assert.deepEqual(pass.started, [], "no run is left, so no review may start");
  assert.deepEqual(pass.admissions, []);
  const refused = pass.daemonRows.filter((r) => r.step === "daemon.admission_held" && r.surface === "light");
  assert.equal(refused.length, 2, "each refused review writes the recycle wait's own row");
  assert.ok(refused.every((r) => r.reason === "recycle_pause" && r.runs_in_flight === 0));
  const disposed = pass.rows.filter((r) => r.step === "sweep.disposed");
  assert.ok(pass.prs.every((n) => disposed.some((r) => r.pr_number === n && /recycle pause/.test(String(r.stand_down_reason)))));
});

test("W1-T18517: a review picked before the last run ended is asked about again as it starts", async (t) => {
  const pass = await lightPass(t, 511, { pause: RECYCLE, buildRun: true, holdRead: false, endRunDuringWalk: true });
  assert.equal(pass.daemonRows.filter((r) => r.step === "daemon.recycle_wait.review_admitted").length, 2, "both were picked while the build ran");
  assert.deepEqual(pass.started, [], "the build ended before either review started");
});

test("W1-T18517: a review that ends before the first run is still admitted, with one row each", async (t) => {
  for (const [first, holdRead] of [[521, true], [531, false]] as const) {
    const pass = await lightPass(t, first, { pause: RECYCLE, buildRun: true, holdRead });
    assert.deepEqual(pass.started, pass.prs);
    const admitted = pass.daemonRows.filter((r) => r.step === "daemon.recycle_wait.review_admitted");
    assert.equal(admitted.length, 2, "one row per admitted review");
    assert.ok(admitted.every((r) => r.surface === "light" && r.runs_in_flight === 1));
  }
});

test("W1-T18517: an operator's pause and an unpaused fleet start these reviews as before", async (t) => {
  for (const [first, pause, predicate] of [[541, "investigating an incident", true], [551, undefined, true], [561, undefined, false]] as const) {
    const pass = await lightPass(t, first, { ...(pause === undefined ? {} : { pause }), buildRun: false, holdRead: true, predicate });
    assert.deepEqual(pass.started, pass.prs);
    assert.deepEqual(pass.daemonRows, [], "the recycle wait says nothing outside a recycle");
  }
});
