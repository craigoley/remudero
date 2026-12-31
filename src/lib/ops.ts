import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fixedClock } from "./clock.js";
import { createGhCallPacer, ghExec, ghTextAsync, paceGhEntry, paceGhEntryAsync } from "./github-transport.js";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { appendLedger } from "./ledger.js";
import { escalate, NEEDS_HUMAN_LABEL, splitConcatenatedJsonPages, type Escalation, type IssueGateway } from "./escalate.js";
import { queuedFeedbackDir, readQueuedFeedbackRecords, releaseQueuedFeedback, type LandFeedbackOpts, type QueuedFeedbackRecord } from "./feedback-landing.js";
import { classifyGhFailure, isGhRateLimitError, readLedgerLines } from "./status.js";
import {
  feedbackCaptured, feedbackDir, feedbackEntryRepoPath, feedbackHeld, readFeedbackEntry, setFeedbackStatusAsync, stageFeedbackCapture,
  type FeedbackEntry, type FeedbackOrigin,
} from "./feedback.js";
import { belowFloorRetirementReason, recaptureReason } from "./feedback-record-merge.js";
import { isTestRunner } from "./live-write-guard.js";
import { resolveRepoLayout } from "./repo-layout.js";

/**
 * Alert intake v0+v1 (W1-T55 / W1-T56, MASTER-PLAN §5D lane 2, §7B).
 *
 * "Provisioning scanners (W1-T23) is one-time; RESPONDING to their alerts is
 * continuous and did not exist." This module is the response loop's read side:
 * it polls code-scanning, Dependabot, and secret-scanning alerts for THIS repo
 * (v0 scope — a single managed repo, resolved by the caller via
 * resolveOwnerRepo(); a multi-repo "managed repo set" is explicitly deferred,
 * see the decision note in the PR that shipped this), folds them into the
 * counts+ages block the daily digest renders (digest.ts), and opens exactly
 * ONE `needs-human` escalation (the SHIPPED escalate() path, lib/escalate.ts)
 * per critical/high alert without an active escalation. Closed alerts retire their escalation.
 *
 * v1 (W1-T56, §7B): "an alert is MACHINE-ORIGIN FEEDBACK — it flows through
 * the §7B inbox, not a parallel loop." SURFACING (v0) becomes ACTING — the
 * SAME poll that already fetches every open alert now ALSO writes a
 * `plan/feedback/<id>.yaml` entry (origin: `alert#<source>-<id>`) for each
 * uncaptured open alert eligible under the repository's capture policy.
 * `rmd triage` (W1-T41) can then ground it and propose a corrective task
 * citing the alert id. One fetch drives escalation, capture, and the digest.
 *
 * SCOPE FENCE (P20, MASTER-PLAN.md:466 — "the alert loop reviews and triages
 * but never fixes without a human per alert"): this module only reads GitHub,
 * opens/closes escalation issues, and writes `plan/feedback/` entries. It never dismisses an
 * alert, never opens a fix PR itself, and never edits the repo. Turning a
 * feedback entry into a corrective task is `rmd triage` (W1-T41, already
 * shipped and origin-agnostic); auto-fixing under a ratified policy is
 * W1-T90 — both explicitly out of scope here.
 *
 * DEDUP (mirrors sweep.ts's ledger-keyed idempotence, W1-T77): a re-poll of
 * the SAME open alerts must escalate NOTHING new AND capture NOTHING new.
 * Escalation dedup reuses the ledger escalate() ALREADY writes — every
 * escalation.issue_opened line's task_id IS the alert's dedup key
 * ({@link repoAlertTaskId}). Feedback-capture dedup mirrors issues-intake.ts's
 * discipline instead: each alert's feedback id is DETERMINISTIC
 * ({@link alertFeedbackId}), so `existsSync` on that one path IS the dedup
 * check — no second store, no ledger read needed for this half.
 *
 * All GitHub reads go through `gh api` (never Octokit, matching every other
 * gateway in this repo — status.ts, trace.ts, escalate.ts) and are FAIL-SOFT:
 * a disabled scanner, an unprivileged token, or `gh` itself being absent
 * degrades that one source to zero alerts rather than crashing the poll.
 */

// ── Alerts, normalized across the three GitHub alert APIs ──────────────────

export type AlertSource = "code-scanning" | "dependabot" | "secret-scanning";

/** low < medium < high < critical, the same total order risk-score.ts's RiskBand uses. */
const ALERT_SEVERITIES = ["critical", "high", "medium", "low", "unknown"] as const;
export type AlertSeverity = typeof ALERT_SEVERITIES[number];

export const ALERT_SOURCES: readonly AlertSource[] = ["code-scanning", "dependabot", "secret-scanning"];

/** One alert, normalized to the shape this module reasons over regardless of its source API. */
export interface RawAlert {
  source: AlertSource;
  /** The source API's own alert `number`, stringified — unique WITHIN a source, not across. */
  id: string;
  severity: AlertSeverity;
  /** Raw GitHub state string ("open" is the only one this module treats as active). */
  state: string;
  createdAt: string;
  /** Short one-line description — becomes the escalation issue's summary/title. */
  summary: string;
  /** html_url — the human-facing link into GitHub's own alert UI. */
  url: string;
  ruleId?: string;
  toolName?: string;
  ruleTags?: string[];
  /** Code-scanning's most recent instance; absent when GitHub supplies no file path. */
  location?: { path: string; startLine?: number; endLine?: number };
  instanceMessage?: string;
}

/** Unqualified alert task id used by alert-fix dispatch and older escalation rows. */
export function alertTaskId(alert: Pick<RawAlert, "source" | "id">): string {
  return `alert-${alert.source}-${alert.id}`;
}

/** `${source}-${id}` — the `alert#<...>` feedback origin's payload (W1-T56). */
export function alertOriginId(alert: Pick<RawAlert, "source" | "id">): string {
  return `${alert.source}-${alert.id}`;
}

function slugAlertRepoPart(part: string): string {
  return part.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

/** Repository-qualified task id for an escalation and its ledger dedup key. */
export function repoAlertTaskId(owner: string, repo: string, alert: Pick<RawAlert, "source" | "id">): string {
  return `alert-${slugAlertRepoPart(owner)}-${slugAlertRepoPart(repo)}-${alertOriginId(alert)}`;
}

/**
 * `fb-alert-<owner>-<repo>-<source>-<id>` — the feedback entry's id AND the dedup key
 * (mirrors issues-intake.ts's `issueFeedbackId`). Owner/repo are slugged (lowercased,
 * non-alnum collapsed to `-`) so the id is a safe filename regardless of what characters
 * GitHub allows in an org/repo name; source+id are already filename-safe.
 */
export function alertFeedbackId(owner: string, repo: string, alert: Pick<RawAlert, "source" | "id">): string {
  return `fb-alert-${slugAlertRepoPart(owner)}-${slugAlertRepoPart(repo)}-${alertOriginId(alert)}`;
}

/** One `plan/feedback/<id>.yaml` `raw` body per alert (mirrors issues-intake.ts's `renderIssueRaw`). */
export function renderAlertRaw(owner: string, repo: string, alert: RawAlert): string {
  const base = `${owner}/${repo} ${alert.source} alert #${alert.id} [${alert.severity}]: ${alert.summary}\n\n${alert.url}`.trim();
  const location = alert.location;
  const path = location?.path;
  const lineSuffix = location?.startLine !== undefined
    ? `:${location.startLine}${location.endLine === undefined ? "" : `-${location.endLine}`}`
    : location?.endLine !== undefined ? ` (end line ${location.endLine})` : "";
  const lines = path === undefined ? [] : [
    `${path}${lineSuffix}`,
  ];
  if (alert.instanceMessage !== undefined) lines.push(alert.instanceMessage);
  return lines.length === 0 ? base : `${base}\n\n${lines.join("\n")}`;
}

// ── Normalizers: GitHub's three alert-list response shapes → RawAlert ──────

export interface GhCodeScanningAlertJson {
  number?: number;
  state?: string;
  created_at?: string;
  fixed_at?: string | null;
  dismissed_at?: string | null;
  html_url?: string;
  rule?: { id?: string; description?: string; security_severity_level?: string; severity?: string; tags?: string[] };
  tool?: { name?: string; version?: string };
  most_recent_instance?: {
    commit_sha?: string;
    ref?: string;
    analysis_key?: string;
    category?: string;
    environment?: string;
    state?: string;
    location?: { path?: string; start_line?: number; end_line?: number };
    message?: { text?: string };
  };
}

/**
 * `rule.security_severity_level` is CodeQL's own critical/high/medium/low band
 * (present whenever a security query produced the alert). Third-party SARIF
 * uploads don't always set it — degrade to `rule.severity` (error/warning/note,
 * SARIF's own scale), and only fall to "unknown" when neither is present. Never
 * invented past what the API actually reported.
 */
export function normalizeCodeScanningAlert(raw: GhCodeScanningAlertJson): RawAlert {
  const explicit = raw.rule?.security_severity_level?.toLowerCase();
  const severity: AlertSeverity =
    explicit === "critical" || explicit === "high" || explicit === "medium" || explicit === "low"
      ? explicit
      : raw.rule?.severity === "error"
        ? "high"
        : raw.rule?.severity === "warning"
          ? "medium"
          : raw.rule?.severity === "note" || raw.rule?.severity === "recommendation"
            ? "low"
            : "unknown";
  const instance = raw.most_recent_instance;
  const location = instance?.location;
  const path = location?.path;
  const startLine = location?.start_line;
  const endLine = location?.end_line;
  return {
    source: "code-scanning",
    id: String(raw.number ?? "?"),
    severity,
    state: raw.state ?? "unknown",
    createdAt: raw.created_at ?? "",
    summary: raw.rule?.description ?? raw.rule?.id ?? "code-scanning alert",
    url: raw.html_url ?? "",
    ruleId: raw.rule?.id,
    toolName: raw.tool?.name,
    ruleTags: raw.rule?.tags,
    ...(typeof path === "string" && path.length > 0 ? { location: {
      path,
      ...(typeof startLine === "number" && Number.isSafeInteger(startLine) && startLine > 0 ? { startLine } : {}),
      ...(typeof endLine === "number" && Number.isSafeInteger(endLine) && endLine > 0 ? { endLine } : {}),
    } } : {}),
    ...(typeof instance?.message?.text === "string" ? { instanceMessage: instance.message.text } : {}),
  };
}

interface GhDependabotAlertJson {
  number?: number;
  state?: string;
  created_at?: string;
  html_url?: string;
  security_advisory?: { severity?: string; summary?: string };
  dependency?: { package?: { name?: string } };
}

/** Dependabot's own severity scale spells the third tier "moderate", not "medium" — normalized here. */
export function normalizeDependabotAlert(raw: GhDependabotAlertJson): RawAlert {
  const s = raw.security_advisory?.severity?.toLowerCase();
  const severity: AlertSeverity =
    s === "critical" || s === "high" || s === "low" ? s : s === "moderate" ? "medium" : "unknown";
  const pkg = raw.dependency?.package?.name;
  return {
    source: "dependabot",
    id: String(raw.number ?? "?"),
    severity,
    state: raw.state ?? "unknown",
    createdAt: raw.created_at ?? "",
    summary: raw.security_advisory?.summary ?? (pkg ? `vulnerable dependency: ${pkg}` : "dependabot alert"),
    url: raw.html_url ?? "",
  };
}

interface GhSecretScanningAlertJson {
  number?: number;
  state?: string;
  created_at?: string;
  html_url?: string;
  secret_type_display_name?: string;
  secret_type?: string;
}

/**
 * Secret-scanning alerts carry NO severity field — GitHub's API does not band
 * them. A live leaked credential is definitionally critical regardless of
 * which secret type matched, so severity is a deliberately ASSIGNED policy
 * constant here, not inferred or defaulted-to-unknown like the other two
 * normalizers' missing-data cases.
 */
export function normalizeSecretScanningAlert(raw: GhSecretScanningAlertJson): RawAlert {
  return {
    source: "secret-scanning",
    id: String(raw.number ?? "?"),
    severity: "critical",
    state: raw.state ?? "unknown",
    createdAt: raw.created_at ?? "",
    summary: raw.secret_type_display_name ?? raw.secret_type ?? "secret-scanning alert",
    url: raw.html_url ?? "",
  };
}

// ── Gateway: `gh api`, fail-soft per source (a disabled scanner ⇒ zero alerts) ──

export interface AlertGateway {
  codeScanning(owner: string, repo: string): RawAlert[];
  dependabot(owner: string, repo: string): RawAlert[];
  secretScanning(owner: string, repo: string): RawAlert[];
  /** Latest failed source reads; fail-soft empty lists are not evidence an alert closed. */
  readFailures?: ReadonlyMap<AlertSource, string>;
}

export type CodeScanningReadFailureKind = "unauthorized" | "rate_limited" | "unavailable";

export function codeScanningReadFailureKind(error: unknown): CodeScanningReadFailureKind {
  if (!error || typeof error !== "object") return "unavailable";
  const failed = error as { status?: unknown; code?: unknown; stderr?: unknown };
  if (!(typeof failed.stderr === "string" || Buffer.isBuffer(failed.stderr)) ||
      !(typeof failed.status === "number" || typeof failed.code === "number" || typeof failed.code === "string")) return "unavailable";
  const stderr = String(failed.stderr), reason = classifyGhFailure(typeof failed.status === "number" ? failed.status : undefined, stderr,
    typeof failed.code === "string" ? failed.code : undefined);
  if (reason === "rate_limit") return "rate_limited";
  if (reason === "auth" || /\(HTTP (?:401|403)\)/.test(stderr)) return "unauthorized";
  return "unavailable";
}

export type CodeScanningAlertsRead =
  | { ok: true; alerts: RawAlert[]; analysisInstances?: CodeScanningAnalysisInstance[] }
  | { ok: false; error: string; failureReason?: CodeScanningReadFailureKind };

/** Retained only for the evidence collector; normal alert reads keep their existing shape. */
export interface CodeScanningAnalysisInstance {
  alertId: string;
  analyzedSha: string | null;
  toolVersion: string | null;
  ref: string | null;
  analysisKey: string | null;
  category: string | null;
  environmentHash: string | null;
  instanceState: string | null;
  fixedAt?: string | null;
  dismissedAt?: string | null;
}

function analysisInstance(raw: GhCodeScanningAlertJson): CodeScanningAnalysisInstance {
  const bounded = (value: unknown, max = 256): string | null => typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0") ? value : null;
  const ownTime = (value: unknown): string | null => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value)) ? fixedClock(Date.parse(value)).iso() : null;
  const instance = raw.most_recent_instance, sha = bounded(instance?.commit_sha), environment = bounded(instance?.environment, 4096);
  return { alertId: String(raw.number ?? "?"), analyzedSha: sha !== null && /^[a-f0-9]{40}$/i.test(sha) ? sha.toLowerCase() : null,
    toolVersion: bounded(raw.tool?.version), ref: bounded(instance?.ref), analysisKey: bounded(instance?.analysis_key), category: bounded(instance?.category),
    environmentHash: environment === null ? null : createHash("sha256").update(environment).digest("hex"), instanceState: bounded(instance?.state), fixedAt: ownTime(raw.fixed_at), dismissedAt: ownTime(raw.dismissed_at) };
}

const codeScanningReadPacer = createGhCallPacer(isTestRunner() ? { sleepSync: () => {} } : {});

function codeScanningReadError(error: unknown): string {
  const message = error instanceof Error ? error.message : "code-scanning read failed";
  const stderr =
    error !== null && typeof error === "object" && "stderr" in error
      ? String((error as { stderr?: unknown }).stderr ?? "").replace(/\s+/g, " ").trim()
      : "";
  return stderr ? `${message}: ${stderr}` : message;
}

export function readCodeScanningAlerts(owner: string, repo: string, options: { includeAnalysisInstances?: boolean } = {}): CodeScanningAlertsRead {
  try {
    const raw = paceGhEntry(
      codeScanningReadPacer,
      isGhRateLimitError,
      () =>
        ghExec(
          ["api", `repos/${owner}/${repo}/code-scanning/alerts`, "--paginate"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        ),
    );
    return parseCodeScanningAlerts(raw, options);
  } catch (error) {
    return { ok: false, error: codeScanningReadError(error), ...(options.includeAnalysisInstances ? { failureReason: codeScanningReadFailureKind(error) } : {}) };
  }
}

/**
 * Real gateway: `gh api repos/<owner>/<repo>/<kind>/alerts --paginate`, scoped to
 * `owner/repo` (the v0 single-repo target). `gh` writes each paginated REST page as
 * a separate JSON value; `readCodeScanningAlerts` reassembles its pages before it
 * returns success. Each source's `gh` call is wrapped independently so ONE disabled/forbidden scanner (a 404/403,
 * or `gh` erroring for any other reason) degrades only that source to `[]`,
 * mirroring status.ts's `ghRequiredStatusCheckContexts` fail-soft discipline —
 * never throws, never crashes the other two sources' reads.
 */
export function ghAlertGateway(): AlertGateway {
  const readFailures = new Map<AlertSource, string>();
  function tryList<T>(source: AlertSource, args: string[]): T[] {
    try {
      const raw = ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const pages = splitConcatenatedJsonPages(raw);
      if (pages.length === 0) throw new Error("GitHub returned no alert response");
      const alerts = pages.flatMap((page) => {
        const parsed = JSON.parse(page) as unknown;
        if (!Array.isArray(parsed)) throw new Error("GitHub returned a non-array alert response");
        return parsed as T[];
      });
      readFailures.delete(source);
      return alerts;
    } catch (error) {
      readFailures.set(source, String(error));
      return [];
    }
  }
  return {
    readFailures,
    codeScanning(owner, repo) {
      const result = readCodeScanningAlerts(owner, repo);
      if (result.ok) readFailures.delete("code-scanning");
      else readFailures.set("code-scanning", result.error);
      return result.ok ? result.alerts : [];
    },
    dependabot(owner, repo) {
      return tryList<GhDependabotAlertJson>("dependabot", [
        "api",
        `repos/${owner}/${repo}/dependabot/alerts`,
        "--paginate",
      ]).map(normalizeDependabotAlert);
    },
    secretScanning(owner, repo) {
      return tryList<GhSecretScanningAlertJson>("secret-scanning", [
        "api",
        `repos/${owner}/${repo}/secret-scanning/alerts`,
        "--paginate",
      ]).map(normalizeSecretScanningAlert);
    },
  };
}

// ── The digest's counts+ages block — pure over a fetched alert list ────────

export interface SeverityCounts {
  critical: number;
  high: number;
  medium: number;
  low: number;
  unknown: number;
}

const ZERO_SEVERITY_COUNTS = (): SeverityCounts => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0 });

export interface SourceAlertSummary {
  counts: SeverityCounts;
  total: number;
  /** Oldest OPEN alert's age in days for this source; undefined when total === 0. */
  oldestOpenAgeDays?: number;
}

export interface AlertsPollSummary {
  /** When this poll ran — the digest shows the LATEST such snapshot inside its window. */
  polledAt: string;
  bySource: Record<AlertSource, SourceAlertSummary>;
  totalOpen: number;
}

const MS_PER_DAY = 86_400_000;

/**
 * Fold a fetched (any-state) alert list into the digest's counts+ages block —
 * PURE and deterministic given `now`. Filters to OPEN alerts only ("open" is
 * the one active state shared verbatim across all three GitHub alert APIs;
 * code-scanning/dependabot's other terminal states vary, secret-scanning's is
 * "resolved" not "closed" — filtering strictly on `state === "open"` is
 * correct across all three without needing a per-source terminal-state map).
 */
export function summarizeAlerts(alerts: RawAlert[], now: number = Date.now()): AlertsPollSummary {
  const bySource = Object.fromEntries(
    ALERT_SOURCES.map((s) => [s, { counts: ZERO_SEVERITY_COUNTS(), total: 0, oldestOpenAgeDays: undefined }]),
  ) as Record<AlertSource, SourceAlertSummary>;

  let totalOpen = 0;
  for (const a of alerts) {
    if (a.state !== "open") continue;
    const bucket = bySource[a.source];
    bucket.counts[a.severity]++;
    bucket.total++;
    totalOpen++;
    const created = Date.parse(a.createdAt);
    if (!Number.isNaN(created)) {
      const ageDays = (now - created) / MS_PER_DAY;
      bucket.oldestOpenAgeDays = bucket.oldestOpenAgeDays === undefined ? ageDays : Math.max(bucket.oldestOpenAgeDays, ageDays);
    }
  }
  return { polledAt: new Date(now).toISOString(), bySource, totalOpen };
}

/** One-line-per-source render of an {@link AlertsPollSummary} — what the digest prints. */
export function renderAlertsSummary(s: AlertsPollSummary): string {
  return ALERT_SOURCES.map((src) => {
    const b = s.bySource[src];
    if (b.total === 0) return `${src} (none open)`;
    const bands = ALERT_SEVERITIES
      .filter((sev) => b.counts[sev] > 0)
      .map((sev) => `${b.counts[sev]} ${sev}`)
      .join(", ");
    const age = b.oldestOpenAgeDays !== undefined ? ` (oldest ${Math.floor(b.oldestOpenAgeDays)}d)` : "";
    return `${src} ${bands}${age}`;
  }).join("; ");
}

// ── New-critical detection + escalation, deduped against the ledger ────────

/**
 * Open, critical/high-severity alerts NOT already escalated. Dedup key is
 * {@link repoAlertTaskId} against `priorEscalatedTaskIds` — the SET of every
 * `escalation.issue_opened` ledger line's task_id a caller has already read
 * (any class, any source; see {@link priorEscalatedAlertIds}). PURE — takes
 * the prior-escalated set as data. Old unqualified ids cannot identify a repository.
 */
export function newCriticalAlerts(
  alerts: RawAlert[], priorEscalatedTaskIds: ReadonlySet<string>, owner: string, repo: string,
): RawAlert[] {
  return alerts.filter(
    (a) =>
      a.state === "open" &&
      (a.severity === "critical" || a.severity === "high") &&
      !priorEscalatedTaskIds.has(repoAlertTaskId(owner, repo, a)),
  );
}

/** Escalations remain active only until their newest retirement, independent of ledger read order. */
export function priorEscalatedAlertIds(lines: Array<Record<string, unknown>>): Set<string> {
  const opened = new Map<string, string>();
  const retired = new Map<string, string>();
  for (const l of lines) {
    if (typeof l.task_id !== "string") continue;
    const target = l.step === "escalation.issue_opened" ? opened
      : l.step === "ops.alert_escalation_retired" ? retired : undefined;
    if (!target) continue;
    const ts = typeof l.ts === "string" ? l.ts : "";
    if (!target.has(l.task_id) || ts > target.get(l.task_id)!) target.set(l.task_id, ts);
  }
  return new Set([...opened].filter(([id, ts]) => !retired.has(id) || ts > retired.get(id)!).map(([id]) => id));
}

async function retireAlertEscalations(
  owner: string, repo: string, deps: OpsPollDeps, lines: Array<Record<string, unknown>>, open: RawAlert[], readFailures: ReadonlyMap<AlertSource, string>,
): Promise<void> {
  if (readFailures.size > 0) {
    console.warn("ops: alert escalation retirement skipped: alert read failed", [...readFailures]);
    return;
  }
  // Older rows carry no repository; the open-issue listing below is this repository's, so it attributes them.
  const escalationId = new RegExp(
    `^alert-(?:${slugAlertRepoPart(owner)}-${slugAlertRepoPart(repo)}-)?(code-scanning|dependabot|secret-scanning)-(.+)$`,
  );
  const openIds = new Set(open.flatMap((alert) => [alertTaskId(alert), repoAlertTaskId(owner, repo, alert)]));
  const retiredAt = new Map<string, string>();
  for (const row of lines) {
    if (row.step !== "ops.alert_escalation_retired" || typeof row.task_id !== "string") continue;
    const ts = typeof row.ts === "string" ? row.ts : "";
    if (!retiredAt.has(row.task_id) || ts > retiredAt.get(row.task_id)!) retiredAt.set(row.task_id, ts);
  }
  const candidates = lines.filter((row) => row.step === "escalation.issue_opened"
    && typeof row.task_id === "string" && escalationId.test(row.task_id)
    && typeof row.issue_url === "string" && !openIds.has(row.task_id)
    && (!retiredAt.has(row.task_id) || (typeof row.ts === "string" ? row.ts : "") > retiredAt.get(row.task_id)!));
  if (candidates.length === 0) return;
  if (!deps.issues.listOpen || !deps.issues.closeWithComment) {
    console.warn("ops: alert escalation retirement skipped: listOpen or closeWithComment unavailable");
    return;
  }
  let openIssues: Set<string>;
  try {
    openIssues = new Set((await deps.issues.listOpen(NEEDS_HUMAN_LABEL)).map((issue) => issue.url));
  } catch (error) {
    console.warn("ops: alert escalation retirement skipped: listOpen failed", error);
    return;
  }
  for (const row of candidates) {
    const taskId = row.task_id as string, issueUrl = row.issue_url as string;
    if (!openIssues.has(issueUrl)) continue;
    const [, source, id] = escalationId.exec(taskId)!;
    const reason = `Alert ${source} #${id} is no longer open, dismissed or fixed on GitHub; reopen to undo.`;
    try {
      await deps.issues.closeWithComment(issueUrl, reason);
    } catch (error) {
      console.warn(`ops: alert escalation retirement failed for ${issueUrl}`, error);
      continue;
    }
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId, task_id: taskId, step: "ops.alert_escalation_retired", issue_url: issueUrl, reason,
    });
    openIssues.delete(issueUrl);
  }
}

/** The ledger step {@link staleAlertFeedbackIds}'s dedup reads — one line per reconciled entry. */
export const OPS_FEEDBACK_RECONCILED_STEP = "ops.feedback_reconciled";
/** One line per below-floor retirement undone because its alert rose into the floor. */
const OPS_FEEDBACK_RECAPTURED_STEP = "ops.feedback_recaptured";
/** Also the record's `settled_reason`, which tells this retirement from a human's rejection. */
const BELOW_FLOOR_REASON = "below the capture floor";
const RECAPTURE_REASON = "alert rose into the capture floor";

/** Each entry's newest retirement or recapture row; `ts` decides, so ledger read order does not. */
function latestAlertFeedbackRows(lines: Array<Record<string, unknown>>): Map<string, Record<string, unknown>> {
  const latest = new Map<string, Record<string, unknown>>();
  for (const l of lines) {
    if (l.step !== OPS_FEEDBACK_RECONCILED_STEP && l.step !== OPS_FEEDBACK_RECAPTURED_STEP) continue;
    if (typeof l.feedback_id !== "string") continue;
    const held = latest.get(l.feedback_id);
    if (!held || String(l.ts ?? "") >= String(held.ts ?? "")) latest.set(l.feedback_id, l);
  }
  return latest;
}

/** An alert's entry ids, oldest first: its own, then each successor a recapture filed. The last one is current. */
function alertEntryIds(base: string, latest: ReadonlyMap<string, Record<string, unknown>>): string[] {
  const ids = [base];
  let row = latest.get(base);
  while (row?.step === OPS_FEEDBACK_RECAPTURED_STEP && typeof row.successor_id === "string" && !ids.includes(row.successor_id)) {
    ids.push(row.successor_id);
    row = latest.get(row.successor_id);
  }
  return ids;
}

/**
 * Every alert-feedback id that is retired now: reconciled, and not recaptured since. THE LEDGER IS
 * THE DEDUP, mirroring {@link priorEscalatedAlertIds} — and it has to be, because the status flip is
 * written through the landing bridge, which by design never touches this checkout's working tree. So
 * the LOCAL `plan/feedback/<id>.yaml` still reads `status: new` until the landing PR merges and
 * self-sync pulls it; without a ledger record, the very next poll would re-reconcile the same entry
 * and force-push another landing branch every tick. Both steps are in
 * `DECISION_RELEVANT_LEDGER_STEPS`: rotation archiving them would reset the dedup.
 */
export function priorReconciledAlertFeedbackIds(lines: Array<Record<string, unknown>>): Set<string> {
  return new Set([...latestAlertFeedbackRows(lines)]
    .filter(([, row]) => row.step === OPS_FEEDBACK_RECONCILED_STEP).map(([id]) => id));
}

/** The queued records, which are newer than the checkout. `undefined` when unreadable: a human decision may wait there. */
function queuedAlertRecords(stateRoot: string | undefined): ReadonlyMap<string, QueuedFeedbackRecord> | undefined {
  try {
    return stateRoot === undefined ? new Map() : readQueuedFeedbackRecords(stateRoot);
  } catch (error) {
    console.warn("ops: alert feedback left unchanged: the landing queue is unreadable", error);
    return undefined;
  }
}

/** Entry `id` as the checkout or the plan destination holds it, without the queue. */
function heldAlertRecord(root: string, id: string): FeedbackEntry | undefined {
  try {
    return feedbackHeld(root, id) ? readFeedbackEntry(root, id) : undefined;
  } catch (error) {
    console.warn(`ops: alert feedback ${id} left unchanged: it is unreadable`, error);
    return undefined;
  }
}

/**
 * The alert-origin feedback entries this poll should close: still `status: new`, and either (1) on
 * disk with an alert that is NOT open (dismissed or fixed), or (2) with an OPEN alert whose severity
 * is outside `captureSeverities`. No list means every severity is inside it. Without (1) an entry
 * ages into the OLDEST `status: new` one and auto-triage buys a task for an alert nobody can act on
 * (2026-08-02, W1-T286, alerts #60/#61).
 *
 * ONLY `status: new` IS TOUCHED, as the queue or the record reads it: an entry a human moved on is
 * left exactly where they put it.
 *
 * `alertFeedbackId` keys on the alert NUMBER: a REOPENED alert keeps its number, so it simply stops
 * being stale; a REGRESSED finding arrives as a NEW number and is captured fresh. `latest` names the
 * successors: the current one stands for its alert, and the older ones are left alone while it is open.
 */
export function staleAlertFeedbackIds(
  root: string,
  owner: string,
  repo: string,
  openAlerts: ReadonlyArray<Pick<RawAlert, "source" | "id" | "severity">>,
  alreadyReconciled: ReadonlySet<string> = new Set(),
  captureSeverities?: ReadonlySet<AlertSeverity>,
  stateRoot?: string,
  latest: ReadonlyMap<string, Record<string, unknown>> = new Map(),
): string[] {
  const queued = queuedAlertRecords(stateRoot);
  if (!queued) return [];
  const entries = openAlerts.map((a) => ({ alert: a, ids: alertEntryIds(alertFeedbackId(owner, repo, a), latest) }));
  const open = new Map(entries.map(({ alert, ids }) => [ids.at(-1)!, alert]));
  const openIds = new Set(entries.flatMap(({ ids }) => ids));
  const out: string[] = [];
  const dir = feedbackDir(root);
  for (const name of existsSync(dir) ? readdirSync(dir) : []) {
    if (!name.endsWith(".yaml")) continue;
    const id = name.slice(0, -".yaml".length);
    if (!id.startsWith("fb-alert-")) continue;
    if (openIds.has(id) || alreadyReconciled.has(id)) continue;
    let text: string;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch {
      continue; // unreadable entry — skipped, never a reason to refuse the whole poll
    }
    const waiting = queued.get(feedbackEntryRepoPath(id));
    if (waiting ? waiting.status !== "new" : !/^status:\s*new\s*$/m.test(text)) continue; // never override a human's decision
    out.push(id);
  }
  // Looked up by each open alert's exact id, so the plan destination's records are reached too.
  for (const [id, alert] of open) {
    if (!captureSeverities || captureSeverities.has(alert.severity) || alreadyReconciled.has(id)) continue;
    if ((queued.get(feedbackEntryRepoPath(id)) ?? heldAlertRecord(root, id))?.status === "new") out.push(id);
  }
  return out.sort();
}

/** As this reconciler's below-floor retirement wrote it; a human's own rejection carries no such reason. */
function isBelowFloorRetirement(record: { status?: unknown; settled_reason?: unknown } | undefined): boolean {
  return record?.status === "rejected" && (record.settled_reason === BELOW_FLOOR_REASON
    || (typeof record.settled_reason === "string" && /^below the capture floor \(retirement #[1-9][0-9]*\)$/.test(record.settled_reason)));
}

/** Numbered retirements return in place; only landed legacy retirements need a successor. */
function recaptureRoute(
  root: string, id: string, waiting: QueuedFeedbackRecord | undefined,
): { kind: "requeue" | "successor"; reason: string } | undefined {
  const held = heldAlertRecord(root, id);
  if (isBelowFloorRetirement(held)) {
    const ours = !waiting || isBelowFloorRetirement(waiting) || (waiting.status === "new" && waiting.settled_reason === RECAPTURE_REASON);
    if (!ours) return undefined;
  } else if (!isBelowFloorRetirement(waiting) || (held && held.status !== "new")) {
    return undefined;
  }
  const retired = isBelowFloorRetirement(waiting) ? waiting : held;
  const number = /^below the capture floor \(retirement #([1-9][0-9]*)\)$/.exec(String(retired?.settled_reason));
  return {
    kind: number || !isBelowFloorRetirement(held) ? "requeue" : "successor",
    reason: number ? recaptureReason(Number(number[1])) : RECAPTURE_REASON,
  };
}

/**
 * Build the {@link Escalation} for one new critical/high alert — class MANUAL
 * (mirrors dep-review.ts's major-bump escalation: needs a human, this loop
 * never fixes it itself, P20's scope fence). `taskId` is {@link repoAlertTaskId},
 * so escalate()'s own ledger line becomes next poll's dedup entry with no
 * separate bookkeeping.
 */
export function buildAlertEscalation(alert: RawAlert, owner: string, repo: string): Escalation {
  return {
    class: "MANUAL",
    taskId: repoAlertTaskId(owner, repo, alert),
    taskIdAliases: [alertTaskId(alert)],
    summary: `new ${alert.severity} ${alert.source} alert: ${alert.summary}`,
    detail: [
      `GitHub opened ${alert.source} alert #${alert.id} (severity: ${alert.severity}, created ${alert.createdAt}).`,
      alert.url ? `Alert: ${alert.url}` : undefined,
      ``,
      alert.summary,
    ]
      .filter((l): l is string => l !== undefined)
      .join("\n"),
    options: [
      { label: "fix", detail: `address the underlying issue (${alert.source} alert #${alert.id}) and let GitHub close it` },
      {
        label: "dismiss",
        detail: `dismiss the alert on GitHub with a stated reason (false positive / acceptable risk / won't fix) — this loop never dismisses alerts itself`,
      },
    ],
    recommendation: "fix",
  };
}

// ── The poll entry point: fetch → summarize → escalate new criticals ───────

export interface OpsPollDeps {
  alerts: AlertGateway;
  issues: IssueGateway;
  ledgerPath: string;
  runId: string;
  /** Repo root `plan/feedback/` is written under — the harness's OWN checked-out repo (W1-T56). */
  root: string;
  /** Injectable ledger reader (dedup source); defaults to readLedgerLines. */
  readLedger?: (path: string) => Array<Record<string, unknown>>;
  now?: () => number;
  /** Preview only: fetch + summarize, escalate/capture/ledger NOTHING. Mirrors sweep.ts's --dry-run. */
  dryRun?: boolean;
  /** Landing-bridge options for the reconciler's status flip — `{}` (the default) is the real
   *  bridge, exactly what `captureFeedback` already passes. Tests inject a recorder. */
  land?: LandFeedbackOpts;
  /** W1-T9615/W1-T9696: a new entry is staged in this state root's landing queue, never landed here; the CLI injects `capture`. */
  landingStateRoot?: string;
  capture?: (root: string, opts: { id: string; raw: string; origin: FeedbackOrigin }) => FeedbackEntry;
}

export interface OpsPollResult {
  summary: AlertsPollSummary;
  /** New critical/high alerts this poll found (dedup already applied) — populated even under --dry-run, as a preview. */
  newCritical: RawAlert[];
  /** Alert-feedback ids closed this poll: their alert is no longer open, or is below the capture floor. */
  reconciled?: string[];
  /** Alerts actually escalated this poll — always `[]` under --dry-run (no effects, no ledger line). */
  escalated: Array<{ alert: RawAlert; issueUrl: string }>;
  /**
   * `plan/feedback/` entries created this poll (origin: `alert#<source>-<id>`), ONE per open
   * alert eligible under the capture policy and not already captured. Always `[]` under --dry-run.
   */
  feedbackCreated: FeedbackEntry[];
}

function loadFeedbackCaptureSeverities(root: string): ReadonlySet<AlertSeverity> | undefined {
  try {
    const path = resolveRepoLayout(root).alertPolicy;
    if (!existsSync(path)) return undefined;
    const policy = parseYaml(readFileSync(path, "utf8")) as { feedback_capture_severities?: unknown } | null;
    const severities = policy?.feedback_capture_severities;
    if (Array.isArray(severities) && severities.every(
      (severity: unknown): severity is AlertSeverity => ALERT_SEVERITIES.some((known) => known === severity),
    )) {
      return new Set(severities);
    }
    return undefined;
  } catch (error) {
    console.warn("ops: could not load alert feedback capture policy; capturing every severity", error);
    return undefined;
  }
}

/**
 * Fetch all three alert sources for `owner/repo`, fold them into the digest block, escalate
 * every NEW critical/high alert exactly once (v0, W1-T55), and capture a `plan/feedback/` entry
 * (origin: `alert#<source>-<id>`) for every uncaptured open alert eligible under the capture
 * policy. A missing or invalid capture list allows every severity (v1, W1-T56).
 * Ledgers ONE `ops.alerts_polled` line (digest.ts reads the latest such line inside its window)
 * carrying the full {@link AlertsPollSummary} plus counts of both effects — skipped under
 * `dryRun`, matching sweep.ts's "a preview must leave no trace" discipline (a real poll
 * afterward must still act, and must not see a phantom dedup entry from a preview that never
 * actually escalated/captured).
 */
export async function pollAlerts(owner: string, repo: string, deps: OpsPollDeps): Promise<OpsPollResult> {
  const readLedger = deps.readLedger ?? readLedgerLines;
  const now = deps.now ? deps.now() : Date.now();

  const readFailures = new Map<AlertSource, string>();
  const open = ALERT_SOURCES.flatMap((source) => {
    try {
      const read = source === "code-scanning" ? deps.alerts.codeScanning.bind(deps.alerts)
        : source === "dependabot" ? deps.alerts.dependabot.bind(deps.alerts) : deps.alerts.secretScanning.bind(deps.alerts);
      return read(owner, repo);
    } catch (error) {
      console.warn(`ops: ${source} alert read failed`, error);
      readFailures.set(source, String(error));
      return [];
    }
  }).filter((a) => a.state === "open");
  for (const [source, error] of deps.alerts.readFailures ?? []) readFailures.set(source, error);

  const summary = summarizeAlerts(open, now);
  const lines = readLedger(deps.ledgerPath);
  const prior = priorEscalatedAlertIds(lines);
  const newCritical = newCriticalAlerts(open, prior, owner, repo);

  const escalated: Array<{ alert: RawAlert; issueUrl: string }> = [];
  const feedbackCreated: FeedbackEntry[] = [];
  const reconciled: string[] = [];
  if (!deps.dryRun) {
    for (const alert of newCritical) {
      const issueUrl = escalate(buildAlertEscalation(alert, owner, repo), {
        issues: deps.issues,
        ledgerPath: deps.ledgerPath,
        runId: deps.runId,
      });
      escalated.push({ alert, issueUrl });
    }
    await retireAlertEscalations(owner, repo, deps, lines, open, readFailures);
    const captureSeverities = loadFeedbackCaptureSeverities(deps.root);
    const inFloor = open.filter((alert) => !captureSeverities || captureSeverities.has(alert.severity));
    const file = (alert: RawAlert, id: string, note = ""): void => {
      const capture = { id, raw: renderAlertRaw(owner, repo, alert) + note, origin: `alert#${alertOriginId(alert)}` as const };
      feedbackCreated.push(deps.capture ? deps.capture(deps.root, capture) : stageFeedbackCapture(deps.root, deps.landingStateRoot, capture).entry);
    };
    for (const alert of inFloor) {
      const id = alertFeedbackId(owner, repo, alert);
      if (!feedbackCaptured(deps.root, id, deps.landingStateRoot)) file(alert, id);
    }
    // THROUGH THE BRIDGE, never a raw local write: a raw `writeFileSync` here would dirty the
    // daemon's own checkout on every poll, which is what has been aborting deploys.
    const land = deps.landingStateRoot === undefined ? (deps.land ?? {}) : { ...deps.land, stateRoot: deps.landingStateRoot };
    const latest = latestAlertFeedbackRows(lines);
    const queued = queuedAlertRecords(land.stateRoot);
    for (const alert of queued ? inFloor : []) {
      const ids = alertEntryIds(alertFeedbackId(owner, repo, alert), latest);
      const feedbackId = ids.at(-1)!;
      const waiting = queued!.get(feedbackEntryRepoPath(feedbackId));
      const route = recaptureRoute(deps.root, feedbackId, waiting);
      if (!route) continue;
      const previous = latest.get(feedbackId);
      if (route.kind === "requeue" && previous?.step === OPS_FEEDBACK_RECAPTURED_STEP && previous.reason === route.reason) continue;
      const successorId = route.kind === "successor" ? `${ids[0]}-risen-${ids.length}` : undefined;
      if (successorId === undefined) {
        await setFeedbackStatusAsync(deps.root, feedbackId, "new", { land, settledReason: route.reason });
      } else {
        file(alert, successorId, `\n\nCaptured again: it rose into the capture floor after ${feedbackId} was retired below it.`);
        // A queued move back to `new` that the landed retirement overtook can never land.
        if (land.stateRoot !== undefined && waiting?.status === "new") {
          const path = join(queuedFeedbackDir(land.stateRoot), `${feedbackId}.yaml`);
          releaseQueuedFeedback(land.stateRoot, feedbackEntryRepoPath(feedbackId), readFileSync(path, "utf8"));
        }
      }
      appendLedger(deps.ledgerPath, {
        run_id: deps.runId,
        task_id: "OPS",
        step: OPS_FEEDBACK_RECAPTURED_STEP,
        feedback_id: feedbackId,
        ...(successorId === undefined ? {} : { successor_id: successorId }),
        reason: route.reason,
      });
    }
    // RECONCILE the other direction (impl-EV): the capture loop above only ever ADDS. An entry
    // whose alert has since closed or sits below the floor would otherwise age into being the
    // oldest `status: new` entry, and auto-triage would buy a task for it.
    const openIds = new Set(open.map((alert) => alertEntryIds(alertFeedbackId(owner, repo, alert), latest).at(-1)!));
    const stale = staleAlertFeedbackIds(
      deps.root, owner, repo, open, priorReconciledAlertFeedbackIds(lines), captureSeverities, land.stateRoot, latest,
    );
    for (const feedbackId of stale) {
      const belowFloor = openIds.has(feedbackId);
      const held = queued?.get(feedbackEntryRepoPath(feedbackId)) ?? heldAlertRecord(deps.root, feedbackId);
      const recaptured = /^alert rose into the capture floor \(after retirement #([1-9][0-9]*)\)$/.exec(String(held?.settled_reason));
      const reason = belowFloor ? belowFloorRetirementReason(1 + Number(recaptured?.[1] ?? 0)) : "alert is no longer open (dismissed or fixed)";
      await setFeedbackStatusAsync(deps.root, feedbackId, "rejected", { land, ...(belowFloor ? { settledReason: reason } : {}) });
      reconciled.push(feedbackId);
      appendLedger(deps.ledgerPath, {
        run_id: deps.runId,
        task_id: "OPS",
        step: OPS_FEEDBACK_RECONCILED_STEP,
        feedback_id: feedbackId,
        reason,
      });
    }
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: "OPS",
      step: "ops.alerts_polled",
      owner,
      repo,
      alerts: summary,
      new_critical_count: newCritical.length,
      feedback_created: feedbackCreated.length,
      feedback_reconciled: reconciled.length,
    });
  }

  return { summary, newCritical, escalated, feedbackCreated, reconciled };
}


function parseCodeScanningAlerts(raw: string, options: { includeAnalysisInstances?: boolean }): CodeScanningAlertsRead {
  const chunks = splitConcatenatedJsonPages(raw);
  if (chunks.length === 0) throw new Error("GitHub returned no code-scanning response");
  const pages = chunks.map((chunk) => {
    const parsed = JSON.parse(chunk) as unknown;
    if (!Array.isArray(parsed)) throw new Error("GitHub returned a non-array code-scanning response");
    return parsed as GhCodeScanningAlertJson[];
  });
  const alerts = pages.flat();
  return { ok: true, alerts: alerts.map(normalizeCodeScanningAlert), ...(options.includeAnalysisInstances ? { analysisInstances: alerts.map(analysisInstance) } : {}) };
}

/** Same paginated read and normalization, with the native async transport so lease messages stay live. */
export async function readCodeScanningAlertsAsync(owner: string, repo: string): Promise<CodeScanningAlertsRead> {
  try {
    return parseCodeScanningAlerts(await ghTextAsync(["api", `repos/${owner}/${repo}/code-scanning/alerts`, "--paginate"], { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 }), { includeAnalysisInstances: true });
  } catch (error) { return { ok: false, error: codeScanningReadError(error), failureReason: codeScanningReadFailureKind(error) }; }
}

export interface DependabotAlert {
  number: number;
  state: string;
  updatedAt?: string;
  ghsa?: string;
  ecosystem?: string;
  package?: string;
  manifestPath?: string;
  vulnerableRange?: string;
  firstPatchedVersion?: string;
}

export type DependabotAlertsRead =
  | { ok: true; alerts: DependabotAlert[] }
  | { ok: false; error: string; failureReason: CodeScanningReadFailureKind };

interface DependabotAlertResponse {
  number: number;
  state: string;
  updated_at?: string;
  dependency?: { package?: { ecosystem?: string; name?: string }; manifest_path?: string };
  security_advisory?: { ghsa_id?: string };
  security_vulnerability?: { vulnerable_version_range?: string; first_patched_version?: { identifier?: string } | null };
}

export async function readDependabotAlertsAsync(owner: string, repo: string): Promise<DependabotAlertsRead> {
  try {
    const raw = await paceGhEntryAsync(codeScanningReadPacer, isGhRateLimitError, () => ghTextAsync(
      ["api", `repos/${owner}/${repo}/dependabot/alerts?state=open`, "--paginate"],
      { maxBuffer: 16 * 1024 * 1024, timeout: 10_000 },
    ));
    const pages = splitConcatenatedJsonPages(raw);
    if (!pages.length) throw new Error("GitHub returned no Dependabot response");
    const alerts = pages.flatMap((page) => {
      const parsed: unknown = JSON.parse(page);
      if (!Array.isArray(parsed)) throw new Error("GitHub returned a non-array Dependabot response");
      return (parsed as DependabotAlertResponse[]).map((alert): DependabotAlert => {
        if (alert === null || typeof alert !== "object" || !Number.isSafeInteger(alert.number) || typeof alert.state !== "string") {
          throw new Error("GitHub returned a Dependabot alert without a number or state");
        }
        const str = (value: unknown) => typeof value === "string" && value.length ? value : undefined;
        // The REST response has no installed version. Resolve it from the vulnerable pin in the named manifest.
        return { number: alert.number, state: alert.state, updatedAt: str(alert.updated_at),
          ghsa: str(alert.security_advisory?.ghsa_id), ecosystem: str(alert.dependency?.package?.ecosystem),
          package: str(alert.dependency?.package?.name), manifestPath: str(alert.dependency?.manifest_path),
          vulnerableRange: str(alert.security_vulnerability?.vulnerable_version_range),
          firstPatchedVersion: str(alert.security_vulnerability?.first_patched_version?.identifier) };
      });
    });
    return { ok: true, alerts };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), failureReason: codeScanningReadFailureKind(error) };
  }
}
