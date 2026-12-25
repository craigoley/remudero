/**
 * W1-T17397 — a changed suite that reaches a source file a recorded edge names selects that edge's suite.
 * FALSIFIER: drop changedSuiteReachingEdge from selectAffectedSuites and the fleet-reviews edge no longer selects it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readAffectedSuitesInput, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SUITE = "test/the-retro-and-auto-triage-reads-come-from-durable-digests.test.ts";
const PRIOR = [
  "src/lib/task-id-reservation.ts",
  "test/a-remote-task-reservation-never-crosses-the-allocation-ceiling.test.ts",
  "test/plan/a-prefixed-w1-mint-ignores-the-burned-sentinel-at-the-allocation-bound.test.ts",
  "src/cli/commands/sweep.ts",
  "src/lib/daemon.ts",
  "src/lib/sweep.ts",
  "test/daemon/a-light-pass-that-is-still-running-names-what-it-waits-on.test.ts",
  "src/lib/parked-pr-remedy.ts",
  "test/sweep/a-held-rebuild-landing-claims-only-records-in-its-tree.test.ts",
  "src/lib/branch-reaper.ts",
  "src/run-task.ts",
  "test/github/a-branch-inside-a-pr-is-reaped-as-that-prs-head.test.ts",
];
const ALL = [...PRIOR, "test/the-fleet-reviews-plan-prs-on-a-console-product-repository.test.ts"];

const input = readAffectedSuitesInput(REPO_ROOT, ALL);

test("W1-T17397: the selector structurally covers every recorded edge", () => {
  for (const path of ALL) {
    const sel = selectAffectedSuites([path], input);
    assert.ok(sel.fullRun || sel.suites.includes(SUITE), `${path} must select ${SUITE}: ${sel.suites.length} suites`);
  }
  const fleet = selectAffectedSuites([ALL[ALL.length - 1]!], input);
  assert.equal(fleet.fullRun, false);
  assert.ok(fleet.reasons.some((r) => r.startsWith(`${SUITE}:`) && r.includes("reaches recorded edge")), fleet.reasons.join("\n"));
});

test("W1-T17397: the structural rule still selects every suite the selector selected before", () => {
  for (const path of PRIOR) {
    const sel = selectAffectedSuites([path], input);
    assert.equal(sel.fullRun, false, path);
    assert.ok(sel.suites.includes(SUITE), `${path} still selects ${SUITE}`);
  }
});
