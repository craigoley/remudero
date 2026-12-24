import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { execWhitelistedProof, judgeReviewAsync, setProofSandboxForTests, type AsyncProofExecutor, type ReviewEvidence } from "#src/lib/review.js";
// @ts-expect-error The gate is a JavaScript command with no type declarations.
import { PROOF_DISCRIMINATION_JOB, PROOF_DISCRIMINATION_WORKFLOW } from "#scripts/proof-discrimination-gate.mjs";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runReview } from "#test/helpers/run-task-test.js";

const FILE = "test/loaded.test.ts";
const OTHER = "test/other.test.ts";
const CLAIM = "loaded child completes";
const DIFF = `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n-a\n+b\n`;
type HostedFiles = NonNullable<ReviewEvidence["hostedCiFilePassed"]>;

function checkoutWith(t: TestContext, body: string) {
  const repo = gitRepo({ scope: t, kind: "review-hosted-lazy" });
  mkdirSync(join(repo.dir, "test/setup"), { recursive: true });
  writeFileSync(join(repo.dir, "test/setup/tmp-hygiene.ts"), "");
  for (const file of [FILE, OTHER]) writeFileSync(join(repo.dir, file), body);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  repo.git("add", "test");
  repo.git("commit", "-qm", "fixture proof");
  return repo;
}

/** One whole review of a pull request whose only proof is FILE, and the GitHub job reads it made. */
async function reviewed(t: TestContext, assertion: string) {
  setProofSandboxForTests({ mode: "unsandboxed", reason: "disposable proof fixture" });
  t.after(() => setProofSandboxForTests());
  const repo = checkoutWith(t, `import { test } from 'node:test'; import assert from 'node:assert/strict';\ntest('loaded child', () => ${assertion});\n`);
  const headSha = repo.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/craigoley/remudero/pull/17819";
  const check = { id: 12, name: "coverage-shard (2/16)", status: "completed", conclusion: "success",
    details_url: "https://github.com/craigoley/remudero/actions/runs/4/job/7" };
  // The review also reads this one job up front, for the proof results that CI recorded.
  const recordRun = { id: 5, head_sha: headSha, path: PROOF_DISCRIMINATION_WORKFLOW, conclusion: "success", event: "pull_request" };
  const recordJob = { id: 9, name: PROOF_DISCRIMINATION_JOB, head_sha: headSha, conclusion: "success", run_id: 5 };
  const diff = `diff --git a/${FILE} b/${FILE}\n--- /dev/null\n+++ b/${FILE}\n@@ -0,0 +1 @@\n+test('loaded child', () => ${assertion});\n`;
  return withGhShim([
    { when: "pulls/17819", stdout: JSON.stringify({ number: 17819, state: "open", head: { sha: headSha, ref: "fixture" }, html_url: prUrl }) },
    { when: "pr diff", stdout: diff },
    { when: `/commits/${headSha}/check-runs?`, stdout: JSON.stringify({ check_runs: [check] }) },
    { when: `/commits/${headSha}/status`, stdout: '{"statuses":[]}' },
    { when: "/runs?head_sha=", stdout: JSON.stringify({ workflow_runs: [recordRun] }) },
    { when: "actions/runs/5/jobs", stdout: JSON.stringify({ jobs: [recordJob] }) },
    { when: "actions/jobs/9/logs", stdout: "no record line" },
    { when: "actions/jobs/7/logs", stdout: `RMD-TEST-FILE-DIAGNOSTIC ${JSON.stringify({ phase: "completed", file: FILE })}` },
    { when: "actions/jobs/7", stdout: JSON.stringify({ head_sha: headSha, name: check.name, conclusion: "success" }) },
    { when: "api", stdout: "{}" },
  ], async shim => {
    const verdict = await runReview({ owner: "craigoley", repo: "remudero", prUrl,
      task: { id: "W1-T17819", acceptance: [{ claim: CLAIM, proof: `unit test: ${FILE}` }], files: [FILE] },
      report: CLAIM, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir } as never,
      headCheckoutDir: repo.dir, ledgerPath: join(repo.dir, ".git/ledger.ndjson"), runId: "review-hosted-lazy",
      log: () => {}, say: () => {}, account: r => r, shadow: true, spawnReviewer: false,
      readReviewReuseFacts: () => undefined, runtimeImageSha: null,
    });
    return { verdict, jobReads: shim.calls().filter(call => call.includes("actions/jobs/")) };
  });
}

/** A judged review with a reader that counts its reads, over proofs whose run ends as `exec` says. */
async function judged(t: TestContext, files: readonly string[], exec: AsyncProofExecutor, hosted: HostedFiles, eager: boolean,
  extra: Partial<ReviewEvidence> = {}) {
  const repo = checkoutWith(t, "import { test } from 'node:test'; test('x', () => {});\n");
  let clock = 0;
  const order: string[] = [];
  const verdict = await judgeReviewAsync(files.map(file => ({ claim: CLAIM, proof: `unit test: ${file}` })), {
    diff: DIFF, report: CLAIM, headCheckoutDir: repo.dir,
    sampleLoad: () => ({ load1: 30 + clock++, cpuPsiSomeAvg10Pct: 40 + clock }),
    asyncExecProof: async (proof, cwd) => { order.push("proof"); return exec(proof, cwd); },
    ...(eager ? { hostedCiFilePassed: hosted } : { readHostedCiFiles: async () => { order.push("read"); return hosted; } }),
    ...extra,
  });
  return { state: verdict.state, order, criteria: verdict.criteria.map(c => ({ exec: c.proof_exec, met: c.met, reason: c.reason })) };
}

test("W1-T17819 criterion 1: a review whose proofs all pass never asks hosted CI whether the proof files passed", async t => {
  const { verdict, jobReads } = await reviewed(t, "assert.equal(2, 2)");
  assert.equal(verdict.criteria[0]?.proof_exec, "executed_pass", verdict.criteria[0]?.reason);
  assert.equal(jobReads.length, 1, jobReads.join("\n"));
  assert.match(jobReads[0]!, /actions\/jobs\/9\/logs/);
});

test("W1-T17819 criterion 2: a failed proof reads hosted CI once, after the proofs ran, and is held as before", async t => {
  const failing = await reviewed(t, "assert.equal(null, 2)");
  assert.equal(failing.verdict.criteria[0]?.proof_exec, "inconclusive_load", failing.verdict.criteria[0]?.reason);
  assert.equal(failing.verdict.state, "pending");
  assert.equal(failing.jobReads.filter(call => call.includes("actions/jobs/7/logs")).length, 1);

  const both = await judged(t, [FILE, OTHER], async () => "fail", new Map([[FILE, "passed"], [OTHER, "passed"]]), false);
  assert.deepEqual(both.order, ["proof", "proof", "read"]);
  assert.deepEqual(both.criteria.map(c => c.exec), ["inconclusive_load", "inconclusive_load"]);
});

test("W1-T17819 criterion 3: every way a proof can end gets the verdict it gets with the logs read first", async t => {
  const cancelled = `TAP version 13\n# Subtest: x\nnot ok 1 - x\n  ---\n  failureType: 'testTimeoutFailure'\n` +
    `  error: 'test timed out after 60000ms'\n  code: 'ERR_TEST_FAILURE'\n  ...\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 0\n` +
    `# cancelled 1\n# skipped 0\n# todo 0\n# duration_ms 60001\n`;
  const ends: Record<string, AsyncProofExecutor> = {
    pass: async () => "pass",
    fail: async () => "fail",
    timeout: async () => { throw Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }); },
    "per-test timeout": async (proof, cwd) => execWhitelistedProof(proof, cwd, 60_000, () => {
      throw Object.assign(new Error("Command failed: node --test"), { status: 1, signal: null, stdout: cancelled, stderr: "" });
    }, { preparedArgs: ["--test", "--test-reporter=tap", FILE], cacheSettled: true }),
  };
  const held: string[] = [];
  for (const [name, exec] of Object.entries(ends)) {
    for (const hosted of [new Map([[FILE, "passed"]]), new Map([[FILE, "failed"]]), new Map()] as HostedFiles[]) {
      for (const priorInconclusiveLoad1 of [undefined, 90]) {
        const label = `${name} / hosted ${hosted.get(FILE)} / prior ${priorInconclusiveLoad1}`;
        const first = await judged(t, [FILE], exec, hosted, true, { priorInconclusiveLoad1 });
        const lazy = await judged(t, [FILE], exec, hosted, false, { priorInconclusiveLoad1 });
        assert.deepEqual({ ...lazy, order: [] }, { ...first, order: [] }, label);
        assert.equal(lazy.order.includes("read"), name === "fail" || name === "per-test timeout", label);
        if (lazy.criteria[0]?.exec === "inconclusive_load") held.push(label);
      }
    }
  }
  assert.ok(held.includes("fail / hosted passed / prior undefined"), "the hosted answer decided a verdict in this table");
});

test("W1-T17819 criterion 4: an unreadable hosted CI leaves a failed proof failed, and is asked once", async t => {
  let reads = 0;
  const verdict = await judged(t, [FILE], async () => "fail", new Map(), false,
    { readHostedCiFiles: async () => { reads++; return undefined; } });
  assert.equal(verdict.criteria[0]?.exec, "executed_fail");
  assert.equal(verdict.state, "failure");
  assert.equal(reads, 1);
});
