/**
 * W1-T20684 — A MERGE ENDS THE ROWS ABOUT ITS PULL REQUEST, ALSO AFTER ITS OWN END ROW HAS LEFT THE LIVE LOG.
 *
 * On 2027-01-01 core's live log carried 915 KiB of rows that leave at a merge, over two days old, about pull requests that
 * had ended. Their `pr.terminal` rows had left by their step's count within a day, so nothing ended them any more.
 */
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { rotateLedger } from "#src/lib/ledger.js";
import * as carry from "#src/lib/ledger-carry.js";
import { closedPrLookup, runPrTerminalReconcile, type ClosedPrFact } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const LIST = "sweep.merged_prs";
const url = (number: number, repo = "o/r") => `https://github.com/${repo}/pull/${number}`;
const about = (number: number, step: string, extra: Row = {}): Row => ({ step, ts: new Date().toISOString(), pr_url: url(number), pr_number: number, ...extra });
const write = (path: string, rows: Row[]) => appendFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
const live = (path: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
const named = (rows: Row[], number: number) => rows.filter((row) => row.pr_url === url(number)).map((row) => String(row.step));
/** What a rotation keeps of `rows`, as `step#number`. */
const kept = (rows: Row[]) => carry.pruneCarriedRows(rows.map((json) => ({ step: json.step as string, json })))
  .filter(({ step }) => step !== LIST).map(({ json }) => `${String(json!.step)}#${String(json!.pr_number)}`);

const facts: ClosedPrFact[] = [
  { prUrl: url(1), prNumber: 1, state: "merged" }, { prUrl: url(2), prNumber: 2, state: "closed" }, { prUrl: url(3), prNumber: 3, state: "merged" },
];

/** A live log whose end rows for PRs 1, 2 and 3 are in an archive only, and the rung that reads it. */
function afterTheEndRowsLeft(t: TestContext, rows: Row[]) {
  const { dir } = ownedFixtureDir(t, "t20684-merged-list");
  const path = join(dir, "ledger.ndjson");
  writeFileSync(join(dir, "ledger.2026-12-31T00-00-00-000Z.ndjson"), "");
  write(join(dir, "ledger.2026-12-31T00-00-00-000Z.ndjson"),
    facts.map((fact) => ({ ...about(fact.prNumber, "pr.terminal", { state: fact.state }), ts: new Date(Date.now() + 60_000).toISOString() })));
  write(path, rows);
  const pass = () => runPrTerminalReconcile(closedPrLookup(facts), { ledgerPath: path, runId: "SWEEP" });
  return { path, pass, lists: () => live(path).filter((row) => row.step === LIST) };
}

test("W1-T20684: rows about a merged pull request leave at the next rotation although its end row left before", (t) => {
  const { path, pass, lists } = afterTheEndRowsLeft(t, [about(1, "review.finding"), about(1, "fix.progress_reused"), about(4, "review.finding")]);
  assert.equal(pass().appended, 0, "no second end row");
  assert.deepEqual(lists().map(({ repo, merged }) => ({ repo, merged })), [{ repo: "o/r", merged: [1] }]);
  write(path, Array.from({ length: 200 }, (_, i) => ({ step: "t20684.noise", pad: "x".repeat(400), i })));
  assert.equal(rotateLedger(path, { ceilingBytes: 20_000, smoothingWindowMs: 0 }).rotated, true);
  assert.deepEqual(named(live(path), 1), []);
  assert.deepEqual(named(live(path), 4), ["review.finding"], "an open pull request keeps its row");
  assert.equal(lists().length, 1, "the list itself is carried");
  assert.deepEqual(kept([about(6, "fix.pin_request", { pr_url: undefined }), { step: LIST, repo: "o/r", merged: [6] }, about(6, "fix.done")]), ["fix.done#6"],
    "a row that carries only the number leaves too");
});

test("W1-T20684: the list is written once, again only when it misses a pull request, and never for a row no merge ends", (t) => {
  const { path, pass, lists } = afterTheEndRowsLeft(t, [about(1, "review.finding"), about(3, "fix.done")]);
  pass(); pass();
  assert.deepEqual(lists().map((row) => row.merged), [[1]], "PR 3 is named only by a row that outlives a merge");
  write(path, [about(3, "fix.pin_request", { pr_url: undefined })]);
  pass(); pass();
  assert.deepEqual(lists().map((row) => row.merged), [[1], [1, 3]]);
});

test("W1-T20684: invariant: rows about a pull request that is open, unread or closed without a merge stay", (t) => {
  const rows = [about(2, "risk_judge.decision"), about(4, "sweep.fix.dispatch_failed"), about(5, "review.provider_provenance")];
  const { pass, lists } = afterTheEndRowsLeft(t, rows);
  pass();
  assert.deepEqual(lists(), [], "PR 2 is closed and can be reopened, PR 4 is open, no read names PR 5");
  const all = ["risk_judge.decision#2", "sweep.fix.dispatch_failed#4", "review.provider_provenance#5"];
  assert.deepEqual(kept(rows), all);
  assert.deepEqual(kept([...rows, { step: LIST, repo: "o/other", merged: [2, 4, 5] }]), all, "another repository's list decides nothing");
  assert.deepEqual(kept([...rows, { step: LIST, repo: "o/r" }, { step: LIST, merged: [2, 4, 5] }, { step: LIST, repo: "o/r", merged: ["2"] }]), all,
    "nor does a list that can't be read");
  const unnamed = about(2, "fix.pin_request", { pr_url: undefined });
  assert.deepEqual(kept([unnamed, { step: LIST, repo: "o/other", merged: [2] }, about(2, "fix.done")]), ["fix.pin_request#2", "fix.done#2"],
    "a number that two repositories share decides nothing");
});
