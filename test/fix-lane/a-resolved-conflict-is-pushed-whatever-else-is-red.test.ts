/** W1-T19460: on 2026-12-27 a repair worker resolved PR 24821's conflict, then reported BASE_RED for a census that is red on
 *  main too. The round ended there and the resolution was never pushed. Real git, through the real merge start and commit. */
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { decideFixOutcomeAction } from "#src/lib/fix-outcome.js";
import { makeTempDir } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = { step: string } & Record<string, unknown>;
const TASK = "W1-T19460X";
const BRANCH = `run-${TASK}-1`;
const FILE = "a.txt";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

/** One round on a branch and a main that both changed one line. The worker leaves `resolution`, or git's own markers. */
async function round(t: TestContext, report: string, options: { resolution?: string; conflict?: boolean } = {}) {
  const root = makeTempDir("t19460");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ kind: "t19460-origin", bare: true });
  const author = gitRepo({ kind: "t19460-author", seedCommit: true });
  const commit = (repo: GitRepo, text: string, subject: string): void => {
    writeFileSync(join(repo.dir, FILE), text);
    repo.git("add", "--", FILE);
    repo.git("commit", "-qm", subject);
  };
  commit(author, "base\n", "seed");
  author.git("remote", "add", "origin", origin.dir);
  author.git("push", "-q", "origin", "main");
  const wt = gitRepo({ kind: "t19460-wt", cloneFrom: origin.dir });
  for (const repo of [origin, author, wt]) t.after(() => repo.cleanup());
  wt.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  wt.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  wt.git("checkout", "-q", "-b", BRANCH);
  commit(wt, "ours\n", "branch change");
  commit(author, "theirs\n", "main moves");
  author.git("push", "-q", "origin", "main");
  const mainTip = author.git("rev-parse", "HEAD");

  const rows: Row[] = [];
  const pushes: Array<string | undefined> = [];
  const review = (state: "success" | "failure") => ({
    state, criteria: [{ claim: "the merge state resolves", proof: "proof", met: state === "success", reason: "dirty", proof_exec: "not_executable" }],
    testTheater: false, summary: state, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: wt.git("rev-parse", "HEAD"), reviewerOutcome: "success",
  }) as Run["initialReview"];
  const outcome = await runFixRung({
    taskId: TASK, runId: `${TASK}-run`, task: { id: TASK, title: "merge main", files: [FILE] },
    prUrl: "https://github.com/acme/remudero/pull/19460", branch: BRANCH, worktreePath: wt.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(root, "settings.json"),
    config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review("failure"),
    ...(options.conflict === false ? {} : { mergeConflict: { files: [{ path: FILE, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" } }),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: root, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "test" }),
    deps: {
      spawn: async () => {
        if (options.resolution !== undefined) writeFileSync(join(wt.dir, FILE), options.resolution);
        return {
          sessionId: "fix-session", costUsd: 1, numTurns: 2, text: `REPORT\n${report}`, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
        } satisfies WorkerResult;
      },
      waitForCiGreen: async () => "green", runReview: async () => review("success"), fetchPrBody: async () => "REPORT",
      push: (_worktree, _branch, sha) => { pushes.push(sha); },
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => rows.push({ step, task_id: TASK, ...extra }), say: () => {}, account: (r) => r,
      readHeadShaForProvenance: () => wt.git("rev-parse", "HEAD"), readMainTip: () => mainTip,
      reproduceFailingTestsOnMain: async () => [],
    },
  });
  return { outcome, rows, pushes, wt, mainTip };
}

const CLAIMS = ["BASE_RED — a census is red at origin/main too", "FLAKE"];
const MESSAGE = "COMMIT_MESSAGE: fix(merge): keep both changes";

test("W1-T19460 criterion 1: a resolved conflict is pushed when the worker reports a red that is not its own", async (t) => {
  for (const claim of CLAIMS) {
    const r = await round(t, `FIX_OUTCOME: ${claim}\n${MESSAGE}`, { resolution: "ours\ntheirs\n" });
    const head = r.wt.git("rev-parse", "HEAD");
    assert.deepEqual(r.pushes, [head], `${claim}: ${r.outcome.reason}`);
    assert.equal(r.outcome.outcome, "fixed");
    assert.equal(r.wt.git("show", `${head}:${FILE}`), "ours\ntheirs");
    assert.equal(r.wt.git("rev-parse", `${head}^2`), r.mainTip, "the push is the merge with main");
    assert.equal(r.rows.find((row) => row.step === "fix.done")?.fix_outcome, claim.split(" ")[0], "the row keeps what the worker said");
  }
});

test("W1-T19460 criterion 2: invariant:conflict-markers-are-never-pushed — an unresolved conflict is refused whatever the worker reports", async (t) => {
  for (const claim of ["FIXED", ...CLAIMS]) {
    const r = await round(t, `FIX_OUTCOME: ${claim}\n${MESSAGE}`);
    assert.deepEqual(r.pushes, [], claim);
    assert.notEqual(r.outcome.outcome, "fixed", claim);
  }
});

test("W1-T19460 criterion 3: invariant:other-rounds-still-verify-the-claim — outside a conflict round nothing is pushed on either report", async (t) => {
  const r = await round(t, `FIX_OUTCOME: ${CLAIMS[0]}\n${MESSAGE}`, { resolution: "repaired\n", conflict: false });
  assert.deepEqual(r.pushes, []);
  assert.equal(r.rows.find((row) => row.step === "fix.done")?.base_red_claim, "refuted");
  assert.deepEqual((["BASE_RED", "FLAKE"] as const).map((kind) => decideFixOutcomeAction({ kind }, { admitTests: true }).kind), ["verify-base", "rerun-once"]);
});
