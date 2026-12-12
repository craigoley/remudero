/**
 * W1-T14053 — A PR HELD ONLY BY A SUPERSEDED FAILED RUN GETS A BRANCH REFRESH.
 *
 * GitHub's `blocked` verdict still counts a failed run of a required check on the same sha after a later run of it
 * passed (#10010), while the sweep judges the newest run and reads the head as all-green. The decision and the sweep
 * path below answer that head with ONE update-branch; any other blocked head gets none from this path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CI_GATE_CHECK_NAME,
  SUPERSEDED_RED_REFRESH_STEP,
  runSupersededRedRefresh,
  supersededRedRefreshDecision,
  type ArmedStalledPr,
  type OpenPrView,
  type RollupCheckEntry,
} from "#src/lib/sweep.js";

const REQUIRED = ["build", "unit"];
const run = (name: string, conclusion: string, at: number, extra: Partial<RollupCheckEntry> = {}): RollupCheckEntry => ({
  name, status: conclusion === "" ? "IN_PROGRESS" : "COMPLETED", conclusion, startedAt: new Date(Date.UTC(2026, 11, 12, 10, at)).toISOString(),
  checkRunId: 1000 + at, workflowRunId: 500 + at, workflowId: 7, ...extra,
});
const decide = (rollup: RollupCheckEntry[] | undefined, mergeableState: string | undefined = "blocked", required = [...REQUIRED, CI_GATE_CHECK_NAME]) =>
  supersededRedRefreshDecision({ mergeableState, rollup, required });

/** The incident shape: `unit` failed at :01, was re-run and passed at :05; every other required check passed once. */
const SUPERSEDED = [run("build", "SUCCESS", 1), run("unit", "FAILURE", 1), run("unit", "SUCCESS", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];

test("W1-T14053 superseded failed run: a blocked head whose newest required runs all passed refreshes once, naming the check", () => {
  assert.deepEqual(decide(SUPERSEDED), { refresh: true, checks: ["unit"] });
  const cancelled = [run("build", "SUCCESS", 1), run("unit", "CANCELLED", 1), run("unit", "SUCCESS", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];
  assert.deepEqual(decide(cancelled), { refresh: true, checks: ["unit"] }, "a cancelled older run is superseded too");
});

test("W1-T14053 superseded failed run: a head whose newest required run is red, pending or missing gets none", () => {
  const red = [run("build", "SUCCESS", 1), run("unit", "SUCCESS", 1), run("unit", "FAILURE", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];
  assert.equal(decide(red).refresh, false, "the newest run of unit is red");
  const pending = [run("build", "SUCCESS", 1), run("unit", "FAILURE", 1), run("unit", "", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];
  assert.equal(decide(pending).refresh, false, "the re-run of unit is still in flight");
  const missing = [run("build", "SUCCESS", 1), run("unit", "FAILURE", 1), run("unit", "SUCCESS", 5)];
  assert.equal(decide(missing).refresh, false, "ci-gate has no run on this head");
});

test("W1-T14053 superseded failed run: any other blocked head gets none from this path", () => {
  const clean = [run("build", "SUCCESS", 1), run("unit", "SUCCESS", 1), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];
  assert.equal(decide(clean).refresh, false, "blocked by something else: no older failed run exists");
  assert.equal(decide(SUPERSEDED, "clean").refresh, false, "GitHub does not report blocked");
  assert.equal(supersededRedRefreshDecision({ mergeableState: undefined, rollup: SUPERSEDED, required: REQUIRED }).refresh, false, "an unread merge state is not blocked");
  assert.equal(decide(undefined).refresh, false, "an unreadable rollup");
  assert.equal(decide(SUPERSEDED, "blocked", []).refresh, false, "an unreadable required list");
  const timedOut = [run("build", "SUCCESS", 1), run("unit", "TIMED_OUT", 1), run("unit", "SUCCESS", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)];
  assert.equal(decide(timedOut).refresh, false, "only FAILURE or CANCELLED older runs qualify");
  const unrelated = [...clean, run("lint-advisory", "FAILURE", 1), run("lint-advisory", "SUCCESS", 5)];
  assert.equal(decide(unrelated).refresh, false, "a check outside the required list never qualifies");
});

function view(overrides: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 22200, prUrl: "https://github.com/craigoley/remudero/pull/22200", taskId: "W1-T1", headSha: "head-a",
    lastActivityAt: "2026-12-12T10:00:00.000Z", reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: true, mergeable: true, mergeableState: "blocked", ...overrides };
}

function harness(rollup: RollupCheckEntry[] | undefined, required: readonly string[] = REQUIRED) {
  const ledger: Array<Record<string, unknown>> = [];
  const updates: ArmedStalledPr[] = [];
  const deps = {
    ledgerPath: "/dev/null/ledger.ndjson", runId: "run-test", readLedger: () => ledger,
    appendLine: (_p: string, row: Record<string, unknown>) => { ledger.push(row); },
    updateBranch: (t: ArmedStalledPr) => { updates.push(t); return "updated" as const; },
    readCiGateRollup: async () => rollup, readCiGateRequired: () => required, now: () => Date.parse("2026-12-12T11:00:00.000Z"),
  };
  return { ledger, updates, deps };
}

test("W1-T14053 superseded failed run: the sweep requests exactly one update-branch per head, labelled superseded-red", async () => {
  const h = harness(SUPERSEDED);
  assert.deepEqual(await runSupersededRedRefresh([view()], h.deps), [22200]);
  assert.deepEqual(h.updates.map((u) => [u.prNumber, u.headSha, u.updateReason]), [[22200, "head-a", "superseded-red"]]);
  const rows = h.ledger.filter((r) => r.step === SUPERSEDED_RED_REFRESH_STEP);
  assert.deepEqual(rows.map((r) => [r.head_sha, r.superseded_checks]), [["head-a", ["unit"]]]);
  assert.ok(h.ledger.some((r) => r.step === "sweep.update_branch.updated" && r.update_reason === "superseded-red"));

  assert.deepEqual(await runSupersededRedRefresh([view()], h.deps), [], "the same head is never refreshed twice");
  assert.equal(h.updates.length, 1);

  assert.deepEqual(await runSupersededRedRefresh([view({ headSha: "head-b" })], h.deps), [22200], "a new head is judged on its own runs");
});

test("W1-T14053 superseded failed run: a PR the sweep does not read as green and reviewed, or GitHub does not block, is left alone", async () => {
  for (const [label, pr] of [
    ["not blocked", view({ mergeableState: "clean" })],
    ["draft", view({ isDraft: true })],
    ["checks pending", view({ checksState: "pending" })],
    ["review not posted", view({ reviewState: "pending" })],
  ] as const) {
    const h = harness(SUPERSEDED);
    assert.deepEqual(await runSupersededRedRefresh([pr], h.deps), [], label);
    assert.deepEqual(h.updates, [], label);
  }
  const red = harness([run("build", "SUCCESS", 1), run("unit", "SUCCESS", 1), run("unit", "FAILURE", 5), run(CI_GATE_CHECK_NAME, "SUCCESS", 6)]);
  assert.deepEqual(await runSupersededRedRefresh([view()], red.deps), [], "the newest run is red");
  const unreadable = harness(SUPERSEDED);
  assert.deepEqual(await runSupersededRedRefresh([view()], { ...unreadable.deps, readCiGateRollup: async () => { throw new Error("rest down"); } }), []);
  const dry = harness(SUPERSEDED);
  assert.deepEqual(await runSupersededRedRefresh([view()], { ...dry.deps, dryRun: true }), [], "a dry run writes nothing");
  assert.deepEqual(dry.updates, []);
});

test("W1-T14053 superseded failed run: a live fix round holding the branch defers the refresh and spends nothing", async () => {
  const h = harness(SUPERSEDED);
  assert.deepEqual(await runSupersededRedRefresh([view()], { ...h.deps, fixRoundHoldsBranch: () => true }), []);
  assert.deepEqual(h.updates, []);
  assert.equal(h.ledger.some((r) => r.step === "sweep.update_branch.attempted"), false);
});
