import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import {
  DEFAULT_SWEEP_POLICY, drainDetachedSweepActions, lightPassReviewQueuedAt, observeLightPassReviewEligibility, runSweepLightPass,
  selectReviewAdmissions,
  startUpdateHeadConfirmations, UPDATE_HEAD_CONFIRMED_STEP, type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// W1-T17804 — OBSERVED 2026-12-22 on the core daemon: 15 of 20 green pull requests had no review for over an hour, 12 of them
// opened between 19:56Z and 22:18Z. The refresh before a review had merged main into each one, and its row
// (`automerge.direct_merge_updated`) names only the head it replaced, so each new head joined the line as new work at 01:10:06Z.
// #23136, opened at 00:11Z and still on its first head, was reviewed before all of them.

const at = (hms: string, day = 22): string => `2026-12-${day}T${hms}.000Z`;
const NOW = Date.parse(at("02:00:00"));
const OLD = 23097;
const NEW = 23136;

function view(prNumber: number, headSha: string, createdAt: string, extra: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha,
    headRefName: `run-W1-T${prNumber}-1`, lastActivityAt: createdAt, createdAt, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeState: "clean", changedFiles: ["src/subject.ts"], ...extra };
}
type Row = Record<string, unknown>;
/** The row the sweep itself writes when it first sees this head eligible. */
function eligible(pr_number: number, head_sha: string, ts: string): Row {
  const written: Row[] = [];
  observeLightPassReviewEligibility([view(pr_number, head_sha, ts)], { ledgerPath: "unused", runId: "daemon-0", now: () => Date.parse(ts),
    readLedger: () => [], appendLine: (_path, row) => written.push({ ts, ...row }), arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {} });
  assert.equal(written.length, 1);
  return written[0]!;
}
const refreshed = (pr_number: number, prior_head_sha: string, ts: string): Row =>
  ({ ts, step: "automerge.direct_merge_updated", pr_number, pr_url: `https://github.com/o/r/pull/${pr_number}`, prior_head_sha,
    reason: "main_changed_own_files", before_review: true });

const refreshedOld = view(OLD, "old-2", at("20:52:40", 21));
const newer = view(NEW, "new-1", at("00:11:44"));
/** The rows an older daemon left: nothing in them names the head the refresh made. */
const HISTORY = [
  eligible(OLD, "old-1", at("21:31:00", 21)), refreshed(OLD, "old-1", at("00:07:10")),
  eligible(NEW, "new-1", at("00:50:00")), eligible(OLD, "old-2", at("01:10:06")),
];

function fixture(t: TestContext, history: readonly Row[], parents: Record<string, readonly string[] | undefined | Error>) {
  const { path: ledgerPath } = writeLedger([], { scope: t });
  for (const row of history) appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`);
  const reads: string[] = [];
  const deps = { ledgerPath, runId: "daemon-1", dryRun: false, now: () => NOW,
    appendLine: (path: string, row: object) => appendFileSync(path, `${JSON.stringify({ ts: at("02:00:00"), ...row })}\n`),
    readCommitParents: async (_pr: OpenPrView, sha: string) => {
      reads.push(sha);
      const answer = parents[sha];
      if (answer instanceof Error) throw answer;
      return answer;
    } };
  const rows = (): Row[] => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  return { deps, reads, rows,
    confirm: async (...prs: OpenPrView[]) => { await startUpdateHeadConfirmations(prs, deps, rows()); },
    confirmedRows: () => rows().filter((r) => r.step === UPDATE_HEAD_CONFIRMED_STEP),
    keyOf: (pr: OpenPrView) => lightPassReviewQueuedAt({ ledgerPath, now: () => NOW })(pr),
    order: (...prs: OpenPrView[]) => selectReviewAdmissions(prs, DEFAULT_SWEEP_POLICY, NOW, undefined, prs.length, undefined, undefined,
      lightPassReviewQueuedAt({ ledgerPath, now: () => NOW })).spawning.map((p) => p.prNumber) };
}

test("W1-T17804 criterion 1: a head refreshed before its review is reviewed ahead of a pull request opened after its first wait began", async (t) => {
  const f = fixture(t, HISTORY, { "old-2": ["old-1", "main-tip"] });
  assert.deepEqual(f.order(newer, refreshedOld), [NEW, OLD], "the rows alone send the refreshed pull request to the back");
  await f.confirm(newer, refreshedOld);
  assert.deepEqual(f.reads, ["old-2"], "one read, of the refreshed head only");
  assert.equal(f.keyOf(refreshedOld), at("21:31:00", 21));
  assert.deepEqual(f.order(newer, refreshedOld), [OLD, NEW]);
  await f.confirm(newer, refreshedOld);
  assert.deepEqual(f.reads, ["old-2"], "a recorded head is not read again");
});

test("W1-T17804 criterion 2: a head refreshed twice keeps the place of the first head it replaced", async (t) => {
  const twice = view(23093, "c", at("20:39:43", 21));
  const f = fixture(t, [eligible(23093, "a", at("21:20:00", 21)), refreshed(23093, "a", at("23:40:00", 21)), eligible(23093, "b", at("00:20:00")),
    refreshed(23093, "b", at("01:28:00")), eligible(23093, "c", at("01:59:00"))], { c: ["b", "main-2"], b: ["a", "main-1"] });
  await f.confirm(twice);
  assert.deepEqual(f.reads, ["c", "b"]);
  assert.equal(f.keyOf(twice), at("21:20:00", 21));
});

test("W1-T17804 criterion 3: invariant:new-work-requeues — a commit pushed onto a refreshed head, or a head with a verdict before it, still queues as new work", async (t) => {
  const pushed = view(23201, "pushed", at("20:00:00", 21));
  const f = fixture(t, [eligible(23201, "p-1", at("20:40:00", 21)), refreshed(23201, "p-1", at("00:10:00")), eligible(23201, "pushed", at("01:20:00"))],
    { pushed: ["p-merge"] });
  await f.confirm(pushed);
  await f.confirm(pushed);
  assert.deepEqual(f.reads, ["pushed"], "an answered head is read once");
  assert.deepEqual(f.confirmedRows(), []);
  assert.equal(f.keyOf(pushed), at("01:20:00"));

  const judged = view(23202, "j-2", at("20:00:00", 21));
  const g = fixture(t, [eligible(23202, "j-1", at("20:40:00", 21)),
    { ts: at("23:00:00", 21), step: "review.posted", state: "failure", pr_number: 23202, head_sha: "j-1" },
    refreshed(23202, "j-1", at("00:10:00")), eligible(23202, "j-2", at("01:20:00"))], { "j-2": ["j-1", "main-tip"] });
  await g.confirm(judged);
  assert.deepEqual(g.reads, []);
  assert.equal(g.keyOf(judged), at("01:20:00"));
});

test("W1-T17804 criterion 4: a parent list GitHub did not give is asked for again, and no pass waits for it", async (t) => {
  const answers: Record<string, readonly string[] | undefined | Error> = { "r-2": new Error("HTTP 502") };
  const head = view(23203, "r-2", at("20:52:40", 21));
  const f = fixture(t, [eligible(23203, "r-1", at("21:31:00", 21)), refreshed(23203, "r-1", at("00:07:10")), eligible(23203, "r-2", at("01:10:06"))], answers);
  await assert.rejects(f.confirm(head), /HTTP 502/);
  assert.equal(f.keyOf(head), at("01:10:06"), "an unread head keeps today's place");
  answers["r-2"] = undefined;
  await f.confirm(head);
  assert.deepEqual(f.confirmedRows(), []);
  answers["r-2"] = ["r-1", "main-tip"];
  await f.confirm(head);
  assert.equal(f.reads.length, 3);
  assert.equal(f.keyOf(head), at("21:31:00", 21));

  assert.equal(startUpdateHeadConfirmations([head], { ...f.deps, readCommitParents: undefined }, HISTORY), undefined);
  assert.equal(startUpdateHeadConfirmations([refreshedOld], { ...f.deps, dryRun: true }, HISTORY), undefined);
});

test("W1-T17804 criterion 5: a light pass proves the refreshed heads itself, and the row survives a ledger rotation", async (t) => {
  const NUMBER = 23204;
  const head = view(NUMBER, "l-2", at("20:52:40", 21));
  const f = fixture(t, [eligible(NUMBER, "l-1", at("21:31:00", 21)), refreshed(NUMBER, "l-1", at("00:07:10")), eligible(NUMBER, "l-2", at("01:10:06"))],
    { "l-2": ["l-1", "main-tip"] });
  const deps: SweepDeps = { ...f.deps, readActiveWorkerCount: () => 0, arm: () => {}, close: () => {}, dispatchFix: () => {},
    escalate: () => {}, postReview: async () => {} };
  await runSweepLightPass([head], deps, DEFAULT_SWEEP_POLICY);
  await drainDetachedSweepActions();
  assert.deepEqual(f.confirmedRows().map((r) => [r.pr_number, r.head_sha, r.new_head_sha]), [[NUMBER, "l-1", "l-2"]]);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(UPDATE_HEAD_CONFIRMED_STEP));
});
