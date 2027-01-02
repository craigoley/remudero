import { ghExec, ghTextAsync, withSynchronousGhDelivery } from "./github-transport.js";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createOrReadExclusive, createOrReadPublished, HEX_SECRET_RE, InvalidSecretFileError, readFileIfExists } from "./fs-race-safe.js";
import { OwnerRepoUnresolvableError, resolveOwnerRepoAt } from "./owner-repo.js";
import { GENERIC_EXIT_CODE, RmdError } from "./errors.js";
import { appendLedger } from "./ledger.js";
import { appendThreadMessage } from "./inbox-thread.js";
import { NEEDS_HUMAN_LABEL } from "./poll-interval.js";
import { clockFromMillisFn, systemClock, type Clock } from "./clock.js";
import {
  checkOperatorMessage,
  operatorMessageFooter,
  type OperatorMessage,
  type OperatorMessageCheckResult,
} from "./operator-message.js";
import { assertLiveWriteAllowed } from "./live-write-guard.js";
// W1-T5283/W1-T5284: shared steps run synchronously for CLI callers, asynchronously on the daemon.
import { runStepsAsync, runStepsSync, step, type Steps } from "./git-push.js";
import { instanceStateDir, validateDecisionSummary, type DecisionSummary, type SummarizeDeps } from "./feedback.js";
import { planDestinationRepository, privacyRefusalAsync, privacyRefusalSync, registryEscalationRoute, type EscalationRegistryRead } from "./plan-destination.js";
import { InstanceRegistryError, parseInstanceRegistry } from "./instance-registry.js";
import { runtimeInstanceRegistryInstanceName, runtimeInstanceRegistryText } from "./instance-registry-selection.js";
import type { Mount, Mounts } from "./mounts.js";
import { spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "./worker.js";
import { benchmarkNonDispatchSpawn, withReceiptIdentity } from "./benchmark-run.js";
import { resolveRiskJudgeMount } from "./risk-judge.js";
import { inferOperatorPresence, learnLeaseMs, replyLatenciesMs } from "./presence.js";
import type { WriteTier } from "./service.js";
import {
  FLEET_ANSWER_DIRECTIVES,
  takeAutoResolve,
  triageEscalation,
  type EscalationTriageMode,
  type TriageAction,
  type TriageEvidence,
  type TriageOutcome,
  type TriagePass,
} from "./escalation-triage.js";
import { escalationClassSignal } from "./escalation-precision.js";
import { createIncrementalLedgerUnion, createLedgerRotationMemo, readLedgerUnionRecordsMemoized } from "./ledger-union.js";

/**
 * Human stops (W1-T8, MASTER-PLAN §4): exhausted post-diagnose strikes (BLOCKED), human-only acts
 * (MANUAL), deterministic HARD_STOPs, and ambiguous intake (GRILL, §7B/W1-T42).
 * INVARIANT: each `needs-human` issue carries options and a recommendation.
 * TRAP: DECISION/DIRECTION are absorbed elsewhere; ASYNC-QUESTION never stops the loop.
 * History: docs/forensics/escalate.md; pre-compression source at commit 2b52efd75 (W1-T11034).
 */
export type EscalationClass = "BLOCKED" | "MANUAL" | "HARD_STOP" | "GRILL";

/** W1-T17654: whether a task id is a wipe-test arm subject, the `wt-sbx-<n>` id generateSandboxTask emits. An arm may
 *  not merge by design and the pair closes its PR, so an escalation for one is never an operator page. */
export function isWipeTestArmSubject(taskId: string): boolean {
  return /^wt-sbx-\d+$/.test(taskId);
}

export type EscalationHeadDedup = "dependent" | "independent";

/**
 * CLOSED executable routes: no merge, PR-close or reject route. {@link validateEscalationOptionKind}
 * refuses outsiders. TRAP: copy serve.ts's {@link WriteTier}; re-deriving it lets the tables drift.
 * FALSIFIER:
 * test/escalation-options-are-executable.test.ts. Why: docs/forensics/escalate.md.
 */
export const ESCALATION_OPTION_ROUTES = {
  "/v1/manual/approve": "high",
  "/v1/drain/kick": "high",
  "/v1/drain/run": "high",
  "/v1/inbox/approve": "high",
  "/v1/skills/run": "high",
  "/v1/control/pause": "middle",
  "/v1/control/resume": "middle",
  "/v1/control/stop": "middle",
  "/v1/escalation/mark-handled": "low",
  "/v1/questions/answer": "low",
  "/v1/drain/feedback": "low",
  "/v1/auth/scope": "low",
} as const satisfies Record<string, WriteTier>;

/** One path from the closed {@link ESCALATION_OPTION_ROUTES} set. */
export type EscalationOptionRoute = keyof typeof ESCALATION_OPTION_ROUTES;

/** W1-T2273: a console-executable route/payload/tier, or an explicitly operator-only act. */
export type EscalationOptionKind =
  | {
      readonly type: "executable";
      /** One of {@link ESCALATION_OPTION_ROUTES}'s own keys — never a route this task invents. */
      readonly route: EscalationOptionRoute;
      /** MUST equal `ESCALATION_OPTION_ROUTES[route]`; validation catches a caller's tier mismatch. */
      readonly tier: WriteTier;
      /** The JSON body the console would POST to `route`. Omitted when the route needs none. */
      readonly payload?: Readonly<Record<string, unknown>>;
    }
  | { readonly type: "operator-only" };

/** Human choice (W1-T2273): absent `kind` renders prose like `operator-only`, preserving legacy output.
 *  Machine metadata supplements label/detail. Why: docs/forensics/escalate.md. */
export interface EscalationOption {
  label: string;
  detail: string;
  /** The option's machine-readable kind — see {@link EscalationOptionKind}. */
  kind?: EscalationOptionKind;
  effect?: "none";
}

/** W1-T2273: before issue creation, refuse unknown kinds/routes and mismatched tiers.
 *  `undefined` and `operator-only` pass untouched. */
export function validateEscalationOptionKind(option: EscalationOption): void {
  const kind = option.kind;
  if (kind === undefined || kind.type === "operator-only") return;
  if (kind.type !== "executable") {
    throw new Error(
      `escalation option "${option.label}" carries an unrecognised kind ` +
        `${JSON.stringify((kind as { type?: unknown }).type)} — must be "executable" or "operator-only"`,
    );
  }
  const realTier = (ESCALATION_OPTION_ROUTES as Record<string, WriteTier | undefined>)[kind.route];
  if (realTier === undefined) {
    throw new Error(
      `escalation option "${option.label}" names route ${JSON.stringify(kind.route)}, which is not in the ` +
        `closed set of routes an escalation option may execute`,
    );
  }
  if (realTier !== kind.tier) {
    throw new Error(
      `escalation option "${option.label}" declares tier ${JSON.stringify(kind.tier)} for route ` +
        `${JSON.stringify(kind.route)}, but that route is actually tier ${JSON.stringify(realTier)}`,
    );
  }
}

/** Validate {@link validateEscalationOptionKind} across every option on an escalation. */
function validateEscalationOptionKinds(e: Escalation): void {
  for (const option of e.options) validateEscalationOptionKind(option);
}

export interface Escalation {
  class: EscalationClass;
  taskId: string;
  /** Earlier task IDs for matching open issues in the same repository. */
  taskIdAliases?: readonly string[];
  runId?: string;
  /** Short human summary; becomes the issue title. */
  summary: string;
  /** Longer context: what happened, why it's stuck, relevant links. */
  detail: string;
  /** The choices a human can make — REQUIRED; an escalation with no options is a bare alert. */
  options: EscalationOption[];
  /** Which option the machine recommends (auto-choose doctrine, §4) — must be one of options[].label. */
  recommendation: string;
  /** W1-T195: dedup head dimension; vetoes a match only when BOTH sides carry disagreeing values. */
  headSha?: string;
  /** The required checks this escalation is about, when the producer knows their names. */
  checks?: readonly string[];
  /** W1-T3179: default `dependent`; `independent` renders the head as evidence without a dedup veto. */
  headDedup?: EscalationHeadDedup;
  /** W1-T195: separate asks for review, CI and conflict on one head; permissive when absent. */
  cause?: EscalationCause;
  /** W1-T3579: current authoritative taskContractRevision distinguishes newly authorized repairs
   *  on an unchanged head. Like head/cause, absent on either side preserves legacy dedup. */
  contractRevision?: string;
  /** The task contract at issue birth, kept in the ledger's triage subject. */
  recordedContractRevision?: string;
  /** W1-T313: summarizeEscalation's birth-time card, which opens the issue body. */
  decisionSummary?: DecisionSummary | null;
  /** W1-T2498: inaction consequence; missing is annotated, never held. Explicit `null` counts as
   *  present (docs/operator-message-standard.md); see withExplicitConsequence for normalization. */
  consequence?: string | null;
  /** W1-T15393: set by the sweep only when an answer would re-arm this PR's fix rung; offers the judge `answer`. */
  answerable?: "fix-constraint";
}

/** W1-T2498: project existing fields onto checkOperatorMessage's four presence slots.
 *  Missing consequences stay visible. Why: docs/forensics/escalate.md. */
export function toOperatorMessage(e: Escalation): OperatorMessage {
  return {
    speaker: e.class,
    whatHappened: e.detail,
    whatIsAsked: e.recommendation,
    consequenceOfInaction: e.consequence,
  };
}

/** {@link checkOperatorMessage}, best-effort (W1-T2498): a checker failure must never stop the
 *  escalation being raised. Returns `undefined` rather than a fabricated verdict, so a caller can
 *  tell "checked and non-conforming" from "could not check at all". */
function checkOperatorMessageSafe(e: Escalation): OperatorMessageCheckResult | undefined {
  try {
    return checkOperatorMessage(toOperatorMessage(e));
  } catch {
    return undefined; // best-effort: a checker failure must never block the escalation itself
  }
}

/** W1-T3391: normalize only an OMITTED consequence to `null` before projection.
 *  Explicit values, including `undefined` in non-conforming fixtures, keep their annotation path. */
function withExplicitConsequence(e: Escalation): Escalation {
  return Object.prototype.hasOwnProperty.call(e, "consequence") ? e : { ...e, consequence: null };
}

/** W1-T195/W1-T8167: stage-stall is separate from fix-probe causes, so a stall issue cannot stand
 *  a fix round down. {@link escalationCause} never returns it. */
export type EscalationCause = "review" | "ci" | "conflict" | "stage-stall";

/** W1-T195: use dispatch's booleans, never parse prose. INVARIANT: conflict wins over CI because
 *  dirty heads have absent/stale checks (sweep.ts isBlockedCi). Why: docs/forensics/escalate.md. */
export function escalationCause(conflicted: boolean, ciFailing: boolean): Exclude<EscalationCause, "stage-stall"> {
  if (conflicted) return "conflict";
  if (ciFailing) return "ci";
  return "review";
}

/** One open issue as the reconciler reads it (fb-1784756088300-6a481e). */
export interface OpenIssue {
  number: number;
  url: string;
  title?: string;
  /** Raw body — carries the `**Task:** <id>` line {@link renderIssueBody} writes, which the
   *  escalation-lifecycle reconciler parses to derive the referenced task's state. */
  body?: string;
  createdAt?: string;
}

/** W1-T1208: labelled reads use REST, never GraphQL-throttled `gh issue list --label`.
 * TRAP: host gh 2.45.0 lacks `--slurp`; bare `--paginate` concatenates arrays, reassembled by
 * {@link parseLabelledIssuesRest}. FALSIFIER: test/escalation-issue-list-rest.test.ts.
 * Why: docs/forensics/escalate.md. */
export function labelledIssuesRestArgs(repoArg: string, label: string, state: "open" | "all"): string[] {
  const q = `${label ? `labels=${encodeURIComponent(label)}&` : ""}state=${state}&per_page=100`;
  return ["api", `repos/${repoArg}/issues?${q}`, "--paginate"];
}

/** An {@link OpenIssue} plus the `state` field the BATCHED board gateway needs, so one parse serves
 *  the reconciler and the board gateway. `state` is lowercase as REST reports it; `resolveEscalation`
 *  upper-cases before comparing, so it coexists with `gh --json state`'s "OPEN"/"CLOSED". */
export interface LabelledIssue extends OpenIssue {
  /** Lowercase "open"/"closed" as REST reports it — `resolveEscalation` upper-cases before
   *  comparing, so this coexists with `gh --json state`'s "OPEN"/"CLOSED" unchanged. */
  state: string;
}

/** One row exactly as GitHub's REST `/issues` endpoint returns it — the wire shape, never the
 *  shape any consumer here reads (see {@link parseLabelledIssuesRest} for the translation). */
interface RestIssueRow {
  number: number;
  /** The api.github.com URL. Deliberately DROPPED — see parseLabelledIssuesRest. */
  url: string;
  /** The github.com WEB url — what escalate.ts writes into the ledger and consumers match on. */
  html_url: string;
  /** Lowercase "open"/"closed" (REST), where `gh --json state` reports "OPEN"/"CLOSED". */
  state: string;
  title?: string;
  body?: string;
  created_at?: string;
  /** Present ONLY on pull requests: REST's `/issues` returns PRs alongside issues. */
  pull_request?: unknown;
}

/** Split RAW `gh api … --paginate` output into one string per top-level JSON value (W1-T1208) — the
 *  reassembly `--slurp` used to hand back pre-wrapped. A string-aware bracket-depth scan, so a bracket
 *  inside a quoted title or body is never read as a page boundary; one page is one chunk. INVARIANT: it
 *  THROWS on anything left unbalanced, because the caller treats a throw as "do nothing this cycle". */
export function splitConcatenatedJsonPages(raw: string): string[] {
  const chunks: string[] = [];
  let depth = 0;
  let inString = false;
  let escape = false;
  let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (start === -1) {
      if (/\s/.test(ch)) continue;
      start = i;
    }
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "[" || ch === "{") {
      depth++;
    } else if (ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) throw new Error("splitConcatenatedJsonPages: unbalanced JSON in gh --paginate output");
      if (depth === 0) {
        chunks.push(raw.slice(start, i + 1));
        start = -1;
      }
    }
  }
  if (depth !== 0 || inString || start !== -1) {
    throw new Error("splitConcatenatedJsonPages: truncated JSON in gh --paginate output");
  }
  return chunks;
}

/** Reassemble bare `--paginate` output, drop pull requests, and translate the wire shape to the one
 *  every consumer reads (W1-T1208). THROWS on malformed input — never returns [] to paper over a broken
 *  payload. TWO translations are load-bearing. `url` comes from REST's `html_url`, not its `url`:
 *  consumers match the web URLs written into the ledger, so surfacing api.github.com would make every
 *  lookup miss SILENTLY. Rows carrying `pull_request` are dropped — REST's `/issues` returns PRs too. */
export function parseLabelledIssuesRest(raw: string): LabelledIssue[] {
  const rows: RestIssueRow[] = splitConcatenatedJsonPages(raw).flatMap((chunk) => {
    const page = JSON.parse(chunk) as unknown;
    if (!Array.isArray(page)) {
      throw new Error(`parseLabelledIssuesRest: expected a JSON array page from gh api, got ${typeof page}`);
    }
    return page as RestIssueRow[];
  });
  return rows
    .filter((i) => i?.pull_request === undefined)
    .map((i) => ({ number: i.number, url: i.html_url, state: i.state, title: i.title, body: i.body,
      ...(typeof i.created_at === "string" ? { createdAt: i.created_at } : {}) }));
}


export interface IssueGateway {
  /** Create a labeled issue; returns its URL. */
  create(title: string, body: string, labels: string[]): string;
  /** List OPEN issues carrying `label` — the reconciler's read side (fb-1784756088300-6a481e).
   *  THROWS on a `gh` read failure, because the caller treats a failed read as "do nothing this
   *  cycle" and never as "zero open". Optional, so create-only fakes keep working. */
  listOpen?(label: string): OpenIssue[];
  /** Close one issue, posting `comment` as the closing citation — used only by the reconciler when
   *  the referenced task resolved, so the closure names its resolver rather than being a silent
   *  disappearance (fb-1784756088300-6a481e). Optional, like {@link ensureLabel}. */
  closeWithComment?(url: string, comment: string, reason?: "not planned"): void;
  /** W1-T18954: reopen one closed issue, posting `comment` as the reason. THROWS on failure. */
  reopenWithComment?(url: string, comment: string): void;
  /** Post `body` as a plain comment on an OPEN issue without closing it (W1-T104) — the SECOND
   *  OBSERVER of an already-open escalation appends here rather than opening a sibling. A gateway
   *  omitting it still dedupes, but silently drops the second observation. */
  comment?(url: string, body: string): void;
  /** Replace an OPEN issue's body. The sweep keeps a PR's one stall issue's `**Head:**` line on the newest
   *  head it appended (operator ruling 2026-11-01), so a reader of the stored body, such as the
   *  issue-revalidation garden's head-moved rule, never judges that issue against a head it superseded. */
  editBody?(url: string, body: string): void;
  /** W1-T13218 — the issue's comments UPDATED at or after `sinceIso` (REST `?since=`), so finding
   *  today's rolling observation reads one small page, never an issue's whole comment storm. THROWS on
   *  a failed read; the dedup path then posts a new comment. Optional, with {@link editComment}. */
  listCommentsSince?(url: string, sinceIso: string): IssueComment[];
  /** W1-T13218 — replace one issue comment's body by its REST id. THROWS on failure. */
  editComment?(commentId: number, body: string): void;
  /** Ensure ONE label exists on the repo (create-if-missing, tolerate-already-exists). Returns false
   *  when provisioning failed. Optional: a gateway omitting it is treated as "every label already
   *  exists". TRAP: an unprovisioned label used to fail the WHOLE create, losing the rendered
   *  question and killing the reconciler for every other open PR — provisioning is the transport's
   *  job, never the operator's memory. Why: the 2026-07-17 incident, docs/forensics/escalate.md. */
  ensureLabel?(label: string): boolean;
}

/** W1-T13218 — one issue comment as {@link IssueGateway.listCommentsSince} returns it. */
export interface IssueComment {
  id: number;
  body: string;
  createdAt: string;
  updatedAt: string;
}

/** REST `/issues/<n>/comments` pages (bare `--paginate` output) as {@link IssueComment}s. THROWS on a
 *  malformed payload. */
export function parseIssueCommentRows(raw: string): IssueComment[] {
  return splitConcatenatedJsonPages(raw).flatMap((chunk) => {
    const page = JSON.parse(chunk) as unknown;
    if (!Array.isArray(page)) throw new Error(`parseIssueCommentRows: expected a JSON array page, got ${typeof page}`);
    return (page as Array<Record<string, unknown>>).map((r) => ({
      id: Number(r.id),
      body: String(r.body ?? ""),
      createdAt: String(r.created_at ?? ""),
      updatedAt: String(r.updated_at ?? r.created_at ?? ""),
    }));
  });
}

/** W1-T5283 — an {@link IssueGateway} whose calls may return a promise, which {@link escalateAsync}
 *  awaits. Every sync gateway is one. */
export type AsyncIssueGateway = { [K in keyof IssueGateway]: Awaitable<IssueGateway[K]> };
type Awaitable<F> = F extends (...args: infer P) => infer R ? (...args: P) => R | Promise<R> : F;

/** W1-T10750: the line that keys a repository-maintenance issue by repo path, so a re-escalation never duplicates it. */
export function maintenanceIssueKey(repo: string): string {
  return `**Repository maintenance:** ${repo}`;
}

/** W1-T10750: maintenance operator channel over the existing {@link AsyncIssueGateway}.
 * `open` reuses one needs-human issue per repo, naming kept leftovers/reasons, failure and next survey.
 * `close` cites recovery, looking up the repo key when its issue URL is unknown. */
export function maintenanceOperatorChannel(issues: AsyncIssueGateway): {
  open(note: { repo: string; leftovers: Array<{ path: string; reason: string }>; lastReason: string; nextSurveyAt: number }): Promise<string>;
  close(repo: string, issueUrl: string | undefined, comment: string): Promise<void>;
} {
  const findOpen = async (repo: string): Promise<OpenIssue | undefined> =>
    issues.listOpen ? (await issues.listOpen(NEEDS_HUMAN_LABEL)).find((i) => (i.body ?? "").split(/\r?\n/).includes(maintenanceIssueKey(repo))) : undefined;
  return {
    async open(note) {
      const existing = await findOpen(note.repo);
      if (existing) return existing.url;
      const kept = note.leftovers.length === 0 ? ["- none: nothing was left in the store that rmd could name"] :
        note.leftovers.map((l) => `- \`${l.path}\` kept: ${l.reason}`);
      const body = [maintenanceIssueKey(note.repo), "",
        "Repository maintenance exhausted its automatic retries. It keeps re-surveying this store on a growing backoff,",
        "and this issue closes itself on the first verified success.", "",
        `**Last failure:** ${note.lastReason}`,
        `**Next re-survey:** ${clockFromMillisFn(() => note.nextSurveyAt).iso()}`,
        "**Kept leftovers:**", ...kept, ""].join("\n");
      return issues.create(`repository maintenance escalated: ${note.repo}`, body, [NEEDS_HUMAN_LABEL]);
    },
    async close(repo, issueUrl, comment) {
      const url = issueUrl ?? (await findOpen(repo))?.url;
      if (url !== undefined) await issues.closeWithComment?.(url, comment);
    },
  };
}

export interface PrimaryShadowSelection {
  instance: string;
  sourcePath: string;
  digest: string;
  mode: "shadow" | "live";
}

const primaryShadowOperations = new Map<string, Promise<void>>();

/** One instance owns one durable episode; selection digests scope acknowledgements, not issue identity.
 * Unknown selection or an unreadable history never establishes recovery or permission to create. */
export function primaryShadowOperatorChannel(opts: {
  owner: string; repo: string; ledgerPath: string; runId: string;
  selection(): PrimaryShadowSelection | undefined;
  issues?: AsyncIssueGateway;
  clock?: Clock;
  readPrState?(url: string): Promise<{ ok: boolean; state?: string }>;
}): {
  refuse(pr: { prNumber: number; prUrl: string }): Promise<void>;
  reconcile(): Promise<void>;
  resolved(pr: { prNumber: number; prUrl: string }): Promise<void>;
} {
  const issues = opts.issues ?? ghIssueGatewayAsync(opts.owner, opts.repo);
  const clock = opts.clock ?? systemClock;
  type State = { revision: number; first: string; prs: number[]; handledDigests: string[];
    digest: string; sourcePath: string;
    pendingRecovery?: string; publishedTaskId?: string; publishedIssueUrl?: string };
  const states = new Map<string, State>();
  const historyMemo = createLedgerRotationMemo(rows => rows.filter(row =>
    row.step === "primary_shadow.observation" || row.step === "panel.escalation_marked_handled" || row.step === "panel.manual_approved"
    || ((row.step === "escalation.issue_opened" || row.step === "primary_shadow.issue_published")
      && typeof row.task_id === "string" && /^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(row.task_id))), {
    holder: "primary-shadow-notice", durableDigest: { reducerVersion: "primary-shadow-notice-v4" },
    pattern: /primary_shadow\.(observation|issue_published)|panel\.(escalation_marked_handled|manual_approved)|PRIMARY-SHADOW-/, requireObjects: true,
  });
  const identity = (s: PrimaryShadowSelection) => `<!-- primary-shadow ${JSON.stringify([opts.owner, opts.repo, s.instance])} -->`;
  const key = (s: PrimaryShadowSelection) => `PRIMARY-SHADOW-${s.digest}`;
  const list = async () => {
    if (!issues.listOpen) throw new Error("primary shadow alert cannot read open issues");
    return await issues.listOpen(NEEDS_HUMAN_LABEL);
  };
  const state = async (s: PrimaryShadowSelection): Promise<State> => {
    const id = key(s), instanceKey = identity(s), known = states.get(instanceKey);
    if (known) return known;
    let damaged = false;
    const history = await readLedgerUnionRecordsMemoized(dirname(opts.ledgerPath), historyMemo, {
      step: ["primary_shadow.observation", "panel.escalation_marked_handled", "panel.manual_approved", "escalation.issue_opened", "primary_shadow.issue_published"], refuseIncomplete: true,
      onTorn: raw => { if (raw.includes("primary_shadow.observation") || raw.includes("primary_shadow.issue_published")
        || (raw.includes("escalation.issue_opened") && raw.includes("PRIMARY-SHADOW-"))
        || raw.includes("panel.escalation_marked_handled") || raw.includes("panel.manual_approved")) damaged = true; },
    });
    if (!history.ok || damaged) throw new Error("primary shadow alert history is unreadable");
    const current: State = { revision: 0, first: "", prs: [], handledDigests: [], digest: s.digest, sourcePath: s.sourcePath };
    const ownTaskIds = new Set([id, ...history.rows.filter(row => row.instance_key === instanceKey).map(row => row.task_id)]);
    const delivered = new Map<string, string>();
    for (const row of history.rows) {
      if (row.step === "escalation.issue_opened" || row.step === "primary_shadow.issue_published") {
        if (typeof row.issue_url === "string" && typeof row.task_id === "string" && ownTaskIds.has(row.task_id)) {
          delivered.set(row.issue_url, row.task_id);
          current.publishedTaskId = row.task_id; current.publishedIssueUrl = row.issue_url;
        }
        continue;
      }
      if (row.step === "panel.escalation_marked_handled" || row.step === "panel.manual_approved") {
        if (typeof row.task_id === "string" && ownTaskIds.has(row.task_id) && /^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(row.task_id)
          && typeof row.issue_url === "string" && delivered.get(row.issue_url) === row.task_id) {
          const handled = row.task_id.slice("PRIMARY-SHADOW-".length);
          if (!current.handledDigests.includes(handled)) current.handledDigests.push(handled);
        }
        continue;
      }
      if (row.instance_key !== instanceKey && !(row.instance_key === undefined && row.task_id === id)) continue;
      if (!Number.isSafeInteger(row.revision) || Number(row.revision) <= 0 || typeof row.first_refusal_at !== "string"
        || !Array.isArray(row.refused_prs) || row.refused_prs.some(n => !Number.isSafeInteger(n) || n <= 0)
        || (row.pending_recovery !== undefined && (typeof row.pending_recovery !== "string" || !row.pending_recovery))
        || (row.selection_digest !== undefined && (typeof row.selection_digest !== "string" || !/^[a-f0-9]{64}$/.test(row.selection_digest)))) {
        throw new Error("primary shadow alert observation is malformed");
      }
      if (Number(row.revision) >= current.revision) {
        current.revision = Number(row.revision); current.first = row.first_refusal_at; current.prs = [...row.refused_prs];
        current.pendingRecovery = row.pending_recovery as string | undefined;
        current.digest = typeof row.selection_digest === "string" ? row.selection_digest : s.digest;
        current.sourcePath = typeof row.selection_path === "string" ? row.selection_path : s.sourcePath;
      }
    }
    states.set(instanceKey, current);
    return current;
  };
  const save = (s: PrimaryShadowSelection, proposed: State): State => {
    const next = { ...proposed, revision: proposed.revision + 1 };
    appendLedger(opts.ledgerPath, { run_id: opts.runId, task_id: key(s), step: "primary_shadow.observation",
      revision: next.revision, first_refusal_at: next.first, refused_prs: [...next.prs],
      instance_key: identity(s), selection_digest: next.digest, selection_path: next.sourcePath,
      ...(next.pendingRecovery === undefined ? {} : { pending_recovery: next.pendingRecovery }) });
    states.set(identity(s), next);
    return next;
  };
  const close = async (s: PrimaryShadowSelection, open: OpenIssue[], reason: string) => {
    const matching = open.filter(i => i.body?.includes(identity(s))
      && /^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(TASK_LINE_RE.exec(normalizeCandidateBody(escalationBodyInLegacyOrder(i.body)))?.[1] ?? ""));
    if (matching.length && !issues.closeWithComment) throw new Error("primary shadow alert cannot close with a recovery citation");
    // Record the positively observed recovery before its transport effect; a failed close retries.
    const current = await state(s);
    if (current.prs.length || current.first || current.pendingRecovery !== reason)
      save(s, { ...current, prs: [], first: "", pendingRecovery: reason });
    for (const issue of matching) {
      await issues.closeWithComment!(issue.url, reason);
      appendLedger(opts.ledgerPath, { run_id: opts.runId,
        task_id: TASK_LINE_RE.exec(normalizeCandidateBody(escalationBodyInLegacyOrder(issue.body!)))![1],
        step: "primary_shadow.issue_closed", issue_url: issue.url, reason });
    }
    const recovered = await state(s);
    if (recovered.pendingRecovery) save(s, { ...recovered, pendingRecovery: undefined });
  };
  const publish = async (selected: PrimaryShadowSelection, current: State, boundary: boolean, firstNotice = false): Promise<void> => {
    const open = await list();
    const existing = open.find(i => i.body?.includes(identity(selected))
      && /^PRIMARY-SHADOW-[a-f0-9]{64}$/.test(TASK_LINE_RE.exec(normalizeCandidateBody(escalationBodyInLegacyOrder(i.body)))?.[1] ?? ""));
    const begin = "<!-- primary-shadow-observation:start -->", end = "<!-- primary-shadow-observation:end -->";
    const observation = [begin, identity(selected), `Instance: ${selected.instance}`,
      `Selection path: ${JSON.stringify(selected.sourcePath)}`, `Selection digest: ${selected.digest}`,
      `Refusals began: ${current.first}`, `${current.prs.length} refused PRs:`,
      ...current.prs.map(n => `- https://github.com/${opts.owner}/${opts.repo}/pull/${n}`), end].join("\n");
    if (existing) {
      const body = existing.body ?? "", start = body.indexOf(begin), stop = body.indexOf(end, start);
      if (start < 0 || stop < start) throw new Error("primary shadow alert observation section is unavailable");
      const updated = editEscalationMachineFields(body.slice(0, start) + observation + body.slice(stop + end.length),
        (fields) => fields.replace(/^(\*\*Task:\*\*[ \t]*)\S+/m, `$1${key(selected)}`));
      if (updated !== body) {
        if (!boundary) return;
        // Only the ordinary pass boundary flushes pending edits, through the existing awaited gateway.
        if (!issues.editBody) throw new Error("primary shadow alert cannot update its issue");
        await issues.editBody(existing.url, updated);
      }
      if (boundary && (current.publishedTaskId !== key(selected) || current.publishedIssueUrl !== existing.url)) {
        // An observed matching body also repairs an interrupted edit's missing delivery receipt.
        appendLedger(opts.ledgerPath, { run_id: opts.runId, task_id: key(selected),
          step: "primary_shadow.issue_published", issue_url: existing.url, class: "MANUAL",
          instance_key: identity(selected), reason: "primary shadow alert selection delivered in place" });
      }
    } else if (boundary || firstNotice) {
      const escalation: Escalation = { class: "MANUAL", taskId: key(selected),
        summary: `Primary instance ${selected.instance} refuses merges in shadow mode`, detail: observation,
        consequence: "Reviewed PRs remain unmerged while the primary instance refuses them.",
        options: [
          { label: "Restore intended live mode", detail: "Review the named selection and use the normal qualified deployment path.", kind: { type: "operator-only" } },
          { label: "Acknowledge this selection", detail: "Use the notice's existing mark-handled action to silence only this selection digest.", kind: { type: "operator-only" } },
        ], recommendation: "Restore intended live mode" };
      await escalateAsync(escalation, { issues: { ...issues, listOpen: async () => open }, ledgerPath: opts.ledgerPath, runId: opts.runId });
    }
  };
  const operationKey = JSON.stringify([resolve(opts.ledgerPath), opts.owner, opts.repo]);
  const serial = (body: () => Promise<void>): Promise<void> => {
    const previous = primaryShadowOperations.get(operationKey) ?? Promise.resolve();
    const next = previous.then(async () => { states.clear(); await body(); });
    let tail: Promise<void>;
    const finish = () => {
      // Release readiness only; next retains the operation's rejection for its caller.
      if (primaryShadowOperations.get(operationKey) === tail) primaryShadowOperations.delete(operationKey);
    };
    tail = next.then(finish, finish);
    primaryShadowOperations.set(operationKey, tail);
    return next;
  };
  const resolvePr = async (selected: PrimaryShadowSelection, pr: { prNumber: number; prUrl: string }) => {
    const current = await state(selected);
    if (current.handledDigests.includes(current.digest) || !current.prs.includes(pr.prNumber)) return;
    const remaining = current.prs.filter(n => n !== pr.prNumber);
    if (remaining.length) save(selected, { ...current, prs: remaining });
    else await close(selected, await list(), `Every recorded refused PR has a fresh MERGED observation, including ${pr.prUrl}.`);
  };
  return {
    refuse: pr => serial(async () => {
      const selected = opts.selection();
      if (!selected || selected.mode !== "shadow") return;
      if (!/^[a-f0-9]{64}$/.test(selected.digest) || !Number.isSafeInteger(pr.prNumber) || pr.prNumber <= 0
        || pr.prUrl.toLowerCase() !== `https://github.com/${opts.owner}/${opts.repo}/pull/${pr.prNumber}`.toLowerCase()) {
        throw new Error("primary shadow alert target is not qualified");
      }
      let current = await state(selected);
      if (current.handledDigests.includes(selected.digest)) return;
      const firstNotice = !current.first || (current.publishedTaskId !== undefined
        && current.handledDigests.includes(current.publishedTaskId.slice("PRIMARY-SHADOW-".length)));
      if (!current.prs.includes(pr.prNumber) || current.digest !== selected.digest) current = save(selected, { ...current,
        digest: selected.digest, sourcePath: selected.sourcePath,
        first: current.first || clock.iso(), prs: [...new Set([...current.prs, pr.prNumber])].sort((a, b) => a - b), pendingRecovery: undefined });
      await publish(selected, current, false, firstNotice);
    }),
    reconcile: () => serial(async () => {
      const selected = opts.selection();
      if (!selected) return;
      const open = await list();
      if (selected.mode === "live") {
        const current = await state(selected);
        if (current.prs.length || current.pendingRecovery || open.some(i => i.body?.includes(identity(selected))))
          await close(selected, open, `Primary instance ${selected.instance} is live again; the selected source is readable.`);
        return;
      }
      const current = await state(selected);
      if (current.pendingRecovery) {
        await close(selected, open, current.pendingRecovery);
        return;
      }
      if (current.handledDigests.includes(selected.digest)) return;
      // Production's open-PR population cannot contain a candidate another lane just merged.
      for (const prNumber of current.prs) {
        const prUrl = `https://github.com/${opts.owner}/${opts.repo}/pull/${prNumber}`;
        const observed = await opts.readPrState?.(prUrl);
        if (observed?.ok && observed.state?.toUpperCase() === "MERGED") await resolvePr(selected, { prNumber, prUrl });
      }
      const pending = await state(selected);
      if (pending.prs.length && pending.digest === selected.digest) await publish(selected, pending, true);
    }),
    resolved: pr => serial(async () => {
      const selected = opts.selection();
      if (!selected) return;
      if (!Number.isSafeInteger(pr.prNumber) || pr.prNumber <= 0
        || pr.prUrl.toLowerCase() !== `https://github.com/${opts.owner}/${opts.repo}/pull/${pr.prNumber}`.toLowerCase()) {
        throw new Error("primary shadow alert recovery target is not qualified");
      }
      if (selected.mode === "live") {
        await close(selected, await list(), `Primary instance ${selected.instance} is live again; the selected source is readable.`);
        return;
      }
      await resolvePr(selected, pr);
      // A remaining PR set is durable; its changed body belongs to the next ordinary boundary.
    }),
  };
}

/** The close transport reports whether GitHub accepted the citation or only the terminal close. */
export type IssueCloseOutcome = "commented" | "comment_cap";

/** Per-class label, alongside the blanket `needs-human` queue label. */
const CLASS_LABEL: Record<EscalationClass, string> = {
  BLOCKED: "escalation-blocked",
  MANUAL: "escalation-manual",
  HARD_STOP: "escalation-hard-stop",
  GRILL: "escalation-grill",
};

/** Every needs-me item is one of two asks (W1-T346): an ACTION the operator must PERFORM, or a
 *  QUESTION the operator must ANSWER. See {@link classifyAsk}. */
export type AskType = "action" | "question";

/** Beside the per-class label, alongside `needs-human` — the ask-type queue split (read by escalation-answers.ts). */
export const ASK_TYPE_LABEL: Record<AskType, string> = {
  action: "needs-action",
  question: "needs-question",
};

/** Does this ONE option's own text name something only the OPERATOR can do — grant an override
 *  credential, act by hand, or run a host command — rather than something the MACHINE carries out once
 *  the operator picks a label? The three idioms come from the corpus {@link classifyAsk} is derived
 *  from: the CAPPED verdict's `--override-capped-by` escape hatch, the risk judge's "merge it by hand"
 *  option, and the circuit-breaker family's backtick host commands. Why: docs/forensics/escalate.md. */
function namesOperatorOnlyAct(option: EscalationOption): boolean {
  const text = `${option.label} ${option.detail}`;
  return (
    /--override[-\w]*\b/i.test(text) ||
    /\bby hand\b|\bhand-merge\b/i.test(text) ||
    /`(?:rmd|gh|git|launchctl|npm|node|bash|sh)\b[^`]*`/.test(text)
  );
}

/** W1-T346; MASTER-PLAN §4: pure, total classification from existing fields, never an LLM.
 * MANUAL is ACTION; GRILL is QUESTION; otherwise {@link namesOperatorOnlyAct} tests options.
 * INVARIANT: uncertainty defaults ACTION: misclassifying real work as a question hides it.
 * Why: docs/forensics/escalate.md. */
export function classifyAsk(e: Escalation): AskType {
  if (e.class === "MANUAL") return "action";
  if (e.class === "GRILL") return "question";
  if (e.options.length > 0 && e.options.every((o) => !namesOperatorOnlyAct(o))) return "question";
  return "action";
}

/** The label every escalation issue carries — the queue the control panel reads (§4). */
export { NEEDS_HUMAN_LABEL };

/** The DEMOTED queue label (W1-T349): a fleet notice is a needs-human issue {@link judgeEscalation}
 *  decided did not need real-time attention. It keeps every other label and the full body, so it
 *  leaves the NEEDS ME board while staying open, durable and searchable. Nothing is deleted;
 *  recovery is a relabel. See {@link escalateWithJudge}. */
export const FLEET_NOTICE_LABEL = "fleet-notice";

// ── OPERATOR PRESENCE (P34 clause (e), MASTER-PLAN §7B/§4; ratified round iii) ──────────────
//
// INVARIANT: this flag keys escalation DELIVERY only, never dispatch: a MANUAL/HARD_STOP escalation
// pages now (ATTENDED) or batches into the W1-T163 recap (AWAY). `escalate()` opens the issue and
// ledgers `escalation.issue_opened` either way. TRAP: a dispatch decision reading it resurrects the
// presence×risk matrix round iii killed. FALSIFIER: test/away-mode-delivery.test.ts.
// W1-T4674: the flag overrides; unset, presenceMode() infers from recent operator activity
// (src/lib/presence.ts). FALSIFIER: test/presence-is-inferred-from-activity.test.ts.
// Why: docs/forensics/escalate.md.

export type PresenceMode = "attended" | "away";

/** `<root>/state/AWAY` — the same existence-gated flag idiom as fleet-control.ts's
 *  STOP/PAUSE: a corrupt/unreadable state dir still fails to the SAFE default
 *  (`"attended"`, i.e. deliver exactly as today), never silently goes quiet. */
export function awayFilePath(root: string): string {
  return join(root, "state", "AWAY");
}

/** W1-T4674 (iii): a manual flag overrides {@link inferOperatorPresence}'s activity inference.
 * Without a flag or activity history, a cold root defaults attended (presence.ts explains why). */
export function presenceMode(root: string): PresenceMode {
  if (existsSync(awayFilePath(root))) return "away";
  return inferOperatorPresence(root);
}

/** `rmd away on|off` — the operator sets the mode explicitly (MASTER-PLAN §7B/§4). `"away"` writes
 *  the flag, `"attended"` clears it; idempotent either way. */
export function setPresenceMode(root: string, mode: PresenceMode): void {
  const path = awayFilePath(root);
  if (mode === "away") {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ setAt: new Date().toISOString() }, null, 2));
    return;
  }
  if (existsSync(path)) unlinkSync(path);
}

/** Should an escalation for this class deliver as a real-time, sync-answer-expecting ping right now?
 *  `false` means batch into the recap: the caller skips its own `notify()` and relies on the
 *  `escalation.issue_opened` line {@link escalate} already ledgers unconditionally. ATTENDED, the
 *  default, returns `true` for every class exactly as before this flag existed. */
export function deliversRealtime(root: string): boolean {
  return presenceMode(root) === "attended";
}

// ── A DEFAULT ANSWER, LEDGERED AND UNDOABLE (W1-T4675, MASTER-PLAN §4) ──────────────────────
//
// A QUESTION-shaped escalation ({@link classifyAsk}) that was SEEN and stayed unanswered past an
// ADAPTIVE window takes `e.recommendation` as its answer, ledgered with origin `"default"` and
// reversible by {@link undoDefaultAnswer}. MANUAL/HARD_STOP never auto-default, checked before the
// question/action split. The window reuses presence.ts's reply-latency lease. "Seen" is a read mark
// the caller supplies; this module keeps no state. Why: docs/forensics/escalate.md.

const NEVER_AUTO_DEFAULT_CLASSES: ReadonlySet<EscalationClass> = new Set(["MANUAL", "HARD_STOP"]);

/** Why {@link shouldApplyDefault} refused — named, never a bare boolean. */
export type DefaultApplyRefusal = "never-auto-defaults" | "not-a-question" | "not-seen" | "window-not-passed";

export type DefaultApplyDecision =
  | { readonly applied: true; readonly option: string }
  | { readonly applied: false; readonly reason: DefaultApplyRefusal };

/** Pure, total, no I/O: should `e`'s recommendation apply as its answer right now? The
 *  never-auto-default check runs FIRST (design iii), before question/action, seen or window. */
export function shouldApplyDefault(
  e: Escalation,
  opts: { readonly seenAtMs?: number; readonly nowMs: number; readonly windowMs: number },
): DefaultApplyDecision {
  if (NEVER_AUTO_DEFAULT_CLASSES.has(e.class)) return { applied: false, reason: "never-auto-defaults" };
  if (classifyAsk(e) !== "question") return { applied: false, reason: "not-a-question" };
  if (opts.seenAtMs === undefined) return { applied: false, reason: "not-seen" };
  if (opts.nowMs - opts.seenAtMs < opts.windowMs) return { applied: false, reason: "window-not-passed" };
  return { applied: true, option: e.recommendation };
}

/** The window a seen question must sit unanswered before its default applies (design ii) —
 *  learned from presence.ts's own reply-latency lease, never a fixed number. */
export function defaultAnswerWindowMs(root: string): number {
  return learnLeaseMs(replyLatenciesMs(root));
}

export const DEFAULT_ANSWER_APPLIED_STEP = "escalation.default_applied";
/** The single-action undo step (design ii). */
export const DEFAULT_ANSWER_UNDONE_STEP = "escalation.default_undone";
/** Origin a taken default carries — read back like an operator's own typed answer. */
export const DEFAULT_ANSWER_ORIGIN = "default";

/** What {@link applyDefaultAnswer} hands back so a caller can later {@link undoDefaultAnswer}
 *  the SAME default without re-deriving it. */
export interface AppliedDefaultAnswer {
  readonly taskId: string;
  readonly class: EscalationClass;
  readonly option: string;
  readonly origin: "default";
  readonly appliedAtMs: number;
}

/** Apply `e`'s default now if {@link shouldApplyDefault} says yes, ledgering {@link
 *  DEFAULT_ANSWER_APPLIED_STEP}. A refusal writes nothing — no trace of a change that never
 *  happened. */
export function applyDefaultAnswer(
  e: Escalation,
  opts: { readonly seenAtMs?: number; readonly nowMs: number; readonly windowMs: number },
  deps: EscalateDeps,
): DefaultApplyDecision & { readonly answer?: AppliedDefaultAnswer } {
  const decision = shouldApplyDefault(e, opts);
  if (!decision.applied) return decision;
  const answer: AppliedDefaultAnswer = {
    taskId: e.taskId,
    class: e.class,
    option: decision.option,
    origin: DEFAULT_ANSWER_ORIGIN,
    appliedAtMs: opts.nowMs,
  };
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: e.taskId,
    step: DEFAULT_ANSWER_APPLIED_STEP,
    class: e.class,
    option: answer.option,
    origin: answer.origin,
    seen_at_ms: opts.seenAtMs,
    applied_at_ms: answer.appliedAtMs,
    window_ms: opts.windowMs,
  });
  return { ...decision, answer };
}

/** Undo ONE previously-applied default (design ii, "a single action undoes it") — ledgers
 *  {@link DEFAULT_ANSWER_UNDONE_STEP} naming the same option and the applied instant reversed. */
export function undoDefaultAnswer(answer: AppliedDefaultAnswer, deps: EscalateDeps): void {
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: answer.taskId,
    step: DEFAULT_ANSWER_UNDONE_STEP,
    class: answer.class,
    option: answer.option,
    origin: answer.origin,
    undoes_applied_at_ms: answer.appliedAtMs,
  });
}

// ── RESIDUAL ESCALATION JUDGE (W1-T349, MASTER-PLAN §4B) ───────────────────────────────────
//
// Routing only, for the residue the reconciler cannot retire; it reads the full {@link Escalation}
// at the one choke point, {@link escalate}. POLARITY: demoting what the operator needed hides work,
// so this judge may only DEMOTE and {@link judgeEscalation} fails OPEN to `deliver` on every
// unreadable verdict. It never runs on a duplicate, and {@link isEscalationJudgeExempt} is checked
// before the judge is called, so MANUAL/GRILL are delivered by never being asked.
// Why: docs/forensics/escalate.md.

/** What {@link judgeEscalation} decides. No value means "drop". W1-T15393: `answer` only for an answerable
 *  escalation, whose issue still opens as a fleet notice. */
export type EscalationJudgeDecision = "demote" | "deliver" | "answer";

/** The step {@link escalateWithJudge} writes for EVERY judged escalation, both arms — proving the
 *  judge had NEVER run took three reads because no such row existed. READER: the operator, and
 *  W1-T3167's re-judge rung, which needs demotion history to avoid re-asking a settled question.
 *  Retained across rotation in DECISION_RELEVANT_LEDGER_STEPS (lib/ledger.ts), same change. */
export const ESCALATION_JUDGED_STEP = "escalation.judged";

/** W1-T8868 — the step {@link triageRoute} writes for EVERY newly-opened escalation, in shadow and act
 *  mode alike: the would-be (or taken) triage outcome. READER: the operator calibrating the shadow. */
export const ESCALATION_TRIAGED_STEP = "escalation.triaged";

/** The judge's verdict. `reason` is ledgered verbatim and, on a demotion, becomes the FIRST
 *  comment on the fleet-notice issue (design clause ii) — so the demotion is never silent. */
export interface EscalationJudgeVerdict {
  decision: EscalationJudgeDecision;
  reason: string;
  /** W1-T15393: the fleet directive id; present only on `answer`. */
  directive?: string;
  /** W1-T15631: what kind of ask this is; evidence only. */
  category?: EscalationAskCategory;
}

/** W1-T15631: the judge's ask category. `other` is the judge's own "none of these". */
export const ESCALATION_ASK_CATEGORIES = ["gate", "security", "ruling", "product", "other"] as const;
export type EscalationAskCategory = (typeof ESCALATION_ASK_CATEGORIES)[number];
const ASK_CATEGORY_PROMPT: readonly string[] = [
  `Also name what kind of ask this is, on its own line:`,
  `  ESCALATION_JUDGE_CATEGORY: <${ESCALATION_ASK_CATEGORIES.join("|")}: a gate or check, security, an operator ruling, a product decision, or other>`,
  ``,
];

/** Classes exempt from judgement ENTIRELY — MANUAL and GRILL are operator-owned by rule. Anything
 *  the operator's own CLI escalated is exempt STRUCTURALLY, not by a field read here:
 *  `escalateCommand` (run-task.ts) calls {@link escalate}, never {@link escalateWithJudge}. */
export function isEscalationJudgeExempt(e: Escalation): boolean {
  return e.class === "MANUAL" || e.class === "HARD_STOP" || e.class === "GRILL";
}

/** Render the judge's prompt — the FULL typed {@link Escalation} at the one choke point every
 *  producer crosses. Carries the asymmetry explicitly: WHEN IN DOUBT, DELIVER. */
export function buildEscalationJudgePrompt(e: Escalation): string {
  const options = e.options.map((o, i) => `  ${i + 1}. ${o.label} — ${o.detail}`).join("\n") || "  (none)";
  const lines = [
    `You are the RESIDUAL ESCALATION JUDGE (MASTER-PLAN §4B, W1-T349) — a ROUTING-ONLY judge`,
    `deciding whether ONE already-created needs-human escalation is worth the operator's REAL-TIME`,
    `attention right now, or can wait as a lower-priority fleet notice instead.`,
    ``,
    `YOU MAY ONLY DEMOTE, NEVER DROP. A demoted item still opens as a GitHub issue — it is never`,
    `suppressed, never deleted, never silenced. It only moves off the operator's real-time board`,
    `into a durable, searchable, listable "fleet notice" queue; recovery is a relabel away.`,
    ``,
    `THE ASYMMETRY THAT GOVERNS THIS DECISION: a FALSE NEGATIVE (demoting something the operator`,
    `actually needed) hides work he cannot know to look for — this is the COSTLY direction. A FALSE`,
    `POSITIVE (delivering something that turns out not to matter) costs him one skim — cheap.`,
    `WHEN IN DOUBT, DELIVER.`,
    ``,
    `CLASS: ${e.class}`,
    `TASK: ${e.taskId}`,
    `ASK TYPE: ${classifyAsk(e)}`,
    e.cause ? `CAUSE: ${e.cause}` : undefined,
    `SUMMARY: ${e.summary}`,
    ``,
    `DETAIL:`,
    e.detail || "(none)",
    ``,
    `OPTIONS:`,
    options,
    ``,
    `RECOMMENDATION: ${e.recommendation}`,
    ``,
    ...ASK_CATEGORY_PROMPT,
    ...(e.answerable === "fix-constraint" ? FLEET_ANSWER_PROMPT : DELIVER_OR_DEMOTE_PROMPT),
  ];
  return lines.filter((l): l is string => l !== undefined).join("\n");
}

const DELIVER_OR_DEMOTE_PROMPT: readonly string[] = [
  `Decide — exactly one of:`,
  `  deliver  — this needs the operator's real-time attention now`,
  `  demote   — this can wait; file it as a fleet notice instead`,
  ``,
  `MACHINE-READABLE OUTPUT (required, in addition to any prose): emit exactly one of each of`,
  `these lines, and nothing else on the line:`,
  `  ESCALATION_JUDGE_DECISION: <deliver|demote>`,
  `  ESCALATION_JUDGE_REASON: <one concrete, specific reason — this becomes the first comment`,
  `    on the issue if demoted>`,
];

/** W1-T15393: `answer` re-arms the fix rung with a fleet directive, as the operator's reply would. */
const FLEET_ANSWER_PROMPT: readonly string[] = [
  `This is a pull request's clarification question, and an answer re-arms its fix round. You may`,
  `ANSWER it yourself when the evidence above shows the next fix round only needs one of the`,
  `directives below, which keep the contract exactly as written. Never answer when the right move`,
  `changes the acceptance criteria, a proof, a test or its expectations, a baseline, a bound or any`,
  `gate, touches security, changes an operator ruling, or needs a product decision: deliver those.`,
  `If the evidence does not say what to do, deliver. You write no instruction of your own.`,
  ``,
  `Decide — exactly one of:`,
  `  answer   — the next fix round runs with your directive; the issue opens as a fleet notice`,
  `  deliver  — this needs the operator's real-time attention now`,
  `  demote   — this can wait; file it as a fleet notice instead`,
  ``,
  `MACHINE-READABLE OUTPUT (required, in addition to any prose): emit exactly one of each of`,
  `these lines, and nothing else on the line:`,
  `  ESCALATION_JUDGE_DECISION: <answer|deliver|demote>`,
  `  ESCALATION_JUDGE_REASON: <one concrete, specific reason — this becomes the first comment`,
  `    on the issue unless delivered>`,
  `  ESCALATION_JUDGE_DIRECTIVE: <for answer only: ${Object.keys(FLEET_ANSWER_DIRECTIVES).join("|")}>`,
  ...Object.entries(FLEET_ANSWER_DIRECTIVES).map(([id, text]) => `    ${id} — ${text}`),
  `  Any other answer is the operator's: deliver it.`,
];

const VALID_JUDGE_DECISIONS = new Set<EscalationJudgeDecision>(["demote", "deliver"]);

/** FAIL-OPEN default: a spawn error, a timeout, an unparseable verdict or a governor refusal all
 *  resolve to this — needs-human, unchanged. The OPPOSITE polarity from risk-judge.ts's fail-closed
 *  default, because the costly direction here is silently hiding work. */
const FAIL_OPEN_JUDGE_VERDICT: EscalationJudgeVerdict = {
  decision: "deliver",
  reason:
    "judge output carried no parseable ESCALATION_JUDGE_DECISION — failing open to deliver " +
    "(never silently hide work from the operator)",
};

type EscalationJudgeOutputState = "accepted" | "unparseable";
interface EscalationJudgeReceipt {
  state: EscalationJudgeOutputState;
  decision: EscalationJudgeDecision;
  runId: string;
  assignmentId?: string;
}
// Keep telemetry off the public verdict shape. Reusing a verdict object preserves its receipt;
// a clone or an injected verdict has no producer receipt and must remain explicitly unknown.
const escalationJudgeReceipts = new WeakMap<EscalationJudgeVerdict, EscalationJudgeReceipt>();

/** Original model-output evidence, not the final triage decision or verified correctness.
 * Only the real judge producer can supply it; arbitrary properties are never ledgered. */
export function escalationJudgeReceiptFields(verdict: EscalationJudgeVerdict): Record<string, string> {
  const receipt = escalationJudgeReceipts.get(verdict);
  if (!receipt) return { judge_output_state: "unknown" };
  return {
    judge_output_state: receipt.state,
    judge_output_decision: receipt.decision,
    judge_run_id: receipt.runId,
    ...(receipt.assignmentId === undefined ? {} : { judge_selection_assignment_id: receipt.assignmentId }),
  };
}

/** Parse the judge's `ESCALATION_JUDGE_DECISION`/`ESCALATION_JUDGE_REASON` lines. A missing or
 *  unrecognised decision fails OPEN ({@link FAIL_OPEN_JUDGE_VERDICT} — `deliver`, never `demote`). */
export function parseEscalationJudgeVerdict(text: string, answerOffered = false): EscalationJudgeVerdict {
  return parseEscalationJudgeOutput(text, answerOffered).verdict;
}

/** W1-T15393: `answer` parses only when offered and with a directive; else it fails open to deliver. */
function parseEscalationJudgeOutput(text: string, answerOffered = false): { verdict: EscalationJudgeVerdict; state: EscalationJudgeOutputState } {
  const decisionMatch = text.match(/ESCALATION_JUDGE_DECISION:\s*(\w+)/i);
  const decision = decisionMatch?.[1]?.toLowerCase() as EscalationJudgeDecision | undefined;
  const directive = text.match(/ESCALATION_JUDGE_DIRECTIVE:[ \t]*(\S+)/i)?.[1]?.toLowerCase();
  const answered = answerOffered && decision === "answer" && directive !== undefined;
  if (!decision || (!VALID_JUDGE_DECISIONS.has(decision) && !answered)) {
    return { verdict: { ...FAIL_OPEN_JUDGE_VERDICT }, state: "unparseable" };
  }
  const reasonMatch = text.match(/ESCALATION_JUDGE_REASON:\s*(.+)/i);
  const reason = reasonMatch?.[1]?.trim() || "(no reason stated)";
  const named = text.match(/ESCALATION_JUDGE_CATEGORY:[ \t]*([a-z]+)/i)?.[1]?.toLowerCase();
  const category = ESCALATION_ASK_CATEGORIES.find((c) => c === named);
  const verdict: EscalationJudgeVerdict = answered ? { decision, reason, directive } : { decision, reason };
  return { verdict: category === undefined ? verdict : { ...verdict, category }, state: "accepted" };
}

/** Injectable judge dependency — real callers wire this to {@link realEscalationJudge}; tests
 *  inject a fake, exactly as risk-judge.ts's `RiskJudgeDeps.judge`/flight-judge.ts's
 *  `FlightJudgeDeps.judge`. */
export interface EscalationJudgeDeps {
  judge: (e: Escalation) => Promise<EscalationJudgeVerdict>;
}

/** Decide demote|deliver for ONE escalation. EXEMPT classes are delivered WITHOUT ever calling
 *  `deps.judge`, so a judge stub that would demote a MANUAL item cannot influence the outcome. A
 *  judge-unavailable error is caught HERE and fails OPEN to `deliver` — the cannot-observe →
 *  DELIVER polarity, mirroring risk-judge.ts's cannot-observe → ESCALATE. */
export async function judgeEscalation(e: Escalation, deps: EscalationJudgeDeps): Promise<EscalationJudgeVerdict> {
  if (isEscalationJudgeExempt(e)) {
    return { decision: "deliver", reason: `${e.class} is operator-owned by rule — exempt from judgement` };
  }
  try {
    const verdict = await deps.judge(e);
    const answered = verdict?.decision === "answer" && e.answerable === "fix-constraint" &&
      typeof verdict.directive === "string" && verdict.directive !== "";
    if (!verdict || (!VALID_JUDGE_DECISIONS.has(verdict.decision) && !answered) || typeof verdict.reason !== "string") {
      return { ...FAIL_OPEN_JUDGE_VERDICT };
    }
    return verdict;
  } catch (err) {
    return {
      decision: "deliver",
      reason: `judge unavailable (${err instanceof Error ? err.message : String(err)}) — failing open to ` +
        "deliver, never silently hiding work from the operator",
    };
  }
}

// ── The real spawn (read-only BY CONSTRUCTION — no tools at all, mirrors risk-judge.ts) ────────

/** The judge's SDK tool allowlist — EMPTY by construction, like risk-judge.ts's: everything it needs
 *  is baked into the prompt, so it has no ability to explore the worktree or take any action. */
export const ESCALATION_JUDGE_TOOLS: string[] = [];

/** W1-T4645: one judge decision's run id — a digest of exactly what was judged. */
export function escalationJudgeRunId(e: Escalation): string {
  const digest = createHash("sha256").update(buildEscalationJudgePrompt(e)).digest("hex").slice(0, 12);
  return `escalation-summary-${e.taskId}-${digest}`;
}

/** Build the {@link SpawnWorkerArgs} for a real escalation-judge spawn — a pure function so the
 *  "no tools, cheapest mount" contract is unit-testable without a spawn. */
export function buildEscalationJudgeSpawnArgs(opts: {
  escalation: Escalation;
  mount: Mount;
  cwd: string;
  settingsFile: string;
}): SpawnWorkerArgs {
  return withReceiptIdentity({
    cwd: opts.cwd,
    permissionMode: "bypassPermissions",
    settingsFile: opts.settingsFile,
    prompt: buildEscalationJudgePrompt(opts.escalation),
    model: opts.mount.model,
    effort: opts.mount.effort,
    maxTurns: opts.mount.maxTurns,
    tools: ESCALATION_JUDGE_TOOLS,
    // W1-T3614: mount affinity, the same field every other routed spawn passes. Undefined leaves
    // the capacity auction untouched, so an unrouted table behaves exactly as it always did.
    ...(opts.mount.provider === undefined ? {} : { mountProvider: opts.mount.provider }),
  }, { taskId: opts.escalation.taskId, runId: escalationJudgeRunId(opts.escalation), guardrailLane: "escalation-judge" });
}

/** Spawn the real judge and parse its verdict. Untested by unit (it shells out via the SDK); {@link
 *  buildEscalationJudgeSpawnArgs} and {@link parseEscalationJudgeVerdict} carry the contract. */
export async function spawnEscalationJudgeWorker(opts: {
  escalation: Escalation;
  mount: Mount;
  cwd: string;
  settingsFile: string;
  spawn?: typeof spawnWorker;
}): Promise<WorkerResult> {
  const spawn = opts.spawn ?? benchmarkNonDispatchSpawn("escalation-summary");
  return spawn(buildEscalationJudgeSpawnArgs(opts));
}

/** Build a `judge` wired to a real spawn on the CHEAPEST configured mount — one cheap-mount call per
 *  delivered escalation. Reuses {@link resolveRiskJudgeMount} rather than re-deriving the same
 *  routing-table walk: that resolver is generic, never risk-specific, despite its name. */
export function realEscalationJudge(opts: {
  mounts: Mounts;
  cwd: string;
  settingsFile: string;
  spawn?: typeof spawnWorker;
}): (e: Escalation) => Promise<EscalationJudgeVerdict> {
  // W1-T3614: the table's OWN escalation-judge row wins when present, so this lane can carry a
  // `provider` without moving the workers `resolveRiskJudgeMount` scans. Absent, behaviour is
  // byte-identical to before: the cheapest routed cell.
  const mount = opts.mounts.escalation_judge ?? resolveRiskJudgeMount(opts.mounts);
  return async (e: Escalation) => {
    const runId = escalationJudgeRunId(e);
    const result = await spawnEscalationJudgeWorker({
      escalation: e,
      mount,
      cwd: opts.cwd,
      settingsFile: opts.settingsFile,
      spawn: opts.spawn,
    });
    const parsed = parseEscalationJudgeOutput(result.text, e.answerable === "fix-constraint");
    const assignmentId = result.selectionAssignmentId;
    escalationJudgeReceipts.set(parsed.verdict, {
      state: parsed.state, decision: parsed.verdict.decision, runId,
      ...(typeof assignmentId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(assignmentId)
        ? { assignmentId } : {}),
    });
    return parsed.verdict;
  };
}

/** impl-DY: pure PR referent readback from {@link renderIssueBody}, not a completion check.
 * INVARIANT: require a FULL `/pull/<n>` URL; bare `#707` may name an unrelated sibling issue.
 * Why: docs/forensics/escalate.md. */
export function prReferentFromIssueText(text: string | undefined): number | undefined {
  const m = /\/pull\/(\d+)/.exec(escalationBodyInLegacyOrder(text) ?? "");
  if (!m) return undefined;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** Conservative title bound from the observed createIssue refusal; UTF-16 also bounds astral text safely. */
const GITHUB_ISSUE_TITLE_LIMIT = 256;
const GITHUB_ISSUE_BODY_LIMIT = 65_536;
function unboundedEscalationTitle(e: Pick<Escalation, "class" | "taskId" | "summary">): string {
  return `[${e.class}] ${e.taskId}: ${e.summary}`;
}

export function escalationIssueTitle(e: Pick<Escalation, "class" | "taskId" | "summary">): string {
  const title = unboundedEscalationTitle(e);
  if (title.length <= GITHUB_ISSUE_TITLE_LIMIT) return title;
  return title.replace(/[\r\n\u2028\u2029]/g, " ").slice(0, GITHUB_ISSUE_TITLE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function fullEscalationSummaryLine(e: Pick<Escalation, "summary">): string {
  const text = JSON.stringify(e.summary).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return `**Full summary (JSON):** ${text}`;
}

const ISSUE_FOOTER = [
  "_Opened automatically by Remudero (MASTER-PLAN §4 escalation taxonomy). Closing this issue does_",
  "_not resolve the underlying block by itself — act on it, then resume via `rmd drain`._",
];

/** The hidden line that ends each section of a W1-T12041 body. Its nonce is a digest of the whole
 *  body's content, so no summary, option, detail or notice can carry a marker of the body it sits
 *  in: it would have to contain its own digest. Markers of another body (a quoted issue) differ.
 *  Global (read with matchAll); exported so a test drives both arms of the grammar by identifier. */
export const LAYOUT_MARKER_RE = /<!-- rmd-escalation-layout:v1:([0-9a-f]{16}):([a-z]+) -->/g;
const LAYOUT_SECTIONS = ["options", "recommendation", "details", "tail", "fields"] as const;

/** Open with the decision summary or the producer's summary, then Options, Recommendation, the raw
 * detail under Details, the footer and notices, and the machine fields last under their own heading.
 * A body that would not fit GitHub's body limit with its hidden lines is rendered in the same order
 * without them; one that still would not fit is rendered in the fields-first order, byte for byte as
 * before (see {@link renderLegacyIssueBody}): no detail is shortened either way.
 * W1-T972: always name Host.
 * TRAP: without Host, operators followed crash-loop reports to healthy machines.
 * Why: docs/forensics/escalate.md. */
const NO_EFFECT_OPTION_MARKER = "<!-- rmd-option-effect: none -->";

function renderEscalationOptionLine(option: EscalationOption): string {
  const effect = option.effect === "none" ? NO_EFFECT_OPTION_MARKER + " " : "";
  return `- **${option.label}** — ${effect}${option.detail}`;
}

export function renderIssueBody(e: Escalation, notices: readonly string[] = []): string {
  const decisionSummary = validateDecisionSummary(e.decisionSummary ?? null);
  const lead = decisionSummary
    ? ["## Decision Summary", decisionSummary.headline, "", decisionSummary.what_happened, "", `**Decision:** ${decisionSummary.decision}`].join("\n")
    : e.summary.replace(/[\r\n\u2028\u2029]/g, " ");
  const fields = escalationFieldLines(e);
  const sections = [
    [decisionSummary ? "card" : "summary", lead],
    ["options", ["", "", "## Options", ...e.options.map(renderEscalationOptionLine)].join("\n")],
    ["recommendation", `\n\n## Recommendation\n${e.recommendation}`],
    ["details", `\n\n## Details\n${e.detail}`],
    ["tail", `\n\n${escalationTailLines(e, notices).join("\n")}`],
    ["fields", `\n\n## Machine fields\n${fields.join("\n")}`],
  ] as const;
  // A real paragraph break ends the diagnostic before its hidden marker (for example, the
  // one-line-per-check CI evidence). The nonce is a digest of the whole content.
  const nonce = createHash("sha256").update(JSON.stringify(sections)).digest("hex").slice(0, 16);
  const body = sections.map(([name, text]) =>
    text + `${name === "details" ? "\n\n" : "\n"}<!-- rmd-escalation-layout:v1:${nonce}:${name} -->`).join("");
  if (body.length <= GITHUB_ISSUE_BODY_LIMIT) return body;
  // The hidden lines are most of the new order's overhead, and they only harden the readers. Rather
  // than cut the detail (and with it, say, the only link to the PR the escalation is about), a body
  // over the limit first drops them and keeps the order: the readers find each section by its own
  // heading. Only a body that still does not fit keeps the exact bytes it had before this layout.
  const unmarked = sections.map(([, text]) => text).join("");
  return unmarked.length <= GITHUB_ISSUE_BODY_LIMIT ? unmarked : renderLegacyIssueBody(e, notices);
}

function escalationFieldLines(e: Escalation): string[] {
  return [
    `**Class:** ${e.class}`,
    `**Task:** ${e.taskId}`,
    `**Host:** ${hostname()}`,
    e.runId ? `**Run:** ${e.runId}` : undefined,
    // W1-T195/W1-T3579: the composite dedup key's optional dimensions, omitted entirely (never a
    // blank/placeholder line) when the caller didn't set them.
    e.headSha ? `**Head:** ${e.headSha}` : undefined,
    e.checks?.length ? `**Check:** ${e.checks.join(", ")}` : undefined,
    e.cause ? `**Cause:** ${e.cause}` : undefined,
    e.contractRevision ? `**Contract:** ${e.contractRevision}` : undefined,
    ...(escalationIssueTitle(e) !== unboundedEscalationTitle(e) ? [fullEscalationSummaryLine(e)] : []),
  ].filter((l): l is string => l !== undefined);
}

function escalationTailLines(e: Escalation, notices: readonly string[]): string[] {
  return [
    ...ISSUE_FOOTER,
    // W1-T4471: how to answer — QUESTION issues only (an ACTION is performed, not answered);
    // owner-only per G-6, see lib/escalation-answers.ts.
    ...(classifyAsk(e) === "question"
      ? [
          "",
          "**To answer:** reply on this issue (repository owner only — every other reply is",
          "counted and ignored) or reply in the console's escalation panel. Either lands in the",
          "same place the next fix round reads.",
        ]
      : []),
    ...notices.flatMap((notice) => ["", notice]),
  ];
}

/** The fields-first body every escalation had before W1-T12041, with each notice appended after a
 *  blank line exactly as createEscalationIssue appended it. W1-T313: a valid decision card precedes
 *  the byte-identical detail; a malformed card falls back to raw-only. */
export function renderLegacyIssueBody(e: Escalation, notices: readonly string[] = []): string {
  const decisionSummary = validateDecisionSummary(e.decisionSummary ?? null);
  return [
    ...escalationFieldLines(e),
    "",
    ...(decisionSummary
      ? ["## Decision Summary", decisionSummary.headline, "", decisionSummary.what_happened, "", `**Decision:** ${decisionSummary.decision}`, ""]
      : []),
    e.detail,
    "",
    "## Options",
    ...e.options.map(renderEscalationOptionLine),
    "",
    "## Recommendation",
    e.recommendation,
    "",
    ...escalationTailLines(e, notices),
  ].join("\n");
}

/** The line that opens each section after the lead, in order. When a section's hidden marker has
 *  been deleted, the section ends where the next one's line begins: the first such line for the
 *  short producer sections, the last one for Details and the footer, which may quote either. */
const SECTION_OPENERS: readonly { re: RegExp; last: boolean }[] = [
  { re: /^## Options[ \t]*\r?$/gm, last: false },
  { re: /^## Recommendation[ \t]*\r?$/gm, last: false },
  { re: /^## Details[ \t]*\r?$/gm, last: false },
  { re: /^_Opened automatically by Remudero /gm, last: true },
  { re: /^## Machine fields[ \t]*\r?$/gm, last: true },
];

/** Locate a W1-T12041 body's sections. Each section ends at its own hidden marker (the markers that
 *  share the last marker's nonce); a section whose marker was deleted ends where the next section's
 *  opening line begins, so deleting any marker, or all of them, still finds the machine fields.
 *  Undefined unless the lead (the text before Options) has the shape renderIssueBody writes: any
 *  fields-first body is then read as before, whatever new-order issue its later prose pastes.
 *  The body's own markers are those of the first nonce (see {@link writerMarkers}) whose layout
 *  is complete and opens the body; a quoted or pasted issue's markers come later or fail the lead
 *  check, so the last marker never decides which issue the readers believe. With no valid marker
 *  set, the sections are found by their headings alone (a body whose markers were all deleted). */
type EscalationLayout = { eol: string; card: boolean; texts: string[]; fieldsStart: number; fieldsBody: number; fieldsAt: number; rest: string };
/** renderIssueBody writes every marker on a line of its own; a marker inside a line (one quoted in
 *  the one-line summary) is text. The nonce with the most markers is tried first, ties by position. */
function writerMarkers(body: string): RegExpMatchArray[] {
  return [...body.matchAll(LAYOUT_MARKER_RE)].filter((m) => m.index! > 0 && body[m.index! - 1] === "\n");
}
function layoutOf(body: string): EscalationLayout | undefined {
  const counts = new Map<string, number>();
  for (const m of writerMarkers(body)) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1);
  const nonces = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!);
  for (const nonce of [...nonces, undefined]) {
    const layout = layoutWithNonce(body, nonce);
    if (layout !== undefined) return layout;
  }
  return undefined;
}

/** A card lead is the decision card exactly as renderIssueBody writes it, and never carries a
 *  fields-first header: an operator note under that heading above a legacy header is not a card.
 *  Exported so a test drives both arms of the grammar by identifier. */
export const CARD_LEAD_RE = /^## Decision Summary\r?\n[\s\S]{1,400}?\r?\n\r?\n[\s\S]{1,1200}\r?\n\r?\n\*\*Decision:\*\* [\s\S]{1,600}$/;
/** The fields-first header is the run of `**Class:**`, `**Task:**` and `**Host:**` lines
 *  escalationFieldLines writes (W1-T972: Host is always named), blank lines allowed between them.
 *  A card whose own words quote a Class line and a Task line is still a card: only the whole run
 *  is a header, so a quoted pair never makes the writer's own body read as a fields-first one. */
function holdsFieldsHeader(lead: string): boolean {
  return /^\*\*Class:\*\*.*\r?\n(?:[ \t]*\r?\n)*\*\*Task:\*\*.*\r?\n(?:[ \t]*\r?\n)*\*\*Host:\*\*/m.test(lead);
}

function layoutWithNonce(body: string, nonce: string | undefined): EscalationLayout | undefined {
  const own = writerMarkers(body).filter((m) => m[1] === nonce);
  const names = ["lead", ...LAYOUT_SECTIONS] as const;
  const slot = (m: RegExpMatchArray) => (m[2] === "card" || m[2] === "summary" ? 0 : names.indexOf(m[2] as typeof names[number]));
  const at = own.map(slot);
  if (at.some((s, i) => s < 1 && !(s === 0 && i === 0)) || at.some((s, i) => i > 0 && s <= at[i - 1]!)) return undefined;
  const bySlot = new Map(own.map((m, i) => [at[i]!, m] as const));
  const first = own[0];
  const eol = first ? (body.slice(first.index! - 2, first.index!) === "\r\n" ? "\r\n" : "\n") : (body.includes("\r\n") ? "\r\n" : "\n");
  const texts: string[] = [];
  let start = 0, fieldsStart = 0, fieldsAt = body.length, rest = "";
  for (let k = 0; k < names.length; k++) {
    const marker = bySlot.get(k);
    if (k === names.length - 1) fieldsStart = start;
    if (marker) {
      const separator = names[k] === "details" ? eol + eol : eol;
      const text = body.slice(start, marker.index);
      texts.push(text.endsWith(separator) ? text.slice(0, -separator.length) : text);
      if (k === names.length - 1) { fieldsAt = marker.index! - (text.endsWith(eol) ? eol.length : 0); rest = body.slice(marker.index! + marker[0].length); }
      start = marker.index! + marker[0].length;
      continue;
    }
    if (k === names.length - 1) {
      const text = body.slice(start);
      texts.push(text.endsWith(eol) ? text.slice(0, -eol.length) : text);
      fieldsAt = start + texts.at(-1)!.length;
      break;
    }
    const nextMarker = [...bySlot.entries()].filter(([s]) => s > k).sort(([a], [b]) => a - b)[0]?.[1];
    const windowEnd = nextMarker ? nextMarker.index! : body.length;
    const opener = SECTION_OPENERS[k]!;
    const window = body.slice(start, windowEnd);
    const hits = [...window.matchAll(opener.re)];
    const hit = opener.last ? hits.at(-1) : hits[0];
    if (!hit) return undefined;
    const text = window.slice(0, hit.index).replace(/(?:\r?\n|[ \t])+$/, "");
    texts.push(text);
    start += text.length;
  }
  // renderIssueBody's lead is one line (the summary, newlines folded) or a card under its heading.
  // A fields-first body's text before Options is neither, whatever issue its later prose pastes.
  const lead = bySlot.get(0)?.[2];
  const card = lead ? lead === "card" : texts[0]!.startsWith(`## Decision Summary${eol}`);
  if (card ? !CARD_LEAD_RE.test(texts[0]!) || holdsFieldsHeader(texts[0]!) : /[\r\n]/.test(texts[0]!)) return undefined;
  const heading = /^(?:[ \t]*\r?\n)*## Machine fields[ \t]*\r?\n/.exec(body.slice(fieldsStart, fieldsAt));
  if (!heading || !body.startsWith("**Class:**", fieldsStart + heading[0].length)) return undefined;
  return { eol, card, texts, fieldsStart, fieldsBody: fieldsStart + heading[0].length, fieldsAt, rest };
}

function withoutPrefix(text: string, ...prefixes: string[]): string {
  const prefix = prefixes.find((p) => text.startsWith(p));
  return prefix === undefined ? text : text.slice(prefix.length);
}

/** Rebuild the fields-first order expected by existing readers: fields, decision card, detail,
 *  options, recommendation, footer and notices. An original fields-first body is returned verbatim. */
export function escalationBodyInLegacyOrder(body: string): string;
export function escalationBodyInLegacyOrder(body: string | undefined): string | undefined;
export function escalationBodyInLegacyOrder(body: string | undefined): string | undefined {
  const layout = body === undefined ? undefined : layoutOf(body);
  if (layout === undefined) return body;
  const { eol, card, texts: [lead, options, recommendation, details, tail] } = layout;
  const gap = eol + eol;
  const fields = body!.slice(layout.fieldsBody, layout.fieldsAt);
  return fields + gap + (card ? lead! + gap : "")
    + withoutPrefix(details!, `${gap}## Details${eol}`, gap) + options! + recommendation! + gap + withoutPrefix(tail!, gap) + layout.rest;
}

/** Apply `edit` to the producer's machine-field lines only: a W1-T12041 body's fields block (each
 *  line still ends with a newline), or the whole of any other body, as before. A writer that
 *  rewrites a field (a stall's `**Head:**`, a primary-shadow `**Task:**`) then never rewrites a
 *  same-labelled line quoted in the detail above the fields. */
export function editEscalationMachineFields(body: string, edit: (fields: string) => string): string {
  const layout = layoutOf(body);
  if (layout === undefined) return edit(body);
  const { eol, fieldsBody: start, fieldsAt } = layout;
  const fields = body.slice(start, fieldsAt);
  const terminated = fields.endsWith(eol);
  const edited = edit(terminated ? fields : fields + eol);
  const updated = !terminated && edited.endsWith(eol) ? edited.slice(0, -eol.length) : edited;
  return body.slice(0, start) + updated + body.slice(fieldsAt);
}

/** Summarize ONE escalation into a {@link DecisionSummary}, FAIL-OPEN like feedback.ts's
 *  `summarizeFeedbackProposal`: a throw, a rejection or an invalid response all resolve to `null`
 *  and never block escalation creation. INVARIANT: `options` is NEVER taken from the summarizer's
 *  response — §4 already refuses an escalation with no options, so this rung passes the escalation's
 *  OWN options through verbatim rather than trusting a paraphrase (W1-T313). */
export async function summarizeEscalation(e: Escalation, deps: SummarizeDeps): Promise<DecisionSummary | null> {
  try {
    const out = await deps.summarize({ context: `${e.summary}\n\n${e.detail}` });
    if (typeof out !== "object" || out === null) return null;
    const o = out as Record<string, unknown>;
    const composed = {
      headline: o.headline,
      what_happened: o.what_happened,
      decision: o.decision,
      options: e.options.map((opt) => ({ label: opt.label, consequence: opt.detail })),
    };
    return validateDecisionSummary(composed);
  } catch {
    return null;
  }
}

/** W1-T5283: `G` is {@link AsyncIssueGateway} for {@link escalateAsync}, which awaits each call. */
export interface EscalateDeps<G extends AsyncIssueGateway = IssueGateway> {
  issues: G;
  ledgerPath: string;
  runId: string;
  /** OPTIONAL (W1-T2494) — path to the JSONL thread store {@link appendThreadMessage} writes to.
   *  Every caller predating this task omits it: {@link recordThreadMessage} no-ops when unset. */
  threadStorePath?: string;
  /** OPTIONAL (W1-T8868) — how this call triages its escalation. Absent is SHADOW mode: the would-be
   *  outcome is ledgered as `escalation.triaged` and the escalation is delivered exactly as before. */
  triage?: EscalateTriageSettings;
  /** OPTIONAL (W1-T13218) — the clock the rolling observation comment reads; defaults to real time. */
  clock?: Clock;
  /** OPTIONAL (W1-T4069) — why this condition is not a page yet. The issue opens under {@link FLEET_NOTICE_LABEL} with
   *  this as its first comment, without triage: its caller pages it if it lasts. */
  heldNotice?: string;
  /** Receipt for a recovery-owned question, including an existing needs-human match. */
  onRecoveryIssue?: (url: string) => void;
}

/** W1-T8868 — the knobs {@link triageRoute} reads. Every field is optional; an absent `execute`
 *  entry means that action is not wired, and an auto-resolve for it is DELIVERED instead. */
export interface EscalateTriageSettings {
  /** `shadow` (default) ledgers and still delivers; `act` follows the outcome. */
  mode?: EscalationTriageMode;
  /** The shared pass allowance; absence refuses execution. */
  pass?: TriagePass;
  /** Caller-known evidence the escalation text cannot carry (seen window, re-kick history). */
  evidence?: (e: Escalation) => TriageEvidence;
  judge?: EscalationJudgeDeps["judge"];
  /** The reversible executors, keyed by the CLOSED {@link TriageAction} set. Each returns a one-line
   *  account of the effect AND how to undo it; a throw means the action failed → deliver. */
  execute?: Partial<Record<TriageAction, (e: Escalation, taken?: TriageActionContext) => string | Promise<string>>>;
  observe?: (e: Escalation, action: TriageAction, effect: string) => string | undefined | Promise<string | undefined>;
  /** Production actions can require an async driver before starting any effect. */
  asyncExecutors?: boolean;
}

/** W1-T15393: the judge's constraint for `fleet_answer`. */
export interface TriageActionContext { readonly constraint?: string }

let productionTriage: ((deps: EscalateDeps<AsyncIssueGateway>) => EscalateTriageSettings) | undefined;

export function configureEscalationTriage(factory: typeof productionTriage): void {
  productionTriage = factory;
}

/** The producer's summary owns the referent; quoted detail is evidence about other work. */
function extractPrRef(summary: string, detail = ""): string | undefined {
  const scan = (text: string): string | undefined =>
    /\/pull\/(\d+)\b/.exec(text)?.[1] ?? /\bPR\s*#(\d+)\b/i.exec(text)?.[1] ?? /\bPR\s+(\d+)\b/i.exec(text)?.[1];
  const own = scan(summary);
  if (own) return own;
  let fence: string | undefined;
  const unquoted: string[] = [];
  for (const line of detail.split(/\r?\n/)) {
    if (/^[ \t]*>/.test(line)) continue;
    const marker = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && marker[2]!.trim() === "") fence = undefined;
    } else if (marker) {
      fence = marker[1]!;
    } else {
      unquoted.push(line.replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, " "));
    }
  }
  return scan(unquoted.join("\n"));
}

/** W1-T1103 (iii): can the written taskId name a retirable referent? Reject empty/whitespace
 * (`**Task:**` requires `\S+`) and stringified missing values `"undefined"`/`"null"`.
 * Real task IDs and GRILL's `TRIAGE-<feedbackId>` avoid these. Why: docs/forensics/escalate.md. */
function isKnownBrokenTaskId(taskId: string): boolean {
  const trimmed = taskId.trim();
  return trimmed === "" || trimmed === "undefined" || trimmed === "null";
}

/** RESOLVE A REFERENT OR SAY SO (W1-T1103, design iii). Returns the taskId {@link escalate} should
 *  render, or `undefined` when nothing resolvable is available — the caller then refuses to open
 *  rather than mint a permanent operator obligation. `e.taskId` passes through byte-identical unless
 *  {@link isKnownBrokenTaskId} names it; only then does the PR-referent fallback apply, using the
 *  same summary-first scan as dedup. Only this task repair may fall back to quoted detail,
 *  preserving delivery when a caller supplied a broken task id and no unquoted referent. */
function resolvedTaskId(e: Escalation): string | undefined {
  if (!isKnownBrokenTaskId(e.taskId)) return e.taskId;
  const prRef = extractPrRef(e.summary, e.detail) ?? extractPrRef(e.detail);
  return prRef ? `PR-${prRef}` : undefined;
}

/** The `**Task:** <id>` line {@link renderIssueBody} writes on every issue — the same
 *  regex the escalation-lifecycle reconciler (run-task.ts) already reads task ids with. */
const TASK_LINE_RE = /^\*\*Task:\*\*\s*(\S+)\s*$/m;

/** The `**Class:** <class>` line {@link renderIssueBody} writes UNCONDITIONALLY (never optional,
 *  unlike Head/Cause) — the second dimension of the W1-T345 referent-less dedup key. */
const CLASS_LINE_RE = /^\*\*Class:\*\*\s*(\S+)\s*$/m;

export function escalationIssueClass(body: string | undefined): string | undefined {
  return CLASS_LINE_RE.exec(escalationBodyInLegacyOrder(body) ?? "")?.[1];
}

/** Only the writer's options and recommendation can carry the no-op declaration. */
export function escalationRecommendedNoEffect(body: string | undefined): string | undefined {
  if (body === undefined || !body.includes(NO_EFFECT_OPTION_MARKER)) return undefined;
  const layout = layoutOf(body);
  const options = layout?.texts[1] ?? /^## Options[ \t]*\r?\n([\s\S]*?)(?=^## Recommendation[ \t]*\r?$)/m.exec(body)?.[1];
  const recommendation = /^## Recommendation[ \t]*\r?\n([^\r\n]+)/m.exec(layout?.texts[2] ?? body)?.[1]?.trim();
  if (!options || !recommendation) return undefined;
  const matching = [...options.matchAll(/^- \*\*(.+?)\*\* — ([^\r\n]*)/gm)]
    .filter((line) => line[1] === recommendation);
  return matching.length === 1 && matching[0]![2]!.startsWith(NO_EFFECT_OPTION_MARKER + " ") ? recommendation : undefined;
}

/** An empty or repeated machine field is present but cannot establish a check list. */
export function escalationCheckField(body: string | undefined): string | undefined {
  if (!body) return undefined;
  const layout = layoutOf(body);
  const fields = layout ? body.slice(layout.fieldsBody, layout.fieldsAt) : body.split(/\r?\n\r?\n/, 1)[0]!;
  const matches = [...fields.matchAll(/^\*\*Check:\*\*[ \t]*([^\r\n]*)/gm)];
  return matches.length > 1 ? "" : matches[0]?.[1]?.trim();
}

/** The `**Head:** <sha>` line {@link renderIssueBody} writes ONLY when {@link Escalation.headSha}
 *  is set (W1-T195) — absent on every issue predating this task or opened by an un-migrated caller. */
const HEAD_SHA_LINE_RE = /^\*\*Head:\*\*\s*(\S+)\s*$/m;

/** The `**Cause:** <review|ci|conflict>` line {@link renderIssueBody} writes ONLY when {@link
 *  Escalation.cause} is set (W1-T195) — absent by default, like {@link HEAD_SHA_LINE_RE}. */
const CAUSE_LINE_RE = /^\*\*Cause:\*\*\s*(\S+)\s*$/m;

/** The `**Contract:** <revision>` line {@link renderIssueBody} writes ONLY when {@link
 *  Escalation.contractRevision} is set (W1-T3579) — absent on every issue predating this task or
 *  opened by a producer this task did not migrate, like {@link HEAD_SHA_LINE_RE}/{@link
 *  CAUSE_LINE_RE}. Exported (unlike its two siblings) so a test can drive both arms of this
 *  validator directly by identifier — see test/fix-rung-open-escalation-stand-down.test.ts. */
/** W1-T3579: revision of the authoritative task identity, sorted files and ordered claim/proof
 * pairs; exclude volatile/decorative fields (status, attempts, satisfied_by, holdout).
 * TRAP: PORTAL-T4 (remudero-site PR #21, 2026-09-14) stayed blocked after a scope amendment
 * authorized the same repair/head. A changed contract must release that stand-down.
 * PURE: hash the caller's live Task/runFixRung opts.task, never disk, reports or PR-body prose;
 * otherwise a worker could authorize its own re-admission (design i). */
export function taskContractRevision(task: {
  id: string;
  files?: readonly string[];
  acceptance?: ReadonlyArray<{ claim: string; proof: string }>;
}): string {
  const files = [...(task.files ?? [])].sort();
  const acceptance = (task.acceptance ?? []).map((c) => ({ claim: c.claim, proof: c.proof }));
  return createHash("sha256").update(JSON.stringify({ id: task.id, files, acceptance })).digest("hex");
}

/** Revision of what a worker is told beyond the contract above. W1-T17081: the rows `ledger_evidence` names are part of
 *  that, so adding or changing them is an amendment; a record without the field keeps the digest it always had. */
export function taskSemanticRevision(task: {
  design?: unknown; amendment?: unknown; narrativeUnavailable?: true; ledger_evidence?: unknown;
}): string | undefined {
  if (task.narrativeUnavailable || [task.design, task.amendment].some(value => value !== undefined && typeof value !== "string")) return undefined;
  return `narrative-v1:${createHash("sha256").update(JSON.stringify({
    design: task.design ?? "", amendment: task.amendment ?? "",
    ...(task.ledger_evidence === undefined ? {} : { ledger_evidence: task.ledger_evidence }),
  })).digest("hex")}`;
}

export const CONTRACT_REVISION_LINE_RE = /^\*\*Contract:\*\*\s*(\S+)\s*$/m;

/** The `**Head:** <sha>` sha an already-open issue's body carries, or `undefined` (W1-T2799). Reads
 *  through the SAME {@link HEAD_SHA_LINE_RE} {@link findDuplicateEscalation} matches on — ONE parser,
 *  so a caller asking "is this issue about the head I am about to strike against?" can never disagree
 *  with `escalate()`'s dedup. Exported because the fix rung's pre-strike gate must be STRICTER:
 *  {@link matchesOptionalDimension} is permissive on an absent dimension, the wrong polarity there. */
export function escalationHeadSha(body: string | undefined): string | undefined {
  return HEAD_SHA_LINE_RE.exec(escalationBodyInLegacyOrder(body) ?? "")?.[1];
}

export function escalationIssueCause(body: string | undefined): string | undefined {
  return CAUSE_LINE_RE.exec(normalizeCandidateBody(escalationBodyInLegacyOrder(body) ?? ""))?.[1];
}

/** The `**Task:** <id>` an already-open issue's body carries, or `undefined` (W1-T4471) — via the
 *  SAME {@link TASK_LINE_RE} dedup matches on, so lib/escalation-answers.ts reuses one parser. */
export function escalationTaskId(body: string | undefined): string | undefined {
  return TASK_LINE_RE.exec(escalationBodyInLegacyOrder(body) ?? "")?.[1];
}

/** The `**Contract:** <revision>` an already-open issue's body carries, or `undefined` (W1-T3579).
 *  Reads through the SAME {@link CONTRACT_REVISION_LINE_RE} {@link findDuplicateEscalation}
 *  matches on — ONE parser, exactly like {@link escalationHeadSha} beside it. Exported so the fix
 *  rung's pre-strike gate can compare a candidate's RECORDED contract against the CURRENT one it
 *  is about to strike against. */
export function escalationContractRevision(body: string | undefined): string | undefined {
  return CONTRACT_REVISION_LINE_RE.exec(escalationBodyInLegacyOrder(body) ?? "")?.[1];
}

/** Does an OPTIONAL composite-key dimension veto a dedup match? Only when BOTH sides carry a value
 *  and they DISAGREE — either side missing says nothing, which keeps every un-migrated caller's
 *  (taskId, PR) dedup unchanged (W1-T195). */
function matchesOptionalDimension(wanted: string | undefined, candidate: string | undefined): boolean {
  return wanted === undefined || candidate === undefined || wanted === candidate;
}

function titleCarriesSameSummary(e: EscalationDedupKey, title: string | undefined, body: string): boolean {
  const raw = unboundedEscalationTitle(e);
  if (title === raw) return true;
  return title !== raw && title === escalationIssueTitle(e) && body.split("\n").find(line => line.startsWith("**Full summary (JSON):** ")) === fullEscalationSummaryLine(e);
}

/** Only the producer's header may replace a clipped title when reading its PR referent. */
function candidatePrRef(title: string | undefined, body: string): string | undefined {
  const header = body.split("\n\n", 1)[0]!;
  const line = header.split("\n").find(row => row.startsWith("**Full summary (JSON):** "));
  if (line) {
    let summary: unknown;
    try {
      summary = JSON.parse(line.slice("**Full summary (JSON):** ".length));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      summary = undefined;
    }
    const taskId = TASK_LINE_RE.exec(header)?.[1];
    const issueClass = CLASS_LINE_RE.exec(header)?.[1];
    if (typeof summary === "string" && taskId && issueClass) {
      const key = { summary, taskId, class: issueClass as EscalationClass };
      if (title !== unboundedEscalationTitle(key) && title === escalationIssueTitle(key)
          && line === fullEscalationSummaryLine(key)) return extractPrRef(summary, body);
    }
  }
  // A clipped numeric token is not an identity when its full producer metadata is unavailable.
  if (/(?:\/pull\/|\bPR\s*#?\s*)\d+…$/i.test(title ?? "")) return undefined;
  return extractPrRef(title ?? "", body);
}

function matchesHeadDimension(e: EscalationDedupKey, candidate: string | undefined, title: string | undefined, body: string): boolean {
  if (e.headDedup === "independent") return titleCarriesSameSummary(e, title, body);
  return matchesOptionalDimension(e.headSha, candidate);
}

/** The SUBSET of an {@link Escalation} that {@link findDuplicateEscalation} reads (W1-T2799), so a
 *  caller merely ASKING "is there already an open issue about this?" need not fabricate options it is
 *  not filing. Its value is that the compiler now proves the fix rung's pre-strike probe and the
 *  escalation it predicts are keyed IDENTICALLY. `summary`/`detail` are here because the PR reference
 *  the key is built on is scraped from their text, never carried as a field. */
export interface EscalationDedupKey {
  class: EscalationClass;
  taskId: string;
  taskIdAliases?: readonly string[];
  summary: string;
  detail: string;
  headSha?: string;
  headDedup?: EscalationHeadDedup;
  cause?: EscalationCause;
  /** W1-T3579 — see {@link Escalation.contractRevision}'s own doc. */
  contractRevision?: string;
}

/** The conflict context recorded by the escalation producer and read by both repair gates. */
export const CONFLICT_EVIDENCE_MISSING_REASON_CODE = "conflict-evidence-missing";
export const CONFLICT_NOT_ADMITTED_REASON_CODE = "conflict-not-admitted";
export const RAISED_BY_LINE_RE = /^\*\*Raised-by:\*\*\s*(\S+)\s*$/m;
export const BASE_SHA_LINE_RE = /^\*\*Base:\*\*\s*(\S+)\s*$/m;

/** W1-T5908 — an open conflict escalation's cause when THIS round shows it cleared (evidence now
 *  captured, or the base moved); `undefined` when it still holds or was never recorded. */
export function clearedConflictEscalationCause(
  body: string | undefined,
  current: { conflictEvidenceCaptured: boolean; baseSha?: string },
): string | undefined {
  body = escalationBodyInLegacyOrder(body);
  const raisedBy = RAISED_BY_LINE_RE.exec(body ?? "")?.[1];
  if (raisedBy === CONFLICT_EVIDENCE_MISSING_REASON_CODE && current.conflictEvidenceCaptured) {
    return `raised by ${raisedBy} — the conflicting-file evidence is now captured and the PR dispositions conflicted`;
  }
  const raisedBase = BASE_SHA_LINE_RE.exec(body ?? "")?.[1];
  if (raisedBase !== undefined && current.baseSha !== undefined && raisedBase !== current.baseSha) {
    return `raised against base ${raisedBase} — the base has moved to ${current.baseSha}`;
  }
  return undefined;
}

/** The false-block question both the sweep and the fix rung would re-ask. */
export function fixEscalationDedupKey(
  taskId: string, prUrl: string, headSha: string, conflicted: boolean, ciFailing: boolean,
  contractRevision?: string,
): EscalationDedupKey {
  return { class: "BLOCKED", taskId, summary: `review false-block — ${prUrl}`, detail: "",
    headSha, cause: escalationCause(conflicted, ciFailing), contractRevision };
}

/** A duplicate may refuse a repair only when it positively names this head. A changed recorded
 * contract, cleared conflict, or unspent operator answer releases the same question in both lanes.
 * W1-T12544: a conflict round (`conflictRound`) is held only by an issue whose cause is the conflict. */
export function openEscalationStandDownReason(
  headSha: string,
  candidate: OpenIssue | undefined,
  currentContractRevision?: string,
  current?: { conflictEvidenceCaptured: boolean; baseSha?: string; conflictRound?: true },
  redCheckNames?: readonly string[],
  pendingAnswer?: { spent?: true; fleetAnswered?: true },
  recordedContractRevision?: string,
): { reason: string } | undefined {
  // W1-T15393: a fleet answer never releases needs-human; that label is the operator's override.
  if (pendingAnswer && !pendingAnswer.spent && !pendingAnswer.fleetAnswered) return undefined;
  if (!candidate) return undefined; // nothing open on this key — the ordinary path
  // The sweep writes the question immediately after its clarification context paragraph.
  const body = escalationBodyInLegacyOrder(candidate.body ?? "");
  const question = /(?:^|\n)The CLARIFICATION-QUESTION rung [^\n]*\n\n([^\n]*)/.exec(body)?.[1];
  if (question?.startsWith("PR stage stalled:")) return undefined;
  const summary = /(?:^|\n)The CLARIFICATION-QUESTION rung [^\n]* to BLOCKED-AMBIGUOUS: ([^\n]*)/.exec(body)?.[1];
  const metadataChecks = /^metadata-only required checks (.+?) need title\/body repair:/.exec(summary ?? "")?.[1].split(", ");
  if (metadataChecks && redCheckNames?.some(name => !metadataChecks.includes(name))) return undefined;
  const candidateHead = escalationHeadSha(candidate.body);
  // STRICTER THAN THE MATCHER (both arms): a candidate naming NO head, or naming a DIFFERENT one,
  // never refuses a worker. The first arm is the legacy-issue case, the second is a genuinely new
  // push whose issue has not been filed yet — in both, the failure direction of guessing wrong is
  // "stop fixing things", so both fail open.
  if (candidateHead === undefined || candidateHead !== headSha) return undefined;
  if (current?.conflictRound && escalationIssueCause(candidate.body) !== "conflict") return undefined;
  const candidateRevision = escalationContractRevision(candidate.body) ?? recordedContractRevision;
  // W1-T3579: a genuine disagreement between the RECORDED and CURRENT contract revision means the
  // question this issue asked has since changed underneath it — re-admit rather than stand down.
  // Either side missing (a legacy issue, or a caller with no live task to hash) says nothing, so
  // the original head-only stand-down applies unchanged — fail toward standing down, never toward
  // mass-retrying, on anything short of a positively OBSERVED contract change.
  if (candidateRevision !== undefined && currentContractRevision !== undefined && candidateRevision !== currentContractRevision) {
    return undefined;
  }
  if (current && clearedConflictEscalationCause(candidate.body, current) !== undefined) return undefined;
  return {
    reason:
      `a needs-human escalation for this exact (task, PR, head ${headSha}, cause) is ALREADY OPEN and ` +
      `awaiting a human (${candidate.url}) — a strike here would re-ask a question already in front of ` +
      `someone and append to that same issue; standing down until it is closed, the head moves, or the ` +
      `task contract changes, or an operator answers`,
  };
}

/** W1-T974: normalize bare CR/U+2028/U+2029 to spaces ONLY on candidate-body readback.
 * TRAP: JS multiline regexes treat them as line starts, allowing log-tail text to forge Head/Cause.
 * Preserve `\n` so honest metadata still parses (criterion 2); never normalize renderIssueBody,
 * whose new issue detail must remain byte-identical (criterion 3; summarizeCiFailure, run-task.ts). */
function normalizeCandidateBody(body: string): string {
  return body.replace(/\r|\u2028|\u2029/g, " ");
}

/** Scan an already-fetched OPEN-issue list for a duplicate of `e` — the pure matching predicate
 *  {@link findDuplicateEscalation} and {@link lookupDuplicateEscalation} both apply to whatever
 *  `listOpen` returned, so a change to the matching rule can never drift between the two callers. */
export function matchDuplicateEscalation(e: EscalationDedupKey, open: OpenIssue[]): OpenIssue | undefined {
  const prRef = extractPrRef(e.summary, e.detail);
  return open.find((issue) => {
    const body = normalizeCandidateBody(escalationBodyInLegacyOrder(issue.body ?? ""));
    const taskId = TASK_LINE_RE.exec(body)?.[1];
    if (taskId === undefined || (taskId !== e.taskId && e.taskIdAliases?.includes(taskId) !== true)) return false;
    const key = taskId === e.taskId ? e : { ...e, taskId };
    if (prRef) {
      // W1-T195: taskId + PR must match; head/cause veto only when both values exist and disagree.
      if (candidatePrRef(issue.title, body) !== prRef) return false;
      const candidateHead = HEAD_SHA_LINE_RE.exec(body)?.[1];
      if (matchesHeadDimension(key, candidateHead, issue.title, body) === false) return false;
      if (!matchesOptionalDimension(e.cause, CAUSE_LINE_RE.exec(body)?.[1])) return false;
      // W1-T3579: contract disagreements permit a new issue; missing revisions preserve legacy dedup.
      // Keep the named predicate: absence and disagreement must not collapse into `!chain?.`.
      const candidateContract = CONTRACT_REVISION_LINE_RE.exec(body)?.[1];
      if (!matchesOptionalDimension(e.contractRevision, candidateContract)) return false;
      return true;
    }
    // W1-T345: without a PR, match taskId/class and permissive cause. With no causes, the rendered
    // title distinguishes producers while deduping a producer's repeated firing.
    if (CLASS_LINE_RE.exec(body)?.[1] !== e.class) return false;
    const candidateCause = CAUSE_LINE_RE.exec(body)?.[1];
    if (e.cause !== undefined || candidateCause !== undefined) {
      return matchesOptionalDimension(e.cause, candidateCause);
    }
    return titleCarriesSameSummary(key, issue.title, body);
  });
}

/** Pre-strike duplicate probe: absent, failed or unmatched reads return `undefined` (W1-T2912).
 *  INVARIANT: unreadability must never manufacture a fix stand-down. Issue creation instead uses
 *  {@link lookupDuplicateEscalation}, which distinguishes unreadability from no match. */
export function findDuplicateEscalation(e: EscalationDedupKey, deps: Pick<EscalateDeps, "issues">): OpenIssue | undefined {
  return findDuplicateEscalations(e, deps)[0];
}

/** All matching probe candidates: a released question must not mask an independent open hold. */
export function findDuplicateEscalations(e: EscalationDedupKey, deps: Pick<EscalateDeps, "issues">): OpenIssue[] {
  if (!deps.issues.listOpen) return [];
  let open: OpenIssue[];
  try {
    open = deps.issues.listOpen(NEEDS_HUMAN_LABEL);
  } catch {
    return []; // best-effort dedup: a failed read must never block the PROBE itself
  }
  return open.filter(issue => matchDuplicateEscalation(e, [issue]) !== undefined);
}

/** W1-T2912: unreadable is distinct from no match. Otherwise a REST-read outage with working
 *  issue creation floods one duplicate per tick. Refuse creation and retry the durable ask later. */
export type DedupLookup =
  // W1-T4659: "none" carries the OPEN list already read, so a new-issue caller can rescan it.
  | { kind: "none"; open: OpenIssue[] }
  | { kind: "found"; issue: OpenIssue }
  | { kind: "unreadable"; error: unknown };

/** Creation-only twin of findDuplicateEscalation: same predicate, but throwing reads are unreadable.
 *  The pre-strike probe keeps its fail-open predicate. */
function* lookupDuplicateEscalation(e: EscalationDedupKey, deps: Pick<EscalateDeps<AsyncIssueGateway>, "issues">,
  label = NEEDS_HUMAN_LABEL): Steps<DedupLookup> {
  if (!deps.issues.listOpen) return { kind: "none", open: [] };
  let open: OpenIssue[];
  try {
    open = yield* step(() => deps.issues.listOpen!(label));
  } catch (error) {
    return { kind: "unreadable", error };
  }
  const match = matchDuplicateEscalation(e, open);
  return match ? { kind: "found", issue: match } : { kind: "none", open };
}

/** W1-T2912: ledger `escalation.dedup_unreadable`, refuse creation, return `""` (no issue URL).
 *  The ledger row is the durable failure record. */
function recordUnreadableDedup(e: Escalation, error: unknown, deps: Pick<EscalateDeps, "ledgerPath" | "runId">): string {
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: e.taskId,
    step: "escalation.dedup_unreadable",
    class: e.class,
    error: String((error as Error)?.message ?? error),
  });
  return "";
}

/** Append the dedup comment and the `escalation.deduped` ledger line for an already-found duplicate —
 *  extracted so {@link escalateWithJudge} shares it exactly, never a second `listOpen` read.
 *  W1-T13218: with a gateway that can list and edit comments, the observation is ROLLING — the first
 *  match of a UTC day posts one comment, and every later match that day edits it in place. */
function* recordDuplicateEscalation(e: Escalation, dup: OpenIssue, deps: EscalateDeps<AsyncIssueGateway>): Steps<string> {
  if (deps.onRecoveryIssue) {
    deps.onRecoveryIssue(dup.url);
    return dup.url;
  }
  const prRef = extractPrRef(e.summary, e.detail);
  const observedHead = e.headDedup === "independent" && e.headSha ? `, observed head ${e.headSha}` : "";
  const observedKey = prRef
    ? `task ${e.taskId}, PR #${prRef}${observedHead}`
    : `task ${e.taskId}, class ${e.class}${e.cause ? `, cause ${e.cause}` : ""}`;
  const heading =
    `Another escalation observed the same condition (${observedKey}) while this issue ` +
    `was already open — appending rather than opening a sibling (W1-T104/W1-T345).`;
  const issues = deps.issues;
  let observation: RollingObservationOutcome = "appended";
  if (issues.listCommentsSince && issues.editComment) {
    observation = yield* writeRollingObservation(e, dup, heading, deps);
  } else {
    yield* step(() => issues.comment?.(dup.url, `${heading}\n\n${renderIssueBody(e)}`));
  }
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: e.taskId,
    step: "escalation.deduped",
    class: e.class,
    issue_url: dup.url,
    observation_comment: observation,
  });
  return dup.url;
}

/** W1-T13218 — how a dedup match reached the issue: `appended` (a gateway without comment edits),
 *  `posted` (the day's first observation), `edited` (today's comment updated in place), or
 *  `posted-after-read-failed` / `posted-after-edit-failed` (the fallback, named so it is countable). */
type RollingObservationOutcome = "appended" | "posted" | "edited" | "posted-after-read-failed" | "posted-after-edit-failed";

/** W1-T13218 — the hidden marker line of a rolling observation comment: task id, count, first time. */
export const ROLLING_OBSERVATION_RE = /<!-- rmd-observation:(\S+) count=(\d+) first=(\S+) -->/;

/** The hidden line that keys a rolling observation comment to its task, count and first time. */
function rollingObservationMarker(taskId: string, count: number, firstIso: string): string {
  return `<!-- rmd-observation:${taskId} count=${count} first=${firstIso} -->`;
}

function rollingObservationBody(e: Escalation, heading: string, count: number, firstIso: string, newestIso: string): string {
  return (
    `${heading}\n\n` +
    `Observed ${count} time(s) on ${newestIso.slice(0, 10)} (UTC): first ${firstIso}, newest ${newestIso}. ` +
    `Later observations today edit this comment (W1-T13218).\n\n` +
    `${renderIssueBody(e)}\n\n${rollingObservationMarker(e.taskId, count, firstIso)}`
  );
}

/** Today's newest rolling observation comment for `taskId`, created at or after `dayStartIso`. */
export function findRollingObservation(
  comments: readonly IssueComment[],
  taskId: string,
  dayStartIso: string,
): { id: number; count: number; firstIso: string } | undefined {
  const dayStart = Date.parse(dayStartIso);
  let best: { id: number; count: number; firstIso: string; at: number } | undefined;
  for (const c of comments) {
    const m = ROLLING_OBSERVATION_RE.exec(c.body);
    if (!m || m[1] !== taskId) continue;
    const at = Date.parse(c.createdAt);
    if (!Number.isFinite(at) || at < dayStart || !Number.isFinite(c.id)) continue;
    if (!best || at > best.at) best = { id: c.id, count: Number(m[2]), firstIso: m[3]!, at };
  }
  return best && { id: best.id, count: best.count, firstIso: best.firstIso };
}

/** INVARIANT dedup-never-blocks-the-probe: a failed read or edit falls back to posting a new comment,
 *  the path that ran before W1-T13218, and never throws into the probe. */
function* writeRollingObservation(e: Escalation, dup: OpenIssue, heading: string, deps: EscalateDeps<AsyncIssueGateway>): Steps<RollingObservationOutcome> {
  const issues = deps.issues;
  const nowIso = (deps.clock ?? systemClock).iso();
  const dayStartIso = `${nowIso.slice(0, 10)}T00:00:00.000Z`;
  let prior: ReturnType<typeof findRollingObservation>;
  let fallback: RollingObservationOutcome = "posted";
  try {
    const comments = yield* step(() => issues.listCommentsSince!(dup.url, dayStartIso));
    prior = findRollingObservation(comments, e.taskId, dayStartIso);
  } catch {
    // deliberate: an unreadable comment list must never block the probe; the observation is posted
    // as a new comment instead, and the ledger row names the fallback as posted-after-read-failed.
    fallback = "posted-after-read-failed";
  }
  if (prior) {
    const body = rollingObservationBody(e, heading, prior.count + 1, prior.firstIso, nowIso);
    try {
      yield* step(() => issues.editComment!(prior!.id, body));
      return "edited";
    } catch {
      // deliberate: a failed edit falls back to posting a new comment, so the observation is never
      // lost; the ledger row names the fallback as posted-after-edit-failed.
      fallback = "posted-after-edit-failed";
    }
  }
  yield* step(() => issues.comment?.(dup.url, rollingObservationBody(e, heading, 1, nowIso, nowIso)));
  return fallback;
}

/** The issue number out of a `gh issue create` URL — falls back to the raw url on an unrecognized
 *  shape, for the "superseded by #<n>" citation below. */
function issueRefFromUrl(url: string): string {
  const n = /\/(\d+)\s*$/.exec(url)?.[1];
  return n ? `#${n}` : url;
}

/** W1-T4659 (#7561/W1-T3721): only a newly opened issue with headSha retires older-head issues.
 *  Reuse the fetched OPEN list; require the same task/PR and an explicit, disagreeing Head line.
 *  Never retire on a dedup hit, missing Head or another task/PR (design iii).
 *  CANNOT-OBSERVE MEANS WAIT (W1-T130): failed closes stay open and ledger failure, never throw. */
function* closeSupersededEscalations(e: Escalation, prRef: string, open: OpenIssue[], newIssueUrl: string, deps: EscalateDeps<AsyncIssueGateway>): Steps<void> {
  if (!e.headSha) return;
  const newIssueRef = issueRefFromUrl(newIssueUrl);
  for (const issue of open) {
    const body = normalizeCandidateBody(escalationBodyInLegacyOrder(issue.body ?? ""));
    if (TASK_LINE_RE.exec(body)?.[1] !== e.taskId) continue;
    if (candidatePrRef(issue.title, body) !== prRef) continue;
    const candidateHead = HEAD_SHA_LINE_RE.exec(body)?.[1];
    if (!candidateHead || candidateHead === e.headSha) continue;
    const comment =
      `Superseded by ${newIssueRef} (head \`${e.headSha}\`) — a newer push moved this task/PR forward, so ` +
      `this issue's head (\`${candidateHead}\`) is stale. Closing automatically (W1-T4659); the new issue ` +
      `carries the live question.`;
    let delivered = false;
    let failure: string | undefined;
    if (!deps.issues.closeWithComment) {
      failure = "issue gateway cannot close issues";
    } else {
      try {
        yield* step(() => deps.issues.closeWithComment!(issue.url, comment));
        delivered = true;
      } catch (err) {
        // CANNOT-OBSERVE MEANS WAIT: never rethrown — the ledger row below carries this as `failure`.
        failure = String((err as Error)?.message ?? err);
      }
    }
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: e.taskId,
      step: "escalation.superseded",
      superseded_issue_url: issue.url,
      superseded_head: candidateHead,
      new_issue_url: newIssueUrl,
      new_head: e.headSha,
      delivered,
      ...(failure ? { failure } : {}),
    });
  }
}

/** Shared issue creation for escalate/escalateWithJudge (W1-T349); opts.queueLabel selects queue.
 * INVARIANT: NEVER degrade the queue label: sweep.ts's RETIRABLE_ESCALATION_LABELS cannot see
 * unlabelled issues. Class/ask labels may degrade; an unavailable queue label must fail create
 * visibly and retriably. Why: docs/forensics/escalate.md. */
function* createEscalationIssue(
  e: Escalation,
  deps: EscalateDeps<AsyncIssueGateway>,
  opts: {
    queueLabel: string;
    step: string;
    firstComment?: string;
    extra?: Record<string, unknown>;
    messageCheck?: OperatorMessageCheckResult;
  },
): Steps<string> {
  const title = escalationIssueTitle(e);
  yield* step(() => deps.issues.ensureLabel?.(opts.queueLabel));
  const wanted = [CLASS_LABEL[e.class], ASK_TYPE_LABEL[classifyAsk(e)]];
  const labels: string[] = [opts.queueLabel];
  const degradedLabels: string[] = [];
  for (const label of wanted) {
    if (!deps.issues.ensureLabel || (yield* step(() => deps.issues.ensureLabel!(label)))) {
      labels.push(label);
    } else {
      degradedLabels.push(label);
    }
  }
  const notices: string[] = [];
  if (degradedLabels.length > 0) {
    notices.push(
      `_Degraded: label(s) ${degradedLabels.join(", ")} could not be provisioned on this repo — ` +
      `this issue was opened without them so the escalation itself is never lost (W1-T99)._`,
    );
  }
  // W1-T2498: a non-conforming operator message is ANNOTATED, never dropped or held — the footer is
  // purely additive, so detail, summary and recommendation render exactly as the caller wrote them.
  const messageFooter = opts.messageCheck ? operatorMessageFooter(opts.messageCheck) : undefined;
  if (messageFooter) notices.push(messageFooter);
  const body = renderIssueBody(e, notices);
  const url = yield* step(() => deps.issues.create(title, body, labels));
  const firstComment = opts.firstComment;
  if (firstComment) {
    // W1-T349 design clause (ii): a demoted item's judge reason rides as the FIRST comment —
    // posted immediately after create(), before anything else can land on the issue.
    yield* step(() => deps.issues.comment?.(url, firstComment));
  }
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: e.taskId,
    ...(degradedLabels.length > 0 ? { degraded_labels: degradedLabels } : {}),
    ...(opts.messageCheck
      ? {
          operator_message_ok: opts.messageCheck.ok,
          ...(opts.messageCheck.ok ? {} : { operator_message_missing: opts.messageCheck.missing }),
        }
      : {}),
    step: opts.step,
    class: e.class,
    issue_url: url,
    labels,
    ...opts.extra,
  });
  if (opts.queueLabel === NEEDS_HUMAN_LABEL) deps.onRecoveryIssue?.(url);
  return url;
}

/** Shared refuse-or-normalize step for {@link escalate}/{@link escalateWithJudge} (W1-T1103, design
 *  iii): both cross it BEFORE the dedup search, so no caller can observe a partially-opened escalation
 *  whose Task field is a known-broken sentinel. Returns `e` unchanged when its taskId resolves, else a
 *  COPY carrying the `PR-<n>` referent, so search, judge prompt and rendered body see the same value. */
function refuseUnlessResolvable(e: Escalation): Escalation {
  const resolved = resolvedTaskId(e);
  if (resolved === undefined) {
    throw new Error(
      `escalation (class ${e.class}, "${e.summary}") carries no resolvable referent — its Task field is ` +
        `${JSON.stringify(e.taskId)} and no PR is nameable in its own summary/detail — refusing to open an ` +
        `issue no lookup could ever retire (W1-T1103)`,
    );
  }
  return resolved === e.taskId ? e : { ...e, taskId: resolved };
}

/** W1-T2494: append every call (including duplicates) to the derived taskId/class/cause/PR thread
 * (inbox-thread.ts), reusing dedup's PR referent. BEST-EFFORT: no threadStorePath is a no-op;
 * failed writes never block escalation delivery. */
function recordThreadMessage(e: Escalation, deps: Pick<EscalateDeps, "threadStorePath">): void {
  if (!deps.threadStorePath) return;
  try {
    appendThreadMessage(
      { taskId: e.taskId, class: e.class, cause: e.cause, prRef: extractPrRef(e.summary, e.detail) },
      "escalation",
      `${e.summary}\n\n${e.detail}`,
      { threadStorePath: deps.threadStorePath },
    );
  } catch {
    // best-effort — see doc above; a thread-store failure must never block the escalation itself.
  }
}

/** Open and ledger an actionable issue; zero options are refused (§4).
 *  DEDUP LIVES HERE, IN THE TRANSPORT (W1-T104): PR-keyed or referent-less (W1-T345), as above.
 *  Search OPEN issues only: human-resolved issues must not silence recurrence. Duplicates append
 *  observer context. Missing listOpen permits creation; throwing listOpen refuses it (W1-T2912).
 *  Why: docs/forensics/escalate.md. */
export function escalate(e: Escalation, deps: EscalateDeps): string {
  return driveSynchronousEscalation(() => runStepsSync(escalateSteps(e, deps)));
}

const asyncIssueTwins = new WeakMap<IssueGateway, AsyncIssueGateway>();
/** The gateway each {@link gatewayOnceConfirmedPrivate} stands for, decided when it is asked for. */
const decidedGateways = new WeakMap<object, () => IssueGateway>();
/** W1-T14998: the repository each real gateway files in, and the reason a gateway files nowhere. */
const gatewayRepository = new WeakMap<object, string>();
const unfiledGateways = new WeakMap<object, string>();
/** Also own symbol properties, so a producer's `{ ...issues }` wrapper carries them: an unrouted engine escalation
 *  through a wrapper stays a ledger row, never a thrown create. */
const GATEWAY_REPOSITORY_MARK: unique symbol = Symbol("rmd.escalation-gateway.repository");
const GATEWAY_UNFILED_MARK: unique symbol = Symbol("rmd.escalation-gateway.unfiled");
type MarkedGateway = { [GATEWAY_REPOSITORY_MARK]?: string; [GATEWAY_UNFILED_MARK]?: string };

function markGateway(gateway: object, mark: typeof GATEWAY_REPOSITORY_MARK | typeof GATEWAY_UNFILED_MARK, value: string): void {
  (mark === GATEWAY_REPOSITORY_MARK ? gatewayRepository : unfiledGateways).set(gateway, value);
  (gateway as MarkedGateway)[mark] = value;
}

function gatewayMark(gateway: object, mark: typeof GATEWAY_REPOSITORY_MARK | typeof GATEWAY_UNFILED_MARK): string | undefined {
  const carried = (gateway as MarkedGateway)[mark];
  return typeof carried === "string" ? carried
    : (mark === GATEWAY_REPOSITORY_MARK ? gatewayRepository : unfiledGateways).get(gateway);
}

function driveSynchronousEscalation<T>(drive: () => T): T {
  // Latched producers and SRE feedback can consume an incident after this call. Preserve
  // synchronous delivery for default and custom routes until their durable async handoff.
  return withSynchronousGhDelivery(drive);
}

/** W1-T5283 — {@link escalate} with every gateway call awaited, for the main-health rung on the
 *  daemon loop. The SAME steps under the async driver, so it opens, dedupes, supersedes and ledgers
 *  exactly what the sync form does. */
export function escalateAsync(e: Escalation, deps: EscalateDeps<AsyncIssueGateway>): Promise<string> {
  return runStepsAsync(escalateSteps(e, deps, true));
}

const HANDLED_STEP = "panel.escalation_marked_handled";
let handledRowsReader: ReturnType<typeof createIncrementalLedgerUnion> | undefined;

/** An unreadable precision ledger propagates to the funnel's deliver fallback. */
function ledgerClassTier(e: Escalation, ledgerPath: string): TriageEvidence["classTier"] {
  if (e.class === "MANUAL" || e.class === "HARD_STOP") return undefined;
  // A process with no triage runtime (a build, repair or review child) reads this once, so what an archive holds is kept on
  // disk for the next one. OBSERVED 2026-12-28: one repair parsed every row of every archive here, for 8 min 41 s.
  handledRowsReader ??= createIncrementalLedgerUnion({ holder: "escalation-class-tier", reducerVersion: "1",
    rawPattern: /panel\.escalation_marked_handled/, project: (row) => ({ step: row.step, class: row.class, disposition: row.disposition }) });
  const read = handledRowsReader(dirname(ledgerPath), { step: HANDLED_STEP, refuseIncomplete: true });
  // A torn row that NAMES the step could have been the evidence that stops a digest, so it refuses. The pattern keeps
  // every other torn line out of this count: those are a healthy ledger's normal residue.
  if (!read.ok || read.torn > 0) throw new Error("escalation precision history is unreadable");
  return escalationClassSignal(read.rows, e.class).tier;
}

/** The escalation as the later re-judge reads it back from the `issue_opened` row. An escalation whose
 *  fields cannot be serialised is still raised: it simply carries no subject, so it is never re-judged. */
function serialisableSubject(e: Escalation): { triage_subject?: Escalation } {
  try {
    return { triage_subject: JSON.parse(JSON.stringify(e)) as Escalation };
  } catch {
    // deliberate: an unserialisable escalation is raised without a subject (see above); nothing is lost but the re-judge.
    return {};
  }
}

/** Where a triaged escalation is routed when the triage ACTS (see {@link triageRoute}). */
interface TriageRoute {
  queueLabel: string;
  step: string;
  firstComment?: string;
  extra?: Record<string, unknown>;
  pending?: { action: TriageAction; effect: string; cfg: EscalateTriageSettings };
}

/** W1-T8868: every new issue crosses triageEscalation once and ledgers escalation.triaged.
 * Only act mode changes routing; shadow delivers unchanged. Auto-resolve keeps a fleet-notice
 * issue OPEN with effect/undo in its first comment. Missing/throwing executor or spent pass cap
 * falls back to needs-human. */
function* triageRoute(
  e: Escalation,
  deps: EscalateDeps<AsyncIssueGateway>,
  allowAsyncJudge = false,
  /** W1-T14350: set when the route awaited a judge or an auto-resolve executor, the only span another process can open the same issue in. */
  awaited?: { ran: boolean },
): Steps<TriageRoute> {
  let cfg: EscalateTriageSettings | undefined;
  let mode: EscalationTriageMode = "shadow";
  let outcome: TriageOutcome;
  try {
    cfg = { ...productionTriage?.(deps), ...deps.triage };
    mode = cfg?.mode === "act" ? "act" : "shadow";
    // W1-T13324: a tier the evidence supplies is used as it is; only its absence costs the ledger read.
    const supplied = cfg?.evidence?.(e);
    const evidence: TriageEvidence = supplied && "classTier" in supplied ? supplied
      : { classTier: ledgerClassTier(e, deps.ledgerPath), ...supplied };
    outcome = triageEscalation(e, evidence);
    if (allowAsyncJudge && cfg?.judge && outcome.kind === "deliver" && outcome.decidedBy === "default") {
      if (awaited) awaited.ran = true;
      const verdict = yield* step(() => judgeEscalation(e, { judge: cfg!.judge! }));
      appendLedger(deps.ledgerPath, {
        run_id: deps.runId, task_id: e.taskId, step: ESCALATION_JUDGED_STEP,
        class: e.class, judge_decision: verdict.decision, judge_reason: verdict.reason,
        ...(verdict.directive === undefined ? {} : { judge_directive: verdict.directive }),
        judge_category: ESCALATION_ASK_CATEGORIES.find((c) => c === verdict.category) ?? "unread",
        ...escalationJudgeReceiptFields(verdict),
      });
      outcome = triageEscalation(e, evidence, verdict);
    }
  } catch (err) {
    outcome = { kind: "deliver", decidedBy: "default", reason: `triage evidence unreadable (${String(err)})` };
  }
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId,
    task_id: e.taskId,
    step: ESCALATION_TRIAGED_STEP,
    class: e.class,
    triage_mode: mode,
    triage_outcome: outcome.kind,
    ...(outcome.kind === "auto_resolve" ? { triage_action: outcome.action } : {}),
    ...("constraint" in outcome ? { triage_constraint: outcome.constraint } : {}),
    triage_decided_by: outcome.decidedBy,
    triage_reason: outcome.reason,
  });
  if (mode !== "act") return { queueLabel: NEEDS_HUMAN_LABEL, step: "escalation.issue_opened" };
  if (outcome.kind === "deliver") return { queueLabel: NEEDS_HUMAN_LABEL, step: "escalation.issue_opened" };
  if (outcome.kind === "digest") {
    return {
      queueLabel: FLEET_NOTICE_LABEL,
      step: "escalation.demoted",
      firstComment: outcome.reason,
      extra: { judge_reason: outcome.reason },
    };
  }
  const action = outcome.action;
  const execute = cfg?.execute?.[action];
  const deliverBecause = (why: string): TriageRoute => {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: e.taskId,
      step: "escalation.auto_resolve_declined",
      class: e.class,
      triage_action: action,
      reason: why,
    });
    return { queueLabel: NEEDS_HUMAN_LABEL, step: "escalation.issue_opened" };
  };
  if (!execute) return deliverBecause(`no executor wired for ${action}`);
  if (cfg?.asyncExecutors && !allowAsyncJudge) return deliverBecause("action awaits the async sweep driver");
  if (cfg?.pass === undefined) return deliverBecause("auto-resolve is not armed for this pass");
  takeAutoResolve(cfg.pass);
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId, task_id: e.taskId, step: "escalation.auto_resolve_attempted",
    class: e.class, triage_action: action, head_sha: e.headSha, contract_revision: e.contractRevision,
  });
  let effect: string;
  if (awaited) awaited.ran = true;
  try {
    effect = yield* step(() => execute(e, "constraint" in outcome ? { constraint: outcome.constraint } : {}));
    if (typeof effect !== "string" || !effect.trim()) throw new Error("executor supplied no effect receipt");
  } catch (err) {
    return deliverBecause(`${action} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    queueLabel: FLEET_NOTICE_LABEL,
    step: "escalation.auto_resolve_started",
    firstComment:
      `Auto-resolved by \`${action}\` (${outcome.reason}). ${effect}\n\n` +
      "This issue stays open until the action's effect is observed; reopen it to undo.",
    extra: { triage_action: action },
    pending: { action, effect, cfg },
  };
}

/** W1-T14350: the escalations this process has in flight, by dedup key, each settling to its issue URL
 *  ("" when it opened none). A second async caller with a key in flight waits here, so a slow judge cannot
 *  let it open a sibling. The key reads every field the dedup match reads, plus the ledger it writes to. */
const escalationsInFlight = new Map<string, Promise<string>>();

function escalationInFlightKey(e: Escalation,
  deps: Pick<EscalateDeps<AsyncIssueGateway>, "ledgerPath" | "heldNotice" | "onRecoveryIssue">): string {
  return JSON.stringify([
    deps.ledgerPath, e.taskId, e.class, extractPrRef(e.summary, e.detail) ?? null, e.headSha ?? null,
    e.headDedup ?? null, e.cause ?? null, e.contractRevision ?? null, e.summary, deps.heldNotice !== undefined, deps.onRecoveryIssue !== undefined,
  ]);
}

/** Hold this escalation's key while `body` runs; a caller whose key is held waits and is handed the holder's
 *  issue, and a holder that opened none (or failed) releases the key so the waiter raises its own. */
function* escalateOncePerKey(
  e: Escalation, deps: EscalateDeps<AsyncIssueGateway>, body: () => Steps<string>,
): Steps<string> {
  const key = escalationInFlightKey(e, deps);
  for (let held = escalationsInFlight.get(key); held !== undefined; held = escalationsInFlight.get(key)) {
    const url = yield* step(() => held);
    if (url) return yield* recordDuplicateEscalation(e, { number: 0, url }, deps);
  }
  let release!: (url: string) => void;
  const mine = new Promise<string>((resolve) => { release = resolve; });
  escalationsInFlight.set(key, mine);
  let url = "";
  try {
    url = yield* body();
    return url;
  } finally {
    if (escalationsInFlight.get(key) === mine) escalationsInFlight.delete(key);
    release(url);
  }
}

function* escalateSteps(e: Escalation, deps: EscalateDeps<AsyncIssueGateway>, allowAsyncJudge = false): Steps<string> {
  if (allowAsyncJudge) {
    const asyncIssues = asyncIssueTwins.get(decidedGateways.get(deps.issues)?.() ?? deps.issues as IssueGateway);
    if (asyncIssues) deps = { ...deps, issues: asyncIssues };
  }
  if (e.options.length === 0) {
    throw new Error(`escalation for ${e.taskId} has no options — every escalation needs an actionable choice`);
  }
  validateEscalationOptionKinds(e);
  const resolved = withExplicitConsequence(refuseUnlessResolvable(e));
  recordThreadMessage(resolved, deps);
  // W1-T17654: a wipe-test arm may not merge by design and the pair closes its PR, so its escalation pages no one.
  if (isWipeTestArmSubject(resolved.taskId)) {
    appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: resolved.taskId, step: "escalation.not_filed",
      class: resolved.class, summary: resolved.summary, reason: "wipe-test-arm" });
    return "";
  }
  // W1-T14998: with no private escalation repository the escalation is a ledger row only, never a public issue.
  const unfiled = issueGatewayUnfiled(deps.issues);
  if (unfiled !== undefined) {
    appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: resolved.taskId, step: "escalation.not_filed",
      class: resolved.class, summary: resolved.summary, reason: unfiled });
    return "";
  }
  if (!allowAsyncJudge) return yield* raiseEscalation(resolved, deps, allowAsyncJudge);
  return yield* escalateOncePerKey(resolved, deps, () => raiseEscalation(resolved, deps, allowAsyncJudge));
}

function* raiseEscalation(resolved: Escalation, deps: EscalateDeps<AsyncIssueGateway>, allowAsyncJudge: boolean): Steps<string> {
  const dedup = yield* lookupDuplicateEscalation(resolved, deps);
  if (dedup.kind === "found") return yield* recordDuplicateEscalation(resolved, dedup.issue, deps);
  if (dedup.kind === "unreadable") return recordUnreadableDedup(resolved, dedup.error, deps);
  const messageCheck = checkOperatorMessageSafe(resolved);
  if (deps.heldNotice !== undefined) {
    const noticed = yield* lookupDuplicateEscalation(resolved, deps, FLEET_NOTICE_LABEL);
    if (noticed.kind === "found") return yield* recordDuplicateEscalation(resolved, noticed.issue, deps);
    if (noticed.kind === "unreadable") return recordUnreadableDedup(resolved, noticed.error, deps);
    return yield* createEscalationIssue(resolved, deps, { queueLabel: FLEET_NOTICE_LABEL, step: "escalation.demoted",
      firstComment: deps.heldNotice, extra: { judge_reason: deps.heldNotice }, messageCheck });
  }
  const awaited = { ran: false };
  const route = yield* triageRoute(resolved, deps, allowAsyncJudge, awaited);
  // W1-T14350: only an awaited judge or executor can outlast another process's open, so only then read the list again.
  if (awaited.ran) {
    const again = yield* lookupDuplicateEscalation(resolved, deps);
    if (again.kind === "found") return yield* recordDuplicateEscalation(resolved, again.issue, deps);
    if (again.kind === "unreadable") return recordUnreadableDedup(resolved, again.error, deps);
  }
  const url = yield* createEscalationIssue(resolved, deps, {
    queueLabel: route?.queueLabel ?? NEEDS_HUMAN_LABEL,
    step: route?.step ?? "escalation.issue_opened",
    ...(route?.firstComment ? { firstComment: route.firstComment } : {}),
    extra: { ...route.extra, ...serialisableSubject(resolved) },
    messageCheck,
  });
  // W1-T4659: a new issue for a NEW head retires whichever older-head issue(s) it just superseded.
  const prRef = extractPrRef(resolved.summary, resolved.detail);
  if (prRef && !deps.onRecoveryIssue) yield* closeSupersededEscalations(resolved, prRef, dedup.open, url, deps);
  if (route.pending?.cfg.observe && deps.issues.closeWithComment) {
    try {
      const pending = route.pending;
      const observed = yield* step(() => pending.cfg.observe!(resolved, pending.action, pending.effect));
      if (observed) {
        yield* step(() => deps.issues.closeWithComment!(url, `Action effect observed: ${observed}. Reopen this issue to undo.`));
        appendLedger(deps.ledgerPath, {
          run_id: deps.runId, task_id: resolved.taskId, step: "escalation.auto_resolved",
          issue_url: url, triage_action: pending.action, evidence: observed,
        });
      }
    } catch (err) {
      appendLedger(deps.ledgerPath, {
        run_id: deps.runId, task_id: resolved.taskId, step: "escalation.auto_resolve_observation_failed",
        issue_url: url, reason: String(err),
      });
    }
  }
  return url;
}

/** Async triage with an explicit residual judge; shadow still delivers every outcome.
 * ORDER MATTERS: lookupDuplicateEscalation runs first; duplicates/unreadable reads never reach
 * the judge (W1-T2912). Demote opens fleet-notice with judge reason first; other outcomes,
 * exemptions and failures open needs-human. W1-T5765: await every gateway call; sync is accepted. */
export async function escalateWithJudge(
  e: Escalation,
  deps: EscalateDeps<AsyncIssueGateway> & EscalationJudgeDeps,
): Promise<string> {
  return runStepsAsync(escalateSteps(e, {
    ...deps, triage: { ...deps.triage, judge: deps.judge },
  }, true));
}

/** NON-THROWING escalation for supervised loops: URL on delivery, `null` otherwise.
 *  Failures (including zero options) ledger `escalation.failed`. TRAP: uncaught gh failures can
 *  crash-loop the daemon on the same task. Normalize unreadable-dedup `""` to `null` too
 *  (W1-T2912), so `!== null` delivery callers cannot report phantom success. */
// Why: the 2026-07-21 daemon boot loop this wrapper ended (W1-T197's sibling) — docs/forensics/escalate.md.
export function tryEscalate(e: Escalation, deps: EscalateDeps): string | null {
  return driveSynchronousEscalation(() => runStepsSync(tryEscalateSteps(e, deps)));
}

/** W1-T5283 — {@link tryEscalate} over {@link escalateAsync}: never rejects, and ledgers the same
 *  `escalation.failed` row for a failure. */
export function tryEscalateAsync(e: Escalation, deps: EscalateDeps<AsyncIssueGateway>): Promise<string | null> {
  return runStepsAsync(tryEscalateSteps(e, deps, true));
}

function* tryEscalateSteps(e: Escalation, deps: EscalateDeps<AsyncIssueGateway>, allowAsyncJudge = false): Steps<string | null> {
  try {
    return (yield* escalateSteps(e, deps, allowAsyncJudge)) || null;
  } catch (err) {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId,
      task_id: e.taskId,
      step: "escalation.failed",
      class: e.class,
      error: String((err as Error)?.message ?? err),
    });
    return null;
  }
}

/** {@link EscalateDeps} plus the one extra dependency {@link escalateWithSummary} needs. */
export interface EscalateWithSummaryDeps extends EscalateDeps<AsyncIssueGateway>, SummarizeDeps {}

/** W1-T348: await-capable producers inherit summarizeEscalation + escalateAsync here.
 * TRAP: synchronous dispatch-loop breaker callbacks (run-task.ts) cannot await; they retain
 * escalate without a summary, the documented fail-open default. */
export async function escalateWithSummary(e: Escalation, deps: EscalateWithSummaryDeps): Promise<string> {
  const decisionSummary = await summarizeEscalation(e, deps);
  return escalateAsync({ ...e, decisionSummary }, deps);
}

/** Reuse the birth funnel for an existing issue, without creating or deduplicating another one. */
/** W1-T15408: a re-triaged auto-resolve's undo handoff posted. */
export const AUTO_RESOLVE_HANDED_OFF_STEP = "escalation.auto_resolve_handed_off";

/** W1-T15408: an auto-resolve whose undo handoff is still owed. */
export interface PendingAutoResolveHandoff { issueUrl: string; taskId: string; queueLabel: string; firstComment: string;
  /** The comment posted on an earlier retry; only the relabel is owed. */
  commented?: true }

/** W1-T15408: a retried handoff's comment posted, so it is never posted twice. */
export const AUTO_RESOLVE_HANDOFF_COMMENTED_STEP = "escalation.auto_resolve_handoff_commented";

/** W1-T15408: a refused handoff is owed until it posts; its action never reruns. PURE. */
export function pendingAutoResolveHandoffs(rows: ReadonlyArray<Record<string, unknown>>): PendingAutoResolveHandoff[] {
  const handedOff = new Set(rows.filter((r) => r.step === AUTO_RESOLVE_HANDED_OFF_STEP).map((r) => r.issue_url));
  const commented = new Set(rows.filter((r) => r.step === AUTO_RESOLVE_HANDOFF_COMMENTED_STEP).map((r) => r.issue_url));
  const owed = new Map<string, PendingAutoResolveHandoff>();
  for (const r of rows) {
    if (r.step !== "escalation.auto_resolve_started" || typeof r.issue_url !== "string" || handedOff.has(r.issue_url)) continue;
    if (typeof r.first_comment !== "string" || typeof r.queue_label !== "string") continue;
    owed.set(r.issue_url, { issueUrl: r.issue_url, taskId: String(r.task_id ?? ""), queueLabel: r.queue_label, firstComment: r.first_comment,
      ...(commented.has(r.issue_url) ? { commented: true as const } : {}) });
  }
  return [...owed.values()];
}

/** W1-T15408: retry an owed handoff in `act` mode only. The comment posts before the relabel, so a refusal leaves the
 *  issue needs-human; a throw leaves it owed. Returns whether it acted. */
export async function retryAutoResolveHandoff(h: PendingAutoResolveHandoff, deps: Pick<EscalateDeps<AsyncIssueGateway>, "ledgerPath" | "runId" | "issues">,
  relabel: (url: string, label: string) => void | Promise<void>, mode: EscalationTriageMode | undefined): Promise<boolean> {
  if (mode !== "act") return false;
  if (!h.commented) {
    if (!deps.issues.comment) throw new Error("the issue gateway cannot comment; the handoff stays owed and the issue stays needs-human");
    await deps.issues.comment(h.issueUrl, h.firstComment);
    appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: h.taskId, step: AUTO_RESOLVE_HANDOFF_COMMENTED_STEP, issue_url: h.issueUrl });
  }
  await relabel(h.issueUrl, h.queueLabel);
  appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: h.taskId, step: AUTO_RESOLVE_HANDED_OFF_STEP, issue_url: h.issueUrl, retried: true });
  return true;
}

export async function triageExistingEscalation(
  e: Escalation, url: string, deps: EscalateDeps<AsyncIssueGateway>,
  relabel: (url: string, label: string) => void | Promise<void>,
): Promise<void> {
  // W1-T15393: only a birth is answered, never an issue already in front of the operator.
  const existing = escalationForExistingIssue(e);
  const route = await runStepsAsync(triageRoute(existing, deps, true));
  if (route.queueLabel === NEEDS_HUMAN_LABEL) throw new Error("auto-resolve declined; retain needs-human");
  // The executor has succeeded. Persist its stable issue receipt before fallible GitHub writes so
  // a relabel/comment failure cannot make a later stale rejudge execute the same action again.
  if (route.step === "escalation.auto_resolve_started") {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId, task_id: e.taskId, step: route.step, issue_url: url, ...route.extra,
      queue_label: route.queueLabel, ...(route.firstComment ? { first_comment: route.firstComment } : {}),
    });
  }
  await relabel(url, route.queueLabel);
  if (route.firstComment) await deps.issues.comment?.(url, route.firstComment);
  if (route.step === "escalation.auto_resolve_started") {
    appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: e.taskId, step: AUTO_RESOLVE_HANDED_OFF_STEP, issue_url: url });
  } else {
    appendLedger(deps.ledgerPath, {
      run_id: deps.runId, task_id: e.taskId, step: route.step, issue_url: url, ...route.extra,
    });
  }
  const pending = route.pending;
  if (pending === undefined || pending.cfg.observe === undefined || !deps.issues.closeWithComment) return;
  const observed = await pending.cfg.observe(e, pending.action, pending.effect);
  if (!observed) return;
  await deps.issues.closeWithComment(url, `Action effect observed: ${observed}. Reopen to undo.`);
  appendLedger(deps.ledgerPath, {
    run_id: deps.runId, task_id: e.taskId, step: "escalation.auto_resolved", issue_url: url,
    triage_action: pending.action, evidence: observed,
  });
}

/** W1-T15393: answerability is birth-only; a stale rejudge never offers a second answer. */
export function escalationForExistingIssue(e: Escalation): Escalation {
  const { answerable: _offeredAtBirthOnly, ...existing } = e;
  return existing;
}

/** W1-T15282 — who an escalation assigns and mentions: `config.operatorGithubLogins`, each login once
 *  (case-insensitively), and nobody when no list is configured. Never the repository owner's login: on an
 *  organization repo that is the organization, which GitHub can neither assign nor notify. */
export function operatorNotifyLogins(logins: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  return (logins ?? []).filter((login) => {
    const key = login.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Real owner/repo-scoped gh issue gateway: outside sandbox for Seatbelt TLS (§4A), within
 * bypass/deny-hook floor, scoped PAT only. ensureLabel uses `gh label create … --force`:
 * existing labels succeed, hard failures return false. opts.exec injects raw gh (like status.ts's
 * ghGateway) for failure and URL tests. */
export function ghIssueGateway(
  owner: string,
  repo: string,
  opts: { exec?: (args: string[]) => string; destination?: EscalationDestinationRead; registryText?: EscalationRegistryRead } = {},
): IssueGateway {
  const code = `${owner}/${repo}`;
  const route = escalationIssueRoute(opts, code);
  if (route.outcome === "unfiled" && route.unrouted !== true) return unfiledIssueGateway(route.reason, "sync") as IssueGateway;
  const run =
    opts.exec ??
    ((args: string[]) => ghExec(args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  if (route.outcome === "unfiled") {
    // Unrouted: the code repository's own issues as before this task, less another repository's recorded ones.
    const local = withoutOtherRecordedIssues(issueGatewaySteps(code, run, runStepsSync), code) as IssueGateway;
    if (opts.exec === undefined) asyncIssueTwins.set(local, ghIssueGatewayAsync(owner, repo, { destination: () => route }));
    return local;
  }
  const gateway = scopedToCodeRepository(issueGatewaySteps(route.repository, run, runStepsSync), route.repository, code, true) as IssueGateway;
  markGateway(gateway, GATEWAY_REPOSITORY_MARK, route.repository);
  if (opts.exec === undefined) asyncIssueTwins.set(gateway, ghIssueGatewayAsync(owner, repo, { destination: () => route }));
  return route.checkPrivate === true ? gatewayOnceConfirmedPrivate(gateway, route.repository, run) : gateway;
}

/** `gateway` once GitHub says `repository` is private, else one that files nowhere with the reason. The visibility is read
 *  when the gateway is first used, not when it is built: each sweep pass builds gateways and most passes file nothing. */
function gatewayOnceConfirmedPrivate(gateway: IssueGateway, repository: string, run: (args: string[]) => string): IssueGateway {
  let decided: IssueGateway | undefined;
  const decide = (): IssueGateway => {
    if (decided !== undefined) return decided;
    const refusal = privacyRefusalSync(repository, run);
    decided = refusal === undefined ? gateway : unfiledIssueGateway(refusal, "sync") as IssueGateway;
    return decided;
  };
  const behind = {} as IssueGateway;
  for (const key of new Set<PropertyKey>([...Reflect.ownKeys(gateway), GATEWAY_REPOSITORY_MARK, GATEWAY_UNFILED_MARK])) {
    Object.defineProperty(behind, key, { enumerable: true, configurable: true, get: () => Reflect.get(decide(), key) as unknown });
  }
  decidedGateways.set(behind, decide);
  return behind;
}

/** W1-T5283 — {@link ghIssueGateway} for the main-health rung on the daemon loop: the same argv and
 *  failure classification, each `gh` child awaited on {@link ghTextAsync}. */
export function ghIssueGatewayAsync(
  owner: string,
  repo: string,
  opts: { exec?: (args: string[]) => Promise<string>; destination?: EscalationDestinationRead; registryText?: EscalationRegistryRead; scopeToCodeRepository?: boolean } = {},
): AsyncIssueGateway {
  const code = `${owner}/${repo}`;
  const route = escalationIssueRoute(opts, code);
  if (route.outcome === "unfiled" && route.unrouted !== true) return unfiledIssueGateway(route.reason);
  const run = opts.exec ?? ((args: string[]) => ghTextAsync(args));
  if (route.outcome === "unfiled") return withoutOtherRecordedIssues(issueGatewaySteps(code, run, runStepsAsync), code); // as ghIssueGateway's
  const stepped = issueGatewaySteps(route.repository, run, runStepsAsync);
  const raw = route.checkPrivate === true ? privateOnlyGateway(stepped, route.repository, run) : stepped;
  const gateway = opts.scopeToCodeRepository === false ? raw
    : scopedToCodeRepository(raw, route.repository, code, true);
  markGateway(gateway, GATEWAY_REPOSITORY_MARK, route.repository);
  return gateway;
}

/**
 * W1-T14998 — WHERE A FLEET ESCALATION ISSUE IS FILED: the host's private plan destination (the ops repository),
 * never public core (OBSERVED 2026-11-26: #21036, #21001, #21006). The body names the public PR by URL. With no route,
 * managed repositories file in themselves and the engine repository writes a ledger row only. An unreadable
 * destination or engine origin stops filing. An injected `exec` changes the transport, never the route.
 */
export type EscalationDestinationRead = () => { outcome: "named"; repository: string; checkPrivate?: true } | { outcome: "unfiled"; reason: string; unrouted?: true };

/** W1-T14998 — an operator's explicit escalation repository, `<owner>/<name>`, ahead of the plan destination. */
export const ESCALATION_REPOSITORY_ENV = "RMD_ESCALATION_REPOSITORY";

/** The host's own route, read on each gateway construction: {@link ESCALATION_REPOSITORY_ENV} when set, else the plan
 *  destination its instance config names. A set value that is not `<owner>/<name>` files nowhere, never a fallback. */
export const hostEscalationDestination: EscalationDestinationRead = () => escalationDestinationAt(instanceStateDir())();

/** W1-T14998 — the route for state directory `stateDir`: {@link ESCALATION_REPOSITORY_ENV} when set, else the plan
 *  destination it names (`rmd host-alert` and serve get theirs from `--state-root`, not HOME's config). */
export function escalationDestinationAt(stateDir: string | undefined): EscalationDestinationRead {
  return () => {
    const explicit = process.env[ESCALATION_REPOSITORY_ENV];
    if (explicit !== undefined && explicit !== "") {
      return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(explicit) && !/(^|\/)\.+(\/|$)/.test(explicit)
        ? { outcome: "named", repository: explicit, checkPrivate: true }
        : { outcome: "unfiled", reason: `${ESCALATION_REPOSITORY_ENV} is not <owner>/<name>` };
    }
    const named = planDestinationRepository(stateDir);
    if (named.outcome === "named") return { outcome: "named", repository: `${named.owner}/${named.repo}`, checkPrivate: true };
    return named.outcome === "off" ? { outcome: "unfiled", reason: NO_ESCALATION_ROUTE, unrouted: true }
      : { outcome: "unfiled", reason: `private-escalation-repository-unreadable: ${named.reason}` };
  };
}

const escalationRegistryText: EscalationRegistryRead = () =>
  runtimeInstanceRegistryText() ?? readFileIfExists(join(engineRoot, ".remudero", "daemon-instances.yaml"));

/** W1-T15071: `gateway` behind `repository`'s visibility, read on its first call; not private, it files nowhere. */
function privateOnlyGateway(gateway: AsyncIssueGateway, repository: string, run: (args: string[]) => string | Promise<string>): AsyncIssueGateway {
  const empty: Record<string, unknown> = { listOpen: [], listCommentsSince: [], ensureLabel: false };
  const gated: Record<string, unknown> = {};
  for (const [name, method] of Object.entries(gateway)) {
    if (typeof method !== "function") continue;
    gated[name] = async (...args: unknown[]) => {
      const refusal = await privacyRefusalAsync(repository, run);
      if (refusal === undefined) return (method as (...a: unknown[]) => unknown).apply(gateway, args);
      if (name in empty) return empty[name];
      throw new Error(`no escalation issue is filed: ${refusal}`);
    };
  }
  return gated as AsyncIssueGateway;
}

function escalationIssueRoute(opts: { destination?: EscalationDestinationRead; registryText?: EscalationRegistryRead },
  code: string, mode: "read" | "write" = "write"): ReturnType<EscalationDestinationRead> {
  // Production producers inject an exec too (SRE lane, liveness, host-alert), so only a destination names a route.
  const route = (opts.destination ?? hostEscalationDestination)();
  if (route.outcome === "named" || route.unrouted !== true) return route;
  let registryText: string | undefined;
  const registryRoute = registryEscalationRoute(code, () => registryText = (opts.registryText ?? escalationRegistryText)());
  if (registryRoute !== undefined) return registryRoute;
  try {
    if (engineRepository().toLowerCase() !== code.toLowerCase()) return route;
  } catch (error) {
    // Readers can still look for existing issues in the code repository when engine identity is unavailable.
    if (mode === "write" && !(error instanceof OwnerRepoUnresolvableError)) throw error;
    return { outcome: "unfiled", reason: "engine-repository-unreadable" };
  }
  return daemonInstanceEscalationRoute(registryText) ?? { outcome: "unfiled", reason: route.reason };
}

// Engine-scoped alerts on a product daemon use the launcher's instance identity.
function daemonInstanceEscalationRoute(text: string | undefined): ReturnType<EscalationDestinationRead> | undefined {
  const instance = runtimeInstanceRegistryInstanceName() ?? process.env.RMD_INSTANCE_NAME?.trim();
  if (!instance || text === undefined) return undefined;
  try {
    const repository = parseInstanceRegistry(text).instances.find((row) => row.live && row.name === instance)?.escalationRepository;
    return repository === undefined ? undefined : { outcome: "named", repository, checkPrivate: true };
  } catch (error) {
    const reason = error instanceof InstanceRegistryError ? error.code : (error as NodeJS.ErrnoException | undefined)?.code ?? "error";
    return { outcome: "unfiled", reason: `escalation-registry-unreadable: ${reason}` };
  }
}


/** W1-T14998 — the repository the host's escalation issues live in, for their readers: the route's, else the code's. */
export function escalationIssueRepository(owner: string, repo: string,
  destination: EscalationDestinationRead = hostEscalationDestination, registryText?: EscalationRegistryRead): [string, string] {
  const route = escalationIssueRoute({ destination, registryText }, `${owner}/${repo}`, "read");
  if (route.outcome !== "named") return [owner, repo];
  const [routeOwner, routeRepo] = route.repository.split("/") as [string, string];
  return [routeOwner, routeRepo];
}

/** W1-T14998 — every repository an escalation issue of `owner/repo` may live in: the route's (new issues), then the
 *  code repository (legacy ones, still read and answered). One entry when the route is the code repository or none. */
export function escalationIssueRepositories(owner: string, repo: string,
  destination: EscalationDestinationRead = hostEscalationDestination, registryText?: EscalationRegistryRead): string[] {
  const code = `${owner}/${repo}`;
  const route = escalationIssueRoute({ destination, registryText }, code, "read");
  return route.outcome === "named" && route.repository.toLowerCase() !== code.toLowerCase() ? [route.repository, code] : [code];
}

/** W1-T14998 — the `<owner>/<name>` an issue URL names, or undefined when it is not a GitHub issue URL. */
export function issueUrlRepository(url: string): string | undefined {
  return /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/\d+\/?$/.exec(url.trim())?.[1];
}

/** W1-T14998 — the code repository a body's `**Code-Repository:**` machine field records, or undefined. A routed
 *  gateway stamps it on each issue so one repository's listing, dedup and close in a shared pool skip another's. */
export function escalationCodeRepository(body: string | undefined): string | undefined {
  return /^\*\*Code-Repository:\*\*\s*(\S+)\s*$/m.exec(normalizeCandidateBody(escalationBodyInLegacyOrder(body) ?? ""))?.[1];
}

/** W1-T14998 — the `<owner>/<name>` of the first `/pull/<n>` URL in `text`, or undefined. A reading aid only: no
 *  listing classifies an issue's owner by the PR it names. */
export function prReferentRepositoryFromIssueText(text: string | undefined): string | undefined {
  return /(?:github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+))?\/pull\/\d+/.exec(escalationBodyInLegacyOrder(text) ?? "")?.[1];
}

/** W1-T14998 — whether `issue`, from a ROUTED (pooled) listing, is `codeRepository`'s. Its recorded code repository
 *  decides; recording none, it belongs to where it lives (`listedFrom`, else its URL's repository), since a routed
 *  producer stamps every write. PR links never decide. */
export function pooledIssueIsCodeRepositorys(issue: Pick<OpenIssue, "url" | "body">, codeRepository: string,
  listedFrom?: string): boolean {
  const owner = escalationCodeRepository(issue.body) ?? listedFrom ?? issueUrlRepository(issue.url);
  return owner !== undefined && owner.toLowerCase() === codeRepository.toLowerCase();
}

/** W1-T14998 — whether `body` records a code repository other than `codeRepository`: never its, routed or not. */
export function recordsAnotherCodeRepository(body: string | undefined, codeRepository: string): boolean {
  const recorded = escalationCodeRepository(body);
  return recorded !== undefined && recorded.toLowerCase() !== codeRepository.toLowerCase();
}

/** An unrouted gateway's listing, less issues recording another code repository (a pool this repository is). */
function withoutOtherRecordedIssues(gateway: AsyncIssueGateway, codeRepository: string): AsyncIssueGateway {
  const { listOpen } = gateway;
  if (!listOpen) return gateway;
  const own = (open: OpenIssue[]) => open.filter((issue) => !recordsAnotherCodeRepository(issue.body, codeRepository));
  return { ...gateway, listOpen: (label: string) => {
    const open = listOpen(label);
    return open instanceof Promise ? open.then(own) : own(open);
  } };
}

/** W1-T14998 — whether `gateway` lists from a routed pool (a real gateway on a configured route, even one naming the
 *  code repository), so readers apply {@link pooledIssueIsCodeRepositorys}; unrouted, fake or unfiled ones do not. */
export function escalationListingIsRouted(_owner: string, _repo: string, gateway: object): boolean {
  return gatewayMark(gateway, GATEWAY_REPOSITORY_MARK) !== undefined;
}

/** W1-T14998 — `body` with its code repository recorded first in its machine fields, so it is the one
 *  {@link escalationCodeRepository} reads even when the detail quotes another such line. A body already read as this
 *  repository's, or one the field would push past GitHub's body limit, is returned unchanged (that issue is then
 *  read as the repository it lives in, by {@link pooledIssueIsCodeRepositorys}). */
export function withCodeRepositoryField(body: string, codeRepository: string): string {
  if (escalationCodeRepository(body)?.toLowerCase() === codeRepository.toLowerCase()) return body;
  const line = `**Code-Repository:** ${codeRepository}`;
  // Right after the `**Host:**` line: the Class/Task/Host run and a fields block opening on `**Class:**` are what the
  // body's layout readers recognise. A body with no Host line (a hand-rendered one) takes it as its first line.
  const stamped = editEscalationMachineFields(body, (fields) => {
    const host = /^\*\*Host:\*\*.*$/m.exec(fields);
    if (!host) return `${line}\n${fields}`;
    const end = host.index + host[0].length; // `.` stops before `\r`, so a CRLF body's `\r` follows the match
    const crlf = fields[end] === "\r";
    return `${fields.slice(0, end)}${crlf ? "\r\n" : "\n"}${line}${fields.slice(end)}`;
  });
  return stamped.length <= GITHUB_ISSUE_BODY_LIMIT ? stamped : body;
}

/** W1-T14998 — a gateway filing in route `route` for `codeRepository`: writes are stamped and its open listing (dedup,
 *  the main-health rung, reconcilers) holds only that repository's issues, by {@link pooledIssueIsCodeRepositorys}. */
export function scopedToCodeRepository(gateway: AsyncIssueGateway, route: string, codeRepository: string,
  filterSameRepository = false): AsyncIssueGateway {
  // `filterSameRepository`: `route` is a configured pool even when it is the code repository; else such a gateway is
  // unrouted and stays unfiltered and unstamped.
  if (!filterSameRepository && route.toLowerCase() === codeRepository.toLowerCase()) return gateway;
  const own = (open: OpenIssue[]) => open.filter((issue) => pooledIssueIsCodeRepositorys(issue, codeRepository, route));
  const { create, listOpen, editBody } = gateway;
  return {
    ...gateway,
    create: (title, body, labels) => create(title, withCodeRepositoryField(body, codeRepository), labels),
    ...(listOpen ? { listOpen: (label: string) => {
      const open = listOpen(label);
      return open instanceof Promise ? open.then(own) : own(open);
    } } : {}),
    ...(editBody ? { editBody: (url: string, body: string) => editBody(url, withCodeRepositoryField(body, codeRepository)) } : {}),
  };
}

/** W1-T14998 — the repository a gateway files in, or undefined for a fake gateway or one that files nowhere. */
export function issueGatewayRepository(gateway: object): string | undefined {
  return gatewayMark(gateway, GATEWAY_REPOSITORY_MARK);
}

/** W1-T14998 — why a gateway files nowhere, or undefined when it files somewhere. */
export function issueGatewayUnfiled(gateway: object): string | undefined {
  return gatewayMark(gateway, GATEWAY_UNFILED_MARK);
}

/** A gateway that opens nothing: no open issue to dedupe against or retire, and every write refused with its reason. */
function unfiledIssueGateway(reason: string, form: "sync" | "async" = "async"): AsyncIssueGateway {
  const error = () => new Error(`no escalation issue is filed: ${reason}`);
  const gateway: AsyncIssueGateway = form === "sync" ? {
    create: () => { throw error(); }, closeWithComment: () => { throw error(); }, comment: () => { throw error(); },
    editBody: () => { throw error(); }, editComment: () => { throw error(); },
    listOpen: () => [], listCommentsSince: () => [], ensureLabel: () => false,
  } : {
    create: () => Promise.reject(error()), closeWithComment: () => Promise.reject(error()), comment: () => Promise.reject(error()),
    editBody: () => Promise.reject(error()), editComment: () => Promise.reject(error()),
    listOpen: () => Promise.resolve([]), listCommentsSince: () => Promise.resolve([]), ensureLabel: () => Promise.resolve(false),
  };
  markGateway(gateway, GATEWAY_UNFILED_MARK, reason);
  return gateway;
}

const NO_ESCALATION_ROUTE = "no-private-escalation-repository";
const engineRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const engineRepositoryCache: { value?: string } = {};

/** The engine repository is the checkout this installed module came from, independent of which managed target it drains. */
function engineRepository(): string {
  if (engineRepositoryCache.value !== undefined) return engineRepositoryCache.value;
  const { owner, repo } = resolveOwnerRepoAt(engineRoot);
  engineRepositoryCache.value = `${owner}/${repo}`;
  return engineRepositoryCache.value;
}

const OPEN_ISSUES_BY_LABEL_QUERY =
  "query($owner:String!,$name:String!,$label:String!,$cursor:String){repository(owner:$owner,name:$name){" +
  "issues(labels:[$label],states:OPEN,first:100,after:$cursor){nodes{number url title body createdAt}pageInfo{hasNextPage endCursor}}}}";

const CREATE_ISSUE_MUTATION =
  "mutation($repositoryId:ID!,$title:String!,$body:String!,$labelIds:[ID!]){" +
  "createIssue(input:{repositoryId:$repositoryId,title:$title,body:$body,labelIds:$labelIds}){issue{url}}}";

/** W1-T13690: an issue gateway that reads and opens issues through `gh api graphql` only, so it spends
 *  none of the core budget. The quota notice uses it for a core exhaustion. `listOpen` returns the shape
 *  {@link parseLabelledIssuesRest} returns; `create` reads the repository id and every label id in one
 *  query, then calls the createIssue mutation. There is no `ensureLabel`: a label with no id fails the create. */
export function ghIssueGatewayGraphql(
  codeOwner: string,
  codeRepo: string,
  opts: { exec?: (args: string[]) => Promise<string>; destination?: EscalationDestinationRead; registryText?: EscalationRegistryRead } = {},
): AsyncIssueGateway {
  const code = `${codeOwner}/${codeRepo}`;
  const route = escalationIssueRoute(opts, code);
  if (route.outcome === "unfiled" && route.unrouted !== true) return unfiledIssueGateway(route.reason);
  const repoArg = route.outcome === "named" ? route.repository : code;
  const [owner, repo] = repoArg.split("/") as [string, string];
  const run = opts.exec ?? ((args: string[]) => ghTextAsync(args));
  const graphql = async (query: string, vars: Record<string, string>): Promise<Record<string, unknown>> => {
    const args = ["api", "graphql", "-f", `query=${query}`];
    for (const [key, value] of Object.entries(vars)) args.push("-f", `${key}=${value}`);
    const answer = JSON.parse(await run(args)) as { data?: Record<string, unknown> | null; errors?: unknown };
    if (answer.errors !== undefined || !answer.data) {
      throw new Error(`GraphQL answer for ${repoArg} carried no data: ${JSON.stringify(answer.errors ?? null)}`);
    }
    return answer.data;
  };
  const gateway: AsyncIssueGateway = {
    async listOpen(label) {
      const issues: LabelledIssue[] = [];
      let cursor: string | undefined;
      do {
        const data = await graphql(OPEN_ISSUES_BY_LABEL_QUERY, { owner, name: repo, label, ...(cursor === undefined ? {} : { cursor }) });
        const page = (data.repository as { issues?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } } | null)?.issues;
        if (!page || !Array.isArray(page.nodes)) throw new Error(`GraphQL issue list for ${repoArg} carried no nodes`);
        for (const node of page.nodes as OpenIssue[]) {
          issues.push({ number: node.number, url: node.url, state: "open", title: node.title, body: node.body,
            ...(typeof node.createdAt === "string" ? { createdAt: node.createdAt } : {}) });
        }
        const next = page.pageInfo?.endCursor;
        if (page.pageInfo?.hasNextPage === true && typeof next !== "string") throw new Error(`GraphQL issue list for ${repoArg} has a next page and no cursor`);
        cursor = page.pageInfo?.hasNextPage === true ? next as string : undefined;
      } while (cursor !== undefined);
      return issues;
    },
    async create(title, body, labels) {
      assertLiveWriteAllowed("gh-issue-create", `filing an issue on ${repoArg}`);
      const decl = labels.map((_, i) => `,$l${i}:String!`).join("");
      const fields = labels.map((_, i) => `l${i}:label(name:$l${i}){id}`).join(" ");
      const ids = await graphql(`query($owner:String!,$name:String!${decl}){repository(owner:$owner,name:$name){id ${fields}}}`,
        { owner, name: repo, ...Object.fromEntries(labels.map((label, i) => [`l${i}`, label])) });
      const repository = ids.repository as Record<string, unknown> | null;
      if (typeof repository?.id !== "string") throw new Error(`GraphQL read of ${repoArg} carried no repository id`);
      const labelIds = labels.map((label, i) => {
        const id = (repository[`l${i}`] as { id?: unknown } | null | undefined)?.id;
        if (typeof id !== "string") throw new Error(`label ${label} has no id on ${repoArg}`);
        return id;
      });
      const args = ["api", "graphql", "-f", `query=${CREATE_ISSUE_MUTATION}`, "-f", `repositoryId=${repository.id}`,
        "-f", `title=${title}`, "-f", `body=${body}`];
      for (const id of labelIds) args.push("-f", `labelIds[]=${id}`);
      const answer = JSON.parse(await run(args)) as { data?: { createIssue?: { issue?: { url?: unknown } } } | null; errors?: unknown };
      const url = answer.data?.createIssue?.issue?.url;
      if (answer.errors !== undefined || typeof url !== "string") {
        throw new Error(`GraphQL createIssue on ${repoArg} returned no issue: ${JSON.stringify(answer.errors ?? null)}`);
      }
      return url;
    },
  };
  // Unrouted, it lists the code repository's own issues as the REST forms do; routed, it is the same pool they scope
  // (a route naming the code repository itself included), so its listing and writes are scoped the same way.
  if (route.outcome === "unfiled") return withoutOtherRecordedIssues(gateway, code);
  const scoped = scopedToCodeRepository(route.checkPrivate === true ? privateOnlyGateway(gateway, repoArg, run) : gateway, repoArg, code, true);
  markGateway(scoped, GATEWAY_REPOSITORY_MARK, repoArg);
  return scoped;
}

function issueGatewaySteps(
  repoArg: string,
  run: (args: string[]) => string | Promise<string>,
  drive: (steps: Steps<unknown>) => unknown,
): AsyncIssueGateway {
  const gh = (args: string[]) => step(() => run(args));
  return {
    ensureLabel: (label) =>
      drive(
        (function* () {
          try {
            yield* gh(["label", "create", label, "--repo", repoArg, "--color", "ededed", "--force"]);
            return true;
          } catch {
            return false;
          }
        })(),
      ),
    create: (title, body, labels) =>
      drive(
        (function* () {
          assertLiveWriteAllowed("gh-issue-create", `filing an issue on ${repoArg}`);
          const args = ["issue", "create", "--repo", repoArg, "--title", title, "--body", body];
          for (const label of labels) args.push("--label", label);
          return (yield* gh(args)).trim();
        })(),
      ),
    // OPEN issues only, with body (carries `**Task:** <id>`). Read over REST's `/issues`, NOT
    // `gh issue list --label`: that routes label filtering through GitHub's GraphQL `search()`
    // connection, throttled account-wide here; `ghJson(` cannot parse this bare `--paginate` shape. THROWS
    // on a `gh` failure — the caller degrades to no action this cycle, never "zero open".
    listOpen: (label) =>
      drive(
        (function* () {
          return parseLabelledIssuesRest(yield* gh(labelledIssuesRestArgs(repoArg, label, "open")));
        })(),
      ),
    closeWithComment: (url, comment, reason) =>
      drive(
        (function* () {
          // W1-T13221: "not planned" marks a superseded duplicate; absent, gh closes as completed.
          const why = reason ? ["--reason", reason] : [];
          try {
            yield* gh(["issue", "close", url, "--repo", repoArg, "--comment", comment, ...why]);
            return "commented";
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const cap1 = "Commenting is disabled on issues with more than 2500 comments";
            const cap2 = "Commenting is disabled on issues with more than 2500 comments.";
            if (msg.includes(cap1) || msg.includes(cap2)) {
              // GitHub rejects closing with a citation comment when the cap is reached; close without a comment
              yield* gh(["issue", "close", url, "--repo", repoArg, ...why]);
              return "comment_cap";
            }
            throw err;
          }
        })(),
      ),
    reopenWithComment: (url, comment) =>
      drive(
        (function* () {
          yield* gh(["issue", "reopen", url, "--repo", repoArg, "--comment", comment]);
        })(),
      ),
    comment: (url, body) =>
      drive(
        (function* () {
          yield* gh(["issue", "comment", url, "--repo", repoArg, "--body", body]);
        })(),
      ),
    editBody: (url, body) =>
      drive(
        (function* () {
          yield* gh(["issue", "edit", url, "--repo", repoArg, "--body", body]);
        })(),
      ),
    listCommentsSince: (url, sinceIso) =>
      drive(
        (function* () {
          const n = /\/issues\/(\d+)\s*$/.exec(url)?.[1];
          if (!n) throw new Error(`listCommentsSince: no issue number in ${url}`);
          const path = `repos/${repoArg}/issues/${n}/comments?since=${encodeURIComponent(sinceIso)}&per_page=100`;
          return parseIssueCommentRows(yield* gh(["api", path, "--paginate"]));
        })(),
      ),
    editComment: (commentId, body) =>
      drive(
        (function* () {
          yield* gh(["api", "-X", "PATCH", `repos/${repoArg}/issues/comments/${commentId}`, "-f", `body=${body}`]);
        })(),
      ),
  } as AsyncIssueGateway;
}

// ── W1-T2696: signed, single-use answer links ────────────────────────────────
//
// Signed option links let a notification execute a console choice (W1-T2273) without a new bot
// identity. W1-T2211 boundary: the daemon mints the secret under the worker-inaccessible state root.
//
// INVARIANT: a link authorises exactly one option on exactly one escalation, once, before its
// expiry. Signature, expiry and single-use are checked independently, and a refusal names which.
// FALSIFIER: test/escalation-answer-links.test.ts.

/** `<root>/state/escalation-link-secret` — the same state-root boundary
 *  `serviceTokensPath` sits behind, which settings/worker.json already denies a worker. */
export function escalationLinkSecretPath(root: string): string {
  return join(root, "state", "escalation-link-secret");
}

/** Where a consumed link's marker lands. Named by the signature, so the marker never
 *  reveals which option it answered to anyone listing the directory. */
export function escalationLinkUsedPath(root: string, signature: string): string {
  return join(root, "state", "escalation-links", `${signature}.used`);
}

/** Create-once, published whole, mode 600; a file that is not a 64-hex secret throws (an empty
 *  key forges every link). A rotation is: stop the daemon, delete the file, start it again. */
export function loadEscalationLinkSecret(
  root: string,
  io: { claim: typeof createOrReadPublished; mkdir: typeof mkdirSync } = {
    claim: createOrReadPublished,
    mkdir: mkdirSync,
  },
): string {
  const path = escalationLinkSecretPath(root);
  io.mkdir(dirname(path), { recursive: true });
  const result = io.claim(path, 0o600);
  if (result.created) {
    try {
      const secret = randomBytes(32).toString("hex");
      result.publish(`${secret}\n`);
      return secret;
    } finally {
      result.release();
    }
  }
  const secret = result.raw.trim();
  if (!HEX_SECRET_RE.test(secret)) {
    throw new InvalidSecretFileError(path, `holds ${secret.length} characters after trim, not a 64-hex secret`);
  }
  return secret;
}

/** No secret under this state root: no answer link was ever minted here, so none can verify. */
export class EscalationLinkSecretMissingError extends RmdError {
  readonly reason = "escalation-link-secret-missing";
  constructor(readonly path: string) {
    super("registry", GENERIC_EXIT_CODE, `escalation-link-secret-missing: ${path} does not exist, so no answer link was minted under this root`, { path });
    this.name = "EscalationLinkSecretMissingError";
  }
}

/** {@link loadEscalationLinkSecret} without the create (W1-T5057): what GET /v1/escalation/confirm
 *  verifies with, so a read never writes. The ping that mints a link creates the secret first. */
export function readEscalationLinkSecret(root: string): string {
  const path = escalationLinkSecretPath(root);
  if (!existsSync(path)) throw new EscalationLinkSecretMissingError(path);
  const secret = readFileSync(path, "utf8").trim();
  if (!HEX_SECRET_RE.test(secret)) throw new InvalidSecretFileError(path, `holds ${secret.length} characters after trim, not a 64-hex secret`);
  return secret;
}

/** The fields a link signs over. Order is fixed: a signature is over this exact string. */
export interface OptionLinkClaims {
  readonly escalationId: string;
  /** The escalation's class. Carried and SIGNED because the answer must derive the same
   *  {@link ThreadIdentity} the escalation was raised under, and a class taken from an
   *  unsigned query could redirect an answer onto a different thread. */
  readonly cls: string;
  readonly route: EscalationOptionRoute;
  readonly expiresAtMs: number;
}

/** The signed payload, canonical and delimiter-separated. A field may not contain the
 *  delimiter, which `mintOptionLink` enforces rather than assuming. */
function optionLinkPayload(c: OptionLinkClaims): string {
  for (const [name, value] of [["escalation id", c.escalationId], ["class", c.cls]] as const) {
    if (value.includes("|")) {
      throw new Error(`${name} ${JSON.stringify(value)} contains the signing delimiter "|"`);
    }
  }
  return `${c.escalationId}|${c.cls}|${c.route}|${c.expiresAtMs}`;
}

export function signOptionLink(claims: OptionLinkClaims, secret: string): string {
  return createHmac("sha256", secret).update(optionLinkPayload(claims), "utf8").digest("hex");
}

/** How long a minted link stays answerable. Picked, not measured — an escalation the operator
 *  has not answered in a day wants a fresh look at the issue, not a stale one-tap. */
export const OPTION_LINK_TTL_MS = 24 * 60 * 60 * 1000;

/** Executable options get one answer URL. Operator-only acts return undefined, preserving
 * prose rather than rendering a link the console cannot execute. */
export function mintOptionLink(
  escalationId: string,
  cls: string,
  kind: EscalationOptionKind,
  secret: string,
  nowMs: number,
  baseUrl: string,
): string | undefined {
  if (kind.type !== "executable") return undefined;
  const claims: OptionLinkClaims = { escalationId, cls, route: kind.route, expiresAtMs: nowMs + OPTION_LINK_TTL_MS };
  const sig = signOptionLink(claims, secret);
  const q = new URLSearchParams({
    e: claims.escalationId,
    c: claims.cls,
    r: claims.route,
    x: String(claims.expiresAtMs),
    s: sig,
  });
  return `${baseUrl.replace(/\/$/, "")}/v1/escalation/confirm?${q.toString()}`;
}

export type OptionLinkRefusal = "bad-request" | "forged" | "expired" | "already-used";
export type OptionLinkCheck =
  | { readonly ok: true; readonly claims: OptionLinkClaims; readonly signature: string }
  | { readonly ok: false; readonly reason: OptionLinkRefusal; readonly detail: string };

/** Verify before acting; keep independent refusals actionable: forged = attack/corruption,
 * expired = stale ping to re-raise, already-used = benign double-tap. Collapsing them hides
 * attacks among second taps in the ledger. */
export function verifyOptionLink(
  query: URLSearchParams,
  secret: string,
  nowMs: number,
  isUsed: (signature: string) => boolean,
): OptionLinkCheck {
  const e = query.get("e");
  const c = query.get("c");
  const r = query.get("r");
  const x = query.get("x");
  const s = query.get("s");
  if (!e || !c || !r || !x || !s || !/^[0-9a-f]{64}$/.test(s) || !/^\d+$/.test(x)) {
    return { ok: false, reason: "bad-request", detail: "a link must carry e, c, r, x and a 64-hex s" };
  }
  if (!(r in ESCALATION_OPTION_ROUTES)) {
    return { ok: false, reason: "bad-request", detail: `route ${JSON.stringify(r)} is outside the closed set` };
  }
  const claims: OptionLinkClaims = { escalationId: e, cls: c, route: r as EscalationOptionRoute, expiresAtMs: Number(x) };
  // Signature FIRST: an expired or used link whose signature does not verify is forged, and
  // reporting it as merely expired would hide that.
  const expected = Buffer.from(signOptionLink(claims, secret), "utf8");
  const given = Buffer.from(s, "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: "forged", detail: "signature does not verify" };
  }
  if (claims.expiresAtMs <= nowMs) {
    return { ok: false, reason: "expired", detail: `expired at ${new Date(claims.expiresAtMs).toISOString()}` };
  }
  if (isUsed(s)) {
    return { ok: false, reason: "already-used", detail: "this link has already answered its escalation" };
  }
  return { ok: true, claims, signature: s };
}

/** Mark a verified link consumed. Exclusive-create, so two taps racing cannot both win: the
 *  loser sees the marker already there and is refused `already-used` on its own check. */
export function consumeOptionLink(
  root: string,
  signature: string,
  io: { create: typeof createOrReadExclusive; close: typeof closeSync; mkdir: typeof mkdirSync } = {
    create: createOrReadExclusive,
    close: closeSync,
    mkdir: mkdirSync,
  },
): boolean {
  const path = escalationLinkUsedPath(root, signature);
  io.mkdir(dirname(path), { recursive: true });
  const result = io.create(path, 0o600);
  if (result.created) {
    io.close(result.fd);
    return true;
  }
  return false;
}
