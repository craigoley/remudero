/**
 * Durable-inbox commit bridge (W1-T243): {@link landFeedback} publishes captures for fresh-main readers.
 * Best-effort, never throws; failed landings retain local durability and retry on later captures.
 * W1-T60: use a scratch index from fresh origin/main, preserving the caller's index/local branches.
 * Publish through one shared branch and gated PR, never directly to main.
 * Precedent: docs/forensics/feedback-landing.md#module-header.
 */

import { createHash } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { execFileRouted } from "./spawn-helper.js";
import { secretScanArgs } from "./worktree-git.js";
import { retryFetchRefLock, retryFetchRefLockAsync } from "./git-fetch-retry.js";
import { ghExec, ghTextAsync } from "./github-transport.js";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, parseDocument } from "yaml";
import { assertLiveWriteAllowed } from "./live-write-guard.js";
import { childEntryArgv } from "./child-entry-argv.js";
import { GATHER_LONGER_MS, machineNoteGatherMs } from "./actions-minutes.js";
import { systemClock, type Clock } from "./clock.js";
import { budgetedSpawn, killBudgetLeftovers } from "./in-tree-budget.js";
import { failedGitAnswer, filedTaskIdAsync, planDestinationPlacesAsync, type FiledIdPlace } from "./filed-task-ids.js";
import { releaseTaskIdReservationAsync, type ReservationReleaseOutcome } from "./task-id-release.js";
import { reservationHolderBranch, taskIdReservationRef } from "./task-id-reservation.js";
import { loadPlanFromYaml } from "./plan.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { planDestinationRepository, type PlanDestination, type PlanDestinationRepository } from "./plan-destination.js";
import { PLAN_RECONCILE_LANDING_RECORD_LIMIT, planReconcilePrBody, planReconcileProofFor, planReconcileStatusCountProof } from "./plan-reconcile-batch.js";
import { reconcileShardStatus, requeueShardStatusText } from "./plan-reconcile.js";
import { readOpsCheckoutAtMainSync } from "./ops-checkout-at-main.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { slug as kebabSlug } from "./feedback-docket.js";
import { mergeFeedbackRecord, type FeedbackRecordMergeDecision } from "./feedback-record-merge.js";
import { evidenceRevisionOf, validateEvidenceRevision } from "./feedback-evidence-revision.js";
import { feedbackPublicationSteps, type FeedbackPublicationContext } from "./contributor-admission.js";
import {
  PlanPrPreflightRefusedError,
  PlanPrPreflightTimedOutError,
  planPrPreflightAtCommit,
  planPrPreflightAllows,
  planPrPreflightAtCommitAsync,
  refuseRedPlanPr,
  type PlanPrPreflightResult,
} from "./plan-pr-emitter.js";

/**
 * W1-T3492: mirror measurement-cadence.ts's filing types structurally; even a type import closes
 * its task-linter -> plan-architect -> escalate -> feedback -> feedback-landing dependency cycle.
 */
export interface CiLearningShardDraft {
  findingId: string;
  title: string;
  gate: string;
  pr: number;
  prs: number[];
  repairFiles: string[];
  dominantRepairFiles: { file: string; prs: number }[];
  action?: "gate" | "docs" | "build" | "unclear";
  author_class: "machine";
  verify: "human";
  remedySurface: string;
}

export interface CiLearningFiledShard {
  relPath: string;
  taskId: string;
  findingId: string;
}

export interface CiLearningFilingResult {
  filed: CiLearningFiledShard[];
  skipped: string[];
  refused: { findingId: string; reason: string }[];
  /** Present when queued content reached the landing step; absent when the queue stayed empty. */
  git?: LandingGitMeter;
  /** W1-T9753: paths the landing refused to carry forward because main changed them too. */
  carryRefused?: FeedbackRefusal[];
  /** Why the landing carried nothing, when it says. */
  error?: string;
}

const FEEDBACK_REL_DIR = "plan/feedback";

/** The one shared branch every landing call force-pushes to (never a per-capture branch — no PR spam). */
export const LANDING_BRANCH = "feedback-landing";
/** The one shared PR title/head every landing call opens or reuses. */
export const LANDING_PR_TITLE = "chore(feedback): land pending filings";

/**
 * W1-T191: one decision shard per resolution avoids concurrent orchestrators' append conflicts.
 * Why: docs/forensics/feedback-landing.md#decisions_rel_dir.
 */
const DECISIONS_REL_DIR = "plan/decisions.d";
/** The one shared branch every decision-record landing call force-pushes to. */
export const DECISIONS_LANDING_BRANCH = "decisions-landing";
/** The one shared PR title/head every decision-record landing call opens or reuses. */
export const DECISIONS_LANDING_PR_TITLE = "chore(decisions): land pending decision records";
const PLAN_RECONCILE_LANDING_BRANCH = "plan-reconcile-landing";
/**
 * W1-T14452: the plan review's per-pull-request record bound (remudero-ops scripts/ops-gate.rb
 * MAX_RECORDS_PER_PULL_REQUEST). One reconcile landing carries at most this many inputs; the next
 * cadence pass derives the rest again from merge credit, so nothing is queued. W1-T14485: the same
 * constant both callers cut their batch at, so the lander's bound and the batch can never disagree.
 */
export const PLAN_REVIEW_RECORDS_PER_PULL_REQUEST = PLAN_RECONCILE_LANDING_RECORD_LIMIT;
const PLAN_RECONCILE_LANDING_PR_TITLE = "chore(plan): reconcile credited task statuses";
const CI_LEARNING_PENDING_REL_DIR = "state/ci-learning-pending";
const FEEDBACK_PENDING_REL_DIR = "state/feedback-landing-pending";
const TASK_FILES_PENDING_REL_DIR = "state/task-files-landing-pending";
const TASK_FILES_REFUSED_REL_DIR = "state/task-files-landing-refused";
const TASK_FILES_WAITING_REL_PATH = "state/task-files-landing-waiting.json";
const TASK_FILES_CHECK_TIMING_REL_DIR = "state/task-files-landing-check-timing";
const LANDING_MISSING_CHECK_FALLBACK_MS = 10 * 60_000; // DEFAULT_SWEEP_POLICY.absentCeilingMinutes
/** W1-T13987: the record-intrinsic refusals the task-files landing remembers by blob, beside TASK_FILES_REFUSED_REL_DIR. */
const TASK_FILES_REFUSAL_MEMORY_REL_PATH = "state/task-files-landing-refused-blobs.json";
/** W1-T13987: how many remembered blobs the memory keeps; the oldest goes first. */
const TASK_FILES_REFUSAL_MEMORY_MAX = 2_048;
/** W1-T14748: the plan destination's own gate; its failed job log names each file it refuses as "<path>: <finding>". */
const DESTINATION_GATE_CHECK = "ops-gate";
const DESTINATION_GATE_RULE = "destination-gate";
/** W1-T16849: the one remembered rule whose verdict depends on the input's proof as well as its bytes. */
const PROOF_DISCRIMINATION_RULE = "proof-discrimination";
const TASK_FILES_LANDING_BRANCH = "task-files-landing";
const TASK_FILES_LANDING_PR_TITLE = "chore(plan): land pending edits of task files";
/** W1-T15077: where a failed ops-task review's findings land in the private plan repository, one file per head. */
export const REVIEW_FINDINGS_REL_DIR = "plan/review-findings";
const REVIEW_FINDINGS_LANDING_BRANCH = "review-findings-landing";
const REVIEW_FINDINGS_LANDING_PR_TITLE = "chore(review): land failed ops-task review findings";
const CI_LEARNING_SLUG_MAX = 72;
/** The one shared branch every automated CI-learning shard landing call force-pushes to. */
export const CI_LEARNING_LANDING_BRANCH = "ci-learning-landing";
/** The one shared PR title/head every automated CI-learning shard landing call opens or reuses. */
export const CI_LEARNING_LANDING_PR_TITLE = "chore(ci-learning): land pending lessons";

const LANDING_AUTHOR_NAME = "remudero-fleet[bot]";
const LANDING_AUTHOR_EMAIL = "318611788+remudero-fleet[bot]@users.noreply.github.com";

type GitExec = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => string;
type GhExec = (args: string[]) => string;
type GitExecAsync = (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<string>;
/** `fresh` asks the read broker to revalidate rather than answer from its cache. */
type GhExecAsync = (args: string[], read?: { fresh?: true }) => Promise<string>;
export type LandingReviewRequest = (prUrl: string) => void | Promise<void>;

export interface LandingRepository {
  owner: string;
  repo: string;
}

type LandingFamily = "feedback" | "decisions" | "ci-learning" | "plan-reconcile" | "task-files" | "review-findings";

export interface LandingIdentityInput {
  family?: LandingFamily;
  targetRepository?: LandingRepository;
  sourceRepository?: LandingRepository;
  landingOwner?: string;
}

export interface LandingIdentity {
  branch: string;
  prHead: string;
  ownedDir: string;
  prTitle: string;
  targetRepository?: LandingRepository;
  landingOwner?: string;
}

export interface LandFeedbackOpts {
  publication?: FeedbackPublicationContext;
  /** Injectable `git` exec — real callers omit it; tests can force specific failure paths. */
  git?: GitExec;
  /** Injectable `gh` exec (the `ghGateway` pattern, lib/status.ts) — tests fake it; never real GitHub. */
  gh?: GhExec;
  /** Legacy seam for callers passing the daemon ledger reader. The shared post-review sweep owns
   *  review and auto-merge; this bridge never uses the reader to arm a fresh PR before review. */
  ledgerLines?: () => Array<Record<string, unknown>>;
  /** Repository the landing PR is opened against. Omitted: resolved from this checkout's origin. */
  targetRepository?: LandingRepository;
  /**
   * Stable owner for this landing writer, e.g. a daemon instance/state owner. Omitted keeps the
   * existing self/core branch names unless the target repo is visibly not this source repo.
   */
  landingOwner?: string;
  /** Test seam for preserving the self/core identity without reading the caller's cwd. */
  sourceRepository?: LandingRepository;
  requestReview?: LandingReviewRequest;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  planPrPreflight?: (commitSha: string, pr: { title: string; body: string }) => PlanPrPreflightResult;
  /** W1-T5460: daemon state root. Set, a status write QUEUES there and `landFeedback` lands nothing; {@link sweepFeedbackLanding} lands it. */
  stateRoot?: string;
  /** W1-T17973: {@link feedbackRecordDigest} of the record a queued write was decided from; the sweep lands it on nothing newer. */
  basis?: string;
  /** W1-T12203: a landing into the plan destination leaves out each file its gate's leak scan refuses. */
  screenForDestinationGate?: boolean;
  /** W1-T12201: the answer of `resolvePlanDestination("decision", ...)`. Only the decision writers read it. */
  planDestination?: PlanDestination;
}

export interface LandFeedbackResult {
  /** True iff the content is on the landing branch, pushed now or by an earlier call — rendered
   *  to an operator as "landed" vs "landing pending". Awaiting-gate content still counts. */
  landed: boolean;
  /** Repo-relative, forward-slash paths landed this call (empty when `landed` is false). */
  files: string[];
  /** The landing PR url, when known (freshly opened, or an already-open one reused). */
  prUrl?: string;
  /** Set only when landing was attempted but failed — never thrown, always swallowed by the caller. */
  error?: string;
  /** True only when THIS call pushed; no-ops are false. The sweep logs acting passes in detail,
   *  quiet passes as summaries.
   * Why: docs/forensics/feedback-landing.md#landfeedbackresult_pushed.
   */
  pushed?: boolean;
  /** Removed untracked checkout copies whose bytes match fetched origin/main; paths are bounded. */
  acknowledgement?: {
    count: number;
    paths: string[];
    truncated: boolean;
  };
  keptForCheckout?: number;
  /** W1-T18368: files that wait for company: how many, and the age of the oldest. */
  waitingForCompany?: { count: number; oldestMs: number };
  /** W1-T16839: what the plan destination pass did with its checkout: moved it to origin/main, or left it and why. */
  checkoutFollow?: CheckoutFollow;
  /** W1-T3561: report local feedback records behind main's §7B lifecycle; exclude them from
   *  `files` and the pushed tree, so they cannot ride into an armed auto-merge PR. */
  refused?: FeedbackRefusal[];
  /** Paths staged under `stateRoot` for the daemon sweep this call — never pushed by it. */
  queued?: string[];
  /** Set when a push lost its lease: the tip it expected, the tip it then found, and who made that tip. */
  leaseMoved?: { expected?: string; observed?: string; by?: string };
  /** W1-T9753: what the build carried forward from the branch, and how many inherited copies it left at main's. */
  carry?: LandingCarry;
  /** W1-T9616: set when the push was skipped because the branch already carries this exact change, though main moved. */
  unchangedSinceMainMoved?: true;
  /** W1-T14452: inputs past {@link PLAN_REVIEW_RECORDS_PER_PULL_REQUEST}, in input order, NOT landed by this call. */
  notLanded?: string[];
  /** W1-T15511: set when the last push lost its race to a concurrent landing: the tip that push leased against. */
  lostRace?: { leasedTip?: string };
}

const ACKNOWLEDGEMENT_PATH_LIMIT = 50;

const refusedPlanPrTrees = new Map<string, PlanPrPreflightResult>();

type PlanPrPreflightAsk = { commitSha: string; pr: { title: string; body: string; headRef?: string; fleetLint?: true } };
type PlanPrPreflightFn = (commitSha: string, pr: PlanPrPreflightAsk["pr"]) => PlanPrPreflightResult;
type PlanPrPreflightAsyncFn = (commitSha: string, pr: PlanPrPreflightAsk["pr"]) => PlanPrPreflightResult | Promise<PlanPrPreflightResult>;
/** W1-T5672: a child-process ask; the sync driver runs `run`, the async one awaits `runAsync` so the loop turns meanwhile. */
type NetAsk = { run: () => string; runAsync: () => Promise<string>; verb?: "git" | "gh"; scanned?: boolean };
type LandingAsk = PlanPrPreflightAsk | NetAsk;
type AskReply = PlanPrPreflightResult | string;
type PreflightSteps<R> = Generator<LandingAsk, R, AskReply>;
type LandingSteps = PreflightSteps<LandFeedbackResult>;
type NetSteps = Generator<LandingAsk, string, AskReply>;

const isNetAsk = (ask: LandingAsk): ask is NetAsk => "runAsync" in ask;

/** Every git and gh verb as a yieldable ask (W1-T5672 network, W1-T9638 local): awaited per poll, inline at boot. */
interface LandingNet {
  git(args: string[], opts?: { env?: NodeJS.ProcessEnv }): NetSteps;
  gh(args: string[], read?: { fresh?: true }): NetSteps;
}

function landingNet(git: GitExec, gh: GhExec, seam: { gitAsync?: GitExecAsync; ghAsync?: GhExecAsync } = {}): LandingNet {
  return {
    *git(args, opts) {
      return (yield {
        verb: "git",
        scanned: secretScanArgs(args) !== undefined,
        run: () => git(args, opts),
        runAsync: () => (seam.gitAsync ? seam.gitAsync(args, opts) : Promise.resolve().then(() => git(args, opts))),
      }) as string;
    },
    *gh(args, read) {
      return (yield {
        verb: "gh",
        run: () => gh(args),
        runAsync: () => (seam.ghAsync ? seam.ghAsync(args, read) : Promise.resolve().then(() => gh(args))),
      }) as string;
    },
  };
}

/** The awaited seam: an explicit one wins, an injected sync `git`/`gh` resolves as-is (a test seam), else a real child. */
function asyncSeamsOf(
  root: string,
  opts: { git?: GitExec; gh?: GhExec; gitAsync?: GitExecAsync; ghAsync?: GhExecAsync },
): { gitAsync: GitExecAsync; ghAsync: GhExecAsync } {
  const { git, gh } = opts;
  return {
    gitAsync: opts.gitAsync ?? (git ? async (args, o) => git(args, o) : defaultGitAsync(root)),
    ghAsync: opts.ghAsync ?? (gh ? async (args) => gh(args) : defaultGhAsync()),
  };
}

/** W1-T9638: one pass's git children; `loopMs` is the part spent on the thread (all of a sync child, a spawn's fork). */
export interface LandingGitMeter {
  driver: "sync" | "async";
  calls: number;
  wallMs: number;
  loopMs: number;
}

const newGitMeter = (driver: LandingGitMeter["driver"]): LandingGitMeter => ({ driver, calls: 0, wallMs: 0, loopMs: 0 });

function meterGit(meter: LandingGitMeter | undefined, ask: NetAsk, loopMs: number, wallMs: number): void {
  if (meter === undefined || ask.verb !== "git") return;
  // W1-T18479: a push is two children, its secret scan and itself.
  meter.calls += ask.scanned ? 2 : 1;
  meter.loopMs += loopMs;
  meter.wallMs += wallMs;
}

function driveLanding<R>(steps: PreflightSteps<R>, preflight: PlanPrPreflightFn, meter?: LandingGitMeter): R {
  let step = steps.next();
  while (!step.done) {
    let reply: AskReply;
    try {
      const ask = step.value;
      if (isNetAsk(ask)) {
        const started = performance.now();
        try {
          reply = ask.run();
        } finally {
          const ms = performance.now() - started;
          meterGit(meter, ask, ms, ms);
        }
      } else {
        reply = preflight(ask.commitSha, ask.pr);
      }
    } catch (e) {
      step = steps.throw(e);
      continue;
    }
    step = steps.next(reply);
  }
  return step.value;
}

async function driveLandingAsync<R>(steps: PreflightSteps<R>, preflight: PlanPrPreflightAsyncFn, meter?: LandingGitMeter): Promise<R> {
  let step = steps.next();
  while (!step.done) {
    let reply: AskReply;
    try {
      const ask = step.value;
      if (isNetAsk(ask)) {
        const started = performance.now();
        let spawned: number | undefined;
        try {
          const pending = ask.runAsync();
          spawned = performance.now();
          reply = await pending;
        } finally {
          const settled = performance.now();
          meterGit(meter, ask, (spawned ?? settled) - started, settled - started);
        }
      } else {
        reply = await preflight(ask.commitSha, ask.pr);
      }
    } catch (e) {
      step = steps.throw(e);
      continue;
    }
    step = steps.next(reply);
  }
  return step.value;
}

const syncPreflightOf = (root: string, opts: LandFeedbackOpts): PlanPrPreflightFn =>
  opts.planPrPreflight ?? ((sha, pr) => planPrPreflightAtCommit(root, sha, pr, { log: opts.log }));

/** Room for one record's bytes: Node's 1 MiB default failed the whole pass on a larger record (W1-T17995). */
const GIT_OUTPUT_BYTES = 1 << 26;

function defaultGit(root: string): GitExec {
  return (args, opts) => {
    const run = (argv: string[]) => execFileSync("git", ["-C", root, ...argv], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: GIT_OUTPUT_BYTES,
      env: opts?.env ?? process.env,
    });
    const scan = secretScanArgs(args);
    if (scan) run(scan);
    return retryFetchRefLock(args, () => run(args));
  };
}

function defaultGh(): GhExec {
  return (args) => ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

const execFileAsync = promisify(execFile);

/** The code of a git whose answer was lost with the spawn helper that started it: whether it had its effect is unknown. */
const ANSWER_LOST = "helper_died_in_flight";
const answerLost = (e: unknown): boolean => (e as { code?: unknown })?.code === ANSWER_LOST;

/** {@link defaultGit} as an awaited child process (W1-T5672): the per-poll sweep's network verbs run here.
 *  W1-T19139: the daemon's spawn helper starts it, so the loop pays a pipe write and not a copy of its own page tables.
 *  INVARIANT a-lost-push-is-never-repeated: a push whose answer was lost fails, and the next pass reads the remote
 *  first. Any other landing command can run twice, so it is asked again. */
function defaultGitAsync(root: string, exec: typeof execFileRouted = execFileRouted): GitExecAsync {
  return async (args, opts) => {
    const start = async (argv: string[]) =>
      (await exec("git", ["-C", root, ...argv], { encoding: "utf8", maxBuffer: GIT_OUTPUT_BYTES, env: opts?.env ?? process.env })).stdout;
    const run = (argv: string[]) => start(argv).catch((e: unknown) => {
      if (!answerLost(e) || argv === args && args[0] === "push") throw e;
      return start(argv);
    });
    const scan = secretScanArgs(args);
    if (scan) await run(scan);
    return retryFetchRefLockAsync(args, () => run(args));
  };
}

/** {@link defaultGh} through the paced, timeout-bound async transport (W1-T5672). */
function defaultGhAsync(): GhExecAsync {
  return (args, read) => ghTextAsync(args, read?.fresh === true ? { fresh: true } : {});
}

/** Remove only redundant untracked queue copies whose exact bytes are already readable from
 *  fetched origin/main. Every comparison is independent, so one bad path never suppresses the rest. */
function* acknowledgeLandedQueueCopies(
  root: string,
  kind: LandingKind,
  net: LandingNet,
): Generator<LandingAsk, LandFeedbackResult["acknowledgement"], AskReply> {
  let untracked: string[];
  try {
    untracked = (yield* net.git(["ls-files", "--others", "--exclude-standard", "-z", "--", kind.ownedDir]))
      .split("\0")
      .filter(Boolean)
      .sort();
  } catch {
    // A failed enumeration and an empty inbox both mean nothing to acknowledge.
    return undefined;
  }

  const acknowledged: string[] = [];
  for (const rel of untracked) {
    try {
      // Re-check immediately before the destructive step — another actor may have tracked it since.
      if ((yield* net.git(["ls-files", "--", rel])).trim() !== "") continue;
      const remoteSha = (yield* net.git(["rev-parse", `origin/main:${rel}`])).trim();
      yield* net.git(["cat-file", "-e", `${remoteSha}^{blob}`]);
      const localSha = (yield* net.git(["hash-object", join(root, rel)])).trim();
      if (localSha !== remoteSha) continue;
      unlinkSync(join(root, rel));
      acknowledged.push(rel);
    } catch {
      // Best-effort only — never authority to discard an unproved path.
    }
  }

  if (acknowledged.length === 0) return undefined;
  return {
    count: acknowledged.length,
    paths: acknowledged.slice(0, ACKNOWLEDGEMENT_PATH_LIMIT),
    truncated: acknowledged.length > ACKNOWLEDGEMENT_PATH_LIMIT,
  };
}

/** Every file under `<root>/<relDir>/` (recursively — entries AND any nested attachments), repo-relative. */
function listRelFiles(root: string, relDir: string): string[] {
  const dir = join(root, relDir);
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (abs: string, rel: string) => {
    for (const name of readdirSync(abs)) {
      const childAbs = join(abs, name);
      const childRel = `${rel}/${name}`;
      if (statSync(childAbs).isDirectory()) walk(childAbs, childRel);
      else out.push(childRel);
    }
  };
  walk(dir, relDir);
  return out;
}

/** Only local inbox writes belong in the sweep; clean committed PR records are not captures. */
function* listDirtyRelFiles(root: string, relDir: string, net: LandingNet): Generator<LandingAsk, string[], AskReply> {
  const present = new Set(listRelFiles(root, relDir));
  const candidates = [
    ...(yield* net.git(["ls-files", "--others", "--exclude-standard", "-z", "--", relDir])).split("\0"),
    ...(yield* net.git(["diff", "HEAD", "--name-only", "-z", "--", relDir])).split("\0"),
  ];
  return [...new Set(candidates.filter((path) => path !== "" && present.has(path)))].sort();
}

/** One landing target's shape — every kind shares the same commit/push/PR tail (see
 *  {@link finishLanding}); only the branch, the commit/PR text, and which directory it walks differ. */
interface LandingKind {
  family: LandingFamily;
  branch: string;
  prHead: string;
  /** The one repo-relative directory this kind owns — {@link landContent}'s carry-forward is
   *  filtered to it, so a landing can only ever re-stage its own records.
   *  Why: docs/forensics/feedback-landing.md#landingkind_owneddir. */
  ownedDir: string;
  /** W1-T18368: a second directory whose files share this kind's branch and pull request. */
  alsoOwns?: string;
  prTitle: string;
  targetRepository?: LandingRepository;
  landingOwner?: string;
  commitMessage: (unlanded: string[]) => string;
  prBody: (unlanded: string[], content?: LandingContent) => string;
}

const LANDING_BASES: Record<LandingFamily, { branch: string; ownedDir: string; prTitle: string }> = {
  feedback: { branch: LANDING_BRANCH, ownedDir: FEEDBACK_REL_DIR, prTitle: LANDING_PR_TITLE },
  decisions: { branch: DECISIONS_LANDING_BRANCH, ownedDir: DECISIONS_REL_DIR, prTitle: DECISIONS_LANDING_PR_TITLE },
  "ci-learning": {
    branch: CI_LEARNING_LANDING_BRANCH,
    ownedDir: "",
    prTitle: CI_LEARNING_LANDING_PR_TITLE,
  },
  "plan-reconcile": {
    branch: PLAN_RECONCILE_LANDING_BRANCH,
    ownedDir: "",
    prTitle: PLAN_RECONCILE_LANDING_PR_TITLE,
  },
  "task-files": { branch: TASK_FILES_LANDING_BRANCH, ownedDir: "", prTitle: TASK_FILES_LANDING_PR_TITLE },
  "review-findings": { branch: REVIEW_FINDINGS_LANDING_BRANCH, ownedDir: REVIEW_FINDINGS_REL_DIR, prTitle: REVIEW_FINDINGS_LANDING_PR_TITLE },
};

/** Every directory a landing may carry, as git pathspecs. */
const ownedDirs = (kind: Pick<LandingKind, "ownedDir" | "alsoOwns">): string[] =>
  kind.alsoOwns === undefined ? [kind.ownedDir] : [kind.ownedDir, kind.alsoOwns];

function repoKey(repo: LandingRepository): string {
  return `${repo.owner}/${repo.repo}`;
}

function sameRepository(a: LandingRepository | undefined, b: LandingRepository | undefined): boolean {
  return Boolean(a && b && a.owner === b.owner && a.repo === b.repo);
}

function branchSlug(s: string, maxLen: number): string {
  return kebabSlug(s, maxLen).replace(/-+$/, "") || "owner";
}

function scopedLandingBranch(base: string, target: LandingRepository, owner: string): string {
  const scope = `${repoKey(target)}:${owner}`;
  const digest = createHash("sha256").update(scope).digest("hex").slice(0, 12);
  const targetSlug = branchSlug(`${target.owner}-${target.repo}`, 44);
  const ownerSlug = branchSlug(owner, 28);
  return `${base}-${targetSlug}-${ownerSlug}-${digest}`;
}

export function landingIdentity(input: LandingIdentityInput = {}): LandingIdentity {
  const family = input.family ?? "feedback";
  const base = LANDING_BASES[family];
  const owner = input.landingOwner?.trim();
  const target = input.targetRepository;
  const scoped = target !== undefined && (Boolean(owner) || !sameRepository(target, input.sourceRepository));
  const branch = scoped ? scopedLandingBranch(base.branch, target, owner || "default") : base.branch;
  return {
    branch,
    prHead: branch,
    ownedDir: base.ownedDir,
    prTitle: base.prTitle,
    ...(target ? { targetRepository: target } : {}),
    ...(owner ? { landingOwner: owner } : {}),
  };
}

const LEGACY_LANDING_REFS = new Set([
  LANDING_BRANCH,
  DECISIONS_LANDING_BRANCH,
  CI_LEARNING_LANDING_BRANCH,
  PLAN_RECONCILE_LANDING_BRANCH,
  TASK_FILES_LANDING_BRANCH,
  REVIEW_FINDINGS_LANDING_BRANCH,
]);
const SCOPED_LANDING_REF =
  /^(?:feedback-landing|decisions-landing|ci-learning-landing|task-files-landing|review-findings-landing)-[a-z0-9](?:[a-z0-9-]*[a-z0-9])?-[0-9a-f]{12}$/;

export function isLandingRef(ref: string): boolean {
  return LEGACY_LANDING_REFS.has(ref) || SCOPED_LANDING_REF.test(ref);
}

export interface LandingContent {
  base: (path: string) => string | undefined;
  head: (path: string) => string | undefined;
}

const LANDING_PROOF_LINE_MAX = 160;
/** W1-T5348: `grep: ^<line>$`, a line only the pushed bytes hold, `[.]`-bracketed; undefined: new path or none. */
export function discriminatingLandingProof(path: string, content: LandingContent): string | undefined {
  const base = content.base(path);
  const head = content.head(path);
  if (base === undefined || head === undefined) return undefined;
  const lifecycleLine = /^\s*(?:status|retirement):\s/;
  const unportable = /[\\^[\]\t\x00-\x08\x0b-\x1f\x7f]/;
  const baseLines = new Set(base.split("\n"));
  const candidates = head
    .split("\n")
    .filter((l) => l.trim() !== "" && l === l.trimEnd() && l.length <= LANDING_PROOF_LINE_MAX && !unportable.test(l) && !baseLines.has(l));
  const line = candidates.find((l) => lifecycleLine.test(l)) ?? candidates[0];
  if (line === undefined) return undefined;
  return `grep: ^${grepLiteral(line)}$ in ${path}`;
}

const grepLiteral = (text: string): string => text.replace(/[.*$+?(){}|]/g, (c) => `[${c}]`);

/**
 * The proof for a change whose new lines are all too long, or hold a character no pattern may: a piece of one of them
 * that main's copy holds nowhere. Without it the template stands, main passes that too, and the landing is refused.
 */
export function landingFragmentProof(path: string, content: LandingContent): string | undefined {
  const base = content.base(path);
  const head = content.head(path);
  if (base === undefined || head === undefined) return undefined;
  const baseLines = new Set(base.split("\n"));
  for (const line of head.split("\n")) {
    if (baseLines.has(line)) continue;
    for (const run of line.split(/[\\^[\]\t\x00-\x08\x0b-\x1f\x7f]/)) {
      const step = LANDING_PROOF_LINE_MAX / 2; // half-overlapping pieces: a short change on a seam is still whole in one
      for (let at = 0; at === 0 || at + step < run.length; at += step) {
        const piece = run.slice(at, at + LANDING_PROOF_LINE_MAX).trim();
        if (piece !== "" && !base.includes(piece)) return `grep: ${grepLiteral(piece)} in ${path}`;
      }
    }
  }
  return undefined;
}

function landingProof(path: string, template: string, content: LandingContent | undefined): string {
  return (content && (discriminatingLandingProof(path, content) ?? landingFragmentProof(path, content))) ?? template;
}

function feedbackCommitMessage(unlanded: string[]): string {
  return [
    LANDING_PR_TITLE,
    "",
    "Data-only: no code, no plan/tasks.yaml edits, no triage. Each entry keeps its",
    "existing status. Automated by the durable-inbox commit bridge (W1-T243) — this",
    "step used to be a hand-run `git add`+commit+PR before every `rmd triage`.",
    "",
    ...unlanded.map((f) => `- ${f}`),
  ].join("\n");
}

function feedbackPrBody(unlanded: string[], content?: LandingContent): string {
  const ids = unlanded
    .filter((f) => f.startsWith(`${FEEDBACK_REL_DIR}/`) && f.endsWith(".yaml"))
    .map((f) => f.slice(FEEDBACK_REL_DIR.length + 1, -".yaml".length));
  const record = (id: string): string => `${FEEDBACK_REL_DIR}/${id}.yaml`;
  const findings = unlanded.filter((f) => f.startsWith(`${REVIEW_FINDINGS_REL_DIR}/`));
  const plain = (f: string): string => `- ${f} lands durably on origin/main | ${landingProof(f, `grep: . in ${f}`, content)}`;
  return [
    `Lands ${unlanded.length} pending ${findings.length > 0 ? "feedback and review-findings" : "`plan/feedback/**`"} file(s) so they become`,
    "git-durable — the automated durable-inbox commit bridge (W1-T243).",
    "",
    "Data-only: no code, no `plan/tasks.yaml` edits, no triage. Each entry keeps",
    "whatever status it already had.",
    "",
    "## Acceptance",
    ...(ids.length > 0
      ? [...ids.map((id) => `- ${id} lands as a durable inbox entry | ${landingProof(record(id), `grep: ${id} in ${record(id)}`, content)}`), ...findings.map(plain)]
      : unlanded.map(plain)),
  ].join("\n");
}

function decisionsCommitMessage(unlanded: string[]): string {
  return [
    DECISIONS_LANDING_PR_TITLE,
    "",
    "Data-only: no code, no plan/tasks.yaml edits. Each record keeps the risk band and",
    "rationale the auto-choose gate assigned it. Automated by the decision-record",
    "commit bridge (W1-T191) — decision.autochoose used to append straight into this",
    "checkout's own DECISIONS.md, which no PR was ever cut from.",
    "",
    ...unlanded.map((f) => `- ${f}`),
  ].join("\n");
}

function decisionsPrBody(unlanded: string[], content?: LandingContent): string {
  return [
    `Lands ${unlanded.length} pending \`plan/decisions.d/**\` record(s) so they become`,
    "git-durable — the automated decision-record commit bridge (W1-T191).",
    "",
    "Data-only: no code, no `plan/tasks.yaml` edits. Each record is exactly what",
    "decision.autochoose wrote at auto-choose time.",
    "",
    "## Acceptance",
    ...unlanded.map((f) => `- ${f} lands as a durable decision record | ${landingProof(f, `grep: . in ${f}`, content)}`),
  ].join("\n");
}

const FEEDBACK_LANDING_KIND: Omit<LandingKind, keyof LandingIdentity> = {
  family: "feedback",
  commitMessage: feedbackCommitMessage,
  prBody: feedbackPrBody,
};

const DECISIONS_LANDING_KIND: Omit<LandingKind, keyof LandingIdentity> = {
  family: "decisions",
  commitMessage: decisionsCommitMessage,
  prBody: decisionsPrBody,
};

function ciLearningCommitMessage(unlanded: string[]): string {
  return [
    CI_LEARNING_LANDING_PR_TITLE,
    "",
    "Plan-only: files machine-authored CI-learning lessons unjudged. Each record",
    "keeps author_class: machine and verify: human until the machine-filing judge",
    "rules on it (operator ruling 2026-09-29). Automated by the",
    "queue-backed CI-learning landing bridge (W1-T3492), which stages bytes outside",
    "the daemon checkout before opening this gated PR.",
    "",
    ...unlanded.map((f) => `- ${f}`),
  ].join("\n");
}

function ciLearningPrBody(unlanded: string[], content?: LandingContent): string {
  return [
    `Lands ${unlanded.length} pending CI-learning shard(s)`,
    "generated by the scheduled rung.",
    "",
    "Plan-only: machine-authored records land at `verify: human` and unjudged; the",
    "machine-filing judge releases each one or escalates it to the operator.",
    "",
    "## Acceptance",
    ...unlanded.map((f) => `- ${f} lands as a durable CI-learning shard | ${landingProof(f, `grep: author_class: machine in ${f}`, content)}`),
  ].join("\n");
}

export function ciLearningShardRelDir(checkoutRoot: string): string {
  return relative(checkoutRoot, join(resolveRepoLayout(checkoutRoot).planDir, "tasks.d"));
}

function* ciLearningLandingKindSteps(checkoutRoot: string, opts: LandFeedbackOpts, net: LandingNet): Generator<LandingAsk, LandingKind, AskReply> {
  const identity = {
    ...(yield* landingIdentitySteps("ci-learning", opts, net)),
    ownedDir: ciLearningShardRelDir(checkoutRoot),
  };
  return {
    family: "ci-learning",
    ...identity,
    commitMessage: ciLearningCommitMessage,
    prBody: ciLearningPrBody,
  };
}

function parseGithubRepository(value: string): LandingRepository | undefined {
  const m = /(?:github\.com[:/])([^/\s]+)\/([^/\s]+?)(?:\.git)?$/.exec(value.trim());
  return m ? { owner: m[1], repo: m[2] } : undefined;
}

function* repositoryFromGitConfig(net: LandingNet): Generator<LandingAsk, LandingRepository | undefined, AskReply> {
  try {
    return parseGithubRepository((yield* net.git(["config", "--get", "remote.origin.url"])).trim());
  } catch {
    // An unreadable target origin means there is no repository scope to derive.
    return undefined;
  }
}

function sourceRepositoryFromCwd(): LandingRepository | undefined {
  try {
    const out = execFileSync("git", ["-C", process.cwd(), "config", "--get", "remote.origin.url"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseGithubRepository(out.trim());
  } catch {
    // An unreadable source checkout only disables the legacy self comparison.
    return undefined;
  }
}

export async function landingRepositoryFromCheckoutAsync(checkout: string): Promise<LandingRepository | undefined> {
  try {
    return parseGithubRepository((await defaultGitAsync(checkout)(["config", "--get", "remote.origin.url"])).trim());
  } catch {
    // An unreadable source checkout cannot establish a same-repository landing.
    return undefined;
  }
}

const sourceRepositoryFromCwdAsync = () => landingRepositoryFromCheckoutAsync(process.cwd());

function* sourceRepositoryFromCwdSteps(): Generator<LandingAsk, LandingRepository | undefined, AskReply> {
  const keyOf = (repo: LandingRepository | undefined): string => (repo ? repoKey(repo) : "");
  const key = (yield { verb: "git", run: () => keyOf(sourceRepositoryFromCwd()), runAsync: () => sourceRepositoryFromCwdAsync().then(keyOf) }) as string;
  const [owner, repo] = key.split("/");
  return owner && repo ? { owner, repo } : undefined;
}

function* landingIdentitySteps(family: LandingFamily, opts: LandFeedbackOpts, net: LandingNet): Generator<LandingAsk, LandingIdentity, AskReply> {
  const targetRepository = opts.targetRepository ?? (yield* repositoryFromGitConfig(net));
  const sourceRepository = opts.sourceRepository ?? (yield* sourceRepositoryFromCwdSteps());
  return landingIdentity({ family, targetRepository, landingOwner: opts.landingOwner, sourceRepository });
}

function landingKind(
  template: Omit<LandingKind, keyof LandingIdentity>,
  root: string,
  opts: LandFeedbackOpts,
  git: GitExec,
): LandingKind {
  return driveLanding(landingKindSteps(template, root, opts, landingNet(git, opts.gh ?? defaultGh())), syncPreflightOf(root, opts));
}

function* landingKindSteps(
  template: Omit<LandingKind, keyof LandingIdentity>,
  root: string,
  opts: LandFeedbackOpts,
  net: LandingNet,
): Generator<LandingAsk, LandingKind, AskReply> {
  const identity = yield* landingIdentitySteps(template.family, opts, net);
  const layoutIdentity =
    template.family === "plan-reconcile"
      ? { ...identity, ownedDir: relative(root, join(resolveRepoLayout(root).planDir, "tasks.d")) }
      : identity;
  // W1-T18368: in the plan destination, review findings ride in the feedback landing's pull request.
  const shared = template.family === "feedback" && opts.screenForDestinationGate ? { alsoOwns: REVIEW_FINDINGS_REL_DIR } : {};
  return { ...template, ...layoutIdentity, ...shared };
}

/** The tree the landing branch carries on the remote, or `null` when that can't be determined —
 *  `null` means "push", never "skip", so an unreadable ref degrades to unconditional-push. */
function* remoteBranchTree(net: LandingNet, branch: string): Generator<LandingAsk, string | null, AskReply> {
  try {
    return (yield* net.git(["rev-parse", `origin/${branch}^{tree}`])).trim();
  } catch {
    return null;
  }
}

/** W1-T9616: once main moves the trees never match, so compare the landing's OWN raw diff (from its merge base)
 *  with the build's from main — equal means the same records, untouched by main. Staleness is W1-T5748's to judge. */
function* branchCarries(net: LandingNet, kind: LandingKind, b: LandingTreeBuild): Generator<LandingAsk, "tree" | "change" | undefined, AskReply> {
  if ((yield* remoteBranchTree(net, kind.branch)) === b.treeSha) return "tree";
  if (!b.branchTipSha) return undefined;
  const raw = (from: string, to: string): NetSteps =>
    net.git(["diff-tree", "-r", "--raw", "--no-abbrev", "--no-renames", from, to, "--", ...ownedDirs(kind)]);
  const base = (yield* net.git(["merge-base", b.mainSha, b.branchTipSha])).trim();
  const own = (yield* raw(base, b.branchTipSha)).trim();
  return own !== "" && own === (yield* raw(b.mainSha, b.treeSha)).trim() ? "change" : undefined;
}

function landingRepoArgs(identity: Pick<LandingIdentity, "targetRepository">): string[] {
  return identity.targetRepository ? ["--repo", repoKey(identity.targetRepository)] : [];
}

/**
 * W1-T3888: establish remote existence before fixing `branchTipSha`; bare fetch leaves stale refs.
 * `ls-remote` distinguishes absence from read failure (targeted fetch throws for both).
 * On absence, SHA-guard deletion of this ONE tracking ref; never sweep broadly or assume absence
 * on a thrown read. See git-fetch(1) PRUNING.
 */
function* refreshLandingRef(net: LandingNet, branch: string): Generator<LandingAsk, boolean, AskReply> {
  const advertised = (yield* net.git(["ls-remote", "--heads", "origin", `refs/heads/${branch}`])).trim();
  if (advertised.length > 0) {
    yield* net.git(["fetch", "origin", "--quiet", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    return true;
  }
  let staleSha: string | undefined;
  try {
    staleSha = (yield* net.git(["rev-parse", `refs/remotes/origin/${branch}`])).trim();
  } catch {
    staleSha = undefined; // nothing local to reconcile — a branch genuinely never pushed
  }
  if (staleSha) {
    try {
      yield* net.git(["update-ref", "-d", `refs/remotes/origin/${branch}`, staleSha]);
    } catch {
      // Reconciled already, or moved under us — either way, `ls-remote`'s "absent" stands.
    }
  }
  return false;
}

/**
 * The landing's own files that a proof-discrimination refusal names, or none when any part of the refusal is about
 * something else. Only a strict subset is worth setting aside: a refusal of every file leaves nothing to land.
 */
export function filesRefusedByName(failures: PlanPrPreflightResult["failures"], files: readonly string[]): string[] {
  const named = new Set<string>();
  for (const failure of failures) {
    if (failure.check !== PROOF_DISCRIMINATION_RULE) return [];
    for (const line of [failure.firstLine, ...(failure.lines ?? [])]) {
      const proof = provedOfLine(line);
      const file = proof === undefined ? undefined : files.find((f) => proof.endsWith(` in ${f}`));
      if (file === undefined) return [];
      named.add(file);
    }
  }
  return named.size < files.length ? [...named] : [];
}

/**
 * W1-T3560: tree plus its compare-and-swap ref. Both writers union fresh main, the branch's own
 * pending records and this call's new content.
 */
interface LandingTreeBuild {
  mainSha: string;
  treeSha: string;
  /** `origin/<branch>`'s commit sha at read time, or `undefined` when the branch has never been
   *  pushed — the exact value {@link finishLanding} leases the push against. */
  branchTipSha: string | undefined;
  /** This call's OWN new content only (never the carried-forward records) — what the commit
   *  message/PR body describe. */
  unlanded: string[];
  /** W1-T3561: backward §7B records, excluded from `unlanded`/the tree. Always empty for
   *  decisions/ci-learning, which have no status lifecycle. */
  refused: FeedbackRefusal[];
  carry?: LandingCarry;
}

/** One landing-time refusal (W1-T3561) — surfaced on {@link LandFeedbackResult.refused} and, for
 *  {@link sweepFeedbackLanding}, on its own ledger line, rather than being silently swallowed. */
export interface FeedbackRefusal {
  /** Repo-relative, forward-slash path of the refused record. */
  path: string;
  /** One line naming why — {@link import("./feedback-record-merge.js").FeedbackRecordMergeDecision}'s own `reason`. */
  reason: string;
}

/** Only top-level `plan/feedback/<id>.yaml` has a §7B lifecycle; attachments, non-yaml paths and
 *  other families retain byte-inequality staging. */
function isFeedbackRecordPath(kind: LandingKind, relPath: string): boolean {
  if (kind.family !== "feedback") return false;
  const prefix = `${kind.ownedDir}/`;
  if (!relPath.startsWith(prefix)) return false;
  const rest = relPath.slice(prefix.length);
  return rest.length > 0 && !rest.includes("/") && rest.endsWith(".yaml");
}

/**
 * Both writers share {@link mergeFeedbackRecord} through {@link decideFeedbackStage}, rather
 * than deciding lifecycle order by blob inequality. Callers handle absent remote blobs first.
 * Unreadable upstream blobs refuse rather than guess a winner, as does unparseable YAML.
 */
function* validateEvidenceStage(net: LandingNet, root: string, path: string, bytes: string): Generator<LandingAsk, string | undefined, AskReply> {
  let parsed = false;
  try {
    const revision = evidenceRevisionOf(bytes);
    parsed = true;
    if (!revision) return undefined;
    const mainSha = (yield* net.git(["rev-parse", "origin/main"])).trim();
    const upstream = yield* net.git(["show", `${mainSha}:${path}`]);
    if (upstream === bytes) return undefined;
    if (isDeepStrictEqual(evidenceRevisionOf(upstream), revision)) return undefined;
    const invalid = validateEvidenceRevision(upstream, bytes);
    if (invalid) return invalid;
    const layout = resolveRepoLayout(root);
    const canonicalSources = [relative(root, layout.planMonolith),
      relative(root, join(layout.planDir, "tasks.d"))].sort();
    if (!isDeepStrictEqual(Object.keys(revision.expectedPlan).sort(), canonicalSources)) {
      return "evidence revision refuses noncanonical plan-source binding";
    }
    for (const [source, expected] of Object.entries(revision.expectedPlan)) {
      const listing = (yield* net.git(["ls-tree", mainSha, "--", source])).trim();
      const readableSource = source === relative(root, layout.planMonolith)
        ? /^100(?:644|755) blob /.test(listing)
        : listing === "" || /^040000 tree /.test(listing);
      if (!readableSource) return `evidence revision refuses unreadable canonical plan-source: ${source}`;
      const actual = listing === "" ? "absent" : listing.split(/[ \t]/)[2];
      if (actual !== expected) return `evidence revision refuses plan-source drift: ${source}`;
    }
    return undefined;
  } catch (error) {
    // Generic malformed YAML stays under the original merge predicate, including new captures.
    if (!parsed) return undefined;
    const reason = `evidence revision expectation unreadable or record deleted: ${String(error)}`;
    return reason;
  }
}

function* decideFeedbackStage(net: LandingNet, remoteSha: string, localBytes: string): Generator<LandingAsk, FeedbackRecordMergeDecision, AskReply> {
  let upstreamBytes: string;
  try {
    upstreamBytes = yield* net.git(["cat-file", "-p", remoteSha]);
  } catch (e) {
    return { kind: "refuse" as const, reason: `upstream record ${remoteSha} unreadable: ${String((e as Error)?.message ?? e)}` };
  }
  return mergeFeedbackRecord(upstreamBytes, localBytes);
}

function* hasFeedbackLineage(net: LandingNet, blob: string): Generator<LandingAsk, boolean, AskReply> {
  try { return parseYaml(yield* net.git(["cat-file", "-p", blob]))?.contribution != null; }
  catch { /* Presence is not authority: unreadable bytes get an independent unknown publication receipt. */ return false; }
}

/** W1-T12203: the leak scan of the plan destination's gate, `LEAK_PATTERNS` in its scripts/ops-gate.rb. */
const DESTINATION_GATE_LEAKS: ReadonlyArray<[string, RegExp]> = [
  ["private key header", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["GitHub token-shaped string", /(?:ghp_|gho_|ghs_|github_pat_)\w{20,}/],
  ["AWS access key id-shaped string", /AKIA[0-9A-Z]{16}/],
  ["Slack token-shaped string", /xox[baprs]-[0-9]+-[0-9A-Za-z-]{6,}/],
];

function destinationGateRefusal(opts: LandFeedbackOpts, path: string, bytes: string): FeedbackRefusal | undefined {
  if (!opts.screenForDestinationGate) return undefined;
  const leak = DESTINATION_GATE_LEAKS.find(([, pattern]) => pattern.test(bytes));
  return leak === undefined ? undefined : { path, reason: `the plan destination gate refuses this feedback file (${leak[0]})` };
}

/** W1-T9753: `own` maps each path the landing's own commits changed to its blob at their base (null: absent). */
interface BranchPending {
  ok: true;
  tipSha: string | undefined;
  own: Map<string, string | null>;
  tipBlobs: Map<string, string>;
}

export interface LandingCarry {
  carried: number;
  inheritedSkipped: number;
}

export function lsTreeBlobs(out: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const entry of out.split("\0")) {
    const tab = entry.indexOf("\t");
    const [, type, sha] = entry.slice(0, tab).split(" ");
    if (tab > 0 && type === "blob") blobs.set(entry.slice(tab + 1), sha);
  }
  return blobs;
}

export function rawDiffBases(out: string): Map<string, string | null> {
  const fields = out.split("\0");
  const bases = new Map<string, string | null>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const left = fields[i].split(" ")[2] ?? "";
    bases.set(fields[i + 1], /[^0]/.test(left) ? left : null);
  }
  return bases;
}

/**
 * W1-T3560/W1-T9753: carry only changes OWNED since `origin/main...<tip>`, never inherited old main.
 * W1-T3888: `tipSha: undefined` means confirmed remote absence; `ok: false` means an unreadable
 * ref/content, never permission to assume an empty pending set.
 * Why: docs/forensics/feedback-landing.md#readbranchpending.
 */
function* readBranchPending(
  net: LandingNet,
  kind: LandingKind,
  mainRev = "origin/main",
): Generator<LandingAsk, BranchPending | { ok: false; reason: string }, AskReply> {
  let remoteHasBranch: boolean;
  try {
    remoteHasBranch = yield* refreshLandingRef(net, kind.branch); // W1-T3888: the ACTUAL remote state
  } catch (e) {
    return { ok: false, reason: `cannot refresh ${kind.branch}'s remote ref: ${String((e as Error)?.message ?? e)}` };
  }
  // A positively observed absence (W1-T3888) — the "never pushed" shape below already handles.
  if (!remoteHasBranch) return { ok: true, tipSha: undefined, own: new Map(), tipBlobs: new Map() };
  let tipSha: string;
  try {
    tipSha = (yield* net.git(["rev-parse", `origin/${kind.branch}`])).trim();
  } catch (e) {
    // Confirmed EXISTENCE above, yet still unreadable — a genuine failure, not "assume empty".
    return { ok: false, reason: `cannot read ${kind.branch}'s tip after confirming it exists on the remote: ${String((e as Error)?.message ?? e)}` };
  }
  try {
    // Scope carry-forward to this kind's directory; unfiltered it reverted merged work (PR #1025).
    // Why: docs/forensics/feedback-landing.md#landcontent_scoped_carry_forward.
    const own = rawDiffBases(yield* net.git(
      ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", `${mainRev}...${tipSha}`, "--", ...ownedDirs(kind)],
    ));
    const tipBlobs = lsTreeBlobs(yield* net.git(["ls-tree", "-r", "-z", tipSha, "--", ...ownedDirs(kind)]));
    return { ok: true, tipSha, own, tipBlobs };
  } catch (e) {
    return { ok: false, reason: `cannot read ${kind.branch}'s pending content: ${String((e as Error)?.message ?? e)}` };
  }
}

/** Stage the landing's OWN paths (W1-T9753) at the tip's blob, skipping any identical on main or
 *  absent from the tip (never fatal, W1-T191). A path main ALSO changed since the base is decided
 *  by {@link decideFeedbackStage} for a feedback record, else refused by name; main's copy stands. */
function* stageBranchPending(
  net: LandingNet,
  root: string,
  kind: LandingKind,
  pending: BranchPending,
  build: { env: NodeJS.ProcessEnv; mainSha: string },
  scratchDir: string,
): Generator<LandingAsk, { refused: FeedbackRefusal[]; carry: LandingCarry }, AskReply> {
  const { env, mainSha } = build;
  const refused: FeedbackRefusal[] = [];
  const mainBlobs = lsTreeBlobs(yield* net.git(["ls-tree", "-r", "-z", mainSha, "--", ...ownedDirs(kind)]));
  const carry: LandingCarry = { carried: 0, inheritedSkipped: 0 };
  for (const [f, tipBlob] of pending.tipBlobs) {
    if (!pending.own.has(f) && tipBlob !== mainBlobs.get(f)) carry.inheritedSkipped++;
  }
  let n = 0;
  for (const [f, baseBlob] of pending.own) {
    let pendingBlob = pending.tipBlobs.get(f);
    const mainBlob = mainBlobs.get(f) ?? null;
    if (pendingBlob === undefined || pendingBlob === mainBlob) continue; // deleted by the branch, or already merged into main for real
    if (isFeedbackRecordPath(kind, f)) {
      const invalid = yield* validateEvidenceStage(net, root, f, yield* net.git(["cat-file", "-p", pendingBlob]));
      if (invalid) { refused.push({ path: f, reason: invalid }); continue; }
    }
    const mainMoved = mainBlob !== baseBlob;
    if (mainMoved && (mainBlob === null || !isFeedbackRecordPath(kind, f))) {
      refused.push({
        path: f,
        reason: `both main and ${kind.branch} changed ${f} since the landing's base; main's ${mainBlob === null ? "deletion" : "copy"} stands`,
      });
      continue;
    }
    if (mainBlob !== null && isFeedbackRecordPath(kind, f) && (mainMoved || (yield* hasFeedbackLineage(net, mainBlob)))) {
      const decision = yield* decideFeedbackStage(net, mainBlob, yield* net.git(["cat-file", "-p", pendingBlob]));
      if (decision.kind === "refuse") { refused.push({ path: f, reason: decision.reason }); continue; }
      if (decision.kind === "keep-upstream") continue;
      if (decision.content !== undefined) {
        const source = join(scratchDir, `carried-${n++}`);
        writeFileSync(source, decision.content);
        pendingBlob = (yield* net.git(["hash-object", "-w", source], { env })).trim();
      }
    }
    yield* net.git(["update-index", "--add", "--cacheinfo", `100644,${pendingBlob},${f}`], { env });
    carry.carried++;
  }
  return { refused, carry };
}

function* blobAt(net: LandingNet, rev: string, path: string, mode: "-p" | "blob" = "-p"): Generator<LandingAsk, string | undefined, AskReply> {
  try {
    return yield* net.git(["cat-file", mode, `${rev}:${path}`]);
  } catch {
    // Absent or unreadable: the template proof stands, and the preflight judges it by name.
    return undefined;
  }
}

/** Read up front for the synchronous `prBody`, which looks up only `paths`, and `head` only where `base` exists. */
function* landingTreeContent(net: LandingNet, b: Pick<LandingTreeBuild, "mainSha" | "treeSha">, paths: string[]): Generator<LandingAsk, LandingContent, AskReply> {
  const base = new Map<string, string | undefined>();
  const head = new Map<string, string | undefined>();
  for (const path of paths) {
    base.set(path, yield* blobAt(net, b.mainSha, path));
    if (base.get(path) !== undefined) head.set(path, yield* blobAt(net, b.treeSha, path));
  }
  return { base: (path) => base.get(path), head: (path) => head.get(path) };
}

/**
 * W1-T530: open/reuse the shared PR after either a push or an already-landed short-circuit;
 * retry failed PR creation on later calls. Never push here; an existing PR needs only its listing.
 * #5317/W1-T3990: never arm auto-merge here. The daemon owns current-head `remudero-review`
 * followed by arming; keeping those ordered prevents unreviewed PRs and duplicate merge arms.
 */
function* ensurePrOpen(
  kind: LandingKind,
  net: LandingNet,
  body: string,
  requestReview?: LandingReviewRequest,
  refreshBody = false,
): Generator<LandingAsk, { prUrl?: string; error?: string }, AskReply> {
  const existing = yield* findPendingLandingPrSteps(net, kind);
  if (existing) {
    let refreshError: string | undefined;
    if (refreshBody) {
      try {
        const target = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(existing);
        if (!target) throw new Error(`cannot resolve owner/repo/number from ${existing}`);
        assertLiveWriteAllowed("gh-pr-create", `refreshing the landing PR body of ${existing}`);
        yield* net.gh(["api", "-X", "PATCH", `repos/${target[1]}/${target[2]}/pulls/${target[3]}`, "-f", `body=${body}`]);
      } catch (e) {
        refreshError = `refreshing the body of ${existing} failed: ${String((e as Error)?.message ?? e)}`;
      }
    }
    try {
      const pending = requestReview?.(existing);
      if (pending) {
        void Promise.resolve(pending).then(undefined, () => undefined);
      }
    } catch (e) {
      const reason = String((e as Error)?.message ?? e);
      return { prUrl: existing, error: [refreshError, `review handoff failed for ${existing}: ${reason}`].filter(Boolean).join("; ") };
    }
    return refreshError ? { prUrl: existing, error: refreshError } : { prUrl: existing };
  }

  let prUrl: string | undefined;
  try {
    assertLiveWriteAllowed("gh-pr-create", `opening the landing PR for ${kind.branch}`);
    const out = yield* net.gh([
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      kind.prHead,
      "--title",
      kind.prTitle,
      "--body",
      body,
      ...landingRepoArgs(kind),
    ]);
    prUrl = out.match(/https:\/\/\S+\/pull\/\d+/)?.[0];
  } catch (e) {
    // Push already succeeded — only opening the PR failed; a later call or a human `gh pr create` can pick it up.
    return { error: `\`gh pr create\` failed for ${kind.branch}: ${String((e as Error)?.message ?? e)}` };
  }
  // Do not call `gh pr merge` here. The shared daemon sweep owns the review -> arm transition;
  // this producer's responsibility ends once the landing PR is open and discoverable.
  if (prUrl) {
    try {
      const pending = requestReview?.(prUrl);
      if (pending) {
        void Promise.resolve(pending).then(undefined, () => undefined);
      }
    } catch (e) {
      const reason = String((e as Error)?.message ?? e);
      return { prUrl, error: `review handoff failed for ${prUrl}: ${reason}` };
    }
  }
  return { prUrl };
}

function* closeRedundantLandingPr(
  kind: LandingKind,
  net: LandingNet,
  build: LandingTreeBuild,
): Generator<LandingAsk, void, AskReply> {
  if (!build.branchTipSha || (yield* net.git(["rev-parse", `${build.branchTipSha}^{tree}`])).trim() !== build.treeSha) return;
  const repoArgs = landingRepoArgs(kind);
  const open = (JSON.parse(yield* net.gh([
    "pr", "list", "--head", kind.prHead, "--base", "main", "--state", "open", "--json", "url,headRefOid", ...repoArgs,
  ])) as Array<{ url: string; headRefOid: string }>)[0];
  if (!open || open.headRefOid !== build.branchTipSha) return;
  const existing = open.url;
  const merged = JSON.parse(yield* net.gh([
    "pr", "list", "--head", kind.prHead, "--base", "main", "--state", "merged",
    "--json", "url,mergeCommit", "--limit", "100", ...repoArgs,
  ])) as Array<{ url: string; mergeCommit?: { oid: string } }>;
  for (const pr of merged) {
    const sha = pr.mergeCommit?.oid;
    if (!sha || (yield* net.git(["merge-base", sha, build.mainSha])).trim() !== sha) continue;
    const paths = (yield* net.git(["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "--first-parent", "-m", sha, "--", ...ownedDirs(kind)]))
      .trim().split("\n").filter(Boolean);
    if (paths.length === 0 || (yield* net.git(["diff", "--name-only", sha, build.mainSha, "--", ...paths])).trim() !== "") continue;
    assertLiveWriteAllowed("gh-transport", `closing the redundant landing PR ${existing}`);
    yield* net.gh(["pr", "close", existing, "--comment", `Content already landed in ${pr.url}; nothing remains to land against main.`, ...repoArgs]);
    return;
  }
  throw new Error(`cannot identify the merged PR carrying ${existing}'s content on main`);
}

/** W1-T14313: `undefined` unless a plan-reconcile tip tree differs from main; `closed` names a PR closed on that exact tip. */
function* closeStaleLandingPr(
  kind: LandingKind,
  net: LandingNet,
  build: LandingTreeBuild,
): Generator<LandingAsk, { closed?: string } | undefined, AskReply> {
  if (kind.family !== "plan-reconcile" || !build.branchTipSha) return undefined;
  if ((yield* net.git(["rev-parse", `${build.branchTipSha}^{tree}`])).trim() === build.treeSha) return undefined;
  const repoArgs = landingRepoArgs(kind);
  const open = (JSON.parse(yield* net.gh([
    "pr", "list", "--head", kind.prHead, "--base", "main", "--state", "open", "--json", "url,headRefOid", ...repoArgs,
  ])) as Array<{ url: string; headRefOid: string }>)[0];
  if (!open || open.headRefOid !== build.branchTipSha) return {};
  const more = build.refused.length > 5 ? [`and ${build.refused.length - 5} more`] : [];
  const comment = [
    "Every input of this landing was refused or is already on main, so the branch tip holds content no input now supports.",
    ...build.refused.slice(0, 5).map((r) => `- ${r.path}: ${r.reason}`),
    ...more,
  ].join("\n");
  assertLiveWriteAllowed("gh-transport", `closing the stale landing PR ${open.url}`);
  yield* net.gh(["pr", "close", open.url, "--comment", comment, ...repoArgs]);
  return { closed: open.url };
}

/**
 * Shared commit/push/open-PR tail for disk and content writers. Callers fold errors into results;
 * failed PR creation still means `landed: true` after a successful push.
 * W1-T3560: lease against `build.branchTipSha`; rebuild the union ONCE on lease loss, refuse a
 * second loss. Reach `ensurePrOpen` only after a leased push or a proven already-landed tree.
 */
function* finishLanding(
  kind: LandingKind,
  net: LandingNet,
  build: LandingTreeBuild,
  rebuild: () => Generator<LandingAsk, LandingTreeBuild, AskReply>,
  env: NodeJS.ProcessEnv,
  opts: LandFeedbackOpts,
  buildWithout?: (refused: readonly string[], reason: string) => Generator<LandingAsk, LandingTreeBuild, AskReply>,
  verifyPublication?: (build: LandingTreeBuild) => Generator<LandingAsk, void, AskReply>,
): LandingSteps {
  const requestReview = opts.requestReview;
  // W1-T3561: fold a build's refusals onto a result — never onto the tree/files it names, so a
  // refused record can never ride into an armed auto-merge PR by construction (criterion 4).
  const withRefused = (result: LandFeedbackResult, b: LandingTreeBuild): LandFeedbackResult => ({
    ...result,
    ...(b.refused.length > 0 ? { refused: b.refused } : {}),
    ...(b.carry ? { carry: b.carry } : {}),
  });
  const nothingToLand = function* (b: LandingTreeBuild): Generator<LandingAsk, LandFeedbackResult | undefined, AskReply> {
    if (b.treeSha !== (yield* net.git(["rev-parse", `${b.mainSha}^{tree}`])).trim()) return undefined;
    const row = { family: kind.family, branch: kind.branch, mainSha: b.mainSha };
    const result: LandFeedbackResult = { landed: false, files: [], ...(b.refused.length > 0 ? { refused: b.refused } : {}) };
    let stale: { closed?: string } | undefined;
    try {
      stale = yield* closeStaleLandingPr(kind, net, b);
    } catch (e) {
      opts.log?.("landing.nothing_to_land", row);
      return { ...result, error: `stale landing PR cleanup failed: ${String((e as Error)?.message ?? e)}` };
    }
    opts.log?.("landing.nothing_to_land", stale?.closed ? { ...row, staleTipClosed: stale.closed } : row);
    if (stale || (b.refused.length > 0 && b.unlanded.length === 0)) return result;
    try {
      yield* closeRedundantLandingPr(kind, net, b);
      return result;
    } catch (e) {
      return { ...result, error: `redundant landing PR cleanup failed: ${String((e as Error)?.message ?? e)}` };
    }
  };
  const initialNoop = yield* nothingToLand(build);
  if (initialNoop) return initialNoop;

  // Compare trees: timestamped commit identities cause needless pushes and racing CI cancellations.
  // Why: docs/forensics/feedback-landing.md#finishlanding_shortcircuit.
  const bodies = new Map<LandingTreeBuild, string>();
  const bodyOf = function* (b: LandingTreeBuild): Generator<LandingAsk, string, AskReply> {
    const known = bodies.get(b);
    if (known !== undefined) return known;
    const paths = b.unlanded.length > 0 ? b.unlanded :
      (yield* net.git(["diff", "--name-only", b.mainSha, b.treeSha, "--", ...ownedDirs(kind)])).trim().split("\n").filter(Boolean);
    const body = kind.prBody(paths, yield* landingTreeContent(net, b, paths));
    bodies.set(b, body);
    return body;
  };
  const observePublication = function* (b: LandingTreeBuild): Generator<LandingAsk, void, AskReply> {
    if (kind.family !== "feedback" || opts.publication === undefined) return;
    const contributions: unknown[] = [];
    try {
      const paths = (yield* net.git(["diff", "--name-only", b.mainSha, b.treeSha, "--", ...ownedDirs(kind)])).trim().split("\n")
        .filter(path => path.endsWith(".yaml"));
      for (const path of paths.slice(0, 9)) {
        const bytes = yield* blobAt(net, b.treeSha, path);
        try { contributions.push((parseYaml(bytes ?? "") as { contribution?: unknown } | null)?.contribution); }
        catch { contributions.push({ kind: "unresolved", reason: "lineage-bytes-unreadable" }); }
      }
    } catch { contributions.push({ kind: "unresolved", reason: "landing-tree-unreadable" }); }
    const steps = feedbackPublicationSteps(opts.publication, contributions,
      kind.targetRepository === undefined ? undefined : repoKey(kind.targetRepository), "landing-publication");
    let next = steps.next();
    while (!next.done) {
      try { next = steps.next({ status: 200, body: JSON.parse(yield* net.gh(["api", next.value])) }); }
      catch (error) { next = steps.throw(error); }
    }
  };
  const carriedAlready = function* (b: LandingTreeBuild): Generator<LandingAsk, LandFeedbackResult | undefined, AskReply> {
    const carries = yield* branchCarries(net, kind, b);
    if (carries === undefined) return undefined;
    if (verifyPublication) yield* verifyPublication(b);
    const { prUrl, error } = yield* ensurePrOpen(kind, net, yield* bodyOf(b), requestReview);
    const unchanged = carries === "change" ? { unchangedSinceMainMoved: true as const } : {};
    return withRefused({ landed: true, files: b.unlanded, prUrl, error, pushed: false, ...unchanged }, b);
  };
  yield* observePublication(build);
  const initialCarried = yield* carriedAlready(build);
  if (initialCarried) return initialCarried;

  const pushOnce = function* (b: LandingTreeBuild): Generator<LandingAsk, void, AskReply> {
    const message = kind.commitMessage(b.unlanded);
    const commitSha = (yield* net.git(
      [
        "-c",
        `user.name=${LANDING_AUTHOR_NAME}`,
        "-c",
        `user.email=${LANDING_AUTHOR_EMAIL}`,
        "commit-tree",
        b.treeSha,
        "-p",
        b.mainSha,
        "-m",
        message,
      ],
      { env },
    )).trim();

    // W1-T3560/W1-T3888: lease the exact read tip (or absence). The #954 live-write guard MUST
    // move with this push during refactors; dropping it reopens the guarded write path.
    assertLiveWriteAllowed("git-push", `force-pushing the ${kind.branch} branch`);
    const lane = `${kind.family}-landing`;
    let verdict = refusedPlanPrTrees.get(b.treeSha);
    if (verdict === undefined) {
      const body = yield* bodyOf(b);
      verdict = (yield { commitSha, pr: { title: kind.prTitle, body } }) as PlanPrPreflightResult;
    }
    if (!verdict.ok) refusedPlanPrTrees.set(b.treeSha, verdict);
    refuseRedPlanPr(verdict, { lane, branch: kind.branch, log: opts.log });
    if (verifyPublication) yield* verifyPublication(b);
    const lease = b.branchTipSha
      ? `--force-with-lease=refs/heads/${kind.branch}:${b.branchTipSha}`
      : `--force-with-lease=refs/heads/${kind.branch}:`;
    yield* net.git(["push", lease, "origin", `${commitSha}:refs/heads/${kind.branch}`]);
  };

  let leaseMoved: LandFeedbackResult["leaseMoved"];
  const moved = (result: LandFeedbackResult): LandFeedbackResult => (leaseMoved ? { ...result, leaseMoved } : result);
  try {
    yield* pushOnce(build);
  } catch (firstErr) {
    if (firstErr instanceof PlanPrPreflightRefusedError) {
      const named = firstErr instanceof PlanPrPreflightTimedOutError ? [] : filesRefusedByName(firstErr.failures, build.unlanded);
      if (buildWithout === undefined || named.length === 0) return withRefused({ landed: false, files: [], error: firstErr.message }, build);
      // Each turn sets at least one file aside, so this ends. The files stay queued and are tried again on the next pass.
      const rest = yield* buildWithout(named, firstErr.message);
      return yield* finishLanding(kind, net, rest, rebuild, env, opts, buildWithout, verifyPublication);
    }
    if (!lostLease(firstErr)) return withRefused({ landed: false, files: [], error: pushFailure(kind.branch, firstErr) }, build);
    // W1-T3560: rebuild ONCE against the new tip on lease loss; other push failures report themselves.
    let retried: LandingTreeBuild;
    try {
      retried = yield* rebuild();
    } catch (e) {
      return { landed: false, files: [], error: String((e as Error)?.message ?? e) };
    }
    leaseMoved = { expected: build.branchTipSha, observed: retried.branchTipSha, by: yield* tipAuthor(net, retried.branchTipSha) };
    const retryNoop = yield* nothingToLand(retried);
    if (retryNoop) return moved(retryNoop);
    yield* observePublication(retried);
    const retryCarried = yield* carriedAlready(retried);
    if (retryCarried) return moved(retryCarried);
    try {
      yield* pushOnce(retried);
    } catch (secondErr) {
      if (secondErr instanceof PlanPrPreflightRefusedError) return withRefused({ landed: false, files: [], error: secondErr.message }, retried);
      if (!lostLease(secondErr)) return moved(withRefused({ landed: false, files: [], error: pushFailure(kind.branch, secondErr) }, retried));
      // Second lease loss: report refusal, never replace an unread tip or reach `ensurePrOpen`.
      return moved(withRefused(
        {
          landed: false,
          files: [],
          lostRace: { leasedTip: retried.branchTipSha },
          error:
            `refused to force-replace ${kind.branch}: its tip moved again after re-deriving the ` +
            `union once (${String((secondErr as Error)?.message ?? secondErr)}); original failure: ` +
            `${String((firstErr as Error)?.message ?? firstErr)}`,
        },
        retried,
      ));
    }
    build = retried;
  }

  const { prUrl, error } = yield* ensurePrOpen(kind, net, yield* bodyOf(build), requestReview, true);
  if (error) {
    // Pushed fine; only the PR failed to open — pushed: true because the branch content did move.
    return moved(withRefused(
      { landed: true, files: build.unlanded, error: `pushed to ${kind.branch} but ${error}`, pushed: true },
      build,
    ));
  }
  return moved(withRefused({ landed: true, files: build.unlanded, prUrl, pushed: true }, build));
}

/** git names a lost `--force-with-lease` "(stale info)". W1-T15511: a remote that rejects the update with "cannot lock
 *  ref" (in the rejection, or in a `remote: error:` line beside "failed to update ref") lost the same race, to a push that
 *  landed between the lease check and the ref update. Any other failure moved no tip. */
function lostLease(e: unknown): boolean {
  return /\(stale info\)|\[remote rejected\][^\n]*\(cannot lock ref |^remote: error: cannot lock ref /m.test(`${String((e as Error)?.message ?? e)}\n${String((e as { stderr?: unknown })?.stderr ?? "")}`);
}

/** W1-T15032: the failure text names the error and every cause in its chain; a cause is where the real reason is. */
export function causeChain(e: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  for (let link: unknown = e; link !== undefined && link !== null && !seen.has(link); link = (link as { cause?: unknown }).cause) {
    seen.add(link);
    parts.push(String((link as Error)?.message ?? link));
  }
  return parts.join(": caused by ");
}

export function pushFailure(branch: string, e: unknown): string {
  const detail = causeChain(e);
  if (answerLost(e)) return `the answer to the push of ${branch} was lost, so the next pass reads the branch before it pushes: ${detail}`;
  return `${branch} was not pushed, and no lease was lost, so nothing was re-derived: ${detail}`;
}

function* tipAuthor(net: LandingNet, sha: string | undefined): Generator<LandingAsk, string | undefined, AskReply> {
  if (!sha) return "deleted on the remote";
  try {
    return (yield* net.git(["log", "-1", "--format=%an <%ae> %cI %s", sha])).trim();
  } catch {
    // An unreadable tip still records the move itself; only who made it stays unknown.
    return undefined;
  }
}

/** Land untracked or modified inbox writes, never clean PR files; scanning disk preserves offline captures. */
interface LandPendingOpts extends LandFeedbackOpts {
  servedRoot?: string;
  /** Internal compatibility seam: only the named sweep publishes acknowledgement evidence. */
  reportAcknowledgement?: boolean;
  /** Only the named sweep drains the `stateRoot` queue, into the SAME tree and preflight. */
  drainQueue?: boolean;
  /** W1-T16839: set by the plan destination pass only; its checkout follows origin/main before the queue is acknowledged. */
  followMain?: boolean;
  /** W1-T18368: set by the plan destination pass only: a new review note waits for company, its age read from this clock. */
  companyClock?: Clock;
  /** W1-T5672: awaited forms of the network verbs, used only when an async driver runs the steps. */
  gitAsync?: GitExecAsync;
  ghAsync?: GhExecAsync;
  /** W1-T12203: the queued records this pass may drain; absent, all of them. */
  queueScope?: ReadonlySet<string>;
  privateFeedbackStateDir?: string;
}

function landPending(root: string, kind: LandingKind, opts: LandPendingOpts): LandFeedbackResult {
  return driveLanding(landPendingSteps(root, kind, opts), syncPreflightOf(root, opts));
}

/** W1-T9638: the identity is read only once a pass has something to land; the idle scan needs only `ownedDir`. */
interface DeferredLandingKind {
  ownedDir: string;
  resolve: (net: LandingNet) => Generator<LandingAsk, LandingKind, AskReply>;
}

/**
 * W1-T18368: how long a new review note may wait for other files to share its pull request. Each pull request in the
 * plan destination costs two billed minutes, and a week's landings were mostly one note each. Nobody acts on these
 * notes within the hour: triage reads the first, and a person reads the second when they look into a failed review.
 */
export const LANDING_COMPANY_WAIT_MS = 60 * 60_000;
/** W1-T18368: a daemon that swept within this long takes the queued files along; it is no wait, so it never grows. */
const SWEEP_FRESH_MS = 60 * 60_000;
/** W1-T18966: twice the longest gather. A closure still queued after this is stuck, so its note goes back to triage. */
const CLOSURE_STUCK_MS = 2 * GATHER_LONGER_MS;

/** W1-T18966: triage's own closure of a note that a machine wrote. Nobody waits for it: it holds a reason, and it is no
 *  answer and belongs to no conversation. */
function isMachineNoteClosure(rel: string, record: Record<string, unknown> | null): boolean {
  return /^plan\/feedback\/(?:incident|review-follow-up)-[^/]+\.yaml$/.test(rel) && record?.status === "rejected"
    && typeof record.settled_reason === "string" && record.settled_reason !== "" && !record.answered_by && !record.thread_id;
}

/**
 * When this pending file began to wait, or undefined when it may not wait: anything that is not a review's findings,
 * a review's new follow-up note or triage's closure of a machine's note. A person's request, a new incident (triage turns
 * it into a repair), an answer and every other triage outcome land at once, and what waits lands with them.
 */
function waitingSince(rel: string, abs: string): number | undefined {
  const findings = REVIEW_FINDINGS_FILE.test(rel);
  if (!findings && !/^plan\/feedback\/(?:incident|review-follow-up)-[^/]+\.yaml$/.test(rel)) return undefined;
  // One descriptor for both reads: a note replaced in between would pair one note's time with another's words.
  const fd = openSync(abs, "r");
  try {
    const since = fstatSync(fd).mtimeMs;
    if (findings) return since;
    const record = parseYaml(readFileSync(fd, "utf8")) as Record<string, unknown> | null;
    if (isMachineNoteClosure(rel, record)) return since; // its `ts` is the note's, often weeks before the closure
    if (record?.status !== "new" || !rel.startsWith(`${FEEDBACK_REL_DIR}/review-follow-up-`)) return undefined;
    // A rewrite moves the file's time but not the record's own, so a note that is still being updated can't wait for good.
    const written = Date.parse(String(record.ts));
    return Number.isNaN(written) ? undefined : Math.min(since, written);
  } finally {
    closeSync(fd);
  }
}

/** W1-T18368: set while every pending file may wait and none has waited `waitMs`; otherwise all of them land together. */
function companyWait(pending: ReadonlyArray<[string, string]>, now: number, waitMs: number): { count: number; oldestMs: number } | undefined {
  let oldestMs = 0;
  for (const [rel, abs] of pending) {
    let since: number | undefined;
    try {
      since = waitingSince(rel, abs);
    } catch {
      return undefined; // a file that can't be read is never held here; the landing below names what is wrong with it
    }
    if (since === undefined || now - since >= waitMs) return undefined;
    oldestMs = Math.max(oldestMs, now - since);
  }
  return pending.length === 0 ? undefined : { count: pending.length, oldestMs };
}

function* landPendingSteps(root: string, landing: LandingKind | DeferredLandingKind, opts: LandPendingOpts): LandingSteps {
  const git = opts.git ?? defaultGit(root);
  const gh = opts.gh ?? defaultGh();
  let scratchDir: string | undefined;
  let acknowledgement: LandFeedbackResult["acknowledgement"];
  const queueRoot = opts.drainQueue ? opts.stateRoot : undefined;
  let keptForCheckout = queueRoot === undefined ? undefined : 0;
  let checkoutFollow: CheckoutFollow | undefined;
  let waitingForCompany: LandFeedbackResult["waitingForCompany"];
  const setAside: FeedbackRefusal[] = [];
  /** Files this pass's preflight refused by name, and why: they stay pending while the rest land. */
  const refusedByPreflight = new Map<string, string>();
  const withAcknowledgement = (result: LandFeedbackResult): LandFeedbackResult => ({
    ...result,
    ...(setAside.length === 0 ? {} : { refused: [...setAside, ...(result.refused ?? [])] }),
    ...(keptForCheckout === undefined ? {} : { keptForCheckout }),
    ...(checkoutFollow === undefined ? {} : { checkoutFollow }),
    ...(waitingForCompany === undefined ? {} : { waitingForCompany }),
    ...(acknowledgement && opts.reportAcknowledgement ? { acknowledgement } : {}),
  });

  const net = landingNet(git, gh, opts);
  const checkPrivate = (repository: string) => privateFeedbackRefusal(net, root, opts, repository);

  try {
    const queued = queuedFeedbackSources(queueRoot, opts.queueScope);
    const reviewBytes = new Map<string, string>();
    let admitted: Array<[string, string]> = [];
    const checked = new Map<string, string | undefined>();
    const privateRoutes = new Map<string, string>();
    for (const [rel, abs] of queued) {
      if (!isReviewFollowUpPath(rel)) { admitted.push([rel, abs]); continue; }
      const bytes = readFileIfExists(abs);
      if (bytes === undefined) continue;
      const route = reviewFollowUpRoute(bytes);
      let reason: string | undefined;
      if (route === undefined) {
        // The same note on main proves its text already reached this repository.
        if (!sameFollowUpNote(yield* blobAt(net, "origin/main", rel), bytes)) {
          reason = "the queued review follow-up has no proven destination";
        }
      } else if (route !== null) {
        const key = route.toLowerCase();
        if (!checked.has(key)) checked.set(key, yield* checkPrivate(route));
        reason = checked.get(key);
      }
      if (reason !== undefined) { setAside.push({ path: rel, reason }); continue; }
      admitted.push([rel, abs]);
      reviewBytes.set(rel, bytes);
      if (typeof route === "string") privateRoutes.set(rel, route);
    }
    // W1-T5672: with no dirty file under the owned dir and nothing queued, there is nothing to acknowledge,
    // stage or land, so the poll pays no network fetch. An unreadable scan is not "idle" — it takes the full path.
    let idle = false;
    try {
      idle = (yield* listDirtyRelFiles(root, landing.ownedDir, net)).length === 0 && admitted.length === 0;
    } catch {
      idle = false; // deliberate: an unreadable scan is not "idle", so the full path below reports it
    }
    if (idle) return withAcknowledgement({ landed: false, files: [] });
    const kind = "resolve" in landing ? yield* landing.resolve(net) : landing;

    yield* net.git(["fetch", "origin", "--quiet"]);
    acknowledgement = yield* acknowledgeLandedQueueCopies(root, kind, net);
    // W1-T16839: after the copies main already holds are gone, so none of them blocks the move.
    if (opts.followMain) checkoutFollow = yield* followOriginMain(net);
    if (queueRoot) {
      const acknowledgementSources: Array<[string, string]> = [];
      const refusals = new Map<string, string | undefined>();
      for (const source of admitted) {
        const [rel] = source;
        const repository = privateRoutes.get(rel);
        if (repository !== undefined) {
          const key = repository.toLowerCase();
          if (!refusals.has(key)) refusals.set(key, yield* checkPrivate(repository));
          const reason = refusals.get(key);
          if (reason !== undefined) { setAside.push({ path: rel, reason }); continue; }
        }
        acknowledgementSources.push(source);
      }
      admitted = acknowledgementSources;
      keptForCheckout = yield* acknowledgeLandedFeedbackQueue(opts.servedRoot ?? root, net, admitted, reviewBytes, setAside,
        (rel) => {
          const repository = privateRoutes.get(rel);
          return repository === undefined || privateFeedbackConfigured(root, opts, repository);
        });
    }
    if (opts.companyClock) {
      const pending = [
        ...(yield* listDirtyRelFiles(root, kind.ownedDir, net)).map((rel): [string, string] => [rel, join(root, rel)]),
        ...admitted.filter(([, abs]) => existsSync(abs)),
      ];
      const now = opts.companyClock.now();
      // W1-T18358: longer while the month's Actions minutes are on course to run over what is included.
      const waitMs = opts.stateRoot === undefined ? LANDING_COMPANY_WAIT_MS : machineNoteGatherMs(join(opts.stateRoot, "state"), LANDING_COMPANY_WAIT_MS, now);
      waitingForCompany = companyWait(pending, now, waitMs);
      if (waitingForCompany) return withAcknowledgement({ landed: false, files: [] });
    }

    // W1-T3561: new blobs stage, identical blobs skip; changed feedback records use the shared
    // §7B merge predicate and report backward-copy refusals. Other paths retain byte inequality.
    type LocalScan = { files: string[]; sources: Map<string, string>; contents: Map<string, string>; refused: FeedbackRefusal[] };
    const scanLocalUnlanded = function* (build?: { env: NodeJS.ProcessEnv; mainSha: string }): Generator<LandingAsk, LocalScan, AskReply> {
      const env = build?.env;
      const mainRev = build?.mainSha ?? "origin/main";
      const files: string[] = [];
      const sources = new Map<string, string>();
      const contents = new Map<string, string>();
      const refused: FeedbackRefusal[] = [];
      const candidates: Array<[string, string]> = [
        ...(yield* listDirtyRelFiles(root, kind.ownedDir, net)).map((rel): [string, string] => [rel, join(root, rel)]),
        ...admitted.filter(([, abs]) => existsSync(abs)),
      ];
      for (const [rel, abs] of candidates) {
        const refusal = refusedByPreflight.get(rel);
        if (refusal !== undefined) { refused.push({ path: rel, reason: refusal }); continue; }
        const protectedBytes = abs === join(root, rel) ? undefined : reviewBytes.get(rel);
        const bytes = readFileSync(abs, "utf8");
        if (protectedBytes !== undefined && bytes !== protectedBytes) continue;
        const route = protectedBytes === undefined ? undefined : reviewFollowUpRoute(protectedBytes);
        if (typeof route === "string" && !privateFeedbackConfigured(root, opts, route)) {
          refused.push({ path: rel, reason: "the bound private feedback destination is no longer eligible" });
          continue;
        }
        // A legacy record may carry a new status for the note main already holds, and nothing else.
        if (protectedBytes !== undefined && route === undefined) {
          const onMain = yield* blobAt(net, mainRev, rel);
          if (onMain === bytes || !sameFollowUpNote(onMain, bytes)) continue;
        }
        const gateRefusal = destinationGateRefusal(opts, rel, bytes);
        if (gateRefusal) { refused.push(gateRefusal); continue; }
        const localSha = (yield* net.git(["hash-object", abs])).trim();
        let mainBlob: string | null = null;
        if (env) {
          try { mainBlob = (yield* net.git(["rev-parse", `${mainRev}:${rel}`])).trim(); }
          catch { /* Still pending: absence on main is not absence from the landing index. */ }
          if (mainBlob === localSha) continue;
        }
        let remoteSha: string | null;
        try {
          remoteSha = (yield* net.git(["rev-parse", env ? `:${rel}` : `${mainRev}:${rel}`], env ? { env } : undefined)).trim();
        } catch {
          remoteSha = null; // not on origin/main at all yet
        }
        if (isFeedbackRecordPath(kind, rel)) {
          const invalid = yield* validateEvidenceStage(net, root, rel, bytes);
          if (invalid) { refused.push({ path: rel, reason: invalid }); continue; }
        }
        if (remoteSha === localSha) {
          if (env) {
            if (!sources.has(rel)) files.push(rel);
            if (protectedBytes !== undefined) contents.set(rel, bytes);
            sources.set(rel, abs);
          }
          continue;
        }
        if (env && remoteSha !== null && remoteSha !== mainBlob && isFeedbackRecordPath(kind, rel)) {
          if (!(yield* hasFeedbackLineage(net, remoteSha))) remoteSha = mainBlob;
        }
        if (remoteSha !== null && isFeedbackRecordPath(kind, rel)) {
          // Main can move between the acknowledgement above and a rebuild of this tree.
          const moved = mainBlob === null ? undefined : yield* movedSinceDecided(net, rel, abs, mainRev);
          if (moved !== undefined) { refused.push({ path: rel, reason: moved }); continue; }
          const decision = yield* decideFeedbackStage(net, remoteSha, bytes);
          if (decision.kind === "refuse") {
            refused.push({ path: rel, reason: decision.reason });
            continue;
          }
          if (decision.kind === "keep-upstream") continue;
          if (decision.content !== undefined) contents.set(rel, decision.content);
          else contents.delete(rel);
        }
        if (protectedBytes !== undefined && !contents.has(rel)) contents.set(rel, bytes);
        if (!sources.has(rel)) files.push(rel);
        sources.set(rel, abs); // a queued decision, listed last, wins over a disk copy of its path
      }
      return { files, sources, contents, refused };
    };
    // Commit built against a SCRATCH index, never the caller's real one — the acknowledgement
    // above is the sole narrow working-tree mutation; this stays under W1-T60's isolation.
    scratchDir = mkdtempSync(join(tmpdir(), `rmd-${kind.branch}-`));
    const env = { ...process.env, GIT_INDEX_FILE: join(scratchDir, "index") };

    // W1-T3560: union fresh main, other owners' pending branch records, then this root's disk.
    // Re-read main on every build so a lost-lease retry sees both main and branch movement. Inside one build every read of
    // main names `mainSha`: a fetch moves origin/main at any time, and the commit's tree must match its parent (W1-T18261).
    const buildTree = function* (mainSha: string): Generator<LandingAsk, LandingTreeBuild, AskReply> {
      const pending = yield* readBranchPending(net, kind, mainSha);
      if (!pending.ok) throw new Error(pending.reason);
      yield* net.git(["read-tree", mainSha], { env });
      const carried = pending.tipSha ? yield* stageBranchPending(net, root, kind, pending, { env, mainSha }, scratchDir as string) : undefined;
      const { files: unlanded, sources, contents, refused } = yield* scanLocalUnlanded({ env, mainSha });
      refused.push(...(carried?.refused ?? []));
      for (const rel of unlanded) {
        let source = sources.get(rel) as string;
        const content = contents.get(rel);
        if (content !== undefined) {
          source = join(scratchDir as string, `lineage-${unlanded.indexOf(rel)}`);
          writeFileSync(source, content);
        }
        const blobSha = (yield* net.git(["hash-object", "-w", source], { env })).trim();
        yield* net.git(["update-index", "--add", "--cacheinfo", `100644,${blobSha},${rel}`], { env });
      }
      const treeSha = (yield* net.git(["write-tree"], { env })).trim();
      return { mainSha, treeSha, branchTipSha: pending.tipSha, unlanded, refused, carry: carried?.carry };
    };

    const initialMainSha = (yield* net.git(["rev-parse", "origin/main"])).trim();
    const initialBuild = yield* buildTree(initialMainSha);
    const rebuild = function* (): Generator<LandingAsk, LandingTreeBuild, AskReply> {
      yield* net.git(["fetch", "origin", "--quiet"]);
      return yield* buildTree((yield* net.git(["rev-parse", "origin/main"])).trim());
    };

    const buildWithout = function* (named: readonly string[], reason: string): Generator<LandingAsk, LandingTreeBuild, AskReply> {
      for (const rel of named) refusedByPreflight.set(rel, reason);
      return yield* rebuild();
    };

    const verifyPublication = function* (build: LandingTreeBuild): Generator<LandingAsk, void, AskReply> {
      // Preflight and lease retries can outlast a configuration or visibility change.
      const repository = build.unlanded.map((rel) => privateRoutes.get(rel)).find((route) => route !== undefined);
      if (repository === undefined) return;
      const reason = yield* checkPrivate(repository);
      if (reason !== undefined) throw new Error(reason);
    };
    return withAcknowledgement(yield* finishLanding(kind, net, initialBuild, rebuild, env, opts, buildWithout, verifyPublication));
  } catch (e) {
    return withAcknowledgement({ landed: false, files: [], error: String((e as Error)?.message ?? e) });
  } finally {
    if (scratchDir) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of a temp dir; never let this mask the real result above
      }
    }
  }
}

/** W1-T5525: `stateRoot` set marks a console request; it stages with {@link queueFeedbackRecord}, so nothing lands here. */
export function landFeedback(root: string, opts: LandFeedbackOpts = {}): LandFeedbackResult {
  if (opts.stateRoot !== undefined) return { landed: false, files: [], queued: [] };
  const git = opts.git ?? defaultGit(root);
  return landPending(root, landingKind(FEEDBACK_LANDING_KIND, root, opts, git), { ...opts, git });
}

export interface SweepFeedbackLandingOpts extends LandFeedbackOpts {
  /** Checkout serve reads; defaults to the sweep root when both share a checkout. */
  servedRoot?: string;
  /** One ledger line per call (acting/quiet split: the function's doc); omitted, none is emitted. */
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** W1-T18368: the clock a waiting note's age is read from; the system clock when absent. */
  clock?: Clock;
}

/**
 * W1-T530/P22: idempotent, best-effort daemon retry for captures whose landing was unavailable.
 * Log pushed passes in detail and quiet passes as counts to avoid flooding the ledger.
 * Why: docs/forensics/feedback-landing.md#sweepfeedbacklanding.
 */
export function sweepFeedbackLanding(root: string, opts: SweepFeedbackLandingOpts = {}): LandFeedbackResult {
  const meter = newGitMeter("sync");
  return logLandingSweep(opts.log, driveLanding(sweepLandingSteps(root, opts), syncPreflightOf(root, opts), meter), meter);
}

/** The daemon's feedback-landing rungs (W1-T5620; the boot pass awaits since W1-T9695). W1-T12203: given the state
 *  directory, each pass reads the plan destination switch and also lands in the destination checkout. */
export function feedbackLandingSweepRungs(
  root: string,
  opts: Omit<SweepFeedbackLandingOpts, "planPrPreflight"> & {
    planDestinationStateDir?: string;
    destinationOnlyFor?: readonly [target: LandingRepository, publicRepository: LandingRepository];
  },
): { atBoot: () => Promise<LandFeedbackResult>; perPoll: () => Promise<LandFeedbackResult> } {
  const { planDestinationStateDir, destinationOnlyFor, ...sweepOpts } = opts;
  const pass = (): Promise<LandFeedbackResult> => {
    if (destinationOnlyFor !== undefined) {
      return sweepDestinationOnly(root, sweepOpts, planDestinationStateDir, destinationOnlyFor);
    }
    return planDestinationStateDir === undefined
      ? sweepFeedbackLandingAsync(root, sweepOpts) : sweepWithPlanDestination(root, sweepOpts, planDestinationStateDir);
  };
  return { atBoot: pass, perPoll: pass };
}

/**
 * W1-T12203: the options of a landing into the plan destination checkout. The pull request opens in that
 * repository, on the plain landing branch, with no review request of the public repository. Each row and
 * receipt says "the plan destination" in place of its name and its checkout path (the W1-T11768 rule).
 */
export function planDestinationLandingOpts<O extends LandFeedbackOpts | LandFeedbackAsyncOpts>(opts: O, destination: PlanDestinationRepository): O {
  const target = { owner: destination.owner, repo: destination.repo };
  const redact = (fields: Record<string, unknown> = {}): Record<string, unknown> => JSON.parse(JSON.stringify(fields)
    .split(destination.checkoutDir).join("the plan destination checkout")
    .split(repoKey(target)).join("the plan destination"));
  const { requestReview: _review, landingOwner: _owner, git: _git, gitAsync: _gitAsync, ...rest } = opts as O & { gitAsync?: GitExecAsync };
  const { log, publication } = opts;
  return {
    ...rest as O, targetRepository: target, sourceRepository: target, screenForDestinationGate: true,
    ...(log === undefined ? {} : { log: (step: string, extra?: Record<string, unknown>) => log(step, redact(extra)) }),
    ...(publication === undefined ? {} : { publication: { ...publication, record: (step: string, fields: Record<string, unknown>) => publication.record(step, redact(fields)) } }),
  };
}

/** W1-T12203: a queued record lands where a checkout or its origin/main holds it. A new record follows the switch.
 *  W1-T15995: exported so a review's ops follow-up guard reads the very rule this sweep routes by. */
export async function queuedRecordHome(root: string, checkoutDir: string, rel: string, kindOn: boolean): Promise<"public" | "destination"> {
  const onMain = async (dir: string): Promise<boolean> => {
    try {
      await defaultGitAsync(dir)(["cat-file", "-e", `origin/main:${rel}`]);
      return true;
    } catch {
      return false; // git exits 1 when origin/main has no such path: this checkout does not hold the record
    }
  };
  if (existsSync(join(root, rel))) return "public";
  // W1-T14617: the ops side is read at ops main; a file its stale HEAD tracks and main does not is not held there.
  const ops = readOpsCheckoutAtMainSync(checkoutDir, { paths: [rel] }, { untracked: true }).files.get(rel);
  if (ops?.source === "untracked") return "destination";
  if (await onMain(root)) return "public";
  if (ops?.source === "main") return "destination";
  return kindOn ? "destination" : "public";
}

/** W1-T15995: whether the plan destination's checkout exists. The sweep holds queued feedback while it does not, and a
 *  review's ops follow-up guard asks the same predicate, so the two read one rule. */
export function planDestinationCheckoutPresent(checkoutDir: string): boolean {
  return existsSync(join(checkoutDir, ".git"));
}

async function sweepWithPlanDestination(
  root: string,
  opts: Omit<SweepFeedbackLandingAsyncOpts, "planPrPreflight">,
  stateDir: string,
): Promise<LandFeedbackResult> {
  const named = planDestinationRepository(stateDir);
  if (named.outcome === "off") return sweepFeedbackLandingAsync(root, opts);
  const queued = opts.stateRoot === undefined ? [] : queuedFeedbackLandings(opts.stateRoot);
  const findings = queuedReviewFindings(opts.stateRoot);
  // With `feedback` out of the kinds and nothing queued, the kind is off: the pass is today's pass, with no added row.
  const kindOn = named.outcome === "named" && named.kinds.includes("feedback");
  if (named.outcome === "named" && !kindOn && queued.length + findings.length === 0) return sweepFeedbackLandingAsync(root, opts);
  if (named.outcome === "unreadable" || !planDestinationCheckoutPresent(named.checkoutDir)) {
    // A queued record has no known repository while the switch cannot be read: it waits in the queue.
    const reason = named.outcome === "unreadable" ? named.reason : "the plan destination checkout is not a git checkout";
    const log = opts.log;
    return sweepFeedbackLandingAsync(root, { ...opts, queueScope: new Set(), ...(log === undefined ? {} : {
      log: (step, extra) => log(step, { ...extra, plan_destination: "unreadable", plan_destination_reason: reason, queue_waiting: queued.length }),
    }) });
  }
  markSweep(opts);
  const toDestination = new Set<string>(findings), toPublic = new Set<string>();
  for (const rel of queued) {
    const destination = boundReviewFollowUp(opts.stateRoot, rel) ||
      (await queuedRecordHome(root, named.checkoutDir, rel, kindOn)) === "destination";
    (destination ? toDestination : toPublic).add(rel);
  }
  const result = await sweepFeedbackLandingAsync(root, { ...opts, queueScope: toPublic });
  if (!kindOn && toDestination.size === 0) return result;
  await sweepPlanDestination(opts, named, toDestination, stateDir);
  return result;
}

async function sweepDestinationOnly(
  root: string,
  opts: SweepFeedbackLandingOpts,
  stateDir: string | undefined,
  [target, publicRepository]: readonly [LandingRepository, LandingRepository],
): Promise<LandFeedbackResult> {
  const queued = opts.stateRoot === undefined ? [] : queuedFeedbackLandings(opts.stateRoot);
  const named = planDestinationRepository(stateDir);
  const wait = (reason: string): LandFeedbackResult => {
    opts.log?.("feedback.landing_sweep", {
      landed: false, pushed: false, plan_destination: named.outcome, plan_destination_reason: reason, queue_waiting: queued.length,
    });
    return { landed: false, files: [] };
  };
  if (named.outcome === "off") return wait("no plan destination is named");
  if (named.outcome === "unreadable") return wait(named.reason);
  const destinationKey = repoKey(named).toLowerCase();
  // The target and destination checkouts are both keyed by repository name under repos/.
  if (target.repo === named.repo || root === named.checkoutDir ||
      [target, publicRepository].some((repo) => repoKey(repo).toLowerCase() === destinationKey)) {
    return wait("the plan destination names the target or public repository");
  }
  if (!planDestinationCheckoutPresent(named.checkoutDir)) return wait("the plan destination checkout is not a git checkout");

  markSweep(opts);
  const scope = new Set<string>(queuedReviewFindings(opts.stateRoot));
  for (const rel of queued) {
    if (boundReviewFollowUp(opts.stateRoot, rel) ||
        await queuedRecordHome(root, named.checkoutDir, rel, true) === "destination") scope.add(rel);
  }
  return sweepPlanDestination(opts, named, scope, stateDir);
}

const sweepMark = (stateRoot: string): string => join(feedbackPendingRoot(stateRoot), ".destination-swept");

/** W1-T18368: say that a daemon's pass takes what is queued under this state directory to the plan destination. */
function markSweep({ stateRoot, clock = systemClock }: Pick<SweepFeedbackLandingOpts, "stateRoot" | "clock">): void {
  if (stateRoot === undefined) return;
  mkdirSync(feedbackPendingRoot(stateRoot), { recursive: true });
  writeFileSync(sweepMark(stateRoot), clock.iso(), "utf8");
}

/** Whether a daemon swept lately, so a file queued now lands with its next shared pull request. No mark reads as no daemon. */
function sweptLately(stateRoot: string, clock: Clock): boolean {
  return clock.now() - Date.parse(readFileIfExists(sweepMark(stateRoot)) ?? "") < SWEEP_FRESH_MS;
}

/**
 * W1-T18966: whether triage may leave its queued closure to the daemon's next shared landing. Each closure used to open
 * a pull request of its own. False where no daemon has swept lately, or for any other record: the caller lands it.
 */
export function queuedClosureMayWait(stateRoot: string, relPath: string, clock: Clock = systemClock): boolean {
  return isMachineNoteClosure(relPath, readQueuedFeedbackRecords(stateRoot).get(relPath) ?? null) && sweptLately(stateRoot, clock);
}

/**
 * W1-T18966: the notes whose closure waits in the queue: id to the digest of the version triage read. Triage skips a note
 * while main still holds that version. A closure that was set aside, whose note changed or that is stuck holds nothing.
 */
export function waitingNoteClosures(stateRoot: string, clock: Clock = systemClock): Map<string, string> {
  const held = new Map<string, string>();
  for (const rel of queuedFeedbackLandings(stateRoot)) {
    const abs = join(feedbackPendingRoot(stateRoot), rel);
    try {
      const basis = queuedFeedbackBasis(abs);
      const since = waitingSince(rel, abs);
      if (basis === undefined || since === undefined || clock.now() - since >= CLOSURE_STUCK_MS) continue;
      if (isMachineNoteClosure(rel, parseYaml(readFileSync(abs, "utf8")) as Record<string, unknown> | null)) held.set(basename(rel, ".yaml"), basis);
    } catch (e) {
      void e; // a closure that can't be read, or that landed meanwhile, holds nothing: main's copy decides
    }
  }
  return held;
}

/**
 * W1-T18368: queue one head's findings for the daemon's next shared landing. False where no daemon has swept this state
 * directory within the wait (a review run by hand on another machine) or the file can't be queued: the caller lands it.
 */
function queueReviewFindings(stateDir: string, relPath: string, content: string, clock: Clock): boolean {
  const stateRoot = dirname(stateDir);
  if (!REVIEW_FINDINGS_FILE.test(relPath)) return false;
  const abs = join(feedbackPendingRoot(stateRoot), relPath);
  try {
    if (!sweptLately(stateRoot, clock)) return false;
    writeAtomic(abs, content);
    return true;
  } catch {
    return false; // no room for the file: the findings land at once, as they did before the queue
  }
}

function sweepPlanDestination(
  opts: Omit<SweepFeedbackLandingAsyncOpts, "planPrPreflight">,
  named: PlanDestinationRepository,
  queueScope: ReadonlySet<string>,
  privateFeedbackStateDir: string | undefined,
): Promise<LandFeedbackResult> {
  const destination = planDestinationLandingOpts({ ...opts, servedRoot: named.checkoutDir, queueScope }, named);
  const log = destination.log;
  return sweepFeedbackLandingAsync(named.checkoutDir, {
    ...destination, privateFeedbackStateDir, followMain: true, companyClock: opts.clock ?? systemClock, ...(log === undefined ? {} : { log: (step, extra) => log(step, { ...extra, plan_destination: "destination" }) }),
  });
}

export interface SweepFeedbackLandingAsyncOpts extends Omit<SweepFeedbackLandingOpts, "planPrPreflight"> {
  planPrPreflight?: PlanPrPreflightAsyncFn;
  /** W1-T12203: set by the rungs only; the queued records this pass may drain. */
  queueScope?: ReadonlySet<string>;
  /** W1-T16839: set by the plan destination pass only. */
  followMain?: boolean;
  /** W1-T18368: set by the plan destination pass only. */
  companyClock?: Clock;
  privateFeedbackStateDir?: string;
  /** W1-T5672: the awaited form of `git` for the network verbs (fetch, ls-remote, push); defaults to an injected `git`, else a real child process. */
  gitAsync?: GitExecAsync;
  /** W1-T5672: the awaited form of `gh`; defaults to an injected `gh`, else the paced async transport. */
  ghAsync?: GhExecAsync;
}

/** {@link sweepFeedbackLanding} per poll: its preflight (W1-T5620) and every git/gh verb (W1-T5672, W1-T9638) are awaited. */
export async function sweepFeedbackLandingAsync(root: string, opts: SweepFeedbackLandingAsyncOpts = {}): Promise<LandFeedbackResult> {
  const preflight = opts.planPrPreflight ?? ((sha, pr) => planPrPreflightAtCommitAsync(root, sha, pr, { log: opts.log }));
  const steps = sweepLandingSteps(root, { ...opts, ...asyncSeamsOf(root, opts) });
  const meter = newGitMeter("async");
  return logLandingSweep(opts.log, await driveLandingAsync(steps, preflight, meter), meter);
}

function sweepLandingSteps(
  root: string,
  opts: Omit<SweepFeedbackLandingOpts, "planPrPreflight"> & { gitAsync?: GitExecAsync; ghAsync?: GhExecAsync; queueScope?: ReadonlySet<string>; followMain?: boolean; companyClock?: Clock; privateFeedbackStateDir?: string },
): LandingSteps {
  const { log, ...landOpts } = { ...opts, planPrPreflight: undefined };
  const git = landOpts.git ?? defaultGit(root);
  const kind: DeferredLandingKind = {
    ownedDir: LANDING_BASES.feedback.ownedDir,
    resolve: (net) => landingKindSteps(FEEDBACK_LANDING_KIND, root, landOpts, net),
  };
  return landPendingSteps(root, kind, {
    ...landOpts,
    git,
    log,
    reportAcknowledgement: true,
    drainQueue: true,
  });
}

function logLandingSweep(log: SweepFeedbackLandingOpts["log"], result: LandFeedbackResult, meter: LandingGitMeter): LandFeedbackResult {
  if (log) {
    const acknowledgement = result.acknowledgement;
    const acknowledgementEvidence = {
      kept_for_checkout_count: result.keptForCheckout ?? 0,
      ...(acknowledgement
        ? {
            acknowledged_count: acknowledgement.count,
            acknowledged_paths: acknowledgement.paths,
            acknowledged_paths_truncated: acknowledgement.truncated,
          }
        : { acknowledged_count: 0 }),
    };
    // W1-T3561: a refused, backward-moving feedback record rides along on EITHER branch below —
    // never swallowed into just `acknowledgementEvidence`'s silence, regardless of whether this
    // pass also happened to push something else.
    const refusalEvidence = result.refused && result.refused.length > 0 ? { refused: result.refused } : {};
    const leaseEvidence = result.leaseMoved ? { lease_moved: result.leaseMoved } : {};
    const carryEvidence = result.carry ? { carried: result.carry.carried, inherited_skipped: result.carry.inheritedSkipped } : {};
    const unchangedEvidence = result.unchangedSinceMainMoved ? { unchanged_since_main_moved: true } : {};
    const follow = result.checkoutFollow;
    const followEvidence = follow === undefined ? {}
      : follow.moved ? { checkout_followed_from: follow.from, checkout_followed_to: follow.to } : { checkout_held_reason: follow.reason };
    const company = result.waitingForCompany;
    const companyEvidence = company === undefined ? {} : { waiting_for_company: company.count, waiting_oldest_ms: company.oldestMs };
    const gitEvidence = {
      git_driver: meter.driver,
      git_calls: meter.calls,
      git_wall_ms: Math.round(meter.wallMs),
      git_loop_ms: Math.round(meter.loopMs),
    };
    if (result.pushed) {
      log("feedback.landing_sweep", {
        pushed: true,
        landed: result.landed,
        files: result.files,
        pr_url: result.prUrl,
        error: result.error,
        ...acknowledgementEvidence,
        ...refusalEvidence,
        ...leaseEvidence,
        ...carryEvidence,
        ...followEvidence,
        ...gitEvidence,
      });
    } else {
      // W1-T3560: a refusal (the ref moved twice under a lost lease, or its pending content
      // could not be read) also reports `pushed: false` — `error` must still ride along here, or
      // the exact failure this task makes visible (instead of a silent drop) goes right back to
      // being swallowed by this summary branch.
      log("feedback.landing_sweep", {
        pushed: false,
        landed: result.landed,
        file_count: result.files.length,
        error: result.error,
        ...acknowledgementEvidence,
        ...refusalEvidence,
        ...leaseEvidence,
        ...carryEvidence,
        ...unchangedEvidence,
        ...followEvidence,
        ...companyEvidence,
        ...gitEvidence,
      });
    }
  }
  return result;
}

export interface LandContentInput {
  /** Repo-relative, forward-slash path this content belongs at. */
  relPath: string;
  content: string;
  /** W1-T13816: when set, each tree build stages `edit` of main's current blob, never `content`; undefined refuses the path. */
  edit?: (current: string) => string | undefined;
}

/**
 * W1-T191: land explicit content through scratch files outside root and `git hash-object -w`.
 * Never write the real working tree: tracked-file edits would trip `checkCliFreshness`.
 * Why: docs/forensics/feedback-landing.md#landcontent.
 */
function landContent(
  root: string,
  kind: LandingKindSource,
  inputs: LandContentInput[],
  opts: LandFeedbackOpts,
): LandFeedbackResult {
  return driveLanding(landContentSteps(root, kind, inputs, opts), syncPreflightOf(root, opts));
}

export interface LandFeedbackAsyncOpts extends Omit<LandFeedbackOpts, "planPrPreflight"> {
  planPrPreflight?: PlanPrPreflightAsyncFn;
  gitAsync?: GitExecAsync;
  ghAsync?: GhExecAsync;
}

async function landContentAsync(root: string, kind: LandingKindSource, inputs: LandContentInput[], opts: LandFeedbackAsyncOpts): Promise<LandFeedbackResult> {
  const { planPrPreflight, ...landOpts } = opts;
  const preflight = planPrPreflight ?? ((sha, pr) => planPrPreflightAtCommitAsync(root, sha, pr, { log: opts.log }));
  return driveLandingAsync(landContentSteps(root, kind, inputs, { ...landOpts, ...asyncSeamsOf(root, landOpts) }), preflight);
}

type LandingKindSource = LandingKind | ((net: LandingNet) => Generator<LandingAsk, LandingKind, AskReply>);

function* landContentSteps(
  root: string,
  kindSource: LandingKindSource,
  inputs: LandContentInput[],
  opts: LandFeedbackOpts & { gitAsync?: GitExecAsync; ghAsync?: GhExecAsync },
): LandingSteps {
  const git = opts.git ?? defaultGit(root);
  const net = landingNet(git, opts.gh ?? defaultGh(), opts);
  const kind = typeof kindSource === "function" ? yield* kindSource(net) : kindSource;
  let scratchDir: string | undefined;

  try {
    scratchDir = mkdtempSync(join(tmpdir(), `rmd-${kind.branch}-`));
    const env = { ...process.env, GIT_INDEX_FILE: join(scratchDir, "index") };
    const editPaths = new Set(inputs.filter(({ edit }) => edit !== undefined).map(({ relPath }) => relPath));
    const pendingCheck = join(scratchDir, "pending-status");

    const buildTree = function* (mainSha: string): Generator<LandingAsk, LandingTreeBuild, AskReply> {
      const pending = yield* readBranchPending(net, kind, mainSha);
      if (!pending.ok) throw new Error(pending.reason);

      // Always start from fresh origin/main, never a possibly-stale pending branch — unrelated
      // content landed on main since must not be silently reverted by this force-push.
      yield* net.git(["read-tree", mainSha], { env });

      // W1-T191/W1-T3560: carry earlier unmerged calls forward; content-only writes have no disk retry.
      if (kind.family === "plan-reconcile" && editPaths.size > 0) {
        for (const [path, pendingBlob] of pending.tipBlobs) {
          if (!pending.own.has(path)) continue;
          // Current edits own their paths. Earlier flips can carry only if their exact bytes match main's edit.
          if (!editPaths.has(path)) {
            const current = yield* blobAt(net, mainSha, path, "blob");
            // W1-T14302: an earlier re-queue carries when it is exactly the re-queue edit of main's text.
            const edits = current === undefined ? [] : [reconcileShardStatus(current, path, () => true).text, requeueShardStatusText(current)];
            let carries = false;
            for (const statusEdit of edits) {
              if (statusEdit === undefined || carries) continue;
              writeFileSync(pendingCheck, statusEdit);
              carries = (yield* net.git(["hash-object", pendingCheck], { env })).trim() === pendingBlob;
            }
            if (carries) continue;
          }
          pending.tipBlobs.delete(path);
        }
      }
      const carried = pending.tipSha ? yield* stageBranchPending(net, root, kind, pending, { env, mainSha }, scratchDir as string) : undefined;

      const unlanded: string[] = [];
      // W1-T3561: status writes obey the disk scanner's §7B monotonic predicate, not blob identity.
      // Decision/ruling shards have no lifecycle; see `isFeedbackRecordPath`.
      const refused: FeedbackRefusal[] = [...(carried?.refused ?? [])];
      let i = 0;
      for (const { relPath, content: inputContent, edit } of inputs) {
        let content = inputContent;
        if (edit) {
          const current = yield* blobAt(net, mainSha, relPath, "blob");
          const edited = current === undefined ? undefined : edit(current);
          if (edited === undefined) {
            refused.push({ path: relPath, reason: current === undefined
              ? `main no longer has ${relPath}, so its edit was not applied`
              : `main's current copy of ${relPath} no longer takes its edit (${reconcileShardStatus(current, relPath, () => true).skipped ?? "edit declined"})` });
            continue;
          }
          content = edited;
        }
        const gateRefusal = destinationGateRefusal(opts, relPath, content);
        if (gateRefusal) { refused.push(gateRefusal); continue; }
        // A scratch tmp file, never inside root — hash-object just needs a path to read from.
        const tmpFile = join(scratchDir as string, `content-${i++}`);
        writeFileSync(tmpFile, content);
        let blobSha = (yield* net.git(["hash-object", "-w", tmpFile], { env })).trim();
        let mainBlob: string | null;
        try { mainBlob = (yield* net.git(["rev-parse", `${mainSha}:${relPath}`])).trim(); }
        catch { /* Preserve pending staging when main is unreadable; publication evidence is rechecked separately. */ mainBlob = null; }
        let remoteSha: string | null;
        try {
          remoteSha = (yield* net.git(["rev-parse", `:${relPath}`], { env })).trim();
        } catch {
          remoteSha = null; // not on origin/main at all yet
        }
        if (isFeedbackRecordPath(kind, relPath)) {
          const invalid = yield* validateEvidenceStage(net, root, relPath, content);
          if (invalid) { refused.push({ path: relPath, reason: invalid }); continue; }
        }
        if (remoteSha === blobSha) {
          if (mainBlob !== blobSha) unlanded.push(relPath);
          continue;
        }
        if (remoteSha !== null && remoteSha !== mainBlob && isFeedbackRecordPath(kind, relPath)
          && !(yield* hasFeedbackLineage(net, remoteSha))) remoteSha = mainBlob;
        if (remoteSha !== null && isFeedbackRecordPath(kind, relPath)) {
          const decision = yield* decideFeedbackStage(net, remoteSha, content);
          if (decision.kind === "refuse") {
            refused.push({ path: relPath, reason: decision.reason });
            continue;
          }
          if (decision.kind === "keep-upstream") continue;
          if (decision.content !== undefined) {
            content = decision.content;
            writeFileSync(tmpFile, content);
            blobSha = (yield* net.git(["hash-object", "-w", tmpFile], { env })).trim();
          }
        }
        yield* net.git(["update-index", "--add", "--cacheinfo", `100644,${blobSha},${relPath}`], { env });
        unlanded.push(relPath);
      }
      const treeSha = (yield* net.git(["write-tree"], { env })).trim();
      return { mainSha, treeSha, branchTipSha: pending.tipSha, unlanded, refused, carry: carried?.carry };
    };

    yield* net.git(["fetch", "origin", "--quiet"]);
    const initialBuild = yield* buildTree((yield* net.git(["rev-parse", "origin/main"])).trim());

    const rebuild = function* (): Generator<LandingAsk, LandingTreeBuild, AskReply> {
      yield* net.git(["fetch", "origin", "--quiet"]);
      return yield* buildTree((yield* net.git(["rev-parse", "origin/main"])).trim());
    };

    return yield* finishLanding(kind, net, initialBuild, rebuild, env, opts);
  } catch (e) {
    return { landed: false, files: [], error: String((e as Error)?.message ?? e) };
  } finally {
    if (scratchDir) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of a temp dir; never let this mask the real result above
      }
    }
  }
}

/** W1-T14452: the first bound's worth of inputs in input order, and the paths of the rest. */
function withinPlanReviewBound(inputs: readonly LandContentInput[]): { carried: LandContentInput[]; notLanded: string[] } {
  return {
    carried: inputs.slice(0, PLAN_REVIEW_RECORDS_PER_PULL_REQUEST),
    notLanded: inputs.slice(PLAN_REVIEW_RECORDS_PER_PULL_REQUEST).map((input) => input.relPath),
  };
}

/** At or under the bound the result is the landing's own, unchanged; over it, the rest is named as not landed. */
function reportNotLanded(result: LandFeedbackResult, notLanded: string[]): LandFeedbackResult {
  return notLanded.length === 0 ? result : { ...result, notLanded };
}

export async function landPlanReconcileShardsAsync(
  root: string,
  inputs: readonly LandContentInput[],
  opts: LandFeedbackAsyncOpts = {},
): Promise<LandFeedbackResult> {
  const { carried, notLanded } = withinPlanReviewBound(inputs);
  return reportNotLanded(await landContentAsync(root, (net) => planReconcileLandingKindSteps(root, opts, net), carried, opts), notLanded);
}

export function landPlanReconcileShards(root: string, inputs: readonly LandContentInput[], opts: LandFeedbackOpts = {}): LandFeedbackResult {
  const { carried, notLanded } = withinPlanReviewBound(inputs);
  return reportNotLanded(landContent(root, (net) => planReconcileLandingKindSteps(root, opts, net), carried, opts), notLanded);
}

export type PlanReconcileLand = (root: string, inputs: readonly LandContentInput[], opts: LandFeedbackAsyncOpts) => LandFeedbackResult | Promise<LandFeedbackResult>;

/**
 * W1-T11860: a refused landing's message, bounded. A failed `gh pr create` echoes its whole command line, pull-request body
 * included (93,961 characters on 2026-11-08), and ends with its cause, so the start and the last 600 characters are kept.
 */
export function boundedLandingError(message: string, max = 1_000): string {
  if (message.length <= max) return message;
  const head = message.slice(0, 300);
  const tail = message.slice(-600);
  return `${head} ... [${message.length - head.length - tail.length} characters dropped] ... ${tail}`;
}

/** W1-T9695: the cadence's sync `land` seam over an awaited landing. `land` starts one; `settled` awaits all and throws on a refusal. */
export function planReconcileLanding(
  root: string,
  opts: () => LandFeedbackAsyncOpts,
  lander: PlanReconcileLand = landPlanReconcileShardsAsync,
): { land: (inputs: readonly LandContentInput[]) => void; settled: () => Promise<void> } {
  const landings: Promise<LandFeedbackResult>[] = [];
  const requireLanded = (landing: LandFeedbackResult): void => {
    if (!landing.landed || landing.error) throw new Error(boundedLandingError(landing.error ?? "plan reconciliation landing did not produce a PR"));
  };
  return {
    land: (inputs) => {
      const landing = lander(root, inputs, opts());
      if (landing instanceof Promise) landings.push(landing);
      else requireLanded(landing);
    },
    settled: async () => (await Promise.all(landings)).forEach(requireLanded),
  };
}

function planReconcileLandingKindSteps(
  root: string,
  opts: Omit<LandFeedbackOpts, "planPrPreflight">,
  net: LandingNet,
): Generator<LandingAsk, LandingKind, AskReply> {
  return landingKindSteps(
    {
      family: "plan-reconcile",
      commitMessage: (files) => [PLAN_RECONCILE_LANDING_PR_TITLE, "", "Automated plan-status reconciliation from the measurement cadence.", "", ...files.map((file) => `- ${file}`)].join("\n"),
      // W1-T15048: a flip into a file that already holds that status adds no new line, so it gets the count proof.
      prBody: (files, content) => planReconcilePrBody(files, (file) =>
        (content && (discriminatingLandingProof(file, content) ?? planReconcileStatusCountProof(file, content.base(file), content.head(file))))
          ?? planReconcileProofFor(file, content?.head(file))),
    },
    root,
    opts,
    net,
  );
}

/** `<root>/plan/decisions.d/<taskId>-<runId>.md` — one file per decision.autochoose resolution,
 *  so concurrent `run-task` runs never collide on a path. Never written to disk (see
 *  {@link recordDecision}) — only the path it lands at via the `decisions-landing` bridge. */
export function decisionRecordRelPath(taskId: string, runId: string): string {
  return `${DECISIONS_REL_DIR}/${taskId}-${runId}.md`;
}

export interface DecisionRecordParams {
  taskId: string;
  runId: string;
  options: string[];
  chosen: string;
  band: string;
  reason: string;
  falsifier?: string;
  /** Defaults to `new Date().toISOString()` — injectable so a test can pin the timestamp. */
  ts?: string;
}

/** Pure — the same human-readable body DECISIONS.md's append used to carry, now the sole content
 *  of its own shard rather than one more line on a shared growing file. */
export function decisionRecordContent(params: DecisionRecordParams): string {
  const ts = params.ts ?? new Date().toISOString();
  return (
    `## ${ts} — ${params.taskId} (${params.runId})\n` +
    `- Options: ${params.options.join(" | ")}\n` +
    `- Chosen (RECOMMENDED, auto): ${params.chosen}\n` +
    (params.falsifier ? `- Wrong if: ${params.falsifier}\n` : "") +
    `- Risk: ${params.band} (${params.reason})\n` +
    `- Rollback: revert the PR.\n`
  );
}

/** Land one decision-record shard (harness-owned, never the worker's own commit) via
 *  {@link landContent} — see its doc for why this never touches root's working tree. A landing
 *  failure leaves the record as only the `decision.autochoose` ledger line (Standing rule 22's
 *  receipt half) until a later resolution retries; no local file to grep meanwhile. */
export function recordDecision(
  root: string,
  params: DecisionRecordParams,
  opts: LandFeedbackOpts = {},
): LandFeedbackResult {
  const relPath = decisionRecordRelPath(params.taskId, params.runId);
  const at = decisionLandingAt(root, relPath, opts);
  if (!at.ok) return at.result;
  const git = at.opts.git ?? defaultGit(at.root);
  return landContent(at.root, landingKind(DECISIONS_LANDING_KIND, at.root, at.opts, git), [{ relPath, content: decisionRecordContent(params) }], {
    ...at.opts,
    git,
  });
}

/**
 * W1-T12201: where a decision writer lands. `destination`: that checkout and repository, unless the public
 * checkout already holds the file (a file is edited where it is). `unreadable`: nowhere, and the result names
 * the cause. Absent, `off` or `not_listed`: `root` and `opts` unchanged.
 */
function decisionLandingAt<O extends LandFeedbackOpts | LandFeedbackAsyncOpts>(root: string, relPath: string, opts: O):
  { ok: true; root: string; opts: O } | { ok: false; result: LandFeedbackResult } {
  const destination = opts.planDestination;
  if (destination?.outcome === "unreadable") {
    return { ok: false, result: { landed: false, files: [], error: `the decision landed in no repository: ${destination.reason}` } };
  }
  if (destination?.outcome !== "destination" || existsSync(join(root, relPath))) return { ok: true, root, opts };
  return { ok: true, root: destination.checkoutDir, opts: { ...opts, targetRepository: { owner: destination.owner, repo: destination.repo } } };
}

export function recordDecisionAsync(
  root: string,
  params: DecisionRecordParams,
  opts: LandFeedbackAsyncOpts = {},
): Promise<LandFeedbackResult> {
  const relPath = decisionRecordRelPath(params.taskId, params.runId);
  const at = decisionLandingAt(root, relPath, opts);
  if (!at.ok) return Promise.resolve(at.result);
  const { planPrPreflight: _preflight, ...kindOpts } = at.opts;
  return landContentAsync(at.root, (net) => landingKindSteps(DECISIONS_LANDING_KIND, at.root, kindOpts, net),
    [{ relPath, content: decisionRecordContent(params) }], at.opts);
}

/** W1-T15077: the private path of one reviewed head's findings. */
export function reviewFindingsRelPath(prNumber: number, headSha: string): string {
  return `${REVIEW_FINDINGS_REL_DIR}/pr-${prNumber}/${headSha}.md`;
}

const REVIEW_FINDINGS_LANDING_KIND: Omit<LandingKind, keyof LandingIdentity> = {
  family: "review-findings",
  commitMessage: (files) => [REVIEW_FINDINGS_LANDING_PR_TITLE, "", "Data-only: the reasons and findings of failed",
    "ops-task reviews, which their public pull requests do not show (W1-T15077).", "", ...files.map((f) => `- ${f}`)].join("\n"),
  prBody: (files, content) => [`Lands ${files.length} failed ops-task review record(s) (W1-T15077). Data-only.`, "",
    "## Acceptance", ...files.map((f) => `- ${f} lands as a review record | ${landingProof(f, `grep: . in ${f}`, content)}`)].join("\n"),
};

/** W1-T15511: the waits between attempts that lost a race, and their jitter; defaults a timer and `Math.random`.
 *  `destinationGit` is the git of the destination checkout, which a landing's own `gitAsync` never reaches. */
export interface LandReviewFindingsOpts extends LandFeedbackAsyncOpts {
  wait?: (ms: number) => Promise<void>;
  random?: () => number;
  clock?: Clock;
  destinationGit?: (checkoutDir: string) => (args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<string>;
}

let releasedLocks = 0;

/** W1-T15511: who holds a git lock file now. A released lock is a new mark every time, since its holder finished. */
export function lockHolderMark(lockPath: string): string {
  try {
    const held = statSync(lockPath);
    return `${held.ino}:${held.mtimeMs}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? `released:${++releasedLocks}` : `unreadable:${String((error as Error)?.message ?? error)}`;
  }
}

/**
 * W1-T15511: what a failed landing lost its race on, as a mark that changes only while the race progresses: the tip a
 * lost lease was taken against (a remote "cannot lock ref" included), the value a ref moved to under a local update, or
 * the holder of a lock file. `undefined` when the failure was not contention with another landing.
 */
export function landingContentionMark(result: LandFeedbackResult, holder: (lockPath: string) => string = lockHolderMark): string | undefined {
  if (result.landed) return undefined;
  if (result.lostRace) return `lease:${result.lostRace.leasedTip ?? "absent"}`;
  const text = result.error ?? "";
  const moved = /cannot lock ref '([^']+)': is at ([0-9a-f]+) but expected/.exec(text);
  if (moved) return `moved:${moved[1]}:${moved[2]}`;
  const held = /cannot lock ref '([^']+)': Unable to create '([^']+)': File exists/.exec(text);
  return held ? `held:${held[2]}:${holder(held[2]!)}` : undefined;
}

/** W1-T15511: the wait before attempt `attempt + 1`, doubling to 3.2 s and jittered by half either way. */
export function contentionBackoffMs(attempt: number, random: () => number): number {
  return Math.round(100 * 2 ** Math.min(attempt, 5) * (0.5 + random()));
}

/** W1-T18368: where a daemon sweeps this state directory, the findings only join its next shared landing.
 *  W1-T15077: land one head's findings in the plan destination's repository, and nowhere else. A host whose
 *  destination is off or unreadable lands nothing: findings never reach the public repository. Never throws.
 *  W1-T15511: a landing that lost its race to a concurrent one fetches, re-derives the union over the new tip and tries
 *  again, for as long as each loss shows the race moved; a failure that is not contention, or a race that stood
 *  still across two attempts, is returned with its own reason. */
export async function landReviewFindingsAsync(stateDir: string, input: { prNumber: number; headSha: string; content: string },
  opts: LandReviewFindingsOpts = {}): Promise<LandFeedbackResult> {
  const { wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)), random = Math.random, clock = systemClock, destinationGit, ...landOpts } = opts;
  const relPath = reviewFindingsRelPath(input.prNumber, input.headSha);
  const leak = destinationGateRefusal({ screenForDestinationGate: true }, relPath, input.content);
  if (leak === undefined && queueReviewFindings(stateDir, relPath, input.content, clock)) return { landed: false, files: [], queued: [relPath] };
  let previous: string | undefined;
  for (let attempt = 0; ; attempt++) {
    const result = await landReviewFindingsOnce(stateDir, input, landOpts, destinationGit);
    const mark = landingContentionMark(result);
    if (mark === undefined) return result;
    if (mark === previous) {
      return { ...result, error: `${result.error ?? "the landing lost its race"}; the race did not move between two attempts (${mark}), so it was not retried again` };
    }
    previous = mark;
    await wait(contentionBackoffMs(attempt, random));
  }
}

async function landReviewFindingsOnce(stateDir: string, input: { prNumber: number; headSha: string; content: string },
  opts: LandFeedbackAsyncOpts, destinationGit: LandReviewFindingsOpts["destinationGit"]): Promise<LandFeedbackResult> {
  const named = planDestinationRepository(stateDir);
  if (named.outcome !== "named") return { landed: false, files: [], error: named.outcome === "unreadable" ? named.reason
    : "no private plan destination is named, so the findings stay on the host" };
  if (!existsSync(join(named.checkoutDir, ".git"))) return { landed: false, files: [], error: "the plan destination checkout is not a git checkout" };
  const destination = planDestinationLandingOpts(opts, named);
  const at = destinationGit === undefined ? destination : { ...destination, gitAsync: destinationGit(named.checkoutDir) };
  const { planPrPreflight: _preflight, ...kindOpts } = at;
  try {
    return await landContentAsync(named.checkoutDir, (net) => landingKindSteps(REVIEW_FINDINGS_LANDING_KIND, named.checkoutDir, kindOpts, net),
      [{ relPath: reviewFindingsRelPath(input.prNumber, input.headSha), content: input.content }], at);
  } catch (error) {
    return { landed: false, files: [], error: boundedLandingError(String((error as Error)?.message ?? error)) };
  }
}

/** Everything the decision record currently says, as ONE string for the contradiction check:
 *  `DECISIONS.md` plus every landed `plan/decisions.d/**` shard, since a record that landed
 *  through the bridge but has not been folded into the root file is no less standing. An
 *  unreadable path contributes nothing rather than throwing — and contributing nothing is the
 *  SAFE direction here only because an unresolvable `supersedes` escalates anyway. */
export function readStandingDecisions(root: string, stateDir?: string): string {
  // W1-T12201: while the host file names a repository, its checkout is a second root, whatever the kinds.
  const named = planDestinationRepository(stateDir);
  const standing = decisionsUnder(root);
  return named.outcome === "named" ? [standing, decisionsAtOpsMain(named.checkoutDir)].filter(Boolean).join("\n") : standing;
}

/** W1-T14617: {@link decisionsUnder} for the destination checkout, read at its origin/main by the ops-main rule. */
function decisionsAtOpsMain(checkoutDir: string): string {
  try {
    const read = (query: Parameters<typeof readOpsCheckoutAtMainSync>[1]) =>
      [...readOpsCheckoutAtMainSync(checkoutDir, query, { untracked: true }).files.values()].map((file) => file.text);
    return [...read({ paths: ["DECISIONS.md"] }), ...read({ dir: "plan/decisions.d", match: (name) => name.endsWith(".md") })].join("\n");
  } catch (error) {
    // An unreadable main contributes nothing, as an unreadable path does in decisionsUnder: an unresolvable `supersedes` escalates.
    void error;
    return "";
  }
}

function decisionsUnder(root: string): string {
  const parts: string[] = [];
  try {
    parts.push(readFileSync(join(root, "DECISIONS.md"), "utf8"));
  } catch {
    // no root decision file in this checkout — the shards below are still consulted
  }
  const dir = join(root, "plan", "decisions.d");
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    // no plan/decisions.d in this checkout — DECISIONS.md alone is the whole standing record here,
    // which is a real state (a fresh clone before the first landing), not a read failure to report
    return parts.join("\n");
  }
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    try {
      parts.push(readFileSync(join(dir, name), "utf8"));
    } catch {
      // one unreadable shard never hides the rest
    }
  }
  return parts.join("\n");
}

/** Land one agent-authored RULING record (W1-T3212) via {@link landContent} — the governance
 *  sibling of {@link recordDecision}, on the SAME branch, PR and landing kind so no second audit
 *  trail exists. Separate from it only because the CONTENT differs (rulingRecordContent,
 *  lib/ruling-judge.ts). */
export function recordRuling(
  root: string,
  relPath: string,
  content: string,
  opts: LandFeedbackOpts = {},
): LandFeedbackResult {
  const at = decisionLandingAt(root, relPath, opts);
  if (!at.ok) return at.result;
  const git = at.opts.git ?? defaultGit(at.root);
  return landContent(at.root, landingKind(DECISIONS_LANDING_KIND, at.root, at.opts, git), [{ relPath, content }], { ...at.opts, git });
}

/** Land one feedback entry's already-serialized YAML via {@link landContent} — the write-site-2 sibling of
 *  {@link recordDecision}. `setFeedbackStatus` calls this instead of `writeFileSync` when `opts.land` is set,
 *  so a status flip never shows up as `M`-modified in `checkCliFreshness`'s git status (W1-T191). Trade-off:
 *  root's own copy lacks the flip until the next self-sync; {@link readQueuedFeedbackRecords} reads it. */
export function landFeedbackStatusContent(
  root: string,
  relPath: string,
  content: string,
  opts: LandFeedbackOpts = {},
): LandFeedbackResult {
  if (opts.stateRoot !== undefined) return queueFeedbackLanding(opts.stateRoot, relPath, content, opts.basis);
  const git = opts.git ?? defaultGit(root);
  return landContent(root, landingKind(FEEDBACK_LANDING_KIND, root, opts, git), [{ relPath, content }], { ...opts, git });
}

/** W1-T12790: {@link landFeedbackStatusContent} for a daemon lane; its preflight and every git and gh verb are awaited. */
export function landFeedbackStatusContentAsync(
  root: string,
  relPath: string,
  content: string,
  opts: LandFeedbackAsyncOpts = {},
): Promise<LandFeedbackResult> {
  if (opts.stateRoot !== undefined) return Promise.resolve(queueFeedbackLanding(opts.stateRoot, relPath, content, opts.basis));
  const { planPrPreflight: _preflight, ...kindOpts } = opts;
  return landContentAsync(root, (net) => landingKindSteps(FEEDBACK_LANDING_KIND, root, kindOpts, net), [{ relPath, content }], opts);
}

const QUEUED_FEEDBACK_RECORD = new RegExp(`^${FEEDBACK_REL_DIR}/[^/]+\\.yaml$`);

function feedbackPendingRoot(stateRoot: string): string {
  return join(stateRoot, FEEDBACK_PENDING_REL_DIR);
}

/** W1-T17973: what names one version of a feedback record, whether it was read from a file or from git. */
export function feedbackRecordDigest(content: string): string {
  return createHash("sha256").update(content.trimEnd()).digest("hex");
}

/** W1-T17973: beside a queued record: the version it was decided from. `saved` ties it to those queued bytes, so a later
 *  write of the same record (a console answer) is never judged by an earlier write's basis. */
const basisPath = (abs: string): string => `${abs}.basis.json`;

function queuedFeedbackBasis(abs: string): string | undefined {
  const text = readFileIfExists(basisPath(abs));
  if (text === undefined) return undefined;
  const { saved, basis } = JSON.parse(text) as { saved: string; basis: string };
  return saved === feedbackRecordDigest(readFileSync(abs, "utf8")) ? basis : undefined;
}

/** W1-T17973: why a queued record may not land: main's copy is neither the version it was decided from nor the record itself. */
function* movedSinceDecided(net: LandingNet, rel: string, abs: string, mainRev = "origin/main"): Generator<LandingAsk, string | undefined, AskReply> {
  const basis = queuedFeedbackBasis(abs);
  if (basis === undefined) return undefined;
  const onMain = feedbackRecordDigest(yield* net.git(["show", `${mainRev}:${rel}`]));
  return onMain === basis || onMain === feedbackRecordDigest(readFileSync(abs, "utf8")) ? undefined
    : "the record on main changed after this result was decided, so the saved result does not land";
}

/** W1-T17978: whether main has held exactly these queued bytes and changed since, which ends their use: the sweep refuses
 *  to land them, and readers would show them over main's newer record. The checkout must hold main's record first. */
function* landedAndMovedPast(net: LandingNet, root: string, rel: string, abs: string, remoteSha: string): Generator<LandingAsk, boolean, AskReply> {
  if ((yield* net.git(["hash-object", join(root, rel)])).trim() !== remoteSha) return false;
  const queued = (yield* net.git(["hash-object", abs])).trim();
  return (yield* net.git(["log", "--max-count=1", "--format=%H", `--find-object=${queued}`, "origin/main", "--", rel])).trim() !== "";
}

/** W1-T17973: drop a queued record that its own writer has since landed. Newer bytes at the path belong to another writer. */
export function releaseQueuedFeedback(stateRoot: string, relPath: string, content: string): void {
  const abs = join(feedbackPendingRoot(stateRoot), relPath);
  if (readFileIfExists(abs) !== content) return;
  rmSync(abs, { force: true });
  rmSync(basisPath(abs), { force: true });
}

/** W1-T5460: the request path's landing — the bytes, staged atomically outside the checkout. */
export function queueFeedbackLanding(stateRoot: string, relPath: string, content: string, basis?: string): LandFeedbackResult {
  if (!QUEUED_FEEDBACK_RECORD.test(relPath)) return { landed: false, files: [], error: `refusing to queue ${relPath}: not a ${FEEDBACK_REL_DIR}/<id>.yaml record` };
  const abs = join(feedbackPendingRoot(stateRoot), relPath);
  const staging = `${abs}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(abs), { recursive: true });
    try {
      if (basis !== undefined) {
        writeFileSync(staging, JSON.stringify({ saved: feedbackRecordDigest(content), basis }), "utf8");
        renameSync(staging, basisPath(abs));
      }
      writeFileSync(staging, content, "utf8");
      renameSync(staging, abs);
    } finally {
      rmSync(staging, { force: true });
    }
    return { landed: false, files: [], queued: [relPath] };
  } catch (e) {
    return { landed: false, files: [], error: `queueing ${relPath} under ${stateRoot} failed: ${String((e as Error)?.message ?? e)}` };
  }
}

/** W1-T5525: stage a console capture written under `root`, byte for byte; W1-T5628: then MOVE it (a failed stage keeps it). */
export function queueFeedbackRecord(root: string, relPath: string, stateRoot: string, remove: (path: string) => void = unlinkSync): LandFeedbackResult {
  let content: string;
  try {
    content = readFileSync(join(root, relPath), "utf8");
  } catch (e) {
    return { landed: false, files: [], error: `reading ${relPath} under ${root} to queue it failed: ${String((e as Error)?.message ?? e)}` };
  }
  const staged = queueFeedbackLanding(stateRoot, relPath, content);
  if (!staged.queued) return staged;
  try {
    remove(join(root, relPath));
  } catch (e) {
    return { ...staged, error: `${relPath} is queued, but removing its copy under ${root} failed: ${String((e as Error)?.message ?? e)}` };
  }
  return staged;
}

/** Every record queued under `stateRoot` and not yet acknowledged landed — what the board may show as queued. */
export function queuedFeedbackLandings(stateRoot: string): string[] {
  return listRelFiles(feedbackPendingRoot(stateRoot), FEEDBACK_REL_DIR).filter((rel) => QUEUED_FEEDBACK_RECORD.test(rel)).sort();
}

const REVIEW_FINDINGS_FILE = new RegExp(`^${REVIEW_FINDINGS_REL_DIR}/pr-\\d+/[0-9a-f]+\\.md$`);

/** W1-T18368: the review findings that wait under `stateRoot`. They are private, so only the plan destination's pass takes them. */
function queuedReviewFindings(stateRoot: string | undefined): string[] {
  return stateRoot === undefined ? [] : listRelFiles(feedbackPendingRoot(stateRoot), REVIEW_FINDINGS_REL_DIR).filter((rel) => REVIEW_FINDINGS_FILE.test(rel)).sort();
}

/** The directory queued records sit in; its mtime moves with the queue. */
export function queuedFeedbackDir(stateRoot: string): string {
  return join(feedbackPendingRoot(stateRoot), FEEDBACK_REL_DIR);
}

export type QueuedFeedbackRecord = Record<string, unknown> & { status: string };

/** W1-T5627: each queued record parsed, by repo path; throws on an unreadable queue or a non-entry record. */
export function readQueuedFeedbackRecords(stateRoot: string): Map<string, QueuedFeedbackRecord> {
  const records = new Map<string, QueuedFeedbackRecord>();
  for (const rel of queuedFeedbackLandings(stateRoot)) {
    const bytes = readFileSync(join(feedbackPendingRoot(stateRoot), rel), "utf8");
    let parsed: unknown;
    try {
      parsed = parseYaml(bytes);
    } catch (e) {
      throw new Error(`queued ${rel} is unparseable: ${String((e as Error)?.message ?? e)}`);
    }
    if (typeof (parsed as { status?: unknown } | null)?.status !== "string") throw new Error(`queued ${rel} is not a feedback entry`);
    records.set(rel, parsed as QueuedFeedbackRecord);
  }
  return records;
}

/** W1-T5627: the queued record's decision fields over the checkout's entry — what the entry reads as until it lands. */
export function overlayQueuedFeedback<E extends { id: string; status: string }>(entry: E, queued: ReadonlyMap<string, QueuedFeedbackRecord>): E | (E & { landing: "queued" }) {
  const record = queued.get(`${FEEDBACK_REL_DIR}/${entry.id}.yaml`);
  if (!record) return entry;
  const answeredBy = record.answered_by === undefined ? {} : { answered_by: record.answered_by as string | null };
  return { ...entry, status: record.status as E["status"], ...answeredBy, landing: "queued" };
}

/** W1-T5730: the one overlay every feedback reader applies, queue-only records appended as `landing: "queued"`; throws on an unreadable queue. */
export function overlayQueuedFeedbackEntries<E extends { id: string; status: string }>(entries: readonly E[], stateRoot: string): Array<E | (E & { landing: "queued" })> {
  const queued = readQueuedFeedbackRecords(stateRoot);
  const listed = new Set(entries.map((entry) => `${FEEDBACK_REL_DIR}/${entry.id}.yaml`));
  const queueOnly = [...queued].filter(([rel]) => !listed.has(rel)).map(([, record]) => ({ ...record, landing: "queued" }) as unknown as E & { landing: "queued" });
  return [...entries.map((entry) => overlayQueuedFeedback(entry, queued)), ...queueOnly];
}

function isReviewFollowUpPath(rel: string): boolean {
  return rel.startsWith(`${FEEDBACK_REL_DIR}/review-follow-up-`);
}

function boundReviewFollowUp(stateRoot: string | undefined, rel: string): boolean {
  if (stateRoot === undefined || !isReviewFollowUpPath(rel)) return false;
  const bytes = readFileIfExists(join(feedbackPendingRoot(stateRoot), rel));
  return bytes !== undefined && typeof reviewFollowUpRoute(bytes) === "string";
}

function reviewFollowUpRoute(bytes: string): string | null | undefined {
  try {
    const route: unknown = parseYaml(bytes)?.review_follow_up_repository;
    return route === null || typeof route === "string" ? route : undefined;
  } catch {
    return undefined; // Unreadable provenance leaves the entry pending for recovery.
  }
}

/** The fields `setFeedbackStatus` writes. Every other field is the note itself. */
const FEEDBACK_STATUS_FIELDS: ReadonlySet<string> = new Set(["status", "proposal_pr", "summary", "answered_by", "settled_reason", "draft_outcome"]);

/** Whether main's record and a queued one are the same note, differing at most in {@link FEEDBACK_STATUS_FIELDS}. */
function sameFollowUpNote(onMain: string | undefined, queued: string): boolean {
  if (onMain === undefined) return false;
  if (onMain === queued) return true;
  try {
    const [main, mine] = [onMain, queued].map((bytes) => {
      const record: unknown = parseYaml(bytes);
      if (typeof record !== "object" || record === null || typeof (record as { raw?: unknown }).raw !== "string") return undefined;
      return JSON.stringify(Object.entries(record).filter(([field]) => !FEEDBACK_STATUS_FIELDS.has(field)).sort(([a], [b]) => a < b ? -1 : 1));
    });
    return main !== undefined && main === mine;
  } catch {
    return false; // An unreadable record proves nothing, so the entry stays pending.
  }
}

function privateFeedbackConfigured(root: string, opts: LandPendingOpts, repository: string): boolean {
  const named = planDestinationRepository(opts.privateFeedbackStateDir);
  return named.outcome === "named" && named.checkoutDir === root && planDestinationCheckoutPresent(root) &&
    named.kinds.includes("feedback") && repoKey(named).toLowerCase() === repository.toLowerCase() &&
    opts.targetRepository !== undefined && repoKey(opts.targetRepository).toLowerCase() === repository.toLowerCase();
}

function* privateFeedbackRefusal(net: LandingNet, root: string, opts: LandPendingOpts, repository: string): Generator<LandingAsk, string | undefined, AskReply> {
  if (!privateFeedbackConfigured(root, opts, repository)) return "the bound private feedback destination is not eligible for this sweep";
  // Verify both directions: an origin can have a different push URL, or more than one.
  try {
    for (const args of [["remote", "get-url", "--all", "origin"], ["remote", "get-url", "--push", "--all", "origin"]]) {
      const url = (yield* net.git(args)).trim();
      const match = /^(?:(?:https:\/\/|ssh:\/\/git@)github\.com\/|git@github\.com:)([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(url);
      if (match?.[1].toLowerCase() !== repository.toLowerCase()) return "the checkout origin does not match the bound private feedback repository";
    }
    if ((yield* net.gh(["api", `repos/${repository}`, "--jq", ".private"], { fresh: true })).trim() === "true") {
      return privateFeedbackConfigured(root, opts, repository) ? undefined : "the bound private feedback destination is no longer eligible";
    }
  } catch (error) {
    // The transport error can contain the private repository name or remote URL.
    const code = (error as { code?: unknown } | null)?.code;
    return typeof code === "number"
      ? `the bound feedback repository's privacy check failed (exit ${code})`
      : "the bound feedback repository's privacy check did not complete";
  }
  return "the bound feedback repository could not be verified private";
}

function queuedFeedbackSources(stateRoot: string | undefined, scope?: ReadonlySet<string>): Array<[string, string]> {
  return stateRoot === undefined ? [] : [
    ...queuedFeedbackLandings(stateRoot).filter((rel) => scope === undefined || scope.has(rel)),
    ...queuedReviewFindings(stateRoot).filter((rel) => scope?.has(rel)), // never without a scope: that pass is the public one
  ].map((rel) => [rel, join(feedbackPendingRoot(stateRoot), rel)]);
}

/** W1-T16839: what {@link followOriginMain} did. Absent when the checkout already sat at origin/main. */
export type CheckoutFollow = { moved: true; from: string; to: string } | { moved: false; reason: string };

/**
 * W1-T16839: move the checkout to the fetched origin/main only when it is on main, has no change to a tracked file,
 * and its HEAD is an ancestor of origin/main; otherwise leave it and say why. Untracked files do not hold it (a
 * pending capture is one), and git refuses a fast-forward that would overwrite one, so none is ever lost.
 */
function* followOriginMain(net: LandingNet): Generator<LandingAsk, CheckoutFollow | undefined, AskReply> {
  let branch: string;
  try {
    branch = (yield* net.git(["symbolic-ref", "--quiet", "--short", "HEAD"])).trim();
  } catch {
    return { moved: false, reason: "the checkout's HEAD is detached, not on main" };
  }
  if (branch !== "main") return { moved: false, reason: `the checkout is on ${branch}, not main` };
  try {
    if ((yield* net.git(["status", "--porcelain", "--untracked-files=no"])).trim() !== "") {
      return { moved: false, reason: "the checkout has uncommitted changes to tracked files" };
    }
    const from = (yield* net.git(["rev-parse", "HEAD"])).trim();
    const to = (yield* net.git(["rev-parse", "origin/main"])).trim();
    if (from === to) return undefined;
    try {
      yield* net.git(["merge-base", "--is-ancestor", from, to]);
    } catch {
      return { moved: false, reason: "the checkout's main is not a fast-forward of origin/main" };
    }
    yield* net.git(["merge", "--ff-only", "--quiet", to]);
    return { moved: true, from, to };
  } catch (e) {
    return { moved: false, reason: `git refused to move the checkout: ${firstLine(e)}` };
  }
}

function firstLine(e: unknown): string {
  return String((e as Error)?.message ?? e).split("\n").find((line) => line.trim() !== "")?.trim() ?? "unknown error";
}

/** Drop a landed queued record only once the served checkout holds the upstream bytes. */
function* acknowledgeLandedFeedbackQueue(
  root: string, net: LandingNet, sources: Array<[string, string]>, reviewBytes: ReadonlyMap<string, string>, setAside: FeedbackRefusal[],
  stillEligible: (rel: string) => boolean,
): Generator<LandingAsk, number, AskReply> {
  let keptForCheckout = 0;
  for (const [rel, abs] of sources) {
    const snapshot = reviewBytes.get(rel);
    const stillCurrent = () => stillEligible(rel) && (snapshot === undefined || readFileIfExists(abs) === snapshot);
    try {
      if (!stillCurrent()) continue;
      if (REVIEW_FINDINGS_FILE.test(rel)) {
        if ((yield* net.git(["rev-parse", `origin/main:${rel}`])).trim() === (yield* net.git(["hash-object", abs])).trim()) unlinkSync(abs);
        continue;
      }
      const legacyOnMain = snapshot !== undefined && reviewFollowUpRoute(snapshot) === undefined ? yield* blobAt(net, "origin/main", rel) : null;
      if (legacyOnMain !== null && (legacyOnMain === snapshot || !sameFollowUpNote(legacyOnMain, snapshot!))) {
        if (legacyOnMain === snapshot &&
            readFileIfExists(join(root, rel)) === snapshot && stillCurrent()) {
          unlinkSync(abs);
          rmSync(basisPath(abs), { force: true });
        }
        continue;
      }
      const moved = yield* movedSinceDecided(net, rel, abs);
      if (moved !== undefined) {
        if (!stillCurrent()) continue;
        // W1-T17973: kept for a person under a name the queue does not list; readers stop showing it over main's record.
        renameSync(abs, `${abs}.superseded`);
        rmSync(basisPath(abs), { force: true });
        setAside.push({ path: rel, reason: moved });
        continue;
      }
      const remoteSha = (yield* net.git(["rev-parse", `origin/main:${rel}`])).trim();
      const decision = yield* decideFeedbackStage(net, remoteSha, snapshot ?? readFileSync(abs, "utf8"));
      if (decision.kind === "take-local") continue;
      if (decision.kind === "refuse") {
        if ((yield* landedAndMovedPast(net, root, rel, abs, remoteSha)) && stillCurrent()) unlinkSync(abs);
        continue;
      }
      keptForCheckout++;
      if ((yield* net.git(["hash-object", join(root, rel)])).trim() !== remoteSha || !stillCurrent()) continue;
      unlinkSync(abs);
      rmSync(basisPath(abs), { force: true });
      keptForCheckout--;
    } catch {
      // Unproved upstream or checkout bytes never authorize discarding the queued record.
    }
  }
  return keptForCheckout;
}

function ciLearningPendingRoot(stateRoot: string): string {
  return join(stateRoot, CI_LEARNING_PENDING_REL_DIR);
}

function ciLearningPendingRelPaths(stateRoot: string, shardRelDir: string): string[] {
  return listRelFiles(ciLearningPendingRoot(stateRoot), shardRelDir).sort();
}

function ciLearningPendingAbsPath(stateRoot: string, relPath: string): string {
  return join(ciLearningPendingRoot(stateRoot), relPath);
}

function ciLearningOriginRead(contents: string, label: string): { ok: true; origin?: string } | { ok: false; reason: string } {
  try {
    const origin = loadPlanFromYaml(contents, label).tasks[0]?.origin;
    return { ok: true, origin: typeof origin === "string" && origin.length > 0 ? origin : undefined };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message ?? e) };
  }
}

function ciLearningFiledShardRead(
  relPath: string,
  contents: string,
): { ok: true; filed?: CiLearningFiledShard } | { ok: false; reason: string } {
  try {
    const task = loadPlanFromYaml(contents, `pending-ci-learning:${relPath}`).tasks[0];
    if (typeof task?.id !== "string" || typeof task.origin !== "string") return { ok: true };
    return { ok: true, filed: { relPath, taskId: task.id, findingId: task.origin } };
  } catch (e) {
    return { ok: false, reason: String((e as Error)?.message ?? e) };
  }
}

/** Findings fetched origin/main carries (W1-T4190): the checkout lags main, so nothing else holds a merged one. */
export function ciLearningMergedOrigins(checkoutRoot: string, git: GitExec = defaultGit(checkoutRoot)): string[] {
  try {
    return [...ciLearningMainOrigins(ciLearningShardRelDir(checkoutRoot), git)].sort();
  } catch (e) {
    console.error(`ci-learning: origin/main's filed origins are unreadable, so only the plan and queue hold findings: ${String((e as Error)?.message ?? e)}`);
    return [];
  }
}

export async function ciLearningMergedOriginsAsync(checkoutRoot: string, gitAsync: GitExecAsync = defaultGitAsync(checkoutRoot)): Promise<string[]> {
  try {
    return [...ciLearningOriginsOf(await gitAsync(ciLearningMainOriginsArgs(ciLearningShardRelDir(checkoutRoot))))].sort();
  } catch (e) {
    console.error(`ci-learning: origin/main's filed origins are unreadable, so only the plan and queue hold findings: ${String((e as Error)?.message ?? e)}`);
    return [];
  }
}

/** Every CI-learning finding already staged outside the checkout and awaiting its landing PR. */
export function ciLearningPendingOrigins(stateRoot: string, checkoutRoot: string): string[] {
  const origins = new Set<string>();
  for (const relPath of ciLearningPendingRelPaths(stateRoot, ciLearningShardRelDir(checkoutRoot))) {
    const read = ciLearningOriginRead(
      readFileSync(ciLearningPendingAbsPath(stateRoot, relPath), "utf8"),
      `pending-ci-learning:${relPath}`,
    );
    if (read.ok && read.origin) origins.add(read.origin);
  }
  return [...origins].sort();
}

export function ciLearningShardRelPath(draft: CiLearningShardDraft, taskId: string, shardRelDir: string): string {
  const stem = kebabSlug(draft.title, CI_LEARNING_SLUG_MAX).replace(/-+$/, "");
  return `${shardRelDir}/${taskId}${stem ? `-${stem}` : ""}.yaml`;
}

function readPendingCiLearningInputs(stateRoot: string, shardRelDir: string): LandContentInput[] {
  return ciLearningPendingRelPaths(stateRoot, shardRelDir).map((relPath) => ({
    relPath,
    content: readFileSync(ciLearningPendingAbsPath(stateRoot, relPath), "utf8"),
  }));
}

const ciLearningMainOriginsArgs = (shardRelDir: string): string[] => [
  "grep",
  "--no-color",
  "-h",
  "-E",
  "^[[:space:]]*origin:[[:space:]]*[^#]+",
  "origin/main",
  "--",
  shardRelDir,
];

function ciLearningMainOrigins(shardRelDir: string, git: GitExec): Set<string> {
  return ciLearningOriginsOf(git(ciLearningMainOriginsArgs(shardRelDir)));
}

function* ciLearningMainOriginsSteps(shardRelDir: string, net: LandingNet): Generator<LandingAsk, Set<string>, AskReply> {
  return ciLearningOriginsOf(yield* net.git(ciLearningMainOriginsArgs(shardRelDir)));
}

function ciLearningOriginsOf(output: string): Set<string> {
  const origins = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const raw = line.replace(/^[ \t]*origin:[ \t]*/, "").trim();
    const origin = raw.replace(/\\"/g, '"').replace(/^(['"])(.*)\1$/, "$2").trim();
    if (origin) origins.add(origin);
  }
  return origins;
}

/** W1-T9755: drop queued shards main holds, by origin or bytes, in two driver-awaited asks; a failed read keeps all. */
function* acknowledgeMergedCiLearningShardsSteps(
  stateRoot: string,
  shardRelDir: string,
  net: LandingNet,
  mainOrigins: Set<string>,
): Generator<LandingAsk, void, AskReply> {
  const byBytes: string[] = [];
  for (const relPath of ciLearningPendingRelPaths(stateRoot, shardRelDir)) {
    const queuedPath = ciLearningPendingAbsPath(stateRoot, relPath);
    const parsed = ciLearningOriginRead(readFileSync(queuedPath, "utf8"), `pending-ci-learning:${relPath}`);
    if (parsed.ok && parsed.origin && mainOrigins.has(parsed.origin)) unlinkSync(queuedPath);
    else byBytes.push(relPath);
  }
  if (byBytes.length === 0) return;
  const onMain = lsTreeBlobs(yield* net.git(["ls-tree", "-z", "origin/main", "--", ...byBytes]));
  const listed = byBytes.filter((relPath) => onMain.has(relPath));
  if (listed.length === 0) return;
  const local = (yield* net.git(["hash-object", "--", ...listed.map((relPath) => ciLearningPendingAbsPath(stateRoot, relPath))])).trim().split("\n");
  listed.forEach((relPath, at) => {
    if (local[at]?.trim() === onMain.get(relPath)) unlinkSync(ciLearningPendingAbsPath(stateRoot, relPath));
  });
}

export interface LandCiLearningShardsOptions extends LandFeedbackOpts {
  /** Daemon state root; staged shards live under `state/ci-learning-pending`, never the checkout. */
  stateRoot: string;
  /** Use task-id-reservation.ts, never `max(id)+1`; reserve against the actual landing branch,
   *  not the command's starting branch, so the isolated PR matches its holder claim. */
  mintTaskId: (filingBranch: string) => string;
  /** Every `origin:` the plan ALREADY holds. */
  planOrigins: readonly string[];
  /** Ops-catalog origins, held too; default none. */
  opsOrigins?: readonly string[];
  /** Inject measurement-cadence.ts's `ciLearningShardYaml` via run-task.ts to avoid the cycle
   *  documented on {@link CiLearningShardDraft}; both scheduled and tested paths use it. */
  renderShard: (draft: CiLearningShardDraft, taskId: string) => string;
  /** Parse/lint before staging: inject measurement-cadence.ts's `ciLearningRecordVerdict`
   *  for the same cycle reason as `renderShard`. */
  recordVerdict: (contents: string, label: string) => { ok: boolean; reason: string };
}

export type CiLearningShardLander = (
  drafts: readonly CiLearningShardDraft[],
  checkoutRoot: string,
  deps: LandCiLearningShardsOptions,
) => CiLearningFilingResult | Promise<CiLearningFilingResult>;

/** Stage CI-learning shards in daemon state, then land that durable queue via a gated PR; the daemon awaits the Async form (W1-T5965). */
export function landCiLearningShards(
  drafts: readonly CiLearningShardDraft[],
  checkoutRoot: string,
  deps: LandCiLearningShardsOptions,
): CiLearningFilingResult {
  const git = newGitMeter("sync");
  return driveLanding(ciLearningLandingSteps(drafts, checkoutRoot, deps, git), syncPreflightOf(checkoutRoot, deps), git);
}

export interface LandCiLearningShardsAsyncOptions extends Omit<LandCiLearningShardsOptions, "planPrPreflight"> {
  planPrPreflight?: PlanPrPreflightAsyncFn;
  mintTaskIdAsync?: (filingBranch: string) => Promise<string>;
}

export async function landCiLearningShardsAsync(
  drafts: readonly CiLearningShardDraft[],
  checkoutRoot: string,
  deps: LandCiLearningShardsAsyncOptions,
): Promise<CiLearningFilingResult> {
  const { planPrPreflight, ...landOpts } = deps;
  const preflight = planPrPreflight ?? ((sha, pr) => planPrPreflightAtCommitAsync(checkoutRoot, sha, pr, { log: deps.log }));
  const git = newGitMeter("async");
  return driveLandingAsync(ciLearningLandingSteps(drafts, checkoutRoot, { ...landOpts, ...asyncSeamsOf(checkoutRoot, landOpts) }, git), preflight, git);
}

function* ciLearningLandingSteps(
  drafts: readonly CiLearningShardDraft[],
  checkoutRoot: string,
  deps: Omit<LandCiLearningShardsOptions, "planPrPreflight"> & {
    gitAsync?: GitExecAsync;
    ghAsync?: GhExecAsync;
    mintTaskIdAsync?: (filingBranch: string) => Promise<string>;
  },
  meter: LandingGitMeter,
): PreflightSteps<CiLearningFilingResult> {
  const gitExec = deps.git ?? defaultGit(checkoutRoot);
  const net = landingNet(gitExec, deps.gh ?? defaultGh(), deps);
  const kind = yield* ciLearningLandingKindSteps(checkoutRoot, deps, net);
  const shardRelDir = ciLearningShardRelDir(checkoutRoot);
  const held = new Set([...deps.planOrigins, ...(deps.opsOrigins ?? []), ...ciLearningPendingOrigins(deps.stateRoot, checkoutRoot)]);
  const skipped: string[] = [];
  const refused: { findingId: string; reason: string }[] = [];

  let mainOrigins: Set<string> | undefined;
  try {
    yield* net.git(["fetch", "origin", "--quiet"]);
    mainOrigins = yield* ciLearningMainOriginsSteps(shardRelDir, net);
    yield* acknowledgeMergedCiLearningShardsSteps(deps.stateRoot, shardRelDir, net, mainOrigins);
  } catch {
    // Fetch/ack failure must not discard staged bytes or prevent a new durable staging write.
  }
  try {
    mainOrigins ??= yield* ciLearningMainOriginsSteps(shardRelDir, net);
  } catch (e) {
    console.error(`ci-learning: origin/main's filed origins are unreadable, so only the plan and queue hold findings: ${String((e as Error)?.message ?? e)}`);
  }
  for (const origin of mainOrigins ?? []) held.add(origin);

  for (const draft of drafts) {
    if (held.has(draft.findingId)) {
      skipped.push(draft.findingId);
      continue;
    }
    const taskId = (yield {
      run: () => deps.mintTaskId(kind.branch),
      runAsync: () => (deps.mintTaskIdAsync ? deps.mintTaskIdAsync(kind.branch) : Promise.resolve().then(() => deps.mintTaskId(kind.branch))),
    }) as string;
    const content = deps.renderShard(draft, taskId);
    const verdict = deps.recordVerdict(content, `ci-learning:${taskId}`);
    if (!verdict.ok) {
      refused.push({ findingId: draft.findingId, reason: verdict.reason });
      continue;
    }
    const relPath = ciLearningShardRelPath(draft, taskId, shardRelDir);
    const absPath = ciLearningPendingAbsPath(deps.stateRoot, relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
    held.add(draft.findingId);
  }

  const inputs = readPendingCiLearningInputs(deps.stateRoot, shardRelDir);
  if (inputs.length === 0) return { filed: [], skipped, refused };

  const landing = yield* landContentSteps(checkoutRoot, kind, inputs, deps);
  try {
    yield* acknowledgeMergedCiLearningShardsSteps(deps.stateRoot, shardRelDir, net, yield* ciLearningMainOriginsSteps(shardRelDir, net));
  } catch {
    // Best-effort acknowledgement only; pending bytes remain retryable.
  }
  const carryRefused = landing.refused?.length ? { carryRefused: landing.refused } : {};
  if (!landing.landed || landing.error) return { filed: [], skipped, refused, ...carryRefused, git: meter, ...(landing.error ? { error: landing.error } : {}) };

  const landed = new Set(landing.files);
  const filed = inputs
    .filter((input) => landed.has(input.relPath))
    .map((input) => ciLearningFiledShardRead(input.relPath, input.content))
    .filter((read): read is { ok: true; filed: CiLearningFiledShard } => read.ok && read.filed !== undefined)
    .map((read) => read.filed);
  return { filed, skipped, refused, ...carryRefused, git: meter };
}

/** The URL of the currently-open landing PR for this identity, if any — best-effort,
 *  `undefined` on any `gh` failure, same as "no PR yet". Also used by `rmd triage`'s exit-2 branch
 *  to name the pending PR instead of a misleading "no such feedback entry" (W1-T243 claim 4). */
export function findPendingLandingPr(
  opts: { gh?: GhExec; branch?: string; identity?: LandingIdentity; targetRepository?: LandingRepository } = {},
): string | undefined {
  const gh = opts.gh ?? defaultGh();
  const identity = opts.identity ?? landingIdentity({ targetRepository: opts.targetRepository });
  const branch = opts.branch ?? identity.prHead;
  const repoArgs = landingRepoArgs(opts.targetRepository ? { targetRepository: opts.targetRepository } : identity);
  try {
    return pendingLandingPrOf(gh(pendingLandingPrArgs(branch, repoArgs)));
  } catch {
    return undefined;
  }
}

const pendingLandingPrArgs = (branch: string, repoArgs: string[]): string[] => [
  "pr",
  "list",
  "--head",
  branch,
  "--state",
  "open",
  "--json",
  "url",
  ...repoArgs,
];
const pendingLandingPrOf = (listing: string): string | undefined => (JSON.parse(listing) as Array<{ url: string }>)[0]?.url;

/** {@link findPendingLandingPr}'s lookup for the landing generator: the same listing, yielded as a network ask. */
function* findPendingLandingPrSteps(net: LandingNet, identity: LandingIdentity): Generator<LandingAsk, string | undefined, AskReply> {
  try {
    return pendingLandingPrOf(yield* net.gh(pendingLandingPrArgs(identity.prHead, landingRepoArgs(identity))));
  } catch {
    // Deliberate, as in findPendingLandingPr: an unreadable listing reads as "no PR yet", and the caller opens one.
    return undefined;
  }
}

/** W1-T12199: one machine-filed edit of a task file that origin/main holds, with the criterion its landing PR states. */
export interface TaskFileInput {
  relPath: string;
  content: string;
  claim: string;
  proof: string;
  /** W1-T12222: a new task file from a checkout that files only task files; main need not hold the path. */
  newFile?: true;
  /** Files with the same group key must be staged and published together. */
  atomicGroup?: string;
  /**
   * W1-T16453: the blob of `relPath` the caller built this edit from (null for a new file). Staging refuses the edit when
   * origin/main holds another blob there. Absent, staging reads main's blob as the edit's base.
   */
  baseBlob?: string | null;
}

export interface TaskFileRefusal {
  path: string;
  reason: string;
  failures?: PlanPrPreflightResult["failures"];
  /** Set with `failures`: the origin/main the file was tested on, and whether main alone has the same red. */
  mainSha?: string;
  mainRed?: boolean;
  mainRedProbeError?: string;
  timedOut?: true;
  reserved_id?: string;
  id_release?: SetAsideIdRelease["id_release"];
  /** W1-T13169: why the id was not released, when that cause is not the outcome alone. */
  id_release_detail?: string;
  /** W1-T13987: the record's own rules that refused these bytes, so a producer that re-drafts reads what to change. */
  rules?: string[];
  /** W1-T13987: set when the refusal came from memory, with the time the preflight first refused these bytes. */
  remembered_at?: string;
}

export interface TaskFilesLandingResult {
  /** The open landing PR: the one this call opened, or the one that seals the branch. */
  prUrl?: string;
  /** Staged paths the open landing PR carries. */
  landed: string[];
  /** Staged paths no open PR carries; a later call lands them. */
  waiting: string[];
  /** Inputs this call did not stage. */
  refused: TaskFileRefusal[];
  /** Staged files this call moved out of the queue, each with its cause. */
  setAside: TaskFileRefusal[];
  pushed: boolean;
  error?: string;
}

export interface LandTaskFilesOpts extends LandFeedbackAsyncOpts {
  /** Identity already computed by the caller that reserves ids for this landing. */
  identity?: LandingIdentity;
  /** Daemon state root; files wait under `state/task-files-landing-pending`, never in the checkout. */
  stateRoot: string;
  /** Stage the inputs and stop, so one later call lands every staged file as one batch. */
  stageOnly?: boolean;
  /** The lane the preflight rows name; defaults to the landing's own. */
  lane?: string;
  /** The target is a plan destination even when the host switch does not name it. */
  targetIsPlanDestination?: boolean;
  /**
   * W1-T13169: git in the repository that holds `refs/rmd-id`, the public repository. A set-aside or a staging
   * refusal reads and releases a reservation only there. Absent, the landing uses its own git, which holds the
   * reservations only when the landing target is the public repository; a landing into the plan destination
   * with none releases nothing and says why.
   */
  reservationGitAsync?: GitExecAsync;
  /** W1-T13210: the clock a waiting row's pull-request age is read from; the system clock when absent. */
  clock?: Clock;
  /** W1-T14748: tell the operator, once per pull request head, that the destination gate's findings cannot be read. */
  escalateGateFindingsUnread?: (unread: { prUrl: string; headSha: string; reason: string; files: string[] }) => Promise<string | null>;
}

interface StagedTaskFileMeta {
  /** Null for a new file: main held no blob at the path when it was staged. */
  baseBlob: string | null;
  claim: string;
  proof: string;
  prUrl?: string;
  /** W1-T12212: the `<owner>/<name>` it was staged for. A file staged before W1-T12212 names none. */
  repository?: string;
  atomicPaths?: readonly string[];
}

interface StagedTaskFile extends StagedTaskFileMeta {
  relPath: string;
  abs: string;
}

const TASK_FILE_META_SUFFIX = ".meta.json";
const taskFilesPendingRoot = (stateRoot: string): string => join(stateRoot, TASK_FILES_PENDING_REL_DIR);
const taskFilesRefusedRoot = (stateRoot: string): string => join(stateRoot, TASK_FILES_REFUSED_REL_DIR);

function removeLandedTaskFile(file: StagedTaskFile): void {
  rmSync(file.abs, { force: true });
  rmSync(`${file.abs}${TASK_FILE_META_SUFFIX}`, { force: true });
}

function readStagedTaskFiles(stateRoot: string): StagedTaskFile[] {
  const root = taskFilesPendingRoot(stateRoot);
  const staged: StagedTaskFile[] = [];
  for (const relPath of listRelFiles(root, ".").map((rel) => rel.slice(2)).sort()) {
    if (relPath.endsWith(TASK_FILE_META_SUFFIX) || relPath.endsWith(".tmp") || relPath.startsWith(".atomic-tmp-")) continue;
    const abs = join(root, relPath);
    try {
      const meta = JSON.parse(readFileSync(`${abs}${TASK_FILE_META_SUFFIX}`, "utf8")) as StagedTaskFileMeta;
      const path = relPath.startsWith(".atomic-") ? relPath.slice(relPath.indexOf("/") + 1) : relPath;
      staged.push({ ...meta, relPath: path, abs });
    } catch {
      // A file with no readable record has no base to check, so it never joins a batch; it stays for a person to read.
    }
  }
  return staged;
}

/** W1-T12222: the branch {@link landTaskFilesAsync} pushes for this target, the holder of an id a new task file takes. */
export async function taskFilesLandingBranchAsync(targetRepository: LandingRepository): Promise<string> {
  return landingIdentity({ family: "task-files", targetRepository, sourceRepository: await sourceRepositoryFromCwdAsync() }).branch;
}

/** W1-T12199: every edit that waits under `stateRoot`, and the landing PR that carries it once one does. */
export function stagedTaskFiles(stateRoot: string): Array<{ relPath: string; prUrl?: string }> {
  return readStagedTaskFiles(stateRoot).map(({ relPath, prUrl }) => ({ relPath, ...(prUrl ? { prUrl } : {}) }));
}

/** W1-T17987: the task id each waiting file names, so no lane gives back an id a file in the queue still needs. */
export function stagedTaskFileIds(stateRoot: string): string[] {
  return idsOfStagedFiles(readStagedTaskFiles(stateRoot));
}
const idsOfStagedFiles = (files: readonly StagedTaskFile[]): string[] =>
  files.flatMap(({ abs }) => (existsSync(abs) ? taskIdOfTaskFileText(readFileSync(abs, "utf8")) : undefined) ?? []);

/**
 * W1-T12222: the `origin:` each waiting task file records. A file that waits for the landing PR holds its
 * finding though no plan holds it yet, so a gardener that looks for a finding already filed reads these too.
 * A file with no origin line holds no finding and is left out.
 */
export function stagedTaskFileOrigins(stateRoot: string): Array<{ relPath: string; origin: string }> {
  const held: Array<{ relPath: string; origin: string }> = [];
  for (const file of readStagedTaskFiles(stateRoot)) {
    if (!existsSync(file.abs)) continue;
    const origin = taskFileOrigin(readFileSync(file.abs, "utf8"));
    if (origin !== "") held.push({ relPath: file.relPath, origin });
  }
  return held;
}

/** W1-T17902: each waiting task file with its text, for a lane that compares a new record with the ones not yet on main. */
export function stagedTaskFileTexts(stateRoot: string): Array<{ relPath: string; origin: string; text: string; prUrl?: string }> {
  return readStagedTaskFiles(stateRoot).flatMap(({ relPath, abs, prUrl }) => {
    const text = readFileIfExists(abs);
    return text === undefined ? [] : [{ relPath, origin: taskFileOrigin(text), text, ...(prUrl ? { prUrl } : {}) }];
  });
}

/** W1-T17902: each task file a landing set aside whose origin starts with `prefix`, and the reason it was set aside. */
export function setAsideTaskFiles(stateRoot: string, prefix: string): Array<{ relPath: string; origin: string; reason: string }> {
  const root = taskFilesRefusedRoot(stateRoot);
  return listRelFiles(root, ".").filter((rel) => /\.ya?ml$/.test(rel)).flatMap((rel) => {
    const origin = taskFileOrigin(readFileIfExists(join(root, rel)) ?? "");
    if (!origin.startsWith(prefix)) return [];
    const meta = readFileIfExists(join(root, `${rel}${TASK_FILE_META_SUFFIX}`));
    const reason = meta === undefined ? "the landing set it aside and recorded no cause" : String((JSON.parse(meta) as { reason?: unknown }).reason);
    return [{ relPath: rel.slice(2), origin, reason }];
  });
}

/** The record a parked-PR rebuild files, or undefined for any other task file. */
function rebuildRecordOf(text: string): { rationale: string; needs_input?: { source_pr?: unknown; asked_at?: unknown } } | undefined {
  if (!/^\s*rationale:/m.test(text) || !text.includes("REBUILD of ")) return undefined;
  const records = parseDocument(text).toJSON() as unknown;
  const record = (Array.isArray(records) ? records[0] : undefined) as { rationale?: unknown } | undefined;
  return typeof record?.rationale === "string" && record.rationale.startsWith("REBUILD of ") ? record as { rationale: string } : undefined;
}

/**
 * W1-T17803: the pull request a held rebuild was filed to replace, from the record the parked-PR remedy writes. A held
 * follow-up names a pull request too, but it carries the criteria that pull request left out, so its merge answers nothing.
 */
export function rebuiltPrOfTaskFileText(text: string): string | undefined {
  const source = rebuildRecordOf(text)?.needs_input?.source_pr;
  return typeof source === "string" ? source : undefined;
}

/** W1-T17875: a task whose merge after `sinceMs` leaves a queued task file with nothing to ask. */
export interface TaskFileSubject { taskId: string; sinceMs: number }

function subjectOf(taskId: string | undefined, since: unknown): TaskFileSubject | undefined {
  const sinceMs = typeof since === "string" ? Date.parse(since) : NaN;
  return taskId === undefined || !/^[A-Z][A-Z0-9]*-T\d+[A-Za-z]?$/.test(taskId) || Number.isNaN(sinceMs) ? undefined : { taskId, sinceMs };
}

/** W1-T17875: the task a held rebuild rebuilds, and when it was filed. A rebuild of a plan filing names no task. */
export function rebuiltTaskOfTaskFileText(text: string): TaskFileSubject | undefined {
  const record = rebuildRecordOf(text);
  return subjectOf(/^REBUILD of (?!the plan filing )([^,\s]+),/.exec(record?.rationale ?? "")?.[1], record?.needs_input?.asked_at);
}

/**
 * W1-T17875: the task whose refusal the staged edit records, and when the newest note was written. Undefined when the edit
 * changes anything but comments, or when its new notes name more than one task: such an edit says more than the refusal.
 */
export function refusalNotedInTaskFileText(text: string, base: string): TaskFileSubject | undefined {
  if (!text.includes("refusal-amendment (")) return undefined;
  const held = new Set(base.split("\n"));
  const notes = text.split("\n").filter((line) => !held.has(line))
    .flatMap((line) => [...line.matchAll(/^\s*#.*?refusal-amendment \(([^,\s]+), run .*?, (\d{4}-\d\d-\d\dT[^)\s]+)\):/g)]);
  if (notes.length === 0 || new Set(notes.map((note) => note[1])).size > 1) return undefined;
  if (!isDeepStrictEqual(parseYaml(text), parseYaml(base))) return undefined;
  return subjectOf(notes[0]![1], notes.map((note) => note[2]!).sort().at(-1));
}

/** W1-T12222: the `origin:` line of a task file's text, unquoted; empty when it has none. */
export function taskFileOrigin(text: string): string {
  const raw = /^\s*(?:-\s+)?origin:[ \t]*(.*?)[ \t]*$/m.exec(text)?.[1] ?? "";
  return /^".*"$/.test(raw) ? raw.slice(1, -1).replace(/\\(["\\])/g, "$1") : /^'.*'$/.test(raw) ? raw.slice(1, -1) : raw;
}

function writeStagedTaskFile(abs: string, content: string | undefined, meta: StagedTaskFileMeta): void {
  mkdirSync(dirname(abs), { recursive: true });
  const put = (path: string, bytes: string): void => {
    writeFileSync(`${path}.${process.pid}.tmp`, bytes, "utf8");
    renameSync(`${path}.${process.pid}.tmp`, path);
  };
  put(`${abs}${TASK_FILE_META_SUFFIX}`, `${JSON.stringify(meta)}\n`);
  if (content !== undefined) put(abs, content);
}

function taskFilesCommitMessage(paths: string[]): string {
  return [
    TASK_FILES_LANDING_PR_TITLE,
    "",
    "Plan-only: each file is a machine-filed edit of a task file that main already holds.",
    "An open pull request is rebuilt from the waiting edits on current main when its head is red,",
    "conflicts with main, or stays without checks past the landing's observed wait bound.",
    "",
    ...paths.map((f) => `- ${f}`),
  ].join("\n");
}

function taskFilesPrBody(files: ReadonlyArray<Pick<StagedTaskFile, "claim" | "proof">>): string {
  return [
    `Lands ${files.length} machine-filed edit(s) of task files in one pull request (W1-T12199).`,
    "",
    "The landing rebuilds this pull request from the waiting edits on current main if its head is red,",
    "conflicts with main, or stays without checks past the landing's observed wait bound. A later edit",
    "waits in the state directory for the next landing pull request or rebuild.",
    "",
    "## Acceptance",
    ...files.map((f) => `- ${f.claim} | ${f.proof}`),
  ].join("\n");
}

/** W1-T13210: the open landing pull request as the seal lists it: its head, its mergeability and its checks. */
interface OpenLandingPr {
  url: string;
  headRefOid?: string;
  mergeable?: string;
  createdAt?: string;
  /**
   * gh's export of the rollup: a CheckRun's startedAt is its runner start (zero time while queued); a StatusContext's
   * startedAt is its createdAt. No entry carries a creation time of its own, so registration comes from the head's runs.
   */
  statusCheckRollup?: Array<{ name?: string; context?: string; status?: string; conclusion?: string; state?: string; startedAt?: string; detailsUrl?: string }>;
}

/** W1-T13210: what the lane reads of an open landing pull request. "unread" when the listing did not report its checks. */
interface LandingPrChecks {
  checks: "conflicting" | "red" | "pending" | "green" | "none" | "unread";
  failing: string[];
  /** W1-T14748: the job URL of each failing check that reports one. */
  failingDetailsUrl?: Record<string, string>;
}

const sealListingArgs = (branch: string, repoArgs: string[]): string[] =>
  ["pr", "list", "--head", branch, "--state", "open", "--json", "url,headRefOid,mergeable,createdAt,statusCheckRollup", ...repoArgs];

/**
 * W1-T13210: judge a landing pull request's head in the shape of the sweep's checksStateFromRollup, which this module
 * cannot import (src/lib/sweep.ts imports it, and the cycle ceiling is zero): the latest attempt of each check by name,
 * the review left out, and the sweep's REQUIRED_CHECK_FAIL and REQUIRED_CHECK_OK sets. Every reported check counts, as
 * the sweep counts them when branch protection is unread. A conflicting head registers no checks, so mergeability is
 * read first.
 */
function landingPrChecks(pr: OpenLandingPr): LandingPrChecks {
  if (pr.mergeable === "CONFLICTING") return { checks: "conflicting", failing: [] };
  if (!Array.isArray(pr.statusCheckRollup)) return { checks: "unread", failing: [] };
  const latest = new Map<string, NonNullable<OpenLandingPr["statusCheckRollup"]>[number]>();
  for (const c of pr.statusCheckRollup) {
    const name = c.name ?? c.context ?? "";
    if (name === "remudero-review") continue;
    const prior = latest.get(name);
    if (prior === undefined || (c.startedAt ?? "") >= (prior.startedAt ?? "")) latest.set(name, c);
  }
  if (latest.size === 0) return { checks: "none", failing: [] };
  const stateOf = (c: { status?: string; conclusion?: string; state?: string }): string => (c.state ?? c.conclusion ?? c.status ?? "").toUpperCase();
  const fail = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]);
  const failing = [...latest].filter(([, c]) => fail.has(stateOf(c))).map(([name]) => name).sort();
  if (failing.length > 0) {
    const failingDetailsUrl = Object.fromEntries(failing.flatMap((name) => {
      const url = latest.get(name)?.detailsUrl;
      return url === undefined ? [] : [[name, url]];
    }));
    return { checks: "red", failing, failingDetailsUrl };
  }
  const ok = new Set(["SUCCESS", "SKIPPED", "NEUTRAL"]);
  return { checks: [...latest.values()].every((c) => ok.has(stateOf(c))) ? "green" : "pending", failing: [] };
}

/** Learn from this landing branch's checked heads. The lander creates each commit just before pushing it. */
function* landingCheckTiming(
  net: LandingNet, opts: LandTaskFilesOpts, branch: string, repository: string | undefined,
  pr: OpenLandingPr, checks: LandingPrChecks["checks"],
): Generator<LandingAsk, { status: "stalled" | "unread"; reason: string } | undefined, AskReply> {
  if (pr.headRefOid === undefined || checks === "unread" || checks === "conflicting") return undefined;
  const path = join(opts.stateRoot, TASK_FILES_CHECK_TIMING_REL_DIR, `${branch}.json`);
  try {
    const headMs = Number((yield* net.git(["show", "-s", "--format=%ct", pr.headRefOid])).trim()) * 1000;
    const now = (opts.clock ?? systemClock).now();
    if (!Number.isSafeInteger(headMs) || headMs <= 0 || headMs > now) return undefined;

    const history: { head?: string; slowestMs?: number } = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
    const slowest = history.slowestMs;
    if (slowest !== undefined && (!Number.isSafeInteger(slowest) || slowest < 0)) {
      throw new Error("the landing check latency stored on disk is invalid");
    }
    if (checks !== "none") {
      if (history.head === pr.headRefOid) return undefined; // Later attempts do not time the first check.
      // The rollup has no creation time for a check run, so a poll delay or daemon outage would widen the retained
      // bound if this poll were the sample. A workflow run's created_at is when its checks registered; a reported
      // startedAt (a status's creation, a check run's start) caps it. This poll stays the bound when GitHub reports neither.
      const reported = pr.statusCheckRollup!.filter((check) => (check.name ?? check.context) !== "remudero-review")
        .map((check) => Date.parse(check.startedAt ?? ""));
      if (repository !== undefined) {
        const listed = JSON.parse(yield* net.gh(["api", `repos/${repository}/actions/runs?head_sha=${pr.headRefOid}&per_page=100`])) as
          { workflow_runs?: Array<{ created_at?: string }> };
        if (!Array.isArray(listed.workflow_runs)) throw new Error("the head's workflow runs were not listed");
        reported.push(...listed.workflow_runs.map((run) => Date.parse(run.created_at ?? "")));
      }
      const registered = reported.filter((at) => at >= headMs && at <= now);
      const slowestMs = Math.max(slowest ?? 0, Math.min(now, ...registered) - headMs);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify({ head: pr.headRefOid, slowestMs })}\n`, "utf8");
      renameSync(`${path}.${process.pid}.tmp`, path);
      return undefined;
    }

    const bound = slowest === undefined ? LANDING_MISSING_CHECK_FALLBACK_MS : slowest + Math.max(slowest, 60_000);
    const age = now - headMs;
    if (age <= bound) return undefined;
    const basis = slowest === undefined ? "the sweep fallback" : "landing history";
    return { status: "stalled", reason: `the head registered no checks after ${age} ms (bound ${bound} ms from ${basis})` };
  } catch (e) {
    return { status: "unread", reason: `cannot time the landing head: ${String((e as Error)?.message ?? e)}` };
  }
}

/** How a task file's refusal by the plan preflight begins: a landing result's reason names its findings after it. */
export const PLAN_PREFLIGHT_REFUSED = "the plan preflight refused it: ";

/**
 * W1-T17534: one preflight finding in a refusal: its first line, then each further line it kept (the bounded detail
 * redFinding already holds, which starts at that first line). A lint refusal then names every violation it reported,
 * not only the `N violation(s)` row, so whoever redrafts the record can read which rule refused it.
 */
function preflightFindingRefusal(f: PlanPrPreflightResult["failures"][number]): string {
  const lines = f.lines ?? [];
  const detail = lines[0] === f.firstLine ? lines.slice(1) : lines;
  return [`[${f.check}] ${f.firstLine}`, ...detail.map((line) => `  ${line}`)].join("\n");
}

function landingWaitStates(stateRoot: string): Record<string, Record<string, unknown>> {
  try {
    return JSON.parse(readFileSync(join(stateRoot, TASK_FILES_WAITING_REL_PATH), "utf8"));
  } catch {
    // No record yet, or an unreadable one: the state counts as new, so its row is written again rather than lost.
    return {};
  }
}

/** W1-T13210: whether `state` differs from the last waiting state recorded for `branch`, recording it when it does. */
function landingWaitChanged(stateRoot: string, branch: string, state: Record<string, unknown>): boolean {
  const path = join(stateRoot, TASK_FILES_WAITING_REL_PATH);
  const seen = landingWaitStates(stateRoot);
  const next = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
  if (isDeepStrictEqual(seen[branch], next)) return false;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify({ ...seen, [branch]: next })}\n`, "utf8");
  renameSync(`${path}.${process.pid}.tmp`, path);
  return true;
}

/** Why a preflight with no verdict holds the landing: the check that could not run (W1-T17810), or the spent budget. */
const noVerdictText = (findings: PlanPrPreflightResult["failures"]): string => {
  const held = findings.find((f) => f.couldNotRun);
  return held === undefined ? "the plan preflight ran out of its budget" : `[${held.check}] ${held.firstLine}`;
};
/** As W1-T5531: a red is main's when every failing check reads the plan tree and fails on main alone too. */
function taskFileRedIsMainCaused(failures: PlanPrPreflightResult["failures"], base: PlanPrPreflightResult["failures"]): boolean {
  return readsOnlyPlanTree(failures) && failures.every((f) => base.some((b) => b.check === f.check));
}
const readsOnlyPlanTree = (failures: PlanPrPreflightResult["failures"]): boolean =>
  failures.length > 0 && failures.every((f) => f.check === "lint-plan" || f.check === "shard-census");

/** W1-T16838: a preflight verdict on task files, after a red main shares was settled by linting the landing's own records. */
interface TaskFilesVerdict extends PlanPrPreflightResult {
  /** The red was main's alone: the checks that failed there, at that main. */
  mainRedPassed?: { main_sha: string; checks: string[] };
  /** `failures` are the landing's own records'; `onMain` when main's copies of them already fail as much. */
  ownRecordsRed?: { onMain: boolean };
  /** W1-T18564: records whose edit only ended a hold; the plan lint refuses them on main as they stand, with no new finding. */
  holdEndPassed?: { main_sha: string; task_ids: string[] };
  /** Why the own records could not be linted; the red is then decided as before. */
  ownLintUnread?: string;
}
/**
 * W1-T18564: whether `after` is `before` with its dispatch hold removed and nothing else changed. Such an edit cannot
 * add or repair a lint finding, so a finding main's copy already carries is no reason to keep the hold.
 */
export function onlyEndsAHold(before: string, after: string): boolean {
  const recordsOf = (text: string): Array<Record<string, unknown>> => {
    const parsed: unknown = parseYaml(text);
    return Array.isArray(parsed) ? parsed.filter((r) => typeof r === "object" && r !== null) as Array<Record<string, unknown>> : [];
  };
  const [was, now] = [recordsOf(before), recordsOf(after)];
  if (was.length !== 1 || now.length !== 1 || was[0]!.dispatch_hold !== true || now[0]!.dispatch_hold !== undefined) return false;
  const rest = ({ dispatch_hold: _hold, dispatch_hold_until: _until, hold_released: _released, ...fields }: Record<string, unknown>) => fields;
  return isDeepStrictEqual(rest(was[0]!), rest(now[0]!));
}
type OwnRecordLint = { ran: true; failures: PlanPrPreflightResult["failures"]; onMain?: boolean } | { ran: false; reason: string };

/**
 * W1-T16838: read a changed-record plan lint's report. A `N violation(s)` row names a record this commit changed; any
 * other red row (a record both plans hold, plan/policy.yaml) is main's, and the landing's only when it names one of `ids`.
 */
export function ownRecordLintOf(status: number | null, output: string, ids: ReadonlySet<string>): OwnRecordLint {
  const lines = output.split(/\r?\n/);
  const ran = lines.some((l) => /rmd lint-plan: \d+ task\(s\) checked/.test(l));
  if (ran && status === 0) return { ran: true, failures: [] };
  if (!ran || status !== 1 || !lines.some((l) => l.startsWith("✗ "))) {
    return { ran: false, reason: lines.find((l) => l.startsWith("### rmd lint-plan:")) ?? `lint-plan exited ${status} with no result it could name` };
  }
  const own: string[] = [];
  const named = new Set<string>();
  let inOwn = false;
  let onMain = true;
  for (const line of lines) {
    const id = /^✗ ([^\s:]+):/.exec(line)?.[1];
    if (line.startsWith("✗ ")) {
      const count = /: (\d+) violation\(s\)(?: \((\d+) pre-existing on base)?/.exec(line);
      inOwn = id !== undefined && (ids.has(id) || count !== null);
      if (inOwn) named.add(id!);
      if (count !== null && Number(count[2] ?? 0) < Number(count[1])) onMain = false;
    } else if (!line.startsWith("    [")) inOwn = false;
    if (inOwn) own.push(line.trim());
  }
  if (own.length === 0) return { ran: true, failures: [] };
  return { ran: true, failures: [{ check: "lint-plan", firstLine: own[0]!, lines: own, task_ids: [...named] }], onMain };
}

/**
 * W1-T16838: the plan lint the review runs (run-task's lintPlanForReview, which this module cannot import), on the
 * records `commitSha` changes against its parent `baseSha`. The preflight's own driver materializes the tree and
 * selects the code root, with every check but the lint stubbed green.
 */
async function lintOwnRecordsAsync(root: string, commitSha: string, baseSha: string, ids: ReadonlySet<string>): Promise<OwnRecordLint> {
  let lint: OwnRecordLint | undefined;
  const green = { status: 0, output: "" };
  const harnessRoot = fileURLToPath(new URL("../../", import.meta.url));
  const tree = await planPrPreflightAtCommitAsync(root, commitSha, { title: TASK_FILES_LANDING_PR_TITLE, body: "" }, {
    lintPlan: async (cwd, budgetMs, codeRoot) => {
      const { argv } = childEntryArgv(harnessRoot, "run-task", "src/run-task.ts", [
        "lint-plan", "--base", baseSha, "--offline", "--repo-root", cwd,
        ...(codeRoot === undefined ? [] : ["--code-root", codeRoot]),
      ]);
      const run = execFileAsync(process.execPath, argv, {
        cwd: harnessRoot, encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, RMD_SELF_SYNC_DONE: "1" }, ...budgetedSpawn(budgetMs),
      });
      const exit = await run.then(
        (r) => ({ status: 0, output: `${r.stdout}\n${r.stderr}` }),
        (e: { code?: unknown; stdout?: string; stderr?: string }) => {
          killBudgetLeftovers(run.child.pid);
          return { status: typeof e.code === "number" ? e.code : null, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
        },
      );
      // The tree's path is new on each pass; a waiting row that names it would repeat for one unchanged cause.
      lint = ownRecordLintOf(exit.status, exit.output.replaceAll(cwd, "."), ids);
      return green;
    },
    taskIdExistence: async () => green, checkProof: async () => 0, shardCensus: async () => green,
  });
  return lint ?? { ran: false, reason: [...tree.unreadable, ...(tree.timedOut ?? [])][0]?.firstLine ?? "the lint did not start" };
}

const greenTaskFileTrees = new Map<string, TaskFilesVerdict>();

/**
 * W1-T13987: a refusal the record's own bytes earned. The tree a preflight reads includes main, so a merge or a
 * restart re-runs the same refusal of the same bytes; this memory is keyed by the record's blob instead.
 */
export interface RememberedRecordRefusal {
  path: string;
  blob: string;
  /** The checks that refused these bytes, each a rule of the record's own. */
  rules: string[];
  failures: PlanPrPreflightResult["failures"];
  /** W1-T14748: the refusal's text when no preflight finding carries it. */
  reason?: string;
  /** W1-T16849: the proof a proof-discrimination refusal was judged under; its verdict holds only for that proof. */
  proof?: string;
  first_refused_at: string;
}

const refusalMemoryPath = (stateRoot: string): string => join(stateRoot, TASK_FILES_REFUSAL_MEMORY_REL_PATH);

function readRefusalMemory(stateRoot: string): Record<string, RememberedRecordRefusal> {
  try {
    const parsed = JSON.parse(readFileSync(refusalMemoryPath(stateRoot), "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, RememberedRecordRefusal> : {};
  } catch {
    // deliberate: no memory yet, or an unreadable one, collapses to "nothing remembered", so the preflight runs as before.
    return {};
  }
}

/**
 * W1-T13987: the refusal remembered for these bytes at `relPath`, or undefined when the preflight must run.
 * W1-T16849: a proof-discrimination verdict judged the proof, not only the bytes, so given the input's `proof` it answers
 * only for the proof it was refused under; an entry stored before proofs were kept names none, and its preflight runs.
 */
export function rememberedRecordRefusal(stateRoot: string, relPath: string, blob: string, proof?: string): RememberedRecordRefusal | undefined {
  const known = readRefusalMemory(stateRoot)[blob];
  if (known === undefined || known.path !== relPath || !Array.isArray(known.rules) || known.rules.length === 0 || !Array.isArray(known.failures)) return undefined;
  return proof !== undefined && known.rules.includes(PROOF_DISCRIMINATION_RULE) && known.proof !== proof ? undefined : known;
}

/**
 * W1-T13987: remember a record-intrinsic refusal of `entry.blob`. Bytes already remembered are refused before any
 * preflight runs, so each blob is written, and its rules logged, once.
 */
function rememberRecordRefusal(stateRoot: string, entry: RememberedRecordRefusal): void {
  const memory = readRefusalMemory(stateRoot);
  delete memory[entry.blob];
  memory[entry.blob] = entry;
  const keys = Object.keys(memory);
  for (const key of keys.slice(0, Math.max(0, keys.length - TASK_FILES_REFUSAL_MEMORY_MAX))) delete memory[key];
  const path = refusalMemoryPath(stateRoot);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify(memory)}\n`, "utf8");
  renameSync(`${path}.${process.pid}.tmp`, path);
}

/** The text a finding prints: its first line, its detail lines and the task ids it names. */
const findingText = (f: PlanPrPreflightResult["failures"][number]): string[] => [f.firstLine, ...(f.lines ?? []), ...(f.task_ids ?? [])];

/** W1-T13987: the leading `"<proof>"` of a proof-discrimination line, decoded; undefined when the line names none. */
function provedOfLine(line: string): string | undefined {
  const at = line.indexOf(" proof \"");
  if (at < 0) return undefined;
  const from = at + " proof ".length;
  for (let end = from + 1; end < line.length; end++) {
    if (line[end] === "\\") { end++; continue; }
    if (line[end] !== "\"") continue;
    try {
      return JSON.parse(line.slice(from, end + 1)) as string;
    } catch {
      // deliberate: a quoted span that is not JSON names no proof, so the line is not the record's.
      return undefined;
    }
  }
  return undefined;
}

/**
 * W1-T13987: the rules of a refusal that belong to the record itself, or undefined when any part of it may be main's.
 * A lint-plan failure is the record's when it names the record's id and main alone carries no lint-plan failure that
 * names it; a proof-discrimination failure is the record's when every proof it names is the record's own. Any other
 * check, a failure that names no line of the record, or a verdict with a timeout or an unreadable check is not.
 */
export function recordIntrinsicRules(
  failures: PlanPrPreflightResult["failures"],
  record: { content: string; proof: string },
  base: PlanPrPreflightResult["failures"],
): string[] | undefined {
  if (failures.length === 0) return undefined;
  const id = taskIdOfTaskFileText(record.content);
  const names = (f: PlanPrPreflightResult["failures"][number]): boolean => id !== undefined && findingText(f).some((l) => l.includes(id));
  const ownProof = (f: PlanPrPreflightResult["failures"][number]): boolean => {
    const proofs = [f.firstLine, ...(f.lines ?? [])].map(provedOfLine).filter((p): p is string => p !== undefined);
    return proofs.length > 0 && proofs.every((p) => p === record.proof || record.content.includes(p));
  };
  const intrinsic = failures.every((f) =>
    f.check === "lint-plan" ? names(f) && !base.some((b) => b.check === "lint-plan" && names(b))
      : f.check === "proof-discrimination" ? ownProof(f) : false);
  return intrinsic ? [...new Set(failures.map((f) => f.check))].sort() : undefined;
}

type SetAsideIdRelease = {
  reserved_id?: string;
  id_release: ReservationReleaseOutcome | "kept_other_holder" | "kept_main_holds_path" | "no_id";
  id_release_detail?: string;
};

/** W1-T13169: why a landing into the plan destination with no git of the public repository releases nothing. */
const NO_RESERVATION_REPOSITORY = "the landing target is the plan destination, which holds no refs/rmd-id, and no git of the public repository was given";

export function taskIdOfTaskFileText(text: string): string | undefined {
  return /^\s*(?:-\s+)?id:\s*["']?(W1-T\d+)["']?\s*$/m.exec(text)?.[1];
}

/**
 * W1-T12410: free the id of a new task file the landing sets aside. Only a reservation the landing branch holds goes.
 * W1-T13169, invariant:release-reads-the-reservation-repository: `gitAsync` is git in the repository that holds
 * `refs/rmd-id`; undefined means the caller has none, so nothing is read and nothing is recorded as released.
 */
async function releaseSetAsideTaskIdAsync(
  gitAsync: GitExecAsync | undefined, target: { git: GitExecAsync; planDir: string; elsewhere: () => FiledIdPlace[]; waiting: () => string[] },
  text: string, landingBranch: string, reason: string, lane: string, log: LandTaskFilesOpts["log"],
): Promise<SetAsideIdRelease> {
  const taskId = taskIdOfTaskFileText(text);
  if (taskId === undefined) return { id_release: "no_id" };
  if (gitAsync === undefined) return { reserved_id: taskId, id_release: "unreadable", id_release_detail: NO_RESERVATION_REPOSITORY };
  const answering = (git: GitExecAsync) => async (args: string[]) => {
    try {
      return { status: 0, stdout: await git(args), stderr: "" };
    } catch (e) {
      // the release protocol reads the exit status and stderr this carries, and keeps the id
      return failedGitAnswer(e);
    }
  };
  const run = answering(gitAsync);
  const ref = taskIdReservationRef(taskId);
  const listed = await run(["ls-remote", "origin", ref]);
  const sha = listed.stdout.split("\n").map((l) => l.trim().split(/\s+/)).find(([, name]) => name === ref)?.[0];
  if (listed.status !== 0) return { reserved_id: taskId, id_release: "unreadable" };
  if (sha === undefined) return { reserved_id: taskId, id_release: "already_absent" };
  const fetched = await run(["fetch", "--quiet", "--no-tags", "origin", ref]);
  const message = fetched.status === 0 ? await run(["log", "-1", "--format=%B", sha]) : fetched;
  if (message.status !== 0) return { reserved_id: taskId, id_release: "unreadable" };
  if (reservationHolderBranch(message.stdout) !== landingBranch) return { reserved_id: taskId, id_release: "kept_other_holder" };
  // W1-T17987: every live branch of the target counts, the landing's own too: a pull request closed unmerged leaves it.
  const places: FiledIdPlace[] = [{ name: "the landing target", run: answering(target.git), branches: "all", planDir: target.planDir }];
  if (target.git !== gitAsync) places.push({ name: "the public repository", run, branches: "main" });
  if (log === undefined) return { reserved_id: taskId, id_release: "failed", id_release_detail: "no log was given, and a release is never unrecorded" };
  const outcome = await releaseTaskIdReservationAsync(run, { taskId, sha }, {
    reason, lane, log: (step, fields) => log(step, fields), filed: (id) => filedTaskIdAsync(id, { places: () => [...places, ...target.elsewhere()], waiting: target.waiting }),
  });
  return { reserved_id: taskId, id_release: outcome };
}

/**
 * W1-T12199: stage machine-filed edits of task files outside the checkout, then land every staged file
 * through ONE pull request on one fixed branch. The branch is sealed while that pull request is open:
 * this never pushes to it, so CI and review are not restarted by a later file. Never throws.
 */
export async function landTaskFilesAsync(root: string, inputs: readonly TaskFileInput[], opts: LandTaskFilesOpts): Promise<TaskFilesLandingResult> {
  const { planPrPreflight, ...landOpts } = opts;
  const preflight = planPrPreflight ?? ((sha, pr) => planPrPreflightAtCommitAsync(root, sha, pr, { log: opts.log }));
  // W1-T19139: all git that gives an id back keeps its direct start; only the landing's git goes through the helper.
  const releaseGitAsync = landOpts.gitAsync ?? (landOpts.git ? undefined : defaultGitAsync(root, execFileAsync));
  return driveLandingAsync(taskFilesLandingSteps(root, inputs, { ...landOpts, ...asyncSeamsOf(root, landOpts), releaseGitAsync }), preflight);
}

/** W1-T16453: why an edit built on `built` is refused while origin/main holds `main` at `relPath`. */
const movedBaseText = (relPath: string, built: string | null, main: string | null): string =>
  `origin/main changed ${relPath} after this edit was built (built on ${built ?? "no file"}, main holds ${main ?? "no file"}); the copy on main stands`;

function* taskFilesLandingSteps(
  root: string,
  inputs: readonly TaskFileInput[],
  opts: Omit<LandTaskFilesOpts, "planPrPreflight"> & { releaseGitAsync?: GitExecAsync },
): PreflightSteps<TaskFilesLandingResult> {
  const result: TaskFilesLandingResult = { landed: [], waiting: [], refused: [], setAside: [], pushed: false };
  const { stateRoot } = opts;
  let scratchDir: string | undefined;
  let queued = (): StagedTaskFile[] => readStagedTaskFiles(stateRoot);
  let giveBackIds: (() => Generator<LandingAsk, void, AskReply>) | undefined;
  try {
    const waitingStates = landingWaitStates(stateRoot);
    const hasPendingClose = Object.values(waitingStates).some((state) => state?.close_pending === true);
    if (inputs.length === 0 && readStagedTaskFiles(stateRoot).length === 0 && !hasPendingClose) return result;
    const net = landingNet(opts.git ?? defaultGit(root), opts.gh ?? defaultGh(), opts);
    const shardDir = ciLearningShardRelDir(root);
    const kind: LandingKind = {
      family: "task-files",
      ...(opts.identity ?? (yield* landingIdentitySteps("task-files", opts, net))),
      ownedDir: shardDir,
      commitMessage: taskFilesCommitMessage,
      prBody: () => "",
    };
    const pendingClose = waitingStates[kind.branch];
    const closePending = pendingClose?.close_pending === true;
    const lane = opts.lane ?? `${kind.family}-landing`;
    // W1-T12212: one queue per repository. A file that names no repository is never the plan destination's.
    const repository = kind.targetRepository === undefined ? undefined : repoKey(kind.targetRepository);
    const named = planDestinationRepository(join(stateRoot, "state"));
    const destinationKey = named.outcome === "named" ? `${named.owner}/${named.repo}` : undefined;
    const isPlanDestination = opts.targetIsPlanDestination === true || (repository !== undefined && repository === destinationKey);
    queued = () => readStagedTaskFiles(stateRoot).filter((f) =>
      f.repository === undefined ? !isPlanDestination : f.repository === repository);
    // W1-T13169: the reservations are in the public repository. A landing into the plan destination reads them
    // only through the git its caller gives for that repository; its own git would ask the destination.
    const releaseGit = opts.releaseGitAsync ?? opts.gitAsync!;
    const reservationGit = opts.reservationGitAsync ?? (isPlanDestination ? undefined : releaseGit);
    scratchDir = mkdtempSync(join(tmpdir(), `rmd-${kind.branch}-`));
    const scratch = scratchDir;
    const env = { ...process.env, GIT_INDEX_FILE: join(scratch, "index") };

    const fetchMain = function* (): Generator<LandingAsk, string, AskReply> {
      yield* net.git(["fetch", "origin", "--quiet"]);
      return (yield* net.git(["rev-parse", "origin/main"])).trim();
    };
    let mainSha: string | undefined;
    const freshMain = function* (): Generator<LandingAsk, string, AskReply> {
      mainSha ??= yield* fetchMain();
      return mainSha;
    };
    const mainBlobAt = function* (main: string, relPath: string): Generator<LandingAsk, string | null, AskReply> {
      // ls-tree succeeds with empty output for an absent path. A failed read leaves the batch waiting.
      return (yield* net.git(["--literal-pathspecs", "ls-tree", "--format=%(objectname)", main, "--", relPath])).trim() || null;
    };
    const mainBlobOf = function* (relPath: string): Generator<LandingAsk, string | null, AskReply> {
      const main = yield* freshMain();
      try {
        return (yield* net.git(["rev-parse", `${main}:${relPath}`])).trim();
      } catch {
        return null; // main does not hold the path
      }
    };
    /**
     * W1-T13429, invariant:a-landed-id-keeps-its-reservation: why the id `text` files stays reserved, because a task
     * file in the plan folder on the target's main declares it at any path; undefined when none does. A gate reads
     * that reservation for every record on main. No id, or a search that cannot be read, keeps it.
     */
    const mainDeclaresId = function* (text: string, main: string): Generator<LandingAsk, string | undefined, AskReply> {
      const id = taskIdOfTaskFileText(text);
      if (id === undefined) return "the file names no id";
      try {
        const paths = yield* declaringPaths(id, main);
        return paths.length === 0 ? undefined : `a task file on origin/main declares ${id}: ${paths.join(", ")}`;
      } catch (e) {
        // an unreadable search keeps the id
        return `the search of origin/main for ${id} could not be read: ${String((e as Error)?.message ?? e)}`;
      }
    };
    /** The task files of commit `at` that declare `id`. A search that does not answer throws. */
    const declaringPaths = function* (id: string, at: string): Generator<LandingAsk, string[], AskReply> {
      try {
        const hits = yield* net.git(["grep", "-l", "-E", `^[[:space:]]*(-[[:space:]]+)?id:[[:space:]]*["']?${id}["']?[[:space:]]*$`, at, "--", relative(root, resolveRepoLayout(root).planDir)]);
        return hits.split("\n").map((l) => l.trim()).filter((l) => l !== "").map((l) => l.slice(l.indexOf(":") + 1));
      } catch (e) {
        // git grep exits 1 for no match; any other failure is unreadable.
        const err = e as { code?: unknown; status?: unknown };
        if (err.code === 1 || err.status === 1) return [];
        throw e;
      }
    };
    /** W1-T13429: release the id of a new file `reason` refused only when main holds no file at `relPath` and declares it nowhere. */
    const releaseUnlessMainDeclares = function* (text: string, relPath: string, mainBlob: string | null, reason: string): Generator<LandingAsk, SetAsideIdRelease, AskReply> {
      let kept = mainBlob !== null ? `origin/main holds ${relPath}` : yield* mainDeclaresId(text, yield* freshMain());
      if (kept === undefined) {
        // W1-T17989: check main again for release while keeping the landing's tree and preflight pinned.
        try {
          const latest = yield* fetchMain();
          const path = (yield* net.git(["ls-tree", "--name-only", latest, "--", relPath])).trim();
          if (path !== "") kept = `origin/main holds ${relPath}`;
          else if (latest !== mainSha) kept = yield* mainDeclaresId(text, latest);
        } catch (e) {
          const reason = `origin/main could not be read again before releasing the id: ${String((e as Error)?.message ?? e)}`;
          return { reserved_id: taskIdOfTaskFileText(text), id_release: "unreadable", id_release_detail: reason };
        }
      }
      if (kept !== undefined) {
        const id = taskIdOfTaskFileText(text);
        return id === undefined ? { id_release: "no_id" } : { reserved_id: id, id_release: "kept_main_holds_path", id_release_detail: kept };
      }
      const target = {
        git: releaseGit, planDir: relative(root, resolveRepoLayout(root).planDir),
        // W1-T17987: a landing into the public repository asks the plan destination too.
        elsewhere: () => (isPlanDestination ? [] : planDestinationPlacesAsync(join(stateRoot, "state"))),
        // The refused file has left the queue by now, so an id found here is another file's.
        waiting: () => idsOfStagedFiles(queued()),
      };
      return JSON.parse((yield {
        run: () => { throw new Error("the task-file landing releases an id only under the async driver"); },
        runAsync: async () => JSON.stringify(await releaseSetAsideTaskIdAsync(
          reservationGit, target, text, kind.branch, reason, lane, opts.log)),
      }) as string) as SetAsideIdRelease;
    };
    /**
     * W1-T17987: the ids of the files this call refused, given back when the call ends. By then a rebuild has replaced the
     * landing branch, so the release can count that branch as it counts every other: a live branch that names an id keeps it.
     */
    const refusedIds: Array<{ text: string; relPath: string; mainBlob: string | null; reason: string; settled: (release: SetAsideIdRelease) => void }> = [];
    /**
     * W1-T12410: a landing pull request that closed unmerged leaves its branch behind, and no reaper removes a landing
     * branch. It goes back to main only when its tip is exactly that pull request's head, which GitHub keeps under
     * refs/pull/<n>/head, so no commit is lost. Any other tip is somebody's unlanded work: it stays, and so does the id.
     */
    const emptyDeadBranch = function* (): Generator<LandingAsk, void, AskReply> {
      if (!(yield* refreshLandingRef(net, kind.branch))) return;
      const main = yield* freshMain();
      const tip = (yield* net.git(["rev-parse", `origin/${kind.branch}`])).trim();
      const named: string[] = [];
      for (const { text } of refusedIds) {
        const id = taskIdOfTaskFileText(text);
        if (id !== undefined && (yield* declaringPaths(id, tip)).length > 0 && (yield* declaringPaths(id, main)).length === 0) named.push(id);
      }
      if (named.length === 0) return;
      const open = JSON.parse(yield* net.gh(sealListingArgs(kind.prHead, landingRepoArgs(kind)), { fresh: true })) as OpenLandingPr[];
      if (open.length > 0) return;
      const closed = JSON.parse(yield* net.gh([
        "pr", "list", "--head", kind.prHead, "--base", "main", "--state", "closed",
        "--json", "url,headRefOid,state", "--limit", "100", ...landingRepoArgs(kind),
      ], { fresh: true })) as Array<{ url: string; headRefOid: string; state: string }>;
      const dead = closed.find((pr) => pr.state === "CLOSED" && pr.headRefOid === tip);
      if (dead === undefined) throw new Error(`${kind.branch} is at ${tip}, which is not the head of a pull request closed unmerged`);
      assertLiveWriteAllowed("git-push", `returning the ${kind.branch} branch to main`);
      opts.log?.("task_files_landing.branch_emptied", { branch: kind.branch, pr_url: dead.url, head_sha: tip, main_sha: main, reserved_ids: named });
      yield* net.git(["push", `--force-with-lease=refs/heads/${kind.branch}:${tip}`, "origin", `${main}:refs/heads/${kind.branch}`]);
    };
    giveBackIds = function* () {
      if (refusedIds.length === 0) return;
      try {
        yield* emptyDeadBranch();
      } catch (e) {
        // Not rethrown: the branch still names the id, so the release below keeps it and says where.
        opts.log?.("task_files_landing.branch_not_emptied", { branch: kind.branch, reason: String((e as Error)?.message ?? e) });
      }
      for (const { text, relPath, mainBlob, reason, settled } of refusedIds) {
        let release: SetAsideIdRelease;
        try {
          release = yield* releaseUnlessMainDeclares(text, relPath, mainBlob, reason);
        } catch (e) {
          // Not rethrown: the landing never throws. The release pushes nothing it could not record first.
          release = { reserved_id: taskIdOfTaskFileText(text), id_release: "failed", id_release_detail: String((e as Error)?.message ?? e) };
        }
        settled(release);
      }
    };
    const treeOf = function* (files: ReadonlyArray<{ relPath: string; blob: string }>): Generator<LandingAsk, string, AskReply> {
      yield* net.git(["read-tree", yield* freshMain()], { env });
      for (const f of files) yield* net.git(["update-index", "--add", "--cacheinfo", `100644,${f.blob},${f.relPath}`], { env });
      return (yield* net.git(["write-tree"], { env })).trim();
    };
    const commitOf = function* (treeSha: string, paths: string[]): Generator<LandingAsk, string, AskReply> {
      return (yield* net.git(
        ["-c", `user.name=${LANDING_AUTHOR_NAME}`, "-c", `user.email=${LANDING_AUTHOR_EMAIL}`,
          "commit-tree", treeSha, "-p", yield* freshMain(), "-m", taskFilesCommitMessage(paths)],
        { env },
      )).trim();
    };
    type Tested = { relPath: string; blob: string; claim: string; proof: string };
    const verdictOf = function* (files: readonly Tested[]): Generator<LandingAsk, TaskFilesVerdict, AskReply> {
      const treeSha = yield* treeOf(files);
      const body = taskFilesPrBody(files);
      // W1-T16849: the verdict judges the body's proofs as well as the tree, so it is known only for both.
      const key = `${treeSha}\n${body}`;
      const green = greenTaskFileTrees.get(key);
      if (green) return green;
      const known = refusedPlanPrTrees.get(key);
      const commitSha = yield* commitOf(treeSha, files.map((f) => f.relPath));
      let verdict: TaskFilesVerdict = known ?? (yield { commitSha, pr: { title: kind.prTitle, body, headRef: kind.branch, fleetLint: true } }) as PlanPrPreflightResult;
      const asked = verdict;
      try {
        if (!asked.ok) {
          refusedPlanPrTrees.set(key, asked);
          verdict = yield* settleMainRed(asked, commitSha, files);
        }
      } finally {
        // W1-T18887: a red the landing passes is no refusal, so its row carries another name and says what passed it.
        if (!known && !asked.ok && verdict.ok) {
          opts.log?.("task_files_landing.red_passed", {
            lane, branch: kind.branch, failures: asked.failures,
            ...(verdict.holdEndPassed === undefined ? {} : { hold_end_passed: verdict.holdEndPassed }),
            ...(verdict.mainRedPassed === undefined ? {} : { main_red_passed: verdict.mainRedPassed }),
          });
          planPrPreflightAllows({ ...asked, ok: true, failures: [] }, { lane, branch: kind.branch, log: opts.log });
        } else if (!known) planPrPreflightAllows(asked, { lane, branch: kind.branch, log: opts.log });
      }
      if (verdict.ok && verdict.timedOut === undefined) {
        if (greenTaskFileTrees.size > 256) greenTaskFileTrees.clear();
        greenTaskFileTrees.set(key, verdict);
      }
      return verdict;
    };
    /**
     * W1-T16838: a red main shares holds a landing only while one of the landing's own records fails the review's lint.
     * W1-T18564: nor does a record's own lint red that main's copy carries, when the edit only ends the record's hold.
     */
    const settleMainRed = function* (verdict: PlanPrPreflightResult, commitSha: string, files: readonly Tested[]): Generator<LandingAsk, TaskFilesVerdict, AskReply> {
      if (!readsOnlyPlanTree(verdict.failures)) return verdict;
      const { mainRed } = yield* mainProbeOf(verdict);
      if (!mainRed && !verdict.failures.every((f) => f.check === "lint-plan")) return verdict;
      const main_sha = yield* freshMain();
      const ids = new Set<string>();
      const holdEnds = new Set<string>();
      let lint: OwnRecordLint;
      try {
        for (const f of files) {
          const text = yield* net.git(["cat-file", "blob", f.blob]);
          const onMain = yield* mainBlobOf(f.relPath);
          const endsHold = onMain !== null && onlyEndsAHold(yield* net.git(["cat-file", "blob", onMain]), text);
          for (const m of text.matchAll(/^\s*(?:-\s+)?id:\s*["']?([A-Z][A-Z0-9]*-T\d+[A-Za-z]?)["']?\s*$/gm)) {
            ids.add(m[1]!);
            if (endsHold) holdEnds.add(m[1]!);
          }
        }
        if (!mainRed && holdEnds.size === 0) return verdict;
        lint = JSON.parse((yield {
          run: () => { throw new Error("the task-file landing lints its own records only under the async driver"); },
          runAsync: async () => JSON.stringify(await lintOwnRecordsAsync(root, commitSha, main_sha, ids)),
        }) as string) as OwnRecordLint;
      } catch (e) {
        const reason = String((e as Error)?.message ?? e);
        lint = { ran: false, reason };
      }
      if (!lint.ran) return { ...verdict, ownLintUnread: lint.reason };
      if (lint.failures.length > 0) {
        const named = lint.failures.flatMap((f) => f.task_ids ?? []);
        // Only a counted row says what main's copy already carries: a row that two catalogs differ can be new with this edit.
        const counted = lint.failures.every((f) => (f.lines ?? []).every((line) => !line.startsWith("✗ ") || /violation\(s\) \(\d+ pre-existing/.test(line)));
        if (lint.onMain === true && counted && named.length > 0 && named.every((id) => holdEnds.has(id))) {
          return { ...verdict, ok: true, failures: [], holdEndPassed: { main_sha, task_ids: named } };
        }
        return { ...verdict, failures: lint.failures, ownRecordsRed: { onMain: lint.onMain === true } };
      }
      if (!mainRed) return verdict; // the red is neither main's nor one the changed records explain
      return { ...verdict, ok: true, failures: [], mainRedPassed: { main_sha, checks: verdict.failures.map((f) => f.check) } };
    };
    /** Main's own preflight, kept for this call: one red landing asks about the same main once for each file. */
    let mainPreflight: { sha: string; onBase: PlanPrPreflightResult } | undefined;
    /** Whether main alone has the same red. A probe that cannot run leaves the red the file's own, and says why. */
    const mainProbeOf = function* (verdict: TaskFilesVerdict): Generator<LandingAsk, { mainRed: boolean; mainRedProbeError?: string; base?: PlanPrPreflightResult }, AskReply> {
      try {
        const sha = yield* freshMain();
        const onBase = mainPreflight?.sha === sha ? mainPreflight.onBase
          : (yield { commitSha: sha, pr: { title: kind.prTitle, body: taskFilesPrBody([]), fleetLint: true } }) as PlanPrPreflightResult;
        if (onBase.timedOut === undefined) mainPreflight = { sha, onBase };
        return { mainRed: verdict.ownRecordsRed?.onMain ?? taskFileRedIsMainCaused(verdict.failures, onBase.failures), base: onBase };
      } catch (e) {
        const reason = String((e as Error)?.message ?? e);
        return { mainRed: false, mainRedProbeError: reason };
      }
    };
    const mainRedOf = function* (verdict: TaskFilesVerdict): Generator<LandingAsk, { mainRed: boolean; mainRedProbeError?: string }, AskReply> {
      const { mainRed, mainRedProbeError } = yield* mainProbeOf(verdict);
      return mainRedProbeError === undefined ? { mainRed } : { mainRed, mainRedProbeError };
    };
    const refusalText = (failures: PlanPrPreflightResult["failures"]): string =>
      `${PLAN_PREFLIGHT_REFUSED}${failures.map(preflightFindingRefusal).join("; ")}`;
    const setAside = function* (
      file: StagedTaskFile | { relPath: string; content: string }, refusal: Omit<TaskFileRefusal, "path">, mainBlob: string | null,
    ): Generator<LandingAsk, void, AskReply> {
      const text = "abs" in file && file.baseBlob === null ? readFileSync(file.abs, "utf8") : undefined;
      const to = join(taskFilesRefusedRoot(stateRoot), file.relPath);
      mkdirSync(dirname(to), { recursive: true });
      if ("abs" in file) renameSync(file.abs, to);
      else {
        writeFileSync(`${to}.${process.pid}.tmp`, file.content, "utf8");
        renameSync(`${to}.${process.pid}.tmp`, to);
      }
      writeFileSync(`${to}${TASK_FILE_META_SUFFIX}`, `${JSON.stringify({ reason: refusal.reason })}\n`, "utf8");
      if ("abs" in file) {
        rmSync(`${file.abs}${TASK_FILE_META_SUFFIX}`, { force: true });
        result.setAside.push({ path: file.relPath, ...refusal });
      }
      const settled = (idRelease?: SetAsideIdRelease): void => opts.log?.("task_files_landing.set_aside",
        { path: file.relPath, reason: refusal.reason, ...(refusal.failures ? { failures: refusal.failures } : {}), ...idRelease });
      if (text === undefined) settled();
      else refusedIds.push({ text, relPath: file.relPath, mainBlob, reason: refusal.reason, settled });
    };

    // Stage each split as a single directory rename after every member has passed the shared preflight.
    const groups = new Map<string, TaskFileInput[]>();
    for (const input of inputs) {
      if (input.atomicGroup === undefined) continue;
      const group = groups.get(input.atomicGroup) ?? [];
      group.push(input);
      groups.set(input.atomicGroup, group);
    }
    for (const [group, members] of groups) {
      const paths = members.map((input) => input.relPath);
      const refusal = (reason: string, extra: Partial<TaskFileRefusal> = {}): void => {
        result.refused.push(...paths.map((path) => ({ path, reason, ...extra })));
      };
      const valid = new Set(paths).size === paths.length &&
        paths.every((path) => path.startsWith(`${shardDir}/`) && /\.ya?ml$/.test(path) && !path.includes(".."));
      if (!valid) {
        refusal("the atomic landing needs distinct task files");
        continue;
      }
      const pending = taskFilesPendingRoot(stateRoot);
      const key = createHash("sha256").update(JSON.stringify([repository, group, paths])).digest("hex");
      const destination = join(pending, `.atomic-${key}`);
      const conflicts = () => queued().some((f) => paths.includes(f.relPath));
      if (conflicts()) {
        refusal("another edit of an atomic landing path waits for its landing");
        continue;
      }
      const files: Array<Tested & { content: string; baseBlob: string | null }> = [];
      let builtOnOldBlob: string | undefined;
      for (const input of members) {
        const baseBlob = yield* mainBlobOf(input.relPath);
        if (input.baseBlob !== undefined && input.baseBlob !== baseBlob) {
          builtOnOldBlob = movedBaseText(input.relPath, input.baseBlob, baseBlob);
          break;
        }
        if ((baseBlob === null) !== (input.newFile === true)) break;
        const tmpFile = join(scratch, "atomic-input");
        writeFileSync(tmpFile, input.content);
        const blob = (yield* net.git(["hash-object", "-w", tmpFile], { env })).trim();
        if (blob === baseBlob) break;
        files.push({ ...input, blob, baseBlob });
      }
      if (files.length !== members.length) {
        refusal(builtOnOldBlob ?? "origin/main changed a path of the atomic landing");
        continue;
      }
      const verdict = yield* verdictOf(files);
      if (verdict.timedOut !== undefined) {
        refusal(`the atomic landing waits: ${noVerdictText(verdict.timedOut)}`, { failures: verdict.timedOut, timedOut: true });
        continue;
      }
      if (!verdict.ok) {
        refusal(refusalText(verdict.failures), { failures: verdict.failures, ...yield* mainRedOf(verdict) });
        continue;
      }
      if (conflicts()) {
        refusal("another edit of an atomic landing path waits for its landing");
        continue;
      }
      mkdirSync(pending, { recursive: true });
      const staging = mkdtempSync(join(pending, ".atomic-tmp-"));
      try {
        for (const { relPath, content, baseBlob, claim, proof } of files) {
          writeStagedTaskFile(join(staging, relPath), content, { baseBlob, claim, proof, repository, atomicPaths: paths });
        }
        renameSync(staging, destination);
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }

    let n = 0;
    for (const input of inputs) {
      if (input.atomicGroup !== undefined) continue;
      const { relPath, content, claim, proof } = input;
      let baseBlob: string | null | undefined;
      const refuse = function* (reason: string, extra: Partial<TaskFileRefusal> = {}): Generator<LandingAsk, void, AskReply> {
        const refused = { path: relPath, reason, ...extra };
        result.refused.push(refused);
        if (baseBlob !== undefined && input.newFile === true && extra.timedOut !== true && !existsSync(join(taskFilesPendingRoot(stateRoot), relPath))) {
          refusedIds.push({ text: content, relPath, mainBlob: baseBlob, reason, settled: (idRelease) => void Object.assign(refused, idRelease) });
        }
      };
      if (!relPath.startsWith(`${shardDir}/`) || !/\.ya?ml$/.test(relPath) || relPath.includes("..")) {
        yield* refuse(`${relPath} is not a task file under ${shardDir}`);
        continue;
      }
      baseBlob = yield* mainBlobOf(relPath);
      if (input.baseBlob !== undefined && input.baseBlob !== baseBlob) {
        yield* refuse(movedBaseText(relPath, input.baseBlob, baseBlob));
        continue;
      }
      if (baseBlob === null && !input.newFile) {
        yield* refuse(`origin/main does not hold ${relPath}; this landing takes only an edit of a task file that exists`);
        continue;
      }
      const stagedAbs = queued().find((f) => f.relPath === relPath)?.abs ?? join(taskFilesPendingRoot(stateRoot), relPath);
      if (existsSync(stagedAbs)) {
        if (readFileSync(stagedAbs, "utf8") !== content) yield* refuse(`another edit of ${relPath} waits for its landing`);
        continue; // the same bytes wait already
      }
      const refusedAbs = join(taskFilesRefusedRoot(stateRoot), relPath);
      if (existsSync(refusedAbs) && readFileSync(refusedAbs, "utf8") === content) {
        let why = "no cause was recorded";
        try {
          why = String((JSON.parse(readFileSync(`${refusedAbs}${TASK_FILE_META_SUFFIX}`, "utf8")) as { reason?: unknown }).reason);
        } catch {
          // The bytes alone prove the earlier refusal; only its cause is unreadable.
        }
        yield* refuse(`the same bytes were set aside before: ${why}`);
        continue;
      }
      const tmpFile = join(scratch, `input-${n++}`);
      writeFileSync(tmpFile, content);
      const blob = (yield* net.git(["hash-object", "-w", tmpFile], { env })).trim();
      if (blob === baseBlob) {
        // W1-T13429: main declares the id in this very file, so its reservation stays (W1-T12456 released it).
        yield* refuse(`origin/main already holds these bytes at ${relPath}`);
        continue;
      }
      // W1-T13987: bytes whose own fault a preflight already refused are refused from memory, across a restart and a move of main.
      const remembered = rememberedRecordRefusal(stateRoot, relPath, blob, proof);
      if (remembered !== undefined) {
        yield* refuse(remembered.reason ?? refusalText(remembered.failures), {
          ...(remembered.failures.length > 0 ? { failures: remembered.failures } : {}), mainSha: yield* freshMain(), mainRed: false, rules: remembered.rules, remembered_at: remembered.first_refused_at,
        });
        continue;
      }
      const verdict = yield* verdictOf([{ relPath, blob, claim, proof }]);
      if (!verdict.ok) {
        const { base, ...probe } = yield* mainProbeOf(verdict);
        const rules = verdict.timedOut !== undefined || verdict.unreadable.length > 0 || probe.mainRed || base === undefined || base.timedOut !== undefined
          ? undefined : recordIntrinsicRules(verdict.failures, { content, proof }, base.failures);
        if (rules !== undefined) {
          const first_refused_at = (opts.clock ?? systemClock).iso();
          rememberRecordRefusal(stateRoot, { path: relPath, blob, rules, failures: verdict.failures, proof, first_refused_at });
          for (const rule of rules) {
            opts.log?.("task_files_landing.refusal_remembered", { path: relPath, blob, rule, lane, failures: verdict.failures.filter((f) => f.check === rule) });
          }
        }
        yield* refuse(refusalText(verdict.failures), {
          failures: verdict.failures, mainSha: yield* freshMain(), ...probe, ...(rules === undefined ? {} : { rules }),
          ...(verdict.timedOut === undefined ? {} : { timedOut: true as const }),
        });
        continue;
      }
      if (verdict.timedOut !== undefined) {
        const reason = `${noVerdictText(verdict.timedOut)}, so the file was not staged`;
        // W1-T17810: a spent budget has its own row; a check that cannot run is said once for each change of cause.
        if (verdict.timedOut.some((f) => f.couldNotRun) && landingWaitChanged(stateRoot, `${kind.branch}#preflight_could_not_run`, { reason })) {
          opts.log?.("task_files_landing.waiting", { branch: kind.branch, reason, files: [relPath] });
        }
        yield* refuse(reason, { failures: verdict.timedOut, timedOut: true });
        continue;
      }
      if (queued().some((f) => f.atomicPaths !== undefined && f.relPath === relPath)) {
        yield* refuse(`another edit of ${relPath} waits for its landing`);
        continue;
      }
      writeStagedTaskFile(stagedAbs, content, { baseBlob, claim, proof, ...(repository === undefined ? {} : { repository }) });
    }

    const staged = queued();
    const wait = (reason?: string): TaskFilesLandingResult => {
      result.waiting = queued().map((f) => f.relPath).filter((p) => !result.landed.includes(p));
      if (reason !== undefined) {
        result.error = reason;
        opts.log?.("task_files_landing.waiting", { branch: kind.branch, reason, files: result.waiting });
      }
      return result;
    };
    if (opts.stageOnly || (staged.length === 0 && !closePending)) return wait();

    /** W1-T13209: a file names `prUrl` only while that pull request's head holds it; any other goes back to waiting. */
    const settle = (prUrl: string, held: ReadonlySet<string>): void => {
      for (const file of queued()) {
        if (!held.has(file.relPath) && file.prUrl === prUrl) {
          const { abs, relPath: _path, prUrl: _pr, ...meta } = file;
          writeStagedTaskFile(abs, undefined, meta);
        }
      }
    };
    /** W1-T13209: the task files the landing branch's head changes against main, or why they cannot be read. */
    const headPaths = function* (headSha?: string): Generator<LandingAsk, ReadonlySet<string> | string, AskReply> {
      try {
        if (!(yield* refreshLandingRef(net, kind.branch))) return new Set(); // no branch, so its pull request carries nothing
        const tip = headSha ?? `refs/remotes/origin/${kind.branch}`;
        const base = (yield* net.git(["merge-base", yield* freshMain(), tip])).trim();
        return new Set((yield* net.git(["diff", "--name-only", base, tip, "--", shardDir])).split("\n").map((l) => l.trim()).filter(Boolean));
      } catch (e) {
        const reason = String((e as Error)?.message ?? e);
        return reason; // the sealed path names it in its waiting row
      }
    };
    let rebuilding: (OpenLandingPr & LandingPrChecks & { headRefOid: string; paths: ReadonlySet<string>; missingChecksReason: string | undefined }) | undefined;
    /**
     * W1-T13210: wait behind an open landing pull request, with one row for each change of what the lane waits on:
     * the pull request and its head, its checks, and how many edits wait. A row a pass would bury the change.
     */
    const waitBehind = (pr: OpenLandingPr, judged: LandingPrChecks, extra: { unchanged?: true; reason?: string; close_pending?: true } = {}): TaskFilesLandingResult => {
      wait();
      const state = {
        pr_url: pr.url, head_sha: pr.headRefOid, checks: judged.checks, failing_checks: judged.failing, waiting: result.waiting.length, ...extra,
      };
      if (landingWaitChanged(stateRoot, kind.branch, state)) {
        const openedMs = pr.createdAt === undefined ? NaN : Date.parse(pr.createdAt);
        opts.log?.("task_files_landing.waiting_on_pr", {
          branch: kind.branch, ...state, carried: result.landed.length,
          ...(Number.isNaN(openedMs) ? {} : { opened_at: pr.createdAt, age_ms: (opts.clock ?? systemClock).now() - openedMs }),
        });
      }
      return result;
    };
    /** W1-T13210: a wait while rebuilding is a wait behind its pull request; any other is the landing's own. */
    const hold = (reason?: string): TaskFilesLandingResult =>
      rebuilding ? waitBehind(rebuilding, rebuilding, reason === undefined ? {} : { reason }) : wait(reason);
    type GateFindings = { runId: string; findings: Array<{ path: string; finding: string }> } | { unread: string };
    const destinationGateFailed = (pr: LandingPrChecks): boolean =>
      pr.checks === "red" && pr.failing.includes(DESTINATION_GATE_CHECK) && repository !== undefined && isPlanDestination;
    const gateFindingsOf = function* (pr: LandingPrChecks & { paths: ReadonlySet<string> }): Generator<LandingAsk, GateFindings, AskReply> {
      const job = /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(pr.failingDetailsUrl?.[DESTINATION_GATE_CHECK] ?? "");
      if (job === null) return { unread: `the failing ${DESTINATION_GATE_CHECK} check names no job` };
      const runId = job[1]!, jobId = job[2]!;
      let text: string;
      try {
        text = yield* net.gh(["api", `repos/${repository}/actions/jobs/${jobId}/logs`]);
      } catch (e) {
        // Not rethrown: an unread log holds the landing and is named in its row and escalation.
        return { unread: `the log of ${DESTINATION_GATE_CHECK} job ${jobId} (run ${runId}) cannot be read: ${String((e as Error)?.message ?? e)}` };
      }
      const findings: Array<{ path: string; finding: string }> = [];
      for (const raw of text.split("\n")) {
        const line = raw.replace(/\r$/, "").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, "");
        const separator = line.indexOf(": ");
        if (separator < 0) continue;
        const path = line.slice(0, separator);
        if (pr.paths.has(path)) findings.push({ path, finding: line.slice(separator + 2) });
      }
      return findings.length > 0 ? { runId, findings } : {
        unread: `the log of ${DESTINATION_GATE_CHECK} job ${jobId} (run ${runId}) names no staged file or other task file carried by the pull request head`,
      };
    };
    /** W1-T14748: hold on an unread gate log, with one row and one escalation for each pull request head. */
    const gateFindingsUnread = function* (pr: OpenLandingPr & { headRefOid: string }, reason: string, files: string[]): Generator<LandingAsk, TaskFilesLandingResult, AskReply> {
      if (landingWaitChanged(stateRoot, `${kind.branch}#gate_findings_unread`, { pr_url: pr.url, head_sha: pr.headRefOid })) {
        const port = opts.escalateGateFindingsUnread;
        const escalation = port === undefined ? "no escalation port is bound" : (yield {
          run: () => { throw new Error("the task-file landing escalates only under the async driver"); },
          runAsync: async () => {
            try {
              return (await port({ prUrl: pr.url, headSha: pr.headRefOid, reason, files })) ?? "undelivered";
            } catch (e) {
              // Not rethrown: the row below names the failed escalation, and the hold stands either way.
              return `failed: ${String((e as Error)?.message ?? e)}`;
            }
          },
        }) as string;
        opts.log?.("task_files_landing.gate_findings_unread", { branch: kind.branch, pr_url: pr.url, head_sha: pr.headRefOid, reason, files, escalation });
      }
      return hold(`the plan destination gate failed and no file is set aside, so nothing is pushed: ${reason}`);
    };
    // W1-T17803: a held rebuild whose pull request has merged has nothing left to rebuild, so it leaves the queue, and an
    // open landing pull request that carries it is rebuilt without it. The review does not count as a red check here, so
    // a record only the review refuses would otherwise wait behind its own pull request for good.
    // W1-T17875: the same holds when the task itself merged after the file was written, through any pull request. The review
    // refuses a rebuild of work main holds, so the file would keep the landing pull request red for good.
    const answered = new Map<string, string>(); // path -> why nothing is left to ask
    /** The newest commit on main that built `subject` after its file was written. A plan-only commit builds nothing. */
    const builtSince = function* (subject: TaskFileSubject): Generator<LandingAsk, string | undefined, AskReply> {
      const newest = (yield* net.git(["log", "-1", "--format=%H %cI", "-E", `--grep=^Remudero-Task:[[:space:]]*${subject.taskId}[[:space:]]*$`,
        yield* freshMain(), "--", ".", ":(exclude)plan"])).trim();
      const [sha, at] = newest.split(" ");
      return at !== undefined && Date.parse(at) > subject.sinceMs ? sha : undefined;
    };
    for (const file of staged) {
      const text = readFileSync(file.abs, "utf8");
      const source = file.baseBlob === null ? rebuiltPrOfTaskFileText(text) : undefined;
      let reading = source === undefined ? "the task it asks about" : `the pull request it rebuilds, ${source},`;
      try {
        if (source !== undefined) {
          const { state } = JSON.parse(yield* net.gh(["pr", "view", source, "--json", "state"])) as { state: string };
          if (state === "MERGED") {
            answered.set(file.relPath, `the pull request it rebuilds, ${source}, has merged, so nothing is left to rebuild`);
            continue;
          }
        }
        const subject = file.baseBlob === null ? rebuiltTaskOfTaskFileText(text)
          : text.includes("refusal-amendment (") ? refusalNotedInTaskFileText(text, yield* net.git(["cat-file", "blob", file.baseBlob])) : undefined;
        if (subject === undefined) continue;
        reading = `whether ${subject.taskId} has merged`;
        const sha = yield* builtSince(subject);
        if (sha !== undefined) answered.set(file.relPath, `${subject.taskId} has merged since this file was written (${sha}), so nothing is left to ask`);
      } catch (e) {
        // Not rethrown: work that cannot be read is not known to have merged, so its file stays queued.
        const unread = { branch: kind.branch, reason: `${reading} cannot be read: ${String((e as Error)?.message ?? e)}`, files: [file.relPath] };
        if (landingWaitChanged(stateRoot, `${kind.branch}#source_pr_unread:${file.relPath}`, unread)) opts.log?.("task_files_landing.waiting", unread);
      }
    }
    // The seal holds while an open pull request has no evidence that warrants a rebuild.
    const sealed = function* (): Generator<LandingAsk, TaskFilesLandingResult | undefined, AskReply> {
      let open: OpenLandingPr[];
      try {
        // A cached listing could still show no checks, so the read that authorizes replacing that head is fresh.
        const fresh = closePending || rebuilding?.missingChecksReason !== undefined ? { fresh: true as const } : undefined;
        open = JSON.parse(yield* net.gh(sealListingArgs(kind.prHead, landingRepoArgs(kind)), fresh)) as OpenLandingPr[];
      } catch (e) {
        const reason = `the open pull requests of ${kind.branch} cannot be read, so the landing waits: ${String((e as Error)?.message ?? e)}`;
        return wait(reason);
      }
      const pr = open[0];
      const retryEmptyClose = closePending && pr?.url === pendingClose.pr_url && pr?.headRefOid === pendingClose.head_sha;
      if (staged.length === 0 && closePending && !retryEmptyClose) {
        landingWaitChanged(stateRoot, kind.branch, {});
        return wait(); // The remembered head is no longer open; a replacement is another writer's work.
      }
      if (rebuilding !== undefined) {
        // The second read of a rebuild: it goes on only while GitHub still shows the head this pass judged.
        if (pr?.url === rebuilding.url && pr.headRefOid === rebuilding.headRefOid) {
          if (rebuilding.missingChecksReason === undefined) return undefined;
          const judged = landingPrChecks(pr);
          if (judged.checks === "none") return undefined;
          const timing = yield* landingCheckTiming(net, opts, kind.branch, repository, pr, judged.checks);
          return waitBehind(pr, judged, timing?.status === "unread" ? { reason: timing.reason } : {});
        }
        if (pr === undefined) return hold(`${rebuilding.url} closed while its rebuild was built, so nothing is pushed`);
      }
      if (!pr) return undefined;
      result.prUrl = pr.url;
      const judged = landingPrChecks(pr);
      const held = yield* headPaths(destinationGateFailed(judged) ? pr.headRefOid : undefined);
      if (typeof held === "string") return wait(`the head of ${kind.branch} cannot be read, so no staged file counts as carried by ${pr.url}: ${held}`);
      result.landed = queued().map((f) => f.relPath).filter((p) => held.has(p));
      settle(pr.url, held);
      if (rebuilding === undefined && pr.headRefOid !== undefined) {
        const timing = yield* landingCheckTiming(net, opts, kind.branch, repository, pr, judged.checks);
        const missingChecksReason = timing?.status === "stalled" ? timing.reason : undefined;
        if (retryEmptyClose || judged.checks === "red" || judged.checks === "conflicting" || missingChecksReason !== undefined ||
          [...answered.keys()].some((path) => held.has(path))) {
          rebuilding = { ...pr, ...judged, headRefOid: pr.headRefOid, paths: held, missingChecksReason };
          return undefined;
        }
        if (timing?.status === "unread") return waitBehind(pr, judged, { reason: timing.reason });
      }
      return waitBehind(pr, judged);
    };
    const sealedBefore = yield* sealed();
    if (sealedBefore) return sealedBefore;

    /**
     * W1-T13210: a rebuild left with no edit to carry. When nothing waits at all, every edit its head held landed on
     * main or was set aside by a rule of its own, so the lane closes the pull request, and no waiting file names it.
     */
    const nothingToRebuild = function* (): Generator<LandingAsk, TaskFilesLandingResult, AskReply> {
      if (rebuilding === undefined || queued().length > 0 ||
        readStagedTaskFiles(stateRoot).some((file) => file.prUrl === rebuilding?.url)) return hold();
      if (rebuilding.missingChecksReason !== undefined) {
        const sealedAfter = yield* sealed();
        if (sealedAfter) return sealedAfter;
      }
      const reason = `every edit its head held has landed on main or been set aside, so nothing remains to land (W1-T13210)`;
      try {
        assertLiveWriteAllowed("gh-transport", `closing the landing PR ${rebuilding.url}`);
        yield* net.gh(["pr", "close", rebuilding.url, "--comment", `Closed by the task-files landing: ${reason}.`, ...landingRepoArgs(kind)]);
      } catch (e) {
        return waitBehind(rebuilding, rebuilding, { close_pending: true, reason: `closing ${rebuilding.url} failed: ${String((e as Error)?.message ?? e)}` });
      }
      landingWaitChanged(stateRoot, kind.branch, {});
      opts.log?.("task_files_landing.closed", {
        branch: kind.branch, pr_url: rebuilding.url, head_sha: rebuilding.headRefOid, checks: rebuilding.checks, failing_checks: rebuilding.failing, reason,
        ...(rebuilding.missingChecksReason === undefined ? {} : { rebuild_reason: rebuilding.missingChecksReason }),
      });
      result.prUrl = undefined;
      result.landed = [];
      return wait();
    };

    // Build the first landing or its replacement on current main.
    const batch: Array<StagedTaskFile & { blob: string }> = [];
    const unreadablePaths = new Set<string>();
    for (const file of staged) {
      const blob = (yield* net.git(["hash-object", "-w", file.abs], { env })).trim();
      const mainBlob = yield* mainBlobOf(file.relPath);
      if (mainBlob === blob) {
        removeLandedTaskFile(file);
        continue; // main holds the edit: it landed
      }
      const answer = answered.get(file.relPath);
      if (answer !== undefined) {
        yield* setAside(file, { reason: answer }, mainBlob);
        continue;
      }
      // W1-T13210: the pull request a rebuild replaces is open, so its own files are never read as closed.
      if (file.prUrl && file.prUrl !== rebuilding?.url) {
        let state: string;
        try {
          state = (JSON.parse(yield* net.gh(["pr", "view", file.prUrl, "--json", "state"])) as { state: string }).state;
        } catch {
          for (const path of file.atomicPaths ?? []) unreadablePaths.add(path);
          continue; // its pull request cannot be read: the file waits, out of this batch
        }
        if (state === "CLOSED") {
          yield* setAside(file, { reason: `its landing pull request ${file.prUrl} was closed without a merge` }, mainBlob);
          continue;
        }
      }
      if (mainBlob !== file.baseBlob) {
        yield* setAside(file, {
          reason: `origin/main changed ${file.relPath} after this edit was staged (base ${file.baseBlob}, main ${mainBlob ?? "deleted"}); the copy on main stands`,
        }, mainBlob);
        continue;
      }
      batch.push({ ...file, blob });
    }
    const discardIncompleteGroups = function* (files: typeof batch): Generator<LandingAsk, void, AskReply> {
      const incomplete = files.filter((file) => file.atomicPaths?.some((path) =>
        !files.some((member) => member.relPath === path && isDeepStrictEqual(member.atomicPaths, file.atomicPaths))));
      for (const file of incomplete) {
        yield* setAside(file, { reason: "another member of the atomic landing was removed or changed" }, yield* mainBlobOf(file.relPath));
      }
      files.splice(0, files.length, ...files.filter((file) => !incomplete.includes(file)));
    };
    batch.splice(0, batch.length, ...batch.filter((file) => !unreadablePaths.has(file.relPath)));
    yield* discardIncompleteGroups(batch);
    if (batch.length === 0) return yield* nothingToRebuild();
    if (rebuilding !== undefined && destinationGateFailed(rebuilding)) {
      const gate = yield* gateFindingsOf(rebuilding);
      const waiting = batch.map(f => f.relPath);
      if ("unread" in gate) return yield* gateFindingsUnread(rebuilding, gate.unread, waiting);
      const named = new Set(gate.findings.map(g => g.path));
      const rejected: Array<{ relPath: string; blob: string; content: string }> = [];
      try {
        for (const relPath of named) {
          const blob = (yield* net.git(["rev-parse", "--verify", `${rebuilding.headRefOid}:${relPath}`])).trim();
          rejected.push({ relPath, blob, content: yield* net.git(["cat-file", "blob", blob]) });
        }
      } catch (error) {
        const reason = String((error as Error)?.message ?? error);
        return yield* gateFindingsUnread(rebuilding, `the task files refused in run ${gate.runId} cannot be read from the pull request head: ${reason}`, waiting);
      }
      for (const file of rejected) {
        const finding = gate.findings.filter(g => g.path === file.relPath).map(g => g.finding).join(" | ");
        const reason = `the plan destination gate refused it: ${finding} (run ${gate.runId})`;
        const pending = batch.findIndex(f => f.relPath === file.relPath && f.blob === file.blob);
        const saved = join(taskFilesRefusedRoot(stateRoot), file.relPath);
        // A failed rebuild may see the same red head again. Keep the first set-aside row for its saved bytes.
        if (pending < 0 && rememberedRecordRefusal(stateRoot, file.relPath, file.blob)?.reason === reason &&
          existsSync(saved) && readFileSync(saved, "utf8") === file.content) continue;
        const first_refused_at = (opts.clock ?? systemClock).iso();
        rememberRecordRefusal(stateRoot, { path: file.relPath, blob: file.blob, rules: [DESTINATION_GATE_RULE], failures: [], reason, first_refused_at });
        opts.log?.("task_files_landing.refusal_remembered", { path: file.relPath, blob: file.blob, rule: DESTINATION_GATE_RULE, lane, run_id: gate.runId });
        const stagedFile = batch[pending];
        yield* setAside(stagedFile ?? file, { reason, rules: [DESTINATION_GATE_RULE] }, stagedFile?.baseBlob ?? null);
        if (stagedFile !== undefined) batch.splice(pending, 1);
      }
      batch.splice(0, batch.length, ...batch.filter((f) => !named.has(f.relPath)));
      yield* discardIncompleteGroups(batch);
      if (batch.length === 0) return yield* nothingToRebuild();
    }

    // A proof can start passing on main while the preflight judges the pinned tree.
    const landedWhileJudged = function* (failures: PlanPrPreflightResult["failures"], files: typeof batch): Generator<LandingAsk, boolean, AskReply> {
      const namesStagedPath = failures.some(failure => failure.check === PROOF_DISCRIMINATION_RULE &&
        [failure.firstLine, ...(failure.lines ?? [])].some(line => {
          const path = /^grep:\s+.+\s+in\s+(\S+)\s*$/.exec(provedOfLine(line) ?? "")?.[1];
          return files.some(file => file.relPath === path);
        }));
      if (!namesStagedPath) return false;
      const latest = yield* fetchMain();
      if (latest === mainSha) return false;
      const remaining: typeof batch = [];
      for (const file of files) {
        if ((yield* mainBlobAt(latest, file.relPath)) === file.blob) removeLandedTaskFile(file);
        else remaining.push(file);
      }
      if (remaining.length === files.length) return false;
      files.splice(0, files.length, ...remaining);
      return true;
    };
    const batchPaths = batch.map((file) => file.relPath);
    if (new Set(batchPaths).size !== batchPaths.length) return hold("two staged edits share an atomic landing path");
    let landing = batch;
    let verdict = yield* verdictOf(landing);
    if (!verdict.ok && (yield* landedWhileJudged(verdict.failures, batch))) {
      yield* discardIncompleteGroups(batch);
      if (batch.length === 0) return yield* nothingToRebuild();
      verdict = yield* verdictOf(batch);
    }
    if (!verdict.ok) {
      const green: typeof batch = [];
      let mainRed = false;
      let unread = "";
      const tested = new Set<string>();
      for (const file of batch) {
        if (tested.has(file.relPath)) continue;
        const unit = file.atomicPaths === undefined ? [file] :
          batch.filter((member) => isDeepStrictEqual(member.atomicPaths, file.atomicPaths));
        for (const member of unit) tested.add(member.relPath);
        const alone = unit.length === batch.length ? verdict : yield* verdictOf(unit);
        if (alone.ok) {
          if (alone.timedOut === undefined) green.push(...unit);
          continue;
        }
        const probe = yield* mainRedOf(alone);
        if (probe.mainRed && alone.ownRecordsRed === undefined) {
          mainRed = true;
          if (alone.ownLintUnread !== undefined) unread = `; its own records could not be linted: ${alone.ownLintUnread}`;
        } else for (const member of unit) {
          yield* setAside(member, { reason: refusalText(alone.failures), failures: alone.failures, mainSha: yield* freshMain(), ...probe }, member.baseBlob);
        }
      }
      if (mainRed) return hold(`origin/main is red at ${yield* freshMain()}, so no file was set aside and the landing waits for main to move${unread}`);
      if (green.length === 0) return yield* nothingToRebuild();
      if (green.length === batch.length) return hold(`each file passes the plan preflight alone and the batch fails: ${refusalText(verdict.failures)}`);
      landing = green;
      verdict = yield* verdictOf(landing);
      if (!verdict.ok) return hold(`the files that pass alone fail together: ${refusalText(verdict.failures)}`);
    }
    if (verdict.timedOut !== undefined) return hold(`${noVerdictText(verdict.timedOut)}, so the landing waits`);

    // W1-T13209: the preflight takes minutes and another caller may have opened the pull request meanwhile.
    const sealedAfter = yield* sealed();
    if (sealedAfter) return sealedAfter;

    // ── push once, then open the pull request ──
    const paths = landing.map((f) => f.relPath);
    const treeSha = yield* treeOf(landing);
    const tipSha = (yield* refreshLandingRef(net, kind.branch)) ? (yield* net.git(["rev-parse", `origin/${kind.branch}`])).trim() : undefined;
    if (rebuilding !== undefined && tipSha !== rebuilding.headRefOid) {
      return hold(`${kind.branch} is at ${tipSha ?? "no commit"}, not the head ${rebuilding.headRefOid} this rebuild replaces, so another writer has it`);
    }
    const sameTree = tipSha !== undefined && (yield* net.git(["rev-parse", `${tipSha}^{tree}`])).trim() === treeSha;
    // A missing trigger needs a fresh SHA even when the tree is unchanged.
    const retryMissingChecks = rebuilding?.missingChecksReason !== undefined;

    // W1-T16453: keep the tested tree on its pinned main and check its paths against a fresh fetch before publishing.
    // Main can still move after the check because the push lease covers only the landing branch.
    const latestMain = yield* fetchMain();
    if (latestMain !== mainSha) {
      const movedOnMain: Array<{ file: (typeof landing)[number]; main: string | null }> = [];
      for (const file of landing) {
        const main = yield* mainBlobAt(latestMain, file.relPath);
        if (main !== file.baseBlob) movedOnMain.push({ file, main });
      }
      if (movedOnMain.length > 0) {
        for (const { file, main } of movedOnMain) {
          yield* setAside(file, {
            reason: `origin/main changed ${file.relPath} while the plan preflight ran (base ${file.baseBlob ?? "no file"}, main ${main ?? "no file"}); the copy on main stands`,
          }, main);
        }
        const movedPaths = new Set(movedOnMain.map(({ file }) => file.relPath));
        yield* discardIncompleteGroups(landing.filter((file) => !movedPaths.has(file.relPath)));
        if (queued().length === 0) return yield* nothingToRebuild();
        return hold(`origin/main moved ${[...movedPaths].join(", ")} during the plan preflight, so those edits were set aside and nothing is pushed`);
      }
    }

    if (sameTree && rebuilding !== undefined && !retryMissingChecks) return waitBehind(rebuilding, rebuilding, { unchanged: true });
    if (!sameTree || retryMissingChecks) {
      const commitSha = yield* commitOf(treeSha, paths);
      assertLiveWriteAllowed("git-push", `pushing the ${kind.branch} branch`);
      try {
        yield* net.git(["push", `--force-with-lease=refs/heads/${kind.branch}:${tipSha ?? ""}`, "origin", `${commitSha}:refs/heads/${kind.branch}`]);
      } catch (e) {
        const reason = lostLease(e)
          ? `${kind.branch} moved while this batch was built, so another writer has it and the landing waits`
          : pushFailure(kind.branch, e);
        return wait(reason);
      }
      result.pushed = true;
    }
    // W1-T13209: a listing can miss an open pull request, so its body is rewritten from this commit's files.
    const { prUrl, error } = yield* ensurePrOpen(kind, net, taskFilesPrBody(landing), opts.requestReview, true);
    if (!prUrl) return wait(`pushed to ${kind.branch} but ${error ?? "its pull request did not open"}`);
    settle(prUrl, new Set(paths));
    for (const file of landing) {
      const { abs, relPath: _path, blob: _blob, ...meta } = file;
      writeStagedTaskFile(abs, undefined, { ...meta, prUrl });
    }
    result.prUrl = prUrl;
    result.landed = paths;
    opts.log?.("task_files_landing.opened", {
      branch: kind.branch, pr_url: prUrl, files: paths, pushed: result.pushed,
      ...(verdict.mainRedPassed === undefined ? {} : { main_red_passed: verdict.mainRedPassed }),
      ...(verdict.holdEndPassed === undefined ? {} : { hold_end_passed: verdict.holdEndPassed }),
      ...(rebuilding === undefined ? {} : { rebuilt: {
        head_sha: rebuilding.headRefOid, checks: rebuilding.checks, failing_checks: rebuilding.failing,
        ...(retryMissingChecks ? { reason: rebuilding.missingChecksReason } : {}),
      } }),
    });
    return wait(error);
  } catch (e) {
    result.error = e == null ? String(e) : causeChain(e);
    try {
      result.waiting = queued().map((f) => f.relPath);
    } catch {
      // The queue is unreadable too; the error above already names the failed call.
    }
    return result;
  } finally {
    if (giveBackIds) yield* giveBackIds();
    if (scratchDir) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of a temp dir; never let this mask the result above
      }
    }
  }
}
