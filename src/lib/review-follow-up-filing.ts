/**
 * lib/review-follow-up-filing.ts (W1-T15491): a review's follow-up findings become filed work.
 *
 * Craig ruled on 2026-12-01 that contrived edge-case findings outside a pull request's claim become filed follow-up
 * tasks instead of review FAILs (the likelihood bar, W1-T15490). A follow-up already reaches a
 * `review.follow_up_finding` row and the PR comment, but nothing turned it into work. This module stages ONE
 * machine-origin feedback entry per repository, pull request and criterion, the way the evidence-coverage gardener
 * files its dedup-keyed follow-ups: a new entry on first sight, and the added clause written into that entry while
 * triage has not touched it yet. Triage turns an entry into a task the usual way.
 *
 * It never reads or writes a verdict: the review command calls it after the status posts, and its failure is a row,
 * not a thrown error.
 */
import { existsSync } from "node:fs";
import { stringify as stringifyYaml } from "yaml";
import { feedbackEntryPath, feedbackEntryRepoPath, readFeedbackEntry, stageFeedbackCaptureAsync } from "./feedback.js";
import { landFeedbackStatusContent, readQueuedFeedbackRecords } from "./feedback-landing.js";
import type { ReviewFollowUp } from "./review.js";

/** One review's follow-ups and where they came from. */
export interface ReviewFollowUpFilingInput {
  owner: string;
  repo: string;
  prNumber: number;
  headSha: string;
  provider: string;
  model: string;
  followUps: ReadonlyArray<ReviewFollowUp>;
  privateRepository?: string;
}

/** An entry as the filer sees it: its text and its triage status. */
export interface FiledFollowUpEntry {
  raw: string;
  status: string;
}

/** The filer's seams. `read` answers the queued copy first, then the landed one; `stage` writes a new entry;
 *  `rewrite` replaces a still-new entry's text. Each throws on a failure. */
export interface ReviewFollowUpFilingPorts {
  read: (id: string) => FiledFollowUpEntry | undefined;
  stage: (id: string, raw: string, repository?: string | null) => Promise<void>;
  rewrite: (id: string, raw: string, repository?: string | null) => Promise<void>;
}

/** What one call did, per entry id. */
export interface ReviewFollowUpFilingResult {
  filed: string[];
  updated: string[];
  unchanged: string[];
  /** Entries triage has already moved past `new`: their text is left alone, and no second entry is filed. */
  triaged: string[];
}

const segment = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "unknown";

/** The stable dedup key, also the feedback entry's id: one per repository, pull request and criterion. */
export function reviewFollowUpEntryId(owner: string, repo: string, prNumber: number, criterion: number): string {
  return `review-follow-up-${segment(owner)}-${segment(repo)}-pr${prNumber}-c${criterion}`;
}

/** One clause's line in an entry: the head, the reviewer and the clause verbatim. */
export function reviewFollowUpLine(input: Pick<ReviewFollowUpFilingInput, "headSha" | "provider" | "model">, clause: string): string {
  return `- at ${input.headSha.slice(0, 12)} (${input.provider}/${input.model}): ${clause}`;
}

function header(input: ReviewFollowUpFilingInput, criterion: number): string {
  return `Review follow-up for ${input.owner}/${input.repo}#${input.prNumber} criterion ${criterion}. ` +
    `The reviewer found these outside the criterion's claim; they did not decide the verdict. ` +
    `Triage: file a task if one is worth fixing.`;
}

/** Stage or extend one entry per criterion that carries a follow-up. A review with none files nothing. */
export async function fileReviewFollowUps(input: ReviewFollowUpFilingInput, ports: ReviewFollowUpFilingPorts): Promise<ReviewFollowUpFilingResult> {
  const result: ReviewFollowUpFilingResult = { filed: [], updated: [], unchanged: [], triaged: [] };
  const byCriterion = new Map<number, string[]>();
  for (const f of input.followUps) {
    const clauses = byCriterion.get(f.criterion) ?? [];
    if (!clauses.includes(f.clause)) clauses.push(f.clause);
    byCriterion.set(f.criterion, clauses);
  }
  for (const [criterion, clauses] of [...byCriterion].sort(([a], [b]) => a - b)) {
    const id = reviewFollowUpEntryId(input.owner, input.repo, input.prNumber, criterion);
    const existing = ports.read(id);
    if (existing === undefined) {
      await ports.stage(id, [header(input, criterion), "", ...clauses.map((c) => reviewFollowUpLine(input, c))].join("\n"), input.privateRepository ?? null);
      result.filed.push(id);
      continue;
    }
    if (existing.status !== "new") { result.triaged.push(id); continue; }
    const fresh = clauses.filter((c) => !existing.raw.includes(`: ${c}`));
    if (fresh.length === 0) { result.unchanged.push(id); continue; }
    await ports.rewrite(id, [existing.raw.replace(/\n+$/, ""), ...fresh.map((c) => reviewFollowUpLine(input, c))].join("\n"), input.privateRepository ?? null);
    result.updated.push(id);
  }
  return result;
}

/** The live seams: entries in `root`'s plan/feedback, staged and rewritten through `stateRoot`'s landing queue. */
export function liveReviewFollowUpFilingPorts(root: string, stateRoot: string): ReviewFollowUpFilingPorts {
  const queuedEntry = (id: string) => readQueuedFeedbackRecords(stateRoot).get(feedbackEntryRepoPath(id));
  const checkoutEntry = (id: string) =>
    existsSync(feedbackEntryPath(root, id)) ? readFeedbackEntry(root, id) : undefined;
  return {
    read: (id) => {
      const entry = queuedEntry(id) ?? checkoutEntry(id);
      return entry === undefined ? undefined : { raw: String(entry.raw ?? ""), status: String(entry.status ?? "") };
    },
    stage: async (id, raw, repository) => {
      const staged = await stageFeedbackCaptureAsync(root, stateRoot, { raw, origin: "cli", id, reviewFollowUpRepository: repository });
      if (staged.error !== undefined) throw new Error(staged.error);
    },
    rewrite: async (id, raw, repository) => {
      const queued = queuedEntry(id);
      const entry = queued ?? checkoutEntry(id);
      if (entry === undefined) throw new Error(`feedback entry ${id} vanished before its follow-up was added`);
      const relPath = feedbackEntryRepoPath(id);
      if (entry.review_follow_up_repository === null && typeof repository === "string") {
        throw new Error("an ops clause cannot be added to a public review follow-up");
      }
      const binding = queued !== undefined || entry.review_follow_up_repository !== undefined || repository === undefined
        ? {} : { review_follow_up_repository: repository };
      const landed = landFeedbackStatusContent(root, relPath, stringifyYaml({ ...entry, ...binding, raw }), { stateRoot });
      if (!landed.landed && !(landed.queued ?? []).includes(relPath)) throw new Error(landed.error ?? `feedback landing did not queue ${id}`);
    },
  };
}
