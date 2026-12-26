import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { decideBaseReproduction, type BaseProbeOutcome, type BaseProbeResult } from "#src/lib/base-reproduction.js";
import { appendLedger } from "#src/lib/ledger.js";
import { buildMainHealthRung, type MainRepairFixRequest } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { MAIN_INHERITED_RED_STEP, restMainInheritanceReads, type OpenPrView } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runSweep } from "#test/helpers/sweep-test.js";

const BEFORE = "a".repeat(40);
const RED = "b".repeat(40);
const FIXED = "c".repeat(40);
const HEAD = "d".repeat(40);
const chain = [HEAD, FIXED, RED, BEFORE];
const FILE = "test/example.test.ts";
const OTHER_FILE = "test/another.test.ts";
const LOG = [FILE, OTHER_FILE].map((file, i) => `not ok ${i + 1} - ${file}`).join("\n");
const FIX_PR = "https://github.com/o/r/pull/30";
const REVERT_PR = "https://github.com/o/r/pull/31";
const NOW = Date.parse("2026-12-19T12:00:00Z");

function pulled(prNumber: number, base: string, checksState: "red" | "green"): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: String(prNumber).padStart(40, "0"), headRefName: `run-W1-T${prNumber}-1`,
    currentMergeBaseSha: base, changedFiles: [`src/file-${prNumber}.ts`],
    checksState, reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    lastActivityAt: new Date(NOW).toISOString(),
    ciFailures: checksState === "red" ? [{ name: "ci-shard (2/4)", conclusion: "FAILURE", logTail: LOG }] : [],
  };
}

function fixture(t: TestContext, local?: Readonly<Record<string, BaseProbeOutcome>>) {
  const { dir } = ownedFixtureDir(t, "later-green");
  const ledgerPath = join(dir, "ledger.ndjson");
  const log = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: "test", task_id: "MAIN-HEALTH", step, ...fields });
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
  const fixes: MainRepairFixRequest[] = [];
  const prFixes: number[] = [];
  const errors: unknown[] = [];
  const closes: Array<{ url: string; comment: string }> = [];
  const probes: Array<{ sha: string; files: readonly string[] }> = [];
  const state: {
    tip: string; green?: string; red?: string; omitShard?: boolean; waitForPrRead?: boolean; currentLog?: string; logsUnread?: boolean;
  } = { tip: HEAD };
  const check = (id: number, name: string, green: boolean) =>
    ({ id, name, status: green ? "completed" : "in_progress", conclusion: green ? "success" : null });
  const fetch = async (args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/o/r")) ?? "";
    if (path === "repos/o/r") return { default_branch: "main" };
    if (path === "repos/o/r/commits/main") return { sha: state.tip };
    if (path.endsWith("/check-runs?per_page=100")) {
      const green = state.green === state.tip;
      const red = state.red === state.tip;
      const jobs = [check(1, "ci", green || red), ...(state.omitShard ? [] : [check(2, "ci-shard (1/4)", green || red)])];
      return { check_runs: red ? jobs.map((job) => ({ ...job, conclusion: "failure" })) : jobs };
    }
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.includes("/actions/runs?")) return {
      workflow_runs: [
        ...(state.red ? [{ id: 8, head_sha: state.red, name: "CI", status: "completed", conclusion: "failure" }] : []),
        ...(state.green ? [{ id: 7, head_sha: state.green, name: "CI", status: "completed", conclusion: "success" }] : []),
      ],
    };
    if (path.includes("/actions/runs/7/jobs?")) return {
      jobs: [check(11, "ci", true), ...(state.omitShard ? [] : [check(12, "ci-shard (1/4)", true)])],
    };
    if (path.includes("/actions/runs/8/jobs?")) return {
      jobs: [check(21, "ci", true), check(22, "ci-shard (2/4)", true)].map((job) => ({ ...job, conclusion: "failure" })),
    };
    if (path.startsWith("repos/o/r/commits?")) {
      return chain.slice(chain.indexOf(state.tip)).map((sha) => ({
        sha, parents: [{ sha: chain[chain.indexOf(sha) + 1] }], commit: { committer: { date: new Date(NOW).toISOString() } },
      }));
    }
    const pair = /\/compare\/([a-f0-9]+)\.\.\.([a-f0-9]+)/.exec(path);
    if (pair) {
      const from = chain.indexOf(pair[1]!);
      const to = chain.indexOf(pair[2]!);
      assert.ok(from >= 0 && to >= 0, path);
      return { status: from === to ? "identical" : from > to ? "ahead" : "behind",
        merge_base_commit: { sha: chain[Math.max(from, to)] } };
    }
    if (path === `repos/o/r/commits/${RED}`) return { parents: [{ sha: BEFORE }], files: [] };
    if (/\/issues\/3[01]\/comments$/.test(path)) {
      const pr = path.split("/").at(-2);
      closes.push({ url: `https://github.com/o/r/pull/${pr}`, comment: args.find((arg) => arg.startsWith("body=")) ?? "" });
      return {};
    }
    if (/\/pulls\/3[01]$/.test(path)) {
      if (state.waitForPrRead) throw new Error("PR read temporarily unavailable");
      return { state: args.includes("state=closed") ? "closed" : "open" };
    }
    throw new Error(`unrouted: ${path}`);
  };
  const rung = buildMainHealthRung("o", "r", {
    fetch, ledgerPath, runId: "DAEMON", now: () => NOW, readRequiredChecks: () => ["ci"],
    readCiFailures: (rollup) => state.logsUnread ? undefined
      : rollup?.map((check) => ({ name: check.name ?? "ci", conclusion: "FAILURE", logTail: state.currentLog ?? LOG })),
    issues: { create: () => "https://github.com/o/r/issues/1", listOpen: () => [], closeWithComment: () => {} },
    log: (step, fields) => {
      if (step === "main.health.error") errors.push(fields);
      log(step, fields ?? {});
    },
    repair: {
      openFixPr: (request) => { fixes.push(request); return FIX_PR; },
      openRevertPr: () => ({ refused: "unexpected revert" }),
      ...(local && { reproduceAt: (sha: string, files: readonly string[]): BaseProbeResult => {
        probes.push({ sha, files });
        const outcomes = files.map((file) => ({ file, outcome: local[file] ?? "unrunnable", cached: false, duration_ms: 1 }));
        // The daemon's mainRepairLaneFor writes these same per-file results for sweep to reuse.
        log("sweep.base_reproduction", { main_sha: sha, files: outcomes, verdict: decideBaseReproduction(files, outcomes) });
        return outcomes;
      } }),
    },
  });
  const observe = async () => {
    await rung();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(errors, []);
  };
  const sweep = async (base = RED) => {
    await runSweep([pulled(10, base, "red"), pulled(11, base, "red"), pulled(12, BEFORE, "green")], {
      ledgerPath, runId: "SWEEP", now: () => NOW,
      mainInheritance: restMainInheritanceReads("o", "r", fetch),
      readMainTip: async () => state.tip,
      arm: () => {}, close: () => {}, escalate: () => {},
      dispatchFix: (pr) => { prFixes.push(pr.prNumber); },
    });
  };
  return { closes, fixes, log, observe, prFixes, probes, rows, state, sweep };
}

test("W1-T14416 criterion 1: a later green CI run resolves the inherited red and closes its repair PRs", async (t) => {
  const f = fixture(t);
  await f.sweep();
  assert.equal(f.rows(MAIN_INHERITED_RED_STEP).length, 1);
  f.log("main.repair.fix_opened", { offending_sha: RED, pr_url: FIX_PR });
  f.log("main.repair.revert_opened", { offending_sha: RED, pr_url: REVERT_PR });
  f.state.green = FIXED;
  f.state.waitForPrRead = true;
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 0, "close-out can retry when PR state is unreadable");
  f.state.waitForPrRead = false;
  await f.observe();
  const resolved = f.rows("main.repair.resolved");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.offending_sha, RED);
  assert.equal(resolved[0]?.head_sha, HEAD);
  assert.equal(resolved[0]?.fixed_at_sha, FIXED);
  assert.equal(resolved[0]?.evidence, "ci");
  assert.deepEqual(resolved[0]?.closed_prs, [FIX_PR, REVERT_PR]);
  assert.deepEqual(f.closes.map(({ url }) => url), [FIX_PR, REVERT_PR]);
  for (const { comment } of f.closes) assert.ok(comment.includes(`Superseded by main commit \`${FIXED}\``));
  assert.deepEqual(f.fixes, []);

  // W1-T14416 review reproduction: a red shard can be unrelated to this inherited repair's files.
  const unrelated = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "passes" });
  await unrelated.sweep();
  unrelated.state.red = HEAD;
  unrelated.state.currentLog = "not ok 1 - test/unrelated.test.ts";
  await unrelated.observe();
  await unrelated.observe();
  const unrelatedResolved = unrelated.rows("main.repair.resolved");
  assert.equal(unrelatedResolved.length, 1);
  assert.equal(unrelatedResolved[0]?.offending_sha, RED);
  assert.equal(unrelatedResolved[0]?.evidence, "base-reproduction");
  assert.deepEqual(unrelated.fixes, [], "an unrelated current shard failure cannot dispatch this repair");

  // W1-T14416 round 2 review reproduction: the failing shard (`ci-shard (1/4)`, not the inherited `(2/4)`)
  // shares the normalized check name `ci-shard`, and main's CI log names no failing test file. The check
  // name alone must not veto: the inherited files pass a probe at the current main, so the red resolves.
  const unread = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "passes" });
  await unread.sweep();
  unread.state.red = HEAD;
  unread.state.logsUnread = true;
  await unread.observe();
  await unread.observe();
  await unread.observe();
  assert.deepEqual(unread.probes, [{ sha: HEAD, files: [OTHER_FILE, FILE].sort() }]);
  const unreadResolved = unread.rows("main.repair.resolved");
  assert.equal(unreadResolved.length, 1, "exactly one resolved row for the inherited red whose files pass");
  assert.equal(unreadResolved[0]?.offending_sha, RED);
  assert.equal(unreadResolved[0]?.fixed_at_sha, HEAD);
  assert.equal(unreadResolved[0]?.evidence, "base-reproduction");
  assert.equal(unread.rows("main.repair.fix_dispatched").length, 0, "no repair dispatch for the passing files");
  assert.deepEqual(unread.fixes, []);
});

test("passing base reproduction resolves an unstarted repair and a later sweep cannot reopen it from the same PR bases", async (t) => {
  const f = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "passes" });
  await f.sweep();
  await f.observe();
  assert.deepEqual(f.probes, [{ sha: HEAD, files: [OTHER_FILE, FILE].sort() }]);
  assert.deepEqual(f.fixes, [], "wait for the current main probe before dispatching");
  await f.observe();
  const resolved = f.rows("main.repair.resolved");
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0]?.fixed_at_sha, HEAD);
  assert.equal(resolved[0]?.evidence, "base-reproduction");

  await f.sweep();
  await f.observe();
  assert.equal(f.rows(MAIN_INHERITED_RED_STEP).length, 1);
  assert.equal(f.rows("main.repair.resolved").length, 1);
  assert.deepEqual(f.prFixes, []);
  assert.deepEqual(f.fixes, []);

  await f.sweep(HEAD);
  assert.equal(f.rows(MAIN_INHERITED_RED_STEP).length, 2, "new PR failures based on the fixed commit can hand over a new red");
});

test("W1-T14416 criterion 2: an older green or a partial passing probe cannot clear a red still failing on current main", async (t) => {
  const f = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "fails" });
  await f.sweep();
  await f.sweep(FIXED);
  f.state.green = FIXED;
  await f.observe();
  await f.observe();
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 0);
  assert.equal(f.rows("main.repair.fix_dispatched").length, 1);
  assert.deepEqual(f.fixes.map(({ offendingSha, headSha, testFiles }) => ({ offendingSha, headSha, testFiles })), [
    { offendingSha: RED, headSha: HEAD, testFiles: [OTHER_FILE, FILE].sort() },
  ]);
});

test("an omitted CI check and a missing test file do not prove the inherited files passed", async (t) => {
  const f = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "absent" });
  await f.sweep();
  f.state.green = FIXED;
  f.state.omitShard = true;
  await f.observe();
  await f.observe();
  assert.equal(f.probes.length, 1);
  assert.equal(f.rows("main.repair.resolved").length, 0);
});

test("walking back to the old red after main advances does not mint another repair", async (t) => {
  const f = fixture(t, { [FILE]: "passes", [OTHER_FILE]: "passes" });
  f.state.tip = FIXED;
  await f.sweep();
  await f.observe();
  await f.observe();
  assert.equal(f.rows("main.repair.resolved")[0]?.fixed_at_sha, FIXED);

  f.state.tip = HEAD;
  f.state.red = RED;
  await f.observe();
  assert.equal(f.rows("main.health.observed").at(-1)?.decided_by_sha, RED);
  assert.deepEqual(f.fixes, []);
  assert.equal(f.rows("main.repair.fix_dispatched").length, 0);
});

test("a current CI failure remains live even if the files pass in isolation", async (t) => {
  const f = fixture(t);
  await f.sweep();
  f.state.red = HEAD;
  f.log("sweep.base_reproduction", { main_sha: HEAD, verdict: "clear",
    files: [FILE, OTHER_FILE].map((file) => ({ file, outcome: "passes", duration_ms: 1, cached: false })) });
  await f.observe();
  assert.equal(f.rows("main.repair.resolved").length, 0);
  assert.equal(f.rows("main.repair.fix_dispatched").length, 1);
  assert.equal(f.fixes[0]?.offendingSha, RED);
});

