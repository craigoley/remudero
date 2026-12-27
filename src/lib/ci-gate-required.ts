import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export type CiGateWorkflowReader = (path: string) => string;

export interface CiGateRequiredSource {
  repository: string;
  checkoutRoot: string;
  isSelf: boolean;
}

export function resolveCiGateRequiredSource(
  target: { owner: string; repo: string },
  roots: { self?: { owner: string; repo: string }; selfRoot: string; configRoot: string; checkoutRoot?: string },
): CiGateRequiredSource {
  const repository = `${target.owner}/${target.repo}`;
  const isSelf = roots.self !== undefined
    && repository.toLowerCase() === `${roots.self.owner}/${roots.self.repo}`.toLowerCase();
  const checkoutRoot = roots.checkoutRoot ?? (isSelf ? roots.selfRoot : join(roots.configRoot, "repos", target.repo));
  return { repository, isSelf, checkoutRoot };
}

type WorkflowRead = { kind: "names"; names: string[] } | { kind: "unreadable"; path: string; reason: string; missing?: true };

function readRequiredWorkflow(root: string, read: CiGateWorkflowReader): WorkflowRead {
  const path = join(root, ".github", "workflows", "ci-gate.yml");
  try {
    const workflow = parse(read(path)) as {
      jobs?: { "ci-gate"?: { env?: { REQUIRED?: unknown } } };
    } | null;
    const encoded = workflow?.jobs?.["ci-gate"]?.env?.REQUIRED;
    if (typeof encoded !== "string") {
      return { kind: "unreadable", path, reason: "jobs.ci-gate.env.REQUIRED is not a JSON string" };
    }
    const names = JSON.parse(encoded) as unknown;
    if (!Array.isArray(names) || names.some((name) => typeof name !== "string" || name.trim() === "")) {
      return { kind: "unreadable", path, reason: "REQUIRED must decode to an array of nonblank check names" };
    }
    return { kind: "names", names: [...new Set(names)] };
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return { kind: "unreadable", path, reason: String(error), ...(missing ? { missing } : {}) };
  }
}

/**
 * A managed repository may have no ci-gate: its workflow folder is there and holds no `ci-gate.yml`. That was read as a
 * failure on every pass. OBSERVED 2026-12-27: 3,549 rows in twelve hours on three daemons, all of them this normal state.
 * A checkout with no workflow folder at all stays unreadable, because nothing there says what the repository requires.
 */
const hasNoCiGate = (result: { missing?: true }, root: string): boolean =>
  result.missing === true && existsSync(join(root, ".github", "workflows"));

const readWorkflowFile: CiGateWorkflowReader = (path) => readFileSync(path, "utf8");

export type CiGateRequiredRead =
  | { kind: "names"; names: string[] }
  | { kind: "unreadable"; repository: string; path: string; reason: string };

export function readCiGateRequiredContract(
  source: CiGateRequiredSource,
  read: CiGateWorkflowReader = readWorkflowFile,
): CiGateRequiredRead {
  const result = readRequiredWorkflow(source.checkoutRoot, read);
  if (result.kind === "names") return result;
  return source.isSelf || hasNoCiGate(result, source.checkoutRoot) ? { kind: "names", names: [] }
    : { kind: "unreadable", path: result.path, reason: result.reason, repository: source.repository };
}

export function readCiGateRequiredNames(
  source: CiGateRequiredSource,
  log: (step: string, fields: Record<string, unknown>) => void,
): string[] {
  const result = readCiGateRequiredContract(source);
  if (result.kind === "names") return result.names;
  log("ci_gate.required_unreadable", { repository: result.repository, path: result.path, reason: result.reason });
  return [];
}

/** W1-T10818: `gates` are the jobs ci.yml keeps as `if: false` while another job's last step posts their results. */
export type PostedGatesRead =
  | { kind: "gates"; gates: string[] }
  | { kind: "none" }
  | { kind: "unreadable"; repository: string; path: string; reason: string };

interface CiWorkflowJob { name?: string; if?: unknown; steps?: { id?: string; run?: string }[] }

/** Parsing ci.yml costs tens of milliseconds, so one file's result is kept until its text changes. */
const parsedPostedGates = new Map<string, { text: string; gates: string[] }>();

function postedGatesIn(text: string): string[] {
  const workflow = parse(text) as { jobs?: Record<string, CiWorkflowJob> } | null;
  const jobs = Object.entries(workflow?.jobs ?? {}).map(([key, job]) => ({ ...job, name: job.name ?? key }));
  for (const job of jobs) {
    const report = job.steps?.find((step) => step.id === "report-gates")?.run;
    if (report === undefined) continue;
    const posted = new Set([...report.matchAll(/^\s*report\s+"([^"]+)"/gm)].map((call) => call[1]));
    return jobs.filter((stub) => stub.if === false && posted.has(stub.name)).map((stub) => stub.name);
  }
  return [];
}

/** `none`: a managed repository that posts no gates. Core does post them, so finding none there is `unreadable`. */
export function readPostedGatesContract(
  source: CiGateRequiredSource,
  read: CiGateWorkflowReader = readWorkflowFile,
): PostedGatesRead {
  const path = join(source.checkoutRoot, ".github", "workflows", "ci.yml");
  const unreadable = (reason: string): PostedGatesRead => ({ kind: "unreadable", repository: source.repository, path, reason });
  try {
    const text = read(path);
    const held = parsedPostedGates.get(path);
    const gates = held?.text === text ? held.gates : postedGatesIn(text);
    parsedPostedGates.set(path, { text, gates });
    if (gates.length > 0) return { kind: "gates", gates };
    return source.isSelf ? unreadable("no `if: false` job is posted by a report-gates step") : { kind: "none" };
  } catch (error) {
    if (!source.isSelf && (error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    return unreadable(String(error));
  }
}

/** No gates leaves every name read as it was before W1-T10818; an unread contract also writes one row. */
export function readPostedGates(
  source: CiGateRequiredSource,
  log: (step: string, fields: Record<string, unknown>) => void,
): string[] {
  const result = readPostedGatesContract(source);
  if (result.kind === "unreadable") {
    log("ci_gate.required_unreadable", { repository: result.repository, path: result.path, reason: result.reason });
  }
  return result.kind === "gates" ? result.gates : [];
}

/** Compatibility for the already repository-aware dependency and daemon main-health readers. */
export function readCiGateRequiredChecks(root: string, read: CiGateWorkflowReader = readWorkflowFile): string[] {
  const result = readRequiredWorkflow(root, read);
  return result.kind === "names" ? result.names : [];
}
