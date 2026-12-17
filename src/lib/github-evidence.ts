// src/lib/github-evidence.ts — a report task gets the result of the pull request reads its record names.
//
// A worker may not run the GitHub CLI, so a recon whose record asks for a `gh pr list` result used to file a report
// without it and fail review. The harness runs two read forms itself, with a fixed field list and against the task's
// own repository only, and hands the worker the answers. Every other command in a record stays unrun.

import { systemClock, type Clock } from "./clock.js";
import { ghJsonAsync } from "./github-transport.js";
import { visibleCriteria } from "./plan.js";
import { citation } from "./provenance.js";
import { envelope, type BoundaryGenerator } from "./untrusted-envelope.js";

/** What every read asks for, whatever the record's own `--json` names: no body, comment or review text. */
export const GITHUB_EVIDENCE_FIELDS = [
  "number", "title", "state", "headRefName", "baseRefName", "createdAt", "closedAt", "mergedAt", "mergeCommit",
] as const;
/** BACKSTOP: a record names one or two; past this, the rest are reported as not run. */
export const GITHUB_EVIDENCE_MAX_READS = 10;
/** BACKSTOP on prompt size, at gh's own default; an answer of exactly this many rows is reported as possibly cut off. */
export const GITHUB_EVIDENCE_LIST_LIMIT = 30;

const REPORT_TYPES: readonly string[] = ["recon", "diagnose"];
const LIST_STATES: readonly string[] = ["open", "closed", "merged", "all"];
const REASON_MAX_CHARS = 300;
const COMMAND_MAX_CHARS = 200;
/** A `gh` command in backticks, or a bare `gh pr view <number>` / `gh pr list --flag …` in prose. */
export const GITHUB_EVIDENCE_COMMAND_RE = new RegExp(
  "`(gh [^`]+)`" +
  "|\\b(gh pr (?:view \\d+|list(?= -))(?: --?[A-Za-z][\\w-]*(?:[= ](?:\"[^\"]*\"|'[^']*'|[^\\s\"'`;)-][^\\s\"'`;)]*))?)*)");

export interface GithubEvidenceRead {
  /** The command as the record words it. */
  readonly command: string;
  /** The argv handed to `gh`, never a shell string. */
  readonly args: readonly string[];
  readonly number?: number;
  /** `--json` fields the record asked for that {@link GITHUB_EVIDENCE_FIELDS} does not fetch. */
  readonly unfetched: readonly string[];
}

export interface GithubEvidencePlan {
  readonly reads: readonly GithubEvidenceRead[];
  readonly notRun: readonly { readonly command: string; readonly reason: string }[];
}

interface EvidenceTask {
  id: string;
  type?: string;
  design?: string;
  acceptance?: readonly { claim: string; holdout?: boolean }[];
}

/** Split a command into words, or undefined when it uses anything only a shell could expand, join or redirect. */
function commandWords(command: string): string[] | undefined {
  const words: string[] = [];
  let rest = command.trim();
  while (rest !== "") {
    const word = /^(?:"[^"$`\\]*"|'[^']*'|[^\s"'`$|&;<>(){}\\])+/.exec(rest)?.[0];
    if (word === undefined) return undefined;
    words.push(word.replace(/"([^"]*)"|'([^']*)'/g, (_all, double?: string, single?: string) => double ?? single ?? ""));
    const after = rest.slice(word.length);
    if (after !== "" && !/^\s/.test(after)) return undefined;
    rest = after.trim();
  }
  return words;
}

/** Match one whole command against the two supported forms. A string is why it is not run. */
function parseRead(command: string, repo: string): GithubEvidenceRead | string {
  const words = commandWords(command);
  if (words === undefined) return "it needs a shell or holds a placeholder";
  const [, group, verb, ...rest] = words;
  if (group !== "pr" || (verb !== "view" && verb !== "list")) return "the harness runs only gh pr view and gh pr list";
  let number: number | undefined;
  if (verb === "view") {
    const first = rest.shift() ?? "";
    if (!/^[1-9]\d{0,8}$/.test(first)) return "it names no pull request number";
    number = Number(first);
  }
  const flags = new Map<string, string>();
  while (rest.length > 0) {
    const [name, ...inline] = rest.shift()!.split("=");
    const flag = ({ "-R": "--repo", "-s": "--state", "-S": "--search", "-L": "--limit", "-q": "--jq" } as Record<string, string>)[name!] ?? name!;
    const allowed = verb === "view" ? ["--repo", "--json", "--jq"] : ["--repo", "--json", "--jq", "--limit", "--state", "--search"];
    if (!allowed.includes(flag)) return `${JSON.stringify(flag)} is not supported`;
    const value = inline.length > 0 ? inline.join("=") : rest.shift();
    if (value === undefined || value === "") return `${flag} has no value`;
    flags.set(flag, value);
  }
  if ((flags.get("--repo") ?? repo).toLowerCase() !== repo.toLowerCase()) return "it names another repository";
  const unfetched = (flags.get("--json") ?? "").split(",").filter((f) => f !== "" && !(GITHUB_EVIDENCE_FIELDS as readonly string[]).includes(f));
  const json = ["--json", GITHUB_EVIDENCE_FIELDS.join(",")];
  if (number !== undefined) return { command, args: ["pr", "view", String(number), "--repo", repo, ...json], number, unfetched };
  const state = flags.get("--state") ?? "open";
  const search = flags.get("--search");
  if (!LIST_STATES.includes(state)) return `--state ${JSON.stringify(state)} is not supported`;
  if (search === undefined) return "gh pr list needs --search";
  // Two repository qualifiers widen a search instead of narrowing it, so one in the text could reach another repository.
  if (/\b(?:repo|org|user|owner):/i.test(search)) return "its search names a repository or owner";
  return { command, unfetched,
    args: ["pr", "list", "--repo", repo, "--state", state, `--search=${search}`, "--limit", String(GITHUB_EVIDENCE_LIST_LIMIT), ...json] };
}

/** The reads a recon or diagnose record names in its design and claims, each once, and the commands left unrun. */
export function planGithubEvidence(task: EvidenceTask, repo: string): GithubEvidencePlan {
  const reads = new Map<string, GithubEvidenceRead>();
  const notRun = new Map<string, string>();
  if (!REPORT_TYPES.includes(task.type ?? "")) return { reads: [], notRun: [] };
  // A holdout claim is kept from the worker, so a command in one is neither run nor shown.
  const texts = [task.design ?? "", ...visibleCriteria([...(task.acceptance ?? [])]).map((criterion) => criterion.claim)];
  for (const match of texts.flatMap((text) => [...text.replace(/\s+/g, " ").matchAll(new RegExp(GITHUB_EVIDENCE_COMMAND_RE, "g"))])) {
    const command = (match[1] ?? match[2]!.replace(/[.,:]+$/, "")).trim();
    if (/^gh(?: pr)?(?: view| list)?$/.test(command)) continue; // a mention, not a command
    const read = parseRead(command, repo);
    if (typeof read === "string") notRun.set(command, read);
    else if (reads.has(read.args.join("\0"))) continue;
    else if (reads.size >= GITHUB_EVIDENCE_MAX_READS) notRun.set(command, `the limit of ${GITHUB_EVIDENCE_MAX_READS} reads was reached`);
    else reads.set(read.args.join("\0"), read);
  }
  return { reads: [...reads.values()], notRun: [...notRun].map(([command, reason]) => ({ command, reason })) };
}

/** Keep only the fixed fields, and refuse an answer that lacks one: a missing field is unread, not empty. */
function evidenceRow(value: unknown): Record<string, unknown> {
  const row = (value ?? {}) as Record<string, unknown>;
  const missing = GITHUB_EVIDENCE_FIELDS.filter((field) => row[field] === undefined);
  if (missing.length > 0) throw new Error(`the answer lacks ${missing.join(", ")}`);
  return Object.fromEntries(GITHUB_EVIDENCE_FIELDS.map((field) => [field, row[field]]));
}

function evidenceRows(read: GithubEvidenceRead, answer: unknown): Record<string, unknown>[] {
  if (read.number === undefined) {
    if (!Array.isArray(answer)) throw new Error("the answer is not a list");
    return answer.map(evidenceRow);
  }
  const row = evidenceRow(answer);
  if (row.number !== read.number) throw new Error("the answer is for another pull request");
  return [row];
}

const oneLine = (text: string, max: number): string => text.replace(/\s+/g, " ").trim().slice(0, max);
const shownArgs = (args: readonly string[]): string => `gh ${args.map((arg) => (/\s/.test(arg) ? `'${arg}'` : arg)).join(" ")}`;

/** The prompt block for the pull request reads a task's record names, "" for a task that names none. One
 *  `github_evidence.staged` or `github_evidence.unavailable` row says how many were answered. Never throws. */
export async function prepareGithubEvidenceBlock(
  task: EvidenceTask,
  context: { repo: string; read?: (args: string[]) => Promise<unknown>; clock?: Clock; boundary?: BoundaryGenerator },
  log: (step: string, fields: Record<string, unknown>) => void,
): Promise<string> {
  const { reads, notRun } = planGithubEvidence(task, context.repo);
  if (reads.length === 0) return "";
  const readJson = context.read ?? ((args: string[]) => ghJsonAsync(args, undefined, undefined, { fresh: true }));
  const clock = context.clock ?? systemClock;
  const cite = citation(`plan#${task.id}`);
  const failures: string[] = [];
  const lines = [
    `- GITHUB EVIDENCE for ${task.id}: workers may not run gh, so the harness ran the pull request reads this record names, against ` +
      `${context.repo}. Cite the command, time and answer below as the result. Any other gh command in the record was not run: ` +
      `report what depends on it as unmeasured. ${cite}`,
  ];
  for (const read of reads) {
    const ran = `- \`${oneLine(read.command, COMMAND_MAX_CHARS)}\`: the harness ran \`${shownArgs(read.args)}\``;
    try {
      const rows = evidenceRows(read, await readJson([...read.args]));
      const cut = read.number === undefined && rows.length >= GITHUB_EVIDENCE_LIST_LIMIT ? ", the most one read returns, so there may be more" : "";
      const unfetched = read.unfetched.length === 0 ? ""
        : ` It did not fetch ${JSON.stringify(oneLine(read.unfetched.join(", "), COMMAND_MAX_CHARS))}: report that as unmeasured.`;
      lines.push(`${ran} at ${clock.iso()}. Pull requests returned: ${rows.length}${cut}.${unfetched} ${cite}`);
      // JSON escapes line breaks; the angle bracket is escaped too, so no title can close the envelope around it.
      if (rows.length > 0) {
        lines.push(...envelope(rows.map((row) => JSON.stringify(row).replace(/</g, "\\u003c")).join("\n"), "github-pr-comment", context.boundary)
          .split("\n").map((line) => `  ${line}`));
      }
    } catch (error) {
      const reason = oneLine(String((error as Error)?.message ?? error), REASON_MAX_CHARS);
      failures.push(reason);
      lines.push(`${ran} at ${clock.iso()} and it FAILED (${JSON.stringify(reason)}). This is not an empty result: report it as unmeasured, with this reason. ${cite}`);
    }
  }
  for (const { command, reason } of notRun) lines.push(`- NOT RUN: \`${oneLine(command, COMMAND_MAX_CHARS)}\` (${reason}). Report it as unmeasured. ${cite}`);
  log(failures.length === reads.length ? "github_evidence.unavailable" : "github_evidence.staged",
    { repo: context.repo, reads: reads.map((read) => shownArgs(read.args)), answered: reads.length - failures.length, failures, not_run: notRun.length });
  return lines.join("\n");
}
