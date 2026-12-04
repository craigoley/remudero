/**
 * W1-T15908 — the judge family scores the fix-progress, ci-judge and refresh-value judges against what really happened.
 *
 * Agreement with the primary is not correctness. Each live answer of these roles is joined by its decision key to its
 * pull request's settled outcome, and each live cell carries accuracy, a Wilson interval, balanced accuracy, abstentions,
 * dollars per correct answer and the primary's accuracy on the same judgments. A record only: nothing reads it to decide.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { buildFieldTrialsFlowSnapshot, periodOf, projectFlowRow, type FieldTrialsLedgerRead } from "#src/lib/field-trials-flow.js";
import { emptyRepoStore, type GithubPull } from "#src/lib/field-trials-github.js";
import {
  JUDGE_SETTLED_THIN_ANSWERS, judgeSettledFigures, judgeSettlementEvidence, judgeTrialCells, judgeTrialRows, projectJudgeSettlementRow,
  settledClassOf, settledOutcomeOf, wilsonInterval, type JudgeSettlementPull, type JudgeTrialCell, type JudgeTrialRow,
} from "#src/lib/field-trials-judges.js";
import { FIX_PROGRESS_SETTLE_DAYS, SETTLED_OUTCOME_SOURCES } from "#src/lib/judge-replay-settled-corpus.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

const REPO = "craigoley/remudero";
// 2026-10-05 is a Monday: every judgment below falls in its ISO week.
const WEEK = "2026-10-05";
const AT = "2026-10-05T12:00:00.000Z";
const AS_OF = "2026-10-20T06:00:00.000Z";
const MODEL = "decision-candidate";
const PRIMARY = "primary-judge";
const DAY = 86_400_000;
const later = (days: number): string => new Date(Date.parse(AT) + days * DAY).toISOString();
const head = (n: number): string => n.toString(16).padStart(8, "a");
const sha = (n: number): string => `c${n.toString(16).padStart(9, "0")}`;

function pull(number: number, fields: Partial<JudgeSettlementPull>): GithubPull {
  return { nodeId: `PR_${number}`, number, state: "closed", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: null, mergedAt: null, closedAt: null,
    headRef: `run-T-${number}`, headSha: head(number), mergeCommitSha: null, trailerTaskIds: [], revertsPr: null, authorClass: "bot",
    detail: { state: "pending" }, ...fields };
}

/** A decision-model shadow answer of one role, as judge-shadow.ts writes `judge_shadow.compared`. */
function compared(role: string, key: string, answer: string, primary: string, cost = 0.01, ts = AT): Row {
  return { step: "judge_shadow.compared", ts, role, shadow_model: MODEL, model_surface: "decisions", decision_key: key,
    head_sha: key.slice(key.indexOf("@") + 1), distribution: [{ option: "abstain-not-an-option", probability: 0.2 }, { option: answer, probability: 0.8 }],
    primary_answer: primary, latency_ms: 100, shadow_cost_usd: cost, primary_model: PRIMARY, primary_provider: "cash", primary_cost_usd: 0.004 };
}

/** A cash shadow answer, as judge-shadow.ts writes `judge_shadow.compared` on the text surface. */
function cash(role: string, key: string, answer: string, primary: string, cost = 0.002): Row {
  return { step: "judge_shadow.compared", ts: AT, role, shadow_model: "cash-deployment", decision_key: key,
    head_sha: key.slice(key.indexOf("@") + 1), shadow_answer: answer, primary_answer: primary, shadow_cost_usd: cost, primary_model: PRIMARY };
}

function ledger(rows: Row[]): FieldTrialsLedgerRead {
  return { state: "observed", reason: null, forms: { gzip: 0, plain: 0, live: 1 }, malformedRows: 0, duplicateRows: 0, futureRows: 0,
    unreadSources: 0, newestTs: null, rows: rows.map((row, i) => projectFlowRow(row, `fp-${i}`)) };
}

function cellsOf(rows: Row[], pulls: GithubPull[]): JudgeTrialCell[] {
  const snapshot = buildFieldTrialsFlowSnapshot({ asOf: AS_OF, sources: [{ label: "core", repo: REPO, ledger: ledger(rows) }],
    github: { version: "field-trials-github-v1", repos: { [REPO]: { ...emptyRepoStore(), pulls: Object.fromEntries(pulls.map((p) => [p.nodeId, p])) } } } });
  return Object.values(snapshot.families.judges).map((partition) => partition.cells);
}

const cellOf = (cells: JudgeTrialCell[], role: string, model = MODEL): JudgeTrialCell => {
  const found = cells.filter((cell) => cell.role === role && cell.model === model && cell.basis === "live" && (cell.side === "primary") === (model === PRIMARY));
  assert.equal(found.length, 1, `one live ${role} cell for ${model}: ${cells.map((cell) => `${cell.role}/${cell.model}`).join(", ")}`);
  return found[0]!;
};

const evidence = (pulls: JudgeSettlementPull[], rows: Row[] = []) =>
  judgeSettlementEvidence(AS_OF, pulls, rows.map((row) => ({ ts: String(row.ts), settlement: projectJudgeSettlementRow(row) })));
const settlePull = (fields: Partial<JudgeSettlementPull>): JudgeSettlementPull =>
  ({ number: 1, state: "closed", mergedAt: null, closedAt: null, mergeCommitSha: null, ...fields });

test("W1-T15908 criterion 1: fix-progress settles from the pull request's terminal state — merged within 7 days is progress, closed or open past 7 days is stop", () => {
  const key = `PR1@${head(1)}`;
  const settle = (fields: Partial<JudgeSettlementPull>, asOf = AS_OF) =>
    settledOutcomeOf("fix-progress", key, AT, { ...evidence([settlePull(fields)]), asOf, pullsReadAt: asOf });
  assert.equal(FIX_PROGRESS_SETTLE_DAYS, 7);
  assert.equal(settle({ mergedAt: later(2) }), "progress");
  assert.equal(settle({ mergedAt: later(7) }), "progress", "the seventh day is inside the window");
  assert.equal(settle({ mergedAt: later(7.5) }), "stop", "merged after the window is not progress");
  assert.equal(settle({ closedAt: later(1) }), "stop", "closed without merging");
  assert.equal(settle({ state: "open" }, later(8)), "stop", "still open after 7 days");
  assert.equal(settle({ state: "open" }, later(3)), null, "still open inside the window is unsettled");
  // An offline refresh reuses a store GitHub last read on day 1: the pull may have merged on day 4, so open is not stop.
  assert.equal(settledOutcomeOf("fix-progress", key, AT, { ...evidence([settlePull({ state: "open" })]), asOf: later(8), pullsReadAt: later(1) }), null,
    "a pull last read as open before the cutoff is unsettled");
  assert.equal(settledOutcomeOf("fix-progress", key, AT, { ...evidence([settlePull({ state: "open" })]), asOf: later(8), pullsReadAt: null }), null,
    "a store GitHub never read settles no open pull");
  const openPull = { ...pull(6, {}), state: "open" as const, mergedAt: null, closedAt: null };
  const storeRead = (asOf: string | null, state: "complete" | "partial" = "complete", unboundedReadAt: string | null = asOf,
    passState: "complete" | "partial" | "skipped" = "complete") => {
    const cursors = { ...emptyRepoStore().cursors, pulls: { ...emptyRepoStore().cursors.pulls,
      state: asOf === null ? "never-read" as const : state, asOf,
      ...(state === "partial" ? { resumePage: 2, head: { state: "observed" as const, asOf: later(8), reason: null } } : {}) } };
    const snapshot = buildFieldTrialsFlowSnapshot({ asOf: later(8), sources: [{ label: "core", repo: REPO, ledger: ledger([compared("fix-progress", `PR6@${head(6)}`, "continue", "escalate")]) }],
      github: { version: "field-trials-github-v1", repos: { [REPO]: { ...emptyRepoStore(), pulls: { [openPull.nodeId]: openPull }, cursors } } },
      ...(unboundedReadAt === null ? {} : { githubUnbounded: true, githubPass: { state: passState, asOf: unboundedReadAt, pagesRead: 1, repos: {} } }) });
    return Object.values(snapshot.families.judges).flatMap((partition) => partition.cells)
      .find((cell) => cell.role === "fix-progress" && cell.model === MODEL && cell.basis === "live")?.settled?.settled;
  };
  assert.deepEqual([storeRead(later(1)), storeRead(later(7.5)), storeRead(later(8), "partial"), storeRead(null)], [0, 1, 0, 0],
    "through the snapshot, only a completed sweep can settle a cached-open pull; page-one and bounded-read timestamps are not per-pull evidence");
  // A sweep a bounded (`--max-pages`) or offline run left complete is not this run's own unbounded read: unsettled.
  assert.deepEqual([storeRead(later(7.5), "complete", null), storeRead(later(7.5), "complete", later(8))], [0, 0],
    "only a sweep this run's own unbounded pass completed settles a cached-open pull; a bounded or offline run's is W1-T15996's");
  // The pass stays partial when other GitHub work (another pull request's head checks) is still pending, but its own
  // completed pulls sweep read the pull directly: it settles.
  assert.deepEqual([storeRead(later(8), "complete", later(8), "partial"), storeRead(later(8), "complete", later(8), "skipped")], [1, 0],
    "a completed pulls sweep in this run's unbounded pass settles whatever else the pass left pending; an offline pass never does");
  assert.equal(settledOutcomeOf("fix-progress", `PR2@${head(2)}`, AT, evidence([settlePull({ mergedAt: later(1) })])), null, "an unknown pull request");
  assert.equal(settledOutcomeOf("fix-progress", "unknown", AT, evidence([settlePull({ mergedAt: later(1) })])), null, "a key with no pull request");
  assert.equal(settledOutcomeOf("fix-progress", key, null, evidence([settlePull({ mergedAt: later(1) })])), null, "a judgment with no time");
  // The classes: continue and change-approach are progress, escalate and harness are stop.
  assert.deepEqual(["continue", "change-approach", "escalate", "harness", "other"].map((option) => settledClassOf("fix-progress", option)),
    ["progress", "progress", "stop", "stop", null]);

  // Through the snapshot: one merged-in-time, one closed, one merged late, one unknown pull request.
  const rows = [
    compared("fix-progress", `PR1@${head(1)}`, "continue", "escalate"),
    compared("fix-progress", `PR2@${head(2)}`, "continue", "escalate"),
    compared("fix-progress", `PR3@${head(3)}`, "harness", "continue"),
    compared("fix-progress", `PR4@${head(4)}`, "continue", "continue"),
  ];
  const cell = cellOf(cellsOf(rows, [pull(1, { mergedAt: later(2) }), pull(2, { closedAt: later(1) }), pull(3, { mergedAt: later(10) })]), "fix-progress");
  assert.equal(cell.period, WEEK);
  assert.equal(cell.decisions, 4);
  assert.deepEqual([cell.settled?.settled, cell.settled?.correct, cell.settled?.primary.correct], [3, 2, 1]);
});

test("W1-T15908 criterion 2: ci-judge settles from the merged pull request's post-merge CI on main, every arm read on three options", () => {
  const red = { step: "main.health.observed", ts: later(1), branch: "main", sha: sha(10), state: "red", decided_by_sha: sha(10), failing_checks: ["ci"] };
  const green = { step: "main.health.observed", ts: later(1), branch: "main", sha: sha(11), state: "green", decided_by_sha: sha(11) };
  const borrowed = { step: "main.health.observed", ts: later(1), branch: "main", sha: sha(13), state: "red", decided_by_sha: sha(99), failing_checks: ["test-slow"] };
  const legacy = { step: "main.health.observed", ts: later(1), sha: sha(14), state: "green" };
  const pending = { step: "main.health.observed", ts: later(1), sha: sha(15), state: "pending" };
  assert.deepEqual(projectJudgeSettlementRow(red), { kind: "main-ci", sha: sha(10), state: "red" });
  // Main moved on before CI was observed: the row names the newer tip in sha and the merge commit whose run decided it.
  assert.deepEqual(projectJudgeSettlementRow(borrowed), { kind: "main-ci", sha: sha(99), state: "red" }, "a run settles the commit that ran it");
  assert.deepEqual(projectJudgeSettlementRow(legacy), { kind: "main-ci", sha: sha(14), state: "green" }, "a legacy row decided its own sha");
  // A legacy red that only a separate workflow made (a guard workflow, the per-commit tripwire) is not CI's red.
  const legacyGuardRed = { step: "main.health.observed", ts: later(1), sha: sha(48), state: "red", decided_by_sha: sha(48),
    failing_checks: ["main-plan-guard"], reason: "main guard workflow(s) failed on main: main-plan-guard" };
  const legacyTripwireRed = { step: "main.health.observed", ts: later(1), sha: sha(49), state: "red", decided_by_sha: sha(49), failing_checks: ["main-tripwire"] };
  const legacyGuardAndCi = { ...legacyGuardRed, sha: sha(50), decided_by_sha: sha(50), failing_checks: ["ci", "main-plan-guard"],
    reason: "main guard workflow(s) failed on main: main-plan-guard; ci failed" };
  assert.deepEqual([legacyGuardRed, legacyTripwireRed, { ...legacyTripwireRed, failing_checks: undefined }].map(projectJudgeSettlementRow),
    [undefined, undefined, undefined], "a legacy red names no failing CI check: it settles nothing");
  assert.deepEqual(projectJudgeSettlementRow(legacyGuardAndCi), { kind: "main-ci", sha: sha(50), state: "red" }, "a legacy red that names CI is CI's");
  const guardBeside = evidence([], [{ step: "main.health.observed", ts: later(1), sha: sha(48), state: "green", decided_by_sha: sha(48) }, legacyGuardRed]);
  assert.equal(guardBeside.mainCi.get(sha(48)), "green", "a guard-only legacy red never overrides green CI on the same commit");
  assert.equal(projectJudgeSettlementRow(pending), undefined);
  // The deciding commit's own CI is ci_sha and ci_state: main reads undetermined while a newer commit still runs, or
  // stale, or red for a failed guard workflow, or a red cleared at the head, yet the merge commit's CI concluded.
  const behindPending = { step: "main.health.observed", ts: later(1), sha: sha(40), state: "undetermined", decided_by_sha: sha(41), ci_sha: sha(41), ci_state: "green" };
  const staleGreen = { step: "main.health.observed", ts: later(1), sha: sha(42), state: "stale", decided_by_sha: sha(43), ci_sha: sha(43), ci_state: "green" };
  const guardRed = { step: "main.health.observed", ts: later(1), sha: sha(45), state: "red", decided_by_sha: sha(47), ci_sha: sha(45), ci_state: "green" };
  const undecided = { step: "main.health.observed", ts: later(1), sha: sha(46), state: "red", decided_by_sha: sha(46), ci_sha: null, ci_state: null };
  assert.deepEqual([behindPending, staleGreen, guardRed, undecided].map(projectJudgeSettlementRow), [
    { kind: "main-ci", sha: sha(41), state: "green" }, { kind: "main-ci", sha: sha(43), state: "green" },
    { kind: "main-ci", sha: sha(45), state: "green" }, undefined], "a guard's red is not the CI result; no concluded CI is no settlement");
  const deciding = evidence([41, 43, 45, 46, 47].map((n) => settlePull({ number: n, mergedAt: later(0.5), mergeCommitSha: sha(n) })),
    [behindPending, staleGreen, guardRed, undecided]);
  assert.deepEqual([41, 43, 45, 46, 47].map((n) => settledOutcomeOf("ci-judge", `PR${n}@${head(n)}`, AT, deciding)),
    ["no_change", "no_change", "no_change", null, null]);
  const pulls = [10, 11, 12, 13, 14, 99].map((n) => settlePull({ number: n, mergedAt: later(0.5), mergeCommitSha: sha(n) }));
  const ev = evidence([...pulls, settlePull({ number: 16, closedAt: later(1) })], [red, green, borrowed, legacy, pending,
    { ...green, sha: sha(10), decided_by_sha: sha(10), ts: later(2) }]);
  const settle = (n: number) => settledOutcomeOf("ci-judge", `PR${n}@${head(n)}`, AT, ev);
  assert.deepEqual([10, 11, 12, 13, 14, 99, 16].map(settle), ["widen", "no_change", null, null, "no_change", "widen", null],
    "red on the merge commit is widen even after a green rerun, and when a later tip's row carries it; a tip whose own run "
    + "never concluded, no CI, or an unmerged pull request is unsettled");
  // Three options whatever arm answered: an option name, a compared key, or a primary's verdict.
  const key = (add: string[], escalateFull: boolean) => JSON.stringify({ add, escalateFull });
  assert.deepEqual([settledClassOf("ci-judge", "escalate_full"), settledClassOf("ci-judge", "string:add_suites"), settledClassOf("ci-judge", "no_change"),
    settledClassOf("ci-judge", key(["a"], false)), settledClassOf("ci-judge", key([], true)), settledClassOf("ci-judge", key([], false)),
    settledClassOf("ci-judge", "{not json"), settledClassOf("ci-judge", JSON.stringify({ add: "a" })), settledClassOf("ci-judge", null)],
  ["widen", "widen", "no_change", "widen", "widen", "no_change", null, null, null]);

  // Through the snapshot: a decision model and a cash shadow, two judge invocations each, on the same two judgments.
  const rows = [red, green,
    compared("ci-judge", `PR10@${head(10)}`, "add_suites", key([], false)),
    compared("ci-judge", `PR11@${head(11)}`, "escalate_full", key([], false)),
    cash("ci-judge", `PR10@${head(10)}`, key(["a"], false), key([], false)),
    cash("ci-judge", `PR11@${head(11)}`, key([], false), key([], false))];
  const cells = cellsOf(rows, [10, 11].map((n) => pull(n, { mergedAt: later(0.5), mergeCommitSha: sha(n) })));
  const decision = cellOf(cells, "ci-judge").settled!;
  const cashed = cellOf(cells, "ci-judge", "cash-deployment").settled!;
  assert.deepEqual([decision.settled, decision.correct, decision.primary.settled, decision.primary.correct], [2, 1, 2, 1]);
  assert.deepEqual([cashed.settled, cashed.correct, cashed.primary.correct], [2, 2, 1]);
  assert.equal(decision.outcomeSource, "post-merge-main-ci");
  // The primary judge has a cell of its own: one answer per invocation (each wrote one shadow row).
  const primary = cellOf(cells, "ci-judge", PRIMARY);
  assert.deepEqual([primary.decisions, primary.side, primary.modelSurface, primary.settled?.settled, primary.settled?.correct], [4, "primary", "text", 4, 2]);
});

test("W1-T15908 criterion 3: refresh-value settles from the next review at a new head — a changed verdict is overlap, the same verdict is independent", () => {
  const review = (n: number, hours: number, reviewedHead: string, state: string): Row => ({ step: "review.posted", ts: later(hours / 24),
    pr_url: `https://github.com/${REPO}/pull/${n}`, head_sha: reviewedHead, state, decision_verdict: { state, criteria: [] } });
  // A verdict an operator's review outside the daemon posted, recovered from its GitHub comment: a top-level state only.
  const recovered = (n: number, hours: number, reviewedHead: string, state: string): Row => ({ step: "review.posted", ts: later(hours / 24),
    pr_url: `https://github.com/${REPO}/pull/${n}`, head_sha: reviewedHead, state, review_source: "github-comment" });
  const rows = [
    review(20, -1, head(20), "failure"), review(20, 1, head(20), "success"), review(20, 2, head(200), "success"),
    review(21, -1, head(21), "success"), review(21, 3, head(210), "success"),
    review(22, -1, head(22), "success"),
    review(23, 2, head(230), "success"),
    review(25, -1, head(25), "failure"), recovered(25, 2, head(250), "success"),
  ];
  const ev = evidence([], rows);
  const settle = (n: number) => settledOutcomeOf("refresh-value", `${n}@${head(n)}`, AT, ev);
  assert.deepEqual([20, 21, 22, 23, 25].map(settle), ["overlap", "independent", null, null, "overlap"],
    "a review at the judged head is not the next review; no later review, or none before, is unsettled; a recovered verdict counts");
  assert.deepEqual(projectJudgeSettlementRow({ step: "review.posted", ts: AT, pr_number: 24, head_sha: null, decision_verdict: { state: "failure" } }),
    { kind: "review", repo: null, prNumber: 24, head: null, state: "failure" }, "a row with its verdict's state alone");
  // `rmd review --repo` writes another repository's reviews to the same ledger: the same number there is another pull
  // request, so its review never settles this source's judgment.
  const elsewhere: Row = { ...review(21, 2, head(211), "failure"), pr_url: "https://github.com/someone/else/pull/21" };
  assert.deepEqual(projectJudgeSettlementRow(elsewhere), { kind: "review", repo: "someone/else", prNumber: 21, head: head(211), state: "failure" });
  const mixed = judgeSettlementEvidence(AS_OF, [], [...rows, elsewhere].map((row) => ({ ts: String(row.ts), settlement: projectJudgeSettlementRow(row) })), REPO);
  assert.equal(settledOutcomeOf("refresh-value", `21@${head(21)}`, AT, mixed), "independent", "another repository's review is not the next review");
  const cellRows = [...rows, elsewhere, compared("refresh-value", `21@${head(21)}`, "overlap", "independent")];
  assert.deepEqual(cellOf(cellsOf(cellRows, []), "refresh-value").settled?.correct, 0, "the snapshot reads its source's repository's reviews");
  assert.equal(projectJudgeSettlementRow({ step: "review.posted", ts: AT, pr_number: 24, state: "pending", decision_verdict: {} }), undefined,
    "a held review is no verdict");
  assert.equal(projectJudgeSettlementRow({ step: "review.posted", ts: AT, state: "success" }), undefined);
  assert.equal(projectJudgeSettlementRow({ step: "verdict", ts: AT }), undefined);

  const cell = cellOf(cellsOf([...rows,
    compared("refresh-value", `20@${head(20)}`, "overlap", "independent"),
    compared("refresh-value", `21@${head(21)}`, "overlap", "independent")], []), "refresh-value");
  assert.deepEqual([cell.settled?.settled, cell.settled?.correct, cell.settled?.primary.correct], [2, 1, 1]);

  // A decision model answering as the refresh judge's primary writes decision.answered with the pull request and head
  // and no decision key: its answer settles the same way.
  const primaryAnswer = (n: number, option: string): Row => ({ step: "decision.answered", ts: AT, run_id: `decision-${n}`, role: "refresh-value",
    input_digest: `d${n}`, candidate: "refresh-primary", deployment: "refresh-primary-deployment", shape: "openai-decisions", model_surface: "decisions",
    outcome: "answered", served_model: "refresh-primary", latency_ms: 40, reserved_usd: 0.002, settled_usd: 0.002, held_usd: 0, usage: null,
    question_count: 1, head_sha: head(n), pr_url: `https://github.com/${REPO}/pull/${n}`,
    answers: [{ name: "refresh-value", outcome: "distribution", confidence: null,
      distribution: [{ option: option, probability: 0.9 }, { option: option === "overlap" ? "independent" : "overlap", probability: 0.1 }] }] });
  const direct = cellOf(cellsOf([...rows, primaryAnswer(20, "overlap"), primaryAnswer(21, "overlap"), primaryAnswer(22, "overlap")], []),
    "refresh-value", "refresh-primary");
  assert.deepEqual([direct.decisions, direct.settled?.settled, direct.settled?.correct], [3, 2, 1]);
});

test("W1-T15908 criterion 4: each live cell carries settled and correct answers, accuracy with a 95% Wilson interval, balanced accuracy, abstentions, dollars per correct and the primary's accuracy", () => {
  const abstained: Row = { step: "judge_shadow.skipped", ts: AT, role: "fix-progress", shadow_model: MODEL, model_surface: "decisions",
    decision_key: `PR5@${head(5)}`, head_sha: head(5), reason: "abstained", abstained: "cannot-tell", primary_answer: "continue", shadow_cost_usd: 0.01, latency_ms: 7,
    primary_model: PRIMARY, primary_provider: "cash", primary_cost_usd: 0.004 };
  const rows = [
    compared("fix-progress", `PR1@${head(1)}`, "continue", "escalate", 0.01),
    compared("fix-progress", `PR2@${head(2)}`, "continue", "escalate", 0.01),
    compared("fix-progress", `PR3@${head(3)}`, "harness", "continue", 0.01),
    compared("fix-progress", `PR4@${head(4)}`, "continue", "continue", 0.5),
    abstained,
  ];
  const pulls = [pull(1, { mergedAt: later(2) }), pull(2, { closedAt: later(1) }), pull(3, { mergedAt: later(10) }), pull(5, { mergedAt: later(1) })];
  const cell = cellOf(cellsOf(rows, pulls), "fix-progress");
  const figures = cell.settled!;
  assert.equal(figures.settled, 3);
  assert.equal(figures.correct, 2);
  assert.equal(figures.accuracy, 2 / 3);
  assert.deepEqual([figures.wilson95!.low.toFixed(3), figures.wilson95!.high.toFixed(3)], ["0.208", "0.939"]);
  // progress: 1 of 1 right; stop: 1 of 2 right.
  assert.equal(figures.balancedAccuracy, 0.75);
  assert.deepEqual(figures.byClass, { progress: { settled: 1, correct: 1 }, stop: { settled: 2, correct: 1 } });
  assert.equal(figures.abstained, 1);
  // The unsettled judgment's $0.50 and the abstention's dollars stay out: $0.03 over 2 correct answers.
  assert.ok(Math.abs(figures.settledUsdPerCorrect! - 0.015) < 1e-12, String(figures.settledUsdPerCorrect));
  // The primary answered the abstained judgment too (continue, and PR5 merged: right): an abstention beside it leaves
  // the primary's comparison standing, so its accuracy here matches its own cell's.
  assert.deepEqual(figures.primary, { settled: 4, correct: 2, accuracy: 0.5 });
  // PR1: only the model right; PR2: only the primary right; PR3: only the model right.
  assert.deepEqual(figures.paired, { answers: 3, onlyModelRight: 2, onlyPrimaryRight: 1 });
  assert.ok(Math.abs(figures.settledUsd! - 0.03) < 1e-12);
  // The primary's own cell: one answer per judgment (the abstention's judgment too), its own dollars, never the shadow's.
  const primaryCell = cellOf(cellsOf(rows, pulls), "fix-progress", PRIMARY);
  assert.equal(primaryCell.decisions, 5);
  assert.deepEqual([primaryCell.settled!.settled, primaryCell.settled!.correct, primaryCell.settled!.paired.onlyModelRight], [4, 2, 0]);
  assert.ok(Math.abs(primaryCell.settled!.settledUsd! - 0.016) < 1e-12, String(primaryCell.settled!.settledUsd));
  assert.equal(figures.thin, true);
  assert.equal(figures.outcomeSource, "pull-request-terminal");
  // A body edit or changed CI evidence judges PR1 again at the same head: a second invocation, its own answer and dollars.
  const again = cellOf(cellsOf([compared("fix-progress", `PR1@${head(1)}`, "continue", "continue", 0.01),
    compared("fix-progress", `PR1@${head(1)}`, "continue", "escalate", 0.01, later(0.1))], [pull(1, { mergedAt: later(2) })]), "fix-progress", PRIMARY).settled!;
  assert.deepEqual([again.settled, again.correct, again.settledUsd, again.settledUsdPerCorrect], [2, 1, 0.008, 0.008]);

  // Thin until JUDGE_SETTLED_THIN_ANSWERS settled answers; no answers reads null, never zero accuracy.
  assert.equal(JUDGE_SETTLED_THIN_ANSWERS, 30);
  const member = (outcome: string | null, option: string, settledUsd: number | null = null): JudgeTrialRow => ({ source: "core", ts: AT, fingerprint: "f",
    basis: "live", corpusDigest: null, role: "fix-progress", model: MODEL, modelSurface: "decisions", latencyMs: null, settledUsd, refused: false,
    settledOutcome: outcome, answers: [{ role: "fix-progress", question: null, model: MODEL, source: "decisions", modelSurface: "decisions", questionType: null,
      options: null, inputDigest: null, answer: { kind: "single", option }, incumbent: null, outcome: null }] });
  const many = judgeSettledFigures("fix-progress", Array.from({ length: JUDGE_SETTLED_THIN_ANSWERS }, () => member("progress", "continue")));
  assert.deepEqual([many.settled, many.thin, many.accuracy, many.primary.accuracy, many.settledUsdPerCorrect], [30, false, 1, null, null]);
  const none = judgeSettledFigures("fix-progress", [member(null, "continue", 1), member("stop", "unknown-option", 1)]);
  assert.deepEqual([none.settled, none.accuracy, none.wilson95, none.balancedAccuracy, none.settledUsdPerCorrect, none.thin], [0, null, null, null, null, true]);
  const wrong = judgeSettledFigures("fix-progress", [member("stop", "continue", 2)]);
  assert.deepEqual([wrong.correct, wrong.settledUsdPerCorrect], [0, null]);
  assert.deepEqual(wilsonInterval(0, 0), null);
  assert.deepEqual(wilsonInterval(5, 5)!.high, 1);

  // A replay cell, a role with no live source, and rows judged with no evidence: no settled figures, or none settled.
  const replay = judgeTrialCells([{ ...member("progress", "continue"), basis: "replay", corpusDigest: "d" }], periodOf);
  assert.equal(replay[0]!.settled, undefined);
  const otherRole = judgeTrialCells([{ ...member(null, "low"), role: "risk-judge", settledOutcome: undefined }], periodOf);
  assert.equal(otherRole[0]!.settled, undefined);
  const noEvidence = judgeTrialRows("core", ledger([compared("fix-progress", `PR1@${head(1)}`, "continue", "escalate")]).rows).rows;
  assert.deepEqual(noEvidence.map((row) => [row.side ?? "shadow", row.settledOutcome]), [["shadow", null], ["primary", null]]);
  // Private by construction: no pull request number, head or sha enters a cell, and the snapshot names them as private keys.
  const snapshot = buildFieldTrialsFlowSnapshot({ asOf: AS_OF, sources: [{ label: "core", repo: REPO, ledger: ledger([...rows,
    { step: "main.health.observed", ts: later(1), sha: sha(10), state: "red", decided_by_sha: sha(10), failing_checks: ["ci"] },
    { step: "review.posted", ts: later(1), pr_number: 20, head_sha: head(200), state: "success" }]) }],
  github: { version: "field-trials-github-v1", repos: { [REPO]: { ...emptyRepoStore(), pulls: Object.fromEntries(pulls.map((p) => [p.nodeId, p])) } } } });
  const text = JSON.stringify(snapshot.families.judges);
  for (const secret of [head(1), head(5), sha(10), head(200), "PR1@"]) assert.ok(!text.includes(secret), secret);
  // The release refuses itself when a private key appears in its text, so the settlement keys are named private.
  for (const secret of [sha(10), head(200)]) assert.ok(snapshot.privateKeys.includes(secret), secret);
});

test("W1-T15908 criterion 5: invariant:record-not-input — no gate, route, pool bar or gardener reads a settled score", () => {
  // The settled figures, the live outcome table and the settlement reader are read only by the judge family, the snapshot
  // that builds it and the table's own module. A gate, router, pool bar or gardener that read one would appear here.
  const symbols = /\b(?:LIVE_SETTLED_OUTCOME_SOURCES|isLiveSettledRole|settledOutcomeOf|settledClassOf|judgeSettledFigures|JudgeSettledFigures|judgeSettlementEvidence|JudgeSettlementEvidence|projectJudgeSettlementRow|settledOutcome|settledUsdPerCorrect|JUDGE_SETTLED_THIN_ANSWERS|FIX_PROGRESS_SETTLE_DAYS)\b/;
  const allowed = new Set(["src/lib/field-trials-judges.ts", "src/lib/field-trials-flow.ts", "src/lib/judge-replay-settled-corpus.ts"]);
  const readers: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.(?:[cm]?ts|[cm]?js|tsx)$/.test(entry.name) && symbols.test(readFileSync(path, "utf8"))) readers.push(relative(REPO_ROOT, path));
    }
  };
  for (const root of ["src", "scripts"]) walk(join(REPO_ROOT, root));
  assert.ok(readers.length >= 3, `positive control: the three owning modules are found (${readers.join(", ")})`);
  assert.deepEqual(readers.filter((path) => !allowed.has(path)).sort(), []);
  // The replay corpus's own table is unchanged: risk only, so replay sampling and parsing do not move.
  assert.deepEqual(Object.keys(SETTLED_OUTCOME_SOURCES), ["risk"]);
});
