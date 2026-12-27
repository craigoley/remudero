import { createHash } from "node:crypto";
import type { Config } from "./config-schema.js";
import { fixedClock, systemClock } from "./clock.js";
import { CASH_TRIAL_ID, DEFAULT_CASH_TRIAL_POLICY, cashTrialModels, cashTrialSpawnFields, readCashTrialReadiness } from "./cash-trial.js";
import { readLedgerUnionRawLinesSync } from "./ledger-union.js";
import { lunaBuildCanaryEligible, type LunaBuildCanaryDecision, type LunaBuildCanaryPolicy } from "./luna-build-canary.js";

export const KIMI_BUILD_CANARY_ID = "kimi-build-canary";
export const KIMI_BUILD_CANARY_MODEL = "Kimi-K3.1-Pro";
export const DEFAULT_KIMI_BUILD_CANARY_POLICY: LunaBuildCanaryPolicy = {
  enabled: true, sharePercent: 25, minSample: 20, minRelativeSuccess: 0.8, windowDays: 7,
};
export type KimiBuildCanaryPolicy = LunaBuildCanaryPolicy;
export interface KimiBuildCanaryEvidence {
  kimi: { runs: number; prs: number };
  control: { runs: number; prs: number };
}
export interface KimiBuildCanaryDecision {
  id: typeof KIMI_BUILD_CANARY_ID;
  arm: "kimi" | "control" | "held";
  lunaArm: "control";
  reason: string;
  evidence?: KimiBuildCanaryEvidence;
}
type Row = Record<string, unknown>;

export function kimiBuildCanaryPolicy(config: Pick<Config, "workerProviders">): KimiBuildCanaryPolicy {
  return { ...DEFAULT_KIMI_BUILD_CANARY_POLICY, ...config.workerProviders?.kimiBuildCanary };
}

export function kimiBuildCanaryArmFor(taskId: string, sharePercent: number): "kimi" | "control" {
  const bucket = createHash("sha256").update(`${KIMI_BUILD_CANARY_ID}:${taskId}`).digest().readUInt32BE(0) % 100;
  return bucket < sharePercent ? "kimi" : "control";
}

export function summarizeKimiBuildCanary(rows: Iterable<Row>): KimiBuildCanaryEvidence {
  const armByRun = new Map<string, "kimi" | "control">();
  const firstAttempt = new Set<string>();
  const escalated = new Set<string>();
  const opened = new Map<string, boolean>();
  for (const row of rows) {
    const runId = typeof row.run_id === "string" ? row.run_id : undefined;
    if (!runId) continue;
    if (row.step === "implement.kimi_canary" && (row.arm === "kimi" || row.arm === "control")) armByRun.set(runId, row.arm);
    else if (row.step === "retry.success" && row.attempts === 1) firstAttempt.add(runId);
    else if (row.step === "implement.kimi_canary_escalated") escalated.add(runId);
    else if (row.step === "verdict") opened.set(runId, typeof row.pr_url === "string" && row.pr_url.length > 0 && row.verdict !== "failed");
  }
  const evidence: KimiBuildCanaryEvidence = { kimi: { runs: 0, prs: 0 }, control: { runs: 0, prs: 0 } };
  for (const [runId, arm] of armByRun) {
    const pr = opened.get(runId);
    if (pr === undefined) continue;
    evidence[arm].runs += 1;
    if (pr && firstAttempt.has(runId) && !escalated.has(runId)) evidence[arm].prs += 1;
  }
  return evidence;
}

/** Mount rescues count as failures of the first attempt, as in the Luna trial. */
export function kimiBuildCanaryStopReason(evidence: KimiBuildCanaryEvidence, policy: KimiBuildCanaryPolicy): string | undefined {
  const { kimi, control } = evidence;
  if (kimi.runs < policy.minSample || control.runs < policy.minSample) return undefined;
  const kimiRate = kimi.prs / kimi.runs;
  const controlRate = control.prs / control.runs;
  if (kimiRate >= policy.minRelativeSuccess * controlRate) return undefined;
  return `Kimi first-attempt PR rate ${(kimiRate * 100).toFixed(0)}% is below ${policy.minRelativeSuccess} x control ${(controlRate * 100).toFixed(0)}%`;
}

export function readKimiBuildCanaryRows(stateDir: string, windowMs: number, nowMs = systemClock.now()):
  { rows: Row[]; unavailableReason?: string } {
  const startMs = nowMs - windowMs;
  const read = readLedgerUnionRawLinesSync(stateDir, {
    sinceTs: fixedClock(startMs).iso(),
    pattern: /"step":"(?:implement\.kimi_canary(?:_escalated)?|retry\.success|verdict)"/,
    refuseIncomplete: true,
  });
  if (read.unread.length > 0 || !read.liveFileRead || read.unclassified.length > 0) {
    return { rows: [], unavailableReason: "ledger source unreadable or incomplete" };
  }
  const rows: Row[] = [];
  for (const line of read.rawLines) {
    let row: Row;
    try {
      row = JSON.parse(line) as Row;
    } catch (error) {
      // A corrupt row is not an absent one: the caller holds the Kimi arm on this reason.
      return { rows: [], unavailableReason: `a ledger row is not valid JSON: ${String(error)}` };
    }
    const tsMs = typeof row.ts === "string" ? Date.parse(row.ts) : Number.NaN;
    if (Number.isFinite(tsMs) && tsMs >= startMs) rows.push(row);
  }
  return { rows };
}

export async function decideKimiBuildCanary(input: {
  task: { id: string; type: string; risk: string };
  routeClass: string;
  mountProvider: string | undefined;
  lunaCanary: LunaBuildCanaryDecision | undefined;
  config: Pick<Config, "workerProviders">;
  harnessCommits: boolean;
  stateDir: string;
}): Promise<KimiBuildCanaryDecision | undefined> {
  if (!lunaBuildCanaryEligible(input.task, input.routeClass, input.mountProvider) || input.lunaCanary?.arm !== "control") return undefined;
  const policy = kimiBuildCanaryPolicy(input.config);
  const decision = (arm: KimiBuildCanaryDecision["arm"], reason: string, evidence?: KimiBuildCanaryEvidence): KimiBuildCanaryDecision =>
    ({ id: KIMI_BUILD_CANARY_ID, arm, lunaArm: "control", reason, ...(evidence ? { evidence } : {}) });
  if (!policy.enabled) return decision("held", "workerProviders.kimiBuildCanary.enabled is false");
  if (!Number.isInteger(policy.sharePercent) || policy.sharePercent < 0 || policy.sharePercent > 100 ||
    !Number.isInteger(policy.windowDays) || policy.windowDays <= 0 || !Number.isInteger(policy.minSample) || policy.minSample <= 0 ||
    !Number.isFinite(policy.minRelativeSuccess) || policy.minRelativeSuccess <= 0 || policy.minRelativeSuccess > 1) {
    return decision("held", "kimi build canary policy has an invalid share, window, sample, or bar");
  }
  const arm = kimiBuildCanaryArmFor(input.task.id, policy.sharePercent);
  if (arm === "control") return decision(arm, `control arm by stable task hash at ${policy.sharePercent}% share`);
  if (!input.harnessCommits) return decision("held", "the harness must own implement git effects for the cash tool surface");
  const models = cashTrialModels({ ...DEFAULT_CASH_TRIAL_POLICY, models: [] }, await readCashTrialReadiness(input.stateDir));
  if (!models.includes(KIMI_BUILD_CANARY_MODEL)) return decision("held", "Kimi deployment is not ready with a reconciled invoice and a tool-bearing bake-off");
  const read = readKimiBuildCanaryRows(input.stateDir, policy.windowDays * 86_400_000);
  if (read.unavailableReason) return decision("held", `canary evidence unavailable: ${read.unavailableReason}`);
  const evidence = summarizeKimiBuildCanary(read.rows);
  const stop = kimiBuildCanaryStopReason(evidence, policy);
  return decision(stop ? "held" : arm, stop ?? `kimi arm by stable task hash at ${policy.sharePercent}% share`, evidence);
}

export function kimiBuildCanarySpawnFields(decision: KimiBuildCanaryDecision | undefined, cashTools: readonly string[] | undefined) {
  if (decision?.arm !== "kimi" || cashTools === undefined) return {};
  const fields = cashTrialSpawnFields({ id: CASH_TRIAL_ID, arm: "cash", reason: decision.reason }, cashTools, [KIMI_BUILD_CANARY_MODEL]);
  return { ...fields, model: KIMI_BUILD_CANARY_MODEL, effort: "high",
    routingTrial: { ...fields.routingTrial!, id: KIMI_BUILD_CANARY_ID } };
}
