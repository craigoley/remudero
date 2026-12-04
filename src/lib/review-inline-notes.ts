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
 *   hidden marker so a later round never posts the same note twice; and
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
 *  COMMENT review with its inline comments at `commitSha`. Each throws on a failure. */
export interface InlineNotePorts {
  existingComments: () => Promise<StandingReviewComment[]>;
  postReview: (review: { commitSha: string; body: string; comments: Array<{ path: string; line: number; side: "RIGHT"; body: string }> }) => Promise<void>;
}

export interface InlineNoteResult { posted: string[]; already: string[] }

/**
 * Post the notes not already on the PR, all in one COMMENT review. Nothing new posts nothing. A note is already posted
 * when a standing comment carries its marker at the same file and the line GitHub now tracks that comment at: GitHub
 * moves a comment with its line across heads, so a shifted line still matches, and two notes on identical lines (one
 * lineage key, since the key leaves the line out) stay distinct by their lines.
 */
export async function postInlineNotes(headSha: string, notes: readonly ReviewFinding[], ports: InlineNotePorts): Promise<InlineNoteResult> {
  const result: InlineNoteResult = { posted: [], already: [] };
  if (notes.length === 0) return result;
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
    body: `Review notes: ${fresh.length} non-blocking suggestion${fresh.length === 1 ? "" : "s"} from the reviewer. They do not change the verdict.`,
    comments: fresh.map((f) => ({ path: f.anchor.path, line: f.anchor.line, side: "RIGHT" as const, body: inlineNoteBody(f) })) });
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
  };
}
