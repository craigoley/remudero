import type { inboxGardenerSource } from "./inbox-retirement.js";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { isPromiseLike } from "./gardener.js";
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { writeAtomic } from "./fs-race-safe.js";
import { observeWhyMeFeedback, validWhyMeFeedback, type WhyMeFeedback } from "./inbox-why-me.js";
import { validInboxDismissalAudit, type InboxDismissalAudit } from "./inbox-dismissal-audit.js";

import { declinedWithReceipts } from "./inbox-verdict-receipts.js";
import { approveStoppedBeforeDraft, draftRefusalReason, ledgerProposalVerdicts, PROPOSAL_VERDICT_STEPS, parseDraftCache, parseProposalRegistry, updateProposalRegistry, updateProposalRegistryAsync,
  type DraftCache, type FilingRefusal, type InboxClassification, type Proposal } from "./inbox.js";
import { parseTasksFromYaml, type Task } from "./plan.js";
import { fleetExecutionEligible, inboxKind } from "./inbox-owner.js";
import type { AttentionCensus, AttentionJudgment } from "./inbox-responder.js";
import { classificationSnapshotKey } from "./read-page.js";
import { createBandMeaningReplayRegistryReader, readBandMeaningReplayStore, replayBandMeaningRefusals, replayBandMeaningRefusalsAsync,
  type BandMeaningReplayInput, type BandMeaningReplayPass, type BandMeaningReplayRegistryReader, type ReplayStranded } from "./inbox-replay.js";
import { appendLedger } from "./ledger.js";
import { machineTokens, type ApprovalProgress, type PlainStore } from "./inbox-plain.js";
import { appendPanelLedger } from "./panel-actions.js";
import { defaultIsPidAlive } from "./drain-lock.js";
import { ledgerLineDigests, readLedgerUnionRecords, readLedgerUnionRecordsSync } from "./ledger-union.js";
import { stripMintedFollowupAffix } from "./followup-dedup-census.js";
import { workerSpawnRetiredBy, WorkerSpawnRetiredError } from "./worker-provider.js";
import { WorkerNotStartedError } from "./worker.js";

/**
 * lib/fleet-lane.ts (W1-T4089) — the fleet triages its own findings.
 *
 * W1-T4086 took the fleet's own findings (620 of 674 live items on 2026-09-22) out of the operator's
 * inbox. Without this, nothing would move them: the only way a drafted finding became planned work
 * was an operator approve. Each pass, the daemon now:
 *   - MERGES a finding into an older open one about the same subject (same kind, same file, task or
 *     rule), declining the newer with a plain reason — one task, not several;
 *   - DECLINES a follow-up whose draft would only write a note (W1-T17998), keeping its question in the row;
 *   - FILES findings the inbox classification calls ready, through the ordinary `rmd approve`, which
 *     re-checks readiness and opens the same gate-compliant plan PR an operator's approve does.
 * It reads that classification from the snapshot serve's slow lane writes on a cadence, whether or not
 * anyone reads the inbox (inbox-view.ts), so a finding the inbox has retired (merged task, adoption
 * finding gone, resolved referent, superseded) never reaches it, and with no snapshot it does nothing.
 *
 * PACE, NOT A CAP. It files no more in a day than the fleet merged in the last day, minus what it
 * already filed in that day, so filing follows real throughput, rises when the fleet is fast, and
 * stops on its own when the fleet falls behind. What is ready goes to ONE `rmd approve` run, up to ten findings, which files
 * them in one pull request (W1-T18376); concurrent runs fetch the same checkout and fail on each other's ref locks (2026-09-23:
 * 47 spawned in one second, 162 failed). On 2026-12-23 one finding a pass had made 88 pull requests in a night.
 *
 * ITS MEMORY IS ITS OWN STORE, `state/fleet-lane-decisions.json`, never the live ledger, which
 * rotates every few minutes: read from the ledger, every decision was forgotten and re-made.
 *
 * Each kind can be switched off with `state/FLEET_LANE_OFF-<kind>` (the PAUSE pattern); a
 * switched-off kind is left untouched. Every decision writes `fleet_lane.decided` with a plain reason.
 */

export type FleetLaneDecision = "file" | "merge" | "note";

export interface FleetLaneDeps<R extends number | Promise<number> = number> {
  stateDir: string;
  ledgerPath: string;
  /** How many PRs the fleet merged in the last 24 hours. */
  mergedLastDay: () => R;
  /** Hand one drafted finding to the ordinary approve flow (`rmd approve`, detached). */
  approve: (proposalId: string) => void;
  /** W1-T18376: hand several to ONE approve run that files them together. Absent, one finding goes to `approve` a pass. */
  approveEach?: (proposalIds: readonly string[]) => void;
  clock?: Clock;
  /** W1-T9065: whether this process's gateway is still running that hand-off; absent, a hand-off with no rows is left alone. */
  handoffInFlight?: (proposalId: string) => boolean;
  /** W1-T9065: origin/main's sha now, so a repeated unrecorded failure waits for main to move. */
  originMainSha?: () => string | Promise<string>;
  isPidAlive?: (pid: number) => boolean;
  /** W1-T9041: names a band-replay proposal no re-draft could clear (`escalateReplayStranded`); absent, the replay
   *  still writes its row, undelivered. */
  escalateReplayStranded?: (stranded: ReplayStranded) => void;
  /** Awaited replay I/O; default held by this deps object, which the daemon resolves once for its lifetime. */
  replayRegistryReader?: BandMeaningReplayRegistryReader;
  /** W1-T9103: whether the later follow-up's text restates the earlier's (both with the minted affix stripped). Absent,
   *  only the shared-path rule merges follow-ups. An unavailable answer delays the next attempt for that pair. */
  sameFinding?: (earlier: string, later: string) => Sameness | Promise<Sameness>;
  retiredBy?: () => string | undefined;
}

/** W1-T9103: the judge's answer for a pair of follow-ups; "unavailable" is a third value, never read as "distinct". */
export type Sameness = "same" | "distinct" | "unavailable";

const DAY_MS = 24 * 60 * 60 * 1000;

/** W1-T18376: a finding that becomes ready this soon after the last hand-off waits for the next one, so findings drafted
 *  one after another share a pull request. The first after a quiet spell goes at once, and nothing ready is left out. */
export const FILING_COMPANY_WAIT_MS = 10 * 60_000;
/** One run takes at most this many: what one a pass, about a minute apart, handed over in that wait. A run checks its
 *  members' proofs one after another, minutes each, so a larger one would keep its first finding waiting for the last. */
export const FILING_RUN_SIZE = 10;

const REPO_PATH = /(?:src|test|scripts|docs|plan)\/[\w./-]+?\.\w+/;

export function classificationSnapshotPath(stateDir: string): string {
  return `${stateDir}/inbox-classified.json`;
}

/** Whether the pass a snapshot records saw every input (W1-T5886): serve's thread list labels rows read from it. */
export interface ClassificationEvidence {
  complete: boolean;
  incompleteReason?: string;
}

/** Written by serve's slow lane (inbox-view.ts), never by a read: each proposal's current classification state. */
export function writeClassificationSnapshot(stateDir: string, classifications: Array<{ proposalId: string; state: string; displayOwner?: "operator" | "fleet"; retirement?: { state?: string }; requiresReview?: true }>, clock: Clock = systemClock, evidence?: ClassificationEvidence): void {
  const states: Record<string, string> = {};
  for (const c of classifications) states[c.proposalId] = c.state;
  const displayOwners = classifications.every(c => c.displayOwner === "operator" || c.displayOwner === "fleet")
    ? Object.fromEntries(classifications.map(c => [c.proposalId, c.displayOwner])) : undefined;
  const restoredForReview = classifications.filter(c => c.retirement?.state === "restored_for_review").map(c => c.proposalId);
  const requiresReview = classifications.filter(c => c.requiresReview || c.retirement?.state === "restored_for_review").map(c => c.proposalId);
  writeAtomic(classificationSnapshotPath(stateDir), JSON.stringify({ generatedAt: clock.iso(), ...(evidence ?? {}), states, requiresReview,
    ...(displayOwners ? { displayOwners, restoredForReview } : {}) }) + "\n");
}

/** The last written classification, with when it was written; undefined when none is readable. `complete` is absent
 *  when the writer did not record it. */
export function readClassificationSnapshot(stateDir: string): ({ generatedAt: string | null; states: Record<string, string>; displayOwners?: Record<string, "operator" | "fleet">; restoredForReview?: string[]; requiresReview?: string[] } & Partial<ClassificationEvidence>) | undefined {
  const raw = readJson(classificationSnapshotPath(stateDir));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { generatedAt?: unknown; states?: unknown; complete?: unknown; incompleteReason?: unknown; displayOwners?: unknown; restoredForReview?: unknown; requiresReview?: unknown };
    if (!parsed.states || typeof parsed.states !== "object") return undefined;
    let owners: Record<string, "operator" | "fleet"> | undefined;
    if (parsed.displayOwners !== undefined) {
      if (!parsed.displayOwners || typeof parsed.displayOwners !== "object" || Array.isArray(parsed.displayOwners) ||
        Object.keys(parsed.displayOwners).length !== Object.keys(parsed.states).length ||
        !Object.keys(parsed.states).every(id => Object.hasOwn(parsed.displayOwners!, id) && ["operator", "fleet"].includes((parsed.displayOwners as Record<string, string>)[id]!)) ||
        !Array.isArray(parsed.restoredForReview) || new Set(parsed.restoredForReview).size !== parsed.restoredForReview.length ||
        !parsed.restoredForReview.every(id => typeof id === "string" && (parsed.displayOwners as Record<string, string>)[id] === "operator")) return undefined;
      owners = parsed.displayOwners as Record<string, "operator" | "fleet">;
    } else if (parsed.restoredForReview !== undefined) return undefined;
    if (parsed.requiresReview !== undefined && (!Array.isArray(parsed.requiresReview) ||
      new Set(parsed.requiresReview).size !== parsed.requiresReview.length ||
      !parsed.requiresReview.every(id => typeof id === "string" && Object.hasOwn(parsed.states!, id) && (!owners || owners[id] === "operator")))) return undefined;
    return {
      generatedAt: typeof parsed.generatedAt === "string" ? parsed.generatedAt : null, states: parsed.states as Record<string, string>,
      ...(owners ? { displayOwners: owners, restoredForReview: parsed.restoredForReview as string[] } : {}),
      ...(parsed.requiresReview !== undefined ? { requiresReview: parsed.requiresReview as string[] } : {}),
      ...(typeof parsed.complete === "boolean" ? { complete: parsed.complete } : {}),
      ...(typeof parsed.incompleteReason === "string" ? { incompleteReason: parsed.incompleteReason } : {}),
    };
  } catch {
    // deliberate: an unreadable snapshot reads as none, and the lane then does nothing this pass.
    return undefined;
  }
}

/** W1-T5897: everything serve's inbox readers build from, which the slow lane persists so serve's main thread never classifies. */
export function persistedInboxPath(stateDir: string): string {
  return `${stateDir}/inbox-classification.json`;
}

/** What one slow-lane pass classified. `identity` names the content; a re-stamp of the same content keeps it. */
export interface PersistedInboxContent extends ClassificationEvidence {
  gardenerSource?: ReturnType<typeof inboxGardenerSource>;
  gardenerDependencyEvidence?: Array<{ id: string; merged: boolean | null }>;
  /** One completed classification, shared by the census, every section and every cursor. */
  snapshotKey?: string;
  attentionCensus?: AttentionCensus;
  /** Advisory receipt projection has its OWN identity; it never changes the frozen classification. */
  whyMeFeedback?: WhyMeFeedback;
  snapshotScope?: { instance?: string; repository?: string; root?: string };
  sourceIdentity?: InboxSourceIdentity;
  proposals: Proposal[];
  classifications: InboxClassification[];
  /** The only ledger rows the readers take from a pass: fleet-lane decisions and verify-human releases. */
  ledgerRows: Array<Record<string, unknown>>;
  mergedTaskIds: string[];
  projectionIndeterminate: boolean;
  /** Retained attention evidence read by the slow lane, never rescanned by a console request. */
  attentionEvidence?: InboxAttentionEvidence;
  dismissalAudit?: InboxDismissalAudit;
  /** The decision and plain-message stores the pass's lanes were built with; absent from a file written before they were carried. */
  stores?: { fleetDecisions: DecisionStore; plainMessages: PlainStore; approvals?: Record<string, ApprovalProgress> };
}

/** The owned inputs of a non-core classification; a different source is never a substitute. */
export interface InboxSourceIdentity {
  instance: string;
  repository: string;
  root: string;
  planPath: string;
  ledgerPath: string;
  inboxRoot: string;
}

export interface InboxAttentionEvidence {
  archiveLedger: "partial" | "unavailable";
  releases: Array<[taskId: string, receipt: string]>;
  judges: Array<[taskId: string, judgement: AttentionJudgment]>;
}

function validAttentionEvidence(value: InboxAttentionEvidence | undefined, maxTasks: number): InboxAttentionEvidence | undefined {
  const taskId = (id: unknown) => typeof id === "string" && /^W\d+-T[A-Za-z0-9]+$/.test(id);
  if (!value || (value.archiveLedger !== "partial" && value.archiveLedger !== "unavailable") ||
    !Array.isArray(value.releases) || !Array.isArray(value.judges) || value.releases.length > maxTasks || value.judges.length > maxTasks) return undefined;
  const releasesValid = value.releases.every((row) => Array.isArray(row) && row.length === 2 && taskId(row[0]) && typeof row[1] === "string" && row[1].length <= 512);
  const judgesValid = value.judges.every((row) => Array.isArray(row) && row.length === 2 && taskId(row[0]) && row[1] && typeof row[1] === "object" &&
    typeof row[1].reason === "string" && row[1].reason.length <= 300 &&
    (row[1].state === "unclassified" || row[1].state === undefined && typeof row[1].decision === "string" && row[1].decision.length <= 64 ||
      row[1].state === "judged" && ["needs_operator", "automate", "backlog"].includes(row[1].decision) &&
      (row[1].at === null || typeof row[1].at === "string" && row[1].at.length <= 64)));
  return releasesValid && judgesValid ? value : undefined;
}
export interface PersistedInbox extends PersistedInboxContent {
  identity: string;
  generatedAt: string;
}

/**
 * W1-T13606: each persisted classification object's validity, by object. Checking it re-hashes the whole classification
 * (about 6.6 MB of JSON on the Azure host), and serve's Inbox projection checked the same object on every inboxLanes
 * call, on its request loop (25 stalls, 52 s, in the four hours to 04:00Z on 2026-11-17/18). A persisted classification
 * is read once per file version and never edited in place, so its answer cannot change; a new read is a new object.
 */
const validatedSnapshots = new WeakMap<object, boolean>();

export function validInboxSnapshot(value: Partial<PersistedInbox>): boolean {
  const known = validatedSnapshots.get(value);
  if (known !== undefined) return known;
  const valid = checkInboxSnapshot(value);
  validatedSnapshots.set(value, valid);
  return valid;
}

function checkInboxSnapshot(value: Partial<PersistedInbox>): boolean {
  if (value.snapshotKey === undefined && value.attentionCensus === undefined) return true;
  const census = value.attentionCensus;
  const scope = value.snapshotScope;
  const owned = scope && (typeof scope.root === "string" && scope.root.trim() !== "" ||
    typeof scope.instance === "string" && scope.instance !== "" && typeof scope.repository === "string" && scope.repository !== "");
  const { identity: _identity, generatedAt: _generatedAt, snapshotKey: _snapshotKey, attentionCensus: _census, whyMeFeedback: _whyMeFeedback, ...content } = value;
  const { snapshotKey: _censusKey, ...facts } = census ?? {};
  const attention = ["decision", "reply", "in_progress", "history", "awaiting_daemon"] as const;
  const measured = (counts: object | undefined, keys: readonly string[]) => counts !== null && counts !== undefined &&
    keys.every(key => { const n = (counts as Record<string, unknown>)[key]; return typeof n === "number" && Number.isSafeInteger(n) && n >= 0; });
  return Boolean(owned) && typeof value.snapshotKey === "string" && /^[a-f0-9]{64}$/.test(value.snapshotKey) &&
    census?.snapshotKey === value.snapshotKey && (census.state === "complete" || census.state === "partial") &&
    classificationSnapshotKey(content, facts) === value.snapshotKey &&
    measured(census.counts, attention) && measured(census.verifiedCounts, attention) &&
    measured(census.decisionReadiness, ["ready", "needsPreparation", "needsTriage", "unknown"]) &&
    Array.isArray(census.items) && census.sources !== null && census.sources !== undefined &&
    ["plan", "registry", "liveLedger", "archiveLedger", "githubProjection"].every(key =>
      ["observed", "partial", "unavailable"].includes((census.sources as Record<string, string>)[key] ?? "")) &&
    value.stores !== null && typeof value.stores === "object";
}

export function persistedInboxIdentity(content: PersistedInboxContent): string {
  return createHash("sha256").update(JSON.stringify(content)).digest("hex").slice(0, 32);
}

/** Written atomically by the slow lane, stamped at `atMs`, the same instant the view bodies it built name. */
export function writePersistedInbox(stateDir: string, content: PersistedInboxContent, atMs: number): PersistedInbox {
  const persisted = { identity: persistedInboxIdentity(content), generatedAt: fixedClock(atMs).iso(), ...content };
  writeAtomic(persistedInboxPath(stateDir), JSON.stringify(persisted) + "\n");
  return persisted;
}

/** The last persisted classification; undefined when none is readable, which a reader answers as not ready. */
export function readPersistedInbox(stateDir: string): PersistedInbox | undefined {
  const raw = readJson(persistedInboxPath(stateDir));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedInbox>;
    const valid = typeof parsed.identity === "string" && Number.isFinite(Date.parse(parsed.generatedAt ?? "")) && Array.isArray(parsed.proposals) &&
      Array.isArray(parsed.classifications) && Array.isArray(parsed.ledgerRows) && Array.isArray(parsed.mergedTaskIds) && typeof parsed.complete === "boolean";
    // A legacy unkeyed classification cannot qualify advisory history; retain its pending reader state.
    const whyMeFeedback = parsed.snapshotKey === undefined && parsed.attentionCensus === undefined ? undefined : parsed.whyMeFeedback;
    return valid && validInboxSnapshot(parsed) && validWhyMeFeedback(whyMeFeedback, parsed.snapshotKey, parsed.snapshotScope) ? { ...parsed, whyMeFeedback, attentionEvidence: validAttentionEvidence(parsed.attentionEvidence, parsed.proposals!.length),
      dismissalAudit: validInboxDismissalAudit(parsed.dismissalAudit) } as PersistedInbox : undefined;
  } catch {
    // deliberate: a torn or foreign file is no classification, answered as not ready until the next pass rewrites it.
    return undefined;
  }
}

/** The classification states a finding can be worked from: open, not retired, declined or ratified. */
const OPEN_STATES: ReadonlySet<string> = new Set(["ready", "not_ready", "drafting", "deferred_with_trigger"]);
const ORIGIN = "fleet-lane";

/** How many commits landed on origin/main's first-parent line in the last day — the merge rate the
 *  lane paces its filing by. */
export function mergedInLastDay(repoDir: string, run: (args: string[]) => string = (args) => execFileSync("git", args, { encoding: "utf8" })): number {
  return runStepsSync(mergedInLastDaySteps(repoDir, run));
}

const mergeRateExecFile = promisify(execFile);

export function mergedInLastDayAsync(
  repoDir: string,
  run: (args: string[]) => string | Promise<string> = async (args) => (await mergeRateExecFile("git", args, { encoding: "utf8" })).stdout,
): Promise<number> {
  return runStepsAsync(mergedInLastDaySteps(repoDir, run));
}

function* mergedInLastDaySteps(repoDir: string, run: (args: string[]) => string | Promise<string>): Steps<number> {
  try {
    const raw = yield* step(() => run(["-C", repoDir, "log", "origin/main", "--first-parent", "--since=24 hours ago", "--format=%H"]));
    return raw.split("\n").filter(Boolean).length;
  } catch {
    // deliberate: an unanswerable merge rate is zero, which files nothing — never a guess upward.
    return 0;
  }
}

export function fleetLaneOffPath(stateDir: string, kind: string): string {
  return `${stateDir}/FLEET_LANE_OFF-${kind}`;
}

/** What a finding is ABOUT: its kind plus the first file path, task id or rule it names. Two open
 *  findings with the same subject are one piece of work. `undefined` when it names nothing shared. */
export function findingSubject(proposalId: string): string | undefined {
  const kind = inboxKind(proposalId);
  const path = REPO_PATH.exec(proposalId)?.[0];
  if (path) return `${kind}|${path}`;
  // W1-T9103 (operator ruling 2026-10-13): a shared task id alone no longer merges two follow-ups; they are candidates
  // for `mergeFollowupRestatements`, which asks whether they share a path or restate one another.
  const task = kind === "followup" ? undefined : /\b[A-Z][A-Z0-9]*-T\d+\b/.exec(proposalId)?.[0];
  if (task) return `${kind}|${task}`;
  if (kind === "codeql-quality") return `${kind}|${proposalId.slice(kind.length + 1)}`;
  return undefined;
}

function readJson(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** The live ledger's rows that decide a proposal ({@link ledgerProposalVerdicts}). No other line is parsed: the file holds
 *  tens of thousands of them, and this runs on the daemon's loop. */
function readProposalVerdictRows(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!PROPOSAL_VERDICT_STEPS.some((step) => line.includes(step))) continue;
    try {
      rows.push(JSON.parse(line) as Record<string, unknown>);
    } catch {
      // deliberate: a torn ledger line is skipped here; this reader only counts and looks up rows.
    }
  }
  return rows;
}

const PLAIN_REASON: Record<FleetLaneDecision, string> = {
  file: "The fleet turned this finding into planned work.",
  merge: "Folded into an older finding about the same thing, so the fleet does the work once.",
  note: "This question would only have added a note, so the fleet did not build it. Restore it to have it built.",
};

export function fleetLaneStorePath(stateDir: string): string {
  return `${stateDir}/fleet-lane-decisions.json`;
}

/** W1-T9065: a `file` decision's hand-off is `pending` until a row settles it; one that exited with no
 *  outcome row keeps `unrecorded` (the sha it failed at, and how often in a row) and no longer holds. */
export type DecisionStore = Record<string, {
  decision: FleetLaneDecision;
  ts: string;
  handoff?: "pending";
  unrecorded?: { sha?: string; count: number };
  /** 2026-11-29: a fingerprint of the draft this `file` decision handed over; absent on decisions made before it. */
  draft?: string;
  /** 2026-11-29: how many hand-offs in a row the approve step refused, and the draft the last of them handed over.
   *  Cleared by an approval. W1-T18636: `drafts` is how many different drafts in a row were refused, when
   *  more than one. */
  refused?: { count: number; draft?: string; drafts?: number };
  /** W1-T16752: the ratify.approved receipt this `file` decision's hand-off settled on. The finding stays decided, as a
   *  merge does, once the receipt has rotated out of the live ledger; only a later band-replay re-offer releases it. */
  approved?: { ts: string; pr_url?: string };
  /** W1-T17998: someone restored this finding after a `note` decision, so no later pass declines it as a note again. */
  restored?: true;
}>;

/** 2026-11-29: the outcome rows that mean the approve step looked at the finding and would not file it. Retrying the same
 *  draft meets the same check: from 11-15 to 11-29, 753 of 932 file decisions ended in one, and from 11-26 repeats took
 *  nearly every slot, so almost nothing was filed for the first time. */
const REFUSAL_OUTCOME_STEPS: ReadonlySet<string> = new Set(["ratify.approve_refused", "approve.error"]);

/** 2026-11-29: how long a finding refused `count` times in a row waits before the lane files the same draft again: a day,
 *  then 2, 4, 8 and at most 16. W1-T18636: a changed draft waits by the number of different drafts refused before it, so the
 *  first redraft waits only the ordinary day and a finding no redraft can cure costs less and less. */
export function refusedHoldMs(count: number): number {
  return DAY_MS * 2 ** (Math.min(Math.max(count, 1), 5) - 1);
}

/** 2026-11-29: the fingerprint a decision records for the draft it handed over, so a later pass can tell a new draft. */
export function draftFingerprint(draft: unknown): string | undefined {
  return draft === undefined ? undefined : createHash("sha256").update(JSON.stringify(draft)).digest("hex").slice(0, 16);
}

/** Every decision the lane has made. An unreadable store THROWS: read as empty, every finding would
 *  be decided again — the defect this store replaces — so the pass fails loudly instead. */
export function readFleetLaneStore(stateDir: string): DecisionStore {
  const { [SAMENESS_KEY]: _verdicts, ...decisions } = readRawStore(stateDir);
  return decisions as DecisionStore;
}

/** W1-T9103: the judged pairs ride in the lane's own file under one reserved key, so a rewrite of the decisions keeps them
 *  and no reader of the decisions meets them. Each key is `<earlier id> <later id>`, each value that pair's verdict. */
const SAMENESS_KEY = "fleet-lane:sameness";
type PairVerdicts = Record<string, "same" | "distinct">;

const FIRST_SAMENESS_RETRY_MS = 5 * 60 * 1000;
const MAX_SAMENESS_RETRY_MS = 60 * 60 * 1000;
type SamenessRetry = { at: number; delayMs: number };
// The daemon reuses its deps across passes. Retain retries only for pairs still awaiting a verdict.
const samenessRetries = new WeakMap<FleetLaneDeps<number | Promise<number>>, Map<string, SamenessRetry>>();

function readRawStore(stateDir: string): Record<string, unknown> {
  const raw = readJson(fleetLaneStorePath(stateDir));
  return raw === undefined ? {} : (JSON.parse(raw) as Record<string, unknown>);
}

function refuseIfRetired(deps: FleetLaneDeps<number | Promise<number>>): void {
  const reason = (deps.retiredBy ?? workerSpawnRetiredBy)();
  if (reason !== undefined) throw new WorkerSpawnRetiredError(reason);
}

function decide(deps: FleetLaneDeps<number | Promise<number>>, store: DecisionStore, proposalId: string, decision: FleetLaneDecision, extra: Record<string, unknown> = {},
  draftFingerprintOf?: (proposalId: string) => string | undefined): void {
  const reason = PLAIN_REASON[decision];
  if (machineTokens(reason).length > 0) throw new Error(`fleet-lane: reason for ${decision} is not plain`);
  const { unrecorded, refused } = store[proposalId] ?? {};
  const restored = wasRestoredFromNote(store[proposalId]);
  const draft = decision === "file" ? draftFingerprintOf?.(proposalId) : undefined;
  store[proposalId] = {
    decision, ts: (deps.clock ?? systemClock).iso(),
    ...(decision === "file" ? { handoff: "pending" as const, ...(unrecorded ? { unrecorded } : {}), ...(draft ? { draft } : {}),
      ...(refused ? { refused } : {}), ...(restored ? { restored } : {}) } : {}),
  };
  writeAtomic(fleetLaneStorePath(deps.stateDir), JSON.stringify(store) + "\n");
  appendPanelLedger(deps.ledgerPath, "fleet_lane.decided", proposalId, ORIGIN, { decision, reason, ...extra });
}

/** W1-T17998: a `note` decision is met again only once its decline was reversed, so an entry that holds one, or that
 *  carries the mark a later decision kept, was restored. Asked only about findings that are not declined now. */
function wasRestoredFromNote(entry: DecisionStore[string] | undefined): boolean {
  return entry?.decision === "note" || entry?.restored === true;
}

/** W1-T17998: files that hold prose or records, never code or a test. */
function isNoteFile(path: string): boolean {
  return /^(?:docs|plan|learnings|reports|doctrine)\//.test(path) || /^[^/]+\.md$/.test(path);
}

const HARVESTED_FOLLOWUP = /^follow-up harvest \[(?:research|task|action)\]: /;
const RESEARCH_FOLLOWUP = /^follow-up harvest \[research\]: /;

/** W1-T17998: words that name a fault someone saw. Broad on purpose: a follow-up that matches one is filed, unless its draft is a recon. */
const FAULT_WORDS = new RegExp(`\\b(?:${[
  "fail(?:s|ed|ing|ure|ures)?", "red", "broken?", "breaks", "stale", "wrong(?:ly)?", "flak\\w+", "time[sd]?[- ]?outs?", "crash\\w*",
  "leak\\w*", "stuck", "stall\\w*", "regress\\w*", "bugs?", "defects?", "faults?", "incorrect\\w*", "mislead\\w*", "never", "lost", "loses",
  "duplicate\\w*", "conflict\\w*", "refus\\w+", "exceed\\w*", "overrun\\w*", "denied", "wasted", "contradict\\w*", "drift\\w*", "mismatch\\w*",
  "disagree\\w*", "bad", "violat\\w*", "unsafe", "insecure", "security", "exposed", "vulnerab\\w*", "OOM", "killed", "hangs?", "hung", "hanging",
  "corrupt\\w*", "\\w*errors?", "\\w*exceptions?", "throws?", "thrown", "threw",
].join("|")})\\b`, "i");

/** A drafted task that only finds something out: a recon that lists no test and has none among its proofs. A recon that
 *  owes a test can change code: W1-T15142, the one merged recon that shipped a source change, was filed with such a proof. */
function isRecon(task: Pick<Task, "type" | "files" | "acceptance">): boolean {
  return task.type === "recon" && (task.files ?? []).every((path) => !path.startsWith("test/")) &&
    (task.acceptance ?? []).every(({ proof }) => !/^\s*unit test:/i.test(proof ?? ""));
}

/**
 * The question of a follow-up whose draft would only write a note, or undefined when it is to be filed.
 *
 * W1-T17998, MEASURED on core, 14 days to 2026-12-22: 276 of 1,046 merged tasks were research follow-ups that wrote notes,
 * each a full build, review and CI run, and 126 of the 196 note files they wrote are named by nothing else. A research
 * follow-up whose draft lists only note files is a note, unless its text names a fault. In doubt, file it.
 *
 * MEASURED 2026-12-28: that let most of them through. A fault word is often a module's name ("conflict-gardener"), a recon
 * lists the code it only reads, and some are typed as a task. So a draft of recons alone is a note, whatever its text says.
 * REPLAYED on the 686 follow-up drafts merged since 2026-12-08, as first filed: it stops 321, where the
 * first rule alone stops 190. None of the 131 more changed code; at least six led to a later code change. A restore files any.
 */
export function noteOnlyQuestion(p: Pick<Proposal, "id" | "summary">, fragmentYaml: string): string | undefined {
  if (inboxKind(p.id) !== "followup" || !HARVESTED_FOLLOWUP.test(p.summary)) return undefined;
  let tasks: Task[];
  try {
    tasks = parseTasksFromYaml(fragmentYaml, `fleet lane draft ${p.id}`);
  } catch {
    // deliberate: a draft this cannot read is no evidence of a note; the approve step reads it again and says what is wrong.
    return undefined;
  }
  if (tasks.length === 0) return undefined;
  const question = stripMintedFollowupAffix(p.summary);
  if (tasks.every(isRecon)) return question;
  if (!RESEARCH_FOLLOWUP.test(p.summary) || FAULT_WORDS.test(question)) return undefined;
  const files = tasks.map((task) => task.files ?? []);
  return files.every((list) => list.length > 0 && list.every(isNoteFile)) ? question : undefined;
}

export interface FleetLanePass {
  whyMeObservation?: { state: "observed" | "unavailable"; reason?: string };
  filed: string[];
  merged: string[];
  /** W1-T17998: follow-ups declined because their draft would only write a note. */
  notes?: string[];
  /** How many more this pass could have filed under the pace. */
  room: number;
  /** How old the classification this pass acted on was; absent when it carried no time. */
  classificationAgeMs?: number;
  /** 2026-11-29: findings held back because the approve step refused the same draft; absent when none. */
  heldRefused?: number;
  /** W1-T18376: ready findings that wait for the next hand-off; absent when none. */
  waitingForCompany?: number;
}

/** W1-T9065: the rows that settle a hand-off, written by the approve child or its gateway. */
const HANDOFF_OUTCOME_STEPS: ReadonlySet<string> = new Set(["ratify.approved", "ratify.approve_refused", "approve.error", "self_sync.refused", "ratify.handoff_failed"]);
const HANDOFF_STEPS = [...HANDOFF_OUTCOME_STEPS, "ratify.cli_started", "ratify.cli_exited"];
type HandoffRows = (ledgerPath: string, since: string, steps: readonly string[]) => Array<Record<string, unknown>> | Promise<Array<Record<string, unknown>>>;

/** W1-T18008: the lane asks again from an old decision's time on every pass, so each archive's hand-off rows are kept
 *  beside the ledger and an archive is unpacked once. */
export const readHandoffRows: HandoffRows = (ledgerPath, since, steps) => {
  const stateDir = dirname(ledgerPath);
  const rotationLines = ledgerLineDigests(stateDir, { holder: "fleet-lane-handoffs", version: "1", steps: HANDOFF_STEPS });
  return readLedgerUnionRecords(stateDir, { since, step: steps, rotationLines });
};

/** W1-T16752: the mark a ratify.approved receipt leaves on the decision it settled. */
function approvalMark(row: Record<string, unknown>): NonNullable<DecisionStore[string]["approved"]> {
  return { ts: String(row.ts), ...(typeof row.pr_url === "string" ? { pr_url: row.pr_url } : {}) };
}

/** One pass over the fleet lane. Pure over its deps except for the ledger rows and approve calls. */
export function triageFleetLane(deps: FleetLaneDeps): FleetLanePass {
  return runStepsSync(triageFleetLaneSteps(deps, (path, since, steps) => readLedgerUnionRecordsSync(dirname(path), { since, step: steps }).rows,
    (path, update) => void updateProposalRegistry(path, update)));
}

// The daemon closes over ONE deps object for its timer's life. Weak ownership keeps no per-root process memo;
// a temporary caller's reader disappears with its deps, and a changed root replaces rather than grows the entry.
const replayReaders = new WeakMap<FleetLaneDeps<number | Promise<number>>, { stateDir: string; reader: BandMeaningReplayRegistryReader }>();

function replayRegistryReader(deps: FleetLaneDeps<number | Promise<number>>): BandMeaningReplayRegistryReader {
  if (deps.replayRegistryReader) return deps.replayRegistryReader;
  let held = replayReaders.get(deps);
  if (!held || held.stateDir !== deps.stateDir) {
    const clock = deps.clock ?? systemClock;
    const reader = createBandMeaningReplayRegistryReader(deps.stateDir, { clock, log: (step, extra) => appendLedger(deps.ledgerPath, {
      ts: clock.iso(), run_id: `REPLAY-${clock.now()}`, task_id: "DAEMON", step, reader: "band-replay", ...extra,
    }) });
    held = { stateDir: deps.stateDir, reader };
    replayReaders.set(deps, held);
  }
  return held.reader;
}

export function triageFleetLaneAsync(deps: FleetLaneDeps<number | Promise<number>>): Promise<FleetLanePass> {
  return runStepsAsync(triageFleetLaneSteps(deps, readHandoffRows,
    async (path, update) => void await updateProposalRegistryAsync(path, update, { maxWaitMs: REFUSAL_WRITE_WAIT_MS }),
    (input) => replayBandMeaningRefusalsAsync(input, replayRegistryReader(deps))));
}

/**
 * W1-T9065 — A HAND-OFF THAT LEFT NO OUTCOME IS A RECORDED FAILURE. The lane used to count every
 * `rmd approve` it spawned as filed and hold the finding a day, though 1,171 of them died at the
 * self-sync guard writing no row. Each pending hand-off is read against the ledger union since its
 * decision: an outcome row settles it; a child that exited (an exit row, or a dead recorded pid, or a
 * gateway this process no longer runs) without one writes `fleet_lane.approve_unrecorded` and frees
 * the finding. A running one is left alone.
 */
function* settleHandoffs(deps: FleetLaneDeps<number | Promise<number>>, store: DecisionStore, drafts: DraftCache, readRows: HandoffRows,
  writeRegistry: RegistryWrite, withinDay: (ts: string) => boolean): Steps<void> {
  const pending = Object.entries(store).filter(([, d]) => d.handoff === "pending" && withinDay(d.ts));
  if (pending.length === 0) return;
  const since = pending.map(([, d]) => d.ts).sort()[0]!;
  const rows = yield* step(() => readRows(deps.ledgerPath, since, HANDOFF_STEPS));
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const returned = new Map<string, FilingRefusal>();
  let changed = false;
  for (const [id, entry] of pending) {
    const mine = rows.filter((r) => r.task_id === id && typeof r.ts === "string" && r.ts >= entry.ts);
    const gateway = (name: string) => mine.filter((r) => r.step === name && r.verb === "approve").at(-1);
    const outcome = mine.find((r) => HANDOFF_OUTCOME_STEPS.has(String(r.step)));
    const started = gateway("ratify.cli_started");
    const exited = gateway("ratify.cli_exited");
    const ranAt = (exited ?? started)?.sha;
    // Retried like a hand-off that left no outcome. With no sha to compare with main it would be retried on every pass, so
    // then it stays a refusal.
    const stopped = outcome !== undefined && typeof ranAt === "string" && approveStoppedBeforeDraft(outcome);
    if (outcome && !stopped) {
      // A refusal of another draft than the last one refused starts the count again.
      const again = entry.refused !== undefined && entry.refused.draft === entry.draft;
      const distinct = entry.refused === undefined ? 1 : (entry.refused.drafts ?? 1) + (again ? 0 : 1);
      const refused = REFUSAL_OUTCOME_STEPS.has(String(outcome.step))
        ? { refused: { count: (again ? entry.refused!.count : 0) + 1, ...(distinct > 1 ? { drafts: distinct } : {}),
          ...(entry.draft ? { draft: entry.draft } : {}) } }
        : outcome.step === "ratify.approved" || !entry.refused ? {} : { refused: entry.refused };
      const reason = draftRefusalReason(outcome, again);
      // A draft replaced since the hand-off is not the one that was refused.
      if (reason !== undefined && entry.draft !== undefined && draftFingerprint(drafts[id]) === entry.draft) {
        returned.set(id, { draft: entry.draft, reason, fragmentYaml: drafts[id]!.fragmentYaml });
      }
      store[id] = { decision: entry.decision, ts: entry.ts, ...(entry.draft ? { draft: entry.draft } : {}), ...refused,
        ...(entry.restored ? { restored: entry.restored } : {}),
        ...(outcome.step === "ratify.approved" ? { approved: approvalMark(outcome) } : {}) };
      changed = true;
      continue;
    }
    // One child can hold several drafts, so a draft whose own approve stopped also waits here for that child to end.
    if (!exited) {
      const inFlight = deps.handoffInFlight?.(id);
      if (inFlight === true) continue;
      // A started child with a live pid is still running; with no start row, only a gateway that says it
      // is no longer running here (a restart lost it before the spawn) proves the hand-off is over.
      if (started ? isPidAlive(Number(started.pid)) : inFlight === undefined) continue;
    }
    changed = true;
    const fate = exited ?? started ?? {};
    const sha = typeof fate.sha === "string" ? fate.sha : undefined;
    const count = sha !== undefined && entry.unrecorded?.sha === sha ? entry.unrecorded.count + 1 : 1;
    // The approve never decided, so a refusal it would have answered stays remembered with its draft.
    store[id] = { decision: entry.decision, ts: entry.ts, ...(entry.draft ? { draft: entry.draft } : {}),
      ...(entry.refused ? { refused: entry.refused } : {}), ...(entry.restored ? { restored: entry.restored } : {}), unrecorded: { ...(sha ? { sha } : {}), count } };
    appendPanelLedger(deps.ledgerPath, "fleet_lane.approve_unrecorded", id, ORIGIN, {
      code: exited ? exited.code ?? null : null, signal: exited?.signal ?? null, log: fate.log ?? null, sha: sha ?? null, count,
      ...(stopped ? { error: String(outcome.error).slice(0, 400) } : {}),
    });
  }
  // Before the store: a pass that stops between the two settles the same refusals again and changes nothing twice.
  if (returned.size > 0) yield* step(() => writeRegistry(`${deps.stateDir}/inbox-proposals.json`, returnRefusals(deps, returned)));
  if (changed) writeAtomic(fleetLaneStorePath(deps.stateDir), JSON.stringify(store) + "\n");
}

type RegistryWrite = (path: string, update: (current: Proposal[]) => Proposal[] | null) => void | Promise<void>;
const REFUSAL_WRITE_WAIT_MS = 30_000;

/** W1-T18636: put each refused draft and its reason on its proposal, where it is new input to the draft rung. */
function returnRefusals(deps: FleetLaneDeps<number | Promise<number>>, returned: ReadonlyMap<string, FilingRefusal>) {
  return (current: Proposal[]): Proposal[] | null => {
    const changed = new Set(current.filter((p) => returned.has(p.id) && p.filingRefusal?.draft !== returned.get(p.id)!.draft).map((p) => p.id));
    if (changed.size === 0) return null;
    for (const id of changed) appendPanelLedger(deps.ledgerPath, "fleet_lane.refusal_returned", id, ORIGIN, { draft: returned.get(id)!.draft });
    return current.map((p) => changed.has(p.id) ? { ...p, filingRefusal: returned.get(p.id)! } : p);
  };
}

/** A hand-off that failed unrecorded frees its finding, unless it failed twice at the sha main still reads. */
function* releasedHandoffs(deps: FleetLaneDeps<number | Promise<number>>, store: DecisionStore): Steps<Set<string>> {
  const failed = Object.entries(store).filter(([, d]) => d.decision === "file" && d.handoff === undefined && d.unrecorded !== undefined);
  let mainSha: string | undefined;
  if (failed.some(([, d]) => d.unrecorded!.count >= 2)) {
    try {
      mainSha = yield* step(() => deps.originMainSha?.());
    } catch {
      // deliberate: an unreadable main is not a moved main, so a repeated failure keeps waiting.
      mainSha = undefined;
    }
  }
  return new Set(failed.filter(([, d]) => d.unrecorded!.count < 2 || (mainSha !== undefined && mainSha !== d.unrecorded!.sha)).map(([id]) => id));
}

/**
 * W1-T16752 — A DECISION SETTLED BEFORE THE APPROVAL MARK IS JUDGED BY THE LEDGER UNION ONCE. An open finding whose
 * entry is a settled `file` decision more than a day old, with no mark, no refusal and no unrecorded failure, is read
 * against the union's ratify.approved rows since its decision. A receipt written after the decision marks the entry
 * and holds the finding, so a later pass reads no archive for it; none leaves the finding to be filed as before. The
 * store is written once.
 */
function* markArchivedApprovals(deps: FleetLaneDeps<number | Promise<number>>, store: DecisionStore, candidates: Proposal[],
  readRows: HandoffRows, decidedIds: Set<string>, settledBefore: (id: string, d: DecisionStore[string]) => boolean): Steps<void> {
  const unmarked = candidates.flatMap((p) => {
    const d = store[p.id];
    return d && d.decision === "file" && d.handoff === undefined && d.approved === undefined && d.refused === undefined &&
      d.unrecorded === undefined && settledBefore(p.id, d) ? [[p.id, d] as const] : [];
  });
  if (unmarked.length === 0) return;
  const since = unmarked.map(([, d]) => d.ts).sort()[0]!;
  const rows = yield* step(() => readRows(deps.ledgerPath, since, ["ratify.approved"]));
  let changed = false;
  for (const [id, d] of unmarked) {
    const receipt = rows.find((r) => r.step === "ratify.approved" && r.task_id === id && typeof r.ts === "string" && r.ts >= d.ts);
    if (!receipt) continue;
    store[id] = { ...d, approved: approvalMark(receipt) };
    decidedIds.add(id);
    changed = true;
  }
  if (changed) writeAtomic(fleetLaneStorePath(deps.stateDir), JSON.stringify(store) + "\n");
}

/** W1-T9324: when the band replay last dropped or re-offered each proposal's draft, in ms; empty with no readable store. */
function replayReofferTimes(stateDir: string): Map<string, number> {
  const out = new Map<string, number>();
  let replay;
  try {
    replay = readBandMeaningReplayStore(stateDir);
  } catch {
    // deliberate: an unreadable replay store releases nothing, so the lane holds exactly as it did before the replay.
    return out;
  }
  for (const [id, entry] of Object.entries(replay?.proposals ?? {})) {
    const times = [entry.reofferedAt, entry.invalidatedAt].map((t) => (t === undefined ? Number.NaN : Date.parse(t))).filter(Number.isFinite);
    if (times.length > 0) out.set(id, Math.max(...times));
  }
  return out;
}

interface FollowupFacts {
  proposal: Proposal;
  /** The report row it came from: its id without the entry index, so entries of one row share it. */
  row: string;
  task?: string;
  /** The run and PR its minted summary names (`routeFollowupsToRegistry`'s shape). */
  source?: string;
  /** Its text with the minted affix stripped. */
  text: string;
}

function followupFacts(p: Proposal): FollowupFacts {
  const text = stripMintedFollowupAffix(p.summary);
  let source: string | undefined;
  if (text !== p.summary) {
    const tail = p.summary.slice(p.summary.indexOf("]: ") + 3 + text.length);
    const m = /^ — from \S+ \(run ([^,()]*)(?:, ([^()]*))?\)$/.exec(tail);
    if (m) source = `${m[1]}|${m[2] ?? ""}`;
  }
  return { proposal: p, row: p.id.replace(/:\d+$/, ""), task: /\b[A-Z][A-Z0-9]*-T\d+\b/.exec(p.id)?.[0], source, text };
}

/**
 * W1-T9103 — A FOLLOW-UP RESTATED BY A LATER ROUND OF ITS RUN IS ONE FINDING. Two open follow-ups are candidates when
 * they come from different report rows and share a source run and PR or name one task. A candidate pair merges when its
 * texts name the same first repo path, or the `sameFinding` port says the later restates the earlier; the LATER report's
 * finding is kept and the earlier declined. Definitive verdicts are stored. An unavailable judge writes
 * `fleet_lane.sameness_unavailable` and defers another attempt for that pair.
 * Entries of one row are never compared.
 */
function* mergeFollowupRestatements(deps: FleetLaneDeps<number | Promise<number>>, store: DecisionStore, survivors: Proposal[]): Steps<{ merged: string[]; survivors: Proposal[] }> {
  const merged: string[] = [];
  const gone = new Set<string>();
  const facts = survivors.filter((p) => inboxKind(p.id) === "followup").map(followupFacts);
  const verdicts = ((store as Record<string, unknown>)[SAMENESS_KEY] ?? {}) as PairVerdicts;
  const clock = deps.clock ?? systemClock;
  const previousRetries = samenessRetries.get(deps);
  const pendingRetries = new Map<string, SamenessRetry>();
  const ask = deps.sameFinding;
  for (let j = 1; j < facts.length; j++) {
    const later = facts[j]!;
    for (let i = 0; i < j; i++) {
      const earlier = facts[i]!;
      if (gone.has(earlier.proposal.id) || earlier.row === later.row) continue;
      if (!(earlier.task !== undefined && earlier.task === later.task) && !(earlier.source !== undefined && earlier.source === later.source)) continue;
      const pair = `${earlier.proposal.id} ${later.proposal.id}`;
      const path = REPO_PATH.exec(earlier.text)?.[0];
      let verdict: Sameness | undefined = path !== undefined && path === REPO_PATH.exec(later.text)?.[0] ? "same" : verdicts[pair];
      if (verdict === undefined && ask) {
        const retry = previousRetries?.get(pair);
        if (retry && clock.now() < retry.at) {
          pendingRetries.set(pair, retry);
          continue;
        }
        verdict = yield* step(async (): Promise<Sameness> => {
          try {
            return await ask(earlier.text, later.text);
          } catch (e) {
            // W1-T14916: a judge a retired daemon withheld ends the pass, storing no verdict and filing nothing.
            if (e instanceof WorkerNotStartedError || e instanceof WorkerSpawnRetiredError) throw e;
            // deliberate: a judge that threw answered nothing; "unavailable" is its own value, written as a row below.
            return "unavailable";
          }
        });
        refuseIfRetired(deps);
        if (verdict === "unavailable") {
          const delayMs = retry ? Math.min(retry.delayMs * 2, MAX_SAMENESS_RETRY_MS) : FIRST_SAMENESS_RETRY_MS;
          pendingRetries.set(pair, { at: clock.now() + delayMs, delayMs });
          appendPanelLedger(deps.ledgerPath, "fleet_lane.sameness_unavailable", later.proposal.id, ORIGIN, { earlier: earlier.proposal.id });
        } else {
          verdicts[pair] = verdict;
          (store as Record<string, unknown>)[SAMENESS_KEY] = verdicts;
          writeAtomic(fleetLaneStorePath(deps.stateDir), JSON.stringify(store) + "\n");
        }
      }
      if (verdict !== "same") continue;
      refuseIfRetired(deps);
      decide(deps, store, earlier.proposal.id, "merge", { into: later.proposal.id });
      appendPanelLedger(deps.ledgerPath, "panel.proposal_declined", earlier.proposal.id, ORIGIN, { reason: `${PLAIN_REASON.merge} (${later.proposal.id})` });
      merged.push(earlier.proposal.id);
      gone.add(earlier.proposal.id);
    }
  }
  samenessRetries.set(deps, pendingRetries);
  return { merged, survivors: survivors.filter((p) => !gone.has(p.id)) };
}

function* triageFleetLaneSteps(deps: FleetLaneDeps<number | Promise<number>>, readRows: HandoffRows, writeRegistry: RegistryWrite,
  replay: (input: BandMeaningReplayInput) => BandMeaningReplayPass | Promise<BandMeaningReplayPass> = replayBandMeaningRefusals): Steps<FleetLanePass> {
  // W1-T8714: the one-shot replay of the proposals the band split lost. It only drops their cached drafts, so the
  // draft rung re-drafts them and the FILE step below hands each to `rmd approve` at this lane's own pace. W1-T9041:
  // each pass also re-lints its open entries' cached drafts, re-offering what a lint change cleared.
  yield* step(() => replay({
    stateDir: deps.stateDir, ledgerPath: deps.ledgerPath, clock: deps.clock,
    classificationStates: () => readClassificationSnapshot(deps.stateDir)?.states,
    escalate: deps.escalateReplayStranded,
  }));
  const now = (deps.clock ?? systemClock).now();
  const feedback = readPersistedInbox(deps.stateDir);
  const whyMeObservation = feedback?.whyMeFeedback?.total ? yield* step(() => {
    try {
      observeWhyMeFeedback(deps.stateDir, feedback.whyMeFeedback, feedback.attentionCensus, (deps.clock ?? systemClock).iso(), feedback.generatedAt);
      return { state: "observed" as const };
    } catch (error) { return { state: "unavailable" as const, reason: String(error) }; }
  }) : undefined;
  const snapshot = readClassificationSnapshot(deps.stateDir);
  if (!snapshot) return { filed: [], merged: [], room: 0 };
  const { states } = snapshot;
  const generatedMs = snapshot.generatedAt === null ? Number.NaN : Date.parse(snapshot.generatedAt);
  const age = Number.isFinite(generatedMs) ? { classificationAgeMs: now - generatedMs } : {};
  const verdictRows = readProposalVerdictRows(deps.ledgerPath);
  const isDeclined = declinedWithReceipts(verdictRows, deps.stateDir);
  const { isRatified } = ledgerProposalVerdicts(verdictRows);
  const store = readRawStore(deps.stateDir) as DecisionStore;
  const proposals = parseProposalRegistry(readJson(`${deps.stateDir}/inbox-proposals.json`));
  const drafts = parseDraftCache(readJson(`${deps.stateDir}/inbox-drafts.json`));
  // A merge is final (the finding is declined). A file is retried after a day if the finding is
  // still open — `rmd approve` refuses one that is not ready, and that must not strand it.
  const withinDay = (ts: string) => now - Date.parse(ts) < DAY_MS;
  yield* settleHandoffs(deps, store, drafts, readRows, writeRegistry, withinDay);
  const released = yield* releasedHandoffs(deps, store);
  const unrecorded = (id: string) => store[id]?.handoff === undefined && store[id]?.unrecorded !== undefined;
  const reoffered = replayReofferTimes(deps.stateDir);
  // W1-T9324: a `file` decision older than the replay's re-offer judged a draft the replay dropped, so it holds nothing.
  const staleDecision = (id: string, ts: string) => {
    const at = reoffered.get(id);
    return at !== undefined && Date.parse(ts) < at;
  };
  // 2026-11-29: a finding the approve step refused waits longer each time; a new draft waits by the drafts refused before it.
  const fingerprintOf = (id: string) => draftFingerprint(drafts[id]);
  const heldRefused = (id: string, d: DecisionStore[string]) => d.decision === "file" && d.handoff === undefined &&
    d.refused !== undefined && d.refused.draft !== undefined &&
    now - Date.parse(d.ts) < refusedHoldMs(Math.max(d.refused.draft === fingerprintOf(id) ? d.refused.count : 1, d.refused.drafts ?? 1)) &&
    !staleDecision(id, d.ts);
  const heldForRefusal = new Set<string>();
  const decidedIds = new Set(
    Object.entries(store).filter(([id, d]) => {
      if (d.decision === "note") return false; // its decline holds it; once that is reversed it is filed
      if (d.decision === "merge" || (d.approved !== undefined && !staleDecision(id, d.ts)) ||
        (withinDay(d.ts) && !released.has(id) && !staleDecision(id, d.ts))) return true;
      if (released.has(id) || !heldRefused(id, d)) return false; // a hand-off that left no outcome retries at once
      heldForRefusal.add(id);
      return true;
    }).map(([id]) => id),
  );
  const candidates = proposals.filter(
    (p: Proposal) =>
      fleetExecutionEligible(p) &&
      OPEN_STATES.has(states[p.id] ?? "") &&
      !existsSync(fleetLaneOffPath(deps.stateDir, inboxKind(p.id))) &&
      !isRatified(p.id) &&
      isDeclined(p.id) === undefined &&
      !decidedIds.has(p.id),
  );
  yield* markArchivedApprovals(deps, store, candidates, readRows, decidedIds, (id, d) => !withinDay(d.ts) && !staleDecision(id, d.ts));
  const open = candidates.filter((p) => !decidedIds.has(p.id));

  // MERGE: keep the oldest (registry order) finding per subject; decline the rest.
  const merged: string[] = [];
  const keeperBySubject = new Map<string, string>();
  const survivors: Proposal[] = [];
  for (const p of open) {
    const subject = findingSubject(p.id);
    const keeper = subject ? keeperBySubject.get(subject) : undefined;
    if (subject && keeper) {
      refuseIfRetired(deps);
      decide(deps, store, p.id, "merge", { into: keeper });
      appendPanelLedger(deps.ledgerPath, "panel.proposal_declined", p.id, ORIGIN, { reason: `${PLAIN_REASON.merge} (${keeper})` });
      merged.push(p.id);
      continue;
    }
    if (subject) keeperBySubject.set(subject, p.id);
    survivors.push(p);
  }
  const drafted = (p: Proposal) => states[p.id] === "ready" && drafts[p.id] !== undefined;
  // W1-T17998: a note takes no slot, so every one is declined now, and before the merge below, which could otherwise fold
  // work into a note and lose both. The decline is written before the decision: a pass that dies between the two leaves a
  // declined finding, never a decision that reads as restored.
  const notes: string[] = [];
  survivors.splice(0, survivors.length, ...survivors.filter((p) => {
    const question = drafted(p) && !wasRestoredFromNote(store[p.id]) ? noteOnlyQuestion(p, drafts[p.id]!.fragmentYaml) : undefined;
    if (question === undefined) return true;
    refuseIfRetired(deps);
    appendPanelLedger(deps.ledgerPath, "panel.proposal_declined", p.id, ORIGIN, { reason: `${PLAIN_REASON.note} Question: ${question}` });
    decide(deps, store, p.id, "note", { question });
    notes.push(p.id);
    return false;
  }));
  // W1-T9103: follow-ups restating one another, which no subject in the id can pair.
  const restated = yield* mergeFollowupRestatements(deps, store, survivors);
  merged.push(...restated.merged);
  survivors.splice(0, survivors.length, ...restated.survivors);

  // FILE: drafted findings, oldest of the most common kind first, at the fleet's own pace. 2026-11-29: a finding the
  // approve step has never refused goes before one it has, so a retry never takes a slot a first filing could use.
  const filedToday = Object.entries(store).filter(([id, d]) => d.decision === "file" && withinDay(d.ts) && !unrecorded(id)).length;
  const room = Math.max(0, (yield* step(() => deps.mergedLastDay())) - filedToday);
  const kindCount = new Map<string, number>();
  for (const p of survivors) kindCount.set(inboxKind(p.id), (kindCount.get(inboxKind(p.id)) ?? 0) + 1);
  const work = survivors
    .map((p, order) => ({ p, order }))
    .filter(({ p }) => drafted(p))
    .sort((a, b) => (store[a.p.id]?.refused?.count ?? 0) - (store[b.p.id]?.refused?.count ?? 0) ||
      (kindCount.get(inboxKind(b.p.id)) ?? 0) - (kindCount.get(inboxKind(a.p.id)) ?? 0) || a.order - b.order)
    .map(({ p }) => p);
  const filed: string[] = [];
  const { approveEach } = deps;
  const handedLately = Object.values(store).some((d) => d.decision === "file" && Math.abs(now - Date.parse(d.ts)) < FILING_COMPANY_WAIT_MS);
  const waiting = approveEach !== undefined && handedLately ? Math.min(room, work.length) : 0;
  for (const p of waiting > 0 ? [] : work.slice(0, Math.min(room, approveEach ? FILING_RUN_SIZE : 1))) {
    const refusedBefore = store[p.id]?.refused?.count;
    refuseIfRetired(deps);
    decide(deps, store, p.id, "file", refusedBefore ? { refused_before: refusedBefore } : {}, fingerprintOf);
    filed.push(p.id);
  }
  if (filed.length > 0) {
    refuseIfRetired(deps);
    approveEach ? approveEach(filed) : deps.approve(filed[0]!);
  }
  return { filed, merged, ...(notes.length > 0 ? { notes } : {}), room: room - filed.length, ...(waiting > 0 ? { waitingForCompany: waiting } : {}), ...age, ...(whyMeObservation ? { whyMeObservation } : {}),
    ...(heldForRefusal.size > 0 ? { heldRefused: heldForRefusal.size } : {}) };
}

/** The latest fleet-lane decision per finding, for `GET /v1/inbox`'s fleet list: the lane's own store
 *  first, so a decision outlives the live ledger's rotation, then any newer ledger row's reason. */
export function fleetLaneDecisions(
  ledger: Array<{ step?: unknown; task_id?: unknown; decision?: unknown; reason?: unknown }>,
  store: DecisionStore = {},
): Map<string, { decision: FleetLaneDecision; reason: string }> {
  const out = new Map<string, { decision: FleetLaneDecision; reason: string }>();
  for (const [id, d] of Object.entries(store)) out.set(id, { decision: d.decision, reason: PLAIN_REASON[d.decision] });
  for (const l of ledger) {
    if (l.step !== "fleet_lane.decided" || typeof l.task_id !== "string") continue;
    if (l.decision !== "file" && l.decision !== "merge" && l.decision !== "note") continue;
    out.set(l.task_id, { decision: l.decision, reason: typeof l.reason === "string" ? l.reason : PLAIN_REASON[l.decision] });
  }
  return out;
}

/** Run one fleet-lane pass ({@link triageFleetLane}) on its own timer, never two at once. */
export function startFleetLane(
  pass: () => FleetLanePass | Promise<FleetLanePass>,
  intervalMs: number,
  log: (step: string, extra?: Record<string, unknown>) => void,
): { stop: () => void } {
  let running = false;
  const report = (result: FleetLanePass) => {
    const notes = result.notes?.length ?? 0;
    if (result.filed.length + result.merged.length + notes > 0) {
      log("fleet_lane.pass", { filed: result.filed.length, merged: result.merged.length, notes, room: result.room, classificationAgeMs: result.classificationAgeMs,
        ...(result.heldRefused ? { held_refused: result.heldRefused } : {}), ...(result.waitingForCompany ? { waiting_for_company: result.waitingForCompany } : {}) });
    }
  };
  const failed = (e: unknown) => log("fleet_lane.failed", { error: String((e as Error)?.message ?? e) });
  const done = () => { running = false; };
  const tick = () => {
    if (running) return;
    running = true;
    try {
      const result = pass();
      if (isPromiseLike(result)) return void result.then(report).catch(failed).finally(done);
      report(result);
    } catch (e) {
      log("fleet_lane.failed", { error: String((e as Error)?.message ?? e) });
    }
    done();
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
