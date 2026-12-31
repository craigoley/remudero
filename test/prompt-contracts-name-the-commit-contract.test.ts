import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { bodyVsDiffContractLines, commitMessageContractLines } from "#src/lib/compaction.js";
import type { AlertLaneAlert } from "#src/lib/alert-lane.js";
import type { Config } from "#src/lib/config.js";
import type { Mount } from "#src/lib/mounts.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildReviewPrompt, reviewerVerdictContract } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { dispatchAlertFixRun, type AlertFixDispatchDeps } from "#src/run-task.js";

const ALERT: AlertLaneAlert = {
  source: "code-scanning",
  id: "401",
  severity: "medium",
  state: "open",
  createdAt: "2026-10-03T00:00:00Z",
  summary: "unused variable",
  url: "https://github.com/craigoley/remudero/security/code-scanning/401",
  path: "src/lib/some-non-critical-file.ts",
};

const MOUNT: Mount = { model: "fake-model", effort: "low", maxTurns: 5, contextBudget: 1000 };

/** Drive the real `dispatchAlertFixRun` over injected boundaries and return the prompt its spawn received. */
async function capturedAlertFixPrompt(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}prompt-contracts-alert-fix-`));
  let prompt = "";
  const deps: AlertFixDispatchDeps = {
    worktreeAdd: () => {},
    worktreeRemove: () => {},
    renderWorkerSettings: () => "/tmp/fake-settings.json",
    loadMounts: () => ({}) as never,
    resolveMount: () => MOUNT,
    spawn: async (args) => {
      prompt = args.prompt;
      return { sessionId: "s", text: "REPORT\nno pr\n", blocks: [], subtype: "success", isError: false } as unknown as WorkerResult;
    },
    ensureTaskTrailer: () => {},
    checkAcceptance: () => ({ ok: true, message: "fixture" }),
  };
  try {
    await dispatchAlertFixRun("craigoley", "remudero", { root } as Config, ALERT, join(root, "ledger.ndjson"), "ALERT-FIX-PC-1", deps);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  return prompt;
}

test("the alert-fix prompt carries the commit message contract", async () => {
  const prompt = await capturedAlertFixPrompt();
  assert.ok(prompt.includes(commitMessageContractLines().join("\n")), "the shared commit contract block is present verbatim");
  assert.ok(prompt.includes(bodyVsDiffContractLines().join("\n")), "the shared body-versus-diff block is present verbatim");
  assert.match(prompt, /header .*must be <= 100 CHARACTERS/s);
});

test("the alert-fix prompt names an explicit pull request title rule", async () => {
  const prompt = await capturedAlertFixPrompt();
  assert.match(prompt, /--title "type\(scope\): subject"/);
  assert.match(prompt, /PR TITLE: a conventional-commit subject of <= 100 characters/);
  assert.doesNotMatch(prompt, /gh pr create --fill --base main/, "the commit-derived title is no longer relied on");
});

test("the alert-fix prompt keeps the alert-fix lane's own report and trailer contract", async () => {
  const prompt = await capturedAlertFixPrompt();
  assert.match(prompt, /origin: alert#/);
  assert.match(prompt, /Remudero-Task: alert-craigoley-remudero-code-scanning-401/);
  assert.match(prompt, /End your REPORT with exactly: PR_URL: <the pull request url>/);
});

const REVIEW_INPUT = {
  task: { id: "W1-T1", acceptance: [{ claim: "a claim", proof: "unit test: some test" }] },
  prUrl: "https://github.com/craigoley/remudero/pull/1",
  owner: "craigoley",
  repo: "remudero",
  headSha: "a".repeat(40),
};

test("the reviewer prompt asks for a one-line explanation, not its reasoning", () => {
  const prompt = buildReviewPrompt(REVIEW_INPUT);
  assert.match(prompt, /End with a REPORT: one line per criterion naming what you ran and observed\./);
  assert.doesNotMatch(prompt, /your reasoning for each/);
  assert.doesNotMatch(prompt, /write out your reasoning/i);
});

test("the machine-readable reviewer verdict contract matches its pinned text", () => {
  // Hashes measured at origin/main 231b7673b, before the wording change in `buildReviewPrompt`; re-measured once
  // for W1-T11209, which deliberately names the clause budget in the contract (its criterion 3), and once for
  // W1-T11428, which deliberately adds the UNABLE verdict form for a reviewer that could not inspect, and once for
  // W1-T13849, which requires tagged (a)/(c) FAILs and gives (b) its own REVIEW_FOLLOW_UP line.
  // Re-measured for W1-T14161, which adds COUNTEREXAMPLE_PRODUCER_RULE to the contract's class block, and for
  // W1-T15490, which adds LIKELIHOOD_BAR_RULE right after it, and for Craig's 2026-12-03 R1 ruling, which adds
  // BLOCKING_DEFECT_RULE right after that.
  // W1-T15274 clarifies the UNABLE exception when the orchestrator already ran a socket proof.
  // W1-T16350 (Craig's 2026-12-07 ruling) adds PRODUCER_ANCHOR_RULE right after BLOCKING_DEFECT_RULE.
  const sha = (n: number) => createHash("sha256").update(reviewerVerdictContract(n), "utf8").digest("hex");
  assert.equal(sha(1), "9b1082f181324204fdb169a43d18b9e4507fa82e5ba49940931019f6ae414ce1");
  assert.equal(sha(3), "560cc1d89af0988a72297db0495508b676c023488f54cb2eb8391f55cbbde649");
});
