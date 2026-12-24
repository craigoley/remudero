/** Changed-input, bounded Inbox revalidation. Only a verified mechanical terminal proof can retire. */
import fs from "node:fs";
import { join, dirname, relative } from "node:path";
import { hostWorktreeGitAsync } from "./worktree-git.js";
import { LEDGER_FILENAME } from "./ledger-path.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { appendLedger } from "./ledger.js";
import { readPersistedInbox } from "./fleet-lane.js";
import { parseProposalRegistryResult, threadEventsForRow, recordRowThreadEvents, ledgerProposalVerdicts } from "./inbox.js";
import { parseAllThreads, inboxThreadId } from "./inbox-thread.js";
import { loadPlan, type Task } from "./plan.js";
import { INBOX_STALE_AFTER_MS } from "./inbox-freshness.js";
import { ghJsonAsync } from "./github-transport.js";
import { WorkerNotStartedError } from "./worker.js";
import { creditsByAnchoredTrailer, refusesAsPlanOnly } from "./status.js";
import { createLedgerProjector, openProjectorReadModel, type LedgerRowProjection } from "./ledger-projector.js";
import { acquireLease, releaseLease, withWriteTransaction } from "./read-model-db.js";
import { parse as parseYaml } from "yaml";
import { inboxSemanticDigest, inboxProposalRevision, mechanicalAskPurpose, retirementAsk, validInboxTerminalProof, readInboxGardenerStore,
  writeInboxGardenerStore, withInboxGardenerLock, readInboxGardenerFile, type InboxGardenerScope, type InboxGardenerStore, type InboxLifecycleEvent,
  inboxOperatorIntent, inboxMechanicalTaskDigest, inboxGardenerSource, inboxGardenerTaskFact, inboxGardenerMode, type InboxGardenerMode, sameInboxGardenerScope, type InboxGardenerTaskFact, type InboxTerminalProof, type RetirementProposal,
  taskRecordClosure, type TaskRecordClosure } from "./inbox-retirement.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";

/** PRIMARY CONTROL: each pass bounds only its ledger catch-up time and read chunk size.
 *  W1-T14978: a pass has no per-pass count bound. On 2026-11-26 the host's passes evaluated 8 of about 2,400 proposals,
 *  retired 0 and judged 0 (complete=false), so a full sweep took weeks. Each candidate's digest still decides whether it is
 *  re-judged, and `stopped` still cancels a pass at the next candidate. A test may pass `limits` to split a sweep. */
/** W1-T13348: ledgerCatchUpMs replaced a 25 ms tick budget. The projector gunzips a whole archive per tick and checks its
 *  deadline only after a commit, so 25 ms advanced ONE 64 KiB chunk a pass, and the host's 240 archives (~10 GB) could never
 *  be read. The pass runs in its own spawned process, and a caught-up store returns as soon as the live tail is read.
 *  W1-T13477: 20 s read 5-18 of 232 host archives a pass at one pass per ~3 h; 300 s covers the corpus in 1-3 passes. */
export const INBOX_GARDENER_LIMITS = { ledgerCatchUpMs: 300_000, ledgerChunkBytes: 64 * 1024 } as const;
/** The per-pass counts a caller may pass to split a sweep. None is set by default. */
export type InboxGardenerPassLimits = Partial<Record<"candidates" | "proofReads" | "judges" | "retirements", number>>;
export { inboxGardenerMode } from "./inbox-retirement.js";
export interface InboxGardenerCandidate {
  proposal: RetirementProposal;
  task?: InboxGardenerTaskFact;
  operatorIntent: string;
  unansweredReply: boolean;
  resolvedByOperator: boolean;
  dependencies?: InboxGardenerTaskFact[];
  dependencyMerge?: Array<{ id: string; merged: boolean | null }>;
  sourcePolicy?: string;
  successor?: { proposal: RetirementProposal; open: boolean };
  /** W1-T13682: the snapshot could not verify this proposal's board referent, so the pass leaves it alone. */
  referentUnverified?: boolean;
  /** W1-T13714: this proposal's plan facts differ from the snapshot's, so the pass leaves it alone. */
  sourceChanged?: boolean;
}
export interface InboxGardenerPack {
  scope: InboxGardenerScope; snapshotKey: string; generatedAt: string; checkedAt: string; codeSha: string;
  coverage: Record<"plan" | "registry" | "github" | "ledger" | "threads", "observed" | "partial" | "unavailable">;
  candidates: InboxGardenerCandidate[];
  ledgerEventIds: Set<string>;
}
export interface InboxGardenerPorts {
  capture(): Promise<InboxGardenerPack>;
  proof(candidate: InboxGardenerCandidate): Promise<InboxTerminalProof | undefined>;
  /** A real default may be left unconfigured: uncertainty is visible, never permission. */
  judge?: (prompt: string, candidate: InboxGardenerCandidate) => Promise<{ decision: "needs_triage" | "mechanical_followup"; reason: string }>;
  mirror(event: InboxLifecycleEvent, pack: Pick<InboxGardenerPack, "ledgerEventIds">): Promise<void>;
  /** W1-T13480: the tasks' own records. Absent, a pass closes nothing by them. */
  records?(): Promise<InboxRecordSource>;
}
/** W1-T13480: one open ask about one task, as the registry, the threads and the last snapshot hold it. */
export interface InboxRecordAsk { proposal: RetirementProposal; taskId: string; operatorIntent: string; unansweredReply: boolean }
export interface InboxRecordSource {
  snapshotKey: string;
  /** The plans that could not be read; their tasks are not found, so their asks stay open. */
  missing: string[];
  /** The open asks, read afresh on each call. */
  asks(): InboxRecordAsk[];
  /** What the task's record says, or that no readable plan holds the task. */
  closure(taskId: string): { found: boolean; closure?: TaskRecordClosure };
  /** The committed record that says so. */
  proof(taskId: string): Promise<InboxTerminalProof | undefined>;
  /** Record in the ledger what a pass would close. */
  list(asks: ReadonlyArray<{ proposalId: string; closure: TaskRecordClosure }>, closesFrom: string): void;
}
/** PRIMARY CONTROL: W1-T13480: how long the first list of asks to close by record can be checked before any of them closes. */
export const INBOX_RECORD_LIST_HOLD_MS = 24 * 60 * 60_000;
/** W1-T13480: the ledger step of one listed ask. */
export const INBOX_RECORD_LISTED_STEP = "inbox.gardener_record_listed";

const RECORD_WORDS: Record<TaskRecordClosure, string> = { merged: "merged", done: "done", retired: "retired", closed: "closed", withdrawn: "withdrawn",
  released: "released to the fleet" };

/** W1-T13480: close the asks whose task's own record leaves nothing to decide. It needs only the registry, the threads and one
 *  plan, so a pass that lacks the ledger, GitHub or a fresh snapshot still closes these, and an ask whose task is in no plan it
 *  read stays open and is named. The first pass that read every plan and found such asks only lists them; closing starts {@link INBOX_RECORD_LIST_HOLD_MS} later.
 *  W1-T18548: the leftover release asks have a list and a day of their own, because the first list may have passed long before. */
async function closeAsksByRecord(options: { stateDir: string; scope: InboxGardenerScope; ports: InboxGardenerPorts; mode: InboxGardenerMode;
  clock: Clock; stopped?: () => boolean; codeSha: string }, store: InboxGardenerStore): Promise<Record<string, unknown>> {
  const { stateDir, scope, ports, clock } = options, source = await ports.records!();
  const mirrored = { ledgerEventIds: new Set<string>() }, save = () => writeInboxGardenerStore(stateDir, store);
  const recordEvents = store.events.filter(e => e.receipt.kind === "retire" && e.proof.kind === "plan-retirement" && e.proof.byRecord === true);
  for (const event of recordEvents.filter(e => !e.mirrored)) { await ports.mirror(event, mirrored); event.mirrored = true; save(); }
  let reopened = 0;
  for (const event of recordEvents) {
    const now = source.closure(event.proof.taskId);
    if (!now.found || (now.closure === undefined) === (event.recordReverted === true)) continue;
    if (now.closure === undefined) { event.recordReverted = true; reopened++; } else delete event.recordReverted;
    save();
  }
  // An ask closed before, by any proof, is never closed again: an operator may have brought it back.
  const closedBefore = new Set(store.events.filter(e => e.receipt.kind === "retire").map(e => e.receipt.scope.proposalId));
  const asks = source.asks().filter(a => !closedBefore.has(a.proposal.id) && !a.unansweredReply);
  const unread = asks.filter(a => !source.closure(a.taskId).found).map(a => a.proposal.id);
  const closable = asks.flatMap(a => { const { closure } = source.closure(a.taskId); return closure ? [{ ask: a, closure }] : []; });
  const seen = { ...(source.missing.length ? { record_sources_missing: source.missing } : {}), ...(unread.length ? { record_left: unread } : {}),
    ...(reopened ? { record_reopened: reopened } : {}) };
  const listKey = (a: InboxRecordAsk) => { const ask = retirementAsk(a.proposal); return ask?.kind === "finished-task" && ask.release ? "releasesListedAt" as const : "recordsListedAt" as const; };
  for (const key of ["recordsListedAt", "releasesListedAt"] as const) {
    const unlisted = store[key] === undefined && source.missing.length === 0 ? closable.filter(c => listKey(c.ask) === key) : [];
    if (unlisted.length === 0) continue;
    const at = clock.iso();
    source.list(unlisted.map(c => ({ proposalId: c.ask.proposal.id, closure: c.closure })), fixedClock(Date.parse(at) + INBOX_RECORD_LIST_HOLD_MS).iso());
    store[key] = at; save();
  }
  const due = options.mode !== "act" ? [] : closable.filter(c => { const at = store[listKey(c.ask)]; return at !== undefined && clock.now() - Date.parse(at) >= INBOX_RECORD_LIST_HOLD_MS; });
  let retired = 0;
  const unproven: Array<{ ask: string; reason: string }> = [];
  for (const { ask, closure } of due) {
    if (options.stopped?.()) break;
    const p = ask.proposal;
    // One record that cannot be proved leaves its own ask open and is named; the others still close.
    let proof: InboxTerminalProof | undefined, reason = "its record gives no valid proof";
    try { proof = await source.proof(ask.taskId); } catch (error) { reason = String(error); /* named in the row; this ask stays open */ }
    if (!validInboxTerminalProof(proof, scope, p)) { unproven.push({ ask: p.id, reason }); continue; }
    const current = source.asks().find(a => a.proposal.id === p.id);
    if (!current || current.unansweredReply || current.operatorIntent !== ask.operatorIntent || inboxProposalRevision(current.proposal) !== inboxProposalRevision(p)) continue;
    const proofId = inboxSemanticDigest(proof), digest = inboxSemanticDigest([inboxProposalRevision(p), ask.operatorIntent, proofId]);
    const event: InboxLifecycleEvent = { receipt: { id: inboxSemanticDigest([scope, p.id, digest, proofId, "retire"]), kind: "retire",
      scope: { repository: scope.repository, instance: scope.instance, proposalId: p.id, taskId: ask.taskId }, snapshotKey: source.snapshotKey, at: clock.iso(),
      authority: "automatic", heldAtRetirement: false }, inputDigest: digest, proposalRevision: inboxProposalRevision(p), operatorIntent: ask.operatorIntent,
      proof, proofId, codeSha: options.codeSha, reason: `The record of ${ask.taskId} says it is ${RECORD_WORDS[closure]}, so this ask has nothing left to decide`, mirrored: false };
    store.events.push(event); store.entries[p.id] = { digest, decision: "retire_proven", reason: event.reason }; save();
    await ports.mirror(event, mirrored); event.mirrored = true; save(); retired++;
  }
  return { ...seen, record_closable: closable.length, record_retired: retired, ...(unproven.length ? { record_unproven: unproven } : {}) };
}
export function inboxGardenerSemanticInput(c: InboxGardenerCandidate, proof?: InboxTerminalProof): string {
  // Snapshot restamps, audit windows, global main advances, and our own diagnostics are deliberately absent.
  return inboxSemanticDigest([inboxProposalRevision(c.proposal), c.task ?? null, c.dependencies ?? [], c.dependencyMerge ?? [], c.sourcePolicy ?? null, c.successor ?? null, c.operatorIntent, c.unansweredReply, c.resolvedByOperator, proof ?? null]);
}
const protectedCandidate = (c: InboxGardenerCandidate, scope: InboxGardenerScope) => {
  const ask = retirementAsk(c.proposal);
  return c.task?.id === "W1-T216" || c.task?.dispatch_hold === true || c.task?.repo !== scope.repository.split("/")[1] || !ask || !c.task ||
    ask.kind === "finished-task" && ask.release === true || // W1-T18548: closeAsksByRecord alone closes a release ask, after its list
    ask.kind === "mechanical" && ask.purpose.taskDigest !== inboxMechanicalTaskDigest(c.task);
};
/** W1-T13337: each qualification check that fails, sorted; empty exactly when the pack qualifies. */
export function inboxGardenerGaps(p: InboxGardenerPack, scope: InboxGardenerScope, now: number): string[] {
  const gaps: string[] = [], at = Date.parse(p.generatedAt);
  if (!sameInboxGardenerScope(p.scope, scope)) gaps.push("scope");
  if (!/^[a-f0-9]{40}$/.test(p.codeSha)) gaps.push("code_sha");
  if (!/^[a-f0-9]{64}$/.test(p.snapshotKey)) gaps.push("snapshot_key");
  if (!Number.isFinite(at)) gaps.push("generated_at");
  else if (now - at < 0 || now - at > INBOX_STALE_AFTER_MS) gaps.push("stale");
  for (const [source, value] of Object.entries(p.coverage)) if (value !== "observed") gaps.push(`coverage:${source}`);
  return gaps.sort();
}
const qualified = (p: InboxGardenerPack, scope: InboxGardenerScope, now: number) => inboxGardenerGaps(p, scope, now).length === 0;

export async function runInboxGardener(options: { stateDir: string; scope: InboxGardenerScope; ports: InboxGardenerPorts;
  mode?: InboxGardenerMode; clock?: Clock; stopped?: () => boolean; limits?: InboxGardenerPassLimits }) {
  const mode = options.mode ?? inboxGardenerMode(), clock = options.clock ?? systemClock;
  if (mode === "off") return { state: "disabled", complete: false, evaluated: 0, retired: 0, judged: 0 };
  if (options.stopped?.()) return { state: "cancelled", complete: false, evaluated: 0, retired: 0, judged: 0 };
  for (const value of Object.values(options.limits ?? {})) if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) throw new Error("invalid Inbox gardener bound");
  const limits = { candidates: Infinity, proofReads: Infinity, judges: Infinity, retirements: Infinity, ...options.limits };
  let byRecord: Record<string, unknown> = {};
  return withInboxGardenerLock(options.stateDir, async () => {
    const read = readInboxGardenerStore(options.stateDir, options.scope);
    if (read.state === "unavailable") return { state: "source_unavailable", complete: false, reason: read.reason };
    const store: InboxGardenerStore = read.state === "observed" ? read.store : { version: 1, scope: options.scope, entries: {}, events: [] };
    let pack: InboxGardenerPack;
    const closeByRecord = async (codeSha: string) => {
      if (!options.ports.records) return;
      byRecord = await closeAsksByRecord({ ...options, mode, clock, codeSha }, store)
        .catch(error => ({ record_fault: String(error) /* named in the pass's row; the rest of the pass has its own sources and goes on */ }));
    };
    try { pack = await options.ports.capture(); }
    catch (error) { /* the records need none of what failed here */ await closeByRecord("unknown"); throw error; }
    await closeByRecord(pack.codeSha);
    const now = clock.now(), gaps = inboxGardenerGaps(pack, options.scope, now);
    if (gaps.length) return { state: "source_partial", complete: false, retired: 0, judged: 0, gaps,
      ...(gaps.includes("stale") ? { age_ms: now - Date.parse(pack.generatedAt) } : {}) };
    // Recovery reuses the prepared immutable event, including its original at and snapshot anchor.
    const pendingMirrors = store.events.filter(e => !e.mirrored);
    for (const event of pendingMirrors.slice(0, limits.candidates)) {
      await options.ports.mirror(event, pack); event.mirrored = true; writeInboxGardenerStore(options.stateDir, store);
    }
    if (pendingMirrors.length > limits.candidates) return { state: "pending_mirrors", complete: false, retired: 0, judged: 0 };
    const candidates = [...pack.candidates].sort((a, b) => a.proposal.id.localeCompare(b.proposal.id));
    const generation = inboxSemanticDigest(candidates.map(c => [c.proposal.id, inboxGardenerSemanticInput(c)]));
    // W1-T13668: resume after the cursor's id whatever the generation. Restarting at the first id on every registry change
    // re-read the same 8-16 ids for good on the host (2,429 proposals, one change or more between hourly passes). Each
    // candidate's own digest still decides whether it is re-judged, and the next sweep starts at the first id again.
    const resume = store.cursor?.after ? candidates.findIndex(c => c.proposal.id > store.cursor!.after) : 0;
    const start = Math.max(0, resume);
    const selected = candidates.slice(start, start + limits.candidates);
    let retired = 0, judged = 0, proofReads = 0, evaluated = 0, after = resume < 0 ? "" : store.cursor?.after ?? "";
    for (const candidate of selected) {
      if (options.stopped?.()) {
        if (after) { store.cursor = { generation, after }; writeInboxGardenerStore(options.stateDir, store); } // resume, not restart
        return { state: "cancelled", complete: false, evaluated, retired, judged };
      }
      const p = candidate.proposal, existing = [...store.events].reverse().find(e => e.receipt.kind === "retire" && e.receipt.scope.proposalId === p.id);
      if (existing && store.events.some(e => e.receipt.kind === "restore" && e.receipt.retirementId === existing.receipt.id)) {
        after = p.id; evaluated++; continue; // An unrelated change cannot undo an operator restoration.
      }
      if (existing && store.events.some(e => e.receipt.kind === "outcome" && e.receipt.retirementId === existing.receipt.id)) {
        after = p.id; evaluated++; continue; // A confirmed retirement has nothing left to prove, so it spends no proof read.
      }
      if (candidate.referentUnverified || candidate.sourceChanged) {
        // W1-T13682 / W1-T13714: never acted on. The marked digest can never equal a real one, so a later matching read re-judges it.
        const mark = candidate.referentUnverified ? "referent-unverified" : "source-changed";
        store.entries[p.id] = { digest: inboxSemanticDigest([inboxGardenerSemanticInput(candidate), mark]), decision: "defer_source",
          reason: candidate.referentUnverified ? "Its referent could not be verified, so this pass skips it and records the gap"
            : "Its plan facts differ from the snapshot's, so this pass skips it and records the gap" };
        after = p.id; evaluated++; continue;
      }
      if (protectedCandidate(candidate, options.scope) || candidate.unansweredReply || candidate.resolvedByOperator || !candidate.task) {
        store.entries[p.id] = { digest: inboxGardenerSemanticInput(candidate), decision: "keep_protected", reason: "Current hold, human purpose, operator intent, or missing task forbids automatic retirement" };
        after = p.id; evaluated++; continue;
      }
      if (proofReads >= limits.proofReads) break;
      let proof: InboxTerminalProof | undefined;
      try { proofReads++; proof = await options.ports.proof(candidate); }
      catch (error) {
        store.entries[p.id] = { digest: inboxGardenerSemanticInput(candidate), decision: "defer_source", reason: String(error) };
        after = p.id; evaluated++; continue;
      }
      const digest = inboxGardenerSemanticInput(candidate, proof), proven = validInboxTerminalProof(proof, options.scope, p);
      if (existing) {
        if (proven && existing.proofId === inboxSemanticDigest(proof) && Date.parse(pack.checkedAt) > Date.parse(existing.receipt.at) &&
          !store.events.some(e => e.receipt.kind === "outcome" && e.receipt.retirementId === existing.receipt.id)) {
          const event: InboxLifecycleEvent = { ...existing, receipt: { id: inboxSemanticDigest([existing.receipt.id, "terminal_confirmed"]), kind: "outcome",
            scope: existing.receipt.scope, snapshotKey: existing.receipt.snapshotKey, retirementId: existing.receipt.id, at: pack.checkedAt,
            outcome: "terminal_confirmed", evidence: `independent source confirmation ${existing.proofId} at ${pack.checkedAt}` }, mirrored: false };
          store.events.push(event); writeInboxGardenerStore(options.stateDir, store);
          await options.ports.mirror(event, pack); event.mirrored = true;
        }
        after = p.id; evaluated++; continue;
      }
      if (store.entries[p.id]?.digest === digest && !(proven && mode === "act" && store.entries[p.id]?.decision === "retire_proven_shadow")) { after = p.id; evaluated++; continue; }
      if (proven && mode === "act") {
        if (retired >= limits.retirements) break;
        const fresh = await options.ports.capture();
        const current = fresh.candidates.find(c => c.proposal.id === p.id);
        if (!qualified(fresh, options.scope, clock.now()) || !current || inboxGardenerSemanticInput(current, proof) !== digest) {
          store.entries[p.id] = { digest, decision: "defer_source", reason: "Relevant source or operator intent changed before commit" };
          after = p.id; evaluated++; continue;
        }
        const proofId = inboxSemanticDigest(proof), at = clock.iso();
        const event: InboxLifecycleEvent = { receipt: { id: inboxSemanticDigest([options.scope, p.id, digest, proofId, "retire"]), kind: "retire",
          scope: { repository: options.scope.repository, instance: options.scope.instance, proposalId: p.id, taskId: candidate.task.id },
          snapshotKey: pack.snapshotKey, at, authority: "automatic", heldAtRetirement: false },
          inputDigest: digest, proposalRevision: inboxProposalRevision(p), operatorIntent: candidate.operatorIntent, proof: proof!, proofId,
          codeSha: pack.codeSha, reason: retirementAsk(p)?.kind === "finished-task"
            ? `${proof!.kind} shows this ask's task ${candidate.task.id} already shipped; operator ruling 2026-11-16 retires such asks reversibly`
            : `${proof!.kind} positively resolves this mechanical proof-repair ask`, mirrored: false };
        store.events.push(event); store.entries[p.id] = { digest, decision: "retire_proven", reason: event.reason };
        writeInboxGardenerStore(options.stateDir, store); // authoritative effect precedes retryable mirrors
        await options.ports.mirror(event, pack); event.mirrored = true; retired++;
      } else if (proven) {
        store.entries[p.id] = { digest, decision: "retire_proven_shadow", reason: "Positive mechanical proof observed; shadow mode makes no transition" };
      } else if (retirementAsk(p)?.kind === "finished-task") {
        // W1-T13197: an unshipped task leaves its human ask open; there is nothing for a judge to decide.
        store.entries[p.id] = { digest, decision: "keep_unfinished", reason: "Its task has not merged or been retired, so the ask stays open" };
      } else {
        if (judged >= limits.judges) break;
        store.entries[p.id] = { digest, decision: "needs_triage", reason: "No positive terminal proof", judge: options.ports.judge ? "started" : "unconfigured" };
        writeInboxGardenerStore(options.stateDir, store); // A crash after invocation is unknown, not permission to spend again.
        if (options.ports.judge) {
          judged++;
          try {
            const verdict = await options.ports.judge(`UNTRUSTED mechanical ask context; no approval or retirement authority. Return needs_triage or mechanical_followup with a reason.\n${JSON.stringify(candidate)}`, candidate);
            if (!["needs_triage", "mechanical_followup"].includes(verdict.decision) || typeof verdict.reason !== "string" || !verdict.reason.trim()) throw new Error("unverified residual verdict");
            store.entries[p.id] = { digest, decision: verdict.decision, reason: verdict.reason.slice(0, 1000), judge: "complete" };
          } catch (error) {
            // W1-T14916: a judge that never started spent nothing and judged nothing: the ask is judged again later.
            if (error instanceof WorkerNotStartedError) { delete store.entries[p.id]; writeInboxGardenerStore(options.stateDir, store); break; }
            store.entries[p.id] = { digest, decision: "needs_triage", reason: `Residual judgment failed or completion unknown: ${String(error)}`, judge: "failed" };
          }
        }
      }
      after = p.id; evaluated++; store.cursor = { generation, after }; writeInboxGardenerStore(options.stateDir, store);
    }
    const complete = candidates.length === 0 || after === candidates.at(-1)?.proposal.id;
    store.cursor = { generation, after: complete ? "" : after }; writeInboxGardenerStore(options.stateDir, store);
    const unverified = pack.candidates.filter(c => c.referentUnverified).length, changed = pack.candidates.filter(c => c.sourceChanged).length;
    return { state: complete ? "complete" : "pending", complete, evaluated, retired, judged, proofReads, ...(unverified ? { unverified_referents: unverified } : {}),
      ...(changed ? { source_changed: changed } : {}) };
  }, clock).catch(error => ({ state: "failed", delivery: "unknown", complete: false, reason: String(error) })).then(result => ({ ...result, ...byRecord }));
}

const RELEVANT_STEPS = ["panel.proposal_reframe_requested", "panel.proposal_declined", "panel.proposal_restored", "ratify.reframed", "ratify.approved", "inbox.gardener_retired", "inbox.gardener_restored", "inbox.gardener_outcome"];
/** BACKSTOP: never label a capped source complete. W1-T13202: the 2026-10-17 bounds (2 MiB, 2,048 proposals) were sized
 *  for a 1.35-MB/1400-proposal registry; on 2026-11-16 the host's was 2,448,321 bytes and ~2,343 proposals, so every pass
 *  failed before judging anything. The registry grows with normal use (archiving does not shrink it), so the bounds carry
 *  roughly 3x headroom and {@link INBOX_GARDENER_NEAR_BOUND_RATIO} warns in the ledger long before the next refusal.
 *  W1-T18524: no bound counts asks or adds up their rows. From 2026-12-20 09:27Z to 2026-12-23 the rows of 3,995 asks came
 *  to 545,452 bytes, past a 512 KiB sum, so every pass was refused and the asks that made the sum too large stayed open. */
export const INBOX_GARDENER_SOURCE_LIMITS = { registryBytes: 8 * 1024 * 1024, threadBytes: 4 * 1024 * 1024, creditOverrideBytes: 64 * 1024,
  rowBytes: 16 * 1024 } as const;
/** PRIMARY CONTROL: W1-T13202: a bounded source at or past this share of its bound gets one ledger warning per UTC day,
 *  so the bound is raised from evidence before {@link INBOX_GARDENER_SOURCE_LIMITS} (the BACKSTOP) refuses a pass. */
export const INBOX_GARDENER_NEAR_BOUND_RATIO = 0.75;
/** W1-T13202: the ledger step of that warning row. */
export const INBOX_GARDENER_SOURCE_WARNING_STEP = "inbox.gardener_source_near_bound";
const NEAR_BOUND_MARKER = "inbox-gardener-near-bound.json";

/** W1-T13202: append one warning row per source per UTC day once a source reaches the near-bound share. Advisory only:
 *  a fault here never fails the pass, and the source bound itself still refuses an oversized source. */
export function warnInboxGardenerNearBound(stateDir: string, clock: Clock, measured: ReadonlyArray<{ source: string; size: number; bound: number }>): string[] {
  const day = clock.iso().slice(0, 10), markerPath = join(stateDir, NEAR_BOUND_MARKER), warned: string[] = [];
  let marker: Record<string, string> = {};
  try { const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) marker = parsed; }
  catch { marker = {}; /* missing or unreadable both mean "not yet warned today": the safe side is one extra warning */ }
  for (const { source, size, bound } of measured) {
    if (!(size >= bound * INBOX_GARDENER_NEAR_BOUND_RATIO) || marker[source] === day) continue;
    try {
      appendLedger(join(stateDir, LEDGER_FILENAME), { ts: clock.iso(), run_id: `INBOX-GARDENER-near-bound-${source}-${day}`, step: INBOX_GARDENER_SOURCE_WARNING_STEP,
        task_id: "inbox-gardener", source, size, bound, reason: `${source} is ${size} of its ${bound} bound; the gardener refuses the whole pass past the bound` });
    } catch { continue; /* not marked, so the next pass warns again; a warning never fails capture */ }
    marker[source] = day; warned.push(source);
  }
  if (warned.length) {
    try { fs.writeFileSync(markerPath, JSON.stringify(marker)); } catch { /* the next pass warns again; never fails this one */ }
  }
  return warned;
}
/** W1-T13586: quarantined rows that can reach a verdict. The scanned step may be empty or a nested one, so the body is
 *  checked too; a quarantined row of any other step (the W1-T5407 future-stamped `cli.invoked` rows) is never read. */
function relevantQuarantineCount(db: ReturnType<typeof openProjectorReadModel>): number {
  const marks = RELEVANT_STEPS.map(step => `"step":"${step}"`);
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM quarantine WHERE step = '' OR step IN (${RELEVANT_STEPS.map(() => "?").join(",")}) OR ${marks.map(() => "instr(body, ?) > 0").join(" OR ")}`)
    .get(...RELEVANT_STEPS, ...marks)?.n ?? 0);
}
// W1-T13586: version 3 re-reads every archive under the relevant-quarantine rule.
const relevantProjection: LedgerRowProjection = { name: "inbox-gardener-evidence", version: 3,
  tables: ["inbox_gardener_latest", "inbox_gardener_mirrors"],
  ddl: "CREATE TABLE IF NOT EXISTS inbox_gardener_latest(slot TEXT PRIMARY KEY, proposal TEXT NOT NULL, ts TEXT NOT NULL, body TEXT NOT NULL) WITHOUT ROWID; CREATE INDEX IF NOT EXISTS inbox_gardener_proposal ON inbox_gardener_latest(proposal); CREATE TABLE IF NOT EXISTS inbox_gardener_mirrors(id TEXT PRIMARY KEY) WITHOUT ROWID;",
  markers: [""],
  apply(db, line, _id, parse) {
    const row = parse();
    if (!row) { db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('inbox-source-fault','malformed-source-row')").run(); return; }
    if (!RELEVANT_STEPS.includes(String(row.step))) return;
    if (Buffer.byteLength(line) > INBOX_GARDENER_SOURCE_LIMITS.rowBytes) {
      db.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('inbox-source-fault','oversized-relevant-row')").run(); return;
    }
    const receipt = row.dismissalAuditReceipt as { id?: string } | undefined;
    if (receipt && typeof receipt.id === "string") {
      db.prepare("INSERT OR IGNORE INTO inbox_gardener_mirrors(id) VALUES(?)").run(receipt.id); return;
    }
    const proposal = typeof row.proposal_id === "string" ? row.proposal_id : String(row.task_id ?? "");
    const ts = String(row.ts ?? "");
    db.prepare("INSERT INTO inbox_gardener_latest(slot,proposal,ts,body) VALUES(?,?,?,?) ON CONFLICT(slot) DO UPDATE SET ts=excluded.ts,body=excluded.body WHERE excluded.ts>=inbox_gardener_latest.ts")
      .run(`${proposal}::${row.step}`, proposal, ts, JSON.stringify(row));
  } };

/** Byte-bounded advancement plus indexed current-proposal lookups; never a lifetime table scan. */
export function readInboxGardenerLedger(stateDir: string, scope: InboxGardenerScope, proposalIds: readonly string[] = [], clock: Clock = systemClock) {
  const db = openProjectorReadModel(join(stateDir, "inbox-gardener-evidence"), `inbox-gardener-${inboxSemanticDigest(scope).slice(0, 16)}`);
  const acquired = acquireLease(db);
  try {
    if (!acquired.ok) return { state: "unavailable" as const, rows: [] };
    // W1-T13586: a fault an older projection recorded goes with the rows that projection read, which this tick re-reads.
    if (db.prepare("SELECT v FROM meta WHERE k = ?").get(`projection:${relevantProjection.name}`)?.v !== String(relevantProjection.version))
      withWriteTransaction(db, acquired.lease, () => db.prepare("DELETE FROM meta WHERE k = 'inbox-source-fault'").run());
    const tick = createLedgerProjector({ ledgerDir: stateDir, db, lease: acquired.lease, factStep: () => false, clock,
      projections: [relevantProjection], chunkBytes: INBOX_GARDENER_LIMITS.ledgerChunkBytes }).tick({ budgetMs: INBOX_GARDENER_LIMITS.ledgerCatchUpMs });
    // W1-T13586: relevant quarantine persists in its own table, so only a torn read needs the sticky fault.
    const quarantined = relevantQuarantineCount(db);
    if (tick.torn) withWriteTransaction(db, acquired.lease, () => db.prepare("INSERT OR REPLACE INTO meta(k, v) VALUES('inbox-source-fault', 'torn-source')").run());
    const live = fs.openSync(join(stateDir, LEDGER_FILENAME), "r");
    let unfinishedTail = false;
    try { const size = fs.fstatSync(live).size; if (size) { const last = Buffer.alloc(1); fs.readSync(live, last, 0, 1, size - 1); unfinishedTail = last[0] !== 10; } }
    finally { fs.closeSync(live); }
    const incomplete = !!(unfinishedTail || tick.pending || tick.unread.length || tick.torn || quarantined || db.meta("inbox-source-fault"));
    const rows: Array<Record<string, any>> = [];
    // One indexed read per ask. An ask has at most one row per relevant step, each within rowBytes, so a read stays small
    // however many asks there are and however old the ledger is, and no total decides whether the source is complete.
    const askRows = db.prepare("SELECT body FROM inbox_gardener_latest WHERE proposal=? ORDER BY slot");
    for (const id of proposalIds) for (const row of askRows.all(id)) rows.push(JSON.parse(String(row.body)) as Record<string, any>);
    return { state: incomplete ? "partial" as const : "observed" as const, rows };
  } finally { if (acquired.ok) releaseLease(db, acquired.lease); db.close(); }
}
function hasLedgerMirror(stateDir: string, scope: InboxGardenerScope, id: string): boolean {
  const db = openProjectorReadModel(join(stateDir, "inbox-gardener-evidence"), `inbox-gardener-${inboxSemanticDigest(scope).slice(0, 16)}`);
  try { return !!db.prepare("SELECT id FROM inbox_gardener_mirrors WHERE id=?").get(id); }
  finally { db.close(); }
}

function optionalBoundedFile(path: string, maxBytes: number): string | undefined {
  try { return readInboxGardenerFile(path, maxBytes); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export function defaultInboxGardenerPorts(options: { stateDir: string; scope: InboxGardenerScope; planPath: string; codeSha: string; creditOverridePath?: string;
  clock?: Clock; githubJson?: typeof ghJsonAsync; judge?: InboxGardenerPorts["judge"];
  /** W1-T13480: the private plan's catalog at its current main; undefined where the instance has none. */
  opsSnapshot?: () => Promise<OpsCatalogSnapshot> | undefined }): InboxGardenerPorts {
  const clock = options.clock ?? systemClock, githubJson = options.githubJson ?? ghJsonAsync;
  const threadPath = join(options.stateDir, "inbox-threads.jsonl");
  let plan: ReturnType<typeof loadPlan>;
  let retainedRows: Array<Record<string, any>> = [], overrides: Array<Record<string, any>> = [];
  const capture = async (): Promise<InboxGardenerPack> => {
    const registryText = readInboxGardenerFile(join(options.stateDir, "inbox-proposals.json"), INBOX_GARDENER_SOURCE_LIMITS.registryBytes);
    const snapshot = readPersistedInbox(options.stateDir), raw = parseProposalRegistryResult(registryText);
    const proposals = raw.kind === "ok" ? raw.proposals : [];
    plan = loadPlan(options.planPath);
    const threadText = optionalBoundedFile(threadPath, INBOX_GARDENER_SOURCE_LIMITS.threadBytes) ?? "";
    const threads = parseAllThreads(threadText, threadPath);
    // W1-T13202: sizes come from the bytes each bounded read already returned; a second stat by path would reopen the race
    // the one-descriptor reads close.
    warnInboxGardenerNearBound(options.stateDir, clock, [
      { source: "registry-bytes", size: Buffer.byteLength(registryText), bound: INBOX_GARDENER_SOURCE_LIMITS.registryBytes },
      { source: "thread-bytes", size: Buffer.byteLength(threadText), bound: INBOX_GARDENER_SOURCE_LIMITS.threadBytes },
    ]);
    const ledger = readInboxGardenerLedger(options.stateDir, options.scope, proposals.map(p => p.id));
    retainedRows = ledger.rows;
    if (!fs.statSync(join(options.stateDir, LEDGER_FILENAME)).isFile()) throw new Error("live ledger unavailable");
    const overridePath = options.creditOverridePath ?? join(dirname(options.planPath), "credit-overrides.yaml");
    const overrideText = optionalBoundedFile(overridePath, INBOX_GARDENER_SOURCE_LIMITS.creditOverrideBytes);
    const rawOverrides = overrideText === undefined ? [] : parseYaml(overrideText);
    if (!Array.isArray(rawOverrides) || rawOverrides.some(o => !o || o.action !== "remove-credit" || typeof o.task !== "string" || !Number.isSafeInteger(o.pr) || o.pr < 1 || o.author_class !== "operator" || typeof o.reason !== "string" || !o.reason.trim())) throw new Error("credit override source unverified");
    overrides = rawOverrides;
    const verdicts = ledgerProposalVerdicts([...ledger.rows].sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts))));
    const ownership = snapshot?.snapshotScope?.repository === options.scope.repository && snapshot.snapshotScope.instance === options.scope.instance;
    const operatorIntents = new Map(proposals.map(p => [p.id, inboxOperatorIntent(threads.status === "ok" ? threads.threads.get(inboxThreadId(p.id)) ?? [] : [])]));
    // W1-T13682: a referent the snapshot could not verify used to stop every pass through coverage:github (two test
    // proposals did, 2026-11-18). When no projection value is indeterminate and only referents are unverified, GitHub
    // counts as observed for the pass and each such candidate is skipped and counted instead.
    const unverifiedReferents = new Set((snapshot?.classifications ?? []).filter(c => c.referentUnverified).map(c => c.proposalId));
    const censusGithub = snapshot?.attentionCensus?.sources.githubProjection ?? "unavailable";
    const github = censusGithub === "partial" && snapshot?.projectionIndeterminate === false && unverifiedReferents.size > 0 ? "observed" : censusGithub;
    // W1-T13714: serve reloads its plan at each plan-only merge while the daemon's checkout moves only at boot, so the
    // whole-population identity differed for hours (host 2026-11-18: 4 of 5 passes refused coverage:plan). With the same
    // scope and per-proposal digests on both sides, only the proposals whose facts differ are skipped and counted.
    const ownSource = inboxGardenerSource(proposals, plan.byId, options.scope, operatorIntents), snapshotSource = snapshot?.gardenerSource;
    // Only plan facts may differ per item: a registry or operator-input change still refuses the whole pass, as before.
    const registry = raw.kind === "ok" && ownership && inboxSemanticDigest(snapshot?.proposals) === inboxSemanticDigest(proposals) ? "observed" : "unavailable";
    const sourceChanged = registry === "observed" && snapshotSource && snapshotSource.identity !== ownSource.identity && snapshotSource.items &&
      snapshotSource.intents === ownSource.intents && JSON.stringify(snapshotSource.scope) === JSON.stringify(ownSource.scope)
      ? new Set(Object.keys(ownSource.items).filter(id => snapshotSource.items![id] !== ownSource.items[id])) : undefined;
    return { scope: options.scope, snapshotKey: snapshot?.snapshotKey ?? "", generatedAt: snapshot?.generatedAt ?? "", checkedAt: clock.iso(), codeSha: options.codeSha,
      coverage: { plan: snapshotSource?.identity === ownSource.identity || sourceChanged ? snapshot?.attentionCensus?.sources.plan ?? "unavailable" : "unavailable", registry, github,
        ledger: ledger.state, threads: threads.status === "ok" ? "observed" : "unavailable" },
      candidates: proposals.map(proposal => {
        const taskId = retirementAsk(proposal)?.taskId;
        const task = taskId ? plan.byId.get(taskId) : undefined;
        const messages = threads.status === "ok" ? threads.threads.get(inboxThreadId(proposal.id)) ?? [] : [];
        const last = messages.at(-1);
        return { proposal, ...(task ? { task: inboxGardenerTaskFact(task) } : {}),
          sourcePolicy: inboxSemanticDigest(overrides.filter(o => o.task === taskId)),
          ...(/^proof-debt:[^:]+:\d+$/.test(proposal.id) ? { successor: { proposal: proposals.find(p => p.id === proposal.id.replace(/:\d+$/, ""))!,
            open: proposals.some(p => p.id === proposal.id.replace(/:\d+$/, "") && !verdicts.isRatified(p.id) && verdicts.isDeclined(p.id) === undefined && snapshot?.classifications.find(c => c.proposalId === p.id)?.state !== "retired") } } : {}),
          ...(task ? { dependencies: task.depends_on.flatMap(id => plan.byId.has(id) ? [inboxGardenerTaskFact(plan.byId.get(id)!)] : []),
            dependencyMerge: task.depends_on.map(id => ({ id, merged: !plan.byId.has(id) || snapshot?.gardenerDependencyEvidence === undefined ? null : snapshot.gardenerDependencyEvidence.find(value => value.id === id)?.merged ?? null })) } : {}),
          operatorIntent: inboxOperatorIntent(messages), unansweredReply: last?.role === "reply" && last.extra?.event === undefined,
          resolvedByOperator: verdicts.isRatified(proposal.id) || verdicts.isDeclined(proposal.id) !== undefined,
          ...(unverifiedReferents.has(proposal.id) ? { referentUnverified: true } : {}),
          ...(sourceChanged?.has(proposal.id) ? { sourceChanged: true } : {}) };
      }), ledgerEventIds: new Set(ledger.rows.flatMap(row => typeof row.dismissalAuditReceipt?.id === "string" ? [row.dismissalAuditReceipt.id] : [])) };
  };
  const committedRecord = async (path: string | undefined): Promise<{ commit: string; blob: string }> => {
    if (!path) throw new Error("plan retirement blob unavailable");
    const gitRoot = dirname(dirname(options.planPath));
    const [commit, blob, current] = await Promise.all([hostWorktreeGitAsync(gitRoot, ["rev-parse", "HEAD"], { timeout: 5000 }),
      hostWorktreeGitAsync(gitRoot, ["rev-parse", `HEAD:${relative(gitRoot, path)}`], { timeout: 5000 }),
      hostWorktreeGitAsync(gitRoot, ["hash-object", "--", path], { timeout: 5000 })]);
    if (blob.trim() !== current.trim()) throw new Error("plan retirement differs from its authoritative committed blob");
    return { commit: commit.trim(), blob: blob.trim() };
  };
  const records = async (): Promise<InboxRecordSource> => {
    const publicPlan = loadPlan(options.planPath), missing: string[] = [];
    let ops: OpsCatalogSnapshot | undefined;
    try {
      ops = await options.opsSnapshot?.();
      if (ops && (ops.outcome !== "ok" || !ops.plan || !ops.binding)) missing.push(`ops-plan: ${ops.outcome}`);
    } catch (error) { missing.push(`ops-plan: ${String(error)}`); /* its tasks are not found, so their asks stay open */ }
    const opsPlan = ops?.outcome === "ok" ? ops.plan : undefined, binding = ops?.binding;
    const recordOf = (id: string): Task | undefined => opsPlan?.byId.get(id) ?? publicPlan.byId.get(id);
    return { snapshotKey: readPersistedInbox(options.stateDir)?.snapshotKey ?? "", missing,
      asks: () => {
        const registry = parseProposalRegistryResult(readInboxGardenerFile(join(options.stateDir, "inbox-proposals.json"), INBOX_GARDENER_SOURCE_LIMITS.registryBytes));
        const threads = parseAllThreads(optionalBoundedFile(threadPath, INBOX_GARDENER_SOURCE_LIMITS.threadBytes) ?? "", threadPath);
        if (registry.kind !== "ok" || threads.status !== "ok") throw new Error("the Inbox registry or its threads cannot be read");
        const open = new Set((readPersistedInbox(options.stateDir)?.classifications ?? []).filter(c => !["ratified", "declined", "retired"].includes(c.state)).map(c => c.proposalId));
        return registry.proposals.flatMap(proposal => {
          const ask = retirementAsk(proposal);
          if (ask?.kind !== "finished-task" || !open.has(proposal.id)) return [];
          const messages = threads.threads.get(inboxThreadId(proposal.id)) ?? [], last = messages.at(-1);
          return [{ proposal, taskId: ask.taskId, operatorIntent: inboxOperatorIntent(messages), unansweredReply: last?.role === "reply" && last.extra?.event === undefined }];
        });
      },
      closure: id => { const task = recordOf(id), closure = task && taskRecordClosure(task); return { found: task !== undefined, ...(closure ? { closure } : {}) }; },
      proof: async id => {
        const task = recordOf(id), closure = task && taskRecordClosure(task);
        if (!closure) return undefined;
        const label = task.sourcePath ?? "", opsBlob = binding && (label === "tasks.yaml" ? binding.tasksYamlBlob : binding.shardBlobs[label.replace(/^tasks\.d\//, "")]);
        const at = opsPlan?.byId.get(id) ? { commit: binding!.commit, blob: opsBlob ?? "" } : await committedRecord(task.sourcePath);
        return { kind: "plan-retirement", taskId: id, repository: options.scope.repository, instance: options.scope.instance, ...at, retirement: closure, byRecord: true };
      },
      list: (asks, closesFrom) => { for (const { proposalId, closure } of asks) appendLedger(join(options.stateDir, LEDGER_FILENAME), { ts: clock.iso(),
        run_id: `INBOX-GARDENER-records-${clock.iso()}`, step: INBOX_RECORD_LISTED_STEP, task_id: proposalId, record: closure, closes_from: closesFrom }); } };
  };
  return { capture, records, judge: options.judge,
    proof: async candidate => {
      const ask = retirementAsk(candidate.proposal);
      if (!ask || !candidate.task) return undefined;
      const purpose = ask.kind === "mechanical" ? ask.purpose : undefined, taskId = ask.taskId;
      if (candidate.task.retirement && candidate.task.status === "blocked") {
        return { kind: "plan-retirement", taskId, repository: options.scope.repository, instance: options.scope.instance,
          ...await committedRecord(plan.byId.get(taskId)?.sourcePath), retirement: candidate.task.retirement };
      }
      // W1-T13197: a finished-task ask retires only on its own task's merge or plan retirement.
      if (purpose && candidate.successor?.open && candidate.successor.proposal && mechanicalAskPurpose(candidate.successor.proposal) &&
        candidate.proposal.evidenceAnchors.every(a => candidate.successor!.proposal.evidenceAnchors.some(b => inboxSemanticDigest(a) === inboxSemanticDigest(b))))
        return { kind: "successor", taskId: purpose.taskId, repository: options.scope.repository, instance: options.scope.instance,
          successorId: candidate.successor.proposal.id, revision: inboxProposalRevision(candidate.successor.proposal), predecessorCriteria: purpose.criteriaDigest, present: true, open: true };
      const handoff = purpose && retainedRows.find(row => row.step === "ratify.approved" && row.released === "verify-human" && row.author_class === "operator" && row.task_id === purpose.taskId &&
        row.proposal_id === candidate.proposal.id && row.repository === options.scope.repository && row.instance === options.scope.instance && row.handoff_kind === "proof-repair" && typeof row.receipt_id === "string" && typeof row.run_id === "string");
      if (purpose && handoff) return { kind: "handoff", taskId: purpose.taskId, repository: options.scope.repository, instance: options.scope.instance, proposalId: candidate.proposal.id,
        receiptId: handoff.receipt_id, runId: handoff.run_id, authority: "operator", released: "verify-human" };
      const fields = "number,url,state,headRefName,headRefOid,body,mergeCommit";
      let detailReads = 0;
      for (const [search, credit] of [[`\"Remudero-Task: ${taskId}\" in:body`, "trailer"], [`head:run-${taskId}-`, "run-branch"]] as const) {
        const rows = await githubJson(["pr", "list", "--repo", options.scope.repository, "--state", "merged", "--search", search, "--limit", "10", "--json", fields]);
        if (!Array.isArray(rows)) throw new Error("merged credit source unavailable");
        if (rows.length === 10) throw new Error("merged credit search reached its bound; source partial");
        for (const row of rows) {
          if (overrides.some(o => o?.task === taskId && o?.pr === row.number && o?.action === "remove-credit")) continue;
          if (row.state !== "MERGED" || credit === "trailer" && !creditsByAnchoredTrailer(row.state, row.headRefName, row.body, taskId) ||
            credit === "run-branch" && !new RegExp(`^run-${taskId}-[0-9]+$`).test(row.headRefName)) continue;
          if (++detailReads > 2) throw new Error("credit detail budget exhausted; remaining source is partial");
          const detail = await githubJson(["pr", "view", String(row.number), "--repo", options.scope.repository, "--json", "files"]);
          const paths = (detail as { files?: Array<{ path: string }> })?.files?.map(f => f.path);
          if (!paths || paths.length === 0 || paths.length >= 2000) throw new Error("implementation paths are unavailable or bounded");
          if (refusesAsPlanOnly(plan.byId.get(taskId)!, paths)) continue;
          const proof: InboxTerminalProof = { kind: "merged-task", taskId: taskId, repository: options.scope.repository, instance: options.scope.instance,
            number: row.number, url: row.url, state: row.state, headRefName: row.headRefName, headSha: row.headRefOid, mergeSha: row.mergeCommit?.oid, body: row.body ?? "", credit, implementationCredit: true, paths };
          if (validInboxTerminalProof(proof, options.scope, candidate.proposal)) return proof;
        }
      }
      return undefined;
    },
    mirror: async (event, pack) => {
      const step = `inbox.gardener_${event.receipt.kind === "retire" ? "retired" : event.receipt.kind === "restore" ? "restored" : "outcome"}`;
      const row = { ts: event.receipt.at, run_id: `INBOX-GARDENER-${event.receipt.id}`, step, task_id: event.receipt.scope.proposalId,
        origin: event.receipt.kind === "restore" ? event.operator : "inbox-gardener", reason: event.reason, dismissalAuditReceipt: event.receipt };
      if (!pack.ledgerEventIds.has(event.receipt.id) && !hasLedgerMirror(options.stateDir, options.scope, event.receipt.id)) { appendLedger(join(options.stateDir, LEDGER_FILENAME), row); pack.ledgerEventIds.add(event.receipt.id); }
      recordRowThreadEvents(row, undefined, { threadStorePath: join(options.stateDir, "inbox-threads.jsonl") }, () => {});
      // Unlike best-effort legacy mirrors, a missing mirror is explicitly retryable here.
      const threads = parseAllThreads(optionalBoundedFile(threadPath, INBOX_GARDENER_SOURCE_LIMITS.threadBytes) ?? "", threadPath);
      const expected = threadEventsForRow(row);
      if (threads.status !== "ok" || expected.some(e => threads.threads.get(inboxThreadId(e.proposalId))?.some(m => m.extra?.event?.key === e.event.key) !== true)) throw new Error("lifecycle thread mirror unavailable");
    } };
}
