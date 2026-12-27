/**
 * lib/github-event-wake.ts — the signed GitHub-event wake (W1-T2568, MASTER-PLAN, plan_refs
 * W1-T463/W1-T473/W1-T526/W1-T1272/W1-T2430/W1-T2519).
 * An early wake for the daemon's SAME poll reconciliation, never a second one: a signed webhook
 * delivery writes one durable "recheck GitHub" marker and the daemon skips the rest of its wait.
 *
 * Three pieces: the route {@link createGitHubEventWakeHandler}; the marker primitives (one atomic JSON
 * file in the shared state directory, {@link sweepWakeMarkerPath}); and the daemon-side wake
 * ({@link wireSweepWakeToDaemon}), resolving `DaemonDeps.sleep` through the same gated sweep.
 * INVARIANT: never calls GitHub, decides a PR's disposition, selects a merge method, or bypasses the
 * merge hold; a missed webhook recovers on the next poll. A marker means only "something may have changed".
 * FALSIFIER: test/github-event-sweep-wake.test.ts, test/main-health-event-wake.test.ts.
 * Why: docs/forensics/github-event-wake.md#module-header (W1-T2568). */
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  watch as fsWatch,
} from "node:fs";
import { appendFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { basename, dirname, join } from "node:path";
import { clockFromDateFn, type Clock } from "./clock.js";
import { writeAtomic, writeAtomicAsync } from "./fs-race-safe.js";
import type { ChangedHeadEntry } from "./open-prs-rest.js";
import {
  answerGithubDeliveryRequest,
  createCheckRunCompletedQueue,
  type CheckRunCompletedInfo,
  type GithubDeliveryChecks,
  type GithubDeliveryCount,
  type GithubDeliveryContext,
} from "./github-delivery-accept.js";
import type { Route } from "./service.js";

// ── (i) THE ALLOWLIST — never subscribe to or accept `*` ────────────────────────────────────

/** `pull_request` actions the sweep can act on differently — every other action is deliberately absent. */
const ALLOWLISTED_PULL_REQUEST_ACTIONS: ReadonlySet<string> = new Set([
  "opened",
  "reopened",
  "synchronize",
  "edited",
  "ready_for_review",
  "converted_to_draft",
  "closed",
]);

/** INVARIANT: true only for an `event`+`action` the sweep can act on. `check_run` counts only its
 *  terminal `completed` state; `status` has no `action` field, so presence is the whole signal;
 *  `pull_request_review` counts `submitted`, `edited`, `dismissed`; `workflow_run` counts `completed`.
 *  Why: docs/forensics/github-event-wake.md#isallowlistedgithubevent (design ii). */
export function isAllowlistedGithubEvent(event: string, action: string | undefined): boolean {
  switch (event) {
    case "pull_request":
      return action !== undefined && ALLOWLISTED_PULL_REQUEST_ACTIONS.has(action);
    case "check_run":
      return action === "completed";
    case "status":
      return true;
    case "pull_request_review":
      return action === "submitted" || action === "edited" || action === "dismissed";
    case "workflow_run":
      // W1-T14810: a completed run is when an Actions artifact can appear; requested/in_progress add none.
      return action === "completed";
    default:
      return false;
  }
}

/** Only the operator's new, non-bot comment on a `needs-human` issue wakes the sweep (W1-T4471's reply). The operator
 *  is the escalation reader's own (escalation-answers.ts operatorRefusal): a configured `operatorLogins` list, matched
 *  case-insensitively, wins; without one, the `OWNER` association. An organization's owner comments as `MEMBER`, so
 *  only the list can name them here (the reader's W1-T13223 admin read is a GitHub call this route never makes). */
export function isOwnerEscalationReply(
  event: string,
  action: string | undefined,
  body: unknown,
  operatorLogins?: readonly string[],
): boolean {
  if (event !== "issue_comment" || action !== "created") return false;
  if (typeof body !== "object" || body === null) return false;
  const { comment, issue } = body as { comment?: Record<string, unknown>; issue?: Record<string, unknown> };
  const user = comment?.user as { type?: unknown; login?: unknown } | undefined;
  if (typeof user?.type === "string" && user.type.toLowerCase() === "bot") return false;
  const login = typeof user?.login === "string" ? user.login.toLowerCase() : undefined;
  const operator = operatorLogins !== undefined
    ? login !== undefined && operatorLogins.some((l) => l.toLowerCase() === login)
    : comment?.author_association === "OWNER";
  if (!operator) return false;
  const labels = Array.isArray(issue?.labels) ? (issue!.labels as Array<{ name?: unknown }>) : [];
  return labels.some((l) => l?.name === "needs-human");
}

/** W1-T18863: the repository that an escalation's machine fields record as the asker, or undefined. The fields are the last section, so a
 *  question that quotes such a line above them does not decide. escalate.ts's escalationCodeRepository reads the same field; this one
 *  stands alone because the hook listener loads neither escalate.ts nor what it imports. */
export function escalationAskerRepository(body: unknown): string | undefined {
  const text = (body as { issue?: { body?: unknown } } | null)?.issue?.body;
  if (typeof text !== "string") return undefined;
  const fields = text.slice(Math.max(0, text.lastIndexOf("## Machine fields")));
  return /^\*\*Code-Repository:\*\*[ \t]*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[ \t]*\r?$/m.exec(fields)?.[1];
}

// ── (ii) SIGNATURE VERIFICATION — HMAC-SHA256 over the byte-identical raw body ──────────────

const SIGNATURE_HEADER_PATTERN = /^sha256=([0-9a-f]+)$/i;

/** GitHub's `X-Hub-Signature-256` check: HMAC-SHA256 of the RAW body (never the reordering-prone
 *  parsed/re-serialized JSON) under the configured secret, compared constant-time against the
 *  header's `sha256=<hex>` value. A malformed header returns `false`, never a throw.
 *  Why: docs/forensics/github-event-wake.md#verifygithubsignature (design i). */
export function verifyGithubSignature(rawBody: string, signatureHeader: string, secret: string): boolean {
  const match = SIGNATURE_HEADER_PATTERN.exec(signatureHeader.trim());
  if (!match) return false;
  const expectedHex = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const expected = Buffer.from(expectedHex, "utf8");
  const given = Buffer.from(match[1].toLowerCase(), "utf8");
  if (expected.length !== given.length) return false;
  return timingSafeEqual(expected, given);
}

function extractRepositoryFullName(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const repository = (body as Record<string, unknown>).repository;
  if (typeof repository !== "object" || repository === null) return undefined;
  const fullName = (repository as Record<string, unknown>).full_name;
  return typeof fullName === "string" ? fullName : undefined;
}

function extractAction(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const action = (body as Record<string, unknown>).action;
  return typeof action === "string" ? action : undefined;
}

function extractCheckRunField(body: unknown, field: "name" | "conclusion"): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const checkRun = (body as Record<string, unknown>).check_run;
  if (typeof checkRun !== "object" || checkRun === null) return undefined;
  const value = (checkRun as Record<string, unknown>)[field];
  return typeof value === "string" ? value : undefined;
}

function checkRunHeadIdentity(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const checkRun = (body as Record<string, unknown>).check_run;
  if (typeof checkRun !== "object" || checkRun === null) return undefined;
  const headSha = (checkRun as Record<string, unknown>).head_sha;
  if (typeof headSha !== "string") return undefined;
  const trimmed = headSha.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export type { CheckRunCompletedInfo };

function extractCheckRunCompletedInfo(body: unknown): CheckRunCompletedInfo | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const checkRun = (body as Record<string, unknown>).check_run;
  if (typeof checkRun !== "object" || checkRun === null) return undefined;
  const id = (checkRun as Record<string, unknown>).id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  const sha = checkRunHeadIdentity(body);
  const name = extractCheckRunField(body, "name")?.trim();
  const conclusion = extractCheckRunField(body, "conclusion")?.trim();
  if (!sha || !name || !conclusion) return undefined;
  const headBranch = (checkRun as Record<string, unknown>).head_branch;
  const branch = typeof headBranch === "string" && headBranch.trim() ? headBranch.trim() : undefined;
  return { id, sha, ...(branch ? { branch } : {}), name, conclusion };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

export type GithubEventWakeSemanticMode = "shadow" | "enforce";

export type GithubCheckWakeClass =
  | "actionable_failure"
  | "actionable_aggregate"
  | "successful_leaf"
  | "unknown";

export type GithubEventWakeClass = "actionable" | GithubCheckWakeClass;

export interface GithubEventWakeClassification {
  class: GithubEventWakeClass;
  actionable: boolean;
  aggregateName?: string;
}

export interface GithubEventWakeSemanticPolicy {
  mode: GithubEventWakeSemanticMode;
  aggregateCheckNames: readonly string[];
}

export const DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE: GithubEventWakeSemanticMode = "shadow";
export const DEFAULT_GITHUB_EVENT_WAKE_AGGREGATE_CHECK_NAMES = ["ci-gate", "ci"] as const;

const FAILURE_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set([
  "action_required",
  "cancelled",
  "failure",
  "startup_failure",
  "stale",
  "timed_out",
]);

const NON_ACTIONABLE_LEAF_CONCLUSIONS: ReadonlySet<string> = new Set(["neutral", "skipped", "success"]);

function normalizeCheckValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed.toLowerCase() : undefined;
}

export function classifyGithubEventWake(
  event: string,
  action: string | undefined,
  body: unknown,
  aggregateCheckNames: readonly string[],
): GithubEventWakeClassification {
  if (event !== "check_run" || action !== "completed") return { class: "actionable", actionable: true };

  const name = extractCheckRunField(body, "name")?.trim();
  const conclusion = normalizeCheckValue(extractCheckRunField(body, "conclusion"));
  if (!name || !conclusion) return { class: "unknown", actionable: true };
  if (aggregateCheckNames.includes(name)) {
    return { class: "actionable_aggregate", actionable: true, aggregateName: name };
  }
  if (FAILURE_CHECK_CONCLUSIONS.has(conclusion)) return { class: "actionable_failure", actionable: true };
  if (NON_ACTIONABLE_LEAF_CONCLUSIONS.has(conclusion)) return { class: "successful_leaf", actionable: false };
  return { class: "unknown", actionable: true };
}

export interface GithubEventWakeSemanticSummary {
  mode: GithubEventWakeSemanticMode;
  actionable_failure: number;
  actionable_aggregate: number;
  successful_leaf: number;
  unknown: number;
  aggregate_names: Record<string, number>;
  aggregate_head_shas: string[];
  aggregate_head_sha_missing: number;
  aggregate_head_sha_overflow: number;
}

const MAX_AGGREGATE_HEAD_IDENTITIES = 64;

function createGithubEventWakeSemanticCounts(
  aggregateCheckNames: readonly string[],
): GithubEventWakeSemanticSummary {
  return {
    mode: DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE,
    actionable_failure: 0,
    actionable_aggregate: 0,
    successful_leaf: 0,
    unknown: 0,
    aggregate_names: Object.fromEntries(aggregateCheckNames.map((name) => [name, 0])),
    aggregate_head_shas: [],
    aggregate_head_sha_missing: 0,
    aggregate_head_sha_overflow: 0,
  };
}

// ── (iii) DELIVERY DEDUP — bounded, so a redelivery/replay burst cannot regrow it forever ───

/** A recent-delivery dedup window (capacity: policy.ts's `githubEventWake.dedupCapacity`); FIFO eviction, so the oldest id is forgotten first. */
export interface DeliveryDedupStore {
  /** True iff `deliveryId` was already accepted. Pure: never records the candidate. */
  has(deliveryId: string): boolean;
  /** Record one successfully persisted wake, evicting the oldest id at the configured bound. */
  record(deliveryId: string): void | Promise<void>;
}

export function createDeliveryDedupStore(capacity: number, initial: ReadonlyArray<string> = []): DeliveryDedupStore {
  const order: string[] = [];
  const known = new Set<string>();
  for (const deliveryId of initial) {
    if (known.has(deliveryId)) continue;
    known.add(deliveryId);
    order.push(deliveryId);
  }
  while (order.length > capacity) {
    const evicted = order.shift();
    if (evicted !== undefined) known.delete(evicted);
  }
  return {
    has(deliveryId) {
      return known.has(deliveryId);
    },
    record(deliveryId) {
      if (known.has(deliveryId)) return;
      known.add(deliveryId);
      order.push(deliveryId);
      while (order.length > capacity) {
        const evicted = order.shift();
        if (evicted !== undefined) known.delete(evicted);
      }
    },
  };
}

/** The serve process's durable, bounded replay window — separate from the coalesced wake marker so accepted ids survive a restart. */
export function githubDeliveryDedupPath(root: string): string {
  return join(root, "state", "github-webhook-deliveries.json");
}

/** Persists the recent-delivery FIFO (mode 0600, fsync off the loop), write-before-memory and serialized so a failed
 *  write can't poison an id nor two deliveries drop each other's. HMAC is the real auth boundary; losing this costs one wake. */
export function createPersistentDeliveryDedupStore(path: string, capacity: number): DeliveryDedupStore {
  let initial: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { deliveryIds?: unknown };
    if (Array.isArray(parsed.deliveryIds)) initial = parsed.deliveryIds.filter((id): id is string => typeof id === "string");
  } catch {
    // Missing/corrupt replay state is fail-soft. The next accepted delivery replaces it.
  }
  let order = [...new Set(initial)].slice(-capacity);
  let known = new Set(order);
  let persisted: Promise<void> = Promise.resolve();
  return {
    has(deliveryId) {
      return known.has(deliveryId);
    },
    record(deliveryId) {
      const run = persisted.then(async () => {
        if (known.has(deliveryId)) return;
        const nextOrder = [...order, deliveryId].slice(-capacity);
        await writeAtomicAsync(path, JSON.stringify({ deliveryIds: nextOrder }), { mode: 0o600 });
        order = nextOrder;
        known = new Set(order);
      });
      persisted = run.catch(() => {
        // The caller's await carries this failure; the chain only has to stay usable for the next id.
      });
      return run;
    },
  };
}

// ── (iv) THE DURABLE MARKER — ack the durable intent, never the sweep ───────────────────────

/** One coalesced record of "a wake happened" — never a queue, never re-derived from GitHub. */
export interface SweepWakeMarker {
  deliveryId: string;
  event: string;
  action: string | undefined;
  repository: string;
  receivedAtIso: string;
}

/** `state/SWEEP_WAKE_REQUESTED` under `root`, a sibling of `state/STOP`/`state/PAUSE` in the
 *  shared-state directory both processes mount read-write. */
export function sweepWakeMarkerPath(root: string): string {
  return join(root, "state", "SWEEP_WAKE_REQUESTED");
}

/** W1-T14893: `SWEEP_WAKE_LAST_CLOSED`, beside the wake marker, holds the newest accepted pull_request closed
 *  delivery. Later deliveries coalesce over the wake marker but never overwrite this record. */
export function lastClosedWakePath(markerPath: string): string {
  return join(dirname(markerPath), "SWEEP_WAKE_LAST_CLOSED");
}

/** W1-T14893: a delivery that can change what is merged: a pull request that closed. */
export function isPullRequestClosedWake(record: Pick<SweepWakeMarker, "event" | "action">): boolean {
  return record.event === "pull_request" && record.action === "closed";
}

/** INVARIANT: writes `record` atomically — a same-directory temp file, then `renameSync` over the
 *  real path — so a reader never observes a torn write, and a delivery coalesces rather than queuing.
 *  Why: docs/forensics/github-event-wake.md#writesweepwakemarkeratomic (design iv). */
export function writeSweepWakeMarkerAtomic(path: string, record: SweepWakeMarker): void {
  // W1-T2899: the shared primitive; its cleanup-on-failure arm was lifted from here.
  writeAtomic(path, JSON.stringify(record));
}

export async function writeSweepWakeMarkerAtomicAsync(path: string, record: SweepWakeMarker): Promise<void> {
  await writeAtomicAsync(path, JSON.stringify(record));
}

/** W1-T14810: the last verified `workflow_run:completed` delivery for one instance. The wake marker
 *  coalesces with later deliveries and is consumed before the sweep it wakes, so the sweep's artifact
 *  listing gate reads this separate record instead (until W1-T14809's changed-heads journal lands). */
export interface WorkflowRunCompletedRecord {
  deliveryId: string;
  repository: string;
  receivedAtIso: string;
}

/** `state/WORKFLOW_RUN_COMPLETED` under `root`, beside {@link sweepWakeMarkerPath}. */
export function workflowRunCompletedPath(root: string): string {
  return join(root, "state", "WORKFLOW_RUN_COMPLETED");
}

/** `undefined` when absent or unreadable: the listing gate then waits on its freshness floor. */
export function readWorkflowRunCompleted(path: string): WorkflowRunCompletedRecord | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<WorkflowRunCompletedRecord>;
    return typeof parsed?.receivedAtIso === "string" && typeof parsed.deliveryId === "string" ? (parsed as WorkflowRunCompletedRecord) : undefined;
  } catch {
    // Absent, mid-write and corrupt read as "no delivery recorded"; the recheck floor still lists.
    return undefined;
  }
}

/**
 * BACKSTOP: a marker temp file this old belongs to a writer that was killed between its temp write and its rename.
 * A live write holds its temp for milliseconds; an hour leaves a paused or swapping writer its file.
 */
export const SWEEP_WAKE_TEMP_MAX_AGE_MS = 60 * 60_000;

/**
 * W1-T11983: removes the marker writer's own stale temp files. A write that throws already removes its temp, but a
 * process killed mid-write cannot: 51 of them sat in the core state directory on 2026-11-10, the oldest from
 * 2026-10-18, up to eleven from one killed process. Never the marker, a consumer's claim or a young temp.
 * INVARIANT: never throws; what it removed and what it could not are counted on one `github.wake.temp_swept` row.
 */
export function sweepStaleWakeMarkerTemps(
  root: string,
  now: number,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  unlink: (path: string) => void = unlinkSync,
): { removed: number; failed: number } {
  const marker = sweepWakeMarkerPath(root);
  const prefix = `${basename(marker)}.tmp-`;
  let removed = 0;
  let failed = 0;
  let firstError: string | undefined;
  const fail = (error: unknown): void => {
    failed += 1;
    firstError ??= String((error as Error)?.message ?? error);
  };
  let names: string[] = [];
  try {
    names = existsSync(dirname(marker)) ? readdirSync(dirname(marker)).filter((name) => name.startsWith(prefix)) : [];
  } catch (error) {
    // Counted, never thrown: an unreadable directory is one failure on the temp_swept row below.
    fail(error);
  }
  for (const name of names) {
    const path = join(dirname(marker), name);
    try {
      if (now - statSync(path).mtimeMs <= SWEEP_WAKE_TEMP_MAX_AGE_MS) continue;
      unlink(path);
      removed += 1;
    } catch (error) {
      // Counted, never thrown: the file stays for the next start and its reason goes on the temp_swept row below.
      fail(error);
    }
  }
  if (removed > 0 || failed > 0) log("github.wake.temp_swept", { removed, failed, ...(firstError === undefined ? {} : { error: firstError }) });
  return { removed, failed };
}

/** `undefined` on any read/parse failure (absent, mid-write, corrupt) — never throws; an
 *  unreadable marker reads exactly like an absent one. */
export function readSweepWakeMarker(path: string): SweepWakeMarker | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as SweepWakeMarker;
  } catch {
    // Fail-soft: absent, mid-write and corrupt are one outcome to every caller.
    return undefined;
  }
}

/** INVARIANT: consumes ONCE — claims the path by renaming it, then reads and deletes only that
 *  inode, so a read-then-unlink race can never erase a marker installed around the claim. */
export function consumeSweepWakeMarker(path: string): SweepWakeMarker | undefined {
  const claimedPath = `${path}.consume-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    renameSync(path, claimedPath);
  } catch {
    // Nothing to claim: absent, or a racing consumer won the rename. Both mean "no delivery".
    return undefined;
  }
  try {
    return JSON.parse(readFileSync(claimedPath, "utf8")) as SweepWakeMarker;
  } catch {
    // Unreadable or corrupt: `finally` still unlinks it, so a bad marker can't wedge later consumes.
    return undefined;
  } finally {
    try {
      unlinkSync(claimedPath);
    } catch {
      // A racing cleanup is harmless; the claimed path is never the live marker path.
    }
  }
}

/** W1-T4394: deliveries that change nothing the daemon acts on, counted until the next summary flush. */
export interface WakeCounters {
  accepted_coalesced: number;
  ignored: number;
  duplicate: number;
  config_pending: number;
  by_event: Record<string, number>;
}

export type WakeSummaryRow = { window_start: string; window_end: string } & Omit<WakeCounters, "config_pending"> & { config_pending?: number };

/** One summary row a minute: MEASURED 2026-09-23, per-delivery wake rows were 75% of core-ledger writes. */
export const WAKE_SUMMARY_FLUSH_MS = 60_000;

export function createWakeCounters(): WakeCounters {
  return { accepted_coalesced: 0, ignored: 0, duplicate: 0, config_pending: 0, by_event: {} };
}

export function countWake(counters: Omit<WakeCounters, "config_pending">, kind: GithubDeliveryCount, event?: string, action?: string): void {
  counters[kind]++;
  const key = `${event ?? "-"}/${action ?? "-"}`;
  counters.by_event[key] = (counters.by_event[key] ?? 0) + 1;
}

export function wakeSummaryRow(counters: WakeCounters, window: { start: string; end: string }): WakeSummaryRow {
  const row: WakeSummaryRow = {
    window_start: window.start,
    window_end: window.end,
    accepted_coalesced: counters.accepted_coalesced,
    ignored: counters.ignored,
    duplicate: counters.duplicate,
    by_event: { ...counters.by_event },
  };
  if (counters.config_pending > 0) row.config_pending = counters.config_pending;
  return row;
}

/** Writes the window since the last successful write each interval, then zeroes `counters`; a throwing
 *  `write` keeps every count and the window start. Unref'd; the returned stop is the shutdown flush. */
export function startWakeSummaryFlush(opts: {
  counters: WakeCounters;
  write: (window: { start: string; end: string }) => void;
  clock: Clock;
  intervalMs?: number;
}): () => void {
  let start = opts.clock.iso();
  const flush = (): void => {
    const end = opts.clock.iso();
    const { counters } = opts;
    if (counters.accepted_coalesced + counters.ignored + counters.duplicate + counters.config_pending > 0) {
      try {
        opts.write({ start, end });
      } catch (e) {
        console.error(`github.wake.summary: flush failed, counts kept for the next one (${String((e as Error)?.message ?? e)})`);
        return;
      }
      Object.assign(counters, createWakeCounters());
    }
    start = end;
  };
  const timer = setInterval(flush, opts.intervalMs ?? WAKE_SUMMARY_FLUSH_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    flush();
  };
}

// ── (iv-b) THE CHANGED-HEADS JOURNAL (W1-T14809) — which head shas a delivery named ─────────

const CHANGED_HEADS_FILE = "github-changed-heads.ndjson";
const ACKNOWLEDGED_HEADS_FILE = "github-changed-heads.acked.ndjson";
const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;
/** review.ts's REVIEW_CONTEXT, spelled here because the baked hook listener loads this module without review.ts. */
const REVIEW_STATUS_NAME = "remudero-review";

/** `state/github-changed-heads.ndjson`: one `{sha, event, received_at}` line per accepted delivery naming a head. */
export function githubChangedHeadsPath(root: string): string {
  return join(root, "state", CHANGED_HEADS_FILE);
}

/** `state/github-changed-heads.acked.ndjson`: the entries an accepted sweep's acknowledge claimed, for its read plane. */
export function githubAcknowledgedHeadsPath(root: string): string {
  return join(root, "state", ACKNOWLEDGED_HEADS_FILE);
}

/** The head sha a `check_run`, `status` or `pull_request` delivery names; `undefined` for any other event. */
export function changedHeadShaOf(event: string, body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  let sha: unknown;
  if (event === "check_run") sha = (record.check_run as Record<string, unknown> | undefined)?.head_sha;
  else if (event === "status") sha = record.sha;
  else if (event === "pull_request") sha = ((record.pull_request as Record<string, unknown> | undefined)?.head as Record<string, unknown> | undefined)?.sha;
  return typeof sha === "string" && HEAD_SHA_PATTERN.test(sha) ? sha : undefined;
}

/** One O_APPEND write of one line, so concurrent deliveries never interleave inside an entry. A failed
 *  append costs only the skip: the gate re-reads the head at `githubEventWake.headRecheckMs`. */
async function appendChangedHead(stateDir: string, event: string, body: unknown, receivedAt: Date): Promise<void> {
  const sha = changedHeadShaOf(event, body);
  if (sha === undefined) return;
  const entry: ChangedHeadEntry = { sha, event, received_at: receivedAt.toISOString() };
  try {
    await appendFile(join(stateDir, CHANGED_HEADS_FILE), `${JSON.stringify(entry)}\n`);
  } catch (error) {
    // CLAIM: collapses "journaled" and "lost" into "no delivery named this head" (stderr only, no ledger step). Safe because
    // the delivery is still accepted and its marker written, and headRecheckMs re-reads every head within one interval.
    console.error(`github.wake: changed head not journaled (${String((error as Error)?.message ?? error)})`);
  }
}

// ── (iv-c) THE POSTED PASSES (W1-T18328) — which heads a review just passed ─────────────────

const POSTED_PASSES_FILE = "github-posted-passes.ndjson";

/** `state/github-posted-passes.ndjson`: one `{sha, received_at}` line per delivery of a successful review status. */
export function githubPostedPassesPath(root: string): string {
  return join(root, "state", POSTED_PASSES_FILE);
}

/** The head a `status` delivery passes. A pending or failed review, and any other status, passes no head: the fleet posts
 *  its own pending status when it starts a review, and that must never start a merge. */
export function postedPassShaOf(event: string, body: unknown): string | undefined {
  if (event !== "status" || typeof body !== "object" || body === null) return undefined;
  const { context, state } = body as Record<string, unknown>;
  return context === REVIEW_STATUS_NAME && state === "success" ? changedHeadShaOf(event, body) : undefined;
}

/** One O_APPEND write of one line, before the ack. A lost line costs only the early merge: the sweep still finds the pass. */
async function appendPostedPass(stateDir: string, event: string, body: unknown, receivedAtIso: string): Promise<void> {
  const sha = postedPassShaOf(event, body);
  if (sha === undefined) return;
  try {
    await appendFile(join(stateDir, POSTED_PASSES_FILE), `${JSON.stringify({ sha, received_at: receivedAtIso })}\n`);
  } catch (error) {
    // CLAIM: collapses "recorded" and "lost" (stderr only, no ledger step). Safe because every sweep reads the pass itself.
    console.error(`github.wake: posted pass not recorded (${String((error as Error)?.message ?? error)})`);
  }
}

/** Takes every recorded pass, each head once. Claim by rename, so two readers never both take one. */
export function takePostedPasses(root: string): string[] {
  const claimed = claimFile(githubPostedPassesPath(root));
  if (claimed === undefined) return [];
  const heads = new Set<string>();
  try {
    for (const line of readFileSync(claimed, "utf8").split("\n")) {
      const sha = /"sha":"([0-9a-f]{40})"/.exec(line)?.[1];
      if (sha !== undefined) heads.add(sha);
    }
    unlinkSync(claimed);
  } catch (error) {
    // CLAIM: collapses "none posted" and "unreadable" (stderr only, no ledger step). Safe because every sweep reads the pass itself.
    console.error(`github.wake: posted passes unreadable (${String((error as Error)?.message ?? error)})`);
  }
  return [...heads];
}

/** Calls `onPass` for each head a posted review passes, from now until `close`. A pass recorded before this start, or by a
 *  delivery whose file event was lost, is taken with the next one or found by the sweep. */
export function watchPostedPasses(
  root: string,
  onPass: (headSha: string) => void,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  watch: typeof fsWatch = fsWatch,
): { close(): void } {
  const take = (): void => { for (const head of takePostedPasses(root)) onPass(head); };
  const failed = (error: unknown): void => log("github.wake.watch_failed", { file: POSTED_PASSES_FILE, error: String((error as Error)?.message ?? error) });
  try {
    const dir = dirname(githubPostedPassesPath(root));
    mkdirSync(dir, { recursive: true });
    const watcher = watch(dir, (_eventType, filename) => { if (filename === POSTED_PASSES_FILE) take(); });
    watcher.on("error", failed);
    take();
    return { close: () => watcher.close() };
  } catch (error) {
    // Logged by `failed`; without a watcher the sweep still finds each pass, as before this file existed.
    failed(error);
    return { close: () => {} };
  }
}

function claimFile(path: string): string | undefined {
  const claimed = `${path}.consume-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    renameSync(path, claimed);
    return claimed;
  } catch {
    // Nothing to claim: absent, or a racing consumer won the rename. Both mean "no entries".
    return undefined;
  }
}

/** Moves the live journal into the acknowledged file, claim-by-rename, so an entry appended during the
 *  move stays in the live journal for the next acknowledge. A held daemon never acknowledges, so never loses one. */
export function acknowledgeChangedHeads(root: string): void {
  const claimed = claimFile(githubChangedHeadsPath(root));
  if (claimed === undefined) return;
  try {
    appendFileSync(githubAcknowledgedHeadsPath(root), readFileSync(claimed));
    unlinkSync(claimed);
  } catch (error) {
    // CLAIM: collapses "acknowledged" and "stranded" into "no delivery named these heads" (stderr only, no ledger step). Safe
    // because the claimed file stays beside the journal, and headRecheckMs re-reads every head it named within one interval.
    console.error(`github.wake: changed heads not acknowledged (${String((error as Error)?.message ?? error)})`);
  }
}

function parseChangedHeads(text: string): ChangedHeadEntry[] {
  const entries: ChangedHeadEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Partial<ChangedHeadEntry>;
      if (typeof parsed.sha === "string" && typeof parsed.event === "string" && typeof parsed.received_at === "string") {
        entries.push({ sha: parsed.sha, event: parsed.event, received_at: parsed.received_at });
      }
    } catch {
      // A torn or corrupt line names no head; the recheck interval covers whatever it held.
      continue;
    }
  }
  return entries;
}

function readChangedHeads(path: string): ChangedHeadEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    // CLAIM: collapses "named" and "unreadable" into "no heads named" (stderr only, no ledger step). Safe because an
    // unreadable journal names no head a read can trust, and headRecheckMs re-reads every head within one interval.
    console.error(`github.wake: changed heads unreadable (${String((error as Error)?.message ?? error)})`);
    return [];
  }
  return parseChangedHeads(text);
}

/**
 * Every head-read gate's look at the changed heads, before it reads: the acknowledged entries AND the live journal.
 * NON-DESTRUCTIVE: a standby daemon's pre-lock tick read, the active daemon's read plane and its light-pass reads each
 * keep their own gate, so a take by one would leave another serving a named head's old rollup until headRecheckMs
 * (fleet review of #21033). Each gate applies an entry once; only the drain-lock holder prunes
 * ({@link pruneAcknowledgedChangedHeads}). Both files are read because the daemon produces the tick read an accepted
 * sweep consumes BEFORE `runGatedSweep` acknowledges (daemon.ts).
 */
export function peekChangedHeads(root: string): ChangedHeadEntry[] {
  return [...readChangedHeads(githubAcknowledgedHeadsPath(root)), ...readChangedHeads(githubChangedHeadsPath(root))];
}

/**
 * The drain-lock holder's prune of acknowledged entries received before `keepFromMs` (now - headRecheckMs): any kept
 * read older than such an entry has already aged out, and any newer one reflects it, so no gate needs it. Claim, keep
 * the recent lines, append them back: an acknowledge appending meanwhile loses nothing.
 */
export function pruneAcknowledgedChangedHeads(
  root: string,
  keepFromMs: number,
  append: (path: string, data: string) => void = appendFileSync,
): void {
  const path = githubAcknowledgedHeadsPath(root);
  const claimed = claimFile(path);
  if (claimed === undefined) return;
  const recent = readChangedHeads(claimed).filter((entry) => !(Date.parse(entry.received_at) < keepFromMs));
  rmSync(claimed, { force: true, recursive: true });
  if (recent.length === 0) return;
  try {
    append(path, recent.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  } catch (error) {
    // CLAIM: collapses "kept" and "dropped" for the recent entries (stderr only, no ledger step). Safe because a gate
    // that misses a dropped entry serves that head's kept rollup at most headRecheckMs, then re-reads it.
    console.error(`github.wake: acknowledged heads not pruned (${String((error as Error)?.message ?? error)})`);
  }
}

// ── (v) THE ROUTE — the self-authenticated POST /v1/hooks/github ───────────────────────────

/** Bytes, bounded BEFORE buffering, never after. 1 MiB is far above any real delivery — a
 *  BACKSTOP against an abnormal body, not a pacing limit on ordinary traffic.
 *  Why: docs/forensics/github-event-wake.md#default_github_webhook_max_body_bytes (W1-T1266). */
export const DEFAULT_GITHUB_WEBHOOK_MAX_BODY_BYTES = 1024 * 1024;

export interface GithubEventWakeOptions {
  /** The configured webhook secret. `undefined` ships dark: every request gets a named 503, never a 404. */
  secret: string | undefined;
  /** This daemon's own `owner/repo` — another repository's payload is refused, never silently ignored. */
  repository: string;
  semanticCheckMode?: GithubEventWakeSemanticMode;
  aggregateCheckNames?: readonly string[];
  /** config.json's operatorGithubLogins: whose escalation reply wakes ({@link isOwnerEscalationReply}). A function is
   *  read per escalation-reply delivery, so a list the daemon republishes needs no serve restart (W1-T15280). */
  operatorGithubLogins?: OperatorLoginsSource;
  /** Where {@link writeSweepWakeMarkerAtomic} persists the coalesced wake; see {@link sweepWakeMarkerPath}. */
  markerPath: string;
  /**
   * The marker path of the daemon that owns `repository` (`owner/name`), or `undefined` when no live daemon does.
   * Called per delivery, so an instance onboarded after the route was built is resolved with no restart.
   * When set it replaces the single `repository` + `markerPath` pair: an unresolved repository answers
   * 202 `unmanaged_repository` and writes nothing. Absent, only `repository` is accepted, as before.
   */
  resolveMarkerPath?: (repository: string) => string | undefined;
  /** Bounded recent-delivery dedup — see {@link createDeliveryDedupStore}. */
  dedup: DeliveryDedupStore;
  maxBodyBytes?: number;
  now?: () => Date;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** Injectable ONLY for a test — production always gets {@link writeSweepWakeMarkerAtomic}. */
  writeMarker?: ((path: string, record: SweepWakeMarker) => void) | ((path: string, record: SweepWakeMarker) => Promise<void>);
  /** When set, a delivery that arms no marker, an ignored one and a duplicate are counted here, not logged. */
  counters?: Omit<WakeCounters, "config_pending">;
  /** Receives verified, allowlisted and deduplicated `check_run:completed` deliveries. */
  onCheckRunCompleted?: (info: CheckRunCompletedInfo) => void | Promise<void>;
}

/**
 * `POST /v1/hooks/github`: validates, then writes/coalesces ONE durable marker. Never calls
 * GitHub, runs a sweep, or touches the merge hold — {@link wireSweepWakeToDaemon} is the only
 * consumer, through the same gated sweep the timer already uses.
 * INVARIANT: checks run signature, then repository identity, then delivery id (dedup) last, so
 * nothing earlier can be skipped by a duplicate-racing caller: no secret (503) -> body too large
 * (413) -> bad signature (401) -> invalid JSON (400) -> wrong repository (403) -> unlisted
 * event/action (202 ignored, a 2xx so GitHub never retries it, nothing written) -> missing
 * delivery id (400) -> duplicate id (202, nothing re-written) -> accepted (202).
 * Why: docs/forensics/github-event-wake.md#creategithubeventwakehandler (design i, ii, iii, vii). */
export function createGitHubEventWakeHandler(opts: GithubEventWakeOptions): Route {
  const log = opts.log ?? (() => {});
  const checks = githubDeliveryChecks(opts.aggregateCheckNames, opts.semanticCheckMode, opts.operatorGithubLogins);
  const counters = opts.counters;
  const deps: Omit<GithubDeliveryContext, "secret"> = {
    repository: opts.repository,
    markerPath: opts.markerPath,
    resolveMarkerPath: opts.resolveMarkerPath,
    dedup: opts.dedup,
    semanticCheckMode: opts.semanticCheckMode ?? DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE,
    maxBodyBytes: opts.maxBodyBytes ?? DEFAULT_GITHUB_WEBHOOK_MAX_BODY_BYTES,
    checks,
    writeMarker: opts.writeMarker ?? writeSweepWakeMarkerAtomicAsync,
    clock: clockFromDateFn(opts.now),
    log,
    surface: "route",
    ...(counters ? { count: (kind: GithubDeliveryCount, event: string | undefined, action: string | undefined) => countWake(counters, kind, event, action) } : {}),
  };
  const onCheckRunCompleted = opts.onCheckRunCompleted;
  const notify = onCheckRunCompleted ? createCheckRunCompletedQueue(onCheckRunCompleted, log) : undefined;

  return {
    method: "POST",
    path: "/v1/hooks/github",
    scope: "write",
    // W1-T404: declared for `assertWriteTiersComplete` though `selfAuthenticated` means `enforceWriteTiers` never
    // consults it — this route writes only a "recheck GitHub" marker, the LOW tier `POST /v1/confirm` (serve.ts) claims.
    tier: "low",
    // W1-T2568 (design i): GitHub's HMAC replaces the bearer token for this one route (service.ts's Route.selfAuthenticated).
    selfAuthenticated: true,
    // W1-T14986: the fast path is acceptGithubDelivery's (github-delivery-accept.ts), shared with the hook listener.
    handler: async (req, res) => {
      const answer = await answerGithubDeliveryRequest(req, { ...deps, secret: opts.secret });
      sendJson(res, answer.status, answer.body);
      if (answer.followUp && notify) notify(answer.followUp.checkRunCompleted);
    },
  };
}

/** The operator logins a surface wakes for: a fixed list (the hook listener's pushed config), or a read made at
 *  decision time (serve's route, whose fallback is the daemon's published list; W1-T15280). */
export type OperatorLoginsSource = readonly string[] | (() => readonly string[] | undefined);

/**
 * W1-T14986: the checks {@link acceptGithubDelivery} runs, with one surface's semantic counts held inside, so the
 * route and the hook listener run the same allowlist, HMAC and classification.
 */
export function githubDeliveryChecks(
  aggregateCheckNamesOption?: readonly string[],
  semanticCheckModeOption?: GithubEventWakeSemanticMode,
  operatorLogins?: OperatorLoginsSource,
): GithubDeliveryChecks {
  const operatorLoginsNow = typeof operatorLogins === "function" ? operatorLogins : () => operatorLogins;
  const semanticCheckMode = semanticCheckModeOption ?? DEFAULT_GITHUB_EVENT_WAKE_SEMANTIC_MODE;
  const aggregateCheckNames = aggregateCheckNamesOption ?? DEFAULT_GITHUB_EVENT_WAKE_AGGREGATE_CHECK_NAMES;
  let semanticCounts = createGithubEventWakeSemanticCounts(aggregateCheckNames);

  const recordClassification = (classification: GithubEventWakeClassification, body: unknown) => {
    semanticCounts.mode = semanticCheckMode;
    if (classification.class === "actionable_failure") semanticCounts.actionable_failure++;
    if (classification.class === "actionable_aggregate") {
      semanticCounts.actionable_aggregate++;
      if (classification.aggregateName !== undefined) {
        semanticCounts.aggregate_names[classification.aggregateName] =
          (semanticCounts.aggregate_names[classification.aggregateName] ?? 0) + 1;
      }
      const headSha = checkRunHeadIdentity(body);
      if (headSha === undefined) {
        semanticCounts.aggregate_head_sha_missing++;
      } else if (semanticCounts.aggregate_head_shas.includes(headSha)) {
      } else if (semanticCounts.aggregate_head_shas.length < MAX_AGGREGATE_HEAD_IDENTITIES) {
        semanticCounts.aggregate_head_shas.push(headSha);
      } else {
        semanticCounts.aggregate_head_sha_overflow++;
      }
    }
    if (classification.class === "successful_leaf") semanticCounts.successful_leaf++;
    if (classification.class === "unknown") semanticCounts.unknown++;
  };

  const flushSemanticSummary = (): GithubEventWakeSemanticSummary | undefined => {
    const total =
      semanticCounts.actionable_failure +
      semanticCounts.actionable_aggregate +
      semanticCounts.successful_leaf +
      semanticCounts.unknown;
    if (total === 0) return undefined;
    const summary = semanticCounts;
    semanticCounts = createGithubEventWakeSemanticCounts(aggregateCheckNames);
    return summary;
  };

  return {
    verifySignature: verifyGithubSignature,
    repositoryOf: extractRepositoryFullName,
    actionOf: extractAction,
    // Only a created issue_comment can be an escalation reply, so no other delivery pays for the logins read.
    wakes: (event, action, body) => isAllowlistedGithubEvent(event, action)
      || (event === "issue_comment" && action === "created" && isOwnerEscalationReply(event, action, body, operatorLoginsNow())),
    answeredRepository: (event, action, body) =>
      event === "issue_comment" && isOwnerEscalationReply(event, action, body, operatorLoginsNow()) ? escalationAskerRepository(body) : undefined,
    classify: (event, action, body) => {
      const classification = classifyGithubEventWake(event, action, body, aggregateCheckNames);
      recordClassification(classification, body);
      return classification.actionable;
    },
    semanticSummary: flushSemanticSummary,
    checkRunCompleted: extractCheckRunCompletedInfo,
    markerPending: (path) => readSweepWakeMarker(path) !== undefined,
    // W1-T14809: the head this delivery names, journaled beside the marker before the 202.
    journalChangedHead: async (markerPath, event, body, receivedAtIso) => {
      await appendChangedHead(dirname(markerPath), event, body, new Date(receivedAtIso));
      await appendPostedPass(dirname(markerPath), event, body, receivedAtIso); // W1-T18328: after the head it names
    },
    // W1-T14893: keep the latest accepted closed pull request alongside the coalesced wake marker.
    closedPullRequestWakePath: (markerPath, record) =>
      isPullRequestClosedWake(record) ? lastClosedWakePath(markerPath) : undefined,
    // W1-T14810: the run's own record beside the marker, so the sweep the marker wakes already sees the run.
    writeWorkflowRunCompleted: (markerPath, record) =>
      writeAtomicAsync(join(dirname(markerPath), basename(workflowRunCompletedPath(""))), JSON.stringify(record satisfies WorkflowRunCompletedRecord)),
  };
}

// ── (vi) THE DAEMON-SIDE WAKE — interrupts the SAME loop, changes nothing else ──────────────

/** The pure, fs-free core of the daemon-side wake. `wake()` marks a wake pending; `sleep`
 *  resolves the moment one is pending, immediately if one already was, while still retaining the
 *  real timeout — `pollIntervalMs` recovery is only ever shortened, never removed.
 *  Why: docs/forensics/github-event-wake.md#sweepwakesignal (design v, vi). */
export interface SweepWakeSignal {
  wake(): void;
  /** Clear an already-observed wake immediately before the top-level loop runs its full sweep. */
  acknowledge(): void;
  /** Distinguishes an event edge from ordinary timer expiry, so in-flight work bypasses only the full-sweep cadence. */
  sleep(ms: number): Promise<"wake" | "timeout">;
  close(): void;
}

export interface SweepWakeTimerDeps {
  setTimer(callback: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realSweepWakeTimers: SweepWakeTimerDeps = {
  setTimer: (callback, ms) => setTimeout(callback, ms),
  clearTimer: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export function createSweepWakeSignal(
  initiallyPending: boolean = false,
  timers: SweepWakeTimerDeps = realSweepWakeTimers,
): SweepWakeSignal {
  let pending = initiallyPending;
  type ActiveWait = { timer?: unknown; resolve: (result: "wake" | "timeout") => void };
  const activeWaits: ActiveWait[] = [];
  const finishActiveWait = (active: ActiveWait, result: "wake" | "timeout") => {
    const index = activeWaits.indexOf(active);
    if (index < 0) return;
    activeWaits.splice(index, 1);
    if (active.timer !== undefined) timers.clearTimer(active.timer);
    active.resolve(result);
  };
  return {
    wake() {
      pending = true;
      const active = activeWaits[0];
      if (active) {
        pending = false;
        finishActiveWait(active, "wake");
      }
    },
    acknowledge() {
      pending = false;
    },
    sleep(ms) {
      if (pending) {
        pending = false;
        return Promise.resolve("wake");
      }
      return new Promise<"wake" | "timeout">((resolve) => {
        const active: ActiveWait = { resolve };
        activeWaits.push(active);
        active.timer = timers.setTimer(() => finishActiveWait(active, "timeout"), ms);
      });
    },
    close() {
      pending = false;
      for (const active of [...activeWaits]) finishActiveWait(active, "timeout");
    },
  };
}

/** The impure half: turns a marker-file write into a {@link SweepWakeSignal.wake} call. Watches
 *  the marker's PARENT directory so this process's own consuming unlink never causes a spurious wake.
 *  INVARIANT: fails soft — a watch error is logged once and degrades to a no-op watcher, so the
 *  daemon keeps polling on `pollIntervalMs` rather than crashing or retrying.
 *  Why: docs/forensics/github-event-wake.md#watchsweepwakemarker (design vi). */
export function watchSweepWakeMarker(
  root: string,
  signal: SweepWakeSignal,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  watch: typeof fsWatch = fsWatch,
): { close(): void } {
  const path = sweepWakeMarkerPath(root);
  const dir = dirname(path);
  const targetName = basename(path);
  try {
    mkdirSync(dir, { recursive: true });
    const watcher = watch(dir, (_eventType, filename) => {
      if (filename !== targetName) return;
      if (existsSync(path)) signal.wake();
    });
    let failureLogged = false;
    watcher.on("error", (e) => {
      if (failureLogged) return;
      failureLogged = true;
      log("github.wake.watch_failed", { error: String((e as Error)?.message ?? e) });
    });
    return { close: () => watcher.close() };
  } catch (e) {
    log("github.wake.watch_failed", { error: String((e as Error)?.message ?? e) });
    return { close: () => {} };
  }
}

/** What `wireSweepWakeToDaemon` hands `daemonCommand`: a drop-in `DaemonDeps.sleep` replacement plus the one cleanup hook shutdown must call. */
export interface SweepWakeWiring {
  sleep: (ms: number) => Promise<"wake" | "timeout">;
  /** Consume the durable marker and clear its in-memory signal immediately before a full sweep. */
  acknowledge(): void;
  /** MUST be called on every daemon shutdown path, so the `fs.watch` watcher never keeps the process alive after a stop. */
  close(): void;
  /** W1-T17475 — an in-process wake with no GitHub delivery behind it (a handed-off head's proceeding risk judgment).
   *  It ends the current sleep as a delivery does; with no sleep waiting (a pass running) it is the signal's one
   *  pending level, so the next sleep ends at once and the pass that acknowledges it claims it. */
  wakeLocal?(): void;
}

/** W1-T2741: daemon-side scheduling policy and clock seams for high-fanout event settlement. */
export interface SweepWakeWireOptions {
  /** Trailing-edge quiet period for `check_run:completed`/`status`; zero keeps the immediate-wake behavior. */
  checkSettleMs?: number;
  /** One injected timer family owns both the ordinary poll race and the settle clock. */
  timers?: SweepWakeTimerDeps;
  /** Wall clock, used only to avoid re-waiting a full settle period for a boot-pending marker. */
  now?: () => number;
  /** W1-T2787: observes default-branch health when a check/status burst settles; a callback failure is swallowed, never suppressing the wake. */
  onCheckBurstSettled?: () => void;
}

/** High-fanout settlement events. Structural PR/review transitions are deliberately absent. */
export function isHighFanoutGithubWake(record: Pick<SweepWakeMarker, "event" | "action">): boolean {
  return (record.event === "check_run" && record.action === "completed") || record.event === "status";
}

/** Composes the marker primitives, {@link createSweepWakeSignal} and {@link watchSweepWakeMarker}
 *  into the `{ sleep, close }` pair `daemonCommand` swaps in for its own `sleep` — the entire
 *  production wiring on the daemon side.
 *  INVARIANT: the marker is read but not consumed here — `runDaemon` checks STOP/PAUSE before
 *  {@link SweepWakeWiring.acknowledge}, so a held daemon can never erase an unreconciled wake.
 *  Why: docs/forensics/github-event-wake.md#wiresweepwaketodaemon (design v). */
export function wireSweepWakeToDaemon(
  root: string,
  log: (step: string, extra?: Record<string, unknown>) => void = () => {},
  watch: typeof fsWatch = fsWatch,
  options: SweepWakeWireOptions = {},
): SweepWakeWiring {
  const path = sweepWakeMarkerPath(root);
  const bootRecord = readSweepWakeMarker(path);
  if (bootRecord) {
    log("github.wake.boot_pending", {
      delivery_id: bootRecord.deliveryId,
      event: bootRecord.event,
      action: bootRecord.action,
    });
  }
  const timers = options.timers ?? realSweepWakeTimers;
  const now = options.now ?? Date.now;
  sweepStaleWakeMarkerTemps(root, now(), log);
  const checkSettleMs = options.checkSettleMs ?? 0;
  const signal = createSweepWakeSignal(false, timers);
  let checkSettleTimer: unknown | undefined;
  let coalescedCheckEdges = 0;

  /** Finishes one bounded check/status burst. `wake=false` means an already-accepted sweep owns the durable level. */
  const finishCheckBurst = (wake: boolean) => {
    if (checkSettleTimer !== undefined) timers.clearTimer(checkSettleTimer);
    checkSettleTimer = undefined;
    if (coalescedCheckEdges > 0) {
      const settledEdges = coalescedCheckEdges;
      log("github.wake.check_settled", {
        event_class: "check/status",
        coalesced_edges: settledEdges,
        settle_ms: checkSettleMs,
      });
      coalescedCheckEdges = 0;
      try {
        options.onCheckBurstSettled?.();
      } catch (error) {
        log("github.wake.check_settle_callback_failed", {
          error: String((error as Error)?.message ?? error),
        });
      }
    }
    if (wake) signal.wake();
  };

  const scheduleRecord = (record: SweepWakeMarker, fromBoot: boolean = false) => {
    if (!isHighFanoutGithubWake(record) || checkSettleMs <= 0) {
      // A structural transition never waits behind an older check burst.
      finishCheckBurst(false);
      signal.wake();
      return;
    }
    coalescedCheckEdges++;
    if (checkSettleTimer !== undefined) timers.clearTimer(checkSettleTimer);
    const receivedAtMs = Date.parse(record.receivedAtIso);
    const observedAgeMs = fromBoot && Number.isFinite(receivedAtMs) ? Math.max(0, now() - receivedAtMs) : 0;
    const remainingMs = Math.max(0, checkSettleMs - observedAgeMs);
    if (remainingMs === 0) {
      finishCheckBurst(true);
      return;
    }
    checkSettleTimer = timers.setTimer(() => {
      checkSettleTimer = undefined;
      finishCheckBurst(true);
    }, remainingMs);
  };
  // W1-T2656: the durable level already turned into an in-memory edge, so re-reading it before every sleep can't busy-loop.
  let observedDeliveryId = bootRecord?.deliveryId;
  const wakeForCurrentMarker = () => {
    const record = readSweepWakeMarker(path);
    if (!record || record.deliveryId === observedDeliveryId) return;
    observedDeliveryId = record.deliveryId;
    scheduleRecord(record);
  };
  const watcherSignal: SweepWakeSignal = {
    wake: wakeForCurrentMarker,
    acknowledge: signal.acknowledge,
    sleep: signal.sleep,
    close: signal.close,
  };
  const watcher = watchSweepWakeMarker(root, watcherSignal, log, watch);
  if (bootRecord) scheduleRecord(bootRecord, true);
  // Closes the consume-to-watch race: a delivery may land after the boot claim but before fs.watch is armed.
  wakeForCurrentMarker();
  const sleep = (ms: number) => {
    // `fs.watch` is only an acceleration edge; re-read the durable level before every poll wait so a dropped notification can't strand a marker.
    wakeForCurrentMarker();
    return signal.sleep(ms);
  };
  return {
    sleep,
    wakeLocal: () => signal.wake(),
    acknowledge: () => {
      // `runDaemon` calls this only after STOP/PAUSE and the sweep gate accept a pass.
      signal.acknowledge();
      // An accepted sweep owns the same reconciliation, so retire and report the collapsed burst.
      finishCheckBurst(false);
      consumeSweepWakeMarker(path);
      // W1-T14809: the same accepted pass claims the changed heads its read plane will consult.
      acknowledgeChangedHeads(root);
      const stillPending = readSweepWakeMarker(path);
      observedDeliveryId = stillPending?.deliveryId;
      if (stillPending) scheduleRecord(stillPending);
    },
    close: () => {
      if (checkSettleTimer !== undefined) timers.clearTimer(checkSettleTimer);
      checkSettleTimer = undefined;
      coalescedCheckEdges = 0;
      watcher.close();
      signal.close();
    },
  };
}

// ── (vii) ENV-VAR RESOLUTION — ships dark until an operator configures a secret ─────────────

export const GITHUB_WEBHOOK_SECRET_FILE_ENV = "RMD_GITHUB_WEBHOOK_SECRET_FILE";

/** `explicit ?? env[RMD_GITHUB_WEBHOOK_SECRET_FILE]`. `undefined` is the shipped-dark default. */
export function resolveGithubWebhookSecretFilePath(
  explicit: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return explicit ?? env[GITHUB_WEBHOOK_SECRET_FILE_ENV];
}

/** INVARIANT: reports only presence/absence of the secret, never its content. Returns the file's
 *  trimmed content or `undefined` on any read failure. Never throws, never logs the content.
 *  Why: docs/forensics/github-event-wake.md#readgithubwebhooksecret (design vii). */
export function readGithubWebhookSecret(secretFilePath: string | undefined): string | undefined {
  if (!secretFilePath) return undefined;
  try {
    const content = readFileSync(secretFilePath, "utf8").trim();
    return content.length > 0 ? content : undefined;
  } catch {
    // Absent, unreadable and permission-denied collapse to one answer: only presence is observable.
    return undefined;
  }
}
