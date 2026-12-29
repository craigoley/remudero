import { execFileSync } from "node:child_process";
import type { Proposal } from "./inbox.js";
import type { Task } from "./plan.js";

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
}

/** The repository work reader used to follow up on saved improvements. */
export interface OpportunityIntakePorts {
  repo: string;
  readWork: () => OpportunityWork;
  dispose?: () => void | Promise<void>;
}

export function opportunityKey(candidate: Pick<OpportunityCandidate, "repo" | "key">): string {
  return `${candidate.repo}/${candidate.key}`;
}

/** The [owner, name] of a checkout's origin remote, or null when it is not a GitHub remote. */
function githubRepoOfCheckout(root: string): [string, string] | null {
  const remote = execFileSync("git", ["-C", root, "remote", "get-url", "origin"], { encoding: "utf8" }).trim();
  const matched = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(remote);
  return matched ? [matched[1]!, matched[2]!] : null;
}

/** "owner/name" for a checkout, or undefined when its GitHub origin cannot be determined. */
export function githubRepoSlugOfCheckout(root: string): string | undefined {
  try {
    const matched = githubRepoOfCheckout(root);
    return matched ? `${matched[0]}/${matched[1]}` : undefined;
  } catch (error) {
    void error; // no origin remote: the identity is unknown, and unknown is never guessed
    return undefined;
  }
}
