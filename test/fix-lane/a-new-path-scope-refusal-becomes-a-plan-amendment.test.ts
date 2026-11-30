import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import type { Config } from "#src/lib/config.js";
import { taskRulingPin } from "#src/lib/task-linter.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { preDispatchContractRevision, readPriorRefusal } from "#src/lib/dispatch-repair.js";
import { taskContractRevision } from "#src/lib/escalate.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { checkoutAdmission } from "#src/lib/proof-amendment.js";
import {
  draftRefusalAmendment, holdTaskForRefusal, newPathScopeRefusalCandidates, newPathScopeRefusalPaths,
} from "#src/lib/refusal-amendment.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T14819";
const path = "src/lib/new-branch-proof.ts";
const oldHead = "a".repeat(40);
const nextHead = "b".repeat(40);
const prNumber = 42;
const prUrl = `https://github.com/acme/remudero/pull/${prNumber}`;
const amendmentUrl = "https://github.com/acme/private-ops/pull/7";
const now = Date.parse("2026-11-29T16:00:00.000Z");
const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
const shard = `- id: ${taskId}
  title: "Records a verified result"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: queued
  files: [src/lib/verified.ts]
  acceptance:
    - claim: "The result records its proof"
      proof: "grep: verified in src/lib/verified.ts"
`;
const task = parseTasksFromYaml(shard, shardPath)[0]!;
const revision = taskContractRevision(task);
const missing = {
  reason: "amended-shard-lint",
  detail: `machine-filing-admission: task ${taskId} declares file path(s) that exist in neither the checkout nor the base tree: ${path}`,
};
const request = { step: "fix.scope_amendment", outcome: "new-path-amendment-needed",
  task_id: taskId, pr_number: prNumber, head_sha: oldHead, paths: [path], contract_revision: revision };

test("W1-T14819 criterion 1: a new-path scope refusal drafts a pointer amendment and holds the task", async (t) => {
  const actual = await scopeRound(t, "new-path");
  assert.equal(actual.result.outcome, "stood_down");
  assert.equal(actual.heldResult?.standDownReason, "new paths need a successor task record");
  assert.equal(actual.rows.filter((r) => r.step === "fix.dispatch").length, 1);
  assert.equal(actual.pushes, 0);
  assert.deepEqual(actual.issues, []);
  const refusal = actual.rows.find((r) => r.outcome === "refused" && r.reason === "amended-shard-lint");
  const detail = String(refusal?.detail);
  assert.match(detail, /verify:human — not auto-runnable by the proto-runner; .*exist in neither/);
  assert.deepEqual(newPathScopeRefusalPaths(taskId, { ...missing, detail: detail.split("; ")[0]! }, [path]), []);
  assert.deepEqual(newPathScopeRefusalPaths(taskId, { ...missing, detail: `${detail}; sizing: another blocker` }, [path]), []);
  assert.deepEqual(actual.rows.find((r) => r.outcome === "new-path-amendment-needed")?.paths, [path]);
  assert.deepEqual(newPathScopeRefusalPaths(taskId, missing, [path]), [path]);
  const candidates = newPathScopeRefusalCandidates([request, request], () => revision);
  assert.equal(candidates.length, 1);
  for (const malformed of ["W1", "PORTAL", "W3-T2/extra", " W1-T9a", "W1--T4"]) {
    assert.deepEqual(newPathScopeRefusalCandidates([{ ...request, task_id: malformed }], () => revision), []);
  }
  const candidate = candidates[0]!;
  const state = ownedFixtureDir(t, "new-path-hold").dir;
  holdTaskForRefusal(state, task, candidate.refusals, candidate.runId, undefined, candidate.scopeRefusal);
  assert.equal(readPriorRefusal(state, taskId)?.escalated, true);
  assert.equal(readPriorRefusal(state, taskId)?.preDispatchContractRevision, preDispatchContractRevision(task));
  let text = "";
  const result = await draftRefusalAmendment(candidate, {
    readShard: () => ({ relPath: shardPath, text: shard }),
    probeExisting: () => undefined,
    nowIso: () => new Date(now).toISOString(),
    openAmendmentPr: (input) => {
      assert.equal(readPriorRefusal(state, taskId)?.escalated, true);
      text = input.amendedText;
      return { prUrl: amendmentUrl };
    },
  });
  assert.equal(result.prUrl, amendmentUrl);
  assert.deepEqual(parseTasksFromYaml(text, shardPath)[0], task);
  assert.ok(text.includes(path) && text.includes(oldHead) && text.includes("PR #42"));
  assert.match(text, /Save that head as a recovery ref and file a successor/);
});

test("new-path pointer amendments accept every plan task-id shape", async (t) => {
  for (const id of ["W3-T2", "W1-T9a", "PORTAL-T4"]) {
    await t.test(id, async (t) => {
      const actual = await scopeRound(t, "new-path", "same", id);
      assert.equal(actual.result.outcome, "stood_down");
      assert.equal(actual.heldResult?.standDownReason, "new paths need a successor task record");
      const refusal = actual.rows.find((row) => row.outcome === "new-path-amendment-needed");
      assert.equal(refusal?.task_id, id);
      const candidates = newPathScopeRefusalCandidates([refusal!], () => actual.admittedRevision);
      assert.equal(candidates.length, 1);
      const candidate = candidates[0]!;
      const state = ownedFixtureDir(t, `new-path-hold-${id}`).dir;
      const candidateTask = parseTasksFromYaml(shard.replaceAll(taskId, id), shardPath)[0]!;
      holdTaskForRefusal(state, candidateTask, candidate.refusals, candidate.runId, undefined, candidate.scopeRefusal);
      assert.equal(readPriorRefusal(state, id)?.escalated, true);
      let amendedText = "", drafted = 0;
      const result = await draftRefusalAmendment(candidate, {
        readShard: () => ({ relPath: shardPath, text: shard.replaceAll(taskId, id) }),
        probeExisting: () => undefined,
        nowIso: () => new Date(now).toISOString(),
        openAmendmentPr: (input) => { drafted++; amendedText = input.amendedText; return { prUrl: amendmentUrl }; },
      });
      assert.equal(result.prUrl, amendmentUrl);
      assert.equal(drafted, 1);
      assert.ok(amendedText.includes(path) && amendedText.includes(String(refusal?.head_sha)) &&
        amendedText.includes(`PR #${prNumber}`));
    });
  }
});

test("W1-T14819 criterion 2: no further fix round or escalation follows a new-path refusal", async (t) => {
  const actual = await scopeRound(t, "new-path");
  const actualRequest = actual.rows.find((row) => row.outcome === "new-path-amendment-needed");
  assert.ok(actualRequest);
  const rows = [actualRequest];
  let dispatched = 0, escalated = 0, drafted = 0, postReviewed = 0;
  const amended = taskContractRevision({ ...task, files: [...(task.files ?? []), path] });
  let current = revision;
  const pr: OpenPrView = { prNumber, prUrl, taskId, headSha: nextHead, checksState: "red", reviewState: "pending",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(),
    body: `Remudero-Task: ${taskId}`,
    ciFailures: [{ name: "test-shard (1/8)", logTail: "not ok 1 - current repair" }] };
  const deps: SweepDeps = {
    ledgerPath: "/unused/new-path-scope-ledger", runId: "SWEEP-14819", now: () => now, readLedger: () => rows,
    appendLine: (_file, row) => { rows.push(row); },
    fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture failure is repairable" }),
    arm: () => {}, postReview: async () => { postReviewed++; }, close: () => {}, escalate: () => { escalated++; },
    dispatchFix: () => { dispatched++; }, claimFixAdmission: () => ({ admitted: true }),
    readTaskContractRevision: () => current,
    draftRefusalAmendments: async (candidates) => candidates.map((candidate) => {
      drafted++;
      return { taskId, sourceRunId: candidate.runId, classes: [], outcome: "drafted", prUrl: amendmentUrl };
    }),
  };
  for (const headSha of [nextHead, "c".repeat(40)]) await runSweep([{ ...pr, headSha }], deps);
  assert.deepEqual([drafted, dispatched, escalated], [1, 0, 0]);
  const green = await runSweep([{ ...pr, headSha: "d".repeat(40), checksState: "green", reviewState: "none", ciFailures: undefined }], deps);
  assert.equal(postReviewed, 1, `the task hold must not suppress an ordinary green-head review: ${JSON.stringify(green.actions)}`);
  const receipts = rows.filter((row) => row.step === "fix.scope_amendment" && row.outcome === "new-path-amendment-drafted");
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0]?.amendment_url, amendmentUrl);
  assert.equal(receipts[0]?.head_sha, actualRequest.head_sha);
  current = amended;
  await runSweep([pr], deps);
  assert.equal(dispatched, 1);
});

test("new-path refusals for every plan task-id shape suppress dispatch and escalation", async (t) => {
  for (const id of ["W3-T2", "W1-T9a", "PORTAL-T4"]) {
    await t.test(id, async (t) => {
      const actual = await scopeRound(t, "new-path", "same", id);
      const requestRow = actual.rows.find((row) => row.outcome === "new-path-amendment-needed");
      assert.ok(requestRow);
      const rows: Record<string, unknown>[] = [requestRow];
      let dispatched = 0, escalated = 0, drafted = 0;
      const pr: OpenPrView = { prNumber, prUrl, taskId: id, headSha: nextHead, checksState: "red", reviewState: "pending",
        unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(),
        body: `Remudero-Task: ${id}`,
        ciFailures: [{ name: "test-shard (1/8)", logTail: "not ok 1 - current repair" }] };
      const deps: SweepDeps = {
        ledgerPath: "/unused/new-path-scope-ledger", runId: "SWEEP-14819", now: () => now, readLedger: () => rows,
        appendLine: (_file, row) => { rows.push(row); },
        fixProgressJudge: async () => ({ verdict: "continue", reason: "fixture failure is repairable" }),
        arm: () => {}, postReview: async () => {}, close: () => {}, escalate: () => { escalated++; },
        dispatchFix: () => { dispatched++; }, claimFixAdmission: () => ({ admitted: true }),
        readTaskContractRevision: () => actual.admittedRevision,
        draftRefusalAmendments: async (candidates) => candidates.map((candidate) => {
          drafted++;
          return { taskId: id, sourceRunId: candidate.runId, classes: [], outcome: "drafted", prUrl: amendmentUrl };
        }),
      };
      await runSweep([{ ...pr, headSha: nextHead }, { ...pr, headSha: "c".repeat(40) }], deps);
      assert.deepEqual([drafted, dispatched, escalated], [1, 0, 0]);
    });
  }
});

test("W1-T14819 criterion 3: other scope refusals still escalate", async (t) => {
  const other = await scopeRound(t, "missing-shard");
  assert.equal(other.pushes, 1);
  assert.equal(other.issues.length, 1);
  assert.match(other.issues[0] ?? "", /shard-not-found/);
  assert.equal(other.rows.some((r) => r.outcome === "new-path-amendment-needed"), false);
  for (const refusal of [
    { reason: "path-not-changed", detail: missing.detail },
    { reason: "shard-not-found", detail: "" },
    { reason: "amended-shard-lint", detail: missing.detail + "; sizing: another blocker" },
  ]) {
    assert.deepEqual(newPathScopeRefusalPaths(taskId, refusal, [path]), []);
  }
  assert.deepEqual(newPathScopeRefusalPaths(taskId, missing, ["src/unrelated.ts"]), []);
});

for (const mainScope of ["behind", "resumed"] as const) {
  test(`a new-path hold uses the current contract when the round is ${mainScope}`, async (t) => {
    const actual = await scopeRound(t, "new-path", mainScope);
    assert.equal(actual.rows.some((row) => row.outcome === "amendment_merged"), mainScope === "resumed");
    const refusal = actual.rows.find((row) => row.outcome === "new-path-amendment-needed");
    assert.ok(refusal);
    assert.equal(refusal.contract_revision, actual.admittedRevision);
    assert.equal(newPathScopeRefusalCandidates(actual.rows, () => actual.admittedRevision).length, 1);
    assert.equal(actual.heldResult?.standDownReason, "new paths need a successor task record");
    assert.equal(actual.rows.filter((row) => row.step === "fix.dispatch").length, 1);
    assert.equal(actual.issues.length, 0);
  });
}

async function scopeRound(t: TestContext, mode: "new-path" | "missing-shard", mainScope: "same" | "behind" | "resumed" = "same", id = taskId) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", "Scope fixture");
  repo.git("config", "user.email", "scope-fixture@example.invalid");
  const declared = "src/lib/verified.ts";
  const branch = `run-${id}-1795967717000`;
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), text);
  };
  write(declared, "export const verified = 1;\n");
  repo.git("add", declared);
  repo.git("commit", "-qm", "seed a declared file");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("switch", "-qc", branch);
  write(declared, "export const verified = 2;\n");
  repo.git("commit", "-qam", "initial repair");
  repo.git("push", "-q", "origin", branch);
  const head = repo.git("rev-parse", "HEAD");
  const fixtureTask = parseTasksFromYaml(shard.replaceAll(taskId, id), shardPath)[0]!;
  const body = { id, title: fixtureTask.title, repo: "remudero", type: "implement", verify: "auto",
    author_class: "machine", origin: "console-followup:fixture", risk: "medium", depends_on: [],
    status: "queued", attempts: 0, priority: 3, files: [declared], acceptance: fixtureTask.acceptance };
  const earlierPath = "src/lib/already-admitted.ts";
  const files = mainScope !== "same" ? [declared, earlierPath] : [declared];
  const admitted = { ...body, files };
  const pinned = parseTasksFromYaml(stringify([admitted]), shardPath)[0]!;
  const machine = stringify([{ ...admitted, risk_ruling: { verdict: "low", action: "proceed", confidence: 0.9,
    reasons: ["bounded fixture"], judged_at: "2026-11-01T00:00:00.000Z", pin: taskRulingPin(pinned) } }]);
  const amendmentBase = ownedFixtureDir(t, "scope-amendment-base").dir;
  mkdirSync(join(amendmentBase, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(amendmentBase, dirname(declared)), { recursive: true });
  writeFileSync(join(amendmentBase, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(amendmentBase, shardPath), machine);
  writeFileSync(join(amendmentBase, declared), "export const verified = 1;\n");
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const rows: Record<string, unknown>[] = [];
  if (mainScope !== "same") {
    repo.git("switch", "-q", "main");
    write(earlierPath, "export const admitted = 1;\n");
    write("plan/tasks.yaml", "[]\n");
    write(shardPath, machine);
    writeFileSync(join(amendmentBase, earlierPath), "export const admitted = 1;\n");
    repo.git("add", earlierPath, "plan");
    repo.git("commit", "-qm", "merge the earlier scope amendment");
    repo.git("push", "-q", "origin", "main");
    repo.git("switch", "-q", branch);
    if (mainScope === "resumed") {
      rows.push({ step: "fix.scope_amendment", outcome: "created", task_id: id,
        pr_number: prNumber, head_sha: head, paths: [earlierPath] });
    }
  }
  const earlierKey = `scope:${id}:${prNumber}:${createHash("sha256").update(earlierPath).digest("hex").slice(0, 20)}`;
  const issues: string[] = [];
  let pushes = 0;
  const noPlanWrite = () => assert.fail("the rejected scope amendment must write no plan file");
  const options: Parameters<typeof runFixRung>[0] = {
    taskId: id, task: { id, title: fixtureTask.title, files: [declared], acceptance: fixtureTask.acceptance },
    runId: "scope-fixture", prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, guardRoundHead: true,
    initialReview: { state: "failure", criteria: [{ claim: "repair", proof: "unit test: repair", met: false,
      reason: "red", proof_exec: "not_executable" }], summary: "red", headSha: head, reviewerOutcome: "failure",
      capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false },
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        write(declared, "export const verified = 3;\n");
        write(path, "export const proof = 1;\n");
        return { provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${path}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false } satisfies WorkerResult;
      },
      fetchPrBody: async () => `Remudero-Task: ${id}`,
      fetchPrDiffFiles: async () => [declared],
      scopeAmendmentWritePorts: {
        repoDir: repo.dir, findShard: () => mode === "missing-shard" ? undefined : { path: shardPath, text: machine },
        lookupIdentity: (key) => mainScope === "resumed" && key === earlierKey
          ? { amendmentUrl, amendmentNumber: 7, merged: true } : undefined,
        probeExisting: () => undefined,
        worktreePathFor: () => amendmentBase, worktreeAdd: () => {}, worktreeRemove: () => {},
        machineFilingAdmission: checkoutAdmission,
        writeFile: noPlanWrite, gitAdd: noPlanWrite, gitCommit: noPlanWrite, gitPush: noPlanWrite, createPr: noPlanWrite,
        recordIdentity: noPlanWrite, updateBranch: noPlanWrite,
      },
      push: (_worktree, ref, sha) => { pushes++; repo.git("push", "-q", "origin", `${sha}:refs/heads/${ref}`); },
      readRemoteBranchHead: async () => remote.git("rev-parse", `refs/heads/${branch}`),
      waitForCiGreen: async () => assert.fail("scope is still missing"),
      runReview: async () => assert.fail("scope is still missing"),
      issues: { create: (_title, issue) => { issues.push(issue); return "https://github.com/acme/remudero/issues/1"; },
        listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: id, pr_number: prNumber, ...fields }); },
      say: () => {}, account: (worker) => worker,
    },
  };
  const result = await runFixRung(options);
  const heldResult = mode === "new-path" ? await runFixRung({
    ...options, initialReview: { ...options.initialReview, headSha: nextHead },
  }) : undefined;
  return { result, heldResult, pushes, issues, rows, admittedRevision: taskContractRevision(pinned) };
}
