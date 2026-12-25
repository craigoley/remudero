import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import { DECISION_ANSWERED_STEP, decisionsCommand, type DecisionAnswer } from "#src/lib/decision-model.js";
import type { DecisionCandidate } from "#src/lib/mounts.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  REVIEW_TRIAGE_ROLE, printedReviewTriageScores, reviewTriageScores, triagePullRequest, type ReviewTriagePullRequest,
} from "#src/lib/review-triage.js";
import { clearOpenWeightAbsence } from "#src/lib/worker-provider.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const KEY = "fixture-triage-key-never-printed";
const env = { [DEFAULT_CASH_KEY_ENV]: KEY, RMD_CASH_TRIAGE_API_KEY: KEY };
const PRICE = { inputUsdPerMillion: 0.1, outputUsdPerMillion: 0.05, readAt: "2026-11-12", source: "fixture page" };
const candidate: DecisionCandidate = { name: "fixture-triage", deployment: "fixture-decisions", shape: "openai-decisions",
  endpoint: { source: "cash-entry", entry: "triage-entry" }, price: PRICE };

function fixture(t: TestContext): { dir: string; config: Config } {
  clearOpenWeightAbsence();
  t.after(() => clearOpenWeightAbsence());
  const { dir } = ownedFixtureDir(t, "review-triage-scores");
  return { dir, config: { claudeBin: "/unused", root: dir, dailyCapUsd: 25, workerProviders: {
    cashDeploymentEndpoints: { "triage-entry": { endpoint: "https://triage.cognitiveservices.azure.com/", keyEnv: "RMD_CASH_TRIAGE_API_KEY" } },
  } } as Config };
}

function diffOf(files: Array<{ path: string; added: number; deleted: number }>): string {
  return files.map(({ path, added, deleted }) => [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${deleted} +1,${added} @@`,
    ...Array.from({ length: deleted }, (_, i) => `-old ${i}`), ...Array.from({ length: added }, (_, i) => `+new ${i}`),
  ].join("\n")).join("\n");
}

const PR_DOCS: ReviewTriagePullRequest = { prUrl: "https://github.com/acme/remudero/pull/101", headSha: "a".repeat(40),
  title: "docs: explain the triage", diff: diffOf([{ path: "docs/triage.md", added: 3, deleted: 1 }]) };
const PR_CODE: ReviewTriagePullRequest = { prUrl: "https://github.com/acme/remudero/pull/202", headSha: "b".repeat(40),
  title: "fix: the review reads its records", diff: diffOf([{ path: "src/lib/review.ts", added: 40, deleted: 12 },
    { path: "test/review/x.test.ts", added: 9, deleted: 0 }]) };

/** One reply for every request: docs_only yes, test_only refused, high risk no, size tiny, needs_human no. */
const ANSWERS = [
  { type: "predicate", name: "docs_only", probability: 0.96 },
  { type: "refusal", name: "test_only" },
  { type: "predicate", name: "touches_high_risk_paths", probability: 0.03 },
  { type: "score", name: "size_band", score: 0, confidence: 0.8, probabilities: [{ value: 0, label: "tiny", probability: 0.85 },
    { value: 1, label: "small", probability: 0.1 }, { value: 2, label: "medium", probability: 0.04 }, { value: 3, label: "large", probability: 0.01 }] },
  { type: "predicate", name: "needs_human", probability: 0.05 },
];
const answered: typeof fetch = async () => new Response(JSON.stringify({ model: "served-fixture", answers: ANSWERS,
  usage: { input_tokens: 412, output_tokens: 0 } }), { status: 200, headers: { "content-type": "application/json" } });

const yesNo = (name: string, p: number): DecisionAnswer => ({ name, outcome: "distribution",
  distribution: [{ option: true, probability: p }, { option: false, probability: 1 - p }], confidence: null });

/** A recorded triage row, as askDecisionModel writes it. */
function triageRow(head: string | undefined, answers: DecisionAnswer[], prChanges?: Record<string, unknown>): Record<string, unknown> {
  return { step: DECISION_ANSWERED_STEP, role: REVIEW_TRIAGE_ROLE, candidate: "fixture-triage", model_surface: "decisions",
    input_digest: `digest-${head ?? "none"}`, outcome: "answered", answers,
    ...(head === undefined ? {} : { head_sha: head, pr_url: "https://github.com/acme/remudero/pull/9" }),
    ...(prChanges === undefined ? {} : { pr_changes: prChanges }) };
}

const group = (scores: ReturnType<typeof reviewTriageScores>, question: string) => {
  const found = scores.groups.find((g) => g.candidate === "fixture-triage" && g.question === question);
  assert.ok(found, `a ${question} group`);
  return found;
};

test("W1-T14842 criterion 1: triage answers are scored against the pull request's own changes", async (t) => {
  const { dir, config } = fixture(t);
  await triagePullRequest(config, PR_DOCS, { env, fetchImpl: answered }, [candidate]);
  await triagePullRequest(config, PR_CODE, { env, fetchImpl: answered }, [candidate]);
  const rows = readLedgerLines(join(dir, "state", "ledger.ndjson")) as Array<Record<string, unknown>>;
  const triage = rows.filter((row) => row.role === REVIEW_TRIAGE_ROLE);
  assert.equal(triage.length, 2);
  assert.deepEqual(triage.map((row) => row.head_sha), [PR_DOCS.headSha, PR_CODE.headSha], "each row records the head it judged");
  const scores = reviewTriageScores(rows);
  // docs/triage.md (1 file, 4 lines) is docs only, low risk and tiny; src/lib/review.ts + a test (2 files, 61 lines)
  // is none of those: high risk and small. The same answers are right for the first and wrong for the second.
  assert.deepEqual([group(scores, "docs_only").right, group(scores, "docs_only").wrong], [1, 1]);
  assert.deepEqual([group(scores, "touches_high_risk_paths").right, group(scores, "touches_high_risk_paths").wrong], [1, 1]);
  assert.deepEqual([group(scores, "size_band").right, group(scores, "size_band").wrong], [1, 1]);
  assert.equal(group(scores, "test_only").abstained, 2, "a refusal is an abstention, never right or wrong");
  assert.ok(group(scores, "docs_only").brier !== null, "W1-T12414's calibration figures are given");
});

test("W1-T14842 criterion 2: needs_human is scored against the review outcome", () => {
  const escalated = "c".repeat(40);
  const settled = "d".repeat(40);
  const rows = [
    triageRow(escalated, [yesNo("needs_human", 0.05)]),
    triageRow(settled, [yesNo("needs_human", 0.05)]),
    { step: "review.cannot_evaluate_escalated", head_sha: escalated, pr_url: "https://github.com/acme/remudero/pull/9" },
    { step: "review.posted", head_sha: escalated, state: "failure" },
    { step: "review.posted", head_sha: settled, state: "success" },
  ];
  const needsHuman = group(reviewTriageScores(rows), "needs_human");
  // Both answers say no. The escalated head needed a person, the settled one did not.
  assert.equal(needsHuman.right, 1);
  assert.equal(needsHuman.wrong, 1);
  assert.equal(needsHuman.unreadable, 0);
});

test("W1-T14842 criterion 2: needs_human is scored against the review outcome for explicit adjudications", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-triage-human-outcomes");
  const disputed = "1".repeat(40);
  const conflict = "2".repeat(40);
  const ordinaryRefusal = "3".repeat(40);
  const rows = [
    triageRow(disputed, [yesNo("needs_human", 0.95)]),
    triageRow(conflict, [yesNo("needs_human", 0.95)]),
    triageRow(ordinaryRefusal, [yesNo("needs_human", 0.95)]),
    // A disputed pass holds the review pending even though the standing failure remains recorded.
    { step: "review.posted", head_sha: disputed, state: "failure" },
    { step: "review.post_refused", head_sha: disputed, outcome: "disputed_pass_held" },
    // A conflicting verdict explicitly requires operator adjudication.
    { step: "review.posted", head_sha: conflict, state: "success" },
    { step: "review.verdict_conflict", head_sha: conflict, prior_state: "success", attempted_state: "failure" },
    // Other refusals do not necessarily ask a person, so without a terminal outcome truth is unknown.
    { step: "review.post_refused", head_sha: ordinaryRefusal, attempted_state: "success", reason: "publisher unavailable" },
  ];
  writeLedger(rows, { dir: join(dir, "state") });

  const lines = await printedReviewTriageScores(join(dir, "state"));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^fixture-triage needs_human right=2 wrong=0 abstained=0 rejected=0 unreadable=1 /);
});

test("W1-T14842 criterion 3: an unreadable truth is counted apart", () => {
  const rows = [
    // An old row: no head and no recorded changes.
    triageRow(undefined, [yesNo("docs_only", 0.9), yesNo("needs_human", 0.2)]),
    // A head whose changes list was cut at its first file, all docs: docs_only cannot be settled.
    triageRow("e".repeat(40), [yesNo("docs_only", 0.9)], { files: [["docs/a.md", 1, 0]], file_count: 300, added_lines: 300, deleted_lines: 0 }),
    // A head with a pending review only: needs_human has no outcome.
    triageRow("f".repeat(40), [yesNo("needs_human", 0.9)]),
    { step: "review.posted", head_sha: "f".repeat(40), state: "pending" },
  ];
  const scores = reviewTriageScores(rows);
  assert.deepEqual([group(scores, "docs_only").unreadable, group(scores, "docs_only").right, group(scores, "docs_only").wrong], [2, 0, 0]);
  assert.deepEqual([group(scores, "needs_human").unreadable, group(scores, "needs_human").wrong], [2, 0]);
  assert.equal(scores.scores.groups.length, 0, "nothing unreadable reaches W1-T12414's scorer");
});

test("W1-T14842 criterion 4: rmd decisions triage-scores prints each candidate's figures", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-triage-scores-cli");
  writeLedger([
    triageRow("a".repeat(40), [yesNo("docs_only", 0.96)], { files: [["docs/triage.md", 3, 1]], file_count: 1, added_lines: 3, deleted_lines: 1 }),
  ], { dir: join(dir, "state") });
  const out: string[] = [];
  const code = await decisionsCommand(["triage-scores"], async () => { throw new Error("nothing is asked"); },
    { repoRoot: REPO_ROOT, config: () => ({ root: dir } as Config), out: (line) => out.push(line), err: () => {},
      reviewTriageScores: printedReviewTriageScores });
  assert.equal(code, 0);
  assert.equal(out.length, 1);
  assert.match(out[0]!, /^fixture-triage docs_only right=1 wrong=0 abstained=0 rejected=0 unreadable=0 brier=\d\.\d{4} logloss=\d\.\d{4}$/);
});

test("triage-scores reports invalid flags and an unwired scorer", async () => {
  const errors: string[] = [];
  const ask = async () => { throw new Error("nothing is asked"); };
  const invalidFlag = await decisionsCommand(["triage-scores", "--unexpected"], ask,
    { repoRoot: REPO_ROOT, out: () => {}, err: (line) => errors.push(line) });
  assert.equal(invalidFlag, 2);
  assert.match(errors[0]!, /unexpected argument.*--unexpected/);
  assert.match(errors[0]!, /usage: rmd decisions triage-scores/);

  errors.length = 0;
  const unwired = await decisionsCommand(["triage-scores"], ask,
    { repoRoot: REPO_ROOT, out: () => {}, err: (line) => errors.push(line) });
  assert.equal(unwired, 2);
  assert.deepEqual(errors, ["rmd decisions triage-scores: this build has no triage scorer wired"]);
});

test("W1-T18981 criterion 1: an answer that two ledger files hold is scored once", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-triage-replayed");
  const answer = (head: string) => triageRow(head.repeat(40), [yesNo("docs_only", 0.96)],
    { files: [["docs/triage.md", 3, 1]], file_count: 1, added_lines: 3, deleted_lines: 1 });
  // The live file repeats the archive's row, as after a cut-off rotation; the other head's answer is its own.
  writeLedger([answer("a"), answer("b")], { dir: join(dir, "state"), rotations: [{ at: "2026-12-07T09:39:45.830Z", rows: [answer("a")], gz: true }] });
  assert.match((await printedReviewTriageScores(join(dir, "state")))[0]!, /^fixture-triage docs_only right=2 wrong=0 /);
});
