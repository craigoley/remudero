/**
 * lib/issue-revalidation-garden.ts — the issue-revalidation garden (W1-T8864).
 *
 * THE GAP THIS CLOSES. The escalation reconciler (`runEscalationReconcile`, lib/sweep.ts) closes an
 * issue only when its task or PR referent went terminal, so issues with no referent, and hand-filed ones,
 * were never read again (measured in W1-T8864's rationale). This garden reads EVERY open issue, asks "is
 * the condition still true?" of CURRENT evidence for its class, and records one verdict per issue:
 *   resolved        positive evidence the condition is gone (a citation is required)
 *   still-true      the condition holds now
 *   convert-to-task the issue names work no plan task owns
 *   unknown         the evidence could not be read, or does not decide it
 *
 * `issueRevalidation.mode` (plan/policy.yaml) controls writes. Every verdict and its proposed action
 * is ledgered as {@link ISSUE_REVALIDATION_VERDICT_STEP} in both shadow and act mode.
 * On a managed daemon, act permits its own no-start recovery while the rest of its pass runs in shadow.
 *
 * GUARDRAILS, held in both modes so the shadow table shows exactly what act would do:
 *   - only a `resolved` verdict with a citation can close an issue;
 *   - a MANUAL capacity decision or an open GRILL is never closed (a still-true refresh at most);
 *   - an issue whose newest operator comment is newer than the newest bot comment is never touched (a
 *     comment an agent session signed is not the operator's, whichever account posted it);
 *   - at most `maxClosesPerPass` closes a pass; an unknown or unreadable probe always keeps the issue.
 * Each producer closing its own issue on recovery is W1-T8866's; this garden is the backstop for the
 * residue no producer owns.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseYaml } from "yaml";
import { attemptAssignmentJoin, benchmarkEvidenceLedgerPath, benchmarkNonDispatchSpawn, benchmarkWorkerAttemptResources, withReceiptIdentity } from "./benchmark-run.js";
import { loadConfig, type Config, type WorkerProviderId } from "./config.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import {
  escalationBodyInLegacyOrder, escalationHeadSha, escalationIssueRepository, ghIssueGatewayAsync, hostEscalationDestination, issueUrlRepository, pooledIssueIsCodeRepositorys, prReferentFromIssueText, recordsAnotherCodeRepository, splitConcatenatedJsonPages,
  type AsyncIssueGateway,
} from "./escalate.js";
import { feedbackCaptured, listFeedback, readFeedbackSettlement, stageFeedbackCapture, type FeedbackEntry, type FeedbackSettlement } from "./feedback.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { overseerStatePath } from "./gardener-overseer.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { ghTextAsync } from "./github-transport.js";
import { issueFeedbackId, renderIssueRaw } from "./issues-intake.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { appendLedger, heldDispatchRunStarts } from "./ledger.js";
import type { Mount } from "./mounts.js";
import { installPolicyPath } from "./policy.js";
import { stalledStageIssueIdentity } from "./stage-stall-identity.js";
import type { spawnWorker, SpawnWorkerArgs, WorkerResult } from "./worker.js";
import { ProviderCapacityBlockedError } from "./worker-provider.js";
import { hostWorktreeGit } from "./worktree-git.js";

export const ISSUE_REVALIDATION_VERDICT_STEP = "issue_revalidation.verdict";
export const ISSUE_REVALIDATION_PASS_STEP = "issue_revalidation.pass";
export const ISSUE_REVALIDATION_FAILED_STEP = "issue_revalidation.failed";
export const ISSUE_REVALIDATION_ACTION_FAILED_STEP = "issue_revalidation.action_failed";
export const JUDGE_FALLBACK_STEP = "judge.fallback";

/** The garden's timer floor: one pass an hour at most, slower while passes find nothing new. */
export const ISSUE_REVALIDATION_MIN_INTERVAL_MS = 60 * 60 * 1000;
/** A still-true issue gets a dated refresh comment at most this often. */
export const STILL_TRUE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** PRIMARY CONTROL: model judgements per pass. Each is a spawn, so a large backlog drains over several
 *  passes instead of spending an unbounded number of spawns in one; a healthy backlog is that large. */
export const MAX_ISSUE_REVALIDATION_JUDGES_PER_PASS = 10;
/** PRIMARY CONTROL: an escalation opened or re-observed by the fleet this recently is live, whatever the
 *  judge says (W1-T9181: #10269 was re-observed 4 h before a pass judged it resolved). The same 48 h the
 *  evidence pack's ledger counts cover. */
export const ISSUE_REVALIDATION_REOBSERVED_WINDOW_MS = 48 * 60 * 60 * 1000;
/** A dotted ledger step name, hyphens kept (`ci-friction.garden_filing_failed`), never one continuing a
 *  path or a longer word (a shard path's `tasks.d`). W1-T9181. */
const LEDGER_STEP_NAME = /(?<![\w./-])([a-z][a-z0-9_-]*\.[a-z_]+(?:\.[a-z_]+)?)(?![\w/-])/g;
const LEDGER_STEP_NAME_WHOLE = /^[a-z][a-z0-9_-]*\.[a-z_]+(?:\.[a-z_]+)?$/;
/** A READ-MODEL issue is resolved only on at least this many consecutive clean consistency runs. */
export const READ_MODEL_CLEAN_RUNS = 6;
/** The overseer's state must be at most this old for its liveness view to count as current. */
export const OVERSEER_STATE_FRESH_MS = 3 * 60 * 60 * 1000;

// ── Policy ───────────────────────────────────────────────────────────────────────────────────────

export type IssueRevalidationMode = "off" | "shadow" | "act";
export const ISSUE_REVALIDATION_MODES: readonly IssueRevalidationMode[] = ["off", "shadow", "act"];

export interface IssueRevalidationPolicy {
  mode: IssueRevalidationMode;
  maxClosesPerPass: number;
  /** The managed daemon may finish its own no-start recovery while its general issue pass runs in shadow. */
  closeRecoveredNoStartPages?: boolean;
  /** W1-T18958: the managed daemon may finish its own answered questions the same way: it alone recorded the answer.
   *  An answer known only from triage's settlement is none of its own, so that page stays a preview. */
  closeAnsweredQuestions?: boolean;
}

function mapping(path: string, raw: unknown): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`policy.yaml: '${path}' must be a mapping.`);
  }
  return raw as Record<string, unknown>;
}

/** Validate `issueRevalidation`. The mode accepts only "off", "shadow" or "act"; the close cap is an
 *  integer inside its own committed [min, max]. Anything else throws, so a typo never acts. */
export function parseIssueRevalidationPolicy(raw: unknown): IssueRevalidationPolicy {
  const block = mapping("issueRevalidation", raw);
  const modeRow = mapping("issueRevalidation.mode", block.mode);
  if (!ISSUE_REVALIDATION_MODES.includes(modeRow.value as IssueRevalidationMode)) {
    throw new Error(`policy.yaml: 'issueRevalidation.mode' accepts only "off", "shadow" or "act", got ${JSON.stringify(modeRow.value)}.`);
  }
  const capRow = mapping("issueRevalidation.maxClosesPerPass", block.maxClosesPerPass);
  const { value, min, max } = capRow;
  if (typeof value !== "number" || typeof min !== "number" || typeof max !== "number" ||
    ![value, min, max].every(Number.isInteger) || value < min || value > max) {
    throw new Error("policy.yaml: 'issueRevalidation.maxClosesPerPass' must be an integer inside integer [min, max].");
  }
  return { mode: modeRow.value as IssueRevalidationMode, maxClosesPerPass: value };
}

/** The shipped `issueRevalidation` block. Throws on an invalid block; the garden pass catches it. */
export function loadIssueRevalidationPolicy(path: string = installPolicyPath()): IssueRevalidationPolicy {
  const doc = mapping("policy.yaml", parseYaml(readFileSync(path, "utf8")));
  return parseIssueRevalidationPolicy(doc.issueRevalidation);
}

// ── Issues and their classes ─────────────────────────────────────────────────────────────────────

export interface RevalidationIssue {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: string[];
  createdAt: string;
  updatedAt: string;
}

export interface RevalidationComment {
  /** The comment's REST id; W1-T14014 matches it against the question store's `issue#<n>:comment:<id>` origins. */
  id?: number;
  authorLogin: string;
  authorType: string;
  authorAssociation: string;
  createdAt: string;
  /** W1-T13218: the comment's last edit; a rolling observation comment is edited, not re-posted. */
  updatedAt?: string;
  /** The comment's text; absent in fixtures that only test authorship. */
  body?: string;
}

/** REST `/issues?state=open` rows, pull requests dropped, labels and times kept. THROWS on a malformed
 *  payload, which the pass treats as "do nothing this pass", never as "nothing is open". */
export function parseOpenIssuesRest(raw: string): RevalidationIssue[] {
  const rows = splitConcatenatedJsonPages(raw).flatMap((chunk) => {
    const page = JSON.parse(chunk) as unknown;
    if (!Array.isArray(page)) throw new Error(`parseOpenIssuesRest: expected a JSON array page, got ${typeof page}`);
    return page as Array<Record<string, unknown>>;
  });
  return rows
    .filter((r) => r.pull_request === undefined)
    .map((r) => ({
      number: Number(r.number),
      url: String(r.html_url ?? ""),
      title: String(r.title ?? ""),
      body: String(r.body ?? ""),
      labels: Array.isArray(r.labels)
        ? r.labels.map((l) => (typeof l === "string" ? l : String((l as { name?: unknown })?.name ?? ""))).filter(Boolean)
        : [],
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? ""),
    }));
}

/** The REST argv for every open issue (no label filter), paginated. */
export function openIssuesRestArgs(owner: string, repo: string): string[] {
  return ["api", `repos/${owner}/${repo}/issues?state=open&per_page=100`, "--paginate"];
}

export type IssueClass =
  | "referent" | "liveness" | "read-model" | "memory-capacity" | "main-repair" | "live-edits" | "triage"
  | "clock-sweep" | "escalation" | "hand-filed";

/** The body in the fields-first order every reader here was written for (W1-T12041). */
function fieldsFirstBody(issue: Pick<RevalidationIssue, "body">): string {
  return escalationBodyInLegacyOrder(issue.body);
}

/** The `**Task:**` an escalation body names ({@link "./escalate.js".renderIssueBody}), if any. */
export function issueTaskId(issue: Pick<RevalidationIssue, "body">): string | undefined {
  return /^\*\*Task:\*\*\s*(\S+)\s*$/m.exec(fieldsFirstBody(issue))?.[1];
}

/** The `**Class:**` an escalation body names: MANUAL, GRILL, BLOCKED, HARD_STOP... */
export function issueEscalationClass(issue: Pick<RevalidationIssue, "body">): string | undefined {
  return /^\*\*Class:\*\*\s*(\S+)\s*$/m.exec(fieldsFirstBody(issue))?.[1];
}

/** The `**Cause:**` an escalation body names: stage-stall, review, ci, conflict... */
export function issueEscalationCause(issue: Pick<RevalidationIssue, "body">): string | undefined {
  return /^\*\*Cause:\*\*\s*(\S+)\s*$/m.exec(fieldsFirstBody(issue))?.[1];
}

/** Classify one issue. Producer classes are named by the task id their producer mints; an escalation
 *  with a plan-task or PR referent is the reconciler's shape; an issue with no `**Class:**` line was
 *  filed by hand. `hasReferent` is the reconciler's own derivation (plan task, `PR-<n>`, or a PR URL). */
export function classifyIssue(issue: RevalidationIssue, hasReferent: (issue: RevalidationIssue) => boolean): IssueClass {
  if (/^clock-sweep:/i.test(issue.title)) return "clock-sweep";
  const taskId = issueTaskId(issue) ?? "";
  if (/-gardener-liveness$/.test(taskId)) return "liveness";
  if (/^READ-MODEL-/.test(taskId)) return "read-model";
  if (/^MEMORY-CAPACITY-/.test(taskId)) return "memory-capacity";
  if (/^main-repair/i.test(taskId)) return "main-repair";
  if (/^LIVE-EDITS/i.test(taskId)) return "live-edits";
  if (issueEscalationClass(issue) === undefined) return "hand-filed";
  if (hasReferent(issue)) return "referent";
  if (/^TRIAGE-/.test(taskId)) return "triage";
  return "escalation";
}

// ── Verdicts and actions ─────────────────────────────────────────────────────────────────────────

export type RevalidationVerdictKind = "resolved" | "still-true" | "convert-to-task" | "unknown";

const ASSIGNMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IDENTITY_REASONS = new Set(["result-assignment-unreported", "assignment-not-observed", "assignment-conflict",
  "superseded-assignment", "provider-mismatch", "invalid-assignment", "fallback-assignment-unavailable",
  "receipt-build-failed", "legacy-text-only", "judge-unavailable", "not-applicable"] as const);
type IdentityReason = typeof IDENTITY_REASONS extends Set<infer T> ? T : never;
type JudgeIdentity = { identity_state: "observed"; selection_assignment_id: string } |
  { identity_state: "unavailable"; identity_unavailable_reason: IdentityReason };
export type IssueRevalidationJudgeText = (prompt: string, issueNumber: number, observe?: (identity: JudgeIdentity) => void) => Promise<string>;
type JudgeReceipt = JudgeIdentity & {
  version: 1;
  source: "model" | "legacy" | "deterministic" | "cached" | "unjudged" | "judge-unavailable";
  parser_state: "parsed" | "unparseable" | "not-observed";
  parsed_verdict?: RevalidationVerdictKind;
  evidence_state: "accepted" | "missing-citation" | "absence-only" | "not-assessed";
};
const unavailableIdentity = (reason: IdentityReason): JudgeIdentity => ({ identity_state: "unavailable", identity_unavailable_reason: reason });

function closedJudgeIdentity(value: JudgeIdentity): JudgeIdentity {
  if (value.identity_state === "observed" && ASSIGNMENT_ID.test(value.selection_assignment_id)) {
    return { identity_state: "observed", selection_assignment_id: value.selection_assignment_id };
  }
  return value.identity_state === "unavailable" && IDENTITY_REASONS.has(value.identity_unavailable_reason)
    ? unavailableIdentity(value.identity_unavailable_reason) : unavailableIdentity("receipt-build-failed");
}

function judgeReceipt(verdict: RevalidationVerdict, source: JudgeReceipt["source"]): JudgeReceipt {
  const empty = (reason: IdentityReason): JudgeReceipt => ({ version: 1, source,
    ...unavailableIdentity(reason), parser_state: "not-observed", evidence_state: "not-assessed" });
  if (source !== "model") return empty(source === "legacy" ? "legacy-text-only" : source === "judge-unavailable" ? "judge-unavailable" : "not-applicable");
  try {
    const receipt = verdict.judgeEvidence;
    if (receipt === undefined) { source = "legacy";return empty("legacy-text-only"); }
    if (receipt.version !== 1 || !["model", "legacy"].includes(receipt.source) ||
        !["parsed", "unparseable"].includes(receipt.parser_state) ||
        !["accepted", "missing-citation", "absence-only", "not-assessed"].includes(receipt.evidence_state) ||
        (receipt.parser_state === "parsed" && (!VERDICT_KINDS.has(receipt.parsed_verdict!) || receipt.evidence_state === "not-assessed")) ||
        (receipt.parser_state === "unparseable" && (receipt.parsed_verdict !== undefined || receipt.evidence_state !== "not-assessed")) ||
        (receipt.evidence_state === "missing-citation" && receipt.parsed_verdict !== "resolved") ||
        (receipt.evidence_state === "absence-only" && !["resolved", "still-true"].includes(receipt.parsed_verdict!))) return empty("receipt-build-failed");
    return { version: 1, source: receipt.source, ...(receipt.source === "legacy" ? unavailableIdentity("legacy-text-only") : closedJudgeIdentity(receipt)), parser_state: receipt.parser_state,
      ...(receipt.parser_state === "parsed" ? { parsed_verdict: receipt.parsed_verdict } : {}), evidence_state: receipt.evidence_state };
  } catch {
    // Damaged optional evidence is explicitly unavailable; the issue decision remains the caller's.
    return empty("receipt-build-failed");
  }
}

export interface RevalidationVerdict {
  verdict: RevalidationVerdictKind;
  reason: string;
  /** Required for `resolved`: the evidence a reader can check. A `resolved` without one is unknown. */
  citation?: string;
  judgeEvidence?: JudgeReceipt;
  /** A referent verdict's OPEN PR and its current head, read from the batched open-PR view the referent
   *  derivation already holds. Absent when the PR is not open or its head is unknown. */
  openPrHead?: { prNumber: number; sha: string };
  /** A referent verdict's PR when the same batched view reads it MERGED or CLOSED: no stage of it can
   *  still be stalled. Absent when the PR is open, unread, or not named. */
  terminalPr?: { prNumber: number; state: "merged" | "closed" };
  /** W1-T17970: triage's own words on why it settled the answer. Printed beside the citation and never part of it: a
   *  reason that says "no matching record" is not a measured absence. */
  settledBecause?: string;
}

export type RevalidationAction = "close" | "refresh" | "convert" | "keep";

/** Why a verdict's natural action was withheld, or `undefined` when nothing withheld it. */
export type RevalidationGuard =
  | "operator-owned-class" | "newer-operator-comment" | "no-citation" | "close-cap" | "refresh-not-due"
  | "comments-unread" | "absence-only-citation" | "condition-reobserved";

// ── Same-key duplicates (W1-T13221) ──────────────────────────────────────────────────────────────

/** Task keys several unrelated escalations share by design: a duplicate there is not a duplicate. */
const SHARED_LANE_TASK_KEYS = new Set(["daemon", "DAEMON", "PLAN-clarify", "PLAN-expand"]);
const FLEET_OPENED_FOOTER = "_Opened automatically by Remudero (MASTER-PLAN §4 escalation taxonomy)";

/** An escalation class's family: `BLOCKED-AMBIGUOUS` and `BLOCKED` are one question asked two ways. */
export function escalationClassFamily(escalationClass: string): string {
  return escalationClass.split("-")[0]!.toUpperCase();
}

/** The duplicate key of a fleet-opened escalation, or `undefined` when it never takes part: a GRILL, an
 *  issue a person opened (no fleet footer), one with no **Task:** or **Class:** line, or a shared lane key. */
export function duplicateEscalationKey(issue: Pick<RevalidationIssue, "url" | "body">): string | undefined {
  const taskId = issueTaskId(issue);
  const escalationClass = issueEscalationClass(issue);
  if (!taskId || !escalationClass || !fieldsFirstBody(issue).includes(FLEET_OPENED_FOOTER)) return undefined;
  if (escalationClassFamily(escalationClass) === "GRILL") return undefined;
  if (SHARED_LANE_TASK_KEYS.has(taskId) || taskId.startsWith("MODEL-CATALOG")) return undefined;
  const repo = /github\.com\/([^/]+\/[^/]+)\/issues\//i.exec(issue.url)?.[1]?.toLowerCase() ?? "";
  return `${repo}|${taskId}|${escalationClassFamily(escalationClass)}`;
}

/** When the fleet last saw this escalation's condition: its newest observation comment (by its last
 *  edit), else the issue's own creation — the same source {@link conditionReobserved} reads. */
export function lastObservedMs(issue: Pick<RevalidationIssue, "createdAt">, comments: readonly RevalidationComment[]): number {
  let newest = Date.parse(issue.createdAt);
  for (const c of comments) {
    if (!/observed the same condition/i.test(c.body ?? "")) continue;
    const at = Date.parse(c.updatedAt || c.createdAt);
    if (Number.isFinite(at) && !(at <= newest)) newest = at;
  }
  return newest;
}

/** For each duplicate group of two or more, the issue every other member is superseded by: the one
 *  observed most recently, else the newest. Returns superseded issue number -> kept issue. */
export function supersededDuplicates(
  issues: readonly RevalidationIssue[], observedMs: (issue: RevalidationIssue) => number,
): Map<number, RevalidationIssue> {
  const groups = new Map<string, RevalidationIssue[]>();
  for (const issue of issues) {
    const key = duplicateEscalationKey(issue);
    if (key !== undefined) groups.set(key, [...(groups.get(key) ?? []), issue]);
  }
  const out = new Map<number, RevalidationIssue>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const rank = (i: RevalidationIssue) => { const at = observedMs(i); return Number.isFinite(at) ? at : -Infinity; };
    const kept = [...members].sort((a, b) => rank(b) - rank(a) || b.number - a.number)[0]!;
    for (const m of members) if (m.number !== kept.number) out.set(m.number, kept);
  }
  return out;
}

function supersededComment(kept: RevalidationIssue, issue: RevalidationIssue): string {
  return [
    `Closed as not planned by the issue-revalidation garden (W1-T13221): superseded by ${kept.url}.`,
    "",
    `**Evidence:** ${kept.url} is open with the same **Task:** ${issueTaskId(issue)} and class family ${escalationClassFamily(issueEscalationClass(issue) ?? "")}, and the fleet observed its condition more recently.`,
    "**Why:** one open issue per task key keeps the question in one place.",
    "",
    "_Reopen this issue if it asks a different question than the kept one._",
  ].join("\n");
}

export interface PriorVerdict {
  verdict: RevalidationVerdictKind;
  at: string;
  /** The issue's `updatedAt` the verdict was reached on: an unchanged issue is not judged again. */
  issueUpdatedAt?: string;
  action?: RevalidationAction;
  /** Whether that row's action was performed (act mode) rather than only recorded (shadow). */
  acted?: boolean;
  reason?: string;
  citation?: string;
  /** The newest earlier row whose action was a refresh that ACTED, from any row in the window, not only
   *  the newest one: a refresh is followed by `keep` rows, and reading only the newest row let a `keep`
   *  hide the refresh, so the pass after it refreshed again (#15114: 34 comments in 4 days). */
  lastRefreshAt?: string;
  /** W1-T14014: the newest earlier row a model judge decided; the judge slots go to the oldest of these first. */
  lastJudgedAt?: string;
  /** The newest earlier row whose convert ACTED: a `keep` after it must not let the next pass convert again. */
  lastConvertAt?: string;
}

const OPERATOR_OWNED_CLASSES = new Set(["MANUAL", "GRILL"]);
const BOT_SUFFIX = /\[bot\]$/i;

function isBotComment(c: RevalidationComment): boolean {
  return c.authorType.toLowerCase() === "bot" || BOT_SUFFIX.test(c.authorLogin);
}

function isHumanSpeech(c: RevalidationComment): boolean {
  return !isBotComment(c) && !FLEET_COMMENT_RE.test((c.body ?? "").trimStart());
}

/** Human speech from a configured operator, or from the repository owner or an admin when no list is set. */
export function isOperatorComment(c: RevalidationComment, operatorLogins: readonly string[] | undefined,
  admins?: ReadonlySet<string>): boolean {
  if (!isHumanSpeech(c)) return false;
  const login = c.authorLogin.toLowerCase();
  if (operatorLogins !== undefined) return operatorLogins.some((l) => l.toLowerCase() === login);
  return c.authorAssociation === "OWNER" || (ANSWER_AUTHOR_ASSOCIATIONS.has(c.authorAssociation) && admins?.has(login) === true);
}

/** The signature lines an agent session ends a comment with, whichever account posts it. */
export const AGENT_SIGNATURE_RE = /^(?:_Generated by \[Claude Code\]\(https:\/\/claude\.ai\/code\)_|🤖 Generated with \[Claude Code\]\(https:\/\/claude\.com\/claude-code\))$/u;
export const AGENT_SESSION_URL_RE = /^https:\/\/claude\.ai\/code\/session_\w+$/;

/** An agent session wrote this comment: its LAST line is the session signature (a session URL may follow it).
 *  A person who quotes a signed reply and then types their own words ends on those words, and a quoted
 *  signature starts with `>`, so neither reads as an agent's. */
export function isAgentSignedComment(c: Pick<RevalidationComment, "body">): boolean {
  const lines = (c.body ?? "").split("\n").map((l) => l.trim()).filter((l) => l !== "");
  if (AGENT_SESSION_URL_RE.test(lines.at(-1) ?? "")) lines.pop();
  return AGENT_SIGNATURE_RE.test(lines.at(-1) ?? "");
}

/** The operator's newest comment is newer than the fleet's newest one (or the fleet never commented):
 *  the operator is mid-conversation on this issue, so the garden stays out of it. An agent-signed comment
 *  is neither: agents post from the operator's account, and their reports must not hold an issue open. */
export function operatorSpokeLast(comments: readonly RevalidationComment[], operatorLogins: readonly string[] | undefined,
  admins?: ReadonlySet<string>): boolean {
  let operator = -Infinity;
  let bot = -Infinity;
  for (const c of comments) {
    const at = Date.parse(c.createdAt);
    if (!Number.isFinite(at)) continue;
    if (isAgentSignedComment(c)) continue;
    if (isOperatorComment(c, operatorLogins, admins)) operator = Math.max(operator, at);
    else if (isBotComment(c)) bot = Math.max(bot, at);
  }
  return operator > bot;
}

const ABSENCE = /\b0 row\(s\)|\bdoes not appear\b|\babsence only\b|\bnot present\b|\babsent\b|\bno (?:\w+ ){0,2}(?:rows?|records?|failures?|matches?|occurrences?)\b/i;
const PRESENCE = /\bmerged\b|\bappears on origin\/main\b|\b[1-9]\d* row\(s\)|\b[0-9a-f]{7,40}\b/i;

/** A citation that shows only that something is MISSING. A zero is not a measurement: a misread name
 *  or an unwritten step reads zero too (W1-T9181, #10269), so it can never close an issue. */
export function isAbsenceOnlyCitation(citation: string): boolean {
  return ABSENCE.test(citation) && !PRESENCE.test(citation);
}

/** An escalation the fleet opened, or re-observed in an observation comment (read by its last edit,
 *  W1-T13218), within the window before `nowMs`: its condition was seen live, whatever a judge reads
 *  from other evidence. */
export function conditionReobserved(issue: Pick<RevalidationIssue, "createdAt">, comments: readonly RevalidationComment[], nowMs: number): boolean {
  const recent = (at: string) => nowMs - Date.parse(at) < ISSUE_REVALIDATION_REOBSERVED_WINDOW_MS;
  if (recent(issue.createdAt)) return true;
  return comments.some((c) => /observed the same condition/i.test(c.body ?? "") && recent(c.updatedAt || c.createdAt));
}

/** The action a verdict takes, before the per-pass close cap. Pure, so the shadow table and act mode
 *  can never disagree about what would happen. */
export function decideAction(input: {
  verdict: RevalidationVerdict;
  escalationClass: string | undefined;
  /** `undefined` when the comments could not be read: every write is then withheld. */
  operatorSpokeLast: boolean | undefined;
  /** The fleet re-observed this escalation within the window (conditionReobserved). */
  reobserved?: boolean;
  /** The resolution is the garden's own deterministic stage-stall rule ({@link stageStallResolution}). */
  stageStallResolved?: boolean;
  /** The resolution is a W1-T13220 terminal-referent rule ({@link terminalPrResolution}, {@link terminalTaskResolution}). */
  terminalReferentResolved?: boolean;
  /** W1-T17725: the resolution is {@link readModelVerdictFromRows}: the newest consistency runs all agreed. */
  readModelResolved?: boolean;
  /** W1-T14014: the resolution is {@link answeredEscalationResolution}: the newest operator comment is an answer the
   *  fleet recorded as read, so it neither keeps the issue as mid-conversation nor holds an operator-owned class. */
  answerResolved?: boolean;
  prior: PriorVerdict | undefined;
  nowMs: number;
}): { action: RevalidationAction; guard?: RevalidationGuard } {
  const { verdict } = input;
  if (verdict.verdict === "unknown") return { action: "keep" };
  if (input.operatorSpokeLast === undefined) return { action: "keep", guard: "comments-unread" };
  const answered = input.answerResolved === true && verdict.verdict === "resolved";
  if (input.operatorSpokeLast && !answered) return { action: "keep", guard: "newer-operator-comment" };
  const operatorOwned = input.escalationClass !== undefined && OPERATOR_OWNED_CLASSES.has(input.escalationClass);
  if (verdict.verdict === "resolved") {
    if (!verdict.citation) return { action: "keep", guard: "no-citation" };
    if (isAbsenceOnlyCitation(verdict.citation)) return { action: "keep", guard: "absence-only-citation" };
    // A stall report, like a read model that stood still (W1-T17725), is the fleet's own observation, not an operator capacity decision: its deterministic
    // resolutions may close a MANUAL issue. A GRILL, and any other MANUAL resolution, still only refreshes.
    const fleetObservation = (input.stageStallResolved === true || input.terminalReferentResolved === true ||
      input.readModelResolved === true) && input.escalationClass === "MANUAL";
    if (operatorOwned && !fleetObservation && !answered) return refreshUnlessRecent(input.prior, input.nowMs, "operator-owned-class");
    if (input.reobserved) return { action: "keep", guard: "condition-reobserved" };
    return { action: "close" };
  }
  if (verdict.verdict === "convert-to-task") {
    if (operatorOwned) return refreshUnlessRecent(input.prior, input.nowMs, "operator-owned-class");
    if (input.prior?.lastConvertAt !== undefined || (input.prior?.action === "convert" && input.prior.acted)) {
      return { action: "keep", guard: "refresh-not-due" };
    }
    return { action: "convert" };
  }
  return refreshUnlessRecent(input.prior, input.nowMs);
}

function refreshUnlessRecent(prior: PriorVerdict | undefined, nowMs: number, guard?: RevalidationGuard): { action: RevalidationAction; guard?: RevalidationGuard } {
  const lastRefreshAt = prior?.lastRefreshAt ?? (prior?.action === "refresh" && prior.acted ? prior.at : undefined);
  const lastRefresh = lastRefreshAt === undefined ? NaN : Date.parse(lastRefreshAt);
  if (Number.isFinite(lastRefresh) && nowMs - lastRefresh < STILL_TRUE_REFRESH_MS) {
    return { action: "keep", guard: guard ?? "refresh-not-due" };
  }
  return guard === undefined ? { action: "refresh" } : { action: "refresh", guard };
}

// ── Terminal referents (W1-T13220) ───────────────────────────────────────────────────────────────

/** A pull request's state as one REST read reports it; `at` is when a merged or closed one ended. */
export interface PullStateFact {
  state: "open" | "merged" | "closed";
  at?: string;
}

/** A plan task's shard on origin/main: `terminal` names the status or retirement that ended it, `commit` the
 *  commit that set that line. */
export interface PlanTaskFact {
  path: string;
  terminal?: string;
  commit?: string;
}

/** BACKSTOP — at most this many pull requests are read for the terminal-PR rule in one pass; the rest are judged as before. */
export const MAX_TERMINAL_PR_READS_PER_PASS = 25;
export const STRIKE_LADDER_PR_RE = /<!-- Strike-Ladder-PR: (\d+) -->/g;
export const CLARIFICATION_PR_RE = /PR https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+) needs a clarification/;
/** A pull request's URL path, `/<owner>/<repo>/pull/<n>`; the host is checked by `URL`, never by a pattern. */
export const PULL_PATH_RE = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/;

/** Every `owner/repo#n` pull request a text links on github.com, lower-cased: each whitespace-separated token is
 *  parsed as a URL, so a host is matched exactly rather than anywhere inside a longer one. */
export function pullRefsIn(text: string): Set<string> {
  const refs = new Set<string>();
  for (const token of text.split(/\s+/)) {
    const candidate = token.replace(/^[(<'"]+|[)>.,;:'"]+$/g, "");
    if (!candidate.startsWith("https://")) continue;
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      // deliberate: a token that only looks like a URL names no pull request
      continue;
    }
    const path = url.hostname === "github.com" ? PULL_PATH_RE.exec(url.pathname) : null;
    if (path) refs.add(`${path[1]}/${path[2]}#${path[3]}`.toLowerCase());
  }
  return refs;
}
const TERMINAL_RULE_CLASSES = new Set(["BLOCKED", "MANUAL"]);

/** The one pull request a BLOCKED or MANUAL escalation, or a strike digest, is about, when it names exactly one:
 *  its task is `PR-<n>`; it says `PR <url> needs a clarification` and every pull URL it names is that one, in this
 *  repository; or it carries `<!-- Strike-Ladder-PR: <n> -->` markers for a single PR. A GRILL, or any other
 *  shape, is `undefined`. */
export function terminalRulePr(issue: Pick<RevalidationIssue, "url" | "title" | "body">, codeRepository?: string): number | undefined {
  const cls = issueEscalationClass(issue);
  const body = fieldsFirstBody(issue);
  const strike = [...new Set([...body.matchAll(STRIKE_LADDER_PR_RE)].map((m) => Number(m[1])))];
  if (cls === undefined) return strike.length === 1 ? strike[0] : undefined;
  if (!TERMINAL_RULE_CLASSES.has(cls)) return undefined;
  const task = /^PR-(\d+)$/.exec(issueTaskId(issue) ?? "");
  if (task) return Number(task[1]);
  // W1-T14998: the pull request is on the code repository, which a privately filed issue no longer names.
  const repo = (codeRepository ?? /github\.com\/([^/]+\/[^/]+)\/issues\//i.exec(issue.url)?.[1])?.toLowerCase();
  const text = `${issue.title}\n${body}`;
  const asked = CLARIFICATION_PR_RE.exec(text);
  if (asked && `${asked[1]}/${asked[2]}`.toLowerCase() === repo) {
    if (pullRefsIn(text).size === 1) return Number(asked[3]);
  }
  return strike.length === 1 ? strike[0] : undefined;
}

/** The issue's one PR is merged or closed: resolved, citing that state and when. Open or timeless: `undefined`. */
export function terminalPrResolution(prNumber: number, fact: PullStateFact): RevalidationVerdict | undefined {
  if (fact.state === "open" || !fact.at) return undefined;
  return {
    verdict: "resolved",
    reason: `the pull request this issue is about is ${fact.state}, so its question has no PR left to act on`,
    citation: `PR #${prNumber} ${fact.state} at ${fact.at}`,
  };
}

/** A BLOCKED escalation's plan task is done, merged or retired on origin/main: resolved, citing the shard and
 *  the commit that set it. Anything else, or no commit to cite: `undefined`. */
export function terminalTaskResolution(issue: Pick<RevalidationIssue, "body">, taskId: string, fact: PlanTaskFact | undefined): RevalidationVerdict | undefined {
  if (issueEscalationClass(issue) !== "BLOCKED" || fact?.terminal === undefined || !fact.commit) return undefined;
  return {
    verdict: "resolved",
    reason: `${taskId} is ${fact.terminal} on origin/main, so the block on it has ended`,
    citation: `${fact.path} on origin/main reads ${fact.terminal}, set by commit ${fact.commit}`,
  };
}

/** One shard's task record, read as `{ status, retirement }`: the plan shard is a list of task maps. */
export function planTaskFactFromShard(path: string, text: string, taskId: string, commit: string | undefined): PlanTaskFact | undefined {
  const parsed = parseYaml(text) as unknown;
  const records = Array.isArray(parsed) ? parsed : [parsed];
  const task = records.find((r): r is Record<string, unknown> => typeof r === "object" && r !== null && (r as Record<string, unknown>).id === taskId);
  if (task === undefined) return undefined;
  const retired = task.retirement !== undefined && task.retirement !== null && task.retirement !== "";
  const status = typeof task.status === "string" ? task.status : "";
  const terminal = retired ? "retired" : status === "done" || status === "merged" ? `status: ${status}` : undefined;
  return { path, ...(terminal ? { terminal, ...(commit ? { commit } : {}) } : {}) };
}

// ── Stage-stall reports ──────────────────────────────────────────────────────────────────────────

export const STAGE_STALL_CAUSE = "stage-stall";
const FULL_SHA = /^[0-9a-f]{40}$/;

/** A MANUAL stage-stall report's PR is merged or closed, read from the referent derivation's batched view:
 *  no stage of it can still be stalled, whatever the class. `undefined` for any other issue or PR state. */
export function stageStallTerminalResolution(
  issue: RevalidationIssue, terminalPr: RevalidationVerdict["terminalPr"],
): RevalidationVerdict | undefined {
  if (issueEscalationClass(issue) !== "MANUAL" || issueEscalationCause(issue) !== STAGE_STALL_CAUSE) return undefined;
  const pr = prReferentFromIssueText(issue.body) ?? prReferentFromIssueText(issue.title);
  if (pr === undefined || terminalPr === undefined || terminalPr.prNumber !== pr) return undefined;
  return {
    verdict: "resolved",
    reason: `the stalled PR #${pr} is ${terminalPr.state}, so none of its stages can still be stalled`,
    citation: `PR #${pr} is ${terminalPr.state}`,
  };
}

/** A stage-stall report's deterministic resolution, or `undefined` when no rule decides it: (0) its PR is
 *  merged or closed ({@link stageStallTerminalResolution}); (1) the PR's current head is not the head the stall was reported at, so the report no longer describes
 *  the PR (a stall at the new head files its own issue); or (2) a NEWER open stage-stall issue reports the
 *  same PR, head and blocker, W1-T11031's dedup key read through its own parsers. Different blockers at
 *  one head are distinct questions and both stay. Only a MANUAL stall report is decided here. */
export function stageStallResolution(
  issue: RevalidationIssue, open: readonly RevalidationIssue[], openPrHead: RevalidationVerdict["openPrHead"],
  terminalPr?: RevalidationVerdict["terminalPr"],
): RevalidationVerdict | undefined {
  // Stall reports are filed MANUAL; any other class (a GRILL above all) is never decided here.
  if (issueEscalationClass(issue) !== "MANUAL" || issueEscalationCause(issue) !== STAGE_STALL_CAUSE) return undefined;
  const terminal = stageStallTerminalResolution(issue, terminalPr);
  if (terminal !== undefined) return terminal;
  const head = escalationHeadSha(issue.body);
  const pr = prReferentFromIssueText(issue.body) ?? prReferentFromIssueText(issue.title);
  if (head === undefined || !FULL_SHA.test(head) || pr === undefined) return undefined;
  if (openPrHead !== undefined && openPrHead.prNumber === pr && FULL_SHA.test(openPrHead.sha) && openPrHead.sha !== head) {
    return {
      verdict: "resolved",
      reason: `the stalled stage was reported at a head PR #${pr} has since moved off`,
      citation: `PR #${pr} head is now ${openPrHead.sha}; this stall was reported at ${head}`,
    };
  }
  const identity = stalledStageIssueIdentity({ title: issue.title, body: fieldsFirstBody(issue) });
  if (identity === undefined) return undefined;
  const newer = open
    .filter((o) => o.number > issue.number && issueEscalationCause(o) === STAGE_STALL_CAUSE &&
      escalationHeadSha(o.body) === head && stalledStageIssueIdentity({ title: o.title, body: fieldsFirstBody(o) }) === identity)
    .sort((a, b) => b.number - a.number)[0];
  if (newer === undefined) return undefined;
  return {
    verdict: "resolved",
    reason: `a newer open stage-stall issue reports the same PR, head and blocker`,
    citation: `duplicate of ${newer.url}: same ${identity} at head ${head}`,
  };
}

// ── A head-scoped BLOCKED escalation (W1-T16374) ─────────────────────────────────────────────────

/** The causes whose BLOCKED escalation describes one PR head only: a required check's red or cancellation is read at the
 *  head it ran on, so a pushed head re-runs it and a red there files its own escalation. */
const HEAD_SCOPED_BLOCKED_CAUSES = new Set(["ci"]);

/** W1-T16374: a BLOCKED escalation about one PR head's CI is resolved once that PR's open head has moved off the head
 *  in its `**Head:**` line. The task stays open while its PR does, so "the task is still open" says nothing about this
 *  head's check; without this rule such an issue stayed open as still-true for as long as the PR did. `undefined` for any
 *  other class or cause, an issue with no full head or PR, or a PR still at the reported head. PURE. */
export function headMovedBlockedResolution(
  issue: Pick<RevalidationIssue, "title" | "body">, openPrHead: RevalidationVerdict["openPrHead"],
): RevalidationVerdict | undefined {
  if (issueEscalationClass(issue) !== "BLOCKED" || !HEAD_SCOPED_BLOCKED_CAUSES.has(issueEscalationCause(issue) ?? "")) return undefined;
  const head = escalationHeadSha(issue.body);
  const pr = prReferentFromIssueText(issue.body) ?? prReferentFromIssueText(issue.title);
  if (head === undefined || !FULL_SHA.test(head) || pr === undefined || openPrHead === undefined ||
      openPrHead.prNumber !== pr || !FULL_SHA.test(openPrHead.sha) || openPrHead.sha === head) return undefined;
  return {
    verdict: "resolved",
    reason: `the blocked CI escalation was reported at a head PR #${pr} has since moved off`,
    citation: `PR #${pr} head is now ${openPrHead.sha}; this escalation was reported at ${head}`,
  };
}

/** W1-T16374: a head-moved resolution is kept open only by a re-observation AT THE CURRENT HEAD: the fleet appends every
 *  observation of the task's condition to its one open issue, so an append that names only the old head (or the issue's
 *  own recent creation there) re-observes a condition the PR has moved past. */
export function conditionReobservedAtHead(comments: readonly RevalidationComment[], head: string, nowMs: number): boolean {
  return comments.some((c) => /observed the same condition/i.test(c.body ?? "") && (c.body ?? "").includes(head) &&
    nowMs - Date.parse(c.updatedAt || c.createdAt) < ISSUE_REVALIDATION_REOBSERVED_WINDOW_MS);
}

// ── An answered escalation (W1-T14014) ───────────────────────────────────────────────────────────

/** A question-store origin for an issue comment, as {@link import("./escalation-answers.js")} writes it. */
export const ANSWER_COMMENT_ORIGIN_RE = /^issue#(\d+):comment:(\d+)$/;
/** The row the answer reader writes beside each answer it records (escalation-answers.ts). */
const QUESTION_ANSWERED_STEP = "panel.question_answered";
/** Associations that can hold the operator role; the answer reader refuses every other author's text. */
const ANSWER_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const FLEET_COMMENT_RE = /^(?:Another escalation observed the same condition \(|Still open as of \S+ \(issue-revalidation garden, |Queued for conversion to a plan task as feedback |Closed by the (?:issue-revalidation garden|ci-friction gardener))/;

/** The issue numbers whose comments the question store holds an answer for. */
export function answeredIssueNumbers(origins: ReadonlySet<string>): Set<number> {
  const out = new Set<number>();
  for (const origin of origins) {
    const m = ANSWER_COMMENT_ORIGIN_RE.exec(origin);
    if (m) out.add(Number(m[1]));
  }
  return out;
}

/**
 * W1-T14014: an escalation whose newest comment from an operator-capable author (owner, member or collaborator;
 * never a bot or the fleet's own text) is an answer the fleet recorded as read resolves, citing that answer.
 * INVARIANT unread-answer-keeps: a newer comment the store does not hold, or a comment with no id, decides nothing,
 * so the issue takes the path it took before (and an owner's unread comment keeps it as newer-operator-comment).
 */
export function answeredEscalationResolution(issue: Pick<RevalidationIssue, "number">, comments: readonly RevalidationComment[],
  answered: ReadonlySet<string>): RevalidationVerdict | undefined {
  let newest: RevalidationComment | undefined;
  for (const c of comments) {
    if (!ANSWER_AUTHOR_ASSOCIATIONS.has(c.authorAssociation) || !isHumanSpeech(c)) continue;
    if (!Number.isFinite(Date.parse(c.createdAt))) continue;
    if (newest === undefined || Date.parse(c.createdAt) >= Date.parse(newest.createdAt)) newest = c;
  }
  if (newest?.id === undefined || !answered.has(`issue#${issue.number}:comment:${newest.id}`)) return undefined;
  // The fleet seeing the condition again after the answer asks the question again: the answer no longer settles it.
  const answeredAt = Date.parse(newest.createdAt);
  if (comments.some((c) => (c.body ?? "").trimStart().startsWith("Another escalation observed the same condition (") &&
    [c.createdAt, c.updatedAt].some((at) => at !== undefined && Date.parse(at) > answeredAt))) return undefined;
  const text = (newest.body ?? "").trim().split("\n")[0]!.slice(0, 120);
  return {
    verdict: "resolved",
    reason: "the operator answered this escalation and the fleet recorded the answer as read",
    citation: `answer "${text}" by ${newest.authorLogin} at ${newest.createdAt} (comment ${newest.id}), recorded in the question store`,
  };
}

/** W1-T17970: how triage ended the answer to a grilled entry, and whether the issue may quote triage's reason. */
export interface TriageSettlement extends FeedbackSettlement {
  quoteReason: boolean;
}

/**
 * W1-T17970: a triage question whose answer triage has settled, read from the tracked feedback record rather than the
 * question store, which is an untracked file of one code tree. Cites how the answer ended and triage's own reason.
 * INVARIANT unread-answer-keeps holds here too: a comment the exchange does not carry keeps the question open unless it is
 * older than the newest carried comment on this same issue. A reply given on another question says nothing about this one.
 * Only a first answer that is no GitHub comment or reaction (the Console) vouches with its own capture time.
 */
export function settledTriageResolution(issue: Pick<RevalidationIssue, "number">, comments: readonly RevalidationComment[],
  settlement: TriageSettlement): RevalidationVerdict | undefined {
  const { id, status, settled_reason: reason, proposal_pr: pr } = settlement.settled;
  const spoken = comments.filter((c) => ANSWER_AUTHOR_ASSOCIATIONS.has(c.authorAssociation) && isHumanSpeech(c));
  const keys = new Set(settlement.replies.map((r) => r.submission_key));
  const carried = (c: RevalidationComment) => c.id !== undefined && keys.has(`issue#${issue.number}:comment:${c.id}`);
  // The comment's own time: an answer is captured some time after it is written, and a correction can fall between.
  const readUpTo = spoken.filter(carried).map((c) => Date.parse(c.createdAt));
  const first = settlement.replies[0];
  const direct = first?.submission_key ?? "";
  if (first !== undefined && !direct.startsWith("issue#")) readUpTo.push(Date.parse(first.ts));
  const readAt = Math.max(...readUpTo);
  if (spoken.some((c) => !carried(c) && !(Date.parse(c.createdAt) <= readAt))) return undefined;
  const outcome = status === "rejected" ? "triage found that it needs no new task"
    : settlement.quoteReason && pr ? `it became a proposal: ${pr}` : "it became a proposal";
  return {
    verdict: "resolved",
    reason: "triage settled the answer to this question",
    citation: `feedback#${id} is ${status}: ${outcome}`,
    ...(status === "rejected" ? { settledBecause: !settlement.quoteReason ? "the feedback record holds the details"
      : reason ? reason : "the record gives no reason" } : {}),
  };
}

/** Every `issue#<n>:comment:<id>` origin in `<repoRoot>/plan/questions.ndjson`, the store the answer reader writes
 *  (worker.ts appendQuestionAnswer). An absent file holds none; a torn line is skipped. THROWS on any other read
 *  failure, so the pass ledgers it and no answer rule fires. */
export function readAnsweredCommentOrigins(repoRoot: string): Set<string> {
  const path = join(repoRoot, "plan", "questions.ndjson");
  const out = new Set<string>();
  if (!existsSync(path)) return out;
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // deliberate: a torn line names no origin; the next whole line still counts.
      continue;
    }
    const origin = (parsed as { origin?: unknown } | null)?.origin;
    if (typeof origin === "string" && ANSWER_COMMENT_ORIGIN_RE.test(origin)) out.add(origin);
  }
  return out;
}

// ── A no-start page (W1-T16311) ──────────────────────────────────────────────────────────────────

/** A queue dispatch's `run.start` row, as the no-start rule cites it. */
export interface QueueDispatchStart {
  runId: string;
  ts: string;
}

function isNoStartPage(issue: Pick<RevalidationIssue, "title" | "body">): boolean {
  return issueEscalationClass(issue) === "BLOCKED" && issueTaskId(issue) === "daemon" && /fleet has started no task/.test(issue.title);
}

function newestStartInNoStartBody(body: string): string | undefined {
  const at = /the newest task started at (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)/.exec(body)?.[1];
  return at !== undefined && Number.isFinite(Date.parse(at)) ? at : undefined;
}

/** W1-T16311: the newest-start timestamp a W1-T14608 no-start page names, or `undefined` for any other issue: BLOCKED,
 *  task key `daemon`, the "fleet has started no task" summary, and a parseable "the newest task started at <ISO>". PURE. */
export function noStartPageNewestStart(issue: Pick<RevalidationIssue, "title" | "body">): string | undefined {
  return isNoStartPage(issue) ? newestStartInNoStartBody(issue.body) : undefined;
}

/** W1-T16311: the newest queue dispatch in `rows` that started after `afterIso`, through {@link heldDispatchRunStarts}
 *  (the predicate the dispatch-stall readers share): a run the dispatch claim refused, one whose worker program could not start, and a triage or retro run never count. */
export function newestQueueDispatchStartAfter(rows: readonly Record<string, unknown>[], afterIso: string): QueueDispatchStart | undefined {
  const after = Date.parse(afterIso);
  let newest: QueueDispatchStart | undefined;
  for (const row of heldDispatchRunStarts(rows)) {
    if (typeof row.run_id !== "string" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at) || at <= after) continue;
    if (newest === undefined || at > Date.parse(newest.ts)) newest = { runId: row.run_id, ts: row.ts };
  }
  return newest;
}

/** W1-T16311: a no-start page is resolved once a queue dispatch started after the newest start it names. */
export function noStartResolution(newestStartAt: string, started: QueueDispatchStart): RevalidationVerdict {
  return {
    verdict: "resolved",
    reason: `a task started after the newest start this page names (${newestStartAt}), so the fleet is starting tasks again`,
    citation: `queue-dispatch run.start ${started.runId} at ${started.ts}, after ${newestStartAt}`,
  };
}

// ── The pass ─────────────────────────────────────────────────────────────────────────────────────

export interface JudgeEvidence {
  /** Lines of current evidence the judge reads beside the issue text (git and ledger facts). */
  facts: string[];
}

export interface IssueRevalidationPorts {
  policy: () => IssueRevalidationPolicy;
  listOpenIssues: () => Promise<RevalidationIssue[]>;
  listComments: (issueNumber: number, issueUrl?: string) => Promise<RevalidationComment[]>;
  operatorLogins?: readonly string[];
  /** Admin permission on the repository that houses the issue. Throws on an unreadable permission. */
  isRepoAdmin?: (login: string, issueUrl?: string) => Promise<boolean>;
  /** The reconciler's referent derivation for the given issues: a verdict per issue number it could
   *  derive. Issues it cannot derive are absent (unknown). */
  referentVerdicts: (issues: readonly RevalidationIssue[]) => Promise<ReadonlyMap<number, RevalidationVerdict>>;
  /** Whether the reconciler would find a referent for this issue (plan task, `PR-<n>`, or a PR URL). */
  hasReferent: (issue: RevalidationIssue) => boolean;
  /** The current liveness of a named gardener, from the overseer's own persisted state. */
  livenessVerdict: (gardener: string) => RevalidationVerdict;
  /** The latest read-model consistency runs for a `READ-MODEL-<INSTANCE>` task id. */
  readModelVerdict: (taskId: string) => RevalidationVerdict;
  /** Current-main evidence for an issue the deterministic probes cannot decide. */
  evidence: (issue: RevalidationIssue) => JudgeEvidence;
  /** The bounded model judge. A throw is an unknown verdict, never a resolved one. */
  judge: (issue: RevalidationIssue, issueClass: IssueClass, evidence: JudgeEvidence) => Promise<RevalidationVerdict>;
  /** Each issue's newest verdict row from earlier passes, by issue number. */
  priorVerdicts: () => ReadonlyMap<number, PriorVerdict>;
  /** Repository-aware history when the pass lists a pool and legacy no-start pages. */
  priorVerdictForIssue?: (issue: RevalidationIssue) => PriorVerdict | undefined;
  /** W1-T13220: one pull request's state and when it ended, in this repository. THROWS on a failed read.
   *  Absent, no terminal-PR rule runs. */
  pullState?: (prNumber: number) => Promise<PullStateFact>;
  /** W1-T14998: `<owner>/<name>` of the code repository {@link pullState} reads, where an escalation's pull request
   *  lives. Absent, the repository the issue's own URL names. */
  codeRepository?: string;
  /** W1-T13220: a plan task's shard on origin/main and whether it is done, merged or retired, with the commit
   *  that set it. `undefined` when no single shard names the task. THROWS on a failed read. Absent, no
   *  terminal-task rule runs. */
  planTaskState?: (taskId: string) => PlanTaskFact | undefined;
  /** W1-T14014: the `issue#<n>:comment:<id>` origins of answers the fleet recorded as read. THROWS on a failed
   *  read. Absent, no answered-escalation rule runs. */
  answeredOrigins?: () => ReadonlySet<string>;
  /** W1-T17970: how the answer to a grilled feedback entry ended; `undefined` while it has not. THROWS on an unreadable
   *  record. Absent, no settled-answer rule runs. */
  triageSettlement?: (feedbackId: string, issueUrl: string) => TriageSettlement | undefined;
  /** W1-T16311: the newest queue-dispatch start after `afterIso`, or `undefined` when none. THROWS on an unreadable
   *  ledger. Absent, no no-start-page rule runs. */
  queueDispatchStartAfter?: (afterIso: string) => QueueDispatchStart | undefined;
  /** W1-T13221: `reason` "not planned" closes a superseded duplicate; absent closes as completed. */
  close: (issueUrl: string, comment: string, reason?: "not planned") => Promise<void>;
  comment: (issueUrl: string, body: string) => Promise<void>;
  /** Files the issue as a feedback entry for the normal triage and filing path; returns its id. */
  fileConversion: (issue: RevalidationIssue, verdict: RevalidationVerdict) => Promise<string>;
  log: (step: string, extra?: Record<string, unknown>) => void;
  clock?: Clock;
}

export interface IssueRevalidationRow {
  issueNumber: number;
  issueUrl: string;
  issueClass: IssueClass;
  escalationClass?: string;
  verdict: RevalidationVerdictKind;
  reason: string;
  citation?: string;
  action: RevalidationAction;
  guard?: RevalidationGuard;
  acted: boolean;
  judged: boolean;
}

export interface IssueRevalidationSummary {
  mode: IssueRevalidationMode;
  ran: boolean;
  issuesSeen: number;
  rows: IssueRevalidationRow[];
  /** Whether any verdict differs from the issue's prior one: the garden's pacing signal. */
  found: boolean;
}

/** One evidence-pack fact that a NAME is in the tree (see `evidence` below), with the files it lists. The name is
 *  whatever the pack searched for, so an extensionless `deploy/Dockerfile` or a `.toml` reads like a test.
 *  A judge that drops the pack's backticks must still give a path, not a bare word such as a task id. */
export const NAME_PRESENT_FACT_RE = /^(?:`[^`]+`|[\w@-]*[./][\w@./-]+) (?:(?:still )?(?:appears|exists|remains)|is (?:still )?present) (?:on|in) (?:origin\/)?main(?: in \d+ file\(s\)(?:: [^\s,;]+(?:, [^\s,;]+)*)?)?\.?$/i;

/** Every fact the citation joins only says that a name is in the tree, or that something is missing. */
export function citesOnlyPresenceOrAbsence(citation: string): boolean {
  // A searched name may itself hold a `;` or an "and", so each is masked before the facts are split.
  const facts = citation.replace(/`[^`]+`/g, "`name`")
    .split(/\n|;|,?\s+and\s+(?=`|\S+ (?:still |is )?(?:appears|exists|remains|present)\b)/)
    .map((f) => f.trim().replace(/^[-*]\s+/, "")).filter((f) => f !== "");
  return facts.length > 0 && facts.every((f) => NAME_PRESENT_FACT_RE.test(f) || isAbsenceOnlyCitation(f));
}

/** Neither an uncited resolution nor absence-only evidence of a live problem decides the issue. Nor does a
 *  file that is merely present: a test stays in the tree after the friction it caused has ended. */
function normalise(v: RevalidationVerdict): RevalidationVerdict {
  if (v.verdict === "still-true" && v.citation && isAbsenceOnlyCitation(v.citation)) {
    return { verdict: "unknown", reason: `still-true with an absence-only citation (${v.reason})` };
  }
  if (v.verdict === "still-true" && citesOnlyPresenceOrAbsence(v.citation ?? "")) {
    return { verdict: "unknown", reason: `still-true cites only that something is in the tree (${v.reason})` };
  }
  return v.verdict === "resolved" && (v.citation ?? "").trim() === ""
    ? { verdict: "unknown", reason: `resolved without a citation (${v.reason})` }
    : v;
}

function closeComment(row: { verdict: RevalidationVerdict; issueClass: IssueClass }): string {
  return [
    "Closed by the issue-revalidation garden (W1-T8864): the condition this issue reports is no longer true.",
    "",
    `**Evidence:** ${row.verdict.citation}`,
    `**Why:** ${row.verdict.reason}`,
    `**Class:** ${row.issueClass}`,
    "",
    "_Reopen this issue if the condition still holds; the garden never closes an issue whose newest comment is the operator's._",
  ].join("\n");
}

function answeredCloseComment(row: { verdict: RevalidationVerdict; issueClass: IssueClass }): string {
  return [
    "Closed by the issue-revalidation garden (W1-T14014): the operator answered this escalation, and the fleet has read the answer.",
    "",
    `**Evidence:** ${row.verdict.citation}`,
    ...(row.verdict.settledBecause === undefined ? [] : [`**Triage's reason:** ${row.verdict.settledBecause}`]),
    `**Class:** ${row.issueClass}`,
    "",
    "_Reopen this issue if the answer did not settle it; a newer operator comment the fleet has not read keeps an issue open._",
  ].join("\n");
}

function refreshComment(row: { verdict: RevalidationVerdict; issueClass: IssueClass }, at: string): string {
  return [
    `Still open as of ${at.slice(0, 10)} (issue-revalidation garden, W1-T8864): ${row.verdict.verdict}.`,
    "",
    `**Why:** ${row.verdict.reason}`,
    ...(row.verdict.citation ? [`**Evidence:** ${row.verdict.citation}`] : []),
  ].join("\n");
}

/** One garden pass: list, classify, probe, decide, then ledger (shadow) or act (act mode). Throws only
 *  on a programming error; every I/O failure is ledgered and ends or skips its own part of the pass. */
export async function runIssueRevalidationGarden(ports: IssueRevalidationPorts): Promise<IssueRevalidationSummary> {
  const clock = ports.clock ?? systemClock;
  let policy: IssueRevalidationPolicy;
  try {
    policy = ports.policy();
  } catch (e) {
    ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "policy", error: String((e as Error)?.message ?? e) });
    return { mode: "off", ran: false, issuesSeen: 0, rows: [], found: false };
  }
  if (policy.mode === "off") return { mode: "off", ran: false, issuesSeen: 0, rows: [], found: false };

  let issues: RevalidationIssue[];
  try {
    issues = await ports.listOpenIssues();
  } catch (e) {
    // A failed read is "do nothing this pass", never a confident "nothing is open".
    ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "list", error: String((e as Error)?.message ?? e) });
    return { mode: policy.mode, ran: false, issuesSeen: 0, rows: [], found: false };
  }

  const prior = ports.priorVerdicts();
  const priorFor = ports.priorVerdictForIssue ?? ((issue: RevalidationIssue) => prior.get(issue.number));
  const classes = new Map(issues.map((i) => [i, classifyIssue(i, ports.hasReferent)]));
  let referents: ReadonlyMap<number, RevalidationVerdict> = new Map();
  const referentIssues = issues.filter((i) => classes.get(i) === "referent");
  if (referentIssues.length > 0) {
    try {
      referents = await ports.referentVerdicts(referentIssues);
    } catch (e) {
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "referent", error: String((e as Error)?.message ?? e) });
    }
  }

  // W1-T13221: read comments once for each member of a duplicate group, to rank it by its last observation.
  const commentsByIssue = new Map<RevalidationIssue, RevalidationComment[]>();
  const keyed = issues.filter((i) => duplicateEscalationKey(i) !== undefined);
  const keyCounts = new Map<string, number>();
  for (const i of keyed) keyCounts.set(duplicateEscalationKey(i)!, (keyCounts.get(duplicateEscalationKey(i)!) ?? 0) + 1);
  const grouped = keyed.filter((i) => (keyCounts.get(duplicateEscalationKey(i)!) ?? 0) > 1);
  const unreadGroupMember = new Set<number>();
  for (const i of grouped) {
    try {
      commentsByIssue.set(i, await ports.listComments(i.number, i.url));
    } catch (e) {
      unreadGroupMember.add(i.number);
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "comments", issue_number: i.number, error: String((e as Error)?.message ?? e) });
    }
  }
  // A group with an unreadable member is not ranked this pass: its newest observation is unknown.
  const readable = grouped.filter((i) => !grouped.some((o) => unreadGroupMember.has(o.number) && duplicateEscalationKey(o) === duplicateEscalationKey(i)));
  const superseded = supersededDuplicates(readable, (i) => lastObservedMs(i, commentsByIssue.get(i) ?? []));

  const nowMs = clock.now();
  let judges = 0;
  let closes = 0;
  let recoveryCloses = 0;
  let pullReads = 0;
  /** W1-T13220: a deterministic terminal-referent resolution, or `undefined` when no rule decides the issue.
   *  A failed read decides nothing, so the issue takes the path it took before. */
  const terminalReferent = async (issue: RevalidationIssue): Promise<RevalidationVerdict | undefined> => {
    const pr = terminalRulePr(issue, ports.codeRepository);
    if (pr !== undefined && ports.pullState && pullReads < MAX_TERMINAL_PR_READS_PER_PASS) {
      pullReads++;
      try {
        const decided = terminalPrResolution(pr, await ports.pullState(pr));
        if (decided) return decided;
      } catch (e) {
        ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "pull-state", issue_number: issue.number, pr_number: pr, error: String((e as Error)?.message ?? e) });
      }
    }
    const taskId = issueTaskId(issue);
    if (taskId === undefined || !/^[A-Z][A-Z0-9]*-T\d+$/.test(taskId) || !ports.planTaskState || issueEscalationClass(issue) !== "BLOCKED") return undefined;
    try {
      return terminalTaskResolution(issue, taskId, ports.planTaskState(taskId));
    } catch (e) {
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "plan-task", issue_number: issue.number, task_id: taskId, error: String((e as Error)?.message ?? e) });
      return undefined;
    }
  };
  // W1-T14014: the answers the fleet recorded as read, once per pass. A failed read decides nothing.
  let answered: ReadonlySet<string> = new Set();
  if (ports.answeredOrigins) {
    try {
      answered = ports.answeredOrigins();
    } catch (e) {
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "answered-origins", error: String((e as Error)?.message ?? e) });
    }
  }
  const answeredIssues = answeredIssueNumbers(answered);
  const noStartPage = (issue: RevalidationIssue): { started: QueueDispatchStart; verdict: RevalidationVerdict } | { keepReason: string } | undefined => {
    if (!ports.queueDispatchStartAfter || !isNoStartPage(issue)) return undefined;
    const newestStartAt = newestStartInNoStartBody(issue.body);
    if (newestStartAt === undefined) return { keepReason: "the no-start page has no parseable newest-start timestamp" };
    try {
      const started = ports.queueDispatchStartAfter(newestStartAt);
      const repository = ports.codeRepository ? ` for ${ports.codeRepository}` : "";
      return started === undefined ? { keepReason: `no queue-dispatch start after ${newestStartAt}${repository}` }
        : { started, verdict: noStartResolution(newestStartAt, started) };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "no-start-ledger", issue_number: issue.number, issue_url: issue.url, error });
      return { keepReason: `the no-start ledger could not be read (${error})` };
    }
  };
  // W1-T14014: the judge slots go to the issues judged longest ago, never-judged first; ties keep the listed order.
  const lastJudged = (i: RevalidationIssue): number => {
    const at = Date.parse(priorFor(i)?.lastJudgedAt ?? "");
    return Number.isFinite(at) ? at : -Infinity;
  };
  const walk = issues.map((issue, index) => ({ issue, index }))
    .sort((a, b) => lastJudged(a.issue) - lastJudged(b.issue) || a.index - b.index).map((e) => e.issue);
  let found = false;
  const rows: IssueRevalidationRow[] = [];
  for (const issue of walk) {
    const issueClass = classes.get(issue)!;
    const escalationClass = issueEscalationClass(issue);
    const before = priorFor(issue);
    let verdict: RevalidationVerdict;
    let judged = false;
    let receiptSource: JudgeReceipt["source"] = "deterministic";
    let stageStallResolved = false;
    let readModelResolved = false;
    let headMovedTo: string | undefined;
    const stall = noStartPage(issue);
    const noStart = stall && "started" in stall ? stall : undefined;
    const keptBy = stall === undefined ? superseded.get(issue.number) : undefined;
    let answer: RevalidationVerdict | undefined;
    // W1-T18958: a recorded answer is newer than the page and than every sighting on it, so neither re-asks the question.
    let answeredLast = false;
    // W1-T17970: how triage ended the answer says more than that the answer was read, so it is asked first.
    const grilledId = keptBy === undefined && escalationClass === "GRILL"
      ? /^TRIAGE-(.+)$/.exec(issueTaskId(issue) ?? "")?.[1] : undefined;
    if (grilledId !== undefined && ports.triageSettlement) {
      try {
        const settlement = ports.triageSettlement(grilledId, issue.url);
        if (settlement !== undefined) {
          const comments = commentsByIssue.get(issue) ?? await ports.listComments(issue.number, issue.url);
          commentsByIssue.set(issue, comments);
          answer = settledTriageResolution(issue, comments, settlement);
        }
      } catch (e) {
        ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "triage-settlement", issue_number: issue.number, error: String((e as Error)?.message ?? e) });
      }
    }
    if (keptBy === undefined && escalationClass !== undefined && OPERATOR_OWNED_CLASSES.has(escalationClass) && answeredIssues.has(issue.number)) {
      try {
        const comments = commentsByIssue.get(issue) ?? await ports.listComments(issue.number, issue.url);
        commentsByIssue.set(issue, comments);
        const recorded = answeredEscalationResolution(issue, comments, answered);
        answeredLast = recorded !== undefined;
        answer ??= recorded;
      } catch (e) {
        ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "comments", issue_number: issue.number, error: String((e as Error)?.message ?? e) });
      }
    }
    const terminal = stall === undefined && keptBy === undefined && answer === undefined ? await terminalReferent(issue) : undefined;
    if (keptBy !== undefined) {
      verdict = {
        verdict: "resolved",
        reason: `a newer open escalation carries the same task key (superseded by #${keptBy.number})`,
        citation: `superseded by ${keptBy.url}: same **Task:** ${issueTaskId(issue)} and class family ${escalationClassFamily(escalationClass ?? "")}`,
      };
    } else if (answer !== undefined) {
      verdict = answer;
    } else if (terminal !== undefined) {
      verdict = terminal;
    } else if (noStart !== undefined) {
      verdict = noStart.verdict;
    } else if (issueClass === "referent") {
      verdict = referents.get(issue.number) ?? { verdict: "unknown", reason: "the referent could not be derived this pass" };
      // A terminal referent resolves a stall report by its PR's state alone; an open or unread one may still be
      // a stale stall report by its head or a newer twin.
      const stall = verdict.verdict === "resolved" ? stageStallTerminalResolution(issue, verdict.terminalPr)
        : stageStallResolution(issue, issues, verdict.openPrHead, verdict.terminalPr);
      const movedOff = stall === undefined && verdict.verdict !== "resolved"
        ? headMovedBlockedResolution(issue, verdict.openPrHead) : undefined;
      if (stall !== undefined) {
        verdict = stall;
        stageStallResolved = true;
      } else if (movedOff !== undefined) {
        headMovedTo = verdict.openPrHead?.sha;
        verdict = movedOff;
      }
    } else if (issueClass === "liveness") {
      verdict = ports.livenessVerdict((issueTaskId(issue) ?? "").replace(/-gardener-liveness$/, ""));
    } else if (issueClass === "read-model") {
      verdict = ports.readModelVerdict(issueTaskId(issue) ?? "");
      readModelResolved = verdict.verdict === "resolved";
    } else if (before !== undefined && before.issueUpdatedAt === issue.updatedAt && before.verdict !== "unknown" &&
      nowMs - Date.parse(before.at) < STILL_TRUE_REFRESH_MS) {
      // An unchanged issue judged within the week keeps its verdict: no spawn for unchanged state.
      verdict = { verdict: before.verdict, reason: before.reason ?? "unchanged since the last judgement", ...(before.citation ? { citation: before.citation } : {}) };
      receiptSource = "cached";
    } else if (judges >= MAX_ISSUE_REVALIDATION_JUDGES_PER_PASS) {
      verdict = { verdict: "unknown", reason: "judge cap reached this pass; judged on a later pass" };
      receiptSource = "unjudged";
    } else {
      judges++;
      judged = true;
      receiptSource = "model";
      try {
        verdict = await ports.judge(issue, issueClass, ports.evidence(issue));
      } catch (e) {
        verdict = { verdict: "unknown", reason: `judge unavailable (${String((e as Error)?.message ?? e)})` };
        receiptSource = "judge-unavailable";
      }
    }
    const receipt = judgeReceipt(verdict, receiptSource);
    verdict = normalise(verdict);
    const keepReason = stall && "keepReason" in stall ? stall.keepReason : undefined;
    if (keepReason !== undefined) {
      verdict = { verdict: verdict.verdict === "still-true" ? "still-true" : "unknown", reason: keepReason };
    }

    let spokeLast: boolean | undefined;
    let reobserved = false;
    if (keepReason === undefined && verdict.verdict !== "unknown") {
      try {
        const comments = commentsByIssue.get(issue) ?? await ports.listComments(issue.number, issue.url);
        let admins: Set<string> | undefined;
        if (ports.operatorLogins === undefined && ports.isRepoAdmin) {
          admins = new Set();
          for (const c of comments) {
            if (!ANSWER_AUTHOR_ASSOCIATIONS.has(c.authorAssociation) || !isHumanSpeech(c) || !c.authorLogin) continue;
            if (await ports.isRepoAdmin(c.authorLogin, issue.url)) admins.add(c.authorLogin.toLowerCase());
          }
        }
        spokeLast = operatorSpokeLast(comments, ports.operatorLogins, admins);
        // The page's creation or an edit to an older observation can lag the start it reports.
        reobserved = answeredLast ? false : noStart !== undefined
          ? comments.some(c => /observed the same condition/i.test(c.body ?? "") &&
            Date.parse(newestStartInNoStartBody(c.body ?? "") ?? (c.updatedAt || c.createdAt)) >= Date.parse(noStart.started.ts))
          : escalationClass !== undefined && (headMovedTo !== undefined
            ? conditionReobservedAtHead(comments, headMovedTo, nowMs) : conditionReobserved(issue, comments, nowMs));
      } catch (e) {
        ports.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "comments", issue_number: issue.number, error: String((e as Error)?.message ?? e) });
      }
    }
    // A superseded duplicate closes past the class and re-observed guards (the kept issue carries the live
    // question), never past an unread or operator-last comment thread, and counts toward the close cap.
    let { action, guard } = keepReason !== undefined ? { action: "keep" as const, guard: undefined } : keptBy !== undefined
      ? spokeLast === undefined ? { action: "keep" as const, guard: "comments-unread" as const }
        : spokeLast ? { action: "keep" as const, guard: "newer-operator-comment" as const } : { action: "close" as const }
      : decideAction({ verdict, escalationClass, operatorSpokeLast: spokeLast, reobserved, stageStallResolved,
        terminalReferentResolved: terminal !== undefined, readModelResolved, answerResolved: answer !== undefined, prior: before, nowMs });
    // Shadow previews must not spend the managed daemon's live recovery budget.
    const actOnRecovery = policy.mode === "shadow" && (noStart !== undefined ? policy.closeRecoveredNoStartPages === true
      : answeredLast && policy.closeAnsweredQuestions === true);
    if (action === "close") {
      if ((actOnRecovery ? recoveryCloses : closes) >= policy.maxClosesPerPass) {
        action = "keep";
        guard = "close-cap";
      } else if (actOnRecovery) recoveryCloses++;
      else closes++;
    }

    let acted = false;
    if ((policy.mode === "act" && action !== "keep") || (actOnRecovery && action === "close")) {
      try {
        if (action === "close" && keptBy !== undefined) await ports.close(issue.url, supersededComment(keptBy, issue), "not planned");
        else if (action === "close" && answer !== undefined) await ports.close(issue.url, answeredCloseComment({ verdict, issueClass }));
        else if (action === "close") await ports.close(issue.url, closeComment({ verdict, issueClass }));
        else if (action === "refresh") await ports.comment(issue.url, refreshComment({ verdict, issueClass }, clock.iso()));
        else {
          const feedbackId = await ports.fileConversion(issue, verdict);
          await ports.comment(issue.url, `Queued for conversion to a plan task as feedback \`${feedbackId}\` (issue-revalidation garden, W1-T8864). This issue closes once that task is filed.`);
        }
        acted = true;
      } catch (e) {
        ports.log(ISSUE_REVALIDATION_ACTION_FAILED_STEP, { issue_number: issue.number, action, error: String((e as Error)?.message ?? e) });
      }
    }
    if (before?.verdict !== verdict.verdict) found = true;
    const row: IssueRevalidationRow = {
      issueNumber: issue.number, issueUrl: issue.url, issueClass, ...(escalationClass ? { escalationClass } : {}),
      verdict: verdict.verdict, reason: verdict.reason, ...(verdict.citation ? { citation: verdict.citation } : {}),
      action, ...(guard ? { guard } : {}), acted, judged,
    };
    rows.push(row);
    ports.log(ISSUE_REVALIDATION_VERDICT_STEP, {
      mode: policy.mode, issue_number: issue.number, issue_url: issue.url, issue_class: issueClass,
      escalation_class: escalationClass ?? null, issue_updated_at: issue.updatedAt, verdict: verdict.verdict,
      reason: verdict.reason, citation: verdict.citation ?? null, action, guard: guard ?? null, acted, judged,
      judge_receipt: receipt,
    });
  }
  const tally = (pick: (r: IssueRevalidationRow) => string) =>
    rows.reduce<Record<string, number>>((acc, r) => ({ ...acc, [pick(r)]: (acc[pick(r)] ?? 0) + 1 }), {});
  ports.log(ISSUE_REVALIDATION_PASS_STEP, {
    mode: policy.mode, issues_seen: issues.length, judged: judges, verdicts: tally((r) => r.verdict),
    actions: tally((r) => (r.acted ? `${r.action}:acted` : r.action)), found,
  });
  return { mode: policy.mode, ran: true, issuesSeen: issues.length, rows, found };
}

/** Each issue's newest {@link ISSUE_REVALIDATION_VERDICT_STEP} row, from ledger rows in any order, carrying
 *  the newest acted refresh among ALL its rows as `lastRefreshAt`. */
export function priorVerdictsFromRows(rows: Iterable<Record<string, unknown>>): Map<number, PriorVerdict> {
  const out = new Map<number, PriorVerdict>();
  const refreshedAt = new Map<number, string>();
  const convertedAt = new Map<number, string>();
  const judgedAt = new Map<number, string>();
  for (const r of rows) {
    if (r.step !== ISSUE_REVALIDATION_VERDICT_STEP) continue;
    const n = Number(r.issue_number);
    const at = String(r.ts ?? "");
    if (!Number.isSafeInteger(n) || !Number.isFinite(Date.parse(at))) continue;
    for (const [action, seenAt] of [["refresh", refreshedAt], ["convert", convertedAt]] as const) {
      if (r.action !== action || r.acted !== true) continue;
      const last = seenAt.get(n);
      if (last === undefined || Date.parse(last) < Date.parse(at)) seenAt.set(n, at);
    }
    if (r.judged === true) {
      const last = judgedAt.get(n);
      if (last === undefined || Date.parse(last) < Date.parse(at)) judgedAt.set(n, at);
    }
    const seen = out.get(n);
    if (seen !== undefined && Date.parse(seen.at) >= Date.parse(at)) continue;
    out.set(n, {
      verdict: String(r.verdict) as RevalidationVerdictKind, at,
      ...(typeof r.issue_updated_at === "string" ? { issueUpdatedAt: r.issue_updated_at } : {}),
      ...(typeof r.action === "string" ? { action: r.action as RevalidationAction } : {}),
      acted: r.acted === true,
      ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
      ...(typeof r.citation === "string" ? { citation: r.citation } : {}),
    });
  }
  for (const [n, lastRefreshAt] of refreshedAt) out.set(n, { ...out.get(n)!, lastRefreshAt });
  for (const [n, lastConvertAt] of convertedAt) out.set(n, { ...out.get(n)!, lastConvertAt });
  for (const [n, lastJudgedAt] of judgedAt) out.set(n, { ...out.get(n)!, lastJudgedAt });
  return out;
}

// ── Deterministic probes over local evidence ─────────────────────────────────────────────────────

/** A READ-MODEL issue's verdict from the newest consistency runs for its task id (newest last). */
export function readModelVerdictFromRows(taskId: string, rows: readonly Record<string, unknown>[]): RevalidationVerdict {
  const runs = rows.filter((r) => r.task_id === taskId && r.step === "read_model.consistency")
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  if (runs.length < READ_MODEL_CLEAN_RUNS) {
    return { verdict: "unknown", reason: `only ${runs.length} consistency run(s) recorded for ${taskId}; ${READ_MODEL_CLEAN_RUNS} needed` };
  }
  const recent = runs.slice(-READ_MODEL_CLEAN_RUNS);
  const bad = recent.filter((r) => !["agree", "transient", "healed"].includes(String(r.outcome)));
  const last = recent[recent.length - 1]!;
  if (bad.length === 0) {
    return {
      verdict: "resolved",
      reason: `the last ${READ_MODEL_CLEAN_RUNS} read-model consistency runs for ${taskId} all agreed`,
      citation: `${READ_MODEL_CLEAN_RUNS}/${READ_MODEL_CLEAN_RUNS} read_model.consistency runs clean, newest ${String(last.ts)}`,
    };
  }
  return { verdict: "still-true", reason: `${bad.length} of the last ${READ_MODEL_CLEAN_RUNS} consistency runs for ${taskId} were ${[...new Set(bad.map((r) => String(r.outcome)))].join("/")}` };
}

/** A gardener-liveness issue's verdict from the overseer's persisted episodes: an episode exists only
 *  while the overseer judges that gardener unhealthy. A stale or unreadable state is unknown. */
export function livenessVerdictFromOverseerState(
  gardener: string, state: { episodes?: Record<string, { kind?: string; since?: string }> } | undefined, stateMtimeMs: number | undefined, nowMs: number,
): RevalidationVerdict {
  if (state === undefined || stateMtimeMs === undefined) return { verdict: "unknown", reason: "the overseer's state could not be read" };
  if (nowMs - stateMtimeMs > OVERSEER_STATE_FRESH_MS) {
    return { verdict: "unknown", reason: `the overseer's state is ${Math.round((nowMs - stateMtimeMs) / 60_000)} min old` };
  }
  const episode = state.episodes?.[gardener];
  if (episode !== undefined) return { verdict: "still-true", reason: `the overseer still holds a ${episode.kind ?? "health"} episode for ${gardener} since ${episode.since ?? "?"}` };
  return {
    verdict: "resolved",
    reason: `the overseer holds no unhealthy episode for the ${gardener} gardener`,
    citation: `gardener-overseer.json, written ${fixedClock(stateMtimeMs).iso()}, has no episode for ${gardener}`,
  };
}

/** One commit on main, as `git log --format=MAIN_COMMIT_LOG_FORMAT` prints it. */
export interface MainCommit { sha: string; committedAt: string; subject: string }
export const MAIN_COMMIT_LOG_FORMAT = "%h%x09%cI%x09%s";
export const ISSUE_REVALIDATION_COMMITS_PER_ISSUE = 5;

export function parseMainCommitLog(text: string): MainCommit[] {
  return text.split("\n").flatMap((line) => {
    const [sha, committedAt, ...subject] = line.split("\t");
    return sha && committedAt ? [{ sha, committedAt, subject: subject.join("\t") }] : [];
  });
}

/** The commits (newest first, as git logs them) committed after the issue opened whose SUBJECT names it
 *  — the present evidence a hand-filed issue's fix leaves, as #11264's "(#8429)" did (W1-T9308). A plan
 *  filing works on an issue and never fixes it, and `#84290` does not name #8429. */
export function commitsNamingIssue(issue: Pick<RevalidationIssue, "number" | "createdAt">, commits: readonly MainCommit[]): MainCommit[] {
  const names = new RegExp(`#${issue.number}(?!\\d)`);
  const opened = Date.parse(issue.createdAt);
  return commits.filter((c) => Date.parse(c.committedAt) > opened && names.test(c.subject) && !c.subject.startsWith("chore(plan):"))
    .slice(0, ISSUE_REVALIDATION_COMMITS_PER_ISSUE);
}

// ── The model judge's prompt and verdict ─────────────────────────────────────────────────────────

export function buildIssueRevalidationPrompt(issue: RevalidationIssue, issueClass: IssueClass, evidence: JudgeEvidence): string {
  return [
    "You re-check ONE open GitHub issue against CURRENT evidence and say whether its condition still holds.",
    "The costly mistake is closing an issue whose condition is still true: WHEN IN DOUBT, ANSWER unknown.",
    "Answer resolved ONLY when the evidence below positively shows the condition is gone, and cite that evidence.",
    "Absence is not proof: a zero count or a name that does not appear never shows a fix. Cite something PRESENT.",
    "Answer still-true only with positive current evidence that the condition holds; an old issue is not a fresh observation.",
    "A file, test or symbol that exists on main is not evidence that the trouble it was named for continues: answer unknown.",
    "Answer unknown for an absence-only citation: a missing commit or zero rows proves neither persistence nor resolution.",
    "A commit that names the issue shows work against it, not a fix: cite it only when its subject says the condition was removed.",
    "",
    `ISSUE #${issue.number} (${issueClass}), opened ${issue.createdAt}, last updated ${issue.updatedAt}`,
    `TITLE: ${issue.title}`,
    "BODY:",
    issue.body.slice(0, 6000),
    "",
    "CURRENT EVIDENCE (read from main and the fleet ledger just now):",
    ...(evidence.facts.length > 0 ? evidence.facts.map((f) => `  - ${f}`) : ["  (none could be read)"]),
    "",
    "Decide exactly one: resolved | still-true | convert-to-task | unknown.",
    "  convert-to-task: the issue names concrete work that no existing plan task covers.",
    "MACHINE-READABLE OUTPUT (required): emit each line once, alone on its line:",
    "  REVALIDATION_VERDICT: <resolved|still-true|convert-to-task|unknown>",
    "  REVALIDATION_REASON: <one specific sentence>",
    "  REVALIDATION_CITATION: <the evidence line that decides it, or none>",
  ].join("\n");
}

const VERDICT_KINDS = new Set<RevalidationVerdictKind>(["resolved", "still-true", "convert-to-task", "unknown"]);

/** Parse the judge's lines. Anything unparseable is unknown, and a resolved verdict needs a citation. */
export function parseIssueRevalidationVerdict(text: string): RevalidationVerdict {
  return parseIssueRevalidationJudgment(text).verdict;
}

function parseIssueRevalidationJudgment(text: string): { verdict: RevalidationVerdict; parser_state: "parsed" | "unparseable";
  parsed_verdict?: RevalidationVerdictKind; evidence_state: JudgeReceipt["evidence_state"] } {
  const kind = /REVALIDATION_VERDICT:\s*([a-z-]+)/i.exec(text)?.[1]?.toLowerCase() as RevalidationVerdictKind | undefined;
  if (!kind || !VERDICT_KINDS.has(kind)) return { verdict: { verdict: "unknown", reason: "the judge's output carried no parseable REVALIDATION_VERDICT" },
    parser_state: "unparseable", evidence_state: "not-assessed" };
  const reason = /REVALIDATION_REASON:\s*(.+)/i.exec(text)?.[1]?.trim() || "(no reason stated)";
  const cited = /REVALIDATION_CITATION:\s*(.+)/i.exec(text)?.[1]?.trim();
  const citation = cited && !/^none\.?$/i.test(cited) ? cited : undefined;
  return { verdict: normalise({ verdict: kind, reason, ...(citation ? { citation } : {}) }), parser_state: "parsed", parsed_verdict: kind,
    evidence_state: kind === "resolved" && !citation ? "missing-citation" :
      citation && isAbsenceOnlyCitation(citation) && (kind === "resolved" || kind === "still-true") ? "absence-only" : "accepted" };
}

/** The names an issue's text points at: backticked tokens, then path-like and dotted ledger-step words.
 *  Bounded, so one long issue cannot make the evidence pack unbounded. */
export function evidenceNames(issue: Pick<RevalidationIssue, "title" | "body">, limit = 8): string[] {
  const text = `${issue.title}\n${fieldsFirstBody(issue)}`;
  const names = new Set<string>();
  for (const m of text.matchAll(/`([^`\n]{3,80})`/g)) names.add(m[1]!.trim());
  for (const m of text.matchAll(/\b((?:src|test|scripts|deploy|docs)\/[\w./-]+\.\w+)\b/g)) names.add(m[1]!);
  for (const m of text.matchAll(LEDGER_STEP_NAME)) if (!/\.(ts|js|md|mjs|json|yaml|yml|sh)$/.test(m[1]!)) names.add(m[1]!);
  return [...names].slice(0, limit);
}

/** REST `/issues/<n>/comments` rows as the operator check reads them. THROWS on a malformed payload. */
export function parseIssueCommentsRest(raw: string): RevalidationComment[] {
  return splitConcatenatedJsonPages(raw).flatMap((chunk) => {
    const page = JSON.parse(chunk) as unknown;
    if (!Array.isArray(page)) throw new Error(`parseIssueCommentsRest: expected a JSON array page, got ${typeof page}`);
    return (page as Array<Record<string, unknown>>).map((r) => {
      const user = (r.user ?? {}) as { login?: unknown; type?: unknown };
      return {
        ...(typeof r.id === "number" && Number.isSafeInteger(r.id) ? { id: r.id } : {}),
        authorLogin: String(user.login ?? ""),
        authorType: String(user.type ?? "User"),
        authorAssociation: String(r.author_association ?? "NONE"),
        createdAt: String(r.created_at ?? ""),
        ...(r.updated_at !== undefined ? { updatedAt: String(r.updated_at) } : {}),
        body: String(r.body ?? ""),
      };
    });
  });
}

/** One `pulls/<n>` REST read, reduced by `--jq` to `{ state, merged_at, closed_at }`. */
export function pullStateFromRest(raw: string): PullStateFact {
  const row = JSON.parse(raw) as { state?: unknown; merged_at?: unknown; closed_at?: unknown };
  if (row.state === "open") return { state: "open" };
  if (row.state !== "closed") throw new Error(`pullStateFromRest: unexpected state ${JSON.stringify(row.state)}`);
  if (typeof row.merged_at === "string") return { state: "merged", at: row.merged_at };
  return { state: "closed", ...(typeof row.closed_at === "string" ? { at: row.closed_at } : {}) };
}

/** The task's one shard under origin/main's `shardsDir` (repo-relative, from {@link resolveRepoLayout}) and the commit
 *  that last set its status or retirement line. */
export function planTaskStateAtOriginMain(runGit: (args: string[]) => string, taskId: string, shardsDir: string): PlanTaskFact | undefined {
  const shards = runGit(["ls-tree", "--name-only", "origin/main", `${shardsDir}/`]).split("\n")
    .filter((p) => p.endsWith(".yaml") && (p === `${shardsDir}/${taskId}.yaml` || p.startsWith(`${shardsDir}/${taskId}-`)));
  if (shards.length !== 1) return undefined;
  const path = shards[0]!;
  const fact = planTaskFactFromShard(path, runGit(["show", `origin/main:${path}`]), taskId, undefined);
  if (fact?.terminal === undefined) return fact;
  const commit = runGit(["log", "-1", "--format=%h", "-G", "^[[:space:]]*(status|retirement):", "origin/main", "--", path]).trim();
  return { ...fact, ...(commit ? { commit } : {}) };
}

// ── Production ports ─────────────────────────────────────────────────────────────────────────────

/** The ledger window the garden reads: its own prior verdicts (a week of them) and read-model runs. */
export const ISSUE_REVALIDATION_LEDGER_WINDOW_MS = 8 * 24 * 60 * 60 * 1000;

export interface ProductionIssueRevalidationOpts {
  owner: string;
  repo: string;
  stateDir: string;
  /** The daemon's own checkout: its origin/main is the evidence the judge reads. */
  repoRoot: string;
  operatorLogins?: readonly string[];
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** The reconciler's referent derivation, built where the plan and the batched gateway live. */
  referentVerdicts: IssueRevalidationPorts["referentVerdicts"];
  hasReferent: IssueRevalidationPorts["hasReferent"];
  /** The judge model's raw text for a prompt (one spawn). */
  judgeText: IssueRevalidationJudgeText;
  clock?: Clock;
  policy?: () => IssueRevalidationPolicy;
  /** `gh` reads through the shared, paced async transport. */
  readText?: (args: string[]) => Promise<string>;
  /** Closes and comments through the escalation issue gateway, the one audited write path. */
  issues?: Pick<AsyncIssueGateway, "closeWithComment" | "comment">;
  runGit?: (args: string[]) => string;
  readLedgerRows?: (steps: readonly string[], sinceIso: string) => Array<Record<string, unknown>>;
  /** W1-T9696: the daemon's state root; a conversion stages in its landing queue, never landed on the loop. */
  landingStateRoot?: string;
  /** A non-self managed target: its verdict history is only rows whose `issue_url` names `owner/repo`. */
  managedTarget?: boolean;
}

/** Whether a verdict row belongs to this repository's history: a row naming another repository's issue never
 *  does, and a row naming none (no `issue_url`) only on the self repo, whose history predates per-target passes. */
function verdictRowNamesRepository(row: Record<string, unknown>, repoArg: string, managedTarget: boolean): boolean {
  const named = typeof row.issue_url === "string" ? /github\.com\/([^/]+\/[^/]+)\/issues\//i.exec(row.issue_url)?.[1] : undefined;
  return named === undefined ? !managedTarget : named.toLowerCase() === repoArg.toLowerCase();
}

/** The garden's ports as the daemon builds them. Reads are lazy and read once per pass. */
export function productionIssueRevalidationPorts(opts: ProductionIssueRevalidationOpts): IssueRevalidationPorts {
  const clock = opts.clock ?? systemClock;
  const readText = opts.readText ?? ((args: string[]) => ghTextAsync(args));
  const issues = opts.issues ?? ghIssueGatewayAsync(opts.owner, opts.repo);
  const runGit = opts.runGit ?? ((args: string[]) => hostWorktreeGit(opts.repoRoot, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }));
  const readLedgerRows = opts.readLedgerRows ?? ((steps: readonly string[], since: string, recovery = false) => {
    const rotationWindowMs = recovery ? Math.max(ISSUE_REVALIDATION_LEDGER_WINDOW_MS, clock.now() - Date.parse(since))
      : ISSUE_REVALIDATION_LEDGER_WINDOW_MS;
    const read = readLedgerUnionRecordsSync(opts.stateDir, { step: steps, since, rotationWindowMs, minRotations: 1,
      refuseIncomplete: recovery });
    if (!read.ok) throw new Error(`issue-revalidation ledger union unreadable: ${read.unread.join(", ") || "incomplete"}`);
    return read.rows;
  });
  const repoArg = `${opts.owner}/${opts.repo}`;
  // W1-T14998: escalation issues are listed and read where they are filed; pull requests stay on the code repository.
  const destination = hostEscalationDestination();
  const [issueOwner, issueRepo] = escalationIssueRepository(opts.owner, opts.repo, () => destination);
  const issueRepository = `${issueOwner}/${issueRepo}`;
  const routedElsewhere = issueRepository.toLowerCase() !== repoArg.toLowerCase();
  const issueRepoFor = (url?: string) => routedElsewhere && url && issueUrlRepository(url)?.toLowerCase() === repoArg.toLowerCase()
    ? repoArg : issueRepository;
  const ownsTarget = () => {
    // The daemon writes its target beside the ledger before launching the garden child.
    try {
      const raw = readFileIfExists(join(opts.stateDir, "daemon-target.json"));
      if (raw === undefined) return false;
      const target = JSON.parse(raw) as { owner?: unknown; repo?: unknown; isSelf?: unknown; checkoutRoot?: unknown } | null;
      return typeof target?.owner === "string" && typeof target.repo === "string" && typeof target.isSelf === "boolean" &&
        typeof target.checkoutRoot === "string" && target.checkoutRoot !== "" &&
        `${target.owner}/${target.repo}`.toLowerCase() === repoArg.toLowerCase();
    } catch (e) {
      opts.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "daemon-target", repository: repoArg, error: String((e as Error)?.message ?? e) });
      return false;
    }
  };
  const adminReads = new Map<string, Promise<boolean>>();
  // A configured escalation repository is a pool other code repositories file in, even when it is this one. The registry's
  // route names no destination here, so a listing from another repository is a pool as well (W1-T18240).
  const pooled = destination.outcome === "named" || routedElsewhere;
  const sinceIso = () => fixedClock(clock.now() - ISSUE_REVALIDATION_LEDGER_WINDOW_MS).iso();
  let ownRows: Array<Record<string, unknown>> | undefined;
  const rows = () => (ownRows ??= readLedgerRows([ISSUE_REVALIDATION_VERDICT_STEP, "read_model.consistency", QUESTION_ANSWERED_STEP], sinceIso()));
  const histories = new Map<string, ReadonlyMap<number, PriorVerdict>>();
  const history = (repository: string) => {
    let prior = histories.get(repository);
    if (prior === undefined) {
      prior = priorVerdictsFromRows(rows().filter(r => verdictRowNamesRepository(r, repository, opts.managedTarget === true || routedElsewhere && repository === repoArg)));
      histories.set(repository, prior);
    }
    return prior;
  };
  let listed: RevalidationIssue[] = [];
  let stepRows: Array<Record<string, unknown>> | undefined;
  let commits: MainCommit[] | undefined;
  let feedbackEntries: readonly FeedbackEntry[] | undefined;
  let shardList: string | undefined;
  return {
    policy: () => {
      const policy = (opts.policy ?? loadIssueRevalidationPolicy)();
      if (policy.mode !== "shadow" || !opts.managedTarget || !ownsTarget()) return policy;
      const acts = loadIssueRevalidationPolicy().mode === "act";
      return { ...policy, closeRecoveredNoStartPages: acts, closeAnsweredQuestions: acts };
    },
    operatorLogins: opts.operatorLogins,
    clock,
    log: opts.log,
    listOpenIssues: async () => {
      adminReads.clear();
      histories.clear();
      ownRows = undefined;
      // W1-T14998: from a pool this garden judges (and closes) only the issues that record this code repository, or
      // record none and live in it; unrouted, its own repository's issues as before, less another's recorded ones.
      listed = parseOpenIssuesRest(await readText(openIssuesRestArgs(issueOwner, issueRepo)))
        .filter((issue) => pooled ? pooledIssueIsCodeRepositorys(issue, repoArg, issueRepository)
          : !recordsAnotherCodeRepository(issue.body, repoArg));
      if (routedElsewhere && ownsTarget()) {
        try {
          const legacy = parseOpenIssuesRest(await readText(openIssuesRestArgs(opts.owner, opts.repo)));
          listed.push(...legacy.filter(issue => issueRepoFor(issue.url) === repoArg && isNoStartPage(issue) &&
            !recordsAnotherCodeRepository(issue.body, repoArg)));
        } catch (e) {
          opts.log(ISSUE_REVALIDATION_FAILED_STEP, { stage: "list-legacy-no-start", repository: repoArg, error: String((e as Error)?.message ?? e) });
        }
      }
      stepRows = undefined;
      commits = undefined;
      shardList = undefined;
      feedbackEntries = undefined;
      return listed;
    },
    listComments: async (n, url) => parseIssueCommentsRest(await readText(["api", `repos/${issueRepoFor(url)}/issues/${n}/comments?per_page=100`, "--paginate"])),
    isRepoAdmin(login, url) {
      const repository = issueRepoFor(url);
      const key = `${repository}/${login.toLowerCase()}`;
      let read = adminReads.get(key);
      if (read === undefined) {
        read = readText(["api", `repos/${repository}/collaborators/${encodeURIComponent(login)}/permission`]).then(raw => {
          const permission = (JSON.parse(raw) as { permission?: unknown } | null)?.permission;
          if (permission === "admin") return true;
          if (permission === "write" || permission === "read" || permission === "none") return false;
          throw new Error("unreadable repository permission");
        });
        adminReads.set(key, read);
      }
      return read;
    },
    answeredOrigins: () => {
      // W1-T18958: a checkout's store holds only the answers read since that checkout began, and a managed daemon keeps
      // its answers in another checkout. The rows beside this instance's own ledger outlive both.
      const origins = readAnsweredCommentOrigins(opts.repoRoot);
      for (const { step, origin } of rows()) {
        if (step === QUESTION_ANSWERED_STEP && typeof origin === "string" && ANSWER_COMMENT_ORIGIN_RE.test(origin)) origins.add(origin);
      }
      return origins;
    },
    triageSettlement: (feedbackId, issueUrl) => {
      const settlement = readFeedbackSettlement(opts.repoRoot, feedbackId, () => (feedbackEntries ??= listFeedback(opts.repoRoot)));
      // An issue in the code repository can be public, and the reason can name private plan records.
      return settlement && { ...settlement, quoteReason: !issueUrl.toLowerCase().startsWith(`https://github.com/${opts.owner}/${opts.repo}/`.toLowerCase()) };
    },
    // W1-T16311: run.start and dispatch.claim rows since the page's newest start, through the garden's own ledger read.
    queueDispatchStartAfter: (afterIso) => newestQueueDispatchStartAfter(
      readLedgerRows(["run.start", "dispatch.claim", "daemon.spawn_infra_blocked"], afterIso, true).filter(row => {
        if (row.step !== "run.start" || typeof row.repo !== "string") return true;
        const repo = row.repo.trim().replace(/\/+$/, "").toLowerCase();
        return repo === opts.repo.toLowerCase() || repo === repoArg.toLowerCase();
      }), afterIso),
    codeRepository: repoArg,
    pullState: async (n) => pullStateFromRest(await readText(["api", `repos/${repoArg}/pulls/${n}`, "--jq", "{state: .state, merged_at: .merged_at, closed_at: .closed_at}"])),
    // One tree listing per pass, however many BLOCKED issues ask for a shard.
    planTaskState: (taskId) => planTaskStateAtOriginMain((args) => (args[0] === "ls-tree" ? (shardList ??= runGit(args)) : runGit(args)), taskId,
      relative(opts.repoRoot, join(resolveRepoLayout(opts.repoRoot).planDir, "tasks.d"))),
    referentVerdicts: opts.referentVerdicts,
    hasReferent: opts.hasReferent,
    livenessVerdict: (gardener) => {
      const path = overseerStatePath(opts.stateDir);
      // One descriptor for both the age and the content, so the two describe the same file.
      let fd: number | undefined;
      try {
        fd = openSync(path, "r");
        const mtime = fstatSync(fd).mtimeMs;
        const state = JSON.parse(readFileSync(fd, "utf8")) as { episodes?: Record<string, { kind?: string; since?: string }> };
        return livenessVerdictFromOverseerState(gardener, state, mtime, clock.now());
      } catch (e) {
        // An unreadable overseer state is an unknown verdict, never a resolved one.
        return { verdict: "unknown", reason: `the overseer's state could not be read (${String((e as Error)?.message ?? e).slice(0, 120)})` };
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    },
    readModelVerdict: (taskId) => readModelVerdictFromRows(taskId, rows()),
    priorVerdicts: () => history(issueRepository),
    priorVerdictForIssue: (issue) => history(issueRepoFor(issue.url)).get(issue.number),
    evidence: (issue) => {
      const facts: string[] = [];
      for (const name of evidenceNames(issue)) {
        try {
          const hits = runGit(["grep", "-l", "-F", "-e", name, "origin/main", "--", "src", "scripts", "deploy", "test"])
            .split("\n").filter(Boolean).map((l) => l.replace(/^origin\/main:/, ""));
          facts.push(hits.length > 0 ? `\`${name}\` appears on origin/main in ${hits.length} file(s): ${hits.slice(0, 3).join(", ")}` : `\`${name}\` does not appear on origin/main`);
        } catch (e) {
          // git grep exits 1 on no match: that is the fact "absent", not an unread one.
          const status = (e as { status?: number }).status;
          facts.push(status === 1 ? `\`${name}\` does not appear on origin/main` : `\`${name}\` could not be searched (${String((e as Error)?.message ?? e).slice(0, 120)})`);
        }
      }
      const steps = [...new Set(listed.flatMap((i) => evidenceNames(i)).filter((n) => LEDGER_STEP_NAME_WHOLE.test(n) && !/\.(ts|js|md|mjs|json|yaml|yml|sh)$/.test(n)))];
      try {
        stepRows ??= steps.length === 0 ? [] : readLedgerRows(steps, fixedClock(clock.now() - 48 * 60 * 60 * 1000).iso());
        for (const name of evidenceNames(issue).filter((n) => steps.includes(n))) {
          const mine = stepRows.filter((r) => r.step === name);
          const newest = mine.map((r) => String(r.ts)).sort().pop();
          facts.push(mine.length > 0
            ? `ledger step ${name}: ${mine.length} row(s) in the last 48 h, newest ${newest}`
            : `ledger step ${name}: 0 row(s) in the last 48 h — absence only: a misread or unwritten step reads 0 too, so this proves no fix`);
        }
      } catch (e) {
        // An unread ledger is told to the judge as such, so it cannot read silence as "no rows".
        facts.push(`the ledger could not be read (${String((e as Error)?.message ?? e).slice(0, 120)})`);
      }
      try {
        // One log per pass, from the oldest issue it judges.
        const since = [...listed, issue].map((i) => i.createdAt).sort()[0]!;
        commits ??= parseMainCommitLog(runGit(["log", "origin/main", `--since=${since}`, `--format=${MAIN_COMMIT_LOG_FORMAT}`]));
        const naming = commitsNamingIssue(issue, commits);
        facts.push(...(naming.length > 0
          ? naming.map((c) => `commit ${c.sha} on origin/main names #${issue.number}: ${c.subject}`)
          : [`no origin/main commit since the issue opened names #${issue.number} in its subject — absence only`]));
      } catch (e) {
        // An unread log is told as unread, so the judge cannot take it for "no commit names this issue".
        facts.push(`main's commit log could not be read (${String((e as Error)?.message ?? e).slice(0, 120)})`);
      }
      return { facts };
    },
    judge: async (issue, issueClass, evidence) => {
      let identity = unavailableIdentity("legacy-text-only"), observed = false;
      const text = await opts.judgeText(buildIssueRevalidationPrompt(issue, issueClass, evidence), issue.number, value => {
        observed = true;
        try { identity = closedJudgeIdentity(value); } catch {
          // A malformed observer payload loses attribution, never the already-returned judge text.
          identity = unavailableIdentity("receipt-build-failed");
        }
      });
      const parsed = parseIssueRevalidationJudgment(text);
      return { ...parsed.verdict, judgeEvidence: { version: 1, source: observed ? "model" : "legacy", ...identity,
        parser_state: parsed.parser_state, ...(parsed.parsed_verdict ? { parsed_verdict: parsed.parsed_verdict } : {}), evidence_state: parsed.evidence_state } };
    },
    close: async (url, comment, reason) => {
      const gateway = opts.issues === undefined && routedElsewhere && issueRepoFor(url) === repoArg
        ? ghIssueGatewayAsync(opts.owner, opts.repo, { destination: () => ({ outcome: "named", repository: repoArg }) }) : issues;
      if (!gateway.closeWithComment) throw new Error("the issue gateway cannot close");
      await gateway.closeWithComment(url, comment, ...(reason ? [reason] as const : []));
    },
    comment: async (url, body) => {
      if (!issues.comment) throw new Error("the issue gateway cannot comment");
      await issues.comment(url, body);
    },
    fileConversion: async (issue, verdict) => {
      const id = issueFeedbackId(opts.owner, opts.repo, issue.number);
      if (feedbackCaptured(opts.repoRoot, id, opts.landingStateRoot)) return id;
      const raw = renderIssueRaw({ owner: opts.owner, repo: opts.repo, number: issue.number, title: issue.title, body: issue.body,
        state: "open", createdAt: issue.createdAt, url: issue.url, labels: issue.labels });
      stageFeedbackCapture(opts.repoRoot, opts.landingStateRoot, { id, raw: `${raw}\n\nissue-revalidation (W1-T8864): ${verdict.reason}`, origin: `issue#${issue.number}` });
      return id;
    },
  };
}

/** W1-T12549: a worker result that failed is not a judge answer. Thrown after its spend is recorded. */
export class JudgeWorkerFailedError extends RmdError {
  constructor(readonly subtype: string) {
    super("gardener", GENERIC_EXIT_CODE, `worker result failed (${subtype})`, { subtype });
    this.name = "JudgeWorkerFailedError";
  }
}

function failedResultSubtype(result: WorkerResult): string | undefined {
  if (result.subtype === "success" && !result.isError && !result.apiError) return undefined;
  if (typeof result.subtype !== "string" || result.subtype === "") return "no subtype";
  return result.subtype;
}

function judgeFallbackArm(result: WorkerResult, pin: WorkerProviderId | undefined, selected: WorkerProviderId | undefined): string | undefined {
  // Cash mounts can already yield to a subscription inside the router. Confirm which arm failed.
  if (pin !== "cash" || selected !== "cash" || result.provider !== "cash") return undefined;
  return result.subtype === "openweight_error" || result.subtype === "cash_allowance_exhausted" ? result.subtype : undefined;
}

/** One tool-less judge request, with at most one retry on a subscription and a spend receipt for each attempt. */
export function issueRevalidationJudgeText(opts: { mount: Mount; cwd: string; settingsFile: string; spawn?: typeof spawnWorker; config?: Config }): IssueRevalidationJudgeText {
  const spawn = opts.spawn ?? benchmarkNonDispatchSpawn("escalation-summary");
  return async (prompt, issueNumber, observe) => {
    const identity = { taskId: "ISSUE-REVALIDATION", runId: `issue-revalidation-${issueNumber}-${createHash("sha256").update(prompt).digest("hex").slice(0, 12)}` };
    let assignmentId: string | undefined, unstartedRecorded = false;
    const selections = new Map<string, { signature: string; provider: WorkerProviderId; model: string }>(), departed = new Set<string>();
    let identityInvalid = false, identityConflict = false, unknownFallback = false;
    const recordedIds = new Set<string>(), unkeyedResults = new WeakSet<WorkerResult>(), keyedResults = new WeakSet<WorkerResult>();
    const record = (result: WorkerResult | undefined, id: string | undefined): void => {
      if (id !== undefined && recordedIds.has(id)) return;
      if (result && (unkeyedResults.has(result) || id === undefined && keyedResults.has(result))) {
        if (id !== undefined) recordedIds.add(id);
        return;
      }
      if (id !== undefined) recordedIds.add(id);
      if (result) (id === undefined ? unkeyedResults : keyedResults).add(result);
      else if (id === undefined) { if (unstartedRecorded) return; unstartedRecorded = true; }
      try {
        let resources: ReturnType<typeof benchmarkWorkerAttemptResources> | undefined;
        try { if (result) resources = benchmarkWorkerAttemptResources(result); }
        catch { /* unreportable worker accounting is unknown, not a free call */ }
        const { billing_mode = "unknown" } = resources ?? {};
        const price = resources?.total_cost_usd, notional = resources?.notional_cost_usd;
        const priced = typeof price === "number" && Number.isFinite(price) && price >= 0;
        const path = benchmarkEvidenceLedgerPath(opts.config);
        if (path === undefined) return;
        appendLedger(path, {
          run_id: identity.runId, task_id: identity.taskId, step: "issue_revalidation.attempt_spend",
          ...attemptAssignmentJoin(id, result === undefined),
          attempt_state: result ? "result" : id ? "failed" : "not-started",
          accounting_source: "worker-result-estimate-not-invoice",
          provider: result?.provider === "claude" || result?.provider === "codex" || result?.provider === "cash" ? result.provider : "unknown",
          billing_mode, price_state: priced ? "reported" : "unknown",
          ...(priced ? { total_cost_usd: price } : {}),
          ...(typeof notional === "number" && Number.isFinite(notional) && notional >= 0 ? { notional_cost_usd: notional } : {}),
        });
      } catch { /* monetary telemetry must not change the result, rejection or existing retry flow */ }
    };
    const request = withReceiptIdentity({
      cwd: opts.cwd, permissionMode: "bypassPermissions", settingsFile: opts.settingsFile, prompt,
      model: opts.mount.model, effort: opts.mount.effort, maxTurns: opts.mount.maxTurns, tools: [],
      ...(opts.mount.provider === undefined ? {} : { mountProvider: opts.mount.provider }),
      onSelectionAssignment: assignment => {
        assignmentId = assignment.id;
        try {
          if (!ASSIGNMENT_ID.test(assignment.id) || selections.size >= 32) { identityInvalid = true; return; }
          const { provider, model } = assignment.selected;
          const signature = JSON.stringify(assignment.selected);
          if (!["claude", "codex", "cash"].includes(provider)) { identityInvalid = true; return; }
          if (selections.has(assignment.id) && selections.get(assignment.id)!.signature !== signature) identityConflict = true;
          selections.set(assignment.id, { provider, signature, model });
        } catch {
          // Unreadable selection metadata refuses attribution without altering worker execution.
          identityInvalid = true;
        }
      },
      onModelFallbackAttempt: attempt => {
        const id = attempt.selectionAssignmentId ?? attempt.result?.selectionAssignmentId;
        record(attempt.result, id);
        try {
          if (id && ASSIGNMENT_ID.test(id) && departed.size < 32) departed.add(id);
          else unknownFallback = true;
        } catch {
          // Unreadable fallback provenance cannot identify the consumed attempt; money is retained above.
          unknownFallback = true;
        }
      },
    }, identity);
    const attempt = async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
      assignmentId = undefined;
      try {
        const result = await spawn(args);
        record(result, result.selectionAssignmentId ?? assignmentId);
        return result;
      } catch (error) { record(undefined, assignmentId); throw error; }
    };
    let result = await attempt(request);
    const firstId = result.selectionAssignmentId ?? assignmentId;
    const fallbackCause = judgeFallbackArm(result, opts.mount.provider, firstId === undefined ? undefined : selections.get(firstId)?.provider);
    if (fallbackCause !== undefined) {
      const config = opts.config ?? loadConfig();
      selections.clear();
      departed.clear();
      identityInvalid = identityConflict = unknownFallback = false;
      let retried: WorkerResult | undefined;
      try {
        // Keep the auction and its eligibility rules. Disable its paid routes for this request only.
        retried = await attempt({ ...request, mountProvider: undefined,
          config: { ...config, overflow: "none", workerProviders: { ...config.workerProviders, cashFallbackWhenBlocked: false } } });
      } catch (error) {
        const subtype = error instanceof ProviderCapacityBlockedError ? fallbackCause : "spawn-rejected";
        throw Object.assign(new JudgeWorkerFailedError(subtype), { cause: error });
      } finally {
        const retryId = retried?.selectionAssignmentId ?? assignmentId;
        const selection = retryId === undefined ? undefined : selections.get(retryId);
        try {
          const path = benchmarkEvidenceLedgerPath(opts.config);
          if (path !== undefined) appendLedger(path, {
            run_id: identity.runId, task_id: identity.taskId, step: JUDGE_FALLBACK_STEP, from_provider: "cash",
            to_provider: retried?.provider ?? selection?.provider ?? null,
            model: retried?.model ?? selection?.model ?? opts.mount.model, cause: fallbackCause,
          });
        } catch (error) {
          console.error(JSON.stringify({ event: "judge.fallback_receipt_failed", reason: String((error as Error)?.name ?? "ledger-write-failed") }));
        }
      }
      result = retried;
    }
    const finalId = result.selectionAssignmentId;
    if (observe) {
      let identity: JudgeIdentity;
      try {
        identity = identityInvalid ? unavailableIdentity("invalid-assignment") : identityConflict ? unavailableIdentity("assignment-conflict") :
          finalId === undefined ? unavailableIdentity("result-assignment-unreported") : !ASSIGNMENT_ID.test(finalId) ? unavailableIdentity("invalid-assignment") :
          !selections.has(finalId) ? unavailableIdentity("assignment-not-observed") : unknownFallback ? unavailableIdentity("fallback-assignment-unavailable") :
          finalId !== assignmentId || departed.has(finalId) ? unavailableIdentity("superseded-assignment") :
          selections.get(finalId)!.provider !== result.provider ? unavailableIdentity("provider-mismatch") :
          { identity_state: "observed", selection_assignment_id: finalId };
      } catch {
        // Optional final-result metadata failure is unavailable evidence, not a new worker failure.
        identity = unavailableIdentity("receipt-build-failed");
      }
      try { observe(identity); } catch { /* optional receipt observers cannot change the worker result */ }
    }
    const failed = failedResultSubtype(result);
    if (failed !== undefined) throw new JudgeWorkerFailedError(failed);
    return result.text;
  };
}
