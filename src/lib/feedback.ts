import { execFileSync } from "node:child_process";
import { ghExec, ghTextAsync } from "./github-transport.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { createHash, randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { feedbackLineageAuthority, observeFeedbackAdmission } from "./authority.js";
import { fixedClock, systemClock } from "./clock.js";
import {
  classifyContribution, feedbackPublicationSteps, type FeedbackPublicationContext, type AdmissionDecision, type ContributionActor,
  type FeedbackAdmissionSubject, type FeedbackAdmissionContext,
} from "./contributor-admission.js";
export type { FeedbackAdmissionContext } from "./contributor-admission.js";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { configPath } from "./config.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { readOpsCheckoutAtMainSync, type OpsCheckoutFile, type OpsCheckoutQuery } from "./ops-checkout-at-main.js";
import { planDestinationRepository, resolvePlanDestination, type PlanDestinationRepository, type PlanDestinationRepositoryRead } from "./plan-destination.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  landFeedback, landFeedbackStatusContent, landFeedbackStatusContentAsync, planDestinationLandingOpts, queueFeedbackLanding, queueFeedbackRecord, queuedFeedbackDir, readQueuedFeedbackRecords,
  type LandFeedbackOpts,
} from "./feedback-landing.js";
import type { JudgeMount, Mount, Mounts } from "./mounts.js";
import { shadowJudgeCall } from "./judge-shadow.js";
import { firstBalancedJsonObject } from "./model-answer-json.js";
import { providerLessRiskJudgeMount, resolveRiskJudgeMount } from "./risk-judge.js";
import { spawnWorker, WorkerNotStartedError, type SpawnWorkerArgs, type WorkerResult } from "./worker.js";
import { benchmarkNonDispatchSpawn } from "./benchmark-run.js";
import type { ConsoleCorrection } from "./console-feedback.js";

/** `plan/feedback/` — the durable, diffable feedback inbox (MASTER-PLAN §7B, W1-T40). One entry
 * per item: id, timestamp, raw text, attachments, origin, status. Capture is pure filesystem
 * I/O — no network, no LLM — so `rmd feedback` always returns instantly and works offline.
 *
 * After the write, capture also attempts to LAND the entry onto `origin/main` (W1-T243, see
 * {@link "./feedback-landing.js".landFeedback}) so `rmd triage` can see it without a human
 * hand-landing it; landing swallows every failure since the local write is already durable.
 * One file per entry so concurrent captures never race, and image attachments are
 * worker-readable directly. Why: the full rationale and the attachment-readability probe are
 * archived in docs/forensics/feedback.md. */

/** Where feedback originated — a closed enum per the §7B schema (human capture methods). */
export const FEEDBACK_ORIGINS = ["cli", "ui", "issue"] as const;
export type NamedFeedbackOrigin = (typeof FEEDBACK_ORIGINS)[number];

/** `FeedbackOrigin` is the named enum above plus four machine-origin shapes: `issue#<n>` (W1-T57),
 * `alert#<id>` (W1-T56), `repair#<surface>` (W1-T905) and `incident#<fingerprint>` (W1-T4385, one
 * sre-lane.ts incident). They name WHICH machine source produced the entry, so `rmd trace` (W1-T43)
 * can point straight back at it. Why: the full citation is archived in docs/forensics/feedback.md. */
export type FeedbackOrigin =
  | NamedFeedbackOrigin
  | `issue#${number}`
  | `alert#${string}`
  | `repair#${string}`
  | `incident#${string}`;

const MACHINE_ORIGIN_ISSUE = /^issue#\d+$/;
/** `alert#<source>-<id>` — source is one of ops.ts's three ALERT_SOURCES, id is that source's own alert number. */
const MACHINE_ORIGIN_ALERT = /^alert#(code-scanning|dependabot|secret-scanning)-.+$/;
/** `repair#<surface>` (W1-T905) — a `sweep.disposed` row's own lower-kebab-case `disposition`
 *  value (`DISPOSITION_RULES`, src/lib/sweep.ts), never invented text. */
const MACHINE_ORIGIN_REPAIR = /^repair#[a-z][a-z-]*$/;
/** `incident#<fingerprint>` (W1-T4385) — `fingerprintIncidentEvent`'s sha256 hex, never invented. */
const MACHINE_ORIGIN_INCIDENT = /^incident#[0-9a-f]{64}$/;

/** True for any valid {@link FeedbackOrigin} — the named enum or a well-formed machine-origin
 *  shape. */
export function isValidFeedbackOrigin(origin: string): origin is FeedbackOrigin {
  return (
    (FEEDBACK_ORIGINS as readonly string[]).includes(origin) ||
    MACHINE_ORIGIN_ISSUE.test(origin) ||
    MACHINE_ORIGIN_ALERT.test(origin) ||
    MACHINE_ORIGIN_REPAIR.test(origin) ||
    MACHINE_ORIGIN_INCIDENT.test(origin)
  );
}

/** The status lifecycle a feedback entry moves through (§7B: new -> grilling -> proposed ->
 * accepted/rejected), plus `answered` (W1-T2278) — a separate terminal arm a `grilling` entry
 * reaches once a `replyTo` names it. {@link setFeedbackStatus} leaves which transition is legal
 * to its caller. Why: the closed-terminal-state reasoning is archived in
 * docs/forensics/feedback.md. */
export const FEEDBACK_STATUSES = ["new", "grilling", "proposed", "accepted", "rejected", "answered"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** One `plan/feedback/<id>.yaml` entry — the exact §7B schema shape. */
export interface FeedbackEntry {
  /** Ops review follow-ups name their repository. Null marks ordinary review follow-up routing. */
  review_follow_up_repository?: string | null;
  id: string;
  ts: string;
  raw: string;
  attachments: string[];
  origin: FeedbackOrigin;
  status: FeedbackStatus;
  /** The `grilling` entry this entry answers, when captured via `POST /v1/feedback`'s `replyTo`
   *  (W1-T2278) — a field, not prose folded into `raw`. `null` when absent, set once. Why: the
   *  field-vs-prose reasoning is archived in docs/forensics/feedback.md. */
  reply_to?: string | null;
  /** The reverse edge of `reply_to` (W1-T2278) — the id of the entry that answered THIS one.
   *  Set exactly once, by {@link setFeedbackStatus} in the same call that advances this entry
   *  to `status: "answered"`; `null`/absent otherwise. */
  answered_by?: string | null;
  /** W1-T17969: the earlier answer to the same question that this answer replaces. This entry then replies to that answer,
   *  which keeps its own status: work already done from it is not undone, and triage reads both. */
  corrects?: string;
  /** W1-T17970: why triage closed this entry with no new task, in its own words (what it cited). One line, set in the
   *  same write as `status: rejected`; absent on an entry that was closed another way or before this field. */
  settled_reason?: string | null;
  /** W1-T17902: the text of one complete task record with no id, which the host files (triage-session-drafts.ts). */
  task_draft?: string;
  /** W1-T17902: what became of `task_draft`: the task id it was filed under, or why it was refused. */
  draft_outcome?: string;
  /** Set once `rmd triage` (W1-T41) opens a proposal PR for this entry; null until then. */
  proposal_pr: string | null;
  /** A machine-written plain-language decision card, generated ONCE when this entry moves to
   * `status: proposed` (see {@link proposeFeedbackWithSummary}); a render never re-invokes the
   * summarizer (W1-T313). `null` until proposed or on any summarizer failure — fail-open, never
   * lossy. */
  summary?: DecisionSummary | null;
  /** The four-section CLAIM/EVIDENCE/RECON/FALSIFYING CHECK expansion of `raw` (W1-T350),
   * generated at PREVIEW time and attached at capture — never regenerated on render.
   * `undefined`/`null` when no preview ran. */
  expansion?: FeedbackExpansion | null;
  /** Present ONLY when a home-repo pointer (W1-T397) is configured AND this checkout is not
   * itself the home repo. `status: "landed"` once a PR carries this entry; `"unreachable"` on
   * any failure, with `error` naming why. The entry is always captured locally first. */
  upstream?: {
    /** "owner/repo" of the configured home repo. */
    home: string;
    status: "landed" | "unreachable";
    pr_url?: string;
    error?: string;
  };
  /** W1-T2302: the console-minted per-submission key `POST /v1/feedback` carried on this
   * capture — the identity a REPEAT of this exact submission is recognised by, distinct from
   * `id` (see {@link captureFeedback}). Durable on the entry rather than a second store.
   * `null`/absent when none was supplied. */
  submission_key?: string | null;
  /** W1-T2496: the escalation thread id (`inbox-thread.ts`'s {@link deriveThreadId}) this entry
   * REPLIES TO, via `POST /v1/escalation/reply` — a DIFFERENT edge than `reply_to`, which names
   * another feedback entry rather than a thread. `null`/absent when none was supplied. */
  thread_id?: string | null;
  /** W1-T7754: immutable original-source evidence, not a replayable authority grant. */
  contribution?: FeedbackContribution | null;
  /** W1-T11104: an operator's explicit console wording correction — bounded source facts bound to
   *  one native conversation revision. Immutable once captured; absent on every other entry. It is
   *  evidence for the weekly docket, never a reply, a grill answer or an authority grant. */
  console_correction?: ConsoleCorrection | null;
}

/** W1-T17902: an entry whose text matches carries a task draft. The key starts a line, so prose that quotes it does not match. */
export const WAITING_TASK_DRAFT = /^task_draft:/m;

// ── Decision summaries (W1-T313) ─────────────────────────────────────────────
//
// A DecisionSummary is a small, STRUCTURED record — never a blob of prose — so a renderer can
// lay it out and {@link validateDecisionSummary} can bound it before anything trusts it. Why:
// the operator directive that motivated this shape is archived in docs/forensics/feedback.md.

/** One labelled choice inside a {@link DecisionSummary} — `consequence` is ONE LINE (no
 *  newline), so the console renders it as a single list item with no wrapping surprise. */
export interface DecisionSummaryOption {
  label: string;
  consequence: string;
  /** Optional (W1-T8826): which inbox verb this choice performs; escalation and triage omit it. */
  intent?: OptionIntent;
}

/** What an inbox option does (W1-T8826): the route it maps onto is attached at serve time. */
export const OPTION_INTENTS = ["approve", "decline", "reframe", "reply", "keep"] as const;
export type OptionIntent = (typeof OPTION_INTENTS)[number];

export function isOptionIntent(x: unknown): x is OptionIntent {
  return typeof x === "string" && (OPTION_INTENTS as readonly string[]).includes(x);
}

/** A machine-written, plain-language decision card. `options` is 2-3 labelled choices — for an
 * escalation these are its own options passed through verbatim, never a paraphrase. */
export interface DecisionSummary {
  /** <=15 words — the one-line hook a busy operator reads first. */
  headline: string;
  /** 1-2 sentences of plain-language context: what happened. */
  what_happened: string;
  /** Stated IMPERATIVELY — an instruction, never a question — what the operator should do. */
  decision: string;
  /** 2-3 labelled choices, each with a one-line consequence. */
  options: DecisionSummaryOption[];
  /** Optional (W1-T8829): what happens if nobody decides; escalation and triage omit it. */
  if_nothing_happens?: string;
}

const DECISION_SUMMARY_MAX_HEADLINE_WORDS = 15;
const DECISION_SUMMARY_MIN_OPTIONS = 2;
const DECISION_SUMMARY_MAX_OPTIONS = 3;

function isBoundedString(x: unknown, maxLen: number): x is string {
  return typeof x === "string" && x.trim().length > 0 && x.length <= maxLen;
}

function isValidDecisionSummaryOptionShape(x: unknown): x is DecisionSummaryOption {
  if (typeof x !== "object" || x === null) return false;
  const o = x as Record<string, unknown>;
  if (o.intent !== undefined && !isOptionIntent(o.intent)) return false;
  return isBoundedString(o.label, 80) && isBoundedString(o.consequence, 240) && !(o.consequence as string).includes("\n");
}

/** Validate an untrusted value against the {@link DecisionSummary} bounds. Returns `null` on
 * any violation rather than throwing — the fail-open gate every producer/consumer routes a
 * summary through. */
export function validateDecisionSummary(x: unknown): DecisionSummary | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  if (!isBoundedString(o.headline, 200)) return null;
  const headline = (o.headline as string).trim();
  if (headline.split(/\s+/).length > DECISION_SUMMARY_MAX_HEADLINE_WORDS) return null;
  if (!isBoundedString(o.what_happened, 600)) return null;
  if (!isBoundedString(o.decision, 300)) return null;
  const decision = (o.decision as string).trim();
  if (decision.endsWith("?")) return null; // an imperative is a directive, never a question
  if (!Array.isArray(o.options)) return null;
  if (o.options.length < DECISION_SUMMARY_MIN_OPTIONS || o.options.length > DECISION_SUMMARY_MAX_OPTIONS) return null;
  if (!o.options.every(isValidDecisionSummaryOptionShape)) return null;
  const options = (o.options as DecisionSummaryOption[]).map((opt) => ({
    label: opt.label.trim(),
    consequence: opt.consequence.trim(),
    ...(opt.intent === undefined ? {} : { intent: opt.intent }),
  }));
  const card: DecisionSummary = { headline, what_happened: (o.what_happened as string).trim(), decision, options };
  if (isBoundedString(o.if_nothing_happens, 300) && !(o.if_nothing_happens as string).includes("\n")) {
    card.if_nothing_happens = (o.if_nothing_happens as string).trim();
  }
  return card;
}

/** What a decision-summary rung reads to write its plain-language card — free-text context
 *  only, so {@link SummarizeDeps.summarize} is reusable across every producer (a feedback
 *  proposal here, an escalation in escalate.ts). */
export interface SummarizeInput {
  context: string;
}

/** Injected decision-summary dependency: an untrusted value this module validates before
 * trusting it. Real callers wire {@link realDecisionSummarizer}; tests inject a canned return
 * (W1-T313). */
export interface SummarizeDeps {
  summarize: (input: SummarizeInput) => unknown | Promise<unknown>;
}

/** Summarize ONE feedback proposal into a {@link DecisionSummary}, fail-open: a throw, a
 * rejected promise, or an invalid response all resolve to `null` rather than propagate, so a
 * summarizer outage never blocks a triage proposal from writing. */
export async function summarizeFeedbackProposal(
  entry: Pick<FeedbackEntry, "raw">,
  deps: SummarizeDeps,
): Promise<DecisionSummary | null> {
  try {
    const out = await deps.summarize({ context: entry.raw });
    return validateDecisionSummary(out);
  } catch {
    return null;
  }
}

// ── Real decision-summary rung — routed via mounts.yaml, never a hard-coded model id ────────
//
// Mirrors risk-judge.ts's split: a pure prompt builder + spawn-args builder are unit-tested;
// the actual spawn is untested by unit, like every real spawn in worker.ts.
// {@link resolveDecisionSummaryMount} reuses risk-judge.ts's scanner rather than adding a
// mounts.yaml row. Why: the reuse rationale is archived in docs/forensics/feedback.md.

export function buildDecisionSummaryPrompt(input: SummarizeInput): string {
  return [
    "You are writing a PLAIN-LANGUAGE decision-card summary for an operator who must RULE on",
    "the item below, not read engineering prose. Respond with ONLY a JSON object — no prose,",
    "no markdown fence — shaped EXACTLY:",
    '{"headline": string (<=15 words), "what_happened": string (1-2 sentences),',
    ' "decision": string (an IMPERATIVE instruction, never a question),',
    ' "options": [{"label": string, "consequence": string (one line), "intent": string (optional)}, ...] (2-3 entries)}',
    'An optional "intent" on each option is one of "approve", "decline", "reframe", "reply", "keep"; include it when the item asks for it.',
    'When the item below asks for it, add one more key, "if_nothing_happens": string (one line).',
    "",
    "ITEM:",
    input.context,
  ].join("\n");
}

/** Build the real spawn args for a decision-summary rung — pure and unit-testable, mirroring
 *  risk-judge.ts's `buildRiskJudgeSpawnArgs`. */
export function buildDecisionSummarySpawnArgs(opts: {
  input: SummarizeInput;
  mount: Mount;
  cwd: string;
  settingsFile: string;
}): SpawnWorkerArgs {
  return {
    cwd: opts.cwd,
    permissionMode: "bypassPermissions",
    settingsFile: opts.settingsFile,
    prompt: buildDecisionSummaryPrompt(opts.input),
    model: opts.mount.model,
    effort: opts.mount.effort,
    maxTurns: opts.mount.maxTurns,
    tools: [], // everything it needs is in the prompt — no exploration, mirrors RISK_JUDGE_TOOLS
    // W1-T12187: a `feedback_summary` row may name a provider; the cell a host falls back to carries none.
    ...(opts.mount.provider === undefined ? {} : { mountProvider: opts.mount.provider }),
  };
}

/** The JSON object in a decision-summary reply, or `null` when it holds none. */
function decisionSummaryJson(text: string): unknown {
  return firstBalancedJsonObject(text, "headline");
}

/** Wire a real {@link SummarizeDeps.summarize} to an actual worker spawn — the production
 *  wiring for {@link summarizeFeedbackProposal}. Untested by unit, like every real spawn in
 *  worker.ts. */
export function realDecisionSummarizer(opts: {
  mount: Mount;
  cwd: string;
  settingsFile: string;
  spawn?: typeof spawnWorker;
  /** W1-T12187: where the cash shadow of each summary writes its row. With none, no shadow is asked. */
  shadowLog?: (step: string, fields: Record<string, unknown>) => void;
}): (input: SummarizeInput) => Promise<unknown> {
  const spawn = opts.spawn ?? benchmarkNonDispatchSpawn("feedback-summary");
  return async (input: SummarizeInput) => {
    const args = buildDecisionSummarySpawnArgs({ input, mount: opts.mount, cwd: opts.cwd, settingsFile: opts.settingsFile });
    const result: WorkerResult = await spawn(args);
    // W1-T14916: a writer that never started wrote nothing; its callers keep the item unwritten, not templated.
    if (result.notStarted) throw new WorkerNotStartedError(result.notStarted);
    const summary = decisionSummaryJson(result.text);
    if (opts.shadowLog !== undefined) {
      // Not awaited: the summary returned below is the primary's. The row records cost and parse, never agreement.
      void shadowJudgeCall({
        role: "decision-summary", key: createHash("sha256").update(args.prompt).digest("hex").slice(0, 16), mount: opts.mount,
        primaryArgs: args, primary: result, primaryAnswer: summary, parse: (text) => decisionSummaryJson(text) ?? undefined,
        spawn, log: opts.shadowLog,
      });
    }
    return summary;
  };
}

/** The decision summary's mount: its own `feedback_summary` row (W1-T12187), else the cheapest cell with no provider. */
export function resolveDecisionSummaryMount(mounts: Mounts): JudgeMount {
  return mounts.feedback_summary ?? providerLessRiskJudgeMount(mounts);
}

// ── Feedback expansions (W1-T350) ────────────────────────────────────────────
//
// A FeedbackExpansion is a four-section skeleton (CLAIM/EVIDENCE/RECON/FALSIFYING CHECK) as
// four named, validated fields — never raw prose with embedded markers to parse back out.
// `evidence`/`recon` may legitimately be EMPTY: an unverified specific belongs under `recon`,
// never invented into `evidence`. Why: the operator directive behind this shape is archived in
// docs/forensics/feedback.md.

/** One `plan/feedback/<id>.yaml` entry's four-section expansion (CLAIM / EVIDENCE / RECON /
 *  FALSIFYING CHECK) — machine-written ONCE at preview time, never regenerated on render. */
export interface FeedbackExpansion {
  /** A falsifiable, plain-language headline of what the operator is telling us. */
  claim: string;
  /** ONLY measured/verbatim specifics the operator actually stated; "" if none. */
  evidence: string;
  /** One directive per specific the operator implied but did not verify — each phrased as an
   *  instruction ("establish whether/what ..."), never a stated fact. May be empty. */
  recon: string[];
  /** What observation would retire/refute this claim. */
  falsifying_check: string;
}

const FEEDBACK_EXPANSION_MAX_CLAIM = 300;
const FEEDBACK_EXPANSION_MAX_EVIDENCE = 800;
const FEEDBACK_EXPANSION_MAX_RECON_ITEMS = 10;
const FEEDBACK_EXPANSION_MAX_RECON_ITEM = 300;
const FEEDBACK_EXPANSION_MAX_FALSIFYING_CHECK = 300;

/** Like {@link isBoundedString} but the empty string is VALID — `evidence` may legitimately
 *  report nothing when the operator supplied no measured specific. */
function isBoundedStringAllowEmpty(x: unknown, maxLen: number): x is string {
  return typeof x === "string" && x.length <= maxLen;
}

/** Validate an untrusted value (a raw expander response) against the {@link FeedbackExpansion}
 * bounds. Returns `null` on any violation rather than throwing, mirroring
 * {@link validateDecisionSummary} exactly. Trims whitespace on the way out. */
export function validateFeedbackExpansion(x: unknown): FeedbackExpansion | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  if (!isBoundedString(o.claim, FEEDBACK_EXPANSION_MAX_CLAIM)) return null;
  if (!isBoundedStringAllowEmpty(o.evidence, FEEDBACK_EXPANSION_MAX_EVIDENCE)) return null;
  if (!isBoundedString(o.falsifying_check, FEEDBACK_EXPANSION_MAX_FALSIFYING_CHECK)) return null;
  if (!Array.isArray(o.recon)) return null;
  if (o.recon.length > FEEDBACK_EXPANSION_MAX_RECON_ITEMS) return null;
  if (!o.recon.every((r) => isBoundedString(r, FEEDBACK_EXPANSION_MAX_RECON_ITEM))) return null;
  return {
    claim: (o.claim as string).trim(),
    evidence: (o.evidence as string).trim(),
    falsifying_check: (o.falsifying_check as string).trim(),
    recon: (o.recon as string[]).map((r) => r.trim()),
  };
}

/** What a feedback-expansion rung reads to write the four-section skeleton — the operator's
 *  own draft plus a handful of recent, already-marked entries for register/tone calibration
 *  ONLY (never content to copy — the honesty constraint above). */
export interface FeedbackExpanderInput {
  draft: string;
  fewShot: string[];
}

/** Injected feedback-expander dependency, mirroring {@link SummarizeDeps} exactly: an untrusted
 * value this module validates before trusting it. Real callers wire
 * {@link realFeedbackExpander}; tests inject a canned return. */
export interface FeedbackExpanderDeps {
  expand: (input: FeedbackExpanderInput) => unknown | Promise<unknown>;
}

/** Expand ONE operator draft into a {@link FeedbackExpansion}, fail-open: a throw, a rejected
 * promise, or an invalid response all resolve to `null`, so an expander outage never blocks the
 * plain submission path from filing (W1-T350). */
export async function expandFeedbackDraft(
  draft: string,
  fewShot: string[],
  deps: FeedbackExpanderDeps,
): Promise<FeedbackExpansion | null> {
  try {
    const out = await deps.expand({ draft, fewShot });
    return validateFeedbackExpansion(out);
  } catch {
    return null;
  }
}

const FEEDBACK_EXPANSION_FEW_SHOT_MARKERS = [/RECON:/, /Falsifying check:/i];

/** The most recent (up to `limit`) `plan/feedback/*.yaml` `raw` texts already carrying both
 * precedent markers ("RECON:" and "Falsifying check:") — the few-shot register a
 * feedback-expansion prompt calibrates against. Pure read; `[]` when nothing is marked yet. */
export function recentFeedbackFewShot(root: string, limit = 3): string[] {
  const marked = listFeedback(root).filter((e) => FEEDBACK_EXPANSION_FEW_SHOT_MARKERS.every((re) => re.test(e.raw)));
  return marked.slice(-limit).map((e) => e.raw);
}

/** Pure prompt builder — the testable half of the feedback-expansion rung, mirroring
 *  {@link buildDecisionSummaryPrompt}; a caller assembles `fewShot` via
 *  {@link recentFeedbackFewShot} first. */
export function buildFeedbackExpansionPrompt(input: FeedbackExpanderInput): string {
  const fewShotBlock = input.fewShot.length
    ? [
        "RECENT EXAMPLES OF THE SAME REGISTER (tone/calibration ONLY — never copy their content):",
        ...input.fewShot.map((ex, i) => `Example ${i + 1}:\n${ex}`),
        "",
      ]
    : [];
  return [
    "You are expanding a short operator note from a console into a four-section filing",
    "skeleton for this project's engineering-feedback inbox. Respond with ONLY a JSON object —",
    "no prose, no markdown fence — shaped EXACTLY:",
    '{"claim": string (a falsifiable, plain-language headline of what the operator is telling us),',
    ' "evidence": string (ONLY measured/verbatim specifics the operator actually stated —',
    '  figures, names, ids the operator gave; "" if the operator supplied none — NEVER invent one),',
    ' "recon": string[] (one directive per specific the operator implied but did NOT verify —',
    '  each phrased "establish whether/what ..."; [] if nothing is left unverified),',
    ' "falsifying_check": string (what observation would retire/refute this claim)}',
    "",
    "THE HONESTY CONSTRAINT: never state an unverified specific under evidence. Anything you",
    "cannot confirm from the operator's own words belongs under recon as a directive, never as",
    "a fact.",
    "",
    ...fewShotBlock,
    "OPERATOR'S DRAFT:",
    input.draft,
  ].join("\n");
}

/** Build the real spawn args for a feedback-expansion rung — pure, mirrors
 *  {@link buildDecisionSummarySpawnArgs} exactly (no write tool, cheapest mount). */
export function buildFeedbackExpansionSpawnArgs(opts: {
  input: FeedbackExpanderInput;
  mount: Mount;
  cwd: string;
  settingsFile: string;
}): SpawnWorkerArgs {
  return {
    cwd: opts.cwd,
    permissionMode: "bypassPermissions",
    settingsFile: opts.settingsFile,
    prompt: buildFeedbackExpansionPrompt(opts.input),
    model: opts.mount.model,
    effort: opts.mount.effort,
    maxTurns: opts.mount.maxTurns,
    tools: [], // everything it needs is in the prompt — no exploration, mirrors RISK_JUDGE_TOOLS
  };
}

/** Wire the console's feedback preview to the expansion worker. */
export function realFeedbackExpander(opts: {
  mount: Mount;
  cwd: string;
  settingsFile: string;
  spawn?: typeof spawnWorker;
}): (input: FeedbackExpanderInput) => Promise<unknown> {
  const spawn = opts.spawn ?? benchmarkNonDispatchSpawn("feedback-judge");
  return async (input: FeedbackExpanderInput) => {
    const result: WorkerResult = await spawn(
      buildFeedbackExpansionSpawnArgs({ input, mount: opts.mount, cwd: opts.cwd, settingsFile: opts.settingsFile }),
    );
    return firstBalancedJsonObject(result.text, "claim");
  };
}

/** The cheapest configured mount for a feedback-expansion rung (same reuse as
 *  {@link resolveDecisionSummaryMount}). */
export function resolveFeedbackExpansionMount(mounts: Mounts): Mount {
  return resolveRiskJudgeMount(mounts);
}

export class FeedbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FeedbackError";
  }
}

// ── Paths ────────────────────────────────────────────────────────────────────

export function feedbackDir(root: string): string {
  return join(root, "plan", "feedback");
}

export function feedbackAttachmentsDir(root: string, id: string): string {
  return join(feedbackDir(root), "attachments", id);
}

export function feedbackEntryPath(root: string, id: string): string {
  return join(feedbackDir(root), `${id}.yaml`);
}

/** Repo-relative, forward-slash form of {@link feedbackEntryPath} — what a git plumbing call
 *  (landFeedbackStatusContent) addresses the entry by, since it never touches the real path. */
function feedbackEntryRelPath(root: string, id: string): string {
  return relative(root, feedbackEntryPath(root, id)).split(sep).join("/");
}

/** W1-T12202: `<config root>/state` as loadConfig finds it, read without creating the config.
 *  `undefined` when this host has no config file: the plan destination switch is off. */
export function instanceStateDir(): string | undefined {
  const raw = readFileIfExists(configPath());
  if (raw === undefined) return undefined;
  let root: unknown;
  try {
    root = (JSON.parse(raw) as { root?: unknown } | null)?.root;
  } catch (error) {
    void error; // A config that is not JSON: loadConfig's own default root, as defaultHeapCeilingLocation does.
  }
  return join(typeof root === "string" && root !== "" ? root : join(homedir(), "Remudero"), "state");
}

/**
 * W1-T12202: the roots a feedback reader reads. The public root always; the destination checkout too
 * while the host file names a repository. A switch file or a checkout that cannot be read is an error,
 * never an empty second root.
 */
export function feedbackReadRoots(root: string, named: PlanDestinationRepositoryRead): string[] {
  if (named.outcome === "off") return [root];
  if (named.outcome === "unreadable") throw new FeedbackError(`the plan destination is unreadable: ${named.reason}`);
  if (resolve(named.checkoutDir) === resolve(root)) return [root];
  if (!existsSync(join(named.checkoutDir, ".git"))) {
    throw new FeedbackError("the plan destination checkout is unreadable: it is not a git checkout");
  }
  return [root, named.checkoutDir];
}

function hostFeedbackRoots(root: string): string[] {
  return feedbackReadRoots(root, planDestinationRepository(instanceStateDir()));
}

/** W1-T14617: the destination root's feedback files by the ops-main rule (readOpsCheckoutAtMainSync). */
function opsFeedbackFiles(opsRoot: string, query: OpsCheckoutQuery): Map<string, OpsCheckoutFile> {
  try {
    return readOpsCheckoutAtMainSync(opsRoot, query, { untracked: true }).files;
  } catch (error) {
    throw new FeedbackError(`the plan destination checkout's main is unreadable: ${String((error as Error)?.message ?? error)}`);
  }
}

/** W1-T14617: entry `id` in the destination root, or undefined when the ops-main rule finds none. */
function opsFeedbackEntry(opsRoot: string, id: string): { path: string; text: string } | undefined {
  const rel = feedbackEntryRelPath(opsRoot, id);
  const file = opsFeedbackFiles(opsRoot, { paths: [rel] }).get(rel);
  if (file === undefined) return undefined;
  return { path: file.source === "main" ? `${opsRoot} origin/main:${rel}` : feedbackEntryPath(opsRoot, id), text: file.text };
}

/** W1-T14617: whether any feedback root holds entry `id`: the public file, or the destination by the ops-main rule. */
export function feedbackHeld(root: string, id: string): boolean {
  const [publicRoot, opsRoot] = hostFeedbackRoots(root);
  return existsSync(feedbackEntryPath(publicRoot!, id)) || (opsRoot !== undefined && opsFeedbackEntry(opsRoot, id) !== undefined);
}

/** W1-T12203: the root that holds entry `id`, and the destination when that root is the destination checkout.
 *  A file in the public root is edited there, also while the kind is on. */
function feedbackRecordHome(root: string, id: string): { root: string; destination?: PlanDestinationRepository } {
  const named = planDestinationRepository(instanceStateDir());
  const roots = feedbackReadRoots(root, named);
  if (named.outcome !== "named" || roots.length === 1 || existsSync(feedbackEntryPath(root, id))) return { root };
  return opsFeedbackEntry(roots[1]!, id) !== undefined ? { root: named.checkoutDir, destination: named } : { root };
}

/** W1-T12203: where a NEW capture is written and landed. A console capture (`stateRoot`) is moved into the landing
 *  queue by its route, and the daemon sweep chooses its repository. A switch that cannot be read refuses the capture. */
function feedbackCaptureHome(root: string, land: LandFeedbackOpts): { root: string; land: LandFeedbackOpts } {
  if (land.stateRoot !== undefined) return { root, land };
  const destination = resolvePlanDestination("feedback", instanceStateDir(), { owner: "", repo: "", checkoutDir: root });
  if (destination.outcome === "unreadable") {
    throw new FeedbackError(`feedback capture refused: the plan destination is unreadable: ${destination.reason}`);
  }
  if (destination.outcome !== "destination") return { root, land };
  if (!existsSync(join(destination.checkoutDir, ".git"))) {
    throw new FeedbackError("feedback capture refused: the plan destination checkout is unreadable: it is not a git checkout");
  }
  return { root: destination.checkoutDir, land: planDestinationLandingOpts(land, destination) };
}

/** W1-T12202: one id in both roots is read once. Equal bytes keep the public copy; different bytes are refused. */
export function assertOneFeedbackCopy(id: string, first: { path: string; text: string }, second: { path: string; text: string }): void {
  if (first.text !== second.text) {
    throw new FeedbackError(`feedback entry "${id}" is in both roots with different bytes: ${first.path} and ${second.path}`);
  }
}

export function readLandedFeedbackEntry(root: string, id: string, git: UpstreamGitExec = defaultUpstreamGit(root)): FeedbackEntry | null {
  return runStepsSync(readLandedFeedbackEntrySteps(root, id, git, SYNC_CAPTURE_IO));
}

/** W1-T13368: {@link readLandedFeedbackEntry} with its git awaited, for a daemon-loop caller. */
export function readLandedFeedbackEntryAsync(root: string, id: string): Promise<FeedbackEntry | null> {
  return runStepsAsync(readLandedFeedbackEntrySteps(root, id, ASYNC_CAPTURE_IO.git(root), ASYNC_CAPTURE_IO));
}

function* readLandedFeedbackEntrySteps(root: string, id: string, git: CaptureGitExec, io: CaptureIo): Steps<FeedbackEntry | null> {
  const roots = hostFeedbackRoots(root);
  const landed = yield* landedFeedbackTextSteps(git, root, id);
  if (roots.length === 1) return landed?.entry ?? null;
  const destination = yield* landedFeedbackTextSteps(io.git(roots[1]), roots[1], id);
  if (landed !== null && destination !== null) assertOneFeedbackCopy(id, landed, destination);
  return landed?.entry ?? destination?.entry ?? null;
}

function* landedFeedbackTextSteps(git: CaptureGitExec, root: string, id: string): Steps<{ path: string; text: string; entry: FeedbackEntry } | null> {
  const rel = feedbackEntryRelPath(root, id);
  let text: string;
  let parsed: unknown;
  try {
    text = yield* step(() => git(["show", `origin/main:${rel}`]));
    parsed = parseYaml(text);
  } catch {
    return null; // W1-T9624: a lagging HEAD can lack origin/main's entry; a git failure is absent, never "exists"
  }
  const entry = parsed as Partial<FeedbackEntry> | null;
  return entry !== null && typeof entry === "object" && entry.id === id && typeof entry.status === "string"
    ? { path: `${root} origin/main:${rel}`, text, entry: entry as FeedbackEntry } : null;
}

/** ROOT-FREE repo-relative path of a feedback entry — `plan/feedback/<id>.yaml` — for callers
 * without a checkout root (`lib/triage.ts`'s Acceptance proof). Derived from
 * {@link feedbackEntryPath} rather than re-typed, so a path move cannot leave it stale. */
export function feedbackEntryRepoPath(id: string): string {
  return feedbackEntryRelPath("/", id);
}

/** `fb-<epoch-ms>-<6 hex>` — sortable by capture order, collision-safe under concurrent capture. */
function generateFeedbackId(): string {
  return `fb-${Date.now()}-${randomBytes(3).toString("hex")}`;
}

// ── Parsing (pure — the `rmd feedback` CLI arg shape) ───────────────────────

export interface ParsedFeedbackAdd {
  raw: string;
  attachments: string[];
  origin: FeedbackOrigin;
}

/** Parse `rmd feedback <text...> [--attach <path-or-url>]... [--origin cli|ui|issue]`. Pure (no
 * I/O). FAILS LOUD (`{ error }`, never a silent guess) on an unrecognized flag, a value-less
 * flag, an out-of-enum `--origin`, or empty text. */
export function parseFeedbackAddArgs(rest: string[]): ParsedFeedbackAdd | { error: string } {
  const attachments: string[] = [];
  let origin: FeedbackOrigin = "cli";
  const textParts: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === "--attach") {
      const v = rest[++i];
      if (v === undefined) return { error: "rmd feedback: --attach requires a value" };
      attachments.push(v);
      continue;
    }
    if (tok === "--origin") {
      const v = rest[++i];
      if (v === undefined || !(FEEDBACK_ORIGINS as readonly string[]).includes(v)) {
        return { error: `rmd feedback: --origin must be one of ${FEEDBACK_ORIGINS.join(", ")}; got ${JSON.stringify(v)}` };
      }
      origin = v as FeedbackOrigin;
      continue;
    }
    if (tok.startsWith("--")) {
      return { error: `rmd feedback: unrecognized flag '${tok}' — see \`rmd --help\`` };
    }
    textParts.push(tok);
  }
  const raw = textParts.join(" ").trim();
  if (!raw) {
    return {
      error: "rmd feedback: no feedback text given — usage: rmd feedback <text...> [--attach <path-or-url>]... [--origin cli|ui|issue]",
    };
  }
  return { raw, attachments, origin };
}

// ── Upstream home-repo routing (W1-T397) ─────────────────────────────────────
//
// `.remudero/home-repo.json` names the ONE repo `rmd feedback` reports upstream TO. A missing
// file means no pointer configured (local-only, unchanged). It never blocks or fails capture —
// the entry is always written locally first, and the upstream attempt only ever adds an
// `upstream` field.
// Why: the full design rationale is archived in docs/forensics/feedback.md.

/** One `owner/repo` GitHub target. */
export interface UpstreamFeedbackTarget {
  owner: string;
  repo: string;
}

export function homeRepoPath(root: string): string {
  return join(root, ".remudero", "home-repo.json");
}

/** Load + validate `.remudero/home-repo.json` — `{"repo": "owner/repo"}`. Missing file -> `null`
 * (no pointer configured). A present but malformed file FAILS LOUD, mirroring
 * {@link "./managed-repos.js".loadManagedRepos}'s discipline for the inverse config. */
export function loadHomeRepoPointer(root: string): UpstreamFeedbackTarget | null {
  const path = homeRepoPath(root);
  if (!existsSync(path)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new FeedbackError(`.remudero/home-repo.json is not valid JSON: ${String(err)}`);
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof (parsed as Record<string, unknown>).repo !== "string"
  ) {
    throw new FeedbackError('.remudero/home-repo.json must be shaped {"repo": "owner/repo"}');
  }
  const entry = (parsed as { repo: string }).repo;
  if (!/^[^/\s]+\/[^/\s]+$/.test(entry)) {
    throw new FeedbackError(`.remudero/home-repo.json: invalid repo entry ${JSON.stringify(entry)} — expected "owner/repo"`);
  }
  const [owner, repo] = entry.split("/");
  return { owner, repo };
}

type UpstreamGitExec = (args: string[]) => string;
type UpstreamGhExec = (args: string[]) => string;

function defaultUpstreamGit(root: string): UpstreamGitExec {
  return (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function defaultUpstreamGh(): UpstreamGhExec {
  return (args) => ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** W1-T13183: the capture's git and gh, sync for the CLI or awaited for the daemon loop; the steps run over either. */
type CaptureGitExec = (args: string[]) => string | Promise<string>;
type CaptureIo = { git: (root: string) => CaptureGitExec; gh: () => CaptureGitExec };
const SYNC_CAPTURE_IO: CaptureIo = { git: defaultUpstreamGit, gh: defaultUpstreamGh };
const ASYNC_CAPTURE_IO: CaptureIo = {
  git: (root) => (args) => hostWorktreeGitAsync(root, args),
  gh: () => (args) => ghTextAsync(args),
};

/** `root`'s own owner/repo, parsed from its git origin remote — deliberately duplicated from
 * run-task.ts's `resolveOwnerRepo()` rather than imported. `null` when it cannot be
 * determined, rather than throwing. */
function* resolveCurrentRepoFromGitSteps(git: CaptureGitExec): Steps<UpstreamFeedbackTarget | null> {
  try {
    const url = (yield* step(() => git(["config", "--get", "remote.origin.url"]))).trim();
    const m = url.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/);
    return m ? { owner: m[1], repo: m[2] } : null;
  } catch {
    return null;
  }
}

/** True when this checkout IS the configured home repo — so upstreaming stays a no-op. An
 * undeterminable current repo resolves to `true` (skip upstreaming): the safer failure mode. */
function isUpstreamSelfTarget(current: UpstreamFeedbackTarget | null, home: UpstreamFeedbackTarget): boolean {
  if (current === null) return true;
  return current.owner === home.owner && current.repo === home.repo;
}

/** Open a pull request against the home repo adding `plan/feedback/<id>.yaml` with `content` —
 * pure `gh api` plumbing, no local clone required. Never throws: any failure resolves to
 * `{ error }` rather than propagating, so {@link captureFeedback} never fails because of this. */
function* openUpstreamFeedbackPrSteps(
  home: UpstreamFeedbackTarget,
  entryId: string,
  content: string,
  gh: CaptureGitExec,
  publication?: { context: FeedbackPublicationContext; contribution: unknown },
): Steps<{ prUrl?: string; error?: string }> {
  const slug = `${home.owner}/${home.repo}`;
  const observation = feedbackPublicationSteps(publication?.context,
    publication === undefined ? [] : [publication.contribution], slug, "upstream-publication");
  let next = observation.next();
  while (!next.done) {
    const path = next.value;
    try { next = observation.next({ status: 200, body: JSON.parse(yield* step(() => gh(["api", path]))) }); }
    catch (error) { next = observation.throw(error); }
  }
  try {
    const repoInfo = JSON.parse(yield* step(() => gh(["api", `repos/${slug}`]))) as { default_branch: string };
    const base = repoInfo.default_branch;
    const baseRef = JSON.parse(yield* step(() => gh(["api", `repos/${slug}/git/ref/heads/${base}`]))) as { object: { sha: string } };
    const branch = `feedback/${entryId}`;
    try {
      yield* step(() => gh(["api", `repos/${slug}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${baseRef.object.sha}`]));
    } catch {
      // The branch may already exist from a prior attempt at the SAME entry id — reuse it
      // rather than fail; the content write below is what actually matters.
    }
    const path = `plan/feedback/${entryId}.yaml`;
    yield* step(() => gh([
      "api",
      `repos/${slug}/contents/${path}`,
      "--method",
      "PUT",
      "-f",
      `message=chore(feedback): upstream ${entryId} from a remote instance`,
      "-f",
      `content=${Buffer.from(content, "utf8").toString("base64")}`,
      "-f",
      `branch=${branch}`,
    ]));
    const prOut = yield* step(() => gh([
      "api",
      `repos/${slug}/pulls`,
      "-f",
      `title=chore(feedback): upstream ${entryId}`,
      "-f",
      `head=${branch}`,
      "-f",
      `base=${base}`,
      "-f",
      `body=Filed by an rmd instance working on a different codebase — plan/feedback/${entryId}.yaml`,
    ]));
    const pr = JSON.parse(prOut) as { html_url: string };
    return { prUrl: pr.html_url };
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) };
  }
}

// ── Capture (I/O) ────────────────────────────────────────────────────────────

/** Resolve each `--attach` input to an attachments[] entry. A `http(s)://` input is kept
 * verbatim as a link; anything else must be a readable local file, copied into
 * `plan/feedback/attachments/<id>/` and stored as a root-relative, forward-slash path. */
function resolveAttachments(root: string, id: string, inputs: string[]): string[] {
  const out: string[] = [];
  for (const input of inputs) {
    if (/^https?:\/\//i.test(input)) {
      out.push(input);
      continue;
    }
    const abs = resolve(input);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      throw new FeedbackError(`attachment not found (not a link, not a readable file): ${input}`);
    }
    const destDir = feedbackAttachmentsDir(root, id);
    mkdirSync(destDir, { recursive: true });
    const dest = join(destDir, basename(abs));
    copyFileSync(abs, dest);
    out.push(relative(root, dest).split(sep).join("/"));
  }
  return out;
}

export interface FeedbackContributionAdmission {
  outcome: AdmissionDecision["outcome"];
  reason: string;
  receipt_key: string;
  policy_version: string | null;
}

export interface FeedbackContribution {
  kind: FeedbackAdmissionSubject["kind"] | "unresolved";
  source_ref: string;
  url: string | null;
  actor: ContributionActor | null;
  association: string | null;
  observed_at: string;
  admission: FeedbackContributionAdmission;
  relayed_by: string[];
  derived_from: string | null;
  subject?: FeedbackAdmissionSubject;
}

export interface FeedbackContributionInput extends FeedbackAdmissionSubject {
  url?: string;
}

function copyActor(actor: ContributionActor | null | undefined): ContributionActor | null {
  if (actor == null) return null;
  return {
    ...(actor.id === undefined ? {} : { id: actor.id }),
    ...(actor.type === undefined ? {} : { type: actor.type }),
    ...(actor.login === undefined ? {} : { login: actor.login }),
  };
}

/** Classify one outside item for the `feedback` action; returns the lineage to record. */
export function admitFeedbackContribution(input: FeedbackContributionInput, context: FeedbackAdmissionContext = {}): FeedbackContribution {
  const subject: FeedbackAdmissionSubject = {
    kind: input.kind, sourceRef: input.sourceRef, observedAtMs: input.observedAtMs,
    ...(input.origin === undefined ? {} : { origin: input.origin }),
    ...(input.repository === undefined ? {} : { repository: input.repository }),
    ...(input.itemId === undefined ? {} : { itemId: input.itemId }),
    ...(input.issueNumber === undefined ? {} : { issueNumber: input.issueNumber }),
    ...(input.revision === undefined ? {} : { revision: input.revision }),
    ...(input.parent === undefined ? {} : { parent: input.parent }),
  };
  const decision: AdmissionDecision = context.mode !== "shadow" || context.policy === undefined
    ? { outcome: "unknown", reason: "no-admission-policy",
      receiptKey: createHash("sha256").update(JSON.stringify([subject, "feedback", "no-admission-policy"])).digest("hex") }
    : classifyContribution(subject, "feedback", context.policy, context.memberships ?? [], context.nowMs ?? systemClock.now());
  return {
    kind: input.kind,
    source_ref: input.sourceRef,
    url: input.url ?? null,
    actor: copyActor(input.origin?.actor),
    association: input.origin?.association ?? null,
    observed_at: Number.isFinite(input.observedAtMs) ? fixedClock(input.observedAtMs).iso() : "",
    admission: { outcome: decision.outcome, reason: decision.reason, receipt_key: decision.receiptKey,
      policy_version: context.policy?.version ?? null },
    relayed_by: [],
    derived_from: null,
    subject: structuredClone(subject),
  };
}

/** Preserve the original contributor; a trusted relay cannot replace it. */
export function inheritFeedbackLineage(
  parent: Pick<FeedbackEntry, "id" | "origin" | "contribution">, relayedBy: string,
): FeedbackContribution | null {
  if (parent.contribution) {
    return { ...structuredClone(parent.contribution), relayed_by: [...(parent.contribution.relayed_by ?? []), relayedBy],
      derived_from: parent.contribution.derived_from ?? parent.id };
  }
  const legacy = feedbackLineageAuthority(parent);
  if (legacy.autonomous) return null;
  return {
    kind: "unresolved", source_ref: String(parent.origin), url: null, actor: null, association: null, observed_at: "",
    admission: { outcome: "unknown", reason: legacy.reason, receipt_key: "", policy_version: null },
    relayed_by: [relayedBy], derived_from: parent.id,
  };
}

export interface CaptureFeedbackOptions {
  raw: string;
  attachments?: string[];
  origin?: FeedbackOrigin;
  /** Explicit id, overriding the default random `fb-<epoch>-<hex>` id. Machine-origin intake passes a deterministic
   *  id, and an id whose entry exists returns it untouched, never rewriting a tracked entry (#11528). */
  id?: string;
  /** Passed verbatim to {@link landFeedback} after the write. A console route sets `stateRoot`: nothing
   *  lands here, the route stages the record with `queueFeedbackRecord` (W1-T5525), and the
   *  `submissionKey` guard also scans that queue (W1-T5628). A test injects a fake `gh`. */
  land?: LandFeedbackOpts;
  /** W1-T350: the four-section expansion of `raw`, already produced by the caller's own
   * preview→arm→confirm round trip before this capture ever runs. `undefined`/`null` leaves
   * the entry's `expansion` at `null`. */
  expansion?: FeedbackExpansion | null;
  /** W1-T2278: the id of the `grilling` entry this capture answers, ALREADY VALIDATED by the
   * caller (`buildSubmitFeedbackRoute`, panel-graph.ts) before this function ever runs — this
   * function does no such lookup itself. `undefined`/omitted leaves `reply_to: null`. */
  replyTo?: string;
  /** W1-T17969: recorded as {@link FeedbackEntry.corrects}; the caller has checked who wrote it and what it replaces. */
  corrects?: string;
  /** W1-T2496: the escalation thread id this capture answers, ALREADY VALIDATED by the caller
   * (`buildEscalationReplyRoute`, panel-actions.ts) before this function ever runs — mirroring
   * `replyTo` above. `undefined`/omitted leaves `thread_id: null`. */
  threadId?: string;
  /** W1-T397 test seam only — injectable `git`/`gh` for the home-repo self-check and upstream
   *  PR attempt. Real callers never set this. */
  upstream?: { git?: UpstreamGitExec; gh?: UpstreamGhExec };
  /** W1-T2302: a per-submission key minted by the CALLER that identifies ONE operator submit
   * action — never derived from `raw`. A repeat of an already-filed key returns that entry
   * UNTOUCHED ({@link findFeedbackBySubmissionKey}); `undefined` always files fresh. Why: the
   * reasoning against reusing `id` for dedup is archived in docs/forensics/feedback.md. */
  submissionKey?: string;
  /** W1-T7754: source input and explicit shadow context; derived entries preserve their parent. */
  contribution?: FeedbackContributionInput;
  admission?: FeedbackAdmissionContext;
  derivedFrom?: { entry: Pick<FeedbackEntry, "id" | "origin" | "contribution">; relayedBy: string };
  /** W1-T11104: the explicit wording correction, ALREADY BOUND to the native conversation by the
   *  caller (`bindConsoleCorrection`); this function verifies nothing about it. */
  consoleCorrection?: ConsoleCorrection;
}

/** Find an existing feedback entry by its console-minted `submission_key` (W1-T2302) —
 * {@link captureFeedback}'s never-clobber guard. `null` when nothing carries this key. A linear
 * scan over {@link listFeedback} and, given `stateRoot`, its landing queue — no second index. */
export function findFeedbackBySubmissionKey(root: string, key: string, stateRoot?: string): FeedbackEntry | null {
  const queued = stateRoot === undefined ? [] : ([...readQueuedFeedbackRecords(stateRoot).values()] as unknown as FeedbackEntry[]);
  return [...listFeedback(root), ...queued].find((e) => e.submission_key === key) ?? null;
}

/** Capture locally before best-effort landing (W1-T243) and upstreaming to a configured home
 * (W1-T397). Local writes/attachments need no network; later publication can use the network.
 * Landing/upstream failures never discard the local entry. See docs/forensics/feedback.md. */
export function captureFeedback(root: string, opts: CaptureFeedbackOptions): FeedbackEntry {
  const existing = runStepsSync(existingCaptureSteps(root, opts, opts.land?.stateRoot, false, SYNC_CAPTURE_IO));
  if (existing) return existing;
  const home = feedbackCaptureHome(root, opts.land ?? {});
  const entry = writeCapture(home.root, opts);
  const publication = capturePublication(opts);
  try {
    landFeedback(home.root, { ...home.land, ...(publication === undefined ? {} : { publication }) });
  } catch {
    // landFeedback already swallows its own failures — a defensive second layer only.
  }
  return runStepsSync(upstreamCaptureSteps(root, entry, opts, publication, SYNC_CAPTURE_IO, home.root));
}

/** {@link stageFeedbackCapture}'s answer: `queued` is false for an existing entry (nothing written) or an unstaged copy. */
export interface StagedFeedbackCapture {
  entry: FeedbackEntry;
  queued: boolean;
  error?: string;
}

interface StagedFeedbackCaptureOptions extends Omit<CaptureFeedbackOptions, "land"> {
  reviewFollowUpRepository?: FeedbackEntry["review_follow_up_repository"];
}

/** W1-T9615: {@link captureFeedback} for a DAEMON-LOOP caller: written and upstreamed as before, then MOVED into W1-T5460's
 *  landing queue under `stateRoot` for the per-poll async sweep, so the sync plan-PR preflight never runs on the loop. A
 *  queued id is returned untouched. Unstaged (no `stateRoot`, or a failed move), the checkout copy waits for that sweep. */
export function stageFeedbackCapture(root: string, stateRoot: string | undefined, opts: StagedFeedbackCaptureOptions): StagedFeedbackCapture {
  return runStepsSync(stageFeedbackCaptureSteps(root, stateRoot, opts, SYNC_CAPTURE_IO));
}

/** W1-T13183: {@link stageFeedbackCapture} with its git and gh awaited: the landed-entry read and any upstream
 *  filing no longer hold the daemon loop. */
export function stageFeedbackCaptureAsync(root: string, stateRoot: string | undefined, opts: StagedFeedbackCaptureOptions): Promise<StagedFeedbackCapture> {
  return runStepsAsync(stageFeedbackCaptureSteps(root, stateRoot, opts, ASYNC_CAPTURE_IO));
}

function* stageFeedbackCaptureSteps(
  root: string, stateRoot: string | undefined, opts: StagedFeedbackCaptureOptions, io: CaptureIo,
): Steps<StagedFeedbackCapture> {
  const existing = yield* existingCaptureSteps(root, opts, stateRoot, true, io);
  if (existing) return { entry: existing, queued: false };
  if (typeof opts.reviewFollowUpRepository === "string") {
    if (stateRoot === undefined) throw new FeedbackError("private review follow-ups require the landing queue");
    const entry = buildCapture(root, opts, opts.reviewFollowUpRepository);
    const staged = queueFeedbackLanding(stateRoot, feedbackEntryRepoPath(entry.id), stringifyYaml(entry));
    return { entry, queued: staged.queued !== undefined, ...(staged.error === undefined ? {} : { error: staged.error }) };
  }
  const entry = yield* upstreamCaptureSteps(root, writeCapture(root, opts, opts.reviewFollowUpRepository), opts, capturePublication(opts), io);
  if (stateRoot === undefined) return { entry, queued: false };
  const staged = queueFeedbackRecord(root, feedbackEntryRepoPath(entry.id), stateRoot);
  return staged.queued ? { entry, queued: true } : { entry, queued: false, error: staged.error ?? "the record was not queued" };
}

/** W1-T9615: true when entry `id` is in the checkout or waits in `stateRoot`'s landing queue — a staging caller's dedup read. */
export function feedbackCaptured(root: string, id: string, stateRoot?: string): boolean {
  return feedbackHeld(root, id) || (stateRoot !== undefined && existsSync(join(queuedFeedbackDir(stateRoot), `${id}.yaml`)));
}

/** The entry a capture of `opts` already has: by submission key, then the checkout, the queue (`queuedIds`) and origin/main. */
function* existingCaptureSteps(
  root: string, opts: CaptureFeedbackOptions, stateRoot: string | undefined, queuedIds: boolean, io: CaptureIo,
): Steps<FeedbackEntry | null> {
  if (opts.submissionKey) {
    const existing = findFeedbackBySubmissionKey(root, opts.submissionKey, stateRoot);
    if (existing) return existing;
  }
  if (opts.id === undefined) return null;
  const id = opts.id;
  if (feedbackHeld(root, id)) return readFeedbackEntry(root, id);
  if (queuedIds && stateRoot !== undefined) {
    const queued = readQueuedFeedbackRecords(stateRoot).get(feedbackEntryRepoPath(opts.id));
    if (queued) return queued as unknown as FeedbackEntry;
  }
  return yield* readLandedFeedbackEntrySteps(root, opts.id, opts.upstream?.git ?? io.git(root), io);
}

function writeCapture(root: string, opts: CaptureFeedbackOptions, publicFollowUp?: null): FeedbackEntry {
  const entry = buildCapture(root, opts, publicFollowUp);
  mkdirSync(feedbackDir(root), { recursive: true });
  writeFileSync(feedbackEntryPath(root, entry.id), stringifyYaml(entry));
  observeFeedbackAdmission(entry, opts.admission, "capture");
  return entry;
}

function buildCapture(root: string, opts: CaptureFeedbackOptions, repository?: string | null): FeedbackEntry {
  const raw = opts.raw.trim();
  if (!raw) throw new FeedbackError("feedback text must not be empty");
  const origin = opts.origin ?? "cli";
  if (!isValidFeedbackOrigin(origin)) {
    throw new FeedbackError(
      `invalid origin "${origin}" — must be one of ${FEEDBACK_ORIGINS.join(", ")}, "issue#<n>" (machine-origin, W1-T57), ` +
        `"alert#<source>-<id>" (machine-origin, W1-T56), or "repair#<surface>" (machine-origin, W1-T905)`,
    );
  }
  const id = opts.id ?? generateFeedbackId();
  const attachments = resolveAttachments(root, id, opts.attachments ?? []);
  const contribution = opts.derivedFrom !== undefined
    ? inheritFeedbackLineage(opts.derivedFrom.entry, opts.derivedFrom.relayedBy)
    : opts.admission?.mode === "shadow" && opts.contribution !== undefined
      ? admitFeedbackContribution(opts.contribution, opts.admission) : null;
  return {
    id,
    ...(repository === undefined ? {} : { review_follow_up_repository: repository }),
    ts: new Date().toISOString(),
    raw,
    attachments,
    origin,
    status: "new",
    reply_to: opts.replyTo ?? null,
    proposal_pr: null,
    summary: null,
    expansion: opts.expansion ?? null,
    submission_key: opts.submissionKey ?? null,
    ...(opts.corrects === undefined ? {} : { corrects: opts.corrects }),
    thread_id: opts.threadId ?? null,
    ...(contribution === null ? {} : { contribution }),
    ...(opts.consoleCorrection === undefined ? {} : { console_correction: opts.consoleCorrection }),
  };
}

function capturePublication(opts: CaptureFeedbackOptions): FeedbackPublicationContext | undefined {
  return opts.admission?.mode === "shadow" ? { mode: "shadow" as const, record: opts.admission.record ?? (() => {}) } : undefined;
}

/** The W1-T397 upstream step: a configured home repo other than this one gets a PR, recorded on the entry. */
function* upstreamCaptureSteps(
  root: string, captured: FeedbackEntry, opts: CaptureFeedbackOptions, publication: FeedbackPublicationContext | undefined, io: CaptureIo, entryRoot = root,
): Steps<FeedbackEntry> {
  let entry = captured;
  const id = entry.id;
  try {
    const home = loadHomeRepoPointer(root);
    if (home) {
      const git = opts.upstream?.git ?? io.git(root);
      const current = yield* resolveCurrentRepoFromGitSteps(git);
      if (!isUpstreamSelfTarget(current, home)) {
        observeFeedbackAdmission(entry, opts.admission, "upstream-capture");
        const gh = opts.upstream?.gh ?? io.gh();
        const { prUrl, error } = yield* openUpstreamFeedbackPrSteps(home, id, stringifyYaml(entry), gh,
          publication === undefined ? undefined : { context: publication, contribution: entry.contribution });
        entry = {
          ...entry,
          upstream: prUrl
            ? { home: `${home.owner}/${home.repo}`, status: "landed", pr_url: prUrl }
            : { home: `${home.owner}/${home.repo}`, status: "unreachable", error: error ?? "unknown error" },
        };
        writeFileSync(feedbackEntryPath(entryRoot, id), stringifyYaml(entry));
      }
    }
  } catch (e) {
    // Same failure class as an unreachable home repo — the entry is already captured locally.
    entry = { ...entry, upstream: { home: "unknown", status: "unreachable", error: String((e as Error)?.message ?? e) } };
    writeFileSync(feedbackEntryPath(entryRoot, id), stringifyYaml(entry));
  }
  return entry;
}

// ── Read / lifecycle ─────────────────────────────────────────────────────────

function feedbackEntryFrom(parsed: unknown, id: string): FeedbackEntry {
  if (typeof parsed !== "object" || parsed === null) return parsed as FeedbackEntry;
  const attachments = (parsed as { attachments?: unknown }).attachments;
  if (attachments === undefined || attachments === null) return { ...(parsed as FeedbackEntry), attachments: [] };
  if (!Array.isArray(attachments)) throw new FeedbackError(`feedback entry "${id}" has a non-list attachments value`);
  return parsed as FeedbackEntry;
}

export function readFeedbackEntry(root: string, id: string): FeedbackEntry {
  return feedbackEntryFrom(parseYaml(readFeedbackRecordText(root, id)), id);
}

/** W1-T17973: the stored bytes {@link readFeedbackEntry} parses. */
export function readFeedbackRecordText(root: string, id: string): string {
  const roots = hostFeedbackRoots(root);
  const looked = roots.map((r) => feedbackEntryPath(r, id));
  const held: Array<{ path: string; text: string }> = [];
  if (existsSync(looked[0]!)) held.push({ path: looked[0]!, text: readFileSync(looked[0]!, "utf8") });
  const ops = roots[1] === undefined ? undefined : opsFeedbackEntry(roots[1], id);
  if (ops !== undefined) held.push(ops);
  if (held.length === 0) throw new FeedbackError(`no feedback entry "${id}" (looked in ${looked.join(" and ")})`);
  if (held.length === 2) assertOneFeedbackCopy(id, held[0]!, held[1]!);
  return held[0]!.text;
}

/** W1-T17896: the entries a reply answers, nearest first, and the first id no root holds. */
export interface FeedbackReplyChain {
  ancestors: FeedbackEntry[];
  /** The `reply_to` id that neither root holds; the chain ends there. */
  missing?: string;
}

/** W1-T17896: follow `reply_to` from `entry` to the item that opened the exchange, reading each id from the root that
 *  holds it. An id met twice ends the walk. A held entry that cannot be read throws, as {@link readFeedbackEntry} does. */
export function readFeedbackReplyChain(root: string, entry: Pick<FeedbackEntry, "id" | "reply_to">): FeedbackReplyChain {
  const ancestors: FeedbackEntry[] = [];
  const seen = new Set([entry.id]);
  let next = entry.reply_to;
  while (typeof next === "string" && next !== "" && !seen.has(next)) {
    if (!feedbackHeld(root, next)) return { ancestors, missing: next };
    seen.add(next);
    const ancestor = readFeedbackEntry(root, next);
    ancestors.push(ancestor);
    next = ancestor.reply_to;
  }
  return { ancestors };
}

/** W1-T13334: the text and the parse of each feedback file, by directory and file name, kept while the file's stat
 *  identity (dev, ino, size, mtimeNs, ctimeNs) is the same. Only a file that parsed is kept. */
const keptFeedbackFiles = new Map<string, Map<string, { identity: string; text: string; entry: FeedbackEntry }>>();
/** A file is kept only when its last change is this old. A file system stamps a change with a clock that ticks (10 ms
 *  on Linux, up to 2 s elsewhere), so a second write of the same size inside one tick would leave the identity equal. */
const FEEDBACK_FILE_SETTLE_MS = 2_000;

function feedbackFileStat(path: string, nowMs: number): { identity: string; settled: boolean } {
  const st = statSync(path, { bigint: true });
  const lastChangeMs = Number(st.mtimeMs > st.ctimeMs ? st.mtimeMs : st.ctimeMs);
  return { identity: [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":"), settled: nowMs - lastChangeMs >= FEEDBACK_FILE_SETTLE_MS };
}

/** List every captured entry of both roots, oldest first (id is Date.now()-prefixed, so filename sort = capture order).
 *  W1-T13334: a file is read and parsed again only when it is new or its stat identity changed. The stat comes before
 *  the read, so no answer is older than the file. Each call returns its own copy of each entry its filters keep. */
export function listFeedback(root: string, opts: { status?: FeedbackStatus; origin?: string } = {}): FeedbackEntry[] {
  const files = new Map<string, { path: string; text: string; dir: string; identity: string; settled: boolean }>();
  const nowMs = systemClock.now();
  const roots = hostFeedbackRoots(root);
  for (const r of roots) {
    const dir = feedbackDir(r);
    if (r === roots[1]) {
      listOpsFeedback(r, files);
      continue;
    }
    if (!existsSync(dir)) {
      keptFeedbackFiles.delete(dir);
      continue;
    }
    const names = new Set(readdirSync(dir).filter((name) => name.endsWith(".yaml")));
    const kept = keptFeedbackFiles.get(dir);
    // A file that is gone is dropped.
    for (const name of kept?.keys() ?? []) if (!names.has(name)) kept!.delete(name);
    for (const f of names) {
      const path = join(dir, f);
      const stat = feedbackFileStat(path, nowMs);
      const same = kept?.get(f)?.identity === stat.identity ? kept.get(f) : undefined;
      const copy = { path, dir, ...stat, text: same ? same.text : readFileSync(path, "utf8") };
      const held = files.get(f);
      if (held === undefined) files.set(f, copy);
      // The two-root check runs on every call, over kept and fresh text alike.
      else assertOneFeedbackCopy(f.replace(/\.yaml$/, ""), held, copy);
    }
  }
  const wanted = (e: FeedbackEntry): boolean =>
    (!opts.status || e.status === opts.status) && (opts.origin === undefined || e.origin === opts.origin);
  return [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([f, copy]) => {
    const kept = keptFeedbackFiles.get(copy.dir)?.get(f);
    if (kept?.identity === copy.identity) return wanted(kept.entry) ? [structuredClone(kept.entry)] : [];
    // A parse that throws keeps nothing, so the next call reads the file and throws again.
    const entry = feedbackEntryFrom(parseYaml(copy.text), f.replace(/\.yaml$/, ""));
    if (copy.settled) {
      const dirKept = keptFeedbackFiles.get(copy.dir) ?? new Map();
      keptFeedbackFiles.set(copy.dir, dirKept.set(f, { identity: copy.identity, text: copy.text, entry }));
    }
    return wanted(entry) ? [structuredClone(entry)] : [];
  });
}

/** W1-T14617: the destination root's half of {@link listFeedback}, by the ops-main rule. A blob id, or an untracked
 *  file's own text, is the kept identity, so a changed main is read again. */
function listOpsFeedback(opsRoot: string, files: Map<string, { path: string; text: string; dir: string; identity: string; settled: boolean }>): void {
  const dir = feedbackDir(opsRoot);
  const listed = opsFeedbackFiles(opsRoot, { dir: relative(opsRoot, dir).split(sep).join("/"), match: (name) => name.endsWith(".yaml") });
  const names = new Map([...listed].map(([rel, file]) => [rel.slice(rel.lastIndexOf("/") + 1), file]));
  const kept = keptFeedbackFiles.get(dir);
  for (const name of kept?.keys() ?? []) if (!names.has(name)) kept!.delete(name);
  for (const [f, file] of names) {
    const path = file.source === "main" ? `${opsRoot} origin/main:${relative(opsRoot, join(dir, f)).split(sep).join("/")}` : join(dir, f);
    const copy = { path, dir, identity: file.oid === undefined ? `untracked:${file.text}` : `blob:${file.oid}`, settled: true, text: file.text };
    const held = files.get(f);
    if (held === undefined) files.set(f, copy);
    else assertOneFeedbackCopy(f.replace(/\.yaml$/, ""), held, copy);
  }
}

/** A private, already-read canonical parent for an unchanged older capture. This is source
 * evidence for the existing reply writer, never authority supplied by an HTTP client. */
export interface CanonicalGrillContinuation {
  root: string;
  inboxRoot: string;
  pendingFingerprint: string;
  canonicalFingerprint: string;
  canonical: FeedbackEntry;
}

/** W1-T10789: permit only the demonstrated new -> canonical grilling precedence. Compare
 * every captured field, including unknown lineage fields; only the four existing lifecycle
 * fields may differ. A newer queued decision is never a candidate for this continuation. */
export function qualifyCanonicalGrillContinuation(
  root: string,
  inboxRoot: string,
  id: string,
  pending: Record<string, unknown> | undefined,
  canonical: unknown,
): CanonicalGrillContinuation | undefined {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  const captured = (value: unknown): value is Record<string, unknown> => record(value)
    && value.id === id && typeof value.ts === "string" && Number.isFinite(Date.parse(value.ts))
    && typeof value.raw === "string" && typeof value.origin === "string"
    && Array.isArray(value.attachments) && value.attachments.every(a => typeof a === "string");
  if (!captured(pending) || !captured(canonical) || pending.status !== "new" || canonical.status !== "grilling"
    || pending.answered_by != null || canonical.answered_by != null
    || pending.proposal_pr != null || pending.summary != null) return undefined;
  const immutable = ({ status: _status, proposal_pr: _proposal, summary: _summary,
    answered_by: _answer, ...rest }: Record<string, unknown>) => rest;
  if (!isDeepStrictEqual(immutable(pending), immutable(canonical))) return undefined;
  // Both values came from YAML. Refuse non-JSON values rather than silently losing metadata
  // when copying the captured evidence (cycles, NaN, undefined properties, dates, etc.).
  const pendingJson = JSON.stringify(pending), canonicalJson = JSON.stringify(canonical);
  if (pendingJson.length > 128 * 1024 || canonicalJson.length > 128 * 1024) return undefined;
  const copied = JSON.parse(canonicalJson);
  if (!isDeepStrictEqual(JSON.parse(pendingJson), pending) || !isDeepStrictEqual(copied, canonical)) return undefined;
  return { root: resolve(root), inboxRoot: resolve(inboxRoot),
    pendingFingerprint: createHash("sha256").update(pendingJson).digest("hex"),
    canonicalFingerprint: createHash("sha256").update(canonicalJson).digest("hex"), canonical: copied as FeedbackEntry };
}

const SETTLED_REASON_CHARS = 400;

function settledReasonLine(reason: string): string {
  const line = reason.replace(/\s+/g, " ").trim();
  return line.length <= SETTLED_REASON_CHARS ? line : `${line.slice(0, SETTLED_REASON_CHARS - 1)}…`;
}

/** W1-T17970: how the answer to a grilled entry ended. */
export interface FeedbackSettlement {
  /** Every reply from the first answer to the settled one, oldest first. */
  replies: FeedbackEntry[];
  settled: FeedbackEntry;
}

/** W1-T17969: the newest entry that replaces the answer `id`, or undefined when none does. */
export function readFeedbackCorrection(entries: readonly FeedbackEntry[], id: string): FeedbackEntry | undefined {
  return entries.findLast((e) => e.corrects === id && e.id !== id);
}

/** W1-T17970: follow `answered_by` from the grilled entry `id` to the reply that triage settled. `undefined` while no
 *  answer is recorded, while the newest reply still waits (`new`, `grilling`), and when a reply is in no catalog this
 *  host reads. `answered` alone settles nothing: it says only that a reply arrived (W1-T17896). A reply that corrects an
 *  answer (W1-T17969) takes that answer's place, whatever became of the answer. */
export function readFeedbackSettlement(root: string, id: string, listed?: () => readonly FeedbackEntry[]): FeedbackSettlement | undefined {
  if (!feedbackHeld(root, id)) return undefined;
  const replies: FeedbackEntry[] = [];
  const seen = new Set([id]);
  let at = readFeedbackEntry(root, id);
  if (at.status !== "answered" && at.status !== "grilling") return undefined;
  const entries = (listed ?? (() => listFeedback(root)))();
  for (;;) {
    const next = readFeedbackCorrection(entries, at.id)?.id ?? (at.status === "answered" ? at.answered_by : undefined);
    if (next === undefined) break;
    if (typeof next !== "string" || next === "" || seen.has(next) || !feedbackHeld(root, next)) return undefined;
    seen.add(next);
    at = readFeedbackEntry(root, next);
    replies.push(at);
  }
  const ended = at.status === "rejected" || at.status === "accepted" || at.status === "proposed";
  return replies.length > 0 && ended ? { replies, settled: at } : undefined;
}

export interface FeedbackStatusOptions {
  proposalPr?: string;
  land?: LandFeedbackOpts;
  summary?: DecisionSummary | null;
  /** W1-T2278: the id of the entry that just answered THIS one — set ONLY by
   * `buildSubmitFeedbackRoute` in the same call that moves a `grilling` target to
   * `status: "answered"`. `undefined` leaves whatever this entry already had. */
  answeredBy?: string | null;
  /** W1-T17970: recorded as {@link FeedbackEntry.settled_reason}. `undefined` leaves the entry's bytes as they were. */
  settledReason?: string;
  /** Internal W1-T10789 continuation only. Its caller rechecks the pending capture immediately
   * before creating the reply; this carries the complete canonical metadata into that same writer. */
  canonicalBase?: FeedbackEntry;
  /** W1-T17902: the answer to a task draft, over the entry as the plan destination's main holds it. */
  draft?: { entry: FeedbackEntry; outcome: string };
}

/** The updated entry, its bytes and the checkout that holds it. Writes nothing. */
function feedbackStatusWrite(root: string, id: string, status: FeedbackStatus, opts: FeedbackStatusOptions) {
  if (!(FEEDBACK_STATUSES as readonly string[]).includes(status)) {
    throw new FeedbackError(`invalid status "${status}" — must be one of ${FEEDBACK_STATUSES.join(", ")}`);
  }
  // W1-T5628: a queued record is newer than the checkout, and a console capture exists only there.
  const queued = opts.land?.stateRoot === undefined ? undefined : readQueuedFeedbackRecords(opts.land.stateRoot).get(feedbackEntryRepoPath(id));
  if (opts.canonicalBase !== undefined && (opts.canonicalBase.id !== id
    || opts.canonicalBase.status !== "grilling" || status !== "answered" || opts.land?.stateRoot === undefined)) {
    throw new FeedbackError("canonical reply parent must name this grilling entry and its queued answered transition");
  }
  const entry = opts.canonicalBase ?? opts.draft?.entry ?? (queued as unknown as FeedbackEntry | undefined) ?? readFeedbackEntry(root, id);
  const updated: FeedbackEntry = {
    ...entry,
    status,
    proposal_pr: opts.proposalPr ?? entry.proposal_pr ?? null,
    // W1-T313: `summary` is set ONLY when THIS caller passed one — `undefined` means "leave
    // whatever this entry already had", so every pre-W1-T313 caller keeps writing
    // byte-identical entries. A caller that DOES pass one ({@link proposeFeedbackWithSummary},
    // below) overwrites unconditionally, including with `null` (a fail-open summarizer result).
    summary: opts.summary !== undefined ? opts.summary : (entry.summary ?? null),
    answered_by: opts.answeredBy !== undefined ? opts.answeredBy : (entry.answered_by ?? null),
    ...(opts.settledReason === undefined ? {} : { settled_reason: settledReasonLine(opts.settledReason) }),
    ...(opts.draft === undefined ? {} : { draft_outcome: opts.draft.outcome }),
  };
  const content = stringifyYaml(updated);
  // W1-T12203: a queued write waits for the daemon sweep, which lands it where the record is held.
  const home = opts.land?.stateRoot === undefined ? feedbackRecordHome(root, id) : { root };
  const land = opts.land === undefined || home.destination === undefined ? opts.land : planDestinationLandingOpts(opts.land, home.destination);
  return { updated, content, root: home.root, land };
}

/** Move a feedback entry to a new lifecycle status (the write primitive `rmd triage`, W1-T41,
 * and the gate use). Rejects an unknown status; leaves which transition is legal to the caller.
 *
 * `opts.land`, when passed, routes the write through {@link landFeedbackStatusContent}
 * (W1-T191) instead of a normal local write, because `id`'s entry is already tracked in git —
 * a plain write here would dirty the checkout. OPT-IN: `rmd triage` writes locally and commits
 * for real; the console's `POST /v1/feedback/decision` route is the one `{ land: {} }` caller.
 * Why: the dirty-checkout defect is archived in docs/forensics/feedback.md. */
export function setFeedbackStatus(root: string, id: string, status: FeedbackStatus, opts: FeedbackStatusOptions = {}): FeedbackEntry {
  const write = feedbackStatusWrite(root, id, status, opts);
  if (write.land) {
    try {
      landFeedbackStatusContent(write.root, feedbackEntryRelPath(write.root, id), write.content, write.land);
    } catch {
      // landFeedbackStatusContent already swallows its own failures — defensive layer only.
    }
  } else {
    writeFileSync(feedbackEntryPath(write.root, id), write.content);
  }
  return write.updated;
}

/** W1-T9736: {@link setFeedbackStatus} for a daemon lane: the landing and its plan-PR preflight are awaited. */
export async function setFeedbackStatusAsync(
  root: string, id: string, status: FeedbackStatus, opts: FeedbackStatusOptions = {},
): Promise<FeedbackEntry> {
  const write = feedbackStatusWrite(root, id, status, opts);
  if (write.land) {
    const { planPrPreflight, ...land } = write.land;
    try {
      await landFeedbackStatusContentAsync(write.root, feedbackEntryRelPath(write.root, id), write.content,
        { ...land, ...(planPrPreflight === undefined ? {} : { planPrPreflight: async (sha, pr) => planPrPreflight(sha, pr) }) });
    } catch {
      // The landing reports its own failures — the same defensive layer as the inline write.
    }
  } else {
    writeFileSync(feedbackEntryPath(write.root, id), write.content);
  }
  return write.updated;
}

/** W1-T9736: {@link setFeedbackStatus} for a synchronous daemon-loop caller: the bytes go to the landing queue under
 *  `land.stateRoot`, or to the checkout when there is no `land`. It lands nothing itself. */
export function stageFeedbackStatus(
  root: string, id: string, status: FeedbackStatus,
  opts: Omit<FeedbackStatusOptions, "land"> & { land?: { stateRoot: string; basis?: string } } = {},
): FeedbackEntry {
  const write = feedbackStatusWrite(root, id, status, opts);
  if (opts.land) queueFeedbackLanding(opts.land.stateRoot, feedbackEntryRelPath(write.root, id), write.content, opts.land.basis);
  else writeFileSync(feedbackEntryPath(write.root, id), write.content);
  return write.updated;
}

/** `rmd triage`'s creation-time write for a proposal (W1-T313): asks `deps.summarize` for a
 * decision card once (fail-open, never throws), and writes both the `proposed` transition and
 * the resulting summary in the SAME {@link setFeedbackStatus} call, so a proposal never exists
 * half-written. */
export async function proposeFeedbackWithSummary(
  root: string,
  id: string,
  deps: SummarizeDeps,
  opts: { proposalPr?: string; land?: LandFeedbackOpts } = {},
): Promise<FeedbackEntry> {
  const entry = readFeedbackEntry(root, id);
  const summary = await summarizeFeedbackProposal(entry, deps);
  return setFeedbackStatusAsync(root, id, "proposed", { ...opts, summary });
}
