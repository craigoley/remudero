import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { stringify } from "yaml";
import { benchmarkNonDispatchSpawn } from "./benchmark-run.js";
import { systemClock, type Clock } from "./clock.js";
import { partitionCodeqlQualityAlerts, codeqlQualityProposalId, codeqlSecurityRulePackages, CODEQL_SECURITY_OPPORTUNITY_PREFIX } from "./codeql-quality-intake.js";
import { catalogOrigins } from "./catalog-origins.js";
import { readEscalationOpsSnapshot } from "./escalation-referent.js";
import { collectBenchmarkReadinessCandidates, readinessGapOutcome, readReadinessGapSidecar, type ReadinessGapOutcome, type ReadinessGapRead } from "./benchmark-readiness-intake.js";
import { ciFrictionOrigin, ciFrictionRoundsFromLedger, priceCiFrictionCauses, readCiFrictionLedgerRecords, readGateFireRateReport } from "./ci-friction-gardener.js";
import { feedbackEntryPath, listFeedback, type FeedbackEntry } from "./feedback.js";
import type { GateFireRateReport } from "./gate-fire-rate.js";
import { landedPrUrl, syncGardenWorkspace, type GardenCheckout, type GardenCheckoutAsync, type GardenerDeps } from "./gardener.js";
import { ghJson } from "./github-transport.js";
import { loadProposalRegistry, updateProposalRegistry, type Proposal } from "./inbox.js";
import { familyTrackRecord, judgeMachineShard } from "./machine-filing-judge.js";
import { recordMeasurementCadenceFire } from "./measurement-cadence.js";
import { loadMounts, mountsPath } from "./mounts.js";
import type { OpsCatalogSnapshot } from "./ops-catalog-source.js";
import { readCodeScanningAlerts, type CodeScanningAlertsRead } from "./ops.js";
import { loadPlan, type Task, type Plan } from "./plan.js";
import { loadProposalRecords } from "./plan-proposals.js";
import { policyPath } from "./policy.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { readStandingRetroDebt, mineFollowups, followupProposalId, type LedgerRecord } from "./retro.js";
import { DEFAULT_RISK_POLICY, readRiskPolicy, realRiskJudge, resolveRiskJudgeMount, type RiskJudgeInput, type RiskJudgeVerdict, type RiskPolicy } from "./risk-judge.js";
import { loadCreditStore } from "./status.js";
import { gateFireRatesPath } from "./gate-fire-rate.js";
import { WorkerNotStartedError } from "./worker.js";

export function opportunityRiskJudge(opts: Pick<Parameters<typeof realRiskJudge>[0], "mount" | "cwd" | "settingsFile" | "log" | "spawn">): (input: RiskJudgeInput) => Promise<RiskJudgeVerdict> {
  const spawn = opts.spawn ?? benchmarkNonDispatchSpawn("risk-judge");
  return realRiskJudge({ ...opts, spawn: async (args) => {
    const result = await spawn(args);
    if (result.notStarted !== undefined) throw new WorkerNotStartedError(result.notStarted);
    return result;
  } });
}

export interface OpportunityCandidate {
  source: "standing-debt" | "codeql-security" | "codeql-quality" | "ci-friction" | "followup" | "benchmark-readiness";
  repo: string;
  key: string;
  observedAt: string;
  /** When the source itself recorded the evidence, where that differs from this pass's observation. */
  recordedAt?: string;
  anchor: string;
  availability: "available";
  freshness: "fresh";
  population: { affected: number; denominator: number; unit: string };
  impact: { value: number; unit: string };
  remedy: string;
  authority: "machine" | "operator";
  related: { task?: string; pr?: string };
}

export interface OpportunityWork {
  proposals: Proposal[];
  tasks: Task[];
  /** W1-T14834: the ops catalog's tasks that carry an origin, read for dedupe only; absent: none, as before. */
  opsTasks?: Task[];
  mergedKeys: string[];
  prs: { body: string }[];
  feedback: FeedbackEntry[];
}

export interface OpportunityIntakePorts {
  repo: string;
  clock: Clock;
  standingDebtAnchor: string;
  readStandingDebt: () => string;
  readCodeql: () => CodeScanningAlertsRead;
  readFriction: () => { records: LedgerRecord[]; gateFireRates?: GateFireRateReport };
  /** The readiness gap sidecar for this repository; absent means the source is not wired, not that it is empty. */
  readReadinessGaps?: () => ReadinessGapRead;
  readWork: () => OpportunityWork;
  riskJudge: (input: RiskJudgeInput) => Promise<RiskJudgeVerdict>;
  riskPolicy?: RiskPolicy;
  fileCandidate: (candidate: OpportunityCandidate) => Promise<string | undefined>;
  stageProposal: (candidate: OpportunityCandidate, reasons: string[]) => void;
  dispose?: () => void | Promise<void>;
}

export interface OpportunityIntakeResult {
  status: "promoted" | "empty" | "unavailable" | "held";
  candidate?: OpportunityCandidate;
  destination?: "plan-pr" | "inbox";
  prUrl?: string;
  unavailable: string[];
  deduped: string[];
  /** For a readiness candidate: where it truly stands. A routed pass is recorded/pending/held, never "filed". */
  readiness?: ReadinessGapOutcome;
}

/** Each source keeps its own denominator and units; incomparable prices are never summed. */
export function collectOpportunityCandidates(ports: OpportunityIntakePorts, work?: OpportunityWork): { candidates: OpportunityCandidate[]; unavailable: string[] } {
  const candidates: OpportunityCandidate[] = [];
  const unavailable: string[] = [];
  const observedAt = ports.clock.iso();
  const add = (source: OpportunityCandidate["source"], key: string, anchor: string, affected: number, denominator: number, unit: string, value: number, impactUnit: string, remedy: string, related: OpportunityCandidate["related"] = {}, authority: OpportunityCandidate["authority"] = "machine") => {
    candidates.push({ source, key, repo: ports.repo, observedAt, anchor, availability: "available", freshness: "fresh", population: { affected, denominator, unit }, impact: { value, unit: impactUnit }, remedy, authority, related });
  };
  // W1-T8820: security rule packages lead every other source, most severe first; one read serves both CodeQL sources.
  let codeql: ReturnType<OpportunityIntakePorts["readCodeql"]> | undefined;
  try {
    codeql = ports.readCodeql();
    if (!codeql.ok) throw new Error(codeql.error);
    for (const pkg of codeqlSecurityRulePackages(codeql.alerts, work?.feedback ?? [])) {
      if (!pkg.alerts[0]!.url) throw new Error(`security rule ${pkg.ruleId} has no source anchor`);
      add("codeql-security", `${CODEQL_SECURITY_OPPORTUNITY_PREFIX}${pkg.ruleId}`, pkg.alerts[0]!.url, pkg.alerts.length, codeql.alerts.length, "scanned alerts", pkg.alerts.length, `open ${pkg.severity} security alerts`, `Repair CodeQL security rule ${pkg.ruleId} (${pkg.severity}) in one bounded fix; verify all ${pkg.alerts.length} alert(s) (${pkg.alerts.map((alert) => `#${alert.id}`).join(", ")}) without dismissing them.`);
    }
  } catch (error) {
    const reason = `codeql-security unavailable: ${String(error)}`;
    unavailable.push(reason);
  }
  try {
    const debt = readStandingRetroDebt(ports.readStandingDebt());
    for (const entry of debt.entries) {
      add("standing-debt", `standing-debt:${entry.number}`, `${ports.standingDebtAnchor}#standing-debt-${entry.number}`, 1, debt.openCount, "open debt entries", entry.ageCycles, "cycles of dwell", entry.text);
    }
  } catch (error) {
    const reason = `standing-debt unavailable: ${String(error)}`;
    unavailable.push(reason);
  }
  try {
    const source = codeql ?? ports.readCodeql();
    if (!source.ok) throw new Error(source.error);
    const partition = partitionCodeqlQualityAlerts(source.alerts, work?.feedback ?? [], []);
    const rules = [...new Set(partition.unassigned.map((alert) => alert.ruleId))].sort();
    for (const rule of rules) {
      const alerts = partition.unassigned.filter((alert) => alert.ruleId === rule);
      if (!alerts[0]!.url) throw new Error(`quality rule ${rule} has no source anchor`);
      add("codeql-quality", codeqlQualityProposalId(rule), alerts[0]!.url, alerts.length, partition.scannedTotal, "scanned alerts", alerts.length, "open quality alerts", `Repair CodeQL quality rule ${rule} in one bounded cleanup; verify all ${alerts.length} alert(s) without dismissing them.`);
    }
  } catch (error) {
    const reason = `codeql-quality unavailable: ${String(error)}`;
    unavailable.push(reason);
  }
  try {
    const { records, gateFireRates } = ports.readFriction();
    const rounds = ciFrictionRoundsFromLedger(records);
    const prices = priceCiFrictionCauses(rounds, gateFireRates, ports.clock.now());
    const denominator = prices.reduce((sum, row) => sum + row.rounds, 0);
    for (const price of prices.filter((row) => row.minutes > 0)) {
      add("ci-friction", ciFrictionOrigin(price.cause), `ledger#${ciFrictionOrigin(price.cause)}`, price.rounds, denominator, "priced CI rounds", price.minutes, "PR minutes lost", `Repair the ${price.cause.kind}:${price.cause.name} cause of measured CI friction.`);
    }
    const harvest = mineFollowups(records);
    for (const entry of harvest.candidates) {
      if (entry.runId === "?" || entry.taskId === "?" || entry.entryId.includes(":?:")) {
        unavailable.push(`followup unavailable: ${entry.entryId} has incomplete provenance`);
        continue;
      }
      add("followup", followupProposalId(entry), `ledger#${entry.entryId}`, 1, harvest.candidates.length + harvest.deduped.length, "follow-up entries", 1, "reported follow-up", entry.text, { task: entry.taskId, pr: entry.prUrl }, entry.type === "action" ? "operator" : "machine");
    }
  } catch (error) {
    const reason = `ci-friction/followup unavailable: ${String(error)}`;
    unavailable.push(reason);
  }
  const readiness = collectBenchmarkReadinessCandidates(ports);
  candidates.push(...readiness.candidates);
  unavailable.push(...readiness.unavailable);
  return { candidates, unavailable };
}

export function opportunityKey(candidate: Pick<OpportunityCandidate, "repo" | "key">): string {
  return `${candidate.repo}/${candidate.key}`;
}

function covered(candidate: OpportunityCandidate, work: OpportunityWork): boolean {
  const key = opportunityKey(candidate);
  const marker = `Opportunity-Key: ${key}`;
  const carriesKey = (text: string | undefined): boolean => text?.split("\n").some((line) => line.trim() === marker) ?? false;
  return work.mergedKeys.includes(key) ||
    work.proposals.some((p) => p.id === candidate.key || p.id === key || carriesKey(p.summary)) ||
    [...work.tasks, ...work.opsTasks ?? []].some((task) => (task.repo === candidate.repo || task.repo === candidate.repo.split("/")[1]) &&
      (task.origin === candidate.key || task.origin === key || carriesKey(task.note) || carriesKey(task.prompt))) ||
    work.prs.some((pr) => carriesKey(pr.body)) ||
    work.feedback.some((entry) => entry.submission_key === key || carriesKey(entry.raw));
}

/** One routing pass; judgement failure holds evidence rather than manufacturing a human decision. */
export async function runOpportunityIntake(ports: OpportunityIntakePorts): Promise<OpportunityIntakeResult> {
  try {
    const result = await routeOpportunity(ports);
    if (result.candidate?.source !== "benchmark-readiness") return result;
    let work: OpportunityWork | undefined;
    try { work = ports.readWork(); }
    catch (error) { return { ...result, readiness: { key: result.candidate.key, state: "unavailable", reason: `work unreadable: ${String(error)}` } }; }
    return { ...result, readiness: readinessGapOutcome(result.candidate, work, result) };
  } finally {
    await ports.dispose?.();
  }
}

async function routeOpportunity(ports: OpportunityIntakePorts): Promise<OpportunityIntakeResult> {
  let work: OpportunityWork;
  try { work = ports.readWork(); }
  catch (error) { return { status: "unavailable", deduped: [], unavailable: [`dedupe unavailable: ${String(error)}`] }; }
  const { candidates, unavailable } = collectOpportunityCandidates(ports, work);
  const result: OpportunityIntakeResult = { status: "empty", unavailable, deduped: [] };
  const candidate = candidates.find((entry) => {
    if (!covered(entry, work)) return true;
    result.deduped.push(entry.key);
    return false;
  });
  if (!candidate) return { ...result, status: unavailable.length ? "unavailable" : "empty" };
  const task: Task = {
    id: `OPPORTUNITY-${candidate.key}`, title: candidate.remedy, repo: candidate.repo,
    depends_on: [], type: "implement", verify: "human", risk: "low", status: "queued",
    attempts: 0, author_class: "machine", origin: candidate.key,
    prompt: JSON.stringify(candidate),
  };
  const plan: Plan = { tasks: work.tasks, byId: new Map(work.tasks.map((entry) => [entry.id, entry])) };
  const judgement = await judgeMachineShard(task, familyTrackRecord(plan, candidate.source, (id) => {
    const origin = work.tasks.find((entry) => entry.id === id)?.origin;
    return origin !== undefined && work.mergedKeys.includes(`${candidate.repo}/${origin}`);
  }), {
    riskJudge: ports.riskJudge, policy: ports.riskPolicy ?? DEFAULT_RISK_POLICY, clock: ports.clock,
  });
  if (judgement.kind === "unavailable") return { ...result, status: "unavailable", unavailable: [...unavailable, judgement.reason] };
  if (judgement.ruling.action === "escalate" && judgement.ruling.verdict !== "high") return { ...result, status: "held", candidate };
  // Re-read after the paid judgement; another writer may have filed this source in the meantime.
  let currentWork: OpportunityWork;
  try { currentWork = ports.readWork(); }
  catch (error) { return { ...result, status: "unavailable", unavailable: [...unavailable, `dedupe recheck unavailable: ${String(error)}`] }; }
  if (covered(candidate, currentWork)) return { ...result, deduped: [...result.deduped, candidate.key] };
  if (candidate.authority === "operator" || judgement.ruling.action === "escalate") {
    candidate.authority = "operator";
    ports.stageProposal(candidate, judgement.ruling.reasons);
    return { ...result, status: "promoted", candidate, destination: "inbox" };
  }
  const prUrl = await ports.fileCandidate(candidate);
  return { ...result, status: prUrl ? "promoted" : "held", candidate, destination: "plan-pr", prUrl };
}

/** Use the daemon's existing checkout/landing ports and feedback-to-plan workflow, with no timer. */
export function productionOpportunityIntakePorts(garden: GardenerDeps, deps: Partial<Pick<OpportunityIntakePorts, "readCodeql" | "readFriction" | "riskJudge">> & {
  readPulls?: (repo: string) => unknown;
  /** W1-T14834: the ops catalog a candidate is also deduped against. Absent here: none, as before;
   *  {@link openOpportunityIntakePorts} reads the instance's. */
  opsSnapshot?: OpsCatalogSnapshot;
} = {}): OpportunityIntakePorts {
  recordIntakeCadence(garden);
  const ws = syncGardenWorkspace(garden.openWorkspace());
  try {
    return opportunityIntakePortsOver(ws, garden, deps);
  } catch (error) {
    ws.dispose();
    throw error;
  }
}

/** {@link productionOpportunityIntakePorts} over the daemon's async port: the checkout's fetch and
 *  worktree add are awaited, so the loop keeps ticking while they run (W1-T5740). */
export async function openOpportunityIntakePorts(garden: GardenerDeps, deps: OpportunityIntakeSources = {}): Promise<OpportunityIntakePorts> {
  recordIntakeCadence(garden);
  const ws = await garden.openWorkspace();
  try {
    // W1-T14834: read once per pass; it never throws, a refused or unreadable catalog is its outcome.
    const opsSnapshot = deps.opsSnapshot ?? await readEscalationOpsSnapshot(garden.stateDir);
    return opportunityIntakePortsOver(ws, garden, { ...deps, opsSnapshot });
  } catch (error) {
    await ws.dispose();
    throw error;
  }
}

type OpportunityIntakeSources = NonNullable<Parameters<typeof productionOpportunityIntakePorts>[1]>;

function recordIntakeCadence(garden: GardenerDeps): void {
  recordMeasurementCadenceFire(join(garden.stateDir, "last-intake-cadence-codeqlQuality.json"), (garden.clock ?? systemClock).date(), 24 * 60 * 60 * 1000);
}

/** The [owner, name] of a checkout's origin remote, or null when it is not a GitHub remote. */
export function githubRepoOfCheckout(root: string): [string, string] | null {
  const remote = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const matched = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
  return matched ? [matched[1]!, matched[2]!] : null;
}

/** "owner/name" for a checkout, or undefined when it has no GitHub origin; the readiness driver then records gaps without an identity, which intake refuses. */
export function githubRepoSlugOfCheckout(root: string): string | undefined {
  try {
    const matched = githubRepoOfCheckout(root);
    return matched ? `${matched[0]}/${matched[1]}` : undefined;
  } catch (error) {
    void error; // no origin remote: the identity is unknown, and unknown is never guessed
    return undefined;
  }
}

/** W1-T14834: the ops catalog's tasks that carry an origin and are not public ones. A snapshot that is absent,
 *  refused or unreadable gives none, so a candidate is deduped on the public plan alone, as before. */
function opportunityOpsTasks(ops: OpsCatalogSnapshot | undefined, publicTasks: readonly Task[]): Task[] {
  if (ops?.outcome !== "ok" || ops.plan === undefined) return [];
  const held = catalogOrigins({ tasks: [] }, ops);
  const publicIds = new Set(publicTasks.map((t) => t.id));
  return ops.plan.tasks.filter((t) => held.has(t.origin ?? "") && !publicIds.has(t.id));
}

function opportunityIntakePortsOver(ws: GardenCheckout | GardenCheckoutAsync, garden: GardenerDeps, deps: OpportunityIntakeSources): OpportunityIntakePorts {
  const clock = garden.clock ?? systemClock;
  const matched = githubRepoOfCheckout(ws.root);
  if (!matched) throw new Error("opportunity intake requires a GitHub repository identity");
  const repo = `${matched[0]}/${matched[1]}`;
  const layout = resolveRepoLayout(ws.root);
  let records: LedgerRecord[] | undefined;
  let judge = deps.riskJudge;
  return {
    repo, clock, dispose: () => ws.dispose(),
    standingDebtAnchor: relative(ws.root, layout.masterPlan),
    readStandingDebt: () => readFileSync(layout.masterPlan, "utf8"),
    readCodeql: deps.readCodeql ?? (() => readCodeScanningAlerts(matched[0], matched[1])),
    readFriction: deps.readFriction ?? (() => {
      const gateFireRates = readGateFireRateReport(garden.stateDir);
      if (existsSync(gateFireRatesPath(garden.stateDir)) && !gateFireRates) throw new Error("gate fire-rate report unreadable");
      return { records: records ??= readCiFrictionLedgerRecords(garden.stateDir), gateFireRates };
    }),
    readReadinessGaps: () => readReadinessGapSidecar(garden.stateDir, repo),
    readWork: () => {
      const pages = deps.readPulls ? deps.readPulls(repo) : ghJson(["api", `repos/${repo}/pulls?state=open&per_page=100`, "--paginate", "--slurp"]);
      if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw new Error("open PR dedupe corpus unreadable");
      const tasks = loadPlan(layout.planMonolith).tasks;
      const proposals = loadProposalRegistry(join(garden.stateDir, "inbox-proposals.json"));
      for (const record of loadProposalRecords(join(layout.planDir, "proposals.d"))) {
        if (record.status === "open" && record.source) proposals.push({ id: record.source, summary: record.title, evidenceAnchors: [] });
      }
      const credited = loadCreditStore(join(garden.stateDir, "merge-credit.json"));
      const mergedKeys = tasks.filter((task) => credited[task.id] && task.origin).map((task) => `${repo}/${task.origin}`);
      const opsTasks = opportunityOpsTasks(deps.opsSnapshot, tasks);
      return { tasks, opsTasks, proposals, mergedKeys, prs: pages.flat().map((pr) => ({ body: String(pr.body ?? "") })), feedback: listFeedback(ws.root) };
    },
    riskPolicy: readRiskPolicy(policyPath(ws.root)),
    riskJudge: (input) => {
      if (!judge) {
        const mounts = loadMounts(mountsPath(ws.root));
        judge = opportunityRiskJudge({ mount: mounts.machine_filing_judge ?? resolveRiskJudgeMount(mounts), cwd: ws.root, settingsFile: join(ws.root, "settings", "worker.json"), log: garden.log });
      }
      return judge(input);
    },
    stageProposal: (candidate, reasons) => {
      updateProposalRegistry(join(garden.stateDir, "inbox-proposals.json"), (current) => {
        if (current.some((entry) => entry.id === opportunityKey(candidate))) return null;
        return [...current, { id: opportunityKey(candidate), summary: `${candidate.remedy}\nOpportunity-Key: ${opportunityKey(candidate)}\n${JSON.stringify(candidate)}\n${reasons.join("\n")}`, evidenceAnchors: [] }];
      });
    },
    fileCandidate: async (candidate) => {
      const key = opportunityKey(candidate);
      const id = `fb-opportunity-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
      const entry: FeedbackEntry = {
        id, ts: clock.iso(), raw: `Opportunity-Key: ${key}\n${JSON.stringify(candidate)}\nDraft one bounded task through the normal triage and machine-filing judge, with author_class: machine. Preserve origin: ${candidate.key} and the exact Opportunity-Key line on the task. Establish executable acceptance before filing.`,
        origin: "cli", status: "new", attachments: [], proposal_pr: null, submission_key: key,
      };
      const path = feedbackEntryPath(ws.root, id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, stringify(entry));
      return landedPrUrl(await ws.land({ paths: [relative(ws.root, path)], title: "chore(plan): route one measured opportunity for governed triage", body: `Route one source-qualified candidate through the existing feedback-to-plan workflow.\n\nOpportunity-Key: ${key}\n\n${JSON.stringify(candidate)}` }), "opportunity intake");
    },
  };
}
