import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { saveScopeAmendmentWork } from "#src/lib/proof-amendment.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900529";
const CONFLICTED = "src/conflicted.ts";
const SAVED = "src/saved.ts";
const lines = (first: string, last: string) => [first, ...Array.from({ length: 12 }, (_, i) => `// line ${i}`), last, ""].join("\n");
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

/** A pull request that conflicts with main, whose earlier round asked for SAVED and left its edit of it for this round. The
 *  amendment is merged, and main has changed SAVED too, so git starts no merge over an edited copy of it. */
async function fixture(t: TestContext, { harnessCommits = true } = {}) {
  const { dir } = ownedFixtureDir(t, "conflict-saved-work");
  const root = join(dir, "state-root");
  const worktree = join(dir, "repo");
  const { clone: repo } = originWithClone(worktree, { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [CONFLICTED]: "export const value = 1;\n", [SAVED]: lines("// base", "// base end"),
  } });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => writeFileSync(join(worktree, path), text);
  const commit = (subject: string) => { repo.git("commit", "--quiet", "-am", subject); return repo.git("rev-parse", "HEAD"); };
  const branch = `run-${taskId}-1`;
  repo.git("checkout", "--quiet", "-b", branch);
  put(CONFLICTED, "export const value = 2;\n");
  const head = commit("change the value");
  repo.git("checkout", "--quiet", "main");
  put(CONFLICTED, "export const value = 3;\n");
  put(SAVED, lines("// from main", "// base end"));
  const main = commit("change both files on main");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("checkout", "--quiet", branch);

  put(SAVED, lines("// base", "// from the earlier round"));
  await saveScopeAmendmentWork({ root, worktreePath: worktree, taskId, prNumber: 42, amendmentNumber: 17, paths: [SAVED] });
  repo.git("reset", "--quiet", "--hard", head);

  const catalog: OpsCatalogSnapshot = { outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"], plan: mergePlanBlobs([{
    label: `tasks.d/${taskId}-fixture.yaml`, text: `- id: ${taskId}
  title: scope fixture
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  files: [${CONFLICTED}, ${SAVED}]
  acceptance:
    - claim: the conflict is resolved
      proof: "grep: value in ${CONFLICTED}"
` }]) };
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state/plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: [] }));
  const digest = createHash("sha256").update(SAVED).digest("hex").slice(0, 20);
  const rows: Array<{ step: string } & Record<string, unknown>> = [
    { step: "fix.scope_amendment", identity_key: `scope:${taskId}:42:${digest}`,
      amendment_url: "https://github.com/acme/ops/pull/17", amendment_number: 17 },
    { step: "fix.scope_amendment", task_id: taskId, pr_number: 42, outcome: "created", head_sha: head, paths: [SAVED], catalog: "ops" },
  ];
  const seen: Array<{ conflicted: string; saved: string }> = [];
  const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
    state: "failure", criteria: [{ claim: "the conflict is resolved", proof: "proof", met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    headSha: head, reviewerOutcome: "failure",
  };
  const options: Parameters<typeof runFixRung>[0] = {
    taskId, runId: "conflict-round", task: { id: taskId, title: "scope fixture", files: [CONFLICTED] },
    prUrl: "https://github.com/acme/remudero/pull/42", branch, worktreePath: worktree, initialSessionId: "initial", mount,
    settingsFile: join(root, "settings.json"), budgetUsd: 10, strikeCap: 2, baseSha: main,
    config: { root, workerProviders: { harnessCommitsFix: harnessCommits } } as Config, initialReview: review,
    mergeConflict: { files: [{ path: CONFLICTED, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "ours", theirsLog: "theirs" },
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: worktree, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async () => {
        seen.push({ conflicted: readFileSync(join(worktree, CONFLICTED), "utf8"), saved: readFileSync(join(worktree, SAVED), "utf8") });
        put(CONFLICTED, "export const value = 5;\n");
        return {
          sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(scope): resolve the conflict",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeAmendmentPortsIo: { isPrMergedNowFn: () => true, assertLiveWriteAllowedFn: () => {} },
      opsScopeAmendment: { catalogLookup: { opsSnapshot: catalog, readLastGood: async () => ({ outcome: "none", reason: "no_record" } as const) } },
      fetchPrDiffFiles: async () => [CONFLICTED], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: repo.git("rev-parse", "HEAD") }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"), push: () => {},
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, task_id: taskId, pr_number: 42, ...extra }); },
      say: () => {}, account: (result) => result,
    },
  };
  return { repo, options, rows, seen, main, head, has: (step: string) => rows.some((row) => row.step === step) };
}

test("a conflict round takes main in first, then replays its saved work onto it", async (t) => {
  const f = await fixture(t);
  const result = await runFixRung(f.options);
  assert.equal(f.has("fix.merge_start_failed"), false, JSON.stringify(f.rows.filter((row) => row.step.startsWith("fix.merge"))));
  assert.equal(f.has("fix.merge_started"), true);
  assert.equal(f.seen.length, 1, "one worker resolves the conflict");
  assert.match(f.seen[0]!.conflicted, /^<{7} /m);
  assert.equal(f.seen[0]!.saved, lines("// from main", "// from the earlier round"), "the file holds main's change and the saved one");
  assert.equal(result.outcome, "fixed", JSON.stringify(f.rows));
  assert.equal(result.strikes, 1);
  assert.equal(f.repo.git("rev-parse", "HEAD^2"), f.main, "main is the second parent of what is published");
  assert.equal(`${f.repo.git("show", `HEAD:${SAVED}`)}\n`, lines("// from main", "// from the earlier round"));
});

test("a merge that cannot start still puts the saved work back and spends one strike each time", async (t) => {
  const f = await fixture(t);
  f.options.strikeCap = 1;
  f.options.deps.startShellLessMergeConflictMerge = () => ({ started: false, reason: "fetch of origin main failed: offline" });
  await runFixRung(f.options);
  assert.equal(f.seen.length, 0);
  assert.equal(f.rows.find((row) => row.step === "fix.merge_start_failed")?.reason, "fetch of origin main failed: offline");
  assert.equal(readFileSync(join(f.repo.dir, SAVED), "utf8"), lines("// base", "// from the earlier round"));
});

test("W1-T20253 criterion 1: the first refused merge start logs its row at strike 1", async (t) => {
  const f = await fixture(t);
  f.options.strikeCap = 1;
  f.options.deps.startShellLessMergeConflictMerge = () => ({ started: false, reason: "fetch of origin main failed: offline" });
  await runFixRung(f.options);
  assert.equal(f.rows.find((row) => row.step === "fix.merge_start_failed")?.strike, 1);
});

test("W1-T20253 criterion 2: each refused merge start spends one strike and the outcome counts them all", async (t) => {
  const f = await fixture(t);
  f.options.strikeCap = 3;
  f.options.deps.startShellLessMergeConflictMerge = () => ({ started: false, reason: "fetch of origin main failed: offline" });
  const outcome = await runFixRung(f.options);
  const refusedStarts = f.rows.filter((row) => row.step === "fix.merge_start_failed");
  assert.ok(refusedStarts.length > 1, "the run exercises repeated refusals");
  assert.deepEqual(refusedStarts.map((row) => row.strike), Array.from({ length: refusedStarts.length }, (_, i) => i + 1));
  assert.equal(outcome.strikes, refusedStarts.length);
  assert.equal(outcome.strikes, refusedStarts.at(-1)!.strike);
});

test("W1-T20253 criterion 3: a run of refused merge starts spawns no worker", async (t) => {
  const f = await fixture(t);
  f.options.strikeCap = 3;
  f.options.deps.startShellLessMergeConflictMerge = () => ({ started: false, reason: "fetch of origin main failed: offline" });
  const outcome = await runFixRung(f.options);
  const refusedStarts = f.rows.filter((row) => row.step === "fix.merge_start_failed");
  assert.ok(refusedStarts.length > 1, "the run exercises repeated refusals");
  assert.equal(outcome.strikes, refusedStarts.length);
  assert.equal(f.seen.length, 0);
});

test("W1-T20253 criterion 4: after refused merge starts the saved work is back in the tree", async (t) => {
  const f = await fixture(t);
  f.options.strikeCap = 3;
  f.options.deps.startShellLessMergeConflictMerge = () => ({ started: false, reason: "fetch of origin main failed: offline" });
  const outcome = await runFixRung(f.options);
  const refusedStarts = f.rows.filter((row) => row.step === "fix.merge_start_failed");
  assert.ok(refusedStarts.length > 1, "the run exercises repeated refusals");
  assert.equal(outcome.strikes, refusedStarts.length);
  assert.equal(readFileSync(join(f.repo.dir, SAVED), "utf8"), lines("// base", "// from the earlier round"));
});

test("a worker that holds its own git gets the saved work and no started merge", async (t) => {
  const f = await fixture(t, { harnessCommits: false });
  let starts = 0;
  f.options.deps.startShellLessMergeConflictMerge = () => { starts++; return { started: true }; };
  await runFixRung(f.options);
  assert.equal(starts, 0);
  assert.equal(f.seen[0]!.saved, lines("// base", "// from the earlier round"));
});
