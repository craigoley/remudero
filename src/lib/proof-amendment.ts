// src/lib/proof-amendment.ts — W1-T3434: THE WRITER FOR A CAPPED IMPLEMENTATION PR'S STALE PROOF.
// #5154's proof-discrimination fix worker was told to "repair the PR BODY's Acceptance block
// only," but `resolvePlanCriteriaAtHead` (review.ts) reads a trailered PR's criteria from the PLAN
// at its own head commit, never the body, so that instruction targeted an unread artifact.
//
// STANDING RULE 15 BOUNDARY (mirrors src/lib/body-repair.ts's own docblock): the implementation
// worker may PROPOSE a replacement proof; it is never handed GitHub body, branch, PR-create, or
// task-edit authority. Every entry is validated against OBSERVED state — byte-identical claim, the
// old proof is one of the review's own structured stale rows, the replacement parses under the
// reviewer's grammar, passes at head, and discriminates head from base unless it guards an invariant.
// It cannot name the plan shard declaring it. The plan-only branch carries replacement `proof:` scalars
// and any newly declared `kind: guard` fields — never `claim:`, never a second amendment for the same
// identity, and the only touch on the implementation PR itself is the guarded update-branch call
// after a merged amendment.
//
// OUT OF SCOPE: deciding when a capped review is fix-rung-actionable (sweep.ts, unchanged), the
// lower-privilege human-flagging rung (`insertPlanRepairFlag`/`dispatchPlanOnlyRepair`, W1-T3390,
// left untouched), and a taskless PR, refused shard-not-found here (its body repair is W1-T10339).

import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, isSeq, parseDocument } from "yaml";
import { RmdError } from "./errors.js";
import { fileStateProofText } from "./file-state-proof.js";
import { execFileLoopBounded } from "./loop-bounded-child.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import { execWhitelistedProof, INSTRUMENT_SURFACE, matchedLinesAreAllComments, parseWhitelistedProof, type WhitelistedProof } from "./review.js";
import { quotedProofValue, shardProofLineCarries, type ProofDiscriminationEvidence } from "./sweep.js";
import { escapeGrepLiteral, parseDiffLines, renderAcceptanceBlock } from "./plan-pr-emitter.js";
import { loadPlanForLayout, parseTasksFromYaml, readBlobsAtRefAsync, readReplacedPins, type AcceptanceCriterion, type MachineFilingAdmissionContext, type ReplacedPin, type Task } from "./plan.js";
import { machineFamily } from "./machine-filing-judge.js";
import { declaresDesignInvariant, designContractChanged, lintTask, promoteIntroducedPlanOnlyDiagnostics, type LintOpts, type LintViolation } from "./task-linter.js";
import { ghJsonAsync } from "./github-transport.js";
import { prStateFromRest, singlePrRestArgs, type GhApiFetcher, type RestPullRow } from "./open-prs-rest.js";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import { taskIdFromRunBranch } from "./status.js";
import { isTaskShardName } from "./task-shard-name.js";
import { mergeTargetFromPrUrl } from "./arm-auto-merge.js";
import { causeChain, type TaskFilesLandingResult, type TaskFileInput } from "./feedback-landing.js";
import type { PlanDestinationRepository, PlanDestinationRepositoryRead } from "./plan-destination.js";
import { judgeStaleWriteOnlyRemoval, type InstrumentRound } from "./instrument-grant.js";
import { WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";

/** One worker-proposed replacement, parsed from the fix-rung report (see {@link
 *  parseProofAmendmentProposal}) or constructed directly by a test. `claim`/`oldProof` must be
 *  byte-identical to a row in the triggering {@link ProofDiscriminationEvidence} — a worker cannot
 *  propose a correction for a criterion it was not shown, and cannot describe its own change. */
export interface ProofAmendmentProposalEntry {
  readonly claim: string;
  readonly oldProof: string;
  readonly newProof: string;
  readonly guard?: boolean;
}

/** The closed grammar a proof-discrimination worker's report uses to propose a replacement — never
 *  free prose, and never a PR-body edit (contrast {@link parseCriterionRefusals}'s `REFUSED:`
 *  block in review.ts, the same "structure over prose" discipline for a worker's bounded output).
 *  A malformed or out-of-order entry simply ends the parse; a worker that writes nothing here
 *  proposes nothing, which reads as `no-proposal` below rather than a parse failure. */
export function parseProofAmendmentProposal(report: string): ProofAmendmentProposalEntry[] {
  const lines = (report ?? "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*PROOF_AMENDMENT:\s*$/.test(line));
  if (start === -1) return [];
  const entries: ProofAmendmentProposalEntry[] = [];
  let i = start + 1;
  while (i < lines.length) {
    if (lines[i].trim() === "") {
      i++;
      continue;
    }
    const claimMatch = /^\s*\d+\.\s*claim:\s*(\S.*)$/.exec(lines[i]);
    if (!claimMatch) break;
    const oldMatch = /^\s*old_proof:\s*(\S.*)$/.exec(lines[i + 1] ?? "");
    const newMatch = /^\s*new_proof:\s*(\S.*)$/.exec(lines[i + 2] ?? "");
    if (!oldMatch || !newMatch) break;
    const entry = { claim: claimMatch[1].trim(), oldProof: oldMatch[1].trim(), newProof: newMatch[1].trim() };
    i += 3;
    if (/^\s*kind:\s*guard\s*$/.test(lines[i] ?? "")) {
      entries.push({ ...entry, guard: true });
      i++;
    } else {
      entries.push(entry);
    }
  }
  return entries;
}

/** The observed state of the implementation PR this amendment would touch — the fields {@link
 *  proofAmendmentIneligibleReason} reads. Deliberately a plain data shape, not `OpenPrView`: this
 *  module must stay importable from a unit test with no live PR at all. */
export interface ProofAmendmentPrState {
  readonly isOpen: boolean;
  readonly planOnly: boolean;
  readonly taskId?: string;
  readonly reviewState?: string;
  readonly capped?: boolean;
  readonly criteria: ReadonlyArray<{ claim: string; proof: string; met: boolean }>;
}

export type ProofAmendmentIneligibleReason =
  | "not-open"
  | "plan-only-pr"
  | "no-task-trailer"
  | "review-not-success"
  | "not-capped"
  | "unmet-criteria"
  | "no-evidence";

/** The FIVE gates the design's opening sentence names, checked in a fixed order so the reported
 *  reason is always the FIRST one a state fails, never whichever a caller happened to check. */
export function proofAmendmentIneligibleReason(
  pr: ProofAmendmentPrState,
  evidence: ProofDiscriminationEvidence | undefined,
): ProofAmendmentIneligibleReason | undefined {
  if (!pr.isOpen) return "not-open";
  if (pr.planOnly) return "plan-only-pr";
  if (!pr.taskId) return "no-task-trailer";
  // W1-T5544 — THE GATE-LOG EVIDENCE SOURCE. A PR red on `proof-discrimination` never has a posted
  // success review (review runs only once checks are green), so the three review gates below can
  // never hold for it. The gate's OWN log, read at this head, names the exact stale proofs instead —
  // the fact those gates were standing in for. `validateProofAmendmentProposal` (byte-identical
  // claim, reviewer grammar, head-vs-base discrimination) still runs unchanged after this returns.
  if (evidence?.source === "gate-log") return evidence.proofs.length === 0 ? "no-evidence" : undefined;
  if (pr.reviewState !== "success") return "review-not-success";
  if (pr.capped !== true) return "not-capped";
  if (pr.criteria.some((c) => !c.met)) return "unmet-criteria";
  if (!evidence || evidence.proofs.length === 0) return "no-evidence";
  return undefined;
}

export type ProofAmendmentRefusalReason =
  | "no-proposal"
  | "duplicate-claim"
  | "claim-not-recognised"
  | "guard-requires-invariant"
  | "parse-error"
  | "targets-plan-shard"
  | "head-moved"
  | "head-unreadable"
  | "base-unreadable"
  | "not-discriminating"
  | "shard-not-found"
  | "shard-drifted";

export interface ProofAmendmentRefusal {
  readonly reason: ProofAmendmentRefusalReason;
  readonly detail: string;
}

/** Is `whitelisted`'s target the plan shard the amendment would itself edit (or the plan monolith)?
 *  A replacement proof naming its own criterion's shard would "pass" by construction the moment the
 *  amendment writes it — evidence about the plan text, never about the implementation diff — so
 *  this is checked BEFORE either execution gate below, exactly like R-18/R-12's own before-the-spawn
 *  placement in review.ts's `execWhitelistedProof`. */
function targetsPlanShard(whitelisted: WhitelistedProof, planShardPaths: ReadonlySet<string>): boolean {
  if (whitelisted.kind !== "grep") return false;
  const target = whitelisted.args[whitelisted.args.length - 1];
  return typeof target === "string" && planShardPaths.has(target);
}

/** The reviewer's comment-only downgrade reads the grep pattern against the target file's text (review.ts
 *  `matchedLineCommentContext`); the same context here keeps a validated replacement from being capped again. */
function grepCommentContext(parsed: WhitelistedProof, cwd: string): { pattern: string; fileText: string; path: string } | undefined {
  const dialect = parsed.authorSelectedArgv !== true && parsed.args.length === 4 && parsed.args[0] === "-arn" && parsed.args[1] === "--";
  const path = dialect ? join(cwd, parsed.args[3]!) : undefined;
  return path !== undefined && existsSync(path) ? { pattern: parsed.args[2]!, fileText: readFileSync(path, "utf8"), path: parsed.args[3]! } : undefined;
}

export interface ProofAmendmentValidationInput {
  readonly headCwd: string;
  readonly baseCwd: string | undefined;
  readonly execAtHead?: (whitelisted: WhitelistedProof, cwd: string) => "pass" | "fail" | "no-match";
  readonly execAtBase?: (whitelisted: WhitelistedProof, cwd: string) => "pass" | "fail" | "no-match";
  readonly currentHeadSha: string;
  readonly pinnedHeadSha: string;
  readonly planShardPaths: ReadonlySet<string>;
}

export type ProofAmendmentValidation =
  | { ok: true; validated: ProofAmendmentProposalEntry[] }
  | { ok: false; refusal: ProofAmendmentRefusal };

/** Validate a proof-amendment proposal against OBSERVED state only — see this module's docblock
 *  for the five checks. ALL-OR-NOTHING: one invalid entry refuses the whole proposal rather than
 *  writing a partial amendment, so a duplicate/changed claim can never ride alongside a real
 *  discriminator (the falsifier's "moved implementation head" and "changed a claim" shapes both
 *  land here). */
export function validateProofAmendmentProposal(
  proposal: readonly ProofAmendmentProposalEntry[],
  evidence: ProofDiscriminationEvidence,
  input: ProofAmendmentValidationInput,
): ProofAmendmentValidation {
  if (proposal.length === 0) {
    return { ok: false, refusal: { reason: "no-proposal", detail: "the worker's report carried no PROOF_AMENDMENT proposal" } };
  }
  if (input.currentHeadSha !== input.pinnedHeadSha) {
    return {
      ok: false,
      refusal: {
        reason: "head-moved",
        detail: `implementation head moved from ${input.pinnedHeadSha} to ${input.currentHeadSha} since this evidence was read`,
      },
    };
  }
  const seenClaims = new Set<string>();
  for (const entry of proposal) {
    if (seenClaims.has(entry.claim)) {
      return { ok: false, refusal: { reason: "duplicate-claim", detail: `claim proposed more than once: ${entry.claim}` } };
    }
    seenClaims.add(entry.claim);
  }
  const execAtHead = input.execAtHead ?? execWhitelistedProof;
  const execAtBase = input.execAtBase ?? execWhitelistedProof;
  for (const entry of proposal) {
    const evidenceRow = evidence.proofs.find((p) => p.claim === entry.claim);
    if (!evidenceRow || evidenceRow.proof !== entry.oldProof) {
      return {
        ok: false,
        refusal: {
          reason: "claim-not-recognised",
          detail: `no capped stale-proof row byte-matches this claim/old-proof pair: ${entry.claim}`,
        },
      };
    }
    if (entry.guard && !entry.claim.startsWith("invariant:")) {
      return {
        ok: false,
        refusal: { reason: "guard-requires-invariant", detail: `a guard requires a claim starting with invariant: ${entry.claim}` },
      };
    }
    const parsed = parseWhitelistedProof(entry.newProof);
    if (!parsed) {
      return {
        ok: false,
        refusal: { reason: "parse-error", detail: `replacement does not parse under the reviewer's proof grammar: ${entry.newProof}` },
      };
    }
    if (targetsPlanShard(parsed, input.planShardPaths)) {
      return {
        ok: false,
        refusal: { reason: "targets-plan-shard", detail: `replacement names the plan shard rather than the implementation diff: ${entry.newProof}` },
      };
    }
    let headResult: "pass" | "fail" | "no-match";
    try {
      headResult = execAtHead(parsed, input.headCwd);
    } catch {
      return {
        ok: false,
        refusal: { reason: "head-unreadable", detail: `replacement could not execute at the implementation head: ${entry.newProof}` },
      };
    }
    if (headResult !== "pass") {
      return {
        ok: false,
        refusal: { reason: "not-discriminating", detail: `replacement does not pass at the implementation head: ${entry.newProof}` },
      };
    }
    if (parsed.kind === "grep" && matchedLinesAreAllComments(parsed.matchedLines ?? [], grepCommentContext(parsed, input.headCwd))) {
      return {
        ok: false,
        refusal: { reason: "not-discriminating", detail: `replacement matches only comment lines, which the reviewer caps: ${entry.newProof}` },
      };
    }
    if (input.baseCwd === undefined) {
      return { ok: false, refusal: { reason: "base-unreadable", detail: "no merge-base checkout was available to test discrimination" } };
    }
    let baseResult: "pass" | "fail" | "no-match";
    try {
      baseResult = execAtBase(parsed, input.baseCwd);
    } catch {
      return {
        ok: false,
        refusal: { reason: "base-unreadable", detail: `replacement could not execute at the merge base: ${entry.newProof}` },
      };
    }
    if (baseResult === "pass" && !entry.guard) {
      return {
        ok: false,
        refusal: { reason: "not-discriminating", detail: `replacement also passes at the merge base, so it discriminates nothing: ${entry.newProof}` },
      };
    }
  }
  return { ok: true, validated: [...proposal] };
}

/** A durable identity for ONE amendment attempt — task id, implementation PR number, its pinned
 *  head sha, and a digest of the exact (claim, old proof) pairs being replaced. Any of those
 *  changing (a new strike's head, a differently-worded proposal) mints a NEW identity rather than
 *  colliding with a stale one; the SAME identity observed twice must resume, never re-file. */
export interface ProofAmendmentIdentity {
  readonly taskId: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly proposal: readonly ProofAmendmentProposalEntry[];
}

export function proofAmendmentIdempotencyKey(identity: ProofAmendmentIdentity): string {
  const digestInput = identity.proposal.map((e) => `${e.claim}\0${e.oldProof}`).sort().join("\n");
  const digest = createHash("sha256").update(digestInput).digest("hex").slice(0, 20);
  return `${identity.taskId}:${identity.prNumber}:${identity.headSha}:${digest}`;
}

/** Stable per-implementation-PR branch name — deterministic so a re-run that pushed but crashed
 *  before recording finds its own prior push via {@link ProofAmendmentWritePorts.probeExisting}
 *  rather than opening a second PR (mirrors `dispatchPlanOnlyRepair`'s `plan-repair/${taskId}`). */
export function proofAmendmentBranchName(taskId: string, prNumber: number): string {
  return `proof-amendment/${taskId}-${prNumber}`;
}

/** The `proof:` scalar on this one line, as the YAML reader sees it; `undefined` when the line alone is not valid YAML. */
function proofScalarOnLine(line: string) {
  const doc = parseDocument(line);
  const node = doc.errors.length === 0 ? doc.get("proof", true) : undefined;
  return isScalar(node) && node.range ? { value: node.value, start: node.range[0], end: node.range[1] } : undefined;
}

/** W1-T14934 — rewrite `oldProof` on this line as `newProof`, escaped for the line's quoting style when its value is a
 *  quoted scalar equal to `oldProof`, so the shard re-parses to `newProof`. Any other line gets the text as written
 *  (W1-T10373), or a double-quoted scalar when the line read as `oldProof` but would not read as `newProof`. */
export function rewriteShardProofLine(line: string, oldProof: string, newProof: string): string {
  const quoted = quotedProofValue(line);
  if (quoted === undefined || quoted.value !== oldProof) {
    // A function, because a string replacement expands `$&`, `$'` and `$$` inside the proof.
    const literal = line.replace(oldProof, () => newProof);
    const old = proofScalarOnLine(line);
    if (old?.value !== oldProof || proofScalarOnLine(literal)?.value === newProof) return literal;
    return line.slice(0, old.start) + JSON.stringify(newProof) + line.slice(old.end);
  }
  const scalar = quoted.quote === "'" ? `'${newProof.replace(/'/g, "''")}'` : JSON.stringify(newProof);
  return `${quoted.head}${scalar}${quoted.tail}`;
}

function criterionHasKind(lines: readonly string[], proofIdx: number, indent: string): boolean {
  const kindField = /^(?:kind|"kind"|'kind')\s*:/;
  const inFields = (line: string) => line.startsWith(indent) || /^\s*(?:#|$)/.test(line);
  let start = proofIdx;
  while (start > 0 && inFields(lines[start - 1])) start--;
  let end = proofIdx + 1;
  while (end < lines.length && inFields(lines[end])) end++;
  // The first field can be written on the sequence item's dash line.
  const firstField = /^\s*-\s+(.*)$/.exec(lines[start - 1] ?? "")?.[1];
  return kindField.test(firstField ?? "") ||
    lines.slice(start, end).some((line) => line.startsWith(indent) && kindField.test(line.slice(indent.length)));
}

/** Replace one criterion's `proof:` scalar and optionally add its missing `kind: guard` field.
 *  Returns `undefined` if the proof can no longer be matched to its claim or nothing would change. */
export function replaceProofScalar(shardText: string, claim: string, oldProof: string, newProof: string, guard = false): string | undefined {
  const lines = shardText.split("\n");
  const proofIdx = lines.findIndex((line) => /proof\s*:/.test(line) && shardProofLineCarries(line, oldProof));
  if (proofIdx < 0) return undefined;
  let claimMatches = false;
  for (let i = proofIdx - 1; i >= 0; i--) {
    if (/claim\s*:/.test(lines[i])) {
      claimMatches = lines[i].includes(claim);
      break;
    }
  }
  if (!claimMatches) return undefined;
  const proofLine = lines[proofIdx];
  const replacedLine = rewriteShardProofLine(proofLine, oldProof, newProof);
  const indent = /^ */.exec(proofLine)![0];
  const addGuard = guard && !criterionHasKind(lines, proofIdx, indent);
  if (replacedLine === proofLine && !addGuard) return undefined;
  lines[proofIdx] = replacedLine;
  if (addGuard) lines.splice(proofIdx + 1, 0, `${indent}kind: guard${proofLine.endsWith("\r") ? "\r" : ""}`);
  return lines.join("\n");
}

/** Locate a task's plan shard through the repository's resolved layout, falling back to its plan
 *  monolith when it declares the task inline. `undefined` when neither carries the task at all. */
export function findTaskShard(repoDir: string, taskId: string): { path: string; text: string } | undefined {
  const layout = resolveRepoLayout(repoDir);
  const toRepoRelative = (path: string) => relative(repoDir, path).split(sep).join("/");
  let shardRelPath: string | undefined;
  try {
    shardRelPath = readdirSync(join(layout.planDir, "tasks.d"))
      .filter((f) => isTaskShardName(f, taskId) && /\.ya?ml$/.test(f))
      .map((f) => toRepoRelative(join(layout.planDir, "tasks.d", f)))[0];
  } catch {
    /* no readable task-shard directory — fall through to the monolith below */
  }
  if (!shardRelPath) {
    const monolith = layout.planMonolith;
    if (existsSync(monolith) && readFileSync(monolith, "utf8").includes(`id: ${taskId}\n`)) {
      shardRelPath = toRepoRelative(monolith);
    }
  }
  if (!shardRelPath) return undefined;
  return { path: shardRelPath, text: readFileSync(join(repoDir, shardRelPath), "utf8") };
}

/** A recorded amendment identity's disposition, read from whatever durable store the caller uses
 *  (production: the ledger, keyed on {@link proofAmendmentIdempotencyKey}). `merged` distinguishes
 *  "resume the still-open PR" from "the amendment landed — request the guarded branch update now." */
export interface ProofAmendmentRecord {
  readonly amendmentUrl: string;
  readonly amendmentNumber: number;
  readonly merged: boolean;
}

export interface ProofAmendmentWritePorts {
  readonly repoDir: string;
  readonly findShard: (repoDir: string, taskId: string) => { path: string; text: string } | undefined;
  readonly worktreeAdd: (repoDir: string, worktreePath: string, branch: string) => void;
  readonly worktreeRemove: (repoDir: string, worktreePath: string) => void;
  readonly writeFile: (absPath: string, text: string) => void;
  readonly gitAdd: (worktreePath: string, relPath: string) => void;
  /** Commits the staged change and returns the new commit's sha (the push's `expectedHeadSha`). */
  readonly gitCommit: (worktreePath: string, message: string) => string;
  readonly gitPush: (worktreePath: string, branch: string, expectedHeadSha: string) => void;
  readonly probeExisting: (branch: string) => { prUrl: string; prNumber: number } | undefined;
  readonly createPr: (opts: { title: string; body: string; head: string; base: string }) => { prUrl: string; prNumber: number };
  readonly worktreePathFor: (taskId: string, prNumber: number) => string;
  readonly lookupIdentity: (key: string) => ProofAmendmentRecord | undefined;
  readonly recordIdentity: (key: string, record: ProofAmendmentRecord) => void;
  /** The existing expected-head guarded update-branch operation (run-task.ts's `ghUpdateBranch`,
   *  never re-implemented here) — the ONLY touch this module makes on the implementation PR itself. */
  readonly updateBranch: (prUrl: string, expectedHeadSha: string) => { ok: boolean; error?: string };
  /** #15766: the machine-filing admission context hosted lint-plan judges a changed machine task under, read
   *  from the amendment's own main checkout (production: {@link checkoutAdmission}). Absent ⇒ not judged. */
  readonly machineFilingAdmission?: (checkoutRoot: string) => MachineFilingAdmissionContext | undefined;
  readonly readTargetPr?: GhApiFetcher;
}

/** #15766: lint-plan --base's machine-filing admission facts for a checkout of main, as the amendment PR's
 *  hosted run will see them: that checkout's plan and paths, and no release the writer cannot show (the
 *  empty set machine filers already pass, machineShardFilingRefusal). A dependency is credited because the
 *  task under amendment was dispatched, which assertRunnable refuses while one is unmerged; the yaml
 *  `status:` default would refuse on a stale decorative field. A plan that does not load gives no verdict. */
export function checkoutAdmission(checkoutRoot: string): MachineFilingAdmissionContext | undefined {
  let plan;
  try {
    plan = loadPlanForLayout(resolveRepoLayout(checkoutRoot));
  } catch {
    return undefined; // no baseline to judge against: hosted lint-plan fails this checkout on its own load
  }
  return { plan, releasedIds: new Set(), isMerged: () => true, pathExists: (path) => existsSync(join(checkoutRoot, path)) };
}

export interface ProofAmendmentRequest {
  readonly taskId: string;
  readonly prNumber: number;
  readonly prUrl: string;
  readonly pr: ProofAmendmentPrState;
  readonly evidence: ProofDiscriminationEvidence | undefined;
  readonly proposal: readonly ProofAmendmentProposalEntry[];
  readonly headSha: string;
  readonly currentHeadSha: string;
  readonly headCwd: string;
  readonly baseCwd: string | undefined;
  readonly execAtHead?: (whitelisted: WhitelistedProof, cwd: string) => "pass" | "fail" | "no-match";
  readonly execAtBase?: (whitelisted: WhitelistedProof, cwd: string) => "pass" | "fail" | "no-match";
}

export type ProofAmendmentOutcome =
  | { kind: "ineligible"; reason: ProofAmendmentIneligibleReason }
  | { kind: "refused"; reason: ProofAmendmentRefusalReason; detail: string }
  | { kind: "resumed"; amendmentUrl: string; amendmentNumber: number }
  | { kind: "created"; amendmentUrl: string; amendmentNumber: number }
  | { kind: "branch_update_requested"; ok: boolean; error?: string };

function buildAmendmentCommitMessage(taskId: string, prNumber: number, entries: readonly ProofAmendmentProposalEntry[]): string {
  if (entries.some((entry) => entry.guard)) {
    return `fix(plan): amend stale proofs for #${prNumber}\n\n` +
      `Update ${taskId}'s proof scalars and mark the proposed invariant criteria as regression guards.`;
  }
  const subject = `repair ${entries.length} stale proof(s) discriminated by #${prNumber}`;
  const extraBody =
    `${taskId}'s shard declared a proof that reads MET without discriminating #${prNumber}'s implementation ` +
    `head from its merge base. A validated replacement, executed at both revisions by the parent (never the ` +
    `implementation worker), now passes at the head and fails at the base. This changes proof scalars only.`;
  return `fix(plan): ${subject}\n\n${extraBody}`;
}

function buildAmendmentBody(
  taskId: string,
  prNumber: number,
  shardPath: string,
  entries: readonly ProofAmendmentProposalEntry[],
  shardProof?: string,
): string {
  if (shardProof !== undefined) {
    const acceptance = renderAcceptanceBlock([{ claim: `${taskId}'s plan shard records the proof amendment`, proof: shardProof }]);
    return `AUTOMATED PROOF AMENDMENT (W1-T3434): this PR amends stale proofs in ${shardPath} for #${prNumber} ` +
      `(\`Remudero-Task: ${taskId}\`). The parent validated each replacement at the implementation head and ` +
      `merge base. The proposed invariant guards can pass at both revisions.\n\n${acceptance}`;
  }
  const intro =
    `AUTOMATED PROOF AMENDMENT (W1-T3434): #${prNumber} (\`Remudero-Task: ${taskId}\`) read CAPPED — every ` +
    `criterion was met, but ${entries.length} proof(s) below passed identically at the implementation head ` +
    `and its merge base, so they discriminated nothing. Each replacement was executed by this parent process ` +
    `(never the implementation worker) at both revisions and passes only at the head. This PR changes ` +
    `${shardPath}'s \`proof:\` scalars only; it never touches \`claim:\`, the PR body of #${prNumber}, or its ` +
    `implementation branch.`;
  const criteria = entries.map((e) => ({ claim: `${taskId}'s "${e.claim}" proof now discriminates #${prNumber}`, proof: e.newProof }));
  return [
    intro,
    "",
    "Acceptance:",
    ...criteria.map((c) => `- ${c.claim} | ${c.proof}`),
  ].join("\n");
}

/** The plan-only PR has its own discrimination check. Prove the edited shard there so it can merge
 *  even when the implementation guard itself already passes in both revisions. */
function guardAmendmentShardProof(path: string, before: string, after: string): string | undefined {
  const lineCounts = (text: string) => {
    const counts = new Map<string, number>();
    for (const line of text.split(/\r?\n/)) {
      if (line) counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return counts;
  };
  const beforeCounts = lineCounts(before);
  const added = [...lineCounts(after)].filter(([line, count]) => count > (beforeCounts.get(line) ?? 0));
  const evidence = added.find(([line]) => /^ +kind: guard$/.test(line)) ?? added[0];
  if (!evidence) return undefined;
  const [line, expected] = evidence;
  return fileStateProofText({ kind: "line-count", path, line, expected });
}

/** THE PARENT-OWNED EFFECT. Given an implementation PR's observed state, this round's proof-
 *  discrimination evidence, and a worker's proposal, either refuses with no write, resumes/probes
 *  a prior identical filing, opens exactly one plan-only amendment PR, or — once that amendment has
 *  merged — requests a same-head guarded branch update so the ordinary CI/review/arm path picks up
 *  the corrected criteria on its own. Never merges or arms anything itself. */
export function requestProofAmendment(request: ProofAmendmentRequest, deps: ProofAmendmentWritePorts): ProofAmendmentOutcome {
  const ineligible = proofAmendmentIneligibleReason(request.pr, request.evidence);
  if (ineligible) return { kind: "ineligible", reason: ineligible };
  const evidence = request.evidence!;

  const shard = deps.findShard(deps.repoDir, request.taskId);
  if (!shard) return { kind: "refused", reason: "shard-not-found", detail: `no plan shard found for ${request.taskId}` };

  const planShardPaths = new Set<string>([shard.path]);
  const validation = validateProofAmendmentProposal(request.proposal, evidence, {
    headCwd: request.headCwd,
    baseCwd: request.baseCwd,
    execAtHead: request.execAtHead,
    execAtBase: request.execAtBase,
    currentHeadSha: request.currentHeadSha,
    pinnedHeadSha: request.headSha,
    planShardPaths,
  });
  if (!validation.ok) return { kind: "refused", reason: validation.refusal.reason, detail: validation.refusal.detail };

  const key = proofAmendmentIdempotencyKey({
    taskId: request.taskId,
    prNumber: request.prNumber,
    headSha: request.headSha,
    proposal: validation.validated,
  });
  const existing = deps.lookupIdentity(key);
  if (existing) {
    if (existing.merged) {
      const result = deps.updateBranch(request.prUrl, request.currentHeadSha);
      return { kind: "branch_update_requested", ok: result.ok, error: result.error };
    }
    return { kind: "resumed", amendmentUrl: existing.amendmentUrl, amendmentNumber: existing.amendmentNumber };
  }

  const branch = proofAmendmentBranchName(request.taskId, request.prNumber);
  const probed = deps.probeExisting(branch);
  if (probed) {
    deps.recordIdentity(key, { amendmentUrl: probed.prUrl, amendmentNumber: probed.prNumber, merged: false });
    return { kind: "resumed", amendmentUrl: probed.prUrl, amendmentNumber: probed.prNumber };
  }

  let text = shard.text;
  for (const entry of validation.validated) {
    const replaced = replaceProofScalar(text, entry.claim, entry.oldProof, entry.newProof, entry.guard);
    if (replaced === undefined) {
      return { kind: "refused", reason: "shard-drifted", detail: `shard text no longer carries the exact old proof for: ${entry.claim}` };
    }
    text = replaced;
  }
  const hasGuard = validation.validated.some((entry) => entry.guard);
  const shardProof = hasGuard ? guardAmendmentShardProof(shard.path, shard.text, text) : undefined;
  if (hasGuard && shardProof === undefined) {
    return { kind: "refused", reason: "shard-drifted", detail: `cannot prove the guard amendment's change to ${shard.path}` };
  }

  const worktreePath = deps.worktreePathFor(request.taskId, request.prNumber);
  deps.worktreeAdd(deps.repoDir, worktreePath, branch);
  try {
    deps.writeFile(join(worktreePath, shard.path), text);
    deps.gitAdd(worktreePath, shard.path);
    const commitSha = deps.gitCommit(worktreePath, buildAmendmentCommitMessage(request.taskId, request.prNumber, validation.validated));
    deps.gitPush(worktreePath, branch, commitSha);
    const created = deps.createPr({
      title: hasGuard
        ? `fix(plan): amend ${request.taskId}'s stale proofs for #${request.prNumber}`
        : `fix(plan): repair ${request.taskId}'s stale proof(s) discriminated by #${request.prNumber}`,
      body: buildAmendmentBody(request.taskId, request.prNumber, shard.path, validation.validated, shardProof),
      head: branch,
      base: "main",
    });
    deps.recordIdentity(key, { amendmentUrl: created.prUrl, amendmentNumber: created.prNumber, merged: false });
    return { kind: "created", amendmentUrl: created.prUrl, amendmentNumber: created.prNumber };
  } finally {
    deps.worktreeRemove(deps.repoDir, worktreePath);
  }
}

/**
 * The grep pattern that proves a scope amendment added `path` to a task's `files`: it matches only the
 * entry this writer inserts (always JSON-quoted), never a rationale that already names the path — #10141's
 * bare-path proof matched at the merge base and proof-discrimination refused it. The review gate runs it as
 * `grep -arn -- <pattern> <shard>` (a basic regex), so the path is escaped and the line anchored.
 */
export function addedFilesEntryPattern(path: string, flow: boolean, singleLineFlow: boolean): string {
  const quoted = JSON.stringify(path).replace(/[.*[\\^$]/g, "\\$&");
  if (!flow) return `^ *- ${quoted}$`;
  return singleLineFlow ? `^ *files: \\[.*${quoted}` : `, ${quoted}`;
}

type ScopeLintTree = Required<Pick<LintOpts, "moduleExists">> & Pick<LintOpts, "readGrepProofFile" | "localRepoName">;

/** With a source tree, use hosted plan-only promotion and require the result to be free of blockers.
 *  A caller without tree facts gets the original differential check for newly introduced blockers.
 *  `undefined` means the base task could not be loaded. */
export function newAmendedBlockers(baseText: string, amendedText: string, label: string, taskId: string,
  admission?: MachineFilingAdmissionContext, tree?: ScopeLintTree): { blockers: LintViolation[]; task: Task | undefined } | undefined {
  const load = (text: string): { task?: Task; error?: string } => {
    try { return { task: parseTasksFromYaml(text, label).find((t) => t.id === taskId) }; }
    catch (e) { return { error: (e as Error).message }; }
  };
  const baseTask = load(baseText).task;
  if (!baseTask) return undefined;
  const { task, error } = load(amendedText);
  if (!task) {
    return { task, blockers: [{ check: "shard-shape", severity: "block",
      message: `the amended shard no longer loads as a plan task${error ? `: ${error}` : ""}` }] };
  }
  const base = lintTask(baseTask, { moduleExists: tree?.moduleExists, localRepoName: tree?.localRepoName }).violations;
  const had = new Set(base.filter((v) => v.severity === "block").map((v) => `${v.check}\0${v.message}`));
  // #15766: the admission is never subtracted against base — hosted lint-plan fails a changed task on it either way.
  const head = lintTask(task, { riskTransition: { baseTask }, machineFilingAdmission: admission, ...tree,
    ...(tree ? { planOnlyFiling: true, baseAcceptance: baseTask.acceptance ?? [],
      proofSelfPath: "block", blockedDisposition: { baseTask },
      requireDesignInvariantDeclaration: designContractChanged(baseTask, task) || declaresDesignInvariant(task) } : {}),
  }).violations;
  const violations = tree ? promoteIntroducedPlanOnlyDiagnostics(head, base, false) : head;
  const blockers = violations.filter((v) => v.severity === "block" && (tree || !had.has(`${v.check}\0${v.message}`)));
  return { task, blockers };
}

/** Rule 19's own remedy for a sizing block, applied as a line edit: `risk:` becomes `high` (its
 *  trailing comment replaced to name the subsystems and `by`, the edit that widened them), and `band_meaning: span`
 *  is added only when the task declares none. Returns `undefined` when the task's mapping is not in
 *  an editable block shape. */
export function raiseRiskToHigh(source: string, taskId: string, subsystems: string, by: string): string | undefined {
  let text = source;
  const find = () => {
    const doc = parseDocument(text);
    const task = (isSeq(doc.contents) ? doc.contents.items : []).find((item) =>
      isMap(item) && isScalar(item.get("id", true)) && String((item.get("id", true) as { value: unknown }).value) === taskId);
    return isMap(task) && !task.flow ? task : undefined;
  };
  const lineEnd = (at: number) => { const i = text.indexOf("\n", at); return i < 0 ? text.length : i; };
  const lineStart = (at: number) => text.lastIndexOf("\n", at - 1) + 1;
  const comment = `# Rule 19 span: widened to ${subsystems} by ${by}`;
  let task = find();
  if (!task) return undefined;
  const risk = task.get("risk", true);
  if (isScalar(risk) && risk.range) {
    const [start, end] = risk.range;
    text = `${text.slice(0, start)}high  ${comment}${text.slice(lineEnd(end))}`;
  } else if (risk === undefined || risk === null) {
    const id = task.get("id", true);
    const firstKey = task.items[0]?.key;
    if (!isScalar(id) || !id.range || !isScalar(firstKey) || !firstKey.range) return undefined;
    const col = firstKey.range[0] - lineStart(firstKey.range[0]);
    text = `${text.slice(0, lineEnd(id.range[1]))}\n${" ".repeat(col)}risk: high  ${comment}${text.slice(lineEnd(id.range[1]))}`;
  } else return undefined;
  task = find();
  if (!task) return undefined;
  if (task.get("band_meaning", true) === undefined) {
    const at = task.get("risk", true);
    const key = task.items.find((pair) => isScalar(pair.key) && pair.key.value === "risk")?.key;
    if (!isScalar(at) || !at.range || !isScalar(key) || !key.range) return undefined;
    const col = key.range[0] - lineStart(key.range[0]);
    const eol = lineEnd(at.range[1]);
    text = `${text.slice(0, eol)}\n${" ".repeat(col)}band_meaning: span${text.slice(eol)}`;
  }
  return text;
}

export interface ScopeAmendmentRequest {
  readonly taskId: string;
  readonly kind?: "build";
  readonly importers?: readonly string[];
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headSha: string;
  readonly trailerTaskId?: string;
  /** W1-T6465: the implementation PR's head ref. A fleet build PR names its task by its
   *  run-<taskId>-<epochMs> head, not a trailer — head-identity-gate accepts either form. */
  readonly headRef?: string;
  readonly paths: readonly string[];
  readonly changedPaths: readonly string[];
  /** W1-T15484: "judged-on-request" skips ONLY the changed-path check, for a fix round whose diff touches none of the
   *  requested paths yet. Every other check and the reviewed amendment PR are unchanged; a build-kind ask ignores it. */
  readonly mode?: "judged-on-request";
  /** W1-T19002: the only test files this ask may name, each one refused as undeclared on this pull request. W1-T19217: or, for a
   *  build, each one an older test its change broke (build-test-scope.ts). */
  readonly refusedTests?: readonly string[];
  /** The older assertions the filing judge let a repair replace (fix-pin-request.ts); the amendment adds them to `replaces_pinned`. */
  readonly replacesPinned?: readonly ReplacedPin[];
  readonly lostAmendmentNumber?: number;
  /** W1-T18795: a build has no pull request to read, so it names its own work: the repository, a checkout of it, and a
   *  commit that holds the requested files too ({@link buildScopeSourceCommit}). */
  readonly buildSource?: { readonly repo: string; readonly dir: string; readonly sha: string };
}

export type ScopeAmendmentOutcome = Exclude<ProofAmendmentOutcome, { kind: "ineligible" } | { kind: "refused" }> |
  { kind: "amendment_merged"; amendmentNumber: number } |
  { kind: "refused"; reason: string; detail: string };

/** W1-T12543: scope-amendment refusals a fresh read can clear. The fix lane asks once more before it refuses the commit. */
export const SCOPE_AMENDMENT_RETRYABLE_REFUSALS: ReadonlySet<string> =
  new Set(["scope-amendment-error", "worker-diff-unreadable", "shard-drifted", "target-pr-unreadable", "scope-pr-create-failed"]);

/** W1-T2891's two Stryker registration files. Review admits them beside the product change they register, because a
 *  new suite cannot be registered before it exists; refusing them as scope left a task that adds a classify.ts suite
 *  unable to finish (#12776). Every other instrument, including the mutation score floor, is still refused. */
export const SCOPE_GRANTABLE_INSTRUMENTS: ReadonlySet<string> = new Set(["stryker.conf.json", "scripts/mutation-relevant-paths.json"]);

/** An instrument no scope amendment grants (PR 13223): the fix lane escalates it once instead of re-asking. */
export function isUngrantableInstrumentPath(path: string): boolean {
  return !SCOPE_GRANTABLE_INSTRUMENTS.has(path) &&
    (INSTRUMENT_SURFACE.some((pattern) => new RegExp(pattern).test(path)) || /(?:-ratchet\.mjs|-baseline\.json)$/.test(path));
}

/** A round-local exception, never a path grant: every other instrument edit keeps its existing refusal. */
export async function instrumentScopeForRound(paths: readonly string[], round: InstrumentRound): Promise<{
  blocked: string[]; admitted: string[]; reason?: string;
}> {
  const blocked = paths.filter(isUngrantableInstrumentPath);
  if (!blocked.includes(WRITE_ONLY_LEDGER_BASELINE)) return { blocked, admitted: [] };
  let changed: string[];
  try {
    const tracked = await hostWorktreeGitAsync(round.worktreePath,
      ["diff", "--name-only", "--no-renames", "-z", round.roundStartSha, ...(round.headSha === undefined ? [] : [round.headSha])]);
    const untracked = round.headSha === undefined
      ? await hostWorktreeGitAsync(round.worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"]) : "";
    changed = `${tracked}\0${untracked}`.split("\0").filter(Boolean);
  } catch (error) {
    return { blocked, admitted: [], reason: `could not read the instrument diff: ${String(error)}` };
  }
  if (changed.some((path) => path !== WRITE_ONLY_LEDGER_BASELINE &&
      (isUngrantableInstrumentPath(path) || SCOPE_GRANTABLE_INSTRUMENTS.has(path)))) {
    return { blocked, admitted: [] };
  }
  const verdict = await judgeStaleWriteOnlyRemoval(round);
  return verdict.admitted
    ? { blocked: blocked.filter((path) => path !== WRITE_ONLY_LEDGER_BASELINE), admitted: [WRITE_ONLY_LEDGER_BASELINE] }
    : { blocked, admitted: [], reason: verdict.reason };
}

function refuseScope(reason: string, detail: string): Extract<ScopeAmendmentOutcome, { kind: "refused" }> {
  return { kind: "refused", reason, detail };
}

type ScopeShard = NonNullable<ReturnType<ProofAmendmentWritePorts["findShard"]>>;
type ScopeIdentityPorts = Pick<ProofAmendmentWritePorts, "lookupIdentity" | "recordIdentity">;
type ScopeRefusal = Extract<ScopeAmendmentOutcome, { kind: "refused" }>;

async function hasHostedScopeOrigin(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, ".git"))) return false;
  return /^origin\s+(?:https:\/\/(?:[^/@\s]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])/m
    .test(await hostWorktreeGitAsync(dir, ["remote", "-v"]));
}

async function readScopeTarget(request: ScopeAmendmentRequest, read: GhApiFetcher = readFreshScopeTarget): Promise<ScopeRefusal | undefined> {
  const target = mergeTargetFromPrUrl(request.prUrl);
  if (!target || target.prNumber !== request.prNumber) return refuseScope("invalid-pr", request.prUrl);
  try {
    const row = await read(singlePrRestArgs(target.owner, target.repo, target.prNumber)) as RestPullRow;
    const state = prStateFromRest(row);
    if (state !== "OPEN") return refuseScope("target-pr-not-open", `#${request.prNumber} is ${state.toLowerCase()}`);
  } catch (error) {
    return { kind: "refused", reason: "target-pr-unreadable", detail: String(error) };
  }
  return undefined;
}

const readFreshScopeTarget = (args: string[]) => ghJsonAsync(args, undefined, undefined, { fresh: true });

interface ScopeSource {
  tree: ScopeLintTree;
  diff: string;
}

async function scopeSource(dir: string, baseRef: string, request: ScopeAmendmentRequest, additions: readonly string[]): Promise<ScopeSource> {
  const git = (args: string[], input?: string, opts?: { maxBuffer?: number }) =>
    hostWorktreeGitAsync(dir, args, { input, maxBuffer: opts?.maxBuffer ?? 1 << 26 });
  const base = (await git(["rev-parse", "--verify", baseRef])).trim();
  const paths = new Set((await git(["ls-tree", "-rz", "--name-only", base])).split("\0"));
  const diff = additions.some((path) => isScopeModule(path) && !paths.has(path))
    ? await git(["diff", "--no-color", "--unified=0", `${base}...${request.headSha}`, "--", "src/"])
    : "";
  const proofPaths = [...new Set(parseDiffLines(diff).added.map(({ path }) => path))]
    .filter((path) => isScopeModule(path) && paths.has(path));
  const blobs = await readBlobsAtRefAsync(git, base, proofPaths);
  const proofFiles = new Map(proofPaths.map((path, i) => [path, blobs[i]!]));
  return {
    tree: {
      moduleExists: (path) => paths.has(path),
      readGrepProofFile: (path) => proofFiles.get(path),
      localRepoName: request.buildSource?.repo ?? mergeTargetFromPrUrl(request.prUrl)?.repo,
    },
    diff,
  };
}

const isScopeModule = (path: string) => /^src\/.*\.tsx?$/.test(path) && !path.includes("*");

function scopeCallSites(modules: readonly string[], declared: ReadonlySet<string>, diff: string, tree: ScopeLintTree) {
  const { added } = parseDiffLines(diff);
  const callers = new Map<string, Set<string>>();
  const criteria = new Map<string, AcceptanceCriterion>();
  const missing: string[] = [];
  for (const { path, line } of added) {
    if (!isScopeModule(path) || !declared.has(path)) continue;
    const code = maskLiterals(stripComments(line)).replace(/\bfunction\s+[$\w]+(?=\()/g, "function ");
    for (const [symbol] of code.matchAll(/(?<![\w$])[A-Za-z_$][\w$]*(?=\()/g)) {
      const paths = callers.get(symbol) ?? new Set<string>();
      paths.add(path);
      callers.set(symbol, paths);
    }
  }
  for (const module of modules) {
    const code = maskLiterals(stripComments(added.filter(({ path }) => path === module).map(({ line }) => line).join("\n")));
    const exports = [...code.matchAll(/^export\s+(?:default\s+)?(?:async\s+)?(?:function\s*\*?|(?:abstract\s+)?class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)]
      .map((match) => match[1]!);
    for (const [, names] of code.matchAll(/^export\s*\{([^}]+)\}/gm)) {
      for (const binding of names!.split(",")) {
        const name = /^\s*(?!type\s)[\w$]+(?:\s+as\s+([\w$]+))?\s*$/.exec(binding);
        if (name) exports.push(name[1] ?? name[0].trim());
      }
    }
    const candidates = exports.flatMap((symbol) => [...(callers.get(symbol) ?? [])]
      .filter((path) => path !== module).map((path) => ({ symbol, path })));
    const call = candidates.find(({ path }) => tree.moduleExists(path)) ?? candidates[0];
    if (!call) {
      missing.push(module);
      continue;
    }
    const proof = `grep: ${escapeGrepLiteral(call.symbol)}( in ${call.path}`;
    criteria.set(proof, { claim: `${call.path} calls ${call.symbol}`, proof });
  }
  return { criteria: [...criteria.values()], missing };
}

function prepareScopeRequest(request: ScopeAmendmentRequest, deps: Pick<ProofAmendmentWritePorts, "lookupIdentity">,
  readBuildShard?: () => ScopeShard | undefined,
): ScopeAmendmentOutcome | { key: string; digest: string; paths: string[] } {
  const refuse = refuseScope;
  const build = request.kind === "build";
  if (build ? request.prNumber !== 0 || taskIdFromRunBranch(request.headRef) !== request.taskId
    : !Number.isSafeInteger(request.prNumber) || request.prNumber <= 0) {
    return refuse("invalid-pr", build ? "no matching build identity" : "no implementation PR number");
  }
  // W1-T6465: identity is the trailer OR the run-<taskId>-<epochMs> head ref, as head-identity-gate
  // admits; every identity the PR does carry must name THIS task, so a conflicting one still refuses.
  const identities = [request.trailerTaskId, taskIdFromRunBranch(request.headRef)].filter((id) => id !== undefined && id !== "");
  if (identities.length === 0 || identities.some((id) => id !== request.taskId)) {
    return refuse("no-task-trailer", "the implementation PR must carry the matching task trailer or run-<taskId>-<epochMs> head");
  }
  const buildShard = build ? readBuildShard?.() : undefined;
  const buildDoc = buildShard ? parseDocument(buildShard.text) : undefined;
  const buildTask = isSeq(buildDoc?.contents) ? buildDoc.contents.items.find((t) => isMap(t) && String(t.get("id")) === request.taskId) : undefined;
  const buildFiles = isMap(buildTask) ? buildTask.get("files", true) : undefined;
  const declared = isSeq(buildFiles) ? buildFiles.toJSON() as string[] : [];
  const importers = build ? (request.importers ?? []).filter((path) => !declared.some((surface) =>
    path === surface || path.startsWith(`${surface.replace(/\/$/, "")}/`))) : [];
  const paths = [...new Set([...request.paths, ...importers])].sort();
  if (paths.length === 0) return refuse("no-paths", "the worker requested no paths");
  for (const path of paths) {
    if (/^(?:\/|[A-Za-z]:)/.test(path) || /[\\\x00-\x1f\x7f]/.test(path) ||
        path.split("/").some((part) => part === "" || part === "." || part === "..")) {
      return refuse("invalid-path", path);
    }
    if (path.startsWith("plan/")) return refuse("plan-path", path);
    if (isUngrantableInstrumentPath(path)) return refuse("instrument-path", path);
    if (path.startsWith("test/") && request.refusedTests?.includes(path) !== true) return refuse("test-path", path);
    if (!(request.mode === "judged-on-request" && !build) && !request.changedPaths.includes(path)) return refuse("path-not-changed", path);
  }
  const pins = request.replacesPinned ?? [];
  const digest = createHash("sha256").update([...paths, ...(pins.length > 0 ? ["", JSON.stringify(pins)] : [])].join("\0")).digest("hex").slice(0, 20);
  const key = build ? `scope:${request.taskId}:build:${request.headRef}:${digest}` : `scope:${request.taskId}:${request.prNumber}:${digest}`;
  const recorded = deps.lookupIdentity(key);
  const existing = recorded?.amendmentNumber === request.lostAmendmentNumber ? undefined : recorded;
  if (existing?.merged && !build) {
    return { kind: "amendment_merged", amendmentNumber: existing.amendmentNumber };
  }
  if (existing) return { kind: "resumed", amendmentUrl: existing.amendmentUrl, amendmentNumber: existing.amendmentNumber };
  return { key, digest, paths };
}

function preparePublicScopeRequest(request: ScopeAmendmentRequest, deps: ProofAmendmentWritePorts) {
  const prepared = prepareScopeRequest(request, deps, () => deps.findShard(deps.repoDir, request.taskId));
  if ("kind" in prepared) return prepared;
  const { key, digest } = prepared;
  const build = request.kind === "build";
  const branch = build ? `scope-amendment/${request.taskId}-build-${digest}` : `scope-amendment/${request.taskId}-${request.prNumber}`;
  const probed = deps.probeExisting(branch);
  if (probed) {
    deps.recordIdentity(key, { amendmentUrl: probed.prUrl, amendmentNumber: probed.prNumber, merged: false });
    return { kind: "resumed" as const, amendmentUrl: probed.prUrl, amendmentNumber: probed.prNumber };
  }
  return { ...prepared, branch };
}

/** `text` with `pins` added to the task's `replaces_pinned`, one entry after another below its `files:`, and every other byte
 *  kept. Undefined when the record would then read differently in any other way. */
function addReplacedPins(text: string, taskId: string, pins: readonly ReplacedPin[]): string | undefined {
  const taskOf = (source: string) => {
    const doc = parseDocument(source);
    const task = isSeq(doc.contents) ? doc.contents.items.find((item) => isMap(item) && String(item.get("id")) === taskId) : undefined;
    return doc.errors.length === 0 && isMap(task) ? { doc, task } : undefined;
  };
  const before = taskOf(text);
  const held = before?.task.get("replaces_pinned", true);
  const after = isSeq(held) ? held : before?.task.get("files", true);
  if (!before || !isSeq(after) || !after.range || (isSeq(held) && (held.flow || held.items.length === 0))) return undefined;
  const lineStart = text.lastIndexOf("\n", after.range[0]) + 1;
  // A block list starts on its first entry's line; a flow list starts on its key's line.
  const key = before.task.items.find((pair) => isScalar(pair.key) && pair.key.value === (isSeq(held) ? "replaces_pinned" : "files"))!.key as { range: [number, number, number] };
  const keyIndent = " ".repeat(key.range[0] - (text.lastIndexOf("\n", key.range[0]) + 1));
  const itemIndent = isSeq(held) ? text.slice(lineStart, after.range[0]).match(/^ */)![0] : `${keyIndent}  `;
  const newline = text.indexOf("\n", after.flow ? after.range[1] : after.range[1] - 1);
  const at = newline < 0 ? text.length : newline + 1;
  const entries = pins.map(({ path, value }) => `${itemIndent}- path: ${JSON.stringify(path)}\n${itemIndent}  value: ${JSON.stringify(value)}\n`).join("");
  const amended = `${text.slice(0, at)}${newline < 0 ? "\n" : ""}${isSeq(held) ? "" : `${keyIndent}replaces_pinned:\n`}${entries}${text.slice(at)}`;
  const wanted = (before.doc.toJSON() as Record<string, unknown>[]).map((record) => String(record.id) !== taskId ? record
    : { ...record, replaces_pinned: [...(isSeq(held) ? held.toJSON() as unknown[] : []), ...pins] });
  return isDeepStrictEqual(taskOf(amended)?.doc.toJSON(), wanted) ? amended : undefined;
}

function amendScopeShard(shard: ScopeShard, request: ScopeAmendmentRequest, paths: readonly string[], soleRecord = false,
  source?: ScopeSource) {
  const refuse = refuseScope;
  const doc = parseDocument(shard.text);
  const tasks = isSeq(doc.contents) ? doc.contents.items : [];
  const matches = tasks.filter((task) => {
    const id = isMap(task) ? task.get("id", true) : undefined;
    return isScalar(id) && String(id.value) === request.taskId;
  });
  const task = matches[0];
  if (soleRecord) {
    if (doc.errors.length || matches.length !== 1) return refuse("ops-record-unreadable", shard.path);
    if (tasks.length !== 1) return refuse("ops-record-shared", shard.path);
  }
  const files = isMap(task) ? task.get("files", true) : undefined;
  if (doc.errors.length > 0 || matches.length !== 1 || !isSeq(files) || !files.range ||
      !files.items.every((item) => isScalar(item) && typeof item.value === "string")) {
    return refuse(soleRecord ? "ops-record-unreadable" : "shard-drifted", "the task must have one readable files sequence");
  }
  const additions = paths.filter((path) => !files.toJSON().includes(path));
  const heldPins = isMap(task) ? task.get("replaces_pinned", true) : undefined;
  const pinned = isSeq(heldPins) ? readReplacedPins(heldPins.toJSON()) ?? [] : [];
  const pins = (request.replacesPinned ?? []).filter((pin) => !pinned.some((held) => held.path === pin.path && held.value === pin.value));
  if (additions.length === 0 && pins.length === 0) return refuse("already-declared", "all requested paths are already in files");
  // #15766: an operator-origin record is the operator's, not a machine filer's (machineFamily, the judge's own
  // reading of origin). Reparking it to verify: human drops the operator's ruling and fails lint-plan's machine-filing
  // admission; widening it at verify: auto stales that ruling's pin. Either way only the operator re-rules it, so
  // it escalates, unless a dispatch hold already parks it off the selector.
  if (isMap(task) && String(task.get("author_class")) === "machine" && String(task.get("dispatch_hold")) !== "true" &&
      /^operator/i.test(machineFamily({ origin: String(task.get("origin") ?? "") }))) {
    return refuse("operator-origin", `${request.taskId}'s origin is an operator session; the operator re-rules ` +
      `its widened files (${additions.join(", ")}) rather than this writer reparking it`);
  }
  const [start, end] = files.range;
  const last = files.items.at(-1);
  const scoutTest = isMap(task) && String(task.get("origin")).startsWith("scout:") && isScalar(last) &&
    /^test\/(?:[\w-]+\/){0,2}scout-[\w.-]+\.test\.ts$/.test(String(last.value)) ? last : undefined;
  let insert: number;
  let extra: string;
  if (scoutTest) {
    insert = files.flow ? scoutTest.range![0] : shard.text.lastIndexOf("\n", scoutTest.range![0]) + 1;
    const indent = shard.text.slice(insert, scoutTest.range![0] - 2);
    extra = files.flow ? `${additions.map((path) => JSON.stringify(path)).join(", ")}, `
      : additions.map((path) => `${indent}- ${JSON.stringify(path)}\n`).join("");
  } else if (files.flow) {
    insert = isScalar(last) ? last.range![1] : start + 1;
    extra = `${files.items.length > 0 ? ", " : ""}${additions.map((path) => JSON.stringify(path)).join(", ")}`;
  } else {
    insert = end;
    const lineStart = shard.text.lastIndexOf("\n", start) + 1;
    const indent = shard.text.slice(lineStart, start).match(/^ */)![0];
    extra = `${shard.text[insert - 1] === "\n" ? "" : "\n"}${additions.map((path) => `${indent}- ${JSON.stringify(path)}\n`).join("")}`;
  }
  let text = additions.length === 0 ? shard.text : shard.text.slice(0, insert) + extra + shard.text.slice(insert);
  if (pins.length > 0) {
    const withPins = addReplacedPins(text, request.taskId, pins);
    if (withPins === undefined) return refuse("shard-drifted", "the record's replaces_pinned cannot take another entry");
    text = withPins;
  }
  const amended = parseDocument(text);
  if (amended.errors.length > 0) return refuse("shard-drifted", "appending paths would invalidate the files sequence");
  const newModules = source ? additions.filter((path) => isScopeModule(path) && !source.tree.moduleExists(path)) : [];
  const callSites = source && newModules.length > 0
    ? scopeCallSites(newModules, new Set([...files.toJSON(), ...additions]), source.diff, source.tree)
    : { criteria: [], missing: [] };
  const reparked = isMap(task) && String(task.get("author_class")) === "machine";
  // #15855: a second amendment of a task an earlier one already reparked set nothing new, so its
  // `verify: human` proof matched base too and proof-discrimination refused the writer's own PR.
  const newlyReparked = reparked && String(task.get("verify")) !== "human";
  const index = tasks.indexOf(task);
  const acceptance = amended.getIn([index, "acceptance"], true);
  const existingProofs = isSeq(acceptance)
    ? new Set(acceptance.items.map((entry) => isMap(entry) ? entry.get("proof") : undefined))
    : new Set();
  const addedCallSites = callSites.criteria.filter((criterion) => !existingProofs.has(criterion.proof));
  if (reparked || addedCallSites.length > 0) {
    if (reparked) {
      amended.setIn([index, "verify"], "human");
      amended.deleteIn([index, "risk_ruling"]);
    }
    for (const criterion of addedCallSites) {
      amended.addIn([index, "acceptance"], criterion);
    }
    text = amended.toString({ lineWidth: 0 });
  }
  // W1-T7959: lint what this writer writes BEFORE any worktree exists. Widening files: is the edit that
  // adds a subsystem, so Rule 19 sizing is the violation it produces by construction, and the linter's
  // own remedy for it (raise to risk:high) is applied; anything else new that blocks is refused.
  let riskRaise: { subsystems: string } | undefined;
  let verdict = newAmendedBlockers(shard.text, text, shard.path, request.taskId, undefined, source?.tree);
  if (source && !verdict) return refuse("amended-shard-lint", "the base shard does not load as a plan task");
  if (verdict && verdict.blockers.length > 0) {
    const sizing = verdict.blockers.filter((v) => v.check === "sizing" && verdict!.task !== undefined && verdict!.task.risk !== "high");
    if (sizing.length === verdict.blockers.length) {
      const subsystems = /\((.*?)\) at risk:/.exec(sizing[0]!.message)?.[1] ?? "more than one subsystem";
      const raised = raiseRiskToHigh(text, request.taskId, subsystems,
        `a scope amendment for ${request.kind === "build" ? "its build" : `#${request.prNumber}`}`);
      if (raised !== undefined && parseDocument(raised).errors.length === 0) {
        text = raised;
        riskRaise = { subsystems };
        verdict = newAmendedBlockers(shard.text, text, shard.path, request.taskId, undefined, source?.tree);
      }
    }
  }
  if (verdict && verdict.blockers.length > 0) {
    return refuse("amended-shard-lint", verdict.blockers.map((v) => `${v.check}: ${v.message}`).join("; "));
  }
  // Hosted lint accepts one qualifying proof for the set of new modules. A proof for one
  // module must not hide a second module that has no caller in the target diff.
  const hasCallProof = callSites.criteria.length > 0 || [...existingProofs].some((proof) =>
    typeof proof === "string" && /^grep:\s*.*\(.*\s+in\s+src\//i.test(proof));
  if (hasCallProof && callSites.missing.length > 0) {
    return refuse("amended-shard-lint", `call-site: no caller in the target PR diff for ${callSites.missing.join(", ")}`);
  }
  const fileCriteria = additions.map((path) => ({ claim: `files includes ${path}`,
    proof: `grep: ${addedFilesEntryPattern(path, files.flow === true, !shard.text.slice(start, end).includes("\n"))} in ${shard.path}` }));
  for (const { path, value } of pins) {
    fileCriteria.push({ claim: `replaces_pinned names a replaced value of ${path}`,
      proof: `grep: ${escapeGrepLiteral(`value: ${JSON.stringify(value)}`)} in ${shard.path}` });
  }
  return { text, riskRaise, reparked, newlyReparked, fileCriteria, callSites: addedCallSites };
}

/** W1-T11038: the one drift between the observed shard and the amendment base that an amendment absorbs is a
 *  concurrent grant to this same task: its files list kept every observed path and every other byte of the shard is
 *  unchanged. Any other change (another field, another record, a comment, a removed path) still refuses. */
function onlyTaskFilesGrew(observed: string, base: string, taskId: string): boolean {
  const filesOf = (text: string) => {
    const doc = parseDocument(text);
    const matches = (isSeq(doc.contents) ? doc.contents.items : []).filter((task) => {
      const id = isMap(task) ? task.get("id", true) : undefined;
      return isScalar(id) && String(id.value) === taskId;
    });
    const files = matches.length === 1 && isMap(matches[0]) ? matches[0].get("files", true) : undefined;
    return doc.errors.length === 0 && isSeq(files) && files.range ? { range: files.range, paths: files.toJSON() as unknown[] } : undefined;
  };
  const before = filesOf(observed);
  const after = filesOf(base);
  return before !== undefined && after !== undefined &&
    observed.slice(0, before.range[0]) === base.slice(0, after.range[0]) &&
    observed.slice(before.range[1]) === base.slice(after.range[1]) &&
    before.paths.every((path) => after.paths.includes(path));
}

type UnreadBranch = { unread: string };

/** W1-T14012: whether origin's amendment branch only lacks its pull request. True when merging it into main now leaves the
 *  very tree this pass committed as `sha`. False when the push must decide: no such branch, or one it fast-forwards. An
 *  unread branch is left to the push too, with the reason. A branch that had a pull request is refused, since a person
 *  may have closed that one, and a branch with any other edit throws; a person ends either by reopening or opening a
 *  pull request, or by deleting the branch. */
function* pushedScopeBranch(run: (args: string[]) => string | Promise<string>, branch: string, sha: string): Steps<boolean | UnreadBranch | ScopeRefusal> {
  const git = function* (...args: string[]) { return (yield* step(() => run(args))).trim(); };
  let ours: string, base: string, tip: string;
  try {
    [ours, base] = (yield* git("rev-parse", `${sha}^{tree}`, `${sha}^`)).split("\n") as [string, string];
    tip = (yield* git("ls-remote", "origin", `refs/heads/${branch}`)).split(/\s/)[0]!;
    if (tip === "") return false;
    yield* git("fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", tip);
    if (tip !== sha && (yield* git("merge-base", sha, tip)) === tip) return false;
  } catch (error) {
    return { unread: String(error) }; // the push reads the same origin, and it never overwrites a branch
  }
  const at = `${branch} at ${tip.slice(0, 12)}`;
  const commits = new Set((yield* git("rev-list", "--first-parent", `${base}..${tip}`)).split("\n"));
  const had = (yield* git("ls-remote", "origin", "refs/pull/*/head")).split("\n").find((line) => commits.has(line.split("\t")[0]!));
  if (had) {
    return refuseScope("scope-branch-had-pr", `${at} was the head of pull request #${had.split("/")[2]}, which is not listed as open: ` +
      "reopen it, or delete the branch to file the amendment again");
  }
  let merged: string | undefined;
  try {
    merged = yield* git("merge-tree", "--write-tree", "--no-messages", base, tip);
  } catch (error) {
    const { status, code } = error as { status?: unknown; code?: unknown };
    if (status !== 1 && code !== 1) throw error; // exit 1 is a conflict
  }
  if (merged === ours) return true;
  throw new Error(`${at} does not carry this amendment as main stands: open its pull request by hand or delete the branch`);
}

/** Push unless the branch is already there. A push that fails after an unread branch names both causes. */
function pushScopeBranch(push: () => void, there: boolean | UnreadBranch): void {
  if (there === true) return;
  try {
    push();
  } catch (error) {
    if (there === false) throw error;
    throw new Error(`${String(error)} (its branch on origin could not be read before the push: ${there.unread})`, { cause: error });
  }
}

export function requestScopeAmendment(request: ScopeAmendmentRequest, deps: ProofAmendmentWritePorts): ScopeAmendmentOutcome {
  const prepared = preparePublicScopeRequest(request, deps);
  if ("kind" in prepared) return prepared;
  const worktree = startPublicScopeAmendment(request, deps, prepared, deps.findShard(deps.repoDir, request.taskId));
  if ("kind" in worktree) return worktree;
  try {
    const staged = worktree.stage();
    if ("kind" in staged) return staged;
    const pushed = runStepsSync(pushedScopeBranch((args) => scopeWorkGit(worktree.wp, args, "utf8"), prepared.branch, staged.sha));
    if (typeof pushed === "object" && "kind" in pushed) return pushed;
    pushScopeBranch(staged.push, pushed);
    return staged.open();
  } finally {
    deps.worktreeRemove(deps.repoDir, worktree.wp);
  }
}

export async function requestScopeAmendmentAtMain(request: ScopeAmendmentRequest, deps: ProofAmendmentWritePorts,
  readShard: () => Promise<ScopeShard | undefined>,
): Promise<ScopeAmendmentOutcome> {
  const prepared = preparePublicScopeRequest(request, deps);
  if ("kind" in prepared) return prepared;
  const worktree = startPublicScopeAmendment(request, deps, prepared, await readShard());
  if ("kind" in worktree) return worktree;
  try {
    const hosted = request.kind !== "build" && await hasHostedScopeOrigin(deps.repoDir);
    const source = hosted ? await scopeSource(worktree.wp, "HEAD", request, prepared.paths) : undefined;
    const staged = worktree.stage(source);
    if ("kind" in staged) return staged;
    if (hosted) {
      const refusal = await readScopeTarget(request, deps.readTargetPr);
      if (refusal) return refusal;
    }
    const pushed = await runStepsAsync(pushedScopeBranch((args) => hostWorktreeGitAsync(worktree.wp, args, { maxBuffer: 1 << 26 }),
      prepared.branch, staged.sha));
    if (typeof pushed === "object" && "kind" in pushed) return pushed;
    pushScopeBranch(staged.push, pushed);
    // The push can run pre-push gates while the target is still free to close or merge.
    if (hosted && pushed !== true) {
      const refusal = await readScopeTarget(request, deps.readTargetPr);
      if (refusal) return refusal;
    }
    return staged.open();
  } finally {
    deps.worktreeRemove(deps.repoDir, worktree.wp);
  }
}

function startPublicScopeAmendment(request: ScopeAmendmentRequest, deps: ProofAmendmentWritePorts,
  { key, digest, paths, branch }: { key: string; digest: string; paths: string[]; branch: string }, shard: ScopeShard | undefined,
) {
  const refuse = refuseScope;
  if (!shard || !shard.path.startsWith("plan/")) return refuse("shard-not-found", request.taskId);
  const observed = amendScopeShard(shard, request, paths);
  if ("kind" in observed) return observed;
  const build = request.kind === "build";
  const wp = deps.worktreePathFor(build ? `${request.taskId}-build-${digest}` : request.taskId, request.prNumber);
  deps.worktreeAdd(deps.repoDir, wp, branch);
  const stage = (source?: ScopeSource): ScopeAmendmentOutcome | { sha: string; push: () => void; open: () => ScopeAmendmentOutcome } => {
    const currentShard = deps.findShard(wp, request.taskId);
    if (!currentShard || currentShard.path !== shard.path ||
        (currentShard.text !== shard.text && !onlyTaskFilesGrew(shard.text, currentShard.text, request.taskId))) {
      return refuse("shard-drifted", "the amendment base differs from the observed task shard");
    }
    // W1-T11038: a grant merged to this task between the read and the cut is kept: re-amend the base's own record.
    const base = currentShard;
    // #15766: judged here, in the main checkout the amendment PR's hosted lint-plan reads, never the implementation's.
    const admission = deps.machineFilingAdmission?.(wp);
    const amended = base.text === shard.text && !source ? observed : amendScopeShard(base, request, paths, false, source);
    if ("kind" in amended) return amended;
    const { text, riskRaise, reparked, newlyReparked, fileCriteria, callSites } = amended;
    const admitted = admission ? newAmendedBlockers(base.text, text, base.path, request.taskId, admission, source?.tree) : undefined;
    if (admitted && admitted.blockers.length > 0) {
      return refuse("amended-shard-lint", admitted.blockers.map((v) => `${v.check}: ${v.message}`).join("; "));
    }
    deps.writeFile(join(wp, shard.path), text);
    deps.gitAdd(wp, shard.path);
    const target = build ? "its build" : `#${request.prNumber}`;
    const title = `fix(plan): extend ${request.taskId.toLowerCase()}'s files for ${target}`;
    const reparkNote = newlyReparked ? "\n\nSet verify: human and remove the stale risk ruling so the amended machine task returns to the judge." : "";
    const callerNote = callSites.length > 0 ? "\n\nAdd call-site criteria from the target PR diff." : "";
    const sha = deps.gitCommit(wp, (riskRaise
      ? `${title}\n\nAppend validated worker paths to files and raise risk to high: the task linter counted ` +
        `${riskRaise.subsystems} (Rule 19 sizing). band_meaning: span is added only when none was declared.`
      : `${title}\n\nAppend validated worker paths to files.`) + callerNote + reparkNote);
    const body = (riskRaise
        ? `Scope amendment for ${target}. ${shard.path}'s files list changes and its risk is raised to high ` +
          `because the task linter counted ${riskRaise.subsystems} (Rule 19 sizing); band_meaning: span is added only when none was declared.\n\n`
        : `Scope amendment for ${target}. ${reparked || callSites.length > 0 ? shard.path + "'s files list changes" : "Only " + shard.path + "'s files list changes"}.\n\n`) +
        (callSites.length > 0 ? "Add call-site criteria from the target PR diff.\n\n" : "") +
        (newlyReparked ? "Set verify: human and remove the stale risk ruling so the amended machine task returns to the judge.\n\n" : "") +
        renderAcceptanceBlock([...fileCriteria,
          ...(riskRaise ? [{ claim: `risk is raised to high for ${riskRaise.subsystems}`, proof: `grep: ^ *risk: high in ${shard.path}` }] : []),
          ...(newlyReparked ? [{ claim: "the amended machine task returns to the judge", proof: `grep: ^ *verify: human in ${shard.path}` }] : [])]);
    return {
      sha,
      push: () => deps.gitPush(wp, branch, sha),
      open: () => {
        let created: ReturnType<ProofAmendmentWritePorts["createPr"]>;
        try {
          created = deps.createPr({ title, head: branch, base: "main", body });
        } catch (error) {
          const reason = `${branch} is pushed with no confirmed pull request; the next pass finds or opens it: ${String(error)}`;
          return refuse("scope-pr-create-failed", reason);
        }
        deps.recordIdentity(key, { amendmentUrl: created.prUrl, amendmentNumber: created.prNumber, merged: false });
        return { kind: "created", amendmentUrl: created.prUrl, amendmentNumber: created.prNumber };
      },
    };
  };
  return { wp, stage };
}

/** W1-T18795: the build's commit with the files it left out added, for the amendment to read. It moves no ref and no index. */
export async function buildScopeSourceCommit(worktreePath: string, headSha: string, leftOut: readonly string[]): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-build-scope-index-"));
  const identity = { NAME: "remudero-fleet[bot]", EMAIL: "remudero-fleet[bot]@users.noreply.github.com" };
  const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index"), GIT_AUTHOR_NAME: identity.NAME, GIT_AUTHOR_EMAIL: identity.EMAIL,
    GIT_COMMITTER_NAME: identity.NAME, GIT_COMMITTER_EMAIL: identity.EMAIL };
  const git = async (...args: string[]) => (await hostWorktreeGitAsync(worktreePath, args, { env })).trim();
  try {
    await git("read-tree", headSha);
    await git("--literal-pathspecs", "add", "--", ...leftOut);
    return await git("commit-tree", await git("write-tree"), "-p", headSha, "-m", "the build with the files it left out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface OpsScopeAmendmentIo {
  destination: () => PlanDestinationRepositoryRead;
  readRecord: (at: PlanDestinationRepository, sourcePath: string | undefined) => Promise<(ScopeShard & { pin: string }) | undefined>;
  land: (at: PlanDestinationRepository, input: TaskFileInput, pin: string) => Promise<TaskFilesLandingResult>;
  readTargetPr?: GhApiFetcher;
  /** W1-T17918: told of the record before and after an amendment that returned it to the judge. */
  amended?: (before: Task, after: Task, amendmentUrl: string) => void;
}

export async function opsScopeRequestMissing(taskId: string, paths: readonly string[], pins: readonly ReplacedPin[],
  sourcePath: string | undefined, ports: OpsScopeAmendmentIo,
): Promise<{ missing: boolean; reason?: string }> {
  try {
    const at = ports.destination();
    if (at.outcome !== "named") return { missing: false, reason: "reason" in at ? at.reason : "no plan destination" };
    const shard = await ports.readRecord(at, sourcePath);
    const task = shard && parseTasksFromYaml(shard.text, shard.path).find(task => task.id === taskId);
    if (!task) return { missing: false, reason: "record absent at ops main" };
    const files = task.files;
    if (!Array.isArray(files)) return { missing: false, reason: "files unreadable at ops main" };
    const heldPins = task.replaces_pinned ?? [];
    return { missing: !paths.every(path => files.includes(path)) ||
      !pins.every(pin => heldPins.some(held => held.path === pin.path && held.value === pin.value)) };
  } catch (error) {
    return { missing: false, reason: String(error) };
  }
}

export async function requestOpsScopeAmendment(request: ScopeAmendmentRequest, sourcePath: string | undefined,
  ports: ScopeIdentityPorts & OpsScopeAmendmentIo,
): Promise<ScopeAmendmentOutcome> {
  const refuse = refuseScope;
  const prepared = prepareScopeRequest(request, ports);
  if ("kind" in prepared) return prepared;
  const at = ports.destination();
  if (at.outcome !== "named") return refuse(`ops-destination-${at.outcome}`, "reason" in at ? at.reason : "no plan destination is configured");
  let shard: Awaited<ReturnType<OpsScopeAmendmentIo["readRecord"]>>;
  try {
    shard = await ports.readRecord(at, sourcePath);
  } catch (error) {
    return { kind: "refused", reason: "ops-record-unreadable", detail: String(error) };
  }
  if (shard === undefined) return refuse("ops-record-unreadable", `no record at ops main for ${request.taskId}`);
  const targetPr = mergeTargetFromPrUrl(request.prUrl);
  // W1-T18795: a build asks before it has a pull request, so there is none to read: its own commit is the source.
  const own = request.kind === "build" ? request.buildSource : undefined;
  const hosted = request.kind !== "build" && await hasHostedScopeOrigin(at.checkoutDir);
  if (hosted && (!targetPr || !/^[A-Za-z0-9_.-]+$/.test(targetPr.repo) || /^\.+$/.test(targetPr.repo))) {
    return refuse("invalid-pr", request.prUrl);
  }
  const source = own ? await scopeSource(own.dir, "refs/remotes/origin/main", { ...request, headSha: own.sha }, prepared.paths)
    : hosted && targetPr ? await scopeSource(join(at.checkoutDir, "..", targetPr.repo), "refs/remotes/origin/main", request, prepared.paths)
    : undefined;
  const amended = amendScopeShard(shard, request, prepared.paths, true, source);
  if ("kind" in amended) return amended;
  const [first, ...rest] = amended.fileCriteria;
  // The landing accepts one file input. Its PR body renders the first bullet and the continuation carries the rest.
  const proof = rest.length === 0 ? first!.proof
    : `${first!.proof}\n${renderAcceptanceBlock(rest).slice("Acceptance:\n".length)}`;
  if (hosted) {
    const refusal = await readScopeTarget(request, ports.readTargetPr);
    if (refusal) return refusal;
  }
  let result: TaskFilesLandingResult;
  try {
    result = await ports.land(at, { relPath: shard.path, content: amended.text, claim: first!.claim, proof }, shard.pin);
  } catch (error) {
    return { kind: "refused", reason: "ops-landing-failed", detail: error == null ? String(error) : causeChain(error) };
  }
  const refusal = [...result.refused, ...result.setAside].find((entry) => entry.path === shard.path);
  if (refusal) {
    const rules = refusal.rules ?? refusal.failures?.map((failure) => failure.check);
    return refuse("ops-landing-refused", [refusal.reason, ...(rules ?? [])].join("; "));
  }
  if (result.error) return refuse("ops-landing-failed", result.error);
  if (!result.landed.includes(shard.path) || !result.prUrl) return refuse("ops-landing-waiting", shard.path);
  const target = mergeTargetFromPrUrl(result.prUrl);
  if (!target || target.owner.toLowerCase() !== at.owner.toLowerCase() || target.repo.toLowerCase() !== at.repo.toLowerCase() ||
      !Number.isSafeInteger(target.prNumber) || target.prNumber <= 0) {
    return refuse("ops-landing-failed", "landing did not name a pull request in the plan destination");
  }
  ports.recordIdentity(prepared.key, { amendmentUrl: result.prUrl, amendmentNumber: target.prNumber, merged: false });
  if (amended.reparked && ports.amended) {
    const loaded = (text: string) => parseTasksFromYaml(text, shard.path).find((task) => task.id === request.taskId)!;
    ports.amended(loaded(shard.text), loaded(amended.text), result.prUrl);
  }
  return { kind: "created", amendmentUrl: result.prUrl, amendmentNumber: target.prNumber };
}

export interface BuildScopeRecovery {
  version: 1;
  taskId: string;
  branch: string;
  amendmentUrl: string;
  headSha: string;
  patch: string;
  committedPaths: string[];
  companions: Array<{ path: string; bytes: string; mode: number }>;
}

export type BuildScopeRecoveryRead =
  | { status: "verified"; path: string; data: BuildScopeRecovery }
  | { status: "missing" | "unverifiable"; path: string; reason: string };

function safeRecoveryPath(path: string): boolean {
  return path.length > 0 && !/^(?:\/|[A-Za-z]:)/.test(path) && !/[\\\x00-\x1f\x7f]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

const recoveryDigest = (data: unknown): string => createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function readBuildScopeRecovery(path: string, taskId: string): BuildScopeRecoveryRead {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const data = saved.data as BuildScopeRecovery;
    if (saved.digest !== recoveryDigest(data) || data.version !== 1 || data.taskId !== taskId ||
        taskIdFromRunBranch(data.branch) !== taskId || !/^[a-f0-9]{40,64}$/.test(data.headSha) ||
        typeof data.amendmentUrl !== "string" || typeof data.patch !== "string" || !data.patch ||
        !Array.isArray(data.committedPaths) || !data.committedPaths.every((p) => typeof p === "string" && safeRecoveryPath(p)) ||
        !Array.isArray(data.companions) || data.companions.length === 0 || !data.companions.every((c) =>
          typeof c.path === "string" && safeRecoveryPath(c.path) && typeof c.bytes === "string" &&
          Buffer.from(c.bytes, "base64").toString("base64") === c.bytes && (c.mode === 0o644 || c.mode === 0o755))) {
      return { status: "unverifiable", path, reason: "recovery checksum or manifest does not verify" };
    }
    return { status: "verified", path, data };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unverifiable", path, reason: String(error) };
  }
}

/** The commit is pinned independently of the disposable run ref. Read back the complete byte manifest before cleanup.
 *  Companion bytes are read through {@link scopeWorkFiles}, descriptor-relative from the worktree root, so neither a
 *  replaced leaf nor a replaced ancestor directory can point the read outside the worktree. */
export async function saveBuildScopeRecovery(input: {
  root: string; taskId: string; branch: string; amendmentUrl: string; worktreePath: string; headSha: string;
  companions: readonly string[]; git: (args: string[]) => string; io?: ScopeWorkIo;
  /** Why the files were not granted, for the build that goes on with this work. */
  refusal?: string;
}): Promise<string> {
  const { taskId, branch, amendmentUrl, headSha, git } = input;
  for (const path of input.companions) if (!safeRecoveryPath(path)) throw new Error(`unsafe recovery path: ${path}`);
  const read = await scopeWorkFiles(input.worktreePath, input.companions.map((path) => ({ path, data: null, mode: 0 })), false,
    input.io ?? scopeWorkIo);
  const companions = read.map(({ path, data, mode }) => {
    if (data === null) throw new Error(`companion is missing: ${path}`);
    return { path, bytes: data, mode: mode & 0o111 ? 0o755 : 0o644 };
  });
  // W1-T19217: every commit the build made is its work, not the last one alone.
  const base = git(["merge-base", "refs/remotes/origin/main", headSha]).trim();
  const directory = join(input.root, "state", "recovery", "build-scope", taskId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const capture = join(directory, `.patch-${randomUUID()}`);
  let created = false;
  let patch: string;
  try {
    writeFileSync(capture, "", { flag: "wx", mode: 0o600 });
    created = true;
    git(["diff", "--binary", base, headSha, `--output=${capture}`]);
    patch = readFileSync(capture, "utf8");
  } finally {
    if (created) rmSync(capture, { force: true });
  }
  const data: BuildScopeRecovery = { version: 1, taskId, branch, amendmentUrl, headSha, companions, patch,
    committedPaths: git(["diff", "--name-only", "-z", base, headSha]).split("\0").filter(Boolean) };
  const digest = recoveryDigest(data);
  const path = join(directory, `${digest}.json`);
  writeFileSync(path, JSON.stringify({ data, digest }), { mode: 0o600 });
  const saved = readBuildScopeRecovery(path, taskId);
  if (saved.status !== "verified" || recoveryDigest(saved.data) !== digest) throw new Error(`scope recovery did not verify: ${path}`);
  const ref = `refs/rmd-recovery/build-scope/${taskId}/${digest}`;
  git(["update-ref", ref, headSha]);
  if (git(["rev-parse", ref]).trim() !== headSha) throw new Error(`scope recovery commit did not verify: ${ref}`);
  const pointer = join(directory, "latest.json");
  writeFileSync(`${pointer}.tmp`, JSON.stringify({ path, amendmentUrl, paths: [...data.committedPaths, ...companions.map((c) => c.path)],
    ...(input.refusal ? { refusal: input.refusal } : {}) }), { mode: 0o600 });
  renameSync(`${pointer}.tmp`, pointer);
  return path;
}

/** bound kind: physical — a clash's diff goes into a worker's prompt, which has to leave room for the task itself. */
const SCOPE_CLASH_PROMPT_CHARS = 24_000;

/** What the next worker is told beside "your tree holds the earlier work": the edits that clashed with main and have to be
 *  made again, and the files the build asked for and was not given. Empty when all of it was restored. */
export function scopeRecoveryNotes(clashes: readonly BuildScopeClash[], ungranted: readonly string[], refusal: string): string {
  const notes: string[] = [];
  if (clashes.length > 0) {
    let room = SCOPE_CLASH_PROMPT_CHARS;
    const diffs = clashes.map(({ path, diff }) => {
      if (diff.length > room) return `${path}: its earlier edit is too long to show here; work it out from the task.`;
      room -= diff.length;
      return `${path}:\n${diff.trimEnd()}`;
    });
    notes.push(`Main has changed the same places in: ${clashes.map((c) => c.path).join(", ")}. The edits below are not in your tree. ` +
      `Make each one again, on top of what the file holds now:\n${diffs.join("\n")}`);
  }
  if (ungranted.length > 0) {
    notes.push(`The earlier build also changed ${ungranted.join(", ")}, which this task may not change, and its request for that was ` +
      `not granted (${refusal}). Those edits are not in your tree. Finish within the task's own files. ` +
      "If the task cannot be done without one of them, change it again and say why in your report.");
  }
  return notes.map((note) => `${note}\n`).join("");
}

/** Keep a build's {@link scopeRecoveryNotes} with the save, for a run that goes on from that build's checkpoint. */
export function keepScopeRecoveryNotes(pointer: string, notes: string): void {
  writeFileSync(`${pointer}.tmp`, JSON.stringify({ ...JSON.parse(readFileSync(pointer, "utf8")), notes }), { mode: 0o600 });
  renameSync(`${pointer}.tmp`, pointer);
}

/** A saved edit that did not apply, because main has changed the same place. */
export interface BuildScopeClash { path: string; diff: string }

/** Writes and cleans up companions through {@link scopeWorkFiles}, the same confined path the read took.
 *  W1-T19216: most builds ask for a file that main already holds. Its saved edit is measured against the saved commit's copy and
 *  merged onto main's, as the committed files are, so a build is never thrown away because the file it asked for exists. A
 *  companion the build itself created is still refused when main has gained that path since.
 *  One file that clashes with main does not cost the others: its edit is left out and returned, as
 *  {@link restoreScopeAmendmentWork} leaves a file for a fix round. */
export async function restoreBuildScopeRecovery(
  saved: BuildScopeRecovery, worktreePath: string, git: (args: string[]) => string, io: ScopeWorkIo = scopeWorkIo,
): Promise<BuildScopeClash[]> {
  const entries = saved.companions.map((c) => ({ path: c.path, data: c.bytes, mode: c.mode }));
  const before = await scopeWorkFiles(worktreePath, entries.map(({ path }) => ({ path, data: null, mode: 0 })), false, io);
  const onMain = new Set(before.filter((entry) => entry.data !== null).map((entry) => entry.path));
  const edited = entries.filter(({ path }) => onMain.has(path));
  const created = entries.filter(({ path }) => !onMain.has(path));
  for (const { path } of edited) {
    if (git(["--literal-pathspecs", "ls-tree", "--name-only", saved.headSha, "--", path]).trim() === "") {
      throw new Error(`recovery companion already exists: ${path}`);
    }
  }
  const absent = created.map(({ path }) => ({ path, data: null, mode: 0 }));
  const patchPath = join(worktreePath, ".rmd-build-scope.patch");
  const clashes: BuildScopeClash[] = [];
  /** Apply one patch whole, or leave the index and the files as they were. */
  const applies = (patch: Buffer): boolean => {
    writeFileSync(patchPath, patch);
    const tree = git(["write-tree"]).trim();
    try {
      git(["apply", "--check", "--3way", patchPath]);
      git(["apply", "--3way", patchPath]);
      return true;
    } catch (error) {
      void error; // the clash is the answer; a tree that cannot be put back throws from the next line
      git(["read-tree", "--reset", "-u", tree]);
      return false;
    }
  };
  const apply = (patch: Buffer) => {
    if (patch.length === 0 || applies(patch)) return;
    // Latin-1 holds every byte as one character, so a file in another encoding is split and applied unchanged.
    for (const part of patch.toString("latin1").split(/(?<=^|\n)(?=diff --git )/)) {
      const diff = Buffer.from(part, "latin1");
      if (applies(diff)) continue;
      clashes.push({ path: git(["apply", "--numstat", "-z", patchPath]).split("\t").slice(2).join("\t").replace(/\0$/, ""), diff: diff.toString("utf8") });
    }
  };
  try {
    if (edited.length > 0) {
      const paths = edited.map(({ path }) => path);
      await scopeWorkFiles(worktreePath, edited, true, io);
      git(["--literal-pathspecs", "diff", "--binary", `--output=${patchPath}`, saved.headSha, "--", ...paths]);
      git(["--literal-pathspecs", "checkout", "HEAD", "--", ...paths]);
      apply(readFileSync(patchPath));
    }
    apply(Buffer.from(saved.patch));
    if (created.length > 0) await scopeWorkFiles(worktreePath, created, true, io);
    git(["reset", "--mixed", "HEAD"]);
  } catch (error) {
    git(["reset", "--hard", "HEAD"]);
    try {
      if (absent.length > 0) await scopeWorkFiles(worktreePath, absent, true, io);
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], `scope recovery restore failed and its companion cleanup did not finish: ${String(cleanup)}`);
    }
    throw error;
  } finally {
    rmSync(patchPath, { force: true });
  }
  return clashes;
}

export interface ScopeAmendmentWork {
  root: string;
  worktreePath: string;
  taskId: string;
  prNumber: number;
  amendmentNumber: number;
  paths: readonly string[];
}

function scopeWorkIdentity(input: ScopeAmendmentWork): string {
  return JSON.stringify([input.taskId, input.prNumber, input.amendmentNumber, [...new Set(input.paths)].sort()]);
}

function scopeWorkRecoveryPath(input: ScopeAmendmentWork): string {
  const key = createHash("sha256").update(scopeWorkIdentity(input)).digest("hex");
  return join(input.root, "recovery", "scope-amendment", `${key}.json`);
}

// Recovery copies contain regular files or deletions only; neither a source nor a destination may
// follow a worker-controlled symlink out of the worktree (including an ancestor directory).
function scopeWorkParts(path: string): string[] {
  if (!path || /[\\\x00-\x1f\x7f:]/.test(path) || path.split("/").some((p) => !p || p === "." || p === ".." || p === ".git")) {
    throw new Error(`unsafe scope recovery path: ${path}`);
  }
  return path.split("/");
}

interface ScopeWorkEntry { path: string; data: string | null; mode: number }
/** W1-T10387: `base`/`baseMode` are the path at the HEAD the asking round started from; a legacy record has neither. */
interface SavedScopeWorkEntry extends ScopeWorkEntry { base?: string | null; baseMode?: number }

export interface ScopeWorkIo {
  run: (script: string, input: string) => string | Promise<string>;
  git?: (worktreePath: string, args: readonly string[], encoding: "utf8" | "latin1") => string;
}
// BACKSTOP: bound the rare recovery subprocess and its private IPC, never truncate saved work.
const SCOPE_WORK_IO_TIMEOUT_MS = 30_000;
const SCOPE_WORK_IO_MAX_BYTES = 64 * 1024 * 1024;
const scopeWorkGit = (worktreePath: string, args: readonly string[], encoding: "utf8" | "latin1") =>
  hostWorktreeGit(worktreePath, args, { encoding, maxBuffer: SCOPE_WORK_IO_MAX_BYTES });
const scopeWorkIo: ScopeWorkIo = { async run(script, input) {
  const command = execFileLoopBounded("python3", ["-I", "-c", script], {
    encoding: "utf8", timeout: SCOPE_WORK_IO_TIMEOUT_MS, maxBuffer: SCOPE_WORK_IO_MAX_BYTES,
    killSignal: "SIGKILL",
  });
  const fed = new Promise<void>((resolveInput, rejectInput) => {
    const stdin = command.child.stdin!;
    stdin.once("error", rejectInput);
    stdin.end(input, (error?: Error | null) => error ? rejectInput(error) : resolveInput());
  });
  const [{ stdout }] = await Promise.all([command, fed]);
  return stdout;
} };

// Python3 is already required by the deploy image. Its dir_fd operations expose openat/renameat
// on both supported POSIX hosts; /dev/fd/<directory>/<child> is not portable to macOS.
const SCOPE_WORK_FILES = String.raw`
import base64, contextlib, errno, json, os, stat, sys, uuid

def recover(request):
    required = (os.open, os.mkdir, os.unlink, os.rename, os.stat)
    if not all(fn in os.supports_dir_fd for fn in required) or not hasattr(os, "O_NOFOLLOW"):
        raise ValueError("descriptor-relative scope recovery is unavailable")
    entries = request["entries"]
    for entry in entries:
        name = entry["path"]
        if not name or any(ord(c) < 32 or ord(c) == 127 or c in "\\:" for c in name) or any(p in ("", ".", "..", ".git") for p in name.split("/")):
            raise ValueError("unsafe scope recovery path")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    with contextlib.ExitStack() as stack:
        def held(fd):
            stack.callback(os.close, fd)
            return fd
        root = held(os.open(request["root"], directory_flags))
        def parent_for(name, create):
            parent = root
            for part in name.split("/")[:-1]:
                try:
                    child = os.open(part, directory_flags, dir_fd=parent)
                except FileNotFoundError:
                    if not create:
                        return None
                    try:
                        os.mkdir(part, mode=0o755, dir_fd=parent)
                        os.fsync(parent)
                    except FileExistsError:
                        pass
                    child = os.open(part, directory_flags, dir_fd=parent)
                parent = held(child)
            return parent
        plans = []
        for entry in entries:
            parent = parent_for(entry["path"], request["restore"] and entry["data"] is not None)
            leaf = entry["path"].split("/")[-1]
            if request["restore"] and parent is not None:
                try:
                    current = os.stat(leaf, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    current = None
                if current is not None and not stat.S_ISREG(current.st_mode):
                    raise ValueError("scope recovery requires a regular path")
            plans.append((entry, parent, leaf))
        result = []
        for entry, parent, leaf in plans:
            if not request["restore"]:
                try:
                    if parent is None:
                        raise FileNotFoundError()
                    fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
                except FileNotFoundError:
                    result.append(dict(path=entry["path"], data=None, mode=0))
                    continue
                with os.fdopen(fd, "rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise ValueError("scope recovery requires a regular path without hard links")
                    result.append(dict(path=entry["path"], data=base64.b64encode(source.read()).decode("ascii"), mode=stat.S_IMODE(info.st_mode) & 0o777))
            elif parent is not None:
                if entry["data"] is None:
                    try:
                        os.unlink(leaf, dir_fd=parent)
                        os.fsync(parent)
                    except FileNotFoundError:
                        pass
                else:
                    data = base64.b64decode(entry["data"], validate=True)
                    temporary = ".scope-restore-" + uuid.uuid4().hex
                    fd = os.open(temporary, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
                    published = False
                    try:
                        with os.fdopen(fd, "w+b") as target:
                            target.write(data)
                            target.flush()
                            os.fchmod(target.fileno(), entry["mode"])
                            os.fsync(target.fileno())
                            target.seek(0)
                            if target.read() != data:
                                raise ValueError("restored scope recovery bytes did not verify")
                        os.replace(temporary, leaf, src_dir_fd=parent, dst_dir_fd=parent)
                        published = True
                        os.fsync(parent)
                    finally:
                        if not published:
                            os.unlink(temporary, dir_fd=parent)
        return result

try:
    print(json.dumps(dict(ok=True, entries=recover(json.load(sys.stdin)))))
except (OSError, ValueError) as error:
    message = "scope recovery requires a regular path" if isinstance(error, OSError) and error.errno in (errno.ELOOP, errno.ENOTDIR) else str(error)
    print(json.dumps(dict(ok=False, error=message)))
`;

async function scopeWorkFiles(worktreePath: string, entries: ScopeWorkEntry[], restore: boolean, io: ScopeWorkIo): Promise<ScopeWorkEntry[]> {
  for (const entry of entries) scopeWorkParts(entry.path);
  const result = JSON.parse(await io.run(SCOPE_WORK_FILES, JSON.stringify({ root: resolve(worktreePath), entries, restore })));
  if (result.ok !== true) throw new ScopeRecoveryError(String(result.error ?? "scope recovery filesystem unavailable"));
  if (!Array.isArray(result.entries)) throw new Error("scope recovery filesystem response did not verify");
  return result.entries;
}

class ScopeRecoveryError extends RmdError {
  constructor(message: string) {
    super("scope_recovery", 1, message);
    this.name = "ScopeRecoveryError";
  }
}

class MissingScopeWorkError extends ScopeRecoveryError {
  constructor() {
    super("missing saved work from the round that asked for scope");
    this.name = "MissingScopeWorkError";
  }
}

/** W1-T10387: an overlapping edit is reported, never resolved by picking a side. */
export class ScopeRecoveryConflictError extends ScopeRecoveryError {
  readonly recoveryStatus = "conflicted";
  constructor(readonly conflictedPaths: string[], readonly replayedPaths: string[]) {
    super(`scope recovery conflicted on ${conflictedPaths.join(", ")}: left as the merge produced them; re-apply the round's ` +
      `change to them${replayedPaths.length ? ` (replayed: ${replayedPaths.join(", ")})` : ""}`);
    this.name = "ScopeRecoveryConflictError";
  }
}

/** Each path's bytes and mode in `rev`'s tree, or null where the tree lacks it. Only a regular blob is a base. */
function scopeWorkTree(worktreePath: string, rev: string, paths: string[], io: ScopeWorkIo): Map<string, { data: string; mode: number } | null> {
  const git = io.git ?? scopeWorkGit;
  const found = new Map<string, { data: string; mode: number } | null>(paths.map((path) => [path, null]));
  for (const row of git(worktreePath, ["ls-tree", "-z", rev, "--", ...paths], "utf8").split("\0").filter(Boolean)) {
    const [, mode, type, oid, path] = /^(\d+) (\w+) ([0-9a-f]+)\t(.*)$/s.exec(row) ?? [];
    if (!found.has(path!)) continue;
    if (type !== "blob" || (mode !== "100644" && mode !== "100755")) throw new ScopeRecoveryError(`scope recovery requires a regular path at ${rev}: ${path}`);
    const data = Buffer.from(git(worktreePath, ["cat-file", "blob", oid!], "latin1"), "latin1").toString("base64");
    found.set(path!, { data, mode: mode === "100755" ? 0o755 : 0o644 });
  }
  return found;
}

/** `git merge-file` of ours <- base -> theirs: the merged bytes, or null when the file conflicts or cannot be merged. */
function mergeScopeWork(worktreePath: string, ours: string, base: string, theirs: string, io: ScopeWorkIo): string | null {
  const directory = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-merge-`));
  try {
    const files = Object.entries({ ours, base, theirs }).map(([name, data]) => {
      writeFileSync(join(directory, name), Buffer.from(data, "base64"));
      return join(directory, name);
    });
    try {
      return Buffer.from((io.git ?? scopeWorkGit)(worktreePath, ["merge-file", "-p", ...files], "latin1"), "latin1").toString("base64");
    } catch (error) {
      // git exits with the conflict count (or 255 for a binary file); a missing exit status is not a merge answer.
      if (typeof (error as { status?: unknown }).status === "number") return null;
      throw error;
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function readScopeWork(input: ScopeAmendmentWork): SavedScopeWorkEntry[] {
  const file = scopeWorkRecoveryPath(input);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    throw new MissingScopeWorkError();
  }
  const saved = JSON.parse(text);
  if (saved.identity !== scopeWorkIdentity(input) || typeof saved.payload !== "string" ||
      saved.digest !== createHash("sha256").update(saved.payload).digest("hex")) {
    throw new Error("scope recovery identity or digest did not verify");
  }
  const entries: SavedScopeWorkEntry[] = JSON.parse(saved.payload);
  const paths = [...new Set(input.paths)].sort();
  if (!Array.isArray(entries) || entries.length !== paths.length || entries.some((entry, i) =>
    entry.path !== paths[i] || (entry.data !== null && typeof entry.data !== "string") ||
    !Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777 ||
    ("base" in entry && ((entry.base !== null && typeof entry.base !== "string") || !Number.isInteger(entry.baseMode))))) {
    throw new Error("scope recovery paths or file content did not verify");
  }
  return entries;
}

/** Shared by any lane that parks edits behind a scope amendment. A resume verifies its existing
 *  immutable copy instead of replacing the asking round's work with an empty, later checkout. */
export async function saveScopeAmendmentWork(input: ScopeAmendmentWork, io: ScopeWorkIo = scopeWorkIo): Promise<string> {
  const file = scopeWorkRecoveryPath(input);
  try {
    readScopeWork(input);
    return file;
  } catch (error) {
    if (!(error instanceof MissingScopeWorkError)) throw error;
  }
  const paths = [...new Set(input.paths)].sort();
  const worktreePath = input.worktreePath;
  const edited = await scopeWorkFiles(worktreePath, paths.map((path) => ({ path, data: null, mode: 0 })), false, io);
  const bases = scopeWorkTree(worktreePath, "HEAD", paths, io);
  const entries: SavedScopeWorkEntry[] = edited.map((entry) => ({ ...entry,
    base: bases.get(entry.path)?.data ?? null, baseMode: bases.get(entry.path)?.mode ?? 0 }));
  const payload = JSON.stringify(entries);
  const text = JSON.stringify({ identity: scopeWorkIdentity(input), payload,
    digest: createHash("sha256").update(payload).digest("hex") });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(input.root, "recovery", ".rmd-scratch-keep"), "preserved scope-amendment work\n", { flush: true });
  // Publish a complete file in one link; a losing writer can then verify the winner's bytes.
  const staging = join(dirname(file), `.scope-work-${randomUUID()}.tmp`);
  let created = false;
  try {
    writeFileSync(staging, text, { flag: "wx", mode: 0o600, flush: true });
    try {
      linkSync(staging, file);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    rmSync(staging, { force: true });
  }
  if (created) {
    if (readFileSync(file, "utf8") !== text) throw new Error("saved scope recovery bytes did not verify");
    for (const path of [dirname(file), dirname(dirname(file)), input.root]) {
      const fd = openSync(path, "r");
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
  readScopeWork(input);
  return file;
}

/** W1-T10387: replays the asking round's edit onto the merged file (ours = worktree, base = the saved base, theirs = the
 *  saved edit), never a whole-file snapshot: #13324's recovery wrote a pre-#13318 copy of sweep.ts over the merge and
 *  reverted #13318. A conflicting path, or every path of a record with no base, is left as the merge produced it. */
export async function restoreScopeAmendmentWork(input: ScopeAmendmentWork, io: ScopeWorkIo = scopeWorkIo): Promise<string[]> {
  const entries = readScopeWork(input);
  const legacy = entries.filter((entry) => !("base" in entry)).map((entry) => entry.path);
  if (legacy.length) {
    throw new ScopeRecoveryError(`saved scope work has no base, so it cannot be replayed; ${legacy.join(", ")} left as the merge ` +
      "produced them — re-apply the round's change to them");
  }
  const merged = new Map((await scopeWorkFiles(input.worktreePath, entries, false, io))
    .map((entry) => [entry.path, entry.data === null ? null : { data: entry.data, mode: entry.mode }]));
  const writes: ScopeWorkEntry[] = [];
  const replayed: string[] = [];
  const conflicted: string[] = [];
  for (const entry of entries) {
    const ours = merged.get(entry.path) ?? null;
    const base = entry.base ?? null;
    if ((ours?.data ?? null) === base) {
      writes.push({ path: entry.path, data: entry.data, mode: entry.mode });
      replayed.push(entry.path);
      continue;
    }
    // The round left the path as it found it, or main already holds the round's bytes: the merge stands.
    const kept = entry.data === base || entry.data === (ours?.data ?? null);
    const data = kept ? ours?.data ?? null : ours === null || entry.data === null || base === null ? null
      : mergeScopeWork(input.worktreePath, ours.data, base, entry.data, io);
    if (!kept && data === null) {
      conflicted.push(entry.path);
      continue;
    }
    const roundMode = entry.data !== null && base !== null && (entry.mode & 0o111) !== (entry.baseMode! & 0o111);
    const mode = data === null ? 0 : roundMode ? entry.mode : ours!.mode;
    if (data !== (ours?.data ?? null) || (ours !== null && mode !== ours.mode)) writes.push({ path: entry.path, data, mode });
    replayed.push(entry.path);
  }
  if (writes.length) await scopeWorkFiles(input.worktreePath, writes, true, io);
  if (conflicted.length) throw new ScopeRecoveryConflictError(conflicted, replayed);
  return replayed;
}
