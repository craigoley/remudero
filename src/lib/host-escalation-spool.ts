import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Clock } from "./clock.js";
import { escalateAsync, issueGatewayRepository, issueGatewayUnfiled, issueUrlRepository, renderIssueBody, type AsyncIssueGateway, type Escalation } from "./escalate.js";
import { appendLedger } from "./ledger.js";
import { LEDGER_FILENAME } from "./ledger-path.js";

/**
 * 2026-10-10/11 -- HOST-SIDE ALERTS WENT NOWHERE. The Azure host's service user has no GitHub
 * credential (`gh auth status`: not logged in), so every escalation raised OUTSIDE the daemon
 * containers -- `rmd deploy-run`'s refusal issue, the `rmd live-edits` restore notice -- either died
 * on an unreadable dedup read or was never attempted. Core sat stuck about six hours and no human
 * was told. The daemon, which mints the fleet App's installation token, can post; the host cannot.
 *
 * THE SPOOL CARRIES THE ALERT ACROSS THAT BOUNDARY. A host-side producer that cannot post writes the
 * escalation (or the close/comment it owes an open issue) to `<state>/escalation-spool/<key>.json`,
 * the state dir both sides share: the host's `$STATE_DIR/state` is the container's
 * `/home/node/Remudero/state`. The daemon drains it on every freshness read and posts through the
 * same `escalate` transport and dedup as its own issues. One file per key, so a condition re-raised
 * every tick is one entry with a count, never a queue of copies. When the daemon cannot drain it,
 * `scripts/fleet-heartbeat.sh` publishes the undrained entries and the off-host heartbeat watch
 * raises them. No new credential lands on the host.
 *
 * 2026-10-15 (W1-T9625): THE ONE ALERT THE DAEMON CANNOT CARRY IS ITS OWN DEATH. A crash-loop
 * escalation raised while the daemon's container is down is posted by `rmd host-alert` itself, with
 * the credential the host already holds (launcher-host-alerts.ts), and recorded here as delivered
 * (recordHostDeliveredEscalation) so this drain never posts it twice.
 */
export const ESCALATION_SPOOL_DIRNAME = "escalation-spool";
/** The daemon's last drain pass: ISO start time on line 1. Plain text, so bash can read it. */
export const ESCALATION_SPOOL_DRAIN_PASS = ".drain-pass";
const DELIVERED_DIRNAME = "delivered";
const WITHDRAWAL_DIRNAME = "escalation-withdrawals";
/** Not `.json`: the drain and the heartbeat count every `.json` file in the spool as an entry. */
const NOT_FILED_SUFFIX = ".not-filed";
const WITHDRAWN_SUFFIX = ".withdrawn";
/** The source of the memory budget's alert. The host's daemons share that memory, so several often raise it together. */
export const HOST_MEMORY_ALERT_SOURCE = "memory-budget";
/** W1-T18954: a condition that returns within a week of its close is the same page again, not a new one. */
export const REOPEN_WITHIN_MS = 7 * 24 * 3_600_000;
const HEADLINE_CHARS = 240;
/** The close of an issue whose condition ended before GitHub had taken it. */
const ENDED_WHILE_POSTED = "The condition ended while this alert was being posted.";

export const HOST_ESCALATION_STEPS = {
  spooled: "host_escalation.spooled",
  delivered: "host_escalation.delivered",
  drainFailed: "host_escalation.drain_failed",
  withdrawn: "host_escalation.withdrawn",
} as const;

export type SpoolActionKind = "close" | "comment";

interface SpoolEntryBase {
  v: 1;
  key: string;
  /** The host-side producer, e.g. `deploy-run` or `live-edits`. */
  source: string;
  host: string;
  firstAt: string;
  lastAt: string;
  count: number;
  /** Distinguishes observations even when a condition clears and returns within one clock tick. */
  observationId?: string;
  /** One line, no quotes or backslashes, so the heartbeat's grep can publish it verbatim. */
  headline: string;
  /** Why the producer spooled rather than posted, when it tried. */
  directError?: string;
}
export type SpoolEntry =
  | (SpoolEntryBase & { kind: "escalate"; escalation: Escalation })
  | (SpoolEntryBase & { kind: SpoolActionKind; url: string; body: string });

export interface SpoolMeta {
  source: string;
  host: string;
  clock: Clock;
  directError?: string;
}

export function escalationSpoolDir(stateDir: string): string {
  return join(stateDir, ESCALATION_SPOOL_DIRNAME);
}

function digest(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);
}

/** Stable per condition: `escalate` dedups on the same task id and title, so the spool does too. */
export function escalationSpoolKey(e: Pick<Escalation, "taskId" | "summary">): string {
  return `escalate-${digest(e.taskId, e.summary)}`;
}

function actionKey(kind: SpoolActionKind, url: string, body: string): string {
  return kind === "close" ? `close-${digest(url)}` : `comment-${digest(url, body)}`;
}

function withdrawalName(entry: SpoolEntryBase): string {
  return `${entry.key}.${digest(entry.lastAt, String(entry.count), entry.observationId ?? "")}${WITHDRAWN_SUFFIX}`;
}

function withdrawalDir(stateDir: string): string {
  return join(stateDir, WITHDRAWAL_DIRNAME);
}

function sameObservation(current: SpoolEntryBase, posted: SpoolEntryBase): boolean {
  return current.lastAt === posted.lastAt && current.count === posted.count && current.observationId === posted.observationId;
}

function headline(source: string, text: string): string {
  return `${source}: ${text}`.replace(/["\\\s]+/g, " ").trim().slice(0, HEADLINE_CHARS);
}

function readJson<T>(path: string, requireReadable = false): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    if (requireReadable && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined; // absent; a torn write cannot exist (every write is a rename)
  }
}

/** Written whole and renamed into place: the other side never reads a half-written entry. */
function writeAtomic(path: string, body: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  writeFileSync(tmp, body, { flush: true });
  renameSync(tmp, path);
}

function ledger(stateDir: string, taskId: string, step: string, extra: Record<string, unknown>): void {
  appendLedger(join(stateDir, LEDGER_FILENAME), { run_id: "HOST-ESCALATION", task_id: taskId, step, ...extra });
}

function upsert(stateDir: string, next: SpoolEntry, taskId: string): void {
  const dir = escalationSpoolDir(stateDir);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${next.key}.json`);
  const prior = readJson<SpoolEntry>(path);
  const directError = next.directError ?? prior?.directError;
  const entry = prior ? { ...next, firstAt: prior.firstAt, count: prior.count + 1, ...(directError ? { directError } : {}) } : next;
  writeAtomic(path, `${JSON.stringify(entry)}\n`);
  if (!prior) ledger(stateDir, taskId, HOST_ESCALATION_STEPS.spooled, { key: next.key, kind: next.kind, source: next.source, direct_error: next.directError ?? null });
}

function base(key: string, meta: SpoolMeta, text: string): SpoolEntryBase {
  const now = meta.clock.iso();
  return {
    v: 1, key, source: meta.source, host: meta.host, firstAt: now, lastAt: now, count: 1, headline: headline(meta.source, text),
    ...(meta.directError ? { directError: meta.directError } : {}),
  };
}

interface Delivered {
  url?: string;
  /** Digest of the delivered detail: the same detail again has nothing new to tell the issue. */
  detail?: string;
  /** W1-T18954: when the daemon closed that issue. A closed record names no live issue, only the page to reopen. */
  closedAt?: string;
}

function deliveredRecord(stateDir: string, e: Pick<Escalation, "taskId" | "summary">, requireReadable = false): Delivered {
  return readJson<Delivered>(join(escalationSpoolDir(stateDir), DELIVERED_DIRNAME, `${escalationSpoolKey(e)}.json`), requireReadable) ?? {};
}

/** The delivered record while its issue is open. */
function delivered(stateDir: string, e: Pick<Escalation, "taskId" | "summary">, requireReadable = false): Delivered {
  const record = deliveredRecord(stateDir, e, requireReadable);
  return record.closedAt === undefined ? record : {};
}

/** The page the daemon closed for this condition within {@link REOPEN_WITHIN_MS}. */
function recentlyClosedPage(stateDir: string, e: Pick<Escalation, "taskId" | "summary">, nowMs: number): string | undefined {
  const { url, closedAt } = deliveredRecord(stateDir, e);
  return closedAt !== undefined && nowMs - Date.parse(closedAt) <= REOPEN_WITHIN_MS ? url : undefined;
}

/** The issue the daemon opened for this condition, once it has: `""` while it is still spooled. */
export function deliveredEscalationUrl(stateDir: string, e: Pick<Escalation, "taskId" | "summary">): string {
  return delivered(stateDir, e).url ?? "";
}

/**
 * Queue one escalation for the daemon to post, unless the daemon already delivered this exact text.
 * A changed detail is a new observation, so it is (re)spooled and lands as a comment through
 * `escalate`'s dedup. Returns the issue URL once the daemon has delivered this condition, so a caller
 * that tracks its issue (the deploy refusal streak, the ladder) learns it on its next pass.
 */
export function spoolEscalation(stateDir: string, e: Escalation, meta: SpoolMeta): string {
  const prior = delivered(stateDir, e);
  if (prior.url && prior.detail === digest(e.detail)) return prior.url;
  upsert(stateDir, { ...base(escalationSpoolKey(e), meta, e.summary), kind: "escalate", observationId: randomUUID(), escalation: e }, e.taskId);
  return prior.url ?? "";
}

/**
 * The memory budget's starvation alert (host-memory-admission.ts, OPERATOR RULING 2026-10-19 (3)) as a sink run-task
 * installs: spooled for the daemon's drain under the state root's own state directory, which it never creates.
 */
export function spoolingStarvationAlert(meta: Omit<SpoolMeta, "directError">): (root: string, e: Escalation) => void {
  return (root, e) => {
    spoolEscalation(starvationStateDir(root), e, meta);
  };
}

export function spoolingStarvationClear(meta: Omit<SpoolMeta, "directError">):
  (root: string, e: Pick<Escalation, "taskId" | "summary">, comment: string) => void {
  return (root, e, comment) => withdrawSpooledEscalation(starvationStateDir(root), e, comment, meta);
}

function starvationStateDir(root: string): string {
  const stateDir = join(root, "state");
  if (!existsSync(stateDir)) throw Object.assign(new Error(`ENOENT: ${stateDir}`), { code: "ENOENT" });
  return stateDir;
}

/**
 * W1-T9625 -- the HOST posted this escalation itself (`rmd host-alert`, while the daemon that drains
 * the spool was down). Recorded exactly as the drain records its own delivery: the delivered record
 * the daemon's drain and spoolEscalation read, so neither posts it again, and the pending entry is
 * dropped. A drain already mid-post meanwhile lands on the same title, where `escalate`'s dedup
 * turns it into a comment on this issue, never a second one.
 */
export function recordHostDeliveredEscalation(stateDir: string, e: Escalation, url: string, meta: SpoolMeta): void {
  const key = escalationSpoolKey(e);
  const dir = escalationSpoolDir(stateDir);
  mkdirSync(join(dir, DELIVERED_DIRNAME), { recursive: true });
  writeAtomic(join(dir, DELIVERED_DIRNAME, `${key}.json`), `${JSON.stringify({ url, detail: digest(e.detail), deliveredAt: meta.clock.iso(), by: meta.source })}\n`);
  rmSync(join(dir, `${key}.json`), { force: true });
  ledger(stateDir, e.taskId, HOST_ESCALATION_STEPS.delivered, { key, kind: "escalate", source: meta.source, issue_url: url, direct: true });
}

/** Queue a close or a comment on an issue the host cannot reach. A close also drops any still-spooled
 *  observation of that issue's condition: posted after the close, it would only reopen it. */
export function spoolIssueAction(stateDir: string, action: { kind: SpoolActionKind; url: string; body: string; key?: string }, meta: SpoolMeta): void {
  const { key: given, ...rest } = action;
  const key = given ?? actionKey(action.kind, action.url, action.body);
  // Keep the delivered URL available for retry until the close is durable.
  upsert(stateDir, { ...base(key, meta, `${action.kind} ${action.url}`), ...rest }, "HOST-ESCALATION");
  const dir = escalationSpoolDir(stateDir);
  if (action.kind === "close") {
    for (const name of deliveredNamesFor(dir, action.url)) {
      if (!readJson(join(dir, name))) continue;
      rmSync(join(dir, name), { force: true });
      ledger(stateDir, "HOST-ESCALATION", HOST_ESCALATION_STEPS.withdrawn, { key: name.replace(/\.json$/, ""), closed: action.url });
    }
  }
}

/**
 * W1-T14733: the one spool key of a crash-loop incident's status comment. Spooled under it, a later refused status
 * REPLACES the earlier one (upsert keeps the newest body), so the drain posts one status, never one per exit.
 */
export function crashLoopStatusSpoolKey(url: string, runFirst: string): string {
  return `comment-crashloop-status-${digest(url, runFirst)}`;
}

/** W1-T14733: drop a spooled comment a direct write has made stale; absent is a no-op. */
export function withdrawSpooledIssueAction(stateDir: string, key: string): void {
  const pending = join(escalationSpoolDir(stateDir), `${key}.json`);
  if (!readJson(pending)) return;
  rmSync(pending, { force: true });
  ledger(stateDir, "HOST-ESCALATION", HOST_ESCALATION_STEPS.withdrawn, { key });
}

/**
 * The condition cleared on the host. A still-spooled escalation is dropped (nobody was told, and
 * there is nothing left to tell); one the daemon already opened gets a spooled close citing why.
 */
export function withdrawSpooledEscalation(stateDir: string, e: Pick<Escalation, "taskId" | "summary">, comment: string, meta: SpoolMeta): void {
  const key = escalationSpoolKey(e);
  const dir = escalationSpoolDir(stateDir);
  const pending = join(dir, `${key}.json`);
  const entry = readJson<SpoolEntry>(pending, true);
  if (entry) {
    // Publish the intent before checking delivery. The drain writes delivery before checking intent.
    const withdrawals = withdrawalDir(stateDir);
    mkdirSync(withdrawals, { recursive: true });
    writeAtomic(join(withdrawals, withdrawalName(entry)), `${JSON.stringify(comment)}\n`);
    rmSync(pending, { force: true });
    ledger(stateDir, e.taskId, HOST_ESCALATION_STEPS.withdrawn, { key });
  }
  const url = delivered(stateDir, e, true).url;
  if (url) spoolIssueAction(stateDir, { kind: "close", url, body: comment }, meta);
}

/** The ladder's `escalate`/`comment` for a host actor: both land in the spool. */
export function spoolingIssueVoice(stateDir: string, meta: SpoolMeta): {
  escalate: (e: Escalation) => Promise<string>;
  comment: (url: string, body: string) => Promise<void>;
} {
  return {
    escalate: async (e) => spoolEscalation(stateDir, e, meta),
    comment: async (url, body) => spoolIssueAction(stateDir, { kind: "comment", url, body }, meta),
  };
}

export interface SpoolDrainResult {
  delivered: number;
  failed: number;
}

export interface SpoolPoster {
  /** Opens (or dedups onto) the issue; returns its URL, or `""` when none was opened. `firstAt` names the episode. */
  escalate: (e: Escalation, firstAt: string) => Promise<string>;
  /** W1-T18954: reopens the page of a condition that came back; false when `escalate` must open one. */
  reopen?: (url: string, e: Escalation) => Promise<boolean>;
  /** W1-T18954: true while another daemon's open page tells the same condition. The entry waits in the spool, so it is
   *  posted if that page closes first. */
  toldElsewhere?: (entry: SpoolEntry) => Promise<boolean>;
  close: (url: string, body: string) => Promise<void>;
  comment: (url: string, body: string) => Promise<void>;
  clock: Clock;
}

function provenance(entry: SpoolEntry): string {
  return (
    `\n\n---\nRaised on the host by \`${entry.source}\` on ${entry.host} (first ${entry.firstAt}, latest ${entry.lastAt}, ` +
    `seen ${entry.count} time(s)). The host has no GitHub credential, so it was spooled under ` +
    `\`<state>/${ESCALATION_SPOOL_DIRNAME}/\` and posted by the daemon.` +
    (entry.directError ? ` The host's own attempt failed: ${entry.directError.slice(0, 300)}` : "")
  );
}

/** The last error logged per key, so a failing entry writes one ledger row per distinct error. */
const loggedFailures = new Map<string, string>();

/**
 * Post every spooled entry once. Never throws. An entry leaves the spool only after GitHub took it,
 * and only if the host did not re-spool it meanwhile (a newer observation is posted next pass, where
 * `escalate`'s own dedup turns it into a comment). Records the pass's start for the heartbeat.
 */
export async function drainEscalationSpool(stateDir: string, d: SpoolPoster): Promise<SpoolDrainResult> {
  const dir = escalationSpoolDir(stateDir);
  const result: SpoolDrainResult = { delivered: 0, failed: 0 };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return result; // no spool yet: nothing has ever been spooled on this state dir
  }
  // Each daemon runs one pass at a time. A record can outlive its pending entry when no post was in
  // flight or the daemon stopped, so keep only records that can match an entry in this pass.
  let withdrawalNames: string[] = [];
  try {
    withdrawalNames = readdirSync(withdrawalDir(stateDir));
  } catch {
    // No withdrawals have been recorded for this state dir.
  }
  for (const name of withdrawalNames.filter((n) => n.endsWith(WITHDRAWN_SUFFIX))) {
    const key = name.slice(0, name.indexOf("."));
    const pending = readJson<SpoolEntry>(join(dir, `${key}.json`));
    if (!pending || withdrawalName(pending) !== name) rmSync(join(withdrawalDir(stateDir), name), { force: true });
  }
  const startedAt = d.clock.iso();
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const path = join(dir, name);
    const entry = readJson<SpoolEntry>(path);
    if (!entry) {
      // Withdrawn since the listing, or not an entry this drain can read: the latter stays visible
      // to the heartbeat and is counted here, never silently skipped.
      if (existsSync(path)) {
        result.failed += 1;
        logFailure(stateDir, name, "HOST-ESCALATION", { kind: "unknown", source: "unknown" }, "unreadable spool entry");
      }
      continue;
    }
    const taskId = entry.kind === "escalate" ? entry.escalation.taskId : "HOST-ESCALATION";
    try {
      if (await d.toldElsewhere?.(entry)) continue;
      let url: string;
      let reopened = false;
      if (entry.kind === "escalate") {
        const withdrawalPath = join(withdrawalDir(stateDir), withdrawalName(entry));
        const e = { ...entry.escalation, detail: entry.escalation.detail + provenance(entry) };
        const closedPage = recentlyClosedPage(stateDir, entry.escalation, d.clock.now());
        try {
          reopened = closedPage !== undefined && await d.reopen?.(closedPage, e) === true;
          url = reopened ? closedPage! : await d.escalate(e, entry.firstAt);
          if (!url) throw new Error("escalate opened no issue (its dedup read was unreadable, or it refused)");
        } catch (error) {
          rmSync(withdrawalPath, { force: true });
          throw error;
        }
        // The host may have posted it itself meanwhile (recordHostDeliveredEscalation): that issue is still wanted.
        const postedByHost = delivered(stateDir, entry.escalation).url !== undefined;
        mkdirSync(join(dir, DELIVERED_DIRNAME), { recursive: true });
        writeAtomic(join(dir, DELIVERED_DIRNAME, name), `${JSON.stringify({ url, detail: digest(entry.escalation.detail), deliveredAt: d.clock.iso() })}\n`);
        // A later withdrawal can now find this URL. Honor a matching intent while its producer is
        // still removing the pending entry, and leave any newer observation to the next pass.
        const withdrawn = readJson<string>(withdrawalPath);
        const pending = readJson<SpoolEntry>(path);
        const missing = !pending && !existsSync(path);
        const matchesWithdrawal = withdrawn !== undefined && (missing || (pending && sameObservation(pending, entry)));
        if (matchesWithdrawal || (missing && !postedByHost)) {
          const body = withdrawn ? `${ENDED_WHILE_POSTED}\n\n${withdrawn}` : ENDED_WHILE_POSTED;
          spoolIssueAction(stateDir, { kind: "close", url, body }, { source: entry.source, host: entry.host, clock: d.clock });
        }
        rmSync(withdrawalPath, { force: true });
      } else {
        url = entry.url;
        await (entry.kind === "close" ? d.close(url, entry.body) : d.comment(url, entry.body));
        if (entry.kind === "close") markClosed(dir, url, d.clock);
      }
      const now = readJson<SpoolEntry>(path);
      if (now && sameObservation(now, entry)) rmSync(path, { force: true });
      loggedFailures.delete(entry.key);
      result.delivered += 1;
      ledger(stateDir, taskId, HOST_ESCALATION_STEPS.delivered, { key: entry.key, kind: entry.kind, source: entry.source, issue_url: url, ...(reopened ? { reopened } : {}), spooled_count: entry.count, first_spooled_at: entry.firstAt });
    } catch (e) {
      // Kept in the spool and ledgered as host_escalation.drain_failed; the next pass retries it.
      result.failed += 1;
      logFailure(stateDir, entry.key, taskId, entry, String((e as Error)?.message ?? e));
    }
  }
  writeAtomic(join(dir, ESCALATION_SPOOL_DRAIN_PASS), `${startedAt}\ndelivered=${result.delivered}\nfailed=${result.failed}\n`);
  return result;
}

function logFailure(stateDir: string, key: string, taskId: string, entry: { kind: string; source: string }, error: string): void {
  if (loggedFailures.get(key) === error) return;
  loggedFailures.set(key, error);
  ledger(stateDir, taskId, HOST_ESCALATION_STEPS.drainFailed, { key, kind: entry.kind, source: entry.source, error });
}

function deliveredNames(dir: string): string[] {
  try {
    return readdirSync(join(dir, DELIVERED_DIRNAME));
  } catch {
    return []; // nothing delivered on this state dir yet
  }
}

/** The delivered records (named like their spool entries) that hold `url`. */
function deliveredNamesFor(dir: string, url: string): string[] {
  return deliveredNames(dir).filter((name) => readJson<Delivered>(join(dir, DELIVERED_DIRNAME, name))?.url === url);
}

/** A closed issue is no longer this condition's live page: its record keeps only the page to reopen, for as long as
 *  a return would reopen it. Records past that are removed here. */
function markClosed(dir: string, url: string, clock: Clock): void {
  for (const name of deliveredNames(dir)) {
    const path = join(dir, DELIVERED_DIRNAME, name);
    const record = readJson<Delivered>(path);
    if (record?.url === url) writeAtomic(path, `${JSON.stringify({ url, closedAt: clock.iso() })}\n`);
    else if (record?.closedAt !== undefined && clock.now() - Date.parse(record.closedAt) > REOPEN_WITHIN_MS) rmSync(path, { force: true });
  }
}

/** A read GitHub never answered: the send failed, the child hit its bound, or the server returned 5xx. */
const TRANSIENT_DEDUP_READ = /in-process read failed to reach GitHub|loop-available budget|HTTP 5\d\d|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i;
const DEDUP_READ_ATTEMPTS = 3;
const DEDUP_READ_RETRY_MS = 500;

/**
 * W1-T18300: every `drain_failed` row seen was one blip on the dedup read, after which `escalate` rightly opens nothing.
 * The read is idempotent, so it is retried here; writes are never repeated. A failure that persists still throws.
 */
function retryingDedupRead(issues: AsyncIssueGateway): AsyncIssueGateway {
  if (!issues.listOpen) return issues;
  return {
    ...issues,
    listOpen: async (label) => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await issues.listOpen!(label);
        } catch (error) {
          if (attempt >= DEDUP_READ_ATTEMPTS || !TRANSIENT_DEDUP_READ.test(String((error as Error)?.message ?? error))) throw error;
          await new Promise((resume) => setTimeout(resume, DEDUP_READ_RETRY_MS * attempt));
        }
      }
    },
  };
}

/**
 * The daemon's drain, speaking as the fleet through the needs-human transport. A close or comment names
 * its issue by URL, so `issueAt` (when given) supplies the gateway for that URL's own repository; without
 * it they use `issues`, as does every escalation (whose route is the host's, not a URL's).
 */
export function escalationSpoolDrain(
  w: { stateDir: string; ledgerPath: string; issues: () => AsyncIssueGateway; clock: Clock },
  issueAt?: (url: string) => AsyncIssueGateway,
  toldElsewhere?: SpoolPoster["toldElsewhere"],
): () => Promise<SpoolDrainResult> {
  const forUrl = (url: string): AsyncIssueGateway => (issueAt ? issueAt(url) : w.issues());
  return () => drainEscalationSpool(w.stateDir, {
    clock: w.clock,
    ...(toldElsewhere ? { toldElsewhere } : {}),
    escalate: async (e, firstAt) => {
      const issues = w.issues();
      const unfiled = issueGatewayUnfiled(issues);
      // W1-T18954: the episode and reason last ledgered, on disk so that a restarted daemon does not ledger them again.
      const marker = join(escalationSpoolDir(w.stateDir), `${escalationSpoolKey(e)}${NOT_FILED_SUFFIX}`);
      if (unfiled !== undefined && readJson<string>(marker) === `${firstAt} ${unfiled}`) return "";
      const url = await escalateAsync(e, { issues: retryingDedupRead(issues), ledgerPath: w.ledgerPath, runId: e.runId ?? e.taskId });
      if (unfiled === undefined) rmSync(marker, { force: true });
      else writeAtomic(marker, JSON.stringify(`${firstAt} ${unfiled}`));
      return url;
    },
    reopen: async (url, e) => {
      const issues = w.issues();
      // Only in the repository this daemon's alerts go to now: a page left in another one may be public.
      if (!issues.reopenWithComment || issueGatewayRepository(issues)?.toLowerCase() !== issueUrlRepository(url)?.toLowerCase()) return false;
      try {
        await issues.reopenWithComment(url, `This condition came back after its page was closed.\n\n${renderIssueBody(e)}`);
        return true;
      } catch (error) {
        // deliberate: a page that cannot be reopened (deleted, locked, a failed call) is replaced by a new one, and this row says why.
        ledger(w.stateDir, e.taskId, HOST_ESCALATION_STEPS.drainFailed, { key: escalationSpoolKey(e), kind: "reopen", issue_url: url,
          error: String((error as Error)?.message ?? error) });
        return false;
      }
    },
    close: async (url, body) => {
      const issues = forUrl(url);
      if (!issues.closeWithComment) throw new Error("issue gateway cannot close issues");
      await issues.closeWithComment(url, body);
    },
    comment: async (url, body) => {
      const issues = forUrl(url);
      if (!issues.comment) throw new Error("issue gateway cannot comment");
      await issues.comment(url, body);
    },
  });
}

/**
 * Start the drain beside a periodic read (the daemon's freshness read), one pass at a time. The read
 * never waits for it: a pass judges each alert first, and that held the restart decision for 384 s
 * and 1,182 s on 2026-12-23 (W1-T18107).
 */
export function withEscalationSpoolDrain<T>(read: () => Promise<T>, drain: () => Promise<unknown>): () => Promise<T> {
  const pass = singleFlightSpoolDrain(drain);
  return async () => {
    const value = await read();
    void pass();
    return value;
  };
}

/**
 * 2026-12-12: THE DRAIN RODE ONLY THE TOP-OF-TICK FRESHNESS READ, SO A PAUSED OR LONG TICK STARVED IT.
 * A paused tick `continue`s before that read, and a tick awaiting a sweep holds it for minutes, so a
 * spooled alert sat up to an hour while the daemon was live. The heartbeat's no-drain arm assumes a
 * drain every tick, so the off-host watch went red on 16 of 20 runs it failed Dec 5-12 with the
 * daemon healthy. The drain now also runs on its own timer at the poll cadence. Both callers share
 * one pass at a time; a caller that finds a pass running skips it rather than waiting.
 */
export function singleFlightSpoolDrain(drain: () => Promise<unknown>): () => Promise<void> {
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      await drain();
    } catch {
      // The drain never throws by design; a fault here (an unwritable state dir) leaves the spool in
      // place for the next pass and must never fail the caller.
    } finally {
      running = false;
    }
  };
}

export interface SpoolDrainTimers {
  set: (run: () => void, everyMs: number) => { unref?: () => unknown };
  clear: (handle: { unref?: () => unknown }) => void;
}

const REAL_TIMERS: SpoolDrainTimers = {
  set: (run, everyMs) => setInterval(run, everyMs),
  clear: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/** Drain on its own clock, never holding the process open. Returns the stop the daemon's cleanup calls. */
export function startSpoolDrainTimer(drain: () => Promise<void>, everyMs: number, timers: SpoolDrainTimers = REAL_TIMERS): () => void {
  const handle = timers.set(() => { void drain(); }, everyMs);
  handle.unref?.();
  return () => timers.clear(handle);
}
