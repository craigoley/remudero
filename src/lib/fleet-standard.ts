import { createHash } from "node:crypto";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import type { ActionsMinutesNotice } from "./actions-minutes.js";
import { fixedClock, systemClock, type Clock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { parseInstanceRegistry } from "./instance-registry.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { targetDeclaredEmpty, targetProfileFor } from "./target-profiles.js";

/**
 * lib/fleet-standard.ts (W1-T18666): whether every registered repository still meets the fleet's one standard.
 *
 * docs/fleet-standard.md explains each point; {@link FLEET_STANDARD_POINTS} is the list the pass checks. The repositories
 * come from the instance registry, so a new row is covered on the next pass. A repository keeps a deliberate difference by
 * writing the point and its reason in its own {@link STANDARD_EXCEPTIONS_FILE}.
 *
 * The pass only reads, and holds no pull request, build or merge. What it finds goes into one notice that closes by itself.
 * What GitHub does not show is unknown: it is never reported as a gap, and never closes one.
 */

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const FLEET_STANDARD_REPORT_STEP = "fleet_standard.report";
export const FLEET_STANDARD_UNREAD_STEP = "fleet_standard.unread";
export const FLEET_STANDARD_NOTICE_STEP = "fleet_standard.notice";
export const FLEET_STANDARD_FAILED_STEP = "fleet_standard.failed";
export const FLEET_STANDARD_STATE_FILE = "fleet-standard.json";
/** Where every managed repository keeps its files, relative to its root. */
const LAYOUT = resolveRepoLayout("", () => undefined);
const TASK_SHARDS = join(LAYOUT.planDir, "tasks.d");
export const STANDARD_EXCEPTIONS_FILE = join(LAYOUT.stateDir, "fleet-standard.yaml");

export const REVIEW_CHECK = "remudero-review";
/** The fleet's GitHub App, the one source a pinned review status may come from. */
export const REVIEW_APP_ID = 4648213;
/** GitHub Actions, the source of every CI check that a workflow reports. */
export const ACTIONS_APP_ID = 15368;

/**
 * The repository settings the standard asks for, in the shape GitHub reports and accepts them. The points below read this
 * object, and `rmd project init` prints it for a new repository, so the check and the setup cannot disagree.
 */
export const STANDARD_SETTINGS = {
  allow_auto_merge: true,
  delete_branch_on_merge: true,
  squash_merge_commit_message: "COMMIT_MESSAGES",
  security_and_analysis: {
    secret_scanning: { status: "enabled" },
    secret_scanning_push_protection: { status: "enabled" },
    dependabot_security_updates: { status: "enabled" },
  },
} as const;

/** Where a managed repository keeps {@link SKIP_BUILD_SCRIPT}, and the vercel.json that makes Vercel run it. */
export const SKIP_BUILD_FILE = "scripts/skip-vercel-build.sh";
export const VERCEL_JSON = `${JSON.stringify({ $schema: "https://openapi.vercel.sh/vercel.json", ignoreCommand: `bash ${SKIP_BUILD_FILE}` }, null, 2)}\n`;
/**
 * Vercel's Ignored Build Step for a site on Vercel. Vercel bills every build, and about half of the fleet's merges change
 * only files no site is built from. The folders it leaves out are the ones the fleet itself writes in every repository.
 */
export const SKIP_BUILD_SCRIPT = `#!/usr/bin/env bash
# Vercel's Ignored Build Step: exit 0 skips the build, exit 1 runs it. A skipped build costs nothing and its
# check still passes. This skips a commit that changes only files the site is not built from (listed below).
# Any doubt builds. Vercel clones only the last 10 commits, so a base may be missing.
# The same file is in every managed repository; core's docs/fleet-standard.md explains it.
unused=(':(exclude,top)plan' ':(exclude,top)docs' ':(exclude,top).github' ':(exclude,top).remudero' ':(exclude,top,glob)*.md')
same() { git diff --quiet "$1" "$2" -- ':(top)' "\${unused[@]}" 2>/dev/null; } # false when a commit is missing

# The last successful deployment of this branch. A new branch has none, so its first commit builds.
base="$VERCEL_GIT_PREVIOUS_SHA"
# The same commit again is a redeploy, for example to pick up a new setting, so it builds. A quick revert
# matches the last deployment while the change it undoes is still building, so HEAD^ is compared too.
if [ -n "$base" ] && [ "$base" != "$(git rev-parse HEAD)" ] && same "$base" HEAD && same HEAD^ HEAD; then
  echo "Nothing the site is built from changed since $base: skipping this build."
  exit 0
fi
exit 1
`;

/** `appId` is null when any app may report the check, and undefined when GitHub names the check but not its source. */
interface RequiredCheck { name: string; appId: number | null | undefined }
export interface WorkflowFile { name: string; uses: string[]; languages: string[]; runs: string[]; images: string[]; scheduled: boolean; untimedJobs: string[]; forkUnsafeJobs: string[] }
export interface RepositoryFacts {
  owner: string; repo: string;
  /** A repository still in shadow: its review becomes required just before it goes live. */
  shadow: boolean;
  settings: Record<string, unknown>;
  /** Undefined when GitHub does not show this reader the branch's protection. */
  requiredChecks: RequiredCheck[] | undefined;
  workflows: WorkflowFile[];
  ecosystems: string[];
  hasAgentRules: boolean; hasPlan: boolean; hasTestFolders: boolean;
  /** The texts of vercel.json and {@link SKIP_BUILD_FILE}; undefined when the repository has none. */
  vercelJson: string | undefined; skipBuildScript: string | undefined;
  /** Reasons by point; a file that cannot be used is described in `exceptionsFault`. */
  exceptions: Record<string, string>; exceptionsFault?: string;
}

/** `true` is met, a string says what is missing, `undefined` is unknown. */
type Finding = true | string | undefined;
export interface StandardPoint { id: string; check: (f: RepositoryFacts) => Finding }

const met = (value: unknown, wanted: unknown, missing: string): Finding => value === undefined || value === null ? undefined : value === wanted || missing;
const setting = (f: RepositoryFacts, key: Exclude<keyof typeof STANDARD_SETTINGS, "security_and_analysis">, missing: string): Finding =>
  met(f.settings[key], STANDARD_SETTINGS[key], missing);
const security = (f: RepositoryFacts, key: keyof typeof STANDARD_SETTINGS.security_and_analysis, missing: string): Finding =>
  met(object(object(f.settings.security_and_analysis)[key]).status, STANDARD_SETTINGS.security_and_analysis[key].status, missing);
const some = (found: readonly string[], missing: string): Finding => found.length === 0 || `${missing}: ${[...new Set(found)].join(", ")}`;

/** A check from a wrong source is a gap; without one, a check whose source GitHub does not name leaves the point unknown. */
const sourced = (checks: readonly RequiredCheck[], right: (appId: number | null) => boolean, missing: string): Finding => {
  const wrong = some(checks.filter((c) => c.appId !== undefined && !right(c.appId)).map((c) => c.name), missing);
  return wrong === true && checks.some((c) => c.appId === undefined) ? undefined : wrong;
};

const hasLiveCheck = (f: RepositoryFacts): boolean => f.workflows.some((w) => /^live-check\.ya?ml$/.test(w.name) && w.scheduled);

/** Only a repository with a live site builds on Vercel. The script is one text everywhere, so a fix reaches every copy. */
function skipsNeedlessBuilds(f: RepositoryFacts): Finding {
  if (!hasLiveCheck(f)) return true;
  if (f.skipBuildScript === undefined) return `no ${SKIP_BUILD_FILE}, so Vercel builds and bills a commit that changes only the plan`;
  if (f.skipBuildScript !== SKIP_BUILD_SCRIPT) return `${SKIP_BUILD_FILE} is not core's text`;
  let command: unknown;
  try {
    command = object(JSON.parse(f.vercelJson ?? "{}")).ignoreCommand;
  } catch (e) {
    // Not an erased failure: the parse error itself is the gap that the notice shows.
    return `vercel.json cannot be read (${errorText(e)})`;
  }
  return command === `bash ${SKIP_BUILD_FILE}` || `vercel.json does not run ${SKIP_BUILD_FILE} as its ignoreCommand`;
}

export const FLEET_STANDARD_POINTS: readonly StandardPoint[] = [
  { id: "required-ci", check: (f) => f.requiredChecks && (f.requiredChecks.some((c) => c.name !== REVIEW_CHECK) || "no CI check is required on the default branch") },
  { id: "required-review", check: (f) => f.shadow || (f.requiredChecks && (f.requiredChecks.some((c) => c.name === REVIEW_CHECK) || `${REVIEW_CHECK} is not a required check`)) },
  { id: "ci-source", check: (f) => f.requiredChecks && sourced(f.requiredChecks.filter((c) => c.name !== REVIEW_CHECK),
    (id) => id !== null, "any app or person can report these required checks") },
  { id: "review-source", check: (f) => f.requiredChecks && sourced(f.requiredChecks.filter((c) => c.name === REVIEW_CHECK),
    (id) => id === REVIEW_APP_ID, "accepted from a source other than the fleet's app") },
  { id: "auto-merge", check: (f) => setting(f, "allow_auto_merge", "auto-merge is off") },
  { id: "branch-cleanup", check: (f) => setting(f, "delete_branch_on_merge", "a merged branch is not deleted") },
  { id: "squash-message", check: (f) => setting(f, "squash_merge_commit_message", "a squash merge does not keep the commit messages") },
  { id: "secret-scan", check: (f) => security(f, "secret_scanning", "secret scanning is off") },
  { id: "push-protection", check: (f) => security(f, "secret_scanning_push_protection", "push protection for secrets is off") },
  { id: "security-updates", check: (f) => security(f, "dependabot_security_updates", "Dependabot security updates are off") },
  { id: "code-scan", check: (f) => {
    const scans = f.workflows.filter((w) => w.uses.some((u) => u.startsWith("github/codeql-action/analyze@")));
    if (scans.length === 0) return "no CodeQL scan";
    if (!scans.some((w) => w.scheduled)) return "CodeQL does not scan the default branch on a schedule";
    return scans.some((w) => w.languages.includes("actions")) || "CodeQL does not scan the workflow files";
  } },
  { id: "dependency-scan", check: (f) => f.workflows.some((w) => w.scheduled && (w.uses.some((u) => u.startsWith("google/osv-scanner-action/")) ||
    w.runs.some((r) => r.includes("osv-scanner")))) || "OSV-Scanner does not scan the default branch on a schedule" },
  { id: "dependency-updates", check: (f) => some([
    ...(f.ecosystems.some((e) => e !== "github-actions") ? [] : ["packages"]), ...(f.ecosystems.includes("github-actions") ? [] : ["github-actions"]),
  ], "Dependabot does not update") },
  { id: "pinned-actions", check: (f) => some(f.workflows.flatMap((w) => [
    ...w.uses.filter((u) => !/@[0-9a-f]{40}$/.test(u) && !u.startsWith("./")), ...w.images.filter((i) => !/@sha256:|:(?!latest$)[^/:]+$/.test(i)),
  ].map((u) => `${u} in ${w.name}`)), "not pinned to a commit or version") },
  { id: "time-limits", check: (f) => some(f.workflows.flatMap((w) => w.untimedJobs.map((j) => `${j} in ${w.name}`)), "jobs without a time limit") },
  { id: "fork-check", check: (f) => some(f.workflows.flatMap((w) => w.forkUnsafeJobs.map((j) => `${j} in ${w.name}`)), "jobs that can run fork code with write access or a secret without a step checking its origin") },
  { id: "live-check", check: (f) => hasLiveCheck(f) || "no scheduled live-check workflow" },
  { id: "build-skip", check: skipsNeedlessBuilds },
  { id: "agent-rules", check: (f) => f.hasAgentRules || "no CLAUDE.md or AGENTS.md" },
  { id: "plan", check: (f) => f.hasPlan || `no ${LAYOUT.planMonolith} or ${TASK_SHARDS}` },
  { id: "test-folders", check: (f) => f.hasTestFolders || "no row in core's contracts/target-profiles.json" },
  { id: "exceptions-file", check: (f) => f.exceptionsFault ?? true },
];

export interface StandardVerdict { gaps: Array<{ point: string; missing: string }>; unknown: string[]; exceptions: string[] }

/** One repository against every point. A point the repository excepts is never a gap, whatever is read. */
export function judgeRepository(f: RepositoryFacts): StandardVerdict {
  const out: StandardVerdict = { gaps: [], unknown: [], exceptions: Object.keys(f.exceptions).sort() };
  for (const point of FLEET_STANDARD_POINTS) {
    if (Object.hasOwn(f.exceptions, point.id)) continue;
    const found = point.check(f);
    if (found === undefined) out.unknown.push(point.id);
    else if (found !== true) out.gaps.push({ point: point.id, missing: found });
  }
  return out;
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const errorText = (e: unknown): string => String((e as Error)?.message ?? e);

/** Every value of one of `keys` anywhere below `node`, as strings; a list gives one string an item. */
function valuesOf(node: unknown, keys: readonly string[]): string[] {
  if (Array.isArray(node)) return node.flatMap((n) => valuesOf(n, keys));
  return Object.entries(object(node)).flatMap(([key, value]) => [
    ...(keys.includes(key) ? (Array.isArray(value) ? value : [value]).filter((v) => typeof v === "string") : []), ...valuesOf(value, keys)]);
}

const stringsIn = (node: unknown): string[] => typeof node === "string" ? [node] :
  (Array.isArray(node) ? node : Object.values(object(node))).flatMap(stringsIn);

function unsafeForkJobs(doc: Record<string, unknown>): string[] {
  const events = typeof doc.on === "string" ? [doc.on] : Array.isArray(doc.on) ? doc.on : Object.keys(object(doc.on));
  if (!events.some((e) => ["workflow_dispatch", "repository_dispatch", "workflow_run", "schedule", "pull_request_target"].includes(e))) return [];
  return Object.entries(object(doc.jobs)).filter(([, value]) => {
    const job = object(value);
    const permissions = job.permissions ?? doc.permissions;
    const writes = permissions === "write-all" || Object.values(object(permissions)).includes("write");
    const secret = stringsIn(job).some((s) => [...s.matchAll(/\bsecrets\s*(?:\.\s*(\w+)|\[\s*['"]([^'"]+)['"]\s*\])/g)]
      .some((m) => (m[1] ?? m[2]) !== "GITHUB_TOKEN"));
    if (!writes && !secret) return false;
    const steps = array(job.steps).map(object);
    // A job's if may guard only one event. Only a step's origin check counts here.
    if (stringsIn(steps).some((s) => /head\.repo|isCrossRepository|headRepository/.test(s))) return false;
    return steps.some((s) => typeof s.run === "string" && /\bgh\s+pr\s+checkout\b/.test(s.run) ||
      typeof s.uses === "string" && s.uses.startsWith("actions/checkout@") && typeof object(s.with).ref === "string" &&
      [...String(object(s.with).ref).matchAll(/\$\{\{([^]*?)\}\}/g)].some((m) => !/\bbase\b|github\.(?:base_ref|sha|ref)\b/.test(m[1]!)));
  }).map(([id]) => id);
}

export function workflowFacts(name: string, text: string): WorkflowFile {
  const doc = object(parseYaml(text));
  const jobs = Object.entries(object(doc.jobs));
  return {
    name, uses: valuesOf(doc.jobs, ["uses"]), runs: valuesOf(doc.jobs, ["run"]),
    languages: valuesOf(doc.jobs, ["language", "languages"]).flatMap((v) => v.split(",").map((l) => l.trim())),
    // The containers that jobs run in, and beside them. An `image` input of some action is not one of these.
    images: jobs.map(([, job]) => object(job)).flatMap((job) => [job.container, ...Object.values(object(job.services))])
      .map((c) => typeof c === "string" ? c : object(c).image).filter((i) => typeof i === "string"),
    scheduled: Object.hasOwn(object(doc.on), "schedule"),
    // A job that calls a reusable workflow cannot take a limit of its own.
    untimedJobs: jobs.filter(([, job]) => object(job).uses === undefined && object(job)["timeout-minutes"] === undefined).map(([id]) => id),
    forkUnsafeJobs: unsafeForkJobs(doc),
  };
}

export const dependabotEcosystems = (text: string): string[] => valuesOf(object(parseYaml(text)).updates, ["package-ecosystem"]);

function readExceptions(text: string | undefined): Pick<RepositoryFacts, "exceptions" | "exceptionsFault"> {
  if (text === undefined) return { exceptions: {} };
  let rows: Array<[string, unknown]>;
  try {
    rows = Object.entries(object(object(parseYaml(text)).exceptions));
  } catch (e) {
    // Named as a gap of its own, so a broken file never hides the points it meant to except.
    return { exceptions: {}, exceptionsFault: `${STANDARD_EXCEPTIONS_FILE} cannot be read (${errorText(e).split("\n")[0]})` };
  }
  const usable = ([id, reason]: [string, unknown]) => FLEET_STANDARD_POINTS.some((p) => p.id === id) && typeof reason === "string" && reason.trim() !== "";
  const bad = rows.filter((r) => !usable(r)).map(([id]) => id);
  return { exceptions: Object.fromEntries(rows.filter(usable)) as Record<string, string>,
    ...(bad.length === 0 ? {} : { exceptionsFault: `${STANDARD_EXCEPTIONS_FILE} names an unknown point or gives no reason: ${bad.join(", ")}` }) };
}

type ReadJson = (args: string[]) => Promise<unknown>;

/** What GitHub shows of one repository, in four reads. A read that fails throws, and the repository is unread. */
export async function readRepositoryFacts(readJson: ReadJson, fullName: string, shadow: boolean): Promise<RepositoryFacts> {
  const [owner, repo] = fullName.split("/") as [string, string];
  const settings = object(await readJson(["api", `repos/${fullName}`]));
  if (typeof settings.default_branch !== "string") throw new Error("GitHub named no default branch");
  const branchName = encodeURIComponent(settings.default_branch);
  const branch = object(await readJson(["api", `repos/${fullName}/branches/${branchName}`]));
  const rules = await readJson(["api", `repos/${fullName}/rules/branches/${branchName}?per_page=100`]);
  if (!Array.isArray(rules)) throw new Error("GitHub returned no branch rules");
  const blob = (alias: string, path: string) => `${alias}:object(expression:${JSON.stringify(`HEAD:${path}`)}){__typename ... on Blob{text}}`;
  const answer = object(object(await readJson(["api", "graphql", "-f", `query=query{repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(repo)}){` +
    `workflows:object(expression:"HEAD:.github/workflows"){... on Tree{entries{name object{... on Blob{text}}}}} ` +
    [blob("dependabot", ".github/dependabot.yml"), blob("claude", "CLAUDE.md"), blob("agents", "AGENTS.md"), blob("plan", LAYOUT.planMonolith),
      blob("tasks", TASK_SHARDS), blob("exceptions", STANDARD_EXCEPTIONS_FILE),
      blob("vercel", "vercel.json"), blob("skipBuild", SKIP_BUILD_FILE)].join(" ") + "}}"])).data).repository;
  const files = object(answer);
  if (!Object.hasOwn(files, "workflows")) throw new Error("GitHub returned no files");
  const present = (key: string) => typeof object(files[key]).__typename === "string";
  const text = (key: string) => present(key) ? String(object(files[key]).text) : undefined;

  const fromRules = rules.map(object).filter((r) => r.type === "required_status_checks")
    .flatMap((r) => array(object(r.parameters).required_status_checks)).map(object).map((c) => ({ name: String(c.context), appId: c.integration_id ?? null }));
  const protection = object(branch.protection).required_status_checks;
  const listed = array(object(protection).checks).map(object).map((c) => ({ name: String(c.context), appId: c.app_id ?? null }));
  // `contexts` holds the same names without their source. Alone, it still shows what is required.
  const bare = array(object(protection).contexts).map(String).filter((name) => !listed.some((c) => c.name === name)).map((name) => ({ name, appId: undefined }));
  // GitHub enforces both lists, so a check pinned in either one is pinned.
  const checks = new Map<string, RequiredCheck["appId"]>();
  for (const { name, appId } of [...fromRules, ...listed, ...bare]) {
    if (typeof appId === "number") checks.set(name, appId);
    else if (typeof checks.get(name) !== "number") checks.set(name, appId === undefined ? undefined : checks.has(name) ? checks.get(name) : null);
  }
  return {
    owner, repo, shadow, settings,
    requiredChecks: branch.protection === undefined && fromRules.length === 0 ? undefined : [...checks].map(([name, appId]) => ({ name, appId })),
    workflows: array(object(files.workflows).entries).map(object).filter((e) => /\.ya?ml$/.test(String(e.name)))
      .map((e) => workflowFacts(String(e.name), String(object(e.object).text))),
    ecosystems: dependabotEcosystems(text("dependabot") ?? ""),
    hasAgentRules: present("claude") || present("agents"), hasPlan: present("plan") || present("tasks"),
    vercelJson: text("vercel"), skipBuildScript: text("skipBuild"),
    hasTestFolders: targetProfileFor(owner, repo) !== undefined || targetDeclaredEmpty(owner, repo), ...readExceptions(text("exceptions")),
  };
}

interface StandardState {
  /** `retry`: a repository could not be read, or the notice could not be raised. */
  lastPassMs?: number; registry?: string; retry?: boolean;
  /** Gaps by repository, then point. A repository or point that is unknown today keeps yesterday's. */
  gaps: Record<string, Record<string, string>>;
  notice?: { url: string; items: string[] };
}

export interface FleetStandardPorts {
  stateDir: string;
  clock?: Clock;
  log: (step: string, extra?: Record<string, unknown>) => void;
  readJson: ReadJson;
  /** The text of the instance registry; undefined when this checkout has none. */
  registryText: () => string | undefined;
  escalate: (e: ActionsMinutesNotice) => string;
  closeIssue: (url: string, comment: string) => unknown;
}

function readState(stateDir: string): StandardState {
  const read = JSON.parse(readFileIfExists(join(stateDir, FLEET_STANDARD_STATE_FILE)) ?? "{}") as Partial<StandardState>;
  return { ...read, gaps: read.gaps ?? {} };
}
const digest = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Once a day, at once when the registry changed, and within the hour while a repository could not be read or a notice not raised. */
export function fleetStandardDue(ports: Pick<FleetStandardPorts, "stateDir" | "registryText">, clock: Clock = systemClock): boolean {
  const registry = ports.registryText();
  if (registry === undefined) return false;
  let state: StandardState;
  try {
    state = readState(ports.stateDir);
  } catch (e) {
    void e; // the pass reads the file again, names the damage and starts over
    return true;
  }
  return state.registry !== digest(registry) || clock.now() - (state.lastPassMs ?? 0) >= (state.retry === true ? HOUR_MS : DAY_MS);
}

function gapNotice(gaps: StandardState["gaps"], day: string): ActionsMinutesNotice {
  const repos = Object.entries(gaps).filter(([, points]) => Object.keys(points).length > 0);
  const count = repos.reduce((sum, [, points]) => sum + Object.keys(points).length, 0);
  return {
    class: "MANUAL",
    taskId: `fleet-standard-${day}`,
    summary: `${count} ${count === 1 ? "gap" : "gaps"} between the managed repositories and the fleet standard`,
    detail: [
      ...repos.flatMap(([repo, points]) => [`${repo}:`, ...Object.entries(points).map(([id, missing]) => `- ${id}: ${missing}`), ""]),
      "docs/fleet-standard.md in core explains each point and how to fix it.",
      `To keep a difference on purpose, write the point and its reason in that repository's ${STANDARD_EXCEPTIONS_FILE}.`,
      "Nothing is held up. This notice closes by itself once every gap is fixed or excepted.",
    ].join("\n"),
    options: [{ label: "fix-gaps", detail: "Ask a Claude session to fix the listed gaps. Settings and workflow files are out of the fleet's own reach.", kind: { type: "operator-only" } }],
    recommendation: "fix-gaps",
    consequence: "Until then these repositories run with less protection or automation than the others.",
    headDedup: "independent",
  };
}

/** Reads every live registered repository, reports, and keeps the one notice in step with the gaps. */
export async function runFleetStandardPass(ports: FleetStandardPorts): Promise<void> {
  const registry = ports.registryText();
  if (registry === undefined) return;
  const clock = fixedClock((ports.clock ?? systemClock).now());
  let state: StandardState;
  try {
    state = readState(ports.stateDir);
  } catch (e) {
    ports.log(FLEET_STANDARD_FAILED_STEP, { stage: "state", error: errorText(e) });
    state = { gaps: {} };
  }
  const save = () => writeAtomic(join(ports.stateDir, FLEET_STANDARD_STATE_FILE), JSON.stringify(state) + "\n");
  // Saved first, so a pass that throws below waits its hour instead of running on every tick.
  state.registry = digest(registry);
  state.lastPassMs = clock.now();
  state.retry = true;
  save();
  const instances = parseInstanceRegistry(registry).instances.filter((i) => i.live);

  const before = state.gaps;
  state.gaps = {};
  const unread: string[] = [];
  const report: Array<Record<string, unknown>> = [];
  for (const { repo, mode } of instances) {
    try {
      const verdict = judgeRepository(await readRepositoryFacts(ports.readJson, repo, mode === "shadow"));
      const kept = Object.entries(before[repo] ?? {}).filter(([point]) => verdict.unknown.includes(point));
      state.gaps[repo] = Object.fromEntries([...kept, ...verdict.gaps.map((g) => [g.point, g.missing])]);
      report.push({ repository: repo, gaps: verdict.gaps.map((g) => g.point), unknown: verdict.unknown, exceptions: verdict.exceptions });
    } catch (e) {
      unread.push(repo);
      state.gaps[repo] = before[repo] ?? {};
      ports.log(FLEET_STANDARD_UNREAD_STEP, { repository: repo, error: errorText(e) });
    }
  }
  state.retry = unread.length > 0;
  save();
  const items = Object.entries(state.gaps).flatMap(([repo, points]) => Object.keys(points).map((point) => `${repo} ${point}`)).sort();
  ports.log(FLEET_STANDARD_REPORT_STEP, { outcome: items.length === 0 ? "met" : "gaps", gaps: items.length, repositories: report, unread_repositories: unread });

  const open = state.notice;
  const known = new Set(open?.items);
  const added = items.some((item) => !known.has(item));
  if (open !== undefined && (items.length === 0 || added)) {
    await ports.closeIssue(open.url, items.length === 0 ? "Every managed repository meets the standard again." : "A new gap appeared. A newer notice lists all of them.");
    delete state.notice;
    save();
    ports.log(FLEET_STANDARD_NOTICE_STEP, { outcome: "closed", issue_url: open.url });
  }
  if (!added) return;
  const url = ports.escalate(gapNotice(state.gaps, clock.iso().slice(0, 10)));
  if (url === "") {
    // The open notices could not be read, so nothing was raised. The next hour tries again.
    state.retry = true;
    save();
    ports.log(FLEET_STANDARD_NOTICE_STEP, { outcome: "undelivered", gaps: items.length });
    return;
  }
  state.notice = { url, items };
  save();
  ports.log(FLEET_STANDARD_NOTICE_STEP, { outcome: "raised", issue_url: url, gaps: items.length });
}
