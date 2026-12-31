import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { type TaskFilesLandingResult, type TaskFileInput } from "#src/lib/feedback-landing.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, parseTasksFromYaml } from "#src/lib/plan.js";
import { type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import { type ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900529";
const source = `tasks.d/${taskId}-fixture.yaml`;
const recordPath = `plan/${source}`;
const prUrl = "https://github.com/acme/remudero/pull/42";
const opsUrl = "https://github.com/acme/ops/pull/17";
const declared = "src/declared.ts";
const shared = "src/shared.ts";
const other = "src/other.ts";
const baseText = "export const value = 1;\n";
const workerText = "export const value = 2;\n";
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

type Row = { step: string } & Record<string, unknown>;
type Rung = Parameters<typeof runFixRung>[0];
type OpsDeps = NonNullable<Rung["deps"]["opsScopeAmendment"]>;
type ScopePortsIo = NonNullable<Rung["deps"]["scopeAmendmentPortsIo"]>;
const noLastGood = async () => ({ outcome: "none", reason: "no_record" } as const);

function record(extra = "", file = declared) {
  return `- id: ${taskId}
  title: scope fixture
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  files:
    - ${file}
  acceptance:
    - claim: the red is repaired
      proof: "grep: value in src/declared.ts"
${extra}`;
}

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function commit(repo: GitRepo, subject: string) {
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", subject);
  return repo.git("rev-parse", "HEAD");
}

function snapshot(text?: string): OpsCatalogSnapshot {
  return {
    outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"],
    plan: mergePlanBlobs([{ label: source, text: text ?? "[]" }]),
  };
}

function landed(fields: Partial<TaskFilesLandingResult> = {}): TaskFilesLandingResult {
  return { landed: [recordPath], prUrl: opsUrl, waiting: [], refused: [], setAside: [], pushed: true, ...fields };
}

function key(paths: string[]) {
  const digest = createHash("sha256").update([...paths].sort().join("\0")).digest("hex").slice(0, 20);
  return `scope:${taskId}:42:${digest}`;
}

function fixture(t: TestContext, { opsText = record(), requested = [shared] } = {}) {
  const { dir: root } = ownedFixtureDir(t, "ops-scope");
  const repoDir = join(root, "repos", "remudero");
  const opsDir = join(root, "repos", "ops");
  const { clone: repo } = originWithClone(repoDir, { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [declared]: baseText, [shared]: baseText, [other]: baseText,
  } });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const base = repo.git("rev-parse", "HEAD");
  put(repoDir, "README.md", "Public main advanced\n");
  commit(repo, "advance public main");
  repo.git("push", "--quiet", "origin", "main");
  repo.git("reset", "--hard", base);
  put(repoDir, declared, workerText);
  const head = commit(repo, "change the declared path");

  const { clone: ops, origin: opsOrigin } = originWithClone(opsDir, { scope: t });
  const publisher = gitRepo({ scope: t, cloneFrom: opsOrigin.dir });
  put(publisher.dir, recordPath, opsText);
  const pin = commit(publisher, "add the ops record");
  publisher.git("push", "--quiet", "origin", "main");
  put(root, "state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: [] }));

  const rows: Row[] = [];
  const inputs: TaskFileInput[] = [];
  const mergeReads: string[][] = [];
  const updates: string[][] = [];
  const publicWrites: string[] = [];
  const mergedReads: string[] = [];
  const observedWorkerFiles: string[] = [];
  const prompts: string[] = [];
  const state = { merged: false, catalog: snapshot(opsText), edited: requested, failMerge: false };
  const landing: NonNullable<OpsDeps["landTaskFiles"]> = async (_dir, files) => {
    inputs.push(...files);
    return landed();
  };

  const round = async (scope: Partial<OpsDeps> = {}, publicPorts?: ProofAmendmentWritePorts) => {
    const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
      state: "failure", criteria: [{ claim: "the red is repaired", proof: "proof", met: false, reason: "red", proof_exec: "not_executable" }],
      summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
      planOnly: false, headSha: head, reviewerOutcome: "failure",
    };
    const task = { id: taskId, title: "scope fixture", files: [declared] };
    const options: Rung = {
      taskId, runId: "scope-round", task, prUrl, branch: `run-${taskId}-1`, worktreePath: repoDir,
      initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), budgetUsd: 10, strikeCap: 2,
      config: { root, workerProviders: { harnessCommitsFix: true } } as Config, initialReview: review,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repoDir, reviewerMount: mount },
      deps: {
        spawn: async (input) => {
          prompts.push(JSON.stringify(input));
          observedWorkerFiles.push(readFileSync(join(repoDir, shared), "utf8"));
          for (const path of state.edited) put(repoDir, path, workerText);
          return {
            sessionId: "fix-session", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested.join(",")}`, blocks: [],
            stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        scopeAmendmentWritePorts: publicPorts,
        scopeAmendmentPortsIo: {
          probeExistingPlanPrFn: () => undefined,
          worktreeAddFn: () => { publicWrites.push("worktree"); throw new Error("unexpected public worktree"); },
          gitPushFn: () => { publicWrites.push("push"); },
          createPlanPrRestFn: () => { publicWrites.push("PR"); throw new Error("unexpected public PR"); },
          isPrMergedNowFn: (url) => { mergedReads.push(url); return state.merged; },
          assertLiveWriteAllowedFn: () => {},
          ghExecFn: ((args: string[]) => { updates.push(args); return Buffer.alloc(0); }) as ScopePortsIo["ghExecFn"],
        },
        scopeAmendmentGit: (dir, args, opts) => {
          mergeReads.push([...args]);
          if (state.failMerge && args[0] === "merge") return Promise.reject(new Error(`fixture ${args[1]} failure`));
          return hostWorktreeGitAsync(dir, args, opts);
        },
        opsScopeAmendment: {
          catalogLookup: { opsSnapshot: state.catalog, readLastGood: noLastGood },
          landTaskFiles: landing, ...scope,
        },
        fetchPrDiffFiles: async () => [declared], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
        waitForCiGreen: async () => "green", runReview: async () => review,
        readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"), push: () => {},
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(root, "state", "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, extra) => { rows.push({ step, task_id: taskId, pr_number: 42, ...extra }); },
        say: () => {}, account: (result) => result,
      },
    };
    const result = await runFixRung(options);
    return { result, task: options.task };
  };
  return { root, repo, ops, opsDir, opsOrigin, publisher, head, pin, state, round, rows, inputs, publicWrites, mergedReads,
    mergeReads, updates, observedWorkerFiles, prompts, scopeRows: () => rows.filter((row) => row.step === "fix.scope_amendment") };
}


async function waiting(t: TestContext) {
  const f = fixture(t);
  await f.round();
  f.repo.git("reset", "--hard", f.head);
  f.state.merged = true;
  assert.equal((await f.round()).result.reason, "ops_catalog_pending");
  f.state.edited = [];
  return f;
}

test("W1-T20248 criterion 1: an amendment its landing dropped is asked for again", async t => {
  const f = await waiting(t);
  await f.round({ landTaskFiles: async (_dir, inputs) => {
    f.inputs.push(...inputs);
    return landed({ prUrl: "https://github.com/acme/ops/pull/18" });
  } });
  assert.equal(f.inputs.length, 2, JSON.stringify(f.scopeRows()));
  const row = f.scopeRows().at(-1)!;
  assert.equal(row.outcome, "created");
  assert.equal(row.amendment_number, 18);
  assert.equal(row.lost_amendment_number, 17);
  assert.equal(f.scopeRows().findLast(row => row.identity_key)?.amendment_number, 18);
});

test("W1-T20248 criterion 2: a refused second request ends the wait and the round goes on", async t => {
  const f = await waiting(t);
  const workers = f.observedWorkerFiles.length;
  await f.round({ landTaskFiles: async () => landed({ landed: [], refused: [
    { path: recordPath, reason: "repair without this path" },
  ] }) });
  assert.ok(f.observedWorkerFiles.length > workers);
  assert.ok(f.rows.some(row => row.step === "fix.commit_refused" && String(row.reason).includes("repair without this path")));
  assert.match(f.prompts.at(-1)!, /repair without this path/);
});

test("W1-T20248 criterion 3: a catalog that only lags is still waited for", async t => {
  const f = await waiting(t);
  const read = async () => ({ path: recordPath, text: f.inputs[0]!.content, pin: f.pin });
  assert.equal((await f.round({ io: { readRecord: read } })).result.reason, "ops_catalog_pending");
  assert.equal(f.inputs.length, 1);
  assert.equal((await f.round({ io: { readRecord: async () => { throw new Error("ops main unavailable"); } } })).result.reason,
    "ops_catalog_pending");
  assert.match(String(f.scopeRows().at(-1)?.reason), /ops main unavailable/);
  assert.equal(f.inputs.length, 1);
});
