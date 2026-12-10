/**
 * W1-T16237 — A HELD DEPENDABOT PR WHOSE FAILING TEST FILE MAIN CHANGED IS REFRESHED ONCE.
 *
 * A Dependabot head red on a Playwright spec that main has since changed is red on the OLD spec; no probe
 * of main's tip can say so, so the head is asked to refresh once and judged on the spec main now carries.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { dependabotRefreshVerdict, type DependabotRefreshVerdict } from "#src/lib/dep-review.js";
import {
  DEFAULT_SWEEP_POLICY,
  failingTestFilesChangedOnMain,
  runSweep,
  type BaseChangedFiles,
  type OpenPrView,
  type SweepDeps,
} from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-10T10:00:00.000Z");
const ASOF = new Date(NOW).toISOString();
const HEAD = "a1b2c3d4e".padEnd(40, "0");
const SPEC = "tests/e2e/a.spec.ts";
const RUNNER_SPEC = `/home/runner/work/x/x/${SPEC}`;
const PR = 21999;

function redOn(logTail: string, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: `https://github.com/craigoley/remudero/pull/${PR}`, headSha: HEAD,
    headRefName: "dependabot/npm_and_yarn/example-1.0.1", isDependabot: true,
    reviewState: "none", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW - 60 * 60_000).toISOString(), autoMergeArmed: false, mergeState: "clean",
    changedFiles: ["package.json", "package-lock.json"],
    ciFailures: [{ name: "e2e", logTail }], ...over,
  };
}

const base = (files: string[], truncated = false) => new Map<number, BaseChangedFiles>([[PR, { files, truncated }]]);
const behind = (n: number) => new Map([[PR, n]]);

function harness(over: Partial<SweepDeps>) {
  const rows: Record<string, unknown>[] = [];
  const refreshes: Array<DependabotRefreshVerdict | undefined> = [];
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: "/nonexistent-rmd-w1-t16237/ledger.ndjson", runId: "W1-T16237-sweep", now: () => NOW,
    readLedger: () => rows.slice(),
    appendLine: (_path, row) => { rows.push({ ...row, ts: ASOF }); },
    depReview: (_pr, refresh) => { refreshes.push(refresh); return "hold"; },
    ...over,
  };
  return { rows, refreshes, run: (pr: OpenPrView) => runSweep([pr], deps, { ...DEFAULT_SWEEP_POLICY }) };
}

test("W1-T16237 criterion 1: a red whose spec main changed asks for a refresh", () => {
  assert.deepEqual(dependabotRefreshVerdict({ kind: "own" }, undefined, [RUNNER_SPEC]),
    { kind: "request", cause: "test-changed-on-main", check: RUNNER_SPEC });
  assert.deepEqual(dependabotRefreshVerdict({ kind: "own" }, [], [SPEC]),
    { kind: "request", cause: "test-changed-on-main", check: SPEC });
  // Precedence: base-red and fixed-on-main still outrank it.
  assert.deepEqual(dependabotRefreshVerdict({ kind: "wait", check: "e2e" }, undefined, [SPEC]), { kind: "wait", check: "e2e" });
  assert.equal((dependabotRefreshVerdict({ kind: "refresh", check: "e2e" }, undefined, [SPEC]) as { cause: string }).cause, "base-red-recovered");
  assert.equal((dependabotRefreshVerdict({ kind: "own" }, ["test/x.test.ts"], [SPEC]) as { cause: string }).cause, "fixed-on-main");

  // The helper: a CI runner's absolute path matches the repo-relative changed file, '/'-bounded.
  const pr = redOn(`not ok 1 - e2e\n  ---\n  location: '${RUNNER_SPEC}:12:3'\n  ...`);
  assert.deepEqual(failingTestFilesChangedOnMain(pr, behind(3), base([SPEC, "README.md"])), [RUNNER_SPEC]);
  assert.deepEqual(failingTestFilesChangedOnMain(redOn(`1) ${SPEC}:9`), behind(1), base([SPEC])), [SPEC]);
});

test("W1-T16237 criterion 2: the sweep refreshes a held dependabot PR whose failing spec main changed", async () => {
  const pr = redOn(`Error in ${RUNNER_SPEC}:12:3`);
  const h = harness({ behindMainByPr: behind(4), baseChangedFilesByPr: base([SPEC]) });
  await h.run(pr);
  assert.deepEqual(h.refreshes, [{ kind: "request", cause: "test-changed-on-main", check: RUNNER_SPEC }]);
  assert.equal(h.rows.filter((r) => r.step === "sweep.disposed").at(-1)?.dependabot_refresh, "test-changed-on-main");

  // Once per head: the same facts without main's change (the refreshed head, red again) are own, as today.
  const again = harness({ behindMainByPr: behind(4), baseChangedFilesByPr: base(["docs/unrelated.md"]) });
  await again.run(pr);
  assert.deepEqual(again.refreshes, [{ kind: "own" }]);
  assert.equal(again.rows.filter((r) => r.step === "sweep.disposed").at(-1)?.dependabot_refresh, "own");
});

test("W1-T16237 criterion 3: every other refresh verdict is unchanged", async () => {
  const pr = redOn(`Error in ${RUNNER_SPEC}:12:3`);
  const refused: Array<[string, Partial<SweepDeps>, OpenPrView]> = [
    ["main changed another file only", { behindMainByPr: behind(4), baseChangedFilesByPr: base(["tests/e2e/b.spec.ts"]) }, pr],
    ["main changed only some failing files", { behindMainByPr: behind(4), baseChangedFilesByPr: base([SPEC]) },
      redOn(`${RUNNER_SPEC}:1\ntests/e2e/b.spec.ts:2`)],
    ["a suffix that is not '/'-bounded", { behindMainByPr: behind(4), baseChangedFilesByPr: base(["ests/e2e/a.spec.ts"]) }, pr],
    ["the base-file read is truncated", { behindMainByPr: behind(4), baseChangedFilesByPr: base([SPEC], true) }, pr],
    ["the base-file read is absent", { behindMainByPr: behind(4) }, pr],
    ["the head is not behind", { behindMainByPr: behind(0), baseChangedFilesByPr: base([SPEC]) }, pr],
    ["no behind read", { baseChangedFilesByPr: base([SPEC]) }, pr],
    ["the red names no test file", { behindMainByPr: behind(4), baseChangedFilesByPr: base([SPEC]) }, redOn("coverage-ratchet: FAILED")],
  ];
  for (const [label, over, view] of refused) {
    const h = harness(over);
    await h.run(view);
    assert.deepEqual(h.refreshes, [{ kind: "own" }], label);
    assert.equal(h.rows.filter((r) => r.step === "sweep.disposed").at(-1)?.dependabot_refresh, "own", label);
    assert.equal(failingTestFilesChangedOnMain(view, over.behindMainByPr, over.baseChangedFilesByPr), undefined, label);
  }
  // Absent third input: today's verdict.
  assert.deepEqual(dependabotRefreshVerdict({ kind: "own" }, undefined), { kind: "own" });
  assert.deepEqual(dependabotRefreshVerdict({ kind: "own" }, undefined, []), { kind: "own" });
});
