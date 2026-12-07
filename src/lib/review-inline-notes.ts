/**
 * lib/review-inline-notes.ts (W1-T15992): a review's polish findings reach the author as notes, never as a FAIL.
 *
 * Craig ruled on 2026-12-03 that reviewers note inline fixes and follow-up work and never stick a pull request on a
 * nit (R2). W1-T15991 tells the reviewer to emit polish as a low- or medium-severity REVIEW_FINDING with its remedy on
 * a PASS. Those receipts were telemetry only. This module turns each verified one, anchored on a changed line, into a
 * note:
 *
 * - where the task's reasons may be published (any catalog but "ops", the same line {@link catalogReviewPoster}
 *   draws), as one non-blocking COMMENT review with one inline comment per note on the anchored line, each carrying a
 *   hidden marker so a later round never posts the same note twice; on a repo whose main requires every conversation
 *   resolved, the same review lists them in its body instead, so no note can block the merge (W1-T16317); and
 * - never for an ops-catalog task, whose review text stays off the public PR (W1-T12207): its notes stay in the
 *   private review.finding rows the review already records, and are never filed, since a filed entry can land in the
 *   public repository.
 *
 * It never reads or writes a verdict: the review command calls it after the status posts, and its failure is a row.
 */
import type { ReviewFinding } from "./review-findings.js";

/** The severities a note carries. A "high" finding is a defect the verdict judged, never a note. */
const NOTE_SEVERITIES: ReadonlySet<string> = new Set(["low", "medium"]);

/** The opening of every inline note's hidden marker. */
export const INLINE_NOTE_MARKER_PREFIX = "<!-- rmd-review-note:";

/** The hidden marker one inline note carries: the finding's round-independent lineage key. */
export function inlineNoteMarker(lineageKey: string): string {
  return `${INLINE_NOTE_MARKER_PREFIX}${lineageKey} -->`;
}

/** The findings that are notes: verified, anchored on a changed line, low or medium, on a criterion that is judged. */
export function reviewNoteFindings(findings: readonly ReviewFinding[], holdout: (criterion: number) => boolean): ReviewFinding[] {
  return findings.filter((f) => f.anchor.status === "verified" && f.anchor.kind === "changed" &&
    NOTE_SEVERITIES.has(f.severity) && !holdout(f.criterion));
}

/** One inline comment's text: the marker, then what the reviewer saw and its fix. */
export function inlineNoteBody(f: Pick<ReviewFinding, "lineageKey" | "category" | "mechanism" | "remedy">): string {
  return [inlineNoteMarker(f.lineageKey), `**Review note (not blocking, ${f.category}):** ${f.mechanism}`,
    ...(f.remedy === null ? [] : ["", `Suggested fix: ${f.remedy}`])].join("\n");
}

/** A review comment already on the PR: its body, file and the line GitHub tracks it at on the current diff (null once
 *  the code under it changed, which GitHub calls outdated). */
export interface StandingReviewComment { body: string; path: string | null; line: number | null }

/** The GitHub calls the poster makes. `existingComments` lists the PR's review comments; `postReview` submits one
 *  COMMENT review with its inline comments at `commitSha`. Each throws on a failure. W1-T16317: where
 *  `conversationResolutionRequired` answers true (or throws), the notes go in the review body, and
 *  `existingReviewBodies` lists the PR's review bodies so a later round never reposts one. Without the two (an older
 *  caller), every note stays inline. */
export interface InlineNotePorts {
  existingComments: () => Promise<StandingReviewComment[]>;
  postReview: (review: { commitSha: string; body: string; comments: Array<{ path: string; line: number; side: "RIGHT"; body: string }> }) => Promise<void>;
  conversationResolutionRequired?: () => Promise<boolean>;
  existingReviewBodies?: () => Promise<string[]>;
}

/** Where a round's notes went: line comments, or the review body of a repo whose main requires every conversation
 *  resolved (W1-T16317), with the reason for the choice. */
export interface InlineNoteResult { posted: string[]; already: string[]; where?: "inline" | "review-body"; reason?: string }

/** W1-T16317: one note as a review-body list item. The `path:line` tag and the marker open it together, so a later
 *  round finds this exact note by {@link bodyNoteKey}. */
export function bodyNoteItem(f: Pick<ReviewFinding, "lineageKey" | "category" | "mechanism" | "remedy" | "anchor">): string {
  return [`- ${bodyNoteKey(f)} **Review note (not blocking, ${f.category}):** ${f.mechanism}`,
    ...(f.remedy === null ? [] : [`  Suggested fix: ${f.remedy}`])].join("\n");
}

/** The prefix that identifies one body note: its anchor and its lineage marker. */
export function bodyNoteKey(f: Pick<ReviewFinding, "lineageKey" | "anchor">): string {
  return `\`${f.anchor.path}:${f.anchor.line}\` ${inlineNoteMarker(f.lineageKey)}`;
}

const noteSummary = (n: number) => `Review notes: ${n} non-blocking suggestion${n === 1 ? "" : "s"} from the reviewer. They do not change the verdict.`;

/** W1-T16317: whether this PR's notes go in the review body. A line comment opens a conversation, and on a repo whose
 *  main requires every conversation resolved an unresolved note blocks the merge (wreckterra #63, 2026-12-07). Craig's
 *  2026-12-03 ruling is that a note never makes a PR stuck, so an unreadable answer also sends them to the body. */
async function notesPlacement(ports: InlineNotePorts): Promise<{ where: "inline" | "review-body"; reason: string } | undefined> {
  if (ports.conversationResolutionRequired === undefined) return undefined;
  try {
    return (await ports.conversationResolutionRequired())
      ? { where: "review-body", reason: "main requires every conversation resolved, and a line note would block the merge" }
      : { where: "inline", reason: "main does not require conversations resolved" };
  } catch (error) {
    return { where: "review-body", reason: `branch protection unreadable, so a line note could block the merge: ${String((error as Error)?.message ?? error)}` };
  }
}

/**
 * Post the notes not already on the PR, all in one COMMENT review. Nothing new posts nothing. A note is already posted
 * when a standing comment carries its marker at the same file and the line GitHub now tracks that comment at: GitHub
 * moves a comment with its line across heads, so a shifted line still matches, and two notes on identical lines (one
 * lineage key, since the key leaves the line out) stay distinct by their lines.
 */
export async function postInlineNotes(headSha: string, notes: readonly ReviewFinding[], ports: InlineNotePorts): Promise<InlineNoteResult> {
  const result: InlineNoteResult = { posted: [], already: [] };
  if (notes.length === 0) return result;
  const placement = await notesPlacement(ports);
  if (placement?.where === "review-body") return postBodyNotes(headSha, notes, ports, placement.reason);
  if (placement !== undefined) Object.assign(result, placement);
  const standing = await ports.existingComments();
  const at = (f: ReviewFinding, c: { body: string; path: string | null; line: number | null }) =>
    c.body.includes(inlineNoteMarker(f.lineageKey)) && c.path === f.anchor.path && c.line === f.anchor.line;
  const fresh: ReviewFinding[] = [];
  for (const note of notes) {
    const sameAnchor = (f: ReviewFinding) => f.lineageKey === note.lineageKey && f.anchor.path === note.anchor.path &&
      f.anchor.line === note.anchor.line;
    if (standing.some((c) => at(note, c)) || fresh.some(sameAnchor)) result.already.push(note.lineageKey);
    else fresh.push(note);
  }
  if (fresh.length === 0) return result;
  await ports.postReview({ commitSha: headSha,
    body: noteSummary(fresh.length),
    comments: fresh.map((f) => ({ path: f.anchor.path, line: f.anchor.line, side: "RIGHT" as const, body: inlineNoteBody(f) })) });
  result.posted.push(...fresh.map((f) => f.lineageKey));
  return result;
}

/** W1-T16317: the notes as one COMMENT review whose body lists them, with no line comment, so no conversation opens. */
async function postBodyNotes(headSha: string, notes: readonly ReviewFinding[], ports: InlineNotePorts, reason: string): Promise<InlineNoteResult> {
  const result: InlineNoteResult = { posted: [], already: [], where: "review-body", reason };
  const bodies = ports.existingReviewBodies === undefined ? [] : await ports.existingReviewBodies();
  const fresh: ReviewFinding[] = [];
  for (const note of notes) {
    const key = bodyNoteKey(note);
    if (bodies.some((b) => b.includes(key)) || fresh.some((f) => bodyNoteKey(f) === key)) result.already.push(note.lineageKey);
    else fresh.push(note);
  }
  if (fresh.length === 0) return result;
  await ports.postReview({ commitSha: headSha, body: [noteSummary(fresh.length), "", ...fresh.map(bodyNoteItem)].join("\n"), comments: [] });
  result.posted.push(...fresh.map((f) => f.lineageKey));
  return result;
}

/** The live GitHub calls, over `gh api`. `api(args, body)` sends `body` as the JSON request body when given. */
export function liveInlineNotePorts(owner: string, repo: string, prNumber: number,
  api: (args: string[], body?: unknown) => Promise<unknown>): InlineNotePorts {
  const base = `repos/${owner}/${repo}/pulls/${prNumber}`;
  return {
    existingComments: async () => {
      const comments: StandingReviewComment[] = [];
      for (let page = 1; ; page++) {
        const rows = await api(["api", `${base}/comments?per_page=100&page=${page}`]);
        if (!Array.isArray(rows)) throw new Error("review comments are unreadable");
        for (const row of rows as Array<{ body?: unknown; path?: unknown; line?: unknown }>) {
          if (typeof row?.body !== "string") continue;
          comments.push({ body: row.body, path: typeof row.path === "string" ? row.path : null,
            line: typeof row.line === "number" ? row.line : null });
        }
        if (rows.length < 100) return comments;
      }
    },
    postReview: async ({ commitSha, body, comments }) => {
      await api(["api", "--method", "POST", `${base}/reviews`, "--input", "-"], { commit_id: commitSha, body, event: "COMMENT", comments });
    },
    conversationResolutionRequired: async () => {
      const pr = await api(["api", base]) as { base?: { ref?: unknown } } | null;
      const ref = pr?.base?.ref;
      if (typeof ref !== "string" || ref === "") throw new Error("the pull request's base branch is unreadable");
      let protection: unknown;
      try {
        protection = await api(["api", `repos/${owner}/${repo}/branches/${encodeURIComponent(ref)}/protection`]);
      } catch (error) {
        // An unprotected branch answers 404 "Branch not protected": no rule, so notes stay inline. Any other failure throws.
        if (/Branch not protected/i.test(String((error as Error)?.message ?? error))) return false;
        throw error;
      }
      return (protection as { required_conversation_resolution?: { enabled?: unknown } } | null)?.required_conversation_resolution?.enabled === true;
    },
    existingReviewBodies: async () => {
      const bodies: string[] = [];
      for (let page = 1; ; page++) {
        const rows = await api(["api", `${base}/reviews?per_page=100&page=${page}`]);
        if (!Array.isArray(rows)) throw new Error("reviews are unreadable");
        for (const row of rows as Array<{ body?: unknown }>) if (typeof row?.body === "string") bodies.push(row.body);
        if (rows.length < 100) return bodies;
      }
    },
  };
}
