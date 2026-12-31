import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { holderFromLsRemote, type Awaitable, type ClaimGitDeps, type ClaimGitDepsAsync, type GitAnswer } from "./dispatch-claim.js";
import { fixedClock } from "./clock.js";
import { sameHost } from "./host-identity.js";
import { classifyPushFailure } from "./task-id-reservation.js";
import { assertClaimRefPushAllowed, assertClaimRefPushAllowedAsync } from "./live-write-guard.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { parse as parseYaml } from "yaml";
import { observeFeedbackAdmission } from "./authority.js";
import type { FeedbackAdmissionContext } from "./contributor-admission.js";
import { assertOneFeedbackCopy, feedbackReadRoots, instanceStateDir, WAITING_TASK_DRAFT } from "./feedback.js";
import { feedbackRecordDigest, waitingNoteClosures } from "./feedback-landing.js";
import { planDestinationRepository } from "./plan-destination.js";

/**
 * The daemon's second work-generating rung (recon-DC #2): claims and fires at most one feedback
 * entry per poll, so the backlog does not grow unbounded while the retro rung is the only other
 * thing that creates work.
 *
 * PURE decision half; the daemon's poll loop (daemon.ts) is the effecting half that reads the
 * marker and lock, calls the functions below, and performs the fire. Three independent bounds
 * must all pass: `enabled` (default false), the floor between fires (`minIntervalMinutes`), and
 * a rolling 24h cap (`maxPerDay`). A missing or corrupt marker fails closed (readAutoTriageMarker).
 *
 * The cross-host claim below (triageClaimRef) exists because the task id is minted before the
 * claim is taken, so two lanes can otherwise both start triaging the same entry — mirroring
 * task-id-reservation.ts's reserveTaskIdRemote, except a losing lane must refuse rather than
 * retry, since a second verdict on one entry can never merge.
 *
 * Why: the cost figures and collision incidents — docs/forensics/auto-triage.md#module-header.
 */

/** The lock both the daemon rung and the `rmd triage` CLI path acquire, so a hand-run during a
 *  fire is refused loudly rather than racing it. */
export function triageLockPath(root: string): string {
  return join(root, "state", "triage.lock");
}

// The cross-host triage claim (W1-T1132): triageLockPath above protects one host; this claim
// races a create-if-absent git ref on origin (same substrate as reserveTaskIdRemote in
// task-id-reservation.ts), taken BEFORE the Architect call since an open-PR check alone cannot
// see a triage still in flight.
// Why: the collision incident — docs/forensics/auto-triage.md#the-cross-host-triage-claim.

/** The ref one feedback id's triage claim occupies — under `refs/rmd-triage/`, invisible to a
 *  plain `git clone`/`fetch` and to `git ls-remote --heads`, matching `refs/rmd-id/`'s reasoning. */
export function triageClaimRef(feedbackId: string): string {
  return `${TRIAGE_CLAIM_NAMESPACE}${feedbackId}`;
}

/** The ref namespace every triage claim lives under. */
export const TRIAGE_CLAIM_NAMESPACE = "refs/rmd-triage/";

/** One claim attempt's outcome. `taken` is contention; `unreachable` is a failed READ of the
 *  world and must never be read as "free" — see {@link decideTriageClaim}'s fail-closed arm. */
export type TriageClaimOutcome = "created" | "taken" | "unreachable";

/** Whether this lane may proceed, and the sentence a human or a ledger row gets either way. */
export interface TriageClaimDecision {
  readonly proceed: boolean;
  readonly reason: string;
}

/**
 * PURE. Turns one claim attempt's outcome into the proceed/refuse verdict and its wording. An
 * unreachable origin refuses rather than proceeding optimistically — proceeding once produced
 * two unmergeable verdicts for the same entry.
 * Why: docs/forensics/auto-triage.md#decidetriageclaim (#2452/#2462).
 */
export function decideTriageClaim(
  outcome: TriageClaimOutcome,
  ctx: { feedbackId: string; holder?: string; stderr?: string },
): TriageClaimDecision {
  if (outcome === "created") return { proceed: true, reason: `claimed ${triageClaimRef(ctx.feedbackId)} for this run` };
  if (outcome === "taken") {
    // Name the holder, not just "someone else": a ref and an anchor an operator can inspect.
    const held = ctx.holder ? ` (held by ${ctx.holder})` : "";
    return {
      proceed: false,
      reason:
        `feedback#${ctx.feedbackId} is already being triaged by another lane — ${triageClaimRef(ctx.feedbackId)}${held}. ` +
        `Refusing before the Architect call: a second verdict for one entry either contradicts the first ` +
        `(neither can merge) or rediscovers it (the call is spent for nothing).`,
    };
  }
  return {
    proceed: false,
    reason:
      `cannot reach origin to claim ${triageClaimRef(ctx.feedbackId)} — refusing rather than triaging ` +
      `optimistically, which is the behaviour that spent two Architect calls on verdicts that could not merge` +
      (ctx.stderr?.trim() ? `; git said: ${ctx.stderr.trim()}` : ""),
  };
}

/**
 * PURE. Does main show an outcome for this feedback entry? Either a merged commit subject names
 * it (a plain substring, never a regex), or its status on origin/main is not `new`. W1-T12198:
 * the shared feedback landing merges under a subject that names no feedback id.
 */
export function feedbackOutcomeObserved(subjects: readonly string[], feedbackId: string, landedStatus?: string): boolean {
  return subjects.some((s) => s.includes(feedbackId)) || (landedStatus !== undefined && landedStatus !== "new");
}

/** The evidence-arm inputs. Each is read lazily, and only for an id whose claim is held. */
interface TriageOutcomeEvidence {
  mergedSubjects?: () => readonly string[];
  /** The entry's `status:` on origin/main; `undefined` when it cannot be read. */
  landedStatus?: (feedbackId: string) => string | undefined;
}

function outcomeObservedFor(feedbackId: string, evidence: TriageOutcomeEvidence): boolean {
  return feedbackOutcomeObserved(evidence.mergedSubjects?.() ?? [], feedbackId, evidence.landedStatus?.(feedbackId));
}

/** Which release arm applies. `liveness` (W1-T4769) is the fourth, and still no bare timer: it
 *  fires only on a {@link TriageClaimLiveness} verdict from {@link assessTriageClaimLiveness}. */
export type TriageClaimReleaseArm = "holder" | "evidence" | "liveness" | "operator";

export interface TriageClaimReleaseDecision {
  readonly arm: TriageClaimReleaseArm;
  readonly release: boolean;
  readonly reason: string;
}

/**
 * PURE and clock-free. Arms, checked in order: the lane that took the claim releases it on
 * completion (`holder`); any host may release a claim whose entry already has a merged outcome
 * (`evidence`); a claim whose holder shows NEGATIVE LIVENESS EVIDENCE releases on `liveness` — the
 * verdict is computed by {@link assessTriageClaimLiveness}, which owns the only clock, so this
 * function only reads a verdict it is handed; anything else needs an operator.
 * Why: why a bare timer was rejected and why this arm is not one —
 * docs/forensics/auto-triage.md#decidetriageclaimrelease.
 */
export function decideTriageClaimRelease(i: {
  heldByThisRun: boolean;
  outcomeObserved: boolean;
  feedbackId: string;
  liveness?: TriageClaimLiveness;
}): TriageClaimReleaseDecision {
  if (i.heldByThisRun) return { arm: "holder", release: true, reason: `this run holds ${triageClaimRef(i.feedbackId)} and is done with it` };
  if (i.outcomeObserved)
    return {
      arm: "evidence",
      release: true,
      reason: `feedback#${i.feedbackId} already has a merged triage outcome, so its claim is stale and any host may drop it`,
    };
  if (i.liveness?.releasable === true) return { arm: "liveness", release: true, reason: `${triageClaimRef(i.feedbackId)}: ${i.liveness.reason}` };
  return {
    arm: "operator",
    release: false,
    reason:
      `${triageClaimRef(i.feedbackId)} is held by another lane with no merged outcome yet — leaving it` +
      (i.liveness ? ` (${i.liveness.reason})` : "") +
      `. Cross-host liveness is not decidable from here, so clearing it is an operator call: ` +
      `git push origin :${triageClaimRef(i.feedbackId)}`,
  };
}

/**
 * How long a claim's holder may be silent in the ledger before it counts as dead. Derived from the
 * triage lane's own shape, not a free number: the longest stretch that lane goes without writing a
 * row is the Architect call, which costs minutes (see the module header), and everything around it
 * (`triage.claim`, mint, PR open, CI wait, review) writes rows. Two hours is more than ten such
 * calls back to back, so a healthy triage is never inside it.
 */
export const TRIAGE_CLAIM_LIVENESS_WINDOW_MS = 2 * 60 * 60 * 1000;

/** BACKSTOP: several windows. Past it an UNOBSERVABLE holder (one this ledger has never seen, or
 *  whose anchor does not parse) is released on age alone, and says so. */
export const TRIAGE_CLAIM_AGE_ONLY_CEILING_MS = 6 * TRIAGE_CLAIM_LIVENESS_WINDOW_MS;

/** How far before the claim a row from the holder's host still proves this ledger can see it. */
export const TRIAGE_CLAIM_HOST_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** The holder identity `gitTriageClaimReserver.mintAnchor` writes into the anchor commit message. */
export interface TriageClaimHolder {
  readonly pid: number;
  readonly host: string;
  readonly claimedAt: string;
}

/** PURE. Parses `rmd-triage claim <pid>@<host> <iso>`; `undefined` when it does not match. */
export function parseTriageClaimAnchorMessage(message: string): TriageClaimHolder | undefined {
  const m = /^rmd-triage claim (\d+)@(\S+) (\d{4}-\d{2}-\d{2}T\S+)\s*$/m.exec(message);
  if (!m) return undefined;
  if (Number.isNaN(Date.parse(m[3]))) return undefined;
  return { pid: Number(m[1]), host: m[2], claimedAt: m[3] };
}

/** The slice of a ledger row the assessor reads. */
export interface TriageLivenessRow {
  readonly ts?: unknown;
  readonly host?: unknown;
  readonly actor_pid?: unknown;
}

/** The assessor's named verdict — never a boolean. */
export type TriageClaimLivenessVerdict = "dead" | "alive" | "unobservable";

export interface TriageClaimLiveness {
  readonly verdict: TriageClaimLivenessVerdict;
  /** True when {@link decideTriageClaimRelease} may drop the claim on the liveness arm. */
  readonly releasable: boolean;
  /** `silent` = negative evidence; `age-only` = the second tier, no evidence either way. */
  readonly tier?: "silent" | "age-only";
  readonly reason: string;
  readonly holderHost?: string;
  readonly holderPid?: number;
  readonly claimedAt?: string;
  /** Latest row seen from the holder's host, if any. */
  readonly lastHostRowTs?: string;
}

/**
 * PURE. Judges whether a claim's holder is still alive from the ledger rows it can see. `rows`
 * is `undefined` when the ledger union was unreadable — that is `unobservable`, never `dead`,
 * since compaction prunes the live file and a missing row is not evidence of silence.
 *
 *  - `alive`: the claim is younger than `windowMs`, or the holder's own `host` + `actor_pid`
 *    wrote a row inside the last window. (Not merely "after the claim": the holder's own
 *    `triage.claim` row is written right after the anchor, so that test could never fail.)
 *  - `dead`: older than the window, AND rows from that host are visible (the positive control that
 *    this ledger can see the host at all), AND none from that host + pid inside the window.
 *  - `unobservable`: anchor did not parse, rows unreadable, or the host was never seen. Releasable
 *    only past {@link TRIAGE_CLAIM_AGE_ONLY_CEILING_MS}, as tier `age-only`.
 */
export function assessTriageClaimLiveness(i: {
  holder: TriageClaimHolder | undefined;
  rows: readonly TriageLivenessRow[] | undefined;
  now: Date;
  windowMs?: number;
  ceilingMs?: number;
}): TriageClaimLiveness {
  const windowMs = i.windowMs ?? TRIAGE_CLAIM_LIVENESS_WINDOW_MS;
  const ceilingMs = i.ceilingMs ?? TRIAGE_CLAIM_AGE_ONLY_CEILING_MS;
  const nowMs = i.now.getTime();
  const claimedAt = i.holder?.claimedAt;
  const claimedMs = claimedAt === undefined ? Number.NaN : Date.parse(claimedAt);
  const ageMs = nowMs - claimedMs;
  const base = { holderHost: i.holder?.host, holderPid: i.holder?.pid, claimedAt };
  const mins = (ms: number): number => Math.round(ms / 60_000);
  if (!Number.isNaN(ageMs) && ageMs < windowMs)
    return { ...base, verdict: "alive", releasable: false, reason: `claimed ${mins(ageMs)}m ago, inside the ${mins(windowMs)}m liveness window` };

  const unobservable = (why: string, lastHostRowTs?: string): TriageClaimLiveness => {
    const past = !Number.isNaN(ageMs) && ageMs >= ceilingMs;
    const hours = Math.round(ceilingMs / 3_600_000);
    return {
      ...base,
      lastHostRowTs,
      verdict: "unobservable",
      releasable: past,
      tier: past ? "age-only" : undefined,
      reason: past
        ? `${why}; released on AGE ALONE — no liveness evidence either way, claim older than ${hours}h`
        : `${why}; not released as dead — only an age-only release past ${hours}h applies`,
    };
  };
  if (i.holder === undefined) return unobservable("the claim anchor does not name a holder");
  if (i.rows === undefined) return unobservable("the ledger union was unreadable");

  let hostSeen = false;
  let lastHostTs: string | undefined;
  let lastHostMs = Number.NEGATIVE_INFINITY;
  let lastHolderMs = Number.NEGATIVE_INFINITY;
  for (const row of i.rows) {
    if (!sameHost(row.host, i.holder.host) || typeof row.ts !== "string") continue;
    const t = Date.parse(row.ts);
    if (Number.isNaN(t) || t < claimedMs - TRIAGE_CLAIM_HOST_LOOKBACK_MS) continue;
    hostSeen = true;
    if (t > lastHostMs) {
      lastHostMs = t;
      lastHostTs = row.ts;
    }
    if (row.actor_pid === i.holder.pid && t > lastHolderMs) lastHolderMs = t;
  }
  if (!hostSeen) return unobservable(`this ledger has never seen host ${i.holder.host}`);
  if (nowMs - lastHolderMs < windowMs)
    return {
      ...base,
      lastHostRowTs: lastHostTs,
      verdict: "alive",
      releasable: false,
      reason: `host ${i.holder.host} pid ${i.holder.pid} wrote a ledger row inside the last ${mins(windowMs)}m`,
    };
  return {
    ...base,
    lastHostRowTs: lastHostTs,
    verdict: "dead",
    releasable: true,
    tier: "silent",
    reason: `holder ${i.holder.pid}@${i.holder.host} claimed at ${claimedAt} and wrote no ledger row in the last ${mins(windowMs)}m (host last seen ${lastHostTs})`,
  };
}

/** The one I/O seam. Every method is a git round trip; every decision above is pure and tested
 *  without one. */
export interface TriageClaimReserver {
  /** A payload unique to THIS writer — two writers must never produce the same value, or the
   *  create-if-absent stops discriminating and the claim silently stops claiming. */
  mintAnchor(): string;
  /** Create-if-absent of {@link triageClaimRef}. Never throws: an unreachable remote is an
   *  OUTCOME, because a throw at this seam reads identically to contention at the caller. */
  attempt(feedbackId: string, anchor: string): TriageClaimOutcome;
  /** The anchor currently at the claim ref, or `undefined` when absent or unreadable. */
  holder(feedbackId: string): string | undefined;
  /** Delete the claim ref. `expect` makes the delete conditional on the ref still carrying THAT
   *  anchor, so the holder arm can never delete a claim that has since become someone else's. */
  drop(feedbackId: string, opts?: { expect?: string }): boolean;
  /** W1-T4769: the commit MESSAGE of the anchor at the claim ref (`rmd-triage claim <pid>@<host> <iso>`),
   *  or `undefined` when absent or unfetchable. Optional so existing reservers stay valid. */
  holderMessage?(feedbackId: string): string | undefined;
  /** W1-T4769: every feedback id currently claimed, with its ref sha, from ONE `ls-remote` of
   *  `refs/rmd-triage/*`. `undefined` when the namespace is unreadable — NOT an empty map. */
  claimedIds?(): ReadonlyMap<string, string> | undefined;
  /** The last mint's or attempt's git stderr, `undefined` on success or none yet; optional. */
  lastAttemptStderr?(): string | undefined;
}

/** {@link TriageClaimReserver}, awaitable: its sync git held the daemon loop (~543 s per 17 h,
 *  2026-10-06). Every composite below awaits each value, so a sync reserver still fits. */
export interface TriageClaimReserverAsync {
  mintAnchor(): Awaitable<string>;
  attempt(feedbackId: string, anchor: string): Awaitable<TriageClaimOutcome>;
  holder(feedbackId: string): Awaitable<string | undefined>;
  drop(feedbackId: string, opts?: { expect?: string }): Awaitable<boolean>;
  holderMessage?(feedbackId: string): Awaitable<string | undefined>;
  claimedIds?(): Awaitable<ReadonlyMap<string, string> | undefined>;
  lastAttemptStderr?(): string | undefined;
}

function triageAnchorMessage(): string {
  return `rmd-triage claim ${process.pid}@${hostname()} ${new Date().toISOString()}`;
}

function triagePushArgs(feedbackId: string, anchor: string): string[] {
  return ["push", "origin", `${anchor}:${triageClaimRef(feedbackId)}`];
}

function triageDropArgs(feedbackId: string, expect: string | undefined): string[] {
  const ref = triageClaimRef(feedbackId);
  return expect ? ["push", `--force-with-lease=${ref}:${expect}`, "origin", `:${ref}`] : ["push", "origin", `:${ref}`];
}

function triageAttemptOutcome(res: GitAnswer): TriageClaimOutcome {
  return res.status === 0 ? "created" : classifyPushFailure(res.stderr);
}

function messageFromFetchHeadLog(res: GitAnswer): string | undefined {
  return res.status === 0 ? res.stdout : undefined;
}

function triageIdsFromLsRemote(res: GitAnswer): ReadonlyMap<string, string> | undefined {
  if (res.status !== 0) return undefined;
  const out = new Map<string, string>();
  for (const line of res.stdout.split("\n")) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref?.startsWith(TRIAGE_CLAIM_NAMESPACE)) out.set(ref.slice(TRIAGE_CLAIM_NAMESPACE.length), sha);
  }
  return out;
}

/** The anchor commit, or `""` with the failing step's stderr: an empty anchor pushed as
 *  `:<ref>` would DELETE the ref, so {@link claimTriage} refuses it as `unreachable`. */
function anchorFromCommitTree(res: GitAnswer): { anchor: string; stderr?: string } {
  if (res.status === 0) return { anchor: res.stdout.trim() };
  return { anchor: "", stderr: `minting the claim anchor failed: ${res.stderr.trim()}` };
}

/**
 * The real reserver: an orphan commit over the empty tree pushed to the entry's own ref (no
 * `-p`, mirroring `gitRemoteRefReserver`) so this writer's payload is unrelated to every other's.
 * The commit message carries pid+host+time for an operator inspecting a stuck claim.
 */
export function gitTriageClaimReserver(deps: ClaimGitDeps): TriageClaimReserver {
  let lastStderr: string | undefined;
  return {
    lastAttemptStderr: () => lastStderr,
    mintAnchor() {
      if (deps.anchor) return deps.anchor();
      const tree = deps.run(["hash-object", "-t", "tree", "/dev/null"]);
      const minted = anchorFromCommitTree(tree.status === 0 ? deps.run(["commit-tree", tree.stdout.trim(), "-m", triageAnchorMessage()]) : tree);
      lastStderr = minted.stderr;
      return minted.anchor;
    },
    attempt(feedbackId, anchor) {
      assertClaimRefPushAllowed(deps.run, triageClaimRef(feedbackId));
      const res = deps.run(triagePushArgs(feedbackId, anchor));
      lastStderr = res.status === 0 ? undefined : res.stderr;
      return triageAttemptOutcome(res);
    },
    holder(feedbackId) {
      return holderFromLsRemote(deps.run(["ls-remote", "origin", triageClaimRef(feedbackId)]));
    },
    holderMessage(feedbackId) {
      if (deps.run(["fetch", "origin", triageClaimRef(feedbackId)]).status !== 0) return undefined;
      return messageFromFetchHeadLog(deps.run(["log", "-1", "--format=%B", "FETCH_HEAD"]));
    },
    claimedIds() {
      return triageIdsFromLsRemote(deps.run(["ls-remote", "origin", `${TRIAGE_CLAIM_NAMESPACE}*`]));
    },
    drop(feedbackId, opts = {}) {
      assertClaimRefPushAllowed(deps.run, triageClaimRef(feedbackId));
      return deps.run(triageDropArgs(feedbackId, opts.expect)).status === 0;
    },
  };
}

/** {@link gitTriageClaimReserver}, awaited: the same argv and the same parse of every git answer,
 *  so the two cannot drift; run it through `gitClaimRunnerAsync`, whose timeout reads `unreachable`. */
export function gitTriageClaimReserverAsync(deps: ClaimGitDepsAsync): TriageClaimReserverAsync {
  let lastStderr: string | undefined;
  return {
    lastAttemptStderr: () => lastStderr,
    async mintAnchor() {
      if (deps.anchor) return deps.anchor();
      const tree = await deps.run(["hash-object", "-t", "tree", "/dev/null"]);
      const minted = anchorFromCommitTree(tree.status === 0 ? await deps.run(["commit-tree", tree.stdout.trim(), "-m", triageAnchorMessage()]) : tree);
      lastStderr = minted.stderr;
      return minted.anchor;
    },
    async attempt(feedbackId, anchor) {
      await assertClaimRefPushAllowedAsync(deps.run, triageClaimRef(feedbackId));
      const res = await deps.run(triagePushArgs(feedbackId, anchor));
      lastStderr = res.status === 0 ? undefined : res.stderr;
      return triageAttemptOutcome(res);
    },
    async holder(feedbackId) {
      return holderFromLsRemote(await deps.run(["ls-remote", "origin", triageClaimRef(feedbackId)]));
    },
    async holderMessage(feedbackId) {
      if ((await deps.run(["fetch", "origin", triageClaimRef(feedbackId)])).status !== 0) return undefined;
      return messageFromFetchHeadLog(await deps.run(["log", "-1", "--format=%B", "FETCH_HEAD"]));
    },
    async claimedIds() {
      return triageIdsFromLsRemote(await deps.run(["ls-remote", "origin", `${TRIAGE_CLAIM_NAMESPACE}*`]));
    },
    async drop(feedbackId, opts = {}) {
      await assertClaimRefPushAllowedAsync(deps.run, triageClaimRef(feedbackId));
      return (await deps.run(triageDropArgs(feedbackId, opts.expect))).status === 0;
    },
  };
}

/** What a claim attempt hands back: the verdict, and — only when this lane WON — the anchor the
 *  release arm needs. */
export interface TriageClaimResult extends TriageClaimDecision {
  readonly anchor?: string;
  /** Set when contention was met AND the holder's claim was dropped as stale on the evidence arm. */
  readonly staleReleased?: boolean;
}

/**
 * Takes the claim for `feedbackId`, or refuses. On contention this also runs the release's
 * evidence arm, since the losing lane holds fresh proof of whether the entry is already done —
 * a stale claim is dropped for the next lane instead of blocking it either way. An empty anchor
 * (a failed mint) is refused as `unreachable` and never pushed: `:<ref>` would delete the ref.
 */
export async function claimTriage(
  feedbackId: string,
  reserver: TriageClaimReserverAsync,
  opts: TriageOutcomeEvidence = {},
): Promise<TriageClaimResult> {
  const anchor = await reserver.mintAnchor();
  if (!anchor) return decideTriageClaim("unreachable", { feedbackId, stderr: reserver.lastAttemptStderr?.() ?? "the claim anchor came back empty" });
  const outcome = await reserver.attempt(feedbackId, anchor);
  if (outcome === "created") return { ...decideTriageClaim(outcome, { feedbackId }), anchor };
  const holder = outcome === "taken" ? await reserver.holder(feedbackId) : undefined;
  const decision = decideTriageClaim(outcome, { feedbackId, holder, stderr: reserver.lastAttemptStderr?.() });
  if (outcome !== "taken") return decision;
  const observed = outcomeObservedFor(feedbackId, opts);
  const released = await releaseTriageClaim(feedbackId, reserver, { outcomeObserved: observed });
  return { ...decision, reason: `${decision.reason} ${released.reason}`, staleReleased: released.dropped };
}

/** {@link decideTriageClaimRelease}'s verdict plus whether the ref was actually dropped. */
export interface TriageClaimReleaseResult extends TriageClaimReleaseDecision {
  readonly dropped: boolean;
}

/**
 * Applies the three-arm release. An `anchor` means this run is the holder (arm 1); otherwise the
 * decision falls to the evidence arm then the operator. {@link decideTriageClaimRelease} owns
 * the decision; this performs only the I/O it authorises.
 */
export async function releaseTriageClaim(
  feedbackId: string,
  reserver: TriageClaimReserverAsync,
  i: { anchor?: string; outcomeObserved?: boolean; liveness?: TriageClaimLiveness; heldSha?: string } = {},
): Promise<TriageClaimReleaseResult> {
  const decision = decideTriageClaimRelease({
    heldByThisRun: i.anchor !== undefined,
    outcomeObserved: i.outcomeObserved === true,
    feedbackId,
    liveness: i.liveness,
  });
  if (!decision.release) return { ...decision, dropped: false };
  // The liveness arm deletes conditionally on the sha it judged, so a claim that changed hands
  // between the judgement and the delete is never dropped.
  const expect = i.anchor ?? (decision.arm === "liveness" ? i.heldSha : undefined);
  return { ...decision, dropped: await reserver.drop(feedbackId, expect !== undefined ? { expect } : {}) };
}

/** What {@link sweepTriageClaims} learned. `held` is `undefined` when the claim namespace was
 *  unreadable — a third value the caller must see, never an empty set standing in for it. */
export interface TriageClaimSweep {
  readonly held: readonly string[] | undefined;
  readonly released: readonly string[];
}

/**
 * Reads the claim namespace ONCE, then for each claimed candidate judges the holder's liveness and
 * releases a dead one on the `liveness` arm, ledgering `triage.claim_released` with its evidence.
 * Returns the ids STILL held. `readRows` is called lazily and at most once, and only when some
 * claim is already past the window (a young claim needs no ledger to be `alive`). A reserver
 * without the optional methods yields `held: undefined` — today's behaviour.
 */
export async function sweepTriageClaims(
  candidates: readonly string[],
  reserver: TriageClaimReserverAsync,
  o: TriageOutcomeEvidence & {
    now: Date;
    /** Rows stamped at or after `sinceIso`, or `undefined` when the ledger union was unreadable. */
    readRows: (sinceIso: string) => readonly TriageLivenessRow[] | undefined;
    log: (step: string, extra?: Record<string, unknown>) => void;
  },
): Promise<TriageClaimSweep> {
  const claimed = await reserver.claimedIds?.();
  if (claimed === undefined) return { held: undefined, released: [] };
  const held: string[] = [];
  const released: string[] = [];
  let rows: readonly TriageLivenessRow[] | undefined;
  let rowsRead = false;
  for (const id of candidates) {
    const sha = claimed.get(id);
    if (sha === undefined) continue;
    const holder = parseTriageClaimAnchorMessage((await reserver.holderMessage?.(id)) ?? "");
    let liveness = assessTriageClaimLiveness({ holder, rows: undefined, now: o.now });
    if (liveness.verdict !== "alive" && holder !== undefined) {
      if (!rowsRead) {
        rowsRead = true;
        rows = o.readRows(fixedClock(Date.parse(holder.claimedAt) - TRIAGE_CLAIM_HOST_LOOKBACK_MS).iso());
      }
      liveness = assessTriageClaimLiveness({ holder, rows, now: o.now });
    }
    const result = await releaseTriageClaim(id, reserver, {
      outcomeObserved: outcomeObservedFor(id, o),
      liveness,
      heldSha: sha,
    });
    if (result.release) {
      o.log("triage.claim_released", {
        feedback_id: id,
        ref: triageClaimRef(id),
        arm: result.arm,
        tier: result.arm === "liveness" ? liveness.tier : undefined,
        dropped: result.dropped,
        reason: result.reason,
        verdict: liveness.verdict,
        holder_host: liveness.holderHost,
        holder_pid: liveness.holderPid,
        claimed_at: liveness.claimedAt,
        last_host_row_ts: liveness.lastHostRowTs,
      });
    }
    if (result.release && result.dropped) released.push(id);
    else held.push(id);
  }
  return { held, released };
}

/** {@link claimTriage} plus the one durable ledger row every caller needs, so every arm stays
 *  reachable from a unit test while the `run-task.ts` lane body only carries the call. */
export async function claimTriageWithLogging(
  log: (step: string, extra?: Record<string, unknown>) => void,
  feedbackId: string,
  reserver: TriageClaimReserverAsync,
  opts: TriageOutcomeEvidence = {},
): Promise<TriageClaimResult> {
  const result = await claimTriage(feedbackId, reserver, opts);
  log("triage.claim", {
    feedback_id: feedbackId,
    ref: triageClaimRef(feedbackId),
    proceed: result.proceed,
    stale_released: result.staleReleased === true,
    reason: result.reason,
  });
  return result;
}

/**
 * {@link releaseTriageClaim} for the HOLDER arm, plus its ledger row. Runs in a `finally`, so a
 * throw here must never replace the lane's real outcome with a release failure — the cost of
 * swallowing is one ref an operator drops by hand.
 */
export async function releaseTriageClaimWithLogging(
  log: (step: string, extra?: Record<string, unknown>) => void,
  feedbackId: string,
  reserver: TriageClaimReserverAsync,
  anchor: string,
): Promise<TriageClaimReleaseResult> {
  let result: TriageClaimReleaseResult;
  try {
    result = await releaseTriageClaim(feedbackId, reserver, { anchor });
  } catch (e) {
    result = {
      arm: "holder",
      release: true,
      dropped: false,
      reason: `releasing ${triageClaimRef(feedbackId)} threw: ${String((e as Error)?.message ?? e)}`,
    };
  }
  log("triage.claim_released", {
    feedback_id: feedbackId,
    ref: triageClaimRef(feedbackId),
    arm: result.arm,
    dropped: result.dropped,
    reason: result.reason,
  });
  return result;
}

/** Marker recording the last fire, so the interval and daily cap survive a daemon restart. */
export function autoTriageMarkerPath(root: string): string {
  return join(root, "state", "last-auto-triage.json");
}

export interface AutoTriageMarker {
  /** ISO timestamps of recent fires, newest last. Trimmed to the rolling window by the writer. */
  fires: string[];
  /** W1-T18218: when the last weekly follow-up batch started; absent when none did, or when the last one failed. */
  followUpBatchAt?: string;
  /** The last incident taken was an alarm, so the next one is an ordinary report; see {@link orderFeedbackByClass}. */
  alarmHadLastTurn?: boolean;
}

export type MarkerResolution =
  | { kind: "ok"; marker: AutoTriageMarker }
  | { kind: "absent" }
  | { kind: "corrupt" };

/**
 * Reads the marker. A malformed file resolves `corrupt`, NOT `absent` — the caller must fail
 * closed on it, matching the retro's marker handling, so a truncated write can never read as
 * "never fired" and re-authorise an unbounded run of spends.
 */
export function readAutoTriageMarker(path: string): MarkerResolution {
  if (!existsSync(path)) return { kind: "absent" };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return { kind: "corrupt" };
    const fires = (raw as AutoTriageMarker).fires;
    if (!Array.isArray(fires) || fires.some((f) => typeof f !== "string")) return { kind: "corrupt" };
    const { followUpBatchAt, alarmHadLastTurn } = raw as AutoTriageMarker;
    if (followUpBatchAt !== undefined && (typeof followUpBatchAt !== "string" || Number.isNaN(Date.parse(followUpBatchAt)))) return { kind: "corrupt" };
    return { kind: "ok", marker: { fires, ...(followUpBatchAt === undefined ? {} : { followUpBatchAt }), ...(alarmHadLastTurn === true ? { alarmHadLastTurn } : {}) } };
  } catch {
    return { kind: "corrupt" };
  }
}

/** Appends a fire and trims to the rolling window. Best-effort: a write failure is the caller's.
 *  `alarm` tells which of the two kinds of incident had this turn; leave it out for anything else, and the turn stays. */
export function recordAutoTriageFire(path: string, at: Date, windowMs: number, alarm?: boolean): AutoTriageMarker {
  const prior = readAutoTriageMarker(path);
  const kept =
    prior.kind === "ok"
      ? prior.marker.fires.filter((f) => at.getTime() - Date.parse(f) < windowMs && !Number.isNaN(Date.parse(f)))
      : [];
  const batchAt = prior.kind === "ok" ? prior.marker.followUpBatchAt : undefined;
  const marker: AutoTriageMarker = { fires: [...kept, at.toISOString()], ...(batchAt === undefined ? {} : { followUpBatchAt: batchAt }),
    ...((alarm ?? alarmHadLastTurn(prior)) ? { alarmHadLastTurn: true } : {}) };
  writeAutoTriageMarker(path, marker);
  return marker;
}

/**
 * W1-T18218: record that a follow-up batch starts at `at`, or, with `undefined`, that it failed. A failed batch is due
 * again, and {@link failedFireBackoff} spaces its retries. A corrupt marker is left alone, so it still fails closed.
 */
export function recordFollowUpBatch(path: string, at: Date | undefined): void {
  const prior = readAutoTriageMarker(path);
  if (prior.kind === "corrupt") return;
  writeAutoTriageMarker(path, { fires: prior.kind === "ok" ? prior.marker.fires : [], ...(at === undefined ? {} : { followUpBatchAt: at.toISOString() }),
    ...(alarmHadLastTurn(prior) ? { alarmHadLastTurn: true } : {}) });
}

export function alarmHadLastTurn(marker: MarkerResolution): boolean {
  return marker.kind === "ok" && marker.marker.alarmHadLastTurn === true;
}

function writeAutoTriageMarker(path: string, marker: AutoTriageMarker): void {
  // The directory is created, not assumed, or an absent marker reads as "no prior fire" forever
  // and every tick pays for a re-read.
  // Why: the incident this fixed — docs/forensics/auto-triage.md#recordautotriagefire.
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(marker, null, 2));
}

export interface AutoTriagePolicy {
  enabled: boolean;
  /** Floor between two fires — this repo's operator-ruled bound, and the only interval bound
   *  there is. Read directly, not gated behind a curve or any other mechanism. */
  minIntervalMinutes: number;
  /** Hard ceiling on a rolling 24h window — the only spend cap besides the floor above.
   *  Why: how this figure was sized — docs/forensics/auto-triage.md#autotriagepolicy-maxperday. */
  maxPerDay: number;
}

export const AUTO_TRIAGE_REFUSAL_REPEATED_STEP = "auto_triage.refusal_repeated";
const TRIAGE_PROGRESS_STEPS = ["pr.opened", "triage.grill_opened", "triage.closure_queued", "verdict"] as const;
const TRIAGE_PROGRESS: ReadonlySet<unknown> = new Set(TRIAGE_PROGRESS_STEPS);

export const AUTO_TRIAGE_FAILURE_STEPS = [
  "auto_triage.fired", "auto_triage.run_failed", "triage.relint_refused", "triage.error",
  ...TRIAGE_PROGRESS_STEPS, AUTO_TRIAGE_REFUSAL_REPEATED_STEP,
] as const;

interface FailedTriageFire {
  ts: number;
  checks: Set<string>;
}

function repeatedRefusal(
  failures: readonly FailedTriageFire[], receipts: readonly Record<string, unknown>[],
): { check: string; since: string } | undefined {
  const [first, second, third] = failures.slice(-3);
  if (third === undefined) return undefined;
  const common = [...third.checks].filter((check) => first.checks.has(check) && second.checks.has(check)).sort();
  const repeats = common.map((check) => {
    const before = failures.findLastIndex((fire) => !fire.checks.has(check));
    return { check, since: fixedClock(failures[before + 1].ts).iso() };
  });
  if (repeats.some(({ check, since }) => receipts.some((row) => row.check === check && row.since === since))) return undefined;
  return repeats[0];
}

/** Consecutive failed fires since triage made progress or the entry's content changed. */
export function failedFireBackoff(
  rows: readonly Record<string, unknown>[], feedbackId: string, minIntervalMinutes: number,
  now: Date, contentChangedAt?: string,
): { failures: number; backedOff: boolean; retryAtMs?: number; repeatedRefusal?: ReturnType<typeof repeatedRefusal> } {
  const changedMs = Date.parse(contentChangedAt ?? "");
  const taskId = `TRIAGE-${feedbackId}`;
  const relevant = rows.filter((row) => row.feedback === feedbackId || row.task_id === taskId)
    .map((row) => ({ row, ts: typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN }))
    .filter(({ ts }) => Number.isFinite(ts))
    .sort((a, b) => a.ts - b.ts);
  let lastEnd = Number.NEGATIVE_INFINITY;
  const failures: FailedTriageFire[] = [];
  const failedRuns = new Map<string, FailedTriageFire>();
  const receipts: Record<string, unknown>[] = [];
  // The daemon runs triage in-process and can ledger the same thrown error when the promise rejects.
  // Pair it with the lane's terminal row only inside that process's current fire.
  const daemonFires = new Map<string, boolean>();
  for (const { row, ts } of relevant) {
    const actor = typeof row.host === "string" && typeof row.actor_pid === "number"
      ? `${row.host}:${row.actor_pid}` : undefined;
    if (row.step === "auto_triage.fired" && row.feedback === feedbackId && actor !== undefined) {
      daemonFires.set(actor, false);
    } else if (row.step === "auto_triage.run_failed" && row.feedback === feedbackId) {
      if (actor === undefined || daemonFires.get(actor) !== true) failures.push({ ts, checks: new Set() });
      if (actor !== undefined) daemonFires.delete(actor);
    } else if (row.step === AUTO_TRIAGE_REFUSAL_REPEATED_STEP && row.feedback === feedbackId) {
      receipts.push(row);
    } else if (row.task_id === taskId && TRIAGE_PROGRESS.has(row.step)) {
      lastEnd = ts;
      failedRuns.clear();
      if (actor !== undefined && daemonFires.has(actor)) daemonFires.set(actor, false);
    } else if (row.task_id === taskId && (row.step === "triage.relint_refused" || row.step === "triage.error")) {
      const runId = typeof row.run_id === "string" ? row.run_id : undefined;
      const prior = runId === undefined ? undefined : failedRuns.get(runId);
      const fire = prior ?? { ts, checks: new Set<string>() };
      fire.ts = ts;
      if (row.step === "triage.relint_refused" && Array.isArray(row.checks)) {
        for (const check of row.checks) if (typeof check === "string" && check.length > 0) fire.checks.add(check);
      }
      if (prior === undefined) failures.push(fire);
      if (runId !== undefined) failedRuns.set(runId, fire);
      if (actor !== undefined && daemonFires.has(actor)) daemonFires.set(actor, true);
    }
  }
  const consecutive = failures.filter(({ ts }) => ts > lastEnd && (!Number.isFinite(changedMs) || ts >= changedMs))
    .sort((a, b) => a.ts - b.ts);
  if (consecutive.length === 0) return { failures: 0, backedOff: false };
  const retryAtMs = consecutive[consecutive.length - 1].ts + minIntervalMinutes * 60_000 * 2 ** consecutive.length;
  return { failures: consecutive.length, backedOff: now.getTime() < retryAtMs, retryAtMs,
    repeatedRefusal: repeatedRefusal(consecutive, receipts) };
}

/** Unreadable main history retains the failure history; security refusals still propagate. */
export async function feedbackChangedAtOnMain(
  root: string, feedbackId: string, git: typeof hostWorktreeGitAsync = hostWorktreeGitAsync,
): Promise<string | undefined> {
  const filename = `${feedbackId}.yaml`;
  const entryRoot = triageFeedbackRoots(root).find((dir) => currentMainFeedbackView(dir)?.mainNames.has(filename)) ?? root;
  try {
    const ts = (await git(entryRoot,
      ["log", "-1", "--format=%cI", "origin/main", "--", `plan/feedback/${filename}`],
      { timeout: 10_000 })).trim();
    return Number.isFinite(Date.parse(ts)) ? ts : undefined;
  } catch (error) {
    if (error !== null && typeof error === "object" && ("status" in error || "code" in error)) return undefined;
    throw error;
  }
}

export interface AutoTriageInputs {
  policy: AutoTriagePolicy;
  /**
   * True when the partitioner deferred at least one pairing this tick — capacity and runnable
   * work both existed but were not paired. One of three trigger signals below; none requires the
   * daemon to be idle.
   * Why: why "idle" was replaced — docs/forensics/auto-triage.md#autotriageinputs-deferralpending.
   */
  deferralPending: boolean;
  /**
   * How many tasks this tick actually dispatched, against the lane budget available — the second
   * trigger: `dispatchCount < laneBudget` means the queue could not fill capacity. Numbers, not a
   * precomputed boolean, so this module can name which state applies.
   * Why: the four-state table — docs/forensics/auto-triage.md#autotriageinputs-dispatchcount-and-lanebudget.
   */
  dispatchCount: number;
  laneBudget: number;
  /** True when the shared triage lock is already held by a LIVE process (rung or hand-run). */
  lockHeld: boolean;
  marker: MarkerResolution;
  now: Date;
  /** Feedback ids at `status: new`, oldest first. Empty ⇒ nothing to do. */
  candidates: string[];
  /**
   * Age of the oldest candidate, in ms — kept separate from `candidates.length`: a count says
   * the backlog is growing, an age says the head of the queue is being passed over.
   * Observability only; not itself a trigger. Optional, defaulting to 0.
   */
  oldestCandidateAgeMs?: number;
  /**
   * W1-T4769: candidates whose triage claim is still held by a live (or unjudgeable) holder, from
   * {@link sweepTriageClaims}. The fire goes to the oldest candidate NOT in this set. `undefined`
   * means the claim namespace was unreadable — today's behaviour: take the oldest and let the
   * lane's own claim decide. Never an empty set standing in for "unknown".
   */
  heldCandidates?: readonly string[];
  /** Candidate id → re-offer timestamp in ms; undefined means history was unreadable. */
  backedOffCandidates?: ReadonlyMap<string, number>;
}

export type AutoTriageDecision =
  | { fire: true; feedbackId: string; reason: string }
  | { fire: false; reason: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Decides whether to fire, and on WHAT. PURE. Cheapest and most consequential refusals run
 * first, so a disabled or locked fleet never even reads the candidate list.
 */
export function decideAutoTriage(i: AutoTriageInputs): AutoTriageDecision {
  if (!i.policy.enabled) return { fire: false, reason: "auto-triage disabled (policy.autoTriage.enabled=false)" };
  // Any one of three signals means "the fleet could use more work": a deferred pairing, unfilled
  // capacity, or a non-empty backlog.
  // Why: docs/forensics/auto-triage.md#the-decideautotriage-trigger (W1-T2289).
  const capacityUnfilled = i.dispatchCount < i.laneBudget;
  const backlogPresent = i.candidates.length > 0;
  if (!i.deferralPending && !capacityUnfilled && !backlogPresent) {
    // Name which branch declined: the lane signals are opposite conditions, and the backlog
    // signal is a third, independent way to decline (docs/forensics/auto-triage.md#naming-the-declined-branch).
    return {
      fire: false,
      reason:
        (i.laneBudget <= 0
          ? "no trigger this pass — no pairing deferred, and the governor left no lane capacity to fill"
          : `no trigger this pass — no pairing deferred, and the queue filled all ${i.laneBudget} available lane(s)`) +
        ", and no feedback is waiting at status: new (own-input depth 0)",
    };
  }
  if (i.lockHeld) return { fire: false, reason: "triage lock held — a run is already in flight" };
  if (i.marker.kind === "corrupt") return { fire: false, reason: "auto-triage marker unreadable — failing closed" };

  const fires = i.marker.kind === "ok" ? i.marker.marker.fires : [];
  const parsed = fires.map((f) => Date.parse(f)).filter((n) => !Number.isNaN(n));

  // The floor, read directly (operator ruling) — the only thing now stopping a per-tick fire.
  // Why: why the curve was removed — docs/forensics/auto-triage.md#the-interval-floor.
  const intervalMinutes = i.policy.minIntervalMinutes;

  const lastFire = parsed.length ? Math.max(...parsed) : undefined;
  if (lastFire !== undefined) {
    const sinceMin = (i.now.getTime() - lastFire) / 60_000;
    if (sinceMin < intervalMinutes) {
      // Named, not bare, so this refusal reason is measurable.
      // Why: docs/forensics/auto-triage.md#the-named-refusal-reason.
      return {
        fire: false,
        reason: `only ${sinceMin.toFixed(1)}m since the last fire (minInterval ${intervalMinutes}m)`,
      };
    }
  }

  const inWindow = parsed.filter((t) => i.now.getTime() - t < DAY_MS).length;
  if (inWindow >= i.policy.maxPerDay) {
    return { fire: false, reason: `daily cap reached (${inWindow}/${i.policy.maxPerDay} in the last 24h)` };
  }

  if (i.candidates.length === 0) return { fire: false, reason: "no feedback at status: new" };

  // Oldest first: stable, and never starves the tail. The fire reason names its trigger
  // explicitly.
  // Why: the wording history — docs/forensics/auto-triage.md#oldest-first (W1-T469, W1-T2289).
  const trigger = i.deferralPending
    ? "a pairing deferred"
    : capacityUnfilled
      ? `capacity went unfilled (${i.dispatchCount}/${i.laneBudget} lanes)`
      : `the backlog's own depth reached ${i.candidates.length} at status: new while neither lane signal tripped ` +
        `(oldest waiting ${((i.oldestCandidateAgeMs ?? 0) / DAY_MS).toFixed(1)}d)`;
  const heldSet = new Set(i.heldCandidates ?? []);
  const backedOff = i.candidates.filter((c) => i.backedOffCandidates?.has(c));
  const backedOffSet = new Set(backedOff);
  const target = i.candidates.find((c) => !heldSet.has(c) && !backedOffSet.has(c));
  if (target === undefined) {
    if (backedOff.length > 0) {
      const soonest = Math.min(...backedOff.map((c) => i.backedOffCandidates!.get(c)!));
      const date = fixedClock(soonest).date();
      const retry = Number.isFinite(date.getTime()) ? date.toISOString() : "beyond the representable date range";
      return { fire: false, reason: `${backedOff.length} candidate(s) in failed-fire backoff; soonest re-offer ${retry}; ` +
        `${i.candidates.filter((c) => heldSet.has(c)).length} held by a live claim — nothing to fire on` };
    }
    return {
      fire: false,
      reason: `every one of the ${i.candidates.length} candidate(s) at status: new is held by a live triage claim — nothing to fire on`,
    };
  }
  const skipped = i.candidates.slice(0, i.candidates.indexOf(target));
  const heldCount = skipped.filter((c) => heldSet.has(c)).length;
  const failed = skipped.filter((c) => i.backedOffCandidates?.has(c));
  const passedOver = [
    ...(heldCount ? [`${heldCount} held by a live claim`] : []),
    ...failed.map((c) => `${c} in failed-fire backoff`),
  ];
  return {
    fire: true,
    feedbackId: target,
    reason:
      passedOver.length === 0
        ? `${trigger}, under both bounds, oldest entry at status: new`
        : `${trigger}, under both bounds, oldest eligible entry at status: new (passed over ${passedOver.join(", ")})`,
  };
}

interface NewFeedbackEntry {
  id: string;
  ts: string;
  /** One of core's own alarm rules raised it (incident-invariants.ts), not a report of a single event. */
  alarm: boolean;
}

const ALARM_CLASSIFICATION = /^\s*Classification: invariant\./m;

/**
 * The one read of `<root>/plan/feedback/*.yaml` — both {@link newFeedbackIdsOldestFirst} (count)
 * and {@link oldestFeedbackAgeMs} (age) build on this single walk. Reads each entry's own
 * `status:`, never a classification report.
 *
 * W1-T7754: explicit shadow policy observes lineage; it never filters the legacy queue.
 * Why: docs/forensics/auto-triage.md#feedbackentriesoldestfirst.
 */
function feedbackEntriesOldestFirst(root: string, admission?: FeedbackAdmissionContext): NewFeedbackEntry[] {
  // W1-T12202: the public root and, while the host file names one, the destination checkout. One id is read once.
  const texts = new Map<string, { path: string; text: string }>();
  const destination = planDestinationRepository(instanceStateDir());
  for (const r of triageFeedbackRoots(root)) {
    // W1-T17902: a task draft on the plan destination's main is filed by the plan garden, with no model call.
    const drafts = destination.outcome === "named" && resolve(destination.checkoutDir) === resolve(r) ? currentMainFeedbackView(r)?.mainNames : undefined;
    for (const [id, copy] of feedbackTextsOf(r)) {
      if (drafts?.has(`${id}.yaml`) && WAITING_TASK_DRAFT.test(copy.text)) continue;
      const held = texts.get(id);
      if (held === undefined) texts.set(id, copy);
      else assertOneFeedbackCopy(id, held, copy);
    }
  }
  const out: NewFeedbackEntry[] = [];
  // W1-T18966: a note whose closure waits to land still reads `new` on main, so it is not triaged a second time.
  const stateDir = instanceStateDir();
  const closed = stateDir === undefined ? new Map<string, string>() : waitingNoteClosures(dirname(stateDir));
  for (const [id, { text }] of texts) {
    if (!closed.has(id) || closed.get(id) !== feedbackRecordDigest(text)) admitNewEntry(id, text, admission, out);
  }
  return sortOldestFirst(out);
}

function triageFeedbackRoots(root: string): string[] {
  return feedbackReadRoots(root, planDestinationRepository(instanceStateDir()));
}

function feedbackTextsOf(root: string): Map<string, { path: string; text: string }> {
  const out = new Map<string, { path: string; text: string }>();
  const view = currentMainFeedbackView(root);
  // W1-T11374: origin/main judges every entry it or the checkout's HEAD tracks; only a capture neither holds is read locally.
  if (view !== undefined) for (const entry of view.entries) out.set(entry.id, { path: `${root} origin/main:plan/feedback/${entry.id}.yaml`, text: entry.text });
  const dir = join(root, "plan", "feedback");
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".yaml")) continue;
    if (view !== undefined && (view.mainNames.has(name) || view.headNames.has(name))) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue; // an unreadable entry is skipped, never a reason to refuse the whole sweep
    }
    out.set(name.replace(/\.yaml$/, ""), { path: join(dir, name), text });
  }
  return out;
}

function admitNewEntry(id: string, text: string, admission: FeedbackAdmissionContext | undefined, out: NewFeedbackEntry[]): void {
  if (!/^status:\s*new\s*$/m.test(text)) return;
  if (admission?.mode === "shadow") {
    let record: unknown;
    try { record = parseYaml(text); }
    catch { /* The shared observer classifies parse failure as unreadable-entry, never trusted absence. */ record = null; }
    observeFeedbackAdmission(record, admission, "autonomous-selection");
  }
  out.push({ id, ts: text.match(/^ts:\s*(\S+)\s*$/m)?.[1] ?? "", alarm: feedbackClassOf(id) === "incident" && ALARM_CLASSIFICATION.test(text) });
}

/** `ts` sorts lexicographically because it is ISO-8601; the id is the tiebreak, so the order is total and stable. */
function sortOldestFirst(out: NewFeedbackEntry[]): NewFeedbackEntry[] {
  return out.sort((a, b) => a.ts.localeCompare(b.ts) || a.id.localeCompare(b.id));
}

/** W1-T11374: origin/main's plan/feedback as read at one sha, plus the names the checkout's HEAD tracks. */
interface MainFeedbackView {
  mainSha: string;
  headSha: string | undefined;
  mainNames: ReadonlySet<string>;
  headNames: ReadonlySet<string>;
  entries: ReadonlyArray<{ id: string; text: string }>;
}

const mainFeedbackViews = new Map<string, MainFeedbackView>();
const fallbackReasons = new Map<string, string>();

/** The git a refresh spawns; {@link hostWorktreeGitAsync} in production, a counting double in tests. */
export type MainFeedbackGit = (cwd: string, args: readonly string[],
  opts: { timeout?: number; input?: string; encoding?: "utf8" | "latin1"; maxBuffer?: number }) => Promise<string>;

/**
 * W1-T11374: re-read origin/main's plan/feedback for {@link newFeedbackIdsOldestFirst} and
 * {@link oldestFeedbackAgeMs}. The daemon's checkout advances only on a restart, so an entry merged
 * mid-process was invisible until then (#16733/#16734 waited 3.5 h on 11-04). Keyed by origin/main's
 * sha, read from the ref files, so an unchanged main spawns nothing. An unreadable main drops the view:
 * the readers fall back to the checkout walk, and `auto_triage.candidates_fallback` says why.
 */
export async function refreshFeedbackFromMain(
  root: string,
  log?: (step: string, extra: Record<string, unknown>) => void,
  git: MainFeedbackGit = hostWorktreeGitAsync,
): Promise<void> {
  // W1-T12202: each root keeps its own view, keyed by its own path and its own origin/main.
  for (const r of triageFeedbackRoots(root)) await refreshOneFeedbackRoot(r, log, git);
}

/** W1-T17580: the refspec a would-be fire fetches into each feedback root's tracking ref. */
export const FEEDBACK_MAIN_FETCH_ARGS = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main"] as const;

/**
 * W1-T17580: fetch each feedback root's main, then refresh its view, so a would-be fire reads every outcome that has
 * landed. Called once per would-be fire, never per tick. A root whose fetch fails keeps the view it had (the read
 * before this task) and writes `auto_triage.main_fetch_failed` naming the root and why.
 */
export async function fetchFeedbackMains(
  root: string,
  log?: (step: string, extra: Record<string, unknown>) => void,
  git: MainFeedbackGit = hostWorktreeGitAsync,
): Promise<void> {
  for (const r of triageFeedbackRoots(root)) {
    if (gitDirsOf(r) === undefined) continue;
    try {
      await git(r, FEEDBACK_MAIN_FETCH_ARGS, { timeout: 60_000 });
    } catch (error) {
      if (error === null || typeof error !== "object" || !("status" in error || "code" in error)) throw error;
      log?.("auto_triage.main_fetch_failed", { root: r, reason: String(error instanceof Error ? error.message : error).split("\n")[0] });
      continue;
    }
    await refreshOneFeedbackRoot(r, log, git);
  }
}

async function refreshOneFeedbackRoot(
  root: string,
  log: ((step: string, extra: Record<string, unknown>) => void) | undefined,
  git: MainFeedbackGit,
): Promise<void> {
  const dirs = gitDirsOf(root);
  if (dirs === undefined) return dropView(root, "not a git checkout", log);
  const known = refSha(dirs.commonDir, "refs/remotes/origin/main");
  const headSha = headShaOf(dirs);
  const cached = mainFeedbackViews.get(root);
  if (known !== undefined && cached?.mainSha === known && cached.headSha === headSha) return;
  try {
    const mainSha = known ?? (await git(root, ["rev-parse", "--verify", "origin/main^{commit}"], { timeout: 10_000 })).trim();
    const listed = parseFeedbackTree(await git(root, ["ls-tree", "-z", "-l", mainSha, "--", "plan/feedback/"], { timeout: 30_000 }));
    const blobs = listed.length === 0 ? new Map<string, string>() : parseCatFileBatch(await git(root, ["cat-file", "--batch"], {
      timeout: 60_000, encoding: "latin1", input: `${listed.map((e) => e.oid).join("\n")}\n`,
      // Sized from the listing itself: every blob's bytes plus one header line per object.
      maxBuffer: listed.reduce((sum, e) => sum + e.size + e.oid.length + 32, 1024) * 2,
    }));
    const headNames = headSha === undefined ? new Set<string>()
      : cached?.headSha === headSha ? cached.headNames
      : new Set(parseFeedbackTree(await git(root, ["ls-tree", "-z", "-l", headSha, "--", "plan/feedback/"], { timeout: 30_000 })).map((e) => e.name));
    const entries = listed.flatMap((e) => {
      const text = blobs.get(e.oid);
      return text === undefined ? [] : [{ id: e.name.replace(/\.yaml$/, ""), text }];
    });
    mainFeedbackViews.set(root, { mainSha, headSha, mainNames: new Set(listed.map((e) => e.name)), headNames, entries });
    fallbackReasons.delete(root);
  } catch (error) {
    mainFeedbackViews.delete(root);
    // A missing ref or tree is an unreadable main, so the checkout walk governs; a security refusal from the leaf still propagates.
    if (error === null || typeof error !== "object" || !("status" in error || "code" in error)) throw error;
    dropView(root, String(error instanceof Error ? error.message : error).split("\n")[0], log);
  }
}

/** The checkout walk governs; ledgered once per distinct reason, so a main that stays unreadable is one row, not one per tick. */
function dropView(root: string, reason: string, log: ((step: string, extra: Record<string, unknown>) => void) | undefined): void {
  mainFeedbackViews.delete(root);
  if (fallbackReasons.get(root) !== reason) log?.("auto_triage.candidates_fallback", { reason });
  fallbackReasons.set(root, reason);
}

/** The two readers {@link triageCandidateReaders} hands back: the queue's count and its age, off one walk. */
export interface TriageCandidateReaders {
  newFeedbackIdsOldestFirst: typeof newFeedbackIdsOldestFirst;
  oldestFeedbackAgeMs: typeof oldestFeedbackAgeMs;
}

/**
 * W1-T11374: the only way auto-triage obtains its candidate readers. It refreshes origin/main's feedback
 * view first, so a reader built without that refresh cannot reach the daemon by construction.
 */
export async function triageCandidateReaders(
  root: string,
  log?: (step: string, extra: Record<string, unknown>) => void,
  git: MainFeedbackGit = hostWorktreeGitAsync,
): Promise<TriageCandidateReaders> {
  await refreshFeedbackFromMain(root, log, git);
  return { newFeedbackIdsOldestFirst, oldestFeedbackAgeMs };
}

/** The view, unless origin/main has moved past it unrefreshed; the checkout walk governs then, as before. */
function currentMainFeedbackView(root: string): MainFeedbackView | undefined {
  const view = mainFeedbackViews.get(root);
  if (view === undefined) return undefined;
  const dirs = gitDirsOf(root);
  const sha = dirs === undefined ? undefined : refSha(dirs.commonDir, "refs/remotes/origin/main");
  return sha === undefined || sha === view.mainSha ? view : undefined;
}

function parseFeedbackTree(out: string): Array<{ name: string; oid: string; size: number }> {
  return out.split("\0").flatMap((line) => {
    const m = /^\d+ blob ([0-9a-f]+)\s+(\d+)\tplan\/feedback\/([^/]+\.yaml)$/.exec(line);
    return m === null ? [] : [{ oid: m[1], size: Number(m[2]), name: m[3] }];
  });
}

/** `cat-file --batch` read as latin1, so each char is one byte and a blob's declared size slices it exactly. */
function parseCatFileBatch(out: string): Map<string, string> {
  const bytes = Buffer.from(out, "latin1");
  const blobs = new Map<string, string>();
  let at = 0;
  while (at < bytes.length) {
    const eol = bytes.indexOf(0x0a, at);
    if (eol < 0) break;
    const header = /^([0-9a-f]+) blob (\d+)$/.exec(bytes.subarray(at, eol).toString("latin1"));
    if (header === null) { at = eol + 1; continue; }
    const size = Number(header[2]);
    blobs.set(header[1], bytes.subarray(eol + 1, eol + 1 + size).toString("utf8"));
    at = eol + 1 + size + 1;
  }
  return blobs;
}

function gitDirsOf(root: string): { gitDir: string; commonDir: string } | undefined {
  const dot = join(root, ".git");
  const gitDir = !existsSync(dot) ? undefined
    : statSync(dot).isDirectory() ? dot
    : /^gitdir:\s*(.+?)\s*$/m.exec(readTextOrUndefined(dot) ?? "")?.[1];
  if (gitDir === undefined) return undefined;
  const absolute = resolve(root, gitDir);
  const common = readTextOrUndefined(join(absolute, "commondir"))?.trim();
  return { gitDir: absolute, commonDir: common === undefined ? absolute : resolve(absolute, common) };
}

function refSha(commonDir: string, ref: string): string | undefined {
  const loose = readTextOrUndefined(join(commonDir, ref))?.trim();
  if (loose !== undefined && /^[0-9a-f]{40,64}$/.test(loose)) return loose;
  for (const line of (readTextOrUndefined(join(commonDir, "packed-refs")) ?? "").split("\n")) {
    const [sha, name] = line.split(" ");
    if (name === ref && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  return undefined;
}

function headShaOf(dirs: { gitDir: string; commonDir: string }): string | undefined {
  const head = readTextOrUndefined(join(dirs.gitDir, "HEAD"))?.trim();
  if (head === undefined) return undefined;
  const symbolic = /^ref:\s*(\S+)$/.exec(head)?.[1];
  return symbolic === undefined ? (/^[0-9a-f]{40,64}$/.test(head) ? head : undefined) : refSha(dirs.commonDir, symbolic);
}

function readTextOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined; // absent or unreadable: the caller treats the ref as unknown and spawns git or falls back
  }
}

/** The feedback entry's `status:` as committed on origin/main — the daemon's own checkout can lag a merged
 *  triage (#10265). `undefined` when the ref, the file or the field cannot be read. */
export function feedbackStatusOnMain(root: string, feedbackId: string): string | undefined {
  const copies: Array<{ path: string; text: string }> = [];
  for (const dir of feedbackReadRoots(root, planDestinationRepository(instanceStateDir()))) {
    try {
      copies.push({ path: `${dir} origin/main`, text: hostWorktreeGit(dir,
        ["show", `origin/main:plan/feedback/${feedbackId}.yaml`], { timeout: 10_000 }) });
    } catch (error) {
      // Missing/unreadable Git bytes provide no release evidence. Preserve leaf security refusals.
      if (error === null || typeof error !== "object" || !("status" in error)) throw error;
    }
  }
  if (copies.length === 2) assertOneFeedbackCopy(feedbackId, copies[0], copies[1]);
  return copies[0] === undefined ? undefined : /^status:\s*(\S+)\s*$/m.exec(copies[0].text)?.[1];
}

/** Feedback ids at `status: new`, oldest first — the count half of
 *  {@link feedbackEntriesOldestFirst}'s one read; see {@link oldestFeedbackAgeMs} for the age half. */
export function newFeedbackIdsOldestFirst(root: string, admission?: FeedbackAdmissionContext): string[] {
  return feedbackEntriesOldestFirst(root, admission).map((e) => e.id);
}

/** The incidents at `status: new` that an alarm rule raised. */
export function waitingAlarmIds(root: string): ReadonlySet<string> {
  return new Set(feedbackEntriesOldestFirst(root).filter((e) => e.alarm).map((e) => e.id));
}

/**
 * The classes auto-triage takes feedback in, first to last. An id matching no machine filer's prefix is an
 * operator's (`fb-*`, `host-*`, ...), so an unrecognised capture is never demoted.
 *
 * OBSERVED 2026-12-20 (remudero-ops origin/main): 750 of 791 ops records at status: new, 552 of them
 * `review-follow-up-*` (W1-T15491, ~30/day since 12-13) in one oldest-first queue drained ~17-19/day, so the
 * serve CPU incident filed 12-19 sat ~697th. Accept rates on main: operator `fb-*` 157 of 309, `incident-*` 5 of 430.
 */
export const FEEDBACK_CLASS_ORDER = ["operator", "evidence", "incident", "review-follow-up"] as const;
export type FeedbackClass = (typeof FEEDBACK_CLASS_ORDER)[number];

export function feedbackClassOf(id: string): FeedbackClass {
  if (id.startsWith("review-follow-up-")) return "review-follow-up";
  if (id.startsWith("incident-")) return "incident";
  if (id.startsWith("evidence-")) return "evidence";
  return "operator";
}

/**
 * Reorders, never admits or drops: class first ({@link FEEDBACK_CLASS_ORDER}), the given order within a class. Among
 * incidents, alarms and ordinary reports take turns, so neither waits for all of the other. OBSERVED 2026-12-31: three
 * alarms had waited 31 hours behind 27 older reports of single events, at about 15 incidents a day.
 */
export function orderFeedbackByClass(
  candidates: readonly string[],
  alarms: ReadonlySet<string> = new Set(),
  reportFirst = false,
): string[] {
  const taken = { alarm: 0, report: 0 };
  return candidates.map((id, at) => {
    const kind = alarms.has(id) ? "alarm" : "report";
    const turn = feedbackClassOf(id) === "incident" ? 2 * taken[kind]++ + ((kind === "report") === reportFirst ? 0 : 1) : 0;
    return { id, at, rank: FEEDBACK_CLASS_ORDER.indexOf(feedbackClassOf(id)), turn };
  }).sort((a, b) => a.rank - b.rank || a.turn - b.turn || a.at - b.at).map((e) => e.id);
}

/** The one id a weekly batch of reviewer follow-ups fires, claims and ledgers under (W1-T18218). No entry has it. */
export const FOLLOW_UP_BATCH_ID: string = "review-follow-up-batch";

const FOLLOW_UP_BATCH_EVERY_MS = 7 * DAY_MS;

/**
 * W1-T18218: the queue auto-triage picks from. Reviewer follow-ups never wait in it one by one. While any is at `status:
 * new` and the last batch started a week or more ago, {@link FOLLOW_UP_BATCH_ID} stands first for all of them: behind the
 * incidents it would never run (205 were waiting on 2026-12-23). {@link decideAutoTriage} applies its bounds to it unchanged.
 */
export function withFollowUpBatch(candidates: readonly string[], marker: MarkerResolution, now: Date): string[] {
  const rest = candidates.filter((id) => feedbackClassOf(id) !== "review-follow-up");
  if (rest.length === candidates.length) return rest;
  const last = marker.kind === "ok" ? marker.marker.followUpBatchAt : undefined;
  const due = last === undefined || now.getTime() - Date.parse(last) >= FOLLOW_UP_BATCH_EVERY_MS;
  return due ? [FOLLOW_UP_BATCH_ID, ...rest] : rest;
}

/** How many candidates wait in each class, in class order: `operator=2 evidence=0 incident=9 review-follow-up=40`. */
export function feedbackWaitingByClass(candidates: readonly string[]): string {
  const counts = new Map<FeedbackClass, number>(FEEDBACK_CLASS_ORDER.map((c) => [c, 0]));
  for (const id of candidates) counts.set(feedbackClassOf(id), counts.get(feedbackClassOf(id))! + 1);
  return FEEDBACK_CLASS_ORDER.map((c) => `${c}=${counts.get(c)}`).join(" ");
}

/**
 * Age of the oldest `status: new` feedback entry, in ms — kept separate from
 * {@link newFeedbackIdsOldestFirst}'s count. Zero when the queue is empty, or when the oldest
 * entry's `ts` fails to parse — fail-soft: a bad timestamp never drops the entry.
 */
export function oldestFeedbackAgeMs(root: string, now: Date): number {
  const entries = feedbackEntriesOldestFirst(root);
  if (entries.length === 0) return 0;
  const parsed = Date.parse(entries[0].ts);
  if (Number.isNaN(parsed)) return 0;
  return Math.max(0, now.getTime() - parsed);
}
