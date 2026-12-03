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
 *   hidden marker so a later round never posts the same note twice;
 * - for an ops-catalog task, whose review text stays off the public PR (W1-T12207), as a follow-up clause filed through
 *   the W1-T15491 filer into the private plan.
 *
 * It never reads or writes a verdict: the review command calls it after the status posts, and its failure is a row.
 */
import type { ReviewFinding } from "./review-findings.js";
import type { ReviewFollowUp } from "./review.js";

/** The severities a note carries. A "high" finding is a defect the verdict judged, never a note. */
const NOTE_SEVERITIES: ReadonlySet<string> = new Set(["low", "medium"]);

/** The hidden marker one inline note carries: its round-independent key ({@link inlineNoteKeys}). */
export function inlineNoteMarker(lineageKey: string): string {
  return `<!-- rmd-review-note:${lineageKey} -->`;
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

/** One note as a follow-up clause for the private filer. */
export function noteFollowUp(f: ReviewFinding): ReviewFollowUp {
  return { criterion: f.criterion, source: "follow-up-line",
    clause: `note at ${f.anchor.path}:${f.anchor.line} (${f.category}): ${f.mechanism}${f.remedy === null ? "" : ` Fix: ${f.remedy}`}` };
}

/** The GitHub calls the poster makes. `existingBodies` lists the PR's review-comment bodies; `postReview` submits one
 *  COMMENT review with its inline comments at `commitSha`. Each throws on a failure. */
export interface InlineNotePorts {
  existingBodies: () => Promise<string[]>;
  postReview: (review: { commitSha: string; body: string; comments: Array<{ path: string; line: number; side: "RIGHT"; body: string }> }) => Promise<void>;
}

export interface InlineNoteResult { posted: string[]; already: string[] }

/**
 * Each note's marker key. A lineage key leaves the line number out so it survives a line shift between rounds, which
 * also gives two findings on identical added lines one key. The key is the lineage key and the note's rank among the
 * notes sharing it, by line: distinct anchors keep distinct markers, and a shift that keeps their order keeps the keys.
 */
export function inlineNoteKeys(notes: readonly ReviewFinding[]): string[] {
  const lines = new Map<string, number[]>();
  for (const f of notes) {
    const seen = lines.get(f.lineageKey) ?? [];
    if (!seen.includes(f.anchor.line)) seen.push(f.anchor.line);
    lines.set(f.lineageKey, seen);
  }
  for (const seen of lines.values()) seen.sort((a, b) => a - b);
  return notes.map((f) => `${f.lineageKey}:${lines.get(f.lineageKey)!.indexOf(f.anchor.line)}`);
}

/** Post the notes not already on the PR, all in one COMMENT review. Nothing new posts nothing. */
export async function postInlineNotes(headSha: string, notes: readonly ReviewFinding[], ports: InlineNotePorts): Promise<InlineNoteResult> {
  const result: InlineNoteResult = { posted: [], already: [] };
  if (notes.length === 0) return result;
  const bodies = await ports.existingBodies();
  const keys = inlineNoteKeys(notes);
  const fresh: Array<{ note: ReviewFinding; key: string }> = [];
  notes.forEach((note, i) => {
    const key = keys[i]!;
    if (bodies.some((b) => b.includes(inlineNoteMarker(key))) || fresh.some((f) => f.key === key)) result.already.push(key);
    else fresh.push({ note, key });
  });
  if (fresh.length === 0) return result;
  await ports.postReview({ commitSha: headSha,
    body: `Review notes: ${fresh.length} non-blocking suggestion${fresh.length === 1 ? "" : "s"} from the reviewer. They do not change the verdict.`,
    comments: fresh.map(({ note, key }) => ({ path: note.anchor.path, line: note.anchor.line, side: "RIGHT" as const,
      body: inlineNoteBody({ ...note, lineageKey: key }) })) });
  result.posted.push(...fresh.map((f) => f.key));
  return result;
}

/** The live GitHub calls, over `gh api`. `api(args, body)` sends `body` as the JSON request body when given. */
export function liveInlineNotePorts(owner: string, repo: string, prNumber: number,
  api: (args: string[], body?: unknown) => Promise<unknown>): InlineNotePorts {
  const base = `repos/${owner}/${repo}/pulls/${prNumber}`;
  return {
    existingBodies: async () => {
      const bodies: string[] = [];
      for (let page = 1; ; page++) {
        const rows = await api(["api", `${base}/comments?per_page=100&page=${page}`]);
        if (!Array.isArray(rows)) throw new Error("review comments are unreadable");
        for (const row of rows as Array<{ body?: unknown }>) if (typeof row?.body === "string") bodies.push(row.body);
        if (rows.length < 100) return bodies;
      }
    },
    postReview: async ({ commitSha, body, comments }) => {
      await api(["api", "--method", "POST", `${base}/reviews`, "--input", "-"], { commit_id: commitSha, body, event: "COMMENT", comments });
    },
  };
}
