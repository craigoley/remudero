/**
 * lib/field-trials-judges.ts — W1-T12423: the judge family of the field-trials snapshot.
 *
 * The snapshot (lib/field-trials-flow.ts) keeps rmd's private model evidence. This module adds the
 * judge figures beside the worker figures and apart from them. It reads these ledger steps:
 * `decision.answered` (a decision model's answer), `shadow_judge.paired` (a shadow judge's answer
 * beside the current judge's), `judge_replay.answered` (one corpus case of a replay) and
 * `judge_replay.finished` (a direct replay's closing row, which names the corpus digest). W1-T13365
 * adds the three `judge_shadow` steps of the ci judge and the fix-progress judge: a paired row is one
 * answer, an unavailable row is one rejected answer, and a refused row is no answer and is counted
 * in the cell's `refused`.
 *
 * ONE READER, ONE SCORER. A row becomes recorded typed answers through `judgeCalibrationRow`
 * (lib/judge-calibration.ts), the reader the judge calibration body uses. Agreement, Brier,
 * log-loss and the abstention and rejection shares come from `scoreTypedAnswers`
 * (lib/typed-answer-scores.ts, W1-T12414). Nothing here computes them again.
 *
 * THE CELL KEY is source, ISO week, basis, role, model id, model surface and corpus digest. Two
 * models, or one model on two surfaces (W1-T12420), never share a cell. A live answer and a replay
 * answer never share a cell. A replay cell names the corpus digest its replay sent.
 *
 * W1-T15908: SETTLED OUTCOMES. A live answer of a role in LIVE_SETTLED_OUTCOME_SOURCES
 * (lib/judge-replay-settled-corpus.ts) is joined by its decision key (`PR<n>@<head>` or `<n>@<head>`) to what really
 * happened to that pull request, and each live cell of such a role carries the settled figures beside agreement.
 *
 * PRIVATE. No input digest, decision key, head or run id enters a cell. The snapshot adds them to
 * its private keys, and no release or field note reads this family.
 * A RECORD, NEVER A DECISION INPUT: no gate, route or gardener reads these cells.
 */
import { DECISION_ANSWERED_STEP } from "./decision-model.js";
import { decisionRequestOf, isJudgeShadowArmRefusal, JUDGE_PRIMARY_ANSWERED_STEP, JUDGE_SHADOW_ARM_STEPS, JUDGE_SHADOW_REFUSED_STEP, JUDGE_SHADOW_ROW_STEPS,
  judgeCalibrationRow, judgePrimaryAnswerOf, judgeShadowArmIdentity, judgeShadowRowIdentity } from "./judge-calibration.js";
import { JUDGE_REPLAY_ANSWERED_STEP, JUDGE_REPLAY_FINISHED_STEP } from "./judge-replay-batch.js";
import { FIX_PROGRESS_SETTLE_DAYS, isLiveSettledRole, LIVE_SETTLED_OUTCOME_SOURCES, type LiveSettledRole } from "./judge-replay-settled-corpus.js";
import { scoreTypedAnswers, type TypedAnswerRow, type TypedAnswerScoreGroup } from "./typed-answer-scores.js";
import { MODEL_SURFACES, type ModelSurface } from "./worker-provider.js";

export const SHADOW_JUDGE_PAIRED_STEP = "shadow_judge.paired";
/** The ledger steps only the judge family reads. */
export const JUDGE_TRIAL_STEPS = [DECISION_ANSWERED_STEP, SHADOW_JUDGE_PAIRED_STEP, JUDGE_REPLAY_ANSWERED_STEP, JUDGE_REPLAY_FINISHED_STEP,
  ...JUDGE_SHADOW_ROW_STEPS, ...JUDGE_SHADOW_ARM_STEPS, JUDGE_PRIMARY_ANSWERED_STEP] as const;
/** W1-T14853: a decision key that is one bare lowercase word names no input: the risk judge keys a row with no task
 *  or pull request as `unknown` (lib/risk-judge.ts). Such a word is never a private join key, because the release
 *  refuses itself when a private key appears in its own text, and plain words do. */
export const PLACEHOLDER_DECISION_KEY = /^[a-z]+$/;
/** W1-T14853: a decision-model replay whose newest answer is older than this before the snapshot's asOf is stale. A
 *  record only: nothing reads the flag to decide. */
export const JUDGE_REPLAY_STALE_DAYS = 7;
/** W1-T14853: part of every judge unit's digest, so a change to the cell's shape rebuilds the family once. */
export const JUDGE_TRIAL_CELL_VERSION = "judge-trial-cell-v4" as const;
/** A replay answer whose replay wrote no corpus digest (the batch lane, or a replay that has not finished). */
export const JUDGE_CORPUS_DIGEST_UNRECORDED = "unrecorded";

export type JudgeTrialBasis = "live" | "replay";

/** The fields of one judge ledger row the snapshot keeps in memory. None of them enters a cell but the answers' figures. */
export interface JudgeTrialProjection {
  basis: JudgeTrialBasis;
  /** True for a `judge_replay.finished` row: it carries its replay's corpus digest and no answer. */
  finished: boolean;
  /** The corpus digest this row itself names, or null. */
  corpusDigest: string | null;
  latencyMs: number | null;
  settledUsd: number | null;
  /** A shadow row's decision key. Private. */
  decisionKey: string | null;
  answers: TypedAnswerRow[];
  /** W1-T13365: a refused shadow call. It has no answer; these fields name its cell and its private keys. */
  refused?: NonNullable<ReturnType<typeof judgeShadowRowIdentity>>;
  /** W1-T14853: the decision-model request this row belongs to (judge-calibration's decisionRequestOf), private. A
   *  decision-arm judge_shadow row and the live decision.answered row of the same request share it. */
  request?: { key: string; side: "decision" | "shadow" };
  side?: "primary";
  /** W1-T15908: the primary judge's own answer a judge row carries (judge-calibration's judgePrimaryAnswerOf): its role,
   *  model, surface, answer and dollars, read whatever the shadow beside it did. */
  primary?: { role: string; model: string; modelSurface: ModelSurface; answer: string; settledUsd: number | null };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null);
const isModelSurface = (value: unknown): value is ModelSurface => (MODEL_SURFACES as readonly unknown[]).includes(value);

/** A typed answer read back from a ledger row is held to the shape the scorer reads; any other value is dropped. */
function readTypedAnswer(value: unknown): TypedAnswerRow | undefined {
  if (!isRecord(value) || text(value.role) === null || text(value.model) === null || !isRecord(value.answer)) return undefined;
  const row = value as unknown as TypedAnswerRow;
  // A row written before surfaces existed reads its surface from its source, as the scorer reads it.
  return { ...row, modelSurface: isModelSurface(row.modelSurface) ? row.modelSurface : row.source === "decisions" ? "decisions" : "text" };
}

/** The judge fields of one raw ledger row, or `undefined` for a row of another step. */
export function projectJudgeTrialRow(row: Record<string, unknown>): JudgeTrialProjection | undefined {
  if (!(JUDGE_TRIAL_STEPS as readonly unknown[]).includes(row.step)) return undefined;
  const replay = row.step === JUDGE_REPLAY_ANSWERED_STEP || row.step === JUDGE_REPLAY_FINISHED_STEP;
  const finished = row.step === JUDGE_REPLAY_FINISHED_STEP;
  // A direct replay's own decision.answered row reads as no answer here: its answer is in its judge_replay.answered row.
  const typed = finished ? undefined : judgeCalibrationRow(row)?.typed_answers;
  const shadow = (JUDGE_SHADOW_ROW_STEPS as readonly unknown[]).includes(row.step);
  const arm = (JUDGE_SHADOW_ARM_STEPS as readonly unknown[]).includes(row.step);
  const refused = row.step === JUDGE_SHADOW_REFUSED_STEP ? judgeShadowRowIdentity(row)
    : arm && isJudgeShadowArmRefusal(row) ? judgeShadowArmIdentity(row) : undefined;
  const request = decisionRequestOf(row);
  const servedAsPrimary = row.served_as_primary === true;
  const primary = judgePrimaryAnswerOf(row);
  return {
    basis: replay ? "replay" : "live", finished, corpusDigest: replay ? text(row.corpus_digest) : null,
    latencyMs: finished ? null : amount(row.latency_ms),
    // A judge_shadow row names its dollars cost_usd. A refused call made no request, so it has none.
    settledUsd: finished || refused ? null : amount(shadow ? row.cost_usd : arm ? row.shadow_cost_usd : row.settled_usd),
    // W1-T15908: a decision model answering as a judge's primary writes the pull request and head, not a decision key.
    decisionKey: text(row.decision_key) ?? pullDecisionKey(row),
    answers: Array.isArray(typed) ? typed.flatMap((answer) => { const read = readTypedAnswer(answer); return read ? [read] : []; }) : [],
    ...(refused ? { refused } : {}),
    // A primary skip can replace its own receipt, including a distribution that failed the threshold.
    ...(request ? { request: servedAsPrimary ? { ...request, key: `primary:${request.key}` } : request } : {}),
    ...(servedAsPrimary ? { side: "primary" as const } : {}),
    ...(primary !== undefined ? { primary: { role: primary.role, model: primary.model, modelSurface: primary.provider === "decisions" ? "decisions" as const : "text" as const,
      answer: primary.answer, settledUsd: primary.costUsd ?? null } } : {}),
  };
}

/** One decision (one ledger row) of one role, model and surface, ready for a cell. */
export interface JudgeTrialRow {
  source: string;
  ts: string | null;
  fingerprint: string;
  basis: JudgeTrialBasis;
  /** A replay's corpus digest, or {@link JUDGE_CORPUS_DIGEST_UNRECORDED}; null for a live answer. */
  corpusDigest: string | null;
  role: string;
  model: string;
  modelSurface: ModelSurface;
  latencyMs: number | null;
  settledUsd: number | null;
  answers: TypedAnswerRow[];
  /** W1-T13365: true for a refused shadow call, which has no answer. */
  refused: boolean;
  /** W1-T15908: a live answer of a settled role: the class that really happened, or null while unsettled. Absent for
   *  every other row. A class, never a key: no pull request number, head or sha enters it. */
  settledOutcome?: string | null;
  /** The primary judge's own attempt, from a decision receipt or a row recording the judge's ruling. */
  side?: "primary";
}

/** W1-T15908: the ledger steps that carry settlement evidence for live answers. */
export const MAIN_HEALTH_OBSERVED_STEP = "main.health.observed";
export const REVIEW_POSTED_STEP = "review.posted";
export const JUDGE_SETTLEMENT_STEPS = [MAIN_HEALTH_OBSERVED_STEP, REVIEW_POSTED_STEP] as const;
/** W1-T15908: fewer settled answers than this in a cell: its settled figures are present and flagged thin. */
export const JUDGE_SETTLED_THIN_ANSWERS = 30;
/** W1-T15908: a shadow decision key that names a pull request and the head judged (`PR<n>@<head>` or `<n>@<head>`). */
export const JUDGE_PULL_DECISION_KEY = /^(?:PR)?(\d+)@([0-9a-f]{7,64})$/i;

/** W1-T15908: the settlement fields of one ledger row. Private: it holds a sha, a head and a pull request number. */
export type JudgeSettlementProjection =
  | { kind: "main-ci"; sha: string; state: "green" | "red" }
  | { kind: "review"; repo: string | null; prNumber: number; head: string | null; state: string };

const PULL_URL_NUMBER = /\/pull\/(\d+)(?:[/?#]|$)/;
/** The `<owner>/<repo>` a pull request URL names. */
const PULL_URL_REPO = /([^/\s]+\/[^/\s]+)\/pull\/\d+(?:[/?#]|$)/;

/** W1-T15908: the `<n>@<head>` key of a row that names its pull request's URL and the head judged, or null. */
function pullDecisionKey(row: Record<string, unknown>): string | null {
  const prNumber = PULL_URL_NUMBER.exec(typeof row.pr_url === "string" ? row.pr_url : "")?.[1];
  const head = text(row.head_sha);
  return prNumber === undefined || head === null ? null : `${prNumber}@${head}`;
}

const LEGACY_GUARD_REASON = /^main guard workflow\(s\) failed on main: ([^;]+)/;

/** W1-T15908: whether a legacy `main.health.observed` red names a failing check that is neither the main-tripwire nor
 *  a guard workflow its reason names. */
function legacyRedNamesCi(row: Record<string, unknown>): boolean {
  const failing = Array.isArray(row.failing_checks) ? row.failing_checks.map(String) : [];
  const guards = new Set((LEGACY_GUARD_REASON.exec(typeof row.reason === "string" ? row.reason : "")?.[1] ?? "").split(", "));
  return failing.some((name) => name !== "main-tripwire" && !guards.has(name));
}

/**
 * W1-T15908: a `main.health.observed` row's concluded CI, green or red, keyed by the commit whose required checks
 * decided it: `ci_sha` and `ci_state`, which main's own state can differ from (a newer commit still running, staleness,
 * a failed guard workflow, a head re-reading). A row from before they existed is read by `decided_by_sha` (else its
 * own sha) and its state. Or a `review.posted` row's terminal review state, success or failure: the row's own `state`,
 * which a verdict recovered from its GitHub comment carries alone, else its verdict's. Any other row has none.
 */
export function projectJudgeSettlementRow(row: Record<string, unknown>): JudgeSettlementProjection | undefined {
  if (row.step === MAIN_HEALTH_OBSERVED_STEP) {
    const current = Object.hasOwn(row, "ci_state");
    const sha = current ? text(row.ci_sha) : text(row.decided_by_sha) ?? text(row.sha);
    const state = current ? row.ci_state : row.state;
    if (sha === null || (state !== "green" && state !== "red")) return undefined;
    // A row from before `ci_state` carries main's state, which a separate workflow (the per-commit tripwire, a failed
    // guard workflow) can turn red beside passing CI: its red is CI's only when a failing check other than those is named.
    if (!current && state === "red" && !legacyRedNamesCi(row)) return undefined;
    return { kind: "main-ci", sha, state };
  }
  if (row.step !== REVIEW_POSTED_STEP) return undefined;
  const state = [text(row.state), isRecord(row.decision_verdict) ? text(row.decision_verdict.state) : null]
    .find((candidate) => candidate === "success" || candidate === "failure") ?? null;
  const url = typeof row.pr_url === "string" ? row.pr_url : "";
  const fromUrl = PULL_URL_NUMBER.exec(url)?.[1];
  const prNumber = fromUrl !== undefined ? Number(fromUrl) : Number.isSafeInteger(row.pr_number) ? row.pr_number as number : null;
  if (state === null || prNumber === null) return undefined;
  const repo = PULL_URL_REPO.exec(url)?.[1] ?? text(row.repo);
  return { kind: "review", repo: repo === null ? null : repo.toLowerCase(), prNumber, head: text(row.head_sha), state };
}

/** W1-T15908: the fields of a pull request that settle a judgment: the refresh's GitHub store already keeps them. */
export interface JudgeSettlementPull {
  number: number;
  state: "open" | "closed";
  mergedAt: string | null;
  closedAt: string | null;
  mergeCommitSha: string | null;
}

/** W1-T15908: one source's settlement evidence. Private: nothing of it but a class enters a row. */
export interface JudgeSettlementEvidence {
  asOf: string;
  /** When GitHub last vouched for the pulls' states: an offline refresh reuses a store read days earlier, and a pull
   *  that store holds as open may have merged since. Null when the store was never read. */
  pullsReadAt: string | null;
  pulls: ReadonlyMap<number, JudgeSettlementPull>;
  /** A merge commit's own CI on main: red when any observation of it was red. */
  mainCi: ReadonlyMap<string, "green" | "red">;
  /** Each pull request's reviews, oldest first. */
  reviews: ReadonlyMap<number, ReadonlyArray<{ ts: string; head: string | null; state: string }>>;
}

/**
 * W1-T15908: gather one source's settlement evidence from its GitHub store pulls and its projected ledger rows. A
 * review that names another repository than `repo` is not this source's pull request's review: one ledger can hold
 * reviews of several repositories (`rmd review --repo`), and a pull request number is only unique within one.
 */
export function judgeSettlementEvidence(asOf: string, pulls: Iterable<JudgeSettlementPull>,
  rows: Iterable<{ ts: string | null; settlement?: JudgeSettlementProjection }>, repo?: string,
  pullsReadAt: string | null = asOf): JudgeSettlementEvidence {
  const ownRepo = repo?.toLowerCase();
  const mainCi = new Map<string, "green" | "red">();
  const reviews = new Map<number, Array<{ ts: string; head: string | null; state: string }>>();
  for (const row of rows) {
    const settlement = row.settlement;
    if (settlement?.kind === "main-ci") {
      if (mainCi.get(settlement.sha) !== "red") mainCi.set(settlement.sha, settlement.state);
    } else if (settlement?.kind === "review" && row.ts !== null
      && (ownRepo === undefined || settlement.repo === null || settlement.repo === ownRepo)) {
      reviews.set(settlement.prNumber, [...(reviews.get(settlement.prNumber) ?? []), { ts: row.ts, head: settlement.head, state: settlement.state }]);
    }
  }
  for (const list of reviews.values()) list.sort((a, b) => a.ts.localeCompare(b.ts));
  return { asOf, pullsReadAt, pulls: new Map([...pulls].map((pull) => [pull.number, pull])), mainCi, reviews };
}

const DAY_MS = 86_400_000;

/**
 * W1-T15908: the settled class of one live judgment of a settled role, or null while nothing has settled it (the pull
 * request is unknown, still open inside the window, not merged, or has no CI or no later review). The rules are
 * LIVE_SETTLED_OUTCOME_SOURCES's.
 */
export function settledOutcomeOf(role: LiveSettledRole, decisionKey: string | null, judgedAt: string | null,
  evidence: JudgeSettlementEvidence): string | null {
  const key = JUDGE_PULL_DECISION_KEY.exec(decisionKey ?? "");
  const judged = Date.parse(judgedAt ?? "");
  if (key === null || !Number.isFinite(judged)) return null;
  const prNumber = Number(key[1]);
  const head = key[2]!.toLowerCase();
  if (role === "refresh-value") {
    const reviews = evidence.reviews.get(prNumber) ?? [];
    const before = reviews.filter((review) => Date.parse(review.ts) <= judged).at(-1);
    const after = reviews.find((review) => Date.parse(review.ts) > judged && review.head !== null && review.head.toLowerCase() !== head);
    return before === undefined || after === undefined ? null : after.state !== before.state ? "overlap" : "independent";
  }
  const pull = evidence.pulls.get(prNumber);
  if (pull === undefined) return null;
  const merged = Date.parse(pull.mergedAt ?? "");
  if (role === "ci-judge") {
    const ci = Number.isFinite(merged) && pull.mergeCommitSha !== null ? evidence.mainCi.get(pull.mergeCommitSha) : undefined;
    return ci === undefined ? null : ci === "red" ? "widen" : "no_change";
  }
  if (Number.isFinite(merged)) return merged - judged <= FIX_PROGRESS_SETTLE_DAYS * DAY_MS ? "progress" : "stop";
  if (pull.state === "closed") return "stop";
  // Still open is stop only when GitHub said so at or after the cutoff: a pull read as open before it may have merged
  // inside the window since, and stays unsettled until a read shows it.
  return Date.parse(evidence.pullsReadAt ?? "") - judged >= FIX_PROGRESS_SETTLE_DAYS * DAY_MS ? "stop" : null;
}

/**
 * W1-T15908: the class of one answer option of a settled role, or null for an option outside its classes. A ci-judge
 * answer is read on its three options whatever arm gave it: a decision model names an option, and a cash or paired
 * shadow, or a primary, gives its compared key `{"add":[...],"escalateFull":...}`.
 */
export function settledClassOf(role: LiveSettledRole, option: string | null): string | null {
  if (option === null) return null;
  const classes: Readonly<Record<string, string>> = LIVE_SETTLED_OUTCOME_SOURCES[role].classes;
  const plain = option.startsWith("string:") ? option.slice("string:".length) : option;
  if (Object.hasOwn(classes, plain)) return classes[plain]!;
  if (role !== "ci-judge") return null;
  let read: unknown;
  try { read = JSON.parse(plain); } catch {
    // Text that is not JSON is no compared key: like an unknown word, it chose none of the three options, and both are
    // left unscored by the one caller (judgeSettledFigures), so the two collapse into null on purpose.
    return null;
  }
  const add = isRecord(read) ? read.add : undefined;
  if (!isRecord(read) || !Array.isArray(add) || typeof read.escalateFull !== "boolean") return null;
  return classes[read.escalateFull ? "escalate_full" : add.length > 0 ? "add_suites" : "no_change"]!;
}

/** W1-T15908: the option an answer chose: a single answer's option, a distribution's most likely option (the first
 *  declared on a tie), or null for an abstention or a rejection. */
function chosenOption(answer: TypedAnswerRow["answer"]): string | null {
  if (answer.kind === "single") return answer.option;
  if (answer.kind !== "distribution") return null;
  let best: { option: string; probability: number } | undefined;
  for (const entry of answer.distribution) if (best === undefined || entry.probability > best.probability) best = entry;
  return best?.option ?? null;
}

/** What {@link judgeTrialRows} reads off a snapshot row. */
export interface JudgeTrialSourceRow {
  fingerprint: string;
  ts: string | null;
  runId: string | null;
  judge?: JudgeTrialProjection;
}

/**
 * The judge rows of one source, each joined to its replay's corpus digest by run id, plus every
 * private key they carry (run ids, decision keys, input digests and heads).
 */
export function judgeTrialRows(source: string, rows: readonly JudgeTrialSourceRow[],
  evidence?: JudgeSettlementEvidence): { rows: JudgeTrialRow[]; privateKeys: string[] } {
  const digestOfRun = new Map<string, string>();
  for (const row of rows) if (row.judge?.finished && row.runId !== null && row.judge.corpusDigest !== null) digestOfRun.set(row.runId, row.judge.corpusDigest);
  // W1-T14853: a decision-arm shadow request also wrote its decision.answered row; its judge_shadow row is the one read.
  const shadowRequests = new Set<string>();
  for (const row of rows) if (row.judge?.request?.side === "shadow") shadowRequests.add(row.judge.request.key);
  const out: JudgeTrialRow[] = [];
  const privateKeys = new Set<string>();
  for (const row of rows) {
    const judge = row.judge;
    if (judge === undefined) continue;
    if (judge.request?.side === "decision" && shadowRequests.has(judge.request.key)) continue;
    if (row.runId !== null) privateKeys.add(row.runId);
    if (judge.decisionKey !== null && !PLACEHOLDER_DECISION_KEY.test(judge.decisionKey)) privateKeys.add(judge.decisionKey);
    const corpusDigest = judge.basis === "live" ? null
      : judge.corpusDigest ?? (row.runId === null ? undefined : digestOfRun.get(row.runId)) ?? JUDGE_CORPUS_DIGEST_UNRECORDED;
    if (judge.refused) {
      const { role, model, modelSurface, head, inputDigest } = judge.refused;
      for (const key of [inputDigest, head]) if (key !== null) privateKeys.add(key);
      out.push({ source, ts: row.ts, fingerprint: row.fingerprint, basis: judge.basis, corpusDigest, role, model, modelSurface,
        latencyMs: null, settledUsd: null, answers: [], refused: true, ...(judge.side ? { side: judge.side } : {}) });
    }
    const groups = new Map<string, TypedAnswerRow[]>();
    for (const answer of judge.answers) {
      for (const key of [answer.inputDigest, answer.head]) if (typeof key === "string" && key.length > 0) privateKeys.add(key);
      const key = JSON.stringify([answer.role, answer.model, answer.modelSurface]);
      groups.set(key, [...(groups.get(key) ?? []), answer]);
    }
    // One ledger row is one decision. Its latency and dollars count once, with its first role, model and surface.
    [...groups.values()].forEach((answers, index) => {
      const first = answers[0]!;
      // W1-T15908: a live answer of a settled role carries its settled class, or null while unsettled.
      const settled = judge.basis === "live" && isLiveSettledRole(first.role)
        ? { settledOutcome: evidence === undefined ? null : settledOutcomeOf(first.role, judge.decisionKey, row.ts, evidence) } : {};
      out.push({ source, ts: row.ts, fingerprint: row.fingerprint, basis: judge.basis, corpusDigest, role: first.role, model: first.model,
        modelSurface: first.modelSurface, latencyMs: index === 0 ? judge.latencyMs : null, settledUsd: index === 0 ? judge.settledUsd : null, answers, refused: false,
        ...settled, ...(judge.side ? { side: judge.side } : {}) });
    });
    // W1-T15908: the primary's own answer, once per judge invocation, whatever its shadow did (answered, abstained,
    // refused or absent), so the primary judge has a settled cell of its own. An invocation writes one judge row (a
    // shadow row, or judge_primary.answered when the role has no shadow), so a second judgment at the same head (a body
    // edit, changed CI evidence) is a second primary answer with its own dollars, settled by the same key.
    const primary = judge.primary;
    if (primary !== undefined && judge.basis === "live" && judge.decisionKey !== null && isLiveSettledRole(primary.role)) {
      const settledOutcome = evidence === undefined ? null : settledOutcomeOf(primary.role, judge.decisionKey, row.ts, evidence);
      out.push({ source, ts: row.ts, fingerprint: row.fingerprint, basis: judge.basis, corpusDigest, role: primary.role, model: primary.model,
        modelSurface: primary.modelSurface, latencyMs: null, settledUsd: primary.settledUsd, refused: false, side: "primary", settledOutcome,
        answers: [{ role: primary.role, question: null, model: primary.model, source: primary.modelSurface === "decisions" ? "decisions" : "generative",
          modelSurface: primary.modelSurface, questionType: null, options: null, inputDigest: null, answer: { kind: "single", option: primary.answer },
          incumbent: null, outcome: null }] });
    }
  }
  return { rows: out, privateKeys: [...privateKeys].sort() };
}

/** The one key of a judge cell: two models, two surfaces or two bases never share one. */
export function judgeTrialCellKey(row: Pick<JudgeTrialRow, "source" | "ts" | "basis" | "role" | "model" | "modelSurface" | "corpusDigest" | "side">,
  periodOf: (at: string | null) => string): string {
  // W1-T15908: a primary judge's own answers never share a cell with the same model's shadow answers.
  return [row.source, periodOf(row.ts), row.basis, row.role, row.model, row.modelSurface, row.corpusDigest ?? "-",
    ...(row.side === "primary" ? ["primary"] : [])].join("|");
}

/** The scorer's figures the family copies, for the whole cell and for each question in it. */
type ScoredFigures = Pick<TypedAnswerScoreGroup, "answers" | "distributions" | "singles" | "abstained" | "rejected" | "abstentionRate" |
  "rejectionRate" | "agreement" | "outcomes" | "brier" | "logLoss">;

export interface JudgeTrialCell extends ScoredFigures {
  source: string;
  /** The Monday that starts the ISO week. */
  period: string;
  basis: JudgeTrialBasis;
  corpusDigest: string | null;
  role: string;
  model: string;
  modelSurface: ModelSurface;
  /** Ledger rows: one per request. A request with several questions gives several answers. */
  decisions: number;
  /** W1-T13365: shadow calls the cash provider refused for capacity or budget. They are no answer and enter no other figure. */
  refused: number;
  latencyMs: { observed: number; median: number | null; p90: number | null };
  settledUsd: { observed: number; median: number | null };
  /** W1-T14853: the newest row time in the cell, or null when no row has one. */
  newestAt: string | null;
  /** The same figures per question, because one cell can hold questions with different options. */
  questions: Array<ScoredFigures & { question: string | null }>;
  /** W1-T15908: a live cell of a settled role: its answers scored against what really happened. Absent otherwise. */
  settled?: JudgeSettledFigures;
  /** W1-T15908: the cell holds the role's primary judge's own answers. */
  side?: "primary";
}

/** W1-T15908: one live cell's answers against their settled outcomes. A record, never a decision input. */
export interface JudgeSettledFigures {
  /** The evidence LIVE_SETTLED_OUTCOME_SOURCES names for the role. */
  outcomeSource: string;
  /** Answers that chose an option of the role and whose judgment has settled. */
  settled: number;
  correct: number;
  accuracy: number | null;
  /** The 95% Wilson score interval of the accuracy. */
  wilson95: { low: number; high: number } | null;
  /** The mean, over the settled classes seen, of the share of that class's answers that were correct. */
  balancedAccuracy: number | null;
  /** Settled and correct answers per settled class, so cells can be pooled and their balanced accuracy recomputed. */
  byClass: Record<string, { settled: number; correct: number }>;
  /** Abstentions on settled judgments. They are not settled answers. */
  abstained: number;
  /** The settled dollars of the settled decisions, over the correct answers; null with no dollars or no correct answer. */
  settledUsdPerCorrect: number | null;
  /** The primary's own answers (each answer's incumbent) on the same settled answers. */
  primary: { settled: number; correct: number; accuracy: number | null };
  /** The settled answers the primary also answered, and on how many of them only this model, or only the primary, was right. */
  paired: { answers: number; onlyModelRight: number; onlyPrimaryRight: number };
  /** The settled dollars of the settled decisions; null when none recorded dollars. */
  settledUsd: number | null;
  /** Fewer than {@link JUDGE_SETTLED_THIN_ANSWERS} settled answers. */
  thin: boolean;
}

const WILSON_Z = 1.96;

/** W1-T15908: the 95% Wilson score interval of `correct` out of `n`, or null for no answers. */
export function wilsonInterval(correct: number, n: number, z = WILSON_Z): { low: number; high: number } | null {
  if (n <= 0) return null;
  const p = correct / n;
  const denominator = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denominator;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denominator;
  return { low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/** W1-T15908: the settled figures of one live cell of a settled role. */
export function judgeSettledFigures(role: LiveSettledRole, members: readonly JudgeTrialRow[]): JudgeSettledFigures {
  let settled = 0, correct = 0, abstained = 0, dollars = 0, dollarsObserved = 0;
  const primary = { settled: 0, correct: 0 };
  const paired = { answers: 0, onlyModelRight: 0, onlyPrimaryRight: 0 };
  const byClass = new Map<string, { settled: number; correct: number }>();
  for (const member of members) {
    const truth = member.settledOutcome;
    if (truth === undefined || truth === null) continue;
    let counted = false;
    for (const answer of member.answers) {
      // The primary's own answer counts on every judgment it answered, whatever the model beside it did: an abstention
      // or an answer outside the role's classes leaves the primary's comparison standing.
      const incumbent = settledClassOf(role, answer.incumbent);
      if (incumbent !== null) {
        primary.settled += 1;
        if (incumbent === truth) primary.correct += 1;
      }
      if (answer.answer.kind === "abstained") { abstained += 1; continue; }
      const chosen = settledClassOf(role, chosenOption(answer.answer));
      if (chosen === null) continue;
      counted = true;
      settled += 1;
      const right = chosen === truth;
      if (right) correct += 1;
      const tally = byClass.get(truth) ?? { settled: 0, correct: 0 };
      byClass.set(truth, { settled: tally.settled + 1, correct: tally.correct + (right ? 1 : 0) });
      if (incumbent !== null) {
        paired.answers += 1;
        if (right && incumbent !== truth) paired.onlyModelRight += 1;
        if (!right && incumbent === truth) paired.onlyPrimaryRight += 1;
      }
    }
    if (counted && member.settledUsd !== null) { dollars += member.settledUsd; dollarsObserved += 1; }
  }
  const recalls = [...byClass.values()].map((tally) => tally.correct / tally.settled);
  return {
    outcomeSource: LIVE_SETTLED_OUTCOME_SOURCES[role].evidence,
    settled, correct, accuracy: settled === 0 ? null : correct / settled, wilson95: wilsonInterval(correct, settled),
    balancedAccuracy: recalls.length === 0 ? null : recalls.reduce((sum, recall) => sum + recall, 0) / recalls.length,
    byClass: Object.fromEntries([...byClass.entries()].sort(([a], [b]) => a.localeCompare(b))),
    abstained, settledUsdPerCorrect: correct === 0 || dollarsObserved === 0 ? null : dollars / correct,
    primary: { ...primary, accuracy: primary.settled === 0 ? null : primary.correct / primary.settled },
    paired, settledUsd: dollarsObserved === 0 ? null : dollars,
    thin: settled < JUDGE_SETTLED_THIN_ANSWERS,
  };
}

const figuresOf = (group: ScoredFigures): ScoredFigures => ({
  answers: group.answers, distributions: group.distributions, singles: group.singles, abstained: group.abstained, rejected: group.rejected,
  abstentionRate: group.abstentionRate, rejectionRate: group.rejectionRate, agreement: group.agreement, outcomes: group.outcomes,
  brier: group.brier, logLoss: group.logLoss });

/** W1-T13365: the figures of a cell that holds refused calls only. */
const NO_ANSWERS: ScoredFigures = { answers: 0, distributions: 0, singles: 0, abstained: 0, rejected: 0, abstentionRate: 0, rejectionRate: 0,
  agreement: { compared: 0, agreed: 0, rate: null }, outcomes: { scored: 0, unknown: 0, notDeclared: 0 }, brier: null, logLoss: null };

const sortedNumbers = (values: ReadonlyArray<number | null>): number[] =>
  values.filter((value): value is number => value !== null).sort((a, b) => a - b);
const medianOf = (sorted: readonly number[]): number | null => {
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
/** Nearest rank: the smallest value with at least 90% of the values at or below it. */
const p90Of = (sorted: readonly number[]): number | null => (sorted.length === 0 ? null : sorted[Math.ceil(0.9 * sorted.length) - 1]!);

/**
 * THE JUDGE FAMILY. Groups the rows into cells by {@link judgeTrialCellKey} and gives each cell the
 * scorer's figures over all its answers (pooled over its questions), the same figures per question,
 * and the median and 90th-percentile latency and the median settled dollars over its decisions. A
 * row with no latency or no dollars (a shadow row, a batch result) is left out of that median and
 * `observed` says how many rows it used. Cells are sorted by their key.
 */
export function judgeTrialCells(rows: readonly JudgeTrialRow[], periodOf: (at: string | null) => string,
  score: typeof scoreTypedAnswers = scoreTypedAnswers): JudgeTrialCell[] {
  const groups = new Map<string, JudgeTrialRow[]>();
  for (const row of rows) {
    if (row.answers.length === 0 && !row.refused) continue;
    const key = judgeTrialCellKey(row, periodOf);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.keys()].sort().map((key): JudgeTrialCell => {
    const all = groups.get(key)!;
    const first = all[0]!;
    const members = all.filter((member) => !member.refused);
    const answers = members.flatMap((member) => member.answers);
    // The cell's key has no question, so its own figures pool its questions: one scorer group.
    const pooled = score(answers.map((answer) => ({ ...answer, question: null }))).groups[0] ?? NO_ANSWERS;
    const latencies = sortedNumbers(members.map((member) => member.latencyMs));
    const dollars = sortedNumbers(members.map((member) => member.settledUsd));
    return {
      source: first.source, period: periodOf(first.ts), basis: first.basis, corpusDigest: first.corpusDigest,
      role: first.role, model: first.model, modelSurface: first.modelSurface, decisions: members.length, refused: all.length - members.length,
      ...(first.side === "primary" ? { side: "primary" as const } : {}),
      ...figuresOf(pooled),
      latencyMs: { observed: latencies.length, median: medianOf(latencies), p90: p90Of(latencies) },
      settledUsd: { observed: dollars.length, median: medianOf(dollars) },
      newestAt: all.reduce<string | null>((newest, member) => (member.ts !== null && (newest === null || member.ts > newest) ? member.ts : newest), null),
      questions: score(answers).groups.map((group) => ({ question: group.question, ...figuresOf(group) })),
      ...(first.basis === "live" && isLiveSettledRole(first.role) ? { settled: judgeSettledFigures(first.role, members) } : {}),
    };
  });
}

/** W1-T14853: one decision-model candidate's newest replay for one role, or the candidate with none (role null). */
export interface JudgeReplayAge {
  model: string;
  role: string | null;
  newestReplayAt: string | null;
  stale: boolean;
}

/**
 * W1-T14853: for each decision-model candidate the judge family names (any cell on the decisions surface), the newest
 * replay answer of each role its replay cells name, stale when it is more than {@link JUDGE_REPLAY_STALE_DAYS} before
 * `asOf`. A candidate with no replay cell is one entry with role null, which is stale. A record, never a decision input.
 */
export function judgeReplayAges(cells: readonly JudgeTrialCell[], asOf: string): JudgeReplayAge[] {
  const candidates = new Set<string>();
  const newest = new Map<string, { model: string; role: string; at: string | null }>();
  for (const cell of cells) {
    if (cell.modelSurface !== "decisions") continue;
    candidates.add(cell.model);
    if (cell.basis !== "replay") continue;
    const key = JSON.stringify([cell.model, cell.role]);
    const before = newest.get(key);
    const at = before?.at === undefined || before.at === null ? cell.newestAt
      : cell.newestAt !== null && cell.newestAt > before.at ? cell.newestAt : before.at;
    newest.set(key, { model: cell.model, role: cell.role, at });
  }
  const limit = Date.parse(asOf) - JUDGE_REPLAY_STALE_DAYS * 86_400_000;
  const staleAt = (at: string | null): boolean => at === null || !Number.isFinite(Date.parse(at)) || Date.parse(at) < limit;
  const ages: JudgeReplayAge[] = [...newest.values()].map(({ model, role, at }) => ({ model, role, newestReplayAt: at, stale: staleAt(at) }));
  for (const model of candidates) if (!ages.some((age) => age.model === model)) ages.push({ model, role: null, newestReplayAt: null, stale: true });
  return ages.sort((a, b) => a.model.localeCompare(b.model) || (a.role ?? "").localeCompare(b.role ?? ""));
}
