/**
 * test/fix-lane/a-fix-worker-answers-a-census-rename-dodge-refusal-in-the-same-session.test.ts — W1-T15498.
 *
 * OBSERVED 2026-12-01: refused rounds on #21339, #21373 and #21372 each cost a whole strike, because the refusal reached
 * the worker only in the next strike's prompt. A refused change is now answered once in the same session.
 *
 * @not-a-rule-suite: it drives one fix round against fake workers and walks no tracked population.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { INVARIANT_DROP } from "#src/lib/fix-round-invariant-drop.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import type { RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const { runFixRung, harnessCommitForShellLessWorker } = await import(["#src", "run-task.js"].join("/"));

const TASK = "W1-T15498";
const SOURCE = "src/slot.ts";
const HELD = " * INVARIANT scope-evidence-unchanged: a recorded dedicated scope never takes this class.";
const BEFORE = `/**\n * The two-scan class.\n${HELD}\n */\nexport const scoped = (dedicated: boolean) => !dedicated;\n`;
const DROPPED = BEFORE.replace(`${HELD}\n`, "");
const KEPT = BEFORE.replace("=> !dedicated", "=> dedicated === false");
const refusal = `${INVARIANT_DROP} the round drops a main-held invariant at ${SOURCE}: "${HELD.trim()}"`;
type Run = Awaited<ReturnType<typeof fixRung>>;
const turnRows = (run: Run) => run.rows.filter((row) => row.step === "fix.rename_dodge_turn");

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the scope stays guarded", proof: "grep: fixture", met, reason: "scope", proof_exec: "not_executable" }] };
}

/** One fix rung through the real runFixRung: the worker writes `after` (and commits it itself for `worker`). */
async function fixRung(t: TestContext, kind: "harness" | "worker", after: string, answer?: string | Error) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "invariant-drop-rung" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "src"));
  put(SOURCE, BEFORE);
  repo.git("add", "--", SOURCE);
  repo.git("commit", "-m", "seed the invariant");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Row[] = [];
  const prompts: string[] = [];
  const resumed: Array<string | undefined> = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  const account = t.mock.fn((result: WorkerResult) => result);
  await runFixRung({
    taskId: TASK, runId: "invariant-drop-run", task: { id: TASK, title: "answer the finding", files: [SOURCE] },
    prUrl: "https://github.com/craigoley/remudero/pull/21339", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind === "harness" } } as Config,
    budgetUsd: 10, strikeCap: answer === "not-started" ? 1 : 2, initialReview: review(base, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args: SpawnWorkerArgs) => {
        prompts.push(String(args.prompt));
        resumed.push(args.resumeSessionId);
        if (prompts.length === 2 && answer instanceof Error) throw answer;
        if (prompts.length === 2 && answer === "not-started") {
          // Make any accidental re-check see a tree that would clear the refusal.
          put(SOURCE, KEPT);
          return {
            notStarted: "admission-abandoned", subtype: "admission_abandoned", admissionSinceMs: Date.now(),
            sessionId: "", costUsd: 1, numTurns: 0,
            text: "", blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        }
        const text = prompts.length === 1 ? after : prompts.length === 2 && typeof answer === "string" ? answer : undefined;
        if (text !== undefined) {
          put(SOURCE, text);
          if (kind === "worker" && repo.git("status", "--porcelain", "--", SOURCE) !== "") {
            repo.git("add", "--", SOURCE);
            repo.git("commit", "-m", "fix(review): answer the finding");
          }
        }
        return {
          sessionId: "refused-round-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): answer the finding",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, task_id: TASK, run_id: "invariant-drop-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account,
      harnessCommitForShellLessWorker: (
        input: Parameters<RunTaskCommandHost["harnessCommitForShellLessWorker"]>[0],
      ) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", SOURCE);
          if (!repo.git("diff", "--cached", "--name-only", "--", SOURCE)) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): answer the finding");
          const sha = repo.git("rev-parse", "HEAD");
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  });
  return { rows, prompts, resumed, pushes, harnessCommits, account, source: readFileSync(join(repo.dir, SOURCE), "utf8") };
}


test("W1-T15498 criterion 1: a refused rename dodge is answered in the same session and the round pushes in that strike", async (t) => {
  for (const kind of ["harness", "worker"] as const) {
    const run = await fixRung(t, kind, DROPPED, KEPT);
    assert.equal(run.pushes.length, 1, `${kind}: ${JSON.stringify(run.rows.map((row) => row.step))}`);
    assert.equal(run.prompts.length, 2, kind);
    assert.equal(run.resumed[1], "refused-round-session", `${kind}: the refusal is answered in the worker's own session`);
    assert.ok(run.prompts[1]!.includes(`THIS ROUND'S CHANGE WAS REFUSED — ${refusal}`), kind);
    assert.match(run.prompts[1]!, /never delete or rewrite a line stating an INVARIANT that origin\/main holds/);
    assert.deepEqual(turnRows(run).map((row) => [row.outcome, row.refusal, row.strike]), [["cleared", refusal, 1]], kind);
    assert.equal(run.rows.some((row) => row.step === "fix.commit_refused"), false, kind);
  }
});

test("W1-T15498 criterion 2: a second refusal in the same session ends the round with no push", async (t) => {
  for (const kind of ["harness", "worker"] as const) {
    const run = await fixRung(t, kind, DROPPED, DROPPED);
    assert.deepEqual(run.pushes, [], kind);
    assert.deepEqual(run.harnessCommits, [], kind);
    assert.deepEqual(turnRows(run).map((row) => row.outcome).slice(0, 1), ["still_refused"], kind);
    const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
    assert.ok(refusals.length >= 1, `${kind}: ${JSON.stringify(run.rows.map((row) => row.step))}`);
    for (const row of refusals) assert.equal(row.reason, refusal, kind);
  }
  // A worker whose session cannot be resumed keeps today's refusal: nothing pushes.
  const lost = await fixRung(t, "harness", DROPPED, new Error("session gone"));
  assert.deepEqual(lost.pushes, []);
  assert.deepEqual(turnRows(lost).map((row) => [row.outcome, row.reason]).slice(0, 1), [["failed", "session gone"]], "the catch arm records why the turn could not run");
  assert.ok(lost.rows.some((row) => row.step === "fix.commit_refused" && row.reason === refusal));
  // A change that is not refused takes no extra turn and lands as before.
  const kept = await fixRung(t, "harness", KEPT);
  assert.deepEqual([kept.prompts.length, kept.pushes.length, turnRows(kept).length], [1, 1, 0]);
});

test("W1-T20344 criterion 1: a rename-repair turn that never starts adds no cost to the round", async (t) => {
  const run = await fixRung(t, "harness", DROPPED, "not-started");
  assert.deepEqual(run.rows.filter((row) => row.step === "fix.done").map((row) => row.cost_usd), [1]);
  assert.equal(run.account.mock.callCount(), 1, "only the original worker result is accounted for");
});

test("W1-T20344 criterion 2: a rename-repair turn that never starts does not re-run the rename check", async (t) => {
  const run = await fixRung(t, "harness", DROPPED, "not-started");
  assert.deepEqual(run.resumed, ["initial", "refused-round-session"]);
  assert.equal(run.source, KEPT);
  assert.deepEqual(turnRows(run).map((row) => [row.outcome, row.refusal]), [["still_refused", refusal]]);
});

test("W1-T20344 criterion 3: a refusal left by a rename-repair turn that never starts still ends the round with no push", async (t) => {
  const run = await fixRung(t, "harness", DROPPED, "not-started");
  assert.deepEqual(run.rows.filter((row) => row.step === "fix.commit_refused").map((row) => row.reason), [refusal]);
  assert.deepEqual(run.pushes, []);
  assert.deepEqual(run.harnessCommits, []);
});
