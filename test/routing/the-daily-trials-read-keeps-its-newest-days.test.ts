/**
 * W1-T18832 — the daily field-trials read keeps its newest days, and a read that reaches a limit says so.
 *
 * The read remembered every ledger line in one Set. Once core's log passed the Set's limit, the union took each refusal
 * for an unreadable file and skipped the newest ones. A Set that refuses its nth entry stands in for that size here.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { DECISION_ANSWERED_STEP } from "#src/lib/decision-model.js";
import { deriveCrossLabReviewInput, readCrossLabReviewLines } from "#src/lib/field-trials-cross-lab-review.js";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, readFieldTrialsLedger } from "#src/lib/field-trials-flow.js";
import { LEDGER_LINES_FULL_REASON } from "#src/lib/field-trials-field-note.js";
import { readModelTrialRows } from "#src/lib/field-trials-model-trials.js";
import { openLedgerUnion } from "#src/lib/ledger-union.js";
import { MODEL_TRIAL_RESULT_STEP } from "#src/lib/model-trial.js";
import { readReviewTriageLines, REVIEW_TRIAGE_ROLE, reviewTriageScores } from "#src/lib/review-triage.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-08T06:00:00.000Z");
const PROSE = "a long review text ".repeat(50);

/** A Set that refuses the entry after its `limit`th, as V8 does at 16,777,216. */
class SmallSet extends Set<string> {
  constructor(private readonly limit: number) { super(); }
  override add(value: string): this {
    if (!this.has(value) && this.size >= this.limit) throw new RangeError("Set maximum size exceeded");
    return super.add(value);
  }
}

/** One gzip archive per day in `days`; the last day is the live file. */
function ledger(t: TestContext, days: readonly (readonly Row[])[]): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18832-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  days.forEach((rows, index) => {
    const text = rows.map((row) => `${JSON.stringify(row)}\n`).join("");
    if (index === days.length - 1) writeFileSync(join(dir, "ledger.ndjson"), text);
    else writeFileSync(join(dir, `ledger.2026-12-0${index + 1}T23-00-00-000Z.ndjson.gz`), gzipSync(text));
  });
  return dir;
}

const at = (day: number, n: number): string => `2026-12-0${day}T01:00:00.${String(n).padStart(3, "0")}Z`;
const used = (day: number, n: number): Row => ({ ts: at(day, n), step: "review.posted", run_id: `r-${day}`, task_id: "W1-T1", pr_url: "u" });
const unused = (day: number, n: number): Row => ({ ts: at(day, n), step: "heartbeat", n });
const read = (dir: string, limit: number, onAttempt: (attempt: number) => void = () => {}) =>
  readFieldTrialsLedger(dir, NOW, new Set(), () => 0, onAttempt, 1, () => new SmallSet(limit));

test("W1-T18832 criterion 1: lines the read never uses do not count towards its limit so the newest day is kept", async (t) => {
  const busy = (day: number): Row[] => [...Array.from({ length: 40 }, (_, n) => unused(day, n)), used(day, 500)];
  const dir = ledger(t, [busy(1), busy(2), [...busy(3), used(3, 500)]]);
  const result = await read(dir, 3);
  assert.deepEqual([result.state, result.reason, result.unreadSources, result.newestTs, result.rows.length, result.duplicateRows],
    ["observed", null, 0, at(3, 500), 3, 1]);
});

test("W1-T18832 criterion 2: a read that reaches the limit names the limit and calls no file unreadable", async (t) => {
  const dir = ledger(t, [[used(1, 1), used(1, 2)], [used(2, 1)], [used(3, 1)]]);
  const attempts: number[] = [];
  const result = await read(dir, 2, (attempt) => attempts.push(attempt));
  assert.deepEqual([result.state, result.reason, result.unreadSources, result.unreadArchives, result.newestTs, attempts],
    ["observed-partial", LEDGER_LINES_FULL_REASON, 0, undefined, at(1, 2), [1]]);
  // Any other failure of the set is not a limit and is not hidden.
  await assert.rejects(readFieldTrialsLedger(dir, NOW, new Set(), () => 0, () => {}, 1, () => {
    const broken = new Set<string>();
    broken.add = () => { throw new TypeError("broken set"); };
    return broken;
  }), /broken set/);
});

test("W1-T18832 criterion 3: the shared reader passes a full Set or Map on instead of counting the file as unread", async (t) => {
  const dir = ledger(t, [[used(1, 1)], [used(2, 1)]]);
  const drain = async (error: Error): Promise<string[]> => {
    const unread: string[] = [];
    const note = (): void => { unread.push("file"); };
    for await (const row of openLedgerUnion(dir, { onUnreadArchive: note, onUnreadLive: note, onAcceptedRecord: () => { throw error; } })) void row;
    return unread;
  };
  for (const kind of ["Set", "Map"]) await assert.rejects(drain(new RangeError(`${kind} maximum size exceeded`)), /maximum size exceeded/);
  assert.deepEqual(await drain(new RangeError("offset is out of bounds")), ["file", "file"]);
});

test("W1-T18832 criterion 4: the site import starts after the snapshot's rows are let go", async (t) => {
  const root = ledger(t, [[used(1, 1)], [used(2, 1)]]);
  const consent = join(root, "consent.json");
  writeFileSync(consent, JSON.stringify({ version: "field-trials-consent-v1",
    repos: [{ repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-08-27-test" }] }));
  let held: { ledger: { rows: unknown[] } }[] = [];
  let builtFrom = 0;
  const atImport: number[] = [];
  await fieldTrialsCommand(["--source", "core=craigoley/remudero", "--ledger", `core=${root}`, "--out-dir", join(root, "out"), "--consent", consent,
    "--refresh-step", "routing-review=0", "--refresh-step", "case-files=0", "--refresh-script-blob", "a".repeat(40)], (input) => {
    held = input.sources;
    builtFrom = input.sources[0]!.ledger.rows.length;
    return buildFieldTrialsFlowSnapshot(input);
  }, { nowIso: "2026-12-08T06:00:00.000Z", print: () => {}, printError: () => {}, resolveConfig: () => ({ root }),
    fetch: async () => ({ ok: true, items: [] }), refreshIssues: { create: () => { throw new Error("no alert expected"); }, listOpen: () => [] },
    readLedger: (dir) => readFieldTrialsLedger(dir, NOW, new Set()),
    get siteImport() { atImport.push(held[0]!.ledger.rows.length); return undefined; } });
  assert.deepEqual([builtFrom, atImport], [2, [0]]);
});

test("W1-T18832 criterion 5: review rows cut to the fields read give the results whole rows give", async (t) => {
  const review = (n: number): Row[] => {
    const same = { run_id: `review-PR${n}-1`, pr_url: `https://github.com/craigoley/remudero/pull/${n}`, head_sha: String(n).padStart(40, "a"), body: PROSE };
    const ts = `2026-12-05T01:${String(n).padStart(2, "0")}:00.000Z`;
    return [
      { ...same, ts, step: "review.cross_lab_reviewer", author_labs: ["anthropic"], exclude_providers: ["claude"], reason: "prefers a reviewer that is not claude" },
      { ...same, ts, step: "review.posted", state: n % 4 === 0 ? "failure" : "success",
        evaluator_provenance: { provider: "codex", requestedModel: "alias", servedModel: "gpt-6.2-sol", sessionId: `s-${n}`, prompt: PROSE } },
      { ...same, ts, step: "review.reviewer", provider: "codex", session_id: `s-${n}`, total_cost_usd: 0, notional_cost_usd: 0.5 },
      { ...same, ts, step: DECISION_ANSWERED_STEP, role: REVIEW_TRIAGE_ROLE, candidate: "judge", model_surface: "decisions", outcome: "answered",
        answers: [{ name: "needs_human", outcome: "distribution", confidence: null,
          distribution: [{ option: true, probability: 0.1 }, { option: false, probability: 0.9 }] }] },
      ...(n === 3 ? [{ ...same, ts, step: "review.cannot_evaluate_escalated" }] : []),
    ];
  };
  const whole = Array.from({ length: 12 }, (_, index) => review(index + 1)).flat();
  // The archive's last three review rows are replayed in the live file.
  const dir = ledger(t, [whole, whole.slice(-4, -1)]);
  const reviews = await readCrossLabReviewLines(dir);
  const expected = deriveCrossLabReviewInput(whole.filter((row) => row.step !== DECISION_ANSWERED_STEP && row.step !== "review.cannot_evaluate_escalated"));
  assert.equal(expected.state, "derived");
  assert.equal(expected.state === "derived" && expected.input.rows.length, 1);
  assert.deepEqual(deriveCrossLabReviewInput(reviews), expected);
  assert.equal(reviews.length, 36, "a replayed line counts once");
  assert.ok(!JSON.stringify(reviews).includes(PROSE));

  const triage = await readReviewTriageLines(dir);
  const scores = reviewTriageScores(whole);
  assert.deepEqual(scores.groups.map((group) => [group.right, group.wrong]), [[11, 1]]);
  assert.deepEqual(reviewTriageScores(triage), scores);
  assert.ok(triage.filter((row) => row.step === "review.posted").every((row) => Object.keys(row).length === 4));
});

test("W1-T18832 criterion 6: the model trial reader returns every result row whole", async (t) => {
  const result = (day: number): Row => ({ ts: at(day, 1), step: MODEL_TRIAL_RESULT_STEP, run_id: `MODEL-TRIAL-x-${day}`, task_id: "x", status: "running", note: PROSE });
  const dir = ledger(t, [[unused(1, 1), result(1)], [result(2), used(2, 1)], [result(3), result(2)]]);
  assert.deepEqual(await readModelTrialRows(dir), [result(1), result(2), result(3)]);
});

test("W1-T18832 criterion 7: rows that share repeated parts read the same as rows that do not", async (t) => {
  const repaired = { ...used(1, 2), run_id: "r-other", head_sha: "b".repeat(40) };
  const dir = ledger(t, [[used(1, 1), repaired], [used(2, 1)]]);
  const { rows } = await readFieldTrialsLedger(dir, NOW, new Set());
  const alone: unknown[] = [];
  for (const row of [used(1, 1), repaired, used(2, 1)]) alone.push(...(await readFieldTrialsLedger(ledger(t, [[row]]), NOW, new Set())).rows);
  assert.deepEqual(rows, alone);
  assert.equal(rows[0]!.stackRevisions, rows[2]!.stackRevisions, "an empty part is held once");
});
