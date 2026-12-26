/**
 * W1-T17679 / W1-T18005: the store of Console approvals, and what becomes of one that could not be filed.
 *
 * An Inbox approval is a queued job the daemon runs as one `rmd approve`. The job used to be deleted when that run ended,
 * filed or not, so a refusal that had nothing to do with the proposal (a dead id elsewhere in the plan, a timed-out check,
 * a dropped connection) silently spent the operator's yes. Now an unfiled approval goes back in the queue and waits longer
 * after each try. It ends early only when the yes no longer applies: the proposal left the registry, was declined or sent
 * back for a new draft, its draft is no longer the approved one, or the draft itself is what a check keeps refusing.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { fleetLaneOffPath } from "./fleet-lane.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { deriveTaskReferent, parseDraftCache, parseProposalRegistryResult, type DraftedCandidate, type Proposal } from "./inbox.js";
import { fleetExecutionEligible, inboxKind } from "./inbox-owner.js";
import type { ApprovalProgress } from "./inbox-plain.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { appendPanelLedger } from "./panel-actions.js";

// `<sha256>.json` is queued, `.running.json` claimed, `.returned.json` handed back to the operator.
export const APPROVAL_JOBS_DIR = "approval-jobs";

/** What the operator approved: the proposal's own words, and the draft they would file. An undrafted proposal has no `draft`. */
export interface ApprovalSubject { proposal: string; draft?: string }

export interface ApprovalJob {
  version: "approval-job-v1"; proposalId: string; queuedAt: string; runner?: string; startedAt?: string;
  /** Absent on a job written before W1-T18005: its approval is tied to no draft, so it runs once and is never tried again. */
  subject?: ApprovalSubject;
  /** How many runs ended without filing. */
  tries?: number;
  /** A waiting job is not started before this instant. */
  notBefore?: string;
  /** The last refusal. `check` is set only when the draft itself was refused, and names that refusal and the main it ran on. */
  refusal?: { reason: string; check?: { signature: string; sha?: string } };
}
export type ApprovalJobQueued = { outcome: "queued" | "already_queued" };

/** An approval handed back: the Inbox shows why until the operator decides again. */
interface ReturnedApproval { version: "approval-returned-v1"; proposalId: string; approvedAt: string; tries: number; reason: string; subject: ApprovalSubject }

const approvalJobKey = (proposalId: string) => createHash("sha256").update(proposalId).digest("hex");
export const queuedJobPath = (stateDir: string, proposalId: string) => join(stateDir, APPROVAL_JOBS_DIR, `${approvalJobKey(proposalId)}.json`);
export const runningJobPath = (stateDir: string, proposalId: string) => join(stateDir, APPROVAL_JOBS_DIR, `${approvalJobKey(proposalId)}.running.json`);
export const returnedJobPath = (stateDir: string, proposalId: string) => join(stateDir, APPROVAL_JOBS_DIR, `${approvalJobKey(proposalId)}.returned.json`);

export function readApprovalJob(path: string): ApprovalJob | undefined {
  const text = readFileIfExistsStrict(path);
  if (text === undefined) return undefined;
  const job = JSON.parse(text) as ApprovalJob;
  if (job?.version !== "approval-job-v1" || typeof job.proposalId !== "string") throw new Error(`${basename(path)} is not an approval job`);
  return job;
}

function readFileIfExistsStrict(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function removeApprovalFile(path: string): void {
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export function publishApprovalJob(path: string, job: ApprovalJob | ReturnedApproval, exclusive: boolean): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const aside = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(aside, `${JSON.stringify(job)}\n`);
  let placed = false;
  try {
    if (exclusive) linkSync(aside, path); else renameSync(aside, path);
    placed = true;
    return true;
  } catch (error) {
    if (exclusive && (error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    if (exclusive || !placed) unlinkSync(aside);
  }
}

// A claim counts while its file stands: serve cannot probe a pid in the daemon's container. The daemon clears a dead one.
export function approvalJobInFlight(stateDir: string, proposalId: string): boolean {
  return existsSync(queuedJobPath(stateDir, proposalId)) || existsSync(runningJobPath(stateDir, proposalId));
}

/** Whether any approval is queued, waiting for its next try, or claimed here: an idle daemon stays up for it. */
export function approvalJobsWaiting(stateDir: string): boolean {
  return approvalFiles(stateDir).some((name) => !name.endsWith(".returned.json"));
}

/** Every approval file in the store, by name; none when the store does not exist yet. */
export function approvalFiles(stateDir: string): string[] {
  let names: string[];
  try { names = readdirSync(join(stateDir, APPROVAL_JOBS_DIR)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return names.filter((name) => /^[a-f0-9]{64}(?:\.running|\.returned)?\.json$/.test(name));
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

/** Only what the approval would file, and what the operator read: never bookkeeping that a later pass may rewrite. */
export function approvalSubject(proposal: Proposal, draft: DraftedCandidate | undefined): ApprovalSubject {
  return {
    proposal: digest([proposal.id, proposal.summary, proposal.skillFile ?? null, proposal.lifecycleAction ?? null, proposal.reframeHistory ?? []]),
    ...(draft ? { draft: digest([draft.fragmentYaml, draft.stampLine]) } : {}),
  };
}

/** The proposal as the Inbox holds it now; undefined once it left the registry. An unreadable registry throws: absence must be observed. */
export function currentApprovalSubject(stateDir: string, proposalId: string): { proposal: Proposal; subject: ApprovalSubject } | undefined {
  const registry = parseProposalRegistryResult(readFileIfExistsStrict(join(stateDir, "inbox-proposals.json")));
  if (registry.kind !== "ok") throw new Error("the proposal registry cannot be read");
  const proposal = registry.proposals.find((p) => p.id === proposalId);
  if (!proposal) return undefined;
  return { proposal, subject: approvalSubject(proposal, parseDraftCache(readFileIfExists(join(stateDir, "inbox-drafts.json")))[proposalId]) };
}

/** Whether the approval still names what is there. A press on an undrafted proposal asked for its draft, so any draft is its. */
const sameSubject = (approved: ApprovalSubject, now: ApprovalSubject) =>
  approved.proposal === now.proposal && (approved.draft === undefined || approved.draft === now.draft);

/** One press. A press on an approval that waits for its next try replaces it: the operator just approved what is there now. */
export function queueApprovalJob(stateDir: string, ledgerPath: string, proposalId: string, clock: Clock = systemClock): ApprovalJobQueued {
  const path = queuedJobPath(stateDir, proposalId);
  const waiting = existsSync(runningJobPath(stateDir, proposalId)) ? undefined : readApprovalJob(path);
  if (waiting ? waiting.notBefore === undefined : approvalJobInFlight(stateDir, proposalId)) return { outcome: "already_queued" };
  const subject = currentApprovalSubject(stateDir, proposalId)?.subject;
  const queued = publishApprovalJob(path, { version: "approval-job-v1", proposalId, queuedAt: clock.iso(), ...(subject ? { subject } : {}) }, waiting === undefined);
  if (!queued) return { outcome: "already_queued" };
  removeApprovalFile(returnedJobPath(stateDir, proposalId));
  appendPanelLedger(ledgerPath, "ratify.approval_queued", proposalId, "ratify-gateway", { verb: "approve" }, clock);
  return { outcome: "queued" };
}

const FIRST_WAIT_MS = 5 * 60_000, LONGEST_WAIT_MS = 6 * 60 * 60_000;
/** 5 minutes after the first unfiled try, then twice as long each time, and at most 6 hours apart. It never stops trying. */
export function approvalWaitMs(tries: number): number {
  return Math.min(FIRST_WAIT_MS * 2 ** Math.max(0, tries - 1), LONGEST_WAIT_MS);
}

type Row = Record<string, unknown>;
const WITHDRAWN_STEPS = ["panel.proposal_declined", "panel.proposal_reframe_requested"];
const REFUSED_STEPS = ["ratify.approve_refused", "approve.error", "self_sync.refused", "ratify.handoff_failed"];
const OUTCOME_STEPS = ["ratify.approved", "approve.release_refused", "approve.id_materialized", "ratify.cli_exited", ...REFUSED_STEPS, ...WITHDRAWN_STEPS];
/** `rmd approve`'s own words when the DRAFT is what it refuses. Any other reason is about something else and keeps being tried. */
const DRAFT_REFUSED = /plan-PR preflight refused |refusing to (?:file|ratify|write skill|overwrite the approved skill) |refusing lifecycle action /;

export type ApprovalVerdict =
  | { next: "filed" }
  /** The yes no longer applies and the Inbox already says why, or another part of the fleet retries this kind. */
  | { next: "ended"; cause: "left_inbox" | "withdrawn" | "fleet_retries" }
  | { next: "returned"; cause: "draft_changed" | "draft_refused"; reason: string }
  | { next: "retry"; reason: string; check?: { signature: string; sha?: string } };

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** What one finished run means for the approval. PURE: `rows` are the ledger's rows since the press, `now` the proposal as it stands. */
export function judgeApproval(job: ApprovalJob, rows: readonly Row[], now: { subject: ApprovalSubject; fleetRetries: boolean } | undefined): ApprovalVerdict {
  const referent = deriveTaskReferent(job.proposalId);
  const mine = rows.filter((row) => (row.task_id === job.proposalId || (referent !== undefined && row.task_id === referent)) && String(row.ts) >= job.queuedAt);
  if (mine.some((row) => row.step === "ratify.approved")) return { next: "filed" };
  if (mine.some((row) => WITHDRAWN_STEPS.includes(String(row.step)))) return { next: "ended", cause: "withdrawn" };
  const run = mine.filter((row) => String(row.ts) >= (job.startedAt ?? job.queuedAt));
  const exited = run.filter((row) => row.step === "ratify.cli_exited" && row.verb === "approve").at(-1);
  if (exited?.code === 0 && !exited.signal) return { next: "filed" };
  if (!now) return { next: "ended", cause: "left_inbox" };
  // The stuck-state gardener re-runs a refused release; the fleet's own lane files its own findings.
  if (now.fleetRetries || run.some((row) => row.step === "approve.release_refused")) return { next: "ended", cause: "fleet_retries" };
  if (job.subject && !sameSubject(job.subject, now.subject)) return { next: "returned", cause: "draft_changed", reason: "The draft changed after you approved it." };
  const refused = run.filter((row) => REFUSED_STEPS.includes(String(row.step))).at(-1);
  if (refused?.step === "ratify.approve_refused" && ["declined", "retired", "ratified"].includes(String(refused.state))) return { next: "ended", cause: "withdrawn" };
  const reason = (text(refused?.error) ?? text(refused?.reason) ?? `the approve run ended without an answer (exit ${String(exited?.code ?? exited?.signal ?? "unknown")})`).slice(0, 600);
  if (refused?.step !== "ratify.approve_refused" && !DRAFT_REFUSED.test(reason)) return { next: "retry", reason };
  // Each run mints new ids for the same draft, so its own ids are not part of what was refused.
  const minted = run.flatMap((row) => (row.step === "approve.id_materialized" && Array.isArray(row.ids) ? row.ids.map(String) : []));
  const signature = digest(minted.reduce((s, id) => s.replace(new RegExp(`${id}(?!\\d)`, "gi"), "NEW"), reason));
  const sha = text(exited?.sha), before = job.refusal?.check;
  // One refusal can be main's fault. The same one on a different main is the draft's.
  if (before?.signature === signature && before.sha !== undefined && sha !== undefined && before.sha !== sha) return { next: "returned", cause: "draft_refused", reason };
  return { next: "retry", reason, check: { signature, sha: before?.signature === signature ? before.sha ?? sha : sha } };
}

export interface ApprovalStore { stateDir: string; log: (step: string, extra?: Record<string, unknown>) => void; clock?: Clock }

const rowsSincePress = (store: ApprovalStore, job: ApprovalJob) => readLedgerUnionRecords(store.stateDir, { since: job.queuedAt, step: OUTCOME_STEPS });

function observed(stateDir: string, proposalId: string): { subject: ApprovalSubject; fleetRetries: boolean } | undefined {
  const current = currentApprovalSubject(stateDir, proposalId);
  return current && { subject: current.subject,
    fleetRetries: fleetExecutionEligible(current.proposal) && !existsSync(fleetLaneOffPath(stateDir, inboxKind(proposalId))) };
}

/** Record a verdict that ends the job. */
function endApproval(store: ApprovalStore, job: ApprovalJob, verdict: Exclude<ApprovalVerdict, { next: "retry" }>, now?: ApprovalSubject): void {
  if (verdict.next === "filed") return;
  const tries = job.tries ?? 0;
  if (verdict.next === "ended") { store.log("ratify.approval_ended", { task_id: job.proposalId, cause: verdict.cause, tries }); return; }
  publishApprovalJob(returnedJobPath(store.stateDir, job.proposalId), { version: "approval-returned-v1", proposalId: job.proposalId,
    approvedAt: job.queuedAt, tries, reason: verdict.reason, subject: now! }, false);
  store.log("ratify.approval_returned", { task_id: job.proposalId, cause: verdict.cause, reason: verdict.reason, tries });
}

/** Before a claimed job runs: false when its approval no longer applies, and it was ended here. A first run reads only the
 *  Inbox's own files, so it starts in the same tick; a later one also asks the ledger whether it was filed or withdrawn. */
export function approvalStillApplies(store: ApprovalStore, job: ApprovalJob): boolean | Promise<boolean> {
  if (!job.subject) return true;
  const check = (rows: readonly Row[]): boolean => {
    const now = observed(store.stateDir, job.proposalId);
    const referent = deriveTaskReferent(job.proposalId);
    const since = rows.filter((row) => (row.task_id === job.proposalId || (referent !== undefined && row.task_id === referent)) && String(row.ts) >= job.queuedAt);
    const verdict: Exclude<ApprovalVerdict, { next: "retry" }> | undefined = since.some((row) => row.step === "ratify.approved") ? { next: "filed" }
      : since.some((row) => WITHDRAWN_STEPS.includes(String(row.step))) ? { next: "ended", cause: "withdrawn" }
      : !now ? { next: "ended", cause: "left_inbox" }
      : !sameSubject(job.subject!, now.subject) ? { next: "returned", cause: "draft_changed", reason: "The draft changed after you approved it." } : undefined;
    if (verdict) endApproval(store, job, verdict, now?.subject);
    return verdict === undefined;
  };
  return job.tries ? rowsSincePress(store, job).then(check) : check([]);
}

/** After a run: end the approval, or put it back in the queue to wait. Reading the outcome must not cost the approval, so a
 *  read that fails is one more unfiled try; the next run first asks the ledger whether this one filed. */
export async function settleApproval(store: ApprovalStore, job: ApprovalJob): Promise<void> {
  if (!job.subject) return;
  let verdict: ApprovalVerdict, now: ReturnType<typeof observed>;
  try {
    const rows = await rowsSincePress(store, job);
    now = observed(store.stateDir, job.proposalId);
    verdict = judgeApproval(job, rows, now);
  } catch (error) {
    verdict = { next: "retry", reason: `the run's outcome could not be read: ${String((error as Error)?.message ?? error)}`.slice(0, 600) };
  }
  const tries = (job.tries ?? 0) + 1;
  if (verdict.next !== "retry") { endApproval(store, { ...job, tries }, verdict, now?.subject); return; }
  const notBefore = fixedClock((store.clock ?? systemClock).now() + approvalWaitMs(tries)).iso();
  const { runner: _runner, startedAt: _startedAt, ...kept } = job;
  // A press that arrived meanwhile is newer than this approval, so it is never replaced.
  const requeued = publishApprovalJob(queuedJobPath(store.stateDir, job.proposalId), { ...kept, tries, notBefore,
    // The approval that asked for a draft is tied to the one it got.
    subject: { ...job.subject, ...(job.subject.draft === undefined && now?.subject.draft !== undefined ? { draft: now.subject.draft } : {}) },
    refusal: { reason: verdict.reason, ...(verdict.check ? { check: verdict.check } : {}) } }, true);
  if (requeued) store.log("ratify.approval_retry_scheduled", { task_id: job.proposalId, tries, not_before: notBefore, reason: verdict.reason });
}

/** Per proposal, where its approval stands, for the Inbox. One whose draft has changed is left out: the operator is asked afresh. */
export function readApprovalProgress(stateDir: string, proposals: ReadonlyArray<{ id: string }>): Record<string, ApprovalProgress> {
  const files = new Set(approvalFiles(stateDir));
  const out: Record<string, ApprovalProgress> = {};
  if (files.size === 0) return out;
  for (const { id } of proposals) {
    const key = approvalJobKey(id);
    const running = files.has(`${key}.running.json`), queued = files.has(`${key}.json`);
    if (!running && !queued && !files.has(`${key}.returned.json`)) continue;
    const now = currentApprovalSubject(stateDir, id)?.subject;
    if (!now) continue;
    if (running || queued) {
      const job = readApprovalJob(running ? runningJobPath(stateDir, id) : queuedJobPath(stateDir, id));
      if (!job || (job.subject && !sameSubject(job.subject, now))) continue;
      out[id] = { state: running ? "running" : job.notBefore ? "waiting" : "queued", approvedAt: job.queuedAt, tries: job.tries ?? 0,
        ...(!running && job.notBefore ? { nextTryAt: job.notBefore } : {}), ...(job.refusal ? { reason: job.refusal.reason } : {}) };
      continue;
    }
    const text = readFileIfExistsStrict(returnedJobPath(stateDir, id));
    const back = text === undefined ? undefined : JSON.parse(text) as ReturnedApproval;
    if (back && sameSubject(back.subject, now)) out[id] = { state: "returned", approvedAt: back.approvedAt, tries: back.tries, reason: back.reason };
  }
  return out;
}
