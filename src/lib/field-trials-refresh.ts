import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendLedger } from "./ledger.js";
import { ghIssueGateway, tryEscalate, type IssueGateway } from "./escalate.js";
import { processCpu } from "./garden-child-cpu.js";
import type { SiteImportOutcome } from "./field-trials-site-import.js";
import { planSiteAggregateRefresh, type SiteAggregateOutcome } from "./field-trials-site-aggregates.js";

export const FIELD_TRIALS_REFRESH_STEP = "field-trials.refresh";
export const REFRESH_STEPS = ["routing-review", "case-files", "snapshot"] as const;
export interface RefreshStep {
  name: typeof REFRESH_STEPS[number];
  state: "ok" | "failed" | "skipped";
  exitCode: number | null;
}
/** W1-T18273: the weekly site pass is no collector step, so its failure changes no step state, but it alerts like one. */
const WEEKLY_SITE_ALERT = "site-aggregates";
/** W1-T18980: a source read in part is no failed step either. For 20 days core's was, and every pass was recorded as ok. */
const INCOMPLETE_SOURCE_ALERT = "sources";

/** A source this pass could not read to its end, and through when its rows are all there. */
export interface IncompleteSource { source: string; reason: string | null; completeThrough: string | null }

export interface FieldTrialsRefresh {
  state: "ok" | "partial" | "failed";
  steps: readonly RefreshStep[];
  scriptBlob: string;
  snapshotAsOf: string | null;
  lastGoodSnapshotAsOf: string | null;
  caseFilesFallback: "previous" | "none";
  alerts: Partial<Record<RefreshStep["name"] | typeof WEEKLY_SITE_ALERT | typeof INCOMPLETE_SOURCE_ALERT, string>>;
  alertErrors: string[];
  siteImport?: SiteImportOutcome;
  siteAggregates?: SiteAggregateOutcome;
  siteAggregatesCompletedWeek?: string;
  /** The weekly files the completed week still misses, by name. The next pass tries only these again. */
  siteAggregatesMissed?: readonly string[];
  /** Absent when no snapshot was taken, so nothing is known of its sources. */
  incompleteSources?: readonly IncompleteSource[];
}

export function parseRefreshSteps(values: readonly string[], recordOnly: boolean): RefreshStep[] {
  const result: RefreshStep[] = [];
  for (const value of values) {
    const [name, code, extra] = value.split("=");
    if (!REFRESH_STEPS.includes(name as RefreshStep["name"]) || extra !== undefined
      || result.some(step => step.name === name) || !(code === "skipped" || /^(0|[1-9][0-9]{0,2})$/.test(code ?? ""))
      || (code !== "skipped" && Number(code) > 255)) throw new Error(`invalid refresh step: ${value}`);
    result.push({ name: name as RefreshStep["name"], state: code === "skipped" ? "skipped" : code === "0" ? "ok" : "failed",
      exitCode: code === "skipped" ? null : Number(code) });
  }
  if (!recordOnly && !result.some(step => step.name === "snapshot")) result.push({ name: "snapshot", state: "ok", exitCode: 0 });
  if (result.length !== REFRESH_STEPS.length || result.find(step => step.name === "snapshot")?.state !== (recordOnly ? "failed" : "ok")) {
    throw new Error("refresh requires every step, with a failed snapshot in record-only mode");
  }
  return REFRESH_STEPS.map(name => result.find(step => step.name === name)!);
}

function previousRefresh(path: string): { prior: Partial<FieldTrialsRefresh>; error?: string } {
  try {
    const prior = JSON.parse(readFileSync(path, "utf8")) as Partial<FieldTrialsRefresh>;
    if (prior === null || typeof prior !== "object" || !Array.isArray(prior.steps)
      || typeof prior.alerts !== "object" || prior.alerts === null) throw new Error("invalid refresh history");
    return { prior };
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { prior: {} };
    return { prior: {}, error: `refresh history unreadable: ${String(error)}` };
  }
}

export function refreshSection(steps: readonly RefreshStep[], scriptBlob: string, snapshotAsOf: string | null,
  lastGoodSnapshotAsOf: string | null): FieldTrialsRefresh {
  return { state: steps.every(step => step.state === "ok") ? "ok" : snapshotAsOf === null ? "failed" : "partial",
    steps, scriptBlob, snapshotAsOf, lastGoodSnapshotAsOf,
    caseFilesFallback: steps.some(step => step.name === "case-files" && step.state === "failed") ? "previous" : "none",
    alerts: {}, alertErrors: [] };
}

interface WeeklySitePaths { checkoutRoot: string; siteLedger: string; consoleLedger: string }
interface WeeklySiteRefresh {
  paths?: WeeklySitePaths;
  run?: typeof runWeeklySiteRefresh;
}

function readWeeklySitePaths(outDir: string): WeeklySitePaths | undefined {
  const path = join(outDir, "weekly-site-input");
  let file: number;
  try {
    file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  let text: string;
  try {
    unlinkSync(path);
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
      throw new Error("weekly site inputs must be a private file owned by the refresh user");
    }
    text = readFileSync(file, "utf8");
  } finally {
    closeSync(file);
  }
  const [checkoutRoot, siteLedger, consoleLedger, ...extra] = text.trimEnd().split("\n");
  if (!checkoutRoot || !siteLedger || !consoleLedger || extra.length > 0
    || ![checkoutRoot, siteLedger, consoleLedger].every(isAbsolute)) {
    throw new Error("weekly site refresh requires absolute checkout and peer ledger paths");
  }
  return { checkoutRoot, siteLedger, consoleLedger };
}

// Keep the recorder synchronous for its existing callers. The child owns the long-running site
// pass and returns its outcome before this process records the single refresh row.
function runWeeklySiteRefresh(input: WeeklySitePaths & { week: string; nowIso: string; coreLedger: string; only?: readonly string[] }): SiteAggregateOutcome {
  const entry = fileURLToPath(new URL("./field-trials-site-aggregates.ts", import.meta.url));
  const run = spawnSync(process.execPath,
    ["--import", "tsx", entry, input.nowIso, input.checkoutRoot, input.coreLedger, input.siteLedger, input.consoleLedger, ...(input.only ?? [])],
    { encoding: "utf8", timeout: 45 * 60_000 });
  if (run.status !== 0) throw new Error(run.error?.message ?? (run.stderr.trim() || `weekly site refresh exited ${run.status}`));
  const outcome = JSON.parse(run.stdout) as SiteAggregateOutcome;
  if (outcome.week !== input.week) throw new Error("weekly site refresh returned a different week");
  return outcome;
}

/** One collector outcome, including failed snapshots; alert delivery never erases the outcome. */
export function recordFieldTrialsRefresh(input: { outDir: string; ledgerPath: string; asOf: string; scriptBlob: string;
  steps: readonly RefreshStep[]; snapshotAsOf: string | null; priorSnapshotAsOf?: string | null; issues?: IssueGateway;
  caseFilesFallback?: "previous" | "none"; repo?: string; siteImport?: SiteImportOutcome; incompleteSources?: readonly IncompleteSource[] }, weekly: WeeklySiteRefresh = {}): FieldTrialsRefresh {
  const configuredDir = resolve(input.outDir);
  const directory = lstatSync(configuredDir);
  if (!directory.isDirectory()) throw new Error("field trials snapshot directory must be a real directory");
  const snapshotDir = realpathSync(configuredDir);
  const path = join(snapshotDir, "field-trials-refresh-v1.json");
  const { prior, error } = previousRefresh(path);
  const lastGood = prior.lastGoodSnapshotAsOf === undefined ? input.priorSnapshotAsOf ?? null : prior.lastGoodSnapshotAsOf;
  const result = refreshSection(input.steps, input.scriptBlob, input.snapshotAsOf, lastGood);
  if (input.siteImport) result.siteImport = input.siteImport;
  if (input.incompleteSources) result.incompleteSources = input.incompleteSources;
  const completedWeek = prior.siteAggregatesCompletedWeek;
  if (completedWeek) result.siteAggregatesCompletedWeek = completedWeek;
  if (prior.siteAggregatesMissed) result.siteAggregatesMissed = prior.siteAggregatesMissed;
  const plan = planSiteAggregateRefresh({ nowIso: input.asOf, completedWeek, missed: prior.siteAggregatesMissed,
    snapshotOk: input.snapshotAsOf !== null && input.steps.some(step => step.name === "snapshot" && step.state === "ok") });
  if (plan) {
    try {
      const paths = weekly.paths ?? readWeeklySitePaths(input.outDir);
      if (paths) {
        result.siteAggregates = (weekly.run ?? runWeeklySiteRefresh)({
          ...paths, week: plan.week, nowIso: input.asOf, coreLedger: dirname(input.ledgerPath), ...(plan.only ? { only: plan.only } : {}),
        });
        if (result.siteAggregates.state === "staged" || result.siteAggregates.state === "unchanged") {
          result.siteAggregatesCompletedWeek = plan.week;
          if (result.siteAggregates.state === "staged" || result.siteAggregates.reason !== "earlier-pr-open") {
            // A refusal opens with the name of its file.
            const missed = result.siteAggregates.state === "staged" ? result.siteAggregates.notRefreshed?.map(reason => reason.split(":")[0]!) : undefined;
            if (missed) result.siteAggregatesMissed = missed;
            else delete result.siteAggregatesMissed;
          }
        }
      }
    } catch (error) {
      result.siteAggregates = { state: "write-failed", week: plan.week, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  if (error) result.alertErrors.push(error);
  if (result.caseFilesFallback === "previous" && input.caseFilesFallback !== undefined) result.caseFilesFallback = input.caseFilesFallback;
  if (result.state === "ok" && input.snapshotAsOf !== null) result.lastGoodSnapshotAsOf = input.snapshotAsOf;
  result.alerts = { ...prior.alerts };
  const [owner, repo] = (input.repo ?? "craigoley/remudero").split("/");
  const issues = input.issues ?? ghIssueGateway(owner!, repo!);
  const runId = `field-trials-refresh-${randomUUID()}`;
  const settle = (name: keyof FieldTrialsRefresh["alerts"], outcome: { failedTwice: boolean; ok: boolean }, detail: string) => {
    const url = result.alerts[name];
    if (outcome.failedTwice && !url) {
      const raised = tryEscalate({ class: "MANUAL", taskId: `field-trials-refresh-${name}`, headDedup: "independent",
        summary: `field trials ${name} failed on consecutive passes`,
        detail, options: [{ label: "repair", detail: "Inspect the refresh log and repair the failed collector step." }], recommendation: "repair" },
      { issues, ledgerPath: input.ledgerPath, runId });
      if (raised) result.alerts[name] = raised;
      else result.alertErrors.push(`${name}: escalation not delivered`);
    } else if (outcome.ok && url) {
      try {
        if (!issues.closeWithComment) throw new Error("issue gateway cannot resolve alerts");
        issues.closeWithComment(url, `Refresh step ${name} succeeded at ${input.asOf}; script blob ${input.scriptBlob}.`);
        delete result.alerts[name];
      } catch (error) {
        const reason = `${name}: ${String(error)}`;
        result.alertErrors.push(reason);
      }
    }
  };
  for (const step of input.steps) {
    settle(step.name, { ok: step.state === "ok", failedTwice: step.state === "failed"
      && (prior.steps?.some(previous => previous.name === step.name && previous.state === "failed") ?? false) },
    `Step ${step.name} exited ${step.exitCode} at ${input.asOf}; script blob ${input.scriptBlob}. Last good snapshot: ${lastGood ?? "none"}.`);
  }
  const weeklyFailed = (outcome: SiteAggregateOutcome | undefined) => outcome?.state === "refused" || outcome?.state === "write-failed";
  const site = result.siteAggregates;
  if (site) {
    // The issue is public and a reason can name a withheld model, so it points to the private row instead of quoting it.
    settle(WEEKLY_SITE_ALERT, { ok: !weeklyFailed(site), failedTwice: weeklyFailed(site) && weeklyFailed(prior.siteAggregates) },
      `The weekly site update for the week of ${site.week} ended ${site.state} at ${input.asOf}, as it did on the pass before. `
      + "The reason is in siteAggregates of the newest field-trials.refresh ledger row.");
  }
  if (input.incompleteSources) {
    // One partial pass can be a merge that hit the read; the same source twice in a row is a fault. The issue is public.
    const before = new Set(prior.incompleteSources?.map((entry) => entry.source));
    settle(INCOMPLETE_SOURCE_ALERT, { ok: input.incompleteSources.length === 0,
      failedTwice: input.incompleteSources.some((entry) => before.has(entry.source)) },
    `The daily Field Trials update could not read a source to its end at ${input.asOf}, as on the pass before, so its newest days are missing. `
      + "The source, the reason and the last complete moment are in incompleteSources of the newest field-trials.refresh ledger row.");
  }
  // W1-T19204: the pass runs in a container of its own, where only this row can say what it cost. A run that took no snapshot did
  // none of that work.
  const cost = input.snapshotAsOf === null ? {} : { ...processCpu(), elapsedMs: Math.round(process.uptime() * 1_000) };
  appendLedger(input.ledgerPath, { run_id: runId, task_id: "field-trials-refresh", step: FIELD_TRIALS_REFRESH_STEP, asOf: input.asOf, ...result, ...cost });
  const current = lstatSync(snapshotDir);
  if (!current.isDirectory() || current.dev !== directory.dev || current.ino !== directory.ino) {
    throw new Error("field trials snapshot directory changed");
  }
  const temp = join(snapshotDir, `.field-trials-refresh-${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(result) + "\n"); } finally { closeSync(fd); }
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return result;
}
