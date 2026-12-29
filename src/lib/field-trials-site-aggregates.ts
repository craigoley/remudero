import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { PreflightFastDeps } from "./ci-parity.js";
import { clockFromIsoFn, fixedClock, type Clock } from "./clock.js";
import { appCloneToken, appWriteProof, SITE_IMPORT_BASE, SITE_IMPORT_OWNER, SITE_IMPORT_REPO, siteTokenFetch,
  type SiteCloneToken } from "./field-trials-site-import.js";
import { openLedgerUnion } from "./ledger-union.js";
import type { GhApiFetcher } from "./open-prs-rest.js";
import { createPlanPrRest, probeExistingPlanPr, ratifyPrCreateRestArgs, ratifyPrProbeRestArgs } from "./plan-pr-emitter.js";
import { execFileRouted } from "./spawn-helper.js";
import { namesWithheldModel } from "./withheld-models.js";
import { hostWorktreeGitEnv, hostWorktreeGitAsync } from "./worktree-git.js";

const OWNER = SITE_IMPORT_OWNER;
const REPO = SITE_IMPORT_REPO;
const BASE = SITE_IMPORT_BASE;
const SITE = `${OWNER}/${REPO}`;
const API = `repos/${SITE}`;
const BRANCH = "site-aggregates-weekly";
const DAY = 86_400_000;
const FLEET_SCRIPT = "scripts/generate-fleet-activity.mjs";
const RECON_SCRIPT = "scripts/recon-task-merges.mjs";
const MERGES_SCRIPT = "scripts/list-merged-task-prs.mjs";
const CALLS_SCRIPT = "scripts/derive-model-call-reliability.mjs";
const ROLES_RECON_SCRIPT = "scripts/recon-model-roles.mjs";
const ROLES_SCRIPT = "scripts/derive-model-role-reliability.mjs";
const ROLES_DAYS = 30;
const DRAFT_LANE = "inbox-draft";
const DRAFT_ROLE = "long-context-drafting";
const CALLS_JQ = ".lastGood.cohorts | group_by(.dimensions.model) | map({modelId:.[0].dimensions.model, assignments:(map(.assignments)|add), workerCallsOk:(map(.workerCallSuccess)|add), workerCallsFailed:(map(.workerCallFailure)|add), apiCostUsd:(map(.apiCostUsd)|add), subscriptionNotionalUsd:(map(.subscriptionNotionalUsd)|add), servedModelObserved:(map(.servedModelObserved)|add)})";
const CALLS_DERIVATION_BEFORE = `jq '${CALLS_JQ}' state/benchmark-cohort-index.json; rows with fewer than 100 calls withheld; USD rounded to cents`;
const CALLS_DERIVATION = `${CALLS_DERIVATION_BEFORE}; a row the site's reader refuses withheld`;
// What the site's own script records (PORTAL-T100). A file with any other text is refused, so the two repositories cannot drift silently.
const CALLS_SCRIPT_DERIVATION = "scripts/derive-model-call-reliability.mjs over state/benchmark-cohort-index.json: the last good snapshot's cohorts "
  + "summed by model; rows with fewer than 100 calls withheld; a failed count of 1 to 9 published as null, with the assignment and served "
  + "counts beside it; a row the site's reader refuses withheld; USD rounded to cents.";
const MERGE_DERIVATION = "Tasks whose first implement run started in the cohort window, across the core, Console and site fleets "
  + "(scripts/recon-task-merges.mjs over the host ledgers). A task's first build is its first implement run that reached a worker "
  + "assignment (a run blocked at dispatch before any worker is skipped), and its model is the model selected for that assignment. "
  + "Merged means a pull request carrying the task (a run-<task>- head branch or a Remudero-Task trailer, "
  + "scripts/list-merged-task-prs.mjs) merged into main on or after that run began and no later than asOf; hours to merge run from "
  + "that start to the first such merge. Stepped up means the fleet moved the task to a stronger model at least once. Models with "
  + "fewer than 20 tasks and risk or fleet cells with fewer than 10 tasks are withheld; hours to merge need 10 merged tasks.";
// What the site's scripts/derive-model-role-reliability.mjs records. As above, any other text is refused.
const ROLES_DERIVATION = "scripts/recon-model-roles.mjs 30 over the core, Console and site host ledgers: each worker.assignment's selected model, "
  + "its role from its run's run.start type or else its lane, and its outcome from the last worker.attempt or verdict row naming it; "
  + "then scripts/derive-model-role-reliability.mjs: lanes mapped to public categories as core LANE_CATEGORIES does, unmapped lanes "
  + "dropped, rows with fewer than 100 calls withheld, a failed count of 1 to 9 published as null.";

const FLEET = { name: "fleet-activity", parser: "parseFleetActivity" } as const;
const CALLS = { name: "model-call-reliability", parser: "parseModelCallReliability" } as const;
const MERGE = { name: "model-task-merge-rate", parser: "parseModelTaskMergeRate" } as const;
const ROLES = { name: "model-role-reliability", parser: "parseModelRoleReliability" } as const;
type Artifact = typeof FLEET | typeof CALLS | typeof MERGE | typeof ROLES;
const artifactPath = ({ name }: Artifact) => `data/${name}.json`;
const byFleet = { core: `${OWNER}/remudero`, console: `${OWNER}/remudero-console`, site: SITE } as const;

interface WeeklyRefresh {
  nowIso: string;
  snapshotOk: boolean;
  completedWeek?: string;
  /** The files the completed week still misses, by name. They are tried again on every pass of that week. */
  missed?: readonly string[];
  clock?: Clock;
}

export interface SiteAggregateInput extends WeeklyRefresh {
  checkoutRoot: string;
  ledgers: Record<keyof typeof byFleet, string>;
}

export type SiteAggregateOutcome =
  | { state: "unchanged"; week: string; reason: "already-staged" | "no-changes" | "earlier-pr-open" }
  | { state: "staged"; week: string; pr: "opened" | "updated"; prUrl: string; files: string[]; notRefreshed?: string[]; withheldRows?: string[] }
  | { state: "refused" | "write-failed"; week: string; reason: string };

export function planSiteAggregateRefresh(input: WeeklyRefresh): { week: string; closedWeek: string; only?: readonly string[] } | null {
  if (!input.snapshotOk) return null;
  const clock = input.clock ?? clockFromIsoFn(() => input.nowIso);
  const now = clock.date();
  const start = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00.000Z`) - ((now.getUTCDay() + 6) % 7) * DAY;
  const week = fixedClock(start).iso().slice(0, 10);
  const plan = { week, closedWeek: fixedClock(start - 7 * DAY).iso() };
  if (input.completedWeek !== week) return plan;
  return input.missed?.length ? { ...plan, only: input.missed } : null;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

type SiteRun = { status: number | null; stdout: string; stderr: string };
/** The injected `PreflightFastDeps["spawn"]` seam, widened so the production runner below may be awaited. */
type PreflightSpawn = (file: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }) => SiteRun | Promise<SiteRun>;

// The site's own commands are awaited children, so the pass never blocks the process that runs it.
const spawnSiteCommand = async (file: string, args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<SiteRun> => {
  try {
    const { stdout, stderr } = await execFileRouted(file, args, { cwd: opts?.cwd, env: opts?.env, encoding: "utf8",
      timeout: 12 * 60_000, maxBuffer: 128 * 1024 * 1024 });
    return { status: 0, stdout, stderr };
  } catch (error) {
    const rejected = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
    return { status: typeof rejected.code === "number" ? rejected.code : null, stdout: String(rejected.stdout ?? ""),
      stderr: typeof rejected.stderr === "string" && rejected.stderr !== "" ? rejected.stderr : message(error) };
  }
};

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

interface PublishedArtifact {
  asOf: string;
  derivation: string;
  consent: { by: "owner"; at: string };
}
interface PublishedFleet { generatedAt: string; weeks: { weekStart: string }[] }
interface PublishedMerge extends PublishedArtifact { cohortStart: string; cohortEnd: string; settleDays: number }
interface Candidate { artifact: Artifact; content: string; asOf: string; sha256: string; derivation: string; proof: string }

// The site uses extensionless sibling imports in its Next.js build. Use Node's same resolution
// bridge as its standalone merge-rate generator when loading the parser in the scratch checkout.
const siteModule = `
  import { readFileSync } from "node:fs";
  import { registerHooks } from "node:module";
  registerHooks({ resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith("./") || specifier.endsWith(".ts")) throw error;
      return next(specifier + ".ts", context);
    }
  } });
  const [name, method, ...inputs] = process.argv.slice(1);
  const lib = await import("./lib/" + name + ".ts");
  const result = lib[method](...inputs.map(path => JSON.parse(readFileSync(path, "utf8"))));
  if (!result) throw new Error("site parser refused the artifact");
  process.stdout.write(JSON.stringify(result));
`;

// A row alone in the artifact is refused for its own cells only, so one model's small count never withholds the others.
const siteRowModule = siteModule.replace(/const result = [\s\S]*$/, `
  const value = JSON.parse(readFileSync(inputs[0], "utf8"));
  process.stdout.write(JSON.stringify(value.rows.map(row => lib[method]({ ...value, rows: [row] }) !== null)));
`);

/** The site reader's rule a refused row breaks, so the refresh record names a data fault apart from a small count. */
function refusedCallsRule(row: { assignments: number; callsOk: number; callsFailed: number; servedObserved: number }): string {
  if (row.callsOk + row.callsFailed > row.assignments) return `${row.callsOk + row.callsFailed} calls exceed ${row.assignments} assignments`;
  if (row.servedObserved > row.assignments) return `${row.servedObserved} served calls exceed ${row.assignments} assignments`;
  if ([row.callsOk, row.callsFailed].some(value => value > 0 && value < 10)) return "a count from 1 to 9";
  return "refused by the site reader";
}

/** The drafting calls one ledger holds from `sinceMs` to `untilMs`, and how many of them failed within a second of their assignment. */
async function draftingCalls(stateDir: string, sinceMs: number, untilMs: number): Promise<{ calls: number; failedAtOnce: number }> {
  const read = async () => {
    const assigned = new Map<string, number>(), failed = new Map<string, number>(), unread: string[] = [];
    const skipped = (path: string) => { unread.push(basename(path)); };
    for await (const row of openLedgerUnion(stateDir, { step: ["worker.assignment", "worker.attempt"], sinceTs: fixedClock(sinceMs).iso(),
      onUnreadArchive: skipped, onUnreadLive: skipped, onUnreadDirectory: skipped })) {
      const ts = Date.parse(String(row.ts));
      if (row.lane !== DRAFT_LANE || !(ts >= sinceMs && ts <= untilMs)) continue;
      if (row.step === "worker.assignment") {
        const { id } = (row.worker_assignment ?? {}) as { id?: unknown };
        if (typeof id === "string") assigned.set(id, ts);
      } else if (row.success === false && typeof row.selection_assignment_id === "string") failed.set(row.selection_assignment_id, ts);
    }
    return { assigned, failed, unread };
  };
  // A rotation can move a file while it is read, so an incomplete read is made once more from a fresh listing.
  const first = await read();
  const { assigned, failed, unread } = first.unread.length === 0 ? first : await read();
  if (unread.length > 0) throw new Error(`drafting calls: ledger read incomplete: ${unread.join(", ")}`);
  const failedAtOnce = [...assigned].filter(([id, ts]) => (failed.get(id) ?? Number.POSITIVE_INFINITY) - ts <= 1000).length;
  return { calls: assigned.size, failedAtOnce };
}

interface SiteBase { baseSha: string; baseTree: string }
type SiteCheckout = (dir: string, token: string, url: string) => SiteBase | Promise<SiteBase>;
/** Clone site main into fresh scratch (no tree exists yet to pin, so the leaf's env is applied by hand, as
 *  the daily import's siteClone does), then read its commit and tree through the async worktree leaf.
 *  Both git steps are awaited: neither blocks the process that runs the pass. */
async function checkout(dir: string, token: string, url: string): Promise<SiteBase> {
  const { GIT_DIR: _dir, GIT_WORK_TREE: _tree, ...env } = hostWorktreeGitEnv({
    worktree: dir, gitDir: join(dir, ".git"), source: "git-directory",
  });
  const index = Number(env.GIT_CONFIG_COUNT ?? 0);
  env.GIT_CONFIG_COUNT = String(index + 1);
  env[`GIT_CONFIG_KEY_${index}`] = "http.https://github.com/.extraheader";
  const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
  env[`GIT_CONFIG_VALUE_${index}`] = `AUTHORIZATION: basic ${auth}`;
  env.GIT_TERMINAL_PROMPT = "0";
  try {
    await execFileRouted("git", ["clone", "--quiet", "--single-branch", "--branch", BASE, url, dir],
      { env, encoding: "utf8", timeout: 12 * 60_000 });
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    const reason = (typeof stderr === "string" ? stderr.trim() : "") || (error as Error).message || "clone failed";
    throw new Error(`site checkout: ${reason.replaceAll(token, "<token>").replaceAll(auth, "<token>")}`);
  }
  const head = await hostWorktreeGitAsync(dir, ["rev-parse", "HEAD", "HEAD^{tree}"], { timeout: 30_000 });
  const [baseSha, baseTree] = head.trim().split("\n");
  if (!baseSha || !baseTree) throw new Error("site checkout: missing commit or tree SHA");
  return { baseSha, baseTree };
}

function derivations(input: SiteAggregateInput, dir: string, scratch: string, run: PreflightSpawn, token: SiteCloneToken,
  withheld: (text: string) => boolean) {
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR };
  const command = async (file: string, args: string[], label: string, extraEnv?: NodeJS.ProcessEnv): Promise<string> => {
    const result = await run(file, args, { cwd: dir, env: { ...env, ...extraEnv } });
    if (result.status !== 0) throw new Error(`${label}: ${result.stderr.trim() || `exit ${result.status}`}`);
    return result.stdout;
  };
  const node = (args: string[], label: string, githubToken?: string) =>
    command(process.execPath, args, label, { GITHUB_TOKEN: githubToken });
  const module = (artifact: Artifact, method: string, paths: string[], label: string) =>
    node(["--experimental-strip-types", "--input-type=module", "-e", siteModule, artifact.name, method, ...paths], label);
  const check = (artifact: Artifact, path: string) => module(artifact, artifact.parser, [path], `${artifact.name} parser`);
  const publishableRows = async (artifact: Artifact, value: { rows: unknown[] }): Promise<boolean[]> =>
    JSON.parse(await node(["--experimental-strip-types", "--input-type=module", "-e", siteRowModule, artifact.name, artifact.parser,
      save(`${artifact.name}-rows.json`, JSON.stringify(value))], `${artifact.name} rows`)) as boolean[];
  const save = (file: string, bytes: string | Buffer): string => {
    const path = join(scratch, file);
    writeFileSync(path, bytes, { mode: 0o600 });
    return path;
  };
  const readToken = async (repo: string): Promise<string> => {
    const grant = await token(repo);
    if (!grant.ok) throw new Error(`${repo} read token: ${grant.reason}`);
    return grant.token;
  };
  async function published<T>(artifact: Artifact, ...derivations: string[]): Promise<T> {
    const path = join(dir, artifactPath(artifact));
    const value = readJson(path) as PublishedArtifact | null;
    if (value?.consent?.by !== "owner" || typeof value.consent.at !== "string" || value.consent.at === "") {
      throw new Error(`${artifact.name}: missing consent stamp`);
    }
    if (!derivations.includes(value.derivation)) throw new Error(`${artifact.name}: unsupported recorded derivation`);
    await check(artifact, path);
    return value as T;
  }

  async function candidate(artifact: Artifact, previous: unknown, value: object, asOf: string, sha256: string, derivation: string,
    field: "asOf" | "weekStart", stamp: string): Promise<Candidate | undefined> {
    const content = JSON.stringify(value, null, 2) + "\n";
    if (withheld(content)) throw new Error(`${artifact.name}: names a model whose results may not be published yet`);
    await check(artifact, save(`${artifact.name}-candidate.json`, content));
    if (isDeepStrictEqual(previous, value)) return undefined;
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(stamp)
      || JSON.stringify(previous).includes(JSON.stringify(stamp))) {
      throw new Error(`${artifact.name}: source did not provide a new ${field}`);
    }
    const proof = `"${field}": "${stamp.replaceAll(".", "\\.")}"`;
    return { artifact, content, asOf, sha256, derivation, proof };
  }

  return async (closedWeek: string, only?: readonly string[]) => {
    const changes: Candidate[] = [];
    const refusals: string[] = [];
    const withheldRows: string[] = [];
    // Each file is refreshed on its own: one file the site refuses never holds back the others.
    const refresh = async (artifact: Artifact, derive: () => Promise<Candidate | undefined>) => {
      if (only && !only.includes(artifact.name)) return;
      try {
        const changed = await derive();
        if (changed) changes.push(changed);
      } catch (error) {
        const reason = message(error);
        refusals.push(reason.startsWith(artifact.name) ? reason : `${artifact.name}: ${reason}`);
      }
    };
    await refresh(FLEET, async () => {
      const { dependencies } = readJson(join(dir, "package.json")) as { dependencies?: { commonmark?: string } };
      const commonmark = dependencies?.commonmark;
      if (!commonmark || !/^\d+\.\d+\.\d+$/.test(commonmark)) throw new Error("site fleet-activity commonmark version is not pinned");
      await command("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--package-lock=false",
        "--prefix", scratch, "--cache", join(scratch, "npm-cache"), `commonmark@${commonmark}`], "site fleet-activity dependency");
      const fleetPath = join(dir, artifactPath(FLEET));
      const fleet = JSON.parse(await check(FLEET, fleetPath)) as PublishedFleet;
      if (fleet.weeks.at(-1)!.weekStart < closedWeek) {
        const path = join(scratch, "fleet.json");
        await node(["--experimental-strip-types", FLEET_SCRIPT, "--now", input.nowIso, "--weeks", String(fleet.weeks.length), "--out", path],
          FLEET.name, await readToken(byFleet.core));
        const raw = readFileSync(path);
        const next = JSON.parse(raw.toString("utf8")) as PublishedFleet;
        if (next.weeks.at(-1)?.weekStart !== closedWeek) throw new Error("fleet-activity: generator omitted the latest closed week");
        return candidate(FLEET, fleet, next, next.generatedAt, digest(raw), FLEET_SCRIPT, "weekStart", closedWeek);
      }
      return undefined;
    });

    await refresh(CALLS, async () => {
      const calls = await published<PublishedArtifact>(CALLS, CALLS_SCRIPT_DERIVATION, CALLS_DERIVATION, CALLS_DERIVATION_BEFORE);
      const rawIndex = readFileSync(join(input.ledgers.core, "benchmark-cohort-index.json"));
      const { lastGood } = JSON.parse(rawIndex.toString("utf8")) as
        { lastGood?: { asOf: string; cohorts: { dimensions: { model: string | null; day: string | null }; assignments: number;
          workerCallSuccess: number; workerCallFailure: number; servedModelObserved: number }[] } };
      if (typeof lastGood?.asOf !== "string") throw new Error("model-call-reliability: cohort index has no lastGood snapshot");
      if (lastGood.asOf > calls.asOf && existsSync(join(dir, CALLS_SCRIPT))) {
        // W1-T17742: the site's own script hides small counts and leaves out the rows its reader refuses, so one rule decides
        // what is published. A withheld model is gone before the script sees the index. A site without the script yet keeps
        // the step below, so the two repositories can land in either order.
        const cohorts = lastGood.cohorts.filter(({ dimensions }) => !withheld(String(dimensions.model)));
        const source = cohorts.length === lastGood.cohorts.length ? rawIndex : JSON.stringify({ lastGood: { ...lastGood, cohorts } });
        const out = join(scratch, "calls-derived.json");
        const { leftOut } = JSON.parse(await node(["--experimental-strip-types", CALLS_SCRIPT, save("cohort-index.json", source), calls.consent.at, out],
          CALLS.name)) as { leftOut: { modelId: string }[] };
        const next = readJson(out) as PublishedArtifact;
        if (!isDeepStrictEqual(next.consent, calls.consent) || next.derivation !== CALLS_SCRIPT_DERIVATION || next.asOf !== lastGood.asOf) {
          throw new Error("model-call-reliability: derivation changed the published consent, source time or provenance");
        }
        // The script names every model it left out and gives no reason. A model under the site's 100-call floor is routine.
        for (const { modelId } of leftOut) {
          const own = cohorts.filter(({ dimensions }) => dimensions.model === modelId);
          const sum = (key: "assignments" | "workerCallSuccess" | "workerCallFailure" | "servedModelObserved") => own.reduce((total, cohort) => total + cohort[key], 0);
          const row = { assignments: sum("assignments"), callsOk: sum("workerCallSuccess"), callsFailed: sum("workerCallFailure"), servedObserved: sum("servedModelObserved") };
          if (row.callsOk + row.callsFailed >= 100) withheldRows.push(`${CALLS.name}: ${modelId}: ${refusedCallsRule(row)}`);
        }
        return candidate(CALLS, calls, next, next.asOf, digest(source), next.derivation, "asOf", next.asOf);
      }
      if (lastGood.asOf > calls.asOf) {
        const indexPath = save("cohort-index.json", rawIndex);
        const summed = JSON.parse(await command("jq", ["-c", CALLS_JQ, indexPath], CALLS.name)) as {
          modelId: string; assignments: number; workerCallsOk: number; workerCallsFailed: number;
          servedModelObserved: number; apiCostUsd: number; subscriptionNotionalUsd: number;
        }[];
        const cents = (amount: number) => Math.round(amount * 100) / 100;
        const rows = summed.filter(row => row.workerCallsOk + row.workerCallsFailed >= 100 && !withheld(String(row.modelId))).map(row => ({
          modelId: row.modelId, assignments: row.assignments, callsOk: row.workerCallsOk, callsFailed: row.workerCallsFailed,
          apiCostUsd: cents(row.apiCostUsd), subscriptionNotionalUsd: cents(row.subscriptionNotionalUsd), servedObserved: row.servedModelObserved,
        })).sort((a, b) => b.callsOk + b.callsFailed - a.callsOk - a.callsFailed);
        const days = lastGood.cohorts.flatMap(row => row.dimensions.day === null ? [] : [row.dimensions.day]).sort();
        const all = { ...calls, derivation: CALLS_DERIVATION, asOf: lastGood.asOf, firstDay: days[0], lastDay: days.at(-1), sourceSha256: digest(rawIndex), rows };
        const publishable = await publishableRows(CALLS, all);
        const next = { ...all, rows: rows.filter((_, index) => publishable[index]) };
        if (next.rows.length === 0) throw new Error("model-call-reliability: the site refuses every row");
        withheldRows.push(...rows.filter((_, index) => !publishable[index]).map(row => `${CALLS.name}: ${row.modelId}: ${refusedCallsRule(row)}`));
        return candidate(CALLS, calls, next, next.asOf, next.sourceSha256, next.derivation, "asOf", next.asOf);
      }
      return undefined;
    });

    await refresh(MERGE, async () => {
      const merge = await published<PublishedMerge>(MERGE, MERGE_DERIVATION);
      // First implement means the first one in retained history, including runs before the rolling cohort.
      const labels = Object.keys(byFleet) as (keyof typeof byFleet)[];
      const daysSinceEpoch = Math.ceil(Date.parse(input.nowIso) / DAY) + 1;
      const rawRecon = await node([RECON_SCRIPT, String(daysSinceEpoch), ...labels.map(label => `${label}=${input.ledgers[label]}`)], MERGE.name);
      const recon = JSON.parse(rawRecon) as { asOf: string; sources: { label: string; files: number; newestTs: string }[];
        tasks?: { firstModel?: string | null }[] };
      const missing = labels.filter(label => recon.sources?.some(source => source.label === label && source.files > 0 && source.newestTs) !== true);
      if (missing.length > 0) throw new Error(`model-task-merge-rate: recon did not observe these ledgers: ${missing.join(", ")}`);
      if (recon.asOf > merge.asOf) {
        const span = Date.parse(merge.cohortEnd) - Date.parse(merge.cohortStart);
        const end = Date.parse(recon.asOf.slice(0, 10)) - merge.settleDays * DAY;
        const cohortStart = fixedClock(end - span).iso().slice(0, 10);
        const cohortEnd = fixedClock(end).iso().slice(0, 10);
        const prs: unknown[] = [];
        for (const label of labels) {
          const repo = byFleet[label];
          const list = await node([MERGES_SCRIPT, `${cohortStart}T00:00:00Z`, repo], MERGE.name, await readToken(repo));
          prs.push(...JSON.parse(list) as unknown[]);
        }
        const sourceSha256 = digest(rawRecon);
        const options = { cohortStart, cohortEnd, sourceSha256, derivation: merge.derivation, consentAt: merge.consent.at };
        const value = JSON.parse(await module(MERGE, "deriveModelTaskMergeRate",
          [save("recon.json", JSON.stringify({ ...recon, tasks: (recon.tasks ?? []).filter(task => !withheld(task.firstModel ?? "")) })), save("merges.json", JSON.stringify(prs)), save("merge-options.json", JSON.stringify(options))],
          `${MERGE.name} derivation`)) as PublishedMerge;
        if (!isDeepStrictEqual(value.consent, merge.consent) || value.settleDays !== merge.settleDays || value.derivation !== merge.derivation) {
          throw new Error("model-task-merge-rate: derivation changed the published consent, settlement or provenance");
        }
        return candidate(MERGE, merge, value, recon.asOf, sourceSha256, merge.derivation, "asOf", recon.asOf);
      }
      return undefined;
    });

    await refresh(ROLES, async () => {
      const roles = await published<PublishedArtifact>(ROLES, ROLES_DERIVATION);
      const labels = Object.keys(byFleet) as (keyof typeof byFleet)[];
      const recon = JSON.parse(await node([ROLES_RECON_SCRIPT, String(ROLES_DAYS), ...labels.map(label => `${label}=${input.ledgers[label]}`)], ROLES.name)) as
        { asOf: string; sources?: { label: string; files: number; newestTs: string }[]; cells: Record<string, unknown> };
      const missing = labels.filter(label => recon.sources?.some(source => source.label === label && source.files > 0 && source.newestTs) !== true);
      if (missing.length > 0) throw new Error(`recon did not observe these ledgers: ${missing.join(", ")}`);
      if (!(recon.asOf > roles.asOf)) return undefined;
      const cells = Object.fromEntries(Object.entries(recon.cells).filter(([key]) => !withheld(key.slice(0, key.lastIndexOf("|")))));
      const source = JSON.stringify({ ...recon, cells });
      const out = join(scratch, "roles-derived.json");
      await node(["--experimental-strip-types", ROLES_SCRIPT, save("roles-recon.json", source), "--out", out], ROLES.name);
      const next = readJson(out) as PublishedArtifact & { withheldRoles: { role: string }[] };
      if (!isDeepStrictEqual(next.consent, roles.consent) || next.derivation !== roles.derivation || next.asOf !== recon.asOf) {
        throw new Error("derivation changed the published consent, source time or provenance");
      }
      // The file may withhold the drafting role with the reason that most drafting calls in the window failed within a second.
      // That is counted here from the ledgers: a reason that is not true is refused, and so are rows that hide such a fault.
      const until = Date.parse(recon.asOf);
      let calls = 0, failedAtOnce = 0;
      for (const label of labels) {
        const drafting = await draftingCalls(input.ledgers[label], until - ROLES_DAYS * DAY, until);
        calls += drafting.calls;
        failedAtOnce += drafting.failedAtOnce;
      }
      const withholdsDrafting = next.withheldRoles.some(({ role }) => role === DRAFT_ROLE);
      if (withholdsDrafting !== failedAtOnce * 2 > calls) {
        throw new Error(`the file ${withholdsDrafting ? "withholds" : "publishes"} drafting, but ${failedAtOnce} of ${calls} drafting calls in this window failed within a second`);
      }
      return candidate(ROLES, roles, next, next.asOf, digest(source), next.derivation, "asOf", next.asOf);
    });
    return { changes, refusals, withheldRows };
  };
}

const weekMarker = (week: string) => `<!-- field-trials-site-aggregates-week: ${week} -->`;

async function publish(fetch: GhApiFetcher, week: string, changes: Candidate[], { baseSha, baseTree }: SiteBase,
  scratch: string, open: ReturnType<typeof probeExistingPlanPr>): Promise<Extract<SiteAggregateOutcome, { state: "staged" }>> {
  const refs = await fetch(["api", `${API}/git/matching-refs/heads/${BRANCH}`]) as { ref: string }[];
  if (!Array.isArray(refs)) throw new Error("site branch lookup returned no ref list");
  const title = `feat(field-trials): refresh weekly site aggregates for ${week}`;
  const files = changes.map(change => artifactPath(change.artifact));
  const body = [
    weekMarker(week), "", "Regenerated from the fleet's recorded sources.", "",
    ...changes.map(change => `- \`${artifactPath(change.artifact)}\` · source asOf \`${change.asOf}\` · source SHA-256 \`${change.sha256}\` · ${change.derivation}`),
    "", "## Acceptance", "",
    ...changes.flatMap(change => [
      `- claim: ${artifactPath(change.artifact)} contains this pass's source timestamp or closed week`,
      `  proof: grep: ${change.proof} in ${artifactPath(change.artifact)}`,
    ]), "",
  ].join("\n");
  const post = async (path: string, object: unknown) => {
    const input = join(scratch, "github-request.json");
    writeFileSync(input, JSON.stringify(object), { mode: 0o600 });
    const row = await fetch(["api", "--method", "POST", `${API}/${path}`, "--input", input]) as { sha?: string };
    if (typeof row?.sha !== "string" || row.sha.length === 0) throw new Error(`${path} returned no SHA`);
    return row.sha;
  };
  const tree = await post("git/trees", { base_tree: baseTree, tree: changes.map(({ artifact, content }) => ({
    path: artifactPath(artifact), content, mode: "100644", type: "blob",
  })) });
  const sha = await post("git/commits", { message: title, tree, parents: [baseSha] });
  const ref = `refs/heads/${BRANCH}`;
  const refArgs = refs.some(row => row.ref === ref)
    ? ["--method", "PATCH", `${API}/git/refs/heads/${BRANCH}`, "-F", "force=true"]
    : ["--method", "POST", `${API}/git/refs`, "-f", `ref=${ref}`];
  const updated = await fetch(["api", ...refArgs, "-f", `sha=${sha}`]) as { ref?: string; object?: { sha?: string } };
  if (updated?.ref !== ref || updated.object?.sha !== sha) throw new Error("site branch write was not confirmed");
  if (open) {
    const row = await fetch(["api", "--method", "PATCH", `${API}/pulls/${open.prNumber}`, "-f", `title=${title}`, "-f", `body=${body}`]) as
      { number?: number; body?: string; draft?: boolean; state?: string };
    if (row?.number !== open.prNumber || row.body !== body || row.draft !== false || row.state !== "open") {
      throw new Error("site PR update was not confirmed");
    }
    return { state: "staged", week, pr: "updated", prUrl: open.prUrl, files };
  }
  // The awaited POST is the request createPlanPrRest makes; it then reads its PR reference from that response.
  const pr = { title, body, head: BRANCH, base: BASE };
  const row = await fetch([...ratifyPrCreateRestArgs(OWNER, REPO, pr), "-F", "draft=false"]) as { body?: string; draft?: boolean; state?: string };
  if (row?.body !== body || row.draft !== false || row.state !== "open") throw new Error("ready weekly site PR was not confirmed");
  const created = createPlanPrRest(() => row, OWNER, REPO, pr);
  return { state: "staged", week, pr: "opened", prUrl: created.prUrl, files };
}

export async function runSiteAggregateRefresh(input: SiteAggregateInput,
  deps: Pick<PreflightFastDeps, "spawn"> & { fetch?: GhApiFetcher; cloneToken?: SiteCloneToken; siteUrl?: string; checkout?: SiteCheckout; withheld?: (text: string) => boolean } = {},
): Promise<SiteAggregateOutcome> {
  const plan = planSiteAggregateRefresh(input);
  if (!plan) return { state: "unchanged", week: input.completedWeek ?? "", reason: "already-staged" };
  const { week, closedWeek, only } = plan;
  const run: PreflightSpawn = deps.spawn ?? spawnSiteCommand;
  const token = deps.cloneToken ?? appCloneToken();
  let phase: "write-failed" | "refused" = "write-failed";
  let scratch: string | undefined;
  try {
    const grant = await token(SITE);
    if (!grant.ok) throw new Error(`site read token: ${grant.reason}`);
    const read = deps.fetch ?? siteTokenFetch(grant.token);
    // Include closed PRs for crash recovery after a merge but before the local week was saved.
    const history = ratifyPrProbeRestArgs(OWNER, REPO, BRANCH)[1]!
      .replace("state=open", `state=all&base=${BASE}&sort=updated&direction=desc&per_page=100`);
    const rows = await read(["api", history]) as
      { body?: string; draft?: boolean; state?: string; html_url?: string; number?: number }[];
    if (!Array.isArray(rows)) throw new Error("site weekly PR lookup returned no PR list");
    const openRows = rows.filter(row => row.state === "open");
    if (openRows.length > 1) throw new Error("site weekly PR lookup is ambiguous");
    const row = openRows[0];
    if (row) {
      if (!row.html_url || !Number.isSafeInteger(row.number)) throw new Error("site weekly PR lookup returned no PR reference");
      if (row.draft !== false) throw new Error("site weekly PR is a draft");
    }
    // The week's own PR may still hold the other files, and a second write to its branch would take them away.
    if (only && row) return { state: "unchanged", week, reason: "earlier-pr-open" };
    if (!only && rows.some(pr => pr.body?.split("\n").includes(weekMarker(week)))) return { state: "unchanged", week, reason: "already-staged" };
    const open = probeExistingPlanPr(() => openRows, OWNER, REPO, BRANCH);
    phase = "refused";
    mkdirSync(input.checkoutRoot, { recursive: true, mode: 0o700 });
    scratch = mkdtempSync(join(input.checkoutRoot, "weekly-"));
    const dir = join(scratch, "site");
    const base = await (deps.checkout ?? checkout)(dir, grant.token, deps.siteUrl ?? `https://github.com/${SITE}.git`);
    const { changes, refusals, withheldRows } = await derivations(input, dir, scratch, run, token, deps.withheld ?? namesWithheldModel)(closedWeek, only);
    if (changes.length === 0 && refusals.length > 0) return { state: "refused", week, reason: refusals.join("; ") };
    if (changes.length === 0) return { state: "unchanged", week, reason: "no-changes" };
    phase = "write-failed";
    let write = deps.fetch;
    if (!write) {
      const permission = await appWriteProof()(SITE);
      if (!permission.ok) throw new Error(`site write grant: ${permission.reason}`);
      write = siteTokenFetch(permission.token);
    }
    return { ...await publish(write, week, changes, base, scratch, open), ...(refusals.length === 0 ? {} : { notRefreshed: refusals }),
      ...(withheldRows.length === 0 ? {} : { withheldRows }) };
  } catch (error) {
    return { state: phase, week, reason: message(error) };
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

/** The weekly pass's child entry (runWeeklySiteRefresh in field-trials-refresh.ts spawns this module):
 *  argv is `<nowIso> <checkoutRoot> <core> <site> <console> [<missed file>...]`; the outcome is one JSON line on stdout and the
 *  result is the child's exit code. It is the module's only entry: a column-0 `main` here would share the CLI's
 *  name, and the loop and serve censuses walk by name, so they would read this child-only pass as on their path. */
export async function runSiteAggregateRefreshMain(argv: readonly string[], deps: Pick<PreflightFastDeps, "spawn"> = {},
  write: (line: string) => void = (line) => { process.stdout.write(line); }): Promise<number> {
  try {
    const [nowIso, checkoutRoot, core, site, consoleLedger, ...missed] = argv;
    if (!nowIso || !checkoutRoot || !core || !site || !consoleLedger) throw new Error("weekly site aggregates require checkout and ledger paths");
    const outcome = await runSiteAggregateRefresh({
      ...(missed.length === 0 ? {} : { completedWeek: planSiteAggregateRefresh({ nowIso, snapshotOk: true })!.week, missed }), nowIso, snapshotOk: true, checkoutRoot, ledgers: { core, site, console: consoleLedger },
    }, deps);
    write(JSON.stringify(outcome) + "\n");
    return 0;
  } catch (error) {
    process.stderr.write(`${message(error)}\n`);
    return 1;
  }
}

// diff-cov: process-boundary — the direct entry hands the tested entry's exit code to this process.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runSiteAggregateRefreshMain(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
