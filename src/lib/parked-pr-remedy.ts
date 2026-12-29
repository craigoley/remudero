import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isMap, isSeq, parseDocument, Scalar, stringify } from "yaml";

import { fixedClock } from "./clock.js";
import { stallLadderSpent, stallRemedyRows } from "./fix-progress-judge.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { machineShardFilingRefusal, reparkStaleRuling } from "./machine-filing.js";
import { readOpsCheckoutAtMain, type OpsCheckoutGit } from "./ops-checkout-at-main.js";
import { isInPlanScope } from "./plan-scope.js";
import { resolveRepoLayout } from "./repo-layout.js";
import type { PrBlocker } from "./pr-blocker.js";
import type { TaskFileInput, TaskFilesLandingResult } from "./feedback-landing.js";
import type { PlanDestination } from "./plan-destination.js";
import { parseTasksFromYaml, type Task } from "./plan.js";
import { declaresDesignInvariant, designContractChanged, INVARIANT_CLAIM_RE, INVARIANT_DECL_RE, invariantSlugViolations,
  NO_INVARIANTS_RE, shardSlugFromPath, subsystemsOf } from "./task-linter.js";

/**
 * W1-T12709: an open pull request is never left with "a person must answer" as its only next action. Where the
 * sweep would stand down on a needs-human escalation, it takes one of three remedies and writes one
 * `parked_pr.remedy` row. The console does not deliver escalations, so a question goes into a held task's
 * needs_input (W1-T12715), which the inbox shows.
 */
export const PARKED_PR_REMEDY_STEP = "parked_pr.remedy";
export type ParkedPrRemedy = "plan-lint-retry" | "fix-on-pr" | "split-follow-up" | "close-and-rebuild";
/** W1-T16837: W1-T11390's retry row (review.ts PLAN_LINT_RETRY_STEP); any outcome at a head spends the remedy there. */
const PLAN_LINT_RETRY_ROW_STEP = "review.plan_lint_retry";

export interface ParkedPrCriterion {
  claim: string;
  proof?: string;
  reason?: string;
  /** R1: true only when W1-T12714's classifier sorted the question as a real design or input question. */
  needsInput: boolean;
  /** True when W1-T12710's stall remedies before operator-input were all tried on this criterion. */
  ladderSpent: boolean;
}

export interface ParkedPrFacts {
  unmetCriteria: readonly ParkedPrCriterion[];
  redChecks: readonly string[];
  isPlanFiling: boolean;
  /** How many criteria the pull request's task has; undefined when its task file cannot be read. */
  taskCriteria?: number;
  /** W1-T13046: the red checks a design hold covers. A red check cannot leave the task, so it is never split. */
  designHoldChecks?: readonly string[];
  /** W1-T16958: this head's review verdict was already delivered, so the sweep's post-review arm dedups any re-post
   *  (W1-T254) and a fix-on-pr that hands the pull request to review dispatches nothing. */
  reviewDelivered?: boolean;
  /**
   * W1-T16837: the head's terminal review is a lone lint-plan failure with no summary (W1-T11390's isPlanLintRetryEligible),
   * and neither a review.plan_lint_retry row nor a taken plan-lint-retry remedy names this head yet.
   */
  planLintRetryDue?: true;
}

export interface ParkedPrDecision { remedy: ParkedPrRemedy; reason: string; inputCriteria: readonly ParkedPrCriterion[] }

/** W1-T12709: the remedy for a pull request that would wait on a person. It never returns "wait". PURE. */
export function parkedPrRemedy(facts: ParkedPrFacts): ParkedPrDecision;
/**
 * W1-T13361: the ladder with `spent` skipped, the remedies that were taken and left the pull request unchanged. It names
 * the first remedy that applies and is not spent, or undefined when none is left.
 */
export function parkedPrRemedy(facts: ParkedPrFacts, spent: readonly ParkedPrRemedy[]): ParkedPrDecision | undefined;
export function parkedPrRemedy(facts: ParkedPrFacts, spent: readonly ParkedPrRemedy[] = []): ParkedPrDecision | undefined {
  const left = (remedy: ParkedPrRemedy): boolean => !spent.includes(remedy);
  // W1-T16837: a lint that could not run judged the lint, not the filing; W1-T11390's retry runs it again before a round
  // that cannot change it. Once per head: parkedPrFacts sets the fact only while nothing has spent it there.
  if (facts.planLintRetryDue === true && left("plan-lint-retry")) {
    return { remedy: "plan-lint-retry", inputCriteria: [],
      reason: "the head's review failed only because lint-plan printed no summary, so W1-T11390's one retry of the review runs at this head" };
  }
  const input = facts.unmetCriteria.filter(c => c.needsInput);
  const fixable = facts.unmetCriteria.length - input.length;
  if (input.length === 0 && (facts.designHoldChecks?.length ?? 0) > 0 && left("close-and-rebuild")) {
    return { remedy: "close-and-rebuild", inputCriteria: [],
      reason: `the design hold covers ${facts.designHoldChecks!.length} red checks and no criterion; a red check cannot leave ` +
        "the task, so the pull request is closed and rebuilt as a held task" };
  }
  if (input.length === 0) {
    if (!left("fix-on-pr")) return undefined;
    const reason = fixable + facts.redChecks.length === 0
      ? facts.reviewDelivered === true
        ? "nothing is unmet and nothing is red, and this head's verdict was already delivered, so no review runs again " +
          "on it; the pull request waits, and an unchanged head, body and red checks on the next pass leave no remedy (W1-T16958)"
        : "nothing is unmet and nothing is red, so the stalled stage or review runs again on the pull request"
      : `a ${facts.isPlanFiling ? "plan-scoped" : "fix"} round acts on ${fixable} unmet criteria and ` +
        `${facts.redChecks.length} red checks on the pull request`;
    return { remedy: "fix-on-pr", reason, inputCriteria: [] };
  }
  // W1-T14042, invariant:invariant-proof-stays: a criterion that maps an invariant never leaves its task.
  const mapsInvariant = input.some(c => INVARIANT_CLAIM_RE.test(c.claim));
  if (!facts.isPlanFiling && facts.taskCriteria !== undefined && input.length < facts.taskCriteria && !mapsInvariant &&
      left("split-follow-up")) {
    return { remedy: "split-follow-up", inputCriteria: input,
      reason: `${input.length} of the task's ${facts.taskCriteria} criteria need operator input; they move to a held ` +
        "follow-up task and the pull request merges on the rest" };
  }
  if (input.some(c => c.ladderSpent) && left("close-and-rebuild")) {
    return { remedy: "close-and-rebuild", inputCriteria: input,
      reason: "no part of the pull request can merge without operator input, and the stall remedies were tried; " +
        "the pull request is closed and rebuilt as a held task" };
  }
  if (!left("fix-on-pr")) return undefined;
  return { remedy: "fix-on-pr", inputCriteria: input,
    reason: "the criteria that need operator input have not had the stall remedies yet, so a fix round runs on the pull request" };
}

export interface ParkedPrShard { relPath: string; text: string }
/** W1-T13048: the repository that holds a task file, and its checkout. */
export interface ParkedPrTarget { owner: string; repo: string; checkoutDir: string }
/** A task file and the repository that holds it, or the reason the remedy cannot read it. */
export type ParkedPrShardRead =
  | { outcome: "read"; shard: ParkedPrShard; target: ParkedPrTarget }
  | { outcome: "refused"; reason: string; target?: ParkedPrTarget };
/** The answer of the sweep's taskFileRepository: the task and the repository that holds its file, or a reason. */
export type ParkedPrResolution =
  | { outcome: "unreadable"; reason: string }
  | { outcome: "resolved"; task?: unknown; target: ParkedPrTarget };

/**
 * W1-T13048, invariant:no-wrong-catalog: a task file is read from, and edited in, the repository that holds it. An
 * unreadable resolution, or a task in neither catalog, is a refusal. It never falls back to the public repository.
 */
export function readParkedPrShard(resolution: ParkedPrResolution, read: (checkoutDir: string) => ParkedPrShard | undefined):
  ParkedPrShardRead {
  if (resolution.outcome === "unreadable") return { outcome: "refused", reason: resolution.reason };
  if (resolution.task === undefined) return { outcome: "refused", reason: "task-absent" };
  const shard = read(resolution.target.checkoutDir);
  return shard === undefined
    ? { outcome: "refused", reason: `the task file cannot be read in ${resolution.target.owner}/${resolution.target.repo}`, target: resolution.target }
    : { outcome: "read", shard, target: resolution.target };
}

/** W1-T14215: an ops task file as the ops snapshot is bound to it: the commit, and the file its record was parsed from. */
export interface OpsBoundShard { commit: string; relPath: string }

/**
 * W1-T14215: the binding of an ops catalog hit. A record from tasks.yaml names no task file, and a last good snapshot
 * (W1-T14564) is older than main, so an edit built on its bytes would land over main's: neither binds a commit.
 */
export function boundOpsShard(found: { commit?: string; lastGood?: unknown; task: { sourcePath?: string } }): OpsBoundShard | undefined {
  const label = found.task.sourcePath;
  if (found.lastGood !== undefined || found.commit === undefined) return undefined;
  if (label === undefined || !label.startsWith("tasks.d/")) return undefined;
  return { commit: found.commit, relPath: posix.join(resolveRepoLayout("", () => undefined).planDir, label) };
}

/**
 * W1-T14215: the task file at the bound commit in the ops checkout, after a fetch of its main; the working tree is never
 * read. A failed fetch or show, or a commit the checkout does not hold, throws.
 */
export async function readOpsShardAtBoundCommit(checkoutDir: string, bound: OpsBoundShard, runGit: OpsCheckoutGit):
  Promise<ParkedPrShard> {
  await readOpsCheckoutAtMain(checkoutDir, { paths: [] }, runGit); // asks for no file: the fetch alone
  try {
    await runGit(["cat-file", "-e", `${bound.commit}^{commit}`]);
  } catch (error) {
    throw new Error(`the ops checkout cannot read the bound commit ${bound.commit}: ${String(error)}`, { cause: error });
  }
  return { relPath: bound.relPath, text: await runGit(["show", `${bound.commit}:${bound.relPath}`]) };
}

/** W1-T14215: why an edit built on `read` must not land: ops main no longer holds those bytes, so it would undo main's. */
export async function opsMainMovedSince(checkoutDir: string, read: ParkedPrShard, runGit: OpsCheckoutGit):
  Promise<string | undefined> {
  const dir = posix.dirname(read.relPath), file = posix.basename(read.relPath);
  const now = (await readOpsCheckoutAtMain(checkoutDir, { dir, match: (name) => name === file }, runGit)).files.get(read.relPath)?.text;
  return now === read.text ? undefined
    : `ops main changed ${read.relPath} after the commit this edit was built on, so it is not landed; the next pass reads it again`;
}

/** The file writes and the one GitHub write a remedy makes. The sweep's production effects wire each one. */
export interface ParkedPrHost {
  /** The pull request's repository, for a plan filing with no task in either catalog. */
  planFilingTarget?: ParkedPrTarget;
  /** W1-T13048: the task file from the repository that holds it (readParkedPrShard). */
  readTaskShard(taskId: string): Promise<ParkedPrShardRead>;
  staleEditBeforeReserve?(target: ParkedPrTarget, shard: ParkedPrShard): Promise<string | undefined>;
  /**
   * W1-T14344: `resolvePlanDestination("task", ...)` on this host, read on each call. A NEW held task file follows it; an
   * edit stays in the repository that holds its file. Absent, a new file is filed beside its parent, as before.
   */
  resolveTaskDestination?(): PlanDestination;
  /**
   * R3: an id from reservePlanRepairTaskIdAsync, for the landing branch of `target`. W1-T13830: awaited, off the loop.
   * W1-T13944: `beforePush` runs, synchronously, before each push of a reservation ref, with the id and the anchor it pushes.
   * With `beforePush`, the reservation takes over no other holder's ref, so every push it makes is one `beforePush` saw.
   */
  reserveTaskId(target: ParkedPrTarget, beforePush?: (taskId: string, anchor: string) => void): string | Promise<string>;
  /** W1-T13944: true when origin's reservation ref for `taskId` is the commit `anchor`, so the pass that pushed it holds it. */
  reservationHeld?(taskId: string, anchor: string, target: ParkedPrTarget): Promise<boolean>;
  /**
   * R3: lands new and amended task files through landTaskFilesAsync, in `target`. W1-T13830: `refusalChecks` names the
   * plan preflight checks that refused the draft (planPreflightRefusalChecks), only for a verdict on the draft itself.
   * W1-T13944: `staged` names the inputs that wait in the landing queue with their own bytes, and `refused` the inputs it
   * did not stage, each with its reason.
   */
  landTaskFiles(files: readonly TaskFileInput[], target: ParkedPrTarget):
    Promise<{ prUrl?: string; error?: string; refusalChecks?: readonly string[]; staged?: readonly string[];
      refused?: ReadonlyArray<{ relPath: string; reason: string; setAside?: true; reservationReleased?: true }> }>;
  closePr(prUrl: string, comment: string): Promise<void>;
  /** W1-T16837: runs the ordinary review of the pull request at `pr.headSha` with W1-T11390's --plan-lint-retry. */
  retryPlanLint?(pr: ParkedPrSubject): Promise<void>;
  /** W1-T13047: the paths the pull request adds or changes, for a plan filing rebuilt from the pull request itself. */
  readPrFiles?(prUrl: string): Promise<readonly string[]>;
  /**
   * W1-T14506: the lines the pull request adds, per file path (GitHub's pull files endpoint carries each file's patch). A
   * file whose patch GitHub withholds is absent or maps to no line. The held plan rebuild proves a plan file with no task
   * id by one of these lines; a host that cannot read them, or that throws, leaves the `grep: .` proof of W1-T14454.
   */
  readPrAddedLines?(prUrl: string): Promise<Readonly<Record<string, readonly string[]>>>;
  /**
   * W1-T13944: the held follow-ups on the plan of origin/main of `target` and in the task-files landing queue; the
   * daemon's own plans add one only for a task and criterion neither of those holds.
   */
  readHeldFollowUps?(target: ParkedPrTarget): readonly HeldFollowUp[] | Promise<readonly HeldFollowUp[]>;
  /** W1-T13944: the daemon root; a split's claim on its held follow-up is a folder of generations under its state directory. */
  heldFollowUpClaimRoot?: string;
  /**
   * W1-T15108: the held rebuilds in the task-files landing queue and on the plan, so a pass whose ledger view lacks the
   * first rebuild's row files no second rebuild for the same pull request and head.
   */
  readHeldRebuilds?(target?: ParkedPrTarget): readonly HeldRebuild[] | Promise<readonly HeldRebuild[]>;
}

/** W1-T13944: a held follow-up task, as the remedy matches it to a task and criterion. */
export interface HeldFollowUp { id: string; title: string; depends_on: readonly string[]; claims: readonly string[]; parentId?: string }

const HELD_FOLLOW_UP_TITLE = "(held follow-up)";

/** W1-T13944: `task` as a held follow-up, or undefined when its title does not mark it as one. PURE. */
export function heldFollowUpOf(task: unknown): HeldFollowUp | undefined {
  const t = task as { id?: unknown; title?: unknown; depends_on?: unknown; acceptance?: unknown; rationale?: unknown } | null;
  if (typeof t?.id !== "string" || typeof t.title !== "string" || !t.title.endsWith(HELD_FOLLOW_UP_TITLE)) return undefined;
  const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const claims = Array.isArray(t.acceptance) ? t.acceptance.map(c => (c as { claim?: unknown } | null)?.claim) : [];
  const depends_on = strings(t.depends_on);
  // Generated records name the parent in their rationale and also carry its dependencies.
  const parentId = typeof t.rationale === "string" ? /^FOLLOW-UP of (W1-T\d+)(?:, filed by the sweep\b|\.)/.exec(t.rationale)?.[1] : undefined;
  return { id: t.id, title: t.title, depends_on, claims: strings(claims),
    ...(parentId !== undefined && depends_on.includes(parentId) ? { parentId } : {}) };
}

export function heldFollowUpParents(held: HeldFollowUp): readonly string[] {
  return held.parentId === undefined ? held.depends_on : [held.parentId];
}

/** W1-T13944: the held follow-ups a task file's text declares. PURE. */
export function heldFollowUpsOfTaskText(text: string): HeldFollowUp[] {
  const doc = parseDocument(text);
  const tasks: unknown = doc.errors.length > 0 ? undefined : doc.toJSON();
  return Array.isArray(tasks) ? tasks.flatMap(t => heldFollowUpOf(t) ?? []) : [];
}

/** W1-T15108: a held rebuild task, as the remedy matches it to the pull request and head it was filed from. */
export interface HeldRebuild { id: string; prUrl: string; headSha: string }

// Both rebuild writers name the pull request and head in the rationale's first line: heldTaskFiles (W1-T12709) and
// heldPlanRebuildFiles (W1-T13047).
export const HELD_REBUILD_RATIONALE_RE =
  /^REBUILD of (?:the plan filing (\S+)|[^,\s]+), filed by the sweep \(W1-T1(?:2709|3047)\)(?: from (\S+))? at ([0-9a-f]{7,40}):/;

/** W1-T15108: `task` as a held rebuild, or undefined when its title and rationale do not mark it as one. PURE. */
export function heldRebuildOf(task: unknown): HeldRebuild | undefined {
  const t = task as { id?: unknown; title?: unknown; rationale?: unknown } | null;
  if (typeof t?.id !== "string" || typeof t.title !== "string" || !t.title.endsWith("(held rebuild)") ||
      typeof t.rationale !== "string") return undefined;
  const match = HELD_REBUILD_RATIONALE_RE.exec(t.rationale);
  const prUrl = match?.[1] ?? match?.[2];
  return match === null || prUrl === undefined ? undefined : { id: t.id, prUrl, headSha: match[3]! };
}

/** W1-T15108: the held rebuilds a task file's text declares. PURE. */
export function heldRebuildsOfTaskText(text: string): HeldRebuild[] {
  const doc = parseDocument(text);
  const tasks: unknown = doc.errors.length > 0 ? undefined : doc.toJSON();
  return Array.isArray(tasks) ? tasks.flatMap(t => heldRebuildOf(t) ?? []) : [];
}

/** W1-T13944: for each claim, the lowest held follow-up of `parentId` that carries it; a claim none carries is absent. PURE. */
function heldFollowUpsByClaim(held: readonly HeldFollowUp[], parentId: string, claims: readonly string[]): Map<string, string> {
  const byClaim = new Map<string, string>();
  for (const claim of claims) {
    const id = held.filter(h => h.title.endsWith(HELD_FOLLOW_UP_TITLE) && heldFollowUpParents(h).includes(parentId) && h.claims.includes(claim))
      .map(h => h.id).sort(byTaskNumber)[0];
    if (id !== undefined) byClaim.set(claim, id);
  }
  return byClaim;
}

function byTaskNumber(a: string, b: string): number {
  const number = (id: string) => Number(/T(\d+)/.exec(id)?.[1] ?? Number.MAX_SAFE_INTEGER);
  return number(a) - number(b) || a.localeCompare(b);
}

/**
 * W1-T13944: one claim per task and criterion, so two splits that share a criterion meet on one claim. A claim is a
 * folder of numbered generations. Each change writes the next generation with an exclusive link of a file that is
 * already whole, so a reader never sees a part-written claim, and of two passes that read the same generation (in one
 * process or in two), only one writes the next: the other gets EEXIST and holds nothing. A pass that dies takes its
 * token with it. `pending` holds each reservation the holder was about to push, written before the push, with the
 * criteria it was for, so a pass after a restart can find an id whose push went through before the id reached the claim.
 */
const CLAIM_TOKEN = randomUUID();
const CLAIMS_DIR = "parked-pr-held-follow-up-claims";
type ReservationPush = { taskId: string; anchor: string; claims: string[] };
type ClaimHolder = { pid?: unknown; token?: unknown } | null;
type ClaimRecord = { parent?: unknown; claim?: unknown; id?: unknown; files?: unknown; pending?: unknown; holder?: ClaimHolder; completed?: string };
type ClaimSlot = { claim: string; dir: string; gen: number; record: ClaimRecord | undefined };
type HeldClaims = { slots: ClaimSlot[]; claims: string[]; pending: ReservationPush[]; held?: { id: string; files: TaskFileInput[] } };

/**
 * W1-T16852: a close-and-rebuild's one claim, on the pull request and head it rebuilds. It is not a criterion's text, so
 * it never meets a split's claim on the same task.
 */
function rebuildClaimKey(pr: { prUrl: string; headSha: string }): string {
  return `close-and-rebuild of ${pr.prUrl} at ${pr.headSha}`;
}

function holderAlive(holder: ClaimHolder | undefined): boolean {
  if (holder?.token === CLAIM_TOKEN) return true;
  if (typeof holder?.pid !== "number" || holder.pid === process.pid) return false;
  try { process.kill(holder.pid, 0); return true; } catch (error) {
    // EPERM: the pid lives, under another user; any other error means no process holds it.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function heldClaimDir(root: string, parentId: string, claim: string): string {
  const key = createHash("sha256").update(JSON.stringify({ parent: parentId, claim })).digest("hex").slice(0, 32);
  return join(root, "state", CLAIMS_DIR, key);
}

function claimGenerations(dir: string): number[] {
  let names: string[];
  try { names = readdirSync(dir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.flatMap(name => { const m = /^(\d+)\.json$/.exec(name); return m === null ? [] : [Number(m[1])]; });
}

function claimGeneration(dir: string): number {
  return Math.max(0, ...claimGenerations(dir));
}

/** The newest generation of a claim; generation 0 with no record when there is none. */
function readClaimSlot(root: string, parentId: string, claim: string): ClaimSlot {
  const dir = heldClaimDir(root, parentId, claim);
  for (let tries = 0; ; tries++) {
    const gen = claimGeneration(dir);
    if (gen === 0) return { claim, dir, gen, record: undefined };
    let text: string;
    try { text = readFileSync(join(dir, `${gen}.json`), "utf8"); } catch (error) {
      // A newer generation replaced this one between the listing and the read: list again.
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && tries < 16) continue;
      throw error;
    }
    // A generation is linked only once whole, so a claim that does not parse is damage, and the split is refused.
    return { claim, dir, gen, record: JSON.parse(text) as ClaimRecord };
  }
}

/** Writes the generation after `slot`, or throws when another pass wrote it first; a link never replaces a file. */
function advanceClaim(slot: ClaimSlot, parentId: string, record: Omit<ClaimRecord, "parent" | "claim">): ClaimSlot {
  mkdirSync(slot.dir, { recursive: true });
  const gen = slot.gen + 1;
  const whole: ClaimRecord = { parent: parentId, claim: slot.claim, ...record };
  const tmp = join(slot.dir, `.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(whole)}\n`);
  try {
    linkSync(tmp, join(slot.dir, `${gen}.json`));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw Object.assign(new Error(`another pass changed the claim on the held follow-up of ${parentId} first (${slot.dir}); ` +
        "it reserves the one id (W1-T13944)"), { claimTaken: true });
    }
    throw error;
  } finally {
    rmSync(tmp, { force: true });
  }
  // A newer pass removes the generations below its own, so a pass with an old snapshot can link a removed number again.
  // A newer generation beside the one just linked means another pass wrote after this snapshot: this pass lost, and its
  // link is removed (no reader takes it, as the newer one outranks it).
  if (claimGenerations(slot.dir).some(other => other > gen)) {
    rmSync(join(slot.dir, `${gen}.json`), { force: true });
    throw Object.assign(new Error(`another pass changed the claim on the held follow-up of ${parentId} first (${slot.dir}); ` +
      "it reserves the one id (W1-T13944)"), { claimTaken: true });
  }
  for (const old of claimGenerations(slot.dir)) if (old < gen) rmSync(join(slot.dir, `${old}.json`), { force: true });
  return { ...slot, gen, record: whole };
}

function pushesOf(record: ClaimRecord | undefined): ReservationPush[] {
  if (record === undefined || !Array.isArray(record.pending)) return [];
  return record.pending.filter((p): p is ReservationPush => typeof (p as ReservationPush)?.taskId === "string" &&
    typeof (p as ReservationPush)?.anchor === "string" && Array.isArray((p as ReservationPush)?.claims));
}

/**
 * An unfinished id replays its saved draft under the same claims, including any sibling criteria in that draft.
 * A handoff after the lookup began can make its queue view stale, so that pass must read again before reserving.
 */
function takeHeldFollowUpClaims(root: string, parentId: string, claims: readonly string[], checked: ReadonlyMap<string, number>):
  HeldClaims | { busy: string } {
  const found = [...new Set(claims)].sort().map(claim => readClaimSlot(root, parentId, claim));
  const withId = found.filter(s => typeof s.record?.id === "string" && Array.isArray(s.record.files))
    .sort((a, b) => byTaskNumber(a.record!.id as string, b.record!.id as string));
  const replay = withId[0];
  let slots = found;
  let held: HeldClaims["held"];
  if (replay !== undefined) {
    const id = replay.record!.id as string;
    held = { id, files: replay.record!.files as TaskFileInput[] };
    const file = held.files.find(f => f.newFile === true);
    const siblings = file === undefined ? [] : heldFollowUpsOfTaskText(file.content).flatMap(h => h.claims);
    const keys = [...new Set([...withId.filter(s => s.record!.id === id).map(s => s.claim), ...siblings])].sort();
    slots = keys.map(c => found.find(s => s.claim === c) ?? readClaimSlot(root, parentId, c)).filter(s => s.record?.id === id);
  }
  const busy = slots.find(s => holderAlive(s.record?.holder) || (s.record?.completed !== undefined && checked.get(s.claim) !== s.gen));
  if (busy !== undefined) return { busy: busy.dir };
  const taken: ClaimSlot[] = [];
  try {
    for (const s of slots) {
      taken.push(advanceClaim(s, parentId, { ...s.record, holder: { pid: process.pid, token: CLAIM_TOKEN } }));
    }
  } catch (error) {
    for (const s of taken) advanceClaim(s, parentId, { ...s.record, holder: null });
    throw error;
  }
  const pending = [...new Map(taken.flatMap(s => pushesOf(s.record)).map(p => [`${p.taskId} ${p.anchor}`, p])).values()];
  return { slots: taken, claims: taken.map(s => s.claim), pending, ...(held === undefined ? {} : { held }) };
}

/** W1-T13944: writes the next generation of every claim `held` holds, as `record`. */
function rewriteHeldFollowUpClaims(held: HeldClaims, parentId: string, record: (slot: ClaimSlot) => Omit<ClaimRecord, "parent" | "claim">): void {
  held.slots = held.slots.map(slot => advanceClaim(slot, parentId, record(slot)));
}

/** W1-T13944: records, before the push, that the holder is about to push `push` for these criteria. */
function recordPendingPush(held: HeldClaims, parentId: string, push: ReservationPush): void {
  rewriteHeldFollowUpClaims(held, parentId, slot => ({ holder: { pid: process.pid, token: CLAIM_TOKEN },
    pending: [...pushesOf(slot.record), push] }));
}

function writeHeldFollowUpClaims(held: HeldClaims, parentId: string, id: string, files: readonly TaskFileInput[]): void {
  rewriteHeldFollowUpClaims(held, parentId, () => ({ id, files, holder: { pid: process.pid, token: CLAIM_TOKEN } }));
}

/** On handoff or explicit release, retire the replay. Otherwise keep the draft or pending reservation push. */
function finishHeldFollowUpClaims(slots: readonly ClaimSlot[], parentId: string, completed?: string): void {
  for (const slot of slots) {
    try {
      advanceClaim(slot, parentId, completed === undefined
        ? { ...slot.record, holder: null, pending: pushesOf(slot.record) } : { holder: null, completed });
    } catch (error) {
      if ((error as { claimTaken?: unknown }).claimTaken !== true) throw error;
    }
  }
}

/**
 * W1-T13944: a pass can stop after its held file stages but before it finishes its claims, so the pass that reuses that
 * file finishes them as handed off to it. Only a claim whose record names that id and whose holder is not alive is
 * finished; a live holder's claim and one naming another id are left as they are.
 */
function finishDeadHandoffs(slots: readonly ClaimSlot[], parentId: string, id: string): void {
  finishHeldFollowUpClaims(slots.filter(s => s.record?.id === id && !holderAlive(s.record.holder)), parentId, id);
}

/** W1-T13944: a pending push only a pass that holds every criterion it was for may take, so no two splits land one id. */
function adoptablePush(push: ReservationPush, held: HeldClaims): boolean {
  return push.claims.every(claim => held.claims.includes(claim));
}

export interface ParkedPrSubject {
  prNumber: number;
  prUrl: string;
  headSha: string;
  taskId?: string;
  isPlanFiling?: boolean;
  unmetCriteria: readonly { claim: string; proof?: string; reason?: string }[];
  /** W1-T13047: the plan files a plan filing adds or changes; a rebuild with no readable task file is built from them. */
  planFiles?: readonly string[];
}

export interface ParkedPrContext {
  runId: string;
  ledgerTaskId: string;
  nowIso: string;
  /** What parked the pull request; with the pull request it keys the one held task (invariant one-question). */
  cause: string;
  /** The escalation text the remedy replaces. */
  text: string;
  append: (row: { run_id: string; task_id: string; step: string } & Record<string, unknown>) => void;
  /**
   * W1-T13361: what this pass read of the pull request. With it a fix-on-pr row records the body digest and the red
   * checks, and actOnParkedPr does not take a fix-on-pr that dispatches nothing a second time at the same head, body and
   * red checks. Without it the remedy is judged per head and cause, as before.
   */
  observed?: ParkedPrObserved;
  /**
   * W1-T16834: the pull request's live head, read just before a close-and-rebuild acts. A head other than the one this
   * pass decided from files nothing and closes nothing. Absent, undefined or a throw: the close acts as before, and a later
   * pass reads the head again (the W1-T5749 contract).
   */
  readLiveHead?: () => string | undefined | Promise<string | undefined>;
}

/** W1-T13361: the state a later pass compares, and the sweep's own escalation for a ladder with no remedy left. */
export interface ParkedPrObserved {
  /** The digest of the pull request's body; undefined when the pass read no body. */
  bodyDigest: string | undefined;
  /** The red checks of the pull request, without the review's criteria. */
  redChecks: readonly string[];
  /** A red check's refusal line, where the check rollup carries one. */
  refusalLine(check: string): string | undefined;
  /** Opens one needs-human issue through the sweep's escalation. Absent on a pass that may not escalate (a light pass). */
  escalate?: (text: string, remediesTried?: ReadonlyArray<{ remedy: string; count: number }>) => void | Promise<void>;
  /** True when an open needs-human issue already names this pull request and head. */
  issueOpen(): boolean | Promise<boolean>;
  /**
   * How long the issue on a red plan filing waits for its author's own next push, counted from this head's first remedy
   * row, and only when `writtenByPerson` answers true: nobody is about to push to a filing the fleet wrote.
   */
  authorWait?: { ms: number; writtenByPerson(): Promise<boolean> };
}

/**
 * W1-T13361: true when the last fix-on-pr row taken for this pull request and cause recorded the head, the body digest
 * and the red checks this pass reads: the remedy left the pull request unchanged. A row that recorded no red checks was
 * written before the state was kept, and proves nothing. PURE.
 */
export function parkedPrUnchanged(ledger: readonly Record<string, unknown>[], pr: Pick<ParkedPrSubject, "prNumber" | "headSha">,
  cause: string, observed: Pick<ParkedPrObserved, "bodyDigest" | "redChecks">): boolean {
  const last = ledger.findLast(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber && r.cause === cause &&
    r.remedy === "fix-on-pr" && r.outcome === "taken");
  const names = (checks: readonly unknown[]) => JSON.stringify([...checks].map(String).sort());
  return last !== undefined && last.head_sha === pr.headSha && last.body_digest === observed.bodyDigest &&
    Array.isArray(last.red_checks) && names(last.red_checks) === names(observed.redChecks);
}

/**
 * An unchanged outcome leaves the remedy unapplied. The plan preflight verdict advances the ladder, while a stale
 * edit waits for a new task file read on the next pass.
 */
export interface ParkedPrOutcome { remedy: ParkedPrRemedy; reason: string; heldTaskId?: string; error?: string; unchanged?: true;
  staleEdit?: true;
  /** W1-T14042: the plan preflight checks whose verdict on the draft refused this landing; the remedy is spent for the call. */
  refusalChecks?: readonly string[];
  /** W1-T16834: the live head a close-and-rebuild found in place of the one it was decided at; nothing was filed or closed. */
  liveHeadSha?: string }

/** W1-T16834: the live head when it is readable and differs from `pr.headSha`; undefined when unread, unreadable or the same. */
async function movedLiveHead(pr: Pick<ParkedPrSubject, "headSha">, read: ParkedPrContext["readLiveHead"]): Promise<string | undefined> {
  if (read === undefined) return undefined;
  let live: string | undefined;
  try {
    live = await read();
  } catch {
    // deliberate: an unreadable head and an absent read have one remedy, the close as before; the next pass reads again.
    return undefined;
  }
  return live !== undefined && live !== pr.headSha ? live : undefined;
}

/**
 * W1-T13830, invariant:retry-on-transient: the sorted check names of the first refused or set-aside entry's plan
 * preflight failures. Undefined for anything that is not a verdict on the draft: no failures, a timed-out preflight,
 * or a red that main alone has. PURE.
 */
export function planPreflightRefusalChecks(landed: Pick<TaskFilesLandingResult, "refused" | "setAside">): string[] | undefined {
  const entry = landed.refused[0] ?? landed.setAside[0];
  if (entry === undefined || (entry.failures?.length ?? 0) === 0 || entry.timedOut === true || entry.mainRed === true) return undefined;
  return [...new Set(entry.failures!.map(f => f.check))].sort();
}

/** W1-T13830: the input a split or rebuild acts on: the head, the task file (or the plan files) and the moved criteria. */
function remedyInputDigest(remedy: ParkedPrRemedy, pr: ParkedPrSubject, shard: ParkedPrShard | undefined,
  decision: ParkedPrDecision): string {
  const source = shard === undefined ? { planFiles: [...new Set(pr.planFiles ?? [])].sort() } : { relPath: shard.relPath, text: shard.text };
  return createHash("sha256").update(JSON.stringify({ remedy, head: pr.headSha, source,
    criteria: decision.inputCriteria.map(c => c.claim).sort() })).digest("hex");
}

/**
 * R4: the answer the fix lane passes to openEscalationStandDownReason. An operator's answer, or else a fix-on-pr row for
 * this pull request and head, releases the open-escalation stand-down; for any other pull request or head it stands.
 */
export function openEscalationRelease(pendingAnswer: { spent?: true; fleetAnswered?: true } | undefined, ledger: readonly Record<string, unknown>[],
  prNumber: number | undefined, headSha: string): { spent?: true; fleetAnswered?: true } | undefined {
  if (pendingAnswer !== undefined) return pendingAnswer;
  return prNumber !== undefined && ledger.some(row => row.step === PARKED_PR_REMEDY_STEP && row.pr_number === prNumber &&
    row.head_sha === headSha && row.remedy === "fix-on-pr" && row.outcome === "taken") ? {} : undefined;
}

/** W1-T13361: the fields a row keeps of the state a pass read; none when the pass handed no state over. */
function observedFields(observed: ParkedPrObserved | undefined): Record<string, unknown> {
  if (observed === undefined) return {};
  return { ...(observed.bodyDigest === undefined ? {} : { body_digest: observed.bodyDigest }), red_checks: [...observed.redChecks].sort() };
}

/** Acts on `decision`: one row, and for a split or a close one held task. A later pass reuses that task. */
export async function takeParkedPrRemedy(pr: ParkedPrSubject, decision: ParkedPrDecision, ledger: readonly Record<string, unknown>[],
  host: ParkedPrHost, ctx: ParkedPrContext): Promise<ParkedPrOutcome> {
  const row = { run_id: ctx.runId, task_id: ctx.ledgerTaskId, step: PARKED_PR_REMEDY_STEP, pr_number: pr.prNumber,
    head_sha: pr.headSha, cause: ctx.cause, remedy: decision.remedy, text: ctx.text.slice(0, 2000) };
  if (decision.remedy === "plan-lint-retry") {
    // W1-T16837: the row is written before the review runs, so a retry refused, held or cut off is spent at this head,
    // as a taken fix-on-pr is (W1-T13361); the review's own review.plan_lint_retry row records what it decided.
    ctx.append({ ...row, outcome: "taken", reason: decision.reason });
    if (host.retryPlanLint === undefined) {
      return { remedy: decision.remedy, reason: decision.reason, error: "this host runs no plan-lint retry" };
    }
    try {
      await host.retryPlanLint(pr);
    } catch (error) {
      return { remedy: decision.remedy, reason: decision.reason, error: String((error as Error)?.message ?? error) };
    }
    return { remedy: decision.remedy, reason: decision.reason };
  }
  if (decision.remedy === "fix-on-pr") {
    // W1-T13361: with the pass's state in hand the row records it, and a changed body or red check writes a new row.
    const written = ctx.observed !== undefined ? parkedPrUnchanged(ledger, pr, ctx.cause, ctx.observed)
      : ledger.some(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber &&
        r.head_sha === pr.headSha && r.cause === ctx.cause && r.remedy === "fix-on-pr" && r.outcome === "taken");
    if (!written) ctx.append({ ...row, outcome: "taken", reason: decision.reason, ...observedFields(ctx.observed) });
    return { remedy: decision.remedy, reason: decision.reason };
  }
  // W1-T13944: a split reuses a row only when that row's held task carries every criterion this split moves. With the
  // plan and the landing queue in hand, a split reuses no row at all: a held follow-up stops the next one only while it
  // exists there (or a claim names it), and a row outlives a held file removed unmerged, or a trailer that names another
  // task. A split row, including a successful first filing, is never evidence that a close-and-rebuild was completed:
  // overlap can become known after the PR changes, and that held follow-up is not its rebuild.
  const asked = decision.inputCriteria.map(c => c.claim);
  const splitReadsPlan = decision.remedy === "split-follow-up" && host.readHeldFollowUps !== undefined;
  // W1-T15108: a close-and-rebuild also reuses a taken close-and-rebuild row for this pull request and head under any cause,
  // so a second pass that reads the same head under another cause files no second rebuild.
  const rebuildOfHead = (r: Record<string, unknown>) => decision.remedy === "close-and-rebuild" &&
    r.remedy === "close-and-rebuild" && r.head_sha === pr.headSha;
  const prior = splitReadsPlan ? undefined : ledger.findLast(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber &&
    (r.cause === ctx.cause || rebuildOfHead(r)) && r.outcome === "taken" && typeof r.held_task_id === "string" && (decision.remedy !== "split-follow-up"
      ? r.remedy !== "split-follow-up"
      : Array.isArray(r.criteria) && asked.every(claim => (r.criteria as unknown[]).includes(claim))));
  if (prior !== undefined) {
    return { remedy: prior.remedy as ParkedPrRemedy, heldTaskId: prior.held_task_id as string,
      reason: `held task ${String(prior.held_task_id)} was filed for this pull request and cause; this pass reuses it` };
  }
  // W1-T16834: a close acts only on the head it was decided at. The sweep's own update-branch can move the head after the
  // pass's list was read; that head has had no review, so nothing is filed or closed and the next pass decides from it.
  const headMoved = async (heldTaskId?: string): Promise<ParkedPrOutcome | undefined> => {
    const liveHeadSha = await movedLiveHead(pr, ctx.readLiveHead);
    if (liveHeadSha === undefined) return undefined;
    ctx.append({ run_id: ctx.runId, task_id: ctx.ledgerTaskId, step: "sweep.head_moved", pr_number: pr.prNumber, pr_url: pr.prUrl,
      snapshot_head_sha: pr.headSha, live_head_sha: liveHeadSha, remedy: decision.remedy,
      ...(heldTaskId === undefined ? {} : { held_task_id: heldTaskId }) });
    const moved = `head moved from ${pr.headSha.slice(0, 8)} to ${liveHeadSha.slice(0, 8)} `;
    return { remedy: decision.remedy, liveHeadSha, reason: moved + (heldTaskId === undefined
      ? "since this pass's snapshot, so the close-and-rebuild files nothing and closes nothing; the next pass decides from the live head (W1-T16834)"
      : `before the close ran, so nothing is closed and rebuild ${heldTaskId} stays held; the next pass decides from the live head (W1-T19925)`) };
  };
  const movedBefore = decision.remedy === "close-and-rebuild" ? await headMoved() : undefined;
  if (movedBefore !== undefined) return movedBefore;
  let inputDigest: string | undefined;
  let refusalChecks: string[] | undefined;
  let landingRebuildId: string | undefined;
  try {
    const closed = decision.remedy === "close-and-rebuild";
    const read = pr.taskId === undefined ? undefined : await host.readTaskShard(pr.taskId);
    const target = read?.target ?? host.planFilingTarget;
    // W1-T13944, invariant:one-held-follow-up-per-criterion: the plan and the landing queue, not the ledger, say what was
    // filed, one task and criterion at a time. W1-T16852: a close-and-rebuild takes the same claim, one on its pull
    // request and head, so a pass that reads no rebuild while another pass is filing one reserves no id. Each claim's
    // generation is read before the plan and the queue are, so a claim completed after that read refuses this pass.
    const split = decision.remedy === "split-follow-up" && read?.outcome === "read";
    const claimRoot = split || closed ? host.heldFollowUpClaimRoot : undefined;
    const claimParent = split ? pr.taskId! : pr.taskId ?? pr.prUrl;
    const claimKeys = split ? asked : [rebuildClaimKey(pr)];
    const checked = new Map(claimRoot === undefined ? [] : claimKeys.map(key =>
      [key, claimGeneration(heldClaimDir(claimRoot, claimParent, key))]));
    // W1-T15108, one rebuild per pull request head: a held rebuild already in the landing queue or on the plan for this
    // pull request and head is reused, whatever this pass's ledger view holds.
    const filed = closed && host.readHeldRebuilds !== undefined
      ? (await host.readHeldRebuilds(target)).filter(h => h.prUrl === pr.prUrl && h.headSha === pr.headSha).map(h => h.id).sort(byTaskNumber)[0]
      : undefined;
    if (filed !== undefined) {
      // W1-T16858: as a split's reuse does, finish the rebuild claim a dead pass left naming this rebuild, so no later pass
      // replays its draft once the rebuild has left the plan and the queue.
      if (claimRoot !== undefined) finishDeadHandoffs([readClaimSlot(claimRoot, claimParent, rebuildClaimKey(pr))], claimParent, filed);
      // A prior landing may have succeeded before closing the PR failed (or the pass may have died between them).
      // Reusing the queued task is not a completed close-and-rebuild until this PR is actually closed.
      const movedAtReuse = await headMoved(filed); // W1-T19925: a push since the first read keeps the pull request open
      if (movedAtReuse !== undefined) return movedAtReuse;
      await host.closePr(pr.prUrl, `Closed by the sweep: the held rebuild task ${filed} already carries this pull request's ` +
        `findings and head. Answer it in the inbox and the rebuild runs.`);
      ctx.append({ ...row, outcome: "taken", reason: decision.reason, held_task_id: filed, reused: true });
      return { remedy: decision.remedy, heldTaskId: filed, reason: `held rebuild ${filed} for this pull request and head is on ` +
        "the plan or in the task-files landing queue; this pass reuses it (W1-T15108)" };
    }
    // W1-T13047: a plan filing with no readable task file is rebuilt from the pull request's own plan files.
    const fromPr = read?.outcome !== "read" && closed && pr.isPlanFiling === true;
    if (read?.outcome === "refused" && (!fromPr || (read.target === undefined && read.reason !== "task-absent"))) {
      throw new Error(read.reason);
    }
    if (!fromPr && read === undefined) throw new Error("the task file of the pull request cannot be read");
    if (fromPr && (pr.planFiles ?? []).length === 0) throw new Error("the plan files the pull request adds or changes cannot be read");
    if (target === undefined) throw new Error("the repository for the held plan rebuild cannot be resolved");
    // W1-T14344: the held task is a NEW file, so it is filed where the switch sends a new task; the parent's edit stays in `target`.
    const filingTarget = newTaskFileTarget(host, target);
    // W1-T13944: a criterion a held follow-up already carries is not moved again.
    const followUps = split && host.readHeldFollowUps !== undefined ? await heldFollowUpsIn(host.readHeldFollowUps, target, filingTarget) : [];
    const held = heldFollowUpsByClaim(followUps, pr.taskId!, asked);
    if (claimRoot !== undefined && held.size > 0) {
      // A pass can stop after the file stages but before landing returns its result. Its next observer can finish the handoff.
      const matchedIds = new Set(held.values());
      for (const file of followUps.filter(h => matchedIds.has(h.id))) {
        finishDeadHandoffs(file.claims.map(c => readClaimSlot(claimRoot, pr.taskId!, c)), pr.taskId!, file.id);
      }
    }
    if (held.size > 0 && asked.every(claim => held.has(claim))) {
      const reusable = [...held.values()].sort(byTaskNumber)[0]!;
      ctx.append({ ...row, outcome: "taken", reason: decision.reason, held_task_id: reusable, reused: true, criteria: asked });
      return { remedy: decision.remedy, heldTaskId: reusable, reason: `held follow-up ${reusable} of ${pr.taskId} for these ` +
        "criteria is on the plan or in the task-files landing queue; this pass reuses it (W1-T13944)" };
    }
    let moving = held.size === 0 ? decision : { ...decision, inputCriteria: decision.inputCriteria.filter(c => !held.has(c.claim)) };
    // W1-T13830: the plan preflight refused this same input before, so a retry would get the same verdict.
    inputDigest = remedyInputDigest(moving.remedy, pr, read?.outcome === "read" ? read.shard : undefined, moving);
    const last = ledger.findLast(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber && r.cause === ctx.cause &&
      r.remedy === decision.remedy);
    if (last?.outcome === "refused" && last.input_digest === inputDigest && Array.isArray(last.refusal_checks) &&
        last.refusal_checks.length > 0) {
      return { remedy: decision.remedy, unchanged: true, reason: `the ${decision.remedy} remedy was refused by the plan preflight ` +
        `(${last.refusal_checks.map(String).join(", ")}) at this head, task file and criteria, so it is not tried again (W1-T13830)` };
    }
    // W1-T14506: the lines the pull request adds, read once per pass; any failure leaves W1-T14454's `grep: .` proof.
    let addedLines: Readonly<Record<string, readonly string[]>> = {};
    if (fromPr && host.readPrAddedLines !== undefined) {
      try { addedLines = await host.readPrAddedLines(pr.prUrl); } catch {
        // deliberate: an unreadable patch only costs the rebuild its content proof, never the rebuild itself; every plan file
        // with no task id then keeps the `grep: .` proof of W1-T14454, and the next pass reads the patch again.
        addedLines = {};
      }
    }
    const draftFiles = (id: string) => read?.outcome === "read" ? heldTaskFiles(read.shard, pr.taskId!, id, moving, pr, ctx)
      : heldPlanRebuildFiles(id, moving, pr, ctx, addedLines);
    const drafts = draftFiles(DRAFT_TASK_ID);
    // W1-T14042, invariant:no-refused-draft: the drafts meet the plan linter's invariant rule before an id is reserved.
    const violations = read?.outcome === "read" ? draftInvariantViolations(drafts, read.shard, pr.taskId!, target.owner) : [];
    if (violations.length > 0) {
      const checks = [...new Set(violations.map(v => v.check))].sort();
      const reason = `the ${decision.remedy} draft fails the plan linter's ${checks.join(", ")} rule, so no id is reserved ` +
        `and nothing lands (W1-T14042): ${violations[0]!.message}`;
      ctx.append({ ...row, outcome: "refused", reason, input_digest: inputDigest, refusal_checks: checks });
      return { remedy: decision.remedy, unchanged: true, reason };
    }
    const refusals = await draftMachineFilingRefusals(drafts, target, filingTarget, host);
    if (refusals.length > 0) {
      const checks = [...new Set(refusals.flatMap(refusal =>
        [...refusal.matchAll(/(?:^|; )[\w-]+: ([\w-]+): /g)].map(match => match[1]!)))].sort();
      const reason = `the ${decision.remedy} draft was refused by the plan preflight: ${refusals.join("; ")}`;
      ctx.append({ ...row, outcome: "refused", reason, input_digest: inputDigest, refusal_checks: checks });
      return { remedy: decision.remedy, unchanged: true, reason, refusalChecks: checks };
    }
    if (split && host.staleEditBeforeReserve !== undefined) {
      const reason = await host.staleEditBeforeReserve(target, read.shard);
      if (reason !== undefined) return { remedy: decision.remedy, unchanged: true, staleEdit: true, reason };
    }
    const claim = claimRoot === undefined ? undefined
      : takeHeldFollowUpClaims(claimRoot, claimParent, split ? moving.inputCriteria.map(c => c.claim) : claimKeys, checked);
    if (claim !== undefined && "busy" in claim) {
      throw new Error(split
        ? `another pass holds the claim or just handed off the held follow-up of ${pr.taskId} ` +
          `for a criterion of this split (${claim.busy}); this pass reserves no id (W1-T13944)`
        : `another pass holds the claim or just handed off the held rebuild of ${pr.prUrl} at ${pr.headSha} ` +
          `(${claim.busy}); this pass reserves no id, and its next pass reads the plan and the queue again (W1-T16852)`);
    }
    let heldTaskId: string;
    let files: TaskFileInput[];
    let landed: Awaited<ReturnType<ParkedPrHost["landTaskFiles"]>>;
    try {
      if (claim?.held !== undefined) {
        ({ id: heldTaskId, files } = claim.held);
        if (split) moving = { ...moving, inputCriteria: moving.inputCriteria.filter(c => claim.claims.includes(c.claim)) };
      } else {
        // A push that went through before its id reached the claim: the pass that pushed it died, and this one holds every
        // criterion it was for. A push for other criteria too stays for the pass that holds them all (W1-T13944).
        let adopted: string | undefined;
        for (const push of claim?.pending ?? []) {
          if (adoptablePush(push, claim!) && host.reservationHeld !== undefined && await host.reservationHeld(push.taskId, push.anchor, filingTarget)) {
            adopted = push.taskId;
            break;
          }
        }
        const moved = split ? moving.inputCriteria.map(c => c.claim) : claimKeys;
        heldTaskId = adopted ?? await host.reserveTaskId(filingTarget, claim === undefined ? undefined : (taskId, anchor) => {
          recordPendingPush(claim, claimParent, { taskId, anchor, claims: moved });
        });
        files = draftFiles(heldTaskId);
        if (claim !== undefined) writeHeldFollowUpClaims(claim, claimParent, heldTaskId, files);
      }
      if (closed) landingRebuildId = heldTaskId;
      landed = await landHeldTaskFiles(host, files, target, filingTarget);
    } catch (error) {
      if (claim !== undefined) finishHeldFollowUpClaims(claim.slots, claimParent);
      throw error;
    }
    if ((landed.refusalChecks?.length ?? 0) > 0) refusalChecks = [...landed.refusalChecks!].sort();
    const heldFile = files.find(f => f.newFile === true) ?? files[0]!;
    const heldRefusal = landed.refused?.find(r => r.relPath === heldFile.relPath);
    const fileStaged = heldRefusal === undefined && landed.staged?.includes(heldFile.relPath) === true;
    const heldStaged = split && fileStaged;
    if (claim !== undefined) {
      const completed = fileStaged || heldRefusal?.setAside === true || heldRefusal?.reservationReleased === true;
      finishHeldFollowUpClaims(claim.slots, claimParent, completed ? heldTaskId : undefined);
    }
    const otherRefusals = (landed.refused ?? []).filter(r => r.relPath !== heldFile.relPath).map(r => r.reason);
    const landingError = closed && heldRefusal !== undefined ? heldRefusal.reason
      : landed.error ?? (split ? heldRefusal?.reason : undefined);
    const partial = heldStaged && otherRefusals.length > 0;
    if (landingError !== undefined && !partial) throw new Error(`the task files did not land: ${landingError}`);
    landingRebuildId = undefined;
    const partialRefusal = partial ? [...new Set([...otherRefusals, ...(landingError === undefined ? [] : [landingError])])].join("; ") : undefined;
    let landingPrUrl = landed.prUrl;
    if (closed) {
      // W1-T19925: the landing takes minutes, so the head is read again (#25351 was closed 24 s after its fix was pushed).
      const movedAtClose = await headMoved(heldTaskId);
      if (movedAtClose !== undefined) return movedAtClose;
      // The result can name a sealed landing while this record waits for a later batch, so the row and reason claim
      // no landing then. The close comment still names where the staged record waits to land (W1-T15161 criterion 3).
      const queuedOnly = landingPrUrl !== undefined && fileStaged && claimRoot !== undefined &&
        heldRebuildQueuedOutsideLanding(claimRoot, heldFile, landingPrUrl);
      if (queuedOnly) landingPrUrl = undefined;
      const location = landed.prUrl !== undefined && fileStaged
        ? `. Its record waits to land in ${landed.prUrl}. Answer it in the inbox once it lands.`
        : `${landed.prUrl === undefined ? "" : `, filed in ${landed.prUrl}`}. Answer it in the inbox and the rebuild runs.`;
      await host.closePr(pr.prUrl, `Closed by the sweep (${pr.isPlanFiling === true ? "W1-T13047" : "W1-T12709"}): ` +
        `${pr.isPlanFiling === true ? "the plan-scoped round on this plan filing is exhausted, so it" : "no part of this pull request"} ` +
        `can merge without operator input. The held rebuild task ${heldTaskId} carries the question and this pull request's findings` +
        location);
    }
    ctx.append({ ...row, outcome: "taken", reason: decision.reason, held_task_id: heldTaskId,
      criteria: moving.inputCriteria.map(c => c.claim), ...(landingPrUrl === undefined ? {} : { landing_pr_url: landingPrUrl }),
      ...(closed ? { closed: true } : {}),
      ...(partialRefusal === undefined ? {} : { partial_refusal: partialRefusal, ...(refusalChecks === undefined ? {} : { refusal_checks: refusalChecks }) }) });
    return { remedy: decision.remedy, heldTaskId,
      reason: `${decision.reason}: held task ${heldTaskId}${landingPrUrl === undefined ? "" : ` (${landingPrUrl})`}` +
        `${partialRefusal === undefined ? "" : `; the landing refused the edit of the parent task file: ${partialRefusal}`}` };
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    ctx.append({ ...row, outcome: "refused", reason, ...(inputDigest === undefined ? {} : { input_digest: inputDigest }),
      ...(landingRebuildId === undefined ? {} : { reserved_id: landingRebuildId }),
      ...(refusalChecks === undefined ? {} : { refusal_checks: refusalChecks }) });
    return { remedy: decision.remedy, error: reason, ...(refusalChecks === undefined ? {} : { refusalChecks }),
      reason: `the ${decision.remedy} remedy could not act, and the next pass tries it again: ${reason}` };
  }
}

/** The landing writes this record with the file's acceptance, and adds its PR URL after publication. */
function heldRebuildQueuedOutsideLanding(root: string, file: TaskFileInput, prUrl: string): boolean {
  const text = readFileIfExists(join(root, "state", "task-files-landing-pending", `${file.relPath}.meta.json`));
  if (text === undefined) return false; // The landing may have merged and cleared the queue.
  const pending = JSON.parse(text) as { claim?: string; proof?: string; prUrl?: string };
  return pending.claim === file.claim && pending.proof === file.proof && pending.prUrl !== prUrl;
}

const sameCatalog = (a: ParkedPrTarget, b: ParkedPrTarget): boolean => a.owner === b.owner && a.repo === b.repo;

/**
 * W1-T14344 (the W1-T12200 rule): the repository a NEW held task file is filed in. With the task kind switched to the plan
 * destination it is the destination. With the switch off, or the kind not listed, it is `parent`, the repository of the
 * parent task, as before. An unreadable switch is a refusal: a new file never falls back to a repository it guessed.
 */
function newTaskFileTarget(host: Pick<ParkedPrHost, "resolveTaskDestination">, parent: ParkedPrTarget): ParkedPrTarget {
  const resolved = host.resolveTaskDestination?.();
  if (resolved === undefined || resolved.outcome === "off" || resolved.outcome === "not_listed") return parent;
  if (resolved.outcome === "unreadable") {
    throw new Error(`the repository for a new task file cannot be resolved (W1-T14344): ${resolved.reason}`);
  }
  return { owner: resolved.owner, repo: resolved.repo, checkoutDir: resolved.checkoutDir };
}

/** W1-T14344: the held follow-ups of both repositories when the new file and the parent's edit are filed apart. */
async function heldFollowUpsIn(read: NonNullable<ParkedPrHost["readHeldFollowUps"]>, parent: ParkedPrTarget,
  filingTarget: ParkedPrTarget): Promise<readonly HeldFollowUp[]> {
  const held = await read(parent);
  if (sameCatalog(parent, filingTarget)) return held;
  const ids = new Set(held.map(h => h.id));
  return [...held, ...(await read(filingTarget)).filter(h => !ids.has(h.id))];
}

/**
 * W1-T14344: lands the new held file in `filingTarget` and the parent's edit in `parent`. In one repository it is the one
 * landing call of before. Apart, the new file lands first, and the edit that moves criteria out of the parent lands only
 * once the file that carries them is staged; an edit the second landing could not stage is a refusal of that edit.
 */
async function landHeldTaskFiles(host: Pick<ParkedPrHost, "landTaskFiles">, files: readonly TaskFileInput[], parent: ParkedPrTarget,
  filingTarget: ParkedPrTarget): ReturnType<ParkedPrHost["landTaskFiles"]> {
  if (sameCatalog(parent, filingTarget)) return host.landTaskFiles(files, parent);
  const fresh = files.filter(f => f.newFile === true), edits = files.filter(f => f.newFile !== true);
  const filed = await host.landTaskFiles(fresh, filingTarget);
  const freshRefused = (filed.refused ?? []).some(r => fresh.some(f => f.relPath === r.relPath));
  const freshWaits = filed.staged === undefined || fresh.every(f => filed.staged!.includes(f.relPath));
  if (edits.length === 0 || filed.error !== undefined || freshRefused || !freshWaits) return filed;
  const edited = await host.landTaskFiles(edits, parent);
  const unstaged = edited.error === undefined ? []
    : edits.filter(f => !(edited.refused ?? []).some(r => r.relPath === f.relPath)).map(f => ({ relPath: f.relPath, reason: edited.error! }));
  const checks = [...(filed.refusalChecks ?? []), ...(edited.refusalChecks ?? [])];
  return {
    ...(filed.prUrl === undefined ? {} : { prUrl: filed.prUrl }),
    ...(checks.length === 0 ? {} : { refusalChecks: [...new Set(checks)] }),
    ...(filed.staged === undefined && edited.staged === undefined ? {} : { staged: [...(filed.staged ?? []), ...(edited.staged ?? [])] }),
    refused: [...(filed.refused ?? []), ...(edited.refused ?? []), ...unstaged],
  };
}

const DRAFT_TASK_ID = "W1-T0";

function tasksOfText(text: string): Array<Task | null> {
  const seq = parseDocument(text).toJSON() as unknown;
  return Array.isArray(seq) ? seq as Array<Task | null> : [];
}

function taskOfText(text: string, taskId: string): Task | undefined {
  return tasksOfText(text).find(task => task?.id === taskId) ?? undefined;
}

/** W1-T14042: the plan linter's invariant rule on each file the remedy would draft, as the changed-task pass applies it. */
function draftInvariantViolations(drafts: readonly TaskFileInput[], shard: ParkedPrShard, taskId: string,
  owner: string): ReturnType<typeof invariantSlugViolations> {
  const base = taskOfText(shard.text, taskId);
  return drafts.flatMap(file => {
    const draft = taskOfText(file.content, file.newFile === true ? DRAFT_TASK_ID : taskId)!;
    const require = designContractChanged(file.newFile === true ? undefined : base, draft) || declaresDesignInvariant(draft);
    return invariantSlugViolations(draft, { requireDesignInvariantDeclaration: require, taskRepoOwner: owner });
  });
}

async function draftMachineFilingRefusals(drafts: readonly TaskFileInput[], parent: ParkedPrTarget, filingTarget: ParkedPrTarget,
  host: ParkedPrHost): Promise<string[]> {
  const machineFiles = drafts.filter(file => tasksOfText(file.content).some(task => task?.author_class === "machine"));
  if (machineFiles.length === 0) return [];
  const records = machineFiles.flatMap(file => parseTasksFromYaml(file.content, file.relPath));
  const machine = records.filter(task => task.author_class === "machine");
  const byId = new Map(records.map(task => [task.id, task]));
  // A split depends on its parent, and a copied task can also depend on records in other shards or catalogs.
  const missing = new Set(machine.flatMap(task => task.depends_on).filter(id => !byId.has(id)));
  for (const id of missing) {
    const read = await host.readTaskShard(id);
    if (read.outcome === "refused" && read.reason !== "task-absent") throw new Error(read.reason);
    const task = read.outcome === "read" ? taskOfText(read.shard.text, id) : undefined;
    if (task !== undefined) byId.set(id, task);
  }
  const catalog = { tasks: [...byId.values()], byId };
  return machineFiles.flatMap(file => {
    const checkout = file.newFile === true ? filingTarget.checkoutDir : parent.checkoutDir;
    const codeCheckout = host.planFilingTarget?.checkoutDir ?? checkout;
    const refused = machineShardFilingRefusal(file.content, file.relPath, { catalog,
      pathExists: path => existsSync(join(checkout, path)) || existsSync(join(codeCheckout, path)) });
    return refused === undefined ? [] : [refused];
  });
}

/** W1-T13045: the cause a stand-down hold's remedy row names, `stand-down:<site>`. */
export function standDownHoldCause(site: string): string {
  return `stand-down:${site}`;
}

/** True when a parked_pr.remedy row already names the stand-down hold at `site` for this pull request and head. */
export function standDownHoldRemedied(ledger: readonly Record<string, unknown>[], prNumber: number, headSha: string, site: string): boolean {
  return ledger.some(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === prNumber && r.head_sha === headSha &&
    r.cause === standDownHoldCause(site) && r.remedy === "fix-on-pr" && r.outcome === "taken");
}

/**
 * W1-T13045: the fix lane stood down (W1-T10339) and nothing it read has changed, so a dispatch would stand down again
 * with no worker. The hold stays, but it opens no needs-human issue: it writes one fix-on-pr row for this pull request,
 * head and stand-down site. A new head, a new task contract or body, or the held-escalation ladder releases the hold.
 */
export function standDownHoldRemedy(pr: ParkedPrSubject, hold: { site: string; reason: string }, ledger: readonly Record<string, unknown>[],
  host: ParkedPrHost, ctx: Omit<ParkedPrContext, "cause" | "text">): Promise<ParkedPrOutcome> {
  const decision: ParkedPrDecision = { remedy: "fix-on-pr", inputCriteria: [],
    reason: `the fix lane stood down at ${hold.site} and nothing it read has changed, so the hold stays until a new head, ` +
      "a new task contract or body, or the held-escalation ladder releases it; no needs-human issue is opened" };
  return takeParkedPrRemedy(pr, decision, ledger, host, { ...ctx, cause: standDownHoldCause(hold.site), text: hold.reason });
}

function withDesignLine(design: string, line: string): string {
  const kept = design.replace(/\s+$/, "");
  return kept === "" ? `${line}\n` : `${kept}\n${line}\n`;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
}

/** The held task, and for a split the amended task file that no longer carries the moved criteria. */
function heldTaskFiles(shard: { relPath: string; text: string }, taskId: string, heldTaskId: string, decision: ParkedPrDecision,
  pr: ParkedPrSubject, ctx: ParkedPrContext): TaskFileInput[] {
  const doc = parseDocument(shard.text);
  const seq = doc.contents;
  const index = isSeq(seq) ? seq.items.findIndex(node => isMap(node) && (node.toJSON() as { id?: unknown }).id === taskId) : -1;
  const item = isSeq(seq) ? seq.items[index] : undefined;
  if (!isMap(item)) throw new Error(`${shard.relPath} does not declare ${taskId}`);
  const task = item.toJSON() as Record<string, unknown>;
  const acceptance = Array.isArray(task.acceptance) ? task.acceptance as { claim?: unknown }[] : [];
  const split = decision.remedy === "split-follow-up";
  const claims = new Set(decision.inputCriteria.map(c => c.claim));
  const moved = split ? acceptance.filter(c => typeof c.claim === "string" && claims.has(c.claim)) : acceptance;
  if (split && moved.length !== claims.size) throw new Error(`a criterion that needs input is not in ${shard.relPath}`);
  const question = (`Pull request ${pr.prUrl} (task ${taskId}) cannot ${split ? "meet these criteria" : "merge"} without your ` +
    `input. ${[...claims].map(c => `"${c}"`).join("; ")}${claims.size > 0 ? ". " : ""}What it needs: ${ctx.text}`).slice(0, 1500);
  const findings = pr.unmetCriteria.map(c => `- ${c.claim}: ${c.reason ?? "unmet"}`).join("\n");
  // W1-T14747: moved_from is the provenance the mover (W1-T13680) wrote into the source copy; a new id was copied from no public commit.
  const { pr: _pr, note: _note, moved_from: _moved, ...rest } = task;
  const dependsOn = Array.isArray(task.depends_on) ? task.depends_on : [];
  // W1-T14042: the parent keeps its invariants; a parent filed before W1-T11746 gains the one line the rule asks for.
  const design = typeof task.design === "string" ? task.design : "";
  const declares = declaresDesignInvariant({ design });
  const filedBefore = `NO-INVARIANTS: ${taskId} was filed before declared invariants (W1-T11746) and declares none; ` +
    "this edit only moves criteria.";
  const heldDesign = !declares ? withDesignLine(design, filedBefore) : !split ? design
    : withDesignLine(design.split("\n").filter(line => !INVARIANT_DECL_RE.test(line) && !NO_INVARIANTS_RE.test(line)).join("\n"),
      `NO-INVARIANTS: this held follow-up of ${taskId} carries only criteria that map no invariant; ${taskId} keeps its ` +
      "invariants and their proofs.");
  const held = { ...rest, id: heldTaskId, design: heldDesign, title: `${String(task.title)} (${split ? "held follow-up" : "held rebuild"})`,
    depends_on: split ? [taskId, ...dependsOn.filter(d => d !== taskId)] : dependsOn, status: "queued", attempts: 0,
    acceptance: moved, needs_input: { question, source_pr: pr.prUrl, asked_at: ctx.nowIso },
    rationale: `${split ? `FOLLOW-UP of ${taskId}` : `REBUILD of ${taskId}`}, filed by the sweep (W1-T12709) from ${pr.prUrl} at ` +
      `${pr.headSha}: ${decision.reason}.\nFINDINGS of the pull request:\n${findings || "- no unmet criterion was recorded"}\n` +
      `${typeof task.rationale === "string" ? task.rationale : ""}` };
  const dir = shard.relPath.includes("/tasks.d/") ? posix.dirname(shard.relPath) : posix.join(posix.dirname(shard.relPath), "tasks.d");
  const heldRel = `${dir}/${heldTaskId}-${slug(String(task.title))}.yaml`;
  const concerns = subsystemsOf(held as Task, undefined, undefined, shardSlugFromPath(heldRel)?.text.toLowerCase());
  if (concerns.size >= 2 && task.risk !== "high") {
    Object.assign(held, { risk: "high", band_meaning: "span" });
    held.rationale += `\nRaised risk:${String(task.risk)} to risk:high, band_meaning:span for ${concerns.size} concerns ` +
      `(${[...concerns].sort().join(", ")}) counted at ${heldRel}.\n`;
  }
  const files: TaskFileInput[] = [{ relPath: heldRel, content: stringify([held], { lineWidth: 0 }),
    claim: `the held ${split ? "follow-up" : "rebuild"} task ${heldTaskId} for ${pr.prUrl} is filed`, proof: `grep: id: ${heldTaskId} in ${heldRel}`, newFile: true }];
  if (split) {
    const node = item.get("acceptance", true);
    if (isSeq(node)) node.items = node.items.filter(c => !(isMap(c) && claims.has(String((c.toJSON() as { claim?: unknown }).claim))));
    if (!declares) doc.setIn([index, "design"], withDesignLine(design, filedBefore));
    doc.setIn([index, "rationale"], `${typeof task.rationale === "string" ? task.rationale : ""}\nMOVED to ${heldTaskId} by the sweep ` +
      `(W1-T12709): ${moved.length} criteria that need operator input, so ${pr.prUrl} merges on the rest.\n`);
    files.push({ relPath: shard.relPath, content: doc.toString({ lineWidth: 0 }),
      claim: `${taskId} no longer carries the criteria moved to ${heldTaskId}`, proof: `grep: MOVED to ${heldTaskId} in ${shard.relPath}` });
  }
  return files.map(file => ({ ...file, content: reparkStaleRuling(file.content, file.relPath) }));
}

/**
 * W1-T14506: the first line a pull request adds to a plan file that can prove the file: not blank, not lone punctuation, and
 * free of " in " (a proof reads `grep: <pattern> in <path>`), escaped as a basic regular expression. Undefined when the file
 * adds no such line, and the caller keeps `.`. PURE.
 */
export function proofLineOf(added: readonly string[] | undefined): string | undefined {
  for (const raw of added ?? []) {
    const line = raw.replace(/\r$/, "").trim();
    // A line of only YAML or markdown punctuation names nothing the plan file says.
    if (line === "" || /^[-.[\]{}|>:,?&*!%@`"'#~=]+$/.test(line) ||` ${line} `.includes(" in ") || /[\r\n]/.test(line)) continue;
    return line.replace(/[\\.[\]*^$]/g, "\\$&");
  }
  return undefined;
}

/**
 * W1-T13047: the held rebuild of a plan filing whose task file cannot be read. Its files are the plan files the pull
 * request adds or changes, and its rationale carries the red gates, the refusal and the plan files' paths.
 * W1-T14454: the record carries the verify and risk keys the ops gate requires, and every proof is a `grep:` proof. The
 * sweep knows the pull request's plan paths, not their content, so a path with no task id is proven by `grep: .`: the
 * file is there and not empty once the rebuild lands it.
 * W1-T14506: when the host reads the lines the pull request adds, a path with no task id is proven by one of them instead
 * (proofLineOf), the line the rebuilt file must carry; `grep: .` stays for a file whose added lines are unread or unusable.
 */
function heldPlanRebuildFiles(heldTaskId: string, decision: ParkedPrDecision, pr: ParkedPrSubject, ctx: ParkedPrContext,
  addedLines: Readonly<Record<string, readonly string[]>> = {}): TaskFileInput[] {
  const files = [...new Set(pr.planFiles ?? [])].sort();
  const repo = /github\.com\/[^/]+\/([^/]+)\/pull\//.exec(pr.prUrl)?.[1] ?? "remudero";
  const title = `Rebuild the plan filing of pull request ${pr.prNumber}`;
  const question = (`Pull request ${pr.prUrl} is a plan filing that cannot merge without your input: ${decision.reason}. ` +
    `What it needs: ${ctx.text}`).slice(0, 1500);
  const acceptance = files.map(path => {
    const id = /\/tasks\.d\/(W\d+-T\d+)-/.exec(path)?.[1];
    return { claim: `${path} carries the plan change of ${pr.prUrl}, and the plan gates pass on it`,
      proof: id !== undefined ? `grep: id: ${id} in ${path}` : `grep: ${proofLineOf(addedLines[path]) ?? "."} in ${path}` };
  });
  // verify: auto releases nothing: the unanswered needs_input question holds the rebuild for the operator.
  const risk = Object.assign(new Scalar("medium"), { comment: " a held rebuild of a plan filing the sweep closed (W1-T13047)" });
  const held = { id: heldTaskId, title: `${title} (held rebuild)`, repo, type: "implement", verify: "auto", risk, files,
    status: "queued", attempts: 0,
    acceptance, needs_input: { question, source_pr: pr.prUrl, asked_at: ctx.nowIso },
    rationale: `REBUILD of the plan filing ${pr.prUrl}, filed by the sweep (W1-T13047) at ${pr.headSha}: ${decision.reason}.\n` +
      `RED GATES AND REFUSAL: ${ctx.text}\nPLAN FILES of the pull request:\n${files.map(f => `- ${f}`).join("\n")}\n` };
  const heldRel = posix.join(resolveRepoLayout("", () => undefined).planDir, "tasks.d", `${heldTaskId}-${slug(title)}.yaml`);
  return [{ relPath: heldRel, content: reparkStaleRuling(stringify([held], { lineWidth: 0 }), heldRel),
    claim: `the held rebuild task ${heldTaskId} for ${pr.prUrl} is filed`, proof: `grep: id: ${heldTaskId} in ${heldRel}`, newFile: true }];
}

/** The number of criteria the task file declares for `taskId`, or undefined when it cannot be read. */
export async function taskCriteriaCount(host: Pick<ParkedPrHost, "readTaskShard">, taskId: string | undefined): Promise<number | undefined> {
  const read = taskId === undefined ? undefined : await host.readTaskShard(taskId);
  if (read?.outcome !== "read") return undefined;
  const seq = parseDocument(read.shard.text).toJSON() as unknown;
  const task = Array.isArray(seq) ? seq.find(t => (t as { id?: unknown } | null)?.id === taskId) as { acceptance?: unknown } | undefined : undefined;
  return Array.isArray(task?.acceptance) ? task.acceptance.length : undefined;
}

export interface ParkedPrSweepOutcome extends ParkedPrOutcome {
  disposition: "blocked-fixable" | "post-review" | "wait";
  blocker: PrBlocker;
}

/** W1-T13046: what a design hold is about: the unmet claims and the red check names its fix round was given. */
export interface DesignHoldCoverage { criteria: readonly string[]; checks: readonly string[] }

/** W1-T13046: the coverage a `fix.needs_design` row records, or undefined for a row that records neither field. */
export function designHoldCoverage(row: Record<string, unknown> | undefined): DesignHoldCoverage | undefined {
  const names = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
  const criteria = names(row?.covers_criteria), checks = names(row?.covers_checks);
  return criteria === undefined && checks === undefined ? undefined : { criteria: criteria ?? [], checks: checks ?? [] };
}

/**
 * The facts of a pull request the sweep would set refused-escalate for, or hold on an escalated blocker. A design
 * question (W1-T12714's design kind) marks the unmet criteria its hold covers as needing input and ladder-spent: the
 * round answered NEEDS_DESIGN, so no stall round runs for them (W1-T13046). A hold with no coverage marks every unmet
 * criterion as needing input. PURE apart from `host` reads.
 */
export async function parkedPrFacts(pr: ParkedPrSubject, input: { redChecks: readonly string[]; designQuestion?: string;
  designCoverage?: DesignHoldCoverage; fixModelOrder: readonly string[]; planLintRetryEligible?: boolean; reviewDelivered?: boolean },
ledger: readonly Record<string, unknown>[],
host: Pick<ParkedPrHost, "readTaskShard">): Promise<ParkedPrFacts> {
  const coverage = input.designQuestion === undefined ? undefined : input.designCoverage;
  const unmet = pr.unmetCriteria.map(c => {
    const covered = coverage?.criteria.includes(c.claim) === true;
    return { claim: c.claim, ...(c.proof === undefined ? {} : { proof: c.proof }), ...(c.reason === undefined ? {} : { reason: c.reason }),
      needsInput: input.designQuestion !== undefined && (coverage === undefined || covered),
      ladderSpent: covered || stallLadderSpent(stallRemedyRows(ledger, pr.prNumber, `review:${c.claim}`), { fixModelOrder: input.fixModelOrder }) };
  });
  const designHoldChecks = coverage === undefined ? [] : input.redChecks.filter(name => coverage.checks.includes(name));
  return { unmetCriteria: unmet, redChecks: input.redChecks, isPlanFiling: pr.isPlanFiling === true,
    ...(unmet.some(c => c.needsInput) ? { taskCriteria: await taskCriteriaCount(host, pr.taskId) } : {}),
    ...(designHoldChecks.length > 0 ? { designHoldChecks } : {}),
    ...(input.reviewDelivered === true ? { reviewDelivered: true } : {}),
    ...(input.planLintRetryEligible === true && !planLintRetrySpent(ledger, pr) ? { planLintRetryDue: true as const } : {}) };
}

/** W1-T16837: a review.plan_lint_retry row (any outcome) or a taken plan-lint-retry remedy names this head. PURE. */
function planLintRetrySpent(ledger: readonly Record<string, unknown>[], pr: Pick<ParkedPrSubject, "prNumber" | "prUrl" | "headSha">):
  boolean {
  return ledger.some(r => r.head_sha === pr.headSha && (r.step === PLAN_LINT_RETRY_ROW_STEP && r.pr_url === pr.prUrl ||
    r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber && r.remedy === "plan-lint-retry" && r.outcome === "taken"));
}

/**
 * W1-T16226: the paths a split's held follow-up would declare that the pull request itself changes. The held follow-up
 * carries its parent task's `files:` (heldTaskFiles), and dispatch builds no task whose paths an open pull request
 * holds, so an overlapping follow-up waits on the very pull request that waits on it. Empty when the overlap cannot be
 * known: no task file, no `files:`, or no reader of the pull request's paths. The split is then judged as before.
 */
async function splitFollowUpOverlap(pr: ParkedPrSubject, host: ParkedPrHost): Promise<string[]> {
  if (pr.taskId === undefined || host.readPrFiles === undefined) return [];
  try {
    const read = await host.readTaskShard(pr.taskId);
    if (read.outcome !== "read") return [];
    const files = taskOfText(read.shard.text, pr.taskId)?.files;
    if (!Array.isArray(files) || files.length === 0) return [];
    const touched = new Set(await host.readPrFiles(pr.prUrl));
    return files.filter((path): path is string => typeof path === "string" && touched.has(path)).sort();
  } catch {
    // deliberate: an unreadable task file or diff is no evidence of overlap, so the split is judged as before W1-T16226,
    // and takeParkedPrRemedy reads the task file again and records its own refusal if it fails there too.
    return [];
  }
}

/** The disposition and blocker the pull request goes on with once `remedy` is taken. PURE. */
function parkedPrAnswer(remedy: ParkedPrRemedy, facts: ParkedPrFacts): Pick<ParkedPrSweepOutcome, "disposition" | "blocker"> {
  const fixableUnmet = facts.unmetCriteria.some(c => !c.needsInput);
  // W1-T16837: the retried review is this pull request's next verdict.
  if (remedy === "plan-lint-retry") return { disposition: "wait", blocker: "awaiting-review" };
  if (remedy === "close-and-rebuild") return { disposition: "wait", blocker: "other" };
  if (remedy === "split-follow-up") {
    return fixableUnmet || facts.redChecks.length > 0
      ? { disposition: "blocked-fixable", blocker: fixableUnmet ? "review-failed" : "own-red" }
      : { disposition: "wait", blocker: "awaiting-review" };
  }
  if (facts.isPlanFiling) return { disposition: "wait", blocker: "own-red" };
  if (facts.unmetCriteria.length > 0) return { disposition: "blocked-fixable", blocker: "review-failed" };
  if (facts.redChecks.length > 0) return { disposition: "blocked-fixable", blocker: "own-red" };
  // W1-T16958: a review that would only be deduped is no lane to hand to. The answer is a wait, which W1-T13361 bounds:
  // the next pass that finds this head, body and red checks unchanged takes the ladder's next remedy or opens one
  // needs-human issue, instead of re-deciding a post-review that never acts.
  return facts.reviewDelivered === true ? { disposition: "wait", blocker: "review-failed" }
    : { disposition: "post-review", blocker: "awaiting-review" };
}

/**
 * Takes the sweep's remedy and names the disposition the pull request goes on with. It is never refused-escalate.
 * W1-T13361: a fix-on-pr answered with a wait dispatches nothing, so one that left the head, the body and the red checks
 * unchanged is not taken again. The ladder's next remedy is taken, or with none left one needs-human issue is opened. A
 * fix-on-pr that hands the pull request to the fix lane or to review is that lane's to bound, and is judged as before.
 */
export async function actOnParkedPr(pr: ParkedPrSubject, decision: ParkedPrDecision, facts: ParkedPrFacts,
  ledger: readonly Record<string, unknown>[], host: ParkedPrHost, ctx: ParkedPrContext,
  spent: readonly ParkedPrRemedy[] = []): Promise<ParkedPrSweepOutcome> {
  // W1-T16226: a held follow-up that declares a path this pull request changes cannot dispatch while the pull request is
  // open, so a split would hold both sides (wreckterra #63, three days). The split is not taken; the pull request is
  // closed and rebuilt, the remedy for a pull request no part of which can merge.
  const overlap = decision.remedy === "split-follow-up" ? await splitFollowUpOverlap(pr, host) : [];
  if (overlap.length > 0) {
    const nowSpent = [...spent, "split-follow-up" as const];
    const next: ParkedPrDecision | undefined = !nowSpent.includes("close-and-rebuild")
      ? { remedy: "close-and-rebuild", inputCriteria: decision.inputCriteria,
        reason: `the held follow-up of ${pr.taskId} would declare ${overlap.length} path(s) this pull request changes ` +
          `(${overlap.join(", ")}), so it could not dispatch while the pull request is open and the split would hold ` +
          "both; the pull request is closed and rebuilt as a held task (W1-T16226)" }
      : parkedPrRemedy(facts, nowSpent);
    return next !== undefined ? actOnParkedPr(pr, next, facts, ledger, host, ctx, nowSpent)
      : askPerson(pr, facts, ledger, ctx, ctx.observed);
  }
  if (ctx.observed !== undefined && decision.remedy === "fix-on-pr" && parkedPrAnswer("fix-on-pr", facts).disposition === "wait" &&
      parkedPrUnchanged(ledger, pr, ctx.cause, ctx.observed)) {
    const nowSpent = [...spent, "fix-on-pr" as const];
    const next = parkedPrRemedy(facts, nowSpent);
    return next === undefined ? askPerson(pr, facts, ledger, ctx, ctx.observed, spent)
      : actOnParkedPr(pr, next, facts, ledger, host, ctx, nowSpent);
  }
  const outcome = await takeParkedPrRemedy(pr, decision, ledger, host, ctx);
  if (outcome.staleEdit === true) return { ...outcome, disposition: "wait", blocker: "other" };
  // W1-T13830, invariant:never-parked: a split or rebuild refused at this same input is spent for this pass.
  // W1-T14042, invariant:a-verdict-moves-the-ladder: so is one whose landing the plan preflight refused on the draft.
  if (outcome.unchanged === true || (outcome.refusalChecks?.length ?? 0) > 0) {
    const nowSpent = [...spent, decision.remedy];
    const next = parkedPrRemedy(facts, nowSpent);
    // No remedy left means fix-on-pr is spent too: parkedPrRemedy names fix-on-pr whenever it is left.
    return next !== undefined ? actOnParkedPr(pr, next, facts, ledger, host, ctx, nowSpent)
      : askPerson(pr, facts, ledger, ctx, ctx.observed, nowSpent.filter(r => r !== "fix-on-pr"));
  }
  // W1-T16834: a close that found a moved head waits for the pass that decides from that head.
  if (outcome.error !== undefined || outcome.liveHeadSha !== undefined) return { ...outcome, disposition: "wait", blocker: "other" };
  return { ...outcome, ...parkedPrAnswer(outcome.remedy, facts) };
}

/**
 * W1-T13361: no remedy is left after an unchanged fix-on-pr or an exhausted stall. One needs-human issue is opened for
 * this head and body, through the sweep's escalation, and one row records it. The issue is opened before the row is
 * written, so an escalation that failed is tried again on the next pass. A pass that may not escalate leaves it to one
 * that may. The pull request keeps its wait.
 */
async function askPerson(pr: ParkedPrSubject, facts: ParkedPrFacts, ledger: readonly Record<string, unknown>[], ctx: ParkedPrContext,
  observed: ParkedPrObserved | undefined, refusedAtInput: readonly ParkedPrRemedy[] = []): Promise<ParkedPrSweepOutcome> {
  const stalled = ctx.cause.startsWith("stall:");
  const answer: Pick<ParkedPrSweepOutcome, "remedy" | "disposition" | "blocker"> = { remedy: "fix-on-pr",
    ...(stalled ? { disposition: "wait", blocker: "escalated" } : parkedPrAnswer("fix-on-pr", facts)) };
  const refused = refusedAtInput.length === 0 ? "" : `; ${refusedAtInput.join(" and ")} was refused by the plan preflight at ` +
    "this same input, so it is not tried again (W1-T13830)";
  const held = stalled
    ? `the stall remedies were tried at head ${pr.headSha.slice(0, 7)} (W1-T12710)${refused}, and no remedy is left`
    : `fix-on-pr was taken at head ${pr.headSha.slice(0, 7)} and left the head, the body and the red checks unchanged, ` +
    `so it is not taken again (W1-T13361)${refused}, and no remedy is left`;
  const row = { run_id: ctx.runId, task_id: ctx.ledgerTaskId, step: PARKED_PR_REMEDY_STEP, pr_number: pr.prNumber, head_sha: pr.headSha,
    cause: ctx.cause, remedy: answer.remedy, outcome: "refused", text: ctx.text.slice(0, 2000), ...observedFields(observed) };
  if (observed === undefined) {
    const reason = `${held}; the needs-human issue waits for a pass that reads the pull request's state`;
    if (stalled) ctx.append({ ...row, reason });
    return { ...answer, reason };
  }
  if (ledger.some(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber && r.needs_human === true &&
      r.head_sha === pr.headSha && r.body_digest === observed.bodyDigest)) {
    return { ...answer, reason: `${held}; one needs-human issue was opened for this head and body` };
  }
  if (ctx.cause === "plan-gate" && observed.authorWait !== undefined) {
    const redSince = ledger.find(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber && r.cause === ctx.cause &&
      r.head_sha === pr.headSha && r.outcome === "taken")?.ts;
    const askAtMs = Date.parse(String(redSince)) + observed.authorWait.ms;
    if (Date.parse(ctx.nowIso) < askAtMs && await observed.authorWait.writtenByPerson()) {
      return { ...answer, reason: `${held}; a person or their session wrote this filing, so the needs-human issue waits until ` +
        `${fixedClock(askAtMs).iso()} for their own push` };
    }
  }
  const escalate = observed.escalate;
  if (escalate === undefined) return { ...answer, reason: `${held}; the needs-human issue waits for a pass that may escalate` };
  const counts = new Map<string, number>();
  const remedies = stalled ? stallRemedyRows(ledger, pr.prNumber, ctx.cause.slice("stall:".length))
    : ledger.filter(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber);
  for (const r of remedies) {
    if (r.outcome === "taken") {
      const remedy = String(r.remedy);
      counts.set(remedy, (counts.get(remedy) ?? 0) + 1);
    }
  }
  const tried = [...counts].map(([remedy, count]) => `${count} x ${remedy}`).join(", ") || (stalled ? "none recorded" : "");
  const red = observed.redChecks.map(check => {
    const line = observed.refusalLine(check);
    return line === undefined ? check : `${check} (${line})`;
  }).join("; ") || "none";
  try {
    const open = await observed.issueOpen();
    if (!open) await escalate(`${ctx.text} — ${held}. Red checks: ${red}. Remedies tried: ${tried}.`, [...counts].map(([remedy, count]) => ({ remedy, count })));
    const asked = open ? "an open needs-human issue already names this head, so no second one is opened"
      : `one needs-human issue is opened, naming the red checks (${red}) and the remedies tried (${tried})`;
    ctx.append({ ...row, needs_human: true, tried, reason: `${held}; ${asked}` });
    return { ...answer, reason: `${held}; ${asked}` };
  } catch (error) {
    const reason = String((error as Error)?.message ?? error);
    ctx.append({ ...row, reason: `the needs-human issue could not be opened: ${reason}` });
    return { ...answer, error: reason, reason: `${held}; the needs-human issue could not be opened, and the next pass tries it again: ${reason}` };
  }
}

/**
 * R5: W1-T12710's last stall remedy, operator-input, becomes a split of the stalled criterion into a held follow-up
 * task. The split is impossible when the stall is a red check or the task's only criterion; then the pull request
 * is closed and rebuilt.
 */
export async function remedyStalledCriterion(pr: ParkedPrSubject, criterion: string, stalledOn: string,
  ledger: readonly Record<string, unknown>[], host: ParkedPrHost, ctx: Omit<ParkedPrContext, "cause" | "text">): Promise<ParkedPrOutcome> {
  const claim = criterion.startsWith("review:") ? criterion.slice("review:".length) : undefined;
  const known = claim === undefined ? undefined : pr.unmetCriteria.find(c => c.claim === claim);
  const facts: ParkedPrFacts = { redChecks: [], isPlanFiling: false,
    unmetCriteria: [{ claim: claim ?? criterion, ...(known?.reason === undefined ? {} : { reason: known.reason }), needsInput: true, ladderSpent: true }],
    ...(claim === undefined ? {} : { taskCriteria: await taskCriteriaCount(host, pr.taskId) }) };
  // The first remedy is a split or rebuild. The stall already exhausted fix rounds on this PR.
  return actOnParkedPr(pr, parkedPrRemedy(facts), facts, ledger, host, { ...ctx, cause: `stall:${criterion}`, text: stalledOn }, ["fix-on-pr"]);
}

/** W1-T13047: the cause of the remedy for a plan filing whose plan-scoped round is exhausted. */
export const PLAN_ROUND_EXHAUSTED_CAUSE = "plan-round-exhausted";

export interface PlanRoundExhaustedFacts {
  /** The red gates on the pull request; empty for a merge-conflict round. */
  redChecks: readonly string[];
  /** The log lines planLintViolationsFromCiFailures found. */
  violations: readonly string[];
  /** Why the plan-scoped round is exhausted: the repeated refusal, and the judge's verdict when it gave one. */
  refusal: string;
  /** True when the exhausted round was the plan-scoped merge-conflict round (mergeState dirty). */
  conflict?: boolean;
  /** Plan files the sweep already knows, such as the conflicting paths; host.readPrFiles adds the rest. */
  knownPlanFiles?: readonly string[];
}

/**
 * W1-T13047: a plan filing whose plan-scoped round is exhausted is closed and rebuilt as a held task, and no person is
 * asked through a needs-human issue. invariant:round-first, the sweep calls this only for an exhausted round.
 * invariant:one-question, takeParkedPrRemedy reuses the held task a prior pass filed for this pull request and cause.
 */
export async function planRoundExhaustedRemedy(pr: ParkedPrSubject & { changedFiles?: readonly string[] }, facts: PlanRoundExhaustedFacts,
  ledger: readonly Record<string, unknown>[], host: ParkedPrHost, ctx: Omit<ParkedPrContext, "cause" | "text">): Promise<ParkedPrSweepOutcome> {
  const red = facts.redChecks.length > 0 ? facts.redChecks.join(", ")
    : facts.conflict === true ? "none (a merge conflict, mergeState dirty)" : "a required check";
  const text = `the plan-scoped ${facts.conflict === true ? "conflict " : ""}round on this plan filing is exhausted. ` +
    `Red gates: ${red}.${facts.violations.length > 0 ? ` Its log names: ${facts.violations.join("; ")}.` : ""} ` +
    `Refusal: ${facts.refusal}`;
  const reason = `the plan-scoped round is exhausted, so the plan filing is closed and rebuilt as a held task`;
  const prior = ledger.some(r => r.step === PARKED_PR_REMEDY_STEP && r.pr_number === pr.prNumber &&
    r.cause === PLAN_ROUND_EXHAUSTED_CAUSE && r.outcome === "taken" && typeof r.held_task_id === "string");
  let read: readonly string[] = [];
  let readFailure = "";
  if (!prior && host.readPrFiles !== undefined) {
    try { read = await host.readPrFiles(pr.prUrl); } catch (error) {
      const reason = String((error as Error)?.message ?? error);
      readFailure = ` The pull request's file list could not be read: ${reason}.`;
    }
  }
  const planFiles = [...new Set([...(pr.planFiles ?? []), ...(facts.knownPlanFiles ?? []), ...(pr.changedFiles ?? []), ...read])]
    .filter(isInPlanScope).sort();
  const outcome = await takeParkedPrRemedy({ ...pr, isPlanFiling: true, planFiles }, { remedy: "close-and-rebuild", reason, inputCriteria: [] },
    ledger, host, { ...ctx, cause: PLAN_ROUND_EXHAUSTED_CAUSE, text: `${text}${readFailure}` });
  return { ...outcome, disposition: "wait", blocker: "other" };
}
