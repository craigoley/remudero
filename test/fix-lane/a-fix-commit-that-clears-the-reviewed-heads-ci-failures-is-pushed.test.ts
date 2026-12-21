import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, workerAcceptanceProofSpawner } from "#src/cli/commands/fix.js";
import { BASE_REPRODUCTION_MAX_FILES } from "#src/lib/base-reproduction.js";
import { buildBaseProofDirAsync } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import { ciRedCriteria } from "#src/lib/fix-reproduction-check.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type CiFailures = Awaited<ReturnType<NonNullable<Run["deps"]["fetchCiFailures"]>>>;
const PR = "https://github.com/acme/remudero/pull/17241";
const TASK = "W1-T17241";
const TITLE = "new alerts key on the qualified id";
const FILE = "test/alerts.test.ts";
const SIBLING = "test/daemon/polls-alerts.test.ts";
const SOURCE = "src/alerts.txt";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

/** A test that passes while the source holds one of `values`. The values are seeded data, as on #22668: a round that
 *  changed the assertion itself is refused by the removed-assertion guard before any of this runs. */
const suite = (title: string, values: readonly string[]) => [
  'import { readFileSync } from "node:fs";',
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  `const seeded = ${JSON.stringify(values)};`,
  `test("${title}", () => assert.ok(seeded.includes(readFileSync("${SOURCE}", "utf8"))));`,
  "",
].join("\n");

/** A red shard as the CI reader returns it: the failing test's own TAP block with its runner path. */
const shardRed = (...files: string[]): CiFailures => [{ name: "coverage-shard (16/16)", logTail: files.flatMap((file, i) => [
  `2026-12-17T11:20:0${i}.0000000Z not ok ${i + 1} - the poll escalates each alert once`, "  ---",
  `  location: '/home/runner/work/remudero/remudero/${file}:183:1'`, "  failureType: 'testCodeFailure'", "  ...",
]).join("\n") }];

interface Options {
  /** What CI reads at the reviewed head: failures, a failed read, or no reader at all. */
  ci?: CiFailures | Error | "absent";
  /** Source values the criterion's test passes on. The reviewed head's is always one, so it never went red. */
  criterionPasses?: readonly string[];
  /** Source values the sibling suite passes on after the round. */
  siblingPasses?: readonly string[];
  siblingCannotRun?: boolean;
  /** The first turn answers NEEDS_SCOPE for a workflow edit, so its in-scope edits go through the scope-repair push. */
  scopeRepair?: boolean;
  /** The follow-up turn commits nothing and refuses. */
  followUpRefuses?: boolean;
}

function fixture(t: TestContext, options: Options = {}) {
  const repo = gitRepo({ scope: t, branch: `run-${TASK}-1` });
  // The scope repair runs its own `git commit-tree`, and a CI runner has no identity to lend it.
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const commit = (subject: string) => {
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
    return repo.git("rev-parse", "HEAD");
  };
  const linkDeps = (cwd: string) => symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"), "dir");
  put(".gitignore", "node_modules\nstate/\n");
  put("test/setup/tmp-hygiene.ts", "");
  put(SOURCE, "base");
  put(FILE, suite(TITLE, options.criterionPasses ?? ["reviewed", "fixed"]));
  put(SIBLING, suite("the poll escalates each alert once", ["base"]));
  repo.git("update-ref", "refs/remotes/origin/main", commit("test: base"));
  put(SOURCE, "reviewed");
  const reviewed = commit("fix: qualify the alert id");
  linkDeps(repo.dir);

  const criterion: CriterionVerdict = { claim: TITLE, proof: `grep: ${TITLE} in ${FILE}`, met: false, proof_exec: "executed_pass",
    reason: "proof passes — NOTE: reviewer judged the proof non-responsive (semantic downgrade): the daemon suite now fails" };
  const review = (state: "success" | "failure", headSha: string): Run["initialReview"] => ({
    state, criteria: [{ ...criterion, met: state === "success" }], summary: state, headSha,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
  });
  const worker = {
    sessionId: "same-session", subtype: "success", costUsd: 0, numTurns: 1,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(alerts): seed the qualified id",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  } satisfies WorkerResult;
  const rows: Array<Record<string, unknown>> = [];
  const commits: string[] = [];
  const pushed: string[] = [];
  const ciReads: Array<string | undefined> = [];
  let turns = 0;
  const run: Run = {
    taskId: TASK, task: { id: TASK, title: TITLE, files: [SOURCE, FILE, SIBLING], acceptance: [criterion] },
    runId: "ci-red-fixture", prUrl: PR, branch: `run-${TASK}-1`, worktreePath: repo.dir,
    initialSessionId: "initial-session", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 1, initialReview: review("failure", reviewed),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    buildReproductionTree: async (criteria, cwd, deps) => {
      const tree = await buildBaseProofDirAsync(criteria, cwd, deps);
      if (tree.baseIsCheckout) linkDeps(tree.baseCheckoutDir!);
      return tree;
    },
    workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain") }),
      spawn: async (command, args, cwd, timeout) => {
        if (options.siblingCannotRun && args.includes(SIBLING)) throw new Error("runner unavailable");
        return workerAcceptanceProofSpawner(command, args, cwd, timeout);
      },
    },
    deps: {
      spawn: async () => {
        turns += 1;
        if (turns > 1 && options.followUpRefuses) return { ...worker, text: "REPORT\nFIX_OUTCOME: NEEDS_SCOPE src/other.ts" };
        put(SOURCE, "fixed");
        put(SIBLING, suite("the poll escalates each alert once", options.siblingPasses ?? ["base", "fixed"]));
        put("round.txt", String(turns));
        if (options.scopeRepair) {
          put(".github/workflows/ci.yml", "on: push\n");
          return { ...worker, text: "REPORT\nFIX_OUTCOME: NEEDS_SCOPE .github/workflows/ci.yml" };
        }
        commits.push(commit(`fix: repair turn ${turns}`));
        return worker;
      },
      ...(options.scopeRepair ? {
        harnessCommitForShellLessWorker: (input: Parameters<NonNullable<Run["deps"]["harnessCommitForShellLessWorker"]>>[0]) => {
          if (input.branch === undefined || input.priorHeadSha === undefined) return input.commitCount;
          repo.git("add", "-A");
          const sha = repo.git("commit-tree", repo.git("write-tree"), "-p", input.priorHeadSha, "-m", "fix(alerts): in-scope repair");
          repo.git("update-ref", `refs/heads/${input.branch}`, sha);
          commits.push(sha);
          input.onCommit?.(sha);
          return 1;
        },
      } : {}),
      ...(options.ci === "absent" ? {} : { fetchCiFailures: async (_url: string, sha?: string) => {
        ciReads.push(sha);
        if (options.ci instanceof Error) throw options.ci;
        return (options.ci as CiFailures | undefined) ?? shardRed(SIBLING);
      } }),
      push: (_cwd, _branch, sha) => { pushed.push(sha!); },
      fixProgressJudge: async (input) => input.rounds.length === 0 ? { verdict: "continue", reason: "try the review" }
        : { verdict: "escalate", loop: "no reproduction", reason: "the criterion's test never failed" },
      waitForCiGreen: async () => "green",
      runReview: async () => review("success", pushed[0] ?? reviewed),
      fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => [SOURCE, FILE, SIBLING],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readHeadShaForProvenance: () => pushed[0],
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: TASK, pr_number: 17241, ...fields }),
      say: () => {}, account: (result) => result,
    },
  };
  return { reviewed, commits, pushed, ciReads, rows,
    checks: () => rows.filter((row) => row.step === "fix.reproduction_check"),
    done: () => rows.filter((row) => row.step === "fix.done"),
    execute: () => runFixRung(run, fixCommandHost()) };
}

test("W1-T17241 criterion 1: a commit that clears the CI failures of the reviewed head is pushed", async (t) => {
  const f = fixture(t);
  const result = await f.execute();
  assert.equal(result.outcome, "fixed", result.reason);
  // The worker was asked for a reproduction first, and the criterion's own test really could not show one.
  assert.deepEqual(f.checks().slice(0, 2).map(({ state, criteria }) => ({ state, criteria })), [0, 1].map(() => ({
    state: "not-reproduced", criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "pass", base: "fail" }] })));
  assert.deepEqual(f.pushed, [f.commits[1]]);
  assert.equal(f.done().some((row) => row.fix_outcome === "NEEDS_REPRODUCTION"), false);
});

test("W1-T17241 criterion 1: a follow-up turn that refuses leaves the measured commit its own FIXED outcome", async (t) => {
  const f = fixture(t, { followUpRefuses: true });
  const result = await f.execute();
  assert.equal(result.outcome, "fixed", result.reason);
  assert.deepEqual(f.pushed, [f.commits[0]]);
  assert.deepEqual(f.done().map((row) => row.fix_outcome), ["FIXED"]);
});

test("W1-T17241 criterion 1: a scope repair that clears the CI failures is pushed", async (t) => {
  const f = fixture(t, { scopeRepair: true });
  await f.execute();
  // The harness recommits the in-scope edits alone, and that commit is the one measured and pushed.
  assert.deepEqual(f.pushed, [f.checks()[1]?.head_sha]);
  assert.deepEqual(f.checks().map(({ state, site }) => ({ state, site })), [
    { state: "not-reproduced", site: "scope-repair" }, { state: "ci-red-cleared", site: "scope-repair" }]);

  const held = fixture(t, { scopeRepair: true, siblingPasses: ["base"] });
  await held.execute();
  assert.deepEqual(held.pushed, []);
});

test("W1-T17241 criterion 2: the row names the reviewed head and each CI-failed file's result", async (t) => {
  const f = fixture(t);
  await f.execute();
  const row = f.checks().at(-1)!;
  assert.deepEqual({ state: row.state, head: row.head_sha, reviewed: row.reviewed_head_sha, files: row.ci_red_files },
    { state: "ci-red-cleared", head: f.commits[1], reviewed: f.reviewed, files: [{ file: SIBLING, head: "pass" }] });
  assert.equal(typeof row.duration_ms, "number");
  assert.deepEqual(f.ciReads, [f.reviewed], "CI is read once, at the reviewed head");
});

test("W1-T17241 criterion 3: without CI evidence that the commit cleared, nothing is pushed", async (t) => {
  const held: Array<[string, Options, Array<{ file: string; head: string }> | undefined]> = [
    ["CI names no failed test file", { ci: [{ name: "lint", logTail: "src/alerts.ts: unused import" }] }, undefined],
    ["CI has no failure", { ci: [] }, undefined],
    ["the read fails", { ci: new Error("API rate limit exceeded") }, undefined],
    ["there is no reader", { ci: "absent" }, undefined],
    ["the named file still fails", { siblingPasses: ["base"] }, [{ file: SIBLING, head: "fail" }]],
    ["one of two named files still fails", { ci: shardRed(FILE, SIBLING), siblingPasses: ["base"] },
      [{ file: FILE, head: "pass" }, { file: SIBLING, head: "fail" }]],
    ["the named file cannot run", { siblingCannotRun: true }, [{ file: SIBLING, head: "unknown" }]],
    ["the criterion's test fails at the round head", { criterionPasses: ["reviewed"] }, undefined],
    ["the criterion's test passes on the merge base", { criterionPasses: ["base", "reviewed", "fixed"] }, undefined],
  ];
  for (const [name, options, files] of held) {
    const f = fixture(t, options);
    const result = await f.execute();
    assert.equal(result.outcome, "escalated", `${name}: ${result.reason}`);
    assert.deepEqual(f.pushed, [], name);
    assert.deepEqual(f.done().map((row) => row.fix_outcome), ["NEEDS_REPRODUCTION"], name);
    assert.equal(f.checks().some((row) => row.state === "ci-red-cleared"), false, name);
    assert.deepEqual(f.checks().find((row) => row.state === "ci-red-remains")?.ci_red_files, files, name);
    assert.equal(f.checks().find((row) => row.state === "ci-red-unread")?.reason,
      options.ci instanceof Error ? "Error: API rate limit exceeded" : undefined, name);
  }
  const many = Array.from({ length: BASE_REPRODUCTION_MAX_FILES + 1 }, (_, i) => `test/suite-${i}.test.ts`);
  assert.deepEqual(ciRedCriteria(many.map((file) => shardRed(file)[0]!)), [], "more files than the cap is no evidence");
  assert.equal(ciRedCriteria(many.slice(1).map((file) => shardRed(file)[0]!)).length, BASE_REPRODUCTION_MAX_FILES);
});
