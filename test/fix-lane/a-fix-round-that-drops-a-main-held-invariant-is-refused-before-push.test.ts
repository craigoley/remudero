/**
 * test/fix-lane/a-fix-round-that-drops-a-main-held-invariant-is-refused-before-push.test.ts — W1-T15496.
 *
 * OBSERVED 2026-11-30 on #21339: a fix round deleted "INVARIANT scope-evidence-unchanged" from src/lib/test-slot.ts to
 * answer a reviewer finding, loosening the guard it named without the operator's yes.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { droppedInvariants, invariantLines, readInvariantDropRefusal } from "#src/lib/fix-round-invariant-drop.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import type { RunTaskCommandHost } from "#src/cli/commands/run-task-verb.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const { runFixRung, harnessCommitForShellLessWorker } = await import(["#src", "run-task.js"].join("/"));

const TASK = "W1-T15496";
const SOURCE = "src/slot.ts";
const HELD = " * INVARIANT scope-evidence-unchanged: a recorded dedicated scope never takes this class.";
const BEFORE = `/**\n * The two-scan class.\n${HELD}\n */\nexport const scoped = (dedicated: boolean) => !dedicated;\n`;
const DROPPED = BEFORE.replace(`${HELD}\n`, "");
const REWRITTEN = BEFORE.replace("never takes this class", "takes this class when its scope is unreadable");
const KEPT = BEFORE.replace("=> !dedicated", "=> dedicated === false");
const refusal = `fix-round-invariant-drop: the round drops a main-held invariant at ${SOURCE}: "${HELD.trim()}"`;

/** A repo whose main holds BEFORE, and a run branch the round starts on. */
function seeded(t: TestContext, kind: string) {
  const repo = gitRepo({ scope: t, kind });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "src"));
  put(SOURCE, BEFORE);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed the invariant");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  return { repo, put, base: repo.git("rev-parse", "HEAD") };
}

test("W1-T15496 criterion 1: a fix round that drops or rewrites a main-held INVARIANT line is refused, naming it", async (t) => {
  assert.deepEqual([...invariantLines(`a\n${HELD}\n// NONINVARIANT x\n// invariant: lower case\n`)], [HELD.trim()]);
  const { repo, put, base } = seeded(t, "invariant-drop");
  for (const [label, after] of [["deleted", DROPPED], ["rewritten", REWRITTEN]] as const) {
    put(SOURCE, after);
    assert.equal(await readInvariantDropRefusal(repo.dir, base), refusal, `${label} in the worktree`);
    repo.git("commit", "-q", "-am", `fix: ${label}`);
    assert.equal(await readInvariantDropRefusal(repo.dir, base, "HEAD"), refusal, `${label} once committed`);
    repo.git("reset", "-q", "--hard", base);
  }
  rmSync(join(repo.dir, SOURCE));
  assert.equal(await readInvariantDropRefusal(repo.dir, base), refusal, "deleting the file drops its invariant too");
});

test("W1-T15496 criterion 2: a round that keeps every main-held invariant, or edits only its own, lands as before", async (t) => {
  const { repo, put, base } = seeded(t, "invariant-kept");
  assert.equal(await readInvariantDropRefusal(repo.dir, "head-a"), undefined, "a symbolic base names no tree");
  put(SOURCE, KEPT);
  assert.equal(await readInvariantDropRefusal(repo.dir, base), undefined, "an edit beside the invariant lands");
  // POSITIVE CONTROL beside each negative: the same repo refuses a real drop.
  put(SOURCE, DROPPED);
  assert.equal(await readInvariantDropRefusal(repo.dir, base), refusal);
  // An invariant the PR itself added is not main-held: a later round may reword it.
  put(SOURCE, BEFORE + "// INVARIANT pr-own: added by this PR\n");
  repo.git("commit", "-q", "-am", "the PR adds its own invariant");
  const own = repo.git("rev-parse", "HEAD");
  put(SOURCE, BEFORE + "// INVARIANT pr-own: reworded by a later round\n");
  assert.equal(await readInvariantDropRefusal(repo.dir, own), undefined, "a PR-added invariant may be reworded");
  repo.git("checkout", "-q", "--", SOURCE);
  // Main itself drops the line and the round merges main: the drop is main's, not the round's.
  repo.git("checkout", "-q", "main");
  put(SOURCE, DROPPED);
  repo.git("commit", "-q", "-am", "main retires the invariant");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-edit", "-X", "theirs", "main");
  assert.equal(await readInvariantDropRefusal(repo.dir, own, "HEAD"), undefined, "a merge of main's own drop lands");
  assert.deepEqual(droppedInvariants([{ path: SOURCE, start: BEFORE, after: DROPPED }]), [], "no main version, nothing main-held");
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  put(SOURCE, "");
  assert.equal(await readInvariantDropRefusal(repo.dir, own), undefined, "a worktree without origin/main refuses nothing");
});

test("W1-T15496: an unreadable worktree pointer refuses nothing, and any other git failure is thrown", async (t) => {
  const { repo, base } = seeded(t, "invariant-git-failure");
  // POSITIVE CONTROL: the same repo reads a real drop before the failure cases.
  writeFileSync(join(repo.dir, SOURCE), DROPPED);
  assert.equal(await readInvariantDropRefusal(repo.dir, base), refusal);
  await assert.rejects(readInvariantDropRefusal(repo.dir, "0".repeat(40)), /0{40}/, "an unknown base is not read as no drop");
  const pointerless = join(repo.dir, "pointerless");
  mkdirSync(join(pointerless, "src"), { recursive: true });
  writeFileSync(join(pointerless, SOURCE), DROPPED);
  assert.equal(await readInvariantDropRefusal(pointerless, base), undefined, "a worktree with no .git entry is left to the push guards");
});

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the scope stays guarded", proof: "grep: fixture", met, reason: "scope", proof_exec: "not_executable" }] };
}

/** One fix rung through the real runFixRung: the worker writes `after` (and commits it itself for `worker`). */
async function fixRung(t: TestContext, kind: "harness" | "worker", after: string) {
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
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  await runFixRung({
    taskId: TASK, runId: "invariant-drop-run", task: { id: TASK, title: "answer the finding", files: [SOURCE] },
    prUrl: "https://github.com/craigoley/remudero/pull/21339", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind === "harness" } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review(base, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args: SpawnWorkerArgs) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) {
          put(SOURCE, after);
          if (kind === "worker") {
            repo.git("add", "--", SOURCE);
            repo.git("commit", "-m", "fix(review): answer the finding");
          }
        }
        return {
          sessionId: "invariant-drop-session", provider: "claude", costUsd: 1, numTurns: 1,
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
      say: () => {}, account: (result: WorkerResult) => result,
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
  return { rows, prompts, pushes, harnessCommits };
}

test("W1-T15496 criterion 1: both commit ownership modes refuse the drop and tell the next strike to keep the invariant", async (t) => {
  for (const kind of ["harness", "worker"] as const) {
    const run = await fixRung(t, kind, DROPPED);
    assert.deepEqual(run.pushes, [], kind);
    assert.deepEqual(run.harnessCommits, [], kind);
    const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
    assert.ok(refusals.length >= 1, `${kind}: ${JSON.stringify(run.rows.map((row) => row.step))}`);
    for (const row of refusals) assert.equal(row.reason, refusal, kind);
    assert.ok(run.prompts[1]?.includes(refusal), kind);
    assert.match(run.prompts[1]!, /never delete or rewrite a line stating an INVARIANT that origin\/main holds/);
  }
});

test("W1-T15496 criterion 2: a fix round that keeps the invariant commits and pushes as before", async (t) => {
  const kept = await fixRung(t, "harness", KEPT);
  assert.equal(kept.harnessCommits.length, 1);
  assert.deepEqual(kept.pushes, kept.harnessCommits);
  assert.equal(kept.rows.some((row) => row.step === "fix.commit_refused"), false);
});
