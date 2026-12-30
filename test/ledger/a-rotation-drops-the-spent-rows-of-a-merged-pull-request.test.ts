/**
 * W1-T18004: of the 14.3 MB a rotation carried on the fleet host, much was rows about pull requests that had merged,
 * which no live-file reader asks for again. Here a real rotation runs over such rows, and the readers of the steps are
 * asked the same questions about every pull request that is still open before and after it.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync } from "node:zlib";
import { refusedRefreshClearancesFromLedger } from "#src/lib/base-reproduction.js";
import { MERGED_PR_SPENT_STEPS } from "#src/lib/ledger-carry.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { withheldRatchetFixRoute } from "#src/lib/merged-ratchet-verdict.js";
import { armedRatchetRejudgeTargets, lastKnownMergeStateFromLedger, lastProgressJudgementFor, reviewAttemptRunIndex, riskHoldAtHead,
  type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2030-01-02T12:00:00Z");
const MAIN = "d".repeat(40);
const url = (pr: number, repo = "acme/remudero") => `https://github.com/${repo}/pull/${pr}`;
const head = (pr: number) => String(pr).repeat(40).slice(0, 40);
let clock = 0;
const at = () => new Date(NOW - 3_600_000 + 1000 * clock++).toISOString();
const row = (pr: number, step: string, extra: Row = {}): Row =>
  ({ ts: at(), run_id: `R${pr}`, task_id: `W1-T${pr}`, step, pr_number: pr, head_sha: head(pr), ...extra });
const ended = (pr: number, state: string): Row => row(pr, "pr.terminal", { pr_url: url(pr), state });
const noise = (): Row[] => Array.from({ length: 200 }, (_, i) =>
  ({ ts: at(), run_id: "n", task_id: "n", step: "cli.invoked", pad: "x".repeat(400), i }));

/** Shared rows for `pr`, shaped as their producers write them: most carry the number and no url. */
const shaped = (pr: number): Row[] => [
  row(pr, "refresh.clearance", { arm: "fix-rung", refresh: false, evidence: "merged-probe", main_sha: MAIN, test_files: ["test/a.test.ts"] }),
  row(pr, "fix.progress_judged", { verdict: "continue", round_count: 2, reason: "r", input_key: "k" }),
  row(pr, "fix.progress_reused", { verdict: "continue", input_key: "k" }),
  row(pr, "fix.learnings_shadow", { round_id: "one", selection: "observed", matches: [] }),
  row(pr, "fix.remedy_path_execution", { repair_pr_url: url(pr), prevention_execution: { state: "observed" } }),
  { ...row(pr, "review.finding", { pr_url: url(pr), finding_id: "f", lineage_key: "l" }), pr_number: undefined },
  row(pr, "risk_judge.decision", { action: "escalate", reason: "touches the gate", availability: "available" }),
  row(pr, "risk_judge.escalated", { pr_url: url(pr) }), // not a spent step: the hold the decision's reason explains
  row(pr, "sweep.ratchet_judge.decided", { main_sha: MAIN, update_withheld: "repeat", rows: [], crossing_keys: ["c"] }),
  row(pr, "sweep.update_branch.skipped_not_open", { pr_url: url(pr), reason: "merged" }),
  row(pr, "automerge.arm_skipped", { pr_url: url(pr), outcome: "hold-refused" }),
  row(pr, "sweep.merge_probe", { main_sha: MAIN, verdict: "conflict", conflict_paths: ["a"] }),
  row(pr, "review.provider_provenance", { pr_url: url(pr), review_attempt_id: `attempt-${pr}` }),
  row(pr, "pr.stuck", { pr_url: url(pr), blocker: "awaiting-ci", blocker_since: "s" }),
  row(pr, "pr.stuck.resolved", { pr_url: url(pr), blocker: "awaiting-ci", blocker_since: "s" }),
  row(pr, "sweep.fix.prepare_timing", { stage: "head-lookup", elapsed_ms: 5 }),
  row(pr, "sweep.review_eligible", { review_key: `k${pr}` }),
  row(pr, "review.replay_input", { pr_url: url(pr) }),
  row(pr, "review.stood_down", { pr_url: url(pr), reason: "head moved" }),
  row(pr, "sweep.fix_deferred_review_in_flight", { head: head(pr), review_run: "r" }),
  row(pr, "sweep.check_requeued", { check_name: "ci" }),
  row(pr, "sweep.check_requeue.deferred", { check_name: "lint", outcome: "deferred" }),
  row(pr, "automerge.rearmed_after_disarm", { pr_url: url(pr) }),
  row(pr, "automerge.arm_failed", { pr_url: url(pr), error: "e" }),
  row(pr, "automerge.clean_status_direct_merge", { pr_url: url(pr) }),
  row(pr, "pr.head_provider", { pr_url: url(pr), availability: "known", provider: "claude" }),
  row(pr, "report.followups", { pr_url: url(pr), entries: [] }),
  row(pr, "review.unwired_advisory", { pr_url: url(pr) }),
  row(pr, "review.post_failed", { pr_url: url(pr), attempted_state: "pending" }),
  row(pr, "security.codeql_summary_wording_captured", { pr_url: url(pr), check_id: 10 }),
  row(pr, "security.codeql_summary_wording_escalated", { pr_url: url(pr), check_id: 10 }),
  row(pr, "sweep.repeat_escalated", { disposition: "blocked-fixable", streak: 50 }),
];
/** The shaped rows, and a plain row for each spent step that has none: a new spent step needs no edit here. */
const spent = (pr: number, steps: Iterable<string> = MERGED_PR_SPENT_STEPS): Row[] => {
  const rows = shaped(pr);
  const have = new Set(rows.map(each => each.step));
  return [...rows, ...[...steps].filter(step => !have.has(step)).map(step => row(pr, step, { pr_url: url(pr) }))];
};
/** The row that names an open pull request's url, as each sweep pass writes it. */
const swept = (pr: number, repo?: string): Row => row(pr, "sweep.disposed", { pr_url: url(pr, repo), disposition: "awaiting-ci" });

function rotate(t: TestContext, rows: Row[]): { live: Row[]; archived: string } {
  const { path, dir } = writeLedger([...rows, ...noise()], { scope: t });
  assert.equal(rotateLedger(path, { ceilingBytes: 60_000, smoothingWindowMs: 0, now: () => new Date(NOW) }).rotated, true);
  const live = readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Row);
  assert.ok(!live.some(kept => kept.step === "ledger.rotation_shed"), "every drop here is the carry rule, never the shed");
  const archived = readdirSync(dir).filter(name => name.endsWith(".ndjson.gz"))
    .map(name => gunzipSync(readFileSync(join(dir, name))).toString("utf8")).join("");
  return { live, archived };
}
const spentRowsOf = (rows: Row[], pr: number): string[] => rows.filter(kept => kept.run_id === `R${pr}` &&
  kept.step !== "pr.terminal" && kept.step !== "sweep.disposed" && kept.step !== "risk_judge.escalated").map(kept => String(kept.step)).sort();

/** What the steps' own readers answer about one pull request. */
const answers = (rows: Row[], pr: number) => {
  const view = { prNumber: pr, prUrl: url(pr), headSha: head(pr), taskId: `W1-T${pr}`, autoMergeArmed: true } as OpenPrView;
  return {
    clearance: [...refusedRefreshClearancesFromLedger(rows)].filter(([key]) => key.startsWith(`${pr}@`)),
    judgement: lastProgressJudgementFor(rows, pr), mergeState: lastKnownMergeStateFromLedger(rows, pr, head(pr)),
    riskHold: riskHoldAtHead(rows, view), ratchetFix: withheldRatchetFixRoute(view, rows),
    rejudge: armedRatchetRejudgeTargets([view], rows, MAIN).length, reviewRuns: [...reviewAttemptRunIndex(rows).get(`attempt-${pr}`) ?? []],
  };
};

test("a new spent step gets a plain fixture row that names its pull request, and a shaped step keeps its one row", () => {
  const rows = spent(1, [...MERGED_PR_SPENT_STEPS, "invented.step"]);
  assert.deepEqual(rows.filter(each => each.step === "invented.step").map(each => [each.pr_number, each.pr_url]), [[1, url(1)]]);
  assert.equal(new Set(rows.map(each => each.step)).size, rows.length, "no step has two rows");
});

test("W1-T18004 criterion 1: a merged pull request's spent rows leave the live file and the archive holds them", t => {
  const rows = [
    ...spent(1), ended(1, "merged"),
    ...spent(2), swept(2),
  ];
  assert.deepEqual(spentRowsOf(rows, 1), [...MERGED_PR_SPENT_STEPS].sort(), "the fixture covers every spent step");
  const { live, archived } = rotate(t, rows);
  assert.deepEqual(spentRowsOf(live, 1), []);
  for (const each of rows) assert.ok(archived.includes(JSON.stringify(each)), `${String(each.step)} is in the archive`);
});

test("W1-T18004 criterion 2: the readers of those rows answer the same about every open pull request", t => {
  const rows = [...spent(1), ended(1, "merged"), ...spent(2), swept(2), ...spent(3), ended(3, "closed")];
  const { live } = rotate(t, rows);
  assert.ok(live.length < rows.length, "the rotation did drop rows");
  for (const pr of [2, 3]) {
    const before = answers(rows, pr);
    assert.deepEqual(answers(live, pr), before, `pull request ${pr}`);
    assert.ok(before.clearance.length === 1 && before.judgement && before.mergeState && before.riskHold?.includes("touches the gate") &&
      before.ratchetFix && before.rejudge === 0 && before.reviewRuns.length === 1, "each reader had its row to find");
  }
  assert.deepEqual(spentRowsOf(live, 1), []);
});

test("W1-T18004 criterion 3: a row with only a number is dropped only when one pull request has that number and it merged", t => {
  const numbered = (pr: number): Row => row(pr, "fix.progress_judged", { verdict: "continue", round_count: 1 });
  const rows = [numbered(1), ended(1, "merged"),                 // named once, merged
    numbered(2), ended(2, "merged"), swept(2, "acme/other"),      // two repositories share the number
    numbered(4)];                                               // no row names its pull request
  const { live } = rotate(t, rows);
  assert.deepEqual(live.filter(kept => kept.step === "fix.progress_judged").map(kept => kept.pr_number), [2, 4]);
});

test("W1-T18004 criterion 4: an open or closed pull request keeps every one of those rows", t => {
  const { live } = rotate(t, [...spent(2), swept(2), ...spent(3), ended(3, "closed")]);
  for (const pr of [2, 3]) assert.deepEqual(spentRowsOf(live, pr), spentRowsOf(spent(pr), pr));
});
