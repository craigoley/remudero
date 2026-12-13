/**
 * W1-T14053 — A PR HELD ONLY BY A SUPERSEDED FAILED RUN GETS A BRANCH REFRESH.
 *
 * GitHub's `blocked` verdict still counts a failed run of a required check on the same sha after a later run of it
 * passed (#10010), while the sweep judges the newest run and reads the head as all-green. The decision and the sweep
 * path below answer that head with ONE update-branch; any other blocked head gets none from this path.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { checkRunsRestArgs, rollupForAsync } from "#src/lib/open-prs-rest.js";
import type { Plan } from "#src/lib/plan.js";
import {
  buildSweepEffects,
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

// ── The production reader: GitHub's check-runs endpoint returns only the newest run per check unless asked for all ──

const OWNER = "craigoley";
const REPO = "remudero";
const HEAD_19730 = "272aed01c6b94e7d1f30a5c28e4d9b7a06f1c3e5";
const CI_WORKFLOW_ID = 312964904;
/** ci.yml's jobs on the #19730 head, plus the check whose failed attempt GitHub kept counting. */
const CI_JOBS = ["squash-trailer-gate", "ci", "flake-retry-aggregate", "ci-required", "test-slow-plan", "test-slow-shard",
  "test-slow", "commitlint", "leak-grep", "coverage-ledger", "workflow-guard-mutation", "flake-screen", "coverage-ratchet",
  "coverage-ratchet-required", "mutation-ratchet", "mutation-ratchet-shard", "learnings-budget-ratchet", "jscpd-gate", "claims",
  "assertion-discrimination", "lint-plan", "depcruise", "containment-probe", "api-client-drift", "no-hand-rolled-fetch",
  "prompt-surface-gate", "task-id-existence", "source-size", "comment-load-ratchet", "baseline-monotonic", "bash32-cache-seed",
  "proof-discrimination", CI_GATE_CHECK_NAME];
/** ci-gate's required list as readCiGateRequired returns it (ci-gate itself is added by the sweep). */
const REQUIRED_19730 = ["ci-required", "commitlint", "coverage-ratchet-required", "lint-plan", "claims", "proof-discrimination"];
/** #19730: proof-discrimination failed on both attempts of one run, then three later runs passed on the same head. */
const ATTEMPTS_19730 = [
  { runId: 44708786743, at: "2026-11-20T12:05:00Z", proof: "failure" },
  { runId: 44708786743, at: "2026-11-20T12:29:00Z", proof: "failure" },
  { runId: 44731057534, at: "2026-11-20T13:10:00Z", proof: "success" },
  { runId: 44734481145, at: "2026-11-20T13:41:00Z", proof: "success" },
  { runId: 44743656252, at: "2026-11-20T14:22:00Z", proof: "success" },
] as const;

interface RestCheckRunJson {
  id: number; name: string; head_sha: string; status: string; conclusion: string | null; started_at: string;
  completed_at: string | null; details_url: string; external_id: string; check_suite: { id: number };
  app: { id: number; slug: string }; output: { title: string | null };
}

function checkRunsFor(attempts: readonly (typeof ATTEMPTS_19730)[number][]): RestCheckRunJson[] {
  return attempts.flatMap((attempt, a) => CI_JOBS.map((name, j) => {
    const id = 130_700_000_000 + a * 1000 + j;
    const started = Date.parse(attempt.at) + j * 1000;
    return { id, name, head_sha: HEAD_19730, status: "completed", conclusion: name === "proof-discrimination" ? attempt.proof : "success",
      started_at: new Date(started).toISOString().replace(".000Z", "Z"), completed_at: new Date(started + 40_000).toISOString().replace(".000Z", "Z"),
      details_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${attempt.runId}/job/${id}`, external_id: `e7c1${a}${j}-ci`,
      check_suite: { id: 41_500_000_000 + a }, app: { id: 15368, slug: "github-actions" }, output: { title: null } };
  }));
}

const CHECK_RUNS_PATH = `repos/${OWNER}/${REPO}/commits/${HEAD_19730}/check-runs?per_page=100`;
const pr19730 = () => view({ prNumber: 19730, prUrl: `https://github.com/${OWNER}/${REPO}/pull/19730`, taskId: "W1-T10067", headSha: HEAD_19730 });

/**
 * The sweep's production effects over a fixture `gh api` read: only the transport is a fake. The transport pages at
 * `per_page`, newest first, and lists every attempt only for `filter=all`, as GitHub's check-runs endpoint does;
 * `pageTwo` replaces the second page's answer. Returns the check-runs paths it was asked for.
 */
async function withProductionReader(runs: readonly RestCheckRunJson[],
  body: (effects: ReturnType<typeof buildSweepEffects>) => Promise<void>, pageTwo?: unknown): Promise<string[]> {
  const checkRunReads: string[] = [];
  const readJsonImpl = async (args: string[]): Promise<unknown> => {
    const path = args[1];
    const url = new URL(path, "https://api.github.com/");
    if (url.pathname === `/repos/${OWNER}/${REPO}/commits/${HEAD_19730}/check-runs`) {
      checkRunReads.push(path);
      const page = Number(url.searchParams.get("page") ?? 1);
      if (page === 2 && pageTwo !== undefined) return pageTwo;
      const newestFirst = [...runs].sort((a, b) => b.id - a.id);
      const listed = url.searchParams.get("filter") === "all" ? newestFirst
        : newestFirst.filter((run, i) => newestFirst.findIndex((other) => other.name === run.name) === i);
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      return { total_count: listed.length, check_runs: listed.slice((page - 1) * perPage, page * perPage) };
    }
    if (path === `repos/${OWNER}/${REPO}/commits/${HEAD_19730}/status`) {
      return { state: "success", sha: HEAD_19730, total_count: 1, statuses: [{ context: "remudero-review", state: "success",
        description: "PASS", created_at: "2026-11-20T14:40:00Z", updated_at: "2026-11-20T14:40:00Z" }] };
    }
    if (path === `repos/${OWNER}/${REPO}/actions/runs?head_sha=${HEAD_19730}&per_page=100`) {
      const ids = [...new Set(ATTEMPTS_19730.map((a) => a.runId))];
      return { total_count: ids.length, workflow_runs: ids.map((id) => ({ id, workflow_id: CI_WORKFLOW_ID, head_sha: HEAD_19730 })) };
    }
    throw new Error(`unexpected fixture read: ${path}`);
  };
  const root = mkdtempSync(join(tmpdir(), "rmd-t14053-"));
  try {
    await body(buildSweepEffects({ owner: OWNER, repo: REPO, config: { root } as Config, ledgerPath: join(root, "ledger.ndjson"),
      runId: "W1-T14053-test", plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {},
      restRollupForImpl: rollupForAsync, readJsonImpl, ciGateRequired: [...REQUIRED_19730] }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return checkRunReads;
}

test("W1-T14053 superseded failed run: through the production reader, the #19730 head asks for every attempt and gets one refresh", async () => {
  const reads = await withProductionReader(checkRunsFor(ATTEMPTS_19730), async (effects) => {
    const h = harness(undefined);
    const refreshed = await runSupersededRedRefresh([pr19730()],
      { ...h.deps, readCiGateRollup: effects.readCiGateRollup, readCiGateRequired: effects.readCiGateRequired });
    assert.deepEqual(refreshed, [19730]);
    assert.deepEqual(h.updates.map((u) => [u.prNumber, u.headSha, u.updateReason]), [[19730, HEAD_19730, "superseded-red"]]);
    assert.deepEqual(h.ledger.filter((r) => r.step === SUPERSEDED_RED_REFRESH_STEP).map((r) => r.superseded_checks), [["proof-discrimination"]]);
  });
  assert.deepEqual(reads, [`${CHECK_RUNS_PATH}&filter=all`, `${CHECK_RUNS_PATH}&filter=all&page=2`],
    "the decision reads every attempt, past the first page");
});

test("W1-T14053 superseded failed run: through the production reader, a head with no older failed attempt gets none", async () => {
  const reads = await withProductionReader(checkRunsFor(ATTEMPTS_19730.slice(-1)), async (effects) => {
    const h = harness(undefined);
    assert.deepEqual(await runSupersededRedRefresh([pr19730()],
      { ...h.deps, readCiGateRollup: effects.readCiGateRollup, readCiGateRequired: effects.readCiGateRequired }), []);
    assert.deepEqual(h.updates, []);
  });
  assert.deepEqual(reads, [`${CHECK_RUNS_PATH}&filter=all`]);
});

test("W1-T14053 superseded failed run: a short page of attempts reads as unreadable, never as a partial rollup", async () => {
  const reads = await withProductionReader(checkRunsFor(ATTEMPTS_19730), async (effects) => {
    const readRollup = effects.readCiGateRollup;
    assert.ok(readRollup);
    assert.equal(await readRollup(pr19730(), { allAttempts: true }), undefined);
    const h = harness(undefined);
    assert.deepEqual(await runSupersededRedRefresh([pr19730()],
      { ...h.deps, readCiGateRollup: effects.readCiGateRollup, readCiGateRequired: effects.readCiGateRequired }), []);
  }, { total_count: 165, check_runs: [] });
  assert.equal(reads.filter((p) => p === `${CHECK_RUNS_PATH}&filter=all&page=2`).length, 2, "the empty second page was read");
});

test("W1-T14053 superseded failed run: every other consumer of the shared reader keeps GitHub's latest-only read", async () => {
  assert.deepEqual(checkRunsRestArgs(OWNER, REPO, HEAD_19730), ["api", CHECK_RUNS_PATH]);
  const reads = await withProductionReader(checkRunsFor(ATTEMPTS_19730), async (effects) => {
    const readRollup = effects.readCiGateRollup;
    assert.ok(readRollup);
    const rollup = await readRollup(pr19730());
    assert.deepEqual(rollup?.filter((e) => e.name === "proof-discrimination").map((e) => e.conclusion), ["SUCCESS"]);
  });
  assert.deepEqual(reads, [CHECK_RUNS_PATH], "no filter: GitHub's default newest-run read");
});

test("W1-T14053 superseded failed run: a refused update-branch is recorded and still spends the head's one refresh", async () => {
  const h = harness(SUPERSEDED);
  const refused = { ...h.deps, updateBranch: () => { throw new Error("HTTP 422: merge conflict between base and head"); } };
  assert.deepEqual(await runSupersededRedRefresh([view()], refused), [22200]);
  const error = h.ledger.find((r) => r.step === "sweep.update_branch.error");
  assert.equal(error?.update_reason, "superseded-red");
  assert.match(String(error?.error), /HTTP 422/);
  assert.deepEqual(await runSupersededRedRefresh([view()], refused), [], "the attempted row spends the head");
});
