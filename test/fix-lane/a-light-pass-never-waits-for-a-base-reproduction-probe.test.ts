/**
 * W1-T17501 — A LIGHT PASS NEVER WAITS FOR A BASE-REPRODUCTION PROBE: IT STARTS THE PROBE AND THE NEXT PASS ACTS ON ITS VERDICT.
 *
 * Core ledger, 2026-12-18..20: 47 light batches ran over 10 min, and in every one a single pull request's walk held at
 * least 80% of the fan-out. Those were red heads whose failing test files the sweep re-runs on main first. That probe runs
 * on one host-wide serial queue (uncached p50 42 s, p90 9.3 min, max 74 min), and the pass awaited it inside the walk, so
 * every pull request of the batch waited for the slowest probe and the next.
 *
 * The tests drive the real `buildSweepLightHook`, the production light-pass composition, over an in-memory ledger.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Plan } from "#src/lib/plan.js";
import type { BaseProbeResult } from "#src/lib/base-reproduction.js";
import { BASE_PROBE_RUNNING_REASON, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

const NO_PLAN: Plan = { tasks: [], byId: new Map() };
const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
const MAIN = "c".repeat(40);
const CHECK = "test-slow-shard (2/4)";
type Row = Record<string, unknown>;

function redPr(prNumber: number, file: string): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, reviewState: "pending", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, headSha: "b".repeat(40), headRefName: `run-W1-T${prNumber}-1794000000000`, autoMergeArmed: false,
    mergeState: "clean", createdAt: ago(120), lastActivityAt: ago(80), changedFiles: ["src/subject.ts"],
    ciFailures: [{ name: CHECK, logTail: `not ok 1 - ${file}`, conclusion: "FAILURE" }],
  };
}

const liveHistory = (): Row[] => ["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"]
  .map((step) => ({ step, ts: ago(600), pr_number: 1, head_sha: "0".repeat(40) }));

function fixture() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17501-`));
  const rows: Row[] = [...liveHistory(), { step: "main.health.observed", ts: ago(20), sha: MAIN, state: "green", failing_checks: [] }];
  const logs: Row[] = [];
  const dispatched: number[] = [];
  const probes: Array<{ files: string[]; resolve: (r: BaseProbeResult) => void }> = [];
  let views: OpenPrView[] = [];
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T17501", readLedger: () => [...rows],
    appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    readLedgerUnion: () => ({ complete: true, lines: rows }), readActiveWorkerCount: () => 0, now: () => NOW,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"), postReview: () => {},
    dispatchFix: (pr) => { dispatched.push(pr.prNumber); },
    escalate: () => {},
    readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }), rereadPrAtAct: async (p) => p,
    readMainTip: async () => MAIN,
    // A probe that must build a tree and run tests: it settles only when the test says so.
    reproduceFailingTestsOnMain: (_pr, files) => new Promise<BaseProbeResult>((resolve) => { probes.push({ files: [...files], resolve }); }),
    readFailedRunBase: async () => MAIN,
  };
  const ports = {
    effects: () => effects,
    readCompare: async () => ({ ahead_by: 0, files: [] }),
    openPrViews: () => Promise.resolve(structuredClone(views)),
    clock: { now: () => NOW },
  };
  const hook = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "T17501", NO_PLAN,
    (step, extra) => { logs.push({ step, ...extra }); }, undefined, () => false, () => NO_PLAN, undefined, undefined, ports);
  const disposed = (pr: OpenPrView) => rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === pr.prNumber);
  return {
    rows, dispatched, probes,
    pass: async (next: OpenPrView[]) => {
      views = next;
      await hook();
      assert.deepEqual(logs.filter((row) => row.step === "sweep_light.error"), []);
    },
    text: (pr: OpenPrView) => { const row = disposed(pr); return `${String(row?.reason)} | ${String(row?.stand_down_reason ?? "")}`; },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("W1-T17501 criterion 1: a light pass settles while a red head's base-reproduction probe still runs, and stands that head down with no fix dispatched", async () => {
  const pr = redPr(1750111, "test/sweep/a-slow-probe-one.test.ts");
  const f = fixture();
  try {
    await f.pass([pr]);
    assert.equal(f.probes.length, 1, "the probe was started");
    assert.ok(f.text(pr).includes(`${BASE_PROBE_RUNNING_REASON} at main ${MAIN}`), f.text(pr));
    assert.match(f.text(pr), /no fix dispatched or strike spent/);
    assert.deepEqual(f.dispatched, []);
    assert.equal(f.rows.filter((row) => row.step === "sweep.base_reproduction").length, 0, "no verdict yet");
    f.probes[0]!.resolve(f.probes[0]!.files.map((file) => ({ file, outcome: "passes" as const, duration_ms: 1, cached: false })));
  } finally { f.cleanup(); }
});

test("W1-T17501 criterion 2: a pass that comes back before the verdict starts no second probe, and the pass after the verdict acts on it", async () => {
  const pr = redPr(1750121, "test/sweep/a-slow-probe-two.test.ts");
  const f = fixture();
  try {
    await f.pass([pr]);
    await f.pass([pr]);
    assert.equal(f.probes.length, 1, "one probe for one main and file set, however many passes come back");
    assert.deepEqual(f.dispatched, []);
    f.probes[0]!.resolve(f.probes[0]!.files.map((file) => ({ file, outcome: "passes" as const, duration_ms: 1, cached: false })));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(f.rows.filter((row) => row.step === "sweep.base_reproduction").map((row) => [row.pr_number, row.main_sha, row.verdict]),
      [[pr.prNumber, MAIN, "clear"]], "the detached probe wrote its verdict");
    await f.pass([pr]);
    assert.equal(f.probes.length, 1, "the next pass reads the verdict from the ledger and probes nothing");
    assert.doesNotMatch(f.text(pr), new RegExp(BASE_PROBE_RUNNING_REASON), f.text(pr));
  } finally { f.cleanup(); }
});
