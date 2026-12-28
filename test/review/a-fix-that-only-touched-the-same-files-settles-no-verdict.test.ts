/**
 * A later fix that changed one of a merge's files was read as proof that the merge was faulty, so its reviewer should have failed it.
 * Most merges have such a fix within the window, so a reviewer that fails more was scored as better whatever it read. Only a revert,
 * or a fix that names the task, now settles a head as faulty, and only a clean merge settles it as sound.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import { reviewerScoresByRisk } from "#src/lib/reviewer-accuracy-preference.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import * as pairs from "#src/lib/review-shadow-pairs.js";
import * as outcomes from "#src/lib/verdict-calibration.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
type Kind = outcomes.VerdictOutcomeKind;
const T0 = Date.parse("2026-11-22T00:00:00.000Z");
const AT = "2026-12-01T08:00:00.000Z";
const sha = (label: string): string => createHash("sha1").update(label).digest("hex");
const HEAD = sha("head");
const PR_URL = "https://github.com/acme/remudero/pull/7";
const SONNET: cal.CalibrationModel = { provider: "claude", model: "claude-sonnet-5-5" };
const SOL: cal.CalibrationModel = { provider: "codex", model: "gpt-6.2-sol" };

/** One outcome row. `named` is absent on a row written before rows said whether the fix names the task. */
const outcome = (kind: Kind, named?: boolean, head = HEAD): Row => ({
  step: outcomes.VERDICT_OUTCOME_STEP, task_id: "W1-T9001", head_sha: head, merge_sha: sha("merge"), outcome: kind,
  ...(named === undefined ? {} : { fix_cites_task: named }),
});
const side = (m: cal.CalibrationModel, verdict: "PASS" | "FAIL"): Row => ({ ...m, verdict, criteria: [{ claim: "c1", met: verdict === "PASS" }] });
const PAIR: Row = {
  step: pairs.REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T07:00:00.000Z", started_at: "2026-12-01T06:00:00.000Z",
  pr_url: PR_URL, head_sha: HEAD, live: side(SOL, "FAIL"), shadow: side(SONNET, "PASS"),
};
const scoredWith = (...history: Row[]): Row | undefined => pairs.newlyScoredPairRows([PAIR, ...history], AT)[0];

/** A git history in the shape the calibration's one read gives: a merge of the task, then the later commits. */
function dump(...later: Array<{ day: number; subject: string; files: string[] }>): string {
  const commit = (id: string, day: number, subject: string, files: string[]) =>
    `\x02${sha(id)}\x00${new Date(Date.UTC(2026, 9, day)).toISOString()}\x00${subject}\x00\x01\n${files.join("\n")}\n`;
  return commit("merge", 1, "feat: one (W1-T9001)", ["src/one.ts"]) + later.map((c, i) => commit(`later-${i}`, c.day, c.subject, c.files)).join("");
}
const SAME_FILES = { day: 5, subject: "fix: something else", files: ["src/one.ts"] };
const NAMES_TASK = { day: 6, subject: "fix: repair (W1-T9001)", files: ["src/two.ts"] };
const VERDICTS: outcomes.VerdictRow[] = [{ taskId: "W1-T9001", headSha: HEAD, armedTs: "2026-09-30T00:00:00Z", verdictClass: "full-pass" }];
/** The rows the cadence would add to a ledger that already holds `ledger`. */
const written = (gitDump: string, ledger: Row[] = []): Array<[string, boolean | undefined]> =>
  outcomes.verdictOutcomeRows(VERDICTS, gitDump, { now: new Date("2026-11-16T00:00:00Z"), recorded: outcomes.recordedVerdictOutcomes(ledger.map((r) => JSON.stringify(r))) })
    .map((r) => [r.outcome, r.fix_cites_task]);

test("settled verdict criterion 1: only a revert or a fix that names the task decides a pair FAIL", () => {
  assert.equal(scoredWith(outcome("followup_fixed", false)), undefined);
  assert.equal(scoredWith(outcome("followup_fixed")), undefined, "a row that does not say so is not read as naming it");
  assert.deepEqual([scoredWith(outcome("followup_fixed", true))].map((r) => [r?.right, r?.basis]), [["FAIL", "followup_fixed"]]);
  assert.deepEqual([scoredWith(outcome("reverted"), outcome("followup_fixed", false))].map((r) => [r?.right, r?.basis]), [["FAIL", "reverted"]]);
  assert.deepEqual([scoredWith(outcome("clean"))].map((r) => [r?.right, r?.basis]), [["PASS", "merged-clean"]]);
  assert.equal(scoredWith(outcome("clean"), outcome("followup_fixed", false)), undefined, "an unsettled head is not sound either");
  assert.equal(outcomes.settledVerdict([]), "unsettled");
});

test("settled verdict criterion 2: a followup_fixed row says whether the fix names the task", () => {
  assert.deepEqual(written(dump(SAME_FILES)), [["followup_fixed", false]]);
  assert.deepEqual(written(dump(NAMES_TASK)), [["followup_fixed", true]]);
  assert.deepEqual(written(dump(SAME_FILES, NAMES_TASK)), [["followup_fixed", true]]);
  // A row from before rows said so is written once more, with the answer.
  assert.deepEqual(written(dump(SAME_FILES), [outcome("followup_fixed")]), [["followup_fixed", false]]);
  assert.deepEqual(written(dump(SAME_FILES), [outcome("followup_fixed"), outcome("followup_fixed", false)]), []);
  // A naming fix that lands later adds one row, and then none.
  assert.deepEqual(written(dump(SAME_FILES, NAMES_TASK), [outcome("followup_fixed", false)]), [["followup_fixed", true]]);
  assert.deepEqual(written(dump(SAME_FILES, NAMES_TASK), [outcome("followup_fixed", false), outcome("followup_fixed", true)]), []);
  assert.deepEqual(written(dump()), [["clean", undefined]]);
});

test("settled verdict criterion 3: an old score on shared files counts for neither model", () => {
  const old: Row = { step: pairs.REVIEW_SHADOW_PAIR_SCORED_STEP, at: AT, pr_url: PR_URL, head_sha: HEAD, right: "FAIL", basis: "followup_fixed", live: side(SOL, "FAIL"), shadow: side(SONNET, "PASS") };
  assert.deepEqual(pairs.pairScores([PAIR, old]), []);
  assert.equal(scoredWith(old, outcome("followup_fixed", false)), undefined);
  const again = scoredWith(old, outcome("followup_fixed", true));
  assert.deepEqual([again?.right, again?.fix_cites_task], ["FAIL", true], "the pair is scored again once a fix names the task");
  assert.equal(pairs.pairScores([PAIR, old, again!]).length, 2);
  assert.equal(scoredWith(old, again!, outcome("followup_fixed", true)), undefined, "and only once");
  assert.equal(pairs.pairScores([PAIR, { ...old, basis: "reverted" }]).length, 2, "control: a revert's score stands");
});

/** `n` faulty heads and as many clean ones, each with a reviewed pull request. */
function history(n: number) {
  const rows: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  for (let k = 0; k < 2 * n; k++) {
    const kind: Kind = k < n ? "followup_fixed" : "clean";
    rows.push({ task_id: `W1-T${9100 + k}`, head_sha: sha(`h${k}`), merge_sha: sha(`m${k}`), outcome: kind, ...(k < n ? { fix_cites_task: true } : {}) });
    reviewed.set(sha(`h${k}`), { prUrl: `https://github.com/acme/remudero/pull/${100 + k}`, risk: "high", incumbent: SONNET });
  }
  return { rows, reviewed };
}

test("settled verdict criterion 4: a shared-files head is no known-answer case", async (t: TestContext) => {
  const h = history(3);
  const shared = h.rows[0]!.head_sha;
  h.rows[0]!.fix_cites_task = false;
  const built = cal.buildCalibrationCases(h.rows, h.reviewed, "seed");
  assert.ok(!built.cases.some((c) => c.headSha === shared), "neither a defect nor a control");
  assert.deepEqual(built.cases.map((c) => c.kind).sort(), ["control", "control", "escaped-defect", "escaped-defect"]);
  assert.deepEqual(built.dropped.map((d) => d.headSha), [shared]);

  await t.test("a frozen case that is now unsettled is not run", async (t) => {
    const frozen = history(cal.NEW_EPOCH_ESCAPED_DEFECTS);
    const log: Row[] = [];
    const ran: string[] = [];
    let now = T0;
    const clock = clockFromMillisFn(() => now);
    const ports: cal.ReviewerCalibrationPorts = {
      stateDir: ownedFixtureDir(t, "settled-verdict").dir, clock,
      readOutcomes: async () => frozen.rows, readReviewedHeads: async () => frozen.reviewed,
      readPriorRows: async () => ({ cases: log.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP), results: log.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP) }),
      models: async () => [{ provider: "openweight", model: "a" }, { provider: "openweight", model: "b" }],
      idleSignal: async () => { throw new Error("no subscription model is under test"); },
      runCase: async (c) => { ran.push(c.headSha); return { verdict: c.expected, costUsd: 0 }; },
      log: (row) => { log.push({ ts: clock.iso(), ...row }); }, cashCaseReserveUsd: 0, casesPerPass: Number.POSITIVE_INFINITY,
    };
    assert.equal((await cal.scoreReviewersAgainstKnownAnswers(ports)).epoch, 1);
    now += 3_600_000;
    const unsettled = frozen.rows[0]!.head_sha;
    frozen.rows[0]!.fix_cites_task = false;
    const pass = await cal.scoreReviewersAgainstKnownAnswers(ports);
    assert.equal(pass.epoch, 1, "the frozen epoch is kept");
    assert.ok(!ran.includes(unsettled));
    assert.ok(ran.includes(frozen.rows[1]!.head_sha), "control: a case with a known answer runs");
  });

  await t.test("its earlier runs count for neither provider", () => {
    const run = (m: cal.CalibrationModel, kind: cal.CalibrationCaseKind): Row => cal.calibrationCaseRow({
      epoch: 1, caseId: HEAD, kind, ...m, verdict: "FAIL", costUsd: null, durationMs: 1, at: AT, incumbent: false,
    });
    const reviewed: Row[] = [{ step: "review.semantic_mode", run_id: "r1", task_risk: "high" }, { step: "review.posted", run_id: "r1", head_sha: HEAD, pr_url: PR_URL }];
    const counted = (kind: cal.CalibrationCaseKind, ...rows: Row[]): number =>
      reviewerScoresByRisk([...reviewed, run(SONNET, kind), run(SOL, kind), ...rows]).high.length;
    assert.equal(counted("escaped-defect", outcome("followup_fixed", false)), 0);
    assert.equal(counted("escaped-defect", outcome("followup_fixed", true)), 1);
    assert.equal(counted("control", outcome("clean")), 1);
  });
});

test("settled verdict criterion 5: the report's rates and the clean rule are unchanged", () => {
  const rates = (gitDump: string) => outcomes.verdictCalibrationReport(VERDICTS, gitDump).classes
    .filter((c) => c.total > 0).map((c) => [c.followupFixedCount, c.revertedCount]);
  assert.deepEqual(rates(dump(SAME_FILES)), [[1, 0]], "a fix in the same files still counts in the drift report");
  assert.deepEqual(rates(dump(NAMES_TASK)), [[1, 0]]);
  assert.deepEqual(rates(dump({ ...SAME_FILES, day: 30 })), [[0, 0]], "a fix after the window counts nowhere");
  assert.deepEqual(rates(dump()), [[0, 0]]);
  // A head with any recorded followup_fixed row never reads clean, whatever that row says about the fix.
  for (const named of [undefined, false, true]) assert.deepEqual(written(dump(), [outcome("followup_fixed", named)]), []);
  assert.equal(written(dump())[0]![0], "clean", "control: with no such row the head is clean");
});
