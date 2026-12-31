/**
 * W1-T20452 — ROWS ABOUT A CLOSED PULL REQUEST LEAVE THE LIVE LOG AFTER A DAY.
 *
 * The steps of `MERGED_PR_SPENT_STEPS` left at a merge only. On 2026-12-31 core's live log carried 2 MB of them, over a day
 * old, about pull requests that had ended: closed without a merge, or merged with the row that says so already gone by its
 * step's count. The sweep's list of open pull requests now ends the steps no limit depends on, a day after the last
 * row that names the pull request, and only when the list is known to be whole.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createGhCallPacer } from "#src/lib/github-transport.js";
import * as carry from "#src/lib/ledger-carry.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { loadPlan } from "#src/lib/plan.js";
import { createTickReadProducer, type TickReadOptions } from "#src/lib/tick-read-worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const LIST_MS = Date.parse("2026-12-31T12:00:00.000Z");
const hoursBefore = (hours: number) => new Date(LIST_MS - hours * 3_600_000).toISOString();
const url = (number: number) => `https://github.com/o/r/pull/${number}`;
const about = (number: number, step: string, hours: number, extra: Row = {}): Row => ({ step, ts: hoursBefore(hours), pr_url: url(number), ...extra });
const list = (open: number[], extra: Row = { whole: true }): Row => ({ step: "sweep.open_prs", ts: hoursBefore(0), repo: "o/r", open_prs: open.map((n) => `o/r#${n}`), ...extra });
/** What a rotation keeps of `rows`, as `step#number`. */
const kept = (rows: Row[]) => carry.pruneCarriedRows(rows.map((json) => ({ step: json.step as string, json })))
  .filter(({ step }) => step !== "sweep.open_prs").map(({ step, json }) => `${step}#${/\d+$/.exec(String(json!.pr_url ?? json!.pr_number))![0]}`);

test("W1-T20452: a day after its last mention, a closed pull request's spent rows leave the live log", () => {
  const rows = [
    about(1, "pr.stuck", 60), { step: "sweep.merge_probe", ts: hoursBefore(50), pr_number: 1 }, about(1, "fix.self_check", 25),
    about(2, "pr.stuck", 60), about(2, "sweep.review_eligible", 23), // closed too, and named within the day
    about(3, "pr.stuck", 60), // still open
  ];
  assert.deepEqual(kept([...rows, list([3])]), ["pr.stuck#2", "sweep.review_eligible#2", "pr.stuck#3"]);
});

test("W1-T20452: a full page of open pull requests is not a whole list, and one below it is", async (t) => {
  const elsewhere = { full_name: "someone/r", id: 2 };
  assert.equal((await tickRead(t, Array.from({ length: 99 }, (_, i) => pull(i + 1)))).openPrRowsWhole, true);
  assert.equal((await tickRead(t, Array.from({ length: 100 }, (_, i) => pull(i + 1)))).openPrRowsWhole, undefined);
  // A pull request from another repository is on GitHub's page and not in the rows: the page is full all the same.
  const facts = await tickRead(t, [...Array.from({ length: 99 }, (_, i) => pull(i + 1)), pull(100, elsewhere)]);
  assert.deepEqual([facts.openPrRows?.length, facts.openPrRowsWhole], [99, undefined]);
});

test("W1-T20452: invariant: an open pull request that a cut-off, old or missing list does not name keeps its rows", () => {
  const rows = [about(7, "pr.stuck", 60), about(7, "refresh.clearance", 30)];
  const all = ["pr.stuck#7", "refresh.clearance#7"];
  assert.deepEqual(kept([...rows, list([9], {})]), all, "a list that may be cut off decides nothing");
  assert.deepEqual(kept(rows), all, "nor does a missing one");
  assert.deepEqual(kept([...rows, { ...list([9]), ts: hoursBefore(20) }]), all, "nor one taken within a day of the last mention");
  assert.deepEqual(kept([...rows, { ...list([9]), repo: "o/other" }]), all, "nor another repository's");
  assert.deepEqual(kept([...rows, about(7, "sweep.disposed", 0, { ts: "unreadable" }), list([9])]), [...all, "sweep.disposed#7"], "a row with no readable time may be new");
});

test("W1-T20452: invariant: what a merge, review or repair limit reads of a closed pull request stays, and a merge still ends it", () => {
  const limits = ["risk_judge.decision", "review.finding", "review.provider_provenance", "fix.progress_judged", "fix.pin_request",
    "sweep.fix.dispatch_failed", "sweep.check_requeued", "fix.flake_requeue_failed", "automerge.arm_failed", "report.followups",
    "pr.head_provider", "sweep.ratchet_judge.decided"];
  const rows = limits.map((step) => about(4, step, 60));
  assert.deepEqual(kept([...rows, list([])]), limits.map((step) => `${step}#4`));
  assert.deepEqual(kept([...rows, about(4, "verdict.merged", 50, { merged: true }), list([])]).filter((name) => name !== "verdict.merged#4"), []);
});

const sha = (n: number) => n.toString(16).padStart(40, "a");
const pull = (number: number, repo: Row = { full_name: "o/r", id: 1 }) => ({
  number, html_url: url(number), state: "open", merged_at: null, closed_at: null, title: `pr ${number}`, body: "",
  head: { ref: `run-A-${number}`, sha: sha(number), repo }, base: { ref: "main", repo: { full_name: "o/r", id: 1 } },
  created_at: hoursBefore(9), updated_at: hoursBefore(9), draft: false, labels: [],
});

/** One read of the read plane's own producer, over a GitHub whose open list is `page`. */
async function tickRead(t: TestContext, page: unknown[]) {
  const { dir: root } = ownedFixtureDir(t, "t20452-open-list");
  const checkout = gitRepo({ kind: "t20452-open-list-checkout" });
  const shim = ghShim([{ when: "", stdout: "[]" }], { parent: root });
  const path = process.env.PATH;
  process.env.PATH = `${shim.dir}:${path}`;
  t.after(() => { process.env.PATH = path; checkout.cleanup(); });
  const ledgerPath = join(root, "state", "ledger.ndjson"), planPath = join(root, "tasks.yaml");
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(ledgerPath, "");
  writeFileSync(planPath, "- {id: A, title: a, repo: r, type: implement, files: [src/a.ts], depends_on: [], status: queued}\n");
  const answer = (args: string[]): unknown => {
    const call = args.join(" ");
    if (call.includes("state=open")) return page;
    if (call.includes("/check-runs")) return { total_count: 0, check_runs: [] };
    if (call.endsWith("/status")) return { state: "pending", statuses: [] };
    return call.includes("/actions/runs") ? { workflow_runs: [] } : [];
  };
  const read: GhApiFetcher = async (args) => answer(args);
  const options = { owner: "o", repo: "r", config: { root, claudeBin: process.execPath }, ledgerPath, checkoutRoot: checkout.dir } as unknown as TickReadOptions;
  return createTickReadProducer(options, {
    pacer: createGhCallPacer({ minGapMs: 0 }), fetch: answer, fetchAsync: read,
    headReads: { lsRemoteHeads: async () => new Set<string>(), recheckMs: 600_000, holdsDrainLock: () => true },
    viewsDeps: { requiredContexts: () => ["ci-gate"], readCiGateRequired: () => [], fetchCiFailureEvidence: () => [],
      readRequiredContextsAsync: async () => ({ kind: "contexts" as const, contexts: ["ci-gate"] }) },
    issues: { create: () => assert.fail("a read opens no issue"), listOpen: () => [] },
  })({ plan: loadPlan(planPath) });
}
