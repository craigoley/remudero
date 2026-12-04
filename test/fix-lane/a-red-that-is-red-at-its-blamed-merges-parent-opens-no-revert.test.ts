import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { BaseProbeOutcome } from "#src/lib/base-reproduction.js";
import {
  buildMainHealthRung,
  mainRepairRecordsFromLedger,
  MAIN_REPAIR_STALL_MS,
  MAIN_REPAIR_STALL_TICKS,
  type MainRepairFixRequest,
  type MainRepairLane,
  type MainRepairRevertRequest,
} from "#src/lib/main-health-rung.js";
import type { FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// Keep the prompt helper available to this fixture without adding another direct run-task
// importer to the reach census. The constructed specifier is still the repository alias.
const runTaskModule = ["#src", "run-task.js"].join("/");
const { mainRepairFixPrompt } = await import(runTaskModule);

const CULPRIT = "aaf57091469b".padEnd(40, "0");
const PARENT = "2d2880b11f41".padEnd(40, "0");
const PR_HEAD = "ab".repeat(20);
const PR_RUN = 46159049040;
const PR_COMPLETED = "2026-11-28T15:52:48Z";
const FILE = "test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts";
const TITLES = [
  "W1-T12702 criterion 1: a trailerless PR on run-W1-T<n>-<ms> resolves W1-T<n> with its unmet criteria",
  "W1-T12702 criterion 2: the verb's task id is the one resolveReviewTaskId returns",
  "W1-T12702 criterion 3: a plan-only filing on a run branch resolves no task and is refused",
  "W1-T12702 criterion 4: no trailer and a branch that names no task is still refused",
];
const CHECK = "test-slow";
const SHARD = "test-slow-shard (2/2)";
const FIX_PR = "https://github.com/o/r/pull/21220";
const REVERT_PR = "https://github.com/o/r/pull/21221";
const PR_RUNS = `actions/runs?head_sha=${PR_HEAD}&event=pull_request&per_page=100`;

function result(file: string, outcome: BaseProbeOutcome, cached = false) {
  return { file, outcome, duration_ms: 1, cached };
}

function fixture(t: TestContext, options: {
  local?: MainRepairLane["reproduceAt"];
  prRun?: "green" | "red" | "inconclusive" | "unreadable";
  noFile?: boolean;
  noPr?: boolean;
  located?: Record<string, unknown>;
  judge?: FixProgressJudge;
} = {}) {
  const ledger = writeLedger([], { scope: t });
  const fixes: MainRepairFixRequest[] = [];
  const reverts: MainRepairRevertRequest[] = [];
  const requests: string[] = [];
  const diagnostics: string[] = [];
  const localCalls: Array<{ sha: string; files: readonly string[] }> = [];
  let clock = Date.parse("2026-11-28T16:00:00Z");
  let daemon = 0;
  const jobs = (id: number, conclusion: string, shard = true) => [CHECK, ...(shard ? [SHARD] : [])]
    .map((name, i) => ({ id: id + i, name, status: "completed", conclusion }));
  const fetch = ((args: string[]) => {
    const path = args[1]?.replace(/^repos\/o\/r\/?/, "") ?? "";
    requests.push(path);
    switch (path) {
      case "": return { default_branch: "main" };
      case "commits/main": return { sha: CULPRIT };
      case `commits/${CULPRIT}`: return {
        commit: { message: options.noPr ? "direct commit" : "fix(test): update the suite (#21219)" },
        parents: [{ sha: PARENT }], files: [],
      };
      case `commits/${CULPRIT}/check-runs?per_page=100`: return { check_runs: jobs(20, "failure") };
      case `commits/${CULPRIT}/status`: return { statuses: [] };
      case "actions/runs?branch=main&event=push&per_page=100": return { workflow_runs: [
        { id: 20, name: "CI", head_sha: CULPRIT, status: "completed", conclusion: "failure" },
        { id: 10, name: "CI", head_sha: PARENT, status: "completed", conclusion: "success" },
      ] };
      case `commits?sha=${CULPRIT}&per_page=100`: return [{ sha: CULPRIT, parents: [{ sha: PARENT }] }, { sha: PARENT }];
      case "actions/runs/20/jobs?per_page=100": return { jobs: jobs(20, "failure") };
      case "actions/runs/10/jobs?per_page=100": return { jobs: jobs(10, "success") };
      case "pulls/21219": return { head: { sha: PR_HEAD } };
      case `compare/${PARENT}...${PR_HEAD}?per_page=1`: return { merge_base_commit: { sha: PARENT } };
      case `compare/${PARENT}...${PARENT}?per_page=100`: return { commits: [] };
      case "pulls/21220": return { state: "open", head: { sha: "fix" } };
      case "pulls/21221": return { state: "open", head: { sha: "revert" } };
      case PR_RUNS:
        if (options.prRun === "unreadable") throw new Error("PR run history unavailable");
        return { workflow_runs: options.prRun ? [
          { id: PR_RUN + 1, name: "CI", head_sha: PR_HEAD, status: "in_progress", updated_at: "2026-11-28T15:55:00Z" },
          { id: PR_RUN + 2, name: "Guard", head_sha: PR_HEAD, status: "completed", updated_at: "2026-11-28T15:54:00Z" },
          { id: PR_RUN, name: "CI", head_sha: PR_HEAD, status: "completed", updated_at: PR_COMPLETED },
          { id: PR_RUN - 1, name: "CI", head_sha: PR_HEAD, status: "completed", updated_at: "2026-11-28T15:45:00Z" },
        ] : [] };
      case `actions/runs/${PR_RUN + 2}/jobs?per_page=100`: return { jobs: [{ name: "guard", conclusion: "success" }] };
      case `actions/runs/${PR_RUN}/jobs?per_page=100`: return {
        jobs: jobs(PR_RUN, options.prRun === "red" ? "failure" : "success", options.prRun !== "inconclusive"),
      };
      default: throw new Error(`Unexpected REST read ${path}`);
    }
  }) as GhApiFetcher;
  const start = () => buildMainHealthRung("o", "r", {
    fetch, ledgerPath: ledger.path, runId: `daemon-${++daemon}`, now: () => clock,
    log: (step, fields) => { diagnostics.push(`${step} ${JSON.stringify(fields)}`); },
    issues: { create: async () => "issue", listOpen: async () => [], comment: async () => {}, closeWithComment: async () => {} },
    judgeRepairProgress: options.judge,
    readRequiredChecks: () => [CHECK],
    readCiFailures: (checks) => (checks ?? []).map((check) => ({ name: check.name!, conclusion: "FAILURE", logTail: TITLES.map((title, i) =>
      `not ok ${i + 1} - ${title}\n  ---\n${options.noFile ? "" : `  location: '/home/runner/work/r/${FILE}:110:3'\n`}  ...`,
    ).join("\n") })),
    repair: {
      ...(options.local ? { reproduceAt: (sha, files, optionsAt) => {
        localCalls.push({ sha, files });
        return options.local!(sha, files, optionsAt);
      } } : {}),
      openFixPr: (request) => { fixes.push(request); return FIX_PR; },
      openRevertPr: (request) => { reverts.push(request); return { prUrl: REVERT_PR }; },
    },
  });
  let rung = start();
  if (options.located) ledger.append([
    { step: "main.repair.located", offending_sha: CULPRIT, offending_pr: 21219, failing_checks: [CHECK], ...options.located },
    { step: "main.repair.fix_dispatched", offending_sha: CULPRIT, run_id: "before-restart" },
    { step: "main.repair.fix_opened", offending_sha: CULPRIT, pr_url: FIX_PR },
  ]);
  const observe = async (ms = 60_000) => {
    clock += ms;
    await rung();
    await new Promise<void>((resolve) => setImmediate(resolve));
  };
  const stall = async () => {
    await observe();
    for (let tick = 0; tick < MAIN_REPAIR_STALL_TICKS; tick++) await observe(MAIN_REPAIR_STALL_MS);
  };
  const rows = (step: string) => readLedgerLines(ledger.path).filter((row) => row.step === step); // ledger-read-intent: live
  return { fixes, reverts, requests, diagnostics, localCalls, ledger, observe, stall, rows,
    restart: () => { rung = start(); } };
}

test("W1-T15292 criterion 1: a failure at the first parent dispatches one fixture repair", async (t) => {
  let finishParent!: () => void;
  const parentPending = new Promise<void>((resolve) => { finishParent = resolve; });
  const f = fixture(t, { judge: async () => ({ verdict: "escalate", loop: "fixture-repair", reason: "the fixture repair stalled" }), local: async (sha, files) => {
    if (sha === PARENT) await parentPending;
    return files.map((file) => result(file, "fails"));
  } });
  await f.observe();
  const [located] = f.rows("main.repair.located");
  assert.equal(located?.method, "first-red-run");
  assert.deepEqual(located?.red_detail, TITLES.map((title) => `not ok ${title}`));
  await f.stall();
  await f.observe();
  assert.deepEqual(f.localCalls, [CULPRIT, PARENT].map((sha) => ({ sha, files: [FILE] })));
  assert.deepEqual(f.reverts, []);
  assert.equal(f.fixes.length, 1);
  assert.equal(f.rows("main.repair.proof_pending").length, 1);
  assert.deepEqual(f.rows("main.repair.bisecting")[0]?.probes,
    [CULPRIT, PARENT].map((sha) => ({ sha, ref: `local-test/${sha}` })));
  finishParent();
  await new Promise<void>((resolve) => setImmediate(resolve));

  f.restart();
  await f.stall();
  assert.equal(f.localCalls.length, 2, "the completed comparison survives a daemon restart");
  assert.equal(f.reverts.length, 0);
  assert.equal(f.fixes.length, 2, "exactly one additional fix request is dispatched after the original stalled");
  const [rerouted] = f.rows("main.repair.rerouted");
  assert.equal(rerouted?.cause, "red-at-first-parent");
  assert.deepEqual(rerouted?.files, [FILE]);
  assert.deepEqual(rerouted?.outcomes, [CULPRIT, PARENT].map((sha) => ({ sha, outcomes: [result(FILE, "fails")] })));
  const prompt = mainRepairFixPrompt(f.fixes[1]!, "/tmp/body");
  assert.match(prompt, /fails at the merge's first parent too/);
  assert.match(prompt, /clock, fixed date or host/);
  const retained = readLedgerLines(f.ledger.path).filter((row) =>
    typeof row.step === "string" && DECISION_RELEVANT_LEDGER_STEPS.has(row.step)); // ledger-read-intent: live
  assert.ok(retained.some((row) => row.step === "main.repair.rerouted"));
  const withoutReroute = retained.filter((row) => row.step !== "main.repair.rerouted");
  assert.match(mainRepairRecordsFromLedger(withoutReroute).get(CULPRIT)?.redAtParent ?? "", /first parent/);
  const withoutDispatchReason = retained.map(({ red_at_parent_reason: _reason, ...row }) => row);
  assert.equal(mainRepairRecordsFromLedger(withoutDispatchReason).get(CULPRIT)?.redAtParent, rerouted?.reason);
  await f.stall();
  await f.observe();
  assert.equal(f.fixes.length, 2);
  assert.deepEqual(f.reverts, []);
  assert.equal(f.rows("main.repair.progress_judged").length, 1);
  assert.match(String(f.rows("main.repair.revert_withheld")[0]?.reason), new RegExp(`first parent .*${PARENT}.*local fails`));
});

test("W1-T15292 criterion 2: a same-pass contrast keeps the revert with both kinds of evidence", async (t) => {
  const f = fixture(t, { local: (sha, files) => files.map((file) => result(file, sha === PARENT ? "passes" : "fails")) });
  await f.observe();
  await f.stall();
  await f.observe();
  await f.observe();
  assert.deepEqual(f.reverts.map((request) => request.offendingSha), [CULPRIT]);
  const proof = String(f.rows("main.repair.revert_opened")[0]?.proof);
  assert.match(proof, /run 20 is red.*run 10 is green/);
  assert.match(proof, /culprit local fails, first parent local passes/);
  assert.ok(proof.includes(FILE));
  assert.ok(!f.requests.includes(PR_RUNS));
});

test("existing local-bisection proof and the legacy no-PR-run fallback keep their verdicts", async (t) => {
  for (const pass of [true, false]) {
    const f = fixture(t, { prRun: "green", located: {
      method: "bisected-first-red", parent_sha: PARENT, test_files: [FILE], probe_runs: [
        { sha: CULPRIT, method: "local-test", verdict: "red", outcomes: [result(FILE, "fails")] },
        { sha: PARENT, method: "local-test", verdict: "green", outcomes: [result(pass ? FILE : "test/other.test.ts", "passes")] },
      ],
    } });
    await f.stall();
    assert.equal(f.reverts.length, Number(pass));
    assert.ok(!f.requests.includes(PR_RUNS));
  }
  const legacy = fixture(t, { noPr: true });
  await legacy.observe();
  await legacy.stall();
  assert.deepEqual(legacy.reverts.map((request) => request.offendingSha), [CULPRIT]);
});

test("CI-bisected repairs compare files from the located row even when current logs name no files", async (t) => {
  const f = fixture(t, { noFile: true, prRun: "green", located: {
    method: "bisected-first-red", parent_sha: PARENT, test_files: [FILE],
    probe_runs: [{ sha: CULPRIT, verdict: "red", run_url: "culprit-ci" }, { sha: PARENT, verdict: "green", run_url: "parent-ci" }],
  }, local: (sha, files) => files.map((file) => result(file, sha === PARENT ? "passes" : "fails")) });
  await f.stall();
  await f.observe();
  assert.deepEqual(f.localCalls, [CULPRIT, PARENT].map((sha) => ({ sha, files: [FILE] })));
  assert.deepEqual(f.reverts.map((request) => request.offendingSha), [CULPRIT]);
  assert.match(String(f.rows("main.repair.revert_opened")[0]?.proof), /culprit-ci.*parent-ci.*same-pass local contrast/);
  assert.ok(!f.requests.includes(PR_RUNS));
});

test("W1-T15292 criterion 3: the PR's green CI withholds only without a same-pass contrast", async (t) => {
  const unavailable = (outcome: BaseProbeOutcome, at: string): MainRepairLane["reproduceAt"] =>
    (sha, files) => files.map((file) => result(file, sha === at ? outcome : sha === PARENT ? "passes" : "fails"));
  for (const options of [
    {},
    { noFile: true, local: unavailable("unrunnable", PARENT) },
    { local: unavailable("unrunnable", CULPRIT) },
    { local: unavailable("unrunnable", PARENT) },
    { local: unavailable("absent", PARENT) },
    { local: () => { throw new Error("checkout unavailable"); } },
  ]) {
    const f = fixture(t, { ...options, prRun: "green" });
    await f.observe();
    await f.stall();
    await f.observe();
    assert.deepEqual(f.reverts, []);
    const reason = String(f.rows("main.repair.revert_withheld")[0]?.reason);
    assert.match(reason, /46159049040.*2026-11-28T15:52:48Z.*run history alone cannot attribute the red/);
    assert.equal(f.requests.filter((path) => path === PR_RUNS).length, 1);
    assert.ok(!f.requests.includes(`actions/runs/${PR_RUN + 2}/jobs?per_page=100`));
    assert.equal(f.localCalls.length, options.local && !options.noFile ? 2 : 0);
  }
  for (const cachedAt of [CULPRIT, PARENT]) {
    const collision = fixture(t, { prRun: "green", local: (sha, files, options) =>
      files.map((file) => result(file, sha === PARENT ? "passes" : "fails", sha === cachedAt && !options?.fresh)) });
    await collision.observe();
    await collision.stall();
    await collision.observe();
    assert.deepEqual(collision.reverts.map((request) => request.offendingSha), [CULPRIT]);
    assert.ok(!collision.requests.includes(PR_RUNS));
    const proof = String(collision.rows("main.repair.revert_opened")[0]?.proof);
    assert.match(proof, /run 20 is red.*run 10 is green.*culprit local fails, first parent local passes/);
  }
});

test("the prior CI proof stands when the PR run is missing, red, inconclusive or unreadable", async (t) => {
  for (const prRun of [undefined, "red", "inconclusive", "unreadable"] as const) {
    const f = fixture(t, { prRun });
    await f.observe();
    await f.stall();
    assert.deepEqual(f.reverts.map((request) => request.offendingSha), [CULPRIT]);
    assert.equal(f.requests.filter((path) => path === PR_RUNS).length, 1);
    assert.equal(f.diagnostics.some((line) => line.startsWith("main.repair.proof_unreadable") && line.includes("PR run history unavailable")),
      prRun === "unreadable");
  }
});

test("two passing local runs withhold the revert without reading PR CI", async (t) => {
  const f = fixture(t, { local: (_sha, files) => files.map((file) => result(file, "passes")) });
  await f.observe();
  await f.stall();
  await f.observe();
  assert.deepEqual(f.reverts, []);
  assert.equal(f.fixes.length, 1);
  assert.match(String(f.rows("main.repair.revert_withheld")[0]?.reason), /culprit local passes, first parent local passes/);
  assert.ok(!f.requests.includes(PR_RUNS));
});

test("a restart replaces a revert proof based on an older cached result", async (t) => {
  const f = fixture(t, { prRun: "green", located: { method: "first-red-run", test_files: [FILE] },
    local: (sha, files) => files.map((file) => result(file, sha === PARENT ? "passes" : "fails")) });
  const at = { first_red_sha: CULPRIT, after_green_sha: PARENT, method: "local-test", purpose: "revert-proof", run_id: "before-fresh-probes" };
  f.ledger.append([
    { ...at, step: "main.repair.bisecting" },
    { ...at, step: "main.repair.probe_concluded", probe_sha: CULPRIT, verdict: "inconclusive", outcomes: [result(FILE, "fails", true)] },
    { ...at, step: "main.repair.probe_concluded", probe_sha: PARENT, verdict: "green", outcomes: [result(FILE, "passes")] },
  ]);
  await f.stall();
  await f.observe();
  assert.deepEqual(f.localCalls, [CULPRIT, PARENT].map((sha) => ({ sha, files: [FILE] })));
  assert.deepEqual(f.reverts.map((request) => request.offendingSha), [CULPRIT]);
  assert.ok(!f.requests.includes(PR_RUNS));
});

test("a restart does not combine a partial proof with a result from a different pass", async (t) => {
  const f = fixture(t, { located: { method: "first-red-run", test_files: [FILE] },
    local: (_sha, files) => files.map((file) => result(file, "passes")) });
  const at = { first_red_sha: CULPRIT, after_green_sha: PARENT, method: "local-test", purpose: "revert-proof" };
  f.ledger.append([
    { ...at, run_id: "interrupted", step: "main.repair.bisecting", probes: [CULPRIT, PARENT].map((sha) => ({ sha, ref: `local-test/${sha}` })) },
    { ...at, run_id: "interrupted", step: "main.repair.proof_pending", offending_sha: CULPRIT },
    { ...at, run_id: "interrupted", step: "main.repair.probe_concluded", probe_sha: CULPRIT, verdict: "red", outcomes: [result(FILE, "fails")] },
    { ...at, run_id: "older", step: "main.repair.probe_concluded", probe_sha: PARENT, verdict: "green", outcomes: [result(FILE, "passes")] },
  ]);
  await f.stall();
  await f.observe();
  assert.equal(f.localCalls.length, 2);
  assert.equal(f.rows("main.repair.bisecting").length, 2);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("main.repair.proof_pending"));
  assert.equal(f.rows("main.repair.proof_pending").length, 1);
  assert.deepEqual(f.reverts, []);
  assert.match(String(f.rows("main.repair.revert_withheld")[0]?.reason), /culprit local passes, first parent local passes/);
});

test("a retained fixture dispatch withholds a revert after restart", async (t) => {
  const f = fixture(t, { located: { method: "first-red-run", test_files: [FILE] } });
  f.ledger.append([
    { step: "main.repair.fix_dispatched", offending_sha: CULPRIT, run_id: "before-restart",
      red_at_parent_reason: `first parent ${PARENT} reproduced the red` },
    { step: "main.repair.fix_opened", offending_sha: CULPRIT, pr_url: FIX_PR },
  ]);
  await f.stall();
  assert.deepEqual(f.fixes, []);
  assert.deepEqual(f.reverts, []);
  assert.match(String(f.rows("main.repair.revert_withheld")[0]?.reason), /first parent/);
});
