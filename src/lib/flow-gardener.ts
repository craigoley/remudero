/**
 * W1-T5904 — THE FLOW GARDENER FILES A STAGE THAT SLOWS DOWN.
 *
 * Once a UTC day it measures every PR merged in the last 24 h, per class (plan / code / gardener) and per
 * stage, from rows the fleet already writes plus GitHub's CI run timings, and compares each stage's p50
 * with the 7 days before. Stages: open->merged, CI wall clock, CI green to observed review eligibility,
 * review-queue wait (sweep.review_eligible ->
 * sweep.review_admitted, split by `surface`), ready->merged (the later of the last green review and CI
 * green, to the merge; split by `arm_surface`, light|absent=full since W1-T5922), pushes, branch updates
 * and fix rounds per PR. It writes one `flow.report` row and a markdown summary, and files ONE plan task
 * per regressed stage through the gardeners' machine-filing path, never a second while one is open.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { catalogOrigins } from "./catalog-origins.js";
import { readEscalationOpsSnapshot } from "./escalation-referent.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { GardenMintTimedOutError, landedPrUrl, prepareGardenTaskIds, recordGardenMintTimeout, type GardenTaskIdMinter, type GardenerDeps } from "./gardener.js";
import { ghJsonAsync, ghTextAsync } from "./github-transport.js";
import { classifyContribution, feedbackContentDigest, type AdmissionSettings, type AdmissionDecision } from "./contributor-admission.js";
import { prUrlKey } from "./ledger-carry.js";
import { readLedgerUnionRecordsSync } from "./ledger-union.js";
import { machineShardLandingGuard, renderMachineShard } from "./machine-filing.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { loadPlan, newTestPath, retirementHoldsOrigin, taskLandedOnMain } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { automergeHoldFromLedger, cappedOverrideFromLedger, decideArmFromLedgerVerdict, priorReviewVerdictFromLedger } from "./review.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

const MIN_MS = 60_000;
const DAY_MS = 24 * 60 * MIN_MS;

export const FLOW_REPORT_STEP = "flow.report";
export const FLOW_WOULD_FILE_STEP = "flow.would_file";
export const FLOW_REGRESSION_FILED_STEP = "flow.regression_filed";
export const FLOW_REGRESSION_OPEN_STEP = "flow.regression_open";
export const FLOW_FILING_DEFERRED_STEP = "flow.filing_deferred";
export const FLOW_FILING_FAILED_STEP = "flow.filing_failed";
export const FLOW_INPUT_UNREADABLE_STEP = "flow.input_unreadable";
export const FLOW_GARDENER_FAILED_STEP = "flow.gardener_failed";
export const FLOW_STATE_FILE = "flow-gardener.json";
export const FLOW_REPORT_FILE = "flow-report.md";

export type FlowClass = "plan" | "code" | "gardener";
export const FLOW_STAGES = ["time_to_merge", "ci_wall_clock", "ci_green_to_review_eligible", "review_queue_wait", "ready_to_merged", "pushes", "branch_updates", "fix_rounds", "idle_reviews"] as const;
export type FlowStage = (typeof FLOW_STAGES)[number];
const COUNT_STAGES: ReadonlySet<FlowStage> = new Set(["pushes", "branch_updates", "fix_rounds", "idle_reviews"]);

/** A stage regresses when its 24 h p50 reaches this multiple of its baseline p50. BACKSTOP: the design's
 *  stated factor; the operator's 2026-10-05 day was ~2x a healthy one (code p90 109-120 min vs p50 38). */
export const FLOW_REGRESSION_FACTOR = 2;
/** ...and moves by at least this much, so a 1 -> 2 minute wait or a 0 -> 0 count is not a regression. */
const FLOW_MIN_DELTA: Readonly<Record<"minutes" | "count", number>> = { minutes: 5, count: 1 };
/** BACKSTOP: follow-ups filed per UTC day; each stage is filed once while open, so this binds only when
 *  several stages regress together (one cause, usually) and the queue would otherwise take them all. */
export const FLOW_FILINGS_PER_DAY_MAX = 2;
/** BACKSTOP: GitHub CI reads per pass; results are cached per PR, and 80-120 PRs merged a day on 10-04..05. */
export const FLOW_GH_READS_PER_PASS_MAX = 200;
const FLOW_MIN_CURRENT_SAMPLES = 3;
const FLOW_MIN_BASELINE_SAMPLES = 5;
/** A filing not yet in the plan (its PR is still open) counts as an open follow-up this long. */
const FLOW_UNPLANNED_FILING_OPEN_MS = 7 * DAY_MS;
const FLOW_BASELINE_DAYS = 7;
const FLOW_READ_DAYS = FLOW_BASELINE_DAYS + 2;

/** Measured by hand 2026-10-04..05 (W1-T5904's note), used until 7 days of rolling history exist. */
export const FLOW_SEED_BASELINES: Readonly<Record<string, { p50: number; p90?: number }>> = {
  "code:time_to_merge:all": { p50: 38, p90: 120 },
  "plan:time_to_merge:all": { p50: 29 },
  "code:ci_wall_clock:all": { p50: 22 },
  "code:review_queue_wait:light": { p50: 45 },
};
const SEED_SOURCE = "seed-2026-10-05";

/** The files a regressed stage's follow-up starts from. */
const STAGE_OWNER: Readonly<Record<FlowStage, string>> = {
  time_to_merge: "src/lib/sweep.ts",
  ci_wall_clock: ".github/workflows/ci.yml",
  ci_green_to_review_eligible: "src/lib/sweep.ts",
  review_queue_wait: "src/lib/sweep.ts",
  ready_to_merged: "src/lib/sweep.ts",
  pushes: "src/lib/sweep.ts",
  branch_updates: "src/lib/sweep.ts",
  fix_rounds: "src/lib/sweep.ts",
  idle_reviews: "src/lib/sweep.ts",
};

const READ_STEPS = [
  "pr.opened", "pr.terminal", "sweep.review_eligible", "sweep.review_admitted", "review.posted",
  "automerge.armed", "automerge.direct_merge_preflight_refused", "automerge.capped_override_granted", "automerge.hold_engaged", "automerge.hold_released", "sweep.update_branch.updated", "fix.dispatch", "fix.done", "branch.update_requested", "review.plan_only_reviewed",
];
export const ADMISSION_FLOW_STEP = "admission_flow.shadow";
/** PRIMARY CONTROL: selected terminal evidence is normally limited to eight reads per off-loop pass. */
export const ADMISSION_FLOW_READ_MAX = 8;
const ADMISSION_FLOW_TIMEOUT_MS = 5_000;
const dispositionStatuses = new Set(["trusted", "would-close", "pending", "owner-action", "noop", "adopted", "simulated-closed"]);
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const databaseId = (value: unknown): number => positiveId(value) ? value
  : typeof value === "string" && /^[1-9][0-9]*$/.test(value) && positiveId(Number(value)) ? Number(value) : NaN;

export interface AdmissionFlowInput {
  owner: string; repo: string; settings?: AdmissionSettings;
  readCorpus?: AdmissionFlowRead;
  readLedger?: () => FlowLedgerRead;
}
export type AdmissionFlowRead = (query: string) => Promise<unknown>;
export interface AdmissionFlowCorpus { ok: boolean; body?: unknown; observedAtMs: number; policyDigest?: string; reason?: string }
export interface AdmissionFlowPr {
  pr: number; itemId: number; actorId: number; head: string; openedAtMs: number;
  outcome: AdmissionDecision["outcome"]; causeKey: string;
  evidence: "missing-disposition" | "current-disposition" | "stale-disposition";
  status?: string; originalReason?: string;
  observedRollup: "SUCCESS" | "FAILURE" | "PENDING" | "ERROR" | "EXPECTED" | "UNKNOWN";
  next: "required-current-head-checks" | "bounded-recovery-observation";
}
export interface AdmissionFlowReport {
  mode: "shadow"; permission: "not-granted"; coverage: "not-enabled" | "unknown" | "unmeasured" | "measured";
  reason: string; healthy: boolean; repositoryId?: number; policyDigest?: string; populationDigest?: string;
  observedAtMs: number; trusted: AdmissionFlowPr[]; affected: AdmissionFlowPr[];
  corpusCoverage: AdmissionFlowReport["coverage"];
  mergeCreditCoverage: "unknown" | "observed-window"; mergeCredits: Record<string, string>;
  terminal: number[]; attempts: "unknown-from-ledger";
  healthDomain: "admission-shadow-evidence"; runtimeFlow: "not-certified";
}

const admissionFlowText: AdmissionFlowRead = async query => JSON.parse(await ghTextAsync(
  ["api", "graphql", "-f", `query=${query}`], { timeout: ADMISSION_FLOW_TIMEOUT_MS, maxBuffer: 1 << 20 }));
const admissionReads = new WeakSet<AdmissionFlowRead>();

/** One bounded, read-only corpus request on the existing off-loop pass, never an inbox scanner. */
export async function readAdmissionFlowCorpus(input: AdmissionFlowInput, selected: readonly number[], clock: Clock = systemClock): Promise<AdmissionFlowCorpus> {
  const started = clock.now(), settings = input.settings;
  if (!settings || settings.mode !== "shadow" || settings.disposition !== "shadow") return { ok: false, observedAtMs: started, reason: "not-enabled" };
  if (!positiveId(settings.repositoryId) || !/^[A-Za-z0-9_.-]+$/.test(input.owner) || !/^[A-Za-z0-9_.-]+$/.test(input.repo)
    || !settings.policy || !Number.isFinite(settings.policy.maxEvidenceAgeMs) || settings.policy.maxEvidenceAgeMs < 0
    || selected.length > ADMISSION_FLOW_READ_MAX || selected.some(n => !positiveId(n))) return { ok: false, observedAtMs: started, reason: "invalid-corpus-request" };
  const read = input.readCorpus ?? admissionFlowText;
  const policyDigest = feedbackContentDigest(settings);
  if (admissionReads.has(read)) return { ok: false, observedAtMs: started, reason: "read-still-in-flight" };
  const fields = "number fullDatabaseId state createdAt headRefOid author{__typename ... on User{databaseId} ... on Bot{databaseId}} repository{databaseId nameWithOwner isPrivate} headRepository{databaseId nameWithOwner isPrivate} commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}";
  const query = `query{repository(owner:${JSON.stringify(input.owner)},name:${JSON.stringify(input.repo)}){databaseId nameWithOwner isPrivate pullRequests(first:100,states:OPEN){totalCount pageInfo{hasNextPage}nodes{${fields}}} merged:pullRequests(first:100,states:MERGED,orderBy:{field:CREATED_AT,direction:DESC}){pageInfo{hasNextPage}nodes{body headRefName mergedAt}} ${[...new Set(selected)].map(n => `p${n}:pullRequest(number:${n}){${fields}}`).join(" ")}}}`;
  admissionReads.add(read);
  const timeout = Math.min(ADMISSION_FLOW_TIMEOUT_MS, Math.max(1, settings.policy.maxEvidenceAgeMs));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const body = await Promise.race([Promise.resolve().then(() => read(query)).finally(() => admissionReads.delete(read)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("corpus-read-timeout")), timeout); })]);
    return { ok: true, body, observedAtMs: started, policyDigest };
  } catch { // Transport, malformed bytes and a stalled read stay unknown; no fresh effect budget.
    return { ok: false, observedAtMs: started, reason: "corpus-unreadable" };
  } finally { if (timer !== undefined) clearTimeout(timer); }
}

/** Current numeric identities control health; stored admission text is never current authority. */
export function admissionFlowReport(input: AdmissionFlowInput, ledger: FlowLedgerRead, corpus: AdmissionFlowCorpus, nowMs: number): AdmissionFlowReport {
  const report: AdmissionFlowReport = { mode: "shadow", permission: "not-granted", coverage: "unknown", reason: "evidence-unreadable",
    healthy: false, observedAtMs: nowMs, trusted: [], affected: [], terminal: [], attempts: "unknown-from-ledger",
    healthDomain: "admission-shadow-evidence", runtimeFlow: "not-certified", corpusCoverage: "unknown",
    mergeCreditCoverage: "unknown", mergeCredits: {} };
  const settings = input.settings;
  if (!settings || settings.mode !== "shadow" || settings.disposition !== "shadow") return { ...report, coverage: "not-enabled", corpusCoverage: "not-enabled", reason: "not-enabled" };
  const snapshot = feedbackContentDigest(settings);
  const unknown = (reason: string): AdmissionFlowReport => ({ ...report, coverage: "unknown", reason });
  if (!settings.policy || !Array.isArray(settings.policy.ownerIds) || !Array.isArray(settings.policy.organizationIds)
    || !Array.isArray(settings.policy.services) || typeof settings.policy.version !== "string"
    || corpus.policyDigest !== snapshot) return unknown("policy-unreadable-or-changed");
  if (!ledger.ok || !corpus.ok || object(corpus.body).errors !== undefined) return unknown("ledger-or-corpus-unreadable");
  if (!Number.isFinite(nowMs) || corpus.observedAtMs > nowMs || corpus.observedAtMs < 0
    || nowMs - corpus.observedAtMs > Math.min(ADMISSION_FLOW_TIMEOUT_MS, settings.policy.maxEvidenceAgeMs)) return unknown("stale-corpus");
  const repo = object(object(object(corpus.body).data).repository), connection = object(repo.pullRequests);
  if (repo.databaseId !== settings.repositoryId || !positiveId(repo.databaseId) || repo.nameWithOwner !== `${input.owner}/${input.repo}`
    || repo.isPrivate !== false || !Array.isArray(connection.nodes) || object(connection.pageInfo).hasNextPage !== false
    || connection.totalCount !== connection.nodes.length || connection.nodes.length > 100) return unknown("corpus-incomplete-or-private");
  const dispositionRows = ledger.rows.filter(r => r.step === "contributor_disposition.shadow" && r.mode === "shadow" && r.evidence_domain === "shadow");
  const numbers = new Set<number>();
  for (const value of connection.nodes) {
    const pr = object(value), actor = object(pr.author), target = object(pr.repository), headRepo = object(pr.headRepository);
    const item = databaseId(pr.fullDatabaseId);
    const opened = typeof pr.createdAt === "string" ? Date.parse(pr.createdAt) : NaN;
    if (!positiveId(pr.number) || numbers.has(pr.number) || !positiveId(item) || !positiveId(actor.databaseId)
      || !["User", "Bot"].includes(String(actor.__typename)) || !positiveId(headRepo.databaseId)
      || target.databaseId !== repo.databaseId || target.nameWithOwner !== repo.nameWithOwner || target.isPrivate !== false
      || typeof headRepo.isPrivate !== "boolean" || typeof headRepo.nameWithOwner !== "string" || pr.state !== "OPEN"
      || typeof pr.headRefOid !== "string" || !/^[a-f0-9]{40}$/i.test(pr.headRefOid)
      || !Number.isFinite(opened) || opened < 0 || opened > corpus.observedAtMs) return unknown("identity-or-open-context-unreadable");
    numbers.add(pr.number);
    const decision = classifyContribution({ repositoryId: settings.repositoryId, prNumber: pr.number, headSha: pr.headRefOid,
      observedAtMs: corpus.observedAtMs, origin: { actor: { id: actor.databaseId, type: String(actor.__typename) },
        headRepository: { id: headRepo.databaseId, fullName: headRepo.nameWithOwner }, targetRepository: { id: settings.repositoryId, fullName: String(repo.nameWithOwner) } } },
    "disposition", settings.policy, [], nowMs);
    const cause = feedbackContentDigest(["shadow", settings.repositoryId, input.owner, input.repo, pr.number]);
    const history = dispositionRows.filter(r => r.repository_id === settings.repositoryId && r.pr_number === pr.number && r.cause === cause);
    if (history.some(r => typeof r.sequence !== "number" || !Number.isSafeInteger(r.sequence) || r.sequence < 0 || !dispositionStatuses.has(String(r.status)) || r.permission !== "not-granted"
      || !Number.isFinite(tsOf(r)) || tsOf(r) > nowMs || typeof r.head_sha !== "string" || !/^[a-f0-9]{40}$/i.test(r.head_sha))) return unknown("disposition-receipt-unreadable");
    const latest = [...history].sort((a, b) => Number(b.sequence) - Number(a.sequence) || tsOf(b) - tsOf(a))[0];
    const evidence = !latest ? "missing-disposition" : latest.head_sha === pr.headRefOid ? "current-disposition" : "stale-disposition";
    const commits = object(pr.commits).nodes;
    const commit = Array.isArray(commits) && commits.length === 1 ? object(object(commits[0]).commit) : {};
    const rollup = String(object(commit.statusCheckRollup).state);
    const observedRollup = commit.oid === pr.headRefOid && ["SUCCESS", "FAILURE", "PENDING", "ERROR", "EXPECTED"].includes(rollup)
      ? rollup as AdmissionFlowPr["observedRollup"] : "UNKNOWN";
    const reasonClass = decision.outcome === "trusted" ? "trusted-flow" : decision.outcome === "unknown" ? "origin-unknown" : "disposition-evidence";
    const row: AdmissionFlowPr = { pr: pr.number, itemId: item, actorId: actor.databaseId, head: pr.headRefOid, openedAtMs: opened,
      outcome: decision.outcome, causeKey: `admission-${feedbackContentDigest(["shadow", settings.repositoryId, reasonClass])}`,
      observedRollup,
      evidence, ...(latest ? { status: String(latest.status), originalReason: String(latest.original_reason ?? latest.reason) } : {}),
      next: decision.outcome === "trusted" ? "required-current-head-checks" : "bounded-recovery-observation" };
    (decision.outcome === "trusted" ? report.trusted : report.affected).push(row);
  }
  const historical = [...new Set(dispositionRows.filter(r => r.repository_id === settings.repositoryId && positiveId(r.pr_number)).map(r => Number(r.pr_number)))];
  if (historical.length > ADMISSION_FLOW_READ_MAX) return unknown("selected-terminal-read-bound");
  const selected = historical;
  for (const n of selected.filter(n => !numbers.has(n))) {
    const current = object(repo[`p${n}`]);
    if (current.number !== n || !["MERGED", "CLOSED"].includes(String(current.state)) || !positiveId(databaseId(current.fullDatabaseId))
      || object(current.repository).databaseId !== settings.repositoryId || object(current.repository).nameWithOwner !== repo.nameWithOwner
      || object(current.repository).isPrivate !== false) return unknown("selected-terminal-unreadable");
    report.terminal.push(n);
  }
  if (feedbackContentDigest(settings) !== snapshot) return unknown("policy-changed");
  report.repositoryId = settings.repositoryId;
  report.policyDigest = snapshot;
  report.populationDigest = feedbackContentDigest([...numbers].sort((a, b) => a - b));
  const merged = object(repo.merged);
  if (Array.isArray(merged.nodes) && merged.nodes.length <= 100 && typeof object(merged.pageInfo).hasNextPage === "boolean"
    && merged.nodes.every(value => { const row = object(value); return typeof row.body === "string" && typeof row.headRefName === "string"
      && typeof row.mergedAt === "string" && Number.isFinite(Date.parse(row.mergedAt)) && Date.parse(row.mergedAt) >= 0 && Date.parse(row.mergedAt) <= corpus.observedAtMs; })) {
    report.mergeCreditCoverage = "observed-window";
    for (const value of merged.nodes) {
      const row = object(value), branch = /^run-(W[0-9]+-T[0-9]+)-[0-9]+$/.exec(String(row.headRefName));
      const trailers = [...String(row.body).matchAll(/^Remudero-Task:[ \t]*(W[0-9]+-T[0-9]+)[ \t]*$/gm)].map(match => match[1]!);
      for (const id of [...trailers, ...(branch ? [branch[1]!] : [])]) {
        const at = String(row.mergedAt), prior = report.mergeCredits[id];
        if (prior === undefined || Date.parse(prior) < Date.parse(at)) report.mergeCredits[id] = at;
      }
    }
  }
  // An owner/scoped-service PR is the production positive control. No affected population is
  // unmeasured, not a measured zero; decoder fixtures are a separate test control.
  report.corpusCoverage = report.trusted.length === 0 || (report.affected.length === 0 && report.terminal.length === 0) ? "unmeasured" : "measured";
  report.coverage = report.corpusCoverage;
  report.reason = report.coverage === "measured" ? "current-corpus-controls" : "population-control-missing";
  if (report.affected.some(r => r.outcome === "unknown")) return unknown("current-origin-unresolved");
  report.healthy = report.coverage === "measured" && report.affected.length === 0 && report.terminal.length > 0;
  if (report.corpusCoverage === "measured" && !report.healthy) return unknown("open-recovery-not-terminal");
  return report;
}

/** Reuses the daily/off-loop gardens and their ledger union, keeping archive loss explicit. */
export async function observeAdmissionFlow(deps: GardenerDeps, input: AdmissionFlowInput): Promise<AdmissionFlowReport> {
  const clock = deps.clock ?? systemClock;
  if (!input.settings || input.settings.mode !== "shadow" || input.settings.disposition !== "shadow") {
    return admissionFlowReport(input, { ok: false, rows: [], unread: [] }, { ok: false, observedAtMs: clock.now() }, clock.now());
  }
  let ledger: FlowLedgerRead;
  try {
    ledger = input.readLedger ? input.readLedger() : readLedgerUnionRecordsSync(deps.stateDir,
      { step: ["contributor_disposition.shadow", ADMISSION_FLOW_STEP], requireArchives: true, refuseIncomplete: true });
  } catch { // Missing/unreadable history is not healthy flow or a reset of recovery counts.
    ledger = { ok: false, rows: [], unread: ["ledger-unreadable"] };
  }
  const selected = [...new Set(ledger.rows.filter(r => r.step === "contributor_disposition.shadow" && r.evidence_domain === "shadow"
    && r.repository_id === input.settings?.repositoryId && positiveId(r.pr_number)).map(r => Number(r.pr_number)))].slice(-ADMISSION_FLOW_READ_MAX);
  const corpus = await readAdmissionFlowCorpus(input, selected, clock);
  const report = admissionFlowReport(input, ledger, corpus, clock.now());
  deps.log(ADMISSION_FLOW_STEP, { ...report, recovery_counts: "unknown-from-ledger", owner_override: "preserved" });
  return report;
}
/** Raw-line prefilter: the stage rows, a disposition that carries `arm_surface`, a gardener's filing row. */
const FLOW_LINE = new RegExp(
  `"step":"(?:${READ_STEPS.map((s) => s.replaceAll(".", "\\.")).join("|")})"|"arm_surface"|"run_id":"GARDEN-[^"]*".*"(?:pr_url|filing_pr)":"https:`,
);
const FLOW_SHADOW_LINE = new RegExp(`${FLOW_LINE.source}|"step":"${FLOW_WOULD_FILE_STEP.replaceAll(".", "\\.")}"`);

type Row = Record<string, unknown>;

export interface FlowLedgerRead {
  ok: boolean;
  rows: Row[];
  unread: string[];
}

/** Standing operator decisions the production merge path honours at any age: a hold has no head binding and is
 *  retained across compaction so it outlives a push (W1-T1000002), and a capped override stands while its head does. */
export const FLOW_STANDING_STEPS = ["automerge.hold_engaged", "automerge.hold_released", "automerge.capped_override_granted"] as const;

/** The ledger union since `sinceIso`, narrowed to the rows a flow pass reads, preceded by every standing decision
 *  older than it, read from the whole union in ledger order (a hold is "last one wins"). */
export function readFlowLedger(stateDir: string, sinceIso: string, repository?: string): FlowLedgerRead {
  const target = repository?.toLowerCase();
  const pattern = repository === undefined ? FLOW_LINE : FLOW_SHADOW_LINE;
  const read = readLedgerUnionRecordsSync(stateDir, { since: sinceIso, pattern, refuseIncomplete: true });
  const standing = readLedgerUnionRecordsSync(stateDir, {
    step: target === undefined ? FLOW_STANDING_STEPS : [...FLOW_STANDING_STEPS, "daemon.target"],
    refuseIncomplete: true,
  });
  const sinceMs = Date.parse(sinceIso);
  const older = standing.rows.filter((row) => row.step !== "daemon.target" && tsOf(row) < sinceMs);
  const rows = [...older, ...read.rows];
  const runTargets = new Map<unknown, string>();
  for (const row of standing.rows) {
    if (row.step === "daemon.target" && typeof row.run_id === "string" && typeof row.gateway === "string") {
      runTargets.set(row.run_id, row.gateway);
    }
  }
  return { ok: read.ok && standing.ok, rows: target === undefined ? rows : rows.filter((row) => {
    const pr = prUrlKey(row.pr_url) ?? prUrlKey(row.repair_pr_url) ?? prUrlKey(row.filing_pr);
    const scope = pr?.split("#", 1)[0]
      ?? (typeof row.repository === "string" ? row.repository : undefined)
      ?? (typeof row.repo === "string" && /^[^/\s]+\/[^/\s]+$/.test(row.repo) ? row.repo : undefined)
      ?? runTargets.get(row.run_id);
    // Holds and older receipts without repository metadata already apply within this instance's ledger.
    return scope === undefined || scope.toLowerCase() === target;
  }), unread: [...read.unread, ...standing.unread] };
}

export interface FlowCiReading {
  minutes: number;
  doneMs: number;
}

/** The last complete UTC day before `nowMs`: consecutive daily passes read adjacent windows at any wall-clock time. */
export function openQueueWindow(nowMs: number): { fromMs: number; toMs: number } {
  const toMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return { fromMs: toMs - DAY_MS, toMs };
}

/** BACKSTOP: GitHub search answers at most this many results, so a larger window cannot be read whole. */
const GITHUB_SEARCH_RESULT_LIMIT = 1000;

/** The open cohort and the window's arrivals and terminals, paged in batched GraphQL rounds, never one read per PR. */
export function flowOpenQueueReader(
  owner: string, repo: string, readJson: (args: string[]) => Promise<unknown> = ghJsonAsync, clock: Clock = systemClock,
): (window: { fromMs: number; toMs: number }) => Promise<FlowOpenQueueRead> {
  return async (window) => {
    const fields = "number createdAt updatedAt headRefOid headRefName isDraft mergeable reviewDecision commits(last:1){nodes{commit{oid statusCheckRollup{state}}}}";
    const span = `${fixedClock(window.fromMs).iso().slice(0, 19)}Z..${fixedClock(window.toMs - 1000).iso().slice(0, 19)}Z`;
    const conns = [
      { key: "open", q: "", after: "", done: false, total: NaN, nodes: [] as unknown[] },
      { key: "created", q: `repo:${owner}/${repo} is:pr created:${span}`, after: "", done: false, total: NaN, nodes: [] as unknown[] },
      { key: "closed", q: `repo:${owner}/${repo} is:pr closed:${span}`, after: "", done: false, total: NaN, nodes: [] as unknown[] },
    ];
    let reason: string | undefined;
    let ok = true;
    while (conns.some((c) => !c.done)) {
      const parts = conns.filter((c) => !c.done).map((c) => {
        const after = c.after ? `,after:${JSON.stringify(c.after)}` : "";
        return c.key === "open"
          ? `repository(owner:"${owner}",name:"${repo}"){pullRequests(states:OPEN,first:100${after},orderBy:{field:UPDATED_AT,direction:DESC}){totalCount pageInfo{hasNextPage endCursor} nodes{${fields}}}}`
          : `${c.key}: search(query:${JSON.stringify(c.q)},type:ISSUE,first:100${after}){issueCount pageInfo{hasNextPage endCursor} nodes{... on PullRequest{${fields} mergedAt closedAt}}}`;
      });
      const body = await readJson(["api", "graphql", "-f", `query=query{${parts.join(" ")}}`]) as Record<string, unknown> | null;
      if (Array.isArray(body?.errors) && body!.errors.length > 0) throw new Error("flow: GitHub open-queue GraphQL query failed");
      if (body === null || typeof body !== "object") { ok = false; break; }
      const data = object(body.data);
      for (const c of conns.filter((x) => !x.done)) {
        const connection = c.key === "open" ? object(object(data.repository).pullRequests) : object(data[c.key]);
        const page = Array.isArray(connection.nodes) ? connection.nodes : [];
        const info = object(connection.pageInfo);
        c.total = Number(c.key === "open" ? connection.totalCount : connection.issueCount);
        c.nodes.push(...page);
        if (c.key !== "open" && c.total > GITHUB_SEARCH_RESULT_LIMIT) { reason = "github-search-result-limit"; c.done = true; continue; }
        if (info.hasNextPage !== true) { c.done = true; continue; }
        const cursor = typeof info.endCursor === "string" ? info.endCursor : "";
        if (!cursor || cursor === c.after || page.length === 0) { reason = "census-pagination-stalled"; c.done = true; continue; }
        c.after = cursor;
      }
    }
    const parse = (value: unknown): FlowOpenQueuePr | undefined => {
      const pr = object(value), createdAtMs = Date.parse(String(pr.createdAt ?? "")), updatedAtMs = Date.parse(String(pr.updatedAt ?? ""));
      const number = Number(pr.number), headSha = typeof pr.headRefOid === "string" ? pr.headRefOid : "";
      if (!Number.isSafeInteger(number) || number <= 0 || !Number.isFinite(createdAtMs) || !Number.isFinite(updatedAtMs) || !headSha) return undefined;
      const mergedAtMs = typeof pr.mergedAt === "string" ? Date.parse(pr.mergedAt) : undefined;
      const closedAtMs = typeof pr.closedAt === "string" ? Date.parse(pr.closedAt) : undefined;
      const commits = object(pr.commits).nodes;
      const commit = Array.isArray(commits) && commits.length === 1 ? object(object(commits[0]).commit) : {};
      const rollup = String(object(commit.statusCheckRollup).state);
      const checksState = commit.oid === headSha && ["SUCCESS", "FAILURE", "PENDING", "ERROR", "EXPECTED"].includes(rollup) ? rollup : "UNKNOWN";
      // The production arm refuses a draft (attemptArmSteps' isDraft === true) and the sweep never arms a conflicting PR,
      // so both are read here and kept: readiness below asks the same questions production does.
      const mergeable = ["MERGEABLE", "CONFLICTING", "UNKNOWN"].includes(String(pr.mergeable)) ? String(pr.mergeable) : "UNKNOWN";
      return { number, createdAtMs, updatedAtMs, headSha, headRefName: String(pr.headRefName ?? "unknown"), checksState,
        ...(typeof pr.isDraft === "boolean" ? { isDraft: pr.isDraft } : {}), mergeable,
        ...(mergedAtMs !== undefined && Number.isFinite(mergedAtMs) ? { mergedAtMs } : {}),
        ...(closedAtMs !== undefined && Number.isFinite(closedAtMs) ? { closedAtMs } : {}) };
    };
    const [openConn, ...searches] = conns;
    const open = openConn!.nodes.map(parse).filter((pr): pr is FlowOpenQueuePr => pr !== undefined);
    const byNumber = new Map<number, FlowOpenQueuePr>();
    let parsedAll = open.length === openConn!.nodes.length;
    for (const c of searches) {
      const parsed = c.nodes.map(parse).filter((pr): pr is FlowOpenQueuePr => pr !== undefined);
      parsedAll &&= parsed.length === c.nodes.length;
      for (const pr of parsed) byNumber.set(pr.number, { ...byNumber.get(pr.number), ...pr });
    }
    // A page repeated or overlapping across cursors can fill `totalCount` while members are missing, so a
    // connection counts only when its DISTINCT PR numbers equal its total.
    const distinct = (c: (typeof conns)[number]) => new Set(c.nodes.map((n) => Number(object(n).number))).size;
    const duplicated = conns.some((c) => distinct(c) !== c.nodes.length);
    const counted = !duplicated && conns.every((c) => c.total === c.nodes.length);
    if (duplicated && reason === undefined) reason = "census-duplicate-members";
    if (!counted && reason === undefined) reason = "census-page-cap-exceeded";
    return { ok, complete: ok && counted && parsedAll, observedAtMs: clock.now(), windowMs: window, open, window: [...byNumber.values()],
      ...(reason !== undefined && !(ok && counted && parsedAll) ? { reason } : {}) };
  };
}

/** CI wall clock of the newest green `ci.yml` run at a head, or `undefined` when none completed green. */
export function flowCiReader(
  owner: string, repo: string, readJson: (args: string[]) => Promise<unknown> = ghJsonAsync,
): (headSha: string) => Promise<FlowCiReading | undefined> {
  return async (headSha) => {
    const body = await readJson(["api", `repos/${owner}/${repo}/actions/workflows/ci.yml/runs?head_sha=${headSha}&per_page=20`,
      "--jq", "{workflow_runs: [.workflow_runs[] | {status, conclusion, run_started_at, updated_at}]}"]) as
      { workflow_runs?: Array<{ status?: string; conclusion?: string | null; run_started_at?: string; updated_at?: string }> } | null;
    if (!body || !Array.isArray(body.workflow_runs)) throw new Error(`flow: GitHub returned no CI runs for ${headSha}`);
    const green = body.workflow_runs
      .filter((r) => r.status === "completed" && r.conclusion === "success")
      .map((r) => ({ startMs: Date.parse(r.run_started_at ?? ""), doneMs: Date.parse(r.updated_at ?? "") }))
      .filter((r) => Number.isFinite(r.startMs) && Number.isFinite(r.doneMs))
      .sort((a, b) => b.startMs - a.startMs);
    const run = green[0];
    return run === undefined ? undefined : { minutes: (run.doneMs - run.startMs) / MIN_MS, doneMs: run.doneMs };
  };
}

type FlowCiGateReading = { headSha: string; completedMs: number | null };
/** An absent member means the read could not establish complete evidence for that PR. */
type ReadFlowCiGates = (prs: readonly number[]) => Promise<ReadonlyMap<number, FlowCiGateReading>>;
// Bound both dimensions of a read, and omit an incomplete history instead of guessing its first success.
const FLOW_CI_GATE_BATCH_SIZE = 20;
const FLOW_CI_GATE_SUITE_LIMIT = 50;
const FLOW_CI_GATE_RUN_LIMIT = 10;
const GITHUB_ACTIONS_APP_ID = 15368;

function completeCheckNodes(value: unknown): unknown[] | undefined {
  const { nodes, totalCount } = object(value);
  return Array.isArray(nodes) && totalCount === nodes.length ? nodes : undefined;
}

function firstCiGateCompletion(value: unknown): FlowCiGateReading | undefined {
  const pr = object(value);
  const headSha = pr.headRefOid;
  const commitNodes = object(pr.commits).nodes;
  if (typeof headSha !== "string" || headSha === "" || !Array.isArray(commitNodes) || commitNodes.length !== 1) return undefined;
  const commit = object(object(commitNodes[0]).commit);
  if (commit.oid !== headSha) return undefined;
  const suites = completeCheckNodes(commit.checkSuites);
  const opened = Date.parse(String(pr.createdAt));
  if (suites === undefined || !Number.isFinite(opened)) return undefined;
  let earliest = Infinity;
  for (const candidate of suites) {
    const suite = object(candidate);
    if (object(suite.app).slug !== "github-actions") continue;
    const workflowRun = object(suite.workflowRun);
    if (!["CI", "CI gate"].includes(String(object(workflowRun.workflow).name))) continue;
    if (!["pull_request", "pull_request_target", "workflow_dispatch"].includes(String(workflowRun.event))) continue;
    const runs = completeCheckNodes(suite.checkRuns);
    if (runs === undefined) return undefined;
    for (const candidateRun of runs) {
      const run = object(candidateRun);
      if (run.name !== "ci-gate" || run.status !== "COMPLETED" || run.conclusion !== "SUCCESS") continue;
      const completed = Date.parse(String(run.completedAt));
      if (!Number.isFinite(completed)) return undefined;
      if (completed >= opened) earliest = Math.min(earliest, completed);
    }
  }
  return { headSha, completedMs: earliest === Infinity ? null : earliest };
}

/** Exact-head "ci-gate" check timestamps, read separately from workflow wall-clock timing. */
export function flowCiGateReader(
  owner: string, repo: string, readJson: (args: string[]) => Promise<unknown> = ghJsonAsync,
): ReadFlowCiGates {
  return async (numbers) => {
    const suites = `(first:${FLOW_CI_GATE_SUITE_LIMIT},filterBy:{appId:${GITHUB_ACTIONS_APP_ID}})`;
    const runs = `(first:${FLOW_CI_GATE_RUN_LIMIT},filterBy:{checkName:"ci-gate",checkType:ALL})`;
    const fields = `createdAt headRefOid commits(last:1){nodes{commit{oid checkSuites${suites}{totalCount nodes{` +
      `app{slug} workflowRun{event workflow{name}} checkRuns${runs}{totalCount nodes{name status conclusion completedAt}}}}}}}`;
    const prs = numbers.map((number) => `pr${number}:pullRequest(number:${number}){${fields}}`).join(" ");
    const response = object(await readJson(["api", "graphql", "-f",
      `query=query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}){${prs}}}`]));
    const repository = object(response.data).repository;
    if ((Array.isArray(response.errors) && response.errors.length > 0) || !repository) throw new Error("flow: ci-gate history read failed");
    const found = new Map<number, FlowCiGateReading>();
    for (const number of numbers) {
      const reading = firstCiGateCompletion(object(repository)[`pr${number}`]);
      if (reading !== undefined) found.set(number, reading);
    }
    return found;
  };
}

type FlowPlanTask = { id: string; origin?: string; status?: string; retirement?: string; superseded_by?: string };

export interface FlowOpenQueuePr {
  number: number; createdAtMs: number; updatedAtMs: number; headSha: string; headRefName: string;
  checksState: string; mergedAtMs?: number; closedAtMs?: number;
  /** GitHub's draft flag; production refuses to arm only a positive `true` (W1-T3551), so absent is not a draft. */
  isDraft?: boolean;
  /** GitHub's mergeability: MERGEABLE, CONFLICTING or UNKNOWN; a conflicting PR is never armed or merged. */
  mergeable?: string;
}
export interface FlowOpenQueueRead {
  ok: boolean; complete: boolean; observedAtMs: number; open: FlowOpenQueuePr[]; window: FlowOpenQueuePr[]; reason?: string;
  /** The UTC-day window the census was read for; a census read for another window is never analysed as this one. */
  windowMs?: { fromMs: number; toMs: number };
}
export interface FlowGardenSources {
  readLedger?: (sinceIso: string) => FlowLedgerRead;
  /** One batched repository census; never one GitHub read per PR. */
  readOpenQueue?: (window: { fromMs: number; toMs: number }) => Promise<FlowOpenQueueRead>;
  readCi?: (headSha: string) => Promise<FlowCiReading | undefined>;
  readCiGates?: ReadFlowCiGates;
  planTasks?: () => FlowPlanTask[];
  /** W1-T14834: the ops catalog a filing also dedupes against. Absent: the instance's, read only when a filing is due. */
  opsSnapshot?: () => Promise<OpsCatalogSnapshot | undefined> | OpsCatalogSnapshot | undefined;
  /** Whether a superseding task has landed (W1-T9729). Absent: its `Remudero-Task:` trailer on the checkout's origin/main. */
  isLanded?: (taskId: string) => boolean | Promise<boolean>;
  mintTaskId: GardenTaskIdMinter;
  admission?: AdmissionFlowInput;
}

interface FlowPr {
  number: number;
  cls: FlowClass;
  taskId?: string;
  openedMs?: number;
  mergedMs: number;
  headSha?: string;
  heads: number;
  updates: number;
  fixRounds: number;
  /** Reviews spent on an unchanged PR (W1-T9048), by the refresh path (`via`) that made the update. */
  idleReviews: Map<string, number>;
  reviewWait: Map<string, number>;
  reviewEligibleByHead: ReadonlyMap<string, readonly number[]>;
  reviewedMs?: number;
  armedMs?: number;
  armSurface: "light" | "full";
}

/** W1-T9048: a review is idle when it repeats the previous review's contract on a head reached only by a base
 *  merge (the update's expected_head_sha is the previously reviewed head, or the own diff is unchanged), or
 *  repeats the same head, with no fix push between. Each is attributed to the update's `via`. */
export function idleReviewsOf(list: readonly Row[], fixTimes: readonly number[], mergedMs: number): Map<string, number> {
  const out = new Map<string, number>();
  const ts = (r: Row) => Date.parse(String(r.ts));
  const reviews = list.filter((r) => r.step === "review.posted" && typeof r.head_sha === "string" && ts(r) <= mergedMs);
  const updates = list.filter((r) => r.step === "sweep.update_branch.updated" || r.step === "branch.update_requested");
  for (let i = 1; i < reviews.length; i++) {
    const prev = reviews[i - 1]!, cur = reviews[i]!;
    if (typeof cur.review_contract_digest !== "string" || cur.review_contract_digest !== prev.review_contract_digest) continue;
    if (fixTimes.some((t) => t >= ts(prev) && t <= ts(cur))) continue;
    let via: string | undefined;
    if (cur.head_sha === prev.head_sha) via = "repeat";
    else {
      const update = updates.find((u) => u.expected_head_sha === prev.head_sha && ts(u) >= ts(prev) && ts(u) <= ts(cur));
      const sameDiff = typeof cur.own_diff_digest === "string" && cur.own_diff_digest === prev.own_diff_digest;
      if (update || sameDiff) via = typeof update?.via === "string" ? update.via : "unknown";
    }
    if (via !== undefined) out.set(via, (out.get(via) ?? 0) + 1);
  }
  return out;
}

const tsOf = (row: Row): number => (typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN);

function prNumberOf(row: Row): number | undefined {
  if (typeof row.pr_number === "number") return row.pr_number;
  for (const field of ["pr_url", "filing_pr"]) {
    const m = typeof row[field] === "string" ? /\/pull\/(\d+)$/.exec(row[field] as string) : null;
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Fix-worker receipts use `repair_pr_url`; operator PR repairs also use `PR-<number>` as their task id. */
function repairPrNumberOf(row: Row): number | undefined {
  const url = typeof row.repair_pr_url === "string" ? /\/pull\/([1-9][0-9]*)$/.exec(row.repair_pr_url) : null;
  const task = typeof row.task_id === "string" ? /^PR-([1-9][0-9]*)$/.exec(row.task_id) : null;
  const value = Number(url?.[1] ?? task?.[1]);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Every merged PR the rows describe, with what each stage needs. */
export function flowPrs(rows: readonly Row[]): FlowPr[] {
  const byPr = new Map<number, Row[]>();
  const fixesByTask = new Map<string, number[]>();
  const fixPushesByTask = new Map<string, number[]>();
  for (const row of [...rows].sort((a, b) => tsOf(a) - tsOf(b))) {
    if (row.step === "fix.dispatch" && typeof row.task_id === "string") fixesByTask.set(row.task_id, [...(fixesByTask.get(row.task_id) ?? []), tsOf(row)]);
    if ((row.step === "fix.done" || row.step === "fix.dispatch") && typeof row.task_id === "string") fixPushesByTask.set(row.task_id, [...(fixPushesByTask.get(row.task_id) ?? []), tsOf(row)]);
    const n = prNumberOf(row);
    if (n !== undefined) byPr.set(n, [...(byPr.get(n) ?? []), row]);
  }
  const prs: FlowPr[] = [];
  for (const [number, list] of byPr) {
    // GitHub's own merged_at. A backfilled terminal row (no merged_at) and a `verdict.merged` credit
    // backfill are stamped when written, days late on 2026-10-05, so neither dates a merge.
    const terminal = list.find((r) => r.step === "pr.terminal" && r.state === "merged" && typeof r.merged_at === "string");
    const mergedMs = terminal ? Date.parse(terminal.merged_at as string) : Number.NaN;
    if (!Number.isFinite(mergedMs)) continue;
    const opened = list.find((r) => r.step === "pr.opened");
    const gardener = list.some((r) => typeof r.run_id === "string" && r.run_id.startsWith("GARDEN-"));
    const plan = list.some((r) => r.plan_only === true || r.step === "review.plan_only_reviewed");
    const openedMs = opened ? tsOf(opened) : gardener ? tsOf(list[0]!) : undefined;
    const heads = list.filter((r) => typeof r.head_sha === "string" && tsOf(r) <= mergedMs).map((r) => r.head_sha as string);
    const headSha = heads.at(-1);
    const taskId = typeof opened?.task_id === "string" ? opened.task_id : undefined;
    const reviewWait = new Map<string, number>();
    const reviewEligibleByHead = new Map<string, number[]>();
    for (const eligible of list.filter((r) => r.step === "sweep.review_eligible" && typeof r.review_key === "string")) {
      const eligibleMs = tsOf(eligible);
      if (typeof eligible.head_sha === "string" && eligibleMs <= mergedMs) {
        const times = reviewEligibleByHead.get(eligible.head_sha) ?? [];
        times.push(eligibleMs);
        reviewEligibleByHead.set(eligible.head_sha, times);
      }
      const admitted = list.find((r) => r.step === "sweep.review_admitted" && r.review_key === eligible.review_key && tsOf(r) >= tsOf(eligible));
      if (!admitted) continue;
      const surface = String(admitted.surface ?? eligible.surface ?? "full");
      reviewWait.set(surface, (reviewWait.get(surface) ?? 0) + (tsOf(admitted) - tsOf(eligible)) / MIN_MS);
    }
    for (const times of reviewEligibleByHead.values()) times.sort((a, b) => a - b);
    const reviewed = list.filter((r) => r.step === "review.posted" && r.state === "success" && tsOf(r) <= mergedMs).at(-1);
    const armed = list.find((r) => r.step === "automerge.armed");
    prs.push({
      number,
      cls: gardener ? "gardener" : plan ? "plan" : "code",
      ...(taskId === undefined ? {} : { taskId }),
      ...(openedMs === undefined ? {} : { openedMs }),
      mergedMs,
      ...(headSha === undefined ? {} : { headSha }),
      heads: new Set(heads).size,
      updates: list.filter((r) => r.step === "sweep.update_branch.updated").length,
      fixRounds: taskId === undefined || openedMs === undefined ? 0
        : (fixesByTask.get(taskId) ?? []).filter((ms) => ms >= openedMs && ms <= mergedMs).length,
      idleReviews: idleReviewsOf(list, taskId === undefined ? [] : fixPushesByTask.get(taskId) ?? [], mergedMs),
      reviewWait,
      reviewEligibleByHead,
      ...(reviewed ? { reviewedMs: tsOf(reviewed) } : {}),
      ...(armed ? { armedMs: tsOf(armed) } : {}),
      armSurface: list.some((r) => r.arm_surface === "light") ? "light" : "full",
    });
  }
  return prs;
}

export interface FlowSample {
  key: string;
  pr: number;
  mergedMs: number;
  value: number;
}

/** One sample per PR per stage (per surface where the stage splits); a stage with no reading has none. */
export function flowSamples(
  prs: readonly FlowPr[], ci: (pr: FlowPr) => FlowCiReading | undefined,
  ciGateGreen: (pr: FlowPr) => FlowCiGateReading | undefined = () => undefined,
): FlowSample[] {
  const out: FlowSample[] = [];
  for (const pr of prs) {
    const add = (stage: FlowStage, surface: string, value: number) =>
      out.push({ key: `${pr.cls}:${stage}:${surface}`, pr: pr.number, mergedMs: pr.mergedMs, value: Math.round(value * 10) / 10 });
    const reading = ci(pr);
    if (pr.openedMs !== undefined) add("time_to_merge", "all", (pr.mergedMs - pr.openedMs) / MIN_MS);
    if (reading) add("ci_wall_clock", "all", reading.minutes);
    const gate = ciGateGreen(pr);
    if (gate !== undefined && gate.completedMs !== null) {
      const completed = gate.completedMs;
      // W1-T18883: a head already eligible at green waited 0 minutes. Leaving it out made the stage look slower whenever more
      // reviews could start early, because only the late ones were left to measure.
      const firstEligible = pr.reviewEligibleByHead.get(gate.headSha)?.[0];
      if (firstEligible !== undefined) add("ci_green_to_review_eligible", "all", Math.max(0, firstEligible - completed) / MIN_MS);
    }
    for (const [surface, wait] of pr.reviewWait) add("review_queue_wait", surface, wait);
    const greenMs = [pr.reviewedMs, reading?.doneMs].filter((ms): ms is number => ms !== undefined && ms <= pr.mergedMs);
    const readyMs = greenMs.length > 0 ? Math.max(...greenMs) : pr.armedMs;
    if (readyMs !== undefined) add("ready_to_merged", pr.armSurface, Math.max(0, pr.mergedMs - readyMs) / MIN_MS);
    if (pr.heads > 0) add("pushes", "all", pr.heads);
    add("branch_updates", "all", pr.updates);
    add("fix_rounds", "all", pr.fixRounds);
    const idleTotal = [...pr.idleReviews.values()].reduce((a, b) => a + b, 0);
    add("idle_reviews", "all", idleTotal);
    for (const [via, n] of pr.idleReviews) add("idle_reviews", `via:${via}`, n);
  }
  return out;
}

/** Nearest-rank percentile. */
function percentile(sorted: readonly number[], q: number): number {
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

interface Spread { n: number; p50: number; p90: number }
const spread = (values: readonly number[]): Spread | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9) };
};

export interface FlowStageStat {
  key: string;
  cls: FlowClass;
  stage: FlowStage;
  surface: string;
  unit: "minutes" | "count";
  current?: Spread;
  baseline?: { n?: number; p50: number; p90?: number; source: string };
  regressed: boolean;
  /** The current window's slowest PRs, slowest first. */
  slowest: Array<{ pr: number; value: number }>;
}

/** Each stage's last-24 h spread against its 7-day baseline (or the measured seed). */
export function flowStageStats(samples: readonly FlowSample[], nowMs: number): FlowStageStat[] {
  const currentFrom = nowMs - DAY_MS;
  const baselineFrom = currentFrom - FLOW_BASELINE_DAYS * DAY_MS;
  const keys = [...new Set(samples.map((s) => s.key))].sort();
  return keys.map((key) => {
    const [cls, stage, surface] = key.split(":") as [FlowClass, FlowStage, string];
    const unit = COUNT_STAGES.has(stage) ? "count" : "minutes";
    const mine = samples.filter((s) => s.key === key);
    const now = mine.filter((s) => s.mergedMs > currentFrom && s.mergedMs <= nowMs);
    const before = spread(mine.filter((s) => s.mergedMs > baselineFrom && s.mergedMs <= currentFrom).map((s) => s.value));
    const seed = FLOW_SEED_BASELINES[key];
    const baseline = before && before.n >= FLOW_MIN_BASELINE_SAMPLES ? { ...before, source: "rolling" }
      : seed ? { ...seed, source: SEED_SOURCE } : undefined;
    const current = spread(now.map((s) => s.value));
    // The comparison that files: a p50 at the stated multiple of its baseline, by a material amount.
    const regressed = current !== undefined && baseline !== undefined && current.n >= FLOW_MIN_CURRENT_SAMPLES &&
      current.p50 >= baseline.p50 * FLOW_REGRESSION_FACTOR && current.p50 - baseline.p50 >= FLOW_MIN_DELTA[unit];
    const slowest = [...now].sort((a, b) => b.value - a.value || b.pr - a.pr).slice(0, 3).map((s) => ({ pr: s.pr, value: s.value }));
    return { key, cls, stage, surface, unit, ...(current ? { current } : {}), ...(baseline ? { baseline } : {}), regressed, slowest };
  });
}

const unitLabel = (stat: FlowStageStat) => (stat.unit === "minutes" ? "min" : "per PR");
const origin = (key: string) => `flow-regression:${key}`;

/** The follow-up record for one regressed stage, rendered and linted by the shared machine-filing path. */
/** The follow-up's shard stem and its regression test's name, one slug: lint-plan's sizing reads a test
 *  named after its own shard as that task's falsifier, not a second concern. */
export function flowFollowUpStem(stat: Pick<FlowStageStat, "cls" | "stage">): string {
  return `the-${stat.cls}-${stat.stage.replaceAll("_", "-")}-flow-stage-recovers`;
}

export function renderFlowFollowUp(stat: FlowStageStat, taskId: string, population: readonly number[]): { text: string; refused?: string } {
  const testPath = newTestPath(flowFollowUpStem(stat), [STAGE_OWNER[stat.stage]], "flow-gardener");
  const surface = stat.surface === "all" ? "" : ` on the ${stat.surface} surface`;
  const u = unitLabel(stat);
  const numbers = `p50 ${stat.current!.p50} ${u} against a ${stat.baseline!.p50} ${u} baseline`;
  const slowest = stat.slowest.map((s) => `#${s.pr} (${s.value} ${u})`).join(", ");
  return renderMachineShard({
    taskId,
    title: `THE ${stat.cls.toUpperCase()} PR ${stat.stage} STAGE SLOWED${surface.toUpperCase()} — ${numbers} over the last 24 h`,
    origin: origin(stat.key),
    files: [STAGE_OWNER[stat.stage], testPath],
    cost: stat.current!.p50 - stat.baseline!.p50,
    costPopulation: population,
    acceptance: [{
      claim: `the ${stat.cls} ${stat.stage} stage${surface} returns under ${FLOW_REGRESSION_FACTOR}x its baseline p50`,
      proof: `grep: test("the ${stat.cls} ${stat.stage} stage recovers" in ${testPath}`,
    }],
    invariants: { declared: [{ slug: "pr-outcomes-unchanged",
      statement: `a ${stat.cls} PR is merged, held or refused on the same conditions as before; the remedy changes ${stat.unit === "minutes" ? "how long the stage takes" : `how many ${stat.stage} a PR needs`}, not what is decided.`,
      claim: `a ${stat.cls} PR${surface} that was held or refused before the change is still held or refused after it, and one that merged still merges`,
      proof: `grep: test("the ${stat.cls} ${stat.stage} stage keeps its outcomes" in ${testPath}`,
      guard: true, // W1-T14924: preserves today's merge, hold and refuse decisions
    }] },
    note: `Filed by the flow gardener (W1-T5904). MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person. The gardener does not re-file this stage while this task is open.`,
    rationale: [
      `${stat.cls} PRs, stage ${stat.stage}${surface}: ${numbers} (${stat.baseline!.source}).`,
      `Last 24 h: n ${stat.current!.n}, p50 ${stat.current!.p50}, p90 ${stat.current!.p90} ${u}.`,
      `Slowest PRs: ${slowest}.`,
      "Find what these PRs share at this stage before changing a bound.",
    ],
  });
}

const OPEN_QUEUE_MAX_AGE_MS = 6 * 60 * MIN_MS;
const medianNumber = (values: number[]): number | null => {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

/** Why a census cannot be read as the open queue now: unread, incomplete, for another window, or stale. */
function censusUnusable(census: FlowOpenQueueRead, nowMs: number): string | undefined {
  const { fromMs, toMs } = openQueueWindow(nowMs);
  if (!census.ok || !census.complete) return census.reason ?? "incomplete-census";
  if (census.windowMs !== undefined && (census.windowMs.fromMs !== fromMs || census.windowMs.toMs !== toMs)) return "census-window-mismatch";
  if (!Number.isFinite(census.observedAtMs) || census.observedAtMs > nowMs || nowMs - census.observedAtMs > OPEN_QUEUE_MAX_AGE_MS) return "stale-census";
  return undefined;
}

export const FLOW_OPEN_REPAIR_AGES_STEP = "flow.open_repair_ages";
/** PRIMARY CONTROL: an open red or conflicting PR that waits this long for a fix round, since it opened or since its latest
 *  round, has its wait filed as one remedy. The operator dispatched fixes by hand past an hour (2026-11-13). */
export const FLOW_OPEN_REPAIR_WAIT_BOUND_MS = 60 * MIN_MS;
const OPEN_REPAIR_KEY = "open-repair-wait";
const OPEN_REPAIR_OWNER = "src/lib/sweep.ts";

export interface FlowOpenRepairAge {
  pr: number; kind: "red" | "conflict" | "both"; task_id: string | null; open_age_ms: number;
  /** Null with `first_round: "no_round_yet"` (none since it opened) or `"unread"` (it opened before the ledger read). */
  first_round_delay_ms: number | null; first_round?: "no_round_yet" | "unread";
  since_latest_round_ms: number | null;
  /** Since the later of its open time and its latest round; null when the rounds are unread. */
  wait_ms: number | null; over_bound: boolean;
  reason?: "no_round_yet" | "unread";
}
export type FlowOpenRepairAges = {
  status: "OBSERVED" | "UNKNOWN"; reason: string; bound_ms: number; over_bound: number; unread: number; prs: FlowOpenRepairAge[];
};

const openRepairUnknown = (reason: string): FlowOpenRepairAges =>
  ({ status: "UNKNOWN", reason, bound_ms: FLOW_OPEN_REPAIR_WAIT_BOUND_MS, over_bound: 0, unread: 0, prs: [] });

/** W1-T12547: every open PR whose checks read FAILURE or ERROR, or whose mergeability reads CONFLICTING, with
 *  its open age and fix-round delays, oldest first. Rounds join by the run branch's task id or by pr_number. */
export function openRepairAges(census: FlowOpenQueueRead, rows: readonly Row[], nowMs: number, ledgerFromMs: number): FlowOpenRepairAges {
  const unusable = censusUnusable(census, nowMs);
  if (unusable !== undefined) return openRepairUnknown(unusable);
  const fixRows = rows.filter((r) => (r.step === "fix.dispatch" || r.step === "fix.done") && Number.isFinite(tsOf(r)))
    .sort((a, b) => tsOf(a) - tsOf(b));
  const prs: FlowOpenRepairAge[] = [];
  for (const pr of [...census.open].sort((a, b) => a.createdAtMs - b.createdAtMs || a.number - b.number)) {
    const red = pr.checksState === "FAILURE" || pr.checksState === "ERROR", conflict = pr.mergeable === "CONFLICTING";
    if (!red && !conflict) continue;
    const taskId = /^run-(W[0-9]+-T[0-9]+)-[0-9]+$/.exec(pr.headRefName)?.[1] ?? null;
    const mine = fixRows.filter((r) => tsOf(r) >= pr.createdAtMs && ((taskId !== null && r.task_id === taskId)
      || prNumberOf(r) === pr.number || repairPrNumberOf(r) === pr.number));
    const openAge = Math.max(0, nowMs - pr.createdAtMs);
    const kind = red && conflict ? "both" : red ? "red" : "conflict";
    const before = pr.createdAtMs < ledgerFromMs;
    if (before && mine.length === 0) {
      prs.push({ pr: pr.number, kind, task_id: taskId, open_age_ms: openAge, first_round_delay_ms: null, first_round: "unread",
        since_latest_round_ms: null, wait_ms: null, over_bound: false, reason: "unread" });
      continue;
    }
    const first = mine.find((r) => r.step === "fix.dispatch");
    // Completed rounds define the latest end, even if a newer round has only dispatched.
    // With no completed round, the last dispatch is the only round timestamp available.
    const latestRow = mine.findLast((r) => r.step === "fix.done") ?? mine.findLast((r) => r.step === "fix.dispatch");
    const latest = latestRow === undefined ? undefined : tsOf(latestRow);
    const wait = Math.max(0, nowMs - Math.max(pr.createdAtMs, latest ?? pr.createdAtMs));
    // Opened before the read: its first round may sit before the read too, so its delay is unread, never a guess.
    const firstRound = before ? "unread" : first === undefined ? "no_round_yet" : undefined;
    prs.push({ pr: pr.number, kind, task_id: taskId, open_age_ms: openAge,
      first_round_delay_ms: firstRound === undefined ? tsOf(first!) - pr.createdAtMs : null,
      ...(firstRound === undefined ? {} : { first_round: firstRound }),
      since_latest_round_ms: latest === undefined ? null : Math.max(0, nowMs - latest),
      wait_ms: wait, over_bound: wait > FLOW_OPEN_REPAIR_WAIT_BOUND_MS, ...(firstRound === "no_round_yet" ? { reason: firstRound } : {}) });
  }
  return { status: "OBSERVED", reason: prs.length === 0 ? "no-open-red-or-conflicting-pr" : "complete-census",
    bound_ms: FLOW_OPEN_REPAIR_WAIT_BOUND_MS, over_bound: prs.filter((p) => p.over_bound).length,
    unread: prs.filter((p) => p.reason === "unread").length, prs };
}

/** Right-censored open work and one complete arrival/drain window; it can only recommend in shadow. */
export function openQueueShadow(
  census: FlowOpenQueueRead, rows: readonly Row[], previous: FlowState["openQueue"], nowMs: number,
  /** Where the ledger read began: an open PR older than it whose stage rows are not in the read has an unread stage. */
  ledgerFromMs?: number,
): { mode: "shadow"; permission: "not-granted"; action: "none"; status: "UNKNOWN" | "OBSERVED";
  reason: string; window: { fromMs: number; toMs: number }; cohort: Record<string, number | null>;
  producer?: string; recommendation?: string; nextState: NonNullable<FlowState["openQueue"]> } {
  const window = openQueueWindow(nowMs);
  const { fromMs, toMs } = window;
  const windowDay = fixedClock(nowMs).iso().slice(0, 10);
  const unknown = (reason: string) => ({ mode: "shadow" as const, permission: "not-granted" as const, action: "none" as const,
    status: "UNKNOWN" as const, reason, window, cohort: { open: null, arrivals: null, merged_or_closed: null, review_waiting: null,
      merge_preflight_refused: null, ready_to_direct_merge: null, review_wait_p50_ms: null,
      merge_preflight_refusal_age_p50_ms: null, ready_to_direct_merge_age_p50_ms: null, open_age_p50_ms: null, arrivals_exceed_drain: null },
    nextState: { observedAtMs: census.observedAtMs, windowDay, window, reviewP50: null, pressure: false, streak: 0 } });
  const unusable = censusUnusable(census, nowMs);
  if (unusable !== undefined) return unknown(unusable);
  const inWindow = (ms: number | undefined) => ms !== undefined && ms >= fromMs && ms < toMs;
  const recent = census.window.filter((pr) => inWindow(pr.createdAtMs));
  const arrivals = recent.length;
  const drain = census.window.filter((pr) => inWindow(pr.mergedAtMs) || inWindow(pr.closedAtMs)).length;
  const holdRows = rows.filter((r) => r.step === "automerge.hold_engaged" || r.step === "automerge.hold_released");
  const details = census.open.map((pr) => {
    const matching = rows.filter((r) => prNumberOf(r) === pr.number &&
      (r.step === "automerge.direct_merge_preflight_refused" ? r.prior_head_sha ?? r.head_sha : r.head_sha) === pr.headSha)
      .sort((a, b) => tsOf(a) - tsOf(b));
    const eligible = matching.filter((r) => r.step === "sweep.review_eligible").at(-1);
    const admitted = matching.filter((r) => r.step === "sweep.review_admitted").at(-1);
    const reviewed = matching.filter((r) => r.step === "review.posted" && r.state === "success").at(-1);
    const refused = matching.filter((r) => r.step === "automerge.direct_merge_preflight_refused").at(-1);
    const reviewWaiting = eligible !== undefined && (admitted === undefined || tsOf(admitted) < tsOf(eligible)) &&
      (reviewed === undefined || tsOf(reviewed) < tsOf(eligible));
    const preflightRefused = refused !== undefined && (reviewed === undefined || tsOf(refused) >= tsOf(reviewed));
    // Ready means the production arm would merge on this head's posted verdict: its own predicates, so a CAPPED success
    // (zero proofs executed) is never ready unless plan-only or under a head-bound operator override.
    const ownRows = rows.filter((r) => prNumberOf(r) === pr.number);
    const prUrl = ownRows.map((r) => r.pr_url).find((u): u is string => typeof u === "string");
    const taskId = ownRows.filter((r) => r.step === "review.posted").map((r) => r.task_id).findLast((t): t is string => typeof t === "string") ?? "";
    const prior = priorReviewVerdictFromLedger(ownRows, taskId, prUrl);
    const override = prior?.capped ? cappedOverrideFromLedger(ownRows, taskId, pr.headSha, prUrl) : undefined;
    const armable = decideArmFromLedgerVerdict(prior, pr.headSha, override).arm && automergeHoldFromLedger(holdRows, pr.number) === undefined;
    // A draft (attemptArmSteps refuses `isDraft === true` first) or a conflicting head (never armed) is not ready.
    const ready = reviewed !== undefined && armable && pr.checksState === "SUCCESS" && !preflightRefused &&
      pr.isDraft !== true && pr.mergeable !== "CONFLICTING";
    const reviewAge = reviewWaiting ? Math.max(0, nowMs - tsOf(eligible!)) : null;
    // Standing decisions are read at any age, so only stage evidence (never an old hold or override) makes a stage known.
    const standing: readonly unknown[] = FLOW_STANDING_STEPS;
    const unread = ledgerFromMs !== undefined && pr.createdAtMs < ledgerFromMs &&
      matching.every((r) => standing.includes(r.step));
    const stage = reviewWaiting ? "review_waiting" : preflightRefused ? "merge_preflight_refused" : ready ? "ready_to_direct_merge"
      : unread ? "stage_unread" : "other_open";
    const stageStart = reviewWaiting ? tsOf(eligible!) : preflightRefused ? tsOf(refused!) : ready ? tsOf(reviewed!) : NaN;
    return { pr, stage, reviewAge, age: Number.isFinite(stageStart) ? Math.max(0, nowMs - stageStart) : null };
  });
  const reviewAges = details.map((d) => d.reviewAge).filter((n): n is number => n !== null);
  const reviewP50 = medianNumber(reviewAges);
  const producers = new Map<string, number>();
  for (const pr of recent) {
    const producer = pr.headRefName.startsWith("run-W1-") ? "plan-task-workers" : pr.headRefName.split("/")[0] || "unknown";
    producers.set(producer, (producers.get(producer) ?? 0) + 1);
  }
  const producer = [...producers].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  const previousWindowConsecutive = previous !== undefined && previous.window?.fromMs === fromMs - DAY_MS && previous.window.toMs === fromMs &&
    previous.observedAtMs < nowMs && nowMs - previous.observedAtMs <= 2 * DAY_MS;
  // A second pass on the same UTC date re-reads the same window: it never advances the streak, and its pressure is
  // re-judged on what it reads now against the predecessor window's p50 the first pass compared with.
  const sameWindow = previous !== undefined && previous.window?.fromMs === fromMs && previous.window.toMs === toMs;
  const baselineP50 = sameWindow ? previous!.baselineP50 ?? null : previousWindowConsecutive ? previous!.reviewP50 : null;
  const stageUnread = details.filter((d) => d.stage === "stage_unread").length;
  const holds = arrivals > drain && reviewP50 !== null && baselineP50 !== null && reviewP50 > baselineP50 && producer !== undefined &&
    stageUnread === 0;
  const pressure = sameWindow
    ? previous!.pressure && holds && producer === previous!.producer
    : holds && previousWindowConsecutive && producer === previous!.producer;
  const streak = !pressure ? 0 : sameWindow ? previous!.streak : previous!.pressure ? previous!.streak + 1 : 1;
  const nextState = { observedAtMs: census.observedAtMs, windowDay, window, reviewP50, baselineP50, pressure, streak, ...(producer ? { producer } : {}) };
  // Incomplete stage evidence is not an observation: an open PR whose stage the ledger read cannot see is UNKNOWN.
  return { mode: "shadow", permission: "not-granted", action: "none", status: stageUnread > 0 ? "UNKNOWN" : "OBSERVED", reason: pressure
    ? `complete-window-inflow-exceeds-drain-review-p50-worsened-streak-${streak}`
    : stageUnread > 0 ? "stage-evidence-unread-before-ledger-read" : "complete-window-no-confirmed-pressure",
    window, cohort: { open: details.length, arrivals, merged_or_closed: drain,
      review_waiting: details.filter((d) => d.stage === "review_waiting").length,
      merge_preflight_refused: details.filter((d) => d.stage === "merge_preflight_refused").length,
      ready_to_direct_merge: details.filter((d) => d.stage === "ready_to_direct_merge").length,
      other_open: details.filter((d) => d.stage === "other_open").length,
      stage_unread: stageUnread,
      review_wait_p50_ms: reviewP50,
      merge_preflight_refusal_age_p50_ms: medianNumber(details.filter((d) => d.stage === "merge_preflight_refused").map((d) => d.age!).filter(Number.isFinite)),
      ready_to_direct_merge_age_p50_ms: medianNumber(details.filter((d) => d.stage === "ready_to_direct_merge").map((d) => d.age!).filter(Number.isFinite)),
      other_open_age_p50_ms: medianNumber(details.filter((d) => d.stage === "other_open").map((d) => Math.max(0, nowMs - d.pr.createdAtMs))),
      producer_arrivals: producer ? producers.get(producer)! : 0,
      open_age_p50_ms: medianNumber(details.map((d) => Math.max(0, nowMs - d.pr.createdAtMs))),
      arrivals_exceed_drain: arrivals > drain ? 1 : 0 },
    ...(producer ? { producer } : {}), ...(streak >= 2 && producer ? { recommendation: `consider-slowing-${producer}` } : {}), nextState };
}

interface FlowState {
  lastReportDay?: string;
  ci?: Record<string, { headSha: string; mergedMs: number; reading: FlowCiReading | null }>;
  ciGates?: Record<string, FlowCiGateReading & { mergedMs: number }>;
  filed?: Record<string, { taskId: string; atMs: number }>;
  filings?: Array<{ day: string; key: string }>;
  openQueue?: { observedAtMs: number; windowDay?: string; window?: { fromMs: number; toMs: number }; reviewP50: number | null;
    /** The predecessor window's p50 this window's pressure was judged against, so a same-date re-read re-judges it. */
    baselineP50?: number | null; pressure: boolean; streak: number; producer?: string };
}

function flowOutputDir(stateDir: string, repository?: string): string {
  return repository === undefined ? stateDir : join(stateDir, "flow-gardener", encodeURIComponent(repository.toLowerCase()));
}

function readState(outputDir: string): FlowState {
  const raw = readFileIfExists(join(outputDir, FLOW_STATE_FILE));
  return raw === undefined ? {} : JSON.parse(raw) as FlowState;
}

/** Whether today's pass has yet to report; an unreadable state file is due (the pass names it). */
export function flowPassDue(stateDir: string, clock: Clock = systemClock, repository?: string): boolean {
  try {
    return readState(flowOutputDir(stateDir, repository)).lastReportDay !== clock.iso().slice(0, 10);
  } catch (e) {
    void e; // the pass itself reads the state again and ledgers it as flow.input_unreadable
    return true;
  }
}

const minutesOf = (ms: number | null): string => (ms === null ? "-" : String(Math.round(ms / MIN_MS * 10) / 10));
const firstRoundCell = (p: FlowOpenRepairAge): string => p.first_round === "unread" ? "unread"
  : p.first_round === "no_round_yet" ? "no round yet" : minutesOf(p.first_round_delay_ms);

function renderMarkdown(day: string, stats: readonly FlowStageStat[], repair: FlowOpenRepairAges): string {
  const cell = (v: number | undefined) => (v === undefined ? "-" : String(v));
  return [
    `# Flow report ${day}`,
    "",
    "| class | stage | surface | n | p50 | p90 | base p50 | base p90 | baseline | verdict |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...stats.map((s) => `| ${s.cls} | ${s.stage} | ${s.surface} | ${cell(s.current?.n)} | ${cell(s.current?.p50)} | ${cell(s.current?.p90)} | ` +
      `${cell(s.baseline?.p50)} | ${cell(s.baseline?.p90)} | ${s.baseline?.source ?? "none"} | ${s.regressed ? "REGRESSED" : "ok"} |`),
    "",
    "## Open red or conflicting pull requests",
    "",
    `Status ${repair.status} (${repair.reason}). Bound ${minutesOf(repair.bound_ms)} min. Oldest first; times in minutes.`,
    "",
    ...(repair.prs.length === 0 ? [] : [
      "| PR | kind | open age | first fix round after | since latest round | wait | past bound |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      ...repair.prs.map((p) => `| #${p.pr} | ${p.kind} | ${minutesOf(p.open_age_ms)} | ${firstRoundCell(p)} | ` +
        `${p.reason === "unread" ? "unread" : minutesOf(p.since_latest_round_ms)} | ${p.reason === "unread" ? "unread" : minutesOf(p.wait_ms)} | ${p.over_bound ? "yes" : "no"} |`),
      "",
    ]),
  ].join("\n");
}

export interface FlowPassResult {
  ran: boolean;
  stats: FlowStageStat[];
  filed: string[];
}

interface FlowShadowPass {
  repository: string;
  logCandidate: (day: string, key: string, slowest: number[]) => void;
}

/** One daily pass to measure, report, and handle regressions. */
export async function runFlowGardener(
  deps: GardenerDeps, sources: FlowGardenSources, opts: { ghReadsPerPass?: number; shadow?: FlowShadowPass } = {},
): Promise<FlowPassResult> {
  const clock = deps.clock ?? systemClock;
  const nowMs = clock.now();
  const day = clock.iso().slice(0, 10);
  const { shadow } = opts;
  const outputDir = flowOutputDir(deps.stateDir, shadow?.repository);
  const unreadable = (input: string, extra: Record<string, unknown>) => deps.log(FLOW_INPUT_UNREADABLE_STEP, { input, ...extra });
  let state: FlowState = {};
  try {
    state = readState(outputDir);
  } catch (e) {
    unreadable("state", { error: String((e as Error)?.message ?? e) });
  }
  if (state.lastReportDay === day) return { ran: false, stats: [], filed: [] };
  if (sources.admission?.settings?.mode === "shadow" && sources.admission.settings.disposition === "shadow") {
    try { await observeAdmissionFlow(deps, sources.admission); }
    catch { // A lost shadow diagnostic cannot hold the existing merged-PR report or trusted filing path.
      unreadable("admission-shadow", { reason: "admission-observation-unavailable" }); }
  }
  const sinceIso = fixedClock(nowMs - FLOW_READ_DAYS * DAY_MS).iso();
  const ledger = (sources.readLedger ?? ((iso) => readFlowLedger(deps.stateDir, iso, shadow?.repository)))(sinceIso);
  if (!ledger.ok) {
    unreadable("ledger", { unread: ledger.unread });
    deps.log("flow.open_queue_shadow", { mode: "shadow", permission: "not-granted", action: "none", status: "UNKNOWN",
      reason: "ledger-incomplete", window: openQueueWindow(nowMs),
      cohort: { open: null, arrivals: null, merged_or_closed: null, review_waiting: null, merge_preflight_refused: null,
        ready_to_direct_merge: null, review_wait_p50_ms: null, merge_preflight_refusal_age_p50_ms: null,
        ready_to_direct_merge_age_p50_ms: null, open_age_p50_ms: null, arrivals_exceed_drain: null } });
    deps.log(FLOW_OPEN_REPAIR_AGES_STEP, openRepairUnknown("ledger-incomplete"));
    return { ran: false, stats: [], filed: [] };
  }
  const prs = flowPrs(ledger.rows).filter((pr) => pr.mergedMs > nowMs - (FLOW_BASELINE_DAYS + 1) * DAY_MS && pr.mergedMs <= nowMs);

  // CI wall clock from GitHub: newest merges first, each PR read once and cached by its merged head.
  const cache = { ...(state.ci ?? {}) };
  const readCi = sources.readCi ?? (() => Promise.resolve(undefined));
  const budget = Math.min(opts.ghReadsPerPass ?? FLOW_GH_READS_PER_PASS_MAX, FLOW_GH_READS_PER_PASS_MAX);
  const newestFirst = [...prs].sort((a, b) => b.mergedMs - a.mergedMs || a.number - b.number);
  let read = 0;
  let skipped = 0;
  const errors: Array<{ pr: number; error: string }> = [];
  for (const pr of newestFirst) {
    if (pr.headSha === undefined || cache[pr.number]?.headSha === pr.headSha) continue;
    if (read >= budget) {
      skipped++;
      continue;
    }
    read++;
    try {
      cache[pr.number] = { headSha: pr.headSha, mergedMs: pr.mergedMs, reading: (await readCi(pr.headSha)) ?? null };
    } catch (e) {
      errors.push({ pr: pr.number, error: String((e as Error)?.message ?? e) });
    }
  }
  const gates = { ...state.ciGates };
  if (sources.readCiGates !== undefined) {
    const pending = newestFirst.filter((pr) => {
      const cached = gates[pr.number];
      return positiveId(pr.number) && pr.reviewEligibleByHead.size > 0 &&
        (cached === undefined || !pr.reviewEligibleByHead.has(cached.headSha));
    }).slice(0, Math.max(0, budget));
    for (let i = 0; i < pending.length; i += FLOW_CI_GATE_BATCH_SIZE) {
      const batch = pending.slice(i, i + FLOW_CI_GATE_BATCH_SIZE);
      try {
        const completed = await sources.readCiGates(batch.map((pr) => pr.number));
        for (const { number, mergedMs } of batch) {
          const gate = completed.get(number);
          if (gate !== undefined) gates[number] = { ...gate, mergedMs };
        }
      } catch (e) {
        unreadable("ci-gate", { error: String((e as Error)?.message ?? e), prs: batch.map((pr) => pr.number) });
      }
    }
  }
  let repair = openRepairUnknown("census-reader-unavailable");
  if (sources.readOpenQueue === undefined) {
    deps.log("flow.open_queue_shadow", { mode: "shadow", permission: "not-granted", action: "none", status: "UNKNOWN", reason: "census-reader-unavailable" });
    state.openQueue = { observedAtMs: nowMs, windowDay: day, reviewP50: null, pressure: false, streak: 0 };
  } else {
    try {
      const census = await sources.readOpenQueue(openQueueWindow(nowMs));
      const shadow = openQueueShadow(census, ledger.rows, state.openQueue, clock.now(), Date.parse(sinceIso));
      deps.log("flow.open_queue_shadow", shadow);
      state.openQueue = shadow.nextState;
      repair = openRepairAges(census, ledger.rows, clock.now(), Date.parse(sinceIso));
    } catch (e) {
      deps.log("flow.open_queue_shadow", { mode: "shadow", permission: "not-granted", action: "none", status: "UNKNOWN",
        reason: "census-read-failed", error: String((e as Error)?.message ?? e) });
      state.openQueue = { observedAtMs: nowMs, windowDay: day, reviewP50: null, pressure: false, streak: 0 };
      repair = openRepairUnknown("census-read-failed");
    }
  }
  deps.log(FLOW_OPEN_REPAIR_AGES_STEP, repair);
  if (errors.length > 0) unreadable("github", { count: errors.length, first_error: errors[0]!.error, prs: errors.slice(0, 10).map((e) => e.pr) });
  for (const [n, entry] of Object.entries(cache)) if (entry.mergedMs <= nowMs - FLOW_READ_DAYS * DAY_MS) delete cache[n];
  for (const [n, entry] of Object.entries(gates)) if (entry.mergedMs <= nowMs - FLOW_READ_DAYS * DAY_MS) delete gates[n];

  const ledgerFrom = Date.parse(sinceIso);
  const stats = flowStageStats(flowSamples(prs, (pr) => cache[pr.number]?.reading ?? undefined, (pr) => {
    const gate = gates[pr.number];
    // A gate older than the ledger window can have an earlier eligibility row outside the read.
    return gate !== undefined && gate.completedMs !== null && gate.completedMs >= ledgerFrom ? gate : undefined;
  }), nowMs);
  const regressed = stats.filter((s) => s.regressed).sort((a, b) =>
    (b.current!.p50 / Math.max(b.baseline!.p50, 1)) - (a.current!.p50 / Math.max(a.baseline!.p50, 1)) || a.key.localeCompare(b.key));
  const inWindow = (from: number, to: number) => prs.filter((pr) => pr.mergedMs > from && pr.mergedMs <= to).length;
  writeAtomic(join(outputDir, FLOW_REPORT_FILE), renderMarkdown(day, stats, repair));
  deps.log(FLOW_REPORT_STEP, {
    day,
    prs_current: inWindow(nowMs - DAY_MS, nowMs),
    prs_baseline: inWindow(nowMs - (FLOW_BASELINE_DAYS + 1) * DAY_MS, nowMs - DAY_MS),
    stages: stats,
    regressions: regressed.map((s) => s.key),
    ci_read: read,
    ci_unread: errors.length,
    ci_skipped: skipped,
  });

  const population = regressed.map((s) => s.current!.p50 - s.baseline!.p50);
  const remedy = openRepairFiling(repair);
  const filings = [...regressed.map((s) => stageFiling(s, population)), ...(remedy === undefined ? [] : [remedy])];
  let filed: { decided: boolean; keys: string[] };
  if (shadow !== undefined) {
    // A candidate can already be in the ledger when a prior pass stopped before saving its daily state.
    const recorded = new Set(ledger.rows.filter((row) => row.step === FLOW_WOULD_FILE_STEP && row.day === day).map((row) => row.key));
    for (const { key, prs } of filings) if (!recorded.has(key)) shadow.logCandidate(day, key, prs);
    filed = { decided: true, keys: [] };
  } else {
    filed = await fileRegressions(deps, sources, state, filings, { nowMs, day });
  }
  const next: FlowState = { ...state, ci: cache, ciGates: gates, ...(filed.decided ? { lastReportDay: day } : {}) };
  mkdirSync(outputDir, { recursive: true });
  writeAtomic(join(outputDir, FLOW_STATE_FILE), JSON.stringify(next) + "\n");
  return { ran: true, stats, filed: filed.keys };
}


/** One follow-up the pass may file: a regressed stage, or the open repair wait (W1-T12547). */
interface FlowFiling {
  key: string;
  /** The PRs the filing names, in the order it names them. */
  prs: number[];
  stem: string;
  render: (taskId: string) => { text: string; refused?: string };
  title: string;
  body: (relativePath: string) => string;
}

function stageFiling(stat: FlowStageStat, population: readonly number[]): FlowFiling {
  return {
    key: stat.key, prs: stat.slowest.map((s) => s.pr), stem: flowFollowUpStem(stat),
    render: (taskId) => renderFlowFollowUp(stat, taskId, population),
    title: `chore(plan): file the ${stat.cls} ${stat.stage} flow regression`,
    body: (relativePath) => `The W1-T5904 flow gardener measured ${stat.key}: p50 ${stat.current!.p50} against a ${stat.baseline!.p50} baseline ` +
      `(${stat.baseline!.source}). Slowest: ${stat.slowest.map((s) => `#${s.pr}`).join(", ")}.\n\n` +
      `## Acceptance\n\n- claim: the flow regression is recorded as a parked task\n  proof: grep: ${origin(stat.key)} in ${relativePath}`,
  };
}

/** The remedy for open red or conflicting PRs that waited past the bound, or none. An unread wait never qualifies. */
function openRepairFiling(repair: FlowOpenRepairAges): FlowFiling | undefined {
  const waiting = repair.status === "OBSERVED" ? repair.prs.filter((p) => p.over_bound && p.wait_ms !== null) : [];
  if (waiting.length === 0) return undefined;
  const stem = "open-red-and-conflicting-prs-get-a-fix-round-within-the-bound";
  const bound = minutesOf(FLOW_OPEN_REPAIR_WAIT_BOUND_MS);
  const waits = waiting.map((p) => Math.round(p.wait_ms! / MIN_MS));
  const line = (p: FlowOpenRepairAge) => `#${p.pr} (${p.kind}): open ${minutesOf(p.open_age_ms)} min, first fix round ` +
    `${p.first_round === undefined ? `after ${minutesOf(p.first_round_delay_ms)} min` : p.first_round === "unread" ? "unread" : "not yet"}, ` +
    `waiting ${minutesOf(p.wait_ms)} min, since latest round ` +
    `${p.since_latest_round_ms === null ? "no round yet" : `${minutesOf(p.since_latest_round_ms)} min`}`;
  return {
    key: OPEN_REPAIR_KEY, prs: waiting.map((p) => p.pr), stem,
    render: (taskId) => {
      const testPath = newTestPath(stem, [OPEN_REPAIR_OWNER], "flow-gardener");
      return renderMachineShard({
        taskId,
        title: `OPEN RED OR CONFLICTING PRS WAITED PAST ${bound} MIN FOR A FIX ROUND — ${waiting.length} PRS, LONGEST ${Math.max(...waits)} MIN`,
        origin: origin(OPEN_REPAIR_KEY),
        files: [OPEN_REPAIR_OWNER, testPath],
        cost: Math.max(...waits),
        costPopulation: waits,
        acceptance: [{
          claim: `an open red or conflicting PR gets a fix round within ${bound} min of opening or of its latest round`,
          proof: `grep: test("open red and conflicting prs get a fix round within the bound" in ${testPath}`,
        }],
        invariants: { declared: [{ slug: "green-prs-handled-as-before",
          statement: "an open PR with green checks and no conflict is handled exactly as before; the remedy only shortens the wait of a red or conflicting PR.",
          claim: "an open PR with green checks and no conflict gets the same handling after the change as before it",
          proof: `grep: test("open green prs are handled as before" in ${testPath}`,
          guard: true, // W1-T14924: preserves today's handling of green PRs
        }] },
        note: "Filed by the flow gardener (W1-T12547). MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person. The gardener does not file this wait again while this task is open.",
        rationale: [
          `${waiting.length} open red or conflicting PRs waited more than ${bound} min since they opened or since their latest fix round, oldest first:`,
          ...waiting.map(line),
          "Find why the stall backstop or the fix lane did not start a round before changing a bound.",
        ],
      });
    },
    title: "chore(plan): file the open repair wait",
    body: (relativePath) => `The W1-T12547 flow gardener found ${waiting.length} open red or conflicting PRs waiting more than ` +
      `${bound} min for a fix round: ${waiting.map((p) => `#${p.pr}`).join(", ")}.\n\n` +
      `## Acceptance\n\n- claim: the open repair wait is recorded as a parked task\n  proof: grep: ${origin(OPEN_REPAIR_KEY)} in ${relativePath}`,
  };
}

/** W1-T14834: ops origins suppress duplicate regression filings regardless of task status; the public plan's
 *  existing status rules remain unchanged. An absent, refused or unreadable snapshot adds no ops origins. */
async function flowOpsTasks(deps: GardenerDeps, sources: FlowGardenSources, publicTasks: readonly FlowPlanTask[]): Promise<FlowPlanTask[]> {
  // The default read never throws: a refused or unreadable catalog comes back as its outcome.
  const ops = await (sources.opsSnapshot ?? (() => readEscalationOpsSnapshot(deps.stateDir)))();
  if (ops?.outcome !== "ok" || ops.plan === undefined) return [];
  const held = catalogOrigins({ tasks: [] }, ops);
  const publicIds = new Set(publicTasks.map((t) => t.id));
  // catalogOrigins is the cross-catalog hold: ops membership suppresses a duplicate
  // regardless of status, while the existing status rules remain for public-plan tasks.
  return ops.plan.tasks.filter((t) => held.has(t.origin ?? "") && !publicIds.has(t.id))
    .map((task) => ({ ...task, status: "queued", retirement: undefined }));
}

/** File each follow-up once while open, at most {@link FLOW_FILINGS_PER_DAY_MAX} a day; updates `state`. */
async function fileRegressions(
  deps: GardenerDeps, sources: FlowGardenSources, state: FlowState, filings: readonly FlowFiling[], at: { nowMs: number; day: string },
): Promise<{ decided: boolean; keys: string[] }> {
  if (filings.length === 0) return { decided: true, keys: [] };
  let tasks: FlowPlanTask[];
  try {
    tasks = (sources.planTasks ?? (() => loadPlan(resolveRepoLayout(deps.repoRoot).planMonolith).tasks))();
  } catch (e) {
    deps.log(FLOW_INPUT_UNREADABLE_STEP, { input: "plan", error: String((e as Error)?.message ?? e) });
    return { decided: false, keys: [] };
  }
  tasks = [...tasks, ...await flowOpsTasks(deps, sources, tasks)];
  // W1-T9729: a retirement whose superseding task has not landed still holds its origin.
  const landed = new Set<string>();
  try {
    const isLanded = sources.isLanded ?? ((id: string) => taskLandedOnMain(id, (args) => hostWorktreeGitAsync(deps.repoRoot, args)));
    const keys = new Set(filings.map((f) => origin(f.key)));
    for (const t of tasks) if (t.superseded_by !== undefined && keys.has(t.origin ?? "") && await isLanded(t.superseded_by)) landed.add(t.superseded_by);
  } catch (e) {
    deps.log(FLOW_INPUT_UNREADABLE_STEP, { input: "landed", error: String((e as Error)?.message ?? e) });
    return { decided: false, keys: [] };
  }
  const closed = (t: FlowPlanTask) => t.status === "merged" || t.status === "done" || (t.retirement !== undefined && !retirementHoldsOrigin(t, (id) => landed.has(id)));
  const filed = { ...(state.filed ?? {}) };
  const daily = [...(state.filings ?? [])].slice(-30);
  const keys: string[] = [];
  let decided = true;
  for (const filing of filings) {
    const planned = tasks.find((t) => t.origin === origin(filing.key) && !closed(t));
    const mine = filed[filing.key];
    const mineInPlan = mine ? tasks.find((t) => t.id === mine.taskId) : undefined;
    const openId = planned?.superseded_by ?? planned?.id ?? (mine && (mineInPlan ? !closed(mineInPlan) : at.nowMs - mine.atMs < FLOW_UNPLANNED_FILING_OPEN_MS) ? mine.taskId : undefined);
    if (openId !== undefined) {
      deps.log(FLOW_REGRESSION_OPEN_STEP, { key: filing.key, task_id: openId });
      continue;
    }
    if (daily.filter((f) => f.day === at.day).length >= FLOW_FILINGS_PER_DAY_MAX) {
      deps.log(FLOW_FILING_DEFERRED_STEP, { key: filing.key, bound: FLOW_FILINGS_PER_DAY_MAX });
      continue;
    }
    try {
      const landed = await landFollowUp(deps, sources.mintTaskId, filing);
      filed[filing.key] = { taskId: landed.taskId, atMs: at.nowMs };
      daily.push({ day: at.day, key: filing.key });
      keys.push(filing.key);
      deps.log(FLOW_REGRESSION_FILED_STEP, { key: filing.key, task_id: landed.taskId, filing_pr: landed.prUrl, slowest: filing.prs });
    } catch (e) {
      recordGardenMintTimeout(e, "flow", deps.log);
      if (e instanceof GardenMintTimedOutError) decided = false;
      deps.log(FLOW_FILING_FAILED_STEP, { key: filing.key, error: String((e as Error)?.message ?? e) });
    }
  }
  state.filed = filed;
  state.filings = daily;
  return { decided, keys };
}

async function landFollowUp(deps: GardenerDeps, mintTaskId: GardenTaskIdMinter, filing: FlowFiling): Promise<{ taskId: string; prUrl: string }> {
  const workspace = await deps.openWorkspace();
  try {
    if (!workspace.branch) throw new Error("flow: filing workspace has no branch for task-id reservation");
    const taskId = (await prepareGardenTaskIds(workspace, 1, mintTaskId, true))[0]!;
    const rendered = filing.render(taskId);
    if (rendered.refused) throw new Error(`flow: follow-up record refused by lint (${rendered.refused})`);
    const relativePath = join("plan", "tasks.d", `${taskId}-${filing.stem}.yaml`);
    mkdirSync(join(workspace.root, "plan", "tasks.d"), { recursive: true });
    writeAtomic(join(workspace.root, relativePath), rendered.text);
    const refused = machineShardLandingGuard(deps)(workspace.root, [relativePath]);
    if (refused !== undefined) throw new Error(`flow: follow-up record failed lint-plan's machine-filing admission: ${refused}`);
    const prUrl = landedPrUrl(await workspace.land({ paths: [relativePath], title: filing.title, body: filing.body(relativePath) }), "flow");
    if (!prUrl) throw new Error("flow: follow-up PR was not opened");
    return { taskId, prUrl };
  } finally {
    await workspace.dispose();
  }
}
