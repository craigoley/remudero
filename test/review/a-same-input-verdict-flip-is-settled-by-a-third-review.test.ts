// W1-T15413 — a failing semantic judgment is sampled again on the same input before remudero-review posts, and a
// flip is settled by a third sample's per-criterion majority (owner ruling 2026-11-30). Pinned to core #21047 at head
// 4bc2555ca87f: one review input digest, one reviewer code sha, every proof executed_pass, and two samples that
// read C1 met / C2 unmet / C3 met, then C1 unmet / C2 met / C3 met.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { appendLedger } from "#src/lib/ledger.js";
import { reviewDecisionDigest } from "#src/lib/review.js";
import { requiredSemanticDecisionDigest } from "#src/lib/required-semantic-review.js";
import { REVIEW_VERDICT_SETTLED_STEP, semanticSample, settleSemanticSamples } from "#src/lib/review-verdict-settle.js";
import { calibrationCaseResult } from "#src/lib/reviewer-calibration.js";
import { SHADOW_JUDGE_MAX_BUDGET_USD, shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { WorkerSpawnRetiredError, type WorkerResult } from "#src/lib/worker.js";
import { runReview } from "#test/helpers/run-task-test.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { reviewerRowIdentity } from "#src/cli/commands/review.js";

const why = "the change does not do what the claim says";
const fail = (n: number) => `REVIEW_VERDICT ${n}: FAIL (c) — ${why} (${n})`;
const pass = (n: number) => `REVIEW_VERDICT ${n}: PASS`;
/** One reviewer sample: criterion numbers it fails; the rest pass. */
const sample = (...failing: number[]) => [1, 2, 3].map((n) => failing.includes(n) ? fail(n) : pass(n)).join("\n");
// #21047's two same-input samples.
const PR21047_FIRST = sample(2);
const PR21047_SECOND = sample(1);

type Sample = string | Error | { subtype: string; signal?: string };

/** `shadow` puts the decision key INSIDE the shadow judge's sampled bucket, and is the shadow reviewer's answer. */
async function review(t: TestContext, samples: Sample[], requireSemanticReview = true, shadow?: string, sampleCostUsd = 0.25) {
  const repo = gitRepo({ scope: t, kind: "review-flip" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "export const ONE = 1;\nexport const TWO = 2;\nexport const THREE = 3;\n");
  repo.git("add", "src/marker.ts"); repo.git("commit", "-qm", "fixture source");
  const headSha = repo.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/acme/remudero/pull/21047";
  const acceptance = [
    { claim: "one is present", proof: "grep: ONE in src/marker.ts" },
    { claim: "two is present", proof: "grep: TWO in src/marker.ts" },
    { claim: "three is present", proof: "grep: THREE in src/marker.ts" },
  ];
  const task = { id: "W1-T1", files: ["src/marker.ts"], acceptance, risk: "low" as const, budget_usd: 0.5 };
  const diff = "diff --git a/src/marker.ts b/src/marker.ts\n--- /dev/null\n+++ b/src/marker.ts\n@@ -0,0 +1,3 @@\n" +
    "+export const ONE = 1;\n+export const TWO = 2;\n+export const THREE = 3;\n";
  let report = "";
  for (let n = 0; n < 1000; n++) {
    const candidate = `the markers are present (${n})`;
    const digest = reviewDecisionDigest({ headSha, diff, report: candidate, body: candidate, acceptance, declaredFiles: task.files });
    const decisionDigest = requiredSemanticDecisionDigest(digest, requireSemanticReview);
    if (shadowJudgeSampled(`review:${prUrl}:${headSha}:${decisionDigest}`) === (shadow !== undefined)) {
      report = candidate;
      break;
    }
  }
  assert.ok(report, shadow === undefined ? "a real sampled-key control excludes the independent shadow call"
    : "a real sampled-key control selects a key inside the shadow bucket");
  const ledgerPath = join(repo.dir, ".git", "ledger.ndjson");
  const shim = ghShim([{ when: "pulls/21047", stdout: JSON.stringify({ number: 21047, state: "open", body: report,
    head: { ref: "fixture", sha: headSha }, html_url: prUrl }) }, { when: "pr diff", stdout: diff },
  { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" }]);
  const previousPath = process.env.PATH;
  const rows: { step: string; fields: Record<string, unknown> }[] = [];
  const spawns: { prompt: string; cwd: string; resume: unknown }[] = [];
  const shadowSpawns: { prompt: string; cwd: string }[] = [];
  let next = 0;
  try {
    process.env.PATH = `${shim.dir}:${previousPath ?? ""}`;
    const verdict = await runReview({ owner: "acme", repo: "remudero", prUrl, task, report,
      settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      requireSemanticReview, headCheckoutDir: repo.dir, ledgerPath, runId: "review-flip",
      log: (step, fields = {}) => { rows.push({ step, fields }); appendLedger(ledgerPath, { run_id: "review-flip", task_id: task.id, step, ...fields }); },
      say: () => {}, account: result => result,
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120000 }, budgetUsd: 0.5,
      reviewerSpawnWorker: async (spawnArgs) => {
        // The advisory shadow judge (src/lib/shadow-judge.ts) is its own capped call on a different model, not a sample.
        const isShadow = (spawnArgs as { maxBudgetUsd?: number }).maxBudgetUsd === SHADOW_JUDGE_MAX_BUDGET_USD;
        if (isShadow) shadowSpawns.push({ prompt: spawnArgs.prompt, cwd: spawnArgs.cwd });
        else spawns.push({ prompt: spawnArgs.prompt, cwd: spawnArgs.cwd, resume: (spawnArgs as { resumeSessionId?: unknown }).resumeSessionId });
        assert.ok(!isShadow || shadow !== undefined, "a key outside the shadow bucket starts no shadow judge");
        const answer = isShadow ? shadow! : samples[next++];
        spawnArgs.onSelectionAssignment?.({
          version: 1, id: `flip-assignment-${next}`, phase: "pre-execution",
          requested: { model: "sonnet", effort: "high", maxTurns: 10 },
          selected: { provider: "claude", model: "sonnet", effort: "high" },
          routing: { mode: "mount-affinity", policy: { preference: "automatic", reservePercent: 5, provenance: "default" } },
          candidates: [],
        });
        assert.ok(answer !== undefined, `sample ${next} was not scripted`);
        if (answer instanceof Error) throw answer;
        const subtype = typeof answer === "string" ? "success" : answer.subtype;
        return { sessionId: `flip-${next}`, text: typeof answer === "string" ? answer : "", blocks: [], stderr: "", subtype,
          exit: typeof answer === "object" && "signal" in answer ? { kind: "signal", signal: answer.signal! } : { kind: "exit", code: 0 },
          isError: false, apiError: false, numTurns: 1,
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "high", provider: "claude", costUsd: sampleCostUsd,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false } as WorkerResult;
      },
      readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
    });
    const settled = rows.filter((row) => row.step === REVIEW_VERDICT_SETTLED_STEP).map((row) => row.fields);
    const posted = rows.filter((row) => row.step === "review.posted").map((row) => row.fields);
    return { verdict, rows, spawns, shadowSpawns, settled, posted, headSha };
  } finally { process.env.PATH = previousPath; rmSync(shim.dir, { recursive: true, force: true }); }
}

const unmet = (verdict: { criteria: { met: boolean }[] }) => verdict.criteria.flatMap((c, i) => c.met ? [] : [i + 1]);

test("W1-T15413 criterion 1: a failing review is sampled again on the same input before it posts", async (t) => {
  const r = await review(t, [PR21047_FIRST, PR21047_FIRST]);
  assert.equal(r.spawns.length, 2, "a failing first sample is asked once more");
  assert.equal(r.spawns[1]!.prompt, r.spawns[0]!.prompt, "the same input");
  assert.equal(r.spawns[1]!.cwd, r.spawns[0]!.cwd, "the same reviewer snapshot");
  assert.equal(r.spawns[1]!.resume, undefined, "a fresh sample, never a resumed session");
  assert.equal(r.settled.length, 1);
  assert.equal(r.settled[0]!.samples, 2, JSON.stringify(r.settled[0]));
  assert.equal(r.settled[0]!.flip, false);
  assert.deepEqual(r.settled[0]!.votes, [["pass", "pass"], ["fail", "fail"], ["pass", "pass"]]);
  assert.deepEqual(r.settled[0]!.session_ids, ["flip-1", "flip-2"]);
  assert.deepEqual(r.rows.filter((row) => row.step === "review.reviewer").map((row) => row.fields.selection_assignment_id),
    ["flip-assignment-1", "flip-assignment-2"], "each billed sample keeps the assignment of its own worker");
  assert.equal(r.verdict.state, "failure", "two samples that agree post as today");
  assert.deepEqual(unmet(r.verdict), [2]);
  assert.ok(r.verdict.criteria.every((c) => (c as { proof_exec?: string }).proof_exec === "executed_pass"));
  assert.equal(r.posted[0]?.state, "failure");
  const settledAt = r.rows.findIndex((row) => row.step === REVIEW_VERDICT_SETTLED_STEP);
  assert.ok(settledAt < r.rows.findIndex((row) => row.step === "review.posted"), "settled before it posts");

  // Calibration case spend is the sum of attempt-scoped reviewer rows. Each semantic sample, including the extra
  // settlement sample, must therefore have its own priced row.
  const calibrationRows = [
    ...r.rows.filter((row) => row.step === "review.reviewer").map((row) => ({ ...row.fields, step: "shadow.review.reviewer" })),
    { step: "shadow.review.shadow_verdict", head_sha: r.headSha, state: "failure", reviewer_outcome: "success" },
  ];
  const calibration = calibrationCaseResult({ headSha: r.headSha }, { provider: "claude", model: "sonnet" }, calibrationRows, { code: 0 });
  assert.equal(calibration.costUsd, 0.5, "the calibration cash cap sees both $0.25 reviewer samples");

  const omitted = `REVIEW_VERDICT 1: FAIL (c) — ${why} (1)\nREVIEW_VERDICT 3: PASS`;
  const advisory = await review(t, [omitted, omitted], false);
  assert.equal(advisory.spawns.length, 2, "agreeing samples that omit a criterion still settle after the second sample");
  assert.equal(advisory.settled[0]!.flip, false);
  assert.deepEqual(advisory.settled[0]!.settled, ["fail", "none", "pass"]);
  assert.equal(advisory.verdict.state, "failure", "a settled failure still posts when another criterion has no vote");
  assert.deepEqual(unmet(advisory.verdict), [1]);
  assert.equal(advisory.posted[0]?.state, "failure");
});

test("W1-T15413 criterion 2: a flipped criterion takes a third sample and the majority stands", async (t) => {
  const cleared = await review(t, [PR21047_FIRST, PR21047_SECOND, sample()]);
  assert.equal(cleared.spawns.length, 3, "a flip takes exactly one more sample");
  assert.equal(cleared.settled[0]!.samples, 3);
  assert.equal(cleared.settled[0]!.flip, true);
  assert.deepEqual(cleared.settled[0]!.votes, [["pass", "fail", "pass"], ["fail", "pass", "pass"], ["pass", "pass", "pass"]]);
  assert.deepEqual(cleared.settled[0]!.settled, ["pass", "pass", "pass"]);
  assert.equal(cleared.verdict.state, "success", "#21047's flip settles to the majority: every criterion met");
  assert.equal(cleared.posted[0]?.state, "success");

  // Review of 8e6b091ce: the reviewer SDK can wrap `REVIEW_VERDICT 2:` and its `PASS` onto two lines. The vote and the
  // required-semantic gate read that sample through ONE parser, so a [fail,pass,pass] majority posts its PASS.
  const wrapped = `${pass(1)}\nREVIEW_VERDICT 2:\nPASS\n${pass(3)}`;
  const wrappedPass = await review(t, [PR21047_FIRST, wrapped, sample()]);
  assert.equal(wrappedPass.spawns.length, 3);
  assert.deepEqual((wrappedPass.settled[0]!.votes as string[][])[1], ["fail", "pass", "pass"]);
  assert.deepEqual(wrappedPass.settled[0]!.settled, ["pass", "pass", "pass"]);
  assert.equal(wrappedPass.verdict.verdictWithheld, undefined, "the gate sees the settled PASS the tally counted");
  assert.equal(wrappedPass.verdict.state, "success");
  assert.equal(wrappedPass.posted[0]?.state, "success");

  const held = await review(t, [PR21047_FIRST, PR21047_SECOND, PR21047_FIRST]);
  assert.deepEqual(held.settled[0]!.settled, ["pass", "fail", "pass"]);
  assert.equal(held.verdict.state, "failure");
  assert.deepEqual(unmet(held.verdict), [2], "only the criterion a majority failed is unmet");
  assert.match(held.verdict.criteria[1]!.reason, /does not do what the claim says \(2\)/, "the majority sample's reason");

  const advisoryNoMajority = await review(t, [PR21047_FIRST, { subtype: "error_max_turns" }, sample()], false);
  assert.deepEqual(advisoryNoMajority.settled[0]!.settled, ["pass", "none", "pass"]);
  assert.equal(advisoryNoMajority.posted.length, 0, "advisory mode cannot let the proof floor post a no-majority PASS");
  assert.equal(advisoryNoMajority.verdict.verdictWithheld, "required-semantic-incomplete-verdicts");

  const unclassifiedFailure = "REVIEW_VERDICT 1: FAIL";
  const splitWithPeerFailure = await review(t, [
    [unclassifiedFailure, fail(2), pass(3)].join("\n"),
    { subtype: "error_max_turns" },
    [unclassifiedFailure, pass(2), pass(3)].join("\n"),
  ], false);
  assert.deepEqual(splitWithPeerFailure.settled[0]!.votes, [
    ["fail", "none", "fail"], ["fail", "none", "pass"], ["pass", "none", "pass"],
  ]);
  assert.deepEqual(splitWithPeerFailure.settled[0]!.settled, ["fail", "none", "pass"]);
  assert.equal(splitWithPeerFailure.posted.length, 0, "a peer FAIL cannot let the proof floor publish a split criterion");
  assert.equal(splitWithPeerFailure.verdict.verdictWithheld, "required-semantic-incomplete-verdicts");
});

// Review of 0577afb88: on the ADVISORY path a sample can carry no verdict for a disputed criterion (an SDK
// error_max_turns, or a transcript that omits it). A peer criterion's settled FAIL must not let the proof floor mark
// the disputed criterion met: [fail,none,none], [fail,none,pass] and [fail,pass,none] all withhold (design item 3).
test("W1-T15413 criterion 2: a flipped criterion takes a third sample and the majority stands, and an advisory disputed criterion with no vote never posts", async (t) => {
  const bareFailure = "REVIEW_VERDICT 1: FAIL";
  const cases: { name: string; samples: Sample[]; c2: string[] }[] = [
    { name: "[fail,none,none]", c2: ["fail", "none", "none"], samples: [
      [bareFailure, fail(2), pass(3)].join("\n"), { subtype: "error_max_turns" }, [bareFailure, pass(3)].join("\n")] },
    { name: "[fail,none,pass]", c2: ["fail", "none", "pass"], samples: [
      [bareFailure, fail(2), pass(3)].join("\n"), { subtype: "error_max_turns" }, [bareFailure, pass(2), pass(3)].join("\n")] },
    { name: "[fail,pass,none]", c2: ["fail", "pass", "none"], samples: [
      [bareFailure, fail(2), pass(3)].join("\n"), [bareFailure, pass(2), pass(3)].join("\n"), [bareFailure, pass(3)].join("\n")] },
  ];
  for (const { name, samples, c2 } of cases) {
    const r = await review(t, samples, false);
    assert.equal(r.spawns.length, 3, `${name}: a disagreement takes a third sample`);
    assert.deepEqual((r.settled[0]!.votes as string[][])[1], c2, `${name}: criterion 2's votes`);
    assert.equal((r.settled[0]!.votes as string[][])[0]!.filter((v) => v === "fail").length >= 2, true, `${name}: a peer FAIL settles`);
    assert.equal((r.settled[0]!.settled as string[])[1], "none", `${name}: criterion 2 has no majority verdict`);
    assert.equal(r.posted.length, 0, `${name}: nothing posts`);
    assert.notEqual(r.verdict.state, "success", `${name}: the proof floor never marks the disputed criterion met`);
    assert.equal(r.verdict.verdictWithheld, "required-semantic-incomplete-verdicts", `${name}: withheld per design item 3`);
  }
});

test("W1-T15413: each settled criterion carries history evidence from its majority supplier", () => {
  const a = "a".repeat(64), b = "b".repeat(64), c = "c".repeat(64), d = "d".repeat(64);
  const settled = settleSemanticSamples([
    semanticSample(`${pass(1)}\n${fail(2)}\n${pass(3)}\nREVIEW_ADDRESSED_FAILURE 1: ${a}`, 3, true),
    semanticSample(`${fail(1)}\n${pass(2)}\n${pass(3)}\nREVIEW_ADDRESSED_FAILURE 2: ${b}`, 3, true),
    semanticSample(`${pass(1)}\n${pass(2)}\n${pass(3)}\nREVIEW_ADDRESSED_FAILURE 1: ${c}\nREVIEW_ADDRESSED_FAILURE 2: ${d}`, 3, true),
  ]);
  assert.deepEqual(settled.historyEvidence.acknowledgements, [
    { criterion: 1, id: a }, { criterion: 2, id: b },
  ], "criterion 1 is supplied by sample 1 and criterion 2 by sample 2");
});

test("W1-T15413 criterion 3: a passing first sample posts with no extra sample", async (t) => {
  const r = await review(t, [sample()]);
  assert.equal(r.spawns.length, 1);
  assert.equal(r.shadowSpawns.length, 0);
  assert.equal(r.settled.length, 0);
  assert.equal(r.verdict.state, "success");
  assert.equal(r.posted[0]?.state, "success");

  // Review of 8e6b091ce: a key INSIDE the shadow bucket also starts the advisory shadow judge, a separate capped call on
  // another model whose answer is only logged. Even a FAILING shadow answer is not a semantic sample: still one
  // reviewer sample, no review.verdict_settled row, and the first sample's PASS posts.
  const shadowed = await review(t, [sample()], true, PR21047_FIRST);
  assert.equal(shadowed.shadowSpawns.length, 1, "positive control: the shadow judge really ran on this key");
  assert.ok(shadowed.rows.some((row) => row.step === "shadow_judge.paired"), "positive control: its pairing is logged");
  assert.equal(shadowed.spawns.length, 1, "no extra semantic sample");
  assert.equal(shadowed.settled.length, 0, "no review.verdict_settled row");
  assert.equal(shadowed.verdict.state, "success");
  assert.equal(shadowed.posted[0]?.state, "success");
});

test("calibration spend includes billed signal retries before the accepted reviewer result", async (t) => {
  const r = await review(t, [{ subtype: "success", signal: "SIGTERM" }, sample()]);
  assert.equal(r.spawns.length, 2, "the signalled spawn is retried once");
  assert.equal(r.verdict.state, "success");
  const reviewerRows = r.rows.filter((row) => row.step === "review.reviewer" || row.step === "review.reviewer.rerun");
  assert.equal(reviewerRows.length, 2, "the signal retry and accepted sample each have a priced row");
  assert.deepEqual(reviewerRows.map((row) => row.fields.total_cost_usd), [0.25, 0.25]);
  const calibrationRows = [
    ...reviewerRows.map((row) => ({ ...row.fields, step: "shadow.review.reviewer" })),
    { step: "shadow.review.shadow_verdict", head_sha: r.headSha, state: "success", reviewer_outcome: "success" },
  ];
  assert.equal(calibrationCaseResult({ headSha: r.headSha }, { provider: "claude", model: "sonnet" }, calibrationRows, { code: 0 }).costUsd,
    0.5, "the evaluator cap includes the billed retry and accepted sample");
});

test("W1-T15413: an extra sample that cannot run casts no vote and the other two settle the criterion", async (t) => {
  const thrown = await review(t, [PR21047_FIRST, new Error("provider unavailable"), PR21047_FIRST]);
  assert.equal(thrown.spawns.length, 3, "a sample with no vote disagrees, so a third is taken");
  assert.deepEqual((thrown.settled[0]!.votes as string[][])[1], ["fail", "none", "fail"]);
  assert.deepEqual(thrown.settled[0]!.sample_errors, [null, "provider unavailable", null]);
  assert.equal(thrown.verdict.state, "failure");
  assert.deepEqual(unmet(thrown.verdict), [2]);

  const errored = await review(t, [PR21047_FIRST, { subtype: "error_max_turns" }, sample()]);
  assert.deepEqual(errored.settled[0]!.sample_errors, [null, "error_max_turns", null]);
  assert.deepEqual(errored.settled[0]!.settled, ["pass", "none", "pass"], "fail, none, pass has no majority");
  assert.equal(errored.posted.length, 0, "a criterion no majority failed never posts a failure");
  assert.equal(errored.verdict.verdictWithheld, "required-semantic-incomplete-verdicts");
  assert.ok(errored.rows.some((row) => row.step === "review.semantic_incomplete"), "the required-semantic gate withholds it");

  const retired = await review(t, [PR21047_FIRST, new WorkerSpawnRetiredError("drain")]);
  assert.equal(retired.verdict.state, "pending", "a retiring daemon still stands the review down");
  assert.equal(retired.settled.length, 0);
});

// W1-T15782 — 1,403 of 1,500 review.reviewer rows on 2026-12-02 named neither their pull request nor its head.
test("W1-T15782 criterion 1: every review.reviewer row names its pull request and head, the extra sample's too", async (t) => {
  const r = await review(t, [PR21047_FIRST, PR21047_FIRST]);
  const reviewer = r.rows.filter((row) => row.step === "review.reviewer").map((row) => row.fields);
  assert.equal(reviewer.length, 2, "the first sample and the extra same-input sample each wrote a row");
  for (const fields of reviewer) {
    assert.equal(fields.pr_url, "https://github.com/acme/remudero/pull/21047");
    assert.equal(fields.pr_number, 21047);
    assert.equal(fields.head_sha, r.headSha);
  }
});

test("W1-T15782 criterion 2: a pull request url with no number keeps the url and head and omits pr_number", () => {
  assert.deepEqual(reviewerRowIdentity("https://example.test/not-a-pr", "abc123"), { pr_url: "https://example.test/not-a-pr", head_sha: "abc123" });
  assert.deepEqual(reviewerRowIdentity("https://github.com/acme/remudero/pull/7", "abc123"),
    { pr_url: "https://github.com/acme/remudero/pull/7", pr_number: 7, head_sha: "abc123" });
});
