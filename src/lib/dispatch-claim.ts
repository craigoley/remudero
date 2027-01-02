import { routedAnswer } from "./spawn-helper.js";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import { join } from "node:path";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { sweepInflightLocksWithReceipts } from "./benchmark-run.js";
import { readInflightLock, type InflightLockInfo, type InflightSweepResult } from "./inflight-lock.js";
import { sameHost } from "./host-identity.js";
import { ledgerLineDigests, ledgerLivePath, ledgerRotationEntries, readLedgerUnionRecords, realLedgerFs, rotationStampIso, type LedgerGrepFsDeps } from "./ledger-union.js";
import { DISPATCH_VALUE_WINDOW_MS } from "./dispatch-value.js";
import { classifyPushFailure } from "./task-id-reservation.js";
import { assertClaimRefPushAllowed, assertClaimRefPushAllowedAsync } from "./live-write-guard.js";
import { GIT_FETCH_KILL_GRACE_MS } from "./git-fetch-retry.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import type { Escalation } from "./escalate.js";
import { MONITOR_WRITTEN_RUN_STEPS, workerAssignmentTracker } from "./non-worker-verdict.js";

/**
 * Cross-host git-ref CAS closing the dispatch-time race, in the same family as `refs/rmd-id/`
 * (W1-T509) and `refs/rmd-triage/` (W1-T1132), now at the dispatch rung (W1-T1268).
 * INVARIANT: `isDispatchEligible`'s (drain.ts) two concurrency probes see only PUBLISHED work — an
 * open PR or a pushed run branch — so two lanes starting in the same window both see nothing
 * published and both spend. This claim is taken before any spend; it replaces none of drain.ts's
 * probes and does not widen same-host `inflight-lock.ts` (W1-T396).
 *
 * FALSIFIER: test/dispatch-claim.test.ts. Why: docs/forensics/dispatch-claim.md#module-header.
 */

/** The ref namespace for one task's dispatch claim — invisible to `git clone`/`fetch` by
 *  default and to `git ls-remote --heads`, like `refs/rmd-id/` and `refs/rmd-triage/`. */
export function dispatchClaimRef(taskId: string): string {
  return `refs/rmd-dispatch/${taskId}`;
}

/** One claim attempt's outcome. `taken` is contention; `unreachable` is a failed READ of the
 *  world and must never be read as "free" — see {@link decideDispatchClaim}'s fail-closed arm. */
export type DispatchClaimOutcome = "created" | "taken" | "unreachable";

/** Whether this lane may proceed, and the sentence a human or a ledger row gets either way. */
export interface DispatchClaimDecision {
  readonly proceed: boolean;
  readonly reason: string;
}

/**
 * PURE. Turns one attempt's outcome into the proceed/refuse verdict and its wording.
 *
 * INVARIANT: an unreachable origin refuses — proceeding on an unreadable remote is the exact
 * behavior that let two hosts each see nothing published and each spend (see the module header).
 */
export function decideDispatchClaim(
  outcome: DispatchClaimOutcome,
  ctx: { taskId: string; holder?: string; stderr?: string },
): DispatchClaimDecision {
  if (outcome === "created") return { proceed: true, reason: `claimed ${dispatchClaimRef(ctx.taskId)} for this run` };
  if (outcome === "taken") {
    // Names the ref and the holder's own anchor, not just "taken" — an operator can act on this.
    const held = ctx.holder ? ` (held by ${ctx.holder})` : "";
    return {
      proceed: false,
      reason:
        `${ctx.taskId} is already claimed by another lane — ${dispatchClaimRef(ctx.taskId)}${held}. ` +
        `Refusing before any spend: a second dispatch of one task either duplicates work already in ` +
        `flight or races it to a conflicting PR — the exact cost measured when two lanes both built ` +
        `W1-T1265 branches 53.776 seconds apart, neither able to see the other's unpublished start.`,
    };
  }
  // W1-T2552: git's own stderr, not just "unreachable" — classifyPushFailure collapses auth, DNS,
  // proxy and timeout into one word.
  // Why: docs/forensics/dispatch-claim.md#lastattemptstderr.
  const detail = (ctx.stderr ?? "").replace(/\s+/g, " ").trim();
  const named = detail ? ` git said: ${detail.slice(0, 300)}` : "";
  return {
    proceed: false,
    reason:
      `cannot reach origin to claim ${dispatchClaimRef(ctx.taskId)} — refusing rather than dispatching ` +
      `optimistically, which is the behaviour that let two hosts each see nothing published and each spend.` +
      named,
  };
}

/** Which of the five release arms applies — see {@link decideDispatchClaimRelease}. `dead-claimant` (W1-T2784) and
 *  `reaped-holder` (W1-T8176) fire on proof the claimant cannot exist, never on elapsed time. */
export type DispatchClaimReleaseArm = "holder" | "evidence" | "dead-claimant" | "reaped-holder" | "operator";

/** The identity a claim anchor's commit message carries — `<pid>@<host> <iso>`, written by
 *  {@link gitDispatchClaimReserver}'s `mintAnchor`. */
export interface ClaimAnchorIdentity {
  readonly pid: number;
  readonly host: string;
  readonly mintedAtMs: number;
  /** The timestamp verbatim, next to the parsed ms — keeps the release decision clock-free
   *  (W1-T2446) and lets a forensic line quote the anchor exactly.
   *  Why: docs/forensics/dispatch-claim.md#claimanchoridentity. */
  readonly mintedAtIso: string;
}

/**
 * Parses a claim anchor's message into its three fields, `undefined` on anything not matching
 * the exact shape `mintAnchor` writes — fail-closed: no parse means no identity means no release,
 * since the W1-T2784 arm below releases a real lock on a decoded identity.
 */
export function parseClaimAnchorMessage(message: string | undefined): ClaimAnchorIdentity | undefined {
  const m = /^rmd-dispatch claim (\d+)@(\S+) (\S+)$/m.exec((message ?? "").trim());
  if (!m) return undefined;
  const pid = Number(m[1]);
  const mintedAtMs = Date.parse(m[3]!);
  if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(mintedAtMs)) return undefined;
  return { pid, host: m[2]!, mintedAtMs, mintedAtIso: m[3]! };
}

export function claimDropRefusal(ref: string, anchorMessage: string | undefined, localHost: string, verb: "drop" | "renew" = "drop"): string | undefined {
  const identity = parseClaimAnchorMessage(anchorMessage);
  if (identity && sameHost(identity.host, localHost)) return undefined;
  const who = identity ? `${identity.pid}@${identity.host}` : "an unreadable anchor";
  return `${ref} is held by ${who}, not by this host (${localHost}) — refusing to ${verb} another host's claim`;
}

/** BACKSTOP: a day-old cross-host claim needs a human ruling; age never authorizes release. */
export const DISPATCH_CLAIM_STALE_THRESHOLD_MS = 24 * 60 * 60 * 1000;

export interface DispatchClaimObservation {
  readonly taskId: string;
  readonly holder: string;
  readonly identity?: ClaimAnchorIdentity;
  readonly metadataError?: string;
}

export interface DispatchClaimEscalation extends Escalation {
  readonly id: string;
  readonly ref: string;
  readonly holder: string;
  readonly ageMs: number;
}

export function dispatchClaimAgeMs(identity: ClaimAnchorIdentity | undefined, nowMs: number): number | undefined {
  if (!identity || !Number.isFinite(identity.mintedAtMs) || !Number.isFinite(nowMs)) return undefined;
  return Math.max(0, nowMs - identity.mintedAtMs);
}

export function readDispatchClaimAnchor(holder: string, deps: ClaimGitDeps): Pick<DispatchClaimObservation, "identity" | "metadataError"> {
  const fetched = deps.run(["fetch", "--quiet", "--no-write-fetch-head", "origin", holder]);
  if (fetched.status !== 0) return { metadataError: `claim anchor fetch failed: ${fetched.stderr.trim()}` };
  const commit = deps.run(["cat-file", "-p", holder]);
  if (commit.status !== 0) return { metadataError: `claim anchor read failed: ${commit.stderr.trim()}` };
  const blank = commit.stdout.indexOf("\n\n");
  const identity = parseClaimAnchorMessage(blank < 0 ? undefined : commit.stdout.slice(blank + 2));
  return identity ? { identity } : { metadataError: "claim anchor identity is unparseable" };
}

export function staleDispatchClaimEscalations(
  claims: readonly DispatchClaimObservation[],
  nowMs: number,
  localHost: string,
): DispatchClaimEscalation[] {
  const escalations = new Map<string, DispatchClaimEscalation>();
  for (const claim of claims) {
    const ageMs = dispatchClaimAgeMs(claim.identity, nowMs);
    if (ageMs === undefined || ageMs <= DISPATCH_CLAIM_STALE_THRESHOLD_MS || sameHost(claim.identity?.host, localHost)) continue;
    const ref = dispatchClaimRef(claim.taskId);
    const id = `${ref}@${claim.holder}`;
    escalations.set(id, {
      id, ref, holder: claim.holder, ageMs,
      class: "MANUAL",
      taskId: claim.taskId,
      summary: `${claim.taskId}: stale dispatch claim`,
      detail: `${ref} (holder ${claim.holder}, ${claim.identity!.pid}@${claim.identity!.host}) has age ${ageMs}ms. ` +
        "Cross-host liveness is undecidable; age is not evidence that its holder is dead. Dispatch remains refused while this claim stands.",
      options: [{
        label: "inspect and release",
        detail: `Only after confirming the holder is no longer working, an operator may release this exact claim: ` +
          `git push --force-with-lease=${ref}:${claim.holder} origin :${ref}`,
        kind: { type: "operator-only" },
      }],
      recommendation: "inspect and release",
    });
  }
  return [...escalations.values()];
}

/**
 * This process's own PID-namespace identity, for {@link decideDispatchClaimRelease}'s
 * `dead-claimant` arm. Every field comes from the caller's seam, so the decision stays pure.
 *
 * TRAP: `namespaceBootMs` must be the namespace's own init start — not `/proc/uptime` (the HOST's
 * boot) and not `stat -c %y /proc/1` (an access time, not a start time). Read `/proc/stat`'s
 * `btime` plus `/proc/1/stat` field 22 instead — see {@link readNamespaceBootMs}.
 * Why: docs/forensics/dispatch-claim.md#claimantlivenessprobe.
 */
export interface ClaimantLivenessProbe {
  readonly localHost: string;
  readonly namespaceBootMs: number;
  /** Preformatted at the seam — kept clock-free like {@link ClaimAnchorIdentity.mintedAtIso}. */
  readonly namespaceBootIso: string;
  readonly pidPresent: boolean;
}

export interface ClaimMintRow {
  readonly host: string;
  readonly actor: string;
  readonly ts: string;
  readonly source: string;
  readonly runId?: string;
}

export interface ReplacedClaimantProbe {
  readonly localHost: string;
  readonly lockHeldSinceMs: number;
  readonly lockHeldSinceIso: string;
  readonly mintRow?: ClaimMintRow;
}

/** W1-T8176: the in-flight lock this boot reaped for the claim's task, because its holder is dead. */
export interface ReapedHolderProbe {
  readonly localHost: string;
  readonly lock: InflightLockInfo;
  /** The boot that reaped the lock, in words for the release row. */
  readonly reapedBy: string;
  /** The run the claim's mint row names; absent when this instance's ledger holds no such row. */
  readonly claimRunId?: string;
}

export interface DispatchClaimReleaseDecision {
  readonly arm: DispatchClaimReleaseArm;
  readonly release: boolean;
  readonly reason: string;
}

/**
 * PURE. The five-arm release, tried in order, no time-based expiry — an expiring claim under a
 * running lane would re-open the race this module closes (mirrors `decideTriageClaimRelease`).
 *
 *  1. HOLDER — the run that took the claim drops it in a `finally`, success or not.
 *  2. EVIDENCE — the caller's own proof the task is already done; any host may drop it.
 *  3. DEAD-CLAIMANT — W1-T2784: THIS host's anchor predates its PID namespace and the pid is absent; W1-T5047: this
 *     instance's daemon or run child minted it on another host and this daemon took state/drain.lock after the mint.
 *  4. REAPED-HOLDER — W1-T8176: THIS boot reaped the task's in-flight lock on THIS host, and the claim is that run's.
 *  5. OPERATOR — everything else; cross-host liveness is not decidable (W1-T396).
 *
 * FALSIFIER: test/a-claim-minted-before-this-namespace-booted-has-no-claimant.test.ts. Why:
 * docs/forensics/dispatch-claim.md#decidedispatchclaimrelease.
 */
export function decideDispatchClaimRelease(i: {
  heldByThisRun: boolean;
  evidenceObserved: boolean;
  taskId: string;
  /** W1-T2784: the anchor's decoded identity. Absent (unparseable/unreadable) ⇒ arm 3 declines. */
  anchorIdentity?: ClaimAnchorIdentity;
  /** W1-T2784: this namespace's own identity. Absent (unreadable /proc) ⇒ arm 3 declines. */
  liveness?: ClaimantLivenessProbe;
  replaced?: ReplacedClaimantProbe;
  /** W1-T8176: the lock this boot reaped for the task. Absent ⇒ arm 4 declines. */
  reaped?: ReapedHolderProbe;
}): DispatchClaimReleaseDecision {
  if (i.heldByThisRun) return { arm: "holder", release: true, reason: `this run holds ${dispatchClaimRef(i.taskId)} and is done with it` };
  if (i.evidenceObserved)
    return {
      arm: "evidence",
      release: true,
      reason: `${i.taskId}'s work is already observed landed, so its claim is stale and any host may drop it`,
    };
  // ARM 3 — every clause must hold. Any absent input declines to the next arm rather than guessing.
  const a = i.anchorIdentity;
  const l = i.liveness;
  if (a && l && sameHost(a.host, l.localHost) && a.mintedAtMs < l.namespaceBootMs && !l.pidPresent) {
    return {
      arm: "dead-claimant",
      release: true,
      // LOUD BY CONSTRUCTION (design note): names the ref, the anchor it decoded, and BOTH
      // signals with their values — a silent automatic release of a lock someone might be
      // holding is worse than the stuck claim it fixes, so the row has to let a reader
      // re-derive the decision without re-running anything.
      reason:
        `${dispatchClaimRef(i.taskId)} is held by ${a.pid}@${a.host}, minted ${a.mintedAtIso} — ` +
        `BEFORE this host's PID namespace started ${l.namespaceBootIso}, and pid ${a.pid} is ` +
        `absent. A process cannot outlive the namespace containing it, so the claimant provably ` +
        `cannot exist; releasing.`,
    };
  }
  const r = i.replaced;
  const m = r?.mintRow;
  if (a && r && m && !sameHost(a.host, r.localHost) && sameHost(m.host, a.host) &&
      isFleetMintActor(m.actor) && a.mintedAtMs < r.lockHeldSinceMs) {
    return {
      arm: "dead-claimant",
      release: true,
      reason:
        `${dispatchClaimRef(i.taskId)} is held by ${a.pid}@${a.host}, minted ${a.mintedAtIso}. This instance's ledger ` +
        `records that ${m.actor} minting it (${m.source}, ${m.ts}), and this daemon on ${r.localHost} has held the ` +
        `instance's single-instance lock (state/drain.lock) since ${r.lockHeldSinceIso}. The claimant's container ` +
        `was replaced, so the claimant cannot exist; releasing.`,
    };
  }
  // ARM 4 — the reap proved one process dead, so the claim must be that process's own: the same run where the mint row
  // names one, else the same pid. A claim another host minted is never this host's to judge (W1-T396).
  const x = i.reaped;
  if (a && x && sameHost(x.lock.host, x.localHost) && sameHost(a.host, x.localHost) &&
      (x.claimRunId !== undefined ? x.claimRunId === x.lock.run_id : a.pid === x.lock.pid)) {
    return {
      arm: "reaped-holder",
      release: true,
      reason:
        `${dispatchClaimRef(i.taskId)} is held by ${a.pid}@${a.host}, minted ${a.mintedAtIso}. Its run ${x.lock.run_id} ` +
        `held ${i.taskId}'s in-flight lock as pid ${x.lock.pid} on ${x.lock.host}, and ${x.reapedBy} reaped that lock ` +
        `because its holder is dead. The claimant cannot exist; releasing.`,
    };
  }
  return {
    arm: "operator",
    release: false,
    reason:
      `${dispatchClaimRef(i.taskId)} is held by another lane with no landed work observed yet — leaving it. ` +
      `Cross-host liveness is not decidable, so clearing it is an operator call: ` +
      `git push origin :${dispatchClaimRef(i.taskId)}`,
  };
}

/** The one I/O seam: every method is a git round trip; every decision above is pure (as `TriageClaimReserver`). */
export interface DispatchClaimReserver {
  /** A payload unique to THIS writer — two writers must never produce the same value. */
  mintAnchor(): string;
  /** Create-if-absent of {@link dispatchClaimRef}. Never throws — unreachable is an outcome. */
  attempt(taskId: string, anchor: string): DispatchClaimOutcome;
  /** The anchor currently at the claim ref, or `undefined` when absent or unreadable. */
  holder(taskId: string): string | undefined;
  /** Delete the claim ref, conditional on `expect` matching the ref's current anchor if given. */
  drop(taskId: string, opts?: { expect?: string }): boolean;
  /** W1-T2552: the last {@link attempt}'s git stderr, `undefined` on success or none yet; optional.
   *  Why: docs/forensics/dispatch-claim.md#lastattemptstderr (the missing-credential incident). */
  lastAttemptStderr?(): string | undefined;
  /** W1-T2784: the claim ref's current commit MESSAGE, for {@link parseClaimAnchorMessage} to
   *  decode. `undefined` when absent, unfetched, or unreadable — each declines the
   *  `dead-claimant` arm rather than releasing on a guess. With expect, read ONLY that exact object,
   *  never a later holder. Omitting expect retains the current-holder lookup. Optional and last. */
  anchorMessage?(taskId: string, expect?: string): string | undefined;
  list?(): string[];
  /** W1-T9432: extend the claim at `expect` by one renewal commit; see {@link DispatchClaimRenewal}. */
  renew?(taskId: string, expect: string): DispatchClaimRenewal;
  /** W1-T10896: origin's tip of `refs/heads/<branch>`, `undefined` when absent or unreadable. */
  branchHead?(branch: string): string | undefined;
}

export interface ClaimGitDeps {
  /** Runs a git argv; returns its exit status, stdout and stderr. Injected by tests. */
  run(args: string[]): { status: number; stdout: string; stderr: string };
  /** Overrides the anchor so a test can make two writers distinguishable. */
  anchor?: () => string;
}

/** The real reserver: an orphan empty-tree commit pushed to the task's ref (as `gitTriageClaimReserver`);
 *  its pid+host+time message is legible to an operator and is the uniqueness source. */
export function gitDispatchClaimReserver(deps: ClaimGitDeps): DispatchClaimReserver {
  // Closure-scoped to one reserver, cleared on success, so a refusal never echoes an older attempt.
  let lastStderr: string | undefined;
  return {
    lastAttemptStderr() {
      return lastStderr;
    },
    mintAnchor() {
      if (deps.anchor) return deps.anchor();
      const tree = deps.run(["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
      return deps.run(["commit-tree", tree, "-m", claimAnchorMessage()]).stdout.trim();
    },
    attempt(taskId, anchor) {
      assertClaimRefPushAllowed(deps.run, dispatchClaimRef(taskId));
      const refused = claimCheckRefusal(taskId, deps.run(claimCheckArgs(taskId)));
      if (refused) {
        lastStderr = refused.stderr;
        return refused.outcome;
      }
      const res = deps.run(claimPushArgs(taskId, anchor));
      lastStderr = res.status === 0 ? undefined : res.stderr;
      return claimAttemptOutcome(res);
    },
    holder(taskId) {
      return holderFromLsRemote(deps.run(["ls-remote", "origin", dispatchClaimRef(taskId)]));
    },
    drop(taskId, opts = {}) {
      assertClaimRefPushAllowed(deps.run, dispatchClaimRef(taskId));
      return deps.run(claimDropArgs(taskId, opts.expect)).status === 0;
    },
    list() {
      return claimIdsFromLsRemote(deps.run(["ls-remote", "origin", "refs/rmd-dispatch/*"]));
    },
    branchHead(branch) {
      return runBranchHeadFromLsRemote(deps.run(["ls-remote", "origin", `refs/heads/${branch}`]), branch);
    },
    anchorMessage(taskId, expect) {
      const sha = expect ?? this.holder(taskId);
      if (!sha) return undefined;
      // Fetch acquires the object even when updating a stale local claim ref is rejected.
      deps.run(claimFetchArgs(taskId, expect));
      return messageFromCatFile(deps.run(["cat-file", "-p", sha]));
    },
    renew(taskId, expect) {
      const ref = dispatchClaimRef(taskId);
      const listed = deps.run(["ls-remote", "origin", ref]);
      if (listed.status !== 0) return renewalUnreachable(listed);
      const tip = holderFromLsRemote(listed);
      if (tip !== expect) return renewalLost(tip);
      const fetched = deps.run(renewalFetchArgs(ref));
      if (fetched.status !== 0) return renewalUnreachable(fetched);
      const message = claimRenewalMessage(messageFromCatFile(deps.run(["cat-file", "-p", expect])), claimRenewer());
      if (message === undefined) return { outcome: "unreachable", stderr: `${ref} anchor ${expect} is unreadable` };
      const tree = deps.run(["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
      const minted = deps.run(["commit-tree", tree, "-p", expect, "-m", message]);
      if (minted.status !== 0) return renewalUnreachable(minted);
      assertClaimRefPushAllowed(deps.run, ref);
      const sha = minted.stdout.trim();
      const pushed = deps.run(renewalPushArgs(ref, expect, sha));
      // A transport error can lose the response after origin accepted the commit.
      if (pushed.status !== 0 && holderFromLsRemote(deps.run(["ls-remote", "origin", ref])) === sha) {
        return { outcome: "renewed", sha };
      }
      return renewalOutcome(pushed, sha);
    },
  };
}

export type GitAnswer = { status: number; stdout: string; stderr: string };

function claimAnchorMessage(): string {
  return `rmd-dispatch claim ${process.pid}@${hostname()} ${new Date().toISOString()}`;
}

function claimRenewer(): string {
  return `${process.pid}@${hostname()} ${systemClock.iso()}`;
}

/** W1-T9432: the anchor's FIRST line verbatim, so {@link parseClaimAnchorMessage} still decodes the minter,
 *  plus `renewed <pid>@<host> <iso>`. `undefined` when the anchor does not decode — nothing to renew. */
export function claimRenewalMessage(anchorMessage: string | undefined, renewer: string): string | undefined {
  const first = (anchorMessage ?? "").trim().split("\n")[0] ?? "";
  return parseClaimAnchorMessage(first) ? `${first}\nrenewed ${renewer}` : undefined;
}

/** The newest `renewed` line a claim's tip message carries, `undefined` when it was never renewed. */
export function parseClaimRenewal(message: string | undefined): { by: string; renewedAtMs: number; renewedAtIso: string } | undefined {
  let newest: { by: string; renewedAtMs: number; renewedAtIso: string } | undefined;
  for (const m of (message ?? "").matchAll(/^renewed (\d+@\S+) (\S+)$/gm)) {
    const renewedAtMs = Date.parse(m[2]!);
    if (Number.isFinite(renewedAtMs) && (newest === undefined || renewedAtMs > newest.renewedAtMs)) newest = { by: m[1]!, renewedAtMs, renewedAtIso: m[2]! };
  }
  return newest;
}

export async function claimRefusalAnchorFields(reserver: DispatchClaimReserverAsync, taskId: string, holder: string) {
  const message = await reserver.anchorMessage?.(taskId, holder);
  const identity = parseClaimAnchorMessage(message);
  if (identity === undefined) return { holder };

  const tipRenewal = parseClaimRenewal(message);
  const renewals = new Map<number, string>();
  if (tipRenewal !== undefined) {
    renewals.set(tipRenewal.renewedAtMs, tipRenewal.renewedAtIso);
    // Each renewal replaces the message's renewal line and points to the preceding commit.
    const mintLine = message?.split("\n", 1)[0];
    for (const parent of await reserver.anchorParentMessages?.(holder) ?? []) {
      if (parent.split("\n", 1)[0] !== mintLine) break;
      const renewal = parseClaimRenewal(parent);
      if (renewal === undefined) break;
      renewals.set(renewal.renewedAtMs, renewal.renewedAtIso);
    }
  }
  const history = [...renewals].sort(([a], [b]) => a - b).map(([, timestamp]) => timestamp);
  return {
    holder,
    holder_pid: identity.pid,
    holder_host: identity.host,
    holder_minted_at: identity.mintedAtIso,
    holder_renewed_at: history.at(-1),
    holder_renewals: history,
  };
}

/** W1-T9432: one renewal's outcome. `lost` means the ref no longer carries the sha this holder last
 *  wrote — reclaimed, dropped or re-minted — and `holder` names what is there now, if anything. */
export type DispatchClaimRenewal =
  | { readonly outcome: "renewed"; readonly sha: string }
  | { readonly outcome: "lost"; readonly holder?: string }
  | { readonly outcome: "unreachable"; readonly stderr: string };

function renewalLost(tip: string | undefined): DispatchClaimRenewal {
  return tip === undefined ? { outcome: "lost" } : { outcome: "lost", holder: tip };
}

function renewalUnreachable(res: GitAnswer): DispatchClaimRenewal {
  return { outcome: "unreachable", stderr: res.stderr.replace(/\s+/g, " ").trim().slice(0, 300) || `git exited ${res.status}` };
}

function renewalFetchArgs(ref: string): string[] {
  return ["fetch", "--quiet", "--no-write-fetch-head", "origin", ref];
}

/** The lease is the whole point: a renewal can never recreate a dropped claim or overwrite a new holder's. */
function renewalPushArgs(ref: string, expect: string, sha: string): string[] {
  return ["push", `--force-with-lease=${ref}:${expect}`, "origin", `${sha}:${ref}`];
}

function renewalOutcome(res: GitAnswer, sha: string): DispatchClaimRenewal {
  if (res.status === 0) return { outcome: "renewed", sha };
  return classifyPushFailure(res.stderr) === "taken" ? { outcome: "lost" } : renewalUnreachable(res);
}

/** W1-T9432: renews the claim at `expect` through either reserver; one without `renew` cannot renew. */
export function renewDispatchClaim(reserver: DispatchClaimReserver, taskId: string, expect: string): DispatchClaimRenewal {
  return reserver.renew ? reserver.renew(taskId, expect) : { outcome: "unreachable", stderr: "this reserver cannot renew a claim" };
}

export async function renewDispatchClaimAsync(reserver: DispatchClaimReserverAsync, taskId: string, expect: string): Promise<DispatchClaimRenewal> {
  return reserver.renew ? await reserver.renew(taskId, expect) : { outcome: "unreachable", stderr: "this reserver cannot renew a claim" };
}

function claimCheckArgs(taskId: string): string[] {
  return ["ls-remote", "origin", dispatchClaimRef(taskId)];
}

/** W1-T12525: a held ref is `taken` and a failed read is `unreachable`, both with no push, so no
 *  pre-push hook runs. `undefined` means the ref is free; the push stays create-only for a race. */
function claimCheckRefusal(taskId: string, listed: GitAnswer): { outcome: DispatchClaimOutcome; stderr: string } | undefined {
  if (listed.status !== 0) return { outcome: "unreachable", stderr: listed.stderr };
  const held = holderFromLsRemote(listed);
  if (held === undefined) return undefined;
  return { outcome: "taken", stderr: `origin holds ${dispatchClaimRef(taskId)} at ${held}: not pushed, the push would be rejected` };
}

function claimPushArgs(taskId: string, anchor: string): string[] {
  return ["push", "origin", `${anchor}:${dispatchClaimRef(taskId)}`];
}

function claimAttemptOutcome(res: GitAnswer): DispatchClaimOutcome {
  return res.status === 0 ? "created" : classifyPushFailure(res.stderr);
}

function claimDropArgs(taskId: string, expect: string | undefined): string[] {
  const ref = dispatchClaimRef(taskId);
  return expect ? ["push", `--force-with-lease=${ref}:${expect}`, "origin", `:${ref}`] : ["push", "origin", `:${ref}`];
}

function claimFetchArgs(taskId: string, expect?: string): string[] {
  if (expect !== undefined) return ["fetch", "--quiet", "--no-write-fetch-head", "origin", expect];
  return ["fetch", "--quiet", "origin", `${dispatchClaimRef(taskId)}:${dispatchClaimRef(taskId)}`];
}

export function holderFromLsRemote(res: GitAnswer): string | undefined {
  if (res.status !== 0) return undefined;
  const sha = res.stdout.trim().split(/\s+/)[0];
  return sha ? sha : undefined;
}

function claimIdsFromLsRemote(res: GitAnswer): string[] {
  if (res.status !== 0) return [];
  return res.stdout
    .split("\n")
    .map((line) => /\srefs\/rmd-dispatch\/(\S+)$/.exec(line.trim())?.[1])
    .filter((id): id is string => id !== undefined);
}

function messageFromCatFile(res: GitAnswer): string | undefined {
  if (res.status !== 0) return undefined;
  const blank = res.stdout.indexOf("\n\n");
  return blank === -1 ? undefined : res.stdout.slice(blank + 2).trim();
}

export type Awaitable<T> = T | Promise<T>;

/** {@link DispatchClaimReserver}, awaitable (its sync git held the daemon loop up to 106 s); a sync one fits. */
export interface DispatchClaimReserverAsync {
  mintAnchor(): Awaitable<string>;
  attempt(taskId: string, anchor: string): Awaitable<DispatchClaimOutcome>;
  holder(taskId: string): Awaitable<string | undefined>;
  drop(taskId: string, opts?: { expect?: string }): Awaitable<boolean>;
  lastAttemptStderr?(): string | undefined;
  anchorMessage?(taskId: string, expect?: string): Awaitable<string | undefined>;
  /** First-parent messages after the exact tip, whose object `anchorMessage` fetched. */
  anchorParentMessages?(holder: string): Awaitable<string[]>;
  list?(): Awaitable<string[]>;
  listHeld?(): Awaitable<DispatchClaimListing>;
  renew?(taskId: string, expect: string): Awaitable<DispatchClaimRenewal>;
  branchHead?(branch: string): Awaitable<string | undefined>;
}

export interface ListedDispatchClaim {
  readonly taskId: string;
  readonly holder: string;
}

export type DispatchClaimListing = { ok: true; claims: ListedDispatchClaim[] } | { ok: false; stderr: string };

export function claimListingFromLsRemote(res: GitAnswer): DispatchClaimListing {
  if (res.status !== 0) return { ok: false, stderr: res.stderr.trim() || `git ls-remote exited ${res.status}` };
  const claims: ListedDispatchClaim[] = [];
  for (const line of res.stdout.split("\n")) {
    const m = /^([0-9a-f]{7,64})\s+refs\/rmd-dispatch\/(\S+)$/.exec(line.trim());
    if (m) claims.push({ taskId: m[2], holder: m[1] });
  }
  return { ok: true, claims };
}

export interface ClaimGitDepsAsync {
  run(args: string[]): Promise<GitAnswer>;
  anchor?: () => string;
}

export function gitDispatchClaimReserverAsync(deps: ClaimGitDepsAsync): DispatchClaimReserverAsync {
  let lastStderr: string | undefined;
  const holder = async (taskId: string): Promise<string | undefined> =>
    holderFromLsRemote(await deps.run(["ls-remote", "origin", dispatchClaimRef(taskId)]));
  return {
    lastAttemptStderr: () => lastStderr,
    async mintAnchor() {
      if (deps.anchor) return deps.anchor();
      const tree = (await deps.run(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
      return (await deps.run(["commit-tree", tree, "-m", claimAnchorMessage()])).stdout.trim();
    },
    async attempt(taskId, anchor) {
      await assertClaimRefPushAllowedAsync(deps.run, dispatchClaimRef(taskId));
      const refused = claimCheckRefusal(taskId, await deps.run(claimCheckArgs(taskId)));
      if (refused) {
        lastStderr = refused.stderr;
        return refused.outcome;
      }
      const res = await deps.run(claimPushArgs(taskId, anchor));
      lastStderr = res.status === 0 ? undefined : res.stderr;
      return claimAttemptOutcome(res);
    },
    holder,
    async drop(taskId, opts = {}) {
      await assertClaimRefPushAllowedAsync(deps.run, dispatchClaimRef(taskId));
      return (await deps.run(claimDropArgs(taskId, opts.expect))).status === 0;
    },
    async list() {
      return claimIdsFromLsRemote(await deps.run(["ls-remote", "origin", "refs/rmd-dispatch/*"]));
    },
    async listHeld() {
      return claimListingFromLsRemote(await deps.run(["ls-remote", "origin", "refs/rmd-dispatch/*"]));
    },
    async branchHead(branch) {
      return runBranchHeadFromLsRemote(await deps.run(["ls-remote", "origin", `refs/heads/${branch}`]), branch);
    },
    async anchorMessage(taskId, expect) {
      const sha = expect ?? await holder(taskId);
      if (!sha) return undefined;
      await deps.run(claimFetchArgs(taskId, expect));
      return messageFromCatFile(await deps.run(["cat-file", "-p", sha]));
    },
    async anchorParentMessages(holder) {
      const history = await deps.run(["log", "--first-parent", "-z", "--format=%B", holder, "--"]);
      return history.status === 0 ? history.stdout.split("\0").slice(1) : [];
    },
    async renew(taskId, expect) {
      const ref = dispatchClaimRef(taskId);
      const listed = await deps.run(["ls-remote", "origin", ref]);
      if (listed.status !== 0) return renewalUnreachable(listed);
      const tip = holderFromLsRemote(listed);
      if (tip !== expect) return renewalLost(tip);
      const fetched = await deps.run(renewalFetchArgs(ref));
      if (fetched.status !== 0) return renewalUnreachable(fetched);
      const message = claimRenewalMessage(messageFromCatFile(await deps.run(["cat-file", "-p", expect])), claimRenewer());
      if (message === undefined) return { outcome: "unreachable", stderr: `${ref} anchor ${expect} is unreadable` };
      const tree = (await deps.run(["hash-object", "-t", "tree", "/dev/null"])).stdout.trim();
      const minted = await deps.run(["commit-tree", tree, "-p", expect, "-m", message]);
      if (minted.status !== 0) return renewalUnreachable(minted);
      await assertClaimRefPushAllowedAsync(deps.run, ref);
      const sha = minted.stdout.trim();
      const pushed = await deps.run(renewalPushArgs(ref, expect, sha));
      if (pushed.status !== 0 && holderFromLsRemote(await deps.run(["ls-remote", "origin", ref])) === sha) {
        return { outcome: "renewed", sha };
      }
      return renewalOutcome(pushed, sha);
    },
  };
}

/** BACKSTOP, above the slowest measured claim spawn (106 s, 2026-10-06); past it the claim is unreachable. */
export const DISPATCH_CLAIM_GIT_TIMEOUT_MS = 300_000;

/** Resolves on every outcome: exit N → N; killed at the bound → 1, stderr NAMING it (so `unreachable`,
 *  never `taken`); signalled or never started → 1, as `gitRunAdapter` maps a null status. */
export function gitClaimRunnerAsync(
  repoDir: string,
  opts: { timeoutMs?: number; graceMs?: number; gitBin?: string } = {},
): ClaimGitDepsAsync["run"] {
  const timeoutMs = opts.timeoutMs ?? DISPATCH_CLAIM_GIT_TIMEOUT_MS;
  return (args) => routedAnswer(opts.gitBin ?? "git", ["-C", repoDir, ...args],
    { what: `git ${args[0]}`, timeoutMs, graceMs: opts.graceMs ?? GIT_FETCH_KILL_GRACE_MS });
}

/** W1-T13201: the darwin start this process's first good production read derived; never written to disk. */
let darwinNamespaceBootMs: number | undefined;

/**
 * W1-T2784: epoch ms this PID namespace's init started, or `undefined` on bad input — declines
 * arm 3 rather than guessing. On linux and every platform but darwin, `/proc/stat`'s `btime` plus
 * `/proc/1/stat` field 22 (start ticks) sums to the namespace's own start; without `/proc` it is
 * `undefined`. W1-T12356: darwin has no `/proc` and no pid namespace, so its pid space starts with
 * the kernel: now minus `os.uptime()`. No `sysctl` spawn, because the boot sweep is on the daemon path.
 *
 * TRAP: field 22 counts from the END of the line — `comm` (field 2) is parenthesized and can
 * contain spaces, so splitting on whitespace mis-indexes everything after it; slice after the
 * LAST `)` instead.
 */
export function readNamespaceBootMs(
  deps: {
    readFile?: (p: string) => string;
    clockTicks?: () => number;
    platform?: NodeJS.Platform;
    uptimeSec?: () => number;
    nowMs?: () => number;
  } = {},
): number | undefined {
  if ((deps.platform ?? process.platform) === "darwin") {
    // W1-T13201: the clock and the uptime are two reads, so a fresh derivation moves by milliseconds between
    // calls. A production read keeps its first good value for the process; an injected reader computes fresh.
    const injected = Object.values(deps).some((reader) => reader !== undefined);
    if (!injected && darwinNamespaceBootMs !== undefined) return darwinNamespaceBootMs;
    const bootMs = Math.round((deps.nowMs ?? (() => systemClock.now()))() - (deps.uptimeSec ?? uptime)() * 1000);
    if (!Number.isFinite(bootMs) || bootMs < 0) return undefined;
    if (!injected) darwinNamespaceBootMs = bootMs;
    return bootMs;
  }
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  try {
    const btimeLine = /^btime\s+(\d+)/m.exec(read("/proc/stat"));
    if (!btimeLine) return undefined;
    const btimeSec = Number(btimeLine[1]);
    const stat = read("/proc/1/stat");
    const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim();
    // field 3 is the first token after `comm`, so starttime (field 22) is index 19 here.
    const startTicks = Number(afterComm.split(/\s+/)[19]);
    const hz = deps.clockTicks?.() ?? 100; // CLK_TCK is 100 on every Linux this fleet runs.
    if (!Number.isFinite(btimeSec) || !Number.isFinite(startTicks) || !Number.isFinite(hz) || hz <= 0) return undefined;
    return Math.round((btimeSec + startTicks / hz) * 1000);
  } catch {
    // Unreadable /proc (non-Linux, a locked-down sandbox) declines arm 3 rather than guessing.
    return undefined;
  }
}

/** W1-T2784: does `pid` exist here? `true` on doubt — absence is half of arm 3's proof. On linux and
 *  every platform but darwin it checks `/proc/<pid>`. W1-T12356: on darwin it asks the kernel with
 *  `process.kill(pid, 0)`; only `ESRCH` means absent, and `EPERM` or any other error means present. */
export function pidIsPresent(
  pid: number,
  deps: { exists?: (p: string) => boolean; platform?: NodeJS.Platform; kill?: (pid: number, signal: number) => unknown } = {},
): boolean {
  if ((deps.platform ?? process.platform) === "darwin") {
    try {
      (deps.kill ?? ((p: number, signal: number) => process.kill(p, signal)))(pid, 0);
      return true;
    } catch (err) {
      // The kernel's answer, not a failure: only ESRCH proves absence; anything else stays PRESENT (fail-closed).
      return (err as { code?: unknown } | null)?.code !== "ESRCH";
    }
  }
  const exists = deps.exists ?? ((p: string) => existsSync(p));
  try {
    return exists(`/proc/${pid}`);
  } catch {
    // Cannot tell ⇒ report PRESENT (fail-closed, same direction as every other absent input here).
    return true;
  }
}

/** {@link decideDispatchClaimRelease}'s verdict plus whether the ref was actually dropped. */
export interface DispatchClaimReleaseResult extends DispatchClaimReleaseDecision {
  readonly dropped: boolean;
}

/**
 * Applies the five-arm release. An `anchor` means this run is the holder (arm 1); otherwise the
 * decision falls to evidence, dead-claimant, reaped-holder, then operator. {@link decideDispatchClaimRelease}
 * makes the call; this function only performs the I/O it authorizes — mirroring `releaseTriageClaim`.
 */
export function releaseDispatchClaim(
  taskId: string,
  reserver: DispatchClaimReserver,
  i: {
    anchor?: string;
    evidenceObserved?: boolean;
    /** W1-T2784: probe seam for the dead-claimant arm. Optional and last, so every existing
     *  caller and test fake keeps today's three-arm behavior unchanged when it's omitted. */
    livenessProbe?: (anchor: ClaimAnchorIdentity) => ClaimantLivenessProbe | undefined;
    replacedProbe?: (anchor: ClaimAnchorIdentity) => ReplacedClaimantProbe | undefined;
    reapedProbe?: (anchor: ClaimAnchorIdentity) => ReapedHolderProbe | undefined;
  } = {},
): DispatchClaimReleaseResult {
  // Only asked off the this-run path — releasing your own claim (arm 1) skips this I/O entirely.
  let anchorIdentity: ClaimAnchorIdentity | undefined;
  let liveness: ClaimantLivenessProbe | undefined;
  let replaced: ReplacedClaimantProbe | undefined;
  let reaped: ReapedHolderProbe | undefined;
  let judged: string | undefined;
  if (i.anchor === undefined && i.evidenceObserved !== true && (i.livenessProbe || i.replacedProbe || i.reapedProbe)) {
    judged = reserver.holder(taskId);
    anchorIdentity = judged ? parseClaimAnchorMessage(reserver.anchorMessage?.(taskId, judged)) : undefined;
    // The pid is only meaningful once an anchor parsed — probe after, never before.
    if (anchorIdentity) liveness = i.livenessProbe?.(anchorIdentity);
    if (anchorIdentity) replaced = i.replacedProbe?.(anchorIdentity);
    if (anchorIdentity) reaped = i.reapedProbe?.(anchorIdentity);
  }
  const decision = decideDispatchClaimRelease({
    heldByThisRun: i.anchor !== undefined,
    evidenceObserved: i.evidenceObserved === true,
    taskId,
    anchorIdentity,
    liveness,
    replaced,
    reaped,
  });
  if (!decision.release) return { ...decision, dropped: false };
  // Pinned via `--force-with-lease` to the sha just judged, so a claim re-minted since survives.
  if (decision.arm === "dead-claimant" || decision.arm === "reaped-holder") {
    return { ...decision, dropped: judged ? reserver.drop(taskId, { expect: judged }) : false };
  }
  return { ...decision, dropped: reserver.drop(taskId, i.anchor !== undefined ? { expect: i.anchor } : {}) };
}

/** {@link releaseDispatchClaim}, awaited; the liveness probe gets the anchor it parsed, never a re-read. */
export async function releaseDispatchClaimAsync(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  i: {
    anchor?: string;
    evidenceObserved?: boolean;
    livenessProbe?: (anchor: ClaimAnchorIdentity) => ClaimantLivenessProbe | undefined;
    replacedProbe?: (anchor: ClaimAnchorIdentity) => ReplacedClaimantProbe | undefined;
    reapedProbe?: (anchor: ClaimAnchorIdentity) => ReapedHolderProbe | undefined;
    expect?: string;
  } = {},
): Promise<DispatchClaimReleaseResult> {
  let anchorIdentity: ClaimAnchorIdentity | undefined;
  let liveness: ClaimantLivenessProbe | undefined;
  let replaced: ReplacedClaimantProbe | undefined;
  let reaped: ReapedHolderProbe | undefined;
  let judged: string | undefined;
  if (i.anchor === undefined && i.evidenceObserved !== true && (i.livenessProbe || i.replacedProbe || i.reapedProbe)) {
    judged = await reserver.holder(taskId);
    anchorIdentity = judged ? parseClaimAnchorMessage(await reserver.anchorMessage?.(taskId, judged)) : undefined;
    if (anchorIdentity) liveness = i.livenessProbe?.(anchorIdentity);
    if (anchorIdentity) replaced = i.replacedProbe?.(anchorIdentity);
    if (anchorIdentity) reaped = i.reapedProbe?.(anchorIdentity);
  }
  const decision = decideDispatchClaimRelease({
    heldByThisRun: i.anchor !== undefined,
    evidenceObserved: i.evidenceObserved === true,
    taskId,
    anchorIdentity,
    liveness,
    replaced,
    reaped,
  });
  if (!decision.release) return { ...decision, dropped: false };
  if (decision.arm === "dead-claimant" || decision.arm === "reaped-holder") {
    return { ...decision, dropped: judged ? await reserver.drop(taskId, { expect: judged }) : false };
  }
  const expect = i.anchor ?? i.expect;
  return { ...decision, dropped: await reserver.drop(taskId, expect !== undefined ? { expect } : {}) };
}

/** W1-T18747: how long a run waits before each further try to free its claim. A checkout that another lane's git is
 *  changing recovers within seconds, and a claim that outlives every try is left to {@link leftBehindClaims}. */
export const HELD_CLAIM_RELEASE_WAITS_MS: readonly number[] = [1_000, 5_000, 15_000];

/** W1-T18747: task id to the claim sha a finished run of THIS process could not free. Memory is enough: once the
 *  process is gone too, {@link claimantGoneReason} reads the claim's own pid. */
const leftBehindClaims = new Map<string, string>();

type HeldClaimStanding =
  | { readonly state: "mine"; readonly sha: string }
  | { readonly state: "absent" | "another-claim" | "unreadable" | "unlisted" };

/** What stands at the ref after a drop that did not report success. A renewal whose push landed but was reported as
 *  failed leaves a newer sha of the same mint, which is still this run's claim. */
async function heldClaimStanding(taskId: string, reserver: DispatchClaimReserverAsync, held: string): Promise<HeldClaimStanding> {
  if (!reserver.listHeld) return { state: "unlisted" };
  const listing = await reserver.listHeld();
  if (!listing.ok) return { state: "unreadable" };
  const sha = listing.claims.find((claim) => claim.taskId === taskId)?.holder;
  if (sha === undefined) return { state: "absent" };
  if (sha === held) return { state: "mine", sha };
  const own = parseClaimAnchorMessage(await reserver.anchorMessage?.(taskId, held));
  const now = parseClaimAnchorMessage(await reserver.anchorMessage?.(taskId, sha));
  if (own === undefined || now === undefined) return { state: "unreadable" };
  const sameMint = own.pid === now.pid && own.host === now.host && own.mintedAtMs === now.mintedAtMs;
  return sameMint ? { state: "mine", sha } : { state: "another-claim" };
}

/**
 * W1-T18747: a run frees the claim it holds, whatever way it ends. A drop that did not take is tried again while the
 * claim still stands, always pinned to this run's own sha, and one row records the end. A claim that outlives every try
 * is remembered, and {@link reclaimSilentDispatchClaim} frees it on the next sweep. Never throws: the run's own verdict
 * or error is what its caller reports.
 */
export async function releaseHeldDispatchClaim(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  anchor: string,
  log: (step: string, fields: Record<string, unknown>) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  let held = anchor;
  leftBehindClaims.set(taskId, held);
  try {
    for (let tries = 1; ; tries++) {
      const { arm, release, dropped, reason } = await releaseDispatchClaimAsync(taskId, reserver, { anchor: held });
      const standing: HeldClaimStanding = dropped ? { state: "absent" } : await heldClaimStanding(taskId, reserver, held);
      if (standing.state === "mine") leftBehindClaims.set(taskId, (held = standing.sha));
      const over = standing.state === "absent" || standing.state === "another-claim";
      const waitMs = over || standing.state === "unlisted" ? undefined : HELD_CLAIM_RELEASE_WAITS_MS[tries - 1];
      if (waitMs === undefined) {
        if (over) leftBehindClaims.delete(taskId);
        log("dispatch.claim_released", { ref: dispatchClaimRef(taskId), arm, release, dropped, reason, tries, ...(dropped ? {} : { claim_after: standing.state }) });
        return;
      }
      await sleep(waitMs);
    }
  } catch (error) {
    // The claim stays in leftBehindClaims, so the next sweep frees it.
    log("dispatch.claim_release_error", { error: String((error as Error)?.message ?? error) });
  }
}

/**
 * W1-T18747: why the claim at `sha` provably has no claimant left, or `undefined` on any doubt. Either a finished run
 * of this process could not free it, or a fleet lane of this instance minted it on this host and neither that process
 * nor the last one to renew it exists. A reused pid reads as present, which keeps the claim.
 */
function claimantGoneReason(i: {
  taskId: string; sha: string; anchor: ClaimAnchorIdentity; message: string | undefined; mine: boolean;
  host: Pick<NonNullable<BootSweepInputs["hostProbe"]>, "hostname" | "pidPresent"> | undefined;
}): string | undefined {
  const said = `${dispatchClaimRef(i.taskId)} is held by ${i.anchor.pid}@${i.anchor.host}, minted ${i.anchor.mintedAtIso}`;
  if (leftBehindClaims.get(i.taskId) === i.sha) return `${said}; this process's own run took it, has ended and could not free it — releasing`;
  if (!i.mine || i.host === undefined) return undefined;
  const localHost = i.host.hostname();
  const renewer = /^(\d+)@(\S+)$/.exec(parseClaimRenewal(i.message)?.by ?? `${i.anchor.pid}@${i.anchor.host}`);
  if (!renewer || !sameHost(i.anchor.host, localHost) || !sameHost(renewer[2]!, localHost)) return undefined;
  if (i.host.pidPresent(i.anchor.pid) || i.host.pidPresent(Number(renewer[1]))) return undefined;
  return `${said} by a fleet lane of this instance, and pid ${i.anchor.pid} no longer exists on this host — releasing`;
}

const MINT_ROW_ARCHIVE_READS = 3;

function claimLedgerFiles(stateDir: string, anchor: ClaimAnchorIdentity, fs: LedgerGrepFsDeps): Array<{ path: string; gzip: boolean; name: string }> {
  const names = fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : [];
  const archives = ledgerRotationEntries(names, stateDir)
    .map((entry) => ({ entry, name: entry.path.slice(stateDir.length + 1) }))
    .filter(({ name }) => (rotationStampIso(name) ?? "") >= anchor.mintedAtIso)
    .slice(0, MINT_ROW_ARCHIVE_READS);
  const files = [...archives.map(({ entry, name }) => ({ path: entry.path, gzip: entry.form === "gzip", name }))];
  if (fs.existsSync(ledgerLivePath(stateDir))) files.push({ path: ledgerLivePath(stateDir), gzip: false, name: LEDGER_FILENAME });
  return files;
}

function claimLedgerText(file: { path: string; gzip: boolean }, fs: LedgerGrepFsDeps): string {
  const raw = fs.readFileSync(file.path);
  return (file.gzip ? fs.gunzipSync(raw) : raw).toString("utf8");
}

export function findClaimMintRow(
  stateDir: string,
  taskId: string,
  anchor: ClaimAnchorIdentity,
  fs: LedgerGrepFsDeps = realLedgerFs,
): ClaimMintRow | undefined {
  const ref = dispatchClaimRef(taskId);
  for (const file of claimLedgerFiles(stateDir, anchor, fs)) {
    const text = claimLedgerText(file, fs);
    for (const line of text.split("\n")) {
      if (!line.includes(ref) || !line.includes("dispatch.claim")) continue;
      const parsed = parseLedgerRow(line);
      if (parsed.kind !== "row") continue;
      const row = parsed.row;
      if (row.step !== "dispatch.claim" || row.ref !== ref || row.outcome !== "created") continue;
      if (typeof row.ts !== "string" || row.ts < anchor.mintedAtIso || !sameHost(row.host, anchor.host)) continue;
      const runId = typeof row.run_id === "string" ? row.run_id : undefined;
      return { host: String(row.host), actor: String(row.actor ?? "unknown"), ts: row.ts, source: file.name, ...(runId ? { runId } : {}) };
    }
  }
  return undefined;
}

/** A daemon or run-child minted it: a fleet lane, never an operator session (operator_human, operator_ai, unknown). */
function isFleetMintActor(actor: string): boolean {
  return actor === "daemon" || actor === "run_child";
}

/** W1-T13241: a fleet lane of THIS instance minted the claim only when its mint row names this host AND a fleet
 *  actor. A hand session's row, or another host's, sits in the same ledger but no dead-claimant arm can judge it. */
function mintedByThisInstancesFleet(row: ClaimMintRow | undefined, localHost: string): boolean {
  return row !== undefined && sameHost(row.host, localHost) && isFleetMintActor(row.actor);
}

export function claimMintedByRerun(
  stateDir: string,
  taskId: string,
  anchor: ClaimAnchorIdentity,
  fs: LedgerGrepFsDeps = realLedgerFs,
): boolean {
  const runId = findClaimMintRow(stateDir, taskId, anchor, fs)?.runId;
  if (runId === undefined) return false;
  for (const file of claimLedgerFiles(stateDir, anchor, fs)) {
    for (const line of claimLedgerText(file, fs).split("\n")) {
      if (!line.includes("dispatch.rerun_override") || !line.includes(runId)) continue;
      const parsed = parseLedgerRow(line);
      if (parsed.kind === "row" && parsed.row.step === "dispatch.rerun_override" && parsed.row.run_id === runId) return true;
    }
  }
  return false;
}

function parseLedgerRow(line: string): { kind: "row"; row: Record<string, unknown> } | { kind: "torn" | "not-an-object" } {
  try {
    const row: unknown = JSON.parse(line);
    return row !== null && typeof row === "object" ? { kind: "row", row: row as Record<string, unknown> } : { kind: "not-an-object" };
  } catch {
    return { kind: "torn" };
  }
}

/** W1-T12528: the host the boot sweep judges its same-host claims on — the only place it reads the real host. */
export const realBootSweepHostProbe: NonNullable<BootSweepInputs["hostProbe"]> = {
  hostname: () => hostname(),
  namespaceBootMs: () => readNamespaceBootMs(),
  pidPresent: (pid) => pidIsPresent(pid),
};

/** W1-T10896: the same-host probe runTask's `taken` arm builds, for a sweep meeting a claim it does not own.
 *  An unknown namespace boot declines to the operator arm, as it does there. */
export function sameHostLivenessProbe(
  host: NonNullable<BootSweepInputs["hostProbe"]>,
): (anchor: ClaimAnchorIdentity) => ClaimantLivenessProbe | undefined {
  const localHost = host.hostname();
  return (anchor) => {
    const namespaceBootMs = host.namespaceBootMs();
    if (namespaceBootMs === undefined) return undefined;
    return { localHost, namespaceBootMs, namespaceBootIso: fixedClock(namespaceBootMs).iso(), pidPresent: host.pidPresent(anchor.pid) };
  };
}

/** W1-T10896: the verdict reason for a run whose own daemon restarted under it. A checkpoint handoff reason
 *  in daemon.ts, so a verdict carrying the run's pushed head is a resume receipt. */
export const ORPHANED_BY_RESTART = "orphaned-by-restart";

/** What this instance's ledger holds for one run id; `prUrl` is the run's own `pr.opened`. */
export interface RunLedgerState {
  readonly started: boolean;
  readonly verdict: boolean;
  readonly prUrl?: string;
}

/** W1-T12154: a run's {@link RunLedgerState}, plus the fields its verdict adds when it wrote no `worker.assignment`. */
export interface RunLedgerReading extends RunLedgerState {
  readonly assignmentFields?: Record<string, unknown>;
}

/** W1-T10896: reads the full run history, including starts before the claim was minted and verdicts in later rotations. */
export function readRunLedgerState(
  stateDir: string,
  runId: string,
  _anchor: ClaimAnchorIdentity,
  fs: LedgerGrepFsDeps = realLedgerFs,
): RunLedgerState {
  return readRunLedger(stateDir, runId, fs).state;
}

/**
 * The one pass {@link readRunLedgerState} makes. W1-T12154: it also follows the run's own rows the way the run's
 * ledger writer does, so a verdict the boot sweep writes for it records `worker_assigned: false` and its last stage.
 */
function readRunLedger(
  stateDir: string,
  runId: string,
  fs: LedgerGrepFsDeps,
): { state: RunLedgerState; assignmentFields: Record<string, unknown> } {
  let started = false;
  let verdict = false;
  let prUrl: string | undefined;
  const ownRows = workerAssignmentTracker();
  const runRows: Array<{ row: Record<string, unknown>; fileOrder: number }> = [];
  let fileOrder = 0;
  const names = fs.existsSync(stateDir) ? fs.readdirSync(stateDir) : [];
  // A run id ends with the time it was minted, so an archive cut before then cannot name the run. An id without one reads every archive.
  const mintedMs = Number(/-(\d{12,})$/.exec(runId)?.[1] ?? 0);
  const files = ledgerRotationEntries(names, stateDir)
    .filter((entry) => !(Date.parse(rotationStampIso(entry.path.slice(stateDir.length + 1)) ?? "") < mintedMs))
    .map((entry) => ({ path: entry.path, gzip: entry.form === "gzip" }));
  if (fs.existsSync(ledgerLivePath(stateDir))) files.push({ path: ledgerLivePath(stateDir), gzip: false });
  for (const file of files) {
    for (const line of claimLedgerText(file, fs).split("\n")) {
      if (!line.includes(runId)) continue;
      const parsed = parseLedgerRow(line);
      if (parsed.kind !== "row" || parsed.row.run_id !== runId) continue;
      if (typeof parsed.row.step === "string" && MONITOR_WRITTEN_RUN_STEPS.has(parsed.row.step)) continue;
      if (parsed.row.step === "run.start") started = true;
      if (parsed.row.step === "verdict") verdict = true;
      if (parsed.row.step === "pr.opened" && typeof parsed.row.pr_url === "string") prUrl = parsed.row.pr_url;
      if (typeof parsed.row.step === "string") runRows.push({ row: parsed.row, fileOrder: fileOrder++ });
    }
  }
  // Rotation can replay retained rows into the live ledger after newer rows. Reconstruct the
  // run's view by event time so replayed run.start/dispatch.claim rows cannot erase its last step.
  runRows.sort((a, b) => {
    const aTime = typeof a.row.ts === "string" ? Date.parse(a.row.ts) : Number.NaN;
    const bTime = typeof b.row.ts === "string" ? Date.parse(b.row.ts) : Number.NaN;
    if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) return aTime - bTime;
    if (Number.isFinite(aTime) !== Number.isFinite(bTime)) return Number.isFinite(aTime) ? 1 : -1;
    return a.fileOrder - b.fileOrder;
  });
  for (const { row } of runRows) ownRows.written(row.step as string, row);
  return { state: { started, verdict, ...(prUrl !== undefined ? { prUrl } : {}) }, assignmentFields: ownRows.verdictFields({}) };
}

/** The tip `git ls-remote origin refs/heads/<branch>` names for exactly `branch`, or `undefined`. */
export function runBranchHeadFromLsRemote(res: { status: number | null; stdout?: string | null }, branch: string): string | undefined {
  if (res.status !== 0) return undefined;
  for (const line of (res.stdout ?? "").split("\n")) {
    const [sha, ref] = line.trim().split("\t");
    if (ref === `refs/heads/${branch}` && sha !== undefined && /^[a-f0-9]{40}$/.test(sha)) return sha;
  }
  return undefined;
}

/** W1-T10896: the reads that end a run whose claim the same-host arm released. */
export interface RestartOrphanReads {
  runState: (runId: string, anchor: ClaimAnchorIdentity) => RunLedgerReading;
  branchHead: (branch: string) => string | undefined;
}

/** One boot-swept claim; `orphanVerdict` is the `verdict` row's fields for a run the restart orphaned. */
export type BootSweptClaim = DispatchClaimReleaseResult & { taskId: string; orphanVerdict?: Record<string, unknown> };

/** What one boot-sweep release judged, seen through its probes, so the verdict names the same anchor and namespace boot. */
interface BootSweepSeen { anchor?: ClaimAnchorIdentity; mintRow?: ClaimMintRow; liveness?: ClaimantLivenessProbe }

interface BootSweepProbeInputs {
  localHost: string;
  lockHeldSinceMs: number;
  lockHeldSinceIso: string;
  findMintRow: (taskId: string, anchor: ClaimAnchorIdentity) => ClaimMintRow | undefined;
  livenessProbe?: (anchor: ClaimAnchorIdentity) => ClaimantLivenessProbe | undefined;
  /** W1-T8176: the locks this boot reaped, by task id, and the boot that reaped them. */
  reapedLocks?: ReadonlyMap<string, InflightLockInfo>;
  reapedBy?: string;
}

/** The probes one boot-sweep release judges a claim with; the sync and the awaited sweep share them. */
function bootSweepProbes(taskId: string, i: BootSweepProbeInputs, seen: BootSweepSeen): {
  livenessProbe?: (anchor: ClaimAnchorIdentity) => ClaimantLivenessProbe | undefined;
  replacedProbe: (anchor: ClaimAnchorIdentity) => ReplacedClaimantProbe;
  reapedProbe: () => ReapedHolderProbe | undefined;
} {
  const probe = i.livenessProbe;
  const lock = i.reapedLocks?.get(taskId);
  return {
    ...(probe ? { livenessProbe: (anchor: ClaimAnchorIdentity) => (seen.liveness = probe(anchor)) } : {}),
    replacedProbe: (anchor) => {
      seen.anchor = anchor;
      seen.mintRow = i.findMintRow(taskId, anchor);
      return { localHost: i.localHost, lockHeldSinceMs: i.lockHeldSinceMs, lockHeldSinceIso: i.lockHeldSinceIso, mintRow: seen.mintRow };
    },
    // Asked after replacedProbe, so the mint row it found names the claim's run without a second ledger read.
    reapedProbe: () => lock && {
      localHost: i.localHost, lock, reapedBy: i.reapedBy ?? "this boot",
      ...(seen.mintRow?.runId !== undefined ? { claimRunId: seen.mintRow.runId } : {}),
    },
  };
}

interface RestartOrphanedRun {
  runId: string;
  branch: string;
  state: RunLedgerReading;
  anchor: ClaimAnchorIdentity;
  liveness: ClaimantLivenessProbe;
}

/**
 * W1-T10896: the run that minted a claim the same-host arm released. The run id is the claim's mint row's; the run
 * must have started and have no verdict, so a second boot writes none.
 */
function restartOrphanedRun(
  taskId: string,
  seen: BootSweepSeen,
  result: DispatchClaimReleaseResult,
  runState: RestartOrphanReads["runState"],
): RestartOrphanedRun | undefined {
  const { anchor, liveness } = seen;
  if (result.arm !== "dead-claimant" || !result.dropped || !anchor || !liveness || !sameHost(anchor.host, liveness.localHost)) return undefined;
  const runId = seen.mintRow?.runId;
  if (runId === undefined || !runId.startsWith(`${taskId}-`)) return undefined;
  const state = runState(runId, anchor);
  if (!state.started || state.verdict) return undefined;
  return { runId, branch: `run-${runId}`, state, anchor, liveness };
}

/**
 * W1-T10896: the ONE terminal verdict for a restart-orphaned run. With its pushed head and no PR of its own the row
 * is a checkpoint receipt; without, it carries none. `handed_off` is a non-worker verdict (non-worker-verdict.ts),
 * so it is never a strike. W1-T12154: a run that wrote no `worker.assignment` gets the record its own verdict would.
 */
function restartOrphanVerdict(taskId: string, run: RestartOrphanedRun, headSha: string | undefined): Record<string, unknown> {
  const { runId, branch, state, anchor, liveness } = run;
  return {
    run_id: runId,
    task_id: taskId,
    verdict: "handed_off",
    reason: ORPHANED_BY_RESTART,
    surface: "boot-sweep",
    claim_ref: dispatchClaimRef(taskId),
    claim_anchor: `${anchor.pid}@${anchor.host} ${anchor.mintedAtIso}`,
    namespace_boot: liveness.namespaceBootIso,
    detail: `run ${runId} minted its claim before this host's PID namespace started ${liveness.namespaceBootIso} ` +
      `and pid ${anchor.pid} is absent, so its daemon restarted under it and it cannot end itself`,
    ...(state.prUrl !== undefined ? { pr_url: state.prUrl } : {}),
    ...(headSha !== undefined ? { branch, head_sha: headSha } : {}),
    ...state.assignmentFields,
  };
}

/**
 * The boot sweep. W1-T5047's replaced-container probe judges a claim another host of this instance minted;
 * W1-T10896's `livenessProbe` judges one THIS host minted before its PID namespace booted (an in-place restart),
 * and `restartOrphan` then ends that claim's run.
 */
export function releaseReplacedContainerClaims(
  reserver: DispatchClaimReserver,
  i: BootSweepProbeInputs & {
    isMerged?: (taskId: string) => boolean;
    restartOrphan?: RestartOrphanReads;
  },
): BootSweptClaim[] {
  return (reserver.list?.() ?? []).map((taskId) => {
    const seen: BootSweepSeen = {};
    const result = releaseDispatchClaim(taskId, reserver, { evidenceObserved: i.isMerged?.(taskId) === true, ...bootSweepProbes(taskId, i, seen) });
    const reads = i.restartOrphan;
    const run = reads ? restartOrphanedRun(taskId, seen, result, reads.runState) : undefined;
    const orphanVerdict = run && reads ? restartOrphanVerdict(taskId, run, run.state.prUrl === undefined ? reads.branchHead(run.branch) : undefined) : undefined;
    return { taskId, ...result, ...(orphanVerdict ? { orphanVerdict } : {}) };
  });
}

export interface BootSweepInputs {
  /** W1-T12528: hostname, namespace boot and pid presence; absent ⇒ {@link realBootSweepHostProbe}. */
  hostProbe?: { hostname(): string; namespaceBootMs(): number | undefined; pidPresent(pid: number): boolean };
  lockHeldSinceMs: number;
  lockHeldSinceIso: string;
  stateDir: string;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** W1-T8176: the stale-lock reap the sweep runs first; absent ⇒ {@link sweepInflightLocksWithReceipts}. */
  sweepLocks?: (inflightDir: string, ledgerPath: string) => InflightSweepResult;
}

/**
 * W1-T8176: reaps this instance's dead-holder in-flight locks BEFORE any claim is judged, and hands the claim decision
 * the holder each reaped lock named. `daemonBoot` runs the same reap later, too late for this sweep to see its proof.
 * A failed reap is ledgered and proves nothing, so the claims are judged without it.
 */
function reapLocksForClaims(i: BootSweepInputs): ReadonlyMap<string, InflightLockInfo> {
  const reapedLocks = new Map<string, InflightLockInfo>();
  const inflightDir = join(i.stateDir, "inflight");
  try {
    const holders = (existsSync(inflightDir) ? readdirSync(inflightDir) : []).flatMap((entry) => {
      const taskId = entry.endsWith(".lock") ? entry.slice(0, -".lock".length) : undefined;
      const holder = taskId === undefined ? null : readInflightLock(inflightDir, taskId);
      return taskId !== undefined && holder ? [[taskId, holder] as const] : [];
    });
    // No readable holder, no run to prove dead: the injected host probe stays this sweep's only host read.
    if (holders.length === 0) return reapedLocks;
    const swept = (i.sweepLocks ?? sweepInflightLocksWithReceipts)(inflightDir, ledgerLivePath(i.stateDir));
    for (const [taskId, holder] of holders) if (swept.reaped.includes(taskId)) reapedLocks.set(taskId, holder);
    if (swept.reaped.length > 0) {
      i.log("daemon.inflight_sweep", { surface: "boot-sweep", reaped: swept.reaped.length, kept: swept.kept.length, live: swept.live.length,
        unverifiable_foreign_host: swept.unverifiableForeignHost.length, reaped_ids: swept.reaped.slice(0, 10) });
    }
  } catch (error) {
    i.log("daemon.inflight_sweep", { surface: "boot-sweep", error: String((error as Error)?.message ?? error) });
  }
  return reapedLocks;
}

/** The boot sweep's ledger reads; an in-place restart keeps the hostname, so only the same-host arms can judge its claims. */
function bootSweepReads(i: BootSweepInputs): BootSweepProbeInputs & { runState: RestartOrphanReads["runState"] } {
  const host = i.hostProbe ?? realBootSweepHostProbe;
  const livenessProbe = sameHostLivenessProbe(host);
  const localHost = host.hostname();
  return {
    localHost,
    reapedLocks: reapLocksForClaims(i),
    reapedBy: `the daemon boot of pid ${process.pid} on ${localHost}, which has held state/drain.lock since ${i.lockHeldSinceIso},`,
    lockHeldSinceMs: i.lockHeldSinceMs,
    lockHeldSinceIso: i.lockHeldSinceIso,
    findMintRow: (taskId, anchor) => findClaimMintRow(i.stateDir, taskId, anchor),
    livenessProbe,
    runState: (runId) => {
      const { state, assignmentFields } = readRunLedger(i.stateDir, runId, realLedgerFs);
      return { ...state, assignmentFields };
    },
  };
}

function ledgerBootSwept(swept: readonly BootSweptClaim[], log: BootSweepInputs["log"]): void {
  for (const claim of swept) {
    const { taskId, arm, release, dropped, reason } = claim;
    log("dispatch.claim_released", { ref: dispatchClaimRef(taskId), surface: "boot-sweep", arm, release, dropped, reason });
    if (claim.orphanVerdict) log("verdict", claim.orphanVerdict);
  }
}

/** W1-T10896: the daemon's boot sweep, ledgering every decision and each restart-orphaned run's verdict. */
export function bootSweepDispatchClaims(reserver: DispatchClaimReserver, i: BootSweepInputs): BootSweptClaim[] {
  const { runState, ...probes } = bootSweepReads(i);
  const swept = releaseReplacedContainerClaims(reserver, {
    ...probes,
    restartOrphan: { runState, branchHead: (branch) => reserver.branchHead?.(branch) },
  });
  ledgerBootSwept(swept, i.log);
  return swept;
}

/**
 * W1-T12238: {@link bootSweepDispatchClaims}, awaited, so its git reads leave the daemon loop free. It judges each
 * claim with the same probes and decision, and yields to the loop between claims.
 */
export async function bootSweepDispatchClaimsAsync(reserver: DispatchClaimReserverAsync, i: BootSweepInputs): Promise<BootSweptClaim[]> {
  const { runState, ...probes } = bootSweepReads(i);
  const swept: BootSweptClaim[] = [];
  for (const taskId of (await reserver.list?.()) ?? []) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const seen: BootSweepSeen = {};
    const result = await releaseDispatchClaimAsync(taskId, reserver, bootSweepProbes(taskId, probes, seen));
    const run = restartOrphanedRun(taskId, seen, result, runState);
    const orphanVerdict = run
      ? restartOrphanVerdict(taskId, run, run.state.prUrl === undefined ? await reserver.branchHead?.(run.branch) : undefined)
      : undefined;
    swept.push({ taskId, ...result, ...(orphanVerdict ? { orphanVerdict } : {}) });
  }
  ledgerBootSwept(swept, i.log);
  return swept;
}

export interface LandedClaimSweepInputs {
  isMerged: (taskId: string) => boolean;
  isIndeterminate: (taskId: string) => boolean;
  prUrlFor?: (taskId: string) => string | undefined;
  isRerunClaim?: (taskId: string, anchor: ClaimAnchorIdentity) => Awaitable<boolean>;
  localHost?: string;
  reportedRerun?: Set<string>;
  log: (step: string, fields: Record<string, unknown>) => void;
  /** W1-T13356: a listing the caller already started, so selection and this sweep share one `ls-remote`. */
  listing?: Promise<DispatchClaimListing>;
}

/** The held-claims listing the tick sweep reads: one `ls-remote` of `refs/rmd-dispatch/*`, or why there is none. */
export async function listHeldDispatchClaims(reserver: DispatchClaimReserverAsync): Promise<DispatchClaimListing> {
  return reserver.listHeld ? await reserver.listHeld() : { ok: false, stderr: "this reserver cannot list claims with their holders" };
}

export async function releaseLandedDispatchClaims(
  reserver: DispatchClaimReserverAsync,
  deps: LandedClaimSweepInputs,
): Promise<Array<DispatchClaimReleaseResult & ListedDispatchClaim>> {
  const listing: DispatchClaimListing = await (deps.listing ?? listHeldDispatchClaims(reserver));
  if (!listing.ok) {
    deps.log("dispatch.claim_sweep_failed", { surface: "tick-sweep", error: listing.stderr.slice(0, 300) });
    return [];
  }
  const results: Array<DispatchClaimReleaseResult & ListedDispatchClaim> = [];
  for (const claim of listing.claims) {
    if (!deps.isMerged(claim.taskId) || deps.isIndeterminate(claim.taskId)) continue;
    const ref = dispatchClaimRef(claim.taskId);
    const row = { ref, surface: "tick-sweep", holder: claim.holder, pr_url: deps.prUrlFor?.(claim.taskId) };
    if (deps.isRerunClaim) {
      const anchor = parseClaimAnchorMessage(await reserver.anchorMessage?.(claim.taskId));
      const local = anchor !== undefined && (deps.localHost === undefined || sameHost(anchor.host, deps.localHost));
      if (anchor && local && (await deps.isRerunClaim(claim.taskId, anchor))) {
        const left = {
          ...claim,
          arm: "evidence" as const,
          release: false,
          dropped: false,
          reason: `${ref} was minted by a --rerun lane (dispatch.rerun_override), which dispatches a merged task on purpose — leaving it`,
        };
        const reported = deps.reportedRerun;
        if (reported === undefined || !reported.has(claim.holder)) {
          reported?.add(claim.holder);
          deps.log("dispatch.claim_released", { ...row, arm: left.arm, release: false, dropped: false, reason: left.reason });
        }
        results.push(left);
        continue;
      }
    }
    const released = await releaseDispatchClaimAsync(claim.taskId, reserver, { evidenceObserved: true, expect: claim.holder });
    deps.log("dispatch.claim_released", { ...row, arm: released.arm, release: released.release, dropped: released.dropped, reason: released.reason });
    results.push({ ...claim, ...released });
  }
  return results;
}

// ── A CLAIM HOLDS ONLY WHILE ITS HOLDER RENEWS IT (W1-T9432) ─────────────────────────────────

/** A WRITE cadence for holders, never a decision bound: {@link decideClaimSilence} never reads it. */
export const DISPATCH_CLAIM_RENEW_INTERVAL_MS = 5 * 60_000;

/** The ledger steps the silence judge reads: claim mints and verdicts for W, its own report for once-only. */
export const CLAIM_SILENCE_LEDGER_STEPS: readonly string[] = ["dispatch.claim", "verdict", "dispatch.claim_unrenewed"];

/** Each archive's silence rows, kept on disk so that a new process does not read the archive again. */
const claimSilenceArchives = (stateDir: string) =>
  ledgerLineDigests(stateDir, { holder: "claim-silence", version: "1", steps: CLAIM_SILENCE_LEDGER_STEPS });

/** W is the p90 of this instance's claim-to-verdict durations; `samples` 0 means there is no W. */
export interface ClaimSilenceWindow {
  readonly windowMs?: number;
  readonly samples: number;
}

/** PURE. Pairs each `dispatch.claim` `created` row with the same run_id's `verdict` row. */
export function claimSilenceWindow(rows: Iterable<Record<string, unknown>>): ClaimSilenceWindow {
  const claimedAt = new Map<string, number>();
  const verdictAt = new Map<string, number>();
  for (const row of rows) {
    const runId = row.run_id;
    const at = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (typeof runId !== "string" || !Number.isFinite(at)) continue;
    const into = row.step === "dispatch.claim" && row.outcome === "created" ? claimedAt : row.step === "verdict" ? verdictAt : undefined;
    const earlier = into?.get(runId);
    if (into !== undefined && (earlier === undefined || at < earlier)) into.set(runId, at);
  }
  const durations: number[] = [];
  for (const [runId, start] of claimedAt) {
    const end = verdictAt.get(runId);
    if (end !== undefined && end >= start) durations.push(end - start);
  }
  if (durations.length === 0) return { samples: 0 };
  durations.sort((a, b) => a - b);
  return { windowMs: durations[Math.ceil(0.9 * durations.length) - 1]!, samples: durations.length };
}

export interface ClaimSignOfLife {
  readonly atMs: number;
  readonly atIso: string;
  readonly source: "minted" | "renewed" | "run-branch";
  readonly ref?: string;
}

export interface RunBranchCommit {
  readonly atMs: number;
  readonly atIso: string;
  readonly ref: string;
}

/** PURE. The newest of the mint, the tip's renewal, and the newest commit on a `run-<id>-*` branch. */
export function claimLastSignOfLife(anchor: ClaimAnchorIdentity, message: string | undefined, branch?: RunBranchCommit): ClaimSignOfLife {
  const renewal = parseClaimRenewal(message);
  let newest: ClaimSignOfLife = renewal && renewal.renewedAtMs > anchor.mintedAtMs
    ? { atMs: renewal.renewedAtMs, atIso: renewal.renewedAtIso, source: "renewed" }
    : { atMs: anchor.mintedAtMs, atIso: anchor.mintedAtIso, source: "minted" };
  if (branch && branch.atMs > newest.atMs) newest = { atMs: branch.atMs, atIso: branch.atIso, source: "run-branch", ref: branch.ref };
  return newest;
}

export type RunBranchActivity = { ok: true; newest?: RunBranchCommit; branches: readonly RunBranchCommit[] } | { ok: false; stderr: string };

/** The newest commit time on each origin `run-<taskId>-<epochMs>` branch, and the newest of them. Any failed read is `ok: false`. */
export async function readRunBranchActivity(taskId: string, run: ClaimGitDepsAsync["run"]): Promise<RunBranchActivity> {
  const failed = (res: GitAnswer): RunBranchActivity => ({ ok: false, stderr: res.stderr.replace(/\s+/g, " ").trim().slice(0, 300) || `git exited ${res.status}` });
  const listed = await run(["ls-remote", "origin", `refs/heads/run-${taskId}-*`]);
  if (listed.status !== 0) return failed(listed);
  let newest: RunBranchCommit | undefined;
  const branches: RunBranchCommit[] = [];
  for (const line of listed.stdout.split("\n")) {
    const m = /^([0-9a-f]{7,64})\s+(refs\/heads\/run-(\S+)-\d+)$/.exec(line.trim());
    if (!m || m[3] !== taskId) continue;
    const fetched = await run(["fetch", "--quiet", "--no-write-fetch-head", "origin", m[2]!]);
    if (fetched.status !== 0) return failed(fetched);
    const shown = await run(["log", "-1", "--format=%ct", m[1]!]);
    const atMs = Number(shown.stdout.trim()) * 1000;
    if (shown.status !== 0 || !Number.isFinite(atMs) || atMs <= 0) return failed(shown);
    const tip = { atMs, atIso: fixedClock(atMs).iso(), ref: m[2]! };
    branches.push(tip);
    if (newest === undefined || atMs > newest.atMs) newest = tip;
  }
  return newest === undefined ? { ok: true, branches } : { ok: true, newest, branches };
}

export type ClaimSilenceVerdict = "alive" | "unrenewed" | "reclaim" | "no-verdict";

export interface ClaimSilenceDecision {
  readonly verdict: ClaimSilenceVerdict;
  readonly reason: string;
  readonly silenceMs?: number;
}

/**
 * PURE. Judges a foreign claim by how long its holder has been silent, measured against W, this
 * fleet's own p90 build time: under W `alive`, from W `unrenewed` (report, keep), from 2W `reclaim`.
 * Every input it cannot read is `no-verdict` — the caller then leaves the claim to the operator arm.
 * FALSIFIER: test/a-dispatch-claim-holds-only-while-its-holder-renews-it.test.ts.
 */
export function decideClaimSilence(i: {
  taskId: string;
  anchor?: ClaimAnchorIdentity;
  lastSignOfLife?: ClaimSignOfLife;
  mintedByThisInstance: boolean;
  window: ClaimSilenceWindow;
  nowMs: number;
}): ClaimSilenceDecision {
  const ref = dispatchClaimRef(i.taskId);
  const w = i.window.windowMs;
  if (w === undefined || i.window.samples === 0 || !(w > 0))
    return { verdict: "no-verdict", reason: `no-duration-evidence: this instance has no measured claim-to-verdict duration, so ${ref}'s silence cannot be judged` };
  if (i.anchor === undefined) return { verdict: "no-verdict", reason: `${ref}'s anchor is unreadable, so its holder's silence cannot be judged` };
  if (i.mintedByThisInstance)
    return { verdict: "no-verdict", reason: `${ref} was minted by a fleet lane of this instance (its dispatch.claim created row names this host and a daemon or run_child actor), which the dead-claimant arm judges` };
  if (i.lastSignOfLife === undefined) return { verdict: "no-verdict", reason: `${ref}'s run branches are unreadable, so its last sign of life is unknown` };
  const silenceMs = Math.max(0, i.nowMs - i.lastSignOfLife.atMs);
  const judged = Math.max(w, CLAIM_SILENCE_FLOOR_MS);
  const said = `${ref} is held by ${i.anchor.pid}@${i.anchor.host}, minted ${i.anchor.mintedAtIso}; its last sign of life ` +
    `(${i.lastSignOfLife.source}) was ${i.lastSignOfLife.atIso}, ${silenceMs}ms ago, against W=${judged}ms (p90 of ${i.window.samples} measured builds` +
    `${judged > w ? `, ${w}ms raised to two renewal intervals` : ""})`;
  if (silenceMs >= 2 * judged) return { verdict: "reclaim", silenceMs, reason: `${said} — silent for 2W or more; reclaiming` };
  if (silenceMs >= judged) return { verdict: "unrenewed", silenceMs, reason: `${said} — silent for W or more; keeping it` };
  return { verdict: "alive", silenceMs, reason: `${said} — keeping it` };
}

/** A holder renews only every {@link DISPATCH_CLAIM_RENEW_INTERVAL_MS}, so silence shorter than two renewal intervals is no
 *  evidence it stopped: a measured W below this would let 2W reclaim a healthy holder before its first renewal. */
export const CLAIM_SILENCE_FLOOR_MS = 2 * DISPATCH_CLAIM_RENEW_INTERVAL_MS;

export interface ClaimSilenceJudgeInputs {
  run: ClaimGitDepsAsync["run"];
  stateDir: string;
  log: (step: string, fields: Record<string, unknown>) => void;
  say?: (line: string) => void;
  clock?: Clock;
  readRows?: (sinceIso: string) => Promise<Array<Record<string, unknown>>>;
  mintedByThisInstance?: (anchor: ClaimAnchorIdentity) => boolean;
  /** This instance's host, which a fleet lane's mint row names; absent ⇒ `os.hostname()`. */
  localHost?: string;
  /** W1-T18747: reads whether a claim's own process still exists here. Absent ⇒ no claim is judged by its pid. */
  hostProbe?: Pick<NonNullable<BootSweepInputs["hostProbe"]>, "hostname" | "pidPresent">;
  /** W1-T14874: the tick sweep drops a silent claim but never takes the task, so it retries no create. Absent ⇒ a lane. */
  surface?: "tick-sweep";
}

export interface ClaimSilenceJudgement extends ClaimSilenceDecision {
  readonly dropped?: boolean;
  /** Set only when this lane reclaimed the claim AND its retried create took it: the anchor it now holds. */
  readonly anchor?: string;
}

/**
 * W1-T9432: runTask's `taken` arm, once arms 1-3 declined. Reports a claim silent for W once per
 * judged sha (`dispatch.claim_unrenewed`); drops one silent for 2W, pinned to that sha
 * (`dispatch.claim_reclaimed`), and retries the create once so the judging lane builds the task.
 */
export async function reclaimSilentDispatchClaim(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  deps: ClaimSilenceJudgeInputs,
): Promise<ClaimSilenceJudgement> {
  const nowMs = (deps.clock ?? systemClock).now();
  const readRows = deps.readRows ?? ((since: string) => readLedgerUnionRecords(deps.stateDir, { since, step: CLAIM_SILENCE_LEDGER_STEPS,
    rotationLines: claimSilenceArchives(deps.stateDir) }));
  const rows = await readRows(fixedClock(nowMs - DISPATCH_VALUE_WINDOW_MS).iso());
  const window = claimSilenceWindow(rows);
  const readable = window.samples > 0 || deps.hostProbe !== undefined || leftBehindClaims.has(taskId);
  const judged = readable ? await reserver.holder(taskId) : undefined;
  const message = judged ? await reserver.anchorMessage?.(taskId) : undefined;
  const anchor = parseClaimAnchorMessage(message);
  const fleetMinted = (a: ClaimAnchorIdentity) => mintedByThisInstancesFleet(findClaimMintRow(deps.stateDir, taskId, a), deps.localHost ?? hostname());
  const mine = anchor !== undefined && (deps.mintedByThisInstance ?? fleetMinted)(anchor);
  const gone = judged !== undefined && anchor !== undefined
    ? claimantGoneReason({ taskId, sha: judged, anchor, message, mine, host: deps.hostProbe }) : undefined;
  if (gone !== undefined) {
    const fields = { ref: dispatchClaimRef(taskId), sha: judged, holder: `${anchor!.pid}@${anchor!.host}`, minted: anchor!.mintedAtIso, cause: "claimant-gone", reason: gone };
    return dropJudgedClaim(taskId, reserver, deps, judged!, { verdict: "reclaim", reason: gone }, fields);
  }
  const branches = anchor !== undefined && !mine && window.samples > 0 ? await readRunBranchActivity(taskId, deps.run) : undefined;
  const lastSignOfLife = anchor !== undefined && branches?.ok ? claimLastSignOfLife(anchor, message, branches.newest) : undefined;
  const decision = decideClaimSilence({ taskId, anchor, lastSignOfLife, mintedByThisInstance: mine, window, nowMs });
  if (decision.verdict === "no-verdict" || decision.verdict === "alive") return decision;
  const fields = {
    ref: dispatchClaimRef(taskId), sha: judged, holder: `${anchor!.pid}@${anchor!.host}`, minted: anchor!.mintedAtIso,
    last_sign_of_life: lastSignOfLife!.atIso, last_sign_of_life_source: lastSignOfLife!.source,
    ...(lastSignOfLife!.ref ? { last_sign_of_life_ref: lastSignOfLife!.ref } : {}),
    silence_ms: decision.silenceMs, window_ms: window.windowMs, samples: window.samples, reason: decision.reason,
  };
  if (decision.verdict === "unrenewed") {
    if (!rows.some((r) => r.step === "dispatch.claim_unrenewed" && r.sha === judged)) deps.log("dispatch.claim_unrenewed", fields);
    return decision;
  }
  return dropJudgedClaim(taskId, reserver, deps, judged!, decision, fields);
}

/** Drops the claim pinned to the sha judged; a lane then takes the task itself, the tick sweep never does. */
async function dropJudgedClaim(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  deps: ClaimSilenceJudgeInputs,
  judged: string,
  decision: ClaimSilenceDecision,
  fields: Record<string, unknown>,
): Promise<ClaimSilenceJudgement> {
  const dropped = await reserver.drop(taskId, { expect: judged });
  if (dropped && leftBehindClaims.get(taskId) === judged) leftBehindClaims.delete(taskId);
  deps.log("dispatch.claim_reclaimed", { ...fields, ...(deps.surface ? { surface: deps.surface } : {}), dropped });
  if (!dropped || deps.surface === "tick-sweep") return { ...decision, dropped };
  deps.say?.(`RECLAIMED a ${decision.silenceMs === undefined ? "leftover" : "silent"} claim — ${decision.reason}`);
  const fresh = await reserver.mintAnchor();
  const retried = await reserver.attempt(taskId, fresh);
  if (retried !== "created") return { ...decision, dropped };
  deps.log("dispatch.claim", {
    ref: dispatchClaimRef(taskId), outcome: retried, ...decideDispatchClaim(retried, { taskId }),
  });
  return { ...decision, dropped, anchor: fresh };
}

/**
 * W1-T14874: the tick sweep's silence pass. Selection defers a task whose claim another lane holds, so no lane ever meets
 * a claim whose holder died on another host or in a recycled container, and {@link reclaimSilentDispatchClaim} never
 * judges it. This judges every listed claim the landed sweep left with that same judge, over one ledger read, and drops
 * a claim silent for 2W pinned to the sha it judged. It never mints: the task is dispatched by the next selection.
 */
export async function sweepSilentDispatchClaims(
  reserver: DispatchClaimReserverAsync,
  listing: DispatchClaimListing,
  deps: ClaimSilenceJudgeInputs & { skip?: ReadonlySet<string> },
): Promise<Array<ClaimSilenceJudgement & { taskId: string }>> {
  if (!listing.ok) return [];
  const read = deps.readRows ?? ((since: string) => readLedgerUnionRecords(deps.stateDir, { since, step: CLAIM_SILENCE_LEDGER_STEPS,
    rotationLines: claimSilenceArchives(deps.stateDir) }));
  let rows: Promise<Array<Record<string, unknown>>> | undefined;
  const once = (since: string) => (rows ??= read(since));
  const judged: Array<ClaimSilenceJudgement & { taskId: string }> = [];
  for (const claim of listing.claims) {
    if (deps.skip?.has(claim.taskId)) continue;
    judged.push({ taskId: claim.taskId, ...(await reclaimSilentDispatchClaim(claim.taskId, reserver, { ...deps, readRows: once, surface: "tick-sweep" })) });
  }
  return judged;
}

// ── A FRESH HAND-BUILD BRANCH HOLDS THE DISPATCH (W1-T17752) ────────────────────────────────

/** The steps that name a run of this instance: any one of them with the branch's run id makes the branch its own. */
const OWN_RUN_LEDGER_STEPS: readonly string[] = ["run.start", "dispatch.claim", "verdict"];

export interface HandBuildHoldInputs {
  run: ClaimGitDepsAsync["run"];
  stateDir: string;
  clock?: Clock;
}

/** `hold` carries the `dispatch.claim` row's fields; `clear` says why nothing holds, with no `reason` when no branch exists. */
export type HandBuildHold =
  | { readonly kind: "hold"; readonly reason: string; readonly fields: Record<string, unknown> }
  | { readonly kind: "clear"; readonly reason?: string };

interface HandBuildCandidate { readonly runId: string; readonly ref: string; readonly epochMs: number; readonly lastMs: number }

/** The newer of the branch's newest commit and the epoch in its name. A time later than `nowMs` is no sign of life. */
function handBuildCandidate(tip: RunBranchCommit, nowMs: number): HandBuildCandidate | undefined {
  const m = /^refs\/heads\/run-(\S+-(\d{13}))$/.exec(tip.ref);
  if (!m) return undefined;
  const epochMs = Number(m[2]);
  const lastMs = Math.max(...[tip.atMs, epochMs].filter((at) => at <= nowMs));
  return Number.isFinite(lastMs) ? { runId: m[1]!, ref: tip.ref, epochMs: Math.min(epochMs, nowMs), lastMs } : undefined;
}

/** The run ids among `runIds` that this instance's ledger names since `sinceMs`. Throws when any part of that span is unread. */
async function ownRunIdsSince(stateDir: string, runIds: ReadonlySet<string>, sinceMs: number): Promise<Set<string>> {
  const unread: string[] = [];
  const rows = await readLedgerUnionRecords(stateDir, {
    since: fixedClock(sinceMs).iso(), step: OWN_RUN_LEDGER_STEPS,
    where: (row) => typeof row.run_id === "string" && runIds.has(row.run_id),
    onUnreadArchive: (path) => void unread.push(path),
    onUnreadLive: (path) => void unread.push(path),
    onUnreadDirectory: (path) => void unread.push(path),
    onColdExcluded: () => void unread.push("archives moved to cold storage"),
  });
  if (unread.length > 0) throw new Error(`could not read ${unread.join(", ")}`);
  return new Set(rows.map((row) => String(row.run_id)));
}

/**
 * Does a fresh run branch that no run of this instance made hold `taskId`? Fresh is under 2W of silence, the age at
 * which {@link decideClaimSilence} reclaims a claim, so an abandoned branch stops holding by itself. A refused or
 * stopped fleet build leaves its own branch behind, so every input it cannot read clears the dispatch, and so does a
 * ledger that starts after the branch was made: it cannot say whose the branch is.
 */
export async function freshHandBuildHold(taskId: string, deps: HandBuildHoldInputs): Promise<HandBuildHold> {
  const nowMs = (deps.clock ?? systemClock).now();
  const listed = await readRunBranchActivity(taskId, deps.run);
  if (!listed.ok) return { kind: "clear", reason: `run branches unreadable: ${listed.stderr}` };
  if (listed.branches.length === 0) return { kind: "clear" };
  // W pairs two rows inside the value window, so 2W is never longer than twice that window: older branches need no ledger read.
  const recent = listed.branches.flatMap((tip) => handBuildCandidate(tip, nowMs) ?? [])
    .filter((c) => nowMs - c.lastMs < 2 * DISPATCH_VALUE_WINDOW_MS);
  if (recent.length === 0) return { kind: "clear", reason: "no run branch was active recently" };
  try {
    const own = await ownRunIdsSince(deps.stateDir, new Set(recent.map((c) => c.runId)), Math.min(...recent.map((c) => c.epochMs)));
    const foreign = recent.filter((c) => !own.has(c.runId)).sort((a, b) => b.lastMs - a.lastMs);
    if (foreign.length === 0) return { kind: "clear", reason: "every recent run branch is this instance's own" };
    const windowStartMs = nowMs - DISPATCH_VALUE_WINDOW_MS;
    const rows = await readLedgerUnionRecords(deps.stateDir, {
      since: fixedClock(Math.min(...foreign.map((c) => c.epochMs)) - DISPATCH_VALUE_WINDOW_MS).iso(), step: OWN_RUN_LEDGER_STEPS,
    });
    const at = (row: Record<string, unknown>): number => Date.parse(String(row.ts));
    const window = claimSilenceWindow(rows.filter((row) => at(row) >= windowStartMs));
    if (window.windowMs === undefined || !(window.windowMs > 0)) return { kind: "clear", reason: "no measured claim-to-verdict window" };
    const known = foreign.filter((c) => rows.some((row) => at(row) <= c.epochMs));
    if (known.length === 0) return { kind: "clear", reason: "the ledger starts after the run branch was made" };
    const branch = known[0]!;
    const windowMs = Math.max(window.windowMs, CLAIM_SILENCE_FLOOR_MS);
    const ageMs = nowMs - branch.lastMs;
    const name = branch.ref.slice("refs/heads/".length);
    if (ageMs >= 2 * windowMs) return { kind: "clear", reason: `${name} has been silent for ${ageMs}ms, 2W or more` };
    const lastIso = fixedClock(branch.lastMs).iso();
    const endsIso = fixedClock(branch.lastMs + 2 * windowMs).iso();
    return {
      kind: "hold",
      reason: `${name} is on origin and no run of this instance made it; its last sign of life was ${lastIso}, ${ageMs}ms ago — ` +
        `deferring ${taskId} until ${endsIso} unless it moves again (2W, W=${windowMs}ms from ${window.samples} measured builds)`,
      fields: { branch: name, last_sign_of_life: lastIso, age_ms: ageMs, hold_ends_at: endsIso, window_ms: windowMs, samples: window.samples },
    };
  } catch (error) {
    return { kind: "clear", reason: `ledger unreadable: ${String((error as Error)?.message ?? error).slice(0, 300)}` };
  }
}

/**
 * runTask's step between taking the claim and any spend. On a hold it logs `dispatch.claim` as `hand_build_branch`, ends
 * the run through `end` and then drops the claim it took: the verdict lands first, so a throwing drop cannot lose it
 * (W1-T4708). With no hold, `note` is why, for the run's own `created` row.
 */
export async function yieldToFreshHandBuild<T>(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  anchor: string,
  deps: HandBuildHoldInputs & { log: (step: string, fields: Record<string, unknown>) => void; end: (reason: string) => T },
): Promise<{ ended?: T; note?: string }> {
  const hold = await freshHandBuildHold(taskId, deps);
  if (hold.kind === "clear") return { note: hold.reason };
  deps.log("dispatch.claim", { ref: dispatchClaimRef(taskId), outcome: "hand_build_branch", proceed: false, reason: hold.reason, ...hold.fields });
  const ended = deps.end(hold.reason);
  await releaseHeldDispatchClaim(taskId, reserver, anchor, deps.log);
  return { ended };
}

/** A run's own claim, renewed on {@link DISPATCH_CLAIM_RENEW_INTERVAL_MS} until `stop()` hands back the sha to release. */
export interface DispatchClaimLease {
  current(): string;
  stop(): Promise<string>;
}

export function holdDispatchClaim(
  taskId: string,
  reserver: DispatchClaimReserverAsync,
  anchor: string,
  opts: { intervalMs?: number; log?: (step: string, fields: Record<string, unknown>) => void } = {},
): DispatchClaimLease {
  let held = anchor;
  if (!reserver.renew) return { current: () => held, stop: async () => held };
  let inFlight: Promise<void> | undefined;
  let stopped = false;
  const ref = dispatchClaimRef(taskId);
  const renewOnce = async (): Promise<void> => {
    const renewal = await renewDispatchClaimAsync(reserver, taskId, held);
    if (renewal.outcome === "renewed") {
      held = renewal.sha;
      return;
    }
    opts.log?.("dispatch.claim_renew_failed", { ref, held, ...renewal });
    if (renewal.outcome === "lost") {
      stopped = true;
      clearInterval(timer);
    }
  };
  const timer = setInterval(() => {
    if (stopped || inFlight !== undefined) return;
    inFlight = renewOnce()
      .catch((error: unknown) => opts.log?.("dispatch.claim_renew_failed", { ref, held, outcome: "error", error: String((error as Error)?.message ?? error) }))
      .finally(() => {
        inFlight = undefined;
      });
  }, opts.intervalMs ?? DISPATCH_CLAIM_RENEW_INTERVAL_MS);
  timer.unref?.();
  return {
    current: () => held,
    async stop() {
      stopped = true;
      clearInterval(timer);
      await inFlight;
      return held;
    },
  };
}

// ── PR REPAIR CLAIMS (W1-T2677) ─────────────────────────────────────────────────────────────

/** One advisory claim on an open PR repair. Unlike a task-dispatch claim it expires: repairers
 *  already have an exact-head push guard, so this only prevents duplicate diagnosis work. */
export interface RepairClaim {
  readonly anchor: string;
  readonly prNumber: number;
  readonly holder: string;
  readonly claimedAtIso: string;
}

export function repairClaimRef(prNumber: number): string {
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) throw new RangeError(`invalid PR number: ${prNumber}`);
  return `refs/rmd-repair/${prNumber}`;
}

export type RepairClaimRead =
  | { readonly state: "present"; readonly claim: RepairClaim }
  | { readonly state: "absent" }
  | { readonly state: "unreachable"; readonly reason?: string };

export interface RepairClaimReserver {
  /** Mint an orphan commit carrying the holder and timestamp; performs no remote write. */
  mintAnchor(input: Omit<RepairClaim, "anchor">): string;
  /** Create the PR's ref if absent. The non-fast-forward rejection is the atomic contention. */
  attempt(prNumber: number, anchor: string): DispatchClaimOutcome;
  read(prNumber: number): RepairClaimRead;
  /** Replace exactly one expired anchor. A changed lease means another reclaimer won. */
  replace(prNumber: number, anchor: string, expectedAnchor: string): "replaced" | "lost" | "unreachable";
  /** Best-effort holder release, conditional on the ref still carrying this anchor. */
  drop(prNumber: number, expectedAnchor: string): boolean;
}

export interface RepairClaimDecision {
  readonly claimed: boolean;
  readonly outcome: "created" | "taken" | "reclaimed" | "lost" | "unreachable" | "unreadable";
  readonly reason: string;
  readonly anchor?: string;
  readonly holder?: string;
  readonly previousHolder?: string;
  readonly ageMs?: number;
}

/**
 * Atomically claims the diagnosis phase for one open PR: create-if-absent, or read the live
 * claim's holder/age, or (if expired) replace it via force-with-lease against the anchor just
 * read, so two reclaimers cannot both believe they won. Unreadable metadata fails closed.
 */
export function claimRepair(
  reserver: RepairClaimReserver,
  input: { prNumber: number; holder?: string; nowMs: number; ttlMs: number },
): RepairClaimDecision {
  repairClaimRef(input.prNumber); // validate before minting or touching origin
  if (!Number.isFinite(input.nowMs)) throw new RangeError(`invalid repair-claim clock: ${input.nowMs}`);
  if (!Number.isFinite(input.ttlMs) || input.ttlMs <= 0) throw new RangeError(`invalid repair-claim ttl: ${input.ttlMs}`);

  const holder = input.holder ?? `${process.pid}@${hostname()}`;
  const proposed: Omit<RepairClaim, "anchor"> = {
    prNumber: input.prNumber,
    holder,
    claimedAtIso: new Date(input.nowMs).toISOString(),
  };
  const anchor = reserver.mintAnchor(proposed);
  const attempt = reserver.attempt(input.prNumber, anchor);
  if (attempt === "created") {
    return {
      claimed: true,
      outcome: "created",
      anchor,
      holder,
      ageMs: 0,
      reason: `claimed ${repairClaimRef(input.prNumber)} for ${holder}`,
    };
  }
  if (attempt === "unreachable") {
    return {
      claimed: false,
      outcome: "unreachable",
      reason: `cannot reach origin to claim ${repairClaimRef(input.prNumber)}; repair diagnosis withheld`,
    };
  }

  const current = reserver.read(input.prNumber);
  if (current.state === "unreachable") {
    const detail = current.reason ? `: ${current.reason}` : "";
    return {
      claimed: false,
      outcome: "unreachable",
      reason: `cannot read the holder of ${repairClaimRef(input.prNumber)}${detail}; repair diagnosis withheld`,
    };
  }
  // The holder may have released between the rejected create and this read; refuse this round
  // and let the next caller retry the plain create path — an absent ref can't strand the PR.
  if (current.state === "absent") {
    return {
      claimed: false,
      outcome: "lost",
      reason: `${repairClaimRef(input.prNumber)} changed while it was being inspected; retry from fresh state`,
    };
  }

  const claimedAtMs = Date.parse(current.claim.claimedAtIso);
  if (!Number.isFinite(claimedAtMs)) {
    return {
      claimed: false,
      outcome: "unreadable",
      holder: current.claim.holder,
      reason: `${repairClaimRef(input.prNumber)} carries an invalid timestamp; expiry cannot be established`,
    };
  }
  const ageMs = Math.max(0, input.nowMs - claimedAtMs);
  if (ageMs < input.ttlMs) {
    return {
      claimed: false,
      outcome: "taken",
      holder: current.claim.holder,
      ageMs,
      reason: `${repairClaimRef(input.prNumber)} is held by ${current.claim.holder}, age ${ageMs}ms`,
    };
  }

  const replaced = reserver.replace(input.prNumber, anchor, current.claim.anchor);
  if (replaced === "replaced") {
    return {
      claimed: true,
      outcome: "reclaimed",
      anchor,
      holder,
      previousHolder: current.claim.holder,
      ageMs,
      reason: `reclaimed expired ${repairClaimRef(input.prNumber)} from ${current.claim.holder} at age ${ageMs}ms`,
    };
  }
  return {
    claimed: false,
    outcome: replaced === "lost" ? "lost" : "unreachable",
    holder: current.claim.holder,
    ageMs,
    reason:
      replaced === "lost"
        ? `${repairClaimRef(input.prNumber)} changed before expired-claim takeover; another repairer won`
        : `cannot reach origin to replace expired ${repairClaimRef(input.prNumber)}; repair diagnosis withheld`,
  };
}

const REPAIR_CLAIM_MESSAGE_PREFIX = "rmd-repair claim v1";

function parseRepairClaim(anchor: string, message: string): RepairClaim | undefined {
  const lines = message.trim().split("\n");
  if (lines[0] !== REPAIR_CLAIM_MESSAGE_PREFIX) return undefined;
  try {
    const parsed = JSON.parse(lines.slice(1).join("\n")) as Partial<RepairClaim>;
    if (
      !Number.isSafeInteger(parsed.prNumber) ||
      Number(parsed.prNumber) <= 0 ||
      typeof parsed.holder !== "string" ||
      parsed.holder.length === 0 ||
      typeof parsed.claimedAtIso !== "string"
    ) return undefined;
    return { anchor, prNumber: Number(parsed.prNumber), holder: parsed.holder, claimedAtIso: parsed.claimedAtIso };
  } catch (error) {
    // Malformed JSON and an invalid payload share this result; the catch stays explicit.
    void error;
    return undefined;
  }
}

/** Real Git implementation usable from a fleet fixer, Codex session, or operator checkout. */
export function gitRepairClaimReserver(deps: ClaimGitDeps): RepairClaimReserver {
  const minted = new Map<string, Omit<RepairClaim, "anchor">>();
  return {
    mintAnchor(input) {
      const tree = deps.run(["hash-object", "-t", "tree", "/dev/null"]);
      if (tree.status !== 0 || tree.stdout.trim().length === 0) throw new Error(`cannot mint repair claim tree: ${tree.stderr.trim()}`);
      const message = `${REPAIR_CLAIM_MESSAGE_PREFIX}\n${JSON.stringify(input)}`;
      const commit = deps.run(["commit-tree", tree.stdout.trim(), "-m", message]);
      if (commit.status !== 0 || commit.stdout.trim().length === 0) throw new Error(`cannot mint repair claim anchor: ${commit.stderr.trim()}`);
      const anchor = commit.stdout.trim();
      minted.set(anchor, input);
      return anchor;
    },
    attempt(prNumber, anchor) {
      assertClaimRefPushAllowed(deps.run, repairClaimRef(prNumber));
      const res = deps.run(["push", "origin", `${anchor}:${repairClaimRef(prNumber)}`]);
      return res.status === 0 ? "created" : classifyPushFailure(res.stderr);
    },
    read(prNumber) {
      const ref = repairClaimRef(prNumber);
      const listed = deps.run(["ls-remote", "origin", ref]);
      if (listed.status !== 0) return { state: "unreachable", reason: listed.stderr.replace(/\s+/g, " ").trim().slice(0, 300) };
      const anchor = listed.stdout.trim().split(/\s+/)[0];
      if (!anchor) return { state: "absent" };
      // ls-remote naming the anchor doesn't mean this checkout has the object — fetch this ref first.
      const fetched = deps.run(["fetch", "--quiet", "origin", ref]);
      if (fetched.status !== 0) return { state: "unreachable", reason: fetched.stderr.replace(/\s+/g, " ").trim().slice(0, 300) };
      const shown = deps.run(["show", "-s", "--format=%B", anchor]);
      if (shown.status !== 0) return { state: "unreachable", reason: shown.stderr.replace(/\s+/g, " ").trim().slice(0, 300) };
      const claim = parseRepairClaim(anchor, shown.stdout);
      return claim ? { state: "present", claim } : {
        state: "present",
        claim: { anchor, prNumber, holder: "unknown", claimedAtIso: "invalid" },
      };
    },
    replace(prNumber, anchor, expectedAnchor) {
      if (!minted.has(anchor)) throw new Error(`repair claim anchor ${anchor} was not minted by this reserver`);
      const ref = repairClaimRef(prNumber);
      assertClaimRefPushAllowed(deps.run, ref);
      const res = deps.run(["push", `--force-with-lease=${ref}:${expectedAnchor}`, "origin", `${anchor}:${ref}`]);
      if (res.status === 0) return "replaced";
      return classifyPushFailure(res.stderr) === "taken" ? "lost" : "unreachable";
    },
    drop(prNumber, expectedAnchor) {
      const ref = repairClaimRef(prNumber);
      assertClaimRefPushAllowed(deps.run, ref);
      return deps.run(["push", `--force-with-lease=${ref}:${expectedAnchor}`, "origin", `:${ref}`]).status === 0;
    },
  };
}
