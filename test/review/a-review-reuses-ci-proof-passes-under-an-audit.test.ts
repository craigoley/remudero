import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { PROOF_REUSE_SHADOW_STEP, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { setProofSandboxForTests } from "#src/lib/review.js";
import { buildBaseProofDirAsync } from "#src/lib/check-proof.js";
import { spawnWorker } from "#src/lib/worker.js";
// @ts-expect-error the hosted gate is a plain .mjs module.
import * as gate from "#scripts/proof-discrimination-gate.mjs";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const owner = "acme", repo = "remudero", prUrl = `https://github.com/${owner}/${repo}/pull/14745`;
const diff = "diff --git a/src/proofs.ts b/src/proofs.ts\n--- a/src/proofs.ts\n+++ b/src/proofs.ts\n@@ -1 +1 @@\n-old\n+new\n";
const unexpected = () => { throw new Error("unexpected review fixture dependency"); };
const proof = (i: number) => `grep: proof-${i}-marker in src/proofs.ts`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

const endedProof = "unit test: test/ended-run.test.ts";

/** `account` is the fleet's own for a `unit test:` proof: another repository's proofs need a suite registry. */
function fixture(t: TestContext, withBase = false, account = owner) {
  setProofSandboxForTests({ mode: "unsandboxed", reason: "disposable proof fixture" });
  t.after(() => setProofSandboxForTests());
  const checkout = gitRepo({ scope: t, kind: "proof-audit" });
  // A `unit test:` proof whose run is killed from outside while this file exists, as a host's time limit kills one.
  const stop = join(checkout.dir, ".git", "stop-proof");
  const path = join(checkout.dir, "src/proofs.ts");
  const base = withBase ? gitRepo({ scope: t, cloneFrom: checkout.dir, kind: "proof-audit-base" }) : undefined;
  if (base) {
    mkdirSync(join(base.dir, "src"));
    writeFileSync(join(base.dir, "src/proofs.ts"), "export const base = true;\n");
    base.git("add", ".");
    base.git("commit", "-qm", "fixture base");
  }
  for (const [file, contents] of Object.entries({
    "src/proofs.ts": Array.from({ length: 100 }, (_, i) => `export const marker${i} = "proof-${i}-marker";`).join("\n") + "\n",
    "scripts/proof-discrimination-gate.mjs": "export {};\n",
    [gate.PROOF_DISCRIMINATION_WORKFLOW]: "name: Proof discrimination\n",
    ...(account === owner ? {} : {
      ".gitignore": "node_modules\n",
      "test/setup/tmp-hygiene.ts": "export {};\n",
      "test/ended-run.test.ts": `import { existsSync } from "node:fs";
import { test } from "node:test";
test("ends", async () => {
  if (!existsSync(${JSON.stringify(stop)})) return;
  process.kill(process.ppid, "SIGKILL");
  await new Promise(resolve => setTimeout(resolve, 200));
});
`,
    }),
  })) {
    mkdirSync(dirname(join(checkout.dir, file)), { recursive: true });
    writeFileSync(join(checkout.dir, file), contents);
  }
  if (account !== owner) symlinkSync(join(REPO_ROOT, "node_modules"), join(checkout.dir, "node_modules"));
  checkout.git("add", ".");
  let headSha: string;
  const advance = () => {
    checkout.git("commit", "--allow-empty", "-qm", "fixture head");
    headSha = checkout.git("rev-parse", "HEAD");
    return headSha;
  };
  advance();
  const host: ReviewCommandHost = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: value => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: event => event, ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
    lintPlanForReview: unexpected, liveWorkerRunIds: new Set(), materializeReviewWorktree: unexpected,
    readHeadShaRest: () => headSha, readMainPlanTreeSha: unexpected,
    realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
    reviewPostedDescription: verdict => verdict.summary, reviewWorkerLockId: runId => runId,
    reviewerClockBoundMs: () => 60_000, reviewSubjectGit: unexpected,
  };
  const digests = gate.executorDigestsAt(checkout.dir);
  const review = async (proofs: string[], options: {
    hosted?: Array<"pass" | "fail" | "executed_stale" | undefined>; overrides?: Record<string, unknown>;
    hostedBase?: string; runHead?: string; diff?: string; repository?: string; grepBase?: boolean;
  } = {}) => {
    const acceptance = proofs.map((p, index) => ({ claim: `marker ${index} exists`, proof: p }));
    const body = `## Acceptance\n${acceptance.map(c => `- claim: ${c.claim}\n  proof: ${c.proof}`).join("\n")}\n`;
    const hosted = options.hosted ?? proofs.map(() => "pass" as const);
    const baseProof = options.grepBase ? await buildBaseProofDirAsync(acceptance, checkout.dir) : undefined;
    if (baseProof?.baseCheckoutDir) t.after(() => rmSync(baseProof.baseCheckoutDir!, { recursive: true, force: true }));
    const recordBaseSha = options.grepBase ? checkout.git("merge-base", "origin/main", "HEAD") : base?.git("rev-parse", "HEAD");
    const line = gate.resultLine({ format: gate.RESULT_FORMAT, head_sha: headSha, base_sha: recordBaseSha, proof_sandbox: "bwrap", body_digest: sha(body),
      executor_digest: digests.executor_digest, workflow_digest: digests.workflow_digest,
      proofs: proofs.flatMap((p, index) => hosted[index] === undefined ? [] : [{ proof: p, verdict: hosted[index],
        head: hosted[index] === "fail" ? "fail" : "pass", base: hosted[index] === "executed_stale" ? "pass" : options.hostedBase ?? "no-match" }]),
      ...options.overrides });
    const rows: Array<Record<string, unknown>> = [];
    const repository = options.repository ?? repo;
    const result = await withGhShim([
      { when: "pr diff", stdout: options.diff ?? diff },
      { when: "actions/workflows/proof-discrimination-gate.yml/runs", stdout: JSON.stringify({ workflow_runs: [
        { id: 77, head_sha: options.runHead ?? headSha, path: gate.PROOF_DISCRIMINATION_WORKFLOW, conclusion: "success", event: "pull_request" },
      ] }) },
      { when: "actions/runs/77/jobs", stdout: JSON.stringify({ jobs: [
        { id: 88, run_id: 77, name: gate.PROOF_DISCRIMINATION_JOB, head_sha: headSha, conclusion: "success" },
      ] }) },
      { when: "actions/jobs/88/logs", stdout: line },
      { when: "api", stdout: "{}" },
    ], () => runReview(host, { owner: account, repo: repository, prUrl: prUrl.replace(`/${owner}/${repo}/`, `/${account}/${repository}/`),
      task: { id: "W1-T14745", acceptance, files: ["src/proofs.ts"] }, report: body,
      settingsFile: join(checkout.dir, "settings.json"), config: { root: checkout.dir } as never,
      headCheckoutDir: checkout.dir, ledgerPath: join(checkout.dir, ".git", "ledger.ndjson"), runId: "proof-audit",
      baseCheckoutDir: baseProof?.baseCheckoutDir ?? base?.dir,
      baseIsCheckout: baseProof?.baseIsCheckout ?? base !== undefined, baseIsGrepTree: baseProof?.baseIsGrepTree,
      log: (step, extra) => rows.push({ step, ...extra }), say: () => {}, account: result => result,
      shadow: true, spawnReviewer: false, readReviewReuseFacts: () => undefined, runtimeImageSha: null,
    }));
    const shadow = rows.find(row => row.step === PROOF_REUSE_SHADOW_STEP);
    assert.ok(shadow);
    return { result, shadow, disagreements: rows.filter(row => row.step === "proof_reuse.disagreement") };
  };
  return { advance, review, path, checkout, stop, auditDir: join(checkout.dir, ".git", "review-proof-audit") };
}

const training = Array.from({ length: 12 }, (_, i) => proof(i));

const auditedAt = (head: string, p: string) => parseInt(sha(JSON.stringify([head, p])).slice(0, 8), 16) / 2 ** 32 < 2 / (training.length + 2);

function sampledProofs(head: string) {
  const candidates = Array.from({ length: 88 }, (_, i) => proof(i + training.length));
  const isAudited = (p: string) => auditedAt(head, p);
  const audited = candidates.find(isAudited);
  const reused = candidates.find(p => !isAudited(p));
  assert.ok(audited && reused);
  return { audited, reused };
}

test("W1-T14745 criterion 1: a hosted pass outside the audit skips the host and identifies its run and job", async t => {
  const f = fixture(t, true);
  const cold = await f.review(training);
  assert.equal(cold.result.proofUniqueRuns, training.length * 2);
  const { reused } = sampledProofs(f.advance());
  const { result } = await f.review([reused]);
  assert.equal(result.proofUniqueRuns, 0);
  assert.equal(result.criteria[0]?.met, true);
  assert.equal(result.criteria[0]?.proof_exec, "executed_pass");
  assert.match(result.criteria[0]!.reason, /reused hosted proof PASS \(run 77, job 88\)/);
  const differentBase = await f.review([reused], { overrides: { base_sha: "f".repeat(40) } });
  assert.equal(differentBase.result.proofUniqueRuns, 2);
});

test("W1-T14745 criterion 1: repeated identical proofs reuse one all-pass hosted outcome", async t => {
  const f = fixture(t, true);
  await f.review(training);
  const { reused } = sampledProofs(f.advance());
  const { result, shadow } = await f.review([reused, reused]);
  assert.equal(result.proofUniqueRuns, 0);
  assert.deepEqual(result.criteria.map(c => c.met), [true, true]);
  assert.ok(result.criteria.every(c => /reused hosted proof PASS \(run 77, job 88\)/.test(c.reason)));
  assert.deepEqual(shadow.reused_proofs, [reused]);
  assert.deepEqual(shadow.audited_proofs, []);

  // A duplicate hosted record is reusable only when every recorded outcome passes.
  const mixed = await f.review([reused, reused], { hosted: ["pass", "fail"] });
  assert.equal(mixed.result.proofUniqueRuns, 2);
  assert.deepEqual(mixed.shadow.reused_proofs, []);
});

test("W1-T14745 ordinary grep-only review verifies the base tree merge-base and reuses an unaudited pass", async t => {
  const f = fixture(t);
  const cold = await f.review(training);
  f.checkout.git("update-ref", "refs/remotes/origin/main", cold.result.headSha);
  const { reused } = sampledProofs(f.advance());
  const { result, shadow } = await f.review([reused], { grepBase: true });
  assert.equal(result.proofUniqueRuns, 0);
  assert.equal(result.criteria[0]?.met, true);
  assert.match(result.criteria[0]!.reason, /reused hosted proof PASS \(run 77, job 88\)/);
  assert.deepEqual(shadow.reused_proofs, [reused]);
  assert.deepEqual(shadow.audited_proofs, []);
});

test("W1-T14745 criterion 2: fail, stale, absent and ineligible hosted evidence still reach the host", async t => {
  const f = fixture(t);
  await f.review(training);
  const head = f.advance();
  const { audited, reused } = sampledProofs(head);
  for (const options of [
    { hosted: ["fail", "executed_stale"] as const },
    { hosted: [undefined, "pass"] as const },
    { runHead: "f".repeat(40) },
    { overrides: { head_sha: "f".repeat(40) } },
    { overrides: { executor_digest: "0".repeat(64) } },
    { overrides: { workflow_digest: "0".repeat(64) } },
    { diff: `${diff}diff --git a/scripts/proof-discrimination-gate.mjs b/scripts/proof-discrimination-gate.mjs\n` },
  ]) {
    const { result, shadow } = await f.review([reused, audited], {
      ...options, hosted: options.hosted && [...options.hosted],
    });
    assert.equal(result.proofUniqueRuns, 2, JSON.stringify(options));
    assert.deepEqual(result.criteria.map(c => c.proof_exec), ["executed_pass", "executed_pass"]);
    assert.deepEqual(shadow.reused_proofs, []);
  }
});

test("W1-T14745 criterion 3: agreement reduces the audit share and a disagreement restores a full audit", async t => {
  const f = fixture(t);
  const cold = await f.review(training);
  assert.equal(cold.shadow.audit_share, 1);
  assert.deepEqual(cold.shadow.audited_proofs, training);
  const { audited, reused } = sampledProofs(f.advance());
  const warm = await f.review([audited, reused]);
  assert.equal(warm.shadow.audit_share, 2 / (training.length + 2));
  assert.deepEqual(warm.shadow.audited_proofs, [audited]);
  const repeated = await f.review([audited, reused]);
  assert.equal(repeated.shadow.audit_share, warm.shadow.audit_share);
  assert.deepEqual(repeated.shadow.audited_proofs, [audited]);
  assert.deepEqual(repeated.shadow.reused_proofs, [reused]);

  writeFileSync(f.path, "export const host = 'missing both markers';\n");
  const disagreed = await f.review([audited, reused]);
  assert.equal(disagreed.result.state, "failure");
  assert.deepEqual(disagreed.result.criteria.map(c => c.proof_exec), ["executed_fail", "executed_fail"]);
  assert.deepEqual(disagreed.shadow.reused_proofs, []);
  assert.deepEqual(disagreed.shadow.audited_proofs, [audited, reused]);
  assert.equal(disagreed.shadow.audit_share, 1);
  assert.deepEqual(disagreed.disagreements.map(row => [row.pr_url, row.head_sha, row.proof, row.hosted, row.host]), [
    [prUrl, disagreed.result.headSha, audited, "pass", "executed_fail"],
    [prUrl, disagreed.result.headSha, reused, "pass", "executed_fail"],
  ]);
  f.advance();
  const reset = await f.review([audited]);
  assert.equal(reset.shadow.audit_share, 1);
  assert.equal(reset.result.proofUniqueRuns, 1);

  f.advance();
  const duplicateDisagreement = await f.review([audited, audited]);
  assert.equal(duplicateDisagreement.result.state, "failure");
  assert.deepEqual(duplicateDisagreement.shadow.audited_proofs, [audited]);
  assert.deepEqual(duplicateDisagreement.disagreements.map(row => [row.proof, row.host]), [[audited, "executed_fail"]]);
  assert.equal(duplicateDisagreement.shadow.audit_share, 1);
});

test("W1-T14745 criterion 4: the shadow row names real audits and reused passes beside a host failure", async t => {
  const f = fixture(t);
  await f.review(training);
  const { reused, audited } = sampledProofs(f.advance());
  const failsOnHost = proof(100);
  const proofs = [reused, audited, failsOnHost];
  const otherRepository = await f.review(proofs, { hosted: ["pass", "pass", "fail"], repository: "other" });
  assert.equal(otherRepository.result.proofUniqueRuns, 3);
  const { result, shadow } = await f.review(proofs, { hosted: ["pass", "pass", "fail"] });
  assert.equal(result.proofUniqueRuns, 2);
  assert.equal(result.state, "failure");
  assert.equal(result.criteria[2]?.proof_exec, "executed_fail");
  assert.deepEqual(shadow.reused_proofs, [reused]);
  assert.deepEqual(shadow.audited_proofs, [audited]);
  assert.equal(shadow.agreed, 2);
  assert.ok(typeof shadow.saved_ms === "number" && shadow.saved_ms >= 0);
});

/** A new head whose audit selects the ended proof. */
function endedProofHead(f: ReturnType<typeof fixture>) {
  for (let i = 0; i < 400; i += 1) {
    const head = f.advance();
    if (auditedAt(head, endedProof)) return head;
  }
  throw new Error("no head selected the ended proof");
}

test("W1-T18403 criterion 1: an audited proof that reached no result still holds the review and leaves the audit share as it was", async t => {
  const f = fixture(t, false, "craigoley");
  await f.review(training);
  const { reused } = sampledProofs(endedProofHead(f));
  writeFileSync(f.stop, "");
  const ended = await f.review([endedProof, reused]);
  assert.deepEqual(ended.result.criteria.map(c => [c.proof_exec, c.met]), [["inconclusive_load", false], ["executed_pass", true]]);
  assert.equal(ended.result.state, "pending");
  assert.deepEqual(ended.shadow.audited_proofs, [endedProof]);
  assert.deepEqual(ended.shadow.reused_proofs, [reused]);
  assert.deepEqual(ended.disagreements, []);

  // The next head keeps the share twelve agreements earned: neither reset to every proof nor lowered by the ended run.
  const next = sampledProofs(f.advance());
  const later = await f.review([next.reused]);
  assert.equal(later.shadow.audit_share, 2 / (training.length + 2));
  assert.deepEqual(later.shadow.reused_proofs, [next.reused]);
});

test("W1-T18403 criterion 2: a real host failure beside a proof without a result still restores the full audit", async t => {
  const f = fixture(t, false, "craigoley");
  await f.review(training);
  const { audited } = sampledProofs(endedProofHead(f));
  writeFileSync(f.stop, "");
  writeFileSync(f.path, "export const host = 'missing every marker';\n");
  const failed = await f.review([endedProof, audited]);
  assert.equal(failed.result.state, "failure");
  assert.deepEqual(failed.disagreements.map(row => [row.proof, row.host]), [[audited, "executed_fail"]]);
  f.advance();
  assert.equal((await f.review([audited])).shadow.audit_share, 1);
});

test("W1-T18403 criterion 3: the shadow row counts a proof without a result apart from agreements and disagreements", async t => {
  const f = fixture(t, false, "craigoley");
  writeFileSync(f.stop, "");
  const { shadow } = await f.review([endedProof, proof(0)]);
  assert.deepEqual([shadow.agreed, shadow.disagreed, shadow.no_result], [1, 0, 1]);
  assert.deepEqual((shadow.proofs as Array<Record<string, unknown>>).map(p => [p.proof, p.host, p.agree]),
    [[endedProof, "inconclusive_load", undefined], [proof(0), "executed_pass", true]]);
});

test("W1-T18404 criterion 1: a hosted pass whose test cannot link at the merge-base is reused outside the audit, and an unexplained gap is not", async t => {
  const f = fixture(t, true);
  await f.review(training);
  const { audited, reused } = sampledProofs(f.advance());
  const recordedBase = (line: string): string => gate.recordedProofOutcome({ proof: reused, status: 0, stdout: `verdict:    pass\nbase:       ${line}\n` }).base;
  const linked = recordedBase("COULD NOT LINK — base lacks export(s) added (src/a.ts) that the PR adds — the test cannot link there, a genuine miss");
  const { result, shadow } = await f.review([reused, audited], { hostedBase: linked });
  assert.deepEqual(result.criteria.map(c => [c.proof_exec, c.met]), [["executed_pass", true], ["executed_pass", true]]);
  assert.deepEqual(shadow.reused_proofs, [reused]);
  assert.deepEqual(shadow.audited_proofs, [audited], "the random audit covers these proofs like all others");

  for (const line of ["COULD NOT EXECUTE — spawn node ENOENT — an environment gap, never", "UNKNOWN — a merge-base worktree could not be created"]) {
    const gap = await f.review([reused, audited], { hostedBase: recordedBase(line) });
    assert.deepEqual(gap.shadow.reused_proofs, [], line);
    assert.equal(gap.result.proofUniqueRuns, 4, line);
  }
});

test("an unavailable audit state leaves the hosted pass to the host executor", async t => {
  const f = fixture(t);
  writeFileSync(f.auditDir, "prevents audit database creation");
  const { result, shadow } = await f.review([proof(0)]);
  assert.equal(result.proofUniqueRuns, 1);
  assert.deepEqual(shadow.reused_proofs, []);
  assert.match(String(shadow.audit_unavailable), /EEXIST/);
});

test("a locked audit database waits for the competing review and records the audit", async t => {
  const f = fixture(t, true);
  await f.review(training);
  const auditPath = join(f.auditDir, `${createHash("sha256").update(`${owner}/${repo}`).digest("hex")}.sqlite`);
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    "import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec('BEGIN IMMEDIATE'); console.log('LOCKED'); setTimeout(() => { db.exec('COMMIT'); db.close(); }, 3000);",
    auditPath], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill());
  await new Promise<void>((resolve, reject) => {
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      output += chunk;
      if (output.includes("LOCKED")) resolve();
    });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`audit lock helper exited before locking (${code}): ${output}`)));
  });

  const { shadow } = await f.review([proof(80)]);
  assert.equal("audit_unavailable" in shadow, false);
  assert.equal(typeof shadow.audit_share, "number");
});
