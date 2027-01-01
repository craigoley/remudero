import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { runFixRung, workerAcceptanceProofSpawner } from "#src/cli/commands/fix.js";
import { buildBaseProofDirAsync } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { cleanTypecheckPort, fixCommandHost } from "#test/helpers/run-task-test.js";

test("W1-T20541 criterion 1: runFixRung continues after a no-progress reproduction turn and records the final stop", async (t) => {
  type Run = Parameters<typeof runFixRung>[0];
  const taskId = "W1-T20541";
  const branch = `run-${taskId}-1`;
  const repo = gitRepo({ scope: t, branch });
  const source = "src/parser.txt";
  const file = "test/parser.test.ts";
  const title = "the producer rejects a torn row";
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  const commit = (subject: string) => {
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
    return repo.git("rev-parse", "HEAD");
  };
  const linkDeps = (cwd: string) => symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"), "dir");
  put(".gitignore", "node_modules\nstate/\n");
  put("test/setup/tmp-hygiene.ts", "");
  put(source, "base");
  // The candidate and reviewed head both pass: the reproduction turn makes no progress.
  put(file, [
    'import { readFileSync } from "node:fs";',
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    `test("${title}", () => assert.notEqual(readFileSync("${source}", "utf8"), "base"));`,
    "",
  ].join("\n"));
  const base = commit("test: seed the parser proof");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  put(source, "reviewed");
  const reviewed = commit("fix: propose the parser");
  linkDeps(repo.dir);

  const criterion: CriterionVerdict = { claim: title, proof: `grep: ${title} in ${file}`, met: false,
    proof_exec: "executed_pass",
    reason: "proof passes — NOTE: reviewer judged the proof non-responsive (semantic downgrade): torn rows are still accepted" };
  const review: Run["initialReview"] = { state: "failure", criteria: [criterion], summary: "parser still accepts torn rows",
    headSha: reviewed, testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, reviewerOutcome: "success" };
  const worker: WorkerResult = {
    sessionId: "reproduction-session", subtype: "success", costUsd: 0, numTurns: 1,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(parser): reject torn rows",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  };
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const rows: Array<Record<string, unknown>> = [];
  const commits: string[] = [];
  const pushes: string[] = [];
  const events: string[] = [];
  let turns = 0;
  const checks = () => rows.filter(row => row.step === "fix.reproduction_check");
  const done = () => rows.filter(row => row.step === "fix.done");
  const continuations: Array<{ args: SpawnWorkerArgs; checks: number; done: number; pushes: number; head: string }> = [];
  const run: Run = {
    taskId, task: { id: taskId, title, files: [source, file], acceptance: [criterion] },
    runId: "needs-reproduction-final-stop", prUrl: "https://github.com/acme/remudero/pull/7", branch,
    worktreePath: repo.dir, initialSessionId: "initial-session", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 1, initialReview: review,
    partialRepairTypecheck: { typecheck: cleanTypecheckPort },
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture handoff" }),
    buildReproductionTree: async (criteria, cwd, deps) => {
      const tree = await buildBaseProofDirAsync(criteria, cwd, deps);
      if (tree.baseIsCheckout) linkDeps(tree.baseCheckoutDir!);
      return tree;
    },
    workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain") }),
      spawn: workerAcceptanceProofSpawner,
    },
    deps: {
      spawn: async (args) => {
        turns += 1;
        assert.ok(turns <= 2, "a worker turn without a new commit must stop the reproduction loop");
        if (turns > 1) {
          events.push("continuation");
          continuations.push({ args, checks: checks().length, done: done().length, pushes: pushes.length,
            head: repo.git("rev-parse", "HEAD") });
          // Leave HEAD unchanged so this turn stops the loop after the failed measurement.
          events.push("stop without a new commit");
          return worker;
        }
        events.push("candidate");
        put(source, `candidate ${commits.length + 1}`);
        commits.push(commit(`fix: parser candidate ${commits.length + 1}`));
        return worker;
      },
      push: (_cwd, _branch, sha) => { pushes.push(sha!); },
      fixProgressJudge: async (input) => {
        if (input.rounds.length === 0) return { verdict: "continue", reason: "try the review" };
        return { verdict: "escalate", loop: "no reproduction", reason: "the candidate still passes on the reviewed head" };
      },
      waitForCiGreen: async () => "green",
      runReview: async () => review,
      fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => [source, file],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readHeadShaForProvenance: () => reviewed,
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => {
        rows.push({ step, task_id: taskId, pr_number: 7, ...fields });
        if (step === "fix.reproduction_check" || step === "fix.done") events.push(step);
      },
      say: () => {}, account: result => result,
    },
  };

  const result = await runFixRung(run, fixCommandHost());
  assert.equal(result.outcome, "escalated", result.reason);
  assert.equal(turns, 2, "a failed reproduction measurement must continue to the worker turn that stops without a new commit");
  assert.equal(commits.length, 1);
  assert.equal(continuations.length, 1);
  assert.deepEqual(events, ["candidate", "fix.reproduction_check", "continuation", "stop without a new commit", "fix.done"]);
  for (const [index, { args, ...continuedAfter }] of continuations.entries()) {
    assert.deepEqual(continuedAfter, { checks: index + 1, done: 0, pushes: 0, head: commits[index] },
      "the failed measurement gets a continuation before any push or premature fix.done");
    assert.equal(args.resumeSessionId, worker.sessionId);
    assert.equal(args.cwd, repo.dir);
    assert.match(args.prompt, /REPRODUCTION REQUIRED/);
    assert.ok(args.prompt.includes(title));
  }
  assert.deepEqual(pushes, []);
  assert.deepEqual(checks().map(({ head_sha, reviewed_head_sha, base_sha, turn, state, criteria }) =>
    ({ head_sha, reviewed_head_sha, base_sha, turn, state, criteria })), commits.map((head, turn) => ({
    head_sha: head, reviewed_head_sha: reviewed, base_sha: base, turn, state: "not-reproduced",
    criteria: [{ index: 1, test: title, head: "pass", reviewed: "pass", base: "fail" }],
  })));
  assert.equal(done().length, 1);
  const final = done()[0]!;
  assert.equal(final.fix_outcome, "NEEDS_REPRODUCTION");
  assert.equal(final.worker_fix_outcome, "FIXED");
  assert.equal(final.unpushed_head_sha, commits[0]);
  assert.equal(final.pushed_head_sha, undefined);
  assert.equal(final.reason,
    "The proof-named tests did not reproduce the review failure and the round made no further reproduction progress.");
  assert.equal(typeof final.round_id, "string");
  assert.ok(checks().every(row => row.round_id === final.round_id));
  assert.ok(rows.indexOf(final) > rows.indexOf(checks()[0]!));
});
