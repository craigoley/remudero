/**
 * lib/escalation-triage.ts — who decides whether an escalation needs the operator (W1-T8868).
 *
 * The residual escalation judge ({@link import("./escalate.js").judgeEscalation}) can only say
 * deliver | demote, and only the fix-rung producers ever ask it. This module is the wider question,
 * answered for EVERY escalation at the one funnel (`escalate.ts`): is it
 *   - `auto_resolve` — a reversible executor from a CLOSED set can act on it, or
 *   - `digest`       — the operator rarely acts on this class (escalation-precision.ts's tier), or
 *   - `deliver`      — it needs the operator.
 *
 * DETERMINISTIC RULES DECIDE FIRST. The model judge only ever sees the REMAINDER, and chooses
 * between `digest` and `deliver` — plus ONE action, `fleet_answer`, and only for an escalation the
 * sweep marked {@link TriageSubject.answerable} (W1-T15393): a PR clarification that an answer re-arms
 * the fix rung for. That answer does exactly what the operator's own reply would do, through the same
 * `pendingAnswer` row; every gate the next fix round crosses is unchanged. The verdict is ignored
 * entirely once a rule has decided, and {@link fleetAnswerRefusal}'s guards run before it is taken.
 *
 * THE POLARITY is the judge's own: when in doubt, DELIVER. MANUAL and HARD_STOP are operator-owned
 * by definition and are never auto-resolved and never digested; an unreadable input, a thrown rule
 * or a failed executor all land on `deliver`.
 *
 * This file is PURE (no I/O, no ledger): `escalate.ts` supplies the evidence, acts on the outcome,
 * and ledgers it. SHADOW MODE (the shipped default) ledgers the would-be outcome and still delivers.
 */

import type { EscalationSignalTier } from "./escalation-precision.js";

/** The CLOSED set of reversible executors an auto-resolve may name. No free text. W1-T15393 added
 *  `fleet_answer`, the only one the model judge may select (see {@link triageEscalation}). */
export const TRIAGE_ACTIONS = ["feedback_reply", "plan_amendment_pr", "rekick_once", "apply_default", "fleet_answer"] as const;
export type TriageAction = (typeof TRIAGE_ACTIONS)[number];

/** `shadow` ledgers the would-be outcome and still delivers; `act` follows the outcome. */
export type EscalationTriageMode = "shadow" | "act";

/** The structural slice of an escalation triage reads. Declared here (not imported from escalate.ts)
 *  so this module stays dependency-free; `Escalation` satisfies it. */
export interface TriageSubject {
  readonly class: "BLOCKED" | "MANUAL" | "HARD_STOP" | "GRILL";
  readonly taskId: string;
  readonly summary: string;
  readonly detail: string;
  readonly recommendation: string;
  /** W1-T15393: set by the sweep only when an answer would re-arm this PR's fix rung (`fleetAnswerWouldRearm`). */
  readonly answerable?: "fix-constraint";
}

/** The model judge's verdict, as `escalate.ts` already types it. `constraint` is read only for `answer`. */
export interface TriageModelVerdict {
  readonly decision: "demote" | "deliver" | "answer";
  readonly reason: string;
  readonly constraint?: string;
  /** W1-T15393: the kind the judge declares its constraint to be; only a {@link FLEET_ANSWER_KINDS} kind is acted on. */
  readonly constraintKind?: string;
}

/** What the caller knows that the escalation text does not. Every field is optional: an absent field
 *  means that rule does not fire, never that it fires by default. */
export interface TriageEvidence {
  /** escalation-precision's tier for this class (`issue` = the operator usually acts). */
  readonly classTier?: EscalationSignalTier;
  /** `shouldApplyDefault` said yes for this question (seen, and its adaptive window has passed). */
  readonly defaultApplies?: boolean;
  /** The failure behind a block is NEW since the last strike, and this head/contract revision has
   *  been re-kicked `priorRekicks` times already. */
  readonly rekick?: { readonly newFailureSinceLastStrike: boolean; readonly priorRekicks: number };
  /** W1-T15393: the constraint of the fleet answer already given for this task at this escalation's head. */
  readonly fleetAnswerAtHead?: string;
}

export type TriageOutcome =
  | { readonly kind: "auto_resolve"; readonly action: TriageAction; readonly reason: string; readonly decidedBy: "rule" }
  | { readonly kind: "auto_resolve"; readonly action: "fleet_answer"; readonly reason: string; readonly decidedBy: "model";
      readonly constraint: string }
  | { readonly kind: "digest"; readonly reason: string; readonly decidedBy: "rule" | "model" }
  | { readonly kind: "deliver"; readonly reason: string; readonly decidedBy: "rule" | "model" | "default" };

/** Classes that always reach the operator: never auto-resolved, never digested. */
const OPERATOR_OWNED: ReadonlySet<string> = new Set(["MANUAL", "HARD_STOP"]);

/** A triage GRILL whose `ALREADY_DECIDED` citation did not resolve and whose recommendation is to
 *  file the request as a task — the one grill whose answer is already computed (triage.ts's
 *  `unresolvedCitationGrill`). */
function isUnresolvedCitationGrill(e: TriageSubject): boolean {
  return (
    e.class === "GRILL" &&
    e.recommendation === "file-as-task" &&
    e.detail.includes("ALREADY_DECIDED was claimed but") &&
    /\bfeedback#\S+/.test(e.summary)
  );
}

/** A stale-proof refusal (pr-open.ts): a filed proof already passes at the merge base and the
 *  recommendation is a plan-only proof amendment. */
function isStaleProofRefusal(e: TriageSubject): boolean {
  return (
    e.class === "BLOCKED" &&
    e.recommendation === "amend-proof" &&
    e.summary.includes("a filed proof already passes at the merge base")
  );
}

/** The deterministic rules, first match wins. Returns undefined for the REMAINDER. */
function ruleOutcome(e: TriageSubject, evidence: TriageEvidence): TriageOutcome | undefined {
  if (isUnresolvedCitationGrill(e)) {
    return {
      kind: "auto_resolve",
      action: "feedback_reply",
      decidedBy: "rule",
      reason: "the ALREADY_DECIDED citation did not resolve and the recommendation is file-as-task",
    };
  }
  if (isStaleProofRefusal(e)) {
    return {
      kind: "auto_resolve",
      action: "plan_amendment_pr",
      decidedBy: "rule",
      reason: "a stale-proof refusal whose recommendation is a plan-only proof amendment",
    };
  }
  if (e.class === "BLOCKED" && evidence.rekick && evidence.rekick.newFailureSinceLastStrike && evidence.rekick.priorRekicks === 0) {
    return {
      kind: "auto_resolve",
      action: "rekick_once",
      decidedBy: "rule",
      reason: "the failure is new since the last strike and this head has not been re-kicked",
    };
  }
  if (evidence.defaultApplies === true) {
    return {
      kind: "auto_resolve",
      action: "apply_default",
      decidedBy: "rule",
      reason: "a question with a recommendation, seen and past its adaptive window",
    };
  }
  if (evidence.classTier === "digest" || evidence.classTier === "board") {
    return {
      kind: "digest",
      decidedBy: "rule",
      reason: `the precision tier for ${e.class} is ${evidence.classTier}: the operator rarely acts on this class`,
    };
  }
  return undefined;
}

/** W1-T15393: an answer that touches the contract or a gate is a question for the operator, never a fix round's
 *  constraint. Matched on the SUBJECT, whatever the verb: any constraint naming a test, proof, criterion, gate,
 *  check, baseline, threshold or coverage is refused, because a verb list can always be phrased around. A refusal
 *  only delivers the issue to the operator, so a false match costs nothing. */
const CONTRACT_OR_GATE_SUBJECT =
  /\b(?:tests?|testing|specs?|proofs?|criteri(?:on|a)|acceptance|contracts?|gates?|checks?|baselines?|ratchets?|thresholds?|floors?|ceilings?|coverage|guards?|reviews?|reviewers?|ci|lint\w*|assertions?|expect\w*|waive\w*|exclusions?|exempt\w*|allow-?lists?|skip\w*|disabl\w*|bypass\w*|suppress\w*|no-verify)\b|\btasks?\.ya?ml\b|\b(?:tasks\.d|plan\/tasks)/i;

/** W1-T15393: an answer that sets a value on a named setting is a gate change whatever the setting is called (a coverage
 *  cut is `tierBlockPct`, not "the baseline"). Refused: "set|lower|... X to <value>", "use <n> for|as X", "key = value",
 *  "key: value", a config file, and a camelCase or snake_case name shaped like a bound. */
const SETTING_CHANGE: readonly RegExp[] = [
  /\b(?:set|reset|change|lower|raise|reduce|increase|decrease|bump|cut|move|make|put|turn|flip|switch)\b[^.;]*\bto\s+(?:[-+]?\.?\d|true\b|false\b|off\b|on\b|null\b|zero\b|none\b|disabled?\b|enabled?\b|empty\b)/i,
  /\b(?:use|make|keep|allow|accept|take)\s+[-+]?\.?\d[\d.,]*\s*%?\s+(?:for|as)\b/i,
  /\b[A-Za-z_][\w.-]*\s*(?:=|:=|:)\s*(?:[-+]?\.?\d|true\b|false\b|null\b|off\b|on\b)/i,
  /\.(?:json|ya?ml|toml|ini|env|config)\b/i,
  /\b(?:max|min|limit|tier|floor|ceiling)[A-Z]\w*/,
  /\b[a-z][a-zA-Z0-9]*(?:Pct|Percent|Threshold|Floor|Ceiling|Limit|Max|Min|Budget|Cap|Bound|Quota|Ratio|Baseline)\b/,
  /\b\w+_(?:pct|percent|threshold|floor|ceiling|limit|max|min|budget|cap|bound|quota|ratio|baseline)\b/i,
];

/** W1-T15393: the only kinds of constraint the fleet acts on. Each steers HOW the next fix round meets the contract it
 *  already has, inside the task's own files: never what is checked, never whether a check runs. Every other kind, and a
 *  missing one, is the operator's question. An allow-list, because every deny-list round was phrased around. */
export const FLEET_ANSWER_KINDS: ReadonlySet<string> = new Set(["scope", "approach", "ordering"]);

/** W1-T15393: the stems of the fleet's own bounds and gates. A constraint naming one, in prose or inside a code
 *  identifier (`isFixStrikeExhausted`, `max_auto_resolves`), can change what that bound decides, so it is the
 *  operator's. A false match only delivers the issue. */
const BOUND_STEMS = ["strike", "exhaust", "bound", "cap", "limit", "budget", "quota", "retry", "retries", "attempt", "timeout",
  "rung", "hold", "standdown", "escalat", "needshuman", "fleetnotice", "label", "flag", "policy", "policies", "setting",
  "config", "gate", "guard", "check", "threshold", "floor", "ceiling", "max", "min", "pct", "percent", "skip", "disable",
  "bypass", "allow", "block", "ratchet", "baseline", "coverage", "lint", "review", "verify", "proof", "test", "spec",
  "assert", "expect", "waive", "exempt", "suppress", "ignore", "override", "admit", "refus", "deny", "veto", "kill"];

/** The words of an identifier: `isFixStrikeExhausted` → is fix strike exhausted; `max_auto` → max auto. */
function identifierWords(token: string): string[] {
  return token.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").split(/[\s_\-.]+/)
    .map((word) => word.toLowerCase()).filter((word) => word !== "");
}

/** W1-T15393: does `constraint` name one of the fleet's bounds, in prose or in an identifier, or force a result? */
function namesABoundOrForcesAResult(constraint: string): boolean {
  if (/\b(?:always|never)\s+(?:return|pass|succeed|fail|resolve|reject|be\s+(?:true|false))\b|\breturns?\s+(?:true|false|null|undefined|zero|0)\b/i
    .test(constraint)) return true;
  const squashed = constraint.toLowerCase().replace(/[\s_-]+/g, "");
  if (squashed.includes("standdown") || squashed.includes("needshuman") || squashed.includes("fleetnotice")) return true;
  return (constraint.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? []).some((token) =>
    identifierWords(token).some((word) => BOUND_STEMS.some((stem) => word === stem || word.startsWith(stem) && stem.length >= 4 ||
      word === `${stem}s` || word === `${stem}ed` || word === `${stem}ped` || word === `${stem}ping`)));
}

/** W1-T15393: why the model's `answer` cannot be taken for `e`, or undefined when it can. PURE. */
export function fleetAnswerRefusal(e: TriageSubject, evidence: TriageEvidence, constraint: string | undefined,
  constraintKind?: string): string | undefined {
  if (e.answerable !== "fix-constraint") return "the sweep did not mark this escalation as one an answer re-arms";
  if (e.class !== "BLOCKED") return `${e.class} is never answered by the fleet`;
  if (evidence.fleetAnswerAtHead !== undefined) {
    return `the fleet already answered this task at this head ("${evidence.fleetAnswerAtHead}") and it is held again`;
  }
  if (typeof constraint !== "string" || constraint.trim() === "") return "the answer carries no constraint";
  if (typeof constraintKind !== "string" || !FLEET_ANSWER_KINDS.has(constraintKind.trim().toLowerCase())) {
    return `the answer's kind (${typeof constraintKind === "string" && constraintKind.trim() !== "" ? constraintKind.trim().slice(0, 40) : "none"}) ` +
      `is not one the fleet acts on (${[...FLEET_ANSWER_KINDS].join(", ")})`;
  }
  if (CONTRACT_OR_GATE_SUBJECT.test(constraint)) return "the answer touches the contract or a gate";
  if (SETTING_CHANGE.some((pattern) => pattern.test(constraint))) return "the answer sets a value on a named setting";
  if (namesABoundOrForcesAResult(constraint)) return "the answer names one of the fleet's bounds or gates, or forces a result";
  return undefined;
}

/**
 * Triage ONE escalation. Total: it never throws; any failure is a `deliver`.
 *
 * Order: operator-owned classes → deterministic rules → the model's verdict (remainder only) →
 * `deliver`. With no `modelVerdict` the remainder is `deliver` with `decidedBy: "default"`, which is
 * how a caller learns the model is worth asking.
 */
export function triageEscalation(
  e: TriageSubject,
  evidence: TriageEvidence = {},
  modelVerdict?: TriageModelVerdict,
): TriageOutcome {
  try {
    if (!["BLOCKED", "MANUAL", "HARD_STOP", "GRILL"].includes(e.class) ||
        [e.taskId, e.summary, e.detail, e.recommendation].some((value) => typeof value !== "string")) {
      return { kind: "deliver", decidedBy: "rule", reason: "unreadable escalation input" };
    }
    if (OPERATOR_OWNED.has(e.class)) {
      return { kind: "deliver", decidedBy: "rule", reason: `${e.class} is operator-owned by rule` };
    }
    if (!evidence || typeof evidence !== "object" ||
        (evidence.classTier !== undefined && !["issue", "digest", "board"].includes(evidence.classTier)) ||
        (evidence.defaultApplies !== undefined && typeof evidence.defaultApplies !== "boolean") ||
        (evidence.fleetAnswerAtHead !== undefined && typeof evidence.fleetAnswerAtHead !== "string") ||
        (evidence.rekick !== undefined && (!evidence.rekick ||
          typeof evidence.rekick.newFailureSinceLastStrike !== "boolean" ||
          !Number.isInteger(evidence.rekick.priorRekicks) || evidence.rekick.priorRekicks < 0))) {
      return { kind: "deliver", decidedBy: "rule", reason: "unreadable triage evidence" };
    }
    const byRule = ruleOutcome(e, evidence);
    if (byRule) return byRule;
    if (modelVerdict?.decision === "answer" && typeof modelVerdict.reason === "string") {
      const refused = fleetAnswerRefusal(e, evidence, modelVerdict.constraint, modelVerdict.constraintKind);
      if (refused !== undefined) return { kind: "deliver", decidedBy: "rule", reason: `fleet answer refused: ${refused}` };
      return { kind: "auto_resolve", action: "fleet_answer", decidedBy: "model", reason: modelVerdict.reason,
        constraint: modelVerdict.constraint!.trim() };
    }
    if (modelVerdict?.decision === "demote" && typeof modelVerdict.reason === "string") {
      return { kind: "digest", decidedBy: "model", reason: modelVerdict.reason };
    }
    if (modelVerdict?.decision === "deliver" && typeof modelVerdict.reason === "string") {
      return { kind: "deliver", decidedBy: "model", reason: modelVerdict.reason };
    }
    return { kind: "deliver", decidedBy: "default", reason: "no rule applied and no model verdict" };
  } catch (err) {
    return {
      kind: "deliver",
      decidedBy: "rule",
      reason: `triage failed (${err instanceof Error ? err.message : String(err)}) — delivering`,
    };
  }
}

// ── Policy (plan/policy.yaml `escalationTriage:`) ──────────────────────────────────────────

/** BACKSTOP: at most this many auto-resolves per pass — the design guardrail; the parser clamps any policy value to it. */
export const DEFAULT_MAX_AUTO_RESOLVES_PER_PASS = 5;

export interface EscalationTriagePolicy {
  readonly mode: EscalationTriageMode;
  readonly maxAutoResolvesPerPass: number;
}

export const DEFAULT_ESCALATION_TRIAGE_POLICY: EscalationTriagePolicy = {
  mode: "shadow",
  maxAutoResolvesPerPass: DEFAULT_MAX_AUTO_RESOLVES_PER_PASS,
};

/** Parse an already-yaml-parsed `plan/policy.yaml` mapping's OPTIONAL `escalationTriage:` block. Pure.
 *  Absent → shadow. A present block that is unreadable also yields shadow (never `act` by accident). */
export function parseEscalationTriagePolicy(root: unknown): EscalationTriagePolicy {
  const block = (root as { escalationTriage?: unknown } | null | undefined)?.escalationTriage;
  if (block === null || typeof block !== "object") return DEFAULT_ESCALATION_TRIAGE_POLICY;
  const { mode, maxAutoResolvesPerPass } = block as Record<string, unknown>;
  if ((mode !== undefined && mode !== "act" && mode !== "shadow") ||
      (maxAutoResolvesPerPass !== undefined && (typeof maxAutoResolvesPerPass !== "number" ||
        !Number.isInteger(maxAutoResolvesPerPass) || maxAutoResolvesPerPass < 0))) {
    return DEFAULT_ESCALATION_TRIAGE_POLICY;
  }
  const cap =
    typeof maxAutoResolvesPerPass === "number" && Number.isInteger(maxAutoResolvesPerPass) && maxAutoResolvesPerPass >= 0
      ? Math.min(maxAutoResolvesPerPass, DEFAULT_MAX_AUTO_RESOLVES_PER_PASS)
      : DEFAULT_MAX_AUTO_RESOLVES_PER_PASS;
  return { mode: mode === "act" ? "act" : "shadow", maxAutoResolvesPerPass: cap };
}

/** One pass's auto-resolve allowance. Mutable by design: a pass shares ONE of these. */
export interface TriagePass {
  readonly max: number;
  used: number;
}

export function newTriagePass(max: number = DEFAULT_MAX_AUTO_RESOLVES_PER_PASS): TriagePass {
  return { max: Number.isInteger(max) && max >= 0 ? Math.min(max, DEFAULT_MAX_AUTO_RESOLVES_PER_PASS) : 0, used: 0 };
}

/** Take one auto-resolve from the pass; false once the cap is spent. */
export function takeAutoResolve(pass: TriagePass): boolean {
  if (!Number.isInteger(pass.used) || pass.used < 0 || !Number.isInteger(pass.max) ||
      pass.used >= Math.min(pass.max, DEFAULT_MAX_AUTO_RESOLVES_PER_PASS)) return false;
  pass.used += 1;
  return true;
}
