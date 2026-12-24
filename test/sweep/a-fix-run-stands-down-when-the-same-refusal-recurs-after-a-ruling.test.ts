/**
 * W1-T17466: inside one fix run, a round refused with the same reason as an earlier round at the same head, after the
 * progress judge ruled on that head, ends the run stood down instead of starting another round.
 *
 * OBSERVED 2026-12-19 on #22853: one fix run met the byte-identical `fix.commit_refused` reason round after round; each
 * refused round continued to the next, and the in-run judgment was logged with site "fix-strike" every time.
 *
 * Every rung case below drives the real `runFixRung` over a real git checkout. The refusal is the real
 * main-held-assertion check's (W1-T15553), and every ledger row is the one the rung's own writers emit, stamped with
 * `task_id` and `pr_number` the way the sweep's rung log stamps them.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { FixProgressInput, FixProgressVerdict } from "#src/lib/fix-progress-judge.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { fixRoundTally, refusalRecurredAfterRuling, repeatedFixRefusalReason } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost, harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

const TASK = "W1-T14646";
const PR = 22853;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR}`;
const TEST_FILE = "test/the-hot-checkouts-live-on-scratch.test.ts";
const HELD = `assert.equal(dispositions(f.ledgerPath).length, 1, "rotation retains the legacy acted row");`;
const BEFORE = [
  `import assert from "node:assert/strict";`,
  `test("rotation", () => {`,
  `  const f = fixture();`,
  `  ${HELD}`,
  `  assert.ok(f.rotated, "the ledger rotated (once)");`,
  `});`,
  ``,
].join("\n");
/** Rewrites main's held `length, 1` assertion: refused with one reason every time. */
const REWRITTEN = BEFORE.replace("length, 1,", "length, 2,");
/** Rewrites the OTHER held assertion: refused with a different reason. */
const REWORDED = BEFORE.replace("(once)", "(twice)");
/** Adds an assertion beside main's: lands. */
const ADDED = BEFORE.replace(`  ${HELD}\n`, `  ${HELD}\n  assert.equal(f.archives, 1);\n`);
const refusalOf = (statement: string) =>
  `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${TEST_FILE}: "${statement}"`;
const REFUSAL = refusalOf(HELD);
const OTHER_REFUSAL = refusalOf(`assert.ok(f.rotated, "the ledger rotated (once)");`);
const CHANGE_APPROACH: FixProgressVerdict = { verdict: "change-approach", approach: "keep main's assertion and fix the source",
  reason: "the round rewrote a held expectation" };

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the hot checkouts live on scratch", proof: "unit test: rotation", met, reason: "rotation",
      proof_exec: "not_executable" }] };
}

/** A checkout whose origin/main holds BEFORE, on the PR's run branch. */
function checkout(t: TestContext, kind: string) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "test"), { recursive: true });
  put(TEST_FILE, BEFORE);
  repo.git("add", "--", TEST_FILE);
  repo.git("commit", "-m", "seed the held assertions");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  return { repo, put, branch, base };
}

/**
 * One fix run through the real runFixRung. The worker writes `writes[n]` in its n-th round (the last entry repeats),
 * the judge answers `judge`, and `prior` is the ledger earlier runs left.
 */
async function fixRun(t: TestContext, setup: ReturnType<typeof checkout>, run: {
  writes: readonly string[]; judge: (input: FixProgressInput) => FixProgressVerdict; prior?: readonly Row[];
  progressDecision?: FixProgressVerdict;
}) {
  const { repo, put, branch } = setup;
  const head = repo.git("rev-parse", "HEAD");
  const rows: Row[] = [...(run.prior ?? [])];
  const before = rows.length;
  const judged: FixProgressInput[] = [];
  const pushes: string[] = [];
  let rounds = 0;
  const outcome = await runFixRung({
    taskId: TASK, runId: "refusal-recurs-run", task: { id: TASK, title: "keep hot checkouts on scratch", files: [TEST_FILE] },
    prUrl: PR_URL, branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 50, strikeCap: 3, initialReview: review(head, false),
    ...(run.progressDecision ? { progressDecision: run.progressDecision } : {}),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        // A refused round's answering turn (W1-T15498) belongs to its round and writes what the round wrote.
        if (!String(args.prompt).includes("THIS ROUND'S CHANGE WAS REFUSED")) rounds += 1;
        if (rounds > 8) throw new Error(`round ${rounds}: the run never stopped`);
        put(TEST_FILE, run.writes[Math.min(rounds, run.writes.length) - 1]!);
        return {
          sessionId: "refusal-recurs-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): answer the finding",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fixProgressJudge: async (input) => { judged.push(input); return run.judge(input); },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha?: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? head,
      readHeadShaForProvenance: () => pushes.at(-1) ?? head,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => rows,
      // The sweep's rung log: every row carries the task and the PR (lib/sweep.ts, the fix dispatch's `log`).
      log: (step: string, extra?: Record<string, unknown>) =>
        rows.push({ step, run_id: "refusal-recurs-run", ts: new Date().toISOString(), task_id: TASK, pr_number: PR, ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", TEST_FILE);
          if (!repo.git("diff", "--cached", "--name-only", "--", TEST_FILE)) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): answer the finding");
          return { committed: true, sha: repo.git("rev-parse", "HEAD"), undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  }, fixCommandHost());
  const own = rows.slice(before);
  return { outcome, rows, own, judged, pushes, rounds, head,
    dispatches: own.filter((row) => row.step === "fix.dispatch"),
    refusals: own.filter((row) => row.step === "fix.commit_refused"),
    judgments: own.filter((row) => row.step === "fix.progress_judged") };
}
/** Rules the first in-run judgment change-approach, and stops the run at the next one. */
const escalateOnceRounds = (input: FixProgressInput): FixProgressVerdict => input.rounds.length > 0
  ? { verdict: "escalate", loop: "rewrites", reason: "the round rewrites a held assertion" } : CHANGE_APPROACH;

test("W1-T17466 criterion 1: a run whose round is refused again with the same reason after a ruling stands down", async (t) => {
  const setup = checkout(t, "refusal-recurs-c1");
  // The #22853 shape: the judge always rules change-approach and every round rewrites the same held expectation.
  const run = await fixRun(t, setup, { writes: [REWRITTEN, REWRITTEN, REWRITTEN, REWRITTEN, ADDED], judge: () => CHANGE_APPROACH });
  const steps = JSON.stringify(run.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  assert.equal(run.refusals.length, 2, steps);
  for (const row of run.refusals) {
    assert.equal(row.reason, REFUSAL, steps);
    assert.equal(row.head_sha, run.head, "both refusals sit at the run's one head");
  }
  // A ruling sits between the two identical refusals: the rung's own judgment, on that head.
  const [first, second] = run.refusals.map((row) => run.own.indexOf(row));
  assert.ok(run.own.slice(first! + 1, second).some((row) => row.step === "fix.progress_judged" && row.head_sha === run.head &&
    row.pr_number === PR && row.verdict === "change-approach"), steps);
  assert.equal(run.outcome.outcome, "stood_down", steps);
  assert.equal(run.outcome.standDownReason, repeatedFixRefusalReason(REFUSAL));
  assert.ok(run.own.some((row) => row.step === "fix.stood_down" && row.reason === repeatedFixRefusalReason(REFUSAL) &&
    row.head_sha === run.head), steps);
  // No further round: two worker rounds were dispatched, and the run never pushed.
  assert.equal(run.dispatches.length, 2, steps);
  assert.equal(run.rounds, 2, steps);
  assert.deepEqual(run.pushes, []);
  // The real ledger reader agrees with what the run did.
  assert.equal(refusalRecurredAfterRuling(run.rows, TASK, PR, run.head), REFUSAL);
});

test("W1-T17466 criterion 2: the judgment after a repeated refusal is given it as its parked reason, at site refused-twice", async (t) => {
  const setup = checkout(t, "refusal-recurs-c2");
  const run = await fixRun(t, setup, { writes: [REWRITTEN, REWRITTEN, REWRITTEN, REWRITTEN, ADDED], judge: () => CHANGE_APPROACH });
  const steps = JSON.stringify(run.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  // The production tally reads the repeat from the run's own rows.
  assert.equal(fixRoundTally(run.rows, TASK, run.head).repeatedRefusal, REFUSAL);
  const second = run.own.indexOf(run.refusals[1]!);
  assert.ok(second > 0, steps);
  const after = run.own.slice(second + 1).filter((row) => row.step === "fix.progress_judged");
  assert.equal(after.length, 1, steps);
  assert.equal(after[0]!.site, "refused-twice", steps);
  assert.equal(after[0]!.parked_reason, `refused-twice: ${REFUSAL}`);
  assert.equal(after[0]!.head_sha, run.head);
  assert.equal(run.judged.at(-1)?.parkedReason, `refused-twice: ${REFUSAL}`, "the judge itself is given the refusal");
  // Before the repeat, the in-run judgment keeps its own site.
  const before = run.own.slice(0, second).filter((row) => row.step === "fix.progress_judged");
  assert.ok(before.length > 0, steps);
  for (const row of before) assert.equal(row.site, "fix-strike", steps);
  // A repeat inherited from an earlier run with no ruling after it: the first in-run judgment after this run's own
  // identical refusal is the refused-twice one too.
  const priorRows = await priorRunRows(t);
  const later = await fixRun(t, priorRows.setup, { writes: [REWRITTEN, ADDED], judge: () => CHANGE_APPROACH, prior: priorRows.rows,
    progressDecision: { verdict: "continue", reason: "the sweep ruled the next round" } });
  const laterSteps = JSON.stringify(later.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  const firstJudged = later.own.find((row) => row.step === "fix.progress_judged");
  assert.equal(firstJudged?.site, "refused-twice", laterSteps);
  assert.equal(firstJudged?.parked_reason, `refused-twice: ${REFUSAL}`, laterSteps);
});

/**
 * An earlier run's real rows, cut after its first refused round: the run's process ended there, so no ruling follows
 * the refusal.
 */
async function priorRunRows(t: TestContext) {
  const setup = checkout(t, "refusal-recurs-prior");
  const rows: Row[] = [];
  const cut = await fixRun(t, setup, { writes: [REWRITTEN], judge: escalateOnceRounds });
  for (const row of cut.rows) {
    rows.push(row);
    if (row.step === "fix.done") break;
  }
  assert.ok(rows.some((row) => row.step === "fix.commit_refused" && row.reason === REFUSAL), JSON.stringify(rows.map((r) => r.step)));
  assert.equal(rows.some((row) => row.step === "fix.progress_judged" && rows.indexOf(row) > rows.findIndex((r) => r.step === "fix.commit_refused")),
    false, "no ruling follows the cut refusal");
  // The later run starts from the same head the refusal was refused at.
  setup.repo.git("checkout", "-q", "--", TEST_FILE);
  return { setup, rows };
}

test("W1-T17466 criterion 3: a different reason, a repeat at another head, or a repeat with no ruling between runs another round", async (t) => {
  // A different reason: the second round rewrites the OTHER held assertion. The third round runs and lands.
  const distinct = await fixRun(t, checkout(t, "refusal-recurs-c3-distinct"),
    { writes: [REWRITTEN, REWORDED, ADDED], judge: () => CHANGE_APPROACH });
  const distinctSteps = JSON.stringify(distinct.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  assert.deepEqual(distinct.refusals.map((row) => row.reason), [REFUSAL, OTHER_REFUSAL], distinctSteps);
  assert.equal(distinct.dispatches.length, 3, distinctSteps);
  assert.equal(distinct.pushes.length, 1, distinctSteps);
  assert.equal(distinct.outcome.outcome, "fixed", distinctSteps);
  assert.equal(distinct.own.some((row) => row.step === "fix.stood_down"), false, distinctSteps);
  for (const row of distinct.judgments) assert.equal(row.site, "fix-strike", distinctSteps);

  // A repeat at another head: an earlier run was refused, and ruled on, at the old head; this run's head moved.
  const moved = checkout(t, "refusal-recurs-c3-moved");
  const oldHead = await fixRun(t, moved, { writes: [REWRITTEN], judge: escalateOnceRounds });
  assert.equal(oldHead.outcome.outcome, "escalated", JSON.stringify(oldHead.own.map((row) => row.step)));
  assert.ok(oldHead.refusals.some((row) => row.reason === REFUSAL && row.head_sha === oldHead.head));
  moved.repo.git("checkout", "-q", "--", TEST_FILE);
  moved.put("NOTES.md", "a landed change\n");
  moved.repo.git("add", "--", "NOTES.md");
  moved.repo.git("commit", "-m", "an earlier fix landed");
  const newHead = await fixRun(t, moved, { writes: [REWRITTEN, ADDED], judge: () => CHANGE_APPROACH, prior: oldHead.rows });
  const movedSteps = JSON.stringify(newHead.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  assert.notEqual(newHead.head, oldHead.head);
  assert.equal(newHead.refusals.length, 1, movedSteps);
  assert.equal(newHead.refusals[0]!.reason, REFUSAL);
  assert.equal(refusalRecurredAfterRuling(newHead.rows, TASK, PR, newHead.head), undefined);
  assert.equal(newHead.dispatches.length, 2, movedSteps);
  assert.equal(newHead.outcome.outcome, "fixed", movedSteps);
  for (const row of newHead.judgments) assert.equal(row.site, "fix-strike", movedSteps);

  // A repeat with no ruling between: the earlier run's refusal had no ruling after it, so this run's identical
  // refusal is not a recurrence after a ruling, and its next round runs.
  const prior = await priorRunRows(t);
  const unruled = await fixRun(t, prior.setup, { writes: [REWRITTEN, ADDED], judge: () => CHANGE_APPROACH, prior: prior.rows,
    progressDecision: { verdict: "continue", reason: "the sweep ruled the next round" } });
  const unruledSteps = JSON.stringify(unruled.own.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`));
  assert.equal(unruled.refusals.length, 1, unruledSteps);
  assert.equal(unruled.dispatches.length, 2, unruledSteps);
  assert.equal(unruled.outcome.outcome, "fixed", unruledSteps);
  assert.equal(unruled.own.some((row) => row.step === "fix.stood_down"), false, unruledSteps);
});

test("W1-T17466 criterion 3: the reader counts only this task's non-merge refusals and this PR's rulings at the head", async (t) => {
  const run = await fixRun(t, checkout(t, "refusal-recurs-reader"),
    { writes: [REWRITTEN, REWRITTEN, REWRITTEN, ADDED], judge: () => CHANGE_APPROACH });
  // POSITIVE CONTROL: the run's own rows read as a recurrence after a ruling.
  assert.equal(refusalRecurredAfterRuling(run.rows, TASK, PR, run.head), REFUSAL);
  const edit = (step: string, fields: Record<string, unknown>) =>
    run.rows.map((row) => row.step === step ? { ...row, ...fields } : row);
  assert.equal(refusalRecurredAfterRuling(edit("fix.commit_refused", { merge_commit_refused: true }), TASK, PR, run.head), undefined,
    "a merge refusal is a strike, not a refusal");
  assert.equal(refusalRecurredAfterRuling(edit("fix.commit_refused", { merge_start_failed: true }), TASK, PR, run.head), undefined);
  assert.equal(refusalRecurredAfterRuling(edit("fix.progress_judged", { pr_number: PR + 1 }), TASK, PR, run.head), undefined,
    "another PR's ruling is no ruling on this one");
  assert.equal(refusalRecurredAfterRuling(run.rows, "W1-T1", PR, run.head), undefined, "another task's refusals");
  assert.equal(refusalRecurredAfterRuling(run.rows, TASK, PR, "0".repeat(40)), undefined, "another head");
  // The newest refusal decides: a different reason after the repeat is not a recurrence.
  const newer = { ...run.refusals.at(-1)!, round_id: "a-later-round", reason: OTHER_REFUSAL };
  assert.equal(refusalRecurredAfterRuling([...run.rows, newer], TASK, PR, run.head), undefined);
});
