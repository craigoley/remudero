import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { FIX_CASH_TOOLS } from "#src/lib/fix-fence.js";
import { restoreScopeAmendmentWork, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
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

test("W1-T16026 criterion 1: renderFixPrompt tells the next worker exactly what a refused scope request must save", async (t) => {
  for (const paths of [[outside], [outside, otherOutside]]) {
    await t.test(`retry ${paths.join(", ")}`, async (t) => {
      const h = fixture(t, false);
      const sortedPaths = [...paths].sort();
      await h.runRound(h.newPr(), { unmetCriteria: [], ciFailures }, () => `FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}`);
      const [refusal] = h.scopeRows();
      assert.equal(refusal?.outcome, "refused");
      assert.equal(refusal?.reason, "path-not-changed");
      assert.equal(refusal?.detail, sortedPaths[0]);
      assert.deepEqual(refusal?.paths, paths);
      assert.equal(h.rows.findLast(row => row.step === "fix.done")?.fix_outcome, "NEEDS_SCOPE");
      assert.equal(h.repo.git("diff", "--name-only"), "");

      const result = await h.sweep(({ prompt }, edit) => {
        const instruction = /^For this scope amendment retry, save edits to (.+) in the worktree\..*report FIX_OUTCOME: NEEDS_SCOPE (.+)\.$/m.exec(prompt);
        if (!instruction) return `FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}`;
        for (const path of instruction[1]!.split(", ")) edit(path);
        return `FIX_OUTCOME: NEEDS_SCOPE ${instruction[2]}`;
      });
      assert.equal(h.spawns.length, 2, result.actions[0]?.reason);
      assert.deepEqual(h.scopeRows().map(row => [row.outcome, row.reason, row.paths]), [
        ["refused", "path-not-changed", paths], ["created", undefined, paths],
      ], "the amendment must carry every path from the refused ask");
      assert.ok(h.spawns[1]!.prompt.includes(`Scope amendment refused (path-not-changed): ${paths.join(", ")};`));
      assert.ok(h.spawns[1]!.prompt.includes(
        `For this scope amendment retry, save edits to ${paths.join(", ")} in the worktree. ` +
          `The declared scope above governs commits. Leave the edits uncommitted and report FIX_OUTCOME: NEEDS_SCOPE ${paths.join(",")}.`,
      ));
      assert.ok(h.spawns[0]!.tools?.includes("Bash"));
      assert.deepEqual(h.spawns[1]!.tools, h.spawns[0]!.tools!.filter(tool => tool !== "Bash"));
      assert.deepEqual(h.spawns[1]!.cashTools, FIX_CASH_TOOLS);
      assert.deepEqual(h.amendments, [`scope-amendment/${taskId}-${prNumber}`]);
      assert.ok(h.amendedShards[0]!.includes(`files: [${[declared, ...sortedPaths.map(path => JSON.stringify(path))].join(", ")}]`));
      assert.equal(h.scopeRows().at(-1)?.recovery_status, "saved");
      assert.equal(h.repo.git("diff", "--name-only"), sortedPaths.join("\n"));
      assert.equal(h.repo.git("diff", "--cached", "--name-only"), "");
      assert.equal(h.repo.git("rev-parse", "HEAD"), h.headSha);
      assert.deepEqual(h.pushes, []);
      h.repo.git("restore", "--", ...paths);
      const restored = await restoreScopeAmendmentWork({ root: h.repo.dir, worktreePath: h.repo.dir,
        taskId, prNumber, amendmentNumber: 99, paths });
      assert.deepEqual(restored.sort(), sortedPaths);
      for (const path of paths) assert.equal(readFileSync(join(h.repo.dir, path), "utf8"), "export const value = 2;\n");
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
  const prompt = spawn.prompt.replace(/(<\/?untrusted_external_data[^>]* boundary=")[\w-]+(?=">)/g, "$1fixture");
  assert.equal(createHash("sha256").update(prompt).digest("hex"), "1aa8c819578b2fba32ea12cfd5db64676cbdfe0101ba705d6bac1d68a34f00ac");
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
  assert.deepEqual(h.scopeRows().map(row => [row.outcome, row.reason]), [["refused", "path-not-changed"]]);
  assert.equal(h.rows.find(row => row.step === "fix.commit_refused")?.scope_amendment_refusal, "path-not-changed");

  const result = await h.sweep(({ prompt }, edit) => {
    const instruction = /^For this scope amendment retry, save edits to (.+) in the worktree\..*report FIX_OUTCOME: NEEDS_SCOPE (.+)\.$/m.exec(prompt);
    assert.ok(instruction, "the gardener's fix round must receive the refused paths");
    for (const path of instruction[1]!.split(", ")) edit(path);
    return `FIX_OUTCOME: NEEDS_SCOPE ${instruction[2]}`;
  });

  assert.equal(result.actions.length, 1);
  assert.equal(h.spawns.length, 2);
  assert.deepEqual(h.scopeRows().map(row => [row.outcome, row.reason]), [
    ["refused", "path-not-changed"], ["created", undefined],
  ]);
  assert.deepEqual(h.amendments, [`scope-amendment/${taskId}-${prNumber}`]);
  assert.deepEqual(h.pushes, []);
  assert.equal(h.rows.some(row => typeof row.step === "string" && row.step.includes("escalat")), false);
});
