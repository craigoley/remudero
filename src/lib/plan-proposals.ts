import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { PlanError, readWholeFile } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { isDemonstrationProof, isDialectPrefixed, parseWhitelistedProof } from "./review.js";
import { hostWorktreeGit } from "./worktree-git.js";

export const PROPOSAL_STATUSES = ["open", "adopted", "refuted", "superseded"] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
const MASTER_PLAN_FILE = resolveRepoLayout("", () => undefined).masterPlan;
const PROPOSAL_DIRECTORY = "plan/proposals.d";

/** Proposal entries changed by a unified diff, excluding unchanged context and prose references. */
export function touchedProposalIds(diffText: string): Set<string> {
  const touched = new Set<string>();
  let masterPlan = false;
  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) masterPlan = false;
    const entry = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    const header = /^(?:--- a\/|\+\+\+ b\/)(.+)$/.exec(line);
    const paths = entry ? entry.slice(1) : header ? [header[1]] : [];
    for (const path of paths) {
      const record = /^plan\/proposals\.d\/(P[1-9][0-9]*)-[^/]+\.yaml$/.exec(path);
      if (record) touched.add(record[1]);
    }
    if (line.startsWith("+++ ")) {
      masterPlan = line === `+++ b/${MASTER_PLAN_FILE}`;
    } else if (masterPlan) {
      const bullet = /^\+- \*\*(P[1-9][0-9]*)\*\*/.exec(line);
      if (bullet) touched.add(bullet[1]);
    }
  }
  return touched;
}

export interface ProposalRecord {
  id: string;
  title: string;
  status: ProposalStatus;
  falsifier: string;
  rank?: number;
  source?: string;
}

/** Compare canonical bullets with records only for proposals touched by the current change. */
export function proposalParityViolations(
  masterPlan: string,
  records: readonly ProposalRecord[],
  recordFileNames: readonly string[],
  touched: ReadonlySet<string>,
): string[] {
  const violations: string[] = [];
  const byId = new Map(records.map((record) => [record.id, record]));
  const files = new Set(recordFileNames);
  for (const line of masterPlan.split(/\r?\n/)) {
    const bullet = /^- \*\*(P[1-9][0-9]*)\*\*\s+`([^`]+)`/.exec(line);
    if (!bullet || !touched.has(bullet[1]) || !PROPOSAL_STATUSES.includes(bullet[2] as ProposalStatus)) continue;
    const [, id, status] = bullet;
    const record = byId.get(id);
    if (record && status !== record.status) {
      violations.push(`${id}: ${MASTER_PLAN_FILE} status '${status}' differs from record status '${record.status}'`);
    }
    const citation = /(?:->|→)\s+`?plan\/proposals\.d\/([^/\s`]+\.yaml)(?=`|\s|$)/.exec(line);
    if (citation && !files.has(citation[1])) {
      violations.push(`${id}: ${MASTER_PLAN_FILE} cites missing record file plan/proposals.d/${citation[1]}`);
    }
  }
  return violations;
}

/** Check the exact tree that retro is about to publish. */
export function retroProposalParityRefusal(worktreePath: string, baseRef: string): string[] | undefined {
  try {
    const git = (args: string[]) => hostWorktreeGit(worktreePath, args, { maxBuffer: 1 << 26 });
    const head = git(["rev-parse", "--verify", "HEAD"]).trim();
    const diff = git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/",
      `${baseRef}...${head}`, "--", MASTER_PLAN_FILE, PROPOSAL_DIRECTORY]);
    const touched = touchedProposalIds(diff);
    if (touched.size === 0) return undefined;

    const masterPlan = git(["show", `${head}:${MASTER_PLAN_FILE}`]);
    const paths = git(["ls-tree", "-rz", "--name-only", head, "--", PROPOSAL_DIRECTORY]);
    const recordFileNames = paths.split("\0").map((path) => path.slice(PROPOSAL_DIRECTORY.length + 1))
      .filter((name) => name.endsWith(".yaml") && !name.includes("/")).sort();
    const records = parseProposalRecords(recordFileNames, PROPOSAL_DIRECTORY, (file) => git(["show", `${head}:${file}`]));
    const violations = proposalParityViolations(masterPlan, records, recordFileNames, touched);
    return violations.length > 0 ? violations : undefined;
  } catch (error) {
    const reason = `Cannot check committed proposal parity against ${baseRef}: ${String(error)}`;
    return [reason];
  }
}

export class ProposalRecordError extends PlanError {
  constructor(message: string) {
    super(message);
    this.name = "ProposalRecordError";
  }
}

function nonemptyString(value: unknown, field: string, file: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProposalRecordError(`${file}: ${field} must be a non-empty string`);
  }
  return value;
}

/** Load one proposal mapping per YAML file. An absent directory precedes the migration and is empty. */
export function loadProposalRecords(directory: string): ProposalRecord[] {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".yaml")).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new ProposalRecordError(`cannot list proposals (${directory}): ${String(error)}`);
  }

  return parseProposalRecords(names, directory, readWholeFile);
}

function parseProposalRecords(names: string[], directory: string, read: (file: string) => string): ProposalRecord[] {
  const records: ProposalRecord[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const file = join(directory, name);
    let raw: unknown;
    try {
      raw = parseYaml(read(file));
    } catch (error) {
      throw new ProposalRecordError(`${file}: cannot read or parse proposal: ${String(error)}`);
    }
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ProposalRecordError(`${file}: proposal must be a mapping`);
    }
    const value = raw as Record<string, unknown>;
    const id = nonemptyString(value.id, "id", file);
    if (!/^P[1-9][0-9]*$/.test(id)) throw new ProposalRecordError(`${file}: invalid proposal id '${id}' (expected P<N>)`);
    if (seen.has(id)) throw new ProposalRecordError(`${file}: duplicate proposal id '${id}'`);
    seen.add(id);
    const title = nonemptyString(value.title, "title", file);
    if (!PROPOSAL_STATUSES.includes(value.status as ProposalStatus)) {
      throw new ProposalRecordError(`${file}: invalid status '${String(value.status)}' (must be ${PROPOSAL_STATUSES.join("|")})`);
    }
    const falsifier = nonemptyString(value.falsifier, "falsifier", file);
    if (!isDialectPrefixed(falsifier) || isDemonstrationProof(falsifier) || parseWhitelistedProof(falsifier) === null) {
      throw new ProposalRecordError(`${file}: falsifier must be an executable unit test: or grep: proof`);
    }
    if (value.rank !== undefined && (!Number.isInteger(value.rank) || (value.rank as number) < 1)) {
      throw new ProposalRecordError(`${file}: rank must be a positive integer`);
    }
    if (value.source !== undefined) nonemptyString(value.source, "source", file);
    records.push({
      id, title, status: value.status as ProposalStatus, falsifier,
      ...(value.rank === undefined ? {} : { rank: value.rank as number }),
      ...(value.source === undefined ? {} : { source: value.source as string }),
    });
  }
  return records;
}
