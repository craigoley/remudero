/**
 * W1-T15466: a fix-lane conflict round that resolves every hunk to main's side would leave the pull
 * request changing no file. Every fixture is real git: a bare origin, a branch cut from main, and main
 * advanced on origin afterwards, driven through the real shell-less merge start and harness commit.
 */
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import { judgeResolutionKeepsThePr, RESOLUTION_EMPTIED_DIFF_REASON } from "#src/lib/fix-fence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;

const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const TASK_ID = "W1-T15466X";
const BRANCH = "run-W1-T15466X-1";
const A = "a.txt";
const B = "b.txt";
const FILES = [A, B];

interface Fixture {
  wt: GitRepo;
  root: string;
  /** The PR's head before the round. */
  prHead: string;
}

/** `branch` is the PR's own edits, one commit each; `main` is what lands on origin after the branch was cut. */
function fixture(kind: string, branch: Record<string, string>[], main: Record<string, string>): Fixture {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15466-${kind}-`));
  const origin = gitRepo({ kind: `w1t15466-${kind}-origin`, bare: true });
  const author = gitRepo({ kind: `w1t15466-${kind}-author`, seedCommit: true });
  const commit = (repo: GitRepo, files: Record<string, string>, subject: string) => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo.dir, path), text);
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
  };
  commit(author, { [A]: "base\n", [B]: "base\n" }, "seed");
  author.git("remote", "add", "origin", origin.dir);
  author.git("push", "-q", "origin", "main");

  const wt = gitRepo({ kind: `w1t15466-${kind}-wt`, cloneFrom: origin.dir });
  // The code under test shells git without the fixture's env.
  wt.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  wt.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  wt.git("checkout", "-q", "-b", BRANCH);
  for (const files of branch) commit(wt, files, "branch change");

  commit(author, main, "main moves");
  author.git("push", "-q", "origin", "main");
  return { wt, root, prHead: wt.git("rev-parse", "HEAD") };
}

function worker(): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 1, numTurns: 2,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(merge): merge origin/main into the branch",
    blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  };
}

function review(state: "success" | "failure", headSha: string): Run["initialReview"] {
  return {
    state, criteria: [{ claim: "the merge state resolves", proof: "proof", met: state === "success", reason: "dirty",
      proof_exec: "not_executable" }], testTheater: false, summary: state, floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "success",
  } as Run["initialReview"];
}

/** One rung over the fixture; `resolution` is what the worker leaves in the working tree. */
async function round(f: Fixture, resolution: Record<string, string>, overrides: { conflict?: boolean; run?: Partial<Run>; deps?: Partial<Run["deps"]> } = {}) {
  const rows: Row[] = [];
  const pushes: Array<string | undefined> = [];
  const issues: string[] = [];
  const run: Run = {
    taskId: TASK_ID, runId: `${TASK_ID}-run`, task: { id: TASK_ID, title: "merge main", files: FILES },
    prUrl: "https://github.com/acme/remudero/pull/15466", branch: BRANCH, worktreePath: f.wt.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(f.root, "settings.json"),
    config: { root: f.root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review("failure", f.prHead),
    ...(overrides.conflict === false ? {} : {
      mergeConflict: { files: [{ path: A, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" },
    }),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: f.root, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    ...overrides.run,
    deps: {
      spawn: async () => {
        for (const [path, text] of Object.entries(resolution)) writeFileSync(join(f.wt.dir, path), text);
        return worker();
      },
      waitForCiGreen: async () => "green" as const,
      runReview: async () => review("success", f.wt.git("rev-parse", "HEAD")),
      fetchPrBody: async () => "REPORT",
      push: (_worktree: string, _branch: string, sha?: string) => { pushes.push(sha); },
      issues: {
        create: (title: string) => { issues.push(title); return "https://github.com/acme/remudero/issues/1"; },
        listOpen: () => [],
        comment: () => {},
      },
      ledgerPath: join(f.root, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, task_id: TASK_ID, ...(extra ?? {}) }),
      say: () => {},
      account: (r: WorkerResult) => r,
      readHeadShaForProvenance: () => f.wt.git("rev-parse", "HEAD"),
      ...overrides.deps,
    } as Run["deps"],
  };
  const outcome = await runFixRung(run);
  return { outcome, rows, pushes, issues };
}

const refusals = (rows: Row[]) => rows.filter((r) => r.step === "fix.commit_refused");
const judge = (f: Fixture, nextHead: string) =>
  judgeResolutionKeepsThePr(async (args) => f.wt.git(...args), { priorHead: f.prHead, nextHead });

test("W1-T15466 criterion 1: a resolution that leaves no changed file is refused before push and escalated", async () => {
  const f = fixture("emptied", [{ [A]: "ours\n" }], { [A]: "theirs\n" });

  const r = await round(f, { [A]: "theirs\n" });

  assert.deepEqual(r.pushes, [], "nothing is pushed");
  const refused = refusals(r.rows);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.reason, RESOLUTION_EMPTIED_DIFF_REASON);
  assert.equal(refused[0]!.head_sha, f.prHead);
  assert.equal(refused[0]!.candidate_head_sha, f.wt.git("rev-parse", "HEAD"));
  assert.deepEqual(refused[0]!.emptied_files, [A], "the row names the emptied diff");
  assert.equal(refused[0]!.emptied_file_count, 1);
  assert.equal(r.outcome.outcome, "escalated");
  assert.equal(r.outcome.reason, RESOLUTION_EMPTIED_DIFF_REASON);
  assert.equal(r.issues.length, 1);
  assert.equal(r.rows.find((row) => row.step === "fix.done")?.subtype, "commit_refused");
  assert.ok(r.rows.some((row) => row.step === "fix.exhausted" && row.reason === RESOLUTION_EMPTIED_DIFF_REASON));
});

test("W1-T15466 criterion 2: a resolution that keeps one of the PR's changes is pushed", async () => {
  const f = fixture("kept", [{ [A]: "ours\n", [B]: "ours\n" }], { [A]: "theirs\n" });

  const r = await round(f, { [A]: "theirs\n" });

  const head = f.wt.git("rev-parse", "HEAD");
  assert.deepEqual(r.pushes, [head]);
  assert.deepEqual(refusals(r.rows), []);
  assert.deepEqual(r.issues, []);
  assert.equal(r.outcome.outcome, "fixed");
  assert.deepEqual(await judge(f, head), { kind: "kept" });
});

test("W1-T15466 criterion 2: a conflict round on an already-empty PR diff is pushed", async () => {
  const f = fixture("already-empty", [{ [A]: "ours\n" }, { [A]: "base\n" }], { [B]: "main\n" });

  const r = await round(f, {});

  const head = f.wt.git("rev-parse", "HEAD");
  assert.notEqual(head, f.prHead, "the round committed the merge");
  assert.deepEqual(r.pushes, [head]);
  assert.deepEqual(refusals(r.rows), []);
  assert.deepEqual(await judge(f, head), { kind: "kept" });
});

test("W1-T15466 criterion 3: no round, conflict or not, pushes a head that empties a non-empty PR diff", async () => {
  // A review-mode round whose worker puts main's content back: no merge is involved.
  const f = fixture("revert", [{ [A]: "ours\n" }], { [B]: "main\n" });

  const r = await round(f, { [A]: "base\n" }, { conflict: false });

  assert.deepEqual(r.pushes, []);
  assert.equal(refusals(r.rows)[0]?.reason, RESOLUTION_EMPTIED_DIFF_REASON);
  assert.equal(r.outcome.outcome, "escalated");
});

test("W1-T15466 criterion 3: a generator push that would empty the PR diff is refused too", async () => {
  const f = fixture("generator", [{ [A]: "stale output\n" }], { [B]: "main\n" });

  const r = await round(f, {}, {
    conflict: false,
    run: { ciFailures: [{ name: "docs-index-check", logTail: "Run 'npm run docs-index' and commit the result." }] },
    deps: {
      packageScripts: { "docs-index": "node gen.mjs", "docs-index:check": "node gen.mjs --check" },
      runGeneratorScript: async (script: string) => {
        if (script.endsWith(":check")) return { status: 0, stdout: "", stderr: "" };
        writeFileSync(join(f.wt.dir, A), "base\n");
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: ({ message }: { cwd: string; message: string }) => {
        f.wt.git("commit", "-qam", message);
        return { sha: f.wt.git("rev-parse", "HEAD"), changed: true };
      },
    },
  });

  assert.deepEqual(r.pushes, []);
  assert.equal(refusals(r.rows)[0]?.site, "rung.generator_fix");
  assert.equal(r.rows.find((row) => row.step === "fix.done")?.subtype, "commit_refused");
  assert.equal(r.outcome.reason, RESOLUTION_EMPTIED_DIFF_REASON);
});

test("W1-T15466 criterion 3: an unreadable diff is its own answer, named on the ledger and never read as emptied", async () => {
  const f = fixture("unread", [{ [A]: "ours\n" }], { [A]: "theirs\n" });

  // With no origin/main ref after the commit there is no merge base to compare against.
  const r = await round(f, { [A]: "theirs\n" }, {
    deps: {
      readLiveState: async () => {
        if (f.wt.git("rev-parse", "HEAD") !== f.prHead) f.wt.git("update-ref", "-d", "refs/remotes/origin/main");
        return { ok: false } as never;
      },
    },
  });

  const unread = r.rows.filter((row) => row.step === "fix.round_commits_read_error" && row.site === "rung.resolution_diff");
  assert.equal(unread.length, 1);
  assert.equal(r.pushes.length, 1);
  const verdict = await judge(f, f.wt.git("rev-parse", "HEAD"));
  assert.equal(verdict.kind, "unread");
});
