/**
 * W1-T18907 — before each self-check the harness runs the criteria's proofs in the worktree and gives the reviewer the
 * recorded results, so the reviewer no longer re-runs each cited path as written.
 *
 * Criterion 1 drives runFixRung and criteria 2 and 4 drive maybeRunImplementSelfCheck, each with a fake reviewer.
 * Criterion 3 runs the real check-proof child in a linked worktree. No reviewer, model or network is reached.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, type FixCommandHost } from "#src/cli/commands/fix.js";
import { reviewPromptTemplate } from "#src/cli/commands/review.js";
import { maybeRunImplementSelfCheck } from "#src/cli/commands/run-task-verb.js";
import type { Config } from "#src/lib/config.js";
import {
  SELF_CHECK_PROOFS_FILE, buildFixSelfCheckPrompt, buildImplementSelfCheckPrompt, recordSelfCheckProofs, selfCheckProofOutcome,
  type FixSelfCheckRunArgs, type SelfCheckProofRunner,
} from "#src/lib/fix-self-check.js";
import type { Mount } from "#src/lib/mounts.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import type { OpenPullRequestProofResult } from "#src/lib/pr-open.js";
import { buildReviewPrompt, reviewerVerdictContract, type ReviewVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const REVIEWER: Mount = { model: "opus", effort: "high", maxTurns: 40, contextBudget: 200000, provider: "claude" };
/** Only a repository with a registered test suite runs a `unit test:` proof. */
const TARGET = { owner: "craigoley", repo: "remudero" };
const ACCEPTANCE: AcceptanceCriterion[] = [
  { claim: "the parser rejects a torn row", proof: "unit test: test/parser.test.ts" },
  { claim: "the writer names its version", proof: "grep: VERSION in src/writer.ts" },
];
const HIDDEN: AcceptanceCriterion = { claim: "the hidden claim", proof: "grep: SECRET_NEEDLE in src/secret.ts", holdout: true };
const PASSED: OpenPullRequestProofResult = { status: 0, stdout: "verdict:    pass\n" };
const FAILED: OpenPullRequestProofResult = { status: 1, stdout: "verdict:    fail\n" };
/** The instruction that made the reviewer run each cited path as written. */
const RUN_EACH = /RUN that check against the checked-out PR head/;

interface Evidence {
  headSha: string; tree: string; uncommittedCount: number; uncommitted: string[]; baseProvided: boolean;
  criteria: { index: number; proof: string; proof_exec: string; reason: string; resolution?: string; output?: string }[];
}
const evidencePathIn = (prompt: string): string | undefined => {
  const match = /proof execution JSON at ("[^\n]+")\./.exec(prompt);
  return match ? JSON.parse(match[1]!) as string : undefined;
};
const readEvidence = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Evidence;
const write = (dir: string, path: string, text: string) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

/** A linked worktree, the shape every builder and fix round works in: its `.git` is a file. */
function linkedTree(t: TestContext, files: Record<string, string> = {}): GitRepo {
  const main = gitRepo({ scope: t, kind: "w1t18907" });
  for (const [path, text] of Object.entries({ ".gitignore": "node_modules\n", ...files })) write(main.dir, path, text);
  main.git("add", "-A");
  main.git("commit", "-qm", "feat: fixture");
  const tree = main.addWorktree(join(ownedFixtureDir(t, "w1t18907-tree").dir, "wt"), "run-W1-T9-1");
  assert.ok(statSync(join(tree.dir, ".git")).isFile());
  return tree;
}

/** Drive the implement lane's pre-open self-check; `transcripts` are the fake reviewer's answers in order. */
async function preOpen(tree: GitRepo, over: Partial<Parameters<typeof maybeRunImplementSelfCheck>[0]> & {
  transcripts?: string[]; onCheck?: (args: FixSelfCheckRunArgs) => void } = {}) {
  const { transcripts = [], onCheck, ...rest } = over;
  const checks: FixSelfCheckRunArgs[] = [];
  const rows: Record<string, unknown>[] = [];
  const outcome = await maybeRunImplementSelfCheck({
    runner: async (args) => {
      checks.push(args);
      onCheck?.(args);
      return { transcript: transcripts.shift() ?? "REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: PASS\nREVIEW_VERDICT 3: PASS" };
    },
    gateRan: true, workerOpenedPr: false, task: { id: "W1-T9", acceptance: ACCEPTANCE }, ...TARGET, worktreePath: tree.dir,
    reviewerMount: REVIEWER, settingsFile: "/s.json", config: { root: "/r" } as Config, runId: "R", taskId: "W1-T9",
    headSha: () => tree.git("rev-parse", "HEAD"), continueWorker: async () => true, runProof: async () => PASSED,
    log: (step, row) => { rows.push({ step, ...row }); }, ...rest,
  });
  return { outcome, checks, rows };
}

/** One reviewer-unmet fix round whose worker commits, then self-checks, then pushes. */
async function fixRound(t: TestContext, runSelfCheckProof: SelfCheckProofRunner) {
  const repo = gitRepo({ scope: t, kind: "w1t18907-fix" });
  const base = repo.git("rev-parse", "HEAD");
  const checks: { args: FixSelfCheckRunArgs; evidence?: Evidence }[] = [];
  const rows: Record<string, unknown>[] = [];
  const pushes: string[] = [];
  const review = (met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } => ({
    state: met ? "success" : "failure", testTheater: false, summary: met ? "met" : "unmet: the parser rejects a torn row",
    criteria: ACCEPTANCE.map((c, i) => ({ claim: c.claim, proof: c.proof, met: met || i !== 0,
      reason: met || i !== 0 ? "proof passed" : "the torn row still parses", proof_exec: "not_executable" as const })),
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: base, reviewerOutcome: met ? "success" : "failure" });
  const host: FixCommandHost = { ...fixCommandHost(), runSelfCheckProof, runFixSelfCheck: async (args) => {
    const path = evidencePathIn(args.prompt);
    checks.push({ args, ...(path ? { evidence: readEvidence(path) } : {}) });
    return { transcript: "REVIEW_VERDICT 1: PASS\nREVIEW_VERDICT 2: PASS" };
  } };
  const state = ownedFixtureDir(t, "w1t18907-state").dir;
  await runFixRung({
    taskId: "W1-T9", runId: "W1-T9-run", prUrl: "https://github.com/acme/r/pull/9", branch: "run-W1-T9-1",
    task: { id: "W1-T9", title: "the parser rejects a torn row", files: ["src/parser.ts"], acceptance: ACCEPTANCE },
    worktreePath: repo.dir, initialSessionId: "initial-session", mount: { ...REVIEWER, model: "sonnet" },
    settingsFile: join(repo.dir, "settings.json"), config: { root: state } as Config, budgetUsd: 10, strikeCap: 1,
    initialReview: review(false), reviewBase: { ...TARGET, headCheckoutDir: repo.dir, reviewerMount: REVIEWER },
    deps: {
      spawn: async (_args: SpawnWorkerArgs): Promise<WorkerResult> => {
        write(repo.dir, "parser.txt", "fixed\n");
        repo.git("add", "parser.txt");
        repo.git("commit", "-qm", "fix: refuse the torn row");
        return { sessionId: "fix-session", costUsd: 1, numTurns: 2, text: "REPORT\ndone", blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
      },
      waitForCiGreen: async () => "green" as const, runReview: async () => review(true), fetchPrBody: async () => "REPORT",
      push: (_cwd: string, _branch: string, sha: string) => { pushes.push(sha); },
      issues: { create: () => "https://github.com/acme/r/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(state, "ledger.ndjson"), log: (step: string, extra?: Record<string, unknown>) => { rows.push({ step, ...extra }); },
      say: () => {}, account: (result: WorkerResult) => result,
    },
  } as unknown as Parameters<typeof runFixRung>[0], host);
  return { checks, pushes, rows: rows.filter((r) => r.step === "fix.self_check") };
}

/** The prompt sends the reviewer to the recorded results and to no rmd verb. */
function assertReadsRecordedProofs(prompt: string): void {
  assert.doesNotMatch(prompt, RUN_EACH);
  assert.match(prompt, /4\. Read the preliminary proof execution JSON at "/);
  assert.match(prompt, /Any other proof_exec is no result: neither a pass nor a failure/);
  assert.doesNotMatch(prompt, /\brmd [a-z]/, "the sandboxed reviewer is given no rmd verb");
}

test("W1-T18907 criterion 1: a fix-round self-check prompt reads recorded proof executions, not a RUN instruction", async (t) => {
  const asked: string[] = [];
  const { checks, pushes, rows } = await fixRound(t, async (proof) => { asked.push(proof); return proof.startsWith("grep:") ? FAILED : PASSED; });
  assert.equal(checks.length, 1);
  assertReadsRecordedProofs(checks[0]!.args.prompt);
  assert.deepEqual(asked, ACCEPTANCE.map((c) => c.proof));
  const evidence = checks[0]!.evidence!;
  assert.equal(evidence.headSha, checks[0]!.args.commitSha, "the runs are labelled with the local fix commit");
  assert.equal(evidence.tree, "the commit headSha, with nothing uncommitted", evidence.uncommitted.join());
  assert.deepEqual(evidence.criteria.map((c) => [c.index, c.proof_exec]), [[1, "executed_pass"], [2, "executed_fail"]]);
  assert.equal(rows[0]?.proof_evidence, "recorded");
  assert.equal(typeof rows[0]?.proof_evidence_ms, "number");
  assert.deepEqual(pushes, [checks[0]!.args.commitSha]);
});

test("W1-T18907 criterion 2: an implement pre-open self-check prompt reads recorded proof executions, not a RUN instruction", async (t) => {
  const tree = linkedTree(t);
  const seen: Evidence[] = [];
  const asked: string[] = [];
  const { outcome, checks, rows } = await preOpen(tree, {
    task: { id: "W1-T9", acceptance: [...ACCEPTANCE, HIDDEN] },
    transcripts: ["REVIEW_VERDICT 1: FAIL (a) the torn row parses\nREVIEW_VERDICT 2: PASS\nREVIEW_VERDICT 3: PASS"],
    runProof: async (proof) => { asked.push(proof); return existsSync(join(tree.dir, "src/parser.ts")) ? PASSED : FAILED; },
    onCheck: (args) => { assertReadsRecordedProofs(args.prompt); seen.push(readEvidence(evidencePathIn(args.prompt)!)); },
    // A shell-less builder's edits stay uncommitted, so the second check judges the same head with another tree.
    continueWorker: async () => { write(tree.dir, "src/parser.ts", "export {};\n"); return true; },
  });
  assert.deepEqual(outcome, { state: "clear", checks: 2, continuations: 1 });
  assert.equal(seen[0]!.headSha, seen[1]!.headSha);
  assert.equal(seen[0]!.tree, "the commit headSha, with nothing uncommitted");
  assert.match(seen[1]!.tree, /^the commit headSha plus the uncommitted changes listed here, which no commit holds$/);
  assert.deepEqual(seen[1]!.uncommitted, ["?? src/parser.ts"]);
  assert.deepEqual(seen.map((e) => e.criteria.map((c) => c.proof_exec)),
    [["executed_fail", "executed_fail"], ["executed_pass", "executed_pass"]], "each check has its own fresh runs");
  assert.deepEqual(rows.map((r) => [r.step, r.state, r.proof_evidence]),
    [["implement.self_check", "uncleared", "recorded"], ["implement.self_check", "clear", "recorded"]]);

  // The holdout is judged by the reviewer, but no file the worker can read names it, and it is not run here.
  const path = evidencePathIn(checks[1]!.prompt)!;
  assert.deepEqual(seen[1]!.criteria.map((c) => c.index), [1, 2]);
  assert.doesNotMatch(readFileSync(path, "utf8"), /hidden|SECRET_NEEDLE/);
  assert.ok(!asked.includes(HIDDEN.proof));
  assert.match(checks[1]!.prompt, /CLAIM: the hidden claim/);
  assert.match(checks[1]!.prompt, /a criterion the file does not\nlist, look at the proof's code and run that one check/);

  // The file is in the worktree's own git directory: private to its owner, never in a status and never in a commit.
  assert.equal(path, tree.git("rev-parse", "--path-format=absolute", "--git-path", SELF_CHECK_PROOFS_FILE));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(tree.git("status", "--porcelain", "--untracked-files=all"), "?? src/parser.ts");
  // The worker hook refuses that path to the file tools and lets the shell read it, as the prompt says.
  const hook = (tool_name: string, tool_input: Record<string, string>) => spawnSync("bash",
    [join(REPO_ROOT, "hooks/deny-floor.sh"), "--confine-file-tools"], { encoding: "utf8",
      input: JSON.stringify({ tool_name, cwd: tree.dir, tool_input }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: tree.dir, TMPDIR: join(tree.dir, "tmp") } }).status;
  const command = /^Read it with your shell: (.+)$/m.exec(checks[1]!.prompt)![1]!;
  assert.equal(command, `cat ${JSON.stringify(path)}`);
  assert.equal(hook("Read", { file_path: path }), 2);
  assert.equal(hook("Bash", { command }), 0);
});

test("W1-T18907 criterion 3: a moved cited test that passes under check-proof is recorded as passed for the self-check", async (t) => {
  const tree = linkedTree(t, {
    "package.json": '{"type":"module"}\n', "test/setup/tmp-hygiene.ts": "export {};\n",
    "test/parse/parser.test.ts": 'import { test } from "node:test";\ntest("the torn row is refused", () => {});\n',
  });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree.dir, "node_modules"));
  // The production runner: no fake, so this is the child process and the path lookup a real check uses.
  const { checks, rows } = await preOpen(tree, { task: { id: "W1-T9", acceptance: ACCEPTANCE.slice(0, 1) }, runProof: undefined });
  const evidence = readEvidence(evidencePathIn(checks[0]!.prompt)!);
  const [run] = evidence.criteria;
  assert.equal(run?.proof, "unit test: test/parser.test.ts", "the cited path is kept as written");
  assert.equal(run.proof_exec, "executed_pass", JSON.stringify(run));
  assert.equal(run.resolution, "resolved test/parser.test.ts -> test/parse/parser.test.ts by basename");
  assert.match(checks[0]!.prompt, /so the cited path being absent is not a defect/);
  assert.equal(rows[0]?.proof_evidence, "recorded");
});

test("W1-T18907 criterion 4: a self-check whose proof run is unavailable still never refuses the push or the open", async (t) => {
  const tree = linkedTree(t);
  const unavailable = async (over: Parameters<typeof preOpen>[1], reason: RegExp) => {
    const { outcome, checks, rows } = await preOpen(tree, over);
    assert.deepEqual(outcome, { state: "clear", checks: 1, continuations: 0 });
    assert.equal(checks[0]!.prompt, buildImplementSelfCheckPrompt({ task: { id: "W1-T9", acceptance: ACCEPTANCE }, ...TARGET,
      headSha: checks[0]!.commitSha }), "the reviewer gets the prompt it got before");
    assert.match(checks[0]!.prompt, RUN_EACH);
    assert.equal(rows[0]?.proof_evidence, "unavailable");
    assert.match(String(rows[0]?.proof_evidence_reason), reason);
  };
  await unavailable({ runProof: async () => { throw new Error("spawn E2BIG"); } }, /spawn E2BIG/);
  await unavailable({ runProof: async () => ({ status: 4 }) }, /no proof run reached a result/);
  await unavailable({ headSha: () => "0".repeat(40) }, /the worktree is at [0-9a-f]{40}, not at 0{40}/);
  await unavailable({ runProof: async () => { write(tree.dir, "left.txt", "x"); return PASSED; } }, /changed while its proofs ran/);
  // The evidence path cannot be written: a directory already stands there.
  mkdirSync(tree.git("rev-parse", "--path-format=absolute", "--git-path", SELF_CHECK_PROOFS_FILE));
  await unavailable({}, /EISDIR|EPERM|directory/);

  const fix = await fixRound(t, async () => { throw "the child could not start"; });
  assert.deepEqual(fix.pushes, [fix.checks[0]!.args.commitSha], "the fix round still pushes");
  assert.equal(fix.checks[0]!.evidence, undefined);
  assert.match(fix.checks[0]!.args.prompt, RUN_EACH);
  assert.deepEqual([fix.rows[0]?.proof_evidence, fix.rows[0]?.proof_evidence_reason], ["unavailable", "the child could not start"]);
});

test("W1-T18907: a proof that reached no result is recorded as neither a pass nor a failure", async (t) => {
  const exec = (run: OpenPullRequestProofResult) => selfCheckProofOutcome(run).proof_exec;
  assert.equal(exec(PASSED), "executed_pass");
  assert.equal(exec(FAILED), "executed_fail");
  assert.equal(exec({ status: 5, stdout: "verdict:    pass\n" }), "executed_stale");
  assert.equal(exec({ status: 3, stdout: "verdict:    no-match\n" }), "not_executable");
  assert.equal(exec({ status: 2 }), "not_executable");
  // A crash of the child also exits 1, and a proof's own output is indented, so neither reads as a result.
  for (const run of [{ status: 1, stderr: "Error: crash" }, { status: 0, stdout: "  verdict:    pass\n" }, { status: 4 },
    { status: null, signal: "SIGKILL" }, { status: null }, { ...PASSED, signal: "SIGTERM" }, { ...FAILED, error: "timed out after 5ms" }]) {
    assert.equal(exec(run), "exec_error", JSON.stringify(run));
  }

  // One run per distinct proof, none for prose or a credited criterion, and none once the time for the proofs is spent.
  const tree = linkedTree(t);
  let now = 0;
  const limits: number[] = [];
  const evidence = await recordSelfCheckProofs({ worktreePath: tree.dir, headSha: tree.git("rev-parse", "HEAD"), target: TARGET, timeoutMs: 100,
    clock: { now: () => now, date: () => new Date(now), iso: () => "" },
    runProof: async (_proof, _dir, _target, timeoutMs) => { limits.push(timeoutMs); now += 60; return PASSED; },
    criteria: [ACCEPTANCE[0]!, ACCEPTANCE[0]!, { ...ACCEPTANCE[1]!, satisfied_by: "#1" }, ACCEPTANCE[1]!, { claim: "late", proof: "grep: LATE in a.ts" },
      { claim: "prose", proof: "the reviewer reads it" }] });
  assert.ok(evidence.state === "recorded");
  assert.deepEqual(limits, [100, 40]);
  assert.deepEqual(readEvidence(evidence.path).criteria.map((c) => c.proof_exec),
    ["executed_pass", "executed_pass", "not_executable", "executed_pass", "exec_error", "not_executable"]);
  assert.match(readEvidence(evidence.path).criteria[4]!.reason, /not run: the time for this check's proofs was spent/);
});

test("W1-T18907 criterion 5: the posted review prompt still takes the recorded proof-execution branch with its evidence path", () => {
  const posted = { task: { id: "W1-T9", acceptance: ACCEPTANCE }, prUrl: "https://github.com/acme/r/pull/9", ...TARGET, headSha: "abc" };
  const prompt = buildReviewPrompt({ ...posted, proofEvidencePath: "/snapshot/.git/rmd-review-proofs.json" });
  assert.match(prompt, /4\. Read the preliminary proof execution JSON at "\/snapshot\/\.git\/rmd-review-proofs\.json"\./);
  assert.doesNotMatch(prompt, RUN_EACH);
  assert.doesNotMatch(prompt, /THE PROOF EXECUTION JSON OF STEP 4/, "the self-check's own lines are not in it");
  // The posted lane's own template passes the path. test/codex-reviewer-materialized-checkout.test.ts drives the full lane.
  const template = reviewPromptTemplate();
  assert.match(template, /proof execution JSON at "\$\{PROOF_EVIDENCE_PATH\}"/);
  assert.doesNotMatch(template, RUN_EACH);
});

test("W1-T18907 criterion 6: the self-check verdict contract still asks for one REVIEW_VERDICT line per criterion", () => {
  const task = { id: "W1-T9", acceptance: ACCEPTANCE };
  for (const proofEvidencePath of [undefined, "/wt/.git/proofs.json"]) {
    for (const prompt of [
      buildFixSelfCheckPrompt({ task, prUrl: "https://github.com/acme/r/pull/9", ...TARGET, commitSha: "abc", proofEvidencePath }),
      buildImplementSelfCheckPrompt({ task, ...TARGET, headSha: "abc", proofEvidencePath }),
    ]) {
      assert.ok(prompt.endsWith(reviewerVerdictContract(ACCEPTANCE.length)));
      assert.match(prompt, /for n = 1\.\.2\./);
    }
  }
});
