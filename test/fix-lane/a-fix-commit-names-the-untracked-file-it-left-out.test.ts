/**
 * W1-T15828 — a successful fix commit ledgers each undeclared path it left out.
 *
 * `commitWorkerEdits` stages only the declared surface and returns the undeclared paths it left out; the fix rung
 * used to discard that list, so a brand-new untracked file the worker never named was recorded nowhere. These drive
 * the REAL `runFixRung` and the REAL `harnessCommitForShellLessWorker` against a throwaway git repo and origin.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { undeclaredPathsLedgerFields } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { Mount } from "#src/lib/mounts.js";
import type { CriterionVerdict, ReviewVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
const TASK_ID = "W1-T15828X";
const DECLARED = "src/declared.ts";

function failedReview(): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  const criterion: CriterionVerdict = {
    claim: "the fix lands", proof: "unit test: the fix lands", met: false, reason: "still blocked", proof_exec: "not_executable",
  };
  return {
    state: "failure", criteria: [criterion], testTheater: false, summary: "blocked", floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha: "head-a", reviewerOutcome: "failure",
  };
}

function worker(text: string): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 1, numTurns: 2, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false,
  };
}

/** One fix round: the worker edits the declared file and also writes each of `siblings` as a brand-new untracked file. */
async function successfulFixRound(root: string, siblings: readonly string[]) {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  const origin = mkdtempSync(join(root, `${RMD_TMP_PREFIX}origin-`));
  git(origin, "init", "-q", "--bare", "-b", "main");
  const repo = mkdtempSync(join(root, `${RMD_TMP_PREFIX}repo-`));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  mkdirSync(join(repo, "src"));
  writeFileSync(join(repo, DECLARED), "before\n");
  git(repo, "add", DECLARED);
  git(repo, "commit", "-q", "-m", "seed");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
  const lines: Array<{ step: string } & Record<string, unknown>> = [];
  await runFixRung({
    taskId: TASK_ID,
    runId: `${TASK_ID}-run`,
    task: { id: TASK_ID, title: "fix lands", files: [DECLARED] },
    prUrl: "https://github.com/acme/remudero/pull/15828",
    branch: `run-${TASK_ID}-1`,
    worktreePath: repo,
    initialSessionId: "initial-session",
    mount: MOUNT,
    settingsFile: join(root, "settings.json"),
    config: { root, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10,
    strikeCap: 1,
    initialReview: failedReview(),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: root, reviewerMount: MOUNT },
    deps: {
      spawn: async (_args: SpawnWorkerArgs) => {
        writeFileSync(join(repo, DECLARED), "after\n");
        for (const path of siblings) writeFileSync(join(repo, path), "never named by the worker\n");
        return worker("REPORT\nCOMMIT_MESSAGE: fix(x): change the declared file");
      },
      waitForCiGreen: async () => "green" as const,
      runReview: async () => failedReview(),
      fetchPrBody: async () => "REPORT",
      push: () => {},
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(root, "ledger.ndjson"),
      log: (step: string, extra?: Record<string, unknown>) => lines.push({ step, ...(extra ?? {}) }),
      say: () => {},
      account: (result: WorkerResult) => result,
    },
  });
  return {
    lines,
    commitSha: git(repo, "rev-parse", "HEAD").trim(),
    committed: git(repo, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean),
    untracked: git(repo, "ls-files", "--others", "--exclude-standard", "--", "src").split("\n").filter(Boolean),
  };
}

test("W1-T15828 criterion 1: a successful fix commit ledgers the brand-new untracked file it left out", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15828-a-`));
  try {
    const round = await successfulFixRound(root, ["src/brand-new-sibling.ts"]);
    assert.equal(round.lines.some((line) => line.step === "fix.commit_refused"), false, "the round's commit landed");
    const done = round.lines.find((line) => line.step === "fix.done");
    assert.deepEqual(done?.undeclared, ["src/brand-new-sibling.ts"]);
    assert.equal("undeclared_omitted" in (done ?? {}), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15828 criterion 2: a successful fix commit still stages only the declared file beside that untracked sibling", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15828-b-`));
  try {
    const round = await successfulFixRound(root, ["src/brand-new-sibling.ts"]);
    assert.deepEqual(round.committed, [DECLARED]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15828 criterion 3: a successful fix commit caps its left-out list like a refusal row", async () => {
  assert.deepEqual(undeclaredPathsLedgerFields([]), {});
  const many = Array.from({ length: 25 }, (_, i) => `src/spray-${String(i).padStart(2, "0")}.ts`);
  const fields = undeclaredPathsLedgerFields(many);
  assert.equal((fields.undeclared as string[]).length, 20);
  assert.equal(fields.undeclared_omitted, 5);
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15828-c-`));
  try {
    const round = await successfulFixRound(root, many);
    const done = round.lines.find((line) => line.step === "fix.done");
    assert.deepEqual(done?.undeclared, fields.undeclared);
    assert.equal(done?.undeclared_omitted, 5);
    assert.deepEqual(round.committed, [DECLARED]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T19417 criterion 1: the undeclared-path cap and its fix.done ledger record are identified from the fix commit path", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t19417-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const siblings = Array.from({ length: 25 }, (_, i) => `src/sibling-${String(i).padStart(2, "0")}.ts`);
  const round = await successfulFixRound(root, siblings);
  assert.deepEqual(round.committed, [DECLARED]);
  assert.deepEqual(round.untracked, siblings);

  const done = round.lines.find((line) => line.step === "fix.done" && line.subtype === "success");
  assert.ok(done, "the successful round recorded fix.done");
  assert.deepEqual(done.undeclared, siblings.slice(0, 20));
  assert.equal(done.undeclared_omitted, 5);
  assert.equal(done.harness_commit_sha, round.commitSha);
});
