// lib/verdict-calibration.ts — THE CORRECTNESS JOIN (W1-T424).
//
// THE GAP THIS CLOSES. Every armed merge carries a review verdict in the ledger (`automerge.armed`
// names the task/head; `review.posted` says whether the verdict was a clean full PASS, fell back
// to the keyword floor, or was CAPPED and armed only via an override); its post-merge reality is
// ordinary git history (reverts, nearby fix-typed merges). Nothing JOINED the two, so no one could
// say whether a full-PASS verdict predicts stability better than a degraded one. This module is
// that join. Completes the measurement triad: W1-T418 measures whether RULES prevent; W1-T423
// locks what JUDGMENT concludes; this measures whether judgment PREDICTS.
//
// A HOST-SIDE VERB, LIKE W1-T418: the ledger lives on the daemon host and git history is local.
//
// THE TWO CORPORA. {@link verdictCalibrationReport} — the entry export, the name is load-bearing —
// is PURE over:
//   (a) VERDICT ROWS ({@link VerdictRow}), mined by {@link mineVerdictRows} from the ledger UNION
//       (lib/ledger-grep.ts's `resolveLedgerUnion` — never the live file alone, ~0.3% of history,
//       the undercount lib/rule-efficacy.ts measured). Each row joins an `automerge.armed` line to
//       the `review.posted` line for the SAME task+head, classified {@link VerdictClass}:
//       `full-pass` (clean), `keyword-floor` (`floor_degraded`, NOT capped) or `degraded-arm`
//       (`capped` — zero proofs executed, armed via plan-only carve-out or operator override). A
//       row with no matching `review.posted`, OR whose armed line carried no `head_sha` at all
//       (W1-T2258), carries `verdictClass: null` and is reported UNMEASURABLE, the two shapes told
//       apart by `unjoinableCause` — never silently dropped, guessed, or merged into one count.
//   (b) a GIT EVENT dump ({@link parseGitEventDump}): the failing-split classifier's
//       `%s%x00%b%x01` shape (run-task.ts's `classifyFailingMergeEvidence`) plus a leading `\x02`
//       record separator, commit sha, committer-date-ISO, and `--name-only`'s file list (for the
//       follow-up-fix overlap rule) — see `defaultVerdictCalibrationGitLog` (run-task.ts).
//
// THE JOIN, PER ROW. The merge commit is the EARLIEST commit citing the task id (the delimiter-
// bounded idiom `classifyFailingMergeEvidence` uses, widened with `#<n>` for the synthetic `PR-<n>`
// ids of task-less `rmd review` PRs) at or after the arm timestamp — that separates the merge from
// a LATER commit citing the same id (a genuine follow-up fix). No such commit means the merge sha
// is unrecoverable and the row is UNMEASURABLE (P48 no-naked-zero: a rate over a silently shrunken
// denominator is the lie this verb exists to end).
//
// FOLLOW-UP FIX ATTRIBUTION IS THE JUDGMENT CALL, SO IT IS DATA ({@link ATTRIBUTION_POLICY}):
// the window (`windowDays`) and overlap rule live in one exported policy the report cites — moving
// the boundary is a reviewed diff. A fix-typed commit (subject `/^fix(\(|:)/i`) attributes to a
// merge when, within the window, EITHER its files intersect the merge's files OR it cites the
// task id; citing NEITHER attributes to NOTHING (the over-attribution guard — file proximity alone
// would credit blame to every class equally and erase the signal). Reverts use the SAME window: a
// `This reverts commit <sha>` naming the merge, or a `Revert` subject citing the task id, inside
// the window is a miss; the same revert outside it is not.
//
// A MINIMUM-POPULATION FLOOR ({@link MIN_POPULATION_FLOOR}): below that many rows in a class, the
// report prints the count and REFUSES the rate — a percentage over a handful of merges is an
// anecdote wearing a metric.
//
// W1-T3082 — DRIFT NOW REACHES THE INBOX. MASTER-PLAN's "Verdict calibration" section says a
// periodic job "FILES TUNING TASKS when calibration drifts"; the report was computed four times a
// day (lib/measurement-cadence.ts) and read by no one. {@link DriftBands} ({@link
// DEFAULT_DRIFT_BANDS}, mirrored in plan/policy.yaml's `verdictCalibration.driftBands`) gives each
// class revert-rate and follow-up-fix-rate ceilings; {@link classifyVerdictDrift} judges each class
// against its band — a class below {@link MIN_POPULATION_FLOOR} is NEVER drifted (P48), the floor
// refusal winning before any ceiling is consulted. {@link escalateVerdictCalibrationDrift} raises
// ONE inbox proposal per drifted class through `updateProposalRegistry` (src/lib/inbox.ts, the
// W1-T240 single-writer helper, as W1-T418's `escalateRepeatingRules` does), keyed on (class,
// window) so a rerun never duplicates it. {@link verdictCalibrationDriftLedgerLines} builds one
// `verdict_calibration.drift` / `verdict_calibration.within_bands` row per class per fire, so a
// retro shows the rung fired even on a clean pass. THE DIAL STAYS THE OPERATOR'S: this proposes;
// W1-T437's autonomy ratchet is never moved here (design (iv)).
//
// STILL NOT IN SCOPE: changing any verdict; confidence scores the verdicts do not yet log.
// {@link verdictCalibrationReport} stays PURE and read-only — every write above is a SEPARATE,
// explicitly-invoked step a caller (lib/measurement-cadence.ts) opts into.

import { resolveLedgerUnion, type LedgerGrepFsDeps, type LedgerUnionResult } from "./ledger-grep.js";
import { updateProposalRegistry, type Proposal, type UpdateProposalRegistryOpts } from "./inbox.js";
import { prNumberFromSquashSubject } from "./reverted-merges.js";

// ── The verdict side ────────────────────────────────────────────────────────────────────────

export type VerdictClass = "full-pass" | "keyword-floor" | "degraded-arm";

/** Why a {@link VerdictRow} could not be joined to a merge/rate — see {@link
 *  VerdictCalibrationReport.unmeasurableByCause}. `no-head-sha` and `no-review-posted` are set by
 *  {@link mineVerdictRows} (the arm row never carried a head, vs one that did but found no
 *  verdict); `merge-sha-unrecoverable` and `git-history-unavailable` by {@link
 *  verdictCalibrationReport} (the join, against git). ONE enum so a consumer never needs to know
 *  which stage produced a cause — W1-T2258: these must never merge into one silent drop again. */
export type UnmeasurableCause = "no-head-sha" | "no-review-posted" | "merge-sha-unrecoverable" | "git-history-unavailable";

/** One armed merge's verdict, joined from an `automerge.armed` line to its `review.posted`
 *  line. `verdictClass` is `null` — never a guessed default — when the row could not be
 *  classified; `classifyWhy`/`unjoinableCause` then name the reason. */
export interface VerdictRow {
  taskId: string;
  /** ABSENT exactly when the `automerge.armed` line itself carried no `head_sha` (W1-T2258) —
   *  never inferred or defaulted (the module doc's "NOTHING BACKFILLS" clause). A row in this
   *  shape can never join to a `review.posted` line (there is no key to join on) and always
   *  carries `verdictClass: null` with `unjoinableCause: "no-head-sha"`. */
  headSha?: string;
  /** The pull request number from the joined `review.posted` row's `pr_url`, when readable. */
  prNumber?: number;
  /** The `automerge.armed` line's own `ts` — the arm event, used to locate the merge commit
   *  (the earliest task-id-citing commit AT OR AFTER this instant). */
  armedTs: string;
  /** The `automerge.armed` line's own `lane` field (W1-T449: `"review"` | `"operator"` |
   *  `"sweep"`, or the ambient lane of the caller's ledger-append closure, e.g. `"run-task"`).
   *  ABSENT for rows mined before W1-T449. Read-only passthrough: never classifies by lane; the
   *  report uses it only to LABEL which population a rate covers (design note (v): only the review
   *  lane posts `review.posted`, and a class drawn from more than one ARM lane blends judgments
   *  of different rigor under one rate). */
  lane?: string;
  verdictClass: VerdictClass | null;
  /** W1-T12145: the reviewer's served model, from the joined `review.posted` row's
   *  `evaluator_provenance.servedModel`. ABSENT when that row names none (before W1-T11985 restored it, or
   *  a floor-only review); the report then counts the row under {@link UNREADABLE_REVIEWER_MODEL}. */
  reviewerModel?: string;
  /** Present only when `verdictClass === null`. */
  classifyWhy?: string;
  /** Present only when `verdictClass === null` and set by {@link mineVerdictRows} itself (never
   *  guessed downstream) — see {@link UnmeasurableCause}'s own doc for why this stays a single
   *  enum shared with the join-side causes. */
  unjoinableCause?: "no-head-sha" | "no-review-posted";
}

export interface VerdictMiningResult {
  /** ALWAYS set — unlike lib/rule-efficacy.ts's `ledger` (which stays `undefined` when its
   *  signature table has no measurable rule at all, skipping the read entirely),
   *  {@link mineVerdictRows} unconditionally calls `resolveLedgerUnion` — there is no
   *  "nothing to look for" case here, only `ok: true`/`ok: false`. */
  ledger: LedgerUnionResult;
  rows: VerdictRow[];
}

/** W1-T12145: the bucket of a passed merge whose review row names no served model. */
export const UNREADABLE_REVIEWER_MODEL = "unreadable" as const;

/** The served model a `review.posted` row's `evaluator_provenance` names, or undefined. */
function servedReviewerModel(line: Record<string, unknown>): string | undefined {
  const provenance = line.evaluator_provenance;
  if (provenance === null || typeof provenance !== "object") return undefined;
  const served = (provenance as Record<string, unknown>).servedModel;
  return typeof served === "string" && served !== "" ? served : undefined;
}

function parseLedgerJson(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The one pattern {@link mineVerdictRows} reads the ledger by. */
export const VERDICT_MINING_LEDGER_PATTERN = /"step":"(?:automerge\.armed|review\.posted)"/;

/**
 * Mine {@link VerdictRow}s from the ledger UNION under `stateDir` (never the live file alone —
 * see the module doc). ONE union read matching both `automerge.armed` and `review.posted` lines,
 * then joined in memory by `task_id`+`head_sha`. When the union itself can't be read (zero
 * archive files matched), this returns zero rows — the same "degrade rather than answer from a
 * live-file-only fragment" discipline lib/rule-efficacy.ts's `ruleEfficacyReport` follows.
 */
export function mineVerdictRows(stateDir: string, fsDeps?: LedgerGrepFsDeps,
  /** W1-T19259: the union read, for a caller that answers {@link VERDICT_MINING_LEDGER_PATTERN} from kept digests. */
  ledgerUnion: (stateDir: string, pattern: RegExp, fsDeps?: LedgerGrepFsDeps) => LedgerUnionResult = resolveLedgerUnion): VerdictMiningResult {
  const ledger = ledgerUnion(stateDir, VERDICT_MINING_LEDGER_PATTERN, fsDeps);
  if (!ledger.ok) return { ledger, rows: [] };

  const armedLines: Record<string, unknown>[] = [];
  // Keyed `taskId\0headSha`; last-write-wins in ledger iteration order (archives sorted,
  // then the live file) — the same "most recent line for this key" idiom
  // `cappedOverrideFromLedger` (lib/review.ts) already uses for the same corpus.
  const posted = new Map<string, Record<string, unknown>>();
  for (const raw of ledger.matches) {
    const line = parseLedgerJson(raw);
    if (!line) continue;
    if (line.step === "automerge.armed") {
      armedLines.push(line);
    } else if (line.step === "review.posted") {
      const taskId = typeof line.task_id === "string" ? line.task_id : undefined;
      const headSha = typeof line.head_sha === "string" ? line.head_sha : undefined;
      if (taskId && headSha) posted.set(`${taskId}\0${headSha}`, line);
    }
  }

  const rows: VerdictRow[] = [];
  for (const line of armedLines) {
    const taskId = typeof line.task_id === "string" ? line.task_id : undefined;
    const headSha = typeof line.head_sha === "string" ? line.head_sha : undefined;
    const armedTs = typeof line.ts === "string" ? line.ts : undefined;
    const lane = typeof line.lane === "string" ? line.lane : undefined;
    // No task id or no arm timestamp: genuinely no identity to key or date a row by — this
    // `continue` stays silent, matching resolveLedgerUnion's own line-shape discipline.
    if (!taskId || !armedTs) continue;
    // W1-T2258 — THE DEFECT THIS CLOSES. This shared ONE guard with the branch above, so a row
    // with a task id and timestamp but no `head_sha` was dropped as silently as a malformed line.
    // Measured: only the review lane's arm helper (`armIfVerdictPermits`) put `head_sha` on its
    // row; every other lane's arm systematically did not — a LANE SPLIT, not a sample, so a
    // caveat alone would misrepresent the rate as fleet-wide (see verdictCalibrationReport).
    if (!headSha) {
      rows.push({
        taskId,
        armedTs,
        lane,
        verdictClass: null,
        unjoinableCause: "no-head-sha",
        classifyWhy:
          `automerge.armed row for task ${taskId} at ${armedTs} carries no head_sha — this arm's ` +
          "write path never put one on the row, so it cannot be joined to any review.posted line " +
          "(never inferred from the PR's current head, a git read, or defaulted)",
      });
      continue;
    }
    const postedLine = posted.get(`${taskId}\0${headSha}`);
    if (!postedLine) {
      rows.push({
        taskId,
        headSha,
        armedTs,
        lane,
        verdictClass: null,
        unjoinableCause: "no-review-posted",
        classifyWhy:
          `no matching review.posted line for task ${taskId} at head ${headSha} — the verdict ` +
          "this arm relied on could not be recovered from the union",
      });
      continue;
    }
    const verdictClass: VerdictClass =
      postedLine.capped === true ? "degraded-arm" : postedLine.floor_degraded === true ? "keyword-floor" : "full-pass";
    const reviewerModel = servedReviewerModel(postedLine);
    const pr = typeof postedLine.pr_url === "string"
      ? /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/([1-9]\d*)(?:[/?#]|$)/.exec(postedLine.pr_url)
      : null;
    rows.push({ taskId, headSha, armedTs, lane, verdictClass,
      ...(pr ? { prNumber: Number(pr[1]) } : {}),
      ...(reviewerModel === undefined ? {} : { reviewerModel }),
    });
  }
  return { ledger, rows };
}

// ── The git side ────────────────────────────────────────────────────────────────────────────

/** One commit off the git-event dump — see the module doc for the exact `git log` shape
 *  `defaultVerdictCalibrationGitLog` (run-task.ts) produces. */
export interface GitCommitEvent {
  sha: string;
  /** Committer date, ISO 8601 (`%cI`) — the merge commit's own date IS its merge date. */
  ts: string;
  subject: string;
  body: string;
  /** `--name-only`'s per-commit changed-file list. */
  files: string[];
}

/**
 * Parse the `\x02%H%x00%cI%x00%s%x00%b%x01` + `--name-only` dump into {@link GitCommitEvent}s.
 * `\x02` never appears in a commit message, so it safely delimits records; each record's
 * metadata run up to `\x01`, and everything after (up to the next `\x02`) is `--name-only`'s
 * newline-delimited file list for that commit. A record whose metadata can't be split into at
 * least sha+date+subject is skipped, never crashing on a truncated/malformed dump.
 */
export function parseGitEventDump(dump: string): GitCommitEvent[] {
  const events: GitCommitEvent[] = [];
  for (const chunk of dump.split("\x02")) {
    if (!chunk) continue;
    const sep = chunk.indexOf("\x01");
    if (sep === -1) continue;
    const parts = chunk.slice(0, sep).split("\x00");
    const [sha, ts, subject] = parts;
    const body = parts.slice(3).join("\x00");
    if (!sha || !ts) continue;
    const files = chunk
      .slice(sep + 1)
      .split("\n")
      .map((f) => f.trim())
      .filter(Boolean);
    events.push({ sha, ts, subject: subject ?? "", body, files });
  }
  return events;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Citation forms a commit might use to name `taskId` — the same delimiter-bounded,
 *  case-insensitive idiom `classifyFailingMergeEvidence` (run-task.ts) uses for the identical
 *  problem, widened with the `#<n>` form: a task-less `rmd review` PR's synthetic id is
 *  `PR-<n>`, but its merge commit's subject carries GitHub's own `(#<n>)`, never the literal
 *  string `PR-<n>`. */
function taskCitationForms(taskId: string): string[] {
  const forms = [taskId];
  const m = /^PR-(\d+)$/i.exec(taskId);
  if (m) forms.push(`#${m[1]}`);
  return forms;
}

// W1-T6301 — THE CITATION INDEX. A form cites a commit when, in the commit's lowercased and
// space-padded subject or body, it is preceded by one of `(\s,:` and followed by one of `)\s,:.`.
// The per-call shape this replaces compiled that regex for EVERY (row, commit, form) and
// re-lowercased every commit each time — O(rows × commits) compiles, 186 s of one daemon profile.
// For a form containing NONE of the delimiter characters `()\s,:.`, a bounded match is exactly a
// maximal non-delimiter run whose left neighbour is in the left class and right neighbour in the
// right class — so each commit is tokenized ONCE and a lookup answers identically. A form that
// does contain a delimiter (or is empty) cannot be a token and falls back to the regex, compiled
// once per task id per report, never per commit. Exported only so the test suite can drive each
// class's accept and reject arms (the negative-reachability ratchet).
export const CITATION_RUN_RE = /[^()\s,:.]+/g;
export const CITATION_SEPARATOR_RE = /[()\s,:.]/;
export const CITATION_LEFT_RE = /[(\s,:]/;
export const CITATION_RIGHT_RE = /[)\s,:.]/;

function addCitedTokens(padded: string, into: Set<string>): void {
  CITATION_RUN_RE.lastIndex = 0;
  for (let m = CITATION_RUN_RE.exec(padded); m !== null; m = CITATION_RUN_RE.exec(padded)) {
    const start = m.index;
    const end = start + m[0].length;
    if (start > 0 && end < padded.length && CITATION_LEFT_RE.test(padded[start - 1]!) && CITATION_RIGHT_RE.test(padded[end]!)) {
      into.add(m[0]);
    }
  }
}

export const REVERTED_SHA_RE = /This reverts commit\s+([0-9a-f]{7,40})/i;
export const REVERT_TYPE_RE = /^revert\b/i;
export const FIX_TYPE_RE = /^fix(\(|:)/i;

/** One report's commits, prepared ONCE: lowercased+padded text, parsed timestamps, and the
 *  token → citing-commit-indices map. `citing(taskId)` is memoized per task id. */
interface CommitIndex {
  readonly commits: readonly GitCommitEvent[];
  readonly tsMs: readonly number[];
  /** Every commit whose body names a reverted sha, or whose subject is `Revert`-typed: the only ones a revert check can match. */
  readonly reverts: readonly { readonly at: number; readonly sha?: string; readonly typed: boolean }[];
  /** Every `fix`-typed commit. */
  readonly fixes: readonly number[];
  citing(taskId: string): { order: readonly number[]; set: ReadonlySet<number> };
}

function buildCommitIndex(commits: readonly GitCommitEvent[]): CommitIndex {
  const lowered: Array<{ subject: string; body: string }> = [];
  const byToken = new Map<string, number[]>();
  const tsMs: number[] = [];
  const reverts: { at: number; sha?: string; typed: boolean }[] = [];
  const fixes: number[] = [];
  commits.forEach((c, i) => {
    // Once per commit, not once per commit for every verdict: 18,796 commits against 6,416 verdicts took 28 s.
    const sha = REVERTED_SHA_RE.exec(c.body)?.[1];
    const title = c.subject.trim();
    const typed = REVERT_TYPE_RE.test(title);
    if (sha !== undefined || typed) reverts.push({ at: i, sha, typed });
    if (FIX_TYPE_RE.test(title)) fixes.push(i);
    const subject = ` ${c.subject.toLowerCase()} `;
    const body = ` ${c.body.toLowerCase()} `;
    lowered.push({ subject, body });
    tsMs.push(new Date(c.ts).getTime());
    const tokens = new Set<string>();
    addCitedTokens(subject, tokens);
    addCitedTokens(body, tokens);
    for (const t of tokens) {
      const list = byToken.get(t);
      if (list) list.push(i);
      else byToken.set(t, [i]);
    }
  });
  const memo = new Map<string, { order: readonly number[]; set: ReadonlySet<number> }>();
  return {
    commits,
    tsMs,
    reverts,
    fixes,
    citing(taskId) {
      const hit = memo.get(taskId);
      if (hit) return hit;
      const set = new Set<number>();
      for (const rawForm of taskCitationForms(taskId)) {
        const form = rawForm.toLowerCase();
        if (form.length > 0 && !CITATION_SEPARATOR_RE.test(form)) {
          for (const i of byToken.get(form) ?? []) set.add(i);
          continue;
        }
        const re = new RegExp(`[(\\s,:]${escapeRegExp(form)}[)\\s,:.]`);
        lowered.forEach((l, i) => {
          if (re.test(l.subject) || re.test(l.body)) set.add(i);
        });
      }
      const entry = { order: [...set].sort((a, b) => a - b), set };
      memo.set(taskId, entry);
      return entry;
    },
  };
}

/** Arming precedes the actual GitHub merge by seconds to minutes (the ledger `ts` and git's
 *  committer-date come from different clocks) — this absorbs that drift without reaching far
 *  enough to swallow a genuinely later, unrelated citing commit. */
const CLOCK_SKEW_SLACK_MS = 60 * 60 * 1000;

/**
 * The row's merge commit: the EARLIEST commit citing `taskId` at or after `armedTs` minus
 * {@link CLOCK_SKEW_SLACK_MS}. "Earliest after the arm" is what distinguishes the merge itself
 * from a LATER commit that also cites the same task id — a genuine follow-up fix, never
 * mistaken for the merge because it necessarily sorts after it. Returns the commit's INDEX in
 * `index.commits`; candidates stay in dump order before the stable sort, so a tie on `ts`
 * resolves exactly as the per-commit scan did.
 */
function locateMergeCommit(index: CommitIndex, taskId: string, armedTs: string, prNumber?: number): number | undefined {
  const floorMs = new Date(armedTs).getTime() - CLOCK_SKEW_SLACK_MS;
  const candidates = index
    .citing(taskId)
    .order.filter((i) => index.tsMs[i]! >= floorMs)
    .sort((a, b) => index.commits[a]!.ts.localeCompare(index.commits[b]!.ts));
  const first = candidates[0];
  if (prNumber === undefined || first === undefined) return first;
  return candidates.find((i) => prNumberFromSquashSubject(index.commits[i]!.subject) === prNumber)
    ?? (prNumberFromSquashSubject(index.commits[first]!.subject) === undefined ? first : undefined);
}

function shaNames(candidate: string, mergeSha: string): boolean {
  const a = candidate.toLowerCase();
  const b = mergeSha.toLowerCase();
  return a.length >= 7 && b.length >= 7 && (a === b || b.startsWith(a) || a.startsWith(b));
}

/** A revert inside `windowDays` of `merge` is a MISS; the same revert dated outside the window
 *  is not (the falsifier design (v) names by name). Two citation shapes, either sufficient:
 *  a `This reverts commit <sha>` body naming `merge`'s own sha, or a `Revert`-typed subject that
 *  also cites `taskId` (GitHub's default revert PR subject quotes the original title verbatim,
 *  which is where the task-id citation the original merge carried survives). */
function wasReverted(index: CommitIndex, mergeIdx: number, taskId: string, windowDays: number): boolean {
  const merge = index.commits[mergeIdx]!;
  const mergedMs = index.tsMs[mergeIdx]!;
  const windowEndMs = mergedMs + windowDays * 24 * 60 * 60 * 1000;
  const cites = index.citing(taskId).set;
  return index.reverts.some(({ at, sha, typed }) => {
    const ts = index.tsMs[at]!;
    if (!(ts > mergedMs && ts <= windowEndMs)) return false;
    return (sha !== undefined && shaNames(sha, merge.sha)) || (typed && cites.has(at));
  });
}

function filesOverlap(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  const set = new Set(b);
  return a.some((f) => set.has(f));
}

/** {@link ATTRIBUTION_POLICY}'s overlap rule, applied to one merge — see the module doc's
 *  "over-attribution guard" paragraph for why citing NEITHER attributes to nothing. */
function hasFollowupFix(index: CommitIndex, mergeIdx: number, taskId: string, windowDays: number): boolean {
  return followupFixOf(index, mergeIdx, taskId, windowDays) !== undefined;
}

/** How a fix in the window ties to the merge: it names the task, or it only changed one of the same files. */
function followupFixOf(index: CommitIndex, mergeIdx: number, taskId: string, windowDays: number): "names-task" | "same-files" | undefined {
  const merge = index.commits[mergeIdx]!;
  const mergedMs = index.tsMs[mergeIdx]!;
  const windowEndMs = mergedMs + windowDays * 24 * 60 * 60 * 1000;
  const cites = index.citing(taskId).set;
  const inWindow = index.fixes.filter((at) => index.tsMs[at]! > mergedMs && index.tsMs[at]! <= windowEndMs);
  if (inWindow.some((at) => cites.has(at))) return "names-task";
  return inWindow.some((at) => filesOverlap(index.commits[at]!.files, merge.files)) ? "same-files" : undefined;
}

// ── The policy, as data ─────────────────────────────────────────────────────────────────────

export interface AttributionPolicy {
  /** How many days after a merge a revert/follow-up-fix still attributes to it. */
  readonly windowDays: number;
  /** Printed verbatim alongside the figures — the metric travels with its rule. */
  readonly overlapRuleDescription: string;
}

/** THE starting policy (design note (iii): "moving the boundary is a reviewed diff, not a
 *  hidden constant"). 14 days: long enough to catch a same-sprint regression report, short
 *  enough that an unrelated fix landing in the same files weeks later is not swept in. */
export const ATTRIBUTION_POLICY: AttributionPolicy = {
  windowDays: 14,
  overlapRuleDescription:
    "within windowDays after the merge, a fix-typed commit (subject matching /^fix(\\(|:)/i) attributes to " +
    "the verdict when EITHER its changed files intersect the merge's changed files OR its subject/body " +
    "cites the verdict's task id; citing NEITHER attributes to NOTHING (the over-attribution guard — a " +
    "busy repo fixes things near everything). Reverts use the same window: a `This reverts commit <sha>` " +
    "body naming the merge, or a Revert-typed subject citing the same task id.",
};

/** Below this many rows in a verdict class, the report prints the count and REFUSES the rate —
 *  a percentage over a handful of merges is an anecdote wearing a metric. */
export const MIN_POPULATION_FLOOR = 5;

// ── The report ───────────────────────────────────────────────────────────────────────────────

export interface ClassOutcome {
  verdictClass: VerdictClass;
  /** The denominator, NAMED — never a silently shrunken one (P48). */
  total: number;
  revertedCount: number;
  followupFixedCount: number;
  /** `null` when the rate is REFUSED — see {@link ClassOutcome.rateRefusedReason}. */
  revertRate: number | null;
  /** `null` under the same refusal. */
  followupFixRate: number | null;
  /** The lane(s) `total` was drawn from — an armed row's own `lane`, deduped, sorted,
   *  comma-joined; `"none"` at `total: 0`. Absent-lane rows read as `"review"` (the only lane that
   *  could produce a classified row before W1-T2258). NEVER blended into a fleet-wide claim
   *  without saying so (design note (v)): the lane exclusion tracks the very axis this report
   *  measures, so a consumer reads this label instead of a caveat. */
  lanes: string;
  /** Set exactly when a rate is `null` — WHY it was refused, so "too few rows" (a population
   *  floor refusal) is never confused with "spans more than one arm lane" (a lane-purity refusal
   *  — the fleet-wide-vs-per-lane reporting decision itself). */
  rateRefusedReason?: "below-population-floor" | "mixed-lane-population";
  /** W1-T3082 — the NAMED members behind `total`: every task id whose row was classified into
   *  this bucket AND had a locatable merge commit, in the order encountered. This is what lets
   *  {@link escalateVerdictCalibrationDrift}'s proposal text name which merges a drifted rate was
   *  computed over, rather than a bare percentage (P48: a rate must carry its own denominator's
   *  membership, not just its size). */
  taskIds: string[];
}

/** A class measured within one arm lane. The aggregate class above still refuses a blended rate. */
export interface LaneClassOutcome extends ClassOutcome {
  lane: string;
}

/** W1-T12145: one reviewer model's passed merges and what became of them inside the window. */
export interface ReviewerModelOutcome {
  reviewerModel: string;
  total: number;
  revertedCount: number;
  followupFixedCount: number;
  /** `null` below {@link MIN_POPULATION_FLOOR}, the same refusal a class takes. */
  revertRate: number | null;
  followupFixRate: number | null;
  taskIds: string[];
}

export interface UnmeasurableRow {
  taskId: string;
  /** Absent exactly when the row's own {@link VerdictRow.headSha} was absent — see that field's
   *  own doc; never inferred here either. */
  headSha?: string;
  why: string;
  /** Which of the four {@link UnmeasurableCause} shapes this row is — see that type's own doc
   *  for why it is ONE enum shared across the mining and join stages. */
  cause: UnmeasurableCause;
}

export interface VerdictCalibrationReport {
  policy: AttributionPolicy;
  minPopulationFloor: number;
  /** One entry per {@link VerdictClass}, always all three, even at `total: 0` — an empty corpus
   *  prints counts and refuses rates rather than omitting a class outright. */
  classes: ClassOutcome[];
  /** Observed (lane, class) populations, with a rate only when that population clears the floor. */
  byLane?: LaneClassOutcome[];
  /** W1-T12145: passed merges grouped by the reviewer model that passed them, with its revert and follow-up
   *  fix rates inside the same {@link AttributionPolicy.windowDays} window. A row whose review names no
   *  served model is counted under {@link UNREADABLE_REVIEWER_MODEL}, never dropped. Sorted by model.
   *  Optional like {@link byLane}: a report built by hand may omit it; {@link verdictCalibrationReport} always sets it. */
  byReviewerModel?: ReviewerModelOutcome[];
  /** Rows whose merge sha (or verdict class) could not be recovered — P48's no-naked-zero
   *  clause: every one of these is named, never folded into a denominator as if measured. */
  unmeasurable: UnmeasurableRow[];
  /** `verdictRows.length` — every arm row handed in, so a consumer sees the denominator behind
   *  `classes`/`unmeasurable` (W1-T2258: "the report states how many arms it saw"). Always equals
   *  `armsClassified + unmeasurable.length`. Rows `mineVerdictRows` never turned into a
   *  `VerdictRow` (no task id or arm timestamp — the one silent drop left silent) are outside it. */
  armsSeen: number;
  /** `classes[].total` summed — the arms that reached a verdict class AND a locatable merge
   *  commit. */
  armsClassified: number;
  /** `unmeasurable.length` broken out by {@link UnmeasurableCause}, so "no head sha" is never
   *  merged into "merge sha could not be recovered" or "no matching review.posted line". */
  unmeasurableByCause: Record<UnmeasurableCause, number>;
}

const VERDICT_CLASSES: readonly VerdictClass[] = ["full-pass", "keyword-floor", "degraded-arm"];

/**
 * ENTRY EXPORT (the name is load-bearing — see the module doc). PURE over its two supplied
 * corpora: `verdictRows` (from {@link mineVerdictRows}) and `gitDump` (the raw text from
 * `defaultVerdictCalibrationGitLog`, run-task.ts) — no I/O of its own.
 *
 * `opts.gitReadError`, when set, degrades EVERY row to UNMEASURABLE naming that error rather
 * than attempting to search an empty/partial dump — the same "a live-file-only zero is not
 * proof of prevention" discipline lib/rule-efficacy.ts's `ruleEfficacyReport` applies to an
 * unreadable ledger union, applied here to an unreadable git history.
 *
 * FALSIFIER-shaped by construction (design (v)): a fixture pair where a full-PASS merge is
 * reverted inside the window classifies as a miss (`revertedCount` includes it); the same
 * revert dated OUTSIDE the window does not; a fix-typed commit with zero file overlap and no id
 * citation attributes to NOTHING; and an empty `verdictRows` prints every class at `total: 0`
 * with both rates `null`, never a false-healthy 0%.
 */
export function verdictCalibrationReport(
  verdictRows: readonly VerdictRow[],
  gitDump: string,
  opts: { policy?: AttributionPolicy; minPopulationFloor?: number; gitReadError?: string } = {},
): VerdictCalibrationReport {
  const policy = opts.policy ?? ATTRIBUTION_POLICY;
  const minPopulationFloor = opts.minPopulationFloor ?? MIN_POPULATION_FLOOR;
  const commits = opts.gitReadError ? [] : parseGitEventDump(gitDump);
  // W1-T6301 — parse once, index once: every row below looks its task id up in this index
  // instead of re-lowercasing and re-matching every commit per row.
  const index = buildCommitIndex(commits);

  const totals = new Map<VerdictClass, { total: number; reverted: number; fixed: number; lanes: Set<string>; taskIds: string[] }>(
    VERDICT_CLASSES.map((c) => [c, { total: 0, reverted: 0, fixed: 0, lanes: new Set<string>(), taskIds: [] }]),
  );
  const laneTotals = new Map<string, { verdictClass: VerdictClass; lane: string; total: number; reverted: number; fixed: number; taskIds: string[] }>();
  const modelTotals = new Map<string, { total: number; reverted: number; fixed: number; taskIds: string[] }>();
  const unmeasurable: UnmeasurableRow[] = [];
  const unmeasurableByCause: Record<UnmeasurableCause, number> = {
    "no-head-sha": 0,
    "no-review-posted": 0,
    "merge-sha-unrecoverable": 0,
    "git-history-unavailable": 0,
  };
  const pushUnmeasurable = (row: Pick<VerdictRow, "taskId" | "headSha">, why: string, cause: UnmeasurableCause): void => {
    unmeasurable.push({ taskId: row.taskId, headSha: row.headSha, why, cause });
    unmeasurableByCause[cause] += 1;
  };

  for (const row of verdictRows) {
    if (opts.gitReadError) {
      pushUnmeasurable(row, `git history unavailable: ${opts.gitReadError}`, "git-history-unavailable");
      continue;
    }
    if (row.verdictClass === null) {
      pushUnmeasurable(
        row,
        row.classifyWhy ?? "verdict class could not be determined from the ledger",
        // row.unjoinableCause is set by mineVerdictRows for both its own drop shapes; a
        // hand-built VerdictRow (fixtures, other callers) that sets verdictClass: null without it
        // falls back to the pre-existing "no matching review.posted line" reading.
        row.unjoinableCause ?? "no-review-posted",
      );
      continue;
    }
    const merge = locateMergeCommit(index, row.taskId, row.armedTs);
    if (merge === undefined) {
      pushUnmeasurable(
        row,
        `no commit on the read git history cites ${row.taskId} at or after its arm timestamp ` +
          `(${row.armedTs}) — the merge sha could not be recovered`,
        "merge-sha-unrecoverable",
      );
      continue;
    }
    const bucket = totals.get(row.verdictClass)!;
    bucket.total += 1;
    bucket.taskIds.push(row.taskId);
    // W1-T2258 — every row is counted regardless of lane (never a second silent drop), but the
    // LANE it came from travels with the bucket so the rate below can refuse to blend lanes.
    const lane = row.lane ?? "review";
    bucket.lanes.add(lane);
    const key = `${lane}\0${row.verdictClass}`;
    const laneBucket = laneTotals.get(key) ?? { verdictClass: row.verdictClass, lane, total: 0, reverted: 0, fixed: 0, taskIds: [] };
    laneBucket.total += 1;
    laneBucket.taskIds.push(row.taskId);
    laneTotals.set(key, laneBucket);
    const modelKey = row.reviewerModel ?? UNREADABLE_REVIEWER_MODEL;
    const modelBucket = modelTotals.get(modelKey) ?? { total: 0, reverted: 0, fixed: 0, taskIds: [] };
    modelBucket.total += 1;
    modelBucket.taskIds.push(row.taskId);
    modelTotals.set(modelKey, modelBucket);
    if (wasReverted(index, merge, row.taskId, policy.windowDays)) {
      bucket.reverted += 1;
      laneBucket.reverted += 1;
      modelBucket.reverted += 1;
    }
    if (hasFollowupFix(index, merge, row.taskId, policy.windowDays)) {
      bucket.fixed += 1;
      laneBucket.fixed += 1;
      modelBucket.fixed += 1;
    }
  }

  const classes: ClassOutcome[] = VERDICT_CLASSES.map((verdictClass) => {
    const b = totals.get(verdictClass)!;
    const belowFloor = b.total < minPopulationFloor;
    const mixedLane = b.lanes.size > 1;
    const refuseRate = belowFloor || mixedLane;
    const rateRefusedReason: ClassOutcome["rateRefusedReason"] = !refuseRate
      ? undefined
      : belowFloor
        ? "below-population-floor"
        : "mixed-lane-population";
    return {
      verdictClass,
      total: b.total,
      revertedCount: b.reverted,
      followupFixedCount: b.fixed,
      revertRate: refuseRate ? null : b.reverted / b.total,
      followupFixRate: refuseRate ? null : b.fixed / b.total,
      lanes: b.lanes.size === 0 ? "none" : Array.from(b.lanes).sort().join(", "),
      taskIds: b.taskIds,
      ...(rateRefusedReason ? { rateRefusedReason } : {}),
    };
  });

  const armsClassified = classes.reduce((sum, c) => sum + c.total, 0);

  const byLane: LaneClassOutcome[] = [...laneTotals.values()]
    .sort((a, b) => a.lane.localeCompare(b.lane) || VERDICT_CLASSES.indexOf(a.verdictClass) - VERDICT_CLASSES.indexOf(b.verdictClass))
    .map((b) => ({
      verdictClass: b.verdictClass,
      lane: b.lane,
      lanes: b.lane,
      total: b.total,
      revertedCount: b.reverted,
      followupFixedCount: b.fixed,
      revertRate: b.total < minPopulationFloor ? null : b.reverted / b.total,
      followupFixRate: b.total < minPopulationFloor ? null : b.fixed / b.total,
      ...(b.total < minPopulationFloor ? { rateRefusedReason: "below-population-floor" as const } : {}),
      taskIds: b.taskIds,
    }));

  const byReviewerModel: ReviewerModelOutcome[] = [...modelTotals]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reviewerModel, b]) => ({
      reviewerModel,
      total: b.total,
      revertedCount: b.reverted,
      followupFixedCount: b.fixed,
      revertRate: b.total < minPopulationFloor ? null : b.reverted / b.total,
      followupFixRate: b.total < minPopulationFloor ? null : b.fixed / b.total,
      taskIds: b.taskIds,
    }));

  return { policy, minPopulationFloor, classes, byLane, byReviewerModel, unmeasurable, armsSeen: verdictRows.length, armsClassified, unmeasurableByCause };
}


// ── W1-T12425: one outcome row per measured head ─────────────────────────────────────────────

/** The ledger step of one head's post-merge outcome. Written by the measurement cadence; the
 *  judge calibration reader joins it to typed answers by head. No gate, route or judge reads it. */
export const VERDICT_OUTCOME_STEP = "verdict_calibration.outcome" as const;

/** The three outcome kinds, worst first: a head with a reverted or followup_fixed row is never clean. */
export const VERDICT_OUTCOME_KINDS = ["reverted", "followup_fixed", "clean"] as const;
export type VerdictOutcomeKind = (typeof VERDICT_OUTCOME_KINDS)[number];

export interface VerdictOutcomeRow {
  step: typeof VERDICT_OUTCOME_STEP;
  task_id: string;
  head_sha: string;
  merge_sha: string;
  outcome: VerdictOutcomeKind;
  window_days: number;
  /** On a `followup_fixed` row: whether a fix in the window names the task. False means that it only changed the same files. */
  fix_cites_task?: boolean;
}

/** What a head's outcome rows say about the reviews that passed it. `unsettled` answers neither way. */
export type SettledVerdict = "faulty" | "sound" | "unsettled";

/**
 * A revert or a fix that names the task shows a fault. A clean row and nothing else shows none. A fix that only changed the same
 * files settles nothing: of 1,419 merges measured on 2026-12-27, 81% had one inside the window and 6% had a fix naming the task.
 */
export function settledVerdict(rows: ReadonlyArray<{ outcome: VerdictOutcomeKind; fix_cites_task?: boolean }>): SettledVerdict {
  if (rows.some((r) => r.outcome === "reverted" || (r.outcome === "followup_fixed" && r.fix_cites_task === true))) return "faulty";
  return rows.length > 0 && rows.every((r) => r.outcome === "clean") ? "sound" : "unsettled";
}

/** The heads whose recorded outcomes settle nothing. A head with no outcome row is not one of them: nothing was read about it. */
export function unsettledHeads(outcomes: ReadonlyArray<Pick<VerdictOutcomeRow, "head_sha" | "outcome" | "fix_cites_task">>): Set<string> {
  const byHead = new Map<string, Array<{ outcome: VerdictOutcomeKind; fix_cites_task?: boolean }>>();
  for (const o of outcomes) byHead.set(o.head_sha, [...(byHead.get(o.head_sha) ?? []), o]);
  return new Set([...byHead].filter(([, rows]) => settledVerdict(rows) === "unsettled").map(([head]) => head));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The key of one (head, kind) pair in {@link verdictOutcomeRows}' `recorded` set. */
export const verdictOutcomeKey = (headSha: string, kind: VerdictOutcomeKind): string => `${headSha}\0${kind}`;

export const isVerdictOutcomeKind = (value: unknown): value is VerdictOutcomeKind =>
  typeof value === "string" && (VERDICT_OUTCOME_KINDS as readonly string[]).includes(value);

/** One ledger row as an outcome row's join fields, or undefined when it is another row. */
export function verdictOutcomeOf(row: Record<string, unknown>): Omit<VerdictOutcomeRow, "step" | "window_days"> | undefined {
  if (row.step !== VERDICT_OUTCOME_STEP || typeof row.head_sha !== "string" || !isVerdictOutcomeKind(row.outcome)) return undefined;
  return {
    task_id: String(row.task_id ?? ""), head_sha: row.head_sha, merge_sha: typeof row.merge_sha === "string" ? row.merge_sha : "", outcome: row.outcome,
    ...(typeof row.fix_cites_task === "boolean" ? { fix_cites_task: row.fix_cites_task } : {}),
  };
}

/** The key of a recorded followup_fixed row whose fix names the task, and of one written before rows said so. */
const namedFixKey = (headSha: string): string => `${headSha}\0followup_fixed\0names-task`;
const unsaidFixKey = (headSha: string): string => `${headSha}\0followup_fixed\0unsaid`;

/** The (head, kind) pairs already recorded in raw ledger lines (a ledger union's matches). A followup_fixed row counts only when it
 *  says whether its fix names the task: {@link verdictOutcomeRows} writes the head once more with that answer. */
export function recordedVerdictOutcomes(rawLines: Iterable<string>): Set<string> {
  const recorded = new Set<string>();
  for (const raw of rawLines) {
    const line = parseLedgerJson(raw);
    if (line?.step !== VERDICT_OUTCOME_STEP || typeof line.head_sha !== "string" || !line.head_sha) continue;
    if (!isVerdictOutcomeKind(line.outcome)) continue;
    if (line.outcome === "followup_fixed" && typeof line.fix_cites_task !== "boolean") {
      recorded.add(unsaidFixKey(line.head_sha));
      continue;
    }
    recorded.add(verdictOutcomeKey(line.head_sha, line.outcome));
    if (line.outcome === "followup_fixed" && line.fix_cites_task === true) recorded.add(namedFixKey(line.head_sha));
  }
  return recorded;
}

/**
 * Outcome rows require a verdict class, a head and a merge commit. When both PR numbers are
 * readable, the merge must name the reviewed PR and only its latest pre-merge arm qualifies.
 * Older history with a missing number uses the task join. Per head: `reverted` for a revert inside the window, `followup_fixed`
 * for a follow-up fix inside the window, and `clean` only when the merge is older than the window
 * at `now` and has neither. A pair in `recorded` gives no row, except that a fix naming the task
 * gives one after a row that said none did. A head with a recorded reverted or followup_fixed row
 * never gets clean. A merge younger than the window with neither
 * gives no row yet. Pure: the caller reads the git history and the ledger.
 */
export function verdictOutcomeRows(
  verdictRows: readonly VerdictRow[],
  gitDump: string,
  opts: { now: Date; policy?: AttributionPolicy; recorded: ReadonlySet<string> },
): VerdictOutcomeRow[] {
  const policy = opts.policy ?? ATTRIBUTION_POLICY;
  const nowMs = opts.now.getTime();
  const index = buildCommitIndex(parseGitEventDump(gitDump));
  type MatchedArm = { taskId: string; headSha: string; merge: number; armedMs: number; samePr: boolean };
  const matched: MatchedArm[] = [];
  const latestByMerge = new Map<number, MatchedArm>();
  for (const row of verdictRows) {
    if (row.verdictClass === null || !row.headSha) continue;
    const merge = locateMergeCommit(index, row.taskId, row.armedTs, row.prNumber);
    if (merge === undefined) continue;
    const samePr = row.prNumber !== undefined && prNumberFromSquashSubject(index.commits[merge]!.subject) === row.prNumber;
    const armedMs = Date.parse(row.armedTs);
    if (samePr && armedMs > index.tsMs[merge]!) continue;
    const arm = { taskId: row.taskId, headSha: row.headSha, merge, armedMs, samePr };
    matched.push(arm);
    if (samePr && armedMs >= (latestByMerge.get(merge)?.armedMs ?? -Infinity)) latestByMerge.set(merge, arm);
  }

  const heads = new Map<string, { taskId: string; mergeSha: string; kinds: Set<VerdictOutcomeKind>; named: boolean }>();
  for (const arm of matched) {
    const { taskId, headSha, merge, samePr } = arm;
    if (samePr && latestByMerge.get(merge) !== arm) continue;
    const kinds = new Set<VerdictOutcomeKind>();
    if (wasReverted(index, merge, taskId, policy.windowDays)) kinds.add("reverted");
    const fix = followupFixOf(index, merge, taskId, policy.windowDays);
    if (fix !== undefined) kinds.add("followup_fixed");
    if (kinds.size === 0 && nowMs > index.tsMs[merge]! + policy.windowDays * DAY_MS) kinds.add("clean");
    const prior = heads.get(headSha);
    if (prior) {
      for (const kind of kinds) prior.kinds.add(kind);
      prior.named ||= fix === "names-task";
    } else heads.set(headSha, { taskId, mergeSha: index.commits[merge]!.sha, kinds, named: fix === "names-task" });
  }
  const out: VerdictOutcomeRow[] = [];
  for (const [head, { taskId, mergeSha, kinds, named }] of heads) {
    const bad = opts.recorded.has(unsaidFixKey(head)) ||
      (["reverted", "followup_fixed"] as const).some((kind) => kinds.has(kind) || opts.recorded.has(verdictOutcomeKey(head, kind)));
    for (const kind of VERDICT_OUTCOME_KINDS) {
      const written = opts.recorded.has(kind === "followup_fixed" && named ? namedFixKey(head) : verdictOutcomeKey(head, kind));
      if (!kinds.has(kind) || written || (kind === "clean" && bad)) continue;
      out.push({ step: VERDICT_OUTCOME_STEP, task_id: taskId, head_sha: head, merge_sha: mergeSha, outcome: kind, window_days: policy.windowDays,
        ...(kind === "followup_fixed" ? { fix_cites_task: named } : {}) });
    }
  }
  return out;
}

// ── W1-T3082: drift bands, classification, escalation ──────────────────────────────────────────
//
// See the module header's "DRIFT NOW REACHES THE INBOX" paragraph for the design. Everything
// below is data + pure classification + a single gated write, mirroring lib/rule-efficacy.ts's
// own report/escalate split exactly (`ruleEfficacyReport` pure, `escalateRepeatingRules` the one
// write) — this module's `verdictCalibrationReport` stays just as pure; nothing below is called
// from inside it.

/** One class's revert-rate and follow-up-fix-rate ceilings — a measured rate ABOVE either, WITH a
 *  population at or above {@link MIN_POPULATION_FLOOR}, is DRIFTED (design (i)). */
export interface DriftBand {
  readonly revertRateCeiling: number;
  readonly followupFixRateCeiling: number;
}

export type DriftBands = Record<VerdictClass, DriftBand>;

/** THE starting bands (design (i): "bounded, origin: net-new") — mirrored as data in
 *  plan/policy.yaml's `verdictCalibration.driftBands` rows, moving either is a reviewed plan
 *  diff, the same "data, not a hidden constant" discipline {@link ATTRIBUTION_POLICY} follows.
 *  TIGHTEST on `degraded-arm` (zero proofs executed — the class W1-T437's autonomy dial trusts
 *  least already), LOOSEST on `full-pass` (a clean verdict, the class the dial should trust
 *  most) — a rising rate on the WEAK class is the one this task exists to surface first (the
 *  module header's "routing question" paragraph). */
export const DEFAULT_DRIFT_BANDS: DriftBands = {
  "full-pass": { revertRateCeiling: 0.2, followupFixRateCeiling: 0.3 },
  "keyword-floor": { revertRateCeiling: 0.15, followupFixRateCeiling: 0.25 },
  "degraded-arm": { revertRateCeiling: 0.1, followupFixRateCeiling: 0.2 },
};

/** Which ceiling(s) a {@link DriftedClass} exceeded — a class can exceed both at once, so this is
 *  an array, never a single enum that would force a caller to pick one. */
export type DriftReason = "revert-rate" | "followup-fix-rate";

/** One {@link VerdictClass} whose MEASURED rate exceeded its {@link DriftBand} — never a class
 *  whose rate was refused (see {@link classifyVerdictDrift}'s own doc: "below the floor is never
 *  drifted"). Carries everything {@link escalateVerdictCalibrationDrift}'s proposal text needs:
 *  the rate, the denominator (`total`), and the NAMED members (`taskIds`) — P48's own "a rate
 *  must carry its membership" clause, restated at the escalation boundary. */
export interface DriftedClass {
  verdictClass: VerdictClass;
  total: number;
  revertRate: number;
  followupFixRate: number;
  band: DriftBand;
  reasons: readonly DriftReason[];
  taskIds: readonly string[];
}

/** Why a class did NOT drift — `"within-bands"` for a genuinely clean measured pass, or the SAME
 *  {@link ClassOutcome.rateRefusedReason} that already refused its rate (design (i): a refused
 *  rate is never treated as drifted, whatever it might have read had it cleared the floor). */
export type WithinBandsReason = "within-bands" | "below-population-floor" | "mixed-lane-population";

export interface WithinBandsClass {
  verdictClass: VerdictClass;
  total: number;
  reason: WithinBandsReason;
}

export interface VerdictDriftClassification {
  /** Every class whose measured rate exceeded its band — see {@link DriftedClass}. */
  drifted: DriftedClass[];
  /** Every OTHER class, one entry each, always all three minus however many drifted — an empty
   *  corpus reports every class here as `"below-population-floor"`, never omitted (P48). */
  withinBands: WithinBandsClass[];
}

/**
 * Classify each of `report.classes` as DRIFTED or within bands (design (i)). A class whose rate
 * was REFUSED — {@link ClassOutcome.revertRate}/{@link ClassOutcome.followupFixRate} is `null`,
 * whether for `"below-population-floor"` or `"mixed-lane-population"` — is ALWAYS within bands,
 * carrying that reason: "an anecdote is not a rate" (P48) means a thin class is never judged
 * against a ceiling it does not yet have enough rows to measure honestly. Pure — no I/O, the same
 * discipline {@link verdictCalibrationReport} itself follows.
 */
export function classifyVerdictDrift(report: VerdictCalibrationReport, bands: DriftBands): VerdictDriftClassification {
  const drifted: DriftedClass[] = [];
  const withinBands: WithinBandsClass[] = [];
  for (const c of report.classes) {
    if (c.revertRate === null || c.followupFixRate === null) {
      withinBands.push({ verdictClass: c.verdictClass, total: c.total, reason: c.rateRefusedReason ?? "below-population-floor" });
      continue;
    }
    const band = bands[c.verdictClass];
    const reasons: DriftReason[] = [];
    if (c.revertRate > band.revertRateCeiling) reasons.push("revert-rate");
    if (c.followupFixRate > band.followupFixRateCeiling) reasons.push("followup-fix-rate");
    if (reasons.length === 0) {
      withinBands.push({ verdictClass: c.verdictClass, total: c.total, reason: "within-bands" });
      continue;
    }
    drifted.push({
      verdictClass: c.verdictClass,
      total: c.total,
      revertRate: c.revertRate,
      followupFixRate: c.followupFixRate,
      band,
      reasons,
      taskIds: c.taskIds,
    });
  }
  return { drifted, withinBands };
}

/** Deterministic from (class, window) — the dedup key {@link escalateVerdictCalibrationDrift}
 *  checks against the registry's own contents before drafting anything, the same idempotence
 *  {@link import("./rule-efficacy.js").ruleEfficacyProposalId} gives a repeating rule. `window` is
 *  caller-supplied (lib/measurement-cadence.ts derives it from the fire date) so the SAME drift
 *  is not re-raised every six hours, and a later window's still-drifted class raises a fresh,
 *  distinct proposal rather than silently reusing a stale one (the falsifier's own "PROVE IT
 *  LOAD-BEARING" clause: remove this key from the dedup and the same fixture run twice in one
 *  window drafts two proposals instead of one). */
export function verdictCalibrationDriftProposalId(verdictClass: VerdictClass, window: string): string {
  return `verdict-calibration:${verdictClass}:${window}`;
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function driftProposalSummary(d: DriftedClass, window: string): string {
  const reasonText = d.reasons
    .map((r) =>
      r === "revert-rate"
        ? `revert rate ${formatPct(d.revertRate)} exceeds the ${formatPct(d.band.revertRateCeiling)} ceiling`
        : `follow-up-fix rate ${formatPct(d.followupFixRate)} exceeds the ${formatPct(d.band.followupFixRateCeiling)} ceiling`,
    )
    .join("; ");
  return (
    `verdict-calibration drift: "${d.verdictClass}" (window ${window}) — ${reasonText}, over ${d.total} measured ` +
    `merge(s): ${d.taskIds.join(", ")} (rmd verdict-calibration). Advisory only — W1-T437's autonomy dial is not moved.`
  );
}

/**
 * Draft ONE inbox proposal per DRIFTED class, through {@link updateProposalRegistry} — the W1-T240
 * single-writer helper, never a hand-rolled JSON write, the SAME transport
 * {@link import("./rule-efficacy.js").escalateRepeatingRules} already uses for a repeating rule.
 * IDEMPOTENT by (class, window) — see {@link verdictCalibrationDriftProposalId}. Returns the
 * proposals ACTUALLY written, or `null` when nothing needed drafting (empty `drifted`, or every
 * drifted class already carries an open proposal for this window) — the common, already-
 * consistent case, which (per `updateProposalRegistry`'s own contract) never touches disk.
 *
 * PROPOSES ONLY: this never files a task, never re-verdicts anything, and never moves W1-T437's
 * autonomy dial — the inbox's own tiering and the operator's ratification own this proposal's
 * fate from here (auto-filing a task from a metric is the laundering shape Law 5 forbids).
 */
export function escalateVerdictCalibrationDrift(
  drifted: readonly DriftedClass[],
  window: string,
  registryPath: string,
  opts?: UpdateProposalRegistryOpts,
): Proposal[] | null {
  if (drifted.length === 0) return null;

  return updateProposalRegistry(
    registryPath,
    (current) => {
      const existingIds = new Set(current.map((p) => p.id));
      const additions: Proposal[] = [];
      for (const d of drifted) {
        const id = verdictCalibrationDriftProposalId(d.verdictClass, window);
        if (existingIds.has(id)) continue; // already open for this (class, window) — idempotent
        additions.push({ id, summary: driftProposalSummary(d, window), evidenceAnchors: [] });
      }
      return additions.length > 0 ? [...current, ...additions] : null;
    },
    opts,
  );
}

/** One `verdict_calibration.drift` or `verdict_calibration.within_bands` ledger row — design
 *  (iii): "so the retro can show the rung fired" even on a clean pass, never only on a drifted
 *  one. Deliberately untyped past `step`/`verdict_class`/`window`/`total` (`[k: string]:
 *  unknown`) — the caller (lib/measurement-cadence.ts) spreads this straight onto an
 *  `appendLedger` line, which is itself an open record. */
export interface VerdictCalibrationLedgerLine {
  step: "verdict_calibration.drift" | "verdict_calibration.within_bands";
  verdict_class: VerdictClass;
  window: string;
  total: number;
  [k: string]: unknown;
}

/**
 * Build the ledger rows for one classification pass — PURE, no I/O (the caller appends them).
 * ONE row per class, always: a drifted class gets `verdict_calibration.drift` naming its rate,
 * denominator and members; every other class gets `verdict_calibration.within_bands` naming why
 * it did not drift — and when that reason is `"below-population-floor"`, `population_floor`
 * carries the floor itself, so "too thin to judge" is never confused with "measured and clean"
 * (acceptance criterion 2: "the ledger says within_bands with the floor named").
 */
export function verdictCalibrationDriftLedgerLines(
  classification: VerdictDriftClassification,
  window: string,
  minPopulationFloor: number,
): VerdictCalibrationLedgerLine[] {
  const lines: VerdictCalibrationLedgerLine[] = [];
  for (const d of classification.drifted) {
    lines.push({
      step: "verdict_calibration.drift",
      verdict_class: d.verdictClass,
      window,
      total: d.total,
      revert_rate: d.revertRate,
      followup_fix_rate: d.followupFixRate,
      reasons: d.reasons,
      task_ids: d.taskIds,
    });
  }
  for (const w of classification.withinBands) {
    lines.push({
      step: "verdict_calibration.within_bands",
      verdict_class: w.verdictClass,
      window,
      total: w.total,
      reason: w.reason,
      ...(w.reason === "below-population-floor" ? { population_floor: minPopulationFloor } : {}),
    });
  }
  return lines;
}
