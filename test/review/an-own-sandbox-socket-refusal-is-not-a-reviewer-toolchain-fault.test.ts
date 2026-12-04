import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import {
  buildReviewPrompt, judgeReview, parseReviewerUnable, parseReviewerVerdicts, postReviewStatusGuarded,
  ProofCannotLoadError, proofSandboxArgv, ProofSandboxUnavailableError, reviewerOwnSandboxSocketRefusal,
  reviewerVerdictContract, type PostReviewStatusGuardedOpts, type ProofExecOutcome, type ReviewEvidence,
  type ReviewVerdict,
} from "#src/lib/review.js";

const socketPrefix =
  "remudero-review: cannot-evaluate — reviewer's own sandbox refused a socket (the orchestrator ran the proof):";
const unitTest = { claim: "runs the socket proof", proof: "unit test: runs the socket proof" };
const codeDiff = "diff --git a/src/example.ts b/src/example.ts\n";
const socketReplays = [
  // The visible part of the 11-23 17:59Z clause is in issue #20527.
  [20524, "11-23 17:59Z", "The criterion 7 test spawns a real `tsx` child. Its IPC `listen` hit EPERM in this sandb"],
  // The #20913 details are retained on the host. These paraphrase the recorded causes supplied with the task.
  [20913, "11-27 02:03Z", "My sandbox blocked the tsx IPC pipe before assertions executed."],
  [20913, "11-28 11:34Z", "The reviewer sandbox refused a Unix socket bind for the test runner."],
  [20913, "11-26 10:18Z", "The Codex sandbox hit listen EPERM on the loopback address."],
] as const;

function reviewFixture(t: TestContext, prNumber = 20913) {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-socket-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledgerPath = join(root, "ledger.ndjson");
  const escalations: Parameters<NonNullable<PostReviewStatusGuardedOpts["cannotEvaluateEscalation"]>>[0][] = [];
  const statuses: Parameters<NonNullable<PostReviewStatusGuardedOpts["post"]>>[0][] = [];
  const taskId = "W1-T15274";
  const sha = "a".repeat(40);
  const prUrl = `https://github.com/craigoley/remudero/pull/${prNumber}`;

  function judge(clauses: readonly string[], criteria = [unitTest], evidence: Partial<ReviewEvidence> = {}) {
    const transcript = clauses.map((clause, index) => `REVIEW_VERDICT ${index + 1}: UNABLE ${clause}`).join("\n");
    return judgeReview(criteria, {
      report: "", diff: codeDiff, headCheckoutDir: root, execProof: () => "pass",
      semantic: parseReviewerVerdicts(transcript, criteria.length),
      reviewerUnable: parseReviewerUnable(transcript, criteria.length),
      ...evidence,
    });
  }

  async function post(verdict: ReviewVerdict, overrides: Pick<Partial<PostReviewStatusGuardedOpts>, "sha" | "reviewInputDigest"> = {}) {
    const options: PostReviewStatusGuardedOpts = {
      owner: "craigoley", repo: "remudero", sha, prUrl, taskId, ledgerPath,
      runId: `review-${statuses.length + 1}`, reviewInputDigest: "review-input",
      state: verdict.state, description: verdict.summary, verdict, evidence: "executed",
      fetchLifecycle: () => ({ merged: false, closed: false }),
      post: (status) => { statuses.push(status); },
      cannotEvaluateEscalation: (issue) => {
        escalations.push(issue);
        return "https://github.com/craigoley/remudero/issues/1";
      },
      ...overrides,
    };
    assert.equal((await postReviewStatusGuarded(options)).posted, true);
    // The review command records the result after guarded publication returns.
    appendLedger(ledgerPath, {
      step: "review.posted", run_id: options.runId, task_id: taskId, pr_url: prUrl, head_sha: options.sha,
      review_input_digest: options.reviewInputDigest, state: verdict.state, decision_verdict: verdict,
    });
  }

  return { root, judge, post, escalations, statuses };
}

test("W1-T15274 criterion 1: the prompt and verdict contract use the recorded proof for a socket refusal", () => {
  const input = {
    task: { id: "W1-T15274", acceptance: [unitTest] }, prUrl: "https://github.com/craigoley/remudero/pull/20913",
    owner: "craigoley", repo: "remudero", headSha: "a".repeat(40),
  };
  const prompt = buildReviewPrompt({ ...input, proofEvidencePath: "/tmp/rmd-review-proofs.json" }).replace(/\s+/g, " ");
  assert.match(prompt, /own shell sandbox refuses Unix-socket and loopback socket operations by design/);
  assert.match(prompt, /orchestrator's proof sandbox permits loopback and has already run each executable proof recorded here/);
  assert.match(prompt, /If your own re-run is refused at a socket, decide PASS or FAIL from the code and the orchestrator's recorded run/);
  assert.match(prompt, /Use UNABLE if you could not read the proof or the code it names/);
  assert.match(prompt, /For a socket refusal on a re-run, apply the recorded-proof rule above to decide the criterion/);
  assert.match(buildReviewPrompt(input), /a test \(RUN it\)/);
  const contract = reviewerVerdictContract(1).replace(/\s+/g, " ");
  assert.match(contract, /Your own shell sandbox refuses Unix-socket and loopback socket operations by design/);
  assert.match(contract, /The orchestrator's proof sandbox permits loopback/);
  assert.match(contract, /re-run is refused at a socket and the orchestrator already ran the proof, decide PASS or FAIL from the code and the orchestrator's recorded run/);
  assert.match(contract, /Use UNABLE if you could not read the proof or the code it names/);
  assert.match(contract, /For any other tool, shell or sandbox failure that prevented you from deciding the criterion, emit UNABLE/);
});

test("W1-T15274 criterion 2: socket-only UNABLE posts pending and escalates once on the same input and head", async (t) => {
  for (const [number, time, clause] of socketReplays) {
    await t.test(`#${number} ${time}`, async (replay) => {
      const { judge, post, statuses, escalations } = reviewFixture(replay, number);
      const verdict = judge([clause, clause, clause, clause], [
        unitTest,
        { ...unitTest, proof: "unit test: fails after execution" },
        { ...unitTest, proof: "unit test: has an execution error" },
        { ...unitTest, proof: "unit test: timed out after starting" },
      ], {
        execProof: ({ label }) => {
          if (label === "fails after execution") return "fail";
          if (label === "has an execution error") throw new Error("proof execution error");
          if (label === "timed out after starting") throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
          return "pass";
        },
      });
      const grades = ["executed_pass", "executed_fail", "exec_error", "inconclusive_load"];
      assert.deepEqual(verdict.criteria.map((v) => v.proof_exec), grades);
      assert.deepEqual(verdict.criteria.map((v) => v.met), [true, false, false, false]);
      assert.ok(verdict.criteria.every((v) => v.reviewerOwnSandboxSocket === true && v.reviewerUnavailable === clause));
      assert.equal(verdict.cannotEvaluate, true);
      assert.equal(verdict.state, "pending");
      assert.ok(verdict.summary.startsWith(socketPrefix));

      await post(verdict);
      await post(verdict, { reviewInputDigest: "edited-review-input" });
      await post(verdict, { sha: "b".repeat(40) });
      assert.equal(escalations.length, 0, "each first sight leaves the ordinary re-admission path open");
      await post(verdict);
      await post(verdict);
      await post(verdict, { reviewInputDigest: "edited-review-input" });
      assert.equal(escalations.length, 1, "the existing per-head dedupe applies after escalation");
      assert.equal(escalations[0]!.class, "MANUAL");
      assert.match(escalations[0]!.summary, /reviewer's own sandbox refused a socket/);
      assert.doesNotMatch(escalations[0]!.summary, /proof runner cannot load test files/);
      for (const [index, grade] of grades.entries()) {
        assert.ok(escalations[0]!.summary.includes(`criterion ${index + 1}: ${grade}`));
      }
      assert.equal(statuses.length, 6);
      assert.ok(statuses.every((status) => status.state === "pending" && status.description?.startsWith(socketPrefix)));
    });
  }
});

test("W1-T15274 criterion 3: other or mixed UNABLE causes still escalate immediately and sandbox isolation holds", async (t) => {
  const socket = socketReplays[0][2];
  for (const cause of ["EROFS", "ENOENT", "EACCES", "node_modules", "not installed", "segfault", "bus error", "could not read", "deny-floor"]) {
    assert.equal(reviewerOwnSandboxSocketRefusal(`${socket}. Also ${cause}.`, "executed_pass"), false, cause);
  }
  const cases: Array<{
    name: string; clauses: string[]; grade: ProofExecOutcome; criteria?: typeof unitTest[]; evidence?: Partial<ReviewEvidence>;
  }> = [
    { name: "#20913 11-26 11:37Z mixed EPERM and EROFS", clauses: ["My sandbox hit EPERM on listen and EROFS writing a fixture."], grade: "executed_pass" },
    { name: "#20986 node_modules", clauses: ["The review sandbox could not find node_modules."], grade: "executed_pass" },
    { name: "unexecuted", clauses: [socket], grade: "not_executable", evidence: { headCheckoutDir: undefined } },
    { name: "keyword floor", clauses: [socket], grade: "not_executable",
      criteria: [{ ...unitTest, proof: "report describes the socket proof" }], evidence: { report: "report describes the socket proof" } },
    { name: "grep proof", clauses: [socket], grade: "executed_pass", criteria: [{ ...unitTest, proof: "grep: socket in src/example.ts" }] },
    { name: "not yet built", clauses: [socket], grade: "not_yet_built",
      criteria: [{ ...unitTest, proof: "unit test: test/still-to-build.test.ts" }],
      evidence: { diff: "diff --git a/plan/tasks.d/fixture.yaml b/plan/tasks.d/fixture.yaml\n",
        taskDeclaredFiles: ["test/still-to-build.test.ts"] } },
    { name: "sandbox start failed", clauses: [socket], grade: "sandbox_start_failed", evidence: {
      execProof: () => { throw new ProofSandboxUnavailableError("fixture start check", {
        stderr: "bwrap: fixture start check", exitCode: 1, signal: null, bindSources: [],
      }); },
    } },
    { name: "sandbox never ran", clauses: [socket], grade: "inconclusive_load", evidence: {
      execProof: () => { throw new ProofSandboxUnavailableError("fixture sandbox unavailable"); },
    } },
    { name: "cannot evaluate", clauses: [socket], grade: "cannot_evaluate", evidence: {
      execProof: () => { throw new ProofCannotLoadError("fixture load error"); },
    } },
    { name: "mixed clauses", clauses: [socket, "I could not read the code."], grade: "executed_pass", criteria: [unitTest, unitTest] },
    { name: "mixed proof states", clauses: [socket, socket], grade: "executed_pass",
      criteria: [unitTest, { ...unitTest, proof: "a prose proof" }] },
  ];
  for (const fixture of cases) {
    await t.test(fixture.name, async (replay) => {
      const { judge, post, escalations } = reviewFixture(replay);
      const verdict = judge(fixture.clauses, fixture.criteria, fixture.evidence);
      assert.equal(verdict.criteria[0]!.proof_exec, fixture.grade);
      assert.ok(verdict.criteria.some((v) => v.reviewerUnavailable !== undefined && v.reviewerOwnSandboxSocket === undefined));
      assert.equal(verdict.cannotEvaluate, true);
      assert.equal(verdict.state, "pending");
      assert.equal(verdict.criteria[0]!.met, judge([], fixture.criteria, fixture.evidence).criteria[0]!.met);
      await post(verdict);
      assert.equal(escalations.length, 1);
      const [issue] = escalations;
      assert.equal(issue!.class, "MANUAL");
      assert.equal(issue!.summary, "PR https://github.com/craigoley/remudero/pull/20913 " +
        (fixture.grade === "cannot_evaluate" ? "proof runner cannot load test files" : "reviewer could not inspect the proofs"));
      assert.equal(issue!.recommendation, "Repair reviewer toolchain");
    });
  }
  const { root } = reviewFixture(t);
  assert.ok(proofSandboxArgv({ cwd: root, home: root, env: {} }).includes("--unshare-net"));
});
