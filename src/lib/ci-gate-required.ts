import { readFileSync } from "node:fs";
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

type WorkflowRead = { kind: "names"; names: string[] } | { kind: "unreadable"; path: string; reason: string };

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
    return { kind: "unreadable", path, reason: String(error) };
  }
}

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
  return source.isSelf ? { kind: "names", names: [] } : { ...result, repository: source.repository };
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

/** W1-T10818: the gates ci.yml keeps as `if: false` jobs, and the running job whose last step posts their results. */
export interface PostedGates {
  postedBy: string;
  gates: string[];
}

export type PostedGatesRead =
  | ({ kind: "gates" } & PostedGates)
  | { kind: "none" }
  | { kind: "unreadable"; repository: string; path: string; reason: string };

interface CiWorkflowJob { name?: string; if?: unknown; steps?: { id?: string; run?: string }[] }

/** Parsing ci.yml costs tens of milliseconds, so one file's result is kept until its text changes. */
const parsedPostedGates = new Map<string, { text: string; posted: PostedGates | undefined }>();

function postedGatesIn(text: string): PostedGates | undefined {
  const workflow = parse(text) as { jobs?: Record<string, CiWorkflowJob> } | null;
  const jobs = Object.entries(workflow?.jobs ?? {}).map(([key, job]) => ({ ...job, name: job.name ?? key }));
  for (const job of jobs) {
    const report = job.steps?.find((step) => step.id === "report-gates")?.run;
    if (report === undefined) continue;
    const posted = new Set([...report.matchAll(/^\s*report\s+"([^"]+)"/gm)].map((call) => call[1]));
    const gates = jobs.filter((stub) => stub.if === false && posted.has(stub.name)).map((stub) => stub.name);
    return gates.length > 0 ? { postedBy: job.name, gates } : undefined;
  }
  return undefined;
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
    const posted = held?.text === text ? held.posted : postedGatesIn(text);
    parsedPostedGates.set(path, { text, posted });
    if (posted !== undefined) return { kind: "gates", ...posted };
    return source.isSelf ? unreadable("no `if: false` job is posted by a report-gates step") : { kind: "none" };
  } catch (error) {
    if (!source.isSelf && (error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "none" };
    return unreadable(String(error));
  }
}

/** Undefined leaves every gate read as it was before W1-T10818; an unread contract also writes one row. */
export function readPostedGates(
  source: CiGateRequiredSource,
  log: (step: string, fields: Record<string, unknown>) => void,
): PostedGates | undefined {
  const result = readPostedGatesContract(source);
  if (result.kind === "unreadable") {
    log("ci_gate.required_unreadable", { repository: result.repository, path: result.path, reason: result.reason });
  }
  return result.kind === "gates" ? { postedBy: result.postedBy, gates: result.gates } : undefined;
}

/** Compatibility for the already repository-aware dependency and daemon main-health readers. */
export function readCiGateRequiredChecks(root: string, read: CiGateWorkflowReader = readWorkflowFile): string[] {
  const result = readRequiredWorkflow(root, read);
  return result.kind === "names" ? result.names : [];
}
