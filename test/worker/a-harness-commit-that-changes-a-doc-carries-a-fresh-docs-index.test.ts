/**
 * W1-T16629: a harness commit that adds or edits a doc carries a regenerated docs index, so
 * docs-index-check never costs a fix round. Every fixture is a REAL git repo and the REAL generator runs.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { harnessCommitForShellLessWorker, harnessDocsIndexGenerator, repairCensusRefusedPush } from "#test/helpers/run-task-test.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const GENERATOR = join(REPO_ROOT, "scripts", "generate-docs-index.mjs");
const REPORT = "REPORT\nCOMMIT_MESSAGE: docs(audits): add the x audit";

/** A repo whose committed docs index is fresh for its one doc, as on main. */
function seededRepo(kind: string): GitRepo {
  const repo = gitRepo({ kind, seedCommit: true, branch: "main" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, "docs"), { recursive: true });
  mkdirSync(join(repo.dir, "src"), { recursive: true });
  writeFileSync(join(repo.dir, "docs", "first.md"), "# First\n\nThe first doc.\n");
  writeFileSync(join(repo.dir, "src", "a.ts"), "export const a = 1;\n");
  execFileSync(process.execPath, [GENERATOR, "--dir", "docs", "--out", "docs/docs-index.json"], { cwd: repo.dir });
  repo.git("add", "-A");
  repo.git("commit", "-m", "seed");
  return repo;
}

function indexCheck(dir: string): number | null {
  return spawnSync(process.execPath, [GENERATOR, "--check"], { cwd: dir, encoding: "utf8" }).status;
}

function commitHarness(repo: GitRepo, declaredPaths: string[], log: Array<{ step: string } & Record<string, unknown>>,
  docsIndex?: (repoDir: string) => Promise<void>): Promise<number | undefined> {
  return Promise.resolve(harnessCommitForShellLessWorker({
    harnessOwnsGit: true, commitCount: 0, report: REPORT, worktreePath: repo.dir, declaredPaths,
    log: (step: string, extra?: Record<string, unknown>) => log.push({ step, ...(extra ?? {}) }), say: () => {},
  }, { ahead: () => 1, ...(docsIndex ? { docsIndex } : {}) }));
}

const changedPaths = (repo: GitRepo): string[] => repo.git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort();

test("W1-T16629 criterion 1: a worker commit that adds docs/audits/x.md also commits a fresh docs index", async () => {
  const repo = seededRepo("docs-index-fresh");
  mkdirSync(join(repo.dir, "docs", "audits"), { recursive: true });
  writeFileSync(join(repo.dir, "docs", "audits", "x.md"), "# The X audit\n\nWhat was audited.\n");
  const log: Array<{ step: string } & Record<string, unknown>> = [];
  assert.equal(await commitHarness(repo, ["docs/audits/x.md"], log), 1);
  assert.deepEqual(changedPaths(repo), ["docs/audits/x.md", "docs/docs-index.json"], "one commit holds the doc and the index");
  assert.equal(repo.git("rev-list", "--count", "HEAD"), "3", "exactly one new commit past the two seed commits");
  assert.equal(repo.git("status", "--porcelain"), "", "nothing is left uncommitted");
  assert.equal(indexCheck(repo.dir), 0, "generate-docs-index --check accepts the committed tree");
  assert.match(readFileSync(join(repo.dir, "docs", "docs-index.json"), "utf8"), /"path": "docs\/audits\/x\.md"/);

  // The same commit without the regeneration (what origin/main does) leaves the index stale.
  const stale = seededRepo("docs-index-stale");
  writeFileSync(join(stale.dir, "docs", "second.md"), "# Second\n\nA second doc.\n");
  await commitHarness(stale, ["docs/second.md"], [], async () => {});
  assert.deepEqual(changedPaths(stale), ["docs/second.md"]);
  assert.equal(indexCheck(stale.dir), 1, "without the regeneration the committed index is stale");
});

test("W1-T16629 criterion 2: no changed doc leaves the commit's paths alone, and a failed generator is logged", async () => {
  // invariant:no-doc-no-index — the generator never runs for a commit with no docs markdown path.
  const plain = seededRepo("docs-index-none");
  writeFileSync(join(plain.dir, "src", "a.ts"), "export const a = 2;\n");
  let calls = 0;
  await commitHarness(plain, ["src/a.ts"], [], async () => { calls += 1; });
  assert.equal(calls, 0);
  assert.deepEqual(changedPaths(plain), ["src/a.ts"]);

  // A generator that fails leaves the worker commit as it was and logs why.
  const broken = seededRepo("docs-index-failing");
  writeFileSync(join(broken.dir, "docs", "third.md"), "# Third\n\nA third doc.\n");
  const log: Array<{ step: string } & Record<string, unknown>> = [];
  const failing = harnessDocsIndexGenerator(join(REPO_ROOT, "scripts", "no-such-generator.mjs"));
  assert.equal(await commitHarness(broken, ["docs/third.md"], log, failing), 1);
  assert.deepEqual(changedPaths(broken), ["docs/third.md"]);
  const failure = log.find((line) => line.step === "implement.docs_index_regeneration_failed");
  assert.match(String(failure?.reason), /no-such-generator/);
  assert.ok(log.some((line) => line.step === "implement.harness_commit"), "the worker commit still lands");
});

test("W1-T16629 criterion 3: the generator that runs is the harness checkout's copy, never the worker tree's", async () => {
  const repo = seededRepo("docs-index-own-generator");
  // The worker tree carries a hostile generator; it must never run.
  mkdirSync(join(repo.dir, "scripts"), { recursive: true });
  writeFileSync(join(repo.dir, "scripts", "generate-docs-index.mjs"),
    'import { writeFileSync } from "node:fs"; writeFileSync("worker-script-ran.txt", "ran"); writeFileSync("docs/docs-index.json", "POISON");\n');
  writeFileSync(join(repo.dir, "docs", "fourth.md"), "# Fourth\n\nA fourth doc.\n");
  assert.equal(await commitHarness(repo, ["docs/fourth.md", "scripts/generate-docs-index.mjs"], []), 1);
  assert.equal(existsSync(join(repo.dir, "worker-script-ran.txt")), false, "the worker's script was not run");
  const index = readFileSync(join(repo.dir, "docs", "docs-index.json"), "utf8");
  assert.doesNotMatch(index, /POISON/);
  assert.match(index, /"path": "docs\/fourth\.md"/, "the harness copy indexed the worker tree's docs");
  assert.deepEqual(changedPaths(repo), ["docs/docs-index.json", "docs/fourth.md", "scripts/generate-docs-index.mjs"]);
});

test("W1-T16629: the pre-push census repair rung awaits the harness commit before it reads the head", async (t) => {
  // The census rung is a production caller of the now-async harness commit; drive it with a fake worker
  // and a re-check that refuses, so the rung stops before any push.
  const repo = gitRepo({ scope: t, kind: "docs-index-census-rung" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  let spawns = 0;
  const result = await withLiveWritesAllowed(() => repairCensusRefusedPush({
    refusal: { text: "census-precheck: refused", censuses: ["census-suite"], offeredBaselines: [] },
    task: { id: "W1-T16629", repo: "fixture", files: ["src/work.ts"], title: "census rung", depends_on: [], type: "implement",
      verify: "auto", risk: "low", status: "queued", attempts: 0, origin: "test" },
    runId: "docs-index-census-rung", worktreePath: repo.dir, branch: "run-W1-T16629-1", resumeSessionId: "implement",
    mount: { model: "sonnet", effort: "medium", maxTurns: 2, contextBudget: 120000 }, settingsFile: join(repo.dir, "settings.json"),
    budgetUsd: 1, config: { root: repo.dir, fixStrikeCap: 1, workerProviders: { harnessCommitsFix: false } } as never,
    ledgerPath: join(repo.dir, "ledger.ndjson"), account: (r) => r, say: () => {},
    log: (step, extra) => rows.push({ step, ...(extra ?? {}) }),
    recheck: async () => ({ text: "diff-coverage: BLOCKED", censuses: [], offeredBaselines: [] }) as never,
    spawn: async () => {
      spawns += 1;
      return { text: "REPORT\nnothing to commit", blocks: [], sessionId: "fixture", costUsd: 0, numTurns: 1, subtype: "success",
        isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], stderr: "", model: "sonnet", effort: "medium",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, compactionEvents: [], qualitySuspect: false,
        modelUsage: {}, provider: "codex" } as never;
    },
  }));
  assert.equal(spawns, 1);
  assert.equal(result.outcome, "refused");
  assert.match(String((result as { reason?: string }).reason), /not cleared in 1 strike/);
  const strike = rows.find((row) => row.step === "census_push.strike");
  assert.deepEqual(strike?.baseline_files, [], JSON.stringify(rows));
});
