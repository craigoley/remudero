import { buildFixProgressInput, rowPrNumber } from "./fix-progress-judge.js";
import { spendRoleOf } from "./spend-rows.js";
import { currentStallDepth, economicsRedSet, fixRoundEconomics, rowsOfPr, shadowRowsOfPr } from "./fix-round-economics.js";
import { dropDerivativeAggregateCiFailure } from "./derivative-ci-failure.js";

type Row = Record<string, unknown>;
type Criterion = { claim: string; met: boolean; proof_exec: string };
export interface LoopDecisionInput {
  taskId?: string;
  prNumber: number;
  prUrl: string;
  headSha: string;
  reviewInputDigest?: string;
  reviewState: string;
  checksGreen: boolean;
  mergeClean: boolean;
  changedFiles?: readonly string[];
  pushThroughFollowUp?: boolean;
  /** The head's failing check names, as the sweep read them (populated when its checks are red). */
  ciFailures?: readonly string[];
  /** The files the head conflicts on with its base, as the sweep read them (populated when it is dirty). */
  conflictedFiles?: readonly string[];
  ledger: readonly Row[];
}
export interface LoopDecision {
  trigger: "repeated-claim" | "needs-scope-or-design" | "economics-restructure" | "repeated-change-approach";
  route: "continue" | "await-operator" | "push-through" | "split" | "close-and-rebuild";
  unmet_classes: string[];
  tokens_spent: number;
  /** When measured, the expected worker time to merge by another round and by a rebuild. */
  expected_fix_ms?: number;
  expected_restructure_ms?: number;
  /** W1-T16368: the red the PR's next round would be dispatched against, in the fix rung's red format, and the PR's
   *  completed rounds in a row on it. Set on every decision. */
  priced_red: string[];
  stall_depth: number;
}

const object = (value: unknown): Row => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const number = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
function criteriaOf(value: unknown): Criterion[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || !value.every(c => {
    const v = object(c);
    return typeof v.claim === "string" && v.claim.trim() !== "" && typeof v.met === "boolean" && typeof v.proof_exec === "string";
  })) return undefined;
  return value as Criterion[];
}

function protectedPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.split("/").some(p => p === "." || p === "..")) return true;
  return /^(?:deploy|\.github|hooks|scripts|\.git|\.ssh|\.codex|\.claude|\.aws|\.gnupg|\.config|secrets|credentials)(?:\/|$)/i.test(path) ||
    path === "src/run-task.ts" ||
    /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.netrc|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]*\.(?:pem|key|p12|pfx|keystore))$/i.test(path) ||
    // Credential stores and their owning modules (auth.json, github-app.ts, provider-auth-sessions.ts, tokens).
    /(?:^|\/)[^/]*(?:credential|secret|auth|github-app|token|keychain|review|merge|risk|gate|ledger|loop-decision|sweep|policy|classify|pr-blocker)[^/]*\.(?:[cm]?[jt]sx?|json|ya?ml)$/i.test(path);
}

/** Replay fix and review receipts until the sweep has taken a remedy for this PR. */
export function decideLoopOutcome(input: LoopDecisionInput): LoopDecision | undefined {
  if (input.reviewState !== "failure") return undefined;
  const rows = input.ledger.filter(row => {
    const url = row.repair_pr_url ?? row.pr_url;
    if (typeof url === "string") return url === input.prUrl;
    const pr = rowPrNumber(row);
    return pr !== undefined ? pr === input.prNumber : input.taskId !== undefined && input.taskId !== "unfiled" && row.task_id === input.taskId;
  });
  if (rows.some(r => r.step === "loop.decision" && r.shadow !== true ||
      r.step === "sweep.disposed" && r.loop_decision !== undefined && object(r.loop_decision).shadow !== true)) return undefined;
  const done = new Map<string, number>();
  rows.forEach((r, i) => {
    if (r.step === "fix.done" && typeof r.round_id === "string" && !done.has(r.round_id)) done.set(r.round_id, i);
  });
  const completed = new Set<string>();
  const approaches = new Map<string, Set<string>>();
  const repairedClaims = new Map<string, number>();
  let failedClaims = new Set<string>();
  let trigger: LoopDecision["trigger"] | undefined;
  let verdict: Row = {};
  let currentCriteria: Criterion[] | undefined;
  let reviewFailing = input.reviewState === "failure";
  let tokens = 0;
  for (const [index, row] of rows.entries()) {
    if (spendRoleOf(row) === "produced") {
      const usage = object(row.tokens);
      tokens += number(usage.input) + number(usage.output) + number(usage.cacheRead ?? row.cache_read_input_tokens) +
        number(usage.cacheCreation ?? row.cache_creation_input_tokens);
    }
    if (row.step === "review.posted") {
      const nextVerdict = object(row.decision_verdict);
      const next = criteriaOf(nextVerdict.criteria);
      reviewFailing = (row.state ?? nextVerdict.state) === "failure";
      failedClaims = new Set((next ?? []).filter(c => !c.met).map(c => c.claim));
      if ((row.state === "failure" || nextVerdict.state === "failure") &&
          [...failedClaims].some(c => repairedClaims.has(c) && repairedClaims.get(c)! < index)) trigger ??= "repeated-claim";
      if (row.head_sha === input.headSha &&
          (input.reviewInputDigest === undefined || row.review_input_digest === input.reviewInputDigest)) {
        verdict = nextVerdict;
        currentCriteria = next;
      }
    } else if (row.step === "fix.dispatch" && row.mode === "reviewer-unmet" && row.kind !== "proof_amendment") {
      // The producer writes dispatch at round end; its paired terminal may precede this row.
      const completedAt = typeof row.round_id === "string" ? done.get(row.round_id) : undefined;
      if (completedAt !== undefined) {
        const claims = Array.isArray(row.unmet_claims) ? row.unmet_claims : [...failedClaims];
        for (const claim of claims) if (typeof claim === "string") repairedClaims.set(claim, Math.max(index, completedAt));
      }
    } else if (row.step === "fix.done") {
      completed.add(typeof row.round_id === "string" ? row.round_id : `legacy:${index}`);
      if (reviewFailing && (row.fix_outcome === "NEEDS_SCOPE" || row.fix_outcome === "NEEDS_DESIGN")) trigger ??= "needs-scope-or-design";
    } else if (row.step === "fix.progress_judged" && row.verdict === "change-approach" && typeof row.red_class === "string" && row.red_class !== "") {
      const seen = approaches.get(row.red_class) ?? new Set<string>();
      seen.add(typeof row.input_key === "string" ? row.input_key : `row:${index}`);
      approaches.set(row.red_class, seen);
      if (seen.size >= 2) trigger ??= "repeated-change-approach";
    }
  }
  // Price the next round's red and stall depth against the whole lane's ledger, even when a rule already triggered.
  const priced = prPricedRed(input, currentCriteria === undefined ? failedClaims : new Set(currentCriteria.filter(c => !c.met).map(c => c.claim)),
    reviewFailing);
  const economics = completed.size > 0
    ? fixRoundEconomics(input.ledger, { completedRounds: completed.size, stallDepth: priced.stallDepth })
    : undefined;
  if (economics?.decision === "restructure") trigger ??= "economics-restructure";
  const amendments = new Set(rows.filter(row => row.step === "fix.scope_amendment"));
  const scopeOutcome = amendments.size > 0
    ? rowsOfPr(input.ledger, input.prUrl).findLast(row => amendments.has(row))?.outcome
    : undefined;
  const awaitsOperator = scopeOutcome === "instrument-escalated" || scopeOutcome === "workflow-escalated";
  if (awaitsOperator) trigger ??= "needs-scope-or-design";
  if (!trigger) return undefined;
  const unmet = (currentCriteria ?? []).filter(c => !c.met);
  const unmetClasses = [...new Set(unmet.map(c => c.proof_exec === "executed_pass" ? "semantic-downgrade" : c.proof_exec || "unobserved-proof"))].sort();
  if (!currentCriteria) unmetClasses.push("unavailable-review");
  const decision = {
    trigger, unmet_classes: unmetClasses, tokens_spent: tokens, priced_red: priced.red, stall_depth: priced.stallDepth,
    ...(economics ? { expected_fix_ms: economics.expectedFixMs, expected_restructure_ms: economics.expectedRestructureMs } : {}),
  };
  if (awaitsOperator) return { ...decision, route: "await-operator" };
  if (economics?.decision !== "restructure") return { ...decision, route: "continue" };
  const flagsClear = verdict.testTheater === false && verdict.criteriaTampered !== true && verdict.instrumentEntangled !== true &&
    !(Array.isArray(verdict.changesetContradictions) && verdict.changesetContradictions.length > 0) &&
    !(typeof verdict.rewardHackingGap === "number" && verdict.rewardHackingGap > 0);
  const reproduced = rows.some(r => r.step === "review.finding" && r.head_sha === input.headSha &&
    (r.reproduced === true || r.defect_reproduced === true || object(r.anchor).status === "verified"));
  const paths = input.changedFiles;
  const pushThrough = unmet.length > 0 && unmet.length * 2 <= (currentCriteria?.length ?? 0) &&
    unmet.every(c => c.proof_exec === "executed_pass") && input.checksGreen && input.mergeClean && flagsClear && !reproduced &&
    paths !== undefined && paths.length > 0 && paths.every(p => !protectedPath(p)) && input.pushThroughFollowUp !== true;
  const split = new Set(unmet.map(c => c.claim)).size >= 2 && (currentCriteria?.length ?? 0) >= 4 && new Set(paths).size >= 4;
  return { ...decision, route: pushThrough ? "push-through" : split ? "split" : "close-and-rebuild" };
}

/**
 * W1-T15403: the PR's current stall depth as the fix rung prices it (W1-T15388): its completed rounds in a row on the
 * red its NEXT round would be dispatched against, over the shadow's view of this PR's rows. That red is the PR's
 * current one, in the fix rung's mode order (prompt-render.ts FIX_MODE_RULES: a merge conflict, then CI, then the
 * review): never the latest dispatch's red, which a round that fixed CI or one claim has already left behind.
 */
function prPricedRed(input: LoopDecisionInput, unmetClaims: ReadonlySet<string>, reviewFailing: boolean): { red: string[]; stallDepth: number } {
  const taskId = input.taskId ?? `PR-${input.prNumber}`;
  const ledger = shadowRowsOfPr(input.ledger, input.prUrl, taskId);
  const red = nextRoundRed(input, ledger, unmetClaims, reviewFailing);
  const { rounds } = buildFixProgressInput({ taskId, prNumber: input.prNumber, headSha: input.headSha, currentRed: red, ledger }, economicsRedSet);
  return { red, stallDepth: currentStallDepth(rounds, red) };
}

/**
 * W1-T15403: the red the PR's next fix round would be dispatched against, in the fix rung's own red format
 * (economicsRedSet). A conflict or a CI red is the head's own conflicted files or failing checks when the sweep read
 * them (dropping the aggregate `ci` check beside real ones, as the rung's dispatch does); otherwise it falls back to
 * this PR's latest dispatch of that mode, and with neither the red is unknown and empty, which no completed round
 * matches (depth 0). A green PR with a failing review is red on its unmet claims.
 */
function nextRoundRed(input: LoopDecisionInput, ledger: readonly Row[], unmetClaims: ReadonlySet<string>, reviewFailing: boolean): string[] {
  const latestDispatch = (mode: string) => ledger.filter(row => row.step === "fix.dispatch" && row.mode === mode).at(-1);
  if (!input.mergeClean) {
    if ((input.conflictedFiles?.length ?? 0) > 0) return economicsRedSet({ mode: "merge-conflict", conflicted_files: [...input.conflictedFiles!] });
    const conflict = latestDispatch("merge-conflict");
    if (conflict !== undefined) return economicsRedSet(conflict);
  }
  if (!input.checksGreen) {
    if ((input.ciFailures?.length ?? 0) > 0) {
      const named = dropDerivativeAggregateCiFailure(input.ciFailures!.map(name => ({ name }))).map(f => f.name);
      return economicsRedSet({ mode: "ci-log", ci_failures: named });
    }
    const ci = latestDispatch("ci-log");
    return ci === undefined ? [] : economicsRedSet(ci);
  }
  return reviewFailing ? economicsRedSet({ mode: "reviewer-unmet", unmet_claims: [...unmetClaims] }) : [];
}
