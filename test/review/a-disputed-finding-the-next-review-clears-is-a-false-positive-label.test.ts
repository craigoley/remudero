/**
 * W1-T17143 — a finding the fix round DISPUTED is labelled by the next review of the same pull request, never by the
 * builder: disputed-cleared when that review meets the criterion with the cited file unchanged, disputed-upheld when it
 * still judges it unmet, and unknown whenever a fact is missing.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, projectFlowRow, readFieldTrialsLedger } from "#src/lib/field-trials-flow.js";
import { emptyRepoStore } from "#src/lib/field-trials-github.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";
import {
  deriveReviewFindingOutcomes, findingAnswerFacts, type ChangedFilesBetween, type FindingFlowRow, type VerifiedFindingEvidence,
} from "#src/lib/review-finding-outcomes.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const PR = "https://github.com/acme/core/pull/23522";
const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const CITED = "src/lib/parser.ts";
const at = (minute: number) => `2026-12-23T21:${String(minute).padStart(2, "0")}:19.914Z`;
const digest = (n: number) => String(n).repeat(64);
type Raw = Record<string, unknown>;

/** A raw ledger row as the ledger holds it, projected the way the fold's caller projects one. */
const project = (raw: Raw, n: number): FindingFlowRow => ({ ...projectFlowRow(raw, `row-${n}`), ...findingAnswerFacts(raw) });
const fold = (rows: Raw[], changed?: ChangedFilesBetween, evidence: VerifiedFindingEvidence[] = []) =>
  deriveReviewFindingOutcomes(rows.map(project), evidence, changed);
const envelope = { host: "host-1", actor_pid: 36410, task_id: "W1-T17725", lane: "review", pr_url: PR };

const criterion = (claim: string, met: boolean, over: Raw = {}) => ({ claim, proof: `unit test: ${claim}`, preProofVerdict: met ? "met" : "unmet", met,
  reason: met ? "reused hosted proof PASS" : "NOTE: reviewer judged the proof non-responsive (semantic downgrade): still open",
  proof_exec: "executed_pass", floorMet: true, holdout: false, ...over });
/** A review.posted row; `met` answers the two criteria. */
const posted = (minute: number, head: string, met: [boolean, boolean], over: Raw = {}): Raw => ({ ...envelope, ts: at(minute),
  run_id: `review-PR23522-${minute}`, step: "review.posted", context: "remudero-review", state: met.every(Boolean) ? "success" : "failure",
  head_sha: head, review_decision_digest: digest(minute % 10),
  decision_verdict: { state: met.every(Boolean) ? "success" : "failure", criteria: [criterion("an instance that was down closes its page", met[0]),
    criterion("a torn row is refused", met[1])] },
  evaluator_provenance: { provider: "claude", requestedModel: "sonnet", servedModel: "claude-sonnet-5-5", effort: "high" },
  reviewer_outcome: "success", finding_capture_state: "captured", finding_verified_count: 1, finding_unverified_count: 0,
  finding_invalid_count: 0, finding_dropped_count: 0, ...over });
const finding = (minute: number, head: string, over: Raw = {}): Raw => ({ ...envelope, ts: at(minute), run_id: `review-PR23522-${minute}`, step: "review.finding",
  head_sha: head, review_decision_digest: digest(minute % 10), finding_id: digest(1), lineage_key: digest(8), criterion_index: 2, category: "wiring",
  severity: "low", mechanism: "a torn row still parses", remedy: null, anchor: { path: CITED, line: 12, kind: "changed", status: "verified", evidenceDigest: digest(5) },
  capture_state: "verified", provider: "claude", requested_model: "sonnet", served_model: "claude-sonnet-5-5", ...over });
/** The row src/cli/commands/fix.ts writes for one answer. */
const answer = (minute: number, over: Raw = {}): Raw => ({ ts: at(minute), host: "host-1", run_id: "DAEMON-1", task_id: "W1-T17725",
  step: "fix.finding_disposition", round_id: "round-1", strike: 1, pr_url: PR, head_sha: HEAD, round_head_sha: NEXT, invalid_count: 0,
  criterion_index: 2, lineage_key: digest(8), disposition: "DISPUTED", evidence: `${CITED}:12 — the guard already refuses it`,
  evidence_path: CITED, evidence_path_touched: false, ...over });

const reviewed = [finding(1, HEAD), posted(1, HEAD, [true, false])];
const cleared = [...reviewed, answer(5), posted(9, NEXT, [true, true])];
const outcome = (rows: Raw[], changed?: ChangedFilesBetween) => fold(rows, changed).findings[0]!.outcome;

test("W1-T17143 criterion 4: a disputed finding the next review clears at unchanged cited code is disputed-cleared", () => {
  const report = fold(cleared);
  assert.equal(report.findings[0]!.outcome, "disputed-cleared");
  const cell = report.cells.find((item) => item.model === "claude-sonnet-5-5" && item.category === "wiring")!;
  assert.deepEqual([cell.disputedCleared, cell.disputedUpheld, cell.unknown, cell.notReRaised], [1, 0, 0, 0]);
  assert.equal(cell.falsePositiveRateOnLabeled, null, "the rate keeps counting verified evidence only");
  assert.equal(report.unmatchedDisputes, 0);

  // The caller's own diff answers a head the round did not make, and overrides the row's reading.
  const refreshed = [...reviewed, answer(5), posted(9, "c".repeat(40), [true, true])];
  assert.equal(outcome(refreshed), "unknown", "no file list for that head");
  const asked: string[][] = [];
  assert.equal(outcome(refreshed, (...args) => { asked.push(args); return ["src/lib/other.ts"]; }), "disputed-cleared");
  assert.deepEqual(asked, [[PR, HEAD, "c".repeat(40)]]);
  assert.equal(outcome(refreshed, () => [CITED]), "unknown", "the cited file changed, so the review met new code");
  assert.equal(outcome(cleared, () => [CITED]), "unknown");
  assert.equal(outcome(cleared, () => undefined), "disputed-cleared", "a caller that cannot say leaves the round's reading");
  // A second review of the same head needs no file list.
  assert.equal(outcome([...reviewed, answer(5, { round_head_sha: null, evidence_path_touched: null }), posted(9, HEAD, [true, true])]), "disputed-cleared");
  // A finding whose anchor did not verify is still labelled: a wrong finding often cites a wrong line.
  assert.equal(outcome([finding(1, HEAD, { capture_state: "unsupported" }), ...cleared.slice(1)]), "disputed-cleared");
});

test("W1-T17143 criterion 4: a disputed finding the next review still judges unmet is disputed-upheld, counted per model and category", () => {
  const other = finding(1, HEAD, { finding_id: digest(2), lineage_key: digest(7), criterion_index: 1, category: "test-strength", served_model: "gpt-6" });
  const report = fold([other, finding(1, HEAD), posted(1, HEAD, [false, false]), answer(5), answer(5, { criterion_index: 1, lineage_key: digest(7) }),
    posted(9, NEXT, [true, false])]);
  assert.deepEqual(report.findings.map((item) => [item.category, item.outcome]), [["test-strength", "disputed-cleared"], ["wiring", "disputed-upheld"]]);
  assert.deepEqual(report.cells.filter((cell) => cell.capturedFindings > 0).map((cell) => [cell.model, cell.category, cell.disputedCleared, cell.disputedUpheld]),
    [["claude-sonnet-5-5", "wiring", 0, 1], ["gpt-6", "test-strength", 1, 0]]);
  // The next review decides, not a later one; an upheld label needs no path.
  assert.equal(outcome([...reviewed, answer(5, { evidence_path: null }), posted(9, NEXT, [true, false]), posted(12, "c".repeat(40), [true, true])]), "disputed-upheld");
});

test("W1-T17143 criterion 4: a missing or changed fact is unknown, never cleared", () => {
  const next = (over: Raw) => [...reviewed, answer(5), posted(9, NEXT, [true, true], over)];
  const judged = (over: Raw) => next({ decision_verdict: { state: "success", criteria: [criterion("an instance that was down closes its page", true),
    criterion("a torn row is refused", true, over)] } });
  const unknown: [string, Raw[]][] = [
    ["no later review", [...reviewed, answer(5)]],
    ["the evidence is a command", [...reviewed, answer(5, { evidence: "node --test x", evidence_path: null, evidence_path_touched: null }), posted(9, NEXT, [true, true])]],
    ["the round edited the cited file", [...reviewed, answer(5, { evidence_path_touched: true }), posted(9, NEXT, [true, true])]],
    ["git could not read the round", [...reviewed, answer(5, { evidence_path_touched: null }), posted(9, NEXT, [true, true])]],
    ["the reviewer never finished", next({ reviewer_outcome: "reviewer-duration-tail" })],
    ["the verdict was carried from another head", next({ review_reused: true, reused_from_head_sha: HEAD })],
    ["only the proofs were judged again", next({ review_discriminated: true })],
    ["the row holds no verdict", next({ decision_verdict: undefined })],
    ["the reviewer still said unmet and its proof overrode it", judged({ preProofVerdict: "unmet" })],
    ["the criterion was amended", judged({ claim: "a torn row is reported" })],
    ["the disputed review is not in the ledger", cleared.filter((row) => row !== reviewed[1])],
  ];
  for (const [why, rows] of unknown) assert.equal(outcome(rows), "unknown", why);
  assert.equal(outcome([...reviewed, answer(5), posted(9, HEAD, [true, false], { review_decision_digest: digest(1) })]), "unknown",
    "a later copy of the disputed decision is not a second review");
  assert.equal(outcome([...reviewed, answer(5), posted(9, NEXT, [true, false], { decision_verdict: { criteria: [criterion("a", true),
    criterion("a torn row is refused", false, { preProofVerdict: "met", proof_exec: "inconclusive_load" })] } })]), "unknown", "a proof that hit load upholds nothing");
});

test("W1-T17143 criterion 4: existing outcomes keep their counts, and only a clean dispute replaces one", () => {
  const evidence: VerifiedFindingEvidence = { kind: "mechanism-falsifier", findingId: digest(1), prUrl: PR, headSha: HEAD, observedAt: at(7),
    provenance: "case-file:1", beforeFails: true, afterPasses: true, mechanismMatched: true };
  const rows = [...reviewed, finding(1, HEAD, { finding_id: digest(3), lineage_key: null }), posted(9, NEXT, [true, true]),
    finding(9, NEXT, { finding_id: digest(4), lineage_key: digest(6) })];
  // Without disposition rows the fold answers exactly as it does for rows that carry none of the new facts.
  const plain = deriveReviewFindingOutcomes(rows.map((raw, n) => projectFlowRow(raw, `row-${n}`)));
  assert.deepEqual(plain.findings.map((item) => item.outcome), ["not-re-raised", "legacy-superseded", "unknown"], "control: three existing outcomes");
  assert.deepEqual(fold(rows, () => []), plain);
  assert.deepEqual(plain.cells.map((cell) => [cell.disputedCleared, cell.disputedUpheld]), [[0, 0]]);

  const answered = (over: Raw) => outcome([...reviewed, answer(5, over), posted(9, NEXT, [true, true])]);
  assert.equal(answered({ disposition: "FIXED" }), "not-re-raised");
  assert.equal(answered({ disposition: "INTENDED" }), "not-re-raised");
  assert.equal(answered({ disposition: null, criterion_index: null, invalid_count: 2 }), "not-re-raised", "a count-only row answers nothing");
  assert.equal(outcome([...cleared, answer(5, { disposition: "FIXED" })]), "not-re-raised", "two different answers dispute nothing");
  assert.equal(fold(cleared, undefined, [evidence]).findings[0]!.outcome, "confirmed-repair", "verified evidence outranks a dispute");
  for (const over of [{ lineage_key: digest(9) }, { criterion_index: 1 }, { head_sha: NEXT }, { pr_url: `${PR}0` }]) {
    const report = fold([...reviewed, answer(5, over), posted(9, NEXT, [true, true])]);
    assert.equal(report.findings[0]!.outcome, "not-re-raised", `another finding's answer: ${JSON.stringify(over)}`);
    assert.equal(report.unmatchedDisputes, 1, "and it is counted, not lost");
  }
});

const PROSE = "the guard on the second line already refuses it";

/** A state directory whose ledger holds the disputed review, every row a real reviewer-unmet round logs, and the next review. */
async function disputedRound(t: TestContext) {
  const repo = gitRepo({ scope: t, branch: "run-W1-T17725-1" });
  const put = (content: string) => { mkdirSync(join(repo.dir, "src/lib"), { recursive: true }); writeFileSync(join(repo.dir, CITED), content); };
  const commit = (subject: string) => { repo.git("add", "-A"); repo.git("commit", "-qm", subject); return repo.git("rev-parse", "HEAD"); };
  writeFileSync(join(repo.dir, ".gitignore"), "state/\n");
  put("export const parse = 1;\n");
  repo.git("update-ref", "refs/remotes/origin/main", commit("test: base"));
  put("export const parse = 2;\n// refuses\n");
  const reviewedHead = commit("feat: parser");
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir);
  const ledgerPath = ledgerLivePath(stateDir);
  const history = [finding(1, reviewedHead), posted(1, reviewedHead, [true, false])];
  const seed = (rows: Raw[]) => appendFileSync(ledgerPath, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  seed(history);

  const criteria = (met: boolean): CriterionVerdict[] => [
    { claim: "an instance that was down closes its page", proof: `grep: parse in ${CITED}`, met: true, reason: "met", proof_exec: "executed_pass" },
    { claim: "a torn row is refused", proof: `grep: refuses in ${CITED}`, met, proof_exec: "executed_pass",
      reason: "reused hosted proof PASS — NOTE: reviewer judged the proof non-responsive (semantic downgrade): still open" }];
  const pushed: string[] = [];
  const verdict = (state: "success" | "failure") => ({ state, criteria: criteria(state === "success"), summary: state, headSha: pushed[0] ?? reviewedHead,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success" as const });
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const result = await runFixRung({
    taskId: "W1-T17725", task: { id: "W1-T17725", title: "fixture", files: [CITED], acceptance: criteria(false) }, runId: "DAEMON-1", prUrl: PR,
    branch: "run-W1-T17725-1", worktreePath: repo.dir, initialSessionId: "s", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 1, initialReview: verdict("failure"),
    reviewBase: { owner: "acme", repo: "core", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async () => {
        writeFileSync(join(repo.dir, "src/lib/other.ts"), "export const other = 1;\n");
        commit("fix(parser): cover the caller");
        return { sessionId: "s", subtype: "success", costUsd: 0, numTurns: 1, blocks: [], stderr: "", isError: false, apiError: false,
          text: `REPORT\nFINDING_DISPOSITION: criterion=2 | DISPUTED | evidence=${CITED}:2 — ${PROSE}\n\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(parser): cover the caller`,
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude" };
      },
      push: (_cwd, _branch, sha) => { pushed.push(sha!); }, waitForCiGreen: async () => "green", runReview: async () => verdict("success"),
      fixProgressJudge: async () => ({ verdict: "continue", reason: "try the review" }), fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => [CITED], readLiveState: async () => ({ ok: true, state: "OPEN" }), readHeadShaForProvenance: () => pushed[0],
      issues: { create: () => "https://github.com/acme/core/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath, ledgerLines: () => history,
      // As the run's own logger does: the production append stamps the row and writes the line.
      log: (step, fields) => appendLedger(ledgerPath, { run_id: "DAEMON-1", task_id: "W1-T17725", step, ...fields } as LedgerLine,
        { clock: fixedClock(Date.parse(at(5))) }),
      say: () => {}, account: (worker) => worker,
    },
  }, fixCommandHost());
  assert.equal(result.outcome, "fixed", result.reason);
  seed([posted(9, pushed[0]!, [true, true])]);
  return { stateDir, ledgerPath, root: repo.dir };
}

/** Every file under `dir`, as one text. */
const filesText = (dir: string): string => readdirSync(dir, { withFileTypes: true }).map((entry) =>
  entry.isDirectory() ? filesText(join(dir, entry.name)) : readFileSync(join(dir, entry.name), "utf8")).join("\n");

test("W1-T17143 criterion 6: the live snapshot counts a disputed finding the next review clears", async (t) => {
  const { stateDir, ledgerPath, root } = await disputedRound(t);
  const raw = readFileSync(ledgerPath, "utf8");
  assert.equal(raw.split("\n").filter((line) => line.includes('"step":"fix.finding_disposition"')).length, 1, "control: the round wrote its answer");
  assert.ok(raw.includes(PROSE) && raw.includes(CITED), "control: the ledger holds the evidence");

  const ledger = await readFieldTrialsLedger(stateDir, Date.parse(at(30)));
  assert.equal(ledger.state, "observed", ledger.reason ?? "");
  const build = (rows: typeof ledger.rows) => buildFieldTrialsFlowSnapshot({ asOf: at(30), sources: [{ label: "core", repo: "acme/core", ledger: { ...ledger, rows } }],
    github: { version: "field-trials-github-v1", repos: { "acme/core": emptyRepoStore() } } });
  const snapshot = build(ledger.rows);
  assert.deepEqual(snapshot.reviewFindingOutcomes.findings.map((item) => item.outcome), ["disputed-cleared"]);
  const cell = snapshot.reviewFindingOutcomes.cells.find((item) => item.model === "claude-sonnet-5-5" && item.category === "wiring")!;
  assert.deepEqual([cell.disputedCleared, cell.disputedUpheld], [1, 0]);
  assert.equal(snapshot.reviewFindingOutcomes.unmatchedDisputes, 0);

  // Admitting the row moves nothing else the snapshot counts.
  const without = build(ledger.rows.filter((row) => row.step !== "fix.finding_disposition"));
  assert.deepEqual(without.reviewFindingOutcomes.findings.map((item) => item.outcome), ["not-re-raised"], "control: the answer made the label");
  assert.deepEqual([snapshot.families, snapshot.links, snapshot.assignmentTelemetry, snapshot.privateKeys],
    [without.families, without.links, without.assignmentTelemetry, without.privateKeys]);

  // The offline pass writes the snapshot and a consented release. Neither they nor its output carries the evidence or its path.
  const outDir = join(root, "state", "out");
  const consent = join(root, "state", "consent.json");
  writeFileSync(consent, JSON.stringify({ version: "field-trials-consent-v1", repos: [{ repo: "acme/core", rights: "aggregate-opt-in", receipt: "fixture" }] }));
  const printed: string[] = [];
  const print = (line: string) => { printed.push(line); };
  assert.equal(await fieldTrialsCommand(["--source", "core=acme/core", "--ledger", `core=${stateDir}`, "--out-dir", outDir, "--consent", consent, "--offline", "--json"],
    buildFieldTrialsFlowSnapshot, { nowIso: at(30), print, printError: print, resolveConfig: () => ({ root }) }), 0, printed.join("\n"));
  assert.equal(readdirSync(join(outDir, "releases")).length, 1, "control: the pass wrote a release");
  const written = filesText(outDir);
  assert.ok(written.includes('"disputed-cleared"'), "control: the pass wrote the label");
  for (const [where, text] of [["snapshot", JSON.stringify(snapshot)], ["written files", written], ["printed output", printed.join("\n")]] as const) {
    for (const secret of [PROSE, CITED, "answerFacts", "evidencePath"]) assert.ok(!text.includes(secret), `${where} must not carry ${secret}`);
  }
});
