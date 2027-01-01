import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { type TaskFilesLandingResult, type TaskFileInput } from "#src/lib/feedback-landing.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, parseTasksFromYaml } from "#src/lib/plan.js";
import { type ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900529";
const source = `tasks.d/${taskId}-a-claude-run-refused-for-usage-holds-claude-ineligible-until-its-reset.yaml`;
const recordPath = `plan/${source}`;
const prUrl = "https://github.com/acme/remudero/pull/25387";
const opsUrl = "https://github.com/acme/ops/pull/17";
const declared = "src/declared.ts";
const shared = "src/shared.ts";
const other = "src/other.ts";
const pinnedTest = "test/worker/pinned.test.ts";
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

function fixture(t: TestContext, { opsText = record(), requested = [shared] } = {}) {
  const { dir: root } = ownedFixtureDir(t, "ops-scope");
  const repoDir = join(root, "repos", "remudero");
  const opsDir = join(root, "repos", "ops");
  const { clone: repo } = originWithClone(repoDir, { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [declared]: baseText, [shared]: baseText, [other]: baseText,
    [pinnedTest]: 'import assert from "node:assert/strict";\nconst value = 1;\nassert.equal(value, 1);\n',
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

  const round = async (scope: Partial<OpsDeps> = {}) => {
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
        log: (step, extra) => { rows.push({ step, task_id: taskId, pr_number: 25387, ...extra }); },
        say: () => {}, account: (result) => result,
      },
    };
    const result = await runFixRung(options);
    return { result, task: options.task };
  };
  return { root, repo, ops, opsDir, opsOrigin, publisher, head, pin, state, round, rows, inputs, publicWrites, mergedReads,
    mergeReads, updates, observedWorkerFiles, prompts, scopeRows: () => rows.filter((row) => row.step === "fix.scope_amendment") };
}


// Replay PR #25387's waiting ops record through the real amendment writer and fix owner.
async function queued(t: TestContext) {
  const f = fixture(t);
  await f.round({ landTaskFiles: async () => landed({ landed: [], waiting: [recordPath] }) });
  assert.ok(f.rows.some(row => row.step === "fix.commit_refused" &&
    row.scope_amendment_refusal === "ops-landing-waiting"));
  assert.equal(f.scopeRows().at(-1)?.reason, "ops-landing-waiting", JSON.stringify(f.scopeRows()));
  f.repo.git("reset", "--hard", f.head);
  return f;
}

test("W1-T20529: fix_refusal:non-test-paths-need-scope-ops-landing-waiting is prevented, not retried", async t => {
  const f = await queued(t);
  const workers = f.observedWorkerFiles.length;
  let landings = 0;
  const { result } = await f.round({ landTaskFiles: async (_dir, files) => {
    landings++;
    assert.equal(files[0]!.relPath, recordPath);
    assert.deepEqual(parseTasksFromYaml(files[0]!.content, recordPath)[0]!.files, [declared, shared]);
    return landed();
  } });
  assert.equal(landings, 1);
  assert.equal(f.observedWorkerFiles.length, workers, JSON.stringify(f.scopeRows()));
  assert.equal(result.strikes, 0);
  assert.equal(result.reason, "awaiting scope amendment branch update");
  assert.equal(f.scopeRows().at(-1)?.outcome, "created");
  assert.equal(f.scopeRows().at(-1)?.catalog, "ops");
});

test("W1-T20529: a failure the remedy does not heal still gets its fix round", async t => {
  for (const reason of ["waiting", "refused", "failed"] as const) {
    await t.test(reason, async t => {
      const f = await queued(t);
      const workers = f.observedWorkerFiles.length;
      let landings = 0;
      await f.round({ landTaskFiles: async () => {
        landings++;
        if (reason === "failed") throw new Error("transport unavailable");
        return landed({ landed: [], waiting: reason === "waiting" ? [recordPath] : [],
          refused: reason === "refused" ? [{ path: recordPath, reason: "repair within scope" }] : [] });
      } });
      assert.ok(landings > 0);
      assert.ok(f.observedWorkerFiles.length > workers);
    });
  }
});

test("W1-T20572 criterion 2: a refusal does not suppress a subsequent fix round", async t => {
  const f = await queued(t);
  const workers = f.observedWorkerFiles.length;
  const roundStart = f.rows.length;
  let landings = 0;
  await f.round({ landTaskFiles: async (_dir, files) => {
    if (landings++ === 0) {
      assert.equal(f.observedWorkerFiles.length, workers, "reconcile the queued amendment before dispatch");
      assert.equal(files[0]!.relPath, recordPath);
    }
    return landed({ landed: [], refused: [{ path: recordPath, reason: "repair within scope" }] });
  } });
  const rows = f.rows.slice(roundStart);
  const refusal = rows.findIndex(row => row.step === "fix.scope_amendment" && row.catalog === "ops" &&
    row.outcome === "refused" && row.reason === "ops-landing-refused" && row.detail === "repair within scope");
  assert.ok(refusal >= 0, "the real amendment writer records the landing refusal");
  assert.ok(rows.findIndex(row => row.step === "fix.dispatch") > refusal, "dispatch follows the refusal");
  assert.ok(f.observedWorkerFiles.length > workers, "the subsequent fix worker runs");
});

test("W1-T20529: queued pin amendments retain their ruling and all saved work", async t => {
  const f = fixture(t);
  const testPath = pinnedTest;
  const pins = [{ path: testPath, value: "assert.equal(value, 1)" }];
  const savedPaths = [testPath, other];
  put(f.repo.dir, testPath, workerText);
  put(f.repo.dir, other, workerText);
  // requestReplacedPins records the approved pins and the complete worker edit set,
  // which can contain more files than the amendment itself asks to admit.
  f.rows.push({ step: "fix.scope_amendment", task_id: taskId, pr_number: 25387,
    head_sha: f.head, catalog: "ops", outcome: "refused", reason: "ops-landing-waiting",
    paths: [testPath], replaces_pinned: pins, saved_paths: savedPaths });
  const { result } = await f.round();
  assert.equal(f.observedWorkerFiles.length, 0);
  assert.equal(result.reason, "awaiting scope amendment branch update");
  assert.equal(f.inputs.length, 1);
  const amended = parseTasksFromYaml(f.inputs[0]!.content, recordPath)[0]!;
  assert.deepEqual(amended.files, [declared, testPath]);
  assert.deepEqual(amended.replaces_pinned, pins);
  const resumed = f.scopeRows().at(-1)!;
  assert.deepEqual(resumed.replaces_pinned, pins);
  assert.deepEqual(resumed.saved_paths, savedPaths);
  assert.equal(resumed.recovery_status, "saved");
  const recovery = JSON.parse(readFileSync(resumed.recovery_path as string, "utf8"));
  const entries = JSON.parse(recovery.payload) as { path: string; data: string }[];
  assert.deepEqual(entries.map(entry => entry.path).sort(), [...savedPaths].sort());
  assert.ok(entries.every(entry => entry.data === Buffer.from(workerText).toString("base64")));
});
