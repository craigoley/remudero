/**
 * W1-T2887 — the effectful half of the auto-merge arm, moved out of `src/run-task.ts`. The pure half,
 * `decideAutoMergeArm`, is in `src/lib/review.ts`. `src/run-task.ts` re-exports every name it used to own.
 *
 * DUPLICATED, NOT IMPORTED: `.dependency-cruiser.cjs`'s `lib-no-spike-or-cli` rule forbids importing from
 * `run-task.ts`, whose small REST helpers also serve subsystems outside the arm. The PRIVATE mirrors below wrap
 * the same `open-prs-rest.ts` and `worker.ts` primitives and never derive the wire shape again.
 */
import { logText } from "./log-text.js";
import { registerProcessExitLatch } from "./process-exit-latches.js";
import { systemClock, type Clock } from "./clock.js";
import { RmdError } from "./errors.js";
import { securityMergeHead, securityMergeHeadAsync, securityMetadataGhArgs } from "./security-merge-admission.js";
import { observeSelectedMode, runningInstanceMode, type SelectedModeQualification } from "./instance-mode.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { loadConfig, type Config } from "./config.js";
import { PR_TERMINAL_STEP } from "./ledger-carry.js";
import { resolveInstallRoot } from "./install-root.js";
import { outsideRunMode, riskJudgmentAtHead, riskJudgmentHold, rulingRule, type RulingRule } from "./risk-judgment-gate.js";
import { ownFilesHoldFor, timesPassedOver, type OwnFilesHoldVerdict } from "./own-files-hold.js";
import { ledgerPathFor } from "./ledger-path.js";
import { headWriteHeldByReview, headWriteHoldMessage, recordBranchUpdate, type BranchUpdateRecorder } from "./branch-update.js";
import {
  decidePlanPrMergeSafety,
  mainChangedOwnFiles,
  mergedTreeGitStderr,
  mergedTreeUnread,
  planPrRefreshesFromLedger,
  onlyOwnFilesRefresh,
  onlyWriteOnlyBaselineRefreshes,
  ownFilesRefreshCounts,
  OWN_FILES_REFRESH_BOUND,
  planSafetyGitAsync,
  planSafetyGitSync,
  planRelPaths,
  readOwnFilesSteps,
  readPlanMergeSafetySteps,
  type OwnFilesReadings,
  type PlanMergeSafeBasis,
  type PlanMergeSafetyReadings,
} from "./plan-pr-merge-safety.js";
import { WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";
import { readLedgerLines, readRequiredStatusCheckContextsAsync } from "./status.js";
import { liveLedgerRowsNow } from "./live-ledger-tail.js";
import { appendLedger } from "./ledger.js";
import { SQUASH_TASK_LINE_STEP, squashTaskLine } from "./squash-task-line.js";
import {
  SHARED_COMMITS_DETAIL_PREFIX,
  sharedCommitsGuardSteps,
  type SharedCommitsCheck,
  type SharedCommitsReadOptions,
} from "./shared-commits-guard.js";
import { boardPlanOnlyFiling, freshPullRowRead, readPullRequestNamedTaskHold, type PlanOnlyFilingRead, type PullRowRead, type TaskDispatchHoldSources } from "./task-dispatch-hold.js";
import { describeRatchetRows, judgeMergedRatchets, ratchetJudgeLedgerFields, ratchetUpdateRefusal, ratchetVerdictHolds, mainChangedPathsSteps, readMergedRatchetInputsSteps, writeOnlyBaselineLedgerFields, writeOnlyBaselineOnMergeSteps,
  type MergedRatchetInputs, type MergedRatchetJudgement, type RatchetUpdateWithheldEvidence, type WriteOnlyBaselineJudgement } from "./merged-ratchet-verdict.js";
import { isTestFile } from "./unseen-rules.js";
import { checkMergedHeadEarly, earlyCheckDue, judgeMergedHead, mergedHeadLedgerFields, mergedHeadMoved, outranJudgement, rulesUnseenByCi, type MergedHeadJudgement, type MergedHeadMove, type MergedHeadPorts, type MergedHeadTarget } from "./merged-head-check.js";
import { judgeMergedRatchetsInWorker, judgeWriteOnlyBaselineInWorker, type RatchetWorkerOptions } from "./merged-ratchet-worker.js";
import {
  closingReferenceGuardSteps,
  recordClosingReferenceToLedger,
  type ClosingReferenceGuardResult,
} from "./closing-reference-guard.js";
import { ghExec, ghExecFile, ghJsonAsync, ghTextAsync } from "./github-transport.js";
import { classifyContribution, contributorAdmissionSteps, readAdmissionRest, readAdmissionRestAsync,
  type AdmissionRead, type AdmissionSettings, type AdmissionTarget, type AdmissionAction, type AdmissionRecord } from "./contributor-admission.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import {
  ghJson,
  ghRateLimitRefusalUnknown,
  type GhRateLimitRefusal,
} from "./worker.js";
import {
  mapRestPr,
  prStateFromRest,
  PLAN_FILING_FILE_RESPONSE_CAP,
  prFilesRestArgs,
  singlePrRestArgs,
  type GhApiFetcher,
  type RestPullRow,
} from "./open-prs-rest.js";
import {
  assertLiveWriteAllowed,
  isTestRunner,
  liveWritesExempt,
  LIVE_WRITE_OVERRIDE_ENV,
} from "./live-write-guard.js";
import {
  automergeHoldFromLedger,
  planFilingFromChangedFiles,
  REVIEW_CONTEXT,
  taskHoldRefusal,
  type TaskHoldReading,
  cappedOverrideFromLedger,
  decideAutoMergeArm,
  decideArmFromLedgerVerdict,
  priorReviewVerdictFromLedger,
  type ReviewVerdict,
} from "./review.js";

function armOutcomeArmed(outcome: ArmOutcome | void): boolean {
  if (outcome === undefined) return true;
  return outcome === "armed" || outcome === "direct-merged";
}

// ── PRIVATE REST mirrors — the file header says why these are duplicates ──────────────────────

/** Private mirror of run-task.ts's `prUrlTarget`, with its broad host and scheme match. */
function parsePrUrl(prUrl: string): { owner: string; repo: string; number: number } | undefined {
  const m = /^https?:\/\/[^/\s]+\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/.exec(prUrl.trim());
  return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}

/** One PR's explicit stack declaration and every parent it names. */
export interface StackPrerequisiteCheck {
  state: "unstacked" | "ready" | "blocked" | "unreadable";
  parentNumbers: number[];
  pendingParentNumbers?: number[];
  openParentNumbers?: number[];
  detail?: string;
}

/** One declared stack parent. A bare `#N` names the child's own repository. */
interface StackParentRef {
  owner: string;
  repo: string;
  number: number;
}

/** One parent reference in a `Stacked on` chain: `#N`, `owner/repo#N` (W1-T15385), or a full
 *  pull-request URL. Anything else fails the whole declaration closed. */
const STACK_PARENT_REF =
  String.raw`(?:(?:https?:\/\/[^/\s]+\/)?[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+\/pull\/\d+|(?:[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+)?#\d+)`;
const STACK_PARENT_REF_PARTS =
  /(?:(?:https?:\/\/[^/\s]+\/)?([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+)\/pull\/(\d+)|(?:([A-Za-z0-9][A-Za-z0-9-]*)\/([A-Za-z0-9._-]+))?#(\d+))/g;
const STACK_CHAIN = new RegExp(
  String.raw`^\s*(?:[-*]\s+)?(?:\*\*)?Stacked on\s+(${STACK_PARENT_REF}(?:(?:\s*→\s*|\s*->\s*)${STACK_PARENT_REF})*)`,
  "i",
);

/** How a parent is named in a detail: `#N` in the child's own repository, `owner/repo#N` elsewhere. */
function stackParentLabel(parent: StackParentRef, child: { owner: string; repo: string }): string {
  return parent.owner === child.owner && parent.repo === child.repo ? `#${parent.number}` : `${parent.owner}/${parent.repo}#${parent.number}`;
}

/** Parse only the explicit first-line `Stacked on #N → #M` convention. `declared: false` means no
 *  stack marker; a malformed marker is distinct and must fail closed. */
function stackedParentNumbersFromBody(
  body: string,
  child: { owner: string; repo: string },
): { declared: false; parents: [] } | { declared: true; parents: StackParentRef[]; error?: string } {
  const line = body.split(/\r?\n/).find((candidate) => /^\s*(?:[-*]\s+)?(?:\*\*)?Stacked on\b/i.test(candidate));
  if (!line) return { declared: false, parents: [] };
  const match = STACK_CHAIN.exec(line);
  if (!match) return { declared: true, parents: [], error: "the Stacked on declaration has no valid parent chain" };
  const remainder = line.slice(match[0].length).trimStart();
  if (/^(?:→|->)/.test(remainder)) {
    return { declared: true, parents: [], error: "the Stacked on parent chain is malformed" };
  }
  const refs: StackParentRef[] = [...match[1].matchAll(STACK_PARENT_REF_PARTS)].map((entry) =>
    entry[3] !== undefined
      ? { owner: entry[1], repo: entry[2], number: Number(entry[3]) }
      : { owner: entry[4] ?? child.owner, repo: entry[5] ?? child.repo, number: Number(entry[6]) },
  );
  if (refs.length === 0 || refs.some((ref) => !Number.isSafeInteger(ref.number) || ref.number < 1)) {
    return { declared: true, parents: [], error: "the Stacked on parent chain contains an invalid PR number" };
  }
  if (refs.length > 20) {
    return { declared: true, parents: [], error: "the Stacked on parent chain exceeds the 20-parent safety bound" };
  }
  const seen = new Set<string>();
  const parents = refs.filter((ref) => {
    const key = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#${ref.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { declared: true, parents };
}

/** W1-T4581 — require every ancestor in a PR's explicit `Stacked on` chain to be merged, over REST. A missing
 *  body, malformed declaration, unreadable parent or unmerged parent never becomes permission to arm. */
export function stackPrerequisiteFromRest(
  prUrl: string,
  fetch: GhApiFetcher = ghJson,
  listedBody?: string,
): StackPrerequisiteCheck {
  return runStepsSync(stackPrerequisiteSteps(prUrl, fetch, listedBody));
}

/** {@link stackPrerequisiteFromRest} through an awaited reader, for the sweep (W1-T7747). */
export function stackPrerequisiteFromRestAsync(
  prUrl: string,
  fetch: (args: string[]) => Promise<unknown> = (args) => ghJsonAsync(args),
  listedBody?: string,
): Promise<StackPrerequisiteCheck> {
  return runStepsAsync(stackPrerequisiteSteps(prUrl, fetch, listedBody));
}

function* stackPrerequisiteSteps(prUrl: string, fetch: RestReader, listedBody?: string): Steps<StackPrerequisiteCheck> {
  const target = parsePrUrl(prUrl);
  if (!target) return { state: "unreadable", parentNumbers: [], detail: `cannot resolve pull-request URL: ${prUrl}` };
  let raw: unknown;
  try {
    // A sweep passes the body its open-PR list already read.
    raw =
      listedBody !== undefined ? { body: listedBody } : yield* step(() => fetch(singlePrRestArgs(target.owner, target.repo, target.number)));
  } catch (e) {
    // An unreadable PR body is not evidence that the PR is unstacked.
    return {
      state: "unreadable",
      parentNumbers: [],
      detail: `could not read this PR's body: ${String((e as Error)?.message ?? e)}`,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !("body" in raw)) {
    return { state: "unreadable", parentNumbers: [], detail: "the PR REST response did not include a body" };
  }
  const body = (raw as Partial<RestPullRow>).body;
  if (body === null) return { state: "unstacked", parentNumbers: [] };
  if (typeof body !== "string") {
    return { state: "unreadable", parentNumbers: [], detail: "the PR REST body was not readable text" };
  }
  const declaration = stackedParentNumbersFromBody(body, target);
  if (!declaration.declared) return { state: "unstacked", parentNumbers: [] };
  const parents = declaration.parents;
  const parentNumbers = parents.map((parent) => parent.number);
  if (declaration.error) return { state: "unreadable", parentNumbers, detail: declaration.error };
  const isChild = (parent: StackParentRef): boolean =>
    parent.number === target.number &&
    parent.owner.toLowerCase() === target.owner.toLowerCase() &&
    parent.repo.toLowerCase() === target.repo.toLowerCase();
  if (parents.some(isChild)) {
    return { state: "unreadable", parentNumbers, detail: "the PR declares itself as a stack parent" };
  }

  const pendingParents: StackParentRef[] = [];
  const openParentNumbers: number[] = [];
  for (const parent of parents) {
    const label = stackParentLabel(parent, target);
    let parentState: string;
    try {
      // W1-T15385: each parent is read from its own repository.
      const row = yield* step(() => fetch(singlePrRestArgs(parent.owner, parent.repo, parent.number)));
      parentState = prStateFromRest(row as RestPullRow);
    } catch (e) {
      // A failed parent lookup stays distinct from MERGED or CLOSED, so callers fail closed.
      return {
        state: "unreadable",
        parentNumbers,
        detail: `could not read declared parent ${label}: ${String((e as Error)?.message ?? e)}`,
      };
    }
    if (parentState === "MERGED") continue;
    if (parentState === "OPEN" || parentState === "CLOSED") {
      pendingParents.push(parent);
      if (parentState === "OPEN") openParentNumbers.push(parent.number);
      continue;
    }
    return {
      state: "unreadable",
      parentNumbers,
      detail: `declared parent ${label} returned an unknown state (${parentState})`,
    };
  }
  return pendingParents.length > 0
    ? {
        state: "blocked",
        parentNumbers,
        pendingParentNumbers: pendingParents.map((parent) => parent.number),
        openParentNumbers,
        detail: `declared parent(s) ${pendingParents.map((parent) => stackParentLabel(parent, target)).join(", ")} are not merged`,
      }
    : { state: "ready", parentNumbers };
}

/** Private mirror of run-task.ts's `prNumberFromRef`; production always passes a full PR URL. */
function prNumberFromRef(ref: string): number | undefined {
  const urlMatch = ref.match(/\/pull\/(\d+)/);
  if (urlMatch) return Number(urlMatch[1]);
  const bareMatch = ref.match(/#?(\d+)/);
  return bareMatch ? Number(bareMatch[1]) : undefined;
}

/** Structural twin of run-task.ts's `FixRebaseMergeFacts`. */
interface ArmMergeFacts {
  mergeable?: string;
  behindBy?: number;
  /** GitHub's own `mergeable_state` (W1-T3694). It reads `behind` only when the base branch requires branches
   *  to be up to date; otherwise a behind PR reads `clean`, `blocked` or `unstable` and can merge as-is. */
  mergeableState?: string;
}

/** W1-T16320: the head named by the pull row that answered a facts read, held beside the published facts shape. */
const factsHeads = new WeakMap<ArmMergeFacts, string>();

/** Private mirror of run-task.ts's `mergeFactsFromRest`. */
function mergeFactsFromRest(pr: unknown, compare: unknown): ArmMergeFacts {
  const p = (pr ?? {}) as { mergeable?: unknown; mergeable_state?: unknown };
  const c = (compare ?? {}) as { behind_by?: unknown };
  const mergeable =
    p.mergeable === false || p.mergeable_state === "dirty"
      ? "CONFLICTING"
      : p.mergeable === true
        ? "MERGEABLE"
        : "UNKNOWN";
  return {
    mergeable,
    behindBy: typeof c.behind_by === "number" ? c.behind_by : undefined,
    ...(typeof p.mergeable_state === "string" ? { mergeableState: p.mergeable_state } : {}),
  };
}

/** Private mirror of run-task.ts's `fixRebaseMergeFactsFromRest`. Exported for test: {@link realArmDeps}
 *  forwards no injectable `fetch`, so only a direct call reaches the catch branch. */
export function fixRebaseMergeFactsFromRest(
  owner: string,
  repo: string,
  prNumber: number,
  fetch: GhApiFetcher = ghJson,
): ArmMergeFacts {
  return runStepsSync(mergeFactsSteps(owner, repo, prNumber, fetch));
}

function* mergeFactsSteps(owner: string, repo: string, prNumber: number, fetch: RestReader): Steps<ArmMergeFacts> {
  try {
    const pr = (yield* step(() => fetch(["api", `repos/${owner}/${repo}/pulls/${prNumber}`]))) as {
      base?: { ref?: string };
      head?: { sha?: string };
    };
    const base = pr?.base?.ref;
    const head = pr?.head?.sha;
    const compare = base && head ? yield* step(() => fetch(["api", `repos/${owner}/${repo}/compare/${base}...${head}`])) : undefined;
    const facts = mergeFactsFromRest(pr, compare);
    if (head) factsHeads.set(facts, head);
    return facts;
  } catch {
    // fails soft: an unreadable read degrades to "no facts", and directMergePreflight then refuses on the
    // missing MERGEABLE reading, rather than crashing the arm attempt.
    return {};
  }
}

/** W1-T5472 — whether a PR's changed files reach `plan/`. "unreadable" is its own value, never "untouched":
 *  {@link directMergePreflight} updates it like "touched". */
export type PlanTouch = "touched" | "untouched" | "unreadable";

/** W1-T5472 — classify one PR's changed files from the REST files pages. A failed read, a non-array payload, an
 *  empty list, or a possibly truncated one cannot prove the plan is untouched, so each answers "unreadable". A
 *  rename counts its old path too. A full page reads the next one: #14817's 843 files once read as "unreadable". */
export function planTouchFromRest(
  owner: string,
  repo: string,
  prNumber: number,
  fetch: GhApiFetcher = ghJson,
): PlanTouch {
  return runStepsSync(planTouchSteps(owner, repo, prNumber, fetch));
}

/** BACKSTOP: GitHub lists at most 3,000 files of a pull request, 100 per page. */
const PLAN_TOUCH_MAX_PAGES = 30;

function* planTouchSteps(owner: string, repo: string, prNumber: number, fetch: RestReader): Steps<PlanTouch> {
  for (let page = 1; page <= PLAN_TOUCH_MAX_PAGES; page++) {
    const args = prFilesRestArgs(owner, repo, prNumber);
    if (page > 1) args[args.length - 1] += `&page=${page}`;
    let rows: unknown;
    try {
      rows = yield* step(() => fetch(args));
    } catch {
      // the failure keeps its own value: "unreadable" is updated like a plan PR.
      return "unreadable";
    }
    if (!Array.isArray(rows) || (page === 1 && rows.length === 0)) return "unreadable";
    const paths = rows.flatMap((row) => {
      const r = (row ?? {}) as { filename?: unknown; previous_filename?: unknown };
      return [r.filename, r.previous_filename].filter((p): p is string => typeof p === "string");
    });
    if (paths.some((p) => p.startsWith("plan/"))) return "touched";
    if (rows.length < PLAN_FILING_FILE_RESPONSE_CAP) return "untouched";
  }
  return "unreadable";
}

/** W1-T5472 — every plan file under `planDir` (`tasks.yaml` and each `tasks.d/*.yaml`) that a unique-keys YAML
 *  parse refuses, with the parser's first message line. A clean git merge of two branches can still carry one key
 *  twice, and one such shard refuses the whole plan. Every failure is collected. */
export function unloadablePlanShards(planDir: string): Array<{ path: string; error: string }> {
  const shardDir = join(planDir, "tasks.d");
  const paths = [
    ...(existsSync(join(planDir, "tasks.yaml")) ? [join(planDir, "tasks.yaml")] : []),
    ...(existsSync(shardDir) ? readdirSync(shardDir).filter((f) => f.endsWith(".yaml")).sort().map((f) => join(shardDir, f)) : []),
  ];
  const bad: Array<{ path: string; error: string }> = [];
  for (const path of paths) {
    try {
      parseYaml(readFileSync(path, "utf8"), { uniqueKeys: true });
    } catch (err) {
      bad.push({ path, error: String((err as Error)?.message ?? err).split("\n")[0] });
    }
  }
  return bad;
}

/** Private mirror of run-task.ts's `ghUpdateBranchArgv`. */
function ghUpdateBranchArgv(owner: string, repo: string, prNumber: number, expectedHeadSha?: string): string[] {
  return ["api", "--method", "PUT", `repos/${owner}/${repo}/pulls/${prNumber}/update-branch`,
    ...(expectedHeadSha ? ["-f", `expected_head_sha=${expectedHeadSha}`] : [])];
}

/** Private mirror of run-task.ts's `ghUpdateBranch`. Exported for test, as
 *  {@link fixRebaseMergeFactsFromRest} is: only a direct call can inject an `exec` that throws. */
export function ghUpdateBranch(
  owner: string,
  repo: string,
  prNumber: number,
  exec: typeof execFileSync = execFileSync,
  record?: BranchUpdateRecorder,
): { ok: boolean; error?: string; heldByReview?: true } {
  return runStepsSync(updateBranchSteps(owner, repo, prNumber, (args) => exec("gh", args, { stdio: "pipe" }), record));
}

function* updateBranchSteps(owner: string, repo: string, prNumber: number, exec: RestReader, record?: BranchUpdateRecorder,
  ownReviewRunIds?: readonly string[], expectedHeadSha?: string,
  withdrawArm?: () => Promise<UnreviewedArmWithdrawal>): Steps<{ ok: boolean; error?: string; heldByReview?: true }> {
  assertLiveWriteAllowed("gh-pr-update-branch", `updating the base of ${owner}/${repo}#${prNumber}`);
  const fields = { repo: `${owner}/${repo}`, prNumber, via: "arm-direct-merge-preflight",
    ...(expectedHeadSha ? { expectedHeadSha } : {}) };
  // W1-T15389: any live review hold on this PR makes the update wait, with no GitHub call.
  const held = headWriteHeldByReview({ owner, repo, prNumber }, { via: fields.via, record, fields: { repo: fields.repo, pr_number: prNumber },
    ...(ownReviewRunIds === undefined ? {} : { ownReviewRunIds }) });
  if (held) return { ok: false, heldByReview: true, error: headWriteHoldMessage(held) };
  const arm = withdrawArm === undefined ? undefined : yield* step(withdrawArm);
  if (arm !== undefined && armMayStillStand(arm)) {
    recordBranchUpdate({ ...fields, outcome: "error", error: ARM_NOT_WITHDRAWN, arm }, record);
    return { ok: false, error: ARM_NOT_WITHDRAWN };
  }
  try {
    yield* step(() => exec(ghUpdateBranchArgv(owner, repo, prNumber, expectedHeadSha)));
    recordBranchUpdate({ ...fields, outcome: "updated", arm }, record);
    return { ok: true };
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    recordBranchUpdate({ ...fields, outcome: "error", error, arm }, record);
    return { ok: false, error };
  }
}

/** Private mirror of run-task.ts's `headShaRestArgs`. */
function headShaRestArgs(prUrl: string): string[] {
  const target = parsePrUrl(prUrl);
  if (!target) {
    throw new Error(
      `head-sha read: cannot resolve owner/repo/number from ${JSON.stringify(prUrl)} — refusing to fall back ` +
        "to `gh pr view --json`, whose GraphQL budget exhaustion is the defect this read was migrated off",
    );
  }
  return singlePrRestArgs(target.owner, target.repo, target.number);
}

/** Private mirror of run-task.ts's `readHeadShaRest`. Exported for test, as
 *  {@link fixRebaseMergeFactsFromRest} is: only a direct call reaches its empty-sha refusal. */
export function readHeadShaRest(prUrl: string, fetch: GhApiFetcher = ghJson): string {
  return runStepsSync(headShaSteps(prUrl, fetch));
}

/** {@link readHeadShaRest} through the awaited transport, for the daemon's review and fix lanes: the synchronous
 *  read held the loop about 11 s an hour (2026-12-15). */
export function readHeadShaRestAsync(prUrl: string, fetch: (args: string[]) => Promise<unknown> = (args) => ghJsonAsync(args)): Promise<string> {
  return runStepsAsync(headShaSteps(prUrl, fetch));
}

function* headShaSteps(prUrl: string, fetch: RestReader): Steps<string> {
  const row = yield* step(() => fetch(headShaRestArgs(prUrl)));
  const sha = mapRestPr(row as RestPullRow).headRefOid;
  if (!sha) {
    throw new Error(`head-sha read: ${prUrl} returned no head sha — refusing to report an empty head`);
  }
  return sha;
}

/** W1-T19157, W1-T19747 — {@link rulingRule} for a caller that holds only the PR's url: author and branch come off the
 *  same REST row as the head. A read that fails makes this merge wait for the next attempt. */
function* outsideRunModeSteps(prUrl: string, fetch: RestReader, modeOf: typeof outsideRunMode): Steps<RulingRule | undefined> {
  try {
    const row = (yield* step(() => fetch(headShaRestArgs(prUrl)))) as RestPullRow;
    return rulingRule({ prUrl, authorLogin: row.user?.login, headRefName: row.head?.ref }, modeOf);
  } catch (error) {
    console.error(`### rmd: the author of ${logText(prUrl)} cannot be read (${logText((error as Error)?.message ?? error)}) — its merge waits for the next attempt`);
    return modeOf(prUrl, undefined) === "block" ? "block" : "run";
  }
}

/** W1-T19157 — who opened `prUrl`, off its REST row; undefined, and said so, when the row cannot be read. */
export async function readPrAuthorAsync(prUrl: string, fetch: (args: string[]) => Promise<unknown> = (args) => ghJsonAsync(args)): Promise<string | undefined> {
  try {
    return mapRestPr((await fetch(headShaRestArgs(prUrl))) as RestPullRow).authorLogin;
  } catch (error) {
    console.error(`### rmd: the author of ${logText(prUrl)} cannot be read (${logText((error as Error)?.message ?? error)}) — its ruling waits for the next pass`);
    return undefined;
  }
}

export function readOutsideRunModeAsync(prUrl: string, fetch: (args: string[]) => Promise<unknown> = (args) => ghJsonAsync(args),
  modeOf: typeof outsideRunMode = outsideRunMode): Promise<RulingRule | undefined> {
  return runStepsAsync(outsideRunModeSteps(prUrl, fetch, modeOf));
}

// ── W1-T1255: the REST direct-merge write ─────────────────────────────────────────────────────

/** W1-T1255: the argv for GitHub's own MERGE endpoint — the REST/core-budget twin of
 *  `gh pr merge --squash`, which is GraphQL. */
export function ghMergePrArgv(owner: string, repo: string, prNumber: number, expectedHead?: string, message?: string): string[] {
  return ["api", "--method", "PUT", `repos/${owner}/${repo}/pulls/${prNumber}/merge`, "-f", "merge_method=squash",
    ...(expectedHead ? ["-f", `sha=${expectedHead}`] : []), ...(message ? ["-f", `commit_message=${message}`] : [])];
}

/** W1-T1255: the three REST path components of a PR URL, or `undefined` when this parser does not understand it. */
export function mergeTargetFromPrUrl(prUrl: string): { owner: string; repo: string; prNumber: number } | undefined {
  const m = prUrl.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  return m ? { owner: m[1], repo: m[2], prNumber: Number(m[3]) } : undefined;
}

/** W1-T1255: the direct-merge WRITE itself — `gh api --method PUT .../merge`, NOT `gh pr merge --squash`.
 *  `exec` is injected LAST so no positional caller shifts. */
export function mergeDirectViaRest(
  prUrl: string,
  exec: (file: string, args: string[], opts: { encoding: "utf8"; stdio: "pipe"; timeout?: number; maxBuffer?: number; killSignal?: NodeJS.Signals }) => unknown = ghExecFile,
  securityRead?: (path: string) => unknown,
  expectedHead?: string,
  qualification?: SelectedModeQualification,
  beforeWrite: () => void = () => { throw new Error("direct merge requires an operator-hold write guard"); },
): void {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) {
    throw new Error(`W1-T1255: cannot resolve owner/repo/number from ${prUrl} — refusing to merge blind`);
  }
  const head = securityMergeHead(prUrl, securityRead ?? (path => JSON.parse(String(exec("gh", securityMetadataGhArgs(path),
    { encoding: "utf8", stdio: "pipe", timeout: 15_000, maxBuffer: 2 << 20, killSignal: "SIGKILL" })))), expectedHead);
  const write = () => {
    beforeWrite();
    return exec("gh", ghMergePrArgv(target.owner, target.repo, target.prNumber, head ?? expectedHead), { encoding: "utf8", stdio: "pipe" });
  };
  if (qualification) qualification.observeSync("direct-merge", write, prUrl);
  else write();
}

/** W1-T19223: how a direct merge reads and records its squash text. Left out under the test runner, where a suite that
 *  fakes only the write would otherwise read a real pull request. */
export interface SquashTextPort {
  read: (args: string[]) => Promise<unknown>;
  record: (row: { task_id: string; step: string } & Record<string, unknown>) => void;
}
export const squashTextPort = (env: NodeJS.ProcessEnv = process.env, load: typeof loadConfig = loadConfig): SquashTextPort | undefined => isTestRunner(env) ? undefined : {
  read: (args) => ghJsonAsync(args, undefined, undefined, { fresh: true }),
  record: (row) => appendLedger(ledgerPathFor(load()), { run_id: "squash-task-line", ...row }),
};

/** W1-T5284 — {@link mergeDirectViaRest} with the write awaited, for {@link realArmDepsAsync}. W1-T19223: it also adds the
 *  `Remudero-Task:` line that the branch's commits lack ({@link squashTaskLine}). The synchronous twin does not, because
 *  no production lane reaches it (W1-T14902). */
export async function mergeDirectViaRestAsync(
  prUrl: string,
  // The transport, never a raw spawn: it refuses a sentinel token and bounds the call.
  exec: (file: string, args: string[], opts: { encoding: "utf8" }) => Promise<unknown> = (_file, args) => ghTextAsync(args),
  securityRead?: (path: string) => Promise<unknown>,
  expectedHead?: string,
  qualification?: SelectedModeQualification,
  beforeWrite: () => void = () => { throw new Error("direct merge requires an operator-hold write guard"); },
  text: SquashTextPort | undefined = squashTextPort(),
): Promise<void> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) {
    throw new Error(`W1-T1255: cannot resolve owner/repo/number from ${prUrl} — refusing to merge blind`);
  }
  const reading = securityMergeHeadAsync(prUrl, securityRead, expectedHead).then((secured) => secured ?? expectedHead);
  const [head, line] = await Promise.all([reading, text && squashTaskLine(target, reading, text.read)]);
  await observeSelectedMode(qualification, "direct-merge", () => {
    beforeWrite();
    return exec("gh", ghMergePrArgv(target.owner, target.repo, target.prNumber, head, line?.outcome === "added" ? line.message : undefined), { encoding: "utf8" });
  }, prUrl);
  if (text === undefined || line === undefined || line.outcome === "not_needed") return;
  try {
    text.record({ step: SQUASH_TASK_LINE_STEP, task_id: line.taskId ?? `PR-${target.prNumber}`, repo: `${target.owner}/${target.repo}`, pr_number: target.prNumber,
      outcome: line.outcome, ...(line.outcome === "left_out" ? { reason: line.reason } : {}) });
  } catch (error) {
    // Reason: the merge has happened, and a missing row must not report it as failed.
    console.error(`${SQUASH_TASK_LINE_STEP}: the row for ${prUrl} was not written: ${String((error as Error)?.message ?? error)}`);
  }
}

/**
 * W1-T1050: true when GitHub reports `prUrl` as MERGED right now — the ground truth after a
 * {@link ArmDeps.mergeDirect} throw, rather than the exit code alone.
 *
 * FAIL-CLOSED ON A READ FAILURE: a merge that cannot be confirmed answers `false`, which only leaves the
 * outcome at `direct-merge-failed`.
 */
export function isPrMergedNow(prUrl: string, fetch: GhApiFetcher = ghJson): boolean {
  return runStepsSync(isMergedSteps(prUrl, fetch));
}

/** W1-T18046: whether GitHub reads the PR closed. A read that fails throws, so the caller keeps its hold. */
export function* isClosedSteps(prUrl: string, fetch: RestReader): Steps<boolean> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return false;
  const pr = (yield* step(() => fetch(["api", `repos/${target.owner}/${target.repo}/pulls/${target.prNumber}`]))) as { state?: unknown } | null;
  return pr?.state === "closed";
}

function* isMergedSteps(prUrl: string, fetch: RestReader): Steps<boolean> {
  const target = parsePrUrl(prUrl);
  if (!target) return false;
  try {
    const row = yield* step(() => fetch(singlePrRestArgs(target.owner, target.repo, target.number)));
    return prStateFromRest(row as RestPullRow) === "MERGED";
  } catch {
    // fail-closed: a read failure must never report an unconfirmed merge as one.
    return false;
  }
}

// ── W1-T2347: the seam-required guard ───────────────────────────────────────────────────────

/** W1-T2347 — thrown by {@link requireExplicitArmSeam} rather than returned as a sentinel: a swallowed refusal
 *  would read as "the arm did nothing for some other reason" (see `LiveWriteBlockedError`). */
export class ArmSeamRequiredError extends Error {
  override name = "ArmSeamRequiredError";
  constructor(entryPoint: string) {
    super(
      `run-task: REFUSED to reach ${entryPoint}'s production arm dependency (realArmDeps()) under ` +
        `the node test runner — no seam was supplied. Reaching it performs a live REST head read ` +
        `and reads this machine's own config/ledger, unmocked, BEFORE the live-write guard's own ` +
        `write-leaf fence (assertLiveWriteAllowed) is ever consulted. Supply the seam this test ` +
        `needs — an \`arm\`/\`disarm\` override, or a narrowed ArmDeps passed to ${entryPoint} ` +
        `directly — or, if this suite deliberately drives the real dependency against its own ` +
        `containment, wrap that section in withLiveWritesAllowed(() => …) or set ` +
        `${LIVE_WRITE_OVERRIDE_ENV}=1 (both from src/lib/live-write-guard.ts).`,
    );
  }
}

/**
 * W1-T2347 — reaching the REAL auto-merge arm from a test is opt-in. Every entry point below defaults its whole
 * `deps` parameter to `realArmDeps()`, so a fixture that forgot a seam was silently wired to PRODUCTION. Gated on
 * {@link isTestRunner}: outside `node --test` this returns immediately.
 */
export function requireExplicitArmSeam(
  entryPoint: string,
  seamSupplied: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (seamSupplied) return;
  if (!isTestRunner(env)) return;
  if (env[LIVE_WRITE_OVERRIDE_ENV] === "1") return;
  if (liveWritesExempt()) return;
  throw new ArmSeamRequiredError(entryPoint);
}

/** W1-T2347 — a hidden marker {@link realArmDeps} stamps onto every object it returns, so the entry points can
 *  tell an omitted (or forwarded real) `deps` from a caller's own seam without a signature change. */
const REAL_ARM_DEPS_MARKER: unique symbol = Symbol("run-task.realArmDeps");

/** True only for an object {@link realArmDeps} itself returned, never for a hand-built fixture. */
function isRealArmDepsObject(deps: unknown): boolean {
  return typeof deps === "object" && deps !== null && (deps as Record<PropertyKey, unknown>)[REAL_ARM_DEPS_MARKER] === true;
}

/** W1-T5284: a write or read {@link ArmDeps} lets the async driver await when `A` is true. */
type MaybeAsync<T, A extends boolean> = A extends true ? T | Promise<T> : T;

/** A read broker answers from its saved copy for GitHub's max-age (60 s). A re-read, or a read after GitHub refused a
 *  merge, passes this to reach GitHub. */
const ASK_GITHUB: { fresh: true } = { fresh: true };

/** Injectable side effects for {@link armAutoMerge}, exported so a behavioral test drives every branch with fakes.
 *  W1-T5284: `ArmDeps<true>` is the same seam whose gh calls and retry sleep {@link attemptArmAsync} may await. */
export interface ArmDeps<A extends boolean = false> {
  contributorAdmission?: (prUrl: string, expectedHead?: string) => MaybeAsync<void, A>;
  /** W1-T13698 — OPTIONAL. True when the registry declares this PR's repository `shadow`: every arm path then
   *  refuses (`shadow-refused`) before its first gh call. */
  shadowInstance?: (prUrl: string) => MaybeAsync<boolean, A>;
  /** W1-T19157 — OPTIONAL. What the risk judge's ruling does to a PR no run handed off. `block` refuses the arm of a head
   *  it has not ruled on, and `run` that of a run's PR no row speaks of; otherwise only PRs a run handed off are held. */
  outsideRunMode?: (prUrl: string) => MaybeAsync<RulingRule | undefined, A>;
  /** W1-T2347 — see {@link REAL_ARM_DEPS_MARKER}. Never set by a fixture. */
  [REAL_ARM_DEPS_MARKER]?: true;
  /** The PR's live head sha — read over REST, never `gh --json`. */
  headSha: (prUrl: string, opts?: { fresh?: true }) => MaybeAsync<string, A>;
  /** The ledger lines the W1-T230 verdict gate reads. */
  ledgerLines: () => ReadonlyArray<Record<string, unknown>>;
  /** Every PR's rows, for the own-file hold when {@link ledgerLines} is narrowed to one PR. Absent: `ledgerLines`. */
  holdLedgerLines?: () => ReadonlyArray<Record<string, unknown>>;
  /** The post-verdict review arm requires local evidence that the fleet has swept this ledger. */
  requireSweepLedger?: true;
  /** `gh pr merge --auto --squash` — arms the deferred merge; throws on refusal. W1-T1111: NO
   *  `--delete-branch`. */
  armAuto: (prUrl: string, expectedHead?: string) => MaybeAsync<void, A>;
  /** `gh pr merge --squash` — the clean-status completion. W1-T1050: NO `--delete-branch`. */
  mergeDirect: (prUrl: string, expectedHead?: string) => MaybeAsync<void, A>;
  /** `gh pr merge --disable-auto` — withdraws an early arm, W1-T125. */
  disableAuto: (prUrl: string) => MaybeAsync<void, A>;
  /** W1-T1050: post-failure discriminator for a thrown {@link mergeDirect}. Absent: every throw reports
   *  `direct-merge-failed`. */
  isMerged?: (prUrl: string) => MaybeAsync<boolean, A>;
  /** W1-T18046 — OPTIONAL. Whether GitHub reads `prUrl` closed, merged or not. Absent, an own-file hold ends on ledger rows alone. */
  isClosed?: (prUrl: string) => MaybeAsync<boolean, A>;
  /** W1-T1280 — OPTIONAL. Fresh merge-facts reading for `prUrl`, over REST (never `--json`). */
  readMergeFacts?: (prUrl: string, opts?: { fresh?: true }) => MaybeAsync<ArmMergeFacts, A>;
  /** W1-T2855 — OPTIONAL companion to {@link readMergeFacts}. With both, {@link attemptArm} requires fresh merge
   *  facts before every direct-merge fallback and updates a behind branch once. */
  updateBranch?: (prUrl: string) => MaybeAsync<{ ok: boolean; error?: string }, A>;
  /** W1-T5472 — OPTIONAL. Whether changed files reach `plan/`, cached per known head SHA.
   *  Absent keeps W1-T3694's behind-but-mergeable direct merge. */
  readPlanTouch?: (prUrl: string, headSha?: string) => MaybeAsync<PlanTouch, A>;
  /** W1-T5748 — OPTIONAL. What `decidePlanPrMergeSafety` rules on for a behind plan PR GitHub would
   *  merge as-is. Absent: refreshed. */
  readPlanMergeSafety?: (prUrl: string) => MaybeAsync<PlanMergeSafetyReadings, A>;
  /** W1-T9536 — OPTIONAL. The PR's own files and main's since the merge base, for a behind PR GitHub
   *  would merge as-is. Absent: only a plan merge-safety reading's lists are checked. */
  readOwnFiles?: (prUrl: string) => MaybeAsync<OwnFilesReadings, A>;
  /** W1-T9962 — OPTIONAL. The ratchet verdict on the merge of this PR into main's tip. Absent: no count is taken. */
  readMergedRatchets?: (prUrl: string) => MaybeAsync<MergedRatchetJudgement, A>;
  /** W1-T15505 — OPTIONAL. The write-only ledger step gate on the merge of this exact head with main's tip, asked when its
   *  baseline is the only refresh cause. Any answer but `pass`: the branch is updated. */
  judgeWriteOnlyBaseline?: (prUrl: string, headSha: string) => MaybeAsync<WriteOnlyBaselineJudgement, A>;
  /** W1-T17930 — OPTIONAL. The type check and closest suites on the merge of this exact green, passed head with main's tip,
   *  asked when it judges every refresh cause ({@link onlyOwnFilesRefresh}). `wait` false may answer `running`. Any
   *  answer but `pass` and `running`: the branch is updated. */
  judgeMergedHead?: (prUrl: string, headSha: string, wait: boolean) => MaybeAsync<MergedHeadJudgement, A>;
  /** W1-T17930 — why a pass no longer counts at origin's tips; undefined when it does. Read at the write. */
  mergedHeadMoved?: (prUrl: string, judged: MergedHeadJudgement) => MaybeAsync<MergedHeadMove | undefined, A>;
  /** W1-T19764 — OPTIONAL. The whole-code rules main or this pull request added that no check has seen this merge under. */
  rulesUnseenByCi?: (prUrl: string, headSha: string) => MaybeAsync<string[], A>;
  /** W1-T5615 — OPTIONAL. Set only by W1-T5492's armed-idle fallback: GitHub already holds an arm,
   *  so the plan-PR hold is skipped and the direct path runs. */
  armStanding?: true;
  /** W1-T6595 — OPTIONAL. Set only by the sweep's `mergeable` disposition, which saw required checks green and review
   *  success at this head. A mergeable plan PR GitHub reads `blocked` then takes the direct path instead of waiting. */
  checksGreenReviewed?: true;
  /** W1-T11163 — OPTIONAL. Read when a mergeable plan PR reads `blocked` without {@link checksGreenReviewed}: are this
   *  head's required checks green and its review success? `true` takes that direct path; `false` or a throw holds. */
  readChecksGreenReviewed?: (prUrl: string, headSha: string) => MaybeAsync<boolean, A>;
  /** W1-T1280 — OPTIONAL. Blocks the calling thread for `ms` between bounded {@link readMergeFacts} re-reads. */
  sleepSync?: (ms: number) => void;
  sleep?: (ms: number) => MaybeAsync<void, A>;
  /** W1-T4405 — OPTIONAL. True when the PR's base branch requires a merge queue. Absent reads as false. */
  mergeQueue?: (prUrl: string) => MaybeAsync<boolean, A>;
  /** W1-T4405 — OPTIONAL. `gh pr merge <url>`: on a queue branch this ENQUEUES the PR, where the REST merge
   *  endpoint would be refused as a queue bypass. */
  enqueue?: (prUrl: string, expectedHead?: string) => MaybeAsync<void, A>;
  /** W1-T4581 — explicit stack parents must all be merged before any arm or direct merge. */
  stackPrerequisite?: (prUrl: string) => MaybeAsync<StackPrerequisiteCheck, A>;
  /** W1-T15506 — OPTIONAL. Does this PR's head carry commits of another OPEN PR, not on main, whose head has no passing
   *  review? `blocked`, `unreadable` or a throw refuses every arm and direct merge. */
  sharedCommits?: (prUrl: string) => MaybeAsync<SharedCommitsCheck, A>;
  /** W1-T14902 — OPTIONAL. The `dispatch_hold` of the task the PR's `Remudero-Task:` trailer names, read at the plan's
   *  main. `held`, `unread` or a throw refuses every arm and direct merge. */
  taskHold?: (prUrl: string) => MaybeAsync<TaskHoldReading, A>;
  /** OPTIONAL. Rewrites each closing keyword in the PR's body that names another OPEN pull request before any arm,
   *  enqueue or merge, because GitHub would close that PR too (core #10856). See lib/closing-reference-guard.ts. */
  closingReferences?: (prUrl: string) => MaybeAsync<ClosingReferenceGuardResult, A>;
  say: (msg: string) => void;
}

export function realArmDeps(
  // W1-T1000002: injectable config keeps ledgerLines' []-on-failure compatibility.
  loadConfigImpl: typeof loadConfig = loadConfig,
  qualification?: SelectedModeQualification,
  /** W1-T18118: the tree whose registry is asked first. Default: the tree this code runs from. */
  ownTree?: string,
): ArmDeps {
  // The one synchronous CLI transport port; realArmDepsAsync replaces these methods with awaited ports.
  const runGh = ghExec;
  // Every daemon merge effector uses the async port, so add no independent sync default reader here.
  const readSecurity = (path: string): unknown => JSON.parse(runGh(securityMetadataGhArgs(path), { encoding: "utf8", stdio: "pipe" }));
  return {
    contributorAdmission: (prUrl, head) => runStepsSync(armAdmissionSteps(prUrl, head, loadConfigImpl,
      (path) => readAdmissionRest(path, runGh))),
    shadowInstance: (prUrl) => runningInstanceIsShadow(prUrl, loadConfigImpl, ownTree),
    // No lane arms through this synchronous port, so it reads no author.
    outsideRunMode: (prUrl) => outsideRunMode(prUrl, undefined),
    [REAL_ARM_DEPS_MARKER]: true,
    headSha: (prUrl) => readHeadShaRest(prUrl),
    ledgerLines: () => {
      try {
        return liveLedgerRowsNow(ledgerPathFor(loadConfigImpl()));
      } catch {
        // an unreadable ledger is read as "no hold is RECORDED", as automergeHoldFromLedger reads an empty line
        // set — never a crash on a host with no hold ledger.
        return [];
      }
    },
    armAuto: (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `arming auto-merge on ${prUrl}`);
      const head = securityMergeHead(prUrl, readSecurity, expectedHead) ?? expectedHead;
      const write = () => {
        assertConfiguredMergeUnheld(prUrl, loadConfigImpl);
        return runGh(["pr", "merge", prUrl, "--auto", "--squash", ...(head ? ["--match-head-commit", head] : [])], {
          encoding: "utf8",
          stdio: "pipe",
        });
      };
      if (qualification) qualification.observeSync("arm", write, prUrl);
      else write();
    },
    mergeDirect: (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `merging ${prUrl} directly`);
      mergeDirectViaRest(prUrl, undefined, undefined, expectedHead, qualification, () => assertConfiguredMergeUnheld(prUrl, loadConfigImpl));
    },
    disableAuto: (prUrl) => {
      assertLiveWriteAllowed("gh-pr-merge", `disabling auto-merge on ${prUrl}`);
      runGh(["pr", "merge", prUrl, "--disable-auto"], {
        encoding: "utf8",
        stdio: "pipe",
      });
    },
    isMerged: (prUrl) => isPrMergedNow(prUrl),
    readMergeFacts: (prUrl) => {
      const target = mergeTargetFromPrUrl(prUrl);
      return target ? fixRebaseMergeFactsFromRest(target.owner, target.repo, target.prNumber) : {};
    },
    updateBranch: (prUrl) => {
      const target = mergeTargetFromPrUrl(prUrl);
      if (!target) return { ok: false, error: `cannot resolve update-branch target from ${prUrl}` };
      return ghUpdateBranch(target.owner, target.repo, target.prNumber);
    },
    readPlanTouch: (prUrl, headSha) => runStepsSync(cachedPlanTouchSteps(prUrl, headSha, ghJson)),
    readPlanMergeSafety: (prUrl) => runStepsSync(planMergeSafetyInClone(prUrl, loadConfigImpl, ghJson, planSafetyGitSync)),
    readOwnFiles: (prUrl) => runStepsSync(ownFilesSteps(prUrl, ghJson)),
    sleepSync: (ms) => {
      if (ms <= 0) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    // Cached for MERGE_QUEUE_READ_TTL_MS (see cachedMergeQueueSteps): the sweep re-attempts arms every pass.
    mergeQueue: (prUrl) => runStepsSync(cachedMergeQueueSteps(prUrl, ghJson)),
    enqueue: (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `adding ${prUrl} to the merge queue`);
      const head = securityMergeHead(prUrl, readSecurity, expectedHead) ?? expectedHead;
      const write = () => {
        assertConfiguredMergeUnheld(prUrl, loadConfigImpl);
        return runGh(["pr", "merge", prUrl, ...(head ? ["--match-head-commit", head] : [])], { encoding: "utf8", stdio: "pipe" });
      };
      if (qualification) qualification.observeSync("queue", write, prUrl);
      else write();
    },
    stackPrerequisite: (prUrl) => stackPrerequisiteFromRest(prUrl),
    closingReferences: (prUrl) => runStepsSync(closingReferenceGuardSteps(prUrl, ghJson, (args) => {
      assertLiveWriteAllowed("gh-pr-merge", `rewriting a closing keyword in the body of ${prUrl} before merging it`);
      return runGh(args, { encoding: "utf8", stdio: "pipe" });
    }, recordClosingReferenceToLedger(loadConfigImpl))),
    // W1-T14902 (invariant an-unread-hold-holds): the synchronous arm cannot read the plan or the ops catalog without a
    // synchronous spawn (W1-T13204), so it FAILS CLOSED and refuses. Production lanes arm through realArmDepsAsync,
    // whose reader replaces this one. Left out under the test runner (W1-T5939's precedent).
    ...(isTestRunner() ? {} : { taskHold: SYNC_ARM_TASK_HOLD }),
    say: (msg) => console.log(msg),
  };
}

/** W1-T15506 — the shared-commits guard in the PR repository's clone, on the async transport. Without `openHeads`,
 *  the caller's open-PR list, the guard reads the list once. */
export function readSharedCommitsAsync(
  prUrl: string,
  loadConfigImpl: typeof loadConfig = loadConfig,
  openHeads?: SharedCommitsReadOptions["openHeads"],
  record?: SharedCommitsReadOptions["record"],
): Promise<SharedCommitsCheck> {
  const target = mergeTargetFromPrUrl(prUrl);
  const config = loadConfigImpl();
  const git = planSafetyGitAsync(join(config.root, "repos", target?.repo ?? ""));
  return runStepsAsync(sharedCommitsGuardSteps(prUrl, { openHeads, rest: ghJsonAsync, git,
    record: record ?? ((row) => appendLedger(ledgerPathFor(config), { run_id: "shared-commits-guard", ...row })) }));
}

/** W1-T14902: the synchronous arm's reading — unread, so attemptArm refuses. */
export const SYNC_ARM_TASK_HOLD = (): TaskHoldReading => ({ outcome: "unread", taskId: "the named task",
  reason: "the synchronous arm has no task-hold reader; this lane must arm through the awaited arm" });

/** W1-T5284 — {@link realArmDeps} for the daemon: the same deps with `gh pr merge`, the REST readers and the retry
 *  sleeps awaited, because the synchronous calls held the loop for seconds. */
export function realArmDepsAsync(loadConfigImpl: typeof loadConfig = loadConfig, qualification?: SelectedModeQualification,
  ownTree?: string): ArmDeps<true> {
  const { sleepSync: _sleepSync, taskHold: _syncTaskHold, ...shared } = realArmDeps(loadConfigImpl, qualification, ownTree);
  return {
    ...shared,
    contributorAdmission: (prUrl, head) => runStepsAsync(armAdmissionSteps(prUrl, head, loadConfigImpl, readAdmissionRestAsync)),
    outsideRunMode: (prUrl) => readOutsideRunModeAsync(prUrl),
    headSha: (prUrl, opts) => runStepsAsync(headShaSteps(prUrl, (args) => ghJsonAsync(args, undefined, undefined, opts))),
    // Read right after a write that may have merged the PR, so never a cached answer or a read already under way.
    isMerged: (prUrl) => runStepsAsync(isMergedSteps(prUrl, (args) => ghJsonAsync(args, undefined, undefined, { fresh: true, alone: true }))),
    isClosed: (prUrl) => runStepsAsync(isClosedSteps(prUrl, ghJsonAsync)),
    readMergeFacts: async (prUrl, opts) => {
      const target = mergeTargetFromPrUrl(prUrl);
      return target ? runStepsAsync(mergeFactsSteps(target.owner, target.repo, target.prNumber,
        (args) => ghJsonAsync(args, undefined, undefined, opts))) : {};
    },
    updateBranch: async (prUrl) => {
      const target = mergeTargetFromPrUrl(prUrl);
      if (!target) return { ok: false, error: `cannot resolve update-branch target from ${prUrl}` };
      return runStepsAsync(updateBranchSteps(target.owner, target.repo, target.prNumber, ghTextAsync));
    },
    readPlanTouch: (prUrl, headSha) => runStepsAsync(cachedPlanTouchSteps(prUrl, headSha, ghJsonAsync)),
    stackPrerequisite: (prUrl) => stackPrerequisiteFromRestAsync(prUrl),
    // W1-T14902: left out under the test runner, where a suite spreading these deps with some fakes would otherwise
    // read a real PR body (W1-T5939).
    ...(isTestRunner() ? {} : { taskHold: (prUrl: string) => readPullRequestTaskHold(prUrl, loadConfigImpl) }),
    // W1-T15506: an arm outside the sweep holds no open-PR list, so the guard reads one.
    ...(isTestRunner() ? {} : { sharedCommits: (prUrl: string) => readSharedCommitsAsync(prUrl, loadConfigImpl) }),
    closingReferences: (prUrl) => runStepsAsync(closingReferenceGuardSteps(prUrl, ghJsonAsync, async (args) => {
      assertLiveWriteAllowed("gh-pr-merge", `rewriting a closing keyword in the body of ${prUrl} before merging it`);
      return ghTextAsync(args);
    }, recordClosingReferenceToLedger(loadConfigImpl))),
    sleep: async (ms) => { if (ms > 0) await delay(ms); },
    armAuto: async (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `arming auto-merge on ${prUrl}`);
      const head = await securityMergeHeadAsync(prUrl, undefined, expectedHead) ?? expectedHead;
      await observeSelectedMode(qualification, "arm", () => {
        assertConfiguredMergeUnheld(prUrl, loadConfigImpl);
        return ghTextAsync(["pr", "merge", prUrl, "--auto", "--squash", ...(head ? ["--match-head-commit", head] : [])]);
      }, prUrl);
    },
    mergeDirect: async (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `merging ${prUrl} directly`);
      await mergeDirectViaRestAsync(prUrl, undefined, undefined, expectedHead, qualification, () => assertConfiguredMergeUnheld(prUrl, loadConfigImpl));
    },
    disableAuto: async (prUrl) => {
      assertLiveWriteAllowed("gh-pr-merge", `disabling auto-merge on ${prUrl}`);
      await ghTextAsync(["pr", "merge", prUrl, "--disable-auto"]);
    },
    mergeQueue: (prUrl) => runStepsAsync(cachedMergeQueueSteps(prUrl, ghJsonAsync)),
    readPlanMergeSafety: (prUrl) => runStepsAsync(planMergeSafetyInClone(prUrl, loadConfigImpl, ghJsonAsync, planSafetyGitAsync)),
    readOwnFiles: (prUrl) => runStepsAsync(ownFilesSteps(prUrl, ghJsonAsync)),
    readMergedRatchets: (prUrl) => readMergedRatchetsAsync(prUrl, loadConfigImpl),
    judgeWriteOnlyBaseline: writeOnlyBaselineJudge(loadConfigImpl),
    // Left out under the test runner: a suite spreading these deps with some fakes would start a real check.
    ...(isTestRunner() ? {} : mergedHeadDeps(loadConfigImpl)),
    enqueue: async (prUrl, expectedHead) => {
      assertLiveWriteAllowed("gh-pr-merge", `adding ${prUrl} to the merge queue`);
      const head = await securityMergeHeadAsync(prUrl, undefined, expectedHead) ?? expectedHead;
      await observeSelectedMode(qualification, "queue", () => {
        assertConfiguredMergeUnheld(prUrl, loadConfigImpl);
        return ghTextAsync(["pr", "merge", prUrl, ...(head ? ["--match-head-commit", head] : [])]);
      }, prUrl);
    },
  };
}

/**
 * W1-T13698 — does the running core declare `prUrl`'s repository `shadow`? Asked at the arm's own choke point, so EVERY
 * lane is refused alike. W1-T18118: the answer comes from {@link runningInstanceMode}, because neither the state folder
 * nor a plan run's `--repo-root` holds the registry (Word Isles #181 merged in shadow). A URL that names no repository,
 * or a repository no registry declares, is live; the ledger names an undeclared one.
 */
function runningInstanceIsShadow(prUrl: string, getConfig: typeof loadConfig, ownTree?: string): boolean {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return false;
  const repo = `${target.owner}/${target.repo}`;
  let config: Config | undefined;
  try {
    config = getConfig();
  } catch (e) {
    // Reason: without a config, this code's own tree and a selected registry are still asked.
    void e;
  }
  const mode = runningInstanceMode(repo, config === undefined ? [] : [resolveInstallRoot(config), config.root], ownTree);
  if (mode === undefined && config !== undefined) {
    try {
      appendLedger(ledgerPathFor(config), { run_id: "shadow-mode-guard", task_id: `PR-${target.prNumber}`,
        step: "automerge.mode_undeclared", pr_number: target.prNumber, repo, mode: "live",
        reason: "no instance registry declares this repository, so its arm is treated as live" });
    } catch (e) {
      // Reason: the mode was read; only its row was not written, so say that apart.
      console.error(`automerge.mode_undeclared (W1-T18118): ${repo} is treated as live, and the ledger row failed: ${String((e as Error)?.message ?? e)}`);
    }
  }
  return mode === "shadow";
}

/** W1-T15506 — the shared-commits refusal: a read that throws is unreadable, which refuses as blocked does. */
function* sharedCommitsRefusalSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "sharedCommits">>,
): Steps<ArmAttemptResult | undefined> {
  if (!deps.sharedCommits) return undefined;
  let check: SharedCommitsCheck;
  try {
    check = yield* step(() => deps.sharedCommits!(prUrl));
  } catch (e) {
    // Reason: a failed comparison proves nothing about the head, so it withholds the arm and carries why.
    check = { state: "unreadable", parents: [], detail: `${SHARED_COMMITS_DETAIL_PREFIX} the read threw: ${String((e as Error)?.message ?? e)}` };
  }
  if (check.state === "clear") return undefined;
  const detail = check.detail ?? `${SHARED_COMMITS_DETAIL_PREFIX} state ${check.state}`;
  deps.say(`automerge.shared_commits_refused (W1-T15506): ${detail} — arm and direct merge withheld: ${prUrl}`);
  return { outcome: "stack-parent-refused", error: detail };
}

/** W1-T13698 — the shadow refusal both arm entry points run FIRST, before any read or write. */
function* shadowInstanceRefusalSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "shadowInstance">>,
): Steps<ArmAttemptResult | undefined> {
  if (!deps.shadowInstance) return undefined;
  let shadow: boolean;
  try {
    shadow = (yield* step(() => deps.shadowInstance!(prUrl))) === true;
  } catch (e) {
    // An unreadable shadow reading is said aloud with its reason and then read as live, never silently.
    deps.say(`automerge.shadow_mode_unreadable (W1-T13698): ${String((e as Error)?.message ?? e)} — treated as live: ${prUrl}`);
    return undefined;
  }
  if (!shadow) return undefined;
  deps.say(`automerge.shadow_refused (W1-T13698): a shadow instance arms and merges nothing — arm and direct merge withheld: ${prUrl}`);
  return { outcome: "shadow-refused" };
}

function* armAdmissionSteps(prUrl: string, head: string | undefined, getConfig: typeof loadConfig, read: AdmissionRead): Steps<void> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return;
  let config: Config;
  try { config = getConfig(); }
  catch {
    // Unavailable config cannot opt into shadow reads or replace an existing quality gate.
    console.log("contributor_admission.shadow: config-unavailable; existing arm gates unchanged"); return;
  }
  yield* contributorAdmissionSteps(config.contributorAdmission, { ...target, headSha: head }, "auto-merge",
    (event, fields) => console.log(`${event} ${JSON.stringify(fields)}`), read, undefined,
    (...args) => classifyContribution(...args));
}

// Drivers live here, not in the origin mapper: importing git-push from contributor-admission closes a
// review -> open-prs-rest -> origin-mapper import ring.
export async function observeContributorAdmission(
  settings: AdmissionSettings | undefined, target: AdmissionTarget, action: AdmissionAction, log: AdmissionRecord,
  read: AdmissionRead = readAdmissionRestAsync, clock?: Pick<Clock, "now">,
): Promise<void> {
  await runStepsAsync(contributorAdmissionSteps(settings, target, action, log, read, clock));
}

export function observeContributorAdmissionSync(
  settings: AdmissionSettings | undefined, target: AdmissionTarget, action: AdmissionAction, log: AdmissionRecord,
  read: AdmissionRead, classify?: typeof classifyContribution,
): void {
  runStepsSync(contributorAdmissionSteps(settings, target, action, log, read, undefined, classify));
}

/** W1-T5748 — the merge-safety readings, with git run in the repo clone the merge probe uses. */
function* planMergeSafetyInClone(
  prUrl: string,
  loadConfigImpl: typeof loadConfig,
  rest: RestReader,
  gitIn: typeof planSafetyGitSync,
): Steps<PlanMergeSafetyReadings> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return { error: `cannot resolve owner/repo/number from ${prUrl}` };
  let root: string;
  try {
    root = loadConfigImpl().root;
  } catch (e) {
    // no clone to merge in: an error reading, which refreshes (W1-T5472).
    return { error: String((e as Error)?.message ?? e) };
  }
  const clone = join(root, "repos", target.repo);
  return yield* readPlanMergeSafetySteps(target, rest, gitIn(clone), planRelPaths(clone));
}

/** W1-T9962 — the merged-tree ratchet verdict for the sweep's armed re-judge, on the daemon's async transport. */
export function readMergedRatchetsAsync(prUrl: string, loadConfigImpl: typeof loadConfig = loadConfig,
  worker?: Parameters<typeof judgeMergedRatchetsInWorker>[1]): Promise<MergedRatchetJudgement> {
  return runStepsAsync(mergedRatchetsInClone(prUrl, loadConfigImpl, ghJsonAsync, planSafetyGitAsync, (input) => judgeMergedRatchetsInWorker(input, worker)));
}

/** W1-T15505 — the write-only ledger step gate on a PR's merge with main, git awaited and the count in the ratchet
 *  worker. Make one per arm: a pass is reused while origin still holds the same head and main. */
export function writeOnlyBaselineJudge(loadConfigImpl: typeof loadConfig = loadConfig, worker?: RatchetWorkerOptions):
  (prUrl: string, headSha: string) => Promise<WriteOnlyBaselineJudgement> {
  let passed: WriteOnlyBaselineJudgement | undefined;
  return async (prUrl, headSha) => {
    const target = mergeTargetFromPrUrl(prUrl);
    if (!target) return { verdict: "cannot-run", headSha, reason: `cannot resolve owner/repo/number from ${prUrl}` };
    const started = systemClock.now();
    const run = planSafetyGitAsync(join(loadConfigImpl().root, "repos", target.repo));
    const judged = await runStepsAsync(writeOnlyBaselineOnMergeSteps(target, headSha, ghJsonAsync, run,
      (input) => judgeWriteOnlyBaselineInWorker(input, worker), passed));
    const answer = { elapsedMs: systemClock.now() - started, ...judged };
    passed = answer.verdict === "pass" ? answer : undefined;
    return answer;
  };
}

/** W1-T17930 — the merged head check over the managed clone, one at a time per instance. */
export function mergedHeadDeps(loadConfigImpl: typeof loadConfig = loadConfig, ports?: MergedHeadPorts):
  Required<Pick<ArmDeps<true>, "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi">> & { checkBesideCi: (prUrl: string, headSha: string, mainSha: string | undefined) => Promise<void> } {
  const targetOf = async (prUrl: string, headSha: string): Promise<{ clone: string; root: string; target: MergedHeadTarget }> => {
    const pr = mergeTargetFromPrUrl(prUrl);
    if (!pr) throw new Error(`cannot resolve owner/repo/number from ${prUrl}`);
    const row = (await ghJsonAsync(singlePrRestArgs(pr.owner, pr.repo, pr.prNumber))) as { base?: { ref?: unknown } } | undefined;
    if (typeof row?.base?.ref !== "string") throw new Error("the pull read named no base ref");
    const { root } = loadConfigImpl();
    return { clone: join(root, "repos", pr.repo), root, target: { prNumber: pr.prNumber, baseRef: row.base.ref, headSha } };
  };
  // W1-T18348: a fresh read, because the pass's own list can be minutes old.
  const endedReader = (prUrl: string) => async (): Promise<boolean> => {
    const pr = mergeTargetFromPrUrl(prUrl)!;
    const row = (await ghJsonAsync(singlePrRestArgs(pr.owner, pr.repo, pr.prNumber), undefined, undefined, { fresh: true, alone: true })) as { state?: unknown } | undefined;
    return row?.state === "closed";
  };
  const lockOf = (root: string): string => join(root, "state", "merged-head-check.lock");
  return {
    judgeMergedHead: async (prUrl, headSha, wait) => {
      const { clone, root, target } = await targetOf(prUrl, headSha);
      return judgeMergedHead(clone, target, lockOf(root), wait, { pullRequestEnded: endedReader(prUrl), ...ports });
    },
    checkBesideCi: async (prUrl, headSha, mainSha) => {
      if (!earlyCheckDue(headSha, lockOf(loadConfigImpl().root), mainSha)) return;
      const { clone, root, target } = await targetOf(prUrl, headSha);
      await checkMergedHeadEarly(clone, target, lockOf(root), mainSha, { pullRequestEnded: endedReader(prUrl), ...ports });
    },
    mergedHeadMoved: async (prUrl, judged) => {
      const { clone, target } = await targetOf(prUrl, judged.headSha);
      return mergedHeadMoved(clone, target, judged.mainSha);
    },
    rulesUnseenByCi: async (prUrl, headSha) => {
      const { clone, target } = await targetOf(prUrl, headSha);
      return rulesUnseenByCi(clone, target);
    },
  };
}

/** W1-T13708 — the armed re-judge's changed-path reader. Make one per re-judge: it fetches main into each clone once. */
export function mainChangedPathsReader(loadConfigImpl: typeof loadConfig = loadConfig):
  (prUrl: string, fromSha: string, toSha: string) => Promise<string[] | undefined> {
  const fetches = new Map<string, Promise<boolean>>();
  return async (prUrl, fromSha, toSha) => {
    try {
      const target = mergeTargetFromPrUrl(prUrl);
      if (!target) return undefined;
      const clone = join(loadConfigImpl().root, "repos", target.repo);
      const run = planSafetyGitAsync(clone);
      let fetched = fetches.get(clone);
      if (fetched === undefined) {
        fetched = Promise.resolve(run(["fetch", "--no-tags", "--quiet", "origin", "main"])).then((res) => res.status === 0);
        fetches.set(clone, fetched);
      }
      return (await fetched) ? await runStepsAsync(mainChangedPathsSteps(run, fromSha, toSha)) : undefined;
    } catch {
      // A failed read is undefined, never a throw: the re-judge then judges (W1-T13708).
      return undefined;
    }
  };
}

function* mergedRatchetsInClone(
  prUrl: string,
  loadConfigImpl: typeof loadConfig,
  rest: RestReader,
  gitIn: typeof planSafetyGitSync,
  judge: (input: MergedRatchetInputs) => MergedRatchetJudgement | Promise<MergedRatchetJudgement>,
): Steps<MergedRatchetJudgement> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return judgeMergedRatchets({ error: `cannot resolve owner/repo/number from ${prUrl}` });
  let root: string;
  try {
    root = loadConfigImpl().root;
  } catch (e) {
    return judgeMergedRatchets({ error: `no clone to merge in: ${String((e as Error)?.message ?? e)}` });
  }
  const started = systemClock.now();
  const inputs = yield* readMergedRatchetInputsSteps(target, rest, gitIn(join(root, "repos", target.repo)));
  const judgement = yield* step(() => judge(inputs));
  return { ...judgement, elapsedMs: systemClock.now() - started };
}

function* ownFilesSteps(prUrl: string, rest: RestReader): Steps<OwnFilesReadings> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return { error: `cannot resolve owner/repo/number from ${prUrl}` };
  return yield* readOwnFilesSteps(target, rest);
}

/** W1-T14239: each PR's base ref, kept for MERGE_QUEUE_READ_TTL_MS. The queue answer is never kept here: its age
 *  counts from the per-base rules read. */
const mergeQueueBaseRefs = new Map<string, { at: number; ref: string }>();
/** How long one merge-queue rules reading is reused, counted from the rules read itself. A queue turned on
 *  mid-window is seen at most this late, and GitHub refuses the REST merge tried meanwhile. */
export const MERGE_QUEUE_READ_TTL_MS = 10 * 60_000;

/** A REST reader either driver can run: {@link ghJson} or {@link ghJsonAsync}. */
type RestReader = (args: string[]) => unknown;

// Two REST reads per arm attempt would spend the core budget on a setting that changes almost never. W1-T13970: the
// rules reading is kept per owner, repository and base. W1-T14239: the per-PR map keeps only the base ref, because a
// per-PR copy of the answer could live for almost two TTLs.
function* cachedMergeQueueSteps(prUrl: string, fetch: RestReader): Steps<boolean> {
  return yield* mergeQueueSteps(prUrl, fetch, rulesReadsOf(fetch), mergeQueueBaseRefs);
}

const planTouchReads = new Map<string, { at: number; value: PlanTouch }>();
export const PLAN_TOUCH_READ_TTL_MS = 10 * 60_000;

function* cachedPlanTouchSteps(prUrl: string, headSha: string | undefined, fetch: RestReader): Steps<PlanTouch> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return "unreadable";
  const key = headSha ? `${prUrl}@${headSha}` : undefined;
  const now = systemClock.now();
  const hit = key ? planTouchReads.get(key) : undefined;
  if (hit && now - hit.at < PLAN_TOUCH_READ_TTL_MS) return hit.value;
  const value = yield* planTouchSteps(target.owner, target.repo, target.prNumber, fetch);
  if (key && value !== "unreadable") planTouchReads.set(key, { at: now, value });
  return value;
}

/** W1-T4405 — does `prUrl`'s base branch require a merge queue? Read over REST, rulesets included. A read that fails
 *  answers FALSE: GitHub itself refuses a REST merge that would bypass a real queue, whereas a wrong TRUE would send a
 *  plain `gh pr merge` to an unqueued branch. */
export function baseBranchRequiresMergeQueue(prUrl: string, fetch: GhApiFetcher = ghJson): boolean {
  return runStepsSync(mergeQueueSteps(prUrl, fetch));
}

/** W1-T5284 — {@link baseBranchRequiresMergeQueue} with both REST reads awaited. W1-T13970: two PRs on one base
 *  make one rules read. */
export function baseBranchRequiresMergeQueueAsync(
  prUrl: string,
  fetch: (args: string[]) => Promise<unknown> = ghJsonAsync,
): Promise<boolean> {
  return runStepsAsync(mergeQueueSteps(prUrl, fetch, rulesReadsOf(fetch)));
}

/** W1-T13970: the rules reading of each base branch, per reader. Only a readable rules list is kept: any other
 *  answers false and is read again by the next PR. */
const mergeQueueRulesReads = new WeakMap<RestReader, Map<string, { at: number; value: boolean }>>();
function rulesReadsOf(fetch: RestReader): Map<string, { at: number; value: boolean }> {
  let reads = mergeQueueRulesReads.get(fetch);
  if (!reads) mergeQueueRulesReads.set(fetch, reads = new Map());
  return reads;
}

function* mergeQueueSteps(
  prUrl: string,
  fetch: RestReader,
  rulesReads?: Map<string, { at: number; value: boolean }>,
  baseRefs?: Map<string, { at: number; ref: string }>,
): Steps<boolean> {
  const target = parsePrUrl(prUrl);
  if (!target) return false;
  try {
    const kept = baseRefs?.get(prUrl);
    let branch = kept && systemClock.now() - kept.at < MERGE_QUEUE_READ_TTL_MS ? kept.ref : undefined;
    if (!branch) {
      const readAt = systemClock.now();
      const pr = (yield* step(() => fetch(singlePrRestArgs(target.owner, target.repo, target.number)))) as { base?: { ref?: string } };
      branch = pr?.base?.ref;
      if (!branch) return false;
      baseRefs?.set(prUrl, { at: readAt, ref: branch });
    }
    const key = JSON.stringify([target.owner, target.repo, branch]);
    const now = systemClock.now();
    const hit = rulesReads?.get(key);
    if (hit && now - hit.at < MERGE_QUEUE_READ_TTL_MS) return hit.value;
    const rules = yield* step(() => fetch(["api", `repos/${target.owner}/${target.repo}/rules/branches/${encodeURIComponent(branch)}`]));
    if (!Array.isArray(rules)) return false;
    const value = rules.some((rule) => (rule as { type?: unknown })?.type === "merge_queue");
    rulesReads?.set(key, { at: now, value });
    return value;
  } catch {
    // unreadable ⇒ the pre-queue path, which GitHub's own queue enforcement keeps safe.
    return false;
  }
}

/** W1-T5909 — is one PR IN the merge queue now? Three-valued: a failed read is never "not queued". */
export type MergeQueueMembership = "queued" | "not-queued" | { unreadable: true; reason: string };

const PR_IN_MERGE_QUEUE_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isInMergeQueue}}}";

/** W1-T5909 — a queued PR reads `auto_merge: null` exactly like a disarmed one, so only this read
 *  tells them apart. Never cached: membership changes minute to minute. */
export async function readMergeQueueMembership(
  prUrl: string,
  read: (args: string[]) => unknown,
): Promise<MergeQueueMembership> {
  const target = parsePrUrl(prUrl);
  if (!target) return { unreadable: true, reason: `cannot resolve owner/repo/number from ${prUrl}` };
  try {
    const answer = (await read(["api", "graphql", "-f", `query=${PR_IN_MERGE_QUEUE_QUERY}`,
      "-f", `owner=${target.owner}`, "-f", `name=${target.repo}`, "-F", `number=${target.number}`])) as
      { data?: { repository?: { pullRequest?: { isInMergeQueue?: unknown } | null } } } | undefined;
    const queued = answer?.data?.repository?.pullRequest?.isInMergeQueue;
    if (typeof queued !== "boolean") return { unreadable: true, reason: "the GraphQL answer carried no isInMergeQueue boolean" };
    return queued ? "queued" : "not-queued";
  } catch (e) {
    return { unreadable: true, reason: String((e as Error)?.message ?? e) };
  }
}

/** W1-T5911 — one arm or enqueue on a PR's timeline, by the login GraphQL names as its actor. */
export interface ArmTimelineEvent {
  kind: "AutoMergeEnabledEvent" | "AddedToMergeQueueEvent";
  actor: string;
  at: string;
}
export type ArmTimeline = { events: ArmTimelineEvent[] } | { unreadable: true; reason: string };

const PR_ARM_EVENTS_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){" +
  "timelineItems(last:100,itemTypes:[AUTO_MERGE_ENABLED_EVENT,ADDED_TO_MERGE_QUEUE_EVENT]){nodes{__typename " +
  "...on AutoMergeEnabledEvent{createdAt actor{login}} ...on AddedToMergeQueueEvent{createdAt actor{login}}}}}}}";

/** W1-T5911 — the PR's arms and enqueues. A failed or malformed read is unreadable, never "none". */
export async function readArmTimeline(prUrl: string, read: (args: string[]) => unknown): Promise<ArmTimeline> {
  const target = parsePrUrl(prUrl);
  if (!target) return { unreadable: true, reason: `cannot resolve owner/repo/number from ${prUrl}` };
  let nodes: unknown;
  try {
    const answer = (await read(["api", "graphql", "-f", `query=${PR_ARM_EVENTS_QUERY}`,
      "-f", `owner=${target.owner}`, "-f", `name=${target.repo}`, "-F", `number=${target.number}`])) as
      { data?: { repository?: { pullRequest?: { timelineItems?: { nodes?: unknown } } | null } } } | undefined;
    nodes = answer?.data?.repository?.pullRequest?.timelineItems?.nodes;
  } catch (e) {
    return { unreadable: true, reason: `timeline unreadable: ${String((e as Error)?.message ?? e)}` };
  }
  if (!Array.isArray(nodes)) return { unreadable: true, reason: "timeline unreadable: the GraphQL answer carried no timelineItems nodes" };
  const events: ArmTimelineEvent[] = [];
  for (const node of nodes as Array<{ __typename?: unknown; createdAt?: unknown; actor?: { login?: unknown } | null } | null>) {
    const kind = node?.__typename;
    const actor = node?.actor?.login;
    // An actorless event (a deleted account) cannot be attributed, so it releases nothing.
    if ((kind !== "AutoMergeEnabledEvent" && kind !== "AddedToMergeQueueEvent") || typeof actor !== "string" ||
        typeof node?.createdAt !== "string") continue;
    events.push({ kind, actor, at: node.createdAt });
  }
  return { events };
}

/** W1-T4405 — GitHub's refusal when the PR is ALREADY in the queue: it is armed, not stuck. */
export function armFailureIsAlreadyQueued(stderrText: string): boolean {
  return /already (?:queued|in (?:the )?merge queue)|already enqueued/i.test(stderrText);
}

/** Terminal outcome of one arm attempt. */
export type ArmOutcome =
  | "no-task-id"
  | "head-unavailable"
  | "ledger-refused"
  | "armed"
  | "direct-merged"
  | "direct-merge-failed"
  | "direct-merge-updated"
  | "direct-merge-preflight-refused"
  | "direct-merge-update-failed"
  | "arm-error-ignored"
  // W1-T947: {@link armAutoMergeAtOpen} refused an IRREVERSIBLE diff (W1-T919) without reaching `attemptArm`.
  | "irreversible-refused"
  // W1-T1000002: an operator merge hold stands over this PR.
  | "hold-refused"
  // W1-T19072: the risk judge stopped this head, or has not ruled on it yet.
  | "risk-refused"
  // W1-T3551: the PR was a draft, on which GitHub refuses auto-merge.
  | "draft-refused"
  // W1-T4581: a declared stack parent is unmerged or its state could not be read.
  | "stack-parent-refused"
  // W1-T5615: a plan-touching PR whose checks are not green, or whose facts were unreadable.
  | "plan-pr-held"
  // W1-T13698: a shadow instance arms and merges nothing on any lane.
  | "shadow-refused";

/** W1-T1079: {@link attemptArm}'s outcome PLUS the raw failure text it captured, if any. */
export interface ArmAttemptResult {
  outcome: ArmOutcome;
  error?: string;
  /** W1-T1235: set ONLY when the failure `error` carries was recognisably rate-limit-shaped. */
  rateLimit?: GhRateLimitRefusal;
  /** W1-T2855 — the fresh facts and remedy behind a direct-merge preflight outcome. */
  directMergePreflight?: DirectMergePreflightEvidence;
  /** W1-T9962 — the merged-tree ratchet verdict an arm consulted. */
  ratchetJudge?: MergedRatchetJudgement;
}

export interface DirectMergePreflightEvidence extends RatchetUpdateWithheldEvidence {
  priorHeadSha?: string;
  behindBy?: number;
  mergeable?: string;
  remedy: "arm" | "direct-merge" | "update-branch" | "retry-later" | "mergeability-unknown" | "operator" | "fix-lane";
  error?: string;
  mergedBeforeUpdate?: boolean;
  /** W1-T5472 — set only when the plan-touch read ran (a behind PR GitHub would merge as-is). */
  planTouch?: PlanTouch;
  /** Why a PR GitHub would merge as-is was updated instead (W1-T5472), or held past the refresh bound (W1-T5748). */
  reason?: "plan_pr_behind" | "plan_pr_refresh_bound" | "plan_pr_mergeability_unknown_bound" |
    "plan_pr_mergeability_unknown_already_escalated" | "main_changed_own_files" | "plan_merge_unread" |
    "ratchet_collision" | "freshness_latch" | "direct_merge_in_flight" | "own_files_held" | "fleet_ledger_missing" | "merged_head_check_running" | "own_checks_not_green";
  /** W1-T9962 — the merged-tree ratchet verdict this decision consulted. */
  ratchetJudge?: MergedRatchetJudgement;
  /** W1-T9536 — why main's changes since the merge base refreshed a behind PR, and the files. */
  ownFilesCause?: "overlap" | "baseline" | "unread" | "new-rule";
  mainChangedOwnFiles?: string[];
  /** Past {@link OWN_FILES_REFRESH_BOUND}: the own-file refreshes already taken, and main's changes to the PR's
   *  own files it merged past. */
  ownFilesRefreshBound?: { refreshes: number; files: string[] };
  /** The PR's own files that its refreshed head holds ({@link ownFilesHoldFor}). */
  ownFiles?: string[];
  /** The passed PR whose own-file hold this PR waits for, and the files both touch. */
  ownFilesHeldBy?: string;
  ownFilesHeldFiles?: string[];
  /** W1-T18576 — the holders this arm or merge went ahead of, and the most often any of them has now been passed over. */
  ownFilesPassedHolders?: { holders: string[]; timesPassedOver: number };
  /** W1-T15505 — the gate's answer on the merged tree. */
  writeOnlyBaseline?: WriteOnlyBaselineJudgement;
  /** W1-T17930 — the check of this head's merge with main. */
  mergedHead?: MergedHeadJudgement;
  mergeabilityUnknownElapsedMs?: number;
  /** The wait used for an unknown plan PR, and the observation that teaches later arms. */
  planPrMergeability?: { waitMs: number; waitSource: "p90" | "fallback"; settleMs?: number; behindBy?: number };
  /** W1-T5748 — why a behind plan PR was safe to merge as-is. */
  planMergeSafe?: PlanMergeSafeBasis;
  /** W1-T5748 — why it was not, when it was refreshed or escalated instead. */
  planMergeUnsafe?: string;
  /** W1-T9670 — git's stderr tail behind an unreadable merged tree. */
  gitStderr?: string;
  /** W1-T5748 — the heads its earlier refreshes replaced, then the current one, once escalated. */
  refreshedHeads?: string[];
  /** W1-T5615 — GitHub's `mergeable_state` behind a `plan-pr-held` outcome. */
  mergeableState?: string;
  /** W1-T17030 — updated before any reviewer ran ({@link refreshHeadBeforeReview}): no PASS is at stake, so it holds no files. */
  beforeReview?: true;
  /** W1-T17850 — main changed this head's files or a shared path, and the head was next in line for a review. */
  nextInLine?: true;
}

/**
 * Arm GitHub auto-merge on a PR the runner opened. Non-fatal: the poll decides.
 *
 * W1-T230 (THE ARM DECISION): the SOLE choke point every arm call site reaches. Arming keys ENTIRELY off the
 * orchestrator's own ledgered `review.posted` verdict for `taskId` ({@link decideArmFromLedgerVerdict}), never the
 * live `remudero-review` status, which is a mutable, last-write-wins surface (#449, W1-T203). No ledger record for
 * this head, or no `taskId`, fails closed.
 *
 * The live head sha and the ledger are both read again on every call, so a push between review and arm is caught by
 * the sha-binding check and a resumed process recovers the SAME decision without memory.
 */
export function armAutoMerge(
  prUrl: string,
  taskId: string | undefined,
  deps: ArmDeps = realArmDeps(),
): ArmOutcome {
  // W1-T2347: no guard call here, because armAutoMergeDetailed's OWN requireExplicitArmSeam rules on what it is handed.
  return armAutoMergeDetailed(prUrl, taskId, deps).outcome;
}

/** W1-T1079: {@link armAutoMerge} plus the raw failure text {@link attemptArm} captured. */
export function armAutoMergeDetailed(
  prUrl: string,
  taskId: string | undefined,
  deps: ArmDeps = realArmDeps(),
  // W1-T3551: passed through to {@link attemptArm}, never consulted here.
  isDraft?: boolean,
): ArmAttemptResult {
  requireExplicitArmSeam("armAutoMergeDetailed", !isRealArmDepsObject(deps));
  return runStepsSync(armDetailedSteps(prUrl, taskId, deps, isDraft));
}

/** W1-T5781 — {@link armAutoMergeDetailed} under the async driver: git calls and REST reads run off the loop, and
 *  every outcome, ledger row and `automerge.*` line is the sync form's. */
export async function armAutoMergeDetailedAsync(
  prUrl: string,
  taskId: string | undefined,
  deps: ArmDeps<true> = realArmDepsAsync(),
  isDraft?: boolean,
): Promise<ArmAttemptResult> {
  requireExplicitArmSeam("armAutoMergeDetailedAsync", !isRealArmDepsObject(deps));
  return runStepsAsync(armDetailedSteps(prUrl, taskId, deps, isDraft));
}

function* armDetailedSteps(
  prUrl: string,
  taskId: string | undefined,
  deps: Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "say" | "outsideRunMode"> & Parameters<typeof attemptArmSteps>[1],
  isDraft?: boolean,
): Steps<ArmAttemptResult> {
  // W1-T13698: before the head read, so a shadow instance spends no gh call.
  const shadowRefused = yield* shadowInstanceRefusalSteps(prUrl, deps);
  if (shadowRefused) return shadowRefused;
  if (!taskId) {
    deps.say(`automerge.ledger_refused (W1-T230): no task id resolvable for this PR — arming withheld: ${prUrl}`);
    return { outcome: "no-task-id" };
  }
  let headSha: string;
  try {
    headSha = yield* step(() => deps.headSha(prUrl));
  } catch (e) {
    // recorded via deps.say below, not swallowed silently.
    deps.say(
      `automerge.head_sha_unavailable (W1-T230): ${String((e as Error)?.message ?? e)} — arm withheld: ${prUrl}`,
    );
    return { outcome: "head-unavailable" };
  }
  // ONE ledger read feeds both the verdict and its override.
  const ledgerLines = deps.ledgerLines();
  // W1-T5839: matched by THIS PR's url, never by the key alone — `unfiled` is shared by every run-unfiled PR.
  const prior = priorReviewVerdictFromLedger(ledgerLines, taskId, prUrl);
  const override = prior?.capped ? cappedOverrideFromLedger(ledgerLines, taskId, headSha, prUrl) : undefined;
  const decision = decideArmFromLedgerVerdict(prior, headSha, override);
  if (!decision.arm) {
    deps.say(`automerge.ledger_refused (W1-T230): ${decision.reason} — ${prUrl}`);
    return { outcome: "ledger-refused" };
  }
  // W1-T19072: asked here, where the review lane's arm and the sweep's meet, so neither merges a head the judge stopped
  // or has not ruled on.
  const prNumber = prNumberFromRef(prUrl);
  const head = prNumber === undefined ? undefined : { prNumber, prUrl, headSha };
  // W1-T19157: the author is read only where no row of the judge or of a run decides.
  const outsideRuns = head !== undefined && deps.outsideRunMode !== undefined && riskJudgmentAtHead(ledgerLines, head).state === "not-covered"
    ? yield* step(() => deps.outsideRunMode!(prUrl)) : undefined;
  const riskHold = head === undefined ? undefined : riskJudgmentHold(ledgerLines, head,
    cappedOverrideFromLedger(ledgerLines, taskId, headSha, prUrl) !== undefined, () => outsideRuns);
  if (riskHold !== undefined) {
    deps.say(`automerge.risk_refused (W1-T19072): ${riskHold} — arming withheld: ${prUrl}`);
    return { outcome: "risk-refused", error: riskHold };
  }
  return yield* attemptArmNamingPassedSteps(prUrl, { ...deps, judgedHead: headSha }, headSha, isDraft);
}

/** What the clean-status direct merge needs; the ledger-gated {@link armAutoMerge} and the ungated
 *  {@link armAutoMergeAtOpen} share it (W1-T125). */
type DirectMergePreflightDeps = Pick<ArmDeps<true>, "say"> &
  Partial<Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "readMergeFacts" | "updateBranch" | "isMerged" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "judgeWriteOnlyBaseline" | "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi" | "checksGreenReviewed" | "readChecksGreenReviewed" | "sleep" | "sleepSync">> & JudgedArm;

/** W1-T16320: set by the gated arm alone: every check behind its write names this head. */
type JudgedArm = { judgedHead?: string };

type DirectMergePreflightDecision =
  | { proceed: true; evidence?: DirectMergePreflightEvidence; checked?: CheckedMerge }
  | { proceed: false; result: ArmAttemptResult };

/** W1-T16320 — every check and fact so far names `judgedHead`; a moved head is left for the next pass to judge. */
function headMovedRefusal(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say">,
  judgedHead: string,
  liveHead: string,
  before: "re-read" | "merge" | "arm" | "update",
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
): { proceed: false; result: ArmAttemptResult } {
  const moved = `head moved from ${judgedHead} to ${liveHead} before the ${before}`;
  deps.say(`automerge.direct_merge_preflight_refused (W1-T12059): ${moved} — left unmerged for a later pass: ${prUrl}`);
  return {
    proceed: false,
    result: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight: { priorHeadSha: judgedHead, remedy: "retry-later", error: moved } },
  };
}

/** W1-T2855 — the one gate every direct REST merge crosses immediately before its write. */
function* directMergePreflightSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  priorHeadSha?: string,
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
  judged?: MergedRatchetJudgement,
  rereads = 0,
  preArm?: PreArmReading,
): Steps<DirectMergePreflightDecision> {
  if (!deps.readMergeFacts || !deps.updateBranch) return { proceed: true };
  const reused = rereads === 0 ? preArm : undefined;
  const ask = rereads > 0 ? ASK_GITHUB : undefined;

  let observedHead = priorHeadSha ?? reused?.head;
  if ((observedHead === undefined || rereads > 0) && deps.headSha) {
    try {
      observedHead = yield* step(() => deps.headSha!(prUrl, ask));
    } catch (e) {
      const headRead = { error: String((e as Error)?.message ?? e) };
      deps.say(
        `automerge.direct_merge_preflight_head_unavailable (W1-T2855): ` +
          `${headRead.error} — refusing an unattributable direct merge: ${prUrl}`,
      );
      return {
        proceed: false,
        result: {
          outcome: "direct-merge-preflight-refused",
          ...context,
          directMergePreflight: { remedy: "retry-later", error: headRead.error },
        },
      };
    }
    if (priorHeadSha !== undefined && observedHead !== priorHeadSha) {
      return headMovedRefusal(prUrl, deps, priorHeadSha, observedHead, "re-read", context);
    }
  }
  let facts: ArmMergeFacts;
  let readError: string | undefined;
  try {
    facts = reused ? reused.facts : yield* step(() => deps.readMergeFacts!(prUrl, ask));
  } catch (e) {
    const failedRead = { error: String((e as Error)?.message ?? e) };
    facts = {};
    readError = failedRead.error;
  }
  const factsHead = factsHeads.get(facts);
  if (observedHead !== undefined && factsHead !== undefined && factsHead !== observedHead) {
    return headMovedRefusal(prUrl, deps, observedHead, factsHead, "merge", context);
  }
  const baseEvidence = {
    ...(observedHead !== undefined ? { priorHeadSha: observedHead } : {}),
    ...(facts.behindBy !== undefined ? { behindBy: facts.behindBy } : {}),
    ...(facts.mergeable !== undefined ? { mergeable: facts.mergeable } : {}),
  };
  const behindIsConsistent = Number.isInteger(facts.behindBy) && Number(facts.behindBy) >= 0;

  if (facts.mergeable !== "MERGEABLE" || !behindIsConsistent) {
    // W1-T12059: GitHub reads UNKNOWN for seconds after a status change, so read again.
    if (readError === undefined && facts.mergeable === "UNKNOWN" && behindIsConsistent && rereads < PLAN_PR_UNKNOWN_MAX_REREADS) {
      deps.say(`automerge.direct_merge_preflight_reread (W1-T12059): mergeability=UNKNOWN; re-read ` +
        `${rereads + 1}/${PLAN_PR_UNKNOWN_MAX_REREADS} in this pass: ${prUrl}`);
      yield* step(() => (deps.sleep ?? deps.sleepSync)?.(REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS));
      return yield* directMergePreflightSteps(prUrl, deps, priorHeadSha, context, judged, rereads + 1);
    }
    const directMergePreflight: DirectMergePreflightEvidence = {
      ...baseEvidence,
      remedy: "retry-later",
      ...(readError !== undefined ? { error: readError } : {}),
    };
    deps.say(
      `automerge.direct_merge_preflight_refused (W1-T2855): mergeability=${String(facts.mergeable)} ` +
        `behind_by=${String(facts.behindBy)} — fresh facts are unreadable, unknown, conflicting, or inconsistent; ` +
        `left unmerged for a later pass: ${prUrl}`,
    );
    return {
      proceed: false,
      result: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight },
    };
  }

  // W1-T3694: BEING BEHIND IS NOT, BY ITSELF, A REASON TO REWRITE THE HEAD. Every update costs a full CI cycle and
  // strands the `remudero-review` status on the sha it replaced. `mergeable_state` is `behind` only when the base
  // branch requires up-to-date branches, so any other state merges as-is; conflicts have already returned above. An
  // absent `mergeableState` still updates, so an unknown answer never SKIPS an update that was required.
  const behindBlocksThisMerge = facts.mergeableState === undefined || facts.mergeableState === "behind";
  if (facts.behindBy === 0) {
    return { proceed: true, evidence: { ...baseEvidence, remedy: "direct-merge" } };
  }
  // W1-T5472: EXCEPT A PLAN PR. Its checks linted a plan that is not the one landing: #8871 merged two commits
  // behind, and the duplicate key git joined refused the whole plan. An "unreadable" file list counts as plan-touching.
  const planTouch = behindBlocksThisMerge ? undefined : yield* readPlanTouchOrUnreadable(prUrl, deps, observedHead);
  // W1-T9536: NEITHER MERGE-AS-IS ARM BELOW MAY SKIP COMMITS THAT CHANGED THE PR'S OWN FILES, as #11744 did when it
  // turned main red. An overlap, a refresh-relevant path or an unread list refreshes instead.
  let planEvidence: Partial<DirectMergePreflightEvidence> = {};
  if (!behindBlocksThisMerge && (planTouch === undefined || planTouch === "untouched")) {
    const own = yield* behindOwnFilesSteps(prUrl, deps, facts, baseEvidence,
      { ...(planTouch !== undefined ? { planTouch } : {}) }, context);
    if (!own.proceed) return own;
    const held = yield* ratchetCollisionSteps(prUrl, deps, observedHead, baseEvidence, context, judged);
    if ("hold" in held) return { proceed: false, result: held.hold };
    return {
      proceed: true,
      evidence: { ...baseEvidence, ...(planTouch !== undefined ? { planTouch } : {}), remedy: "direct-merge", ...judgeEvidence(held.judge),
        ...ownFilesPassedEvidence(own) },
      ...(own.mergedHead ? { checked: own.mergedHead } : {}),
    };
  } else if (planTouch !== undefined) {
    // W1-T5748: A PLAN PR WHOSE MERGED PLAN IS SAFE MERGES AS-IS, because a busy main outruns each refresh (#9138,
    // #9155). Unsafe or unreadable: refresh, and past the bound escalate.
    const { decision: safety, readings } = yield* planMergeSafetySteps(prUrl, deps);
    if (safety.action === "merge") {
      const own = yield* behindOwnFilesSteps(prUrl, deps, facts, baseEvidence, { planTouch }, context, readings?.ownFiles);
      if (!own.proceed) return own;
      const held = yield* ratchetCollisionSteps(prUrl, deps, observedHead, { ...baseEvidence, planTouch }, context, judged);
      if ("hold" in held) return { proceed: false, result: held.hold };
      deps.say(
        `automerge.plan_pr_merge_safe (W1-T5748): basis=${safety.basis} behind_by=${facts.behindBy} plan_touch=${planTouch}` +
          ` — merging the behind plan PR as-is: ${prUrl}`,
      );
      return { proceed: true, evidence: { ...baseEvidence, planTouch, planMergeSafe: safety.basis, remedy: "direct-merge", ...judgeEvidence(held.judge),
        ...ownFilesPassedEvidence(own) }, ...(own.mergedHead ? { checked: own.mergedHead } : {}) };
    }
    if (safety.action === "escalate") {
      const refreshedHeads = [...safety.heads, ...(observedHead !== undefined ? [observedHead] : [])];
      deps.say(
        `automerge.plan_pr_refresh_escalated (W1-T5748): ${safety.refreshes} refreshes (bound reached) on heads ` +
          `${refreshedHeads.join(", ")} — ${safety.why}; left for the operator, never updated again: ${prUrl}`,
      );
      const directMergePreflight: DirectMergePreflightEvidence = {
        ...baseEvidence,
        planTouch,
        remedy: "retry-later",
        reason: "plan_pr_refresh_bound",
        planMergeUnsafe: safety.why,
        ...gitStderrEvidence(readings),
        refreshedHeads,
      };
      return { proceed: false, result: { outcome: "plan-pr-held", ...context, directMergePreflight } };
    }
    // A merged tree git could not READ is re-read next pass; only a head it stays unread on is refreshed.
    if (safety.action === "refresh" && mergedTreeUnread(readings) && observedHead !== undefined &&
        !(deps.ledgerLines?.() ?? []).some((l) => l.step === "automerge.direct_merge_preflight_refused" &&
          l.reason === "plan_merge_unread" && l.pr_url === prUrl && l.prior_head_sha === observedHead)) {
      deps.say(`automerge.direct_merge_preflight_refused: ${safety.why} — re-reading head ${observedHead} next pass: ${prUrl}`);
      const directMergePreflight: DirectMergePreflightEvidence = {
        ...baseEvidence, planTouch, remedy: "retry-later", reason: "plan_merge_unread", planMergeUnsafe: safety.why, ...gitStderrEvidence(readings),
      };
      return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight } };
    }
    if (safety.action === "refresh") planEvidence = { planTouch, reason: "plan_pr_behind", planMergeUnsafe: safety.why, ...gitStderrEvidence(readings) };
  }
  return (yield* ownChecksNotGreenSteps(prUrl, deps, baseEvidence, planEvidence, context)) ??
    (yield* updateBehindBranchSteps(prUrl, deps, baseEvidence, planEvidence, context));
}

/** W1-T18576 — a reviewed head whose own required checks are red or still running keeps its PASS, which an update would
 *  throw away for a merge that cannot happen yet. A red that main already fixed has its own refresh (W1-T6024).
 *  `undefined` when they are green, or when no reader is wired. */
function* ownChecksNotGreenSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  baseEvidence: Partial<DirectMergePreflightEvidence>,
  evidence: Partial<DirectMergePreflightEvidence>,
  context: Pick<ArmAttemptResult, "error" | "rateLimit">,
): Steps<{ proceed: false; result: ArmAttemptResult } | undefined> {
  const headSha = baseEvidence.priorHeadSha;
  if (deps.checksGreenReviewed === true || !deps.readChecksGreenReviewed || headSha === undefined) return undefined;
  let error: string | undefined;
  try {
    if (yield* step(() => deps.readChecksGreenReviewed!(prUrl, headSha))) return undefined;
  } catch (e) {
    const failedRead = { error: String((e as Error)?.message ?? e) };
    error = failedRead.error;
  }
  deps.say(`automerge.direct_merge_preflight_refused (W1-T18576): head ${headSha} has a required check that is not green` +
    `${error === undefined ? "" : ` (unread: ${error})`} — not updated, asked again on a later pass: ${prUrl}`);
  return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight: {
    ...baseEvidence, ...evidence, reason: "own_checks_not_green", remedy: "retry-later", ...(error !== undefined ? { error } : {}) } } };
}

function* updateBehindBranchSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  baseEvidence: Partial<DirectMergePreflightEvidence>,
  planEvidence: Partial<DirectMergePreflightEvidence>,
  context: Pick<ArmAttemptResult, "error" | "rateLimit">,
): Steps<DirectMergePreflightDecision> {
  const observedHead = baseEvidence.priorHeadSha;
  const planTouch = planEvidence.planTouch;
  // W1-T5921's one update per (PR, head): a refresh already asked of this head awaits its new head.
  if (planEvidence.reason === "main_changed_own_files" && observedHead !== undefined &&
      (deps.ledgerLines?.() ?? []).some((l) => l.step === "automerge.direct_merge_updated" && l.reason === "main_changed_own_files" &&
        l.pr_url === prUrl && l.prior_head_sha === observedHead)) {
    deps.say(`automerge.direct_merge_preflight_refused (W1-T9536): head ${observedHead} was already refreshed — awaiting its new head: ${prUrl}`);
    const directMergePreflight: DirectMergePreflightEvidence = { ...baseEvidence, ...planEvidence, remedy: "retry-later" };
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight } };
  }

  const moved = yield* movedHeadBeforeWriteSteps(prUrl, deps, context, "update");
  if (moved) return { proceed: false, result: moved };
  let update: { ok: boolean; error?: string };
  try {
    update = yield* step(() => deps.updateBranch!(prUrl));
  } catch (e) {
    update = { ok: false, error: String((e as Error)?.message ?? e) };
  }
  const directMergePreflight: DirectMergePreflightEvidence = {
    ...baseEvidence,
    ...planEvidence,
    remedy: "update-branch",
    ...(update.error !== undefined ? { error: update.error } : {}),
  };
  if (!update.ok) {
    const merged = yield* mergedBeforeUpdateSteps(prUrl, deps, directMergePreflight, context);
    if (merged) return { proceed: false, result: merged };
    deps.say(
      `automerge.direct_merge_update_failed (W1-T2855): behind_by=${baseEvidence.behindBy}; ` +
        `${update.error ?? "update-branch returned ok=false"} — left unmerged: ${prUrl}`,
    );
    return {
      proceed: false,
      result: { outcome: "direct-merge-update-failed", ...context, directMergePreflight },
    };
  }

  deps.say(
    `automerge.direct_merge_updated (W1-T2855): prior_head=${observedHead ?? "unknown"} ` +
      `behind_by=${baseEvidence.behindBy}${planEvidence.reason !== undefined ? ` reason=${planEvidence.reason}` : ""}` +
      `${planTouch !== undefined ? ` plan_touch=${planTouch}` : ""}` +
      `${planEvidence.mainChangedOwnFiles?.length ? ` files=${planEvidence.mainChangedOwnFiles.join(",")}` : ""}` +
      ` — updated once; awaiting fresh checks and review: ${prUrl}`,
  );
  return {
    proceed: false,
    result: { outcome: "direct-merge-updated", ...context, directMergePreflight },
  };
}

/** The same own-files rule fences a new arm and both merge-as-is branches. */
function* ownFilesRefreshSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  baseEvidence: Partial<DirectMergePreflightEvidence>,
  evidence: Partial<DirectMergePreflightEvidence> = {},
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
  readings?: OwnFilesReadings,
): Steps<OwnFilesDecision> {
  const ownReadings = readings ?? (deps.readOwnFiles ? yield* readOwnFilesOrError(prUrl, deps) : undefined);
  let own: ReturnType<typeof mainChangedOwnFiles> | { cause: "new-rule"; files: string[] } = ownReadings === undefined ? undefined : mainChangedOwnFiles(ownReadings);
  let bound: OwnFilesBound | undefined;
  // A passed PR past the bound merges on its last refresh's checks instead of queueing every other PR on its files.
  if (own?.cause === "overlap") {
    const refreshes = ownFilesRefreshCounts(deps.ledgerLines?.() ?? []).get(prUrl) ?? 0;
    if (refreshes >= OWN_FILES_REFRESH_BOUND) {
      bound = { refreshes, files: own.files };
      own = mainChangedOwnFiles(ownReadings, { pastOwnFilesBound: true });
      deps.say(`automerge.own_files_refresh_bound_reached: ${refreshes} own-file refreshes taken (bound ${OWN_FILES_REFRESH_BOUND}); ` +
        `main's change to ${bound.files.join(",")} no longer refreshes it${own === undefined ? "" : ` (still refreshed: ${own.cause})`}: ${prUrl}`);
    }
  }
  const asItStands = { proceed: true as const, ...(bound !== undefined ? { bound } : {}) };
  if (own === undefined) {
    const rules = context.error !== undefined ? [] : yield* newRulesSteps(prUrl, deps, ownReadings, baseEvidence.priorHeadSha);
    if (rules.length === 0) return asItStands;
    own = { cause: "new-rule", files: rules };
  }
  const { cause } = own;
  if (baseEvidence.priorHeadSha === undefined && deps.headSha) {
    try {
      baseEvidence = { ...baseEvidence, priorHeadSha: yield* step(() => deps.headSha!(prUrl)) };
    } catch (e) {
      const error = String((e as Error)?.message ?? e);
      deps.say(`automerge.direct_merge_preflight_head_unavailable (W1-T16152): ${error} — arm withheld: ${prUrl}`);
      return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context,
        directMergePreflight: { ...baseEvidence, ...evidence, ...ownFilesEvidence(own), remedy: "retry-later", error } } };
    }
  }
  const baseline = yield* writeOnlyBaselineSteps(prUrl, deps, ownReadings, baseEvidence.priorHeadSha);
  if (baseline?.verdict === "pass") {
    deps.say(`automerge.write_only_baseline_passed (W1-T15505): main changed only ${WRITE_ONLY_LEDGER_BASELINE}, and head ${baseline.headSha} ` +
      `passes its gate merged with main ${baseline.mainSha} — not updated: ${prUrl}`);
    return { proceed: true, ...(bound !== undefined ? { bound } : {}), writeOnlyBaseline: baseline };
  }
  if (baseline?.mainOutran) {
    deps.say(`automerge.direct_merge_preflight_refused (W1-T17751): ${baseline.reason} — not updated, asked again on a later pass: ${prUrl}`);
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context,
      directMergePreflight: { ...baseEvidence, ...evidence, ...ownFilesEvidence(own, ownReadings?.prFiles), writeOnlyBaseline: baseline, remedy: "retry-later" } } };
  }
  const refresh = { ...evidence, ...ownFilesEvidence(own, ownReadings?.prFiles), ...(baseline !== undefined ? { writeOnlyBaseline: baseline } : {}) };
  const waiting = yield* ownChecksNotGreenSteps(prUrl, deps, baseEvidence, refresh, context);
  if (waiting) return waiting;
  // A retry after a failed write carries its error, so the check is not asked again.
  const merged = context.error !== undefined || (evidence.planTouch !== undefined && evidence.planTouch !== "untouched") ? undefined
    : yield* mergedHeadSteps(prUrl, deps, ownReadings, baseEvidence.priorHeadSha, () => mergedBeforeUpdateSteps(prUrl, deps, { ...baseEvidence, ...refresh, remedy: "direct-merge" }, context),
      cause === "new-rule");
  if (merged !== undefined && "outcome" in merged) return { proceed: false, result: merged };
  if (merged?.verdict === "pass") {
    deps.say(cause === "new-rule" ? `automerge.merged_head_passed (W1-T19764): head ${merged.headSha} merged with main ${merged.mainSha} passes the new rules ` +
      `${own.files.join(",")} — not updated: ${prUrl}`
      : `automerge.merged_head_passed (W1-T17930): head ${merged.headSha} type-checks merged with main ` +
      `${merged.mainSha}, which changed ${own.files.join(",")} — not updated: ${prUrl}`);
    return { proceed: true, ...(bound !== undefined ? { bound } : {}), mergedHead: { judged: merged, refresh } };
  }
  if (merged?.ended) {
    deps.say(`automerge.direct_merge_preflight_refused (W1-T18348): ${merged.reason} — not updated: ${prUrl}`);
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context,
      directMergePreflight: { ...baseEvidence, ...refresh, mergedHead: merged, remedy: "retry-later" } } };
  }
  if (merged?.verdict === "running") {
    deps.say(`automerge.direct_merge_preflight_refused (W1-T17930): ${merged.reason} — not updated, asked again on a later pass: ${prUrl}`);
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused", ...context,
      directMergePreflight: { ...baseEvidence, ...refresh, reason: "merged_head_check_running", mergedHead: merged, remedy: "retry-later" } } };
  }
  // W1-T19764: only a broken rule sends the branch back. A check that gave no answer is the check's own trouble.
  if (cause === "new-rule" && merged?.verdict !== "refused") {
    deps.say(`automerge.new_rules_unanswered (W1-T19764): ${own.files.join(",")} not judged on the merge: ${merged?.reason ?? "no check was asked"} — merged as it stands: ${prUrl}`);
    return { ...asItStands, ...(merged !== undefined ? { unanswered: merged } : {}) };
  }
  return yield* updateBehindBranchSteps(prUrl, deps, baseEvidence, { ...refresh, ...(merged !== undefined ? { mergedHead: merged } : {}) }, context);
}

/** W1-T19764 — the new whole-code rules this merge has not been checked under, asked only when either side changed a test
 *  file. No file of its own, or an unread list or tip: none, and the merge goes on. */
function* newRulesSteps(prUrl: string, deps: DirectMergePreflightDeps, own: OwnFilesReadings | undefined, headSha: string | undefined): Steps<string[]> {
  if (!deps.rulesUnseenByCi || !deps.judgeMergedHead || headSha === undefined) return [];
  // A list that failed to read is already the "unread" cause; no list here means no reader is wired.
  if (own === undefined || own.prFiles === undefined || own.mainFiles === undefined) return [];
  if (own.prFiles.length === 0 || ![...own.prFiles, ...own.mainFiles.files].some(isTestFile)) return [];
  try {
    return yield* step(() => deps.rulesUnseenByCi!(prUrl, headSha));
  } catch (e) {
    // Reason: main's own full run still judges every rule after the merge.
    deps.say(`automerge.new_rules_unread (W1-T19764): ${String((e as Error)?.message ?? e)} — merged as it stands: ${prUrl}`);
    return [];
  }
}

/** W1-T17930 — the merged head check when it judges every refresh cause and this head's required checks are green
 *  ({@link ownChecksNotGreenSteps}). Only the sweep, which holds a whole pass, does not wait for the answer. */
function* mergedHeadSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  own: OwnFilesReadings | undefined,
  headSha: string | undefined,
  alreadyMerged: () => Steps<ArmAttemptResult | undefined>,
  newRule = false,
): Steps<MergedHeadJudgement | ArmAttemptResult | undefined> {
  if (!deps.judgeMergedHead || !deps.mergedHeadMoved || headSha === undefined || own === undefined || own.error !== undefined || (!newRule && !onlyOwnFilesRefresh(own.prFiles, own.mainFiles))) return undefined;
  try {
    const sweep = deps.checksGreenReviewed === true;
    if (!sweep && !deps.readChecksGreenReviewed) return undefined;
    // W1-T18171: the pass's open list can be minutes old, and a check of a merged PR holds the one slot.
    const landed = yield* alreadyMerged();
    if (landed !== undefined) return landed;
    const judged = yield* step(() => deps.judgeMergedHead!(prUrl, headSha, !sweep));
    // W1-T18348: it ended before its check answered. A merge is reported as one; a closed PR is left as it is.
    if (judged.ended) return (yield* alreadyMerged()) ?? judged;
    return judged.headSha === headSha ? judged : { ...judged, verdict: "cannot-run", reason: `the check judged head ${judged.headSha}, not ${headSha}` };
  } catch (e) {
    // Reason: a check that threw gave no answer, so the branch is updated.
    return { verdict: "cannot-run", headSha, reason: String((e as Error)?.message ?? e) };
  }
}

/** W1-T15505 — the gate's own answer when its baseline is this PR's only refresh cause, else undefined. Only a `pass`
 *  for this exact head spares the update. */
function* writeOnlyBaselineSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  own: OwnFilesReadings | undefined,
  headSha: string | undefined,
): Steps<WriteOnlyBaselineJudgement | undefined> {
  if (!deps.judgeWriteOnlyBaseline || headSha === undefined || own === undefined || own.error !== undefined ||
      !onlyWriteOnlyBaselineRefreshes(own.prFiles, own.mainFiles)) return undefined;
  try {
    const judged = yield* step(() => deps.judgeWriteOnlyBaseline!(prUrl, headSha));
    return judged.headSha === headSha ? judged : { ...judged, verdict: "cannot-run", reason: `the gate judged head ${judged.headSha}, not ${headSha}` };
  } catch (e) {
    // Reason: a reader that threw gave no answer, so the branch is updated.
    return { verdict: "cannot-run", headSha, reason: String((e as Error)?.message ?? e) };
  }
}

/** W1-T16152: the W1-T9536 own-files rule, shared by the merge and arm preflights. */
function* behindOwnFilesSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  facts: ArmMergeFacts,
  baseEvidence: Partial<DirectMergePreflightEvidence>,
  evidence: Partial<DirectMergePreflightEvidence> = {},
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
  readings?: OwnFilesReadings,
): Steps<OwnFilesDecision> {
  if (facts.behindBy === 0) return { proceed: true };
  return yield* ownFilesRefreshSteps(prUrl, deps, baseEvidence, evidence, context, readings);
}

/** W1-T16152 — what the pre-arm rule read; the quota fallback's first preflight reuses it. */
type PreArmReading = { head?: string; facts: ArmMergeFacts };

/** W1-T16152: CI on an old base cannot authorize an arm over main's changes to the PR's files. */
function* ownFilesBeforeArmSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  priorHeadSha?: string,
): Steps<{ proceed: true; reading?: PreArmReading; evidence?: DirectMergePreflightEvidence; checked?: CheckedMerge } | { proceed: false; result: ArmAttemptResult }> {
  if (!deps.readMergeFacts || !deps.updateBranch || !deps.readOwnFiles) return { proceed: true };
  // Head, then facts: the direct-merge preflight's own read order.
  let head = priorHeadSha;
  if (head === undefined && deps.headSha) {
    try {
      head = yield* step(() => deps.headSha!(prUrl));
    } catch (e) {
      // A no-overlap arm never needed the head; a refresh reads it again.
      deps.say(`automerge.direct_merge_preflight_head_unavailable (W1-T16152): ${String((e as Error)?.message ?? e)} ` +
        `— read again only if a refresh needs it: ${prUrl}`);
    }
  }
  const headEvidence = head !== undefined ? { priorHeadSha: head } : {};
  let facts: ArmMergeFacts;
  try {
    facts = yield* step(() => deps.readMergeFacts!(prUrl));
    // W1-T17812: a read GitHub dropped answers with no behind_by at all. Refusing would cost a passed PR its turn, so it
    // is read again on the preflight's own bound and interval first.
    for (let reread = 1; facts.behindBy === undefined && reread <= PLAN_PR_UNKNOWN_MAX_REREADS; reread++) {
      deps.say(`automerge.direct_merge_preflight_reread (W1-T17812): behind_by unread; re-read ${reread}/${PLAN_PR_UNKNOWN_MAX_REREADS} in this pass: ${prUrl}`);
      yield* step(() => (deps.sleep ?? deps.sleepSync)?.(REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS));
      facts = yield* step(() => deps.readMergeFacts!(prUrl, ASK_GITHUB));
    }
  } catch (e) {
    const failedRead = { error: String((e as Error)?.message ?? e) };
    deps.say(`automerge.direct_merge_preflight_refused (W1-T16152): ${failedRead.error} — arm withheld for a later pass: ${prUrl}`);
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused",
      directMergePreflight: { ...headEvidence, remedy: "retry-later", error: failedRead.error } } };
  }
  const factsHead = factsHeads.get(facts);
  if (head !== undefined && factsHead !== undefined && factsHead !== head) {
    return headMovedRefusal(prUrl, deps, head, factsHead, "arm");
  }
  const baseEvidence = { ...headEvidence,
    ...(facts.behindBy !== undefined ? { behindBy: facts.behindBy } : {}),
    ...(facts.mergeable !== undefined ? { mergeable: facts.mergeable } : {}) };
  // Only behind_by decides: 0 arms, whatever mergeability GitHub has settled on.
  if (!Number.isInteger(facts.behindBy) || Number(facts.behindBy) < 0) {
    deps.say(`automerge.direct_merge_preflight_refused (W1-T16152): behind_by=${String(facts.behindBy)}; ` +
      `merge facts are unreadable or inconsistent — arm withheld for a later pass: ${prUrl}`);
    return { proceed: false, result: { outcome: "direct-merge-preflight-refused",
      directMergePreflight: { ...baseEvidence, remedy: "retry-later" } } };
  }
  const reading: PreArmReading = { ...(head !== undefined ? { head } : {}), facts };
  if (facts.behindBy === 0) return { proceed: true, reading };
  const own = yield* ownFilesRefreshSteps(prUrl, deps, baseEvidence);
  if (!own.proceed) return own;
  if (own.mergedHead) return { proceed: true, reading, checked: own.mergedHead, evidence: { ...baseEvidence, remedy: "direct-merge", ...ownFilesPassedEvidence(own) } };
  return { proceed: true, reading, ...(own.writeOnlyBaseline || own.unanswered ? { evidence: { ...baseEvidence, remedy: "arm", ...ownFilesPassedEvidence(own) } } : {}) };
}

/** W1-T5472 — `undefined` only when no reader is wired; a reader that throws reads "unreadable". */
function* readPlanTouchOrUnreadable(prUrl: string, deps: DirectMergePreflightDeps, headSha?: string): Steps<PlanTouch | undefined> {
  if (!deps.readPlanTouch) return undefined;
  try {
    return yield* step(() => deps.readPlanTouch!(prUrl, headSha));
  } catch (e) {
    // recorded via deps.say; "unreadable" takes the update path.
    deps.say(`automerge.plan_touch_unreadable (W1-T5472): ${String((e as Error)?.message ?? e)} — treated as plan-touching: ${prUrl}`);
    return "unreadable";
  }
}

/** W1-T9536 — a reader that throws reads as an error, which {@link mainChangedOwnFiles} refreshes on. */
function* readOwnFilesOrError(prUrl: string, deps: DirectMergePreflightDeps): Steps<OwnFilesReadings> {
  try {
    return yield* step(() => deps.readOwnFiles!(prUrl));
  } catch (e) {
    return { error: String((e as Error)?.message ?? e) };
  }
}

function judgeEvidence(judge: MergedRatchetJudgement | undefined): Pick<DirectMergePreflightEvidence, "ratchetJudge"> {
  return judge ? { ratchetJudge: judge } : {};
}

type RatchetCollision = { hold: ArmAttemptResult } | { judge?: MergedRatchetJudgement };

function* mergedBeforeUpdateSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  evidence: DirectMergePreflightEvidence,
  context: Pick<ArmAttemptResult, "error" | "rateLimit">,
): Steps<ArmAttemptResult | undefined> {
  let merged: boolean | undefined;
  try {
    merged = yield* step(() => deps.isMerged?.(prUrl));
  } catch (e) {
    const reason = String((e as Error)?.message ?? e);
    deps.say(`automerge.merge_state_unavailable (W1-T16173): ${reason} — merge unconfirmed: ${prUrl}`);
  }
  if (merged !== true) return undefined;
  deps.say(`automerge.direct_merged (W1-T16173): merged before the update: ${prUrl}`);
  return { outcome: "direct-merged", ...context, directMergePreflight: { ...evidence, mergedBeforeUpdate: true } };
}

/** W1-T9962 — before an arm or a merge-as-is: the ceilings counted on the merge into main's tip. A crossing or a stale
 *  lowering updates the branch once per (PR, head) (W1-T5921) instead. Clean, unread or unwired: the caller proceeds. */
function* ratchetCollisionSteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
  observedHead: string | undefined,
  baseEvidence: Partial<DirectMergePreflightEvidence> = {},
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
  prior?: MergedRatchetJudgement,
): Steps<RatchetCollision> {
  if (!deps.readMergedRatchets) return {};
  let judge = prior;
  if (judge === undefined) {
    try {
      judge = yield* step(() => deps.readMergedRatchets!(prUrl));
    } catch (e) {
      judge = judgeMergedRatchets({ error: String((e as Error)?.message ?? e) });
    }
  }
  if (!ratchetVerdictHolds(judge)) return { judge };
  const head = observedHead ?? judge.headSha;
  const evidence = { ...baseEvidence, ...(head !== undefined ? { priorHeadSha: head } : {}), reason: "ratchet_collision" as const, ratchetJudge: judge };
  const refusal = ratchetUpdateRefusal(judge, prUrl, head, prNumberFromRef(prUrl), deps.ledgerLines?.() ?? []);
  if (refusal !== undefined) {
    deps.say(refusal.say);
    return { hold: { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight: { ...evidence, ...refusal.evidence } } };
  }
  const moved = yield* movedHeadBeforeWriteSteps(prUrl, deps, context, "update");
  if (moved) return { hold: moved };
  let update: { ok: boolean; error?: string };
  try {
    update = deps.updateBranch ? yield* step(() => deps.updateBranch!(prUrl)) : { ok: false, error: "update-branch is not wired" };
  } catch (e) {
    update = { ok: false, error: String((e as Error)?.message ?? e) };
  }
  const directMergePreflight: DirectMergePreflightEvidence = { ...evidence, remedy: "update-branch", ...(update.error !== undefined ? { error: update.error } : {}) };
  if (!update.ok) {
    const merged = yield* mergedBeforeUpdateSteps(prUrl, deps, directMergePreflight, context);
    if (merged) return { hold: merged };
    deps.say(`automerge.direct_merge_update_failed (W1-T9962): ${judge.verdict} on main ${judge.mainSha ?? "unknown"}: ` +
      `${describeRatchetRows(judge)}; ${update.error ?? "update-branch returned ok=false"} — neither armed nor merged: ${prUrl}`);
    return { hold: { outcome: "direct-merge-update-failed", ...context, directMergePreflight } };
  }
  deps.say(`automerge.direct_merge_updated (W1-T9962): prior_head=${head ?? "unknown"} reason=ratchet_collision ` +
    `verdict=${judge.verdict} on main ${judge.mainSha ?? "unknown"}: ${describeRatchetRows(judge)} — updated once instead of arming or merging: ${prUrl}`);
  return { hold: { outcome: "direct-merge-updated", ...context, directMergePreflight } };
}

function gitStderrEvidence(readings: PlanMergeSafetyReadings | undefined): Pick<DirectMergePreflightEvidence, "gitStderr"> {
  const gitStderr = mergedTreeGitStderr(readings);
  return gitStderr === undefined ? {} : { gitStderr };
}

type OwnFilesBound = NonNullable<DirectMergePreflightEvidence["ownFilesRefreshBound"]>;
/** A passed check, and the refresh it spared: made after all when main moves before the write. */
interface CheckedMerge { judged: MergedHeadJudgement; refresh: Partial<DirectMergePreflightEvidence> }
type OwnFilesDecision = { proceed: true; bound?: OwnFilesBound; writeOnlyBaseline?: WriteOnlyBaselineJudgement; mergedHead?: CheckedMerge; unanswered?: MergedHeadJudgement } | { proceed: false; result: ArmAttemptResult };

function ownFilesPassedEvidence(
  own: Extract<OwnFilesDecision, { proceed: true }>,
): Pick<DirectMergePreflightEvidence, "ownFilesRefreshBound" | "writeOnlyBaseline" | "mergedHead"> {
  return { ...(own.bound ? { ownFilesRefreshBound: own.bound } : {}), ...(own.writeOnlyBaseline ? { writeOnlyBaseline: own.writeOnlyBaseline } : {}),
    ...(own.mergedHead ? { mergedHead: own.mergedHead.judged } : own.unanswered ? { mergedHead: own.unanswered } : {}) };
}

function ownFilesEvidence(
  own: NonNullable<ReturnType<typeof mainChangedOwnFiles>> | { cause: "new-rule"; files: string[] },
  prFiles?: readonly string[],
): Partial<DirectMergePreflightEvidence> {
  return { reason: "main_changed_own_files", ownFilesCause: own.cause, mainChangedOwnFiles: own.files,
    ...(own.cause === "overlap" && prFiles !== undefined ? { ownFiles: [...prFiles] } : {}) };
}

const FLEET_LEDGER_MISSING = "no sweep row in the local fleet ledger. The verdict is posted and the fleet will merge it";
/** The merge states in which GitHub merges a mergeable pull request now. */
const MERGES_NOW: ReadonlySet<string> = new Set(["clean", "unstable", "has_hooks"]);

/** W1-T18046: the first hold whose holder is still open. A PR merged outside the fleet gets its `pr.terminal` row only
 *  after a full sweep, so GitHub is asked first; an unread state keeps the hold. W1-T18576: a pull request that can
 *  merge now (`ready`) does not wait for a holder GitHub would not merge now. */
function* openOwnFilesHoldSteps(
  judge: (freeHolders: ReadonlySet<string>) => OwnFilesHoldVerdict,
  freeHolders: Set<string>,
  prUrl: string,
  deps: Partial<Pick<ArmDeps<true>, "isClosed" | "readMergeFacts">> & Pick<ArmDeps<true>, "say">,
  ready = false,
  passedOver: string[] = [],
): Steps<OwnFilesHoldVerdict> {
  for (;;) {
    const verdict = judge(freeHolders);
    const holder = verdict.heldBy?.prUrl;
    if (holder === undefined) return verdict;
    let free: string | undefined;
    try {
      if (yield* step(() => deps.isClosed?.(holder))) free = "is closed";
      else if (ready && deps.readMergeFacts) {
        const { mergeable, mergeableState } = yield* step(() => deps.readMergeFacts!(holder));
        // GitHub computes both fields late; only an answer it has settled on frees the files.
        if (mergeable === "CONFLICTING" || (mergeable === "MERGEABLE" && mergeableState !== undefined && mergeableState !== "unknown" &&
          !MERGES_NOW.has(mergeableState))) {
          free = `cannot merge now (${mergeableState ?? "conflict"})`;
          passedOver.push(holder);
        }
      }
    } catch (error) {
      const reason = String((error as Error)?.message ?? error);
      deps.say(`automerge.own_files_hold: the state of ${holder} is unread: ${reason} — keeping the hold: ${prUrl}`);
      return verdict;
    }
    if (free === undefined) return verdict;
    deps.say(`automerge.own_files_hold: ${holder} ${free}, so it holds nothing: ${prUrl}`);
    freeHolders.add(holder);
  }
}

type OwnFilesPassed = NonNullable<DirectMergePreflightEvidence["ownFilesPassedHolders"]>;

/** Read overlapping holds (W1-T18576). Reads this PR's own files only when a live hold exists. */
function* ownFilesHoldSteps(
  prUrl: string,
  deps: Partial<Pick<ArmDeps<true>, "ledgerLines" | "holdLedgerLines" | "readOwnFiles" | "requireSweepLedger" | "readMergeFacts" | "isClosed" |
    "checksGreenReviewed" | "readChecksGreenReviewed">> & Pick<ArmDeps<true>, "say">,
  priorHeadSha?: string,
): Steps<ArmAttemptResult | { passed: OwnFilesPassed } | undefined> {
  // The holder's own passing review decides, so another PR's rows must be here.
  const readHoldRows = deps.holdLedgerLines ?? deps.ledgerLines;
  if (!readHoldRows || (!deps.requireSweepLedger && !deps.readOwnFiles)) return undefined;
  const rows = readHoldRows();
  if (deps.requireSweepLedger && !rows.some(row => row.step === "sweep.disposed" || row.step === "sweep.summary")) {
    deps.say(`automerge.direct_merge_preflight_refused: ${FLEET_LEDGER_MISSING}: ${prUrl}`);
    return { outcome: "direct-merge-preflight-refused", directMergePreflight: {
      priorHeadSha, remedy: "retry-later", reason: "fleet_ledger_missing" } };
  }
  if (!deps.readOwnFiles) return undefined;
  const now = systemClock.now();
  if (ownFilesHoldFor(rows, prUrl, undefined, now).heldBy === undefined) return undefined;
  const readings = yield* readOwnFilesOrError(prUrl, deps);
  const prFiles = readings.error === undefined ? readings.prFiles : undefined;
  const freeHolders = new Set<string>();
  const passedOver: string[] = [];
  let verdict = yield* openOwnFilesHoldSteps(free => ownFilesHoldFor(rows, prUrl, prFiles, now, false, free), freeHolders, prUrl, deps);
  let heldBy = verdict.heldBy;
  if (heldBy === undefined) return undefined;
  const prior = priorReviewVerdictFromLedger(rows, "", prUrl);
  const override = prior?.capped && priorHeadSha ? cappedOverrideFromLedger(rows, "", priorHeadSha, prUrl) : undefined;
  let readinessError: string | undefined;
  if (prFiles !== undefined && priorHeadSha !== undefined && decideArmFromLedgerVerdict(prior, priorHeadSha, override).arm && deps.readMergeFacts) {
    try {
      const facts = yield* step(() => deps.readMergeFacts!(prUrl));
      const greenBlocked = facts.mergeable === "MERGEABLE" && facts.mergeableState === "blocked" &&
        (deps.checksGreenReviewed === true || (deps.readChecksGreenReviewed !== undefined &&
          (yield* step(() => deps.readChecksGreenReviewed!(prUrl, priorHeadSha))) === true));
      if (facts.mergeable === "MERGEABLE" && (greenBlocked || MERGES_NOW.has(facts.mergeableState ?? ""))) {
        const ready = yield* openOwnFilesHoldSteps(free => ownFilesHoldFor(readHoldRows(), prUrl, prFiles, systemClock.now(), true, free),
          freeHolders, prUrl, deps, true, passedOver);
        if (ready.heldBy === undefined) {
          const holders = [...(ready.passedHolders ?? []), ...passedOver];
          return holders.length === 0 ? undefined : { passed: { holders, timesPassedOver: 1 + Math.max(...holders.map((h) => timesPassedOver(readHoldRows(), h))) } };
        }
        verdict = ready;
        heldBy = ready.heldBy;
      }
    } catch (error) {
      const reason = String((error as Error)?.message ?? error);
      readinessError = reason;
      deps.say(`automerge.own_files_hold: merge readiness unread: ${reason} — keeping the hold: ${prUrl}`);
    }
  }
  deps.say(`automerge.direct_merge_preflight_refused: ${heldBy.prUrl} holds ${verdict.files.join(",")} since ` +
    `${heldBy.since} for its refreshed head (expires after ${verdict.expiryMs} ms, the measured lap quantile of ` +
    `${verdict.laps} laps) — waiting a later pass: ${prUrl}`);
  return { outcome: "direct-merge-preflight-refused", directMergePreflight: {
    ...(priorHeadSha !== undefined ? { priorHeadSha } : {}), remedy: "retry-later", reason: "own_files_held",
    ...(readinessError !== undefined ? { error: readinessError } : {}),
    ownFilesHeldBy: heldBy.prUrl, ownFilesHeldFiles: verdict.files } };
}

/** W1-T5748 — read the merge-safety inputs and this PR's earlier refreshes, then rule. Absent a reader the decision
 *  refreshes (W1-T5472). */
function* planMergeSafetySteps(
  prUrl: string,
  deps: DirectMergePreflightDeps,
): Steps<{ decision: ReturnType<typeof decidePlanPrMergeSafety>; readings: PlanMergeSafetyReadings | undefined }> {
  let readings: PlanMergeSafetyReadings | undefined;
  const read = deps.readPlanMergeSafety;
  if (read) {
    try {
      readings = yield* step(() => read(prUrl));
    } catch (e) {
      // the failure is the reading: an error, which refreshes and is named in the ledger row.
      readings = { error: String((e as Error)?.message ?? e) };
    }
  }
  return { decision: decidePlanPrMergeSafety({ readings, refreshes: planPrRefreshesFromLedger(deps.ledgerLines?.() ?? [], prUrl) }), readings };
}

/** W1-T1280 — TRUE only for HTTP 405, GitHub's refusal when it has not computed a PR's mergeability as
 *  definitely conflicting. */
export function mergeDirectRefusalMayBeUnsettled(stderrText: string): boolean {
  return /\bHTTP 405\b/.test(stderrText);
}

/** W1-T1280 — BACKSTOP (W1-T1266): the FIRST 405 plus up to this many re-reads. */
export const REST_MERGE_UNSETTLED_MAX_READS = 3;

/** W1-T1280 — the short interval between one `UNKNOWN` re-read and the next. */
export const REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS = 2_000;

/**
 * W1-T17874 — how often one arm attempt starts over after GitHub refuses the arm because main moved during the call.
 * BACKSTOP (W1-T1266), bound kind: calibrated — two retries at the interval above add seconds; a miss costs a later pass and often a new review.
 */
export const ARM_BASE_MOVED_MAX_RETRIES = 2;

class OperatorMergeHoldWriteRefused extends RmdError {
  constructor(message: string) {
    super("github", 1, message, { reason: "operator-merge-hold" });
  }
}

/** A final write fence, including callers that spent time reading security metadata. */
export function assertOperatorMergeUnheld(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say" | "ledgerLines">,
): void {
  const lines = deps.ledgerLines();
  const evidence = lines as { present?: boolean; torn?: number };
  if (evidence.present !== true || evidence.torn !== 0) {
    throw new Error("operator hold evidence is unavailable or torn — merge withheld");
  }
  if (operatorHoldRefusal(prUrl, { ...deps, ledgerLines: () => lines })) {
    throw new OperatorMergeHoldWriteRefused("operator merge hold stands — write withheld");
  }
}

function assertConfiguredMergeUnheld(prUrl: string, getConfig: typeof loadConfig): void {
  assertOperatorMergeUnheld(prUrl, {
    ledgerLines: () => readLedgerLines(ledgerPathFor(getConfig())), // ledger-read-intent: live
    say: (message) => console.log(message),
  });
}

function operatorHoldRefusal(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "ledgerLines">>,
): ArmAttemptResult | undefined {
  const holdLedgerLines = deps.ledgerLines?.();
  const prNumber = prNumberFromRef(prUrl);
  const hold = holdLedgerLines && prNumber !== undefined ? automergeHoldFromLedger(holdLedgerLines, prNumber) : undefined;
  if (!hold) return undefined;
  deps.say(
    `automerge.hold_refused (W1-T1000002): operator hold engaged by ${hold.by} (${hold.reason}) — ` +
      `arm withheld: ${prUrl}`,
  );
  return { outcome: "hold-refused" };
}

/** W1-T14902 (invariant an-unread-hold-holds): a PR whose named task awaits the operator, or whose hold could not be
 *  read, is neither armed nor merged. */
function* taskHoldRefusalSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "taskHold">>,
): Steps<ArmAttemptResult | undefined> {
  if (!deps.taskHold) {
    // Fail closed: a production arm with no reader wired never skips the check.
    if (!isRealArmDepsObject(deps) || isTestRunner()) return undefined;
    deps = { ...deps, taskHold: SYNC_ARM_TASK_HOLD };
  }
  let reading: TaskHoldReading;
  try {
    reading = yield* step(() => deps.taskHold!(prUrl));
  } catch (e) {
    reading = { outcome: "unread", taskId: "the named task", reason: String((e as Error)?.message ?? e) };
  }
  const refusal = taskHoldRefusal(reading);
  if (refusal === undefined) return undefined;
  deps.say(`automerge.task_hold_refused (W1-T14902): ${refusal} — no arm and no direct merge until the operator ` +
    `releases it: ${prUrl}`);
  return { outcome: "hold-refused", error: refusal };
}

/** W1-T14902 (round 10, C2): the holds read AGAIN at each write, after every step that awaited since the entry read:
 *  the task's own first, from a fresh read of the live PR so a trailer edited meanwhile is the one judged, then the
 *  operator's. */
function* holdsBeforeWriteSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "ledgerLines" | "taskHold" | "headSha">> & JudgedArm,
): Steps<ArmAttemptResult | undefined> {
  return (yield* taskHoldRefusalSteps(prUrl, deps)) ?? operatorHoldRefusal(prUrl, deps) ?? (yield* movedHeadBeforeWriteSteps(prUrl, deps));
}

/** W1-T16320 — the live head, asked of GitHub rather than a saved copy, must still be the judged one at every
 *  admission, branch update and write. */
function* movedHeadBeforeWriteSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "headSha">> & JudgedArm,
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
  before: "merge" | "update" = "merge",
): Steps<ArmAttemptResult | undefined> {
  const { judgedHead } = deps;
  if (judgedHead === undefined || !deps.headSha) return undefined;
  let live: string;
  try {
    live = yield* step(() => deps.headSha!(prUrl, ASK_GITHUB));
  } catch (e) {
    const error = String((e as Error)?.message ?? e);
    deps.say(`automerge.direct_merge_preflight_head_unavailable (W1-T16320): ${error} — nothing armed or merged: ${prUrl}`);
    return { outcome: "direct-merge-preflight-refused", ...context, directMergePreflight: { priorHeadSha: judgedHead, remedy: "retry-later", error } };
  }
  return live === judgedHead ? undefined : headMovedRefusal(prUrl, deps, judgedHead, live, before, context).result;
}

/** W1-T14902: the production reading — the task the live PR names, from one broker-revalidated read at act time: a
 *  cached body would miss a trailer just edited to a held task. */
export async function readPullRequestTaskHold(
  prUrl: string,
  loadConfigImpl: typeof loadConfig = loadConfig,
  readBody: PullRowRead = freshPullRowRead,
  sources: Omit<TaskDispatchHoldSources, "stateDir" | "headRefName" | "repository"> = {},
  planOnlyFiling?: PlanOnlyFilingRead,
): Promise<TaskHoldReading> {
  const stateDir = join(loadConfigImpl().root, "state");
  // A trailerless run-branch PR is classified as the board classifies it (W1-T14902 round 10, C3).
  return (await readPullRequestNamedTaskHold(prUrl, { ...sources, stateDir }, readBody,
    planOnlyFiling ?? boardPlanOnlyFiling(stateDir, planFilingFromChangedFiles))).reading;
}

export function attemptArm(
  prUrl: string,
  deps: Pick<ArmDeps<false>, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps<false>, "headSha" | "ledgerLines" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "armStanding" | "sleepSync" | "mergeQueue" | "enqueue" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">>,
  priorHeadSha?: string,
  // W1-T3551: `OpenPrView.isDraft`, POSITIVE match only. Both {@link armAutoMergeDetailed} and
  // {@link armAutoMergeAtOpen} route through here: gate WHERE ARMS ORIGINATE, not at every call site.
  isDraft?: boolean,
): ArmAttemptResult {
  return runStepsSync(attemptArmNamingPassedSteps(prUrl, deps, priorHeadSha, isDraft));
}

/** W1-T5284/W1-T5741 — {@link attemptArm} under the async driver: the SAME steps, outcomes and `say` lines. */
export function attemptArmAsync(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "judgeWriteOnlyBaseline" | "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi" | "checksGreenReviewed" | "readChecksGreenReviewed" | "armStanding" | "sleep" | "mergeQueue" | "enqueue" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">>,
  priorHeadSha?: string,
  isDraft?: boolean,
): Promise<ArmAttemptResult> {
  return runStepsAsync(attemptArmNamingPassedSteps(prUrl, deps, priorHeadSha, isDraft));
}

type OwnFilesPassContext = { passed?: OwnFilesPassed };

function* attemptArmNamingPassedSteps(
  prUrl: string, deps: Parameters<typeof attemptArmSteps>[1], priorHeadSha?: string, isDraft?: boolean,
): Steps<ArmAttemptResult> {
  const context: OwnFilesPassContext = {};
  const result = yield* attemptArmSteps(prUrl, deps, context, priorHeadSha, isDraft);
  if (context.passed === undefined || !armOutcomeArmed(result.outcome)) return result;
  return { ...result, directMergePreflight: { remedy: result.outcome === "armed" ? "arm" : "direct-merge", ...result.directMergePreflight,
    ownFilesPassedHolders: context.passed } };
}

function* attemptArmSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "requireSweepLedger" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "judgeWriteOnlyBaseline" | "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi" | "armStanding" | "checksGreenReviewed" | "readChecksGreenReviewed" | "sleep" | "sleepSync" | "mergeQueue" | "enqueue" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">> & JudgedArm,
  passContext: OwnFilesPassContext,
  priorHeadSha?: string,
  isDraft?: boolean,
  baseMovedRetries = 0,
): Steps<ArmAttemptResult> {
  deps = withSubmittedMark(deps);
  // SHADOW (W1-T13698): checked before everything, the draft read included — every arm and direct-merge write below
  // sits behind this.
  const shadowRefused = yield* shadowInstanceRefusalSteps(prUrl, deps);
  if (shadowRefused) return shadowRefused;
  // DRAFT (W1-T3551): checked before the ledger-hold read, so a draft never depends on ledger I/O to stay unarmed.
  if (isDraft === true) {
    deps.say(
      `automerge.draft_refused (W1-T3551): pull request is a draft — GitHub refuses auto-merge on ` +
        `a draft; held until marked ready for review: ${prUrl}`,
    );
    return { outcome: "draft-refused" };
  }
  // W1-T14902: the task's own hold first, so its refusal names dispatch_hold even under a standing operator hold.
  const taskHeld = yield* taskHoldRefusalSteps(prUrl, deps);
  if (taskHeld) return taskHeld;
  const heldAtEntry = operatorHoldRefusal(prUrl, deps);
  if (heldAtEntry) return heldAtEntry;
  if (deps.stackPrerequisite) {
    let stack: StackPrerequisiteCheck;
    try {
      stack = yield* step(() => deps.stackPrerequisite!(prUrl));
    } catch (e) {
      // Do not erase a failed prerequisite read into permission to arm.
      stack = {
        state: "unreadable",
        parentNumbers: [],
        detail: `stack prerequisite read threw: ${String((e as Error)?.message ?? e)}`,
      };
    }
    if (stack.state !== "unstacked" && stack.state !== "ready") {
      const detail = stack.detail ?? `stack prerequisite state was ${stack.state}`;
      deps.say(`automerge.stack_parent_refused (W1-T4581): ${detail} — arm withheld: ${prUrl}`);
      return { outcome: "stack-parent-refused", error: detail };
    }
  }
  // W1-T15506: an undeclared stack is refused like a declared one: its squash would ship another open PR's unreviewed
  // commits (#21398 carried #21397's into main).
  const sharedRefusal = yield* sharedCommitsRefusalSteps(prUrl, deps);
  if (sharedRefusal) return sharedRefusal;
  // Before every arm, enqueue and merge below: a closing keyword naming another open PR would close it. A body that
  // cannot be read or rewritten withholds the arm until the next pass.
  if (deps.closingReferences) {
    let guard: ClosingReferenceGuardResult;
    try {
      guard = yield* step(() => deps.closingReferences!(prUrl));
    } catch (e) {
      // A guard that threw proves nothing about the body, so it withholds the arm.
      guard = { state: "failed", defused: [], detail: `closing-reference guard threw: ${String((e as Error)?.message ?? e)}` };
    }
    if (guard.state === "failed") {
      const detail = guard.detail ?? "the closing-reference guard failed";
      deps.say(
        `automerge.closing_reference_refused: ${detail} — merging could close an open pull request this body names; ` +
          `arm withheld: ${prUrl}`,
      );
      return { outcome: "arm-error-ignored", error: detail };
    }
    if (guard.state === "defused") {
      deps.say(
        `automerge.closing_reference_defused: rewrote ${guard.defused.map((d) => `"${d.reference}"`).join(", ")} so ` +
          `merging never closes ${guard.defused.map((d) => d.url).join(", ")}: ${prUrl}`,
      );
    }
  }
  // Before every arm, enqueue and merge below: another passed PR's refreshed head holds the files they share.
  const ownFilesHeld = yield* ownFilesHoldSteps(prUrl, deps, priorHeadSha);
  if (ownFilesHeld && "outcome" in ownFilesHeld) return ownFilesHeld;
  if (ownFilesHeld) passContext.passed = ownFilesHeld.passed;
  if (yield* step(() => deps.mergeQueue?.(prUrl))) return yield* attemptQueueArmSteps(prUrl, deps, priorHeadSha);
  // W1-T5615: A PLAN PR IS NEVER ARMED. GitHub merges an armed PR the moment its checks go green, behind or not, and
  // those checks linted a plan that may not be the one landing (#8996, #8997). The direct path updates a behind plan
  // PR first (W1-T5472). An arm GitHub already holds drains under the old rule.
  const planTouch = deps.armStanding ? undefined : yield* readPlanTouchOrUnreadable(prUrl, deps, priorHeadSha);
  if (planTouch === "touched" || planTouch === "unreadable") return yield* attemptPlanPrMergeSteps(prUrl, deps, planTouch, priorHeadSha);
  // W1-T9962: an armed PR merges behind or not, so its ceilings are counted on the merge into main's tip first.
  const judged = yield* ratchetCollisionSteps(prUrl, deps, priorHeadSha);
  if ("hold" in judged) return judged.hold;
  let preArm: PreArmReading | undefined;
  let armEvidence: DirectMergePreflightEvidence | undefined;
  if (!deps.armStanding) {
    const own = yield* ownFilesBeforeArmSteps(prUrl, deps, priorHeadSha);
    if (!own.proceed) return own.result;
    preArm = own.reading;
    armEvidence = own.evidence;
    // Merged now, never armed: an arm would land on a later main than the one just checked.
    const checked = own.checked;
    if (checked) return yield* admittedDirectMergeSteps(prUrl, priorHeadSha, deps, () => mergeDirectAfterPreflightSteps(prUrl, deps, own.evidence, checked));
  }
  try {
    yield* step(() => deps.contributorAdmission?.(prUrl, priorHeadSha));
    const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
    if (heldBeforeWrite) return heldBeforeWrite;
    yield* step(() => deps.armAuto(prUrl, priorHeadSha));
    // `gh pr merge --auto` merges an already mergeable PR at once, and exits 0 as it does for an arm (cli/cli v2.63.2
    // merge.go, isImmediatelyMergeable). Read which it was, so the merge is recorded now.
    const outcome = (yield* mergedByArmSteps(prUrl, deps)) ? "direct-merged" : "armed";
    return { outcome, ...(judged.judge ? { ratchetJudge: judged.judge } : {}), ...(armEvidence ? { directMergePreflight: armEvidence } : {}) };
  } catch (e) {
    if (e instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
    const msg = String((e as { stderr?: unknown })?.stderr ?? (e as Error)?.message ?? e);
    // W1-T17874: another merge landing during the call refuses this one with "try the merge again". A later pass can find
    // the pass expired, so the attempt starts over here, and every hold, ceiling and own-file check runs again.
    if (deps.readMergeFacts && mergeDirectRefusalIsBaseModified(msg)) {
      let merged: boolean | "unread" | undefined;
      try {
        merged = yield* step(() => deps.isMerged?.(prUrl));
      } catch (readError) {
        // Carried, not erased: an unread merge state tries nothing more in this pass.
        merged = "unread";
        deps.say(`automerge.merge_state_unavailable (W1-T17874): ${String((readError as Error)?.message ?? readError)}: ${prUrl}`);
      }
      if (merged === true) {
        deps.say(`automerge.direct_merged (W1-T17874): merged although GitHub refused the call: ${prUrl}`);
        return { outcome: "direct-merged", ...(armEvidence ? { directMergePreflight: armEvidence } : {}) };
      }
      if (merged !== "unread" && baseMovedRetries < ARM_BASE_MOVED_MAX_RETRIES) {
        deps.say(`automerge.arm_base_moved_retry (W1-T17874): main moved during the merge; retry ` +
          `${baseMovedRetries + 1}/${ARM_BASE_MOVED_MAX_RETRIES} starts over with every check: ${prUrl}`);
        yield* step(() => (deps.sleep ?? deps.sleepSync)?.(REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS));
        // Main moved, so a saved distance from main is wrong: every read of these facts asks GitHub again.
        const readMergeFacts = deps.readMergeFacts;
        const again = { ...deps, readMergeFacts: (url: string, opts?: { fresh?: true }) => readMergeFacts(url, url === prUrl ? ASK_GITHUB : opts) };
        return yield* attemptArmSteps(prUrl, again, passContext, priorHeadSha, isDraft, baseMovedRetries + 1);
      }
    }
    // GitHub REFUSES to enable auto-merge on an ALREADY-mergeable PR ("Pull request is in clean
    // status"), so the fallback below completes the merge outright.
    if (armFailureAction(msg) === "direct-merge") {
      return yield* admittedDirectMergeSteps(prUrl, priorHeadSha, deps, function* () {
        const preflight = yield* directMergePreflightSteps(prUrl, deps, priorHeadSha, {}, judged.judge);
        if (!preflight.proceed) return preflight.result;
        return yield* mergeDirectAfterPreflightSteps(prUrl, deps, preflight.evidence, preflight.checked);
      });
    }
    // W1-T1255: THE QUOTA FALLBACK. `armFailureIsRateLimited` (W1-T1235) is the ONLY trigger, never
    // `armFailureAction`'s wider `"transient"`, which also matches an ordinary network blip.
    const quota = armFailureIsRateLimited(msg) ? ghRateLimitRefusalUnknown("gh pr merge --auto") : undefined;
    if (quota) {
      deps.say(
        `automerge.rate_limit_refused (W1-T1235): GitHub rate-limit budget exhausted (bucket: ` +
          `${quota.bucket}, resets: ${quota.resetsAt}) — ${msg} — ${prUrl}`,
      );
      return yield* admittedDirectMergeSteps(prUrl, priorHeadSha, deps, function* () {
      // W1-T16152: on an exhausted quota, the facts the pre-arm rule just read are not spent twice.
      const preflight = yield* directMergePreflightSteps(prUrl, deps, priorHeadSha, { error: msg, rateLimit: quota }, judged.judge, 0, preArm);
      if (!preflight.proceed) return preflight.result;
      try {
        yield* step(() => deps.contributorAdmission?.(prUrl, priorHeadSha));
        const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
        if (heldBeforeWrite) return heldBeforeWrite;
        yield* step(() => deps.mergeDirect(prUrl, preflight.evidence?.priorHeadSha));
        deps.say(`automerge.rate_limited_rest_merge (W1-T1255; arm refused on quota, PR already green): ${prUrl}`);
        return { outcome: "direct-merged", error: msg, rateLimit: quota, directMergePreflight: preflight.evidence };
      } catch (e3) {
        if (e3 instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
        let msg3 = String((e3 as { stderr?: unknown })?.stderr ?? (e3 as Error)?.message ?? e3);
        if (yield* step(() => deps.isMerged?.(prUrl))) {
          deps.say(`automerge.rate_limited_rest_merge (merge landed; a post-merge step failed: ${msg3}): ${prUrl}`);
          return { outcome: "direct-merged", error: msg, rateLimit: quota, directMergePreflight: preflight.evidence };
        }
        // W1-T1280: THE RETRY. Absent the OPTIONAL `deps.readMergeFacts`, the refusal below stands.
        if (deps.readMergeFacts && mergeDirectRefusalMayBeUnsettled(msg3)) {
          for (let read = 1; read <= REST_MERGE_UNSETTLED_MAX_READS; read++) {
            const facts = yield* step(() => deps.readMergeFacts!(prUrl, ASK_GITHUB));
            if (facts.mergeable === "CONFLICTING") {
              deps.say(
                `automerge.rate_limited_rest_merge_conflict (W1-T1280): mergeFactsFromRest settled ` +
                  `CONFLICTING on read ${read}/${REST_MERGE_UNSETTLED_MAX_READS} — ${prUrl}`,
              );
              break;
            }
            if (facts.mergeable === "MERGEABLE") {
              deps.say(
                `automerge.rate_limited_rest_merge_retry (W1-T1280): mergeFactsFromRest settled ` +
                  `MERGEABLE on read ${read}/${REST_MERGE_UNSETTLED_MAX_READS} — retrying: ${prUrl}`,
              );
              const retryPreflight = yield* directMergePreflightSteps(prUrl, deps, priorHeadSha, {
                error: msg,
                rateLimit: quota,
              });
              if (!retryPreflight.proceed) return retryPreflight.result;
              try {
                yield* step(() => deps.contributorAdmission?.(prUrl, priorHeadSha));
                const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
                if (heldBeforeWrite) return heldBeforeWrite;
                yield* step(() => deps.mergeDirect(prUrl, retryPreflight.evidence?.priorHeadSha));
                deps.say(
                  `automerge.rate_limited_rest_merge (W1-T1255; settled mergeable on retry ${read}): ${prUrl}`,
                );
                return {
                  outcome: "direct-merged",
                  error: msg,
                  rateLimit: quota,
                  directMergePreflight: retryPreflight.evidence,
                };
              } catch (e4) {
                if (e4 instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
                msg3 = String((e4 as { stderr?: unknown })?.stderr ?? (e4 as Error)?.message ?? e4);
                if (yield* step(() => deps.isMerged?.(prUrl))) {
                  deps.say(
                    `automerge.rate_limited_rest_merge (merge landed; a post-merge step failed: ${msg3}): ${prUrl}`,
                  );
                  return {
                    outcome: "direct-merged",
                    error: msg,
                    rateLimit: quota,
                    directMergePreflight: retryPreflight.evidence,
                  };
                }
              }
              break; // ONE retry attempt once settled MERGEABLE (design note ii) — never a second.
            }
            if (read < REST_MERGE_UNSETTLED_MAX_READS) {
              yield* step(() => (deps.sleep ?? deps.sleepSync)?.(REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS));
            }
          }
        }
        deps.say(`automerge.rate_limited_rest_merge_refused (W1-T1255): ${msg3} — ${prUrl}`);
      }
      return { outcome: "arm-error-ignored", error: msg, rateLimit: quota };
      }, { error: msg, rateLimit: quota });
    }
    deps.say(`automerge.arm_error_ignored (W1-T1079, ${armFailureAction(msg)}): ${msg} — ${prUrl}`);
    return { outcome: "arm-error-ignored", error: msg };
  }
}

/**
 * W1-T11503 — A DIRECT MERGE IS OWNED BY ITSELF, NOT BY THE SWEEP THAT STARTED IT. The daemon abandons a sweep at a
 * learned wall-clock, which hid a merge still in its preflight or write from the restart drain (PR 16944). So every
 * direct merge registers here at admission and stays registered until its own steps settle, whatever a wrapper around
 * it does. The restart drain reads {@link directMergeOperationsInFlight}.
 */
export type DirectMergePhase = "preflight" | "write-submitted";

export interface DirectMergeOperation {
  prUrl: string;
  prNumber?: number;
  headSha?: string;
  phase: DirectMergePhase;
  admittedAtMs: number;
  /** Settles when the operation's own steps end, whatever the outcome; never rejects. */
  settled: Promise<void>;
}

interface RegisteredDirectMerge extends DirectMergeOperation {
  settle: () => void;
  cancelRequested?: true;
}

const directMergeOperations = new Map<Promise<void>, RegisteredDirectMerge>();
let directMergeAdmissionsClosedBy: string | undefined;

/** Close NEW direct-merge admissions. An operation already admitted is untouched. */
export function closeDirectMergeAdmissions(reason: string): void {
  directMergeAdmissionsClosedBy ??= reason;
}

/** Reopen admissions once a latched restart is no longer pending. */
export function openDirectMergeAdmissions(): void {
  directMergeAdmissionsClosedBy = undefined;
}
registerProcessExitLatch("direct-merge-admissions", openDirectMergeAdmissions); // W1-T13363

export function directMergeOperationsInFlight(): DirectMergeOperation[] {
  return [...directMergeOperations.values()].map(({ settle: _settle, cancelRequested: _cancel, ...operation }) => operation);
}

/** Ask every operation, or only those in `only`, that has NOT yet submitted its write to refuse at the write. */
export function cancelUnsubmittedDirectMerges(only?: readonly DirectMergeOperation[]): number {
  let asked = 0;
  for (const operation of directMergeOperations.values()) {
    if (operation.phase !== "preflight" || (only && !only.some(({ settled }) => settled === operation.settled))) continue;
    operation.cancelRequested = true;
    asked++;
  }
  return asked;
}

/** Wait, bounded, for the direct merges in flight NOW. Returns the operations still unresolved at the bound — a
 *  `write-submitted` one is an UNKNOWN write: the caller reports it so and never calls the drain complete. */
export async function drainDirectMergeOperations(opts: {
  boundMs: number; onWait?: (operation: DirectMergeOperation) => void;
}): Promise<DirectMergeOperation[]> {
  const running = [...directMergeOperations.keys()];
  for (const work of running) opts.onWait?.(directMergeView(directMergeOperations.get(work)!));
  if (running.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.max(0, opts.boundMs)); });
  try {
    await Promise.race([Promise.all(running), bound]);
  } finally {
    clearTimeout(timer);
  }
  return running.filter((work) => directMergeOperations.has(work)).map((work) => directMergeView(directMergeOperations.get(work)!));
}

function directMergeView({ settle: _settle, cancelRequested: _cancel, ...operation }: RegisteredDirectMerge): DirectMergeOperation {
  return operation;
}

/** Admit one direct merge, or name why not: the latch is closed, or this PR already has an unsettled one. */
function admitDirectMerge(prUrl: string, headSha: string | undefined):
  { operation: RegisteredDirectMerge } | { refused: "freshness_latch" | "direct_merge_in_flight" } {
  if (directMergeAdmissionsClosedBy !== undefined) return { refused: "freshness_latch" };
  for (const operation of directMergeOperations.values()) if (operation.prUrl === prUrl) return { refused: "direct_merge_in_flight" };
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => { settle = resolve; });
  const operation: RegisteredDirectMerge = { prUrl, phase: "preflight", admittedAtMs: systemClock.now(), settled, settle,
    ...(mergeTargetFromPrUrl(prUrl) ? { prNumber: mergeTargetFromPrUrl(prUrl)!.prNumber } : {}),
    ...(headSha === undefined ? {} : { headSha }) };
  directMergeOperations.set(settled, operation);
  return { operation };
}

/** Run `body` as an admitted direct merge, registered until `body` ends in ANY way (the `finally` is the settlement).
 *  The settlement is said, so the ledger carries it. */
function* admittedDirectMergeSteps(
  prUrl: string,
  priorHeadSha: string | undefined,
  deps: Pick<ArmDeps<true>, "say"> & Partial<Pick<ArmDeps<true>, "headSha">> & JudgedArm,
  body: () => Steps<ArmAttemptResult>,
  context: Pick<ArmAttemptResult, "error" | "rateLimit"> = {},
): Steps<ArmAttemptResult> {
  // W1-T16320: before admission, so checks read at the judged head never admit a merge of a head pushed since.
  const moved = yield* movedHeadBeforeWriteSteps(prUrl, deps, context);
  if (moved) return moved;
  const admission = admitDirectMerge(prUrl, priorHeadSha);
  if ("refused" in admission) {
    deps.say(`automerge.direct_merge_admission_refused (W1-T11503): ${admission.refused === "freshness_latch"
      ? `a freshness restart is latched (${directMergeAdmissionsClosedBy}); no new merge is admitted`
      : "a direct merge of this pull request is already in flight and unsettled"} — left for a later pass: ${prUrl}`);
    return { outcome: "direct-merge-preflight-refused",
      directMergePreflight: { ...(priorHeadSha === undefined ? {} : { priorHeadSha }), remedy: "retry-later", reason: admission.refused } };
  }
  const { operation } = admission;
  let settledAs = "threw";
  try {
    const result = yield* body();
    settledAs = result.outcome;
    return result;
  } finally {
    directMergeOperations.delete(operation.settled);
    deps.say(`automerge.direct_merge_settled (W1-T11503): phase=${operation.phase} outcome=${settledAs} ` +
      `head=${operation.headSha ?? "unknown"}: ${prUrl}`);
    operation.settle();
  }
}

/** `deps` whose `mergeDirect` first marks the PR's operation `write-submitted` — or refuses AT the write when the drain
 *  asked it to cancel, so a cancelled preflight can never become a late merge. */
function withSubmittedMark<D extends Pick<ArmDeps<true>, "mergeDirect">>(deps: D): D {
  return { ...deps, mergeDirect: (prUrl: string, expectedHead?: string) => {
    for (const operation of directMergeOperations.values()) {
      if (operation.prUrl !== prUrl) continue;
      if (operation.cancelRequested && operation.phase === "preflight") {
        throw new Error("W1-T11503: direct merge cancelled before its write was submitted (restart drain bound)");
      }
      operation.phase = "write-submitted";
    }
    return expectedHead === undefined ? deps.mergeDirect(prUrl) : deps.mergeDirect(prUrl, expectedHead);
  } };
}

/** W1-T11259 — the 405 GitHub returns when the base moved between its mergeability read and the merge. */
export function mergeDirectRefusalIsBaseModified(stderrText: string): boolean {
  return /Base branch was modified/.test(stderrText);
}

/** W1-T11259 — the refusal GitHub returns while a required check has not yet reported on the head. */
export function mergeDirectRefusalIsCheckExpected(stderrText: string): boolean {
  return /Required status check ".*" is expected/.test(stderrText);
}

/** W1-T17930 — GitHub pins a merge to a head and never to a base, so main's tip is read again just before the write. */
function* mergedHeadMovedSteps(prUrl: string, deps: DirectMergePreflightDeps, judged: MergedHeadJudgement): Steps<MergedHeadMove | undefined> {
  if (!deps.mergedHeadMoved) return { reason: "main's tip cannot be read again before the merge", again: false };
  try {
    return yield* step(() => deps.mergedHeadMoved!(prUrl, judged));
  } catch (e) {
    // Reason: an unread main may have moved, so the pass no longer counts.
    return { reason: `main's tip was not read again: ${String((e as Error)?.message ?? e)}`, again: false };
  }
}

/** The REST merge once {@link directMergePreflight} has let it through. */
function* mergeDirectAfterPreflightSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "mergeDirect" | "isMerged" | "say" | "contributorAdmission"> & DirectMergePreflightDeps &
    Partial<Pick<ArmDeps<true>, "taskHold">>,
  evidence: DirectMergePreflightEvidence | undefined,
  checked?: CheckedMerge,
): Steps<ArmAttemptResult> {
  try {
    yield* step(() => deps.contributorAdmission?.(prUrl));
    const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
    if (heldBeforeWrite) return heldBeforeWrite;
    if (checked) {
      const moved = yield* mergedHeadMovedSteps(prUrl, deps, checked.judged);
      if (moved !== undefined) {
        const outran = { ...checked.refresh, mergedHead: outranJudgement(checked.judged, moved) };
        if (moved.again) {
          deps.say(`automerge.direct_merge_preflight_refused (W1-T18112): ${moved.reason} — not updated, the check is asked again on a later pass: ${prUrl}`);
          return { outcome: "direct-merge-preflight-refused",
            directMergePreflight: { ...evidence, ...outran, reason: "merged_head_check_running", remedy: "retry-later" } };
        }
        const late = yield* updateBehindBranchSteps(prUrl, deps, evidence ?? {}, outran, {});
        return late.proceed ? { outcome: "direct-merge-preflight-refused" } : late.result;
      }
    }
    yield* step(() => deps.mergeDirect(prUrl, checked?.judged.headSha ?? evidence?.priorHeadSha));
    deps.say(`automerge.clean_status_direct_merge (already green — merged now): ${prUrl}`);
    return { outcome: "direct-merged", directMergePreflight: evidence };
  } catch (e2) {
    if (e2 instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
    let msg2 = String((e2 as { stderr?: unknown })?.stderr ?? (e2 as Error)?.message ?? e2);
    // W1-T1050: a merge that landed must never be reported as a failed one.
    if (yield* step(() => deps.isMerged?.(prUrl))) {
      deps.say(`automerge.clean_status_direct_merge (merge landed; a post-merge step failed: ${msg2}): ${prUrl}`);
      return { outcome: "direct-merged", directMergePreflight: evidence };
    }
    let finalEvidence = evidence;
    // W1-T11259: GitHub refused because the base moved. That is W1-T1280's unsettled refusal, so it gets W1-T1280's
    // bounded loop: re-read, re-run the preflight on MERGEABLE, and retry the write once.
    if (deps.readMergeFacts && mergeDirectRefusalIsBaseModified(msg2)) {
      for (let read = 1; read <= REST_MERGE_UNSETTLED_MAX_READS; read++) {
        const facts = yield* step(() => deps.readMergeFacts!(prUrl, ASK_GITHUB));
        if (facts.mergeable === "CONFLICTING") {
          deps.say(
            `automerge.clean_status_direct_merge_conflict (W1-T11259): settled CONFLICTING on read ` +
              `${read}/${REST_MERGE_UNSETTLED_MAX_READS} — ${prUrl}`,
          );
          break;
        }
        if (facts.mergeable === "MERGEABLE") {
          deps.say(
            `automerge.clean_status_direct_merge_retry (W1-T11259): base branch was modified; settled MERGEABLE ` +
              `on read ${read}/${REST_MERGE_UNSETTLED_MAX_READS} — retrying: ${prUrl}`,
          );
          const retryPreflight = yield* directMergePreflightSteps(prUrl, deps, evidence?.priorHeadSha, { error: msg2 });
          if (!retryPreflight.proceed) return retryPreflight.result;
          finalEvidence = retryPreflight.evidence;
          try {
            yield* step(() => deps.contributorAdmission?.(prUrl, evidence?.priorHeadSha));
            const heldBeforeRetry = yield* holdsBeforeWriteSteps(prUrl, deps);
            if (heldBeforeRetry) return heldBeforeRetry;
            yield* step(() => deps.mergeDirect(prUrl, finalEvidence?.priorHeadSha));
            deps.say(`automerge.clean_status_direct_merge (W1-T11259; merged on retry ${read}): ${prUrl}`);
            return { outcome: "direct-merged", directMergePreflight: finalEvidence };
          } catch (e4) {
            if (e4 instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
            msg2 = String((e4 as { stderr?: unknown })?.stderr ?? (e4 as Error)?.message ?? e4);
            if (yield* step(() => deps.isMerged?.(prUrl))) {
              deps.say(`automerge.clean_status_direct_merge (merge landed; a post-merge step failed: ${msg2}): ${prUrl}`);
              return { outcome: "direct-merged", directMergePreflight: finalEvidence };
            }
          }
          break; // ONE retry once settled MERGEABLE, as W1-T1280 — never a second.
        }
        if (read < REST_MERGE_UNSETTLED_MAX_READS) {
          yield* step(() => (deps.sleep ?? deps.sleepSync)?.(REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS));
        }
      }
    }
    // W1-T11259: "ci-gate is expected" means a required check has not reported on this head yet. Hold it
    // (mergeable_state blocked) so W1-T9212's checks-green re-evaluation merges it once the check reports.
    if (mergeDirectRefusalIsCheckExpected(msg2)) {
      deps.say(`automerge.clean_status_direct_merge_held (W1-T11259): ${msg2} — held for the next checks-green pass: ${prUrl}`);
      return {
        outcome: "plan-pr-held",
        error: msg2,
        directMergePreflight: { ...finalEvidence, remedy: "retry-later", mergeableState: "blocked" },
      };
    }
    deps.say(`automerge.direct_merge_failed: ${msg2} — ${prUrl}`);
    // W1-T8620: GitHub's refusal text rides the result into the ledger rows.
    return { outcome: "direct-merge-failed", error: msg2, directMergePreflight: finalEvidence };
  }
}

/** W1-T9212 — the row a re-evaluated held plan PR writes: trigger, wait since the hold, arm outcome. */
export const PLAN_PR_REEVALUATED_STEP = "sweep.plan_pr_reevaluated";

/** W1-T9212 — what let a held plan PR be re-evaluated: its checks turned green, or GitHub settled `unknown`. */
export type PlanPrReevaluationTrigger = "checks-green" | "mergeability-settled";

export interface HeldPlanPr {
  /** The FIRST `automerge.plan_pr_held` at this head: the wait is measured from here. */
  heldAtMs: number;
  trigger: PlanPrReevaluationTrigger;
}

/**
 * W1-T9212 — is this plan PR held at its current head, and on what? PURE over ledger rows. A hold on `blocked` waits
 * for required checks (`checks-green`); one on `unknown` waits for GitHub's computation (`mergeability-settled`). A
 * conflicting or unreadable hold is neither. Rows naming another head are ignored; a row naming none is accepted.
 */
export function heldPlanPrFromLedger(
  rows: ReadonlyArray<Record<string, unknown>>,
  pr: { prNumber: number; prUrl: string; headSha: string },
): HeldPlanPr | undefined {
  let heldAtMs: number | undefined;
  let latestAt = -Infinity;
  let latest: Record<string, unknown> | undefined;
  for (const row of rows) {
    // The review caller also records this outcome on its primary arm row, so require the full
    // current-head plan identity before replaying that shape.
    const reviewHold = row.step === "automerge.arm_skipped" && row.outcome === "plan-pr-held" &&
      row.plan_touch === "touched" && row.head_sha === pr.headSha &&
      row.pr_number === pr.prNumber && row.pr_url === pr.prUrl;
    if ((row.step !== "automerge.plan_pr_held" && !reviewHold) || typeof row.ts !== "string") continue;
    if (row.pr_url !== pr.prUrl && row.pr_number !== pr.prNumber) continue;
    const head = row.head_sha ?? row.prior_head_sha;
    if (typeof head === "string" && head !== pr.headSha) continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    heldAtMs = heldAtMs === undefined ? at : Math.min(heldAtMs, at);
    if (at >= latestAt) {
      latestAt = at;
      latest = row;
    }
  }
  if (heldAtMs === undefined || latest === undefined) return undefined;
  if (latest.remedy === "mergeability-unknown" || latest.mergeable_state === "unknown") {
    return { heldAtMs, trigger: "mergeability-settled" };
  }
  if (latest.mergeable_state === "blocked") return { heldAtMs, trigger: "checks-green" };
  return undefined;
}

/** BACKSTOP: re-read only while GitHub has not computed plan-PR mergeability. */
export const PLAN_PR_UNKNOWN_MAX_REREADS = 3;

/** Nearest-rank p90 of observed plan-PR settle times; absence keeps the existing retries. */
export function measuredPlanPrSettleWait(ledgerLines: ReadonlyArray<Record<string, unknown>>): number | undefined {
  const samples = ledgerLines.filter((row) => row.step === "automerge.plan_pr_mergeability_settled")
    .map((row) => row.settle_ms)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms >= 0)
    .sort((a, b) => a - b);
  return samples[Math.ceil(samples.length * 0.9) - 1];
}

/** BACKSTOP: a head still unknown after ten minutes needs an operator, not another silent hold. */
export const PLAN_PR_UNKNOWN_HOLD_BOUND_MS = 10 * 60_000;

function planPrMergeabilityUnknown(facts: ArmMergeFacts): boolean {
  return facts.mergeableState === "unknown" || facts.mergeable === "UNKNOWN";
}

function planPrUnknownElapsedMs(rows: ReadonlyArray<Record<string, unknown>>, prUrl: string, head: string, now: number): number {
  let firstHeldAt = now;
  for (const row of rows) {
    if (row.step !== "automerge.plan_pr_held" || row.pr_url !== prUrl || row.prior_head_sha !== head ||
        row.remedy !== "mergeability-unknown" || typeof row.ts !== "string") continue;
    const at = Date.parse(row.ts);
    if (Number.isFinite(at) && at <= now) firstHeldAt = Math.min(firstHeldAt, at);
  }
  return now - firstHeldAt;
}

function planPrUnknownWasEscalated(rows: ReadonlyArray<Record<string, unknown>>, prUrl: string, head: string): boolean {
  return rows.some((row) => row.step === "automerge.plan_pr_mergeability_unknown_escalated" &&
    row.pr_url === prUrl && row.prior_head_sha === head);
}

/**
 * W1-T5615 — a plan-touching (or unreadable) PR, never armed. Once GitHub's `mergeable_state` reads `clean`, `behind`,
 * `unstable` or `has_hooks`, the direct path merges a current head or updates a behind one. An observed
 * `checksGreenReviewed` (W1-T6595) also takes it on a mergeable `blocked` head. Anything else holds the PR unarmed
 * until the sweep's next `mergeable` pass.
 */
function* attemptPlanPrMergeSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "mergeDirect" | "isMerged" | "say"> & DirectMergePreflightDeps &
    Partial<Pick<ArmDeps<true>, "checksGreenReviewed" | "readChecksGreenReviewed">>,
  planTouch: "touched" | "unreadable",
  priorHeadSha?: string,
): Steps<ArmAttemptResult> {
  let facts: ArmMergeFacts = {};
  let error: string | undefined;
  let observation: DirectMergePreflightEvidence["planPrMergeability"];
  if (!deps.readMergeFacts || !deps.updateBranch) {
    error = "no merge-facts or update-branch seam is wired, so a behind head could not be refreshed";
  } else {
    try {
      const readMergeFacts = deps.readMergeFacts;
      facts = yield* step(() => readMergeFacts(prUrl));
      if (planPrMergeabilityUnknown(facts)) {
        const startedAt = systemClock.now();
        const learnedWait = measuredPlanPrSettleWait(deps.ledgerLines?.() ?? []);
        observation = { waitMs: learnedWait ?? PLAN_PR_UNKNOWN_MAX_REREADS * REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS,
          waitSource: learnedWait === undefined ? "fallback" : "p90" };
        let waitedMs = 0;
        let intervalMs = REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS;
        for (let retry = 0; planPrMergeabilityUnknown(facts); retry++) {
          let sleepMs = REST_MERGE_UNSETTLED_RETRY_INTERVAL_MS;
          if (retry >= PLAN_PR_UNKNOWN_MAX_REREADS) {
            if (learnedWait === undefined || waitedMs >= learnedWait) break;
            sleepMs = Math.min(intervalMs, learnedWait - waitedMs);
            intervalMs *= 2;
          }
          yield* step(() => (deps.sleep ?? deps.sleepSync)?.(sleepMs));
          waitedMs += sleepMs;
          facts = yield* step(() => readMergeFacts(prUrl, ASK_GITHUB));
        }
        if (!planPrMergeabilityUnknown(facts)) {
          observation.settleMs = systemClock.now() - startedAt;
          observation.behindBy = facts.behindBy;
        }
      }
    } catch (e) {
      // held, and the read failure rides on the result.
      error = String((e as Error)?.message ?? e);
    }
  }
  const unknown = error === undefined && planPrMergeabilityUnknown(facts);
  // W1-T6595: the sweep SAW checks green and review success, so `blocked` is not "checks pending".
  // W1-T11163: a review that just posted success reads `blocked` before GitHub recomputes it, so it asks the head.
  const mergeableBlocked = error === undefined && facts.mergeable === "MERGEABLE" && facts.mergeableState === "blocked";
  let greenBlocked = deps.checksGreenReviewed === true && mergeableBlocked;
  const readChecksGreenReviewed = deps.readChecksGreenReviewed;
  if (!greenBlocked && mergeableBlocked && priorHeadSha && readChecksGreenReviewed) {
    try {
      greenBlocked = (yield* step(() => readChecksGreenReviewed(prUrl, priorHeadSha))) === true;
    } catch (e) {
      error = `required checks at ${priorHeadSha.slice(0, 7)} unreadable: ${String((e as Error)?.message ?? e)}`;
    }
    if (greenBlocked) {
      deps.say(`automerge.plan_pr_checks_green_at_head (W1-T11163): head=${priorHeadSha} required checks green and review success, ` +
        `read fresh while GitHub still read blocked: ${prUrl}`);
    }
  }
  if (error === undefined && !unknown && (facts.mergeableState === "clean" || facts.mergeableState === "behind" ||
    facts.mergeableState === "unstable" || facts.mergeableState === "has_hooks" || greenBlocked)) {
    const fresh = facts;
    const result = yield* admittedDirectMergeSteps(prUrl, priorHeadSha, deps, function* () {
      const preflight = yield* directMergePreflightSteps(
        prUrl,
        { ...deps, readMergeFacts: () => fresh, readPlanTouch: () => planTouch },
        priorHeadSha,
      );
      if (!preflight.proceed) return preflight.result;
      return yield* mergeDirectAfterPreflightSteps(prUrl, deps, preflight.evidence, preflight.checked);
    });
    return observation === undefined ? result : { ...result,
      directMergePreflight: {
        ...result.directMergePreflight,
        remedy: result.outcome === "direct-merged" ? "direct-merge" : result.directMergePreflight?.remedy ?? "retry-later",
        planPrMergeability: observation,
      } };
  }
  let head = priorHeadSha;
  let elapsedMs = 0;
  if (unknown) {
    const readHeadSha = deps.headSha;
    if (!head && readHeadSha) {
      try {
        head = yield* step(() => readHeadSha(prUrl));
      } catch (e) {
        // The hold remains unknown, but cannot be aged without an attributable head.
        error = String((e as Error)?.message ?? e);
      }
    }
    if (head) elapsedMs = planPrUnknownElapsedMs(deps.ledgerLines?.() ?? [], prUrl, head, systemClock.now());
    if (head && planPrUnknownWasEscalated(deps.ledgerLines?.() ?? [], prUrl, head)) {
      return {
        outcome: "direct-merge-preflight-refused",
        directMergePreflight: {
          ...(observation !== undefined ? { planPrMergeability: observation } : {}),
          priorHeadSha: head, mergeable: facts.mergeable, mergeableState: facts.mergeableState,
          planTouch, remedy: "operator", reason: "plan_pr_mergeability_unknown_already_escalated",
          mergeabilityUnknownElapsedMs: elapsedMs,
        },
      };
    }
    if (elapsedMs >= PLAN_PR_UNKNOWN_HOLD_BOUND_MS) {
      deps.say(
        `automerge.plan_pr_mergeability_unknown_escalated (W1-T5733): head=${head} elapsed_ms=${elapsedMs}` +
          ` — mergeability remains unknown; left for the operator: ${prUrl}`,
      );
      return {
        outcome: "direct-merge-preflight-refused",
        directMergePreflight: {
          ...(observation !== undefined ? { planPrMergeability: observation } : {}),
          priorHeadSha: head, mergeable: facts.mergeable, mergeableState: facts.mergeableState,
          planTouch, remedy: "operator", reason: "plan_pr_mergeability_unknown_bound",
          mergeabilityUnknownElapsedMs: elapsedMs,
        },
      };
    }
  }
  deps.say(
    `automerge.plan_pr_held (W1-T5615): plan_touch=${planTouch} mergeable_state=${String(facts.mergeableState)}` +
      `${error !== undefined ? ` (${error})` : ""} — never armed for auto-merge; held for a later pass: ${prUrl}`,
  );
  return {
    outcome: "plan-pr-held",
    directMergePreflight: {
      ...(observation !== undefined ? { planPrMergeability: observation } : {}),
      ...(facts.behindBy !== undefined ? { behindBy: facts.behindBy } : {}),
      ...(facts.mergeable !== undefined ? { mergeable: facts.mergeable } : {}),
      ...(facts.mergeableState !== undefined ? { mergeableState: facts.mergeableState } : {}),
      remedy: unknown ? "mergeability-unknown" : "retry-later",
      ...(unknown ? { priorHeadSha: head, mergeabilityUnknownElapsedMs: elapsedMs } : {}),
      planTouch,
      ...(error !== undefined ? { error } : {}),
    },
  };
}

/**
 * W1-T4405 — THE MERGE-QUEUE PATH. On a queue branch auto-merge IS how a PR enters the queue, so a successful arm, an
 * "already queued" refusal and an explicit enqueue all read as `armed`. {@link ArmDeps.mergeDirect} never happens here:
 * the REST endpoint bypasses the queue, so every fallback enqueues instead, or reports the failure.
 */
function* attemptQueueArmSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "armAuto" | "isMerged" | "say"> & Partial<Pick<ArmDeps<true>, "enqueue" | "contributorAdmission" | "ledgerLines" | "taskHold">>,
  priorHeadSha?: string,
): Steps<ArmAttemptResult> {
  try {
    yield* step(() => deps.contributorAdmission?.(prUrl, priorHeadSha));
    const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
    if (heldBeforeWrite) return heldBeforeWrite;
    yield* step(() => deps.armAuto(prUrl, priorHeadSha));
    deps.say(`automerge.queued (W1-T4405): auto-merge armed on a merge-queue branch — the queue merges it: ${prUrl}`);
    return { outcome: "armed" };
  } catch (e) {
    if (e instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
    const msg = String((e as { stderr?: unknown })?.stderr ?? (e as Error)?.message ?? e);
    if (armFailureIsAlreadyQueued(msg)) {
      deps.say(`automerge.queued (W1-T4405): already in the merge queue — armed, not stuck: ${prUrl}`);
      return { outcome: "armed" };
    }
    const enqueue = deps.enqueue;
    if (armFailureAction(msg) === "direct-merge" && enqueue) {
      try {
        yield* step(() => deps.contributorAdmission?.(prUrl, priorHeadSha));
        const heldBeforeWrite = yield* holdsBeforeWriteSteps(prUrl, deps);
        if (heldBeforeWrite) return heldBeforeWrite;
        yield* step(() => enqueue(prUrl, priorHeadSha));
        deps.say(`automerge.enqueued (W1-T4405): already green — added to the merge queue, never merged around it: ${prUrl}`);
        return { outcome: "armed" };
      } catch (e2) {
        if (e2 instanceof OperatorMergeHoldWriteRefused) return { outcome: "hold-refused" };
        const msg2 = String((e2 as { stderr?: unknown })?.stderr ?? (e2 as Error)?.message ?? e2);
        if (armFailureIsAlreadyQueued(msg2) || (yield* step(() => deps.isMerged?.(prUrl)))) {
          deps.say(`automerge.enqueued (W1-T4405): the queue already holds or merged it: ${prUrl}`);
          return { outcome: "armed" };
        }
        deps.say(`automerge.enqueue_failed (W1-T4405): ${msg2} — ${prUrl}`);
        return { outcome: "arm-error-ignored", error: msg2 };
      }
    }
    deps.say(`automerge.arm_error_ignored (W1-T4405, merge queue — no direct merge): ${msg} — ${prUrl}`);
    return { outcome: "arm-error-ignored", error: msg };
  }
}

/** W1-T125: arm auto-merge the INSTANT a run's own PR opens — deliberately UNGATED by any ledger verdict, because
 *  none can exist yet. */
export function armAutoMergeAtOpen(
  prUrl: string,
  deps: (Pick<ArmDeps, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps, "headSha" | "ledgerLines" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "sleepSync" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">>) = realArmDeps(),
  irreversible = false,
  // W1-T3551: passed through to {@link attemptArm}'s shared gate.
  isDraft = false,
): ArmOutcome {
  requireExplicitArmSeam("armAutoMergeAtOpen", !isRealArmDepsObject(deps));
  return runStepsSync(armAtOpenSteps(prUrl, deps, irreversible, isDraft)).outcome;
}

/** W1-T5284 — {@link armAutoMergeAtOpen} for runTaskBody, which runs on the daemon loop: the same
 *  steps over {@link realArmDepsAsync}. */
export async function armAutoMergeAtOpenAsync(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "judgeWriteOnlyBaseline" | "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi" | "checksGreenReviewed" | "readChecksGreenReviewed" | "armStanding" | "sleep" | "mergeQueue" | "enqueue" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">> = realArmDepsAsync(),
  irreversible = false,
  isDraft = false,
  // W1-T14902: handed the whole attempt, so the run's `automerge.armed` row can name a refusal's reason.
  onAttempt?: (attempt: ArmAttemptResult) => void,
): Promise<ArmOutcome> {
  requireExplicitArmSeam("armAutoMergeAtOpenAsync", !isRealArmDepsObject(deps));
  const attempt = await runStepsAsync(armAtOpenSteps(prUrl, deps, irreversible, isDraft));
  onAttempt?.(attempt);
  return attempt.outcome;
}

function* armAtOpenSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "armAuto" | "mergeDirect" | "isMerged" | "say"> &
    Partial<Pick<ArmDeps<true>, "headSha" | "ledgerLines" | "readMergeFacts" | "isClosed" | "updateBranch" | "readPlanTouch" | "readPlanMergeSafety" | "readOwnFiles" | "readMergedRatchets" | "judgeWriteOnlyBaseline" | "judgeMergedHead" | "mergedHeadMoved" | "rulesUnseenByCi" | "checksGreenReviewed" | "readChecksGreenReviewed" | "armStanding" | "sleep" | "sleepSync" | "mergeQueue" | "enqueue" | "stackPrerequisite" | "sharedCommits" | "closingReferences" | "contributorAdmission" | "shadowInstance" | "taskHold">>,
  irreversible: boolean,
  isDraft: boolean,
): Steps<ArmAttemptResult> {
  if (irreversible) {
    deps.say(
      `automerge.irreversible_refused (W1-T919/W1-T947): diff classified irreversible — refusing to ` +
        `arm at open; an operator must review and merge this manually: ${prUrl}`,
    );
    return { outcome: "irreversible-refused" };
  }
  return yield* attemptArmNamingPassedSteps(prUrl, deps, undefined, isDraft);
}

/** W1-T125: best-effort withdrawal of an early {@link armAutoMergeAtOpen}. */
export type DisarmOutcome = "disarmed" | "not-armed" | "lost-race" | "failed" | "token_unrenewable";

/** W1-T15030: a `gh` failure GitHub answered with HTTP 401 — the token it presented was refused. */
export function ghUnauthorizedText(text: string): boolean {
  return /\bHTTP 401\b|Bad credentials/i.test(text);
}

/** W1-T15030: renews the token a disarm presents. Only the awaited disarm can wait for it. */
export interface DisarmRenewal {
  renewToken?: () => unknown | Promise<unknown>;
}

/** W1-T1056 — PURE classifier for a failed `gh pr merge --disable-auto`. An error this does not recognise is
 *  `"failed"`: it is NOT evidence the PR was unarmed. */
export function classifyDisarmFailure(
  stderrText: string,
  merged?: boolean,
): "not-armed" | "lost-race" | "failed" {
  if (!/can't disable auto-merge|disablePullRequestAutoMerge/i.test(stderrText)) return "failed";
  return merged === true ? "lost-race" : "not-armed";
}

/** W1-T1056 — did a withdrawal ACTUALLY happen? The one predicate every call site branches on. */
export function disarmOutcomeWithdrawn(outcome: DisarmOutcome | void): boolean {
  if (outcome === undefined) return true;
  return outcome === "disarmed";
}

export function disarmAutoMerge(
  prUrl: string,
  deps: Pick<ArmDeps, "disableAuto" | "say"> & Partial<Pick<ArmDeps, "isMerged">> = realArmDeps(),
): DisarmOutcome {
  requireExplicitArmSeam("disarmAutoMerge", !isRealArmDepsObject(deps));
  return runStepsSync(disarmSteps(prUrl, deps));
}

/** W1-T5284 — {@link disarmAutoMerge} with `gh pr merge --disable-auto` awaited. */
export async function disarmAutoMergeAsync(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "disableAuto" | "say"> & Partial<Pick<ArmDeps<true>, "isMerged">> = realArmDepsAsync(),
  renewal: DisarmRenewal = {},
): Promise<DisarmOutcome> {
  requireExplicitArmSeam("disarmAutoMergeAsync", !isRealArmDepsObject(deps));
  return runStepsAsync(disarmSteps(prUrl, deps, renewal));
}

/** What {@link withdrawUnreviewedArm} did: GitHub itself waits for the review, or the disarm's own outcome. */
export type UnreviewedArmWithdrawal = "review-required" | DisarmOutcome;

/** A branch update's refusal when the arm it would carry to an unreviewed head could not be withdrawn. */
export const ARM_NOT_WITHDRAWN = "auto-merge could not be withdrawn, and this repository does not require remudero-review: the head stays as it is";

/** True when an arm may still be live after a withdrawal: only then is it unsafe to put a new head under it. */
export function armMayStillStand(outcome: UnreviewedArmWithdrawal): boolean {
  return outcome === "failed" || outcome === "token_unrenewable";
}

const REVIEW_REQUIRED_TTL_MS = 10 * 60_000;
const reviewRequiredReads = new Map<string, number>();

/**
 * W1-T17999 — AN ARM STANDS ONLY OVER A REVIEWED HEAD. GitHub keeps auto-merge on when a PR takes a new head, and merges
 * once the REQUIRED checks pass. Where remudero-review is not one of them, a head that failed review can merge
 * (askthebot #172). So there the arm is withdrawn before the head changes, and the new head's own pass arms again.
 *
 * Only a positive read keeps the arm, and only that read is remembered: a needless withdrawal costs one re-arm, a
 * missed one merges an unreviewed head.
 */
export async function withdrawUnreviewedArm(prUrl: string, io: {
  readText?: (args: string[]) => Promise<string>;
  disarm?: (prUrl: string) => DisarmOutcome | Promise<DisarmOutcome>;
  clock?: Clock;
} = {}): Promise<UnreviewedArmWithdrawal> {
  const target = mergeTargetFromPrUrl(prUrl);
  const now = (io.clock ?? systemClock).now();
  if (target) {
    const key = `${target.owner}/${target.repo}`;
    if (now - (reviewRequiredReads.get(key) ?? -Infinity) < REVIEW_REQUIRED_TTL_MS) return "review-required";
    const required = await readRequiredStatusCheckContextsAsync(target.owner, target.repo, "main", io.readText);
    if (required.kind === "contexts" && required.contexts.includes(REVIEW_CONTEXT)) {
      reviewRequiredReads.set(key, now);
      return "review-required";
    }
    reviewRequiredReads.delete(key);
  }
  return (io.disarm ?? ((url: string) => disarmAutoMergeAsync(url)))(prUrl);
}

/** W1-T17999: the branch update of a PR GitHub already holds an arm on, with that arm withdrawn first where needed. */
export async function updateArmedBranch(prUrl: string): Promise<{ ok: boolean; error?: string }> {
  const target = mergeTargetFromPrUrl(prUrl);
  if (!target) return { ok: false, error: `cannot resolve update-branch target from ${prUrl}` };
  return runStepsAsync(updateBranchSteps(target.owner, target.repo, target.prNumber, ghTextAsync, undefined, undefined, undefined,
    () => withdrawUnreviewedArm(prUrl)));
}

/** Whether the arm that just succeeded merged the PR. An unread answer is an arm: a later pass records the merge. */
function* mergedByArmSteps(prUrl: string, deps: Pick<ArmDeps<true>, "isMerged" | "say">): Steps<boolean> {
  try {
    return (yield* step(() => deps.isMerged?.(prUrl))) === true;
  } catch (e) {
    const reason = String((e as Error)?.message ?? e);
    deps.say(`automerge.armed_merge_unread: ${reason} — recorded as armed: ${prUrl}`);
    return false;
  }
}

function* disarmSteps(
  prUrl: string,
  deps: Pick<ArmDeps<true>, "disableAuto" | "say"> & Partial<Pick<ArmDeps<true>, "isMerged">>,
  renewal: DisarmRenewal = {},
): Steps<DisarmOutcome> {
  let renewed = false;
  for (;;) {
    try {
      yield* step(() => deps.disableAuto(prUrl));
      deps.say(`automerge.disarmed (W1-T125): early arm withdrawn — ${prUrl}`);
      return "disarmed";
    } catch (e) {
      // recorded via deps.say below and classified into the return shape.
      const msg = String((e as { stderr?: unknown })?.stderr ?? (e as Error)?.message ?? e);
      deps.say(`automerge.disarm_failed (W1-T125): ${msg} — ${prUrl}`);
      // W1-T15030: a refused token is renewed and the disarm retried once; a second 401 names the token.
      if (renewal.renewToken !== undefined && ghUnauthorizedText(msg)) {
        if (renewed) return "token_unrenewable";
        renewed = true;
        yield* step(() => renewal.renewToken!());
        continue;
      }
      return classifyDisarmFailure(msg, yield* step(() => deps.isMerged?.(prUrl)));
    }
  }
}

/** WHICH CALL SITE ARMED. A UNION rather than a bare `string`: a mistyped `"sweeep"` would put a confidently wrong
 *  answer on the ledger that no gate here catches. */
export type ArmLane = "review" | "operator" | "sweep";

/** W1-T1052 — TRUE for the {@link ArmOutcome} values that mean an arm was ATTEMPTED and did not stick. */
function armOutcomeAttemptedAndFailed(outcome: ArmOutcome | "skipped"): boolean {
  return outcome === "direct-merge-failed" || outcome === "direct-merge-update-failed" || outcome === "arm-error-ignored";
}

/** W1-T1052 — the step name a non-arming outcome is filed under. */
function armSkipStepName(outcome: ArmOutcome | "skipped"): string {
  return armOutcomeAttemptedAndFailed(outcome) ? "automerge.arm_failed" : "automerge.arm_skipped";
}

/** W1-T449 — THE ONE PLACE an arm/merge site's LEDGER LINE gains PR identity + lane. Exported for
 *  `run-task.ts`'s own `armAndLogOutcome`. */
export function logArmAttribution(
  log: (step: string, extra?: Record<string, unknown>) => void,
  outcome: ArmOutcome,
  prUrl: string,
  taskId: string | undefined,
  lane: ArmLane,
  extra: Record<string, unknown> = {},
  rateLimit?: GhRateLimitRefusal,
  directMergePreflight?: DirectMergePreflightEvidence,
  ratchetJudge?: MergedRatchetJudgement,
): void {
  const prNumber = prNumberFromRef(prUrl);
  const judge = ratchetJudge ?? directMergePreflight?.ratchetJudge;
  if (judge) {
    const remedy = directMergePreflight?.reason === "ratchet_collision" ? directMergePreflight.remedy : "proceed";
    log("sweep.ratchet_judge.decided", { task_id: taskId, pr_number: prNumber, lane, ...ratchetJudgeLedgerFields(judge, directMergePreflight?.updateWithheld), remedy, outcome });
  }
  const ghFields = rateLimit
    ? { gh_bucket: rateLimit.bucket, gh_bucket_resets_at: rateLimit.resetsAt, gh_bucket_operation: rateLimit.operation }
    : {};
  const preflightFields = directMergePreflight
    ? {
        ...(directMergePreflight.priorHeadSha !== undefined ? { prior_head_sha: directMergePreflight.priorHeadSha } : {}),
        ...(directMergePreflight.behindBy !== undefined ? { behind_by: directMergePreflight.behindBy } : {}),
        ...(directMergePreflight.mergeable !== undefined ? { mergeability: directMergePreflight.mergeable } : {}),
        remedy: directMergePreflight.remedy,
        ...(directMergePreflight.error !== undefined ? { remedy_error: directMergePreflight.error } : {}),
        ...(directMergePreflight.planTouch !== undefined ? { plan_touch: directMergePreflight.planTouch } : {}),
        ...(directMergePreflight.mergeableState !== undefined ? { mergeable_state: directMergePreflight.mergeableState } : {}),
        ...(directMergePreflight.mergeabilityUnknownElapsedMs !== undefined ? { mergeability_unknown_elapsed_ms: directMergePreflight.mergeabilityUnknownElapsedMs } : {}),
        ...(directMergePreflight.planPrMergeability !== undefined ? {
          mergeability_wait_ms: directMergePreflight.planPrMergeability.waitMs,
          mergeability_wait_source: directMergePreflight.planPrMergeability.waitSource } : {}),
        ...(directMergePreflight.planMergeSafe !== undefined ? { plan_pr_merge_safe: directMergePreflight.planMergeSafe } : {}),
        ...(directMergePreflight.planMergeUnsafe !== undefined ? { plan_merge_unsafe: directMergePreflight.planMergeUnsafe } : {}),
        ...(directMergePreflight.gitStderr !== undefined ? { git_stderr: directMergePreflight.gitStderr } : {}),
        ...(directMergePreflight.refreshedHeads !== undefined ? { refreshed_heads: directMergePreflight.refreshedHeads } : {}),
        ...(directMergePreflight.ownFilesCause !== undefined ? { own_files_cause: directMergePreflight.ownFilesCause } : {}),
        ...(directMergePreflight.mainChangedOwnFiles !== undefined ? { main_changed_own_files: directMergePreflight.mainChangedOwnFiles } : {}),
        ...(directMergePreflight.ownFilesRefreshBound !== undefined ? {
          own_files_refresh_bound_reached: directMergePreflight.ownFilesRefreshBound.refreshes,
          own_files_merged_past: directMergePreflight.ownFilesRefreshBound.files } : {}),
        ...(directMergePreflight.ownFiles !== undefined ? { own_files: directMergePreflight.ownFiles } : {}),
        ...(directMergePreflight.beforeReview === true ? { before_review: true } : {}),
        ...(directMergePreflight.nextInLine === true ? { next_in_line: true } : {}),
        ...(directMergePreflight.ownFilesHeldBy !== undefined ? { own_files_held_by: directMergePreflight.ownFilesHeldBy,
          own_files_held_files: directMergePreflight.ownFilesHeldFiles ?? [] } : {}),
        ...(directMergePreflight.writeOnlyBaseline !== undefined ? { write_only_baseline: writeOnlyBaselineLedgerFields(directMergePreflight.writeOnlyBaseline) } : {}),
        ...(directMergePreflight.mergedHead !== undefined ? { merged_head_check: mergedHeadLedgerFields(directMergePreflight.mergedHead) } : {}),
      }
    : {};
  const observation = directMergePreflight?.planPrMergeability;
  if (observation?.settleMs !== undefined) {
    log("automerge.plan_pr_mergeability_settled", { task_id: taskId, pr_number: prNumber, lane,
      prior_head_sha: directMergePreflight?.priorHeadSha ?? extra.head_sha, settle_ms: observation.settleMs,
      behind_by: observation.behindBy, mergeability_wait_ms: observation.waitMs, mergeability_wait_source: observation.waitSource });
  }
  // W1-T13698: the sweep's own ledger step, written for every lane.
  if (outcome === "shadow-refused") {
    log("automerge.shadow_refused", { task_id: taskId, pr_number: prNumber, pr_url: prUrl, lane, reason: "shadow instance cannot arm or merge" });
  }
  log(armOutcomeArmed(outcome) ? "automerge.armed" : armSkipStepName(outcome), {
    ...extra,
    ...ghFields,
    ...preflightFields,
    task_id: taskId,
    pr_number: prNumber,
    pr_url: prUrl,
    lane,
    ...(directMergePreflight?.ownFilesPassedHolders !== undefined ? { own_files_passed_holders: directMergePreflight.ownFilesPassedHolders.holders,
      own_files_times_passed_over: directMergePreflight.ownFilesPassedHolders.timesPassedOver } : {}),
  });
  if (outcome === "direct-merged") {
    log("automerge.clean_status_direct_merge", {
      task_id: taskId,
      pr_number: prNumber,
      pr_url: prUrl,
      lane,
      ...preflightFields,
    });
    // The merge landed, so the terminal fact exists now; the sweep's closed-PR rung only dedups it.
    log(PR_TERMINAL_STEP, { task_id: "SWEEP", pr_url: prUrl, pr_number: prNumber, state: "merged",
      merged_at: systemClock.iso(), source: "automerge.direct_merge" });
  }
  const preflightStep =
    directMergePreflight?.reason === "plan_pr_mergeability_unknown_bound"
      ? "automerge.plan_pr_mergeability_unknown_escalated"
      : outcome === "direct-merge-updated"
      ? "automerge.direct_merge_updated"
      : outcome === "direct-merge-preflight-refused"
        ? "automerge.direct_merge_preflight_refused"
        : outcome === "direct-merge-update-failed"
          ? "automerge.direct_merge_update_failed"
          : outcome === "plan-pr-held"
            ? "automerge.plan_pr_held"
            : undefined;
  if (preflightStep) {
    const reason = directMergePreflight?.reason;
    log(preflightStep, { task_id: taskId, pr_number: prNumber, pr_url: prUrl, lane, ...preflightFields, ...(reason ? { reason } : {}) });
  }
  if (rateLimit) {
    log("automerge.rate_limit_refused", { task_id: taskId, pr_number: prNumber, pr_url: prUrl, lane, ...ghFields });
  }
}

/** The context {@link armIfVerdictPermits} and {@link armIfVerdictPermitsAsync} share. */
type VerdictArmCtx = {
  prUrl: string;
  taskId: string;
  headSha: string;
  ledgerPath: string;
  headRefName?: string;
  // W1-T3551: `OpenPrView.isDraft`, POSITIVE match only. It lets a manual `rmd review <pr>` hold a draft as the
  // sweep's `held-draft` disposition does.
  isDraft?: boolean;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T11163: the review's fresh read of its own head, used as {@link ArmDeps.readChecksGreenReviewed}. */
  readChecksGreenReviewed?: (prUrl: string, headSha: string) => boolean | Promise<boolean>;
  /** W1-T13698: the repository's instance mode. `shadow` refuses the arm before any effector runs. */
  repoMode?: "shadow" | "live";
  /** W1-T16615: the posting review's own run ids. Its update-branch passes holds they name. */
  ownReviewRunIds?: readonly string[];
};

/** W1-T13698: the review lane's shadow refusal, before any effector. {@link logArmAttribution} writes its
 *  `automerge.shadow_refused` row. */
function shadowArmRefusal(): ArmOutcome {
  return "shadow-refused";
}

/** The injectable effector and ledger read of a review arm. Named without a `Deps`/`Seams` suffix, and not a second
 *  inline object-literal parameter type, because the deps-interface census counts those. */
type VerdictArmInjection<R> = {
  arm?: (prUrl: string, taskId: string) => R;
  ledgerLines?: () => Array<Record<string, unknown>>;
};

/** W1-T10832 — the head prefix of a PR only its OWNER merges: core's daily site data import
 *  (src/lib/field-trials-site-import.ts). With `armSessionPrs` on, a trailer-less PR arms as `PR-<n>`, so the
 *  branch shape alone cannot keep an arm off it. */
export const OWNER_MERGE_ONLY_HEAD_PREFIX = "field-trials/";

/** W1-T10832 — is this head one no lane fixes, arms, merges or closes? The review lane does review it (W1-T15768), and
 *  its pass arm refuses it in {@link verdictArmGate}. */
export function isOwnerMergeOnlyHead(head: string | undefined): boolean {
  return typeof head === "string" && head.startsWith(OWNER_MERGE_ONLY_HEAD_PREFIX);
}

/** The gates both review arms run BEFORE the effector: the stand-downs, then {@link decideAutoMergeArm}. `skipped` is
 *  already ledgered; a decision arms. */
function verdictArmGate(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: VerdictArmCtx,
  ledgerLines: () => Array<Record<string, unknown>>,
): "skipped" | { reason: string } {
  if (ctx.headRefName?.startsWith("dependabot/")) {
    ctx.log("automerge.arm_skipped", { reason: "dependabot PR — the dep-review lane owns arming for these", head_sha: ctx.headSha });
    return "skipped";
  }
  // W1-T15862: a review PASS on an owner-merge-only head is the review, never the merge (site #302 was merged here,
  // bypassing its owner).
  if (isOwnerMergeOnlyHead(ctx.headRefName)) {
    ctx.log("automerge.arm_skipped", { outcome: "hold-refused", head_ref: ctx.headRefName, head_sha: ctx.headSha, task_id: ctx.taskId,
      reason: "owner-merge-only head (W1-T10832): the review passed it; only the owner merges it" });
    return "skipped";
  }
  // W1-T3551: checked BEFORE `deps.arm` is touched, because GitHub refuses auto-merge on a draft.
  if (ctx.isDraft === true) {
    ctx.log("automerge.arm_skipped", {
      reason: "open pull request is a draft — GitHub refuses auto-merge on a draft; held until marked ready for review",
      head_sha: ctx.headSha,
    });
    return "skipped";
  }
  const override = verdict.capped
    ? cappedOverrideFromLedger(
        ledgerLines(),
        ctx.taskId,
        ctx.headSha,
        ctx.prUrl,
      )
    : undefined;
  const decision = decideAutoMergeArm(verdict, false, override);
  if (!decision.arm) {
    ctx.log("automerge.arm_skipped", {
      outcome: "skipped",
      reason: decision.reason,
      decision_reason: decision.reason,
      head_sha: ctx.headSha,
      task_id: ctx.taskId,
    });
    return "skipped";
  }
  return { reason: decision.reason };
}

/** Ledgers the effector's OUTCOME (impl-BC) the way both review arms do. */
function logVerdictArmResult(ctx: VerdictArmCtx, decisionReason: string, result: ArmOutcome | ArmAttemptResult): ArmOutcome {
  const outcome = typeof result === "string" ? result : result.outcome;
  const error = typeof result === "string" ? undefined : result.error;
  const rateLimit = typeof result === "string" ? undefined : result.rateLimit;
  const directMergePreflight = typeof result === "string" ? undefined : result.directMergePreflight;
  logArmAttribution(
    ctx.log,
    outcome,
    ctx.prUrl,
    ctx.taskId,
    "review",
    {
      outcome,
      reason: directMergePreflight?.reason === "fleet_ledger_missing" ? FLEET_LEDGER_MISSING : armOutcomeReason(outcome, decisionReason),
      decision_reason: decisionReason,
      head_sha: ctx.headSha,
      ...(error !== undefined ? { error } : {}),
    },
    rateLimit,
    directMergePreflight,
    typeof result === "string" ? undefined : result.ratchetJudge,
  );
  return outcome;
}

/** The synchronous review arm, for a caller that cannot await. `runReview` awaits {@link armIfVerdictPermitsAsync}:
 *  the same gates and rows. */
export function armIfVerdictPermits(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: VerdictArmCtx,
  deps: {
    arm?: (prUrl: string, taskId: string) => ArmOutcome | ArmAttemptResult;
    ledgerLines?: () => Array<Record<string, unknown>>;
  } = {},
): ArmOutcome | "skipped" {
  const gate = verdictArmGate(verdict, ctx, deps.ledgerLines ?? (() => readLedgerLines(ctx.ledgerPath)));
  if (gate === "skipped") return "skipped";
  // W1-T230's own gate still applies inside: it re-reads the live head and refuses a stale verdict.
  if (ctx.repoMode === "shadow") return logVerdictArmResult(ctx, gate.reason, shadowArmRefusal());
  return logVerdictArmResult(ctx, gate.reason, (deps.arm ?? armAutoMergeDetailed)(ctx.prUrl, ctx.taskId));
}

/** W1-T9549 — {@link armIfVerdictPermits} with its effector AWAITED: {@link armAutoMergeDetailedAsync} over
 *  {@link realArmDepsAsync} by default, which leaves the daemon loop free. */
export async function armIfVerdictPermitsAsync(
  verdict: Pick<ReviewVerdict, "state" | "capped" | "planOnly">,
  ctx: VerdictArmCtx,
  deps: VerdictArmInjection<ArmOutcome | ArmAttemptResult | Promise<ArmOutcome | ArmAttemptResult>> = {},
): Promise<ArmOutcome | "skipped"> {
  const gate = verdictArmGate(verdict, ctx, deps.ledgerLines ?? (() => readLedgerLines(ctx.ledgerPath)));
  if (gate === "skipped") return "skipped";
  if (ctx.repoMode === "shadow") return logVerdictArmResult(ctx, gate.reason, shadowArmRefusal());
  const arm = deps.arm ?? ((prUrl: string, taskId: string) =>
    armAutoMergeDetailedAsync(prUrl, taskId, { ...verdictArmDeps(ctx), requireSweepLedger: true }));
  return logVerdictArmResult(ctx, gate.reason, await arm(ctx.prUrl, ctx.taskId));
}

/** W1-T11163 — the review arm's production deps, plus the context's head read. With `expectedHeadSha`, GitHub
 *  refuses the branch update unless that is still the live head. */
export function verdictArmDeps(ctx: Pick<VerdictArmCtx, "readChecksGreenReviewed" | "ownReviewRunIds">,
  base: () => ArmDeps<true> = realArmDepsAsync, exec: RestReader = ghTextAsync, expectedHeadSha?: string): ArmDeps<true> {
  const read = ctx.readChecksGreenReviewed;
  const deps = read === undefined ? base() : { ...base(), readChecksGreenReviewed: read };
  const own = ctx.ownReviewRunIds;
  if (own === undefined || own.length === 0) return deps;
  // W1-T16615: the review that posted this verdict holds its head until it settles; its own update passes that hold.
  return { ...deps, updateBranch: async (prUrl) => {
    const target = mergeTargetFromPrUrl(prUrl);
    if (!target) return { ok: false, error: `cannot resolve update-branch target from ${prUrl}` };
    return runStepsAsync(updateBranchSteps(target.owner, target.repo, target.prNumber, exec, undefined, own, expectedHeadSha));
  } };
}

/** W1-T17021 — what the arm step's own-files rule says of a head no reviewer has judged yet. `refreshed`: main changed
 *  the named files, and this call (`updated`) or an earlier one updated the branch. Any other answer is reviewed. */
export type BeforeReviewRefresh =
  | { outcome: "refreshed"; updated: boolean; cause?: string; files: string[] }
  | { outcome: "not-due" | "unread"; why: string };

/** W1-T17021 — the arm context of a review that has not started, plus why this head must not be replaced now (a red
 *  check, another writer, another reviewer), or undefined. */
type BeforeReviewCtx = Omit<VerdictArmCtx, "readChecksGreenReviewed"> & { heldBecause: () => Promise<string | undefined>;
  /** W1-T17850: the sweep found this head among the next to be reviewed, so the refresh its PASS would lead to is made now. */
  nextInLine?: boolean };

/** W1-T17850 — was this PR already refreshed before a review? One per PR: a file main changes every few minutes would
 *  otherwise send the head back through CI each time. W1-T18019: a refresh for a corrected task record counts. */
export function refreshedNextInLine(lines: ReadonlyArray<Record<string, unknown>>, prUrl: string): boolean {
  return lines.some((l) => l.step === "automerge.direct_merge_updated" && (l.next_in_line === true || l.before_review === true) && l.pr_url === prUrl);
}

/** W1-T18019 — will the merge step judge main's change on the merged tree after a PASS (W1-T17930, W1-T18270)? Then a
 *  refresh before the review is wasted CI. A head that conflicts with main cannot be judged that way. */
function mergeStepJudgesOverlap(deps: ArmDeps<true>, own: OwnFilesReadings, facts: ArmMergeFacts): boolean {
  return deps.judgeMergedHead !== undefined && deps.mergedHeadMoved !== undefined && facts.mergeable !== "CONFLICTING" &&
    own.error === undefined && onlyOwnFilesRefresh(own.prFiles, own.mainFiles);
}

function* refreshBeforeReviewSteps(ctx: BeforeReviewCtx, deps: ArmDeps<true>): Steps<{ ruling: BeforeReviewRefresh; result?: ArmAttemptResult }> {
  const { prUrl, headSha } = ctx;
  const reviewed = (outcome: "not-due" | "unread", why: string) => ({ ruling: { outcome, why } });
  const facts = (yield* step(() => deps.readMergeFacts?.(prUrl))) ?? {};
  if (!Number.isInteger(facts.behindBy) || Number(facts.behindBy) < 0) return reviewed("unread", `behind_by=${String(facts.behindBy)}`);
  const earlier = (deps.ledgerLines?.() ?? []).find((l) => l.step === "automerge.direct_merge_updated" &&
    l.pr_url === prUrl && l.prior_head_sha === headSha);
  if (facts.behindBy === 0) return reviewed("not-due", "the head is not behind its base");
  // Already replaced for main's change to its files: the new head is on the way.
  if (typeof earlier?.own_files_cause === "string") return { ruling: { outcome: "refreshed" as const, updated: false, cause: earlier.own_files_cause,
    files: Array.isArray(earlier.main_changed_own_files) ? earlier.main_changed_own_files.map(String) : [] } };
  // What main changed is no reason to replace a head that is far from its review: the arm refreshes it once after a PASS,
  // and the pass is kept while the PR's own diff is unchanged (W1-T15392). Asking it of every head sent every green PR
  // behind a busy file back through CI. W1-T17850: a head next in line is refreshed here, once. W1-T18019: only for a
  // change the merge step cannot judge on the merged tree. With no ledger to say whether it had its one refresh, it gets none.
  const refreshLines = deps.ledgerLines?.();
  const nextInLine = ctx.nextInLine === true && refreshLines !== undefined && !refreshedNextInLine(refreshLines, prUrl);
  if (!nextInLine) return reviewed("not-due", "the head is reviewed as it stands; the arm refreshes it after a pass if main changed its files");
  const readings = yield* readOwnFilesOrError(prUrl, deps);
  const changed = mainChangedOwnFiles(readings);
  if (changed === undefined) return reviewed("not-due", "main changed none of its own files and no refresh-relevant path");
  // The arm refreshes on an unread list, because a PASS is at stake there; here the review runs.
  if (changed.cause === "unread") return reviewed("unread", readings.error ?? "a file list was unread or cut short");
  if (mergeStepJudgesOverlap(deps, readings, facts)) {
    return reviewed("not-due", `the merge step checks main's change to ${changed.files.join(", ")} on the merged tree after a pass`);
  }
  // Each refusal below stops an arm before it reaches its own-files rule.
  const refusal = (yield* shadowInstanceRefusalSteps(prUrl, deps)) ?? (yield* taskHoldRefusalSteps(prUrl, deps)) ??
    operatorHoldRefusal(prUrl, deps) ?? (yield* sharedCommitsRefusalSteps(prUrl, deps));
  if (refusal) return reviewed("not-due", refusal.error ?? refusal.outcome);
  const stack = yield* step(() => deps.stackPrerequisite?.(prUrl));
  if (stack && stack.state !== "unstacked" && stack.state !== "ready") return reviewed("not-due", stack.detail ?? `stack ${stack.state}`);
  if (yield* step(() => deps.mergeQueue?.(prUrl))) return reviewed("not-due", "the base branch has a merge queue");
  const planTouch = yield* readPlanTouchOrUnreadable(prUrl, deps, headSha);
  if (planTouch !== "untouched") return reviewed("not-due", `plan files ${String(planTouch)}`);
  const held = yield* step(() => ctx.heldBecause());
  if (held !== undefined) return reviewed("not-due", held);
  const baseEvidence = { priorHeadSha: headSha, behindBy: facts.behindBy, ...(facts.mergeable !== undefined ? { mergeable: facts.mergeable } : {}) };
  const ruled = yield* ownFilesRefreshSteps(prUrl, deps, baseEvidence, {}, {}, readings);
  if (ruled.proceed) return reviewed("not-due", ruled.writeOnlyBaseline ? `main changed only ${WRITE_ONLY_LEDGER_BASELINE}, and this head passes ` +
    `its gate merged with main ${ruled.writeOnlyBaseline.mainSha}` : "past the own-files refresh bound");
  const { outcome, directMergePreflight: evidence } = ruled.result;
  const updated = outcome === "direct-merge-updated";
  // W1-T17751: main outran the baseline gate, so nothing was updated and no new head is on the way.
  if (evidence?.writeOnlyBaseline?.mainOutran) return reviewed("unread", evidence.writeOnlyBaseline.reason ?? outcome);
  // The only other wait this rule answers: the same head was refreshed before.
  if (!updated && outcome !== "direct-merge-preflight-refused") return reviewed("unread", evidence?.error ?? outcome);
  return { ruling: { outcome: "refreshed", updated, cause: evidence?.ownFilesCause ?? evidence?.reason, files: evidence?.mainChangedOwnFiles ?? [] }, result: ruled.result };
}

/** W1-T17021 — the refresh asked BEFORE a reviewer is spent on a head. W1-T17798: what main changed in the head's files
 *  waits for the arm after a PASS, unless the head is next in line (W1-T17850). W1-T18401: a corrected task record asks
 *  for none. A failed read or update answers `unread`, and the caller reviews the head as it stands. */
export async function refreshHeadBeforeReview(ctx: BeforeReviewCtx, base: () => ArmDeps<true> = realArmDepsAsync,
  exec: RestReader = ghTextAsync): Promise<BeforeReviewRefresh> {
  if (ctx.repoMode === "shadow" || ctx.isDraft === true || ctx.headRefName?.startsWith("dependabot/") || isOwnerMergeOnlyHead(ctx.headRefName)) {
    return { outcome: "not-due", why: "the review arm never arms this head" };
  }
  try {
    const { ruling, result } = await runStepsAsync(refreshBeforeReviewSteps(ctx, verdictArmDeps(ctx, base, exec, ctx.headSha)));
    // W1-T17030: the row says by its own field that no review ran.
    if (ruling.outcome === "refreshed" && ruling.updated && result) logVerdictArmResult(ctx, "no review ran: main changed this head's files first",
      { ...result, directMergePreflight: { remedy: "update-branch", ...result.directMergePreflight, beforeReview: true,
        ...(ctx.nextInLine === true ? { nextInLine: true as const } : {}) } });
    return ruling;
  } catch (e) {
    // Any failed read is its own answer, with its cause: never "refreshed".
    return { outcome: "unread", why: String((e as Error)?.message ?? e) };
  }
}

/** impl-BL — the `reason` an `automerge.*` ledger line carries, derived from the OUTCOME that occurred rather than
 *  from the gate that permitted the attempt. */
export function armOutcomeReason(outcome: ArmOutcome | "skipped", decisionReason: string): string {
  switch (outcome) {
    case "armed":
      return decisionReason;
    case "direct-merged":
      return `${decisionReason} — GitHub refused --auto on an already-clean PR, so the clean-status fallback merged it outright`;
    case "ledger-refused":
      return "the W1-T230 ledger gate refused: no `review.posted` line for this task matched the PR's current head (see the automerge.ledger_refused console line for which branch)";
    case "no-task-id":
      return "no task id was resolvable for this PR, so the W1-T230 ledger gate had no key to look the verdict up by";
    case "head-unavailable":
      return "the PR's current head could not be read, so the arm was withheld rather than applied to an unknown head";
    case "direct-merge-failed":
      return "GitHub refused --auto as already-clean and the direct-merge fallback then failed";
    case "direct-merge-updated":
      return "the direct-merge preflight found the PR behind current main, updated its branch once, and left it for fresh checks and review";
    case "direct-merge-preflight-refused":
      return "fresh REST mergeability/base-distance facts were unreadable, unknown, conflicting, or inconsistent, so the direct merge failed closed";
    case "direct-merge-update-failed":
      return "the direct-merge preflight found the PR behind current main, but GitHub refused or failed the update-branch remedy; it remains unmerged";
    case "arm-error-ignored":
      return "`gh pr merge --auto` failed for a reason that is not the clean-status case — see this row's `error` field for what gh actually said; left for the next sweep pass";
    case "irreversible-refused":
      return "the diff was classified IRREVERSIBLE (W1-T919/W1-T947) — auto-merge refuses regardless of verdict; an operator must arm this manually";
    case "hold-refused":
      return "an operator merge hold (W1-T1000002) stands over this PR — auto-merge refuses regardless of verdict; only an explicit release lifts it";
    case "risk-refused":
      return "the risk judge stopped this head and no person released it, or it has not ruled on this head yet (W1-T19072) — see this row's `error` field";
    case "draft-refused":
      return "the pull request is a draft (W1-T3551) — GitHub refuses auto-merge on a draft regardless of verdict; held until marked ready for review";
    case "stack-parent-refused":
      return "the PR declares stacked parents that are not all merged, or their state could not be read (W1-T4581) — arm and direct merge both refused";
    case "plan-pr-held":
      return "a plan PR (or one whose file list was unreadable) is never armed for GitHub auto-merge (W1-T5615) — its mergeability was unknown or unsettled, or its merge facts were unreadable; held unarmed for a later pass, which merges it directly or updates it first";
    case "shadow-refused":
      return "a shadow instance (W1-T4265) never arms or merges a pull request on any lane — the review is posted, the arm is refused";
    case "skipped":
      return "the semantic gate refused before any arm was attempted";
  }
}

export interface ArmReprobeFacts {
  prNumber: number;
  headSha: string;
  state: string;
  autoMergeArmed: boolean;
  mergeable: boolean | null;
  mergeableState: string;
  baseSha: string;
  reviewPublished: boolean;
  checksGreen: boolean;
}

export function armEvidenceFingerprint(facts: ArmReprobeFacts): string {
  return createHash("sha256").update(JSON.stringify([
    facts.prNumber, facts.headSha, facts.state, facts.autoMergeArmed, facts.mergeable,
    facts.mergeableState, facts.baseSha, facts.reviewPublished, facts.checksGreen,
  ])).digest("hex");
}

/** W1-T5376: a successful read or elapsed time supplies no new merge permission. */
export function decideArmReprobeFromFacts(
  identity: { prNumber: number; headSha: string },
  previous: ArmReprobeFacts | undefined,
  facts: ArmReprobeFacts | undefined,
  publishedAfterFailure = false,
): { reconsider: boolean; reason: string; fingerprint?: string; observedArmed?: true } {
  if (!facts || facts.prNumber !== identity.prNumber || facts.headSha !== identity.headSha || facts.state !== "open") {
    return { reconsider: false, reason: "failed arm: unreadable or wrong-head evidence" };
  }
  if (facts.autoMergeArmed === true) {
    return { reconsider: false, observedArmed: true, reason: "auto-merge already armed (fresh GitHub observation)" };
  }
  if (facts.autoMergeArmed !== false || facts.mergeable !== true ||
      !["clean", "has_hooks"].includes(facts.mergeableState) || !facts.baseSha ||
      facts.checksGreen !== true || facts.reviewPublished !== true) {
    return { reconsider: false, reason: "failed arm: ambiguous, conflicting or incomplete evidence" };
  }
  const samePreviousHead = previous?.prNumber === identity.prNumber && previous.headSha === identity.headSha;
  const published = samePreviousHead ? previous.reviewPublished === false : publishedAfterFailure;
  const resolved = samePreviousHead && (previous.mergeable !== true ||
    !["clean", "has_hooks"].includes(previous.mergeableState));
  const baseChanged = samePreviousHead && !!previous.baseSha && previous.baseSha !== facts.baseSha;
  if (!published && !resolved && !baseChanged) {
    return { reconsider: false, reason: "failed arm: unchanged evidence supplies no remedy" };
  }
  return {
    reconsider: true, fingerprint: armEvidenceFingerprint(facts),
    reason: published ? "review publication completed" : resolved ? "mergeability resolved" : "base changed",
  };
}

/** PURE classifier for a failed `gh pr merge --auto`: the "clean status" class means the PR was ALREADY fully
 *  mergeable. */

export function armFailureAction(stderrText: string): "direct-merge" | "transient" | "retryable" | "unknown" {
  // Fresh CodeQL completion on the SAME head must be reconsidered. This grants only a later gated
  // observation, never direct merge or quota fallback.
  if (/^security merge (?:unknown|blocked):/.test(stderrText)) return "retryable";
  if (/clean status/i.test(stderrText)) return "direct-merge";
  if (/timed? ?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|network|secondary rate limit|rate.limit|abuse detection|too many requests|5\d\d\b|GraphQL: (?:Something went wrong|Server Error)/i.test(
    stderrText,
  )) {
    return "transient";
  }
  if (/base branch was modified/i.test(stderrText)) return "retryable";
  return "unknown";
}

/** W1-T1235 — narrower than {@link armFailureAction}'s `"transient"` bucket: TRUE only for its rate-limit and
 *  abuse-detection signatures. */
export function armFailureIsRateLimited(stderrText: string): boolean {
  return /secondary rate limit|rate.limit|abuse detection|too many requests/i.test(stderrText);
}
