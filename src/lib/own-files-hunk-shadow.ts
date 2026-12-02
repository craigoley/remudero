/**
 * W1-T9536's own-files guard refreshes a behind PR whenever main changed one of its files since the
 * merge base, and the refresh voids a review that already passed. On 2026-12-01 #21353 passed at
 * 7f24531 and was refreshed two minutes later because #21419 changed another part of src/run-task.ts.
 *
 * W1-T15577 — this module is the SHADOW of a narrower rule: keep the pass when, in every file both sides changed,
 * main's hunks neither overlap nor sit within {@link ADJACENT_LINES} of the PR's hunks. It decides
 * nothing. The arm step records its verdict on the refresh row, and {@link ownFilesHunkShadowReport}
 * pairs each verdict with the review the refresh forced, which is the evidence enforcement waits for.
 */
/** Git's default diff context. A main hunk this close to a PR hunk changed the context the PR's
 *  checks ran against, so it counts as touching. */
export const ADJACENT_LINES = 3;

export type OwnFilesHunkShadow =
  | { verdict: "keep"; files: string[] }
  | { verdict: "refresh"; why: string; files: string[] };

type Range = [number, number];

interface CompareFile {
  filename: string;
  status?: string;
  patch?: string;
  previous_filename?: string;
}

/** The merge-base ("old") side line ranges of a unified diff's hunks, context lines included; an
 *  insertion touches the two lines around it. `undefined` when a hunk header does not parse. */
export function oldSideRanges(patch: string): Range[] | undefined {
  const ranges: Range[] = [];
  for (const line of patch.split("\n")) {
    if (!line.startsWith("@@")) continue;
    const m = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
    if (!m) return undefined;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    ranges.push(count === 0 ? [start, start + 1] : [start, start + count - 1]);
  }
  return ranges.length > 0 ? ranges : undefined;
}

function touches(a: readonly Range[], b: readonly Range[]): boolean {
  return a.some(([s1, e1]) => b.some(([s2, e2]) => s2 <= e1 + ADJACENT_LINES && s1 <= e2 + ADJACENT_LINES));
}

function compareFileList(compare: unknown): CompareFile[] | undefined {
  const files = (compare as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files)) return undefined;
  return files.filter((f): f is CompareFile => typeof (f as { filename?: unknown })?.filename === "string");
}

/**
 * The narrower rule's verdict from the two compares W1-T9536 already reads: the PR's
 * (`<base>...<head>`) and main's since the merge base. Both diffs' old sides are merge-base lines, so
 * their hunks compare directly. Anything the rule cannot read refreshes, as the guard does today: a
 * missing or truncated list, a missing patch (binary or too large), a rename, a removal, or a
 * refresh-relevant path main changed that the PR does not touch.
 */
export function judgeOwnFilesHunks(
  prCompare: unknown,
  mainCompare: unknown,
  truncatedAt: number,
  refreshRelevant: (path: string) => boolean,
): OwnFilesHunkShadow {
  const pr = compareFileList(prCompare);
  const main = compareFileList(mainCompare);
  if (pr === undefined || main === undefined) return { verdict: "refresh", why: "a compare file list is unread", files: [] };
  if (pr.length >= truncatedAt || main.length >= truncatedAt) return { verdict: "refresh", why: "a compare file list may be truncated", files: [] };
  const prByName = new Map(pr.map((f) => [f.filename, f]));
  const prNames = new Set(pr.flatMap((f) => [f.filename, ...(f.previous_filename ? [f.previous_filename] : [])]));
  const relevant = main.filter((f) => !prNames.has(f.filename) && refreshRelevant(f.filename)).map((f) => f.filename);
  if (relevant.length > 0) return { verdict: "refresh", why: "main changed a refresh-relevant path", files: relevant };
  const shared = main.filter((f) => prNames.has(f.filename) || (f.previous_filename !== undefined && prNames.has(f.previous_filename)));
  for (const m of shared) {
    const p = prByName.get(m.filename);
    if (p === undefined || m.previous_filename !== undefined || p.previous_filename !== undefined ||
        m.status === "renamed" || p.status === "renamed") {
      return { verdict: "refresh", why: "a shared file was renamed", files: [m.filename] };
    }
    if (m.status !== "modified" || p.status !== "modified") {
      const status = m.status !== "modified" ? m.status : p.status;
      return { verdict: "refresh", why: status === undefined ? "a shared file's status is unread" : `a shared file was ${status} rather than modified`, files: [m.filename] };
    }
    const mainRanges = m.patch === undefined ? undefined : oldSideRanges(m.patch);
    const prRanges = p.patch === undefined ? undefined : oldSideRanges(p.patch);
    if (mainRanges === undefined || prRanges === undefined) return { verdict: "refresh", why: "a shared file has no readable patch", files: [m.filename] };
    if (touches(mainRanges, prRanges)) return { verdict: "refresh", why: "main's hunks touch the PR's lines", files: [m.filename] };
  }
  return { verdict: "keep", files: shared.map((f) => f.filename) };
}

export interface OwnFilesHunkShadowPair {
  prUrl: string;
  priorHead: string;
  verdict: "keep" | "refresh";
  /** The first review posted on a later head of the PR, or `pending` while none is. */
  reReview: "success" | "failure" | "pending";
  reviewedHead?: string;
}

/**
 * Each W1-T9536 refresh row carrying a shadow verdict, beside the review it forced: the first
 * `review.posted` for the same PR, on another head, after the refresh. Enforcement waits until no
 * `keep` row pairs with a `failure`.
 */
export function ownFilesHunkShadowReport(lines: ReadonlyArray<Record<string, unknown>>): {
  pairs: OwnFilesHunkShadowPair[];
  keptThenFailed: number;
} {
  const pairs: OwnFilesHunkShadowPair[] = [];
  lines.forEach((row, at) => {
    const shadow = row.own_files_hunk_shadow as { verdict?: unknown } | undefined;
    if (row.step !== "automerge.direct_merge_updated" || row.reason !== "main_changed_own_files") return;
    if (shadow?.verdict !== "keep" && shadow?.verdict !== "refresh") return;
    if (typeof row.pr_url !== "string" || typeof row.prior_head_sha !== "string") return;
    const review = lines.slice(at + 1).find((l) =>
      l.step === "review.posted" && l.pr_url === row.pr_url && typeof l.head_sha === "string" && l.head_sha !== row.prior_head_sha &&
      (l.state === "success" || l.state === "failure"));
    pairs.push({
      prUrl: row.pr_url,
      priorHead: row.prior_head_sha,
      verdict: shadow.verdict,
      reReview: review === undefined ? "pending" : (review.state as "success" | "failure"),
      ...(review !== undefined ? { reviewedHead: review.head_sha as string } : {}),
    });
  });
  return { pairs, keptThenFailed: pairs.filter((p) => p.verdict === "keep" && p.reReview === "failure").length };
}
