import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ratchetContractLines } from "#src/lib/compaction.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { buildFixDispatchEnvelope, readFixDispatchEnvelope, runSweep, type FixDispatchEvidence, type OpenPrView } from "#src/lib/sweep.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { buildFixRungDispatchArgs, runFixRung } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const taskId = "W1-T16026A";
const prNumber = 7;
const branch = `run-${taskId}-1`;
const prUrl = `https://github.com/acme/remudero/pull/${prNumber}`;
const declared = "src/declared.ts";
const outside = "src/shared.ts";
const otherOutside = "src/other.ts";
const task = { id: taskId, title: "repair the selector", files: [declared] };
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
const ciFailures = [{ name: "ci-shard (1/8)", logTail: "selector assertion failed" }];
type Worker = (args: SpawnWorkerArgs, edit: (path: string) => void) => string;

function fixture(t: TestContext, harnessCommitsFix = true) {
  const repo = gitRepo({ branch, scope: t });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  mkdirSync(join(repo.dir, "src"));
  for (const path of [declared, outside, otherOutside]) writeFileSync(join(repo.dir, path), "export const value = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const edit = (path: string) => writeFileSync(join(repo.dir, path), "export const value = 2;\n");
  edit(declared);
  repo.git("add", declared);
  repo.git("commit", "-qm", "initial pr edit");
  const headSha = repo.git("rev-parse", "HEAD");
  const rows: Record<string, unknown>[] = [];
  const spawns: SpawnWorkerArgs[] = [];
  const amendments: string[] = [];
  const amendedShards: string[] = [];
  const pushes: string[] = [];
  let rounds = 0;
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir,
    findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${declared}]\n` }),
    worktreePathFor: () => join(repo.dir, "amendment"),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (_path, text) => { amendedShards.push(text); }, gitAdd: () => {},
    gitCommit: () => "amendment-sha", gitPush: () => {},
    probeExisting: () => undefined,
    lookupIdentity: () => undefined, recordIdentity: () => {}, updateBranch: () => ({ ok: true }),
    createPr: ({ head }) => {
      amendments.push(head);
      return { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 };
    },
  };
  const now = Date.now();
  const newPr = (): OpenPrView => ({
    taskId, prNumber, prUrl, headSha, checksState: "red", reviewState: "pending", unmetCriteria: [],
    ciFailures, priorStrikes: 0, autoMergeArmed: false, lastActivityAt: new Date(now).toISOString(),
  });
  const ledgerPath = join(repo.dir, "ledger.ndjson");
  const judge = async () => ({ verdict: "continue" as const, reason: "attempt the repair" });
  const runRound = async (pr: OpenPrView, evidence: FixDispatchEvidence, worker: Worker) => {
    const runId = `fix-${++rounds}`;
    const args = buildFixRungDispatchArgs({ task, runId, prUrl, branch, worktreePath: repo.dir, mount,
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix } } as Config,
      budgetUsd: 10, strikeCap: 2, pr, evidence,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    });
    return runFixRung({ ...args, deps: {
      spawn: async (spawnArgs) => {
        spawns.push(spawnArgs);
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: worker(spawnArgs, edit), blocks: [],
          stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeAmendmentWritePorts: ports, fetchPrDiffFiles: async () => [declared], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      push: () => { pushes.push(repo.git("rev-parse", "HEAD")); }, waitForCiGreen: async () => "green",
      runReview: async () => ({ ...args.initialReview, state: "success", headSha: repo.git("rev-parse", "HEAD") }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"), fixProgressJudge: judge,
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath, ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: prNumber, run_id: runId,
        ts: new Date(now + rows.length).toISOString(), ...fields }); },
      say: () => {}, account: (result) => result,
    } });
  };
  const sweep = (worker: Worker) => runSweep([newPr()], {
    ledgerPath, runId: "sweep", now: () => now + 60_000, readLedger: () => [...rows],
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {}, escalate: () => {},
    fixProgressJudge: judge,
    dispatchFix: async (pr, evidence) => {
      const envelope = readFixDispatchEnvelope(buildFixDispatchEnvelope(pr, evidence, { fixKey: prUrl, decidedAtMs: now }));
      assert.ok(envelope);
      await runRound(envelope.pr, envelope.evidence, worker);
    },
  });
  const scopeRows = () => rows.filter(row => row.step === "fix.scope_amendment");
  return { repo, headSha, rows, spawns, amendments, amendedShards, pushes, newPr, runRound, sweep, scopeRows };
}

test("W1-T16026 criterion 1: a scope request for paths the round has not edited opens the amendment instead of a refusal", async (t) => {
  // W1-T15484: the untouched ask is judged on the request, so the round no longer refuses path-not-changed.
  for (const paths of [[outside], [outside, otherOutside]]) {
    await t.test(`ask ${paths.join(", ")}`, async (t) => {
      const h = fixture(t, false);
      const sortedPaths = [...paths].sort();
      await h.runRound(h.newPr(), { unmetCriteria: [], ciFailures }, () => `FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}`);
      assert.deepEqual(h.scopeRows().map(row => [row.outcome, row.reason, row.paths]), [["created", undefined, paths]]);
      assert.equal(h.scopeRows()[0]?.judged_on_request, true);
      assert.equal(h.rows.findLast(row => row.step === "fix.done")?.fix_outcome, "NEEDS_SCOPE");
      assert.equal(h.rows.some(row => row.step === "fix.commit_refused"), false);
      assert.equal(h.spawns.length, 1);
      assert.deepEqual(h.amendments, [`scope-amendment/${taskId}-${prNumber}`]);
      assert.ok(h.amendedShards[0]!.includes(`files: [${[declared, ...sortedPaths.map(path => JSON.stringify(path))].join(", ")}]`));
      assert.deepEqual(h.pushes, []);
      assert.equal(h.repo.git("rev-parse", "HEAD"), h.headSha);
    });
  }
});

test("W1-T16026 criterion 2: a round without the refusal keeps the prompt and write surface", async (t) => {
  const h = fixture(t);
  await h.runRound(h.newPr(), { unmetCriteria: [], ciFailures }, (_args, edit) => {
    edit(outside);
    return `FIX_OUTCOME: NEEDS_SCOPE ${outside}`;
  });
  const [spawn] = h.spawns;
  assert.ok(spawn);
  // The CI log envelope generates a fresh boundary every time. Hold its value constant for the byte comparison.
  const shelllessContract = ratchetContractLines({ shellless: true }).join("\n");
  assert.ok(spawn.prompt.includes(shelllessContract));
  const prompt = spawn.prompt.replace(shelllessContract, ratchetContractLines().join("\n"))
    .replace(/(<\/?untrusted_external_data[^>]* boundary=")[\w-]+(?=">)/g, "$1fixture");
  assert.equal(createHash("sha256").update(prompt).digest("hex"), "badbcd15a3afb61a40a1f606442b007a1d98b0fa3b934b7905139decfd34b1b3");
  assert.deepEqual(spawn.tools, ["Read", "Write", "Edit", "Grep", "Glob"]);
  assert.equal(spawn.cwd, h.repo.dir);
  assert.equal(spawn.permissionMode, "bypassPermissions");
  assert.equal(h.scopeRows()[0]?.outcome, "created", String(h.scopeRows()[0]?.detail));
  assert.equal(h.repo.git("diff", "--name-only"), outside);
  assert.equal(h.repo.git("rev-parse", "HEAD"), h.headSha);
  assert.deepEqual(h.pushes, []);

  const fixed = fixture(t);
  await fixed.runRound(fixed.newPr(), { unmetCriteria: [], ciFailures }, (_args, edit) => {
    edit(outside);
    return "FIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(selector): repair selector";
  });
  const refusal = fixed.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual(refusal?.undeclared, [outside]);
  assert.equal(fixed.repo.git("rev-parse", "HEAD"), fixed.headSha);
  assert.deepEqual(fixed.pushes, []);
});

test("W1-T16026 criterion 2: renderFixPrompt adds the retry line only when the sweep names retry paths", () => {
  // The CI log envelope generates a fresh boundary every time. Hold its value constant to compare renders.
  const render = (scopeRetryPaths?: readonly string[]) => renderFixPrompt({ task, round: 1, branch,
    evidence: { ciFailures }, scopeRetryPaths })
    .replace(/(<\/?untrusted_external_data[^>]* boundary=")[\w-]+(?=">)/g, "$1fixture");
  const plain = render();
  assert.doesNotMatch(plain, /scope amendment retry/);
  const line = `For this scope amendment retry, save edits to ${outside}, ${otherOutside} in the worktree. ` +
    `The declared scope above governs commits. Leave the edits uncommitted and report FIX_OUTCOME: NEEDS_SCOPE ${outside},${otherOutside}.`;
  const retry = render([outside, otherOutside]);
  assert.equal(retry.split("\n").filter(text => text === line).length, 1);
  assert.equal(retry.replace(`\n${line}\n`, ""), plain);
});

test("W1-T11060: fix-lane-commit-refused-non-test-paths-need-scope-path-not-changed-src-cli-commands-fix-t clears without a person", async (t) => {
  const h = fixture(t, false);
  await h.runRound(h.newPr(), { unmetCriteria: [], ciFailures }, () => `FIX_OUTCOME: NEEDS_SCOPE ${outside}`);
  // W1-T15484: the untouched ask is judged on the request, so no path-not-changed refusal reaches the ledger or a person.
  assert.deepEqual(h.scopeRows().map(row => [row.outcome, row.reason]), [["created", undefined]]);
  assert.equal(h.rows.some(row => row.step === "fix.commit_refused"), false);
  assert.deepEqual(h.amendments, [`scope-amendment/${taskId}-${prNumber}`]);
  assert.deepEqual(h.pushes, []);
  assert.equal(h.rows.some(row => typeof row.step === "string" && row.step.includes("escalat")), false);
});
