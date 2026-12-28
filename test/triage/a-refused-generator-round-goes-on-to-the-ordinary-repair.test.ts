import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { captureWorktreeSnapshotViaGit, commitGeneratorOutputViaGit, runFixRung } from "#test/helpers/run-task-test.js";

const TASK = "W1-T19543";
const BRANCH = `run-${TASK}-1`;
const DECLARED = "src/declared.ts";
const TRACKED = "config/generated.yaml";
const CREATED = "config/new page.md";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function put(repo: GitRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

function seed(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, branch: BRANCH });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  put(repo, DECLARED, "base\n");
  put(repo, TRACKED, "state: old\n");
  repo.git("add", "--", DECLARED, TRACKED);
  repo.git("commit", "-m", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return repo;
}

/** One sweep-dispatched round on a red check whose generator writes outside the task's files. */
async function refusedRound(repo: GitRepo, afterRefusal?: () => void) {
  const head = repo.git("rev-parse", "HEAD");
  // The sweep hands over a clean tree. A carried edit belongs to a later round, which has no birth check.
  const clean = repo.git("status", "--porcelain") === "";
  const birth = clean ? { birthWorktreeSnapshot: captureWorktreeSnapshotViaGit(repo.dir) } : {};
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const workerReached = new Error("ordinary worker reached");
  let statusAtWorker: string | undefined;
  await runFixRung({
    taskId: TASK, runId: "refused-generator", task: { id: TASK, title: "change the declared file", files: [DECLARED] },
    prUrl: "https://github.com/craigoley/remudero/pull/1", branch: BRANCH, worktreePath: repo.dir,
    initialSessionId: "", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 10, strikeCap: 1, ...birth,
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    initialReview: { state: "failure", criteria: [], testTheater: false, summary: "ci-log dispatch", floorDegraded: false,
      capped: false, keywordOnly: false, planOnly: false, headSha: head, reviewerOutcome: "sweep-reconstructed-ci-log" },
    ciFailures: [{ name: "ci-shard (5/8)", logTail: "Run 'npm run widget-index' and commit the result." }],
    requiredContexts: ["ci-gate"],
    deps: {
      spawn: async () => {
        statusAtWorker = repo.git("status", "--porcelain", "--untracked-files=all");
        throw workerReached;
      },
      runReview: async () => assert.fail("the round should use CI"),
      waitForCiGreen: async () => "green",
      fetchCiFailures: async () => [],
      fetchPrDiffFiles: async () => [DECLARED],
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readRemoteBranchHead: async () => head,
      push: () => assert.fail("a refused round pushes nothing"),
      captureWorktreeSnapshot: captureWorktreeSnapshotViaGit,
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "ledger.ndjson"),
      ledgerLines: () => [],
      log: (step, extra) => rows.push({ step, extra }),
      say: () => {}, account: (result) => result,
      packageScripts: { "widget-index": "node scripts/a.mjs", "widget-index:check": "node scripts/a.mjs --check" },
      runGeneratorScript: async (script) => {
        if (script === "widget-index") {
          put(repo, TRACKED, "state: new\n");
          put(repo, CREATED, "generated\n");
        }
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: (opts) => {
        try {
          return commitGeneratorOutputViaGit(opts);
        } catch (error) {
          afterRefusal?.();
          throw error;
        }
      },
    },
  }).catch((error: unknown) => {
    if (error !== workerReached) throw error;
  });
  return { rows, statusAtWorker, refusals: rows.filter(({ step }) => step === "fix.commit_refused") };
}

test("W1-T19543 criterion 1: after a refused generator commit the same round reaches the ordinary worker", async (t) => {
  const repo = seed(t);
  const { rows, statusAtWorker, refusals } = await refusedRound(repo);
  assert.deepEqual(rows.filter(({ step }) => step === "fix.stood_down"), []);
  assert.equal(statusAtWorker, "");
  assert.equal(refusals.length, 1);
  assert.match(String(refusals[0]?.extra?.reason), /outside the declared scope/);
  assert.deepEqual([...(refusals[0]?.extra?.discarded_paths as string[])].sort(), [CREATED, TRACKED].sort());
  assert.equal(readFileSync(join(repo.dir, TRACKED), "utf8"), "state: old\n");
});

test("W1-T19543 criterion 2: an edit that was there before the generator ran is kept", async (t) => {
  const repo = seed(t);
  put(repo, DECLARED, "carried edit\n");
  const { refusals } = await refusedRound(repo);
  assert.deepEqual([...(refusals[0]?.extra?.discarded_paths as string[])].sort(), [CREATED, TRACKED].sort());
  assert.equal(readFileSync(join(repo.dir, DECLARED), "utf8"), "carried edit\n");
  assert.equal(repo.git("status", "--porcelain", "--untracked-files=all"), `M ${DECLARED}`);
});

test("W1-T19543 criterion 3: output that can't be put back is named in the refusal row", async (t) => {
  const repo = seed(t);
  const { refusals } = await refusedRound(repo, () => writeFileSync(join(repo.dir, ".git", "index.lock"), ""));
  assert.equal(refusals.length, 1);
  assert.match(String(refusals[0]?.extra?.discard_error), /index\.lock/);
  assert.equal(refusals[0]?.extra?.discarded_paths, undefined);
});
