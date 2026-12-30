import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import {
  REVIEW_ENGINE_REVISION,
  claimReviewDecision,
  buildProofEnv,
  execWhitelistedProof,
  execWhitelistedProofAsync,
  memoizeProofExecutor,
  memoizeAsyncProofExecutor,
  preparePromisedReviewDecision,
  type WhitelistedProof,
  parseAcceptanceBlock,
  reviewDecisionDigest,
  reviewContractDigest,
  reviewInputDigest,
  type ReviewVerdict,
} from "#src/lib/review.js";
import { DEFAULT_SWEEP_POLICY, deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { reviewAttemptsForInput } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { writeMutantModule } from "#test/helpers/mutant-module.js";

const REVIEW_SOURCE = readFileSync(join(REPO_ROOT, "src/lib/review.ts"), "utf8");

const PR_4042 = "https://github.com/craigoley/remudero/pull/4042";
const TASK_4042 = "W1-T2857";
const HEAD_4042 = "eb44a4cab4e78a85c2fbb8e893b4225ab589cd4b";
const OLD_INPUT_DIGEST_4042 = "v1:b22335c7bb6f0e240d71dde42fe50d6323181e89f424fcfb4fe7a9e7f9061d25";
const OLD_DECISION_DIGEST_4042 = "v1:8dfa3c12ab6c35942fa0669bf9b983bc88862a23b7d3b76b579d8dc64efc12a7";
const DISPOSITION_NOW_4042_MS = Date.parse("2026-09-05T08:00:00.000Z");
const PR_BODY_4042 = [
  "Adds a reusable host-side verifier for the provider bind mounts that make a recycled container operational, rather than treating image identity as sufficient. The verifier compares only explicit source/destination/read-write expectations and emits one bounded JSON verdict; drift output never includes credential or config source paths or contents.",
  "",
  "The recycle derives expectations from the same pre-launch mount decisions, runs the verifier after the existing image-digest proof, and prints OK only when both contracts pass. Optional Codex/config directories that were absent remain intentional omissions. A failed postcondition leaves the newly started container running for diagnosis and performs no stop, removal, retry, or rollback.",
  "",
  "Validation: all 32 focused and existing recycle regressions pass on the Azure Linux host from a throwaway clone; the standalone verifier's three portable tests pass on macOS; typecheck and Bash syntax checks pass; the integration mutation proves that deleting the verifier lets a selected missing Codex mount falsely report success; `rmd preflight --fast` passes 16/16 after rebasing onto current `origin/main`.",
  "",
  "Acceptance:",
  "- a replacement with the pulled image but a missing expected Codex or provider-config mount fails the postcondition instead of printing the recycle OK verdict | unit test: test/container-runtime-contract.test.ts",
  "- the actual state and Claude mounts plus each optional mount selected before launch must match the exact host source, container destination and read-write mode | unit test: test/container-runtime-contract.test.ts",
  "- an optional Codex/config source absent before launch is omitted intentionally, is not created, and does not make the unchanged Claude-only launch fail | regression test: test/container-runtime-contract.test.ts",
  "- the standalone verifier returns bounded machine-readable healthy, drift and unreadable verdicts without exposing config contents, credentials, environment values or a full inspect payload | unit test: test/container-runtime-contract.test.ts",
  "- a failed runtime postcondition leaves the new container running and performs no stop, remove, retry or rollback action | unit test: test/container-runtime-contract.test.ts",
  "- image-digest verification, pause/drain sequencing, App authentication, reclaim and the existing Claude-only fallback remain unchanged | regression test: test/container-runtime-contract.test.ts",
  "- deleting the runtime-contract call lets a pulled-image container with missing expected provider mounts report success again | mutation test: test/container-runtime-contract.test.ts",
  "",
  "Remudero-Task: W1-T2857",
  "",
].join("\n");

// W1-T3580 fixture: console PR #12's exact head, replaying operator-session#console-pr-12-review-replay-2026-09-14.
const CONSOLE_PR = "https://github.com/craigoley/remudero-console/pull/12";
const CONSOLE_TASK = "W1-T3564";
const CONSOLE_HEAD = "c0ff33d0c0ff33d0c0ff33d0c0ff33d0c0ff33d0";
const CONSOLE_PR_BODY = [
  "Adds the private console's tests/ Vitest proof profile to the closed suite registry so console",
  "acceptance criteria route to real Vitest runs instead of falling back to prose review.",
  "",
  "Acceptance:",
  "- the console's initial load renders without a stale session banner | unit test: CONSOLE-T2 initial load renders",
  "- a dropped connection retry clears the banner once the console reconnects | unit test: CONSOLE-T2 retry banner clears",
  "",
  "Remudero-Task: W1-T3564",
  "",
].join("\n");
const CONSOLE_DECLARED_FILES = ["tests/console-initial-load.test.ts", "tests/console-retry-banner.test.ts"];

const consoleCappedTerminal: ReviewVerdict = {
  state: "failure",
  criteria: parseAcceptanceBlock(CONSOLE_PR_BODY).map((criterion) => ({
    ...criterion,
    met: false,
    reason: "no v1-routable dialect for the console suite",
    proof_exec: "not_executable",
  })),
  testTheater: false,
  summary: "capped under the v1 engine: neither CONSOLE-T2 proof had a routable dialect",
  floorDegraded: true,
  capped: true,
  keywordOnly: false,
  planOnly: false,
};

const consolePass: ReviewVerdict = {
  state: "success",
  criteria: parseAcceptanceBlock(CONSOLE_PR_BODY).map((criterion) => ({
    ...criterion,
    met: true,
    reason: "both CONSOLE-T2 Vitest proofs executed and passed",
    proof_exec: "executed_pass",
  })),
  testTheater: false,
  summary: "v2 engine: both CONSOLE-T2 proofs executed",
  floorDegraded: false,
  capped: false,
  keywordOnly: false,
  planOnly: false,
};

function legacyInputDigest(headSha: string, body: string): string {
  const encoded = JSON.stringify({ version: 1, headSha, body });
  return `v1:${createHash("sha256").update(encoded, "utf8").digest("hex")}`;
}

const oldFailure: ReviewVerdict = {
  state: "failure",
  criteria: parseAcceptanceBlock(PR_BODY_4042).map((criterion) => ({
    ...criterion,
    met: false,
    reason: "old engine semantic downgrade",
    proof_exec: "executed_pass",
  })),
  testTheater: false,
  summary: "old engine false failure",
  floorDegraded: false,
  capped: false,
  keywordOnly: false,
  planOnly: false,
};

test("W1-T2872: the exact PR #4042 old-engine row spends zero current-engine attempts and re-enters post-review", () => {
  assert.equal(legacyInputDigest(HEAD_4042, PR_BODY_4042), OLD_INPUT_DIGEST_4042, "the fixture is the observed exact body and head");
  const currentDigest = reviewInputDigest(HEAD_4042, PR_BODY_4042);
  const ledger = [{
    ts: "2026-09-05T05:40:57.234Z",
    step: "review.posted",
    task_id: TASK_4042,
    pr_url: PR_4042,
    head_sha: HEAD_4042,
    review_input_digest: OLD_INPUT_DIGEST_4042,
    review_decision_digest: OLD_DECISION_DIGEST_4042,
    decision_verdict: oldFailure,
  }];
  const attempts = reviewAttemptsForInput(ledger, TASK_4042, PR_4042, HEAD_4042, currentDigest);
  assert.deepEqual(attempts, { attempts: 0 });

  const view: OpenPrView = {
    prNumber: 4042,
    prUrl: PR_4042,
    taskId: TASK_4042,
    reviewState: "failure",
    checksState: "green",
    unmetCriteria: oldFailure.criteria,
    criteriaRecoverable: true,
    priorStrikes: 1,
    lastActivityAt: new Date(DISPOSITION_NOW_4042_MS - 139 * 60 * 1000 - 2766).toISOString(),
    headSha: HEAD_4042,
    autoMergeArmed: false,
    requiredContextsUnreadable: false,
    reviewPostRefused: false,
    reviewInputDigest: currentDigest,
    priorReviewAttemptsForInput: attempts.attempts,
  };
  const disposition = deriveDisposition(view, DEFAULT_SWEEP_POLICY, DISPOSITION_NOW_4042_MS);
  assert.equal(disposition.disposition, "post-review");
  assert.match(disposition.reason, /authoritative reviewer/);
});

test("W1-T2872: the current engine owns a new decision instead of replaying PR #4042's old terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-review-engine-rearm-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const currentDecision = reviewDecisionDigest({
    headSha: HEAD_4042,
    diff: "diff --git a/deploy/rmd-recycle.sh b/deploy/rmd-recycle.sh\n",
    report: "exact-head reviewer materialized",
    body: PR_BODY_4042,
    acceptance: parseAcceptanceBlock(PR_BODY_4042),
    declaredFiles: ["deploy/rmd-recycle.sh", "deploy/verify-runtime-contract.sh", "test/container-runtime-contract.test.ts"],
  });
  try {
    appendLedger(ledgerPath, {
      run_id: "review-PR4042-1788586678151",
      task_id: TASK_4042,
      step: "review.posted",
      pr_url: PR_4042,
      head_sha: HEAD_4042,
      review_decision_digest: OLD_DECISION_DIGEST_4042,
      decision_verdict: oldFailure,
      reviewer_outcome: "success",
    });
    const claim = await claimReviewDecision({ ledgerPath, taskId: TASK_4042, prUrl: PR_4042, digest: currentDecision });
    assert.equal(claim.kind, "owned", "the corrected reviewer must run; the old terminal is not replayable");
    if (claim.kind === "owned") claim.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the semantic scope-context bump rearms both identities while operational churn changes neither", () => {
  const previousRevision = "w1-t2946-codex-disposable-review-v1";
  assert.equal(REVIEW_ENGINE_REVISION, "trusted-proof-receipts-v1");
  const currentInput = reviewInputDigest(HEAD_4042, PR_BODY_4042, REVIEW_ENGINE_REVISION);
  assert.notEqual(currentInput, reviewInputDigest(HEAD_4042, PR_BODY_4042, previousRevision));
  assert.notEqual(currentInput, reviewInputDigest(`${HEAD_4042}a`, PR_BODY_4042, REVIEW_ENGINE_REVISION));
  assert.notEqual(currentInput, reviewInputDigest(HEAD_4042, `${PR_BODY_4042}edited`, REVIEW_ENGINE_REVISION));

  const material = {
    headSha: HEAD_4042,
    diff: "diff",
    report: "report",
    body: PR_BODY_4042,
    acceptance: parseAcceptanceBlock(PR_BODY_4042),
    declaredFiles: ["deploy/rmd-recycle.sh"],
  };
  const currentDecision = reviewDecisionDigest({ ...material, engineRevision: REVIEW_ENGINE_REVISION });
  assert.notEqual(currentDecision, reviewDecisionDigest({ ...material, engineRevision: previousRevision }));
  assert.equal(
    currentDecision,
    reviewDecisionDigest({
      ...material,
      engineRevision: REVIEW_ENGINE_REVISION,
      comments: ["new"],
      labels: ["queue"],
      scheduledAt: "later",
      provider: "claude",
      model: "opus",
      unrelatedMainSha: "changed",
    } as never),
    "comments, labels, scheduling, provider/model sampling and unrelated main movement are not decision inputs",
  );
});

test("W1-T2872 mutation: deleting the engine revision independently restores admission suppression and terminal replay", async () => {
  const source = REVIEW_SOURCE;
  const inputNeedle = "const encoded = JSON.stringify({ version: 2, engineRevision, headSha, body });";
  const decisionNeedle = "    engineRevision: input.engineRevision ?? REVIEW_ENGINE_REVISION,\n";
  assert.equal(source.split(inputNeedle).length - 1, 1, "the input-digest mutation target must be unique");
  assert.equal(source.split(decisionNeedle).length - 1, 1, "the decision-digest mutation target must be unique");

  const inputMutant = (await import(writeMutantModule(
    "review-input-revision-mutant.ts",
    source.replace(inputNeedle, "const encoded = JSON.stringify({ version: 2, headSha, body });"),
  ))) as typeof import("#src/lib/review.js");
  assert.equal(
    inputMutant.reviewInputDigest(HEAD_4042, PR_BODY_4042, REVIEW_ENGINE_REVISION),
    inputMutant.reviewInputDigest(HEAD_4042, PR_BODY_4042, "review-engine-pre-exact-head-v1"),
    "without the revision, an old-engine posting suppresses the current-engine admission again",
  );

  const decisionMutant = (await import(writeMutantModule(
    "review-decision-revision-mutant.ts",
    source.replace(decisionNeedle, ""),
  ))) as typeof import("#src/lib/review.js");
  const material = {
    headSha: HEAD_4042,
    diff: "diff",
    report: "report",
    body: PR_BODY_4042,
    acceptance: parseAcceptanceBlock(PR_BODY_4042),
  };
  assert.equal(
    decisionMutant.reviewDecisionDigest({ ...material, engineRevision: REVIEW_ENGINE_REVISION }),
    decisionMutant.reviewDecisionDigest({ ...material, engineRevision: "review-engine-pre-exact-head-v1" }),
    "without the revision, the old engine's terminal decision becomes replayable again",
  );
});

test("W1-T3580 console proof router rearm", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-console-proof-router-rearm-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const material = {
    headSha: CONSOLE_HEAD,
    diff: "diff --git a/tests/console-initial-load.test.ts b/tests/console-initial-load.test.ts\n",
    report: "console reviewer materialized at PR #12's exact head",
    body: CONSOLE_PR_BODY,
    acceptance: parseAcceptanceBlock(CONSOLE_PR_BODY),
    declaredFiles: CONSOLE_DECLARED_FILES,
  };
  // The v1 terminal: W1-T3564 had not yet advanced the revision, so both CONSOLE-T2 proofs
  // were judged not_executable and the review capped, exactly as observed on console PR #12.
  const v1TerminalDigest = reviewDecisionDigest({ ...material, engineRevision: "reviewer-scope-context-v1" });
  // The v2 identity: the same exact head and body, but under the revision this task advances to.
  const v2Digest = reviewDecisionDigest({ ...material, engineRevision: REVIEW_ENGINE_REVISION });
  assert.notEqual(v1TerminalDigest, v2Digest, "the v2 proof-routing revision must mint a fresh decision identity");
  try {
    appendLedger(ledgerPath, {
      run_id: "review-console-pr12-v1-capped-terminal",
      task_id: CONSOLE_TASK,
      step: "review.posted",
      pr_url: CONSOLE_PR,
      head_sha: CONSOLE_HEAD,
      review_decision_digest: v1TerminalDigest,
      decision_verdict: consoleCappedTerminal,
      reviewer_outcome: "success",
    });
    const claim = await claimReviewDecision({ ledgerPath, taskId: CONSOLE_TASK, prUrl: CONSOLE_PR, digest: v2Digest });
    assert.equal(
      claim.kind,
      "owned",
      "the v2 engine must execute both CONSOLE-T2 proofs rather than replaying the v1-capped terminal",
    );
    if (claim.kind === "owned") claim.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T3580 v2 decision repeats replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-console-proof-router-replay-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  const v2Digest = reviewDecisionDigest({
    headSha: CONSOLE_HEAD,
    diff: "diff --git a/tests/console-initial-load.test.ts b/tests/console-initial-load.test.ts\n",
    report: "console reviewer materialized at PR #12's exact head",
    body: CONSOLE_PR_BODY,
    acceptance: parseAcceptanceBlock(CONSOLE_PR_BODY),
    declaredFiles: CONSOLE_DECLARED_FILES,
  });
  try {
    const first = await claimReviewDecision({ ledgerPath, taskId: CONSOLE_TASK, prUrl: CONSOLE_PR, digest: v2Digest });
    assert.equal(first.kind, "owned", "the first v2 sweep must own and execute the CONSOLE-T2 proofs");
    if (first.kind === "owned") first.release();
    appendLedger(ledgerPath, {
      run_id: "review-console-pr12-v2-terminal",
      task_id: CONSOLE_TASK,
      step: "review.posted",
      pr_url: CONSOLE_PR,
      head_sha: CONSOLE_HEAD,
      review_decision_digest: v2Digest,
      decision_verdict: consolePass,
      reviewer_outcome: "success",
    });
    const second = await claimReviewDecision({ ledgerPath, taskId: CONSOLE_TASK, prUrl: CONSOLE_PR, digest: v2Digest });
    assert.equal(
      second.kind,
      "replay",
      "an identical second sweep under the unchanged v2 revision must dedupe, not spawn a duplicate review",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("W1-T10952: review reuse rejects changed source or execution context while a genuine compatible result remains reusable", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-compatible-"));
  const oldPath = process.env.PATH;
  try {
    const cwd = join(root, "head"), donor = join(root, "donor");
    mkdirSync(cwd); mkdirSync(donor);
    symlinkSync(donor, join(cwd, "node_modules"), "dir");
    const source = join(cwd, "answer.ts");
    const proof = (): WhitelistedProof => ({ kind: "grep", command: "grep", args: ["-arn", "--", "approved", "answer.ts"], label: "answer.ts" });
    for (const asyncMode of [false, true]) {
      writeFileSync(source, "approved\n");
      const sync = memoizeProofExecutor(execWhitelistedProof);
      const asyncExec = memoizeAsyncProofExecutor(execWhitelistedProofAsync);
      const exec = () => asyncMode ? asyncExec(proof(), cwd) : sync.exec(proof(), cwd);
      const runs = () => asyncMode ? asyncExec.uniqueRuns() : sync.uniqueRuns();
      assert.equal(await exec(), "pass");
      assert.equal(await exec(), "pass");
      assert.equal(runs(), 1, "a genuine compatible result remains reusable");
      writeFileSync(source, "rejected\n");
      assert.equal(await exec(), "fail", "an in-place source edit cannot replay approval");
      assert.equal(runs(), 2, "changed source is executed again");
      writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, changed: asyncMode }));
      await exec();
      assert.equal(runs(), 3, "changed dependency inputs are observed");
      renameSync(donor, donor + "-old"); mkdirSync(donor);
      await exec();
      assert.equal(runs(), 4, "a replaced dependency donor cannot inherit the receipt");
      rmSync(donor + "-old", { recursive: true });
      process.env.PATH = `${oldPath}:/rmd-compatible-context-control`;
      await exec();
      assert.equal(runs(), 5, "the production environment producer changes execution identity");
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      const unknown = asyncMode ? memoizeAsyncProofExecutor(execWhitelistedProofAsync) : memoizeProofExecutor(execWhitelistedProof);
      const runUnknown = () => typeof unknown === "function" ? unknown(proof(), cwd) : unknown.exec(proof(), cwd);
      writeFileSync(source, "approved\n");
      symlinkSync(source, join(cwd, "linked-source"));
      assert.equal(await runUnknown(), "pass");
      assert.equal(await runUnknown(), "pass");
      assert.equal(unknown.uniqueRuns(), 2, "an unknown source context executes instead of lending approval");
      rmSync(join(cwd, "linked-source"));
      if (asyncMode) {
        writeFileSync(join(cwd, ".git"), "gitdir: /missing-review-head-control\n");
        const noHead = memoizeAsyncProofExecutor(execWhitelistedProofAsync);
        assert.equal(await noHead(proof(), cwd), "pass");
        assert.equal(await noHead(proof(), cwd), "pass");
        assert.equal(noHead.uniqueRuns(), 2, "a head the real git reader cannot observe lends no receipt");
        rmSync(join(cwd, ".git"));
      }
      mkdirSync(join(cwd, "test"), { recursive: true });
      writeFileSync(join(cwd, "test/mutating.test.mjs"), `
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
test("a proof that changes its own source inputs", () => {
  const before = readFileSync("answer.ts", "utf8");
  writeFileSync("answer.ts", "rejected\\n");
  assert.equal(before, "approved\\n");
});
`);
      const mutatingProof = (): WhitelistedProof => ({ kind: "test", command: "node",
        args: ["--test", "--test-reporter=tap", "test/mutating.test.mjs"], label: "test/mutating.test.mjs" });
      const changing = asyncMode ? memoizeAsyncProofExecutor(execWhitelistedProofAsync) : memoizeProofExecutor(execWhitelistedProof);
      const runChanging = () => typeof changing === "function" ? changing(mutatingProof(), cwd) : changing.exec(mutatingProof(), cwd);
      for (let attempt = 0; attempt < 2; attempt++) {
        writeFileSync(source, "approved\n");
        assert.equal(await runChanging(), "pass");
      }
      assert.equal(changing.uniqueRuns(), 2, "a source changed by the actual proof child cannot lend a receipt");
    }
    const material = { headSha: HEAD_4042, body: PR_BODY_4042, diff: "diff", report: "report", acceptance: parseAcceptanceBlock(PR_BODY_4042) };
    const decision = () => preparePromisedReviewDecision({ input: material, task: { id: "W1-T10952" },
      ledgerPath: join(root, "ledger.ndjson"), prUrl: PR_4042 });
    const digest = (await decision()).decisionDigest;
    const contract = { taskId: "W1-T10952", acceptance: material.acceptance };
    const contractDigest = reviewContractDigest(contract);
    assert.equal((await decision()).decisionDigest, digest);
    assert.equal(reviewContractDigest(contract), contractDigest);
    process.env.PATH = `${oldPath}:/rmd-review-context-control`;
    assert.notEqual((await decision()).decisionDigest, digest, "production decision preparation binds the actual runtime context");
    assert.notEqual(reviewContractDigest(contract), contractDigest, "semantic stability cannot borrow a contract from a different execution context");
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    // A fresh native session must load each alternate engine; the suite itself keeps its literal module imports.
    const engineDigests = (modulePath: string): string[] => JSON.parse(execFileSync(process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", `
const review = await import(process.argv[1]);
const material = JSON.parse(process.argv[2]);
console.log(JSON.stringify([review.reviewDecisionDigest(material), review.reviewDecisionDigest(material)]));
`, modulePath, JSON.stringify(material)],
      { cwd: REPO_ROOT, env: buildProofEnv({ ...process.env, HOME: root, TMPDIR: root }), encoding: "utf8", timeout: 60_000 }));
    const canonicalEngine = engineDigests(join(REPO_ROOT, "src/lib/review.ts"));
    assert.equal(canonicalEngine[0], canonicalEngine[1]);
    const changedEngine = engineDigests(writeMutantModule("review-compatible-source.ts", REVIEW_SOURCE + "\n// changed reviewer source\n"));
    assert.equal(changedEngine[0], changedEngine[1], "the newly loaded source is reusable within its own compatible context");
    assert.notEqual(changedEngine[0], canonicalEngine[0], "a newly loaded reviewer binds its own source bytes");
    const unknownEngine = engineDigests(writeMutantModule("review-unknown-source.ts",
      REVIEW_SOURCE.replace('proofSourceIdentity(join(REVIEW_ROOT, "src"), false)',
        'proofSourceIdentity(join(REVIEW_ROOT, "missing-review-source"), false)')));
    assert.notEqual(unknownEngine[0], unknownEngine[1],
      "an unavailable source identity cannot replay approval even in the same process");
  } finally {
    if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
});
