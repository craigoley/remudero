/**
 * W1-T14859: a failed review of an ops-catalog task published FAIL with every criterion reason blank, in both the
 * review evidence comment and the posted review body, so nobody without host access could tell why it failed. Each
 * unmet criterion now carries a public reason built only from fixed category strings (proof state, downgrade class,
 * floor class); no record text (reason, proof output, finding, path) reaches either surface.
 */
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { opsReviewCommentBody, runReview, type ReviewCommandHost } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import { opsPublicUnmetReason, renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { spawnWorker, type WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// One unique string placed in every free-text field the review record can carry: the reviewer's clauses, the proof
// text and so its failure output, the finding's mechanism and remedy, and the changed file's path.
const SENTINEL = "zqx14859sentinel";
const FILE = `src/${SENTINEL}-widget.ts`;
const PR = 14859;
const PR_URL = `https://github.com/acme/remudero/pull/${PR}`;
const REPORT = "REPORT\n- the widget reports ready, finished and its version.";
const DOWNGRADED = "the widget reports ready", FAILED = "the widget reports finished", PASSED = "the widget exports a version";
const ACCEPTANCE: AcceptanceCriterion[] = [
  { claim: DOWNGRADED, proof: `grep: READY in ${FILE}` },
  { claim: FAILED, proof: `grep: FINISHED_${SENTINEL} in ${FILE}` },
  { claim: PASSED, proof: `grep: export const version in ${FILE}` },
];
const REVIEWER_TEXT = [
  `REVIEW_VERDICT 1: FAIL (a) the ready line is printed by a ${SENTINEL} stub, not the widget`,
  `REVIEW_VERDICT 2: FAIL — the ${SENTINEL} finished marker is never written`,
  "REVIEW_VERDICT 3: PASS",
  `REVIEW_FINDING ${JSON.stringify({ criterion: 2, category: "missing", severity: "high",
    mechanism: `the ${SENTINEL} mechanism writes only READY`, remedy: `write the ${SENTINEL} finished marker`,
    anchor: { path: FILE, line: 1, kind: "changed" } })}`,
].join("\n");

const DOWNGRADE_REASON = "unmet: proof passed, semantic review judged it non-responsive (class a); detailed evidence is retained on the host";
const FLOOR_REASON = "unmet: proof failed, the mechanical floor judged it unmet; detailed evidence is retained on the host";

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
let reviewedHead = "0".repeat(40);
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: () => reviewedHead,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

type Row = Record<string, unknown>;
interface ReviewedFail { state: string; body: string; evidence: string; posted: Row; ledger: string }

/** The real runReview of one failing head, through the real status, review-comment and evidence-comment writers. */
async function reviewFailingHead(t: TestContext, catalog: "ops" | "public"): Promise<ReviewedFail> {
  const root = makeTempDir("w14859-review");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const head = gitRepo({ scope: t, kind: "w14859-head" });
  mkdirSync(join(head.dir, "src"));
  writeFileSync(join(head.dir, FILE), "READY\nexport const version = 1;\n");
  head.git("add", FILE);
  head.git("commit", "-qm", "widget");
  const headSha = head.git("rev-parse", "HEAD");
  reviewedHead = headSha;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(join(root, "settings.json"), "{}");
  const pull = { number: PR, html_url: PR_URL, updated_at: "t", body: REPORT, state: "open", merged: false, head: { ref: "run-w14859", sha: headSha } };
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" }, { when: "/reviews?", stdout: "[]" }, { when: "/commits/", stdout: '{"statuses":[]}' },
    { when: "/pulls/", stdout: JSON.stringify(pull) }, { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "pr diff", stdout: `diff --git a/${FILE} b/${FILE}\n+++ b/${FILE}\n@@\n+READY\n+export const version = 1;\n` },
    { when: "api ", stdout: "{}" },
  ], { kind: "w14859-run" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  try {
    const verdict = await withLiveWritesAllowed(() => runReview(host, {
      owner: "acme", repo: "remudero", prUrl: PR_URL,
      // W1-T16871: off Linux a FAIL resting on failed proofs is withheld; this suite asserts the posted FAIL.
      platform: "linux",
      task: { id: "W1-T14859X", ...(catalog === "ops" ? { catalog: "ops" as const } : {}), acceptance: ACCEPTANCE },
      report: REPORT, settingsFile: join(root, "settings.json"), config: { claudeBin: "/bin/true", root } as Config,
      log: (step: string, extra: Record<string, unknown> = {}) => {
        appendLedger(ledgerPath, { run_id: "w14859-run", task_id: "W1-T14859X", step, ...extra });
      },
      say: () => {}, account: (r: WorkerResult) => r,
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 },
      reviewerSpawnWorker: async () => ({ sessionId: "w14859-reviewer", text: REVIEWER_TEXT,
        blocks: [], stderr: "", exit: { kind: "exit", code: 0 }, costUsd: 0, numTurns: 1, permissionDenials: [], childEnvKeys: [],
        model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], qualitySuspect: false, subtype: "success", isError: false, apiError: false }) as WorkerResult,
      headCheckoutDir: head.dir, ledgerPath, runId: "w14859-run",
      arm: () => "armed" as const, disarm: () => "not-armed" as const,
      // The private findings landing is W1-T15077's subject; it lands nowhere here.
      landReviewFindings: async () => ({ landed: true, files: [] }),
    }));
    // The raw call log: a multi-line argument spans several of its lines.
    const calls = readFileSync(join(shim.dir, "calls.log"), "utf8");
    const reviews = [...calls.matchAll(new RegExp(`api -X POST [^\\n]*/pulls/${PR}/reviews -f body=([\\s\\S]*?) -f event=COMMENT`, "g"))];
    const evidence = [...calls.matchAll(/ -f body=(<!-- remudero-review-evidence:v1\n[^\n]*\n-->)/g)];
    assert.equal(reviews.length, 1, `the real review comment writer ran once: ${calls}`);
    assert.equal(evidence.length, 1, `the real evidence comment writer ran once: ${calls}`);
    const ledger = readFileSync(ledgerPath, "utf8");
    const posted = ledger.trim().split("\n").map(line => JSON.parse(line) as Row).filter(row => row.step === "review.posted").at(-1);
    assert.ok(posted, "the review.posted row was written");
    return {
      state: verdict.state, ledger, posted,
      body: reviews[0]![1]!, evidence: evidence[0]![1]!,
    };
  } finally {
    process.env.PATH = oldPath;
  }
}

type EvidenceCriterion = { claim: string; proof: string; reason: string; met: boolean; holdout?: true };
/** The evidence comment's payload, read back through its own marker and envelope. */
function evidenceOf(comment: string): { criteria: EvidenceCriterion[]; reasons: string[] } {
  const json = comment.trim().replace(/^<!-- remudero-review-evidence:v1\n/, "").replace(/\n-->$/, "");
  const { evidence } = JSON.parse(json) as { evidence: { decision_verdict: { criteria: EvidenceCriterion[] }; reasons: string[] } };
  return { criteria: evidence.decision_verdict.criteria, reasons: evidence.reasons };
}
const evidenceCriteria = (comment: string): EvidenceCriterion[] => evidenceOf(comment).criteria;

const criteriaOf = (row: Row) => (row.decision_verdict as { criteria: CriterionVerdict[] }).criteria;

test("W1-T14859 criterion 1: an ops FAIL's evidence comment and review body name each unmet criterion's proof state and downgrade class", async (t) => {
  const run = await reviewFailingHead(t, "ops");
  assert.equal(run.state, "failure", "fixture assumption: the review fails");
  const judged = criteriaOf(run.posted);
  assert.deepEqual(judged.map(c => [c.met, c.proof_exec, c.downgrade_class, c.floorMet]),
    [[false, "executed_pass", "a", true], [false, "executed_fail", undefined, false], [true, "executed_pass", undefined, true]],
    "fixture assumption: one semantic downgrade over a passing proof, one floor failure, one pass");

  assert.deepEqual(evidenceCriteria(run.evidence).map(c => c.reason), [DOWNGRADE_REASON, FLOOR_REASON, ""],
    "THE CLAIM: the evidence comment gives each unmet criterion its fixed-category public reason");
  const lines = run.body.split("\n");
  // W1-T19494: the body ends in a blank line and the hidden line that names its writer, and nothing else is added.
  assert.deepEqual(lines.splice(-2).map(line => line.replace(/run=\S+ input=\S+ code=\S+/, "…")), ["", "<!-- remudero-review writer … -->"]);
  assert.deepEqual(lines.slice(2), [
    `- FAIL: ${DOWNGRADED}`, `  - ${DOWNGRADE_REASON}`, `- FAIL: ${FAILED}`, `  - ${FLOOR_REASON}`, `- PASS: ${PASSED}`,
  ], `THE CLAIM: the review body gives each unmet criterion the same public reason: ${run.body}`);

  // Every proof state and the floor's own class are named from the fixed tables.
  const reason = (c: Partial<CriterionVerdict>) => opsPublicUnmetReason({ proof_exec: "executed_fail", ...c });
  assert.equal(reason({ proof_exec: "not_executable", floorMet: false, proof_skip: "no-dialect" }),
    "unmet: proof not executable, the mechanical floor judged it unmet (floor class: no dialect prefix); detailed evidence is retained on the host");
  assert.equal(reason({ proof_exec: "inconclusive_load", reviewerUnmet: true }),
    "unmet: proof inconclusive under host load, the reviewer judged it unmet; detailed evidence is retained on the host");
  assert.equal(reason({ proof_exec: "executed_stale", downgrade_class: "unclassified" }),
    "unmet: proof stale (it also passes at the base), semantic review judged it non-responsive (unclassified); detailed evidence is retained on the host");
  assert.equal(reason({}), "unmet: proof failed, judged unmet; detailed evidence is retained on the host");
});

test("W1-T14859 criterion 2: a sentinel in a record reason, finding or proof output never appears in either rendered ops surface", async (t) => {
  const run = await reviewFailingHead(t, "ops");
  // Positive control: the sentinel reached every host-side field this guard keeps private.
  const [downgraded, failed] = criteriaOf(run.posted);
  assert.ok(downgraded!.reason.includes(SENTINEL) && failed!.reason.includes(SENTINEL), "the reviewer clauses carry the sentinel");
  assert.ok(failed!.proof.includes(SENTINEL) && failed!.proofFailureOutput?.includes(SENTINEL), `the proof and its output carry it: ${failed!.proofFailureOutput}`);
  for (const text of [`the ${SENTINEL} mechanism writes only READY`, `write the ${SENTINEL} finished marker`, FILE]) {
    assert.ok(run.ledger.includes(text), `the host ledger carries ${text}`);
  }

  for (const [surface, text] of [["evidence comment", run.evidence], ["review body", run.body]] as const) {
    assert.ok(text.includes(DOWNGRADE_REASON) && text.includes(FLOOR_REASON), `positive control: the ${surface} carries the public reasons`);
    assert.ok(!text.includes(SENTINEL), `THE CLAIM: the ${surface} carries no record text: ${text}`);
  }
  // The same row rendered directly, and the public reason alone, given category fields that are not in the fixed tables.
  const rendered = [renderReviewEvidenceRecord(run.posted as never, "ops"),
    opsReviewCommentBody("failure", ACCEPTANCE, criteriaOf(run.posted))];
  const forged = { proof_exec: SENTINEL, downgrade_class: SENTINEL, proof_skip: SENTINEL, floorMet: false } as never;
  rendered.push(opsPublicUnmetReason(forged), opsReviewCommentBody("failure", ACCEPTANCE, [{ claim: FAILED, met: false, ...(forged as object) } as never]));
  for (const text of rendered) {
    assert.ok(text.includes("unmet: proof"), `positive control: a public reason was rendered: ${text}`);
    assert.ok(!text.includes(SENTINEL), `THE CLAIM: no record or unknown category text is rendered: ${text}`);
  }
});

test("W1-T14859 criterion 3: a public-catalog FAIL keeps its full reasons, and a holdout criterion keeps a blank reason", async (t) => {
  const run = await reviewFailingHead(t, "public");
  assert.equal(run.state, "failure", "fixture assumption: the public review fails");
  const judged = criteriaOf(run.posted);
  assert.deepEqual(evidenceCriteria(run.evidence).map(c => c.reason), judged.map(c => c.reason),
    "THE CLAIM: the public evidence comment carries each full criterion reason");
  assert.ok((run.posted.reasons as string[]).length >= 2, "fixture assumption: the posted row lists both unmet reasons");
  assert.deepEqual(evidenceOf(run.evidence).reasons, run.posted.reasons, "THE CLAIM: the public evidence comment keeps the reasons list");
  assert.ok(judged[1]!.reason.includes(SENTINEL), "fixture assumption: the full reason is the record's own text");
  for (const reason of run.posted.reasons as string[]) {
    assert.ok(run.body.includes(reason), `THE CLAIM: the public review body keeps the full reason ${reason}: ${run.body}`);
  }
  assert.ok(run.body.includes(`a ${SENTINEL} stub`), "the public body carries the reviewer's own clause");
  for (const catalog of ["public", undefined] as const) {
    const record = evidenceOf(renderReviewEvidenceRecord(run.posted as never, catalog));
    assert.deepEqual(record.criteria.map(c => c.reason), judged.map(c => c.reason), `catalog ${catalog}: full reasons`);
    assert.deepEqual(record.reasons, run.posted.reasons, `catalog ${catalog}: the reasons list is kept`);
  }

  // A holdout criterion keeps a blank claim, proof and reason, in the public and the ops rendering alike.
  const withHoldout = { ...run.posted, decision_verdict: { criteria: judged.map((c, i) => i === 1 ? { ...c, holdout: true } : c) } };
  for (const catalog of ["public", "ops"] as const) {
    const holdout = evidenceCriteria(renderReviewEvidenceRecord(withHoldout as never, catalog))[1]!;
    assert.deepEqual(holdout, { claim: "", proof: "", reason: "", met: false, proof_exec: "executed_fail", holdout: true },
      `THE CLAIM: catalog ${catalog} keeps the holdout's reason blank`);
  }
});
