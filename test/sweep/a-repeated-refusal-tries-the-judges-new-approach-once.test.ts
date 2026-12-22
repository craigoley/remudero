/**
 * W1-T17531: a fix run whose round is refused again with the same reason at one head (W1-T17466) is admitted ONE more
 * round when the progress judge has just named an approach no round at that head was briefed with. That round's brief
 * carries the approach and the repeated refusal as a hard constraint; a refusal after it stands the run down.
 *
 * Every rung case drives the real `runFixRung` over a real git checkout, refused by the real main-held-assertion check
 * (W1-T15553) or the real proof-assertion-removal check (W1-T16626); every ledger row is the one the rung's writers emit.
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
import { fixRoundTally, refusalRecurredAfterRuling, refusedTwiceOverride, repeatedFixRefusalReason } from "#src/lib/sweep.js";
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
/** Removes the held assertion from the proof-named test: refused with the proof-assertion-removal reason. */
const REMOVED = BEFORE.replace(`  ${HELD}\n`, "");
/** Removes both of the proof-named test's assertions: refused with the same reason, from a different tree. */
const REMOVED_BOTH = REMOVED.replace(`  assert.ok(f.rotated, "the ledger rotated (once)");\n`, "");
/** Adds an assertion beside main's: lands. */
const ADDED = BEFORE.replace(`  ${HELD}\n`, `  ${HELD}\n  assert.equal(f.archives, 1);\n`);
const REFUSAL = `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${TEST_FILE}: "${HELD}"`;
const approach = (text: string): FixProgressVerdict =>
  ({ verdict: "change-approach", approach: text, reason: "the round rewrote a held expectation" });
const A = "keep main's assertion and fix the source";
const B = "add a new assertion beside main's and fix rotation in the source";
const refusedTwice = (input: FixProgressInput) => input.parkedReason?.startsWith("refused-twice:") === true;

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
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  return { repo, put, branch };
}

/** One fix run through the real runFixRung: the worker writes `writes[n]` in its n-th round (the last repeats). */
async function fixRun(t: TestContext, kind: string, run: {
  writes: readonly string[]; judge: (input: FixProgressInput) => FixProgressVerdict; proofNamed?: true;
}) {
  const { repo, put, branch } = checkout(t, kind);
  const head = repo.git("rev-parse", "HEAD");
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  let rounds = 0;
  const outcome = await runFixRung({
    taskId: TASK, runId: "refused-twice-override-run",
    task: { id: TASK, title: "keep hot checkouts on scratch", files: [TEST_FILE],
      ...(run.proofNamed ? { acceptance: [{ claim: "rotation retains the legacy row", proof: "unit test: rotation" }] } : {}) },
    prUrl: PR_URL, branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 50, strikeCap: 3, initialReview: review(head, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        // A refused round's answering turn (W1-T15498) belongs to its round and writes what the round wrote.
        if (!String(args.prompt).includes("THIS ROUND'S CHANGE WAS REFUSED")) {
          rounds += 1;
          prompts.push(String(args.prompt));
        }
        if (rounds > 8) throw new Error(`round ${rounds}: the run never stopped`);
        put(TEST_FILE, run.writes[Math.min(rounds, run.writes.length) - 1]!);
        return {
          sessionId: "refused-twice-override-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): answer the finding",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fixProgressJudge: async (input) => run.judge(input),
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
        rows.push({ step, run_id: "refused-twice-override-run", ts: new Date().toISOString(), task_id: TASK, pr_number: PR, ...extra }),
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
  return { outcome, rows, prompts, pushes, rounds, head,
    steps: JSON.stringify(rows.map((row) => `${row.step}${row.site ? `@${String(row.site)}` : ""}`)),
    dispatches: rows.filter((row) => row.step === "fix.dispatch"),
    refusals: rows.filter((row) => row.step === "fix.commit_refused") };
}

test("W1-T17531 criterion 1: a recurred refusal after a ruling naming a new approach starts exactly one more round", async (t) => {
  // The judge rules "A" until the same refusal recurs, then names "B", which no refused round was briefed with.
  const run = await fixRun(t, "override-c1", { writes: [REWRITTEN, REWRITTEN, ADDED],
    judge: (input) => approach(refusedTwice(input) ? B : A) });
  assert.deepEqual(run.refusals.map((row) => row.reason), [REFUSAL, REFUSAL], run.steps);
  for (const row of run.refusals) assert.equal(row.head_sha, run.head, run.steps);
  // Three rounds instead of W1-T17466's two: the third is the override, and only it carries the flag.
  assert.equal(run.dispatches.length, 3, run.steps);
  assert.equal(run.rounds, 3, run.steps);
  assert.deepEqual(run.dispatches.map((row) => row.refused_twice_override === true), [false, false, true], run.steps);
  // The first round precedes any change-approach ruling (firstFixRoundVerdict), so it was briefed with none.
  assert.deepEqual(run.dispatches.map((row) => row.progress_approach), [undefined, A, B], run.steps);
  assert.equal(run.rows.some((row) => row.step === "fix.stood_down"), false, run.steps);
  assert.equal(run.outcome.outcome, "fixed", run.steps);
  assert.equal(run.pushes.length, 1, run.steps);
});

test("W1-T17531 criterion 2: the override round's brief carries the new approach and the refusal as a hard constraint", async (t) => {
  const run = await fixRun(t, "override-c2", { writes: [REWRITTEN, REWRITTEN, ADDED],
    judge: (input) => approach(refusedTwice(input) ? B : A) });
  assert.equal(run.prompts.length, 3, run.steps);
  const brief = run.prompts[2]!;
  assert.ok(brief.includes(`Progress judge approach: ${B}`), brief);
  assert.ok(brief.includes(`HARD CONSTRAINT — rounds at this head were refused twice for: ${REFUSAL}`), brief);
  assert.ok(brief.includes(`The original text is at ${run.head}: git show ${run.head}:`), brief);
  // The refused rounds were not given the constraint.
  for (const earlier of run.prompts.slice(0, 2)) assert.equal(earlier.includes("HARD CONSTRAINT — rounds at this head"), false);

  // A refusal row naming its file and test title (the proof-named test's removed assertion, W1-T16626): the brief names both.
  const named = await fixRun(t, "override-c2-named", { writes: [REMOVED, REMOVED_BOTH, ADDED], proofNamed: true,
    judge: (input) => approach(refusedTwice(input) ? B : A) });
  const refusal = named.refusals.at(-1);
  assert.equal(refusal?.file, TEST_FILE, named.steps);
  assert.equal(refusal?.test_title, "rotation", named.steps);
  assert.equal(named.dispatches.at(-1)?.refused_twice_override, true, named.steps);
  const namedBrief = named.prompts.at(-1)!;
  assert.ok(namedBrief.includes(`Progress judge approach: ${B}`), namedBrief);
  assert.ok(namedBrief.includes(`refused twice for: ${String(refusal?.reason)}`), namedBrief);
  assert.ok(namedBrief.includes(`Refused file: ${TEST_FILE}`), namedBrief);
  assert.ok(namedBrief.includes(`Refused test: "rotation"`), namedBrief);
  assert.ok(namedBrief.includes(`The original text is at ${named.head}: git show ${named.head}:${TEST_FILE}`), namedBrief);
});

test("W1-T17531 criterion 3: a refusal recurring after the override round stands down, however the judge rewords", async (t) => {
  // The judge words a fresh approach at every refused-twice ruling: approach novelty alone would never stop it.
  let rulings = 0;
  const run = await fixRun(t, "override-c3", { writes: [REWRITTEN],
    judge: (input) => approach(refusedTwice(input) ? `${B} (wording ${++rulings})` : A) });
  assert.equal(run.outcome.outcome, "stood_down", run.steps);
  assert.equal(run.outcome.standDownReason, repeatedFixRefusalReason(REFUSAL), run.steps);
  assert.ok(run.rows.some((row) => row.step === "fix.stood_down" && row.site === "rung.refused_twice" &&
    row.reason === repeatedFixRefusalReason(REFUSAL) && row.head_sha === run.head), run.steps);
  assert.equal(run.dispatches.length, 3, run.steps);
  assert.equal(run.dispatches.filter((row) => row.refused_twice_override === true).length, 1, run.steps);
  assert.equal(run.refusals.length, 3, run.steps);
  assert.ok(rulings >= 2, `the judge named a new wording after the override round too (${rulings})`);
  assert.deepEqual(run.pushes, []);
  // The ledger reader agrees: a recurrence, and no further override at this head.
  assert.equal(refusalRecurredAfterRuling(run.rows, TASK, PR, run.head), REFUSAL);
  assert.equal(refusedTwiceOverride(run.rows, TASK, PR, run.head), undefined);
});

test("W1-T17531 criterion 4: a ruling that is not a new change-approach stands down as before, and the override spends no strike", async (t) => {
  // The same approach every time (W1-T17466 criterion 1's shape), and the same text with only whitespace around it.
  const cases: [string, (input: FixProgressInput) => FixProgressVerdict][] = [
    ["same", () => approach(A)],
    ["same-trimmed", (input) => approach(refusedTwice(input) ? `  ${A}\n` : A)],
    ["continue", (input) => refusedTwice(input) ? { verdict: "continue", reason: "try again" } : approach(A)],
  ];
  for (const [kind, judge] of cases) {
    const run = await fixRun(t, `override-c4-${kind}`, { writes: [REWRITTEN, REWRITTEN, ADDED], judge });
    assert.equal(run.outcome.outcome, "stood_down", `${kind}: ${run.steps}`);
    assert.equal(run.outcome.standDownReason, repeatedFixRefusalReason(REFUSAL), kind);
    assert.equal(run.dispatches.length, 2, `${kind}: ${run.steps}`);
    assert.equal(run.dispatches.some((row) => row.refused_twice_override === true), false, kind);
    assert.deepEqual(run.pushes, [], kind);
    assert.equal(refusedTwiceOverride(run.rows, TASK, PR, run.head), undefined, kind);
  }
  // A refused override round, like any refused round, spends no strike.
  const refused = await fixRun(t, "override-c4-strike", { writes: [REWRITTEN],
    judge: (input) => approach(refusedTwice(input) ? B : A) });
  assert.equal(refused.dispatches.filter((row) => row.refused_twice_override === true).length, 1, refused.steps);
  assert.equal(fixRoundTally(refused.rows, TASK, refused.head).strikes, 0, refused.steps);
  assert.equal(refused.rows.some((row) => row.step === "fix.exhausted"), false, refused.steps);
  // The reader: the override row alone bounds it; without it, the same rows admit one.
  const unflagged = refused.rows.map((row) => row.step === "fix.dispatch" ? { ...row, refused_twice_override: undefined,
    progress_approach: A } : row);
  assert.ok(refusedTwiceOverride(unflagged, TASK, PR, refused.head) !== undefined, "positive control: a new approach is admitted");
});
