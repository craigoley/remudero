import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, type FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { noPrVerdictRowsFromLedger } from "#src/lib/refusal-amendment.js";
import { terminalFixDesignHandoff } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost, pushFixRound, writeFixCensusSnapshotAsync } from "#test/helpers/run-task-test.js";

const taskId = "W1-T15230";
const runId = "blocked-fix-fixture";
const branch = `run-${taskId}-1796166102020`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const pr = { taskId, prUrl, prNumber: 7 };
const declared = "src/declared.ts";
const undeclared = "src/undeclared.ts";
const workflow = ".github/workflows/ci.yml";
const instrument = "scripts/comment-load-baseline.json";
const reason = "the PR body needs an edit that requires GitHub access";
const designReason = "the requested design needs an operator decision";
const censusRefusal = "census-precheck: fixture's saved edits exceed the admitted census";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const acceptance = [{ claim: "the declared repair is present", proof: "grep: repaired in src/declared.ts" }];

async function fixBlocked(t: TestContext, edits: readonly string[], fault?: "census" | "push-misses" | "push-throws" | "head-moved",
  workerReason = reason) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ bare: true, scope: t });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [declared, undeclared, workflow, instrument]) write(path, "original\n");
  write(".gitignore", "state/\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(declared, "initial PR change\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const now = Date.now();
  const selfChecked: string[] = [];
  let spawned = 0;
  let pushes = 0;
  let snapshot: string | undefined;
  const host: FixCommandHost = {
    ...fixCommandHost(),
    runFixSelfCheck: async ({ commitSha }) => {
      assert.equal(repo.git("rev-parse", "HEAD"), commitSha);
      assert.equal(remoteHead(), start);
      selfChecked.push(commitSha);
      return { transcript: "unstructured self-check reply" };
    },
    ...(fault === "census" ? {
      checkFixCensusSnapshotAsync: async (root, path, log) => {
        assert.equal(root, repo.dir);
        if (spawned === 0) return undefined;
        assert.ok(snapshot);
        assert.equal(path, snapshot);
        log("fix.census_check", { outcome: "refused", refusal: censusRefusal });
        return { refusal: { text: censusRefusal, censuses: [], offeredBaselines: [] } };
      },
    } : {}),
  };
  const result = await runFixRung({
    taskId, runId, task: { id: taskId, title: "repair declared surface", files: [declared, workflow], acceptance },
    prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, guardRoundHead: true,
    initialReview: {
      state: "failure", criteria: [{ ...acceptance[0]!, met: false, reason: "red", proof_exec: "executed_fail" }],
      summary: "red", headSha: start, reviewerOutcome: "failure", capped: false, floorDegraded: false,
      keywordOnly: false, planOnly: false, testTheater: false,
    },
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        assert.equal(++spawned, 1);
        for (const path of edits) write(path, "repaired\n");
        if (fault === "head-moved") repo.git("commit", "--allow-empty", "-qm", "concurrent head");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_DESIGN ${workerReason}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      ...(fault === "census" ? { writeFixCensusSnapshot: async (root, log) => {
        snapshot = await writeFixCensusSnapshotAsync(root, log);
        return snapshot;
      } } : {}),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      fetchPrDiffFiles: async () => [declared],
      push: (cwd, ref, head, lease) => {
        pushes++;
        assert.equal(lease, start);
        assert.deepEqual(selfChecked, [head]);
        if (fault === "push-throws") throw new Error("push transport failed");
        if (fault !== "push-misses") return withLiveWritesAllowed(() => pushFixRound(cwd, ref, head, lease));
      },
      readRemoteBranchHead: async () => remoteHead(),
      waitForCiGreen: async () => assert.fail("the round still needs design"),
      runReview: async () => assert.fail("the next review belongs to the sweep"),
      issues: { create: () => assert.fail("the handoff is driven by the terminal rows"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, run_id: runId, pr_number: pr.prNumber,
        repair_pr_url: prUrl, host: "fixture", actor_pid: process.pid, ts: new Date(now).toISOString(), ...fields }),
      say: () => {}, account: (worker) => worker,
    },
  }, host);
  const row = (step: string) => {
    const matching = rows.filter((entry) => entry.step === step);
    assert.equal(matching.length, 1, step);
    return matching[0]!;
  };
  return { result, rows, row, repo, remote, start, head: remoteHead(), pushes, selfChecked, now };
}

test("W1-T15230 criterion 1: a terminal handoff lands one guarded commit and still nominates the amendment", async (t) => {
  const { result, rows, row, remote, start, head, pushes, selfChecked, now } = await fixBlocked(t, [declared]);
  assert.equal(result.outcome, "needs_design");
  assert.equal(pushes, 1);
  assert.deepEqual(selfChecked, [head]);
  assert.equal(remote.git("rev-parse", `${head}^`), start);
  assert.equal(remote.git("diff", "--name-only", start, head), declared);
  assert.equal(remote.git("show", `${head}:${declared}`), "repaired");
  assert.equal(row("implement.harness_commit").fix_outcome, "NEEDS_DESIGN");
  const held = row("fix.needs_design");
  assert.deepEqual([held.reason, held.needs_design_kind, held.needs_design_remedy], [reason, "capability", "amendment-proposed"]);
  assert.deepEqual([held.head_sha, held.kept_head_sha, held.kept_paths], [start, head, [declared]]);
  assert.equal(row("fix.needs_design_routed").remedy, "amendment-proposed");
  const done = row("fix.done");
  assert.deepEqual([done.fix_outcome, done.head_sha, done.push_outcome, done.remote_head_sha, done.pushed_head_sha],
    ["NEEDS_DESIGN", start, "landed", head, head]);
  const [nomination] = noPrVerdictRowsFromLedger(rows, now);
  assert.equal(nomination?.runId, `${runId}@${start}`);
  assert.match(nomination?.reportExcerpt ?? "", new RegExp(reason));
  assert.equal(terminalFixDesignHandoff({ ...pr, headSha: head }, rows).kind, "none");
});

test("a design escalation also keeps the saved repair", async (t) => {
  const { result, row, start, head } = await fixBlocked(t, [declared], undefined, designReason);
  assert.equal(result.outcome, "needs_design");
  assert.notEqual(head, start);
  assert.equal(row("fix.needs_design").kept_head_sha, head);
  assert.equal(row("fix.needs_design_routed").remedy, "escalate");
});

test("W1-T15230 criterion 2: an inadmissible edit rejects the whole candidate at the prior head", async (t) => {
  for (const [edits, fault, refusal] of [
    [[undeclared], undefined, /outside its declared files/],
    [[declared, undeclared], undefined, /src\/undeclared\.ts/],
    [[declared, workflow], undefined, /\.github\/workflows\/ci\.yml/],
    [[declared, instrument], undefined, /scripts\/comment-load-baseline\.json/],
    [[declared], "census", new RegExp(censusRefusal)],
    [[declared], "head-moved", /branch moved before the partial commit/],
  ] as const) {
    const { result, rows, row, repo, start, head, pushes } = await fixBlocked(t, edits, fault);
    assert.equal(result.outcome, "needs_design");
    assert.equal(pushes, 0);
    assert.equal(head, start);
    if (fault !== "head-moved") assert.equal(repo.git("rev-parse", "HEAD"), start);
    assert.equal(repo.git("branch", "--list", "rmd-scope-repair-*"), "");
    const held = row("fix.needs_design");
    assert.equal(held.kept_diff_outcome, "refused");
    assert.match(String(held.kept_diff_reason), refusal);
    assert.equal(held.kept_head_sha, undefined);
    const done = row("fix.done");
    assert.deepEqual([done.fix_outcome, done.head_sha, done.push_outcome], ["NEEDS_DESIGN", start, undefined]);
    assert.equal(terminalFixDesignHandoff({ ...pr, headSha: start }, rows).kind, "handoff");
  }
});

test("W1-T15230 criterion 2: an unlanded push preserves the terminal handoff and its amendment at the prior head", async (t) => {
  for (const fault of ["push-misses", "push-throws"] as const) {
    const { result, rows, row, start, head, pushes, now } = await fixBlocked(t, [declared], fault);
    assert.equal(result.outcome, "needs_design");
    assert.equal(pushes, 1);
    assert.equal(head, start);
    const held = row("fix.needs_design");
    assert.equal(held.kept_head_sha, undefined);
    assert.equal(held.kept_diff_outcome, "not_landed");
    assert.match(String(held.kept_diff_reason), fault === "push-misses" ? /not the round's commit/ : /push transport failed/);
    const done = row("fix.done");
    assert.deepEqual([done.fix_outcome, done.head_sha, done.push_outcome], ["NEEDS_DESIGN", start, undefined]);
    assert.equal(terminalFixDesignHandoff({ ...pr, headSha: start }, rows).kind, "handoff");
    assert.equal(noPrVerdictRowsFromLedger(rows, now).length, 1);
  }
});

test("W1-T15230 criterion 3: a clean handoff retains the original outcome and head-keyed rows", async (t) => {
  const { result, rows, row, start, head, pushes, selfChecked } = await fixBlocked(t, [], undefined, designReason);
  assert.equal(result.outcome, "needs_design");
  assert.equal(result.reason, designReason);
  assert.equal(pushes, 0);
  assert.equal(head, start);
  assert.deepEqual(selfChecked, []);
  const held = row("fix.needs_design");
  assert.deepEqual([held.head_sha, held.reason, held.needs_design_kind, held.needs_design_remedy],
    [start, designReason, "design", "escalate"]);
  assert.equal(Object.keys(held).some((key) => key.startsWith("kept_")), false);
  const routed = row("fix.needs_design_routed");
  assert.deepEqual([routed.head_sha, routed.kind, routed.remedy], [start, "design", "escalate"]);
  const done = row("fix.done");
  assert.deepEqual([done.fix_outcome, done.head_sha, done.pushed_head_sha, done.push_outcome],
    ["NEEDS_DESIGN", start, undefined, undefined]);
  assert.equal(terminalFixDesignHandoff({ ...pr, headSha: start }, rows).kind, "handoff");
});
