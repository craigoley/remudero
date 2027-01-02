/**
 * W1-T15465 — each posted review's verbatim reasons are mirrored to the private ops repository, one file per pull
 * request head, on that repository's `review-reasons` branch.
 *
 * Public remudero-review evidence carries no reasons ("detailed evidence retained on host"), so every build thread
 * had to wait on a host session to read `review.posted` rows by hand. This mirror renders each new `review.posted`
 * row into `review-reasons/pr-<n>/<head>.md` holding ONLY the pull request, head, round, reviewer code sha, provider
 * and model, verdict state, what failed the review as a whole, how many findings its full review holds and where
 * (W1-T18044), per criterion its claim, met, proof_exec and the reviewer's verbatim reason, and the review's answer to
 * each earlier finding on the same code (W1-T18547), and commits the pending files to that one branch, a bounded
 * number per commit (W1-T15988).
 *
 * INVARIANT mirror-changes-nothing: the mirror never posts a status, comment or pull request, never writes any ref but
 * `refs/heads/review-reasons`, refuses a destination GitHub does not report private (checked before every push), and
 * never throws into its caller. With it off or failing, review, fix and merge behave exactly as without it.
 */
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Clock } from "./clock.js";
import { reviewFindingsRelPath } from "./feedback-landing.js";
import { earlierAnswersOfRow, type AnsweredFinding } from "./review-earlier-findings.js";
import { createIncrementalLedgerUnion, ledgerRowsFor } from "./ledger-union.js";
import { privateRecordsDestination, type EscalationRegistryRead } from "./plan-destination.js";

type Row = Record<string, unknown>;

/** The one branch the mirror writes. No other ref is ever written. */
export const REVIEW_REASONS_BRANCH = "review-reasons";
/** One row per mirrored review: the key that makes the mirror idempotent across passes and restarts. */
export const REVIEW_REASONS_MIRRORED_STEP = "review_reasons.mirrored";
/** One row per failed pass, naming the error; every pending review stays pending for the next pass. */
export const REVIEW_REASONS_MIRROR_FAILED_STEP = "review_reasons.mirror_failed";
/** The steps the mirror reads: the reviews it mirrors, and its own rows. */
export const REVIEW_REASONS_READ_STEPS = ["review.posted", REVIEW_REASONS_MIRRORED_STEP, REVIEW_REASONS_MIRROR_FAILED_STEP] as const;

/** Where one pull request head's reasons live on the branch: core's at the top, every other repository's in a folder of its name (W1-T18390). */
export function reviewReasonsPath(prNumber: number, headSha: string, repo = "remudero"): string {
  return `review-reasons/${repo.toLowerCase() === "remudero" ? "" : `${repo}/`}pr-${prNumber}/${headSha}.md`;
}

const pathOf = (r: MirroredReview): string => reviewReasonsPath(r.prNumber, r.headSha, r.prUrl.split("/").at(-3));

/** One criterion as the mirror records it: exactly these four fields. */
export interface MirroredCriterion {
  claim: string;
  met: boolean;
  proof_exec: string;
  reason: string;
}

/** One posted review as the mirror records it. `key` decides idempotency and is never written to the file. */
export interface MirroredReview {
  key: string;
  ts: string;
  prUrl: string;
  prNumber: number;
  headSha: string;
  round: number;
  reviewerCodeSha: string | null;
  provider: string | null;
  model: string | null;
  state: string;
  /** W1-T18044: what failed the review as a whole. A finding outside the criteria (a weakened test limit, a task id
   *  collision) leaves every criterion met, so without this the record names no reason. Absent on a pass. */
  failure?: { kind: string; reason: string };
  /** W1-T18044: how many findings the full review holds, and its page in this repository. Only a failed review of a task
   *  filed there has a page (`review_record_path` marks one). */
  findings?: { count: number; path: string };
  criteria: MirroredCriterion[];
  /** Absent for a review that was shown no earlier finding, so its record is unchanged. */
  earlierAnswers?: AnsweredFinding[];
}

const prNumberOf = (url: string): number | undefined => {
  const m = /\/pull\/([1-9][0-9]*)$/.exec(url);
  return m ? Number(m[1]) : undefined;
};

/** The idempotency key of one `review.posted` row: its review attempt id, else its run and time. */
export function reviewKeyOf(row: Row): string | undefined {
  if (typeof row.review_attempt_id === "string" && row.review_attempt_id !== "") return row.review_attempt_id;
  return typeof row.run_id === "string" && typeof row.ts === "string" ? `${row.run_id}@${row.ts}` : undefined;
}

function criteriaOf(verdict: unknown): MirroredCriterion[] {
  const list = verdict !== null && typeof verdict === "object" ? (verdict as Row).criteria : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((c: unknown) => {
    if (c === null || typeof c !== "object") return [];
    const { claim, met, proof_exec: proofExec, reason } = c as Row;
    return typeof claim === "string" && typeof met === "boolean"
      ? [{ claim, met, proof_exec: typeof proofExec === "string" ? proofExec : "", reason: typeof reason === "string" ? reason : "" }] : [];
  });
}

function findingsOf(row: Row): Pick<MirroredReview, "findings"> {
  const { finding_verified_count: verified, finding_unverified_count: unverified } = row;
  if (row.state !== "failure" || typeof row.review_record_path !== "string" || typeof verified !== "number" || typeof unverified !== "number") return {};
  return { findings: { count: verified + unverified, path: reviewFindingsRelPath(prNumberOf(String(row.pr_url))!, String(row.head_sha)) } };
}

/**
 * Every `review.posted` row as the mirror records it, with each pull request's round numbered from 1 in posting
 * order. A row with no pull request URL, head, time or key is no review the mirror can place, and is skipped.
 */
export function mirroredReviewsOf(rows: readonly Row[]): MirroredReview[] {
  const posted = rows.filter((r) => r.step === "review.posted" && typeof r.pr_url === "string" && typeof r.head_sha === "string" &&
    typeof r.ts === "string" && prNumberOf(r.pr_url) !== undefined && reviewKeyOf(r) !== undefined)
    .sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const rounds = new Map<string, number>();
  const seen = new Set<string>();
  const out: MirroredReview[] = [];
  for (const row of posted) {
    const key = reviewKeyOf(row)!;
    if (seen.has(key)) continue; // a replayed line is one review
    seen.add(key);
    const prUrl = String(row.pr_url);
    const round = (rounds.get(prUrl) ?? 0) + 1;
    rounds.set(prUrl, round);
    const earlierAnswers = earlierAnswersOfRow(row);
    const provenance = row.evaluator_provenance !== null && typeof row.evaluator_provenance === "object" ? row.evaluator_provenance as Row : {};
    out.push({
      key, ts: String(row.ts), prUrl, prNumber: prNumberOf(prUrl)!, headSha: String(row.head_sha), round,
      reviewerCodeSha: typeof row.reviewer_code_sha === "string" ? row.reviewer_code_sha : null,
      provider: typeof provenance.provider === "string" ? provenance.provider : null,
      model: typeof provenance.requestedModel === "string" ? provenance.requestedModel : null,
      state: typeof row.state === "string" ? row.state : "unknown",
      ...(typeof row.failure_reason === "string" ? { failure: { kind: typeof row.failure_class === "string" ? row.failure_class : "unrecorded",
        reason: row.failure_reason } } : {}),
      ...findingsOf(row),
      criteria: criteriaOf(row.decision_verdict),
      ...(earlierAnswers.length === 0 ? {} : { earlierAnswers }),
    });
  }
  return out;
}

/** The reviews no `review_reasons.mirrored` row covers yet, and every review of the pull requests they are on. A round is
 *  counted within its pull request, so no other pull request's history is sorted or rendered. */
export function reviewsToMirror(rows: readonly Row[]): { pending: MirroredReview[]; ofTheirPrs: MirroredReview[] } {
  const mirrored = new Set<unknown>();
  for (const row of rows) if (row.step === REVIEW_REASONS_MIRRORED_STEP) mirrored.add(row.review_key);
  const waiting = new Set<unknown>();
  for (const row of rows) if (row.step === "review.posted" && !mirrored.has(reviewKeyOf(row))) waiting.add(row.pr_url);
  const ofTheirPrs = waiting.size === 0 ? [] : mirroredReviewsOf(rows.filter((row) => waiting.has(row.pr_url)));
  return { ofTheirPrs, pending: ofTheirPrs.filter((r) => !mirrored.has(r.key)) };
}

export const pendingReviews = (rows: readonly Row[]): MirroredReview[] => reviewsToMirror(rows).pending;

/** A verbatim reason, fenced so no markdown in it can end the block. */
function fenced(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}text\n${text}\n${fence}`;
}

/** One head's record: every review of that head, oldest round first, with only the listed fields. */
export function renderHeadRecord(reviews: readonly MirroredReview[]): string {
  const [first] = reviews;
  if (first === undefined) return "";
  const lines = [`# PR #${first.prNumber} at ${first.headSha}`, "", `PR: ${first.prUrl}`, `Head: ${first.headSha}`];
  for (const r of [...reviews].sort((a, b) => a.round - b.round)) {
    lines.push("", `## Round ${r.round}`, "", `- Reviewer code: ${r.reviewerCodeSha ?? "unrecorded"}`,
      `- Reviewer: ${r.provider ?? "unrecorded"} ${r.model ?? "unrecorded"}`, `- Verdict: ${r.state}`);
    if (r.failure !== undefined) lines.push(`- Failed on: ${r.failure.kind}`, "", fenced(r.failure.reason));
    if (r.findings !== undefined) lines.push("", `${r.findings.count} ${r.findings.count === 1 ? "finding" : "findings"}: see ${r.findings.path}`);
    r.criteria.forEach((c, i) => {
      lines.push("", `### Criterion ${i + 1}`, "", `- Claim: ${c.claim}`, `- Met: ${c.met}`, `- Proof exec: ${c.proof_exec || "unrecorded"}`,
        "- Reason:", "", fenced(c.reason));
    });
    for (const a of r.earlierAnswers ?? []) {
      lines.push("", `### Earlier finding ${a.id}`, "", `- Criterion: ${a.criterion}`, `- Answer: ${a.answer}`,
        "- Finding:", "", fenced(a.finding), "", "- Evidence:", "", fenced(a.evidence));
    }
  }
  return `${lines.join("\n")}\n`;
}

/** The GitHub calls the mirror makes. `body`, when given, is the JSON request body. */
export type MirrorApi = (args: string[], body?: unknown) => Promise<unknown>;

export interface ReviewReasonsMirrorPorts {
  readRows: () => readonly Row[];
  /** These pull requests' whole `review.posted` rows, for a failed review that {@link readRows} returns with no reason. */
  readWholeReviews: (prNumbers: readonly number[]) => Promise<readonly Row[]>;
  destination: () => { owner: string; repo: string } | { off: string };
  api: MirrorApi;
  log: (row: Row) => void;
  clock: Clock;
  /** W1-T20814: the pause before a lost race is retried; defaults to a timer. */
  wait?: (ms: number) => Promise<void>;
  /** W1-T20814: the jitter source in [0, 1); defaults to `Math.random`. */
  random?: () => number;
}

export type ReviewReasonsMirrorResult =
  | { state: "off"; reason: string }
  | { state: "idle" }
  | { state: "mirrored"; reviews: number; files: number; commit: string }
  | { state: "failed"; error: string; pending: number };

function failure(ports: ReviewReasonsMirrorPorts, rows: readonly Row[], pending: readonly MirroredReview[], error: string): ReviewReasonsMirrorResult {
  const priorFailures = rows.filter((r) => r.step === REVIEW_REASONS_MIRROR_FAILED_STEP).length;
  ports.log({ step: REVIEW_REASONS_MIRROR_FAILED_STEP, at: ports.clock.iso(), error, pending: pending.length,
    review_keys: pending.map((r) => r.key), prior_failures: priorFailures });
  return { state: "failed", error, pending: pending.length };
}

const errorText = (e: unknown): string => String((e as Error)?.message ?? e).slice(0, 2000);

/** How many head files one commit carries: GitHub times out on a tree write that holds a whole backlog. */
export const REVIEW_REASONS_BATCH_HEADS = 100;

/** The head files of the pending reviews, the one with the newest review first, cut into batches of one commit each. */
function batchesOf(pending: readonly MirroredReview[]): string[][] {
  const paths = [...new Set(pending.map(pathOf).reverse())];
  return Array.from({ length: Math.ceil(paths.length / REVIEW_REASONS_BATCH_HEADS) },
    (_, i) => paths.slice(i * REVIEW_REASONS_BATCH_HEADS, (i + 1) * REVIEW_REASONS_BATCH_HEADS));
}

/** How many times one batch is tried when another host moves the branch first. */
export const REVIEW_REASONS_PUSH_ATTEMPTS = 4;
/** W1-T20814: the wait before a lost race is retried, so hosts that collided do not collide again in lockstep. */
export const REVIEW_REASONS_RETRY_BACKOFF = { baseMs: 50, maxMs: 800 } as const;

/** The wait after the `attempt`-th lost push: base doubling to the cap, then spread by half either way, so at most 1.5 x the cap. Pure. */
export function reviewReasonsRetryDelayMs(attempt: number, random: number): number {
  const raw = Math.min(REVIEW_REASONS_RETRY_BACKOFF.maxMs, REVIEW_REASONS_RETRY_BACKOFF.baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(raw * (0.5 + Math.min(Math.max(random, 0), 1)));
}

const isNotFastForward = (e: unknown): boolean => /not a fast forward/i.test(errorText(e));

/** Commits these head files on top of the branch, after GitHub reports the destination private. Returns the commit. */
async function commitHeads(ports: ReviewReasonsMirrorPorts, destination: { owner: string; repo: string }, files: ReadonlyMap<string, string>, reviews: number): Promise<string> {
  const repo = `repos/${destination.owner}/${destination.repo}`;
  // Re-checked before EVERY push: a destination that is not private receives nothing.
  const meta = await ports.api(["api", repo]) as Row;
  if (meta?.private !== true || (meta.visibility !== undefined && meta.visibility !== "private")) {
    throw new Error(`refused: GitHub does not report ${destination.owner}/${destination.repo} private`);
  }
  // Concurrent hosts race on the one branch; a PATCH that loses is not a fast forward. The loser re-reads the new head and
  // rebuilds its commit on it (each file is a whole head record), a bounded number of times, after a jittered pause (W1-T20814).
  const commitOnce = async (): Promise<string> => {
    let parent: string | undefined;
    let baseTree: string | undefined;
    try {
      const ref = await ports.api(["api", `${repo}/git/ref/heads/${REVIEW_REASONS_BRANCH}`]) as { object?: { sha?: unknown } };
      parent = typeof ref?.object?.sha === "string" ? ref.object.sha : undefined;
    } catch {
      // deliberate: an absent branch reads as an error; the pass then creates it, and a create that collides fails the pass.
      parent = undefined;
    }
    if (parent !== undefined) {
      const commit = await ports.api(["api", `${repo}/git/commits/${parent}`]) as { tree?: { sha?: unknown } };
      if (typeof commit?.tree?.sha !== "string") throw new Error(`the ${REVIEW_REASONS_BRANCH} head commit names no tree`);
      baseTree = commit.tree.sha;
    }
    const tree = await ports.api(["api", "--method", "POST", `${repo}/git/trees`, "--input", "-"], {
      ...(baseTree === undefined ? {} : { base_tree: baseTree }),
      tree: [...files].map(([path, content]) => ({ path, mode: "100644", type: "blob", content })),
    }) as { sha?: unknown };
    if (typeof tree?.sha !== "string") throw new Error("the tree write returned no sha");
    const commit = await ports.api(["api", "--method", "POST", `${repo}/git/commits`, "--input", "-"], {
      message: `review-reasons: mirror ${reviews} review(s) across ${files.size} head(s) (W1-T15465)`,
      tree: tree.sha, parents: parent === undefined ? [] : [parent],
    }) as { sha?: unknown };
    if (typeof commit?.sha !== "string") throw new Error("the commit write returned no sha");
    if (parent === undefined) {
      await ports.api(["api", "--method", "POST", `${repo}/git/refs`, "-f", `ref=refs/heads/${REVIEW_REASONS_BRANCH}`, "-f", `sha=${commit.sha}`]);
    } else {
      await ports.api(["api", "--method", "PATCH", `${repo}/git/refs/heads/${REVIEW_REASONS_BRANCH}`, "-f", `sha=${commit.sha}`, "-F", "force=false"]);
    }
    return commit.sha;
  };
  for (let attempt = 1; ; attempt++) {
    try {
      return await commitOnce();
    } catch (e) {
      if (attempt >= REVIEW_REASONS_PUSH_ATTEMPTS || !isNotFastForward(e)) throw e;
      await (ports.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(reviewReasonsRetryDelayMs(attempt, (ports.random ?? Math.random)()));
    }
  }
}

/**
 * One mirror pass. Every pending review's head file is re-rendered from all of that head's reviews and committed to
 * `review-reasons`, at most {@link REVIEW_REASONS_BATCH_HEADS} files a commit and the newest reviews first (W1-T15988).
 * After each commit one `review_reasons.mirrored` row per review in it makes the pass idempotent. A failure writes one
 * `review_reasons.mirror_failed` row and ends the pass: what landed stays mirrored, the rest stays pending. Never throws.
 */
export async function mirrorReviewReasons(ports: ReviewReasonsMirrorPorts): Promise<ReviewReasonsMirrorResult> {
  let rows: readonly Row[];
  try {
    rows = ports.readRows();
  } catch (e) {
    // deliberate: an unread history is a failed pass, recorded as one mirror_failed row naming why; nothing is pushed.
    return failure(ports, [], [], `the ledger could not be read in full: ${errorText(e)}`);
  }
  const { pending, ofTheirPrs } = reviewsToMirror(rows);
  if (pending.length === 0) return { state: "idle" };
  const destination = ports.destination();
  if ("off" in destination) return { state: "off", reason: destination.off };
  const pendingPaths = new Set(pending.map(pathOf));
  let reviews = ofTheirPrs;
  // A digest written before W1-T18044 widened the projection holds a failed review without its reason or its findings.
  const short = [...new Set(reviews.filter((r) => pendingPaths.has(pathOf(r)) && r.state === "failure" && r.failure === undefined).map((r) => r.prNumber))];
  if (short.length > 0) {
    try {
      const whole = new Map((await ports.readWholeReviews(short)).map((row) => [reviewKeyOf(row), row]));
      const theirPrs = new Set<unknown>(ofTheirPrs.map((r) => r.prUrl));
      reviews = mirroredReviewsOf(rows.filter((row) => row.step === "review.posted" && theirPrs.has(row.pr_url))
        .map((row) => whole.get(reviewKeyOf(row)) ?? row));
    } catch (e) {
      // deliberate: a record without its reason is what this read prevents, so nothing is pushed and the reviews stay pending.
      return failure(ports, rows, pending, `the failed reviews could not be read in full: ${errorText(e)}`);
    }
  }
  const reviewsAt = new Map<string, MirroredReview[]>();
  for (const r of reviews) {
    const path = pathOf(r);
    reviewsAt.set(path, [...(reviewsAt.get(path) ?? []), r]);
  }
  const landed = new Set<string>();
  let files = 0;
  let commit = "";
  try {
    for (const batch of batchesOf(pending)) {
      const landing = pending.filter((r) => batch.includes(pathOf(r)));
      commit = await commitHeads(ports, destination, new Map(batch.map((path) => [path, renderHeadRecord(reviewsAt.get(path)!)])), landing.length);
      const at = ports.clock.iso();
      for (const r of landing) {
        ports.log({ step: REVIEW_REASONS_MIRRORED_STEP, at, review_key: r.key, pr_number: r.prNumber, head_sha: r.headSha,
          round: r.round, path: pathOf(r), commit });
        landed.add(r.key);
      }
      files += batch.length;
    }
    return { state: "mirrored", reviews: landed.size, files, commit };
  } catch (e) {
    // deliberate: any GitHub failure is one mirror_failed row naming the error; every review not yet landed stays pending for the next pass.
    return failure(ports, rows, pending.filter((r) => !landed.has(r.key)), errorText(e));
  }
}

// ── The production leaves ──────────────────────────────────────────────────────────────────────

const PROJECTED_FIELDS = ["step", "ts", "pr_url", "head_sha", "state", "reviewer_code_sha", "evaluator_provenance",
  "decision_verdict", "review_attempt_id", "run_id", "review_key", "failure_class", "failure_reason", "finding_verified_count",
  "finding_unverified_count", "review_record_path"] as const;

/** The daemon's one long-lived reader: each rotation is parsed once, then only the live file's new bytes.
 *  `reducerVersion` stays at 1 although W1-T18044 widened the projection: a new version would re-read every archive on the
 *  daemon's loop. A pending failed review that an older digest holds without its reason is read by {@link readWholeReviews}. */
const mirrorUnion = createIncrementalLedgerUnion({
  holder: "review-reasons-mirror", reducerVersion: "1",
  project: (row) => Object.fromEntries(PROJECTED_FIELDS.filter((f) => f in row).map((f) => [f, row[f]])),
});

/** Every mirror row of the whole ledger union. An incomplete union throws: a short history would mirror a head twice. */
export function readReviewReasonsRows(stateDir: string): readonly Row[] {
  const read = mirrorUnion(stateDir, { step: [...REVIEW_REASONS_READ_STEPS], refuseIncomplete: true });
  if (!read.ok) throw new Error(`the ledger union under ${stateDir} is incomplete; unread: ${read.unread.join(", ")}`);
  return read.rows as readonly Row[];
}

/** These pull requests' `review.posted` rows with every field, read off the daemon's loop from the archives that hold them. */
export async function readWholeReviews(stateDir: string, prNumbers: readonly number[]): Promise<readonly Row[]> {
  const read = await ledgerRowsFor(stateDir, { prNumbers, steps: ["review.posted"] }, { refuseIncomplete: true });
  if (!read.ok) throw new Error(`the ledger under ${stateDir} is incomplete; unread: ${read.unread.join(", ")}`);
  return read.rows;
}

/** A `gh` JSON call: the daemon's own GitHub App credential. */
export type GhJsonCall = (args: string[]) => Promise<unknown>;

/** The live api port: a body goes through a private temp file `gh api --input` reads, removed after the call. */
export function ghMirrorApi(gh: GhJsonCall, dir: string = tmpdir()): MirrorApi {
  return async (args, body) => {
    if (body === undefined) return gh(args);
    const input = join(dir, `rmd-review-reasons-${randomUUID()}.json`);
    writeFileSync(input, JSON.stringify(body), { mode: 0o600 });
    try {
      return await gh(args.map((a) => (a === "-" ? input : a)));
    } finally {
      rmSync(input, { force: true });
    }
  };
}

/** The daemon's live mirror ports: the ledger beside `stateDir`, the private repository of `code` (owner/name), `gh`, and
 *  the daemon's own ledger writer. */
export function liveReviewReasonsMirrorPorts(stateDir: string, w: { code?: string; gh: GhJsonCall; clock: Clock; log: (step: string, extra: Row) => void;
  registry?: EscalationRegistryRead }): ReviewReasonsMirrorPorts {
  return {
    readRows: () => readReviewReasonsRows(stateDir),
    readWholeReviews: (prNumbers) => readWholeReviews(stateDir, prNumbers),
    destination: privateRecordsDestination({ stateDir, code: w.code, reader: "review-reasons", log: w.log, registry: w.registry }),
    api: ghMirrorApi(w.gh),
    log: ({ step, ...rest }) => w.log(String(step), rest),
    clock: w.clock,
  };
}
