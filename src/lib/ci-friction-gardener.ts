import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { checkoutHeadStamp } from "./checkout-head.js";
import { RULE_SUITE_NAME_RE } from "./ci-parity.js";
import { escalationTaskId, ghIssueGatewayAsync, hostEscalationDestination, labelledIssuesRestArgs, NEEDS_HUMAN_LABEL, parseLabelledIssuesRest, type Escalation } from "./escalate.js";
import type { GardenAction, GardenCheckout, GardenerDeps, GardenSpec } from "./gardener.js";
import { prepareGardenTaskIds, gardenRefusedAt, gardenLedgerBucket, gardenUnitJournal, type GardenTaskIdMinter } from "./gardener.js";
import { writeAtomic } from "./fs-race-safe.js";
import { ensureHeldTokenFresh } from "./github-app.js";
import { ghExec, ghTextAsync } from "./github-transport.js";
import { gateFireRatesPath, type GateFireRate, type GateFireRateReport } from "./gate-fire-rate.js";
import { ledgerLivePath, ledgerRotationDigests, ledgerRotationEntries, readLedgerUnionRecordsSync, type LedgerGrepFsDeps, type LedgerRotationHook } from "./ledger-union.js";
import { readOriginMainSha } from "./inbox.js";
import { loadPlanFromYaml, newTestPath, type Task } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { planDestinationRepository } from "./plan-destination.js";
import { readGardenerOrigin } from "./worker-containment.js";
import { proofResolvabilityViolations } from "./task-linter.js";
import { machineShardFilingRefusal, machineShardLandingGuard, machineShardLint, renderMachineShard } from "./machine-filing.js";
import { medianCount, retirementReopensAt, type RetirementDated } from "./mechanical-rulings.js";
import {
  CI_FRICTION_ESCALATE_RUNG,
  CI_FRICTION_REMEDIES_DOC,
  ciFrictionCauseState,
  ciFrictionRemedyRationale,
  ciFrictionRungOrigin,
  conflictRemedyFile,
  locateCiFrictionOwner,
  remedyProofSuite,
  ownerSearchTerms,
  reviewStatusWithoutMechanism,
  coverageRefusalWithoutMechanism,
  scannerWarningWithoutMechanism,
  censusRefusalWithoutMechanism,
  parseCiFrictionOrigin,
  type CiFrictionCauseState,
  type CiFrictionOwner,
  type CiFrictionOwnershipEvidence,
  type CiFrictionRemedyTask,
  type OwnerSearch,
  type RemedyRound,
  type ReplayStep,
  replayCiFrictionLadder,
  isPreopenCause,
} from "./ci-friction-remedy.js";
import { slug as kebabSlug } from "./feedback-docket.js";
import { redAttribution } from "./fix-outcome.js";
import { testSourcePaths } from "./flake-incident-gardener.js";
import { BROKEN_SUITE_STEP } from "./preopen-gate-health.js";
import { trailerTaskIds } from "./field-trials-github.js";
import type { LedgerRecord } from "./retro.js";
import type { PreventionSourceRegistration } from "./prevention-source-evidence.js";
import { unfinishedTestFileReader } from "./unfinished-test-file.js";

/**
 * CI friction is ranked by recency-weighted PR minutes, never fire count.
 * Ledger rounds measure checks, main merges, conflicts and refused commits; merged manual fixes
 * add explicitly labeled median proxies. Gate reports supply measured check minutes.
 * Remedies enter the governed plan through the existing ladder, not a direct code-writing path.
 * Unreadable history refuses the pass; unreadable manual evidence is reported independently.
 */

/** A scorecard older than this prices no record: its gardener has stopped, so what a cause costs now is unmeasured. */
const CI_FRICTION_SCORECARD_FRESH_MS = 24 * 3_600_000;

/**
 * What the gardener's newest scorecard says one cause costs, beside what a fix costs, for the machine-filing judge.
 * Undefined whenever either is unmeasured: no fresh scorecard, a scorecard with no floor, or a cause that
 * {@link ciFrictionPaybackMinutes} left out.
 */
export function ciFrictionCostReading(records: readonly LedgerRecord[], key: string, nowMs: number): { minutes: number; floor: number; remedies: number; at: string } | undefined {
  let newest: LedgerRecord | undefined;
  for (const row of records) {
    if (row.step === "ci-friction.scorecard" && !(Date.parse(String(row.ts)) <= Date.parse(String(newest?.ts)))) newest = row;
  }
  const at = String(newest?.ts);
  if (newest === undefined || !(nowMs - Date.parse(at) <= CI_FRICTION_SCORECARD_FRESH_MS)) return undefined;
  const floor = newest.cost_floor as Partial<CiFrictionPayback> | undefined;
  const minutes = floor?.causes?.[key];
  return typeof floor?.minutes === "number" && typeof floor.remedies === "number" && typeof minutes === "number"
    ? { minutes, floor: floor.minutes, remedies: floor.remedies, at } : undefined;
}

// ── Pricing: rounds → causes, never fire count ──────────────────────────────────────────────

export type CiFrictionCauseKind = "check" | "main_merge" | "conflict" | "fix_refusal" | "hand_fix" | "preopen";

export type CiFrictionHandFix = { pr: number; at: string; files: string[] };
export type CiFrictionHandFixRead = { state: "observed"; fixes: CiFrictionHandFix[]; asOf?: string; source?: "cache" | "api" } | { state: "unmeasured"; reason: string; fixes: CiFrictionHandFix[] };

/** One paginated list, walked newest-updated-first. The cache keeps a `cursor` (the newest `updated_at` the last read
 *  saw) and the `mainSha` that read was made against. A hand fix is a merged PR, so it can only arrive with a new
 *  commit on origin/main: while that sha is unchanged the cached fixes answer with no gh call; once it moved, the
 *  walk stops at the first page older than the cursor and merges into the cached fixes. Source changes come from
 *  local merge commits, not N PR API reads. */
export function readCiFrictionHandFixes(
  repoRoot: string, stateDir: string, owner: string, repo: string, clock: Clock = systemClock,
  run: (command: string, args: string[]) => string = (command, args) => command === "gh" ? ghExec(args, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) : execFileSync(command, args, { cwd: repoRoot, encoding: "utf8", timeout: 60_000, maxBuffer: 64 * 1024 * 1024 }),
  originMain: (root: string) => string | undefined = readOriginMainSha,
): CiFrictionHandFixRead {
  const since = clock.now() - 14 * 86_400_000;
  const safeFile = (file: unknown): file is string => typeof file === "string" && /^(src|scripts)\/[\w./-]+$/.test(file) && !file.split("/").includes("..");
  try {
    const path = join(stateDir, "ci-friction-hand-fixes.json");
    const cached = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    const valid = cached?.repository === `${owner}/${repo}` && cached.state === "observed" && Array.isArray(cached.fixes) &&
      cached.fixes.every((fix: CiFrictionHandFix) => Number.isSafeInteger(fix.pr) && Number.isFinite(Date.parse(fix.at)) && Array.isArray(fix.files) && fix.files.every(safeFile));
    const cursor = valid && typeof cached.cursor === "string" && Number.isFinite(Date.parse(cached.cursor)) ? Date.parse(cached.cursor) : undefined;
    // Read before the walk: a commit that lands during it leaves the stored sha behind, so the next read is due.
    const mainSha = originMain(repoRoot);
    if (valid && cursor !== undefined && mainSha !== undefined && mainSha === cached.mainSha && Number.isFinite(Date.parse(cached.asOf)))
      return { state: "observed", fixes: cached.fixes.filter((fix: CiFrictionHandFix) => Date.parse(fix.at) >= since), asOf: cached.asOf, source: "cache" };
    const fixes = new Map<number, CiFrictionHandFix>();
    const byPr: Record<string, { sha: string; files: string[] }> = {};
    if (valid && cursor !== undefined)
      for (const fix of cached.fixes as CiFrictionHandFix[]) {
        if (Date.parse(fix.at) < since) continue;
        fixes.set(fix.pr, { pr: fix.pr, at: fix.at, files: [...fix.files] });
        const known = cached.byPr?.[fix.pr];
        if (typeof known?.sha === "string" && Array.isArray(known.files) && known.files.every(safeFile)) byPr[fix.pr] = { sha: known.sha, files: [...known.files] };
      }
    // A cursor stops the walk at the first page older than it; the window edge still bounds a very old cache.
    const stopAt = Math.max(cursor ?? -Infinity, since);
    let newest = cursor ?? -Infinity;
    let newestAt: string | undefined = cursor === undefined ? undefined : cached.cursor;
    for (let page = 1; ; page++) {
      const rows = JSON.parse(run("gh", ["api", `repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`]));
      if (!Array.isArray(rows)) throw new Error("hand-fix PR list is not an array");
      for (const row of rows) {
        if (!Number.isSafeInteger(row.number) || typeof row.updated_at !== "string" || !Number.isFinite(Date.parse(row.updated_at)))
          throw new Error("hand-fix PR list has an invalid identity or timestamp");
        if (Date.parse(row.updated_at) > newest) { newest = Date.parse(row.updated_at); newestAt = row.updated_at; }
        if (!/^run-unfiled-/.test(row.head?.ref ?? "") || !/^fix(?:\([^)]*\))?!?:/.test(row.title ?? "") || !row.merged_at) continue;
        const at = Date.parse(row.merged_at); // expiring-fixture: exempt -- tests inject Clock and exercise both window boundaries
        if (!Number.isFinite(at) || at < since || at > clock.now()) continue;
        if (!/^[0-9a-f]{40}$/.test(row.merge_commit_sha ?? "")) throw new Error(`hand-fix PR #${row.number} has no merge commit`);
        const prior = cached?.repository === `${owner}/${repo}` ? cached.byPr?.[row.number] : undefined;
        const files: string[] = prior?.sha === row.merge_commit_sha && Array.isArray(prior.files) && prior.files.every(safeFile) ? prior.files :
          run("git", ["diff-tree", "--no-commit-id", "--name-only", "-r", row.merge_commit_sha])
            .trim().split("\n").filter(safeFile);
        byPr[row.number] = { sha: row.merge_commit_sha, files: [...new Set<string>(files)] };
        fixes.set(row.number, { pr: row.number, at: row.merged_at, files: [...new Set(files)] });
      }
      if (rows.length < 100 || Date.parse(rows.at(-1).updated_at) < stopAt) break;
    }
    const result: CiFrictionHandFixRead = { state: "observed", fixes: [...fixes.values()].sort((a, b) => a.pr - b.pr), asOf: clock.iso(), source: "api" };
    // The cursor moves only here, after every page was read; a throw above leaves the cache as it was.
    writeAtomic(path, JSON.stringify({ ...result, repository: `${owner}/${repo}`, byPr, cursor: newestAt ?? clock.iso(),...(mainSha === undefined ? {} : { mainSha }) }) + "\n");
    return result;
  } catch (error) {
    return { state: "unmeasured", reason: String((error as Error)?.message ?? error), fixes: [] };
  }
}

/** The test file a round's cause names (`test:test/<path>.test.<ext>[:flaky]`), or undefined for any other cause. */
const roundTestFile = (round: CiFrictionRound): string | undefined =>
  round.cause.kind === "check" ? /^test:(test\/[\w./-]+\.test\.[mc]?[jt]s)(?::flaky)?$/.exec(round.cause.name)?.[1] : undefined;

/** A cause left with no round because each was its own pull request's red, and the paths each diff reached. */
export interface CiFrictionOwnRedDrop { cause: string; prs: number[]; reached: Record<string, string[]> }
export interface CiFrictionOwnRedRead {
  kept: CiFrictionRound[];
  dropped: CiFrictionOwnRedDrop[];
  /** Pull requests whose diff could not be read, and why: their rounds are kept and priced. */
  unread: Array<{ pr: number; reason: string }>;
}

/** W1-T13525: a test file's red on a pull request whose OWN diff reaches that test is the PR's development, not friction.
 *  A round is dropped when its pull request ADDED the failing test (W1-T9823 was filed on #12294's round, the PR that
 *  created its test) or when {@link redAttribution} over the PR's changed paths and the test's runtime import closure
 *  answers `diff-reaches` with the test file or one of the src/ or scripts/ modules it imports. A round whose diff is
 *  unread, or reaches neither, is kept. */
export function withoutOwnRedRounds(
  rounds: readonly CiFrictionRound[],
  search: Pick<CiFrictionOwnerSearch, "addedByPr" | "readSource" | "readPrChangedPaths">,
): CiFrictionOwnRedRead {
  const reads = new Map<number, readonly string[] | undefined>();
  const unread: CiFrictionOwnRedRead["unread"] = [];
  const pathsOf = (pr: number, headSha: string | undefined): readonly string[] | undefined => {
    if (!search.readPrChangedPaths) return undefined;
    if (reads.has(pr)) return reads.get(pr);
    let paths: readonly string[] | undefined;
    try {
      paths = search.readPrChangedPaths(pr, headSha);
    } catch (error) {
      unread.push({ pr, reason: String((error as Error)?.message ?? error) });
    }
    reads.set(pr, paths);
    return paths;
  };
  const closures = new Map<string, Set<string>>();
  const closureOf = (file: string, pr: number): Set<string> => {
    let members = closures.get(file);
    if (!members) {
      let source: string | undefined;
      try {
        source = search.readSource?.(file);
      } catch (error) {
        // A test absent from the revision has no readable imports, so only its own path can be reached; the read says why.
        unread.push({ pr, reason: `imports of ${file} unread: ${String((error as Error)?.message ?? error).split("\n")[0]}` });
        source = undefined;
      }
      members = new Set([file, ...testSourcePaths(file, source, { runtimeOnly: true })
        .filter((path) => /^(src|scripts)\//.test(path) && !path.split("/").includes(".."))]);
      closures.set(file, members);
    }
    return members;
  };
  const reachedBy = new Map<CiFrictionRound, string[]>();
  const kept = rounds.filter((round) => {
    const file = roundTestFile(round);
    if (file === undefined) return true;
    // Birth rounds are one own-red case. Record their reached path before dropping them so a
    // cause made entirely of birth rounds still gets the same complete pass receipt.
    if (search.addedByPr?.(file) === round.pr) {
      reachedBy.set(round, [file]);
      return false;
    }
    const changedPaths = pathsOf(round.pr, round.headSha);
    if (changedPaths === undefined) return true;
    const members = closureOf(file, round.pr);
    const attribution = redAttribution({ failingTestFiles: [file], changedPaths, closure: new Map([[file, members]]),
      baseOutcomes: undefined, isHarnessPath: () => false, namedInClosure: new Set() });
    const reached = attribution.kind === "diff-reaches" ? attribution.reached.filter((path) => members.has(path)) : [];
    if (reached.length === 0) return true;
    reachedBy.set(round, reached);
    return false;
  });
  const remaining = new Set(kept.map((round) => ciFrictionCauseKey(round.cause)));
  const byCause = new Map<string, CiFrictionOwnRedDrop>();
  for (const [round, reached] of reachedBy) {
    const cause = ciFrictionCauseKey(round.cause);
    if (remaining.has(cause)) continue;
    const drop = byCause.get(cause) ?? { cause, prs: [], reached: {} };
    if (!drop.prs.includes(round.pr)) drop.prs.push(round.pr);
    drop.reached[String(round.pr)] = [...new Set([...drop.reached[String(round.pr)] ?? [], ...reached])];
    byCause.set(cause, drop);
  }
  return { kept, dropped: [...byCause.values()].map((drop) => ({ ...drop, prs: drop.prs.sort((a, b) => a - b) })), unread };
}

/** A test file's red on the pull request that added that file is the PR's own development, not friction. Every other
 *  round, and any round whose test has no readable adding PR, is kept ({@link withoutOwnRedRounds} adds the diff case). */
export function withoutBirthRounds(rounds: readonly CiFrictionRound[], search: Pick<OwnerSearch, "addedByPr">): CiFrictionRound[] {
  return withoutOwnRedRounds(rounds, { addedByPr: search.addedByPr }).kept;
}

/** W1-T14708: `addedSince(base)` names the paths a commit in `base..revision` added, or is undefined when `base` is not
 *  an ancestor of the pinned revision. A unit's adding pull request can change only through such a commit. */
type CiFrictionOwnerSearch = OwnerSearch & {
  historyRevision?: () => string;
  addedSince?: (base: string) => ReadonlySet<string> | undefined;
  /** W1-T13525: the paths a pull request's own diff changed, or undefined when it is unread (not merged, not in history). */
  readPrChangedPaths?: (pr: number, headSha: string | undefined) => readonly string[] | undefined;
};

/** W1-T14708: one journal for every pass, not one per ledger hour: an adding pull request does not depend on the ledger,
 *  and a pass that outlives the hour or a restart must find what it computed. */
export const CI_FRICTION_UNIT_JOURNAL_PERIOD = "adding-pr:v2";
const ADDING_PR_DIGEST = "adding-pr:v2";
type AddingPrUnit = { pr: number | null; revision: string };
const isAddingPrUnit = (value: unknown): value is AddingPrUnit => typeof value === "object" && value !== null &&
  /^[0-9a-f]{40}$/.test(String((value as AddingPrUnit).revision)) &&
  ((value as AddingPrUnit).pr === null || Number.isSafeInteger((value as AddingPrUnit).pr));

/** W1-T14708 (invariant:a-pass-outlives-restarts): each unit is the pull request that added one test file, saved with
 *  the revision it was read at. A later pass reuses it while no commit since that revision added the file, so a merge
 *  that does not touch the file keeps it, and a pass cut off by a restart resumes on the next daemon.
 *  W1-T16902: every reader of a test's adding pull request goes through this, not only the inventory: a raw read is one
 *  full-history `git log` per test file. `journalName` keeps each repository's units apart. */
export function journaledAddedByPr(
  search: CiFrictionOwnerSearch, stateDir: string, journalName = "ci-friction", log?: GardenerDeps["log"],
): { addedByPr?: (file: string) => number | undefined; counts: { resumed: number; fresh: number } } {
  const counts = { resumed: 0, fresh: 0 };
  const { addedByPr, historyRevision, addedSince } = search;
  if (!addedByPr || !historyRevision) return { addedByPr, counts };
  const journal = gardenUnitJournal(stateDir, journalName, CI_FRICTION_UNIT_JOURNAL_PERIOD, { log, isResult: isAddingPrUnit });
  const seen = new Map<string, number | undefined>();
  const addedAfter = new Map<string, ReadonlySet<string> | undefined>();
  const stillValid = (file: string, saved: AddingPrUnit, revision: string): boolean => {
    if (saved.revision === revision) return true;
    if (!addedSince) return false;
    if (!addedAfter.has(saved.revision)) addedAfter.set(saved.revision, addedSince(saved.revision));
    const added = addedAfter.get(saved.revision);
    return added !== undefined && !added.has(file);
  };
  return { counts, addedByPr: (file) => {
    if (seen.has(file)) return seen.get(file);
    const revision = historyRevision();
    const saved = journal.get(file, ADDING_PR_DIGEST);
    if (saved !== undefined && stillValid(file, saved, revision)) {
      counts.resumed++;
      seen.set(file, saved.pr ?? undefined);
      return saved.pr ?? undefined;
    }
    const pr = addedByPr(file);
    journal.done(file, ADDING_PR_DIGEST, { pr: pr ?? null, revision });
    counts.fresh++;
    seen.set(file, pr);
    return pr;
  } };
}

/** W1-T16902: a managed target's shadow pass keeps its units in a journal of its own repository's. The readable slug can
 *  fold two names together (`a-b/c` and `a/b-c`), so the name also carries a digest of the whole, case-folded name. */
export const ciFrictionShadowJournalName = (repository: string): string => {
  const name = repository.toLowerCase();
  return `ci-friction-shadow-${name.replace(/[^a-z0-9]+/g, "-")}-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;
};

function journaledOwnRedRounds(
  rounds: readonly CiFrictionRound[], search: CiFrictionOwnerSearch, deps: GardenerDeps,
): CiFrictionOwnRedRead {
  if (!search.addedByPr || !search.historyRevision) return withoutOwnRedRounds(rounds, search);
  const { addedByPr, counts } = journaledAddedByPr(search, deps.stateDir, "ci-friction", deps.log);
  const filtered = withoutOwnRedRounds(rounds, { readSource: search.readSource, readPrChangedPaths: search.readPrChangedPaths, addedByPr });
  const origin = readGardenerOrigin();
  // Keep the restart journal's pass row a stable resume receipt. Own-red attribution is a
  // separate decision record so consumers that compare the pass counters do not see a new
  // payload shape when a cause is dropped.
  if (filtered.dropped.length > 0)
    deps.log("ci-friction.own_red_dropped", { causes: filtered.dropped });
  if (filtered.unread.length > 0)
    deps.log("ci-friction.own_red_unread", { prs: filtered.unread.length, first: filtered.unread[0] });
  deps.log("ci-friction.pass", { resumed_units: counts.resumed, fresh_units: counts.fresh,
    ...(origin?.state === "linked" && origin.name === "ci-friction" ? { passId: origin.passId } : {}) });
  return filtered;
}

/** A manual change records file overlap, not proof that a particular check failed or was repaired.
 * Preserve it as its own median-proxy observation under the existing repeated-file threshold.
 * A PR already carrying positive priced failure cost — a ledger round, or a red run on a gate the measured
 * `gateFireRates` report prices — receives no second proxy charge. While that report prices red PRs it cannot
 * name ({@link ciFrictionGatePricedPrs}), any manual change may already be charged: each observation is kept at
 * zero minutes, its detail saying why, rather than guessed priced (dropped) or unpriced (charged twice). */
export function ciFrictionHandFixRounds(
  fixes: readonly CiFrictionHandFix[], rounds: readonly CiFrictionRound[], _priced: readonly CiFrictionCausePrice[], _search: OwnerSearch,
  gateFireRates?: GateFireRateReport,
): CiFrictionRound[] {
  const sorted = rounds.map((r) => r.minutes).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const gate = ciFrictionGatePricedPrs(gateFireRates);
  const pricedPrs = new Set(rounds.filter(round => Number.isFinite(round.minutes) && round.minutes > 0).map(round => round.pr));
  for (const pr of gate.prs) pricedPrs.add(pr);
  const unnamed = gate.unnamed.length === 0 ? undefined : `${gate.unnamed.slice(0, 3).join(", ")}${gate.unnamed.length > 3 ? ` and ${gate.unnamed.length - 3} more` : ""}`;
  const unique = [...new Map(fixes.map((fix) => [fix.pr, fix])).values()];
  const unowned = new Map<string, CiFrictionHandFix[]>();
  const result: CiFrictionRound[] = [];
  for (const fix of unique) {
    if (pricedPrs.has(fix.pr)) continue;
    for (const file of fix.files) unowned.set(file, [...(unowned.get(file) ?? []), fix]);
  }
  const emitted = new Set<number>();
  for (const [file, repairs] of [...unowned].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    if (repairs.length < 2) continue;
    for (const fix of repairs) {
      if (emitted.has(fix.pr)) continue;
      emitted.add(fix.pr);
      result.push({ pr: fix.pr, at: fix.at, cause: { kind: "hand_fix", name: file }, minutes: unnamed ? 0 : median,
        pricing: "median-proxy",
        detail: unnamed
          ? `hand fix PR #${fix.pr}: ${file}; no proxy minutes: the gate report prices red pull requests on ${unnamed} without naming them, so this change may already be charged`
          : `hand fix PR #${fix.pr}: ${file}; minutes are the pass median proxy (${median}), not measured repair time` });
    }
  }
  return result;
}

/** A failed history read is a failed garden pass, never a measured zero-friction corpus. */
export const CI_FRICTION_LEDGER_STEPS: readonly string[] = [
  "pr.opened", "sweep.disposed", "test.flake_retry", "fix.dispatch", "fix.commit_refused",
  "fix.base_refreshed", "ci-friction.remedy_escalated", "ci-friction.scorecard",
  "ci-friction.own_red_dropped",
  // A check that failed before the pull request opened, and the model round it cost.
  "implement.preopen_gate", "implement.preopen_continued",
  // W1-T18543: what each measured window says a gate's red runs cost.
  "gate.fire_rate",
  // W1-T13219: the release step's own streak and release rows.
  "ci-friction.remedy_below_ladder", "ci-friction.remedy_in_ladder", "ci-friction.remedy_released",
];

/** Bump whenever the retained steps, row fields or head witnesses change: each keys a durable
 *  per-rotation digest ({@link ledgerRotationDigests}), and a stale one must not answer for the new reduction. */
export const CI_FRICTION_DIGEST_VERSION = "6";

/** Only sweep attribution and red checks, and scorecard cost, filing and reconsiderations, have history readers. */
function ciFrictionHistoryRow(row: Record<string, unknown>): Record<string, unknown> {
  const sweep = row.step === "sweep.disposed";
  if (!sweep && row.step !== "ci-friction.scorecard") return row;
  const fields = sweep ? ROUND_SWEEP_FIELDS
    : ["step", "ts", "pr_url", "untracked", "cost_floor", "ownership_reconsiderations"];
  const kept: Record<string, unknown> = {};
  for (const field of fields) if (row[field] !== undefined) kept[field] = row[field];
  if (sweep && !(Array.isArray(row.red_checks) && row.red_checks.some(check => typeof check === "string")) &&
      typeof row.reason === "string" && checkNamedInReason(row.reason) !== undefined) kept.reason = row.reason;
  return kept;
}

/** One rotation's head-to-PR witnesses, reduced the way the association recovery below reads them: the first
 *  row per head sha that names a pull request, as `{ step, head_sha, pr_number }`. */
export function ciFrictionHeadWitnesses(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const seen = new Set<string>();
  const witnesses: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (typeof row.head_sha !== "string" || seen.has(row.head_sha)) continue;
    const pr = typeof row.pr_number === "number" ? row.pr_number : prNumberFromUrl(row.pr_url);
    if (pr === undefined) continue;
    seen.add(row.head_sha);
    witnesses.push({ step: row.step, head_sha: row.head_sha, pr_number: pr });
  }
  return witnesses;
}

/** The durable rotation digests the ci-friction history read answers its archives from. */
export interface CiFrictionRotationDigests {
  steps: LedgerRotationHook;
  witnesses: LedgerRotationHook;
}

export function ciFrictionRotationDigests(stateDir: string, fsDeps?: LedgerGrepFsDeps): CiFrictionRotationDigests {
  const wanted = new Set(CI_FRICTION_LEDGER_STEPS);
  return {
    steps: ledgerRotationDigests(stateDir, (rows) => {
      const heads = new Set<string>();
      const urls = new Set<string>();
      return rows.flatMap(row => {
        if (!wanted.has(row.step as string)) return [];
        const kept = ciFrictionHistoryRow(row);
        if (typeof kept.head_sha === "string") {
          const pr = typeof kept.pr_number === "number" ? kept.pr_number : prNumberFromUrl(kept.pr_url);
          const newPr = pr !== undefined && !heads.has(kept.head_sha);
          const newUrl = typeof kept.pr_url === "string" && !urls.has(kept.head_sha);
          if (row.step === "sweep.disposed" && !newPr && !newUrl && kept.reason === undefined &&
              !(Array.isArray(kept.red_checks) && kept.red_checks.some(check => typeof check === "string"))) return [];
          if (pr !== undefined) heads.add(kept.head_sha);
          if (typeof kept.pr_url === "string") urls.add(kept.head_sha);
        }
        return [kept];
      });
    },
      { holder: "ci-friction-steps", reducerVersion: CI_FRICTION_DIGEST_VERSION }, fsDeps).rotationRecords,
    witnesses: ledgerRotationDigests(stateDir, ciFrictionHeadWitnesses,
      { holder: "ci-friction-head-witnesses", reducerVersion: CI_FRICTION_DIGEST_VERSION }, fsDeps).rotationRecords,
  };
}

/**
 * The gardener's whole ledger history. Archived rotations are answered from durable digests, so a pass after
 * the first decompresses only rotations cut since the last one. Sweep and scorecard rows retain only their readers'
 * fields; `cut` can narrow them further. Live rows take the same shape before replay dedupe.
 */
export function readCiFrictionLedgerRecords(
  stateDir: string,
  reader: typeof readLedgerUnionRecordsSync = readLedgerUnionRecordsSync,
  digests: CiFrictionRotationDigests = ciFrictionRotationDigests(stateDir),
  cut?: (row: Record<string, unknown>) => Record<string, unknown>,
): LedgerRecord[] {
  const checked = (options: Parameters<typeof readLedgerUnionRecordsSync>[1], project = (row: Record<string, unknown>) => row): LedgerRecord[] => {
    for (let attempt = 0; ; attempt++) {
      const held = cutLedgerRows(cut ?? (row => row));
      const accept = (row: Record<string, unknown>) => held.options.where(project(row));
      const read = reader(stateDir, { ...options, ...held.options, where: accept });
      if (!read.ok) {
        // Compaction publishes a replacement before retiring sources a prior listing may contain.
        if (attempt === 0 && read.archiveCount > 0 && read.unread.length > 0 && read.unread.every(path => !existsSync(path))) continue;
        const reason = read.archiveCount === 0
          ? "no ledger rotations"
          : read.unread.length > 0
            ? `unread ledger file(s): ${read.unread.map((path) => basename(path)).join(", ")}`
            : "incomplete ledger union";
        throw new Error(`ci-friction ledger union unreadable: ${reason}`);
      }
      for (const row of read.rows) accept(row);
      return held.rows as LedgerRecord[];
    }
  };
  const rows = checked({ step: CI_FRICTION_LEDGER_STEPS, requireArchives: true, refuseIncomplete: true, rotationRecords: digests.steps }, ciFrictionHistoryRow);
  const byRun = runPrIndex(rows);
  const byHead = headPrIndex(rows);
  const missing = new Set<string>();
  for (const row of rows) {
    if (row.step === "fix.dispatch" && typeof row.head_sha === "string" && !byHead.has(row.head_sha) && !byRun.has(String(row.run_id))) missing.add(row.head_sha);
  }
  if (missing.size === 0) return rows;
  // headPrIndex also accepts association witnesses from review/verdict rows. Recover only heads
  // the retained dispatches need, preserving that attribution without keeping every unrelated row.
  const pattern = new RegExp([...missing].map(head => JSON.stringify(head).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
  const recovered = new Set<string>();
  // The pattern narrows the live file; each archive answers with its witnesses, which the head check below narrows.
  for (const row of checked({ pattern, requireArchives: true, refuseIncomplete: true, rotationRecords: digests.witnesses })) {
    if (typeof row.head_sha !== "string" || !missing.has(row.head_sha) || recovered.has(row.head_sha)) continue;
    const pr = typeof row.pr_number === "number" ? row.pr_number : prNumberFromUrl(row.pr_url);
    if (pr === undefined) continue;
    rows.push({ step: row.step, head_sha: row.head_sha, pr_number: pr });
    recovered.add(row.head_sha);
  }
  return rows;
}

/** W1-T18785: the read options that make {@link readLedgerUnionRecordsSync} hold only what `cut` returns of each row; the
 *  read's own `rows` stay empty. A replayed row is known by a digest of its whole text, so the union keeps no row for its
 *  own dedupe and no two different rows are taken for one. */
export function cutLedgerRows(cut: (row: Record<string, unknown>) => Record<string, unknown>): {
  rows: Array<Record<string, unknown>>; options: { dedupe: false; where: (row: Record<string, unknown>) => false };
  keptArchives: (stateDir: string, store: { holder: string; reducerVersion: string; rawPattern: RegExp },
    share?: (kept: Record<string, unknown>) => void) => LedgerRotationHook;
} {
  const rows: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  const digestOf = (row: Record<string, unknown>): string => createHash("sha256").update(JSON.stringify(row)).digest("base64");
  /** The rows that came out of the store, each with what it does to the row it holds. */
  const stored = new WeakMap<object, (kept: Record<string, unknown>) => void>();
  return {
    rows,
    options: { dedupe: false, where: (row) => {
      const share = stored.get(row);
      const digest = share === undefined ? digestOf(row) : String(row.whole);
      if (seen.has(digest)) return false;
      seen.add(digest);
      if (share === undefined) rows.push(cut(row));
      else {
        const kept = row.row as Record<string, unknown>;
        share(kept);
        rows.push(kept);
      }
      return false;
    } },
    /** The read's `rotationRecords`: each archive's cut rows are kept beside it, with the digest of each whole row, so the
     *  next process opens only archives it has not seen. `store.reducerVersion` must change with `cut` and the pattern.
     *  `share` is run on each row taken from the store, for a `cut` that holds one copy of a text its rows repeat. */
    keptArchives: (stateDir, store, share = () => {}) => {
      const digests = ledgerRotationDigests(stateDir, (archive) => archive,
        { ...store, projectLine: (row) => ({ ts: row.ts, whole: digestOf(row), row: cut(row) }) });
      return (entry, parse) => {
        const read = digests.rotationRecords(entry, parse);
        for (const kept of read.rows) stored.set(kept, share);
        return read;
      };
    },
  };
}

/** W1-T18785: the fields {@link ciFrictionRoundsFromLedger} reads of any row but a sweep's. */
const ROUND_ROW_FIELDS = ["step", "ts", "run_id", "head_sha", "pr_number", "pr_url", "round", "mode", "elapsed_ms", "ci_failures", "conflicted_files",
  "reason", "matching_base_files", "pr_numbers", "retry_outcome", "source", "shard", "file", "titles",
  "result", "failed", "failed_detail", "after_repair", "continued_by"] as const;
/** ...and of a `sweep.disposed` row, whose `reason` is read only when it lists no red check and names one. */
const ROUND_SWEEP_FIELDS = ["step", "ts", "run_id", "head_sha", "pr_number", "pr_url", "red_checks"] as const;

/** A row cut to those fields: {@link readCiFrictionLedgerRecords}' `cut` for a caller that wants the rounds alone. */
export function ciFrictionRoundRow(row: Record<string, unknown>): Record<string, unknown> {
  const sweep = row.step === "sweep.disposed";
  const kept: Record<string, unknown> = {};
  for (const field of sweep ? ROUND_SWEEP_FIELDS : ROUND_ROW_FIELDS) if (row[field] !== undefined) kept[field] = row[field];
  if (sweep && typeof row.reason === "string" && checkNamedInReason(row.reason) !== undefined) kept.reason = row.reason;
  return kept;
}

export interface CiFrictionCause {
  kind: CiFrictionCauseKind;
  name: string;
}

/** The one key every idempotency and ranking lookup uses. */
export function ciFrictionCauseKey(c: CiFrictionCause): string {
  return `${c.kind}:${c.name}`;
}

export type CiFrictionTestClass = "docs-index" | "ratchet" | "census" | "other";

/** Classes a test-file cause (`test:test/<path>.test.<ext>[:flaky]`) by its basename; anything else is `other`. */
export function ciFrictionTestClass(causeName: string): CiFrictionTestClass {
  const m = /^test:(test\/.+\.test\.[A-Za-z0-9]+)(?::flaky)?$/.exec(causeName);
  if (!m) return "other";
  const base = m[1]!.slice(m[1]!.lastIndexOf("/") + 1);
  if (base.includes("docs-index")) return "docs-index";
  if (base.includes("ratchet")) return "ratchet";
  if (base.includes("census")) return "census";
  return "other";
}

/** One extra-head round, already attributed to a cause and priced in PR minutes. */
export interface CiFrictionRound {
  pr: number;
  cause: CiFrictionCause;
  minutes: number;
  /** When the round ended — the recency weight's clock. Absent, the round counts in full. */
  at?: string;
  /** What the round met, verbatim enough to act on: a refusal's reason, a check and the failure it
   *  named, the files a main merge brought in. The evidence a drafted remedy carries. */
  detail?: string;
  pricing?: "median-proxy";
  /** W1-T9057: what the round's failing checks named — titles, an excerpt, the tail's source. */
  evidence?: CiFailureEvidence[];
  /** W1-T9057: the pull request's URL, when the ledger recorded one. */
  prUrl?: string;
  /** W1-T13525: the head the round's fix dispatch repaired, keying its pull request's own-diff read. Not enumerable on a ledger round, so a round compares and serializes as it did. */
  headSha?: string;
  /** Actions job ids and the PR URL named by the ledger for this round. Both are non-enumerable. */
  jobIds?: readonly string[];
  auditPrUrl?: string;
  /** The checks contributing to this round's cause, before matrix legs collapse. */
  coverageShards?: readonly CiCoverageShardObservation[];
  /** W1-T18543: the red check families this round was dispatched to repair, whatever cause it is priced under. Not enumerable, like `headSha`. */
  repairedChecks?: readonly string[];
}

/** A round this old counts half; one twice as old a quarter. A smooth fade, never a cutoff date,
 *  so the ranking follows the fleet's CURRENT load and a fixed cause visibly falls. */
export const CI_FRICTION_HALF_LIFE_MS = 7 * 24 * 3_600_000;

/** The recency weight of a round ending at `at`, seen from `nowMs`. */
export function ciFrictionRecencyWeight(at: string | undefined, nowMs: number, halfLifeMs = CI_FRICTION_HALF_LIFE_MS): number {
  const t = at === undefined ? NaN : Date.parse(at);
  return Number.isFinite(t) ? 0.5 ** (Math.max(0, nowMs - t) / halfLifeMs) : 1;
}

export interface CiFrictionCausePrice {
  cause: CiFrictionCause;
  /** PR minutes lost to this cause, recency-weighted when a clock is given — the ONLY field this
   *  module ranks by. */
  minutes: number;
  /** How often it fired — reported for context; ranking by this instead of minutes is the
   *  falsifier: a frequent one-minute check must never outrank a rare 25-minute one. */
  rounds: number;
  prs: number;
}

/** PRIMARY CONTROL: bound each priced cause's audit listing while sources_total retains its full size. */
export const CI_FRICTION_SOURCES_CAP = 10;

export interface CiFrictionCauseSource {
  pr: number;
  pr_url?: string;
  head_sha?: string;
  job_ids?: string[];
}

export interface CiFrictionAuditedCausePrice extends CiFrictionCausePrice {
  sources: CiFrictionCauseSource[];
  sources_total: number;
  unidentified_rounds: number;
  unattributed_minutes: number;
}

/** A fix is worth building when it repays itself within this long. */
export const CI_FRICTION_PAYBACK_MS = 90 * 24 * 3_600_000;

/**
 * PR minutes a fix of each cause would save over {@link CI_FRICTION_PAYBACK_MS}: the smaller of what the cause lost over the
 * last such period and what it would lose over the next one at its current rate. A price's `minutes` can't answer that,
 * because its half-life holds a steady cost at about ten days' worth for ever; scaled up to the period, it is the current
 * rate. A steady cause reads the same both ways, a burst that stopped months ago is cheap, and a new one is not blown up.
 * A cause the gate report prices costs what {@link ciFrictionGatePaybackMinutes} measured in the ledger plus the rounds
 * that repaired its red check, and is left out when that is unmeasured, since the report itself dates no run. A hand fix, which a median
 * proxy prices, is left out too. A round with no date counts, so a gap in the ledger never makes a cause look cheap.
 */
export function ciFrictionPaybackMinutes(rounds: readonly CiFrictionRound[], gateFireRates: GateFireRateReport | undefined, nowMs: number,
  records: readonly LedgerRecord[] = []): Record<string, number> {
  const undated = new Set(gateFireRates?.status === "measured"
    ? pricedGates(gateFireRates.gates).map((g) => ciFrictionCauseKey({ kind: "check", name: ciCheckFamily(g.gate) })) : []);
  const cost = new Map<string, { lost: number; recent: number }>();
  for (const r of rounds) {
    const key = ciFrictionCauseKey(r.cause);
    if (r.cause.kind === "hand_fix") continue;
    const inPeriod = !(nowMs - Date.parse(r.at ?? "") > CI_FRICTION_PAYBACK_MS);
    // A repair of a gate's red check is priced under the failure it met, so the gate finds it by the check it repaired.
    const gateKeys = (r.repairedChecks ?? []).map((name) => ciFrictionCauseKey({ kind: "check", name })).filter((gate) => undated.has(gate));
    for (const to of new Set([key, ...gateKeys])) {
      const so = cost.get(to) ?? { lost: 0, recent: 0 };
      cost.set(to, { lost: so.lost + (inPeriod ? r.minutes : 0), recent: so.recent + r.minutes * ciFrictionRecencyWeight(r.at, nowMs) });
    }
  }
  // A steady cost weighs in at the half-life over ln 2 (about ten days' worth), so this factor turns that into the period's.
  const periods = (CI_FRICTION_PAYBACK_MS * Math.LN2) / CI_FRICTION_HALF_LIFE_MS;
  const minutes = new Map([...cost].map(([key, { lost, recent }]) => [key, Math.min(lost, recent * periods)]));
  const gates = undated.size > 0 ? ciFrictionGatePaybackMinutes(records, nowMs) : undefined;
  for (const key of undated) {
    const measured = gates?.(key);
    if (measured === undefined) minutes.delete(key);
    else minutes.set(key, (minutes.get(key) ?? 0) + measured);
  }
  return Object.fromEntries([...minutes].map(([key, total]) => [key, Math.round(total * 10) / 10]));
}

/** Fewer measured days than this say nothing about a gate's rate, so it stays unmeasured. */
export const CI_FRICTION_GATE_MIN_DAYS = 7;

/**
 * W1-T18543: what a gate's red runs cost over {@link CI_FRICTION_PAYBACK_MS}, from the `gate.fire_rate` rows of each
 * measured window. A window covers the time since the window before it, but never more than its own length, so days
 * nobody measured count for nothing on either side: the cost is the red minutes per measured day, scaled to the period.
 * Windows overlap and a red run in two of them counts twice, which can only make a gate look dearer.
 * A window whose rows don't say how far back it reached is not measured, and neither is one that has a red run of the
 * gate without its minutes. Undefined below {@link CI_FRICTION_GATE_MIN_DAYS} measured days.
 */
export function ciFrictionGatePaybackMinutes(records: readonly LedgerRecord[], nowMs: number): (key: string) => number | undefined {
  const dayMs = 24 * 3_600_000;
  const windows = new Map<number, { days: number; red: Map<string, number> }>();
  for (const row of records) {
    if (row.step !== "gate.fire_rate" || typeof row.gate !== "string") continue;
    const at = Date.parse(String(row.measured_at));
    if (!(nowMs - at >= 0 && nowMs - at <= CI_FRICTION_PAYBACK_MS)) continue;
    const window = windows.get(at) ?? { days: typeof row.window_days === "number" && row.window_days > 0 ? row.window_days : 0, red: new Map<string, number>() };
    windows.set(at, window);
    const key = ciFrictionCauseKey({ kind: "check", name: ciCheckFamily(row.gate) });
    const minutes = typeof row.red_minutes === "number" ? row.red_minutes : row.red_runs === 0 ? 0 : Number.NaN;
    window.red.set(key, (window.red.get(key) ?? 0) + minutes);
  }
  const measured = [...windows].sort(([a], [b]) => a - b)
    .map(([at, { days, red }], i, all) => ({ days: Math.min(days, i === 0 ? days : (at - all[i - 1]![0]) / dayMs), red }));
  return (key) => {
    let days = 0;
    let minutes = 0;
    for (const window of measured) {
      const red = window.red.get(key) ?? 0;
      if (window.days <= 0 || Number.isNaN(red)) continue;
      days += window.days;
      minutes += red;
    }
    return days < CI_FRICTION_GATE_MIN_DAYS ? undefined : (minutes / days) * (CI_FRICTION_PAYBACK_MS / dayMs);
  };
}

/** Roll up existing prices without changing their pricing or rounding their minutes. */
export function ciFrictionClassSplit(prices: readonly CiFrictionCausePrice[]): {
  perClassMinutes: Record<CiFrictionTestClass, number>;
  totalMinutes: number;
  dominantClass: CiFrictionTestClass | undefined;
  dominantShare: number;
} {
  const perClassMinutes: Record<CiFrictionTestClass, number> = { "docs-index": 0, ratchet: 0, census: 0, other: 0 };
  let totalMinutes = 0;
  for (const price of prices) {
    perClassMinutes[ciFrictionTestClass(price.cause.name)] += price.minutes;
    totalMinutes += price.minutes;
  }
  let dominantClass: CiFrictionTestClass | undefined;
  if (totalMinutes > 0) {
    for (const cls of Object.keys(perClassMinutes) as CiFrictionTestClass[]) {
      if (dominantClass === undefined || perClassMinutes[cls] > perClassMinutes[dominantClass]) dominantClass = cls;
    }
  }
  return { perClassMinutes, totalMinutes, dominantClass,
    dominantShare: dominantClass === undefined ? 0 : perClassMinutes[dominantClass] / totalMinutes };
}

/** A gate prices friction only on red runs that cost minutes. {@link priceCiFrictionCauses} and
 *  {@link ciFrictionGatePricedPrs} share {@link pricedGates} so a PR is never charged by one and missed by the other. */
const gatePricesRedRuns = (g: GateFireRate): g is GateFireRate & { redMinutes: number } => g.redMinutes !== undefined && g.redMinutes > 0;

/** The gates a report prices. An aggregator is red because a producer was, so it is left out once a producer is priced. */
function pricedGates(gates: readonly GateFireRate[]): Array<GateFireRate & { redMinutes: number }> {
  const red = gates.filter(gatePricesRedRuns);
  const producers = red.filter((g) => !CI_AGGREGATOR_FAMILIES.has(ciCheckFamily(g.gate)));
  return producers.length > 0 ? producers : red;
}

function namedRedPrs(gate: GateFireRate): readonly number[] | undefined {
  const named = gate.redPrNumbers;
  return Array.isArray(named) && named.every(Number.isSafeInteger) && named.length === (gate.redPrs ?? named.length)
    ? named : undefined;
}

/** The pull requests a MEASURED gate-fire-rate report already charges (each red on a gate it prices), and the
 *  priced gates that count red pull requests without naming them: a report persisted before `redPrNumbers`, or one
 *  whose list is malformed or disagrees with `redPrs`. A count is never turned into guessed identities. */
export function ciFrictionGatePricedPrs(report: GateFireRateReport | undefined): { prs: Set<number>; unnamed: string[] } {
  const prs = new Set<number>();
  const unnamed: string[] = [];
  if (report?.status !== "measured") return { prs, unnamed };
  for (const g of pricedGates(report.gates)) {
    const named = namedRedPrs(g);
    if (named !== undefined) {
      for (const pr of named) prs.add(pr);
    } else if (g.redPrs !== 0) unnamed.push(g.gate);
  }
  return { prs, unnamed };
}

/** Sum priced rounds and a gate-fire-rate report into one row per cause, ranked by MINUTES. */
export function priceCiFrictionCauses(
  ledgerRounds: readonly CiFrictionRound[],
  gateFireRates?: GateFireRateReport,
  nowMs?: number,
): CiFrictionAuditedCausePrice[] {
  const rows = new Map<string, { cause: CiFrictionCause; minutes: number; rounds: number; prSet: Set<number>; prs: number;
    sourceRounds: CiFrictionRound[]; unattributedMinutes: number }>();
  for (const r of ledgerRounds) {
    const key = ciFrictionCauseKey(r.cause);
    const row = rows.get(key) ?? { cause: r.cause, minutes: 0, rounds: 0, prSet: new Set<number>(), prs: 0,
      sourceRounds: [], unattributedMinutes: 0 };
    row.minutes += nowMs === undefined ? r.minutes : r.minutes * ciFrictionRecencyWeight(r.at, nowMs);
    row.rounds += 1;
    row.prSet.add(r.pr);
    row.sourceRounds.push(r);
    rows.set(key, row);
  }
  if (gateFireRates?.status === "measured") {
    // A gate costs friction only when it fires: a green shard run is the price of running CI, and pricing EVERY run made
    // the eight coverage-shard legs the eight costliest "causes" (W1-T7358 & co., 2,200–3,900 min each) with no round
    // behind any of them. Matrix legs of one check are one cause (ciCheckFamily), as on the ci-log path. A report written
    // before `redMinutes` existed prices nothing rather than mistaking total runtime for friction.
    const families = new Map<string, { minutes: number; redRuns: number; redPrs: number }>();
    for (const g of pricedGates(gateFireRates.gates)) {
      const family = families.get(ciCheckFamily(g.gate)) ?? { minutes: 0, redRuns: 0, redPrs: 0 };
      family.minutes += g.redMinutes;
      family.redRuns += g.redRuns;
      // Summed over legs, so a PR red on two legs counts twice: context only, never the ranking.
      family.redPrs += g.redPrs ?? 0;
      families.set(ciCheckFamily(g.gate), family);
    }
    for (const [name, family] of families) {
      const cause: CiFrictionCause = { kind: "check", name };
      const hand = ledgerRounds.filter((r) => r.pricing === "median-proxy" && ciFrictionCauseKey(r.cause) === ciFrictionCauseKey(cause));
      const proxyMinutes = hand.reduce((sum, r) => sum + r.minutes * (nowMs === undefined ? 1 : ciFrictionRecencyWeight(r.at, nowMs)), 0);
      rows.set(ciFrictionCauseKey(cause), { cause, minutes: family.minutes + proxyMinutes, rounds: family.redRuns + hand.length,
        prSet: new Set(), prs: family.redPrs + new Set(hand.map((r) => r.pr)).size,
        sourceRounds: rows.get(ciFrictionCauseKey(cause))?.sourceRounds ?? [], unattributedMinutes: family.minutes });
    }
  }
  return [...rows.values()]
    .map(({ cause, minutes, rounds, prSet, prs, sourceRounds, unattributedMinutes }) => {
      const sources = new Map<string, CiFrictionCauseSource>();
      const newest = [...sourceRounds].sort((a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0));
      for (const r of newest) {
        const source: CiFrictionCauseSource = { pr: r.pr,
          ...(r.auditPrUrl === undefined ? {} : { pr_url: r.auditPrUrl }),
          ...(r.headSha === undefined ? {} : { head_sha: r.headSha }),
          ...(r.jobIds?.length ? { job_ids: [...new Set(r.jobIds)].sort() } : {}) };
        const key = JSON.stringify(source);
        if (!sources.has(key)) sources.set(key, source);
      }
      const audit = {
        sources: [...sources.values()].slice(0, CI_FRICTION_SOURCES_CAP),
        sources_total: sources.size,
        unidentified_rounds: sourceRounds.filter(r => r.jobIds === undefined || r.jobIds.length === 0).length,
        unattributed_minutes: Math.round(unattributedMinutes * 10) / 10,
      };
      const price = {
        cause,
        minutes: Math.round(minutes * 10) / 10,
        rounds,
        prs: prSet.size > 0 ? prSet.size : prs,
      } as CiFrictionAuditedCausePrice;
      // Keep the legacy enumerable shape for callers that compare the original pricing fields,
      // while exposing the audit data to readers and including it in scorecard JSON.
      Object.defineProperties(price, {
        ...Object.fromEntries(Object.entries(audit).map(([key, value]) => [key, { value, enumerable: false }])),
        toJSON: { value: () => ({ ...price, ...audit }), enumerable: false },
      });
      return price;
    })
    .sort((a, b) => b.minutes - a.minutes || b.rounds - a.rounds);
}

export interface CiCoverageShardBreakdown {
  cause: string;
  minutes: number;
  unattributedMinutes: number;
  legs: Array<{
    shard: string;
    minutes: number;
    cache: CiCoverageShardObservation["cache"];
    retry: "RECORDED" | "UNKNOWN";
    /** The ledger prices the repair round. Its retry evidence carries no CI-attempt duration. */
    retryRelatedFixMinutes: number | "UNKNOWN";
    retryMinutes: "UNKNOWN";
    firstAttemptMinutes: "UNKNOWN";
  }>;
  matrices: Array<{ total: number; slowestLeg: string; medianMinutes: number; slowestToMedian: number | "UNKNOWN" }>;
}

/** Split the existing prices. Gate rows carry red job minutes, while ledger rounds carry repair-worker minutes. */
export function ciCoverageShardBreakdown(
  priced: readonly CiFrictionCausePrice[],
  rounds: readonly CiFrictionRound[],
  report?: GateFireRateReport,
  nowMs?: number,
): CiCoverageShardBreakdown[] {
  const gates = report?.status === "measured"
    ? report.gates.filter(gatePricesRedRuns).filter((gate) => ciCheckFamily(gate.gate) === "coverage-shard") : [];
  const roundsByCause = new Map<string, CiFrictionRound[]>();
  const gateLegs = new Map<string, Set<number>>();
  for (const gate of gates) {
    const leg = ciCoverageShardLeg(gate.gate);
    const named = namedRedPrs(gate);
    if (leg && named !== undefined) gateLegs.set(`${leg.index}/${leg.total}`, new Set(named));
  }
  const gateEvidence = new Map<string, CiCoverageShardObservation[]>();
  for (const round of rounds) {
    const key = ciFrictionCauseKey(round.cause);
    if (key === "check:ci-log:coverage-shard" || key.startsWith("check:ci-log:coverage-shard:")) {
      const familyRounds = roundsByCause.get(key) ?? [];
      familyRounds.push(round);
      roundsByCause.set(key, familyRounds);
    }
    for (const leg of round.coverageShards ?? []) {
      const shard = `${leg.index}/${leg.total}`;
      // The report names the red PR. Its exact job attempt is unavailable, so this is evidence alongside the price.
      if (gateLegs.get(shard)?.has(round.pr) === true) {
        const observations = gateEvidence.get(shard) ?? [];
        observations.push(leg);
        gateEvidence.set(shard, observations);
      }
    }
  }
  return priced.flatMap((price) => {
    const cause = ciFrictionCauseKey(price.cause);
    const gateFamily = cause === "check:coverage-shard";
    const familyRounds = roundsByCause.get(cause);
    if (!gateFamily && !familyRounds) return [];
    const familyTenths = Math.round(price.minutes * 10);
    let unnamedLedgerCost = false;
    const costs = new Map<string, { total: number; minutes: number; retryFix: number; observations: CiCoverageShardObservation[] }>();
    const add = (leg: { index: number; total: number }, minutes: number, retryFix: number, observations: CiCoverageShardObservation[]) => {
      const shard = `${leg.index}/${leg.total}`;
      const cost = costs.get(shard) ?? { total: leg.total, minutes: 0, retryFix: 0, observations: [] };
      cost.minutes += minutes;
      cost.retryFix += retryFix;
      cost.observations.push(...observations);
      costs.set(shard, cost);
    };
    if (gateFamily) {
      for (const gate of gates) {
        const leg = ciCoverageShardLeg(gate.gate);
        if (leg) add(leg, gate.redMinutes, 0, gateEvidence.get(`${leg.index}/${leg.total}`) ?? []);
      }
    }
    for (const round of familyRounds ?? []) {
      const observations = round.coverageShards ?? [];
      const weight = nowMs === undefined ? 1 : ciFrictionRecencyWeight(round.at, nowMs);
      if (observations.length === 0) {
        unnamedLedgerCost ||= round.minutes * weight > 0;
        continue;
      }
      const share = round.minutes * weight / observations.length;
      for (const leg of observations) add(leg, share, leg.retry ? share : 0, [leg]);
    }
    const byCost = [...costs].sort((a, b) => b[1].minutes - a[1].minutes || a[0].localeCompare(b[0], "en", { numeric: true }));
    const byWidth = new Map<number, typeof byCost>();
    let rawTotal = 0;
    let tenths = 0;
    const legs: CiCoverageShardBreakdown["legs"] = byCost.map(([shard, cost], index) => {
      const matrix = byWidth.get(cost.total) ?? [];
      matrix.push([shard, cost]);
      byWidth.set(cost.total, matrix);
      rawTotal += cost.minutes;
      // Cumulative tenths conserve the published price even when several shares round the same way.
      const fullyAttributed = !gateFamily && !unnamedLedgerCost && index === byCost.length - 1;
      const next = fullyAttributed ? familyTenths : Math.min(familyTenths, Math.round(rawTotal * 10));
      const minutes = (next - tenths) / 10;
      tenths = next;
      const warm = cost.observations.some((leg) => leg.cache === "WARM" || leg.cache === "MIXED");
      const cold = cost.observations.some((leg) => leg.cache === "COLD" || leg.cache === "MIXED");
      return { shard, minutes, cache: warm && cold ? "MIXED" : warm ? "WARM" : cold ? "COLD" : "UNKNOWN",
        retry: cost.observations.some((leg) => leg.retry) ? "RECORDED" : "UNKNOWN",
        retryRelatedFixMinutes: cost.retryFix > 0 ? Math.min(minutes, Math.round(cost.retryFix * 10) / 10) : "UNKNOWN",
        retryMinutes: "UNKNOWN", firstAttemptMinutes: "UNKNOWN" };
    });
    const matrices = [...byWidth].map(([total, entries]) => {
      const middle = Math.floor(entries.length / 2);
      const medianMinutes = (entries[middle]![1].minutes + entries[Math.floor((entries.length - 1) / 2)]![1].minutes) / 2;
      const slowestToMedian = medianMinutes > 0 ? entries[0]![1].minutes / medianMinutes : "UNKNOWN" as const;
      return { total, slowestLeg: entries[0]![0], medianMinutes, slowestToMedian };
    });
    return [{ cause, minutes: price.minutes, unattributedMinutes: (familyTenths - tenths) / 10, legs, matrices }];
  });
}

// ── Loading rounds from the ledger union ────────────────────────────────────────────────────

/** Exported so a fixture can exercise its unhealthy arm by name (negative-reachability-ratchet,
 *  W1-T2317) — a pull-request URL's `/pull/<n>` suffix, matched, versus any other GitHub URL
 *  shape, rejected. */
export const PR_URL_RE = /\/pull\/(\d+)(?:[/?#].*)?$/;

function prNumberFromUrl(url: unknown): number | undefined {
  if (typeof url !== "string") return undefined;
  const m = PR_URL_RE.exec(url);
  return m ? Number(m[1]) : undefined;
}

/** `run_id -> pull request number`, from `pr.opened` — every implement/fix run logs it once, the
 *  moment the pull request the fix rung's rounds belong to exists. A run this cannot attribute
 *  contributes no rounds, never a guessed pull request. */
export function runPrIndex(records: readonly LedgerRecord[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const r of records) {
    if (r.step !== "pr.opened" || typeof r.run_id !== "string") continue;
    const pr = prNumberFromUrl(r.pr_url);
    if (pr !== undefined && !index.has(r.run_id)) index.set(r.run_id, pr);
  }
  return index;
}

/** W1-T9057: `run_id -> pull request URL`, from the same `pr.opened` rows {@link runPrIndex} reads. */
export function runPrUrlIndex(records: readonly LedgerRecord[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const r of records) {
    if (r.step !== "pr.opened" || typeof r.run_id !== "string" || typeof r.pr_url !== "string") continue;
    if (prNumberFromUrl(r.pr_url) !== undefined && !index.has(r.run_id)) index.set(r.run_id, r.pr_url);
  }
  return index;
}

/** W1-T9057: the failing checks a `fix.dispatch` row's `ci_failures` named, with what each carried. */
function failureEvidenceOf(row: LedgerRecord): CiFailureEvidence[] {
  if (!Array.isArray(row.ci_failures)) return [];
  const out: CiFailureEvidence[] = [];
  for (const f of row.ci_failures as Array<Record<string, unknown>>) {
    if (typeof f?.check !== "string") continue;
    const tests = Array.isArray(f.tests) ? f.tests.filter((t): t is string => typeof t === "string").slice(0, CI_FAILURE_TESTS_CAP) : [];
    const excerpt = typeof f.excerpt === "string" && f.excerpt !== "" ? f.excerpt.slice(0, CI_FAILURE_EXCERPT_CAP) : undefined;
    const tailSource = typeof f.tail_source === "string" ? f.tail_source : undefined;
    if (tests.length === 0 && excerpt === undefined) continue;
    out.push({ check: f.check, tests, ...(excerpt !== undefined ? { excerpt } : {}), ...(tailSource !== undefined ? { tailSource } : {}) });
  }
  return out;
}

const minutesBetween = (fromIso: unknown, toIso: unknown): number | undefined => {
  if (typeof fromIso !== "string" || typeof toIso !== "string") return undefined;
  const ms = Date.parse(toIso) - Date.parse(fromIso);
  return Number.isFinite(ms) && ms > 0 ? ms / 60_000 : undefined;
};

/** The paths of a merge-conflict fix round's evidence, for a fix row's `conflicted_files`. `undefined` when the round
 *  carries no conflict evidence (any other mode). */
export function conflictedFilePaths(evidence: { files?: ReadonlyArray<string | { path?: unknown }> } | undefined): string[] | undefined {
  if (evidence === undefined) return undefined;
  const paths = (evidence.files ?? []).map((f) => (typeof f === "string" ? f : f.path)).filter((p): p is string => typeof p === "string" && p !== "");
  return [...new Set(paths)];
}

/** W1-T19903: a merge-conflict round is lost to the files it met, in equal parts. A round that recorded none keeps the one
 *  cause every conflict used to share, so its minutes are still counted. */
function conflictCauses(r: LedgerRecord): CiLogCauseChecks[] | undefined {
  if (r.mode !== "merge-conflict" || !Array.isArray(r.conflicted_files)) return undefined;
  const files = conflictedFilePaths({ files: r.conflicted_files as string[] })!;
  return files.length === 0 ? undefined : files.map((name) => ({ cause: { kind: "conflict", name }, checks: [] }));
}

function causeFromDispatchMode(mode: unknown): CiFrictionCause {
  return mode === "merge-conflict" ? { kind: "conflict", name: "merge-conflict" } : { kind: "check", name: typeof mode === "string" ? mode : "unknown" };
}

/** The one line a red check's log tail names its failure by: the failing test FILE when the log
 *  names one, else the first failure line with its volatile parts (timestamps, shas, counts)
 *  removed so two rounds of the same failure share one signature. `undefined` when neither exists. */
export function ciFailureSignature(logTail: string): string | undefined {
  const lines = logTail.split("\n");
  const pooled = poolOrTimeoutSignature(lines);
  if (pooled !== undefined) return pooled;
  // A test runner's log speaks only through its own failure markers: a line a passing test printed
  // on purpose (a fixture's "worktree materialization failed", #10392) is never its failure.
  const runner = testRunnerFailureSignature(lines);
  if (runner !== undefined) return runner;
  const failing = lines.filter((l) => /not ok|✖|FAIL|fail(?:ed|ure)?\b|Error|refused|BLOCKED/.test(l));
  // The file a failure line names, else (a stack frame under it) the first file the tail names.
  for (const l of failing.length > 0 ? [...failing, ...lines] : []) {
    const file = /(test\/[\w./-]+\.test\.[mc]?[jt]s)/.exec(l)?.[1];
    if (file) return file;
  }
  const first = failing[0]
    ?.replace(/^\S+\s+\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, "")
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "")
    .replace(/\b[0-9a-f]{7,40}\b/g, "")
    .replace(/\d+/g, "N")
    .trim();
  return first ? first.slice(0, 120) : undefined;
}

/** W1-T8038: the runner's own words for a job killed at its ceiling or cancelled (sweep.ts keeps the
 *  same pattern as RUNNER_TIMEOUT_LINE; this module must not import it, so it is stated twice). */
const CI_RUNNER_TIMEOUT_LINE =
  /exceeded the maximum execution time|The (?:operation|job|run) was canceled|received a shutdown signal|SHARD HANG\W+the matrix was cancelled/i;

const CI_TEST_POINT = /^(?:not )?ok \d+ - |^[✔✖] /;

/** W1-T10171: `bodies` with every `pure-test-pool:` line a TEST printed blanked. The runner's POOL DEFECT
 *  verdict follows every test run it streams, so one a test point follows is a fixture's output, as is
 *  every pool line since the point before it. sweep.ts states this twice, as it does the timeout line. */
function withoutTestPrintedPoolLines(bodies: readonly string[]): string[] {
  const out = [...bodies];
  let followed = false;
  let printed = false;
  for (let i = bodies.length - 1; i >= 0; i -= 1) {
    const b = bodies[i]!;
    if (CI_TEST_POINT.test(b)) {
      followed = true;
      printed = false;
    } else {
      if (followed && /^pure-test-pool: POOL DEFECT\b/.test(b)) printed = true;
      if (printed && b.startsWith("pure-test-pool:")) out[i] = "";
    }
  }
  return out;
}

/** W1-T8038: the signature of a pool defect, a pooled failure that passes isolated, or a job killed at
 *  its ceiling — the shapes whose red names no test on its own. `undefined` when the tail is none of them
 *  (or is a timeout that nevertheless names a real failing test), so the ordinary arms decide. */
export function poolOrTimeoutSignature(lines: readonly string[]): string | undefined {
  const bodies = withoutTestPrintedPoolLines(lines.map((l) => stripLogTimestamp(l).trim()));
  const defect = bodies.map((b) => /^pure-test-pool: POOL DEFECT\b.*?leaking file: (not isolated to one file|\S+)(?: \(first failing alongside it: ([^)]+)\))?/.exec(b)).find((m) => m);
  if (defect) {
    const leaker = defect[1]!;
    return leaker === "not isolated to one file"
      ? "pool defect: leak not isolated to one file"
      : `pool defect: ${leaker} leaks${defect[2] ? ` into ${defect[2]}` : ""}`;
  }
  const poolFailed = bodies.some((b) => /^pure-test-pool: the pool of \d+ file\(s\) failed/.test(b));
  const isolatedPassed = bodies.some((b) => /^pure-test-pool: (?:every pooled file passes isolated|rerun run complete)/.test(b));
  const alsoFailsIsolated = bodies.some((b) => /^pure-test-pool: the pooled files also fail isolated/.test(b));
  if (poolFailed && isolatedPassed && !alsoFailsIsolated) {
    const named = testRunnerFailureSignature(lines);
    return `pool failure: ${named && named !== RED_WITH_NO_FAILING_TEST ? named : "pooled not ok"} fails pooled, passes isolated`;
  }
  if (!bodies.some((b) => CI_RUNNER_TIMEOUT_LINE.test(b))) return undefined;
  const runner = testRunnerFailureSignature(lines);
  if (runner !== undefined && runner !== RED_WITH_NO_FAILING_TEST) return runner;
  // W1-T17782: an earlier pool's passing summary says nothing about the one file still running at the cancel.
  const unfinishedFile = unfinishedTestFileReader();
  for (const b of bodies) unfinishedFile.push(b);
  const hung = unfinishedFile.only()?.file;
  if (hung !== undefined) return `timed out during ${hung}`;
  const failZero = bodies.some((b) => /^(?:#|ℹ) fail 0\b/.test(b) || /^pure-test-pool: \w+ run complete\b.*# fail 0\b/.test(b));
  const ran = bodies.some((b) => /^(?:#|ℹ) (?:tests|pass) [1-9]/.test(b) || /^pure-test-pool: \w+ run complete\b/.test(b));
  // W1-T10056: a timed-out test counts as cancelled, not failed, so one such summary, in any file, is no pass.
  const cancelled = bodies.some((b) => /^(?:#|ℹ|pure-test-pool: \w+ RUN\b.*#) cancelled [1-9]/.test(b));
  if (failZero && ran && !cancelled) return "timed out after a passing summary";
  for (let i = bodies.length - 1; i >= 0; i -= 1) {
    const unfinished = /Last started unfinished test: (?!unavailable)(.+?)(?: \(.*\))?\.?$/.exec(bodies[i]!)?.[1]
      ?? /Last test started: (?!none\b)(.+?)\.?$/.exec(bodies[i]!)?.[1];
    if (unfinished) return `timed out during ${unfinished}`.slice(0, 120);
  }
  return "timed out with no test result";
}

/** The signature of a red check whose log is a test runner's but names no failing test. */
export const RED_WITH_NO_FAILING_TEST = "red with no failing test";

/** True when the (timestamp-stripped) lines are a test runner's log. */
function isTestRunnerLog(bodies: readonly string[]): boolean {
  return bodies.some((b) => /^\s*(?:(?:not )?ok \d+ - |# Subtest: |[#ℹ] (?:tests|pass|fail) \d+|[✔✖] )/.test(b));
}

/** W1-T9057: every failure a test runner's log NAMES, in log order, with where the first sits. */
function namedRunnerFailures(bodies: readonly string[]): { named: string[]; firstNamedAt: number } {
  const named: string[] = [];
  let firstNamedAt = -1;
  for (const [i, b] of bodies.entries()) {
    const name = /^\s*not ok \d+ - (.+?)(?:\s+# .*)?$/.exec(b)?.[1]
      ?? /^\s*✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(b)?.[1]
      ?? /^FLAKE-RETRY: .* — (?!\(no test name)(.+)$/.exec(b)?.[1]
      ?? /^COVERAGE-REPORT-FAILED: .*/.exec(b)?.[0];
    if (name !== undefined && !/^failing tests:?$/.test(name.trim())) {
      if (firstNamedAt < 0) firstNamedAt = i;
      named.push(name.trim());
    }
  }
  return { named, firstNamedAt };
}

/** BACKSTOP (W1-T9057): bounds the failing titles a `fix.dispatch` row keeps per failing check. */
export const CI_FAILURE_TESTS_CAP = 5;
/** BACKSTOP (W1-T9057): bounds the log characters a `fix.dispatch` row keeps per failing check. */
export const CI_FAILURE_EXCERPT_CAP = 600;

// Strip only the transport prefix, never an ISO timestamp printed inside a TAP comment/title.
const stripLogTimestamp = (l: string): string => l.replace(/^(?:[^\t]*\t[^\t]*\t)?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "");

/** The distinct failing test titles a runner's log names (at most `cap`); `[]` for any other log. */
export function testRunnerFailures(logTail: string, cap = CI_FAILURE_TESTS_CAP): string[] {
  const bodies = logTail.split("\n").map(stripLogTimestamp);
  if (!isTestRunnerLog(bodies)) return [];
  return [...new Set(namedRunnerFailures(bodies).named)].slice(0, cap);
}

/** At most {@link CI_FAILURE_EXCERPT_CAP} characters of the log around its first failure line (the
 *  tail's end when none is marked), timestamps removed. `undefined` for an empty tail. */
export function ciFailureExcerpt(logTail: string, cap = CI_FAILURE_EXCERPT_CAP): string | undefined {
  const lines = logTail.split("\n").map((l) => stripLogTimestamp(l).trimEnd());
  if (lines.every((l) => l.trim() === "")) return undefined;
  const at = lines.findIndex((l) => /^\s*not ok \d+ - |✖|\bFAIL\b|\bError\b|refused|BLOCKED/.test(l));
  const from = at < 0 ? Math.max(0, lines.length - 12) : Math.max(0, at - 1);
  return lines.slice(from, from + 14).join("\n").trim().slice(0, cap);
}

/** What one failing check of a `fix.dispatch` row carries beyond its signature (W1-T9057). */
export interface CiFailureEvidence {
  check: string;
  tests: string[];
  excerpt?: string;
  tailSource?: string;
}

/** The `ci_failures` entry a `fix.dispatch` row ledgers for one failing check. */
export function ciFailureLedgerEntry(f: { name: string; logTail: string; tailSource?: string; jobId?: string }): {
  check: string; signature: string | null; tests: string[]; excerpt: string | null; tail_source: string | null; job_id?: string;
} {
  return {
    check: f.name,
    signature: ciFailureSignature(f.logTail) ?? null,
    tests: testRunnerFailures(f.logTail),
    excerpt: ciFailureExcerpt(f.logTail) ?? null,
    tail_source: f.tailSource ?? null,
    ...(f.jobId === undefined ? {} : { job_id: f.jobId }),
  };
}

/** A whole runner location/file-wrapper token, never a substring of a human-readable title. */
function runnerTestFile(value: string): string | undefined {
  const path = value.trim().replace(/^(['"])(.*)\1$/, "$2");
  if (path.split("/").some(part => part === "." || part === "..")) return undefined;
  return /^(?:(?:file:\/\/)?(?:\/[^/\r\n'"\0]+)*\/)?(test\/[\w./-]+\.test\.[mc]?[jt]s)(?::[1-9]\d*(?::[1-9]\d*)?)?$/.exec(path)?.[1];
}

const UNKNOWN_RUNNER_LOCATION = "unknown runner failure location";
const runnerFrameFile = (line: string): string | undefined => {
  const value = /^\s+(?:at )?[\w.$<>]+\s+\(([^()]+)\)\s*$/.exec(line)?.[1]
    ?? /^\s+at ((?:file:\/\/\/|\/|test\/)\S+)\s*$/.exec(line)?.[1];
  return value === undefined ? undefined : runnerTestFile(value);
};

/** Read only this TAP failure's own diagnostic keys, not scalar error/expected text or a later test. */
function tapFailureLocation(bodies: readonly string[], at: number, indent: number): string | undefined {
  const keyIndent = " ".repeat(indent + 2);
  if (bodies[at + 1]?.trim() !== "---") {
    const frames: string[] = [];
    for (const line of bodies.slice(at + 1)) {
      const file = runnerFrameFile(line);
      if (file === undefined) break;
      frames.push(file);
    }
    return frames.length ? new Set(frames).size === 1 ? frames[0] : UNKNOWN_RUNNER_LOCATION : undefined;
  }
  if (bodies[at + 1] !== keyIndent + "---") return UNKNOWN_RUNNER_LOCATION;
  const locations: string[] = [], frames: string[] = [];
  let closed = false, inStack = false;
  for (const line of bodies.slice(at + 2)) {
    if (line === keyIndent + "...") { closed = true; break; }
    if (line.trim() && line.length - line.trimStart().length < keyIndent.length) break;
    const key = line.startsWith(keyIndent) ? /^([\w]+):(?:\s*(.*))?$/.exec(line.slice(keyIndent.length)) : null;
    if (key) {
      inStack = key[1] === "stack" && /^[|>]/.test(key[2] ?? "");
      if (key[1] === "location") locations.push(key[2] ?? "");
    } else if (inStack) {
      const file = runnerFrameFile(line);
      if (file !== undefined) frames.push(file);
    }
  }
  if (!closed) return UNKNOWN_RUNNER_LOCATION;
  if (locations.length) {
    const files = locations.map(runnerTestFile);
    return files.every(file => file !== undefined) && new Set(files).size === 1 ? files[0] : UNKNOWN_RUNNER_LOCATION;
  }
  if (frames.length) return new Set(frames).size === 1 ? frames[0] : UNKNOWN_RUNNER_LOCATION;
  // A literal file-wrapper title is itself runner identity; an arbitrary title is not.
  const wrapper = /^\s*not ok \d+ - (.+?)(?:\s+# .*)?$/.exec(bodies[at]!)?.[1];
  return wrapper === undefined ? UNKNOWN_RUNNER_LOCATION : runnerTestFile(wrapper) ?? UNKNOWN_RUNNER_LOCATION;
}

/** `undefined` for non-runner logs; else its first bound failure, explicit unknown, or no-failure marker. */
export function testRunnerFailureSignature(lines: readonly string[]): string | undefined {
  const bodies = lines.map(stripLogTimestamp);
  if (!isTestRunnerLog(bodies)) return undefined;
  const { named, firstNamedAt } = namedRunnerFailures(bodies);
  if (firstNamedAt < 0) return RED_WITH_NO_FAILING_TEST;
  const title = named[0]!;
  const tap = /^(\s*)not ok \d+ - /.exec(bodies[firstNamedAt]!);
  if (tap) {
    const location = tapFailureLocation(bodies, firstNamedAt, tap[1]!.length);
    if (location !== undefined) return location;
  } else if (/^\s*✖ /.test(bodies[firstNamedAt]!)) {
    const summary = bodies.findIndex(line => /^✖ failing tests:?$/.test(line));
    const locations: Array<string | undefined> = [];
    for (let i = summary + 1; summary >= 0 && i < bodies.length - 1; i += 1) {
      const header = /^test at (.+)$/.exec(bodies[i]!);
      const repeated = /^✖ (.+?)(?: \([\d.]+m?s\))?$/.exec(bodies[i + 1]!)?.[1];
      if (header && repeated === title) locations.push(runnerTestFile(header[1]!));
    }
    if (locations.length) {
      return locations.every(file => file !== undefined) && new Set(locations).size === 1 ? locations[0] : UNKNOWN_RUNNER_LOCATION;
    }
    if (summary >= 0) return UNKNOWN_RUNNER_LOCATION;
  }
  const wrapper = runnerTestFile(title);
  if (wrapper !== undefined) return wrapper;
  // Never hand an unbound title path to locateCiFrictionOwner through round.detail.
  if (/test\/[\w./-]+\.test\.[mc]?[jt]s/.test(title)) return UNKNOWN_RUNNER_LOCATION;
  const first = title.replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/\d+/g, "N").trim();
  return first ? first.slice(0, 120) : RED_WITH_NO_FAILING_TEST;
}

/** A refused commit's reason, stripped of its volatile parts, so every round refused the same way
 *  prices ONE harness cause (`fix_refusal:<reason>`) rather than one per sha. */
export function refusalReasonKey(reason: unknown): string {
  if (typeof reason !== "string" || reason.trim() === "") return "commit_refused";
  return kebabSlug(reason.split(/ — |: /)[0]!.replace(/\b[0-9a-f]{7,40}\b/g, "").replace(/\d+/g, "n"), 60);
}

/** A matrix check's FAMILY: `coverage-shard (5/8)` and `coverage-shard (5/4)` are one cause, so a
 *  shard-count change in ci.yml never splits one failure's cost across names. */
export function ciCheckFamily(check: string): string {
  // W1-T11206: `*` is a run-time shard index or total (a matrix read from a needed job's output).
  return check.replace(/\s*\((?:\d+|\*)\/(?:\d+|\*)\)\s*$/, "");
}

export function ciCoverageShardLeg(check: string): { index: number; total: number } | undefined {
  const match = /^coverage-shard \(([1-9]\d*)\/([1-9]\d*)\)$/.exec(check.trim());
  if (!match) return undefined;
  const index = Number(match[1]);
  const total = Number(match[2]);
  return Number.isSafeInteger(total) && index <= total ? { index, total } : undefined;
}

interface CiLogCauseChecks {
  cause: CiFrictionCause;
  checks: string[];
}

function ciLogCauses(r: LedgerRecord, redByHead: ReadonlyMap<string, string[]>, flaky: ReadonlySet<string>): CiLogCauseChecks[] {
  const own = Array.isArray(r.ci_failures)
    ? (r.ci_failures as Array<{ check?: unknown; signature?: unknown }>).filter((f) => typeof f.check === "string")
    : [];
  const failures = own.length > 0
    ? own.map((f) => ({ check: f.check as string, signature: typeof f.signature === "string" ? f.signature : undefined }))
    : (typeof r.head_sha === "string" ? redByHead.get(r.head_sha) ?? [] : []).map((check) => ({ check, signature: undefined as string | undefined }));
  if (failures.length === 0) return [{ cause: { kind: "check", name: "ci-log" }, checks: [] }];
  // W1-T9056: an aggregator is red only because a producer was, so once a producer names its failure the
  // aggregator is dropped from the round's split rather than taking a share of it.
  const producerNamed = failures.some((f) => f.signature && !CI_AGGREGATOR_FAMILIES.has(ciCheckFamily(f.check)));
  const byName = new Map<string, string[]>();
  for (const { check, signature } of failures) {
    if (producerNamed && CI_AGGREGATOR_FAMILIES.has(ciCheckFamily(check))) continue;
    const flakySuffix = signature && flaky.has(signature) ? ":flaky" : "";
    // A failing test file is one cause whichever check it ran in; any other signature stays per-check.
    const name = signature && CI_TEST_FILE_SIGNATURE.test(signature)
      ? `test:${signature}${flakySuffix}`
      : `ci-log:${kebabSlug(ciCheckFamily(check), 40)}${signature ? `:${kebabSlug(signature, 60)}` : ""}${flakySuffix}`;
    const checks = byName.get(name) ?? [];
    checks.push(check);
    byName.set(name, checks);
  }
  return [...byName].map(([name, checks]) => ({ cause: { kind: "check", name }, checks }));
}

/** W1-T9056: checks red only because a producer check was — never a cause of their own when one names it.
 *  These are the names checks report, not job ids: ci.yml's job `ci-required` reports as `ci`. */
const CI_AGGREGATOR_FAMILIES: ReadonlySet<string> = new Set(["coverage-ratchet", "ci", "test-slow", "ci-gate"]);
/** A signature that is exactly a failing test file's path (what {@link testRunnerFailureSignature} returns for one). */
const CI_TEST_FILE_SIGNATURE = /^test\/[\w./-]+\.test\.[mc]?[jt]s$/;

const CHECK_FAILED_ON = " failed on ";

/** The check a sweep's reason names, "<check> failed on <sha>": the text since the last "—", or the reason's start.
 *  W1-T17797: a plain text search. As one pattern over the whole reason it cost 218 s a pass (W1-T17224), and once
 *  rewritten it still threw "Maximum call stack size exceeded" on a reason of eight million characters. */
export function checkNamedInReason(reason: string): string | undefined {
  for (let at = reason.indexOf(CHECK_FAILED_ON); at !== -1; at = reason.indexOf(CHECK_FAILED_ON, at + 1)) {
    const shaAt = at + CHECK_FAILED_ON.length;
    if (!/^[0-9a-f]{7}$/.test(reason.slice(shaAt, shaAt + 7))) continue;
    // A clause that begins with " failed on" names nothing before it.
    if (at === 0 || reason[at - 1] === "—") continue;
    return reason.slice(reason.lastIndexOf("—", at) + 1, at).trim();
  }
  return undefined;
}

/** `head_sha -> the red checks the sweep saw on it`, from `sweep.disposed` (its `red_checks`, or
 *  the check its reason names, "<check> failed on <sha>"). */
function redChecksByHead(records: readonly LedgerRecord[]): Map<string, string[]> {
  const index = new Map<string, string[]>();
  for (const r of records) {
    if (r.step !== "sweep.disposed" || typeof r.head_sha !== "string") continue;
    const listed = Array.isArray(r.red_checks) ? (r.red_checks as unknown[]).filter((c): c is string => typeof c === "string") : [];
    const named = typeof r.reason === "string" ? checkNamedInReason(r.reason) : undefined;
    const checks = listed.length > 0 ? listed : named ? [named] : [];
    if (checks.length > 0) index.set(r.head_sha, checks);
  }
  return index;
}

/** Retry evidence belongs to the exact PR head; an attempted retry alone proves no recovery. */
function retryEvidenceByPrHead(records: readonly LedgerRecord[]) {
  const index = new Map<string, { recovered: Set<string>; failedTitles: string[]; shards: Set<number> }>();
  for (const row of records) {
    if (row.step !== "test.flake_retry" || typeof row.head_sha !== "string" || !/^[a-f0-9]{40}$/i.test(row.head_sha) || !Array.isArray(row.pr_numbers)) continue;
    if (row.retry_outcome !== "recovered" && row.retry_outcome !== "also_failed") continue;
    for (const pr of row.pr_numbers as unknown[]) {
      if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr <= 0) continue;
      const key = `${pr}@${row.head_sha}`;
      const evidence = index.get(key) ?? { recovered: new Set<string>(), failedTitles: [], shards: new Set<number>() };
      if (row.source === "selector-shadow" && typeof row.shard === "number") evidence.shards.add(row.shard);
      if (row.retry_outcome === "recovered" && typeof row.file === "string" && CI_TEST_FILE_SIGNATURE.test(row.file)) evidence.recovered.add(row.file);
      if (row.retry_outcome === "also_failed" && Array.isArray(row.titles)) {
        for (const title of row.titles as unknown[]) if (typeof title === "string" && title !== "" && !evidence.failedTitles.includes(title)) evidence.failedTitles.push(title);
      }
      index.set(key, evidence);
    }
  }
  return index;
}

interface CiCoverageShardObservation {
  index: number;
  total: number;
  retry: boolean;
  cache: "WARM" | "COLD" | "MIXED" | "UNKNOWN";
}

function coverageShardObservations(checks: readonly string[], evidence: readonly CiFailureEvidence[], retriedShards?: ReadonlySet<number>): CiCoverageShardObservation[] {
  const legs = new Map<string, CiCoverageShardObservation>();
  for (const check of checks) {
    const leg = ciCoverageShardLeg(check);
    if (!leg) continue;
    const excerpt = evidence.find((failure) => failure.check === check)?.excerpt ?? "";
    const retry = retriedShards?.has(leg.index) === true || /^FLAKE-RETRY: retry ALSO failed — |^FLAKE-RETRY-RECOVERED: a flake, not a pass — /m.test(excerpt);
    const warm = /^Cache restored from key: bash-3\.2-\S+/m.test(excerpt);
    const cold = /^Cache not found for input keys: bash-3\.2-\S+/m.test(excerpt);
    const cache = warm && cold ? "MIXED" : warm ? "WARM" : cold ? "COLD" : "UNKNOWN";
    legs.set(`${leg.index}/${leg.total}`, { ...leg, retry, cache });
  }
  return [...legs.values()];
}

interface RoundBoundary {
  ts: string;
  detail?: string;
  round?: number;
  cause: CiFrictionCause;
  /** A round that repaired several red checks at once: its minutes split evenly across them. */
  split?: CiLogCauseChecks[];
  /** Every red check the round was dispatched for, kept when a refused commit replaces the split. */
  dispatchedChecks?: string[];
  /** The round's own worker minutes (`elapsed_ms`, W1-T1219), when the row carries them. */
  elapsed?: number;
  /** The pull request the round's head belongs to, for a run that logged no `pr.opened`. */
  pr?: number;
  prUrl?: string;
  auditPrUrl?: string;
  jobIds?: string[];
  headSha?: string;
  evidence?: CiFailureEvidence[];
}

/** `head_sha -> pull request`, from any row naming both (the sweep's `sweep.disposed`). The daemon
 *  sweep's fix rounds share one `DAEMON-*` run id across many PRs and log no `pr.opened`, so the
 *  head they repaired is the only thing that ties a round to its PR. */
export function headPrIndex(records: readonly LedgerRecord[]): Map<string, number> {
  const index = new Map<string, number>();
  for (const r of records) {
    if (typeof r.head_sha !== "string" || index.has(r.head_sha)) continue;
    const pr = typeof r.pr_number === "number" ? r.pr_number : prNumberFromUrl(r.pr_url);
    if (pr !== undefined) index.set(r.head_sha, pr);
  }
  return index;
}

/**
 * Every `fix.dispatch` / `fix.base_refreshed` round, attributed to a cause and priced by its own
 * worker minutes (`elapsed_ms`, dispatch to the round's end) when the row carries them, else the
 * wall-clock minutes since the run's previous round (or its `pr.opened`, for the first). A sweep
 * round (a `DAEMON-*` run, no `pr.opened`) is tied to its PR by the head it repaired. A round
 * whose own `fix.commit_refused` fired is priced as `fix_refusal` instead of whatever triggered it
 * — the harness bought no progress that round, which is the waste design point (iv) asks for.
 */
export function ciFrictionRoundsFromLedger(records: readonly LedgerRecord[]): CiFrictionRound[] {
  const prByRun = runPrIndex(records);
  const prByHead = headPrIndex(records);
  const urlByRun = runPrUrlIndex(records);
  const urlByHead = new Map<string, string>();
  for (const r of records) if (typeof r.head_sha === "string" && typeof r.pr_url === "string" && !urlByHead.has(r.head_sha)) urlByHead.set(r.head_sha, r.pr_url);
  const retriesByPrHead = retryEvidenceByPrHead(records);
  const redByHead = redChecksByHead(records);
  // A refusal belongs to the latest dispatch of the same run on the same round: a numbered round
  // (an implement run) or, for the sweep's "resume"/"fresh" rounds, the same head sha.
  const roundKey = (r: LedgerRecord): string | undefined =>
    typeof r.run_id !== "string" ? undefined : typeof r.round === "number" ? `${r.run_id}#${r.round}` : typeof r.head_sha === "string" ? `${r.run_id}@${r.head_sha}` : undefined;
  const lastDispatch = new Map<string, RoundBoundary>();
  const byRun = new Map<string, RoundBoundary[]>();
  const opens = new Map<string, string>();
  for (const r of records) {
    if (typeof r.run_id !== "string" || typeof r.ts !== "string") continue;
    if (r.step === "pr.opened" && !opens.has(r.run_id)) {
      opens.set(r.run_id, r.ts);
      continue;
    }
    if (r.step === "fix.dispatch") {
      const round = typeof r.round === "number" ? r.round : undefined;
      const roundPr = prByRun.get(r.run_id) ?? (typeof r.head_sha === "string" ? prByHead.get(r.head_sha) : undefined);
      const retryEvidence = retriesByPrHead.get(`${roundPr}@${String(r.head_sha)}`);
      const split = r.mode === "ci-log" ? ciLogCauses(r, redByHead, retryEvidence?.recovered ?? new Set<string>()) : conflictCauses(r);
      const list = byRun.get(r.run_id) ?? [];
      const elapsed = typeof r.elapsed_ms === "number" && r.elapsed_ms > 0 ? r.elapsed_ms / 60_000 : undefined;
      const named = Array.isArray(r.ci_failures)
        ? (r.ci_failures as Array<{ check?: unknown; signature?: unknown }>).map((f) => `${String(f.check)}${typeof f.signature === "string" ? `: ${f.signature}` : ""}`).join("; ")
        : "";
      const conflicted = Array.isArray(r.conflicted_files) ? (r.conflicted_files as unknown[]).filter((f) => typeof f === "string").slice(0, 3).join(", ") : "";
      const detail = [`${String(r.mode)} round`, named, conflicted ? `conflicted: ${conflicted}` : ""].filter(Boolean).join(" — ");
      const jobIds = Array.isArray(r.ci_failures)
        ? (r.ci_failures as Array<{ job_id?: unknown } | null>).map(f => f?.job_id)
          .filter((id): id is string => typeof id === "string" && /^[1-9]\d*$/.test(id))
        : undefined;
      const boundary: RoundBoundary = { ts: r.ts, detail, round, cause: causeFromDispatchMode(r.mode), split, dispatchedChecks: split?.flatMap((s) => s.checks), elapsed, pr: typeof r.head_sha === "string" ? prByHead.get(r.head_sha) : undefined, prUrl: typeof r.head_sha === "string" ? urlByHead.get(r.head_sha) : undefined, headSha: typeof r.head_sha === "string" ? r.head_sha : undefined, evidence: failureEvidenceOf(r),
        jobIds, auditPrUrl: typeof r.pr_url === "string" && prNumberFromUrl(r.pr_url) !== undefined ? r.pr_url : undefined };
      list.push(boundary);
      byRun.set(r.run_id, list);
      const key = roundKey(r);
      if (key) lastDispatch.set(key, boundary);
    } else if (r.step === "fix.commit_refused") {
      const key = roundKey(r);
      const boundary = key ? lastDispatch.get(key) : undefined;
      if (boundary) {
        boundary.cause = { kind: "fix_refusal", name: refusalReasonKey(r.reason) };
        boundary.split = undefined;
        boundary.detail = typeof r.reason === "string" ? r.reason : boundary.detail;
      }
    } else if (r.step === "fix.base_refreshed") {
      const files = Array.isArray(r.matching_base_files) ? (r.matching_base_files as unknown[]).filter((f): f is string => typeof f === "string") : [];
      const list = byRun.get(r.run_id) ?? [];
      list.push({ ts: r.ts, cause: { kind: "main_merge", name: files[0] ?? "main" }, detail: files.length > 0 ? `main merged in over ${files.slice(0, 3).join(", ")}` : "main merged in" });
      byRun.set(r.run_id, list);
    }
  }
  const rounds: CiFrictionRound[] = [];
  for (const [runId, list] of byRun) {
    const runPr = prByRun.get(runId);
    const sorted = [...list].sort((a, b) => a.ts.localeCompare(b.ts));
    let prevTs = opens.get(runId) ?? sorted[0]?.ts;
    for (const boundary of sorted) {
      const pr = runPr ?? boundary.pr;
      // A gap between two rows of a shared sweep run spans OTHER PRs' work, so it prices nothing.
      const minutes = boundary.elapsed ?? (runPr !== undefined ? minutesBetween(prevTs, boundary.ts) : undefined);
      if (pr !== undefined && minutes !== undefined) {
        const causes = boundary.split ?? [{ cause: boundary.cause, checks: [] as string[] }];
        const prUrl = urlByRun.get(runId) ?? boundary.prUrl;
        const auditPrUrl = urlByRun.get(runId) ?? boundary.auditPrUrl;
        // A `test.flake_retry` row whose retry ALSO failed names the titles a round's own log may not have carried.
        const retryEvidence = retriesByPrHead.get(`${pr}@${String(boundary.headSha)}`);
        const titles = retryEvidence?.failedTitles ?? [];
        const evidence = boundary.evidence !== undefined && boundary.evidence.length > 0
          ? boundary.evidence
          : titles.length > 0 && boundary.cause.kind === "check" ? [{ check: "test.flake_retry", tests: titles.slice(0, CI_FAILURE_TESTS_CAP) }] : [];
        for (const { cause, checks } of causes) {
          const round: CiFrictionRound = { pr, cause, minutes: minutes / causes.length, at: boundary.ts, ...(boundary.detail ? { detail: boundary.detail } : {}),
            ...(evidence.length > 0 ? { evidence } : {}),
            // The link rides with the evidence it belongs to: a round that names nothing keeps the shape it always had.
            ...(evidence.length > 0 && prUrl !== undefined ? { prUrl } : {}) };
          // W1-T13525: the head only keys the diff read, so it is not enumerable: a round's compared and serialized shape stays as it was.
          if (boundary.headSha !== undefined) Object.defineProperty(round, "headSha", { value: boundary.headSha, enumerable: false });
          if (boundary.jobIds?.length) Object.defineProperty(round, "jobIds", { value: boundary.jobIds, enumerable: false });
          if (auditPrUrl !== undefined) Object.defineProperty(round, "auditPrUrl", { value: auditPrUrl, enumerable: false });
          const repairedChecks = [...new Set((boundary.split ? checks : boundary.dispatchedChecks ?? []).map(ciCheckFamily))];
          if (repairedChecks.length > 0) Object.defineProperty(round, "repairedChecks", { value: repairedChecks, enumerable: false });
          const coverageShards = coverageShardObservations(checks, evidence, retryEvidence?.shards);
          if (coverageShards.length > 0) Object.defineProperty(round, "coverageShards", { value: coverageShards });
          rounds.push(round);
        }
      }
      prevTs = boundary.ts;
    }
  }
  return [...rounds, ...preopenRounds(records, prByRun)];
}

/** The cause a failed pre-open step is priced under: its name, less what one build put after a ": ". */
const preopenStepName = (step: string): string => kebabSlug(step.split(": ")[0]!, 60) || "unnamed";

/**
 * The model rounds that failed pre-open checks cost: from the failed check to the check after the repair, or to the end
 * of the repair turn when no second check ran. A run that never opened a pull request is not priced, as no other round of
 * one is. The minutes split evenly over the kinds of step that failed. An older test the build broke takes its share but
 * prices nothing: that is the build's own defect, not a fault of the harness.
 */
function preopenRounds(records: readonly LedgerRecord[], prByRun: ReadonlyMap<string, number>): CiFrictionRound[] {
  const byRun = new Map<string, LedgerRecord[]>();
  for (const r of records) {
    if (typeof r.run_id !== "string" || typeof r.ts !== "string" || !prByRun.has(r.run_id)) continue;
    const isGate = r.step === "implement.preopen_gate";
    if (!isGate && (r.step !== "implement.preopen_continued" || r.continued_by !== undefined)) continue;
    byRun.set(r.run_id, [...byRun.get(r.run_id) ?? [], r]);
  }
  return [...byRun].flatMap(([runId, rows]) => {
    rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    const failedAt = rows.findIndex((r) => r.result === "fail" && r.after_repair !== true);
    const gate = rows[failedAt];
    if (gate === undefined || !Array.isArray(gate.failed)) return [];
    const later = rows.slice(failedAt + 1);
    const end = later.find((r) => r.after_repair === true) ?? later.find((r) => r.step === "implement.preopen_continued");
    const minutes = minutesBetween(gate.ts, end?.ts);
    if (minutes === undefined) return [];
    const details = (gate.failed_detail ?? {}) as Record<string, unknown>;
    const failed = gate.failed.filter((step): step is string => typeof step === "string");
    const own = failed.some((step) => step.startsWith(BROKEN_SUITE_STEP));
    const steps = new Map<string, string>();
    for (const step of failed) if (!step.startsWith(BROKEN_SUITE_STEP) && !steps.has(preopenStepName(step))) steps.set(preopenStepName(step), step);
    return [...steps].map(([name, step]): CiFrictionRound => ({
      pr: prByRun.get(runId)!, cause: { kind: "preopen", name }, minutes: minutes / (steps.size + (own ? 1 : 0)), at: String(end!.ts),
      detail: `${step} failed before the pull request opened${typeof details[step] === "string" ? ` — ${details[step]}` : ""}`.slice(0, 1000),
    }));
  });
}

/** The persisted gate-fire-rate report (W1-T4115) — `undefined` when it has never been measured,
 *  never a guessed report. */
export function readGateFireRateReport(stateDir: string): GateFireRateReport | undefined {
  const p = gateFireRatesPath(stateDir);
  if (!existsSync(p)) return undefined;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as GateFireRateReport;
  } catch {
    // deliberate: an unreadable report prices zero check causes this pass, never a fabricated one.
    return undefined;
  }
}

// ── Drafting the costliest untracked cause ──────────────────────────────────────────────────

/** The idempotency key a filed task's `origin:` carries — matched against every `origin:` the plan
 *  already holds so a tracked cause is never re-drafted. */
export function ciFrictionOrigin(cause: CiFrictionCause): string {
  return `ci-friction:${ciFrictionCauseKey(cause)}`;
}

/** What the plan says about every ci-friction cause: each task naming one, with when its build merged. */
export interface CiFrictionPlanState {
  /** `catalog: "destination"` marks a task read from the plan destination's catalog (W1-T13430). */
  tasks: Array<CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated & { catalog?: "destination" }>;
  /** Shards naming a ci-friction origin that did not parse, with why. */
  unreadable?: string[];
  /** Set when the fetch failed and the last fetched main was read instead — named, never silent. */
  degraded?: string;
  /** W1-T13430: present only when this host's plan destination takes tasks: whether its catalog was read. */
  destination?: CiFrictionDestinationRead;
}

/** W1-T13430: the plan destination's catalog, read beside the public plan. No field names the private repository. */
export type CiFrictionDestinationRead =
  /** `tasks` were added; `duplicates` are ids both catalogs hold, kept as the public record; `degraded` a failed fetch. */
  | { outcome: "read"; tasks: number; duplicates?: string[]; degraded?: string }
  /** The catalog could not be read, so no cause is drafted this pass: a missing read is not evidence of an unfiled cause. */
  | { outcome: "unreadable"; reason: string };

/** Runs git against a checkout and returns stdout. */
export type CiFrictionGit = (args: string[]) => string;

/** How far back the plan-history reads walk. Every read is ONE bounded `git log`, never one per shard:
 *  a full-history walk per shard took about a minute each on this repo (measured 2026-10-02). */
export const CI_FRICTION_HISTORY_SINCE = "--since=60.days";

/**
 * When each of `ids` merged on `refName`: the OLDEST commit whose body carries an anchored `Remudero-Task: <id>` line
 * (`trailerTaskIds`). A GitHub squash body puts that line mid-body, where git's `%(trailers)` never looks — read that
 * way, main credited 38 ids against 1,541 body lines from 2026-09-25 to 2026-10-13, so a merged remedy stayed
 * unmerged and its effect was never measured. ONE `git log`, bounded by an id-scoped `--grep`, not by age: a remedy's
 * credit must not expire while its cause is still priced.
 */
export function bodyCreditedMergeTimes(git: CiFrictionGit, refName: string, ids: readonly string[]): Map<string, string> {
  return new Map([...bodyCreditedMerges(git, refName, ids)].map(([id, merge]) => [id, merge.at]));
}

/** The pull request a task's merge squashed, when the build's own commit on main names it. */
export interface CiFrictionMergedPr { mergedPr?: number }

/** {@link bodyCreditedMergeTimes}, with the pull request each crediting commit squashed: the `(#<number>)` its subject ends with. */
export function bodyCreditedMerges(git: CiFrictionGit, refName: string, ids: readonly string[]): Map<string, { at: string; pr?: number }> {
  const wanted = new Set(ids.filter(id => /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(id)));
  const merges = new Map<string, { at: string; pr?: number }>();
  if (wanted.size === 0) return merges;
  const grep = `--grep=^Remudero-Task:[[:space:]]*(${[...wanted].join("|")})[[:space:]]*$`;
  for (const record of git(["log", refName, "-E", grep, "--format=%x1e%cI%x1f%B"]).split("\x1e")) {
    const [at = "", body] = record.split("\x1f");
    // `git log` lists newest first, so overwriting keeps the oldest crediting commit.
    if (at.trim() === "" || body === undefined) continue;
    const pr = /^[^\n]*\(#(\d+)\)[ \t]*(?:\n|$)/.exec(body)?.[1];
    for (const id of trailerTaskIds(body)) if (wanted.has(id)) merges.set(id, { at: at.trim(), ...(pr ? { pr: Number(pr) } : {}) });
  }
  return merges;
}

/** `path -> commit time` from one `git log --name-only` walk; `pick` keeps the oldest or newest. */
export function pathTimesFromLog(text: string, pick: "oldest" | "newest"): Map<string, string> {
  const out = new Map<string, string>();
  let at: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("\u0001")) {
      at = line.slice(1);
      continue;
    }
    if (!line || !at) continue;
    // `git log` lists newest first: overwriting keeps the oldest, first-write-wins keeps the newest.
    if (pick === "oldest" || !out.has(line)) out.set(line, at);
  }
  return out;
}

/** What a record's title says its cause cost when it was filed, in PR minutes. */
const filedMinutes = (title: string | undefined): number | undefined => {
  const cost = /\bcost (\d+(?:\.\d+)?) PR minute/.exec(title ?? "")?.[1];
  return cost === undefined ? undefined : Number(cost);
};

/** Read every task whose `origin:` names a ci-friction cause from `refName`, and when each one's build
 *  merged: the commit whose body carries its `Remudero-Task:` line, else the commit that set it `merged`. */
export function readCiFrictionPlanTasks(git: CiFrictionGit, shardsDir: string, refName = "origin/main", onUnreadable: (path: string, reason: string) => void = () => {},
  catalog: "public" | "destination" = "public"): Array<CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated> {
  let listed = "";
  try {
    listed = git(["grep", "-l", "-E", "^[[:space:]]*origin:[[:space:]]*[\"']?(ci-friction|hot-file):", refName, "--", shardsDir]);
  } catch (e) {
    // `git grep` exits 1 on no match, which is an empty plan; any other failure is a real one.
    if ((e as { status?: number }).status !== 1) throw e;
  }
  const paths = listed.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => l.replace(`${refName}:`, ""));
  // Source registration needs a delivery on main's first-parent history. A feature commit's
  // authored time cannot describe its eventual merge; the older remedy credit reader stays intact.
  const builds = new Map<string, Array<{ at: string; revision: string; changed: string[] }>>();
  // W1-T13430: the destination's history holds filings and status edits, never builds, so it is not walked as builds.
  if (catalog === "public") for (const block of git(["log", refName, CI_FRICTION_HISTORY_SINCE,
    "--format=%x01%cI%x09%H%x00%B%x00", "--name-only", "--first-parent", "--diff-merges=first-parent", "--max-count=4096"]).split("\x01")) {
    const fields = block.split("\x00");
    if (fields.length !== 3) continue;
    const [at, revision] = fields[0]!.split("\t");
    if (!at || !Number.isFinite(Date.parse(at)) || !revision || !/^[0-9a-f]{40}$/.test(revision)) continue;
    const commit = { at, revision, changed: fields[2]!.split("\n").filter(line => /^(src|scripts)\//.test(line)) };
    for (const id of trailerTaskIds(fields[1])) {
      let group = builds.get(id);
      if (group === undefined) { group = []; builds.set(id, group); }
      group.push(commit);
    }
  }
  const tasks: Array<CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated> = [];
  for (const path of paths) {
    let parsed: ReturnType<typeof loadPlanFromYaml>;
    let text = "";
    try {
      text = git(["show", `${refName}:${path}`]);
      parsed = loadPlanFromYaml(text, path);
    } catch (error) {
      // One unparseable shard is reported by name, never fatal: the rest of the plan still decides.
      onUnreadable(path, String((error as Error)?.message ?? error).split("\n")[0]!);
      continue;
    }
    for (const task of parsed.tasks) {
      if (typeof task.origin !== "string" || parseCiFrictionOrigin(task.origin) === undefined) continue;
      const retired = (task as { retirement?: unknown }).retirement !== undefined;
      const reopensAt = retired ? retirementReopensAt(text) : undefined;
      tasks.push({ id: task.id, origin: task.origin, status: String(task.status ?? "queued"), retired, files: [...(task.files ?? [])], path, ...(reopensAt ? { reopensAt } : {}),
        ...(filedMinutes(task.title) === undefined ? {} : { filedMinutes: filedMinutes(task.title) }) });
    }
  }
  // A destination commit naming a task is its filing, not its build: only its `status: merged` flip dates the build.
  const merges = catalog === "public" ? bodyCreditedMerges(git, refName, tasks.map(task => task.id)) : new Map<string, { at: string; pr?: number }>();
  for (const task of tasks) {
    const merge = merges.get(task.id);
    if (merge) task.mergedAt = merge.at;
    if (merge?.pr !== undefined) task.mergedPr = merge.pr;
  }
  const fallbackPaths = [...new Set(tasks.filter(task => task.status === "merged" && !task.mergedAt && task.path).map(task => task.path!))];
  if (fallbackPaths.length > 0) {
    const flips = pathTimesFromLog(git(["log", refName, CI_FRICTION_HISTORY_SINCE, "-S", "status: merged", "--format=%x01%cI", "--name-only", "--", ...fallbackPaths]), "oldest");
    for (const task of tasks) {
      if (task.status === "merged" && !task.mergedAt && task.path) task.mergedAt = flips.get(task.path);
    }
  }
  let sourceReads = 0;
  for (const task of tasks) {
    const owner = task.files.find((file) => /^(?:src|scripts)\/[A-Za-z0-9_./-]+\.(?:ts|mjs|js|sh)$/.test(file)
      && !file.endsWith(".test.ts") && !file.split("/").some((part) => part === "." || part === ".."));
    const build = owner ? [...(builds.get(task.id) ?? [])].reverse().find((entry) => entry.changed.includes(owner)) : undefined;
    if (catalog === "destination") {
      task.preventionSource = { state: "unavailable", reason: "destination-catalog-task" };
    } else if (!owner || !build) {
      task.preventionSource = { state: "unavailable", reason: "no-credited-owning-source-build" };
    } else if (sourceReads >= 32) {
      task.preventionSource = { state: "unavailable", reason: "source-registration-read-cap" };
    } else {
      sourceReads += 1;
      try {
        const blob = git(["rev-parse", `${build.revision}:${owner}`]).trim();
        task.preventionSource = /^[0-9a-f]{40}$/.test(blob)
          ? { id: task.origin, taskId: task.id, causeKey: parseCiFrictionOrigin(task.origin)!.key,
            path: owner, blob, mergeRevision: build.revision, mergedAt: build.at, workScope: "fix-worker-attempt" }
          : { state: "unavailable", reason: "owning-source-blob-invalid" };
      } catch {
        task.preventionSource = { state: "unavailable", reason: "owning-source-blob-unreadable" };
      }
    }
  }
  return tasks;
}

/** The daemon's image checkout may trail a just-merged filing for minutes, so fetch main first. A failed
 *  fetch DEGRADES to the last fetched main and says so: the ledger's landed-filing receipts cover what
 *  this gardener itself filed since, and failing the whole pass (74 times on 2026-10-01/02, one
 *  `spawnSync git ETIMEDOUT` each) measured nothing and drafted nothing. */
export function readCiFrictionPlanState(repoRoot: string, git?: CiFrictionGit, catalog: "public" | "destination" = "public"): CiFrictionPlanState {
  const options = { encoding: "utf8" as const, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } };
  const run: CiFrictionGit = git ?? ((args) => execFileSync("git", ["-C", repoRoot, ...args], options));
  let degraded: string | undefined;
  try {
    run(["fetch", "--quiet", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  } catch (e) {
    // Not an empty plan: the outcome is carried as `degraded`, ledgered, and the last fetched main is read.
    // A destination's git error names its private remote and checkout, so its reason names the rule only (W1-T11768).
    degraded = catalog === "destination" ? "fetch failed; read the last fetched origin/main"
      : `fetch failed (${String((e as Error)?.message ?? e).split("\n")[0]}); read the last fetched origin/main`;
  }
  const shards = relative(repoRoot, join(resolveRepoLayout(repoRoot).planDir, "tasks.d"));
  const unreadable: string[] = [];
  const tasks = readCiFrictionPlanTasks(run, shards, "origin/main", (path, reason) => unreadable.push(`${path}: ${reason}`), catalog);
  return { tasks, ...(degraded ? { degraded } : {}), ...(unreadable.length > 0 ? { unreadable } : {}) };
}

/**
 * W1-T13430: the public plan state plus the ci-friction tasks of the plan destination's catalog, when this host files
 * new tasks there (`<stateDir>/plan-destination.json` lists `task`). Without that, `plan` is returned as it is and
 * nothing else is read. The destination is read by {@link readCiFrictionPlanState} on its checkout
 * (`<config.root>/repos/<name>`), at its fetched main. An id both catalogs hold keeps the public record and is named.
 * A catalog that cannot be read (an unreadable host file, no checkout, a failed read, a shard that does not parse) is
 * `unreadable`, so the pass drafts nothing. No reason quotes git, the host file or a path naming the repository.
 */
export function withCiFrictionDestinationPlan(plan: CiFrictionPlanState, stateDir: string,
  read: (checkoutDir: string) => CiFrictionPlanState = (checkoutDir) => readCiFrictionPlanState(checkoutDir, undefined, "destination")): CiFrictionPlanState {
  const named = planDestinationRepository(stateDir);
  if (named.outcome === "off" || (named.outcome === "named" && !named.kinds.includes("task"))) return plan;
  const unreadable = (reason: string): CiFrictionPlanState => ({ ...plan, destination: { outcome: "unreadable", reason } });
  // The resolver's reason names the host file's path and the rule only.
  if (named.outcome === "unreadable") return unreadable(named.reason);
  // A directory with no `.git` of its own would let git read an enclosing repository as the catalog.
  if (!existsSync(join(named.checkoutDir, ".git"))) return unreadable("the plan destination has no checkout on this host");
  let destination: CiFrictionPlanState;
  try {
    destination = read(named.checkoutDir);
  } catch {
    // Not an empty catalog: the pass drafts nothing (`unreadable`). The thrown text is dropped because git's message
    // names the private remote and checkout path (W1-T11768).
    return unreadable("the plan destination's catalog could not be read at its fetched main");
  }
  if (destination.unreadable?.length) {
    return unreadable(`${destination.unreadable.length} ci-friction shard(s) of the plan destination's catalog did not parse`);
  }
  const publicIds = new Set(plan.tasks.map((task) => task.id));
  const duplicates = destination.tasks.filter((task) => publicIds.has(task.id)).map((task) => task.id);
  const added = destination.tasks.filter((task) => !publicIds.has(task.id)).map((task) => ({ ...task, catalog: "destination" as const }));
  return { ...plan, tasks: [...plan.tasks, ...added], destination: { outcome: "read", tasks: added.length,
    ...(duplicates.length > 0 ? { duplicates } : {}), ...(destination.degraded ? { degraded: destination.degraded } : {}) } };
}

/** Whether a job runs on the merge queue's group commit: its workflow declares `merge_group`, and a job
 *  `if:` that branches on `github.event_name` names it. An `if:` that never reads the event is not a filter. */
export function runsOnMergeGroup(on: unknown, jobIf: unknown): boolean {
  const events = typeof on === "string" ? [on]
    : Array.isArray(on) ? on.filter((event): event is string => typeof event === "string")
    : on && typeof on === "object" ? Object.keys(on) : [];
  if (!events.includes("merge_group")) return false;
  if (typeof jobIf !== "string" || !jobIf.includes("github.event_name")) return true;
  return /==\s*['"]merge_group['"]/.test(jobIf);
}

/** Why a check's declared workflow owner was not resolved, as a suffix for its escalation; undefined when it was not a gap. */
function workflowGap(search: OwnerSearch, key: string, details: readonly string[]): string | undefined {
  const family = key.startsWith("check:") ? ownerSearchTerms(key, details).at(-1) : undefined;
  const gap = family === undefined ? undefined : search.workflowGaps?.().find(entry => entry.family === family);
  return gap ? `; ${gap.reason}` : undefined;
}

/** GitHub's matrix expansion, as far as naming checks needs it: the product of each key's list, less
 *  `exclude`, plus `include` (extending each original combination it does not contradict, else a new one). */
export function expandWorkflowMatrix(matrix: unknown): Array<Record<string, unknown>> | string {
  if (matrix === undefined) return [{}];
  if (!matrix || typeof matrix !== "object" || Array.isArray(matrix)) return "matrix is not a literal mapping";
  const spec = matrix as Record<string, unknown>;
  const keys = Object.keys(spec).filter(key => key !== "include" && key !== "exclude");
  let rows: Array<Record<string, unknown>> = keys.length > 0 ? [{}] : [];
  for (const key of keys) {
    // W1-T11206: a dimension read at run time from a needed job's output names its checks with `*`.
    const values = typeof spec[key] === "string" && /^\$\{\{\s*fromJSON\(\s*needs\.[\w-]+\.outputs\.[\w-]+\s*\)\s*\}\}$/.test(spec[key] as string)
      ? ["*"] : spec[key];
    if (!Array.isArray(values)) return `matrix.${key} is not a literal list`;
    rows = rows.flatMap(row => values.map(value => ({ ...row, [key]: value })));
  }
  const entries = (field: "include" | "exclude"): Array<Record<string, unknown>> | string => {
    const list = spec[field] ?? [];
    return Array.isArray(list) && list.every(item => item && typeof item === "object" && !Array.isArray(item))
      ? list as Array<Record<string, unknown>> : `matrix.${field} is not a literal list of mappings`;
  };
  const exclude = entries("exclude");
  const include = entries("include");
  if (typeof exclude === "string") return exclude;
  if (typeof include === "string") return include;
  rows = rows.filter(row => !exclude.some(entry => Object.entries(entry).every(([key, value]) => row[key] === value)));
  const originals = rows.length;
  for (const entry of include) {
    let extended = false;
    for (const row of rows.slice(0, originals)) {
      if (Object.entries(entry).every(([key, value]) => !keys.includes(key) || row[key] === value)) {
        Object.assign(row, entry);
        extended = true;
      }
    }
    if (!extended) rows.push({ ...entry });
  }
  return rows;
}

/** The check names one job reports: its `name` rendered over each matrix combination, or why it cannot be. */
export function workflowJobCheckNames(name: string, matrix: unknown): string[] | string {
  if (!name.includes("${{")) return [name];
  const rows = expandWorkflowMatrix(matrix);
  if (typeof rows === "string") return rows;
  const names = new Set<string>();
  for (const row of rows) {
    let failure: string | undefined;
    const rendered = name.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression: string) => {
      if (/^needs\.[\w-]+\.outputs\.[\w-]+$/.test(expression)) return "*";
      const key = /^matrix\.([\w-]+)$/.exec(expression)?.[1];
      const value = key === undefined ? undefined : row[key];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
      failure ??= `\${{ ${expression} }} has no literal value`;
      return "";
    });
    if (failure !== undefined) return failure;
    names.add(rendered);
  }
  return names.size > 0 ? [...names] : "matrix expands to no combination";
}

/** A test file is evidence, never an owner — under a test/ directory or named *.test.*. */
export function isCiFrictionTestFile(file: string): boolean {
  return /(?:^|\/)test\//.test(file) || /\.test\.[mc]?[jt]s$/.test(file);
}

/** Every commit `source` reaches with its parents, and the paths each one added. The unit journal keeps one saved
 *  revision per past pass that read a file, so a range read per revision grew to about ten minutes a pass; these two
 *  reads answer for every revision in seconds. */
function readAdditions(git: CiFrictionGit, source: string): { parents: Map<string, string[]>; added: Map<string, string[]> } {
  const parents = new Map(git(["rev-list", "--parents", source]).split("\n").filter(Boolean).map((line): [string, string[]] => {
    const [commit = "", ...rest] = line.trim().split(" ");
    return [commit, rest];
  }));
  const added = new Map(git(["log", "--diff-filter=A", "--name-only", "--format=%x01%H", source]).split("\x01").filter(Boolean).map((block): [string, string[]] => {
    const [commit = "", ...paths] = block.split("\n").filter(Boolean);
    return [commit, paths];
  }));
  return { parents, added };
}

/** Pin fetched main for literal source reads and declared workflow identities (W1-T6311).
 *  Missing paths are absence and failed git reads refuse the pass; a workflow shape it cannot name, or two
 *  owners it cannot tell apart, is a gap for that check alone ({@link OwnerSearch.workflowGaps}). */
export function gitCiFrictionOwnerSearch(git: CiFrictionGit, refName = "origin/main"): CiFrictionOwnerSearch {
  let revision: string | undefined;
  const pinned = (): string => {
    if (!revision) {
      const source = git(["rev-parse", "--verify", `${refName}^{commit}`]).trim();
      if (!/^[0-9a-f]{40}$/.test(source)) throw new Error(`ci-friction ownership: invalid revision for ${refName}`);
      revision = source;
    }
    return revision;
  };
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const workflowWitnesses = new Map<string, unknown>();
  const workflowGaps = new Map<string, string>();
  let workflowDocs: Array<{ file: string; document: ReturnType<typeof parseDocument> }> | undefined;
  const identity = (name: string) => kebabSlug(ciCheckFamily(name), 200);
  const addedBy = new Map<string, number | undefined>();
  let squashes: { revision: string; byPr: Map<number, string[]> } | undefined;
  let history: { revision: string } & ReturnType<typeof readAdditions> | undefined;
  return {
    pin: () => gitCiFrictionOwnerSearch(git, refName),
    historyRevision: pinned,
    addedSince: (base) => {
      const source = pinned();
      if (history?.revision !== source) history = { revision: source, ...readAdditions(git, source) };
      const { parents, added } = history;
      // A commit outside this history (not an ancestor, or unknown) cannot vouch for its units: undefined reruns them, so
      // no unit is reused on a history that does not hold it.
      if (!parents.has(base)) return undefined;
      const before = new Set([base]);
      for (const commit of before) for (const parent of parents.get(commit) ?? []) before.add(parent);
      return new Set([...added].flatMap(([commit, paths]) => before.has(commit) ? [] : paths));
    },
    readSource: (file) => git(["show", `${pinned()}:${file}`]),
    testFilesContaining: (term) => {
      const source = pinned();
      try {
        return git(["grep", "--no-color", "-l", "-z", "-F", "-e", term, source, "--", ":(glob)test/**/*.test.ts"])
          .split("\0").filter(path => path.startsWith(`${source}:`)).map(path => path.slice(source.length + 1));
      } catch (error) {
        const failure = error as { status?: number; stderr?: unknown };
        if (failure.status !== 1 || String(failure.stderr ?? "").trim()) throw error;
        return [];
      }
    },
    addedByPr: (file) => {
      if (!addedBy.has(file)) {
        // The oldest commit adding the path; a squash merge's subject ends `(#N)`.
        const first = git(["log", "--diff-filter=A", "--format=%s", pinned(), "--", file]).trim().split("\n").at(-1) ?? "";
        const pr = /\(#(\d+)\)\s*$/.exec(first)?.[1];
        addedBy.set(file, pr === undefined ? undefined : Number(pr));
      }
      return addedBy.get(file);
    },
    readPrChangedPaths: (pr) => {
      const source = pinned();
      // One history read names every squash's changed paths. Disable rename detection so both the old and new
      // paths remain reachable; a pull request with no squash in the window stays unread.
      if (squashes?.revision !== source) {
        const byPr = new Map<number, string[]>();
        for (const block of git(["log", CI_FRICTION_HISTORY_SINCE, "--name-only", "--no-renames", "--format=%x01%s", source]).split("\x01").filter(Boolean)) {
          const [subject = "", ...paths] = block.split("\n").filter(Boolean);
          const number = /\(#(\d+)\)\s*$/.exec(subject)?.[1];
          if (number !== undefined) byPr.set(Number(number), paths);
        }
        squashes = { revision: source, byPr };
      }
      return squashes.byPr.get(pr);
    },
    workflowGaps: () => [...workflowGaps].map(([family, reason]) => ({ family, reason })),
    workflowOwner: (family) => {
      const source = pinned();
      // The revision is pinned, so each workflow is read and parsed once per search, not once per check.
      workflowDocs ??= git(["ls-tree", "-r", "--name-only", source, "--", ".github/workflows"])
        .split("\n").filter(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path)).sort()
        .map(file => ({ file, document: parseDocument(git(["show", `${source}:${file}`])) }));
      const matches: Array<{ file: string; jobId: string; witness: unknown; queued: boolean }> = [];
      // A workflow shape this reader cannot name is a gap for the checks it might own, never a failed pass:
      // `related` gaps are jobs whose unexpandable name could be this check; `unread` ones are whole files.
      const related: string[] = [];
      const unread: string[] = [];
      for (const { file, document } of workflowDocs) {
        if (document.errors.length > 0) {
          unread.push(`${file}: ${document.errors.map(error => error.message.split("\n")[0]).join("; ")}`);
          continue;
        }
        const workflow = document.toJS();
        if (!workflow || typeof workflow !== "object" || !workflow.jobs || typeof workflow.jobs !== "object" || Array.isArray(workflow.jobs)) {
          unread.push(`${file}: unsupported jobs input`);
          continue;
        }
        for (const [jobId, raw] of Object.entries(workflow.jobs)) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
            unread.push(`${file}: unsupported job ${jobId}`);
            continue;
          }
          const job = raw as { name?: unknown; if?: unknown; uses?: unknown; strategy?: { matrix?: unknown } };
          const name = job.name === undefined ? jobId : job.name;
          if (typeof name !== "string") {
            unread.push(`${file}: unsupported name for ${jobId}`);
            continue;
          }
          const declared = workflowJobCheckNames(name, job.strategy?.matrix);
          if (typeof declared === "string") {
            const prefix = name.split("${{")[0]!.replace(/[ (/-]+$/, "");
            if (!prefix || identity(prefix) === identity(family) || identity(family).startsWith(`${identity(prefix)}-`) || identity(jobId) === identity(family))
              related.push(`${file}:${jobId}: ${declared}`);
            continue;
          }
          // A reusable-workflow caller (`uses:`) never reports its own name: its checks are `<name> / <called job>`.
          const caller = typeof job.uses === "string";
          if (!declared.some(check => caller ? family.toLowerCase().startsWith(`${check.toLowerCase()} / `) : identity(check) === identity(family))) continue;
          matches.push({ file, jobId, witness: { file, jobId, name, matrix: name.includes("${{") ? job.strategy?.matrix : undefined },
            queued: runsOnMergeGroup(workflow.on, job.if) });
        }
      }
      // Two jobs may report one check name: ci.yml's `ci-gate` produces the required context on every PR
      // push and on the merge queue's group commit, while ci-gate.yml's `ci-gate` only re-aggregates on a
      // body `edited` event. The producer the merge queue gates on owns the check; the others are re-run
      // variants of it. Throwing here instead (2026-10-09) failed every ci-friction inventory.
      const queued = matches.filter(match => match.queued);
      const owners = matches.length > 1 && queued.length === 1 ? queued : matches;
      const gap = related.length > 0 ? `workflow ownership unsupported for ${family} at ${source}: ${related.join(", ")}`
        : owners.length > 1 ? `workflow ownership ambiguous for ${family} at ${source}: ${owners.map(match => `${match.file}:${match.jobId}`).join(", ")}`
        : owners.length === 0 && unread.length > 0 ? `workflow ownership unreadable for ${family} at ${source}: ${unread.join(", ")}`
        : undefined;
      if (gap !== undefined) {
        workflowGaps.set(family, gap);
        return undefined;
      }
      const match = owners[0];
      if (!match) return undefined;
      const variants = matches.filter(other => other !== match).map(other => `${other.file}:${other.jobId}`);
      workflowWitnesses.set(`${identity(family)}:${match.file}`, match.witness);
      return { files: [match.file], why: [`${match.file}: declares job ${match.jobId} for ${family}`
        + (variants.length > 0 ? ` and runs it on merge_group (re-run variant not on the queue: ${variants.join(", ")})` : "")] };
    },
    evidence: (key, details, owner) => {
      const source = pinned();
      const family = key.startsWith("check:") ? ownerSearchTerms(key, details).at(-1) : undefined;
      const witnesses = (owner?.files ?? []).map(file => ({ file,
        witness: (family ? workflowWitnesses.get(`${identity(family)}:${file}`) : undefined) ?? git(["rev-parse", `${source}:${file}`]).trim() }));
      return { revision: source, fingerprint: digest({ key, witnesses }) };
    },
    filesContaining: (term) => {
      const source = pinned();
      let out = "";
      try {
        // -w: a term found only inside larger identifiers ("ci" in "decision") names no code path.
        out = git(["grep", "-c", "-F", "-w", "-e", term, source, "--", "src", "scripts"]);
      } catch (e) {
        // `git grep` exits 1 when nothing matches: no owner, which the ladder escalates.
        const failure = e as { status?: number; stderr?: unknown };
        if (failure.status !== 1 || String(failure.stderr ?? "").trim()) throw e;
      }
      return out.split("\n").flatMap((line) => {
        const m = /^[^:]+:(.+):(\d+)$/.exec(line.trim());
        if (!m) return [];
        const file = m[1]!;
        if (/^src\/lib\/ci-friction-[^/]+\.ts$/.test(file)) return [];
        if (isCiFrictionTestFile(file)) return [];
        return [{ file, hits: Number(m[2]) }];
      });
    },
    fileExists: (file) => {
      const source = pinned();
      const listed = git(["ls-tree", "-r", "--name-only", source, "--", file]).split("\n");
      if (!listed.includes(file)) return false;
      git(["cat-file", "-e", `${source}:${file}`]);
      return true;
    },
  };
}

/** The origins the gardener itself escalated to a person — each holds its cause at that rung — less any
 *  a later `ci-friction.remedy_released` row let go (W1-T13219). */
export function escalatedCiFrictionOrigins(records: readonly LedgerRecord[]): string[] {
  const held = new Set<string>();
  for (const r of records) {
    if (r.step === "ci-friction.remedy_escalated" && typeof r.origin === "string") held.add(r.origin);
    if (r.step === "ci-friction.remedy_released" && Array.isArray(r.origins)) for (const o of r.origins) held.delete(String(o));
  }
  return [...held];
}

// ── Release: an escalated cause that left the ladder (W1-T13219) ─────────────────────────────

/** How long an escalated cause must rank outside the top LADDER_DEPTH, on every pass, before its issue closes. */
export const CI_FRICTION_RELEASE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** BACKSTOP: cap migration of old hand-fix pages; ordinary releases remain uncapped. */
export const CI_FRICTION_MAX_RELEASES_PER_PASS = 5;

/** One comment on an escalation issue, as the release step reads it. */
export interface CiFrictionIssueComment {
  authorLogin: string;
  authorType: string;
  authorAssociation: string;
  createdAt: string;
  body: string;
}

/** The escalation issues the release step updates. Calls throw (or reject) on a failed read or write. */
export interface CiFrictionEscalationIssues {
  /** The production gateway supplies lookup; older injected gateways retain their release behavior. */
  findOpen?: (taskKey: string) => string | undefined | Promise<string | undefined>;
  /** Comments are in thread order (ascending comment ID in GitHub's REST response). */
  listComments: (issueUrl: string) => CiFrictionIssueComment[] | Promise<CiFrictionIssueComment[]>;
  comment?: (issueUrl: string, body: string) => void | Promise<void>;
  close: (issueUrl: string, comment: string) => void | Promise<void>;
}

/** A GitHub issue URL: owner, repository and number. */
export const CI_FRICTION_ISSUE_URL_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)$/;
const RELEASE_ACKNOWLEDGEMENT = "Acknowledged by the ci-friction gardener";
/** The fleet's own comment text, written under whatever login the daemon's token holds. */
export const CI_FRICTION_FLEET_COMMENT_RE = new RegExp(String.raw`^(?:Another escalation observed the same condition \(|Still open as of \S+ \(issue-revalidation garden, |Closed by the ci-friction gardener|${RELEASE_ACKNOWLEDGEMENT})`);

/** The escalation issues over the awaited `gh` transport: comments read over REST, writes through the
 *  escalation issue gateway ({@link ghIssueGatewayAsync}), the one audited write path. */
export function ghCiFrictionEscalationIssues(exec: (args: string[]) => Promise<string> = (args) => ghTextAsync(args)): CiFrictionEscalationIssues {
  const parts = (url: string): RegExpExecArray => {
    const m = CI_FRICTION_ISSUE_URL_RE.exec(url);
    if (!m) throw new Error(`not a GitHub issue URL: ${url}`);
    return m;
  };
  return {
    findOpen: async (taskKey) => {
      const route = hostEscalationDestination();
      if (route.outcome !== "named") throw new Error(`escalation issue repository is unavailable: ${route.reason}`);
      const open = parseLabelledIssuesRest(await exec(labelledIssuesRestArgs(route.repository, NEEDS_HUMAN_LABEL, "open")));
      const issue = open.find((issue) => escalationTaskId(issue.body) === taskKey);
      if (issue === undefined) return undefined;
      parts(issue.url);
      return issue.url;
    },
    listComments: async (url) => {
      const [, owner, repo, n] = parts(url);
      const out = await exec(["api", `repos/${owner}/${repo}/issues/${n}/comments?per_page=100`, "--paginate", "--jq",
        ".[] | {authorLogin: .user.login, authorType: .user.type, authorAssociation: .author_association, createdAt: .created_at, body: .body} | @json"]);
      return out.split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as CiFrictionIssueComment);
    },
    comment: async (url, body) => {
      const [, owner, repo] = parts(url);
      await ghIssueGatewayAsync(owner!, repo!, { exec }).comment!(url, body);
    },
    close: async (url, comment) => {
      const [, owner, repo] = parts(url);
      await ghIssueGatewayAsync(owner!, repo!, { exec }).closeWithComment!(url, comment);
    },
  };
}

/** The newest operator comment when it follows the fleet's newest comment. */
function newestUnansweredOperatorComment(comments: readonly CiFrictionIssueComment[]): CiFrictionIssueComment | undefined {
  let person = -Infinity;
  let fleet = -Infinity;
  let personIndex = -1;
  let fleetIndex = -1;
  for (const [index, c] of comments.entries()) {
    const at = Date.parse(c.createdAt);
    if (!Number.isFinite(at)) continue;
    const bot = c.authorType.toLowerCase() === "bot" || /\[bot\]$/i.test(c.authorLogin);
    if (bot || CI_FRICTION_FLEET_COMMENT_RE.test(c.body.trimStart())) {
      if (at >= fleet) {
        fleet = at;
        fleetIndex = index;
      }
    } else if (at >= person && ["OWNER", "MEMBER", "COLLABORATOR"].includes(c.authorAssociation)) {
      person = at;
      personIndex = index;
    }
  }
  // A reply can share its acknowledgement's timestamp. GitHub returns the two in comment ID order.
  if (person > fleet || (person === fleet && personIndex > fleetIndex &&
    comments[fleetIndex]?.body.trimStart().startsWith(RELEASE_ACKNOWLEDGEMENT))) return comments[personIndex];
  return undefined;
}

export function operatorCommentIsNewest(comments: readonly CiFrictionIssueComment[]): boolean {
  return newestUnansweredOperatorComment(comments) !== undefined;
}

/** One escalated cause the pass found due for release: its streak (from this pass on when its cost released it), price and the issue to close. */
export interface CiFrictionDueRelease {
  cause: string;
  origins: string[];
  rank: number | null;
  minutes: number;
  since: string;
  issueUrl?: string;
  citation: string;
  /** W1-T18394: why the issue may close and what brings the cause back, when its cost released it and not its rank. */
  belowCost?: { closing: string; acknowledging: string };
}

/** What the release step decided for one escalated cause this pass. */
export interface CiFrictionReleaseOutcome {
  cause: string;
  origins: string[];
  decision: "inside" | "streak-started" | "waiting" | "due" | "kept";
  reason?: string;
}

/** W1-T14624: a GitHub token's shape. A failure's text is quoted into a row, so a token in it never is. */
export const GITHUB_TOKEN_TEXT_RE = /\bgh[pousr]_[A-Za-z0-9]{20,}\b/;

const releaseKept = (log: (step: string, extra?: Record<string, unknown>) => void, due: Pick<CiFrictionDueRelease, "cause" | "origins" | "rank">, reason: string): void => {
  const held = process.env.GH_TOKEN;
  const redacted = reason.replace(new RegExp(GITHUB_TOKEN_TEXT_RE.source, "g"), "[redacted]");
  log("ci-friction.remedy_release_kept", { cause: due.cause, origins: due.origins, rank: due.rank,
    reason: held && held.length >= 8 ? redacted.split(held).join("[redacted]") : redacted });
};

/**
 * Walk each escalated cause and decide whether its escalation has outlived its price. Pure but for ledger rows:
 * `remedy_below_ladder` on the first pass the cause ranks outside the top LADDER_DEPTH, `remedy_in_ladder` when a
 * pass sees it back inside (which ends the streak). A cause outside for {@link CI_FRICTION_RELEASE_AFTER_MS} on every
 * pass since is DUE, and every due escalation is released in the pass (W1-T14625: no per-pass cap); {@link closeCiFrictionReleases}
 * does the issue I/O. Ranking and pricing are read, never changed.
 * W1-T18394: a cause that costs less than a fix is due at once, whatever its rank, because the ladder would not send it to
 * a person today. A cause or a floor that is unmeasured decides nothing here.
 */
export function releaseCiFrictionEscalations(input: {
  records: readonly LedgerRecord[];
  priced: readonly CiFrictionCausePrice[];
  nowMs: number;
  log: (step: string, extra?: Record<string, unknown>) => void;
  /** Absent: no cost releases a cause. */
  costFloor?: CiFrictionPayback;
}): { due: CiFrictionDueRelease[]; outcomes: CiFrictionReleaseOutcome[] } {
  const due: CiFrictionDueRelease[] = [];
  const outcomes: CiFrictionReleaseOutcome[] = [];
  const byCause = new Map<string, string[]>();
  for (const origin of escalatedCiFrictionOrigins(input.records)) {
    const parsed = parseCiFrictionOrigin(origin);
    if (!parsed) continue;
    byCause.set(parsed.key, [...(byCause.get(parsed.key) ?? []), origin]);
  }
  for (const [cause, origins] of byCause) {
    const index = input.priced.findIndex((p) => ciFrictionCauseKey(p.cause) === cause);
    const rank = index < 0 ? null : index + 1;
    const minutes = index < 0 ? 0 : input.priced[index]!.minutes;
    const keep = (reason: string): void => {
      outcomes.push({ cause, origins, decision: "kept", reason });
      releaseKept(input.log, { cause, origins, rank }, reason);
    };
    if (!Number.isFinite(minutes)) {
      keep(`the cause's price is unreadable (${String(minutes)})`);
      continue;
    }
    const issueUrl = input.records.filter((r) => r.step === "ci-friction.remedy_escalated" && typeof r.origin === "string" && origins.includes(r.origin) &&
      typeof r.issue_url === "string" && CI_FRICTION_ISSUE_URL_RE.test(r.issue_url)).at(-1)?.issue_url as string | undefined;
    if (cause.startsWith("hand_fix:")) {
      due.push({ cause, origins, rank, minutes, since: fixedClock(input.nowMs).iso(), ...(issueUrl ? { issueUrl } : {}),
        citation: `${cause} is an observation in the scorecard's hand_fix_observations list, not an escalation mechanism.`,
        belowCost: { closing: "Hand-fixed files, their pull requests and priced minutes stay in the scorecard's hand_fix_observations list; hand fixes no longer escalate.",
          acknowledging: "Hand fixes are now reported in the scorecard's hand_fix_observations list." } });
      outcomes.push({ cause, origins, decision: "due" });
      continue;
    }
    if (ciFrictionBelowCost(cause, input.costFloor)) {
      const { minutes: fix, remedies, causes } = input.costFloor!;
      const days = CI_FRICTION_PAYBACK_MS / (24 * 3_600_000);
      due.push({ cause, origins, rank, minutes, since: fixedClock(input.nowMs).iso(), ...(issueUrl ? { issueUrl } : {}),
        citation: `${cause} costs ${causes[cause]} PR minute(s) over ${days} days, and one fix costs ${fix} (the median of ${remedies} merged fixes).`,
        belowCost: { closing: "A fix would cost more than it saves, so the gardener releases it; its cost stays on every scorecard, and a cause that grows past the cost of a fix is drafted or escalated again like a new one.",
          acknowledging: "The cause costs less than a fix." } });
      outcomes.push({ cause, origins, decision: "due" });
      continue;
    }
    // The streak's newest boundary: a below-ladder row opens it; an in-ladder, escalated or released row ends it.
    let since: string | undefined;
    for (const r of input.records) {
      if (r.cause !== cause && !(typeof r.origin === "string" && origins.includes(r.origin))) continue;
      if (r.step === "ci-friction.remedy_below_ladder" && typeof r.ts === "string") since = r.ts;
      else if (r.step === "ci-friction.remedy_in_ladder" || r.step === "ci-friction.remedy_escalated" || r.step === "ci-friction.remedy_released") since = undefined;
    }
    if (rank !== null && rank <= LADDER_DEPTH) {
      if (since !== undefined) input.log("ci-friction.remedy_in_ladder", { cause, origins, rank, minutes, below_since: since });
      outcomes.push({ cause, origins, decision: "inside" });
      continue;
    }
    if (since === undefined) {
      input.log("ci-friction.remedy_below_ladder", { cause, origins, rank, minutes });
      outcomes.push({ cause, origins, decision: "streak-started" });
      continue;
    }
    if (!(input.nowMs - Date.parse(since) >= CI_FRICTION_RELEASE_AFTER_MS)) {
      outcomes.push({ cause, origins, decision: "waiting" });
      continue;
    }
    const citation = `${cause} now costs ${minutes} PR minute(s) on the seven-day half-life, ` +
      `${rank === null ? "unranked (no priced round left)" : `rank ${rank}`} of ${input.priced.length} priced cause(s), ` +
      `outside the top ${LADDER_DEPTH} on every pass from ${since} to ${fixedClock(input.nowMs).iso()}.`;
    due.push({ cause, origins, rank, minutes, since, citation, ...(issueUrl ? { issueUrl } : {}) });
    outcomes.push({ cause, origins, decision: "due" });
  }
  return { due, outcomes };
}

/**
 * Close each due escalation's issue and ledger `remedy_released`, which drops its origins from the escalated set on
 * the next pass. A person's newer comment gets acknowledged and holds the issue for this pass.
 * An unreadable thread or a failed write keeps it open (`remedy_release_kept`) and the next pass tries again.
 * Returns the causes released.
 */
export async function closeCiFrictionReleases(due: readonly CiFrictionDueRelease[], issues: CiFrictionEscalationIssues,
  log: (step: string, extra?: Record<string, unknown>) => void, fresh?: () => Promise<unknown>): Promise<string[]> {
  const released: string[] = [];
  let handFixReleases = 0;
  for (const d of due) {
    if (d.cause.startsWith("hand_fix:") && handFixReleases >= CI_FRICTION_MAX_RELEASES_PER_PASS) {
      releaseKept(log, d, "the hand-fix release cap was reached for this pass");
      continue;
    }
    let issueUrl = d.issueUrl;
    if (issueUrl === undefined && issues.findOpen) {
      await fresh?.();
      try {
        issueUrl = await issues.findOpen(ciFrictionEscalationTaskKey(d.cause));
      } catch (e) {
        releaseKept(log, d, `looking up the escalation issue failed: ${String((e as Error)?.message ?? e)}`);
        continue;
      }
    }
    if (issueUrl !== undefined) {
      // W1-T14677: each issue's reads run on a token with time left, never the pass-start one.
      await fresh?.();
      let comments: CiFrictionIssueComment[];
      try {
        comments = await issues.listComments(issueUrl);
      } catch (e) {
        // deliberate: an unread thread may hold a person's newer word, so the issue stays open this pass.
        releaseKept(log, d, `the issue's comments are unreadable: ${String((e as Error)?.message ?? e)}`);
        continue;
      }
      const operator = newestUnansweredOperatorComment(comments);
      if (operator !== undefined) {
        if (!issues.comment) {
          releaseKept(log, d, "a person commented after the fleet's newest comment");
          continue;
        }
        const firstLine = operator.body.split(/[\r\n]/, 1)[0];
        try {
          await issues.comment(issueUrl, `${RELEASE_ACKNOWLEDGEMENT}.\n\n> ${firstLine}\n\n` +
            `${d.belowCost?.acknowledging ?? `The cause has decayed below the top ${LADDER_DEPTH}.`} This page releases at the next pass unless you reply again.`);
        } catch (e) {
          // The issue stays open so a later pass can read the thread and try again.
          releaseKept(log, d, `acknowledging the person's comment failed: ${String((e as Error)?.message ?? e)}`);
          continue;
        }
        log("ci-friction.remedy_release_acknowledged", { cause: d.cause, origins: d.origins, rank: d.rank,
          minutes: d.minutes, below_since: d.since, issue_url: issueUrl, citation: d.citation });
        continue;
      }
      try {
        await issues.close(issueUrl, `Closed by the ci-friction gardener (W1-T13219): ${d.citation} ${d.belowCost?.closing ??
          `The escalation's price has decayed, so the gardener releases it; if the cause climbs back into the top ${LADDER_DEPTH}, it is drafted or escalated again like a new cause.`}`);
      } catch (e) {
        // deliberate: a failed close leaves the origin escalated, so the next pass tries again.
        releaseKept(log, d, `closing the issue failed: ${String((e as Error)?.message ?? e)}`);
        continue;
      }
    }
    log("ci-friction.remedy_released", { cause: d.cause, origins: d.origins, rank: d.rank, minutes: d.minutes, below_since: d.since,
      issue_url: issueUrl ?? null, citation: d.citation, ...(issueUrl === undefined ? { reason: issues.findOpen
        ? "looked up the escalation task key; no open issue found" : "no escalation row recorded an issue URL; nothing to close" } : {}) });
    released.push(d.cause);
    if (d.cause.startsWith("hand_fix:")) handFixReleases++;
  }
  return released;
}

/** Causes whose release I/O is still in flight in this process, so an overlapping pass never closes one twice. */
const releasesInFlight = new Set<string>();

/** A landed filing stays decided even when its price changes or the PR is closed. The scorecard
 * is written only after `land` returns a PR URL; a pass with no PR is not a decision. */
export function landedCiFrictionOrigins(records: readonly LedgerRecord[]): string[] {
  const origins = new Set<string>();
  for (const row of records) {
    if (row.step !== "ci-friction.scorecard" || typeof row.pr_url !== "string" || !PR_URL_RE.test(row.pr_url) ||
        typeof row.untracked !== "string" || !/^(check|main_merge|conflict|fix_refusal|hand_fix|preopen):.+$/.test(row.untracked)) continue;
    origins.add(`ci-friction:${row.untracked}`);
  }
  return [...origins];
}

/** The legacy remedies doc. Nothing reads it, so a record naming only it is rung 0 — never a remedy. */
export const CI_FRICTION_REMEDIES_FILE = CI_FRICTION_REMEDIES_DOC;
export const CI_FRICTION_GARDEN_LOG = "ci-friction-garden-log.md";
/** The trend log lives beside the gardener's own state: it needs no PR, so it cannot ride one. */
export function ciFrictionGardenLogPath(stateDir: string): string {
  return join(stateDir, CI_FRICTION_GARDEN_LOG);
}
const CI_FRICTION_SLUG_MAX = 72;

/** Everything a drafted remedy is rendered from. */
export interface CiFrictionDraft {
  price: CiFrictionCausePrice;
  rung: number;
  owner: CiFrictionOwner;
  proofSuite?: string;
  rounds: readonly GardenRemedyRound[];
  prior?: Extract<CiFrictionCauseState, { state: "draft" }>["prior"];
}

/** A {@link RemedyRound} that also carries what its failing checks named (W1-T9057). */
export interface GardenRemedyRound extends RemedyRound {
  evidence?: CiFailureEvidence[];
  prUrl?: string;
  pricing?: "median-proxy";
}

/** A round belongs to `key` when its own cause key is `key`, or `key` is a CHECK FAMILY (the gate-priced
 *  `check:<family>`) and the round failed in that family: its failing check names it, or its ci-log cause key does. */
export function ciFrictionRoundMatchesCause(round: GardenRemedyRound, key: string): boolean {
  if (round.causeKey === key) return true;
  if (!key.startsWith("check:") || key.startsWith("check:ci-log:")) return false;
  const family = key.slice("check:".length);
  return round.causeKey.startsWith(`check:ci-log:${kebabSlug(family, 40)}`)
    || (round.evidence ?? []).some((e) => ciCheckFamily(e.check) === family);
}

const logLine = (text: string): string => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/[\u0000-\u001f\u007f]/g, " ").trimEnd();
/** W1-T16787: a task id QUOTED from a round (its detail, failing titles, log excerpt) is data from a log, not a citation:
 *  a fixture id a failing test printed would get the drafted record refused by the task-id existence check, so it is
 *  written in the placeholder form that check documents as safe. Every other character is kept; the gardener's own
 *  text never passes through here. */
const quotedLogLine = (text: string): string => logLine(text).replace(/\bW(\d+)-T\d+\b/g, "W$1-T<n>");

/** The rounds a drafted record lists: newest first, one per pull request. */
function listedCiFrictionRounds(rounds: readonly GardenRemedyRound[], key: string, limit = 5): GardenRemedyRound[] {
  const seen = new Set<number>();
  return rounds
    .filter((r) => r.at !== undefined && ciFrictionRoundMatchesCause(r, key))
    .sort((a, b) => b.at!.localeCompare(a.at!))
    .filter((r) => (seen.has(r.pr) ? false : (seen.add(r.pr), true)))
    .slice(0, limit);
}

/** The round a remedy must replay, for its claim. It names the listed pull requests: "a recorded round" let the remedy for
 *  102 type-error rounds (W1-T19389) replay one old cache-write failure that its record did not list, and pass review. */
function replayedRoundClaim(rounds: readonly GardenRemedyRound[], key: string): string {
  const listed = listedCiFrictionRounds(rounds, key).map((r) => `#${r.pr}`);
  return listed.length === 0 ? `a recorded ${key} round` : `the ${key} round of pull request ${listed.join(" or ")}, as recorded in the rationale`;
}

/** The RECENT ROUNDS block of a drafted rationale: newest first, one per pull request, each with its
 *  PR link, failing test titles and a log excerpt where the `fix.dispatch` row carried them. */
export function ciFrictionRoundLines(rounds: readonly GardenRemedyRound[], key: string, limit = 5): string[] {
  const picked = listedCiFrictionRounds(rounds, key, limit);
  if (picked.length === 0) return ["- (none recorded)"];
  return picked.flatMap((r) => {
    const link = r.prUrl !== undefined ? `PR #${r.pr} (${r.prUrl})` : `PR #${r.pr}`;
    const tests = [...new Set((r.evidence ?? []).flatMap((e) => e.tests))].slice(0, CI_FAILURE_TESTS_CAP);
    const excerpt = (r.evidence ?? []).find((e) => e.excerpt !== undefined)?.excerpt;
    return [
      `- ${link} at ${r.at}: ${quotedLogLine((r.detail ?? "").slice(0, 200)) || "(no detail recorded)"}`,
      ...(tests.length > 0 ? [`    failing tests: ${tests.map(quotedLogLine).join("; ")}`] : []),
      ...(excerpt !== undefined ? ["    log excerpt:", ...excerpt.split("\n").map((l) => `      | ${quotedLogLine(l)}`)] : []),
    ];
  });
}

/** The rationale a drafted remedy carries: {@link ciFrictionRemedyRationale}'s, with its RECENT ROUNDS block
 *  rebuilt from the family-matched rounds, and a gate-priced cause described by what priced it. */
export function ciFrictionDraftRationale(draft: CiFrictionDraft, key: string): string[] {
  const { price, owner } = draft;
  const lines = ciFrictionRemedyRationale({ key, minutes: price.minutes, rounds: price.rounds, prs: price.prs, owner, evidence: [], prior: draft.prior });
  const heading = lines.indexOf("RECENT ROUNDS (newest first):");
  const end = lines.findIndex((l, i) => i > heading && l === "");
  const gatePriced = !draft.rounds.some((r) => r.causeKey === key && r.pricing !== "median-proxy");
  const head = gatePriced
    ? [`MEASURED by the ci-friction gardener: ${key} cost ${price.minutes} PR minute(s) across ${price.rounds} red run(s) within the measured window on ${price.prs} pull request(s).`, ...lines.slice(1, heading + 1)]
    : lines.slice(0, heading + 1);
  return [...head, ...ciFrictionRoundLines(draft.rounds, key), ...(end < 0 ? [] : lines.slice(end))];
}

/** A literal regression title admitted by the real proof policy; the full cause remains in origin/evidence. */
export function ciFrictionRemedyTestTitle(taskId: string, key: string): string {
  const title = key === "fix_refusal:census-precheck"
    ? `${taskId}: the diagnosed census runner failure is prevented while healthy findings remain refused`
    : `${taskId}: ${key.replace(/ in /g, " within ")} is prevented, not retried`;
  const proof = { id: taskId, acceptance: [{ claim: "prevent this CI friction cause", proof: `unit test: ${title}` }] } as Task;
  if (proofResolvabilityViolations(proof).length === 0) return title;
  return `${taskId}: CI friction ${createHash("sha256").update(key).digest("hex").slice(0, 16)} is prevented, not retried`;
}

/** Shard and regression share a slug; cause words must not classify that regression as a rule suite.
 *  The full cause stays in origin and evidence, including when its filename needs a neutral hash. */
export function ciFrictionShardStem(key: string): string {
  const stem = kebabSlug(key, CI_FRICTION_SLUG_MAX).replace(/-+$/, "");
  return RULE_SUITE_NAME_RE.test(stem)
    ? `ci-friction-remedy-${createHash("sha256").update(key).digest("hex").slice(0, 16)}` : stem;
}

/** Render ONE draft as a single-element YAML task list — the shard file's whole contents. It names the
 *  code that owns the cause and a regression test, never the remedies doc. */
export function ciFrictionShardYaml(draft: CiFrictionDraft, taskId: string, priced: readonly CiFrictionCausePrice[] = [draft.price]): string {
  const { price, rung, owner } = draft;
  // W1-T13525: a workflow is never the code a remedy changes; the ladder maps it to the script its job runs, or escalates.
  if (owner.files.some(file => file.startsWith(WORKFLOW_DIR))) throw new Error(`ci-friction shard: ${owner.files.join(", ")} names a ${WORKFLOW_DIR} file as the remedy's owner`);
  const key = ciFrictionCauseKey(price.cause);
  const origin = ciFrictionRungOrigin(key, rung);
  const testPath = draft.proofSuite ?? newTestPath(ciFrictionShardStem(key), [owner.files[0]!], "ci-friction-gardener");
  const census = key === "fix_refusal:census-precheck";
  const conflict = price.cause.kind === "conflict";
  const spending = isPreopenCause(key) ? "spending another model round" : "dispatching a fix round";
  // The shared machine-filing path (operator ruling 2026-09-29): the header, verify and risk are its.
  return renderMachineShard({
    taskId,
    title: `THE CI FRICTION GARDENER'S COSTLIEST OPEN CAUSE — ${key} cost ${price.minutes} PR minute(s) across ${price.rounds} round(s) on ${price.prs} pull request(s)${rung > 1 ? `, and rung ${rung - 1}'s remedy did not move it` : ""}`,
    origin,
    // One owner file: the most implicated. The rationale names every candidate the search found. A conflict names the scripts
    // that open its file too: four builds of W1-T10603 stopped because its record left them out.
    files: [...(conflict ? owner.files : [owner.files[0]!]), testPath],
    ...(conflict || draft.proofSuite !== undefined ? { spans: true } : {}),
    cost: price.minutes,
    costPopulation: priced.map((p) => p.minutes),
    acceptance: conflict ? [{
      claim: `two branches that each add one entry to ${price.cause.name} merge without a conflict, and the merged file holds both entries`,
      proof: `unit test: ${taskId}: two branches that each add an entry merge without a conflict` }] : [
      // The build must pass the named regression; a declaration alone is not repair evidence.
      // A claim a review can judge from the diff: one recorded round through the owner path. "No longer spends a
      // fix round" promised the after-window outcome, which only the gardener's measurement can show, so reviews
      // judged every proof of it non-responsive and the fleet parked the PR on a design question.
      { claim: census
        ? `the diagnosed census runner failure owned by ${owner.files[0]!} is prevented or self-healed while healthy branch findings still refuse publication`
        : `${replayedRoundClaim(draft.rounds, key)}, replayed through the real code path in ${owner.files[0]!}, is prevented or self-healed without ${spending}`,
        proof: `unit test: ${ciFrictionRemedyTestTitle(taskId, key)}` },
    ],
    invariants: { declared: [conflict ? {
      slug: "existing-content-still-read",
      statement: `the change is in how ${price.cause.name} is laid out or merged, not in what it holds: everything it holds today is still there for the scripts that read it.`,
      claim: `everything ${price.cause.name} holds today still reaches the scripts that read it, with the same content`,
      proof: `unit test: ${taskId}: the file's present content still reaches its readers`,
      guard: true, // its readers get the present content today
    } : census ? {
      slug: "healthy-findings-still-refused",
      statement: "a finding a healthy census run reports is still refused by the existing predicate; only the diagnosed runner failure is prevented.",
      claim: "a branch finding from a healthy census run is still refused publication by the existing predicate",
      proof: `unit test: ${taskId}: a healthy census finding is still refused publication`,
      guard: true, // W1-T14924: the existing predicate's refusal holds today
    } : isPreopenCause(key) ? {
      slug: "unhealed-failures-still-go-back-to-the-worker",
      statement: "a failed check the remedy neither prevents nor heals still goes back to the build's worker as before; the remedy never opens a pull request over a failure it hid.",
      claim: "a failed check the remedy does not prevent or heal still goes back to the build's worker",
      proof: `unit test: ${taskId}: a failure the remedy does not heal still goes back to the worker`,
      guard: true, // the check hands every failure back today
    } : {
      slug: "unhealed-failures-still-get-a-fix-round",
      statement: "a failure the remedy neither prevents nor heals still dispatches its fix round as before; the remedy never hides a red by skipping the round.",
      claim: "a red round the remedy does not prevent or heal still dispatches its fix round",
      proof: `unit test: ${taskId}: a failure the remedy does not heal still gets its fix round`,
      guard: true, // W1-T14924: an unhealed failure dispatches its fix round today
    }] },
    note: `Filed by the ci-friction gardener (W1-T4435) at rung ${rung}. MACHINE-AUTHORED — the machine-filing judge releases it or escalates it to a person. After its build merges, the gardener measures ${key}'s share of all ${isPreopenCause(key) ? "pre-open" : "fix"} rounds in equal windows before and after; a share that does not fall reopens the cause at rung ${rung + 1}.` +
      (draft.proofSuite === undefined ? "" : ` Add the remedy proof to the existing suite ${draft.proofSuite}.`) +
      (conflict ? " The regression must merge two real git branches that each add an entry; the after-window measurement shows whether the conflicts stopped."
        : census ? " The regression must execute the diagnosed failure through the real owner path and retain a control that a healthy branch finding is still refused; class-wide cost observations and after-window measurement remain unchanged."
        : " The regression must replay one recorded round of this cause through the real owner path; the after-window measurement, not the regression, shows the cause's share fell."),
    rationale: [...ciFrictionDraftRationale(draft, key), "", ...(conflict ? [
      "NO REMEDY IS PRESCRIBED. Read how the scripts above open the file, then choose the smallest layout or merge rule that lets both entries land.",
      "Adding entries at the end of the file is not one: two branches that both append there still conflict.",
      "If the remedy needs a file this record does not declare, ask for that scope instead of leaving the reader unchanged.",
    ] : census ? [
      "The regression must execute the diagnosed failure through the real owner path, not assert a reporter label or text.",
      "It must retain a control that a healthy branch finding is still refused by the existing predicate.",
      "The class-wide cost observations and after-window measurement remain unchanged; the healthy predicate is not a repair target.",
    ] : [
      `The regression must replay one recorded round above through the real owner path (the code that decides whether ${isPreopenCause(key) ? "another model round is spent" : "a fix round is dispatched"} or the failure heals), not assert a label, prompt text or report wording.`,
      "It need not prove the cause never recurs: the after-window measurement decides that, and reopens the cause one rung up if its share does not fall.",
    ])],
  }).text;
}

/** Parse rendered shard bytes back and lint them — a record this rung cannot get past the repo's
 *  own linter must never reach the disk. */
export function ciFrictionRecordVerdict(contents: string, label: string): { ok: boolean; reason: string } {
  try {
    const { tasks } = loadPlanFromYaml(contents, label);
    if (tasks.length !== 1) return { ok: false, reason: `drafted shard must contain exactly one task (found ${tasks.length})` };
    const lint = machineShardLint(tasks[0]!);
    // Only what refuses the record is named: a warning beside a block is not a cause of the refusal.
    const blocks = lint.filter(v => v.severity === "block");
    return blocks.length > 0
      ? { ok: false, reason: blocks.map(v => `${v.severity}:${v.name}`).join(", ") }
      : { ok: true, reason: "" };
  } catch (e) {
    return { ok: false, reason: `unparseable: ${(e as Error).message}` };
  }
}

/** One row for {@link CI_FRICTION_GARDEN_LOG}: the total priced this pass and its costliest cause,
 *  so an improvement is visible as the total moving, not just the newest draft. */
export function ciFrictionTrendRow(atIso: string, priced: readonly CiFrictionCausePrice[]): string {
  const total = Math.round(priced.reduce((s, p) => s + p.minutes, 0) * 10) / 10;
  const top = priced[0];
  return `| ${atIso} | ${total} | ${top ? `${ciFrictionCauseKey(top.cause)} (${top.minutes}m)` : "none"} |`;
}

/** Append this pass's trend row unless the log's last row already reads the same total and top. */
export function appendCiFrictionTrendRow(logPath: string, atIso: string, priced: readonly CiFrictionCausePrice[]): void {
  const row = ciFrictionTrendRow(atIso, priced);
  const prior = existsSync(logPath)
    ? readFileSync(logPath, "utf8")
    : "# CI friction garden log\n\nEach row is one pass of the ci-friction gardener (W1-T4435) whose pricing moved: the total\nPR minutes it priced across every cause, and the costliest one.\n\n| pass | total PR minutes | costliest cause |\n| --- | --- | --- |\n";
  const sansTime = (line: string) => line.split("|").slice(2).join("|");
  const last = prior.trimEnd().split("\n").at(-1) ?? "";
  if (sansTime(last) === sansTime(row)) return;
  writeAtomic(logPath, prior.replace(/\n*$/, "\n") + row + "\n");
}

// ── The gardener spec ────────────────────────────────────────────────────────────────────────

export type CiFrictionGardenClass = "draft";
export const CI_FRICTION_GARDEN_CLASSES: readonly CiFrictionGardenClass[] = ["draft"];

export interface CiFrictionOwnershipReconsideration {
  origin: string;
  oldRefusal: string;
  evidence: CiFrictionOwnershipEvidence;
  owner: CiFrictionOwner;
  decision: "draft";
}

/** One cause the pass acts on: drafted at a rung against its owner, or escalated to a person. */
export interface CiFrictionGardenAction extends GardenAction<CiFrictionGardenClass> {
  price: CiFrictionCausePrice;
  origin: string;
  rung: number;
  /** Where the cause stands — a `draft` carries its owner, an `escalate` its reason. */
  decision: { kind: "draft"; owner: CiFrictionOwner; prior?: CiFrictionDraft["prior"]; reconsideration?: CiFrictionOwnershipReconsideration; evidence?: CiFrictionOwnershipEvidence } | { kind: "escalate"; why: string; prior?: CiFrictionDraft["prior"]; holdReason?: "no-owner" | "ladder-exhausted"; evidence?: CiFrictionOwnershipEvidence };
  /** Every cause priced in the pass, which ranks this one's dispatch priority. */
  priced?: CiFrictionCausePrice[];
}

/** Where one priced cause stands, for the scorecard: the ladder is visible on every pass. */
export interface CiFrictionCauseLine {
  cause: string;
  minutes: number;
  /** `below_cost`: the cause costs less than one of this gardener's own fixes ({@link ciFrictionRemedyCostFloor}). */
  /** `reported`: a file that merge conflicts cost time on, and that no fix is filed for. */
  state: CiFrictionCauseState["state"] | "reported" | "escalated" | "below_cost" | "observed" | "refused";
  rung?: number;
  task?: string;
  effect?: string;
}

export interface CiFrictionInventory {
  priced: CiFrictionCausePrice[];
  coverageShards?: CiCoverageShardBreakdown[];
  preventionSources?: { registrations: PreventionSourceRegistration[]; unavailable: number };
  /** The cause this pass would act on, if any. */
  next?: { price: CiFrictionCausePrice; origin: string; rung: number; decision: CiFrictionGardenAction["decision"] };
  /** W1-T20379: the origins passed over because their filing was refused a short while ago. */
  setAside?: string[];
  /** Where each of the costliest causes stands. */
  ladder: CiFrictionCauseLine[];
  /** What one of this gardener's own fixes costs, when enough were built to say. Absent: no cause is held to it. */
  costFloor?: CiFrictionPayback;
  rounds: CiFrictionRound[];
  degraded?: string;
  handFixState?: { state: "observed" | "unmeasured"; count: number };
  handFixObservations?: Array<{ file: string; prs: number[]; minutes: number }>;
  /** Legacy field kept for the overseer's filing receipts: the cause (and rung) this pass acts on. */
  untracked?: CiFrictionCausePrice;
  /** Checks whose declared workflow owner could not be resolved, and why; each resolved to no owner. */
  workflowGaps?: Array<{ family: string; reason: string }>;
}

export interface CiFrictionGardenSources {
  /** The ledger union's own records — read once per pass, never parsed twice for one tick. */
  ledgerRecords: () => readonly LedgerRecord[];
  handFixes?: () => CiFrictionHandFixRead;
  gateFireRates?: () => GateFireRateReport | undefined;
  /** Every ci-friction task on fetched main, with when its build merged ({@link readCiFrictionPlanState}). */
  planState: () => CiFrictionPlanState;
  /** Finds the code a cause's rounds name ({@link locateCiFrictionOwner}). */
  ownerSearch: CiFrictionOwnerSearch;
  /** THE RESERVATION PATH (task-id-reservation.ts via `ciLearningTaskIdMinter`, run-task.ts),
   *  never `max(id)+1` — see that minter's own doc for why. */
  mintTaskId: GardenTaskIdMinter;
  draftShard?: typeof ciFrictionShardYaml;
  /** W1-T13219: closes an escalation that left the ladder; absent, the `gh api` gateway ({@link ghCiFrictionEscalationIssues}). */
  issues?: CiFrictionEscalationIssues;
  /** W1-T14624: the pass is driven to completion (the garden child), so its async inventory waits for the
   *  release I/O; without it a child that exits when its pass returns drops every release before its row. */
  awaitReleases?: boolean;
  /** W1-T14677: before a GitHub read on the awaited path, renew a token near its expiry; absent, {@link ensureHeldTokenFresh}. */
  freshToken?: () => Promise<unknown>;
}

/** W1-T14677: one row per inventory stage, so a long pass says where its time went. */
export const CI_FRICTION_STAGE_STEP = "ci-friction.stage";
/** W1-T14677: the stages of a ci-friction inventory, in pass order. */
export const CI_FRICTION_STAGES = ["unit_collection", "unit_scoring", "hand_fix_read", "release_decisions", "scorecard"] as const;
export type CiFrictionStage = typeof CI_FRICTION_STAGES[number];

/** How many of the costliest causes the ladder reports and the pass considers. */
const LADDER_DEPTH = 8;

/** Keep one price beyond the ladder so the overseer can find a growing cause when the whole ladder is settled. */
export function ciFrictionScorecardPrices(priced: readonly CiFrictionCausePrice[]) {
  const pricedMinutes = priced.reduce((sum, price) => sum + price.minutes, 0);
  return {
    causes: priced.length,
    total_minutes: Math.round(pricedMinutes * 10) / 10,
    priced: priced.slice(0, LADDER_DEPTH + 1),
    priced_minutes: pricedMinutes,
  };
}

/** What building one remedy costs, in the unit causes are priced in. */
export interface CiFrictionCostFloor {
  /** The median PR minutes a merged remedy's pull request spent open. */
  minutes: number;
  /** How many merged remedies that median is over. */
  remedies: number;
}

/** That cost beside what each measured cause lost over the payback period ({@link ciFrictionPaybackMinutes}). */
export interface CiFrictionPayback extends CiFrictionCostFloor {
  causes: Record<string, number>;
}

/** Fewer merged remedies than this say nothing about the next one's cost, so no floor applies. */
export const CI_FRICTION_COST_FLOOR_MIN_REMEDIES = 5;

/** Whether a cause costs less than a fix. False while either is unmeasured, so a missing number never drops a cause. */
function ciFrictionBelowCost(key: string, costFloor: CiFrictionPayback | undefined): boolean {
  const cost = costFloor?.causes[key];
  return cost !== undefined && cost < costFloor!.minutes;
}

/**
 * The PR minutes one remedy costs: the median, over this gardener's merged remedies, of the time the pull request that
 * merged was open, from the ledger's first `pr.opened` for it to its merge on main. An earlier pull request for the same
 * task that closed unmerged is another one, so it neither dates nor lengthens this one. A cause that cost less than this over {@link CI_FRICTION_PAYBACK_MS} is
 * not worth a fix, so it is neither drafted nor sent to a person; it stays priced in every scorecard, and is drafted as
 * soon as it has cost more, which a small steady cause reaches too. A remedy whose merged pull request is not known (its
 * record's status is all that says it merged) or has no recorded opening is unmeasured; so is the cost, below the
 * minimum number of measured remedies: no floor. `isRemedy` picks the gardener's own remedies by origin; the flow ladder
 * passes its own (W1-T18370).
 */
export function ciFrictionRemedyCostFloor(records: readonly LedgerRecord[], tasks: ReadonlyArray<CiFrictionRemedyTask & CiFrictionMergedPr>,
  isRemedy = (origin: string) => parseCiFrictionOrigin(origin) !== undefined): CiFrictionCostFloor | undefined {
  const opened = new Map<string, number>();
  for (const row of records) {
    if (row.step !== "pr.opened") continue;
    const id = typeof row.task_id === "string" ? row.task_id : /^(.+)-\d{13}$/.exec(String(row.run_id))?.[1];
    const pr = prNumberFromUrl(row.pr_url);
    const at = Date.parse(String(row.ts));
    if (id === undefined || pr === undefined || !Number.isFinite(at)) continue;
    const key = `${id}#${pr}`;
    opened.set(key, Math.min(at, opened.get(key) ?? Infinity));
  }
  const minutes = tasks.flatMap((task) => {
    const from = task.mergedPr === undefined ? undefined : opened.get(`${task.id}#${task.mergedPr}`);
    const to = Date.parse(task.mergedAt ?? "");
    return isRemedy(task.origin) && from !== undefined && to > from ? [(to - from) / 60_000] : [];
  });
  const median = medianCount(minutes);
  return median === undefined || minutes.length < CI_FRICTION_COST_FLOOR_MIN_REMEDIES ? undefined
    : { minutes: Math.round(median * 10) / 10, remedies: minutes.length };
}

/** Rounds in the shape the remedy module reads. */
export function remedyRoundsOf(rounds: readonly CiFrictionRound[]): GardenRemedyRound[] {
  return rounds.map((r) => ({ pr: r.pr, causeKey: ciFrictionCauseKey(r.cause), ...(r.at ? { at: r.at } : {}), ...(r.detail ? { detail: r.detail } : {}),
    ...(r.evidence ? { evidence: r.evidence } : {}), ...(r.prUrl ? { prUrl: r.prUrl } : {}), ...(r.pricing ? { pricing: r.pricing } : {}) }));
}

/**
 * W1-T12838: a cause whose top record was retired by rule 2 (cause stopped) or withdrawn unanswered reads as open again
 * once a round of it lands after that retirement: the note said the symptom stopped or could be re-filed, and it costs
 * again. It drafts at the next rung no record holds (a filing receipt there holds it in progress), escalating past the
 * ladder's last rung as a debit does. Any other retirement is a decision and stays retired.
 */
export function reopenedCiFrictionCause(
  s: CiFrictionCauseState, tasks: readonly (CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated)[], rounds: readonly RemedyRound[], receipts: ReadonlySet<string>,
): CiFrictionCauseState {
  if (s.state !== "retired") return s;
  const at = Date.parse(tasks.find((t) => t.id === s.task.id)?.reopensAt ?? "");
  if (!Number.isFinite(at) || !rounds.some((r) => r.causeKey === s.key && Date.parse(r.at ?? "") > at)) return s;
  const rung = Math.max(...tasks.flatMap((t) => {
    const o = parseCiFrictionOrigin(t.origin);
    return o?.key === s.key ? [o.rung] : [];
  })) + 1;
  const origin = ciFrictionRungOrigin(s.key, rung);
  if (receipts.has(origin)) return { state: "in_progress", key: s.key, task: { id: "(filing PR open)", origin, status: "filing", retired: false, files: [] } };
  const prior = { task: s.task };
  return rung >= CI_FRICTION_ESCALATE_RUNG ? { state: "escalate", key: s.key, rung, prior } : { state: "draft", key: s.key, rung, prior };
}

const WORKFLOW_DIR = ".github/workflows/";
const isWorkflowOwned = (owner: CiFrictionOwner): boolean => owner.files.length > 0 && owner.files.every(file => file.startsWith(WORKFLOW_DIR));
const WORKFLOW_RUNNERS = new Set(["node", "bash", "sh", "tsx"]);

type NpmScripts = Readonly<Record<string, unknown>>;

/** The package.json scripts a workflow's `npm run` names; none when the file is absent or unreadable, so such a step names no file. */
function npmScriptsOf(search: OwnerSearch): NpmScripts {
  try {
    return (JSON.parse(search.readSource?.("package.json") ?? "{}") as { scripts?: NpmScripts } | null)?.scripts ?? {};
  } catch {
    return {}; // Reason: the job then has no owner and says so, as it did before npm scripts were read.
  }
}

/** The first src/ or scripts/ path a shell line hands to `node`, `bash`, `sh` or `tsx` (flags and `npx` skipped), or that the
 *  package.json script it starts with `npm run` hands to one. A path after `--` is that script's argument, not an invocation. */
function invokedRepoPath(line: string, npmScripts: NpmScripts): string | undefined {
  for (const command of line.split(/[;&|()]+/)) {
    const tokens = command.trim().split(/\s+/).map(token => token.replace(/^["']|["']$/g, ""));
    if (tokens[0] === "npm" && tokens[1] === "run") {
      const text = npmScripts[tokens.slice(2).find(token => !token.startsWith("-")) ?? ""];
      const path = typeof text === "string" ? invokedRepoPath(text, {}) : undefined;
      if (path !== undefined) return path;
      continue;
    }
    const runner = tokens.findIndex(token => WORKFLOW_RUNNERS.has(token));
    if (runner < 0) continue;
    for (const token of tokens.slice(runner + 1)) {
      const path = /^(?:\.\/)?((?:src|scripts)\/[\w./-]+)$/.exec(token)?.[1];
      if (path !== undefined && !path.split("/").includes("..")) return path;
    }
  }
  return undefined;
}

interface WorkflowSteps { steps: unknown[]; ranBy: string; unmatchedProducerCount?: number }

/** The steps that produce a job's check. A job switched off with `if: false` only keeps the check's name: ci.yml's light gates run
 *  as steps of one other job, each under the id of the check it reports, so that one step answers for the switched-off job. */
function checkProducingSteps(jobs: Record<string, { if?: unknown; steps?: unknown }> | undefined, jobId: string): WorkflowSteps {
  const stepsOf = (id: string): unknown[] => { const steps = jobs?.[id]?.steps; return Array.isArray(steps) ? steps : []; };
  if (jobs?.[jobId]?.if !== false) return { steps: stepsOf(jobId), ranBy: `job ${jobId}` };
  const hosts = Object.keys(jobs).flatMap(host => host === jobId ? [] : stepsOf(host)
    .filter(step => (step as { id?: unknown } | null)?.id === jobId).map(step => ({ steps: [step], ranBy: `step ${jobId} of job ${host}` })));
  return hosts.length === 1 ? hosts[0]! : { steps: [], ranBy: `job ${jobId}`, unmatchedProducerCount: hosts.length };
}

/** W1-T13525: a workflow file is never a remedy's owner. The shard names the src/ or scripts/ file that the steps producing the check
 *  ({@link checkProducingSteps}) run with node, bash or npm; a check whose steps run none (or a workflow this cannot read) has no owner, and says why. */
export function ciFrictionWorkflowScriptOwner(owner: CiFrictionOwner, search: OwnerSearch): CiFrictionOwner | { refusal: string } {
  const file = owner.files[0]!;
  const refuse = (why: string) => ({ refusal: `${file} declares the job for this check, but ${why}, so no remedy can be drafted against it` });
  const jobId = /declares job (\S+) for /.exec(owner.why.join("\n"))?.[1];
  if (jobId === undefined) return refuse("the owner names no job");
  let produced: WorkflowSteps;
  try {
    const document = parseDocument(search.readSource?.(file) ?? "");
    produced = checkProducingSteps((document.toJS() as { jobs?: Record<string, { if?: unknown; steps?: unknown }> } | null)?.jobs, jobId);
  } catch (error) {
    const reason = `it could not be read (${String((error as Error)?.message ?? error).split("\n")[0]})`;
    return refuse(reason);
  }
  const npmScripts = npmScriptsOf(search);
  for (const step of produced.steps) {
    const run = typeof (step as { run?: unknown } | null)?.run === "string" ? (step as { run: string }).run : "";
    for (const line of run.split("\n")) {
      const script = invokedRepoPath(line, npmScripts);
      if (script !== undefined && search.fileExists(script))
        return { ...owner, files: [script], why: [`${script}: run by ${produced.ranBy} in ${file}`, ...owner.why] };
    }
  }
  const missing = produced.unmatchedProducerCount === undefined ? ""
    : `; found ${produced.unmatchedProducerCount} matching steps with id ${jobId} for this switched-off job`;
  return refuse(`job ${jobId}'s run steps invoke no tracked src/ or scripts/ file${missing}`);
}

/** A script found for the check is part of the evidence, so a cause held because none was found is reconsidered once. While none
 *  is found the evidence is the declaring job alone, and the hold stands. */
function evidenceWithScript(evidence: CiFrictionOwnershipEvidence | undefined, owner: CiFrictionOwner | undefined, search: OwnerSearch): CiFrictionOwnershipEvidence | undefined {
  if (!evidence || !owner || !isWorkflowOwned(owner)) return evidence;
  const scripted = ciFrictionWorkflowScriptOwner(owner, search);
  return "refusal" in scripted ? evidence
    : { ...evidence, fingerprint: createHash("sha256").update(`${evidence.fingerprint}:${scripted.files[0]}`).digest("hex") };
}

/**
 * Walk the costliest causes in price order and decide each one's place on the ladder. A merge conflict
 * is drafted under rules of its own ({@link conflictRemedyFile}). The first cause that needs a draft or
 * a person is the pass's `next`; a draft whose owner cannot be located goes to a person rather than
 * becoming a docs record.
 */
export function ciFrictionLadder(input: {
  priced: readonly CiFrictionCausePrice[];
  rounds: readonly CiFrictionRound[];
  tasks: readonly (CiFrictionRemedyTask & CiFrictionMergedPr & RetirementDated)[];
  receipts: ReadonlySet<string>;
  escalated: ReadonlySet<string>;
  holds?: readonly LedgerRecord[];
  ownerSearch: OwnerSearch;
  nowMs: number;
  /** Absent: every cause is worth a remedy, whatever it costs. */
  costFloor?: CiFrictionPayback;
  /** W1-T20379: when the filing under an origin was refused, while the refusal holds. The walk goes on past such a cause. */
  refusedAt?: (origin: string) => string | undefined;
}): Pick<CiFrictionInventory, "next" | "ladder" | "setAside"> {
  const remedyRounds = remedyRoundsOf(input.rounds);
  const ladder: CiFrictionCauseLine[] = [];
  const setAside: string[] = [];
  let next: CiFrictionInventory["next"];
  for (const [rank, price] of input.priced.entries()) {
    // The scorecard reports the top LADDER_DEPTH causes, but a settled cause there (retired, open, measuring, escalated)
    // never hides a draftable one below it: eight such causes used to leave `next` undefined and the gardener silent.
    if (rank >= LADDER_DEPTH && next) break;
    const key = ciFrictionCauseKey(price.cause);
    const line: CiFrictionCauseLine = { cause: key, minutes: price.minutes, state: "draft" };
    if (rank < LADDER_DEPTH) ladder.push(line);
    if (price.cause.kind === "hand_fix") {
      line.state = "observed";
      continue;
    }
    const conflict = price.cause.kind === "conflict";
    if (conflict && !conflictRemedyFile(price.cause.name)) {
      line.state = "reported";
      continue;
    }
    const tasks = conflict ? conflictTasks(input.tasks, price.minutes) : input.tasks;
    const s = reopenedCiFrictionCause(ciFrictionCauseState(key, tasks, remedyRounds, input.nowMs, input.receipts), tasks, remedyRounds, input.receipts);
    line.state = s.state;
    if ("task" in s) line.task = s.task.id;
    if ("effect" in s) line.effect = s.effect.reason;
    if (s.state !== "draft" && s.state !== "escalate") continue;
    // A conflict costs little, so an unmeasured price is no reason to file for it.
    if (ciFrictionBelowCost(key, input.costFloor) || (conflict && input.costFloor?.causes[key] === undefined)) {
      line.state = "below_cost";
      continue;
    }
    if (conflict && s.state === "escalate") {
      line.state = "reported";
      continue;
    }
    line.rung = s.rung;
    if (s.prior?.effect) line.effect = s.prior.effect.reason;
    const origin = ciFrictionRungOrigin(key, s.rung);
    const held = input.escalated.has(origin);
    if (held) line.state = "escalated";
    const hold = input.holds?.filter(row => row.step === "ci-friction.remedy_escalated" && row.origin === origin).at(-1);
    const legacyRefusal = `no code in src/ or scripts/ names ${key}, so no remedy can be drafted against it`;
    const noOwnerHold = hold && (hold.hold_reason === "no-owner" || (hold.hold_reason === undefined && hold.why === legacyRefusal));
    if (held && (s.state !== "draft" || !noOwnerHold)) {
      line.state = "escalated";
      continue;
    }
    if (s.state === "draft" && input.refusedAt?.(origin) !== undefined) {
      line.state = "refused";
      setAside.push(origin);
      continue;
    }
    if (next) continue;
    // W1-T17720: a page is released once its cause leaves the top LADDER_DEPTH, so a cause below it that needs a person
    // is passed over. Paging it would only reopen the page the release just closed.
    const pagesAPerson = rank < LADDER_DEPTH;
    if (!pagesAPerson && s.state === "escalate") continue;
    if (s.state === "escalate") {
      next = { price, origin, rung: s.rung, decision: { kind: "escalate", why: `${s.rung - 1} remedy rung(s) did not move ${key}`, prior: s.prior, holdReason: "ladder-exhausted" } };
      continue;
    }
    const details = remedyRounds.filter((r) => r.causeKey === key && r.detail).map((r) => r.detail!);
    const located = locateCiFrictionOwner(key, details, input.ownerSearch);
    const owner = located && !located.files.every(isCiFrictionTestFile) ? located : undefined;
    if (!owner && conflict) {
      line.state = "reported";
      continue;
    }
    if (!owner && !pagesAPerson) continue;
    const testAlone = located && !owner ? `; the failing test ${located.failingTest ?? located.files[0]} imports no src/ or scripts/ module at runtime (no located runtime import)` : "";
    const evidence = evidenceWithScript(input.ownerSearch.evidence?.(key, details, owner), owner, input.ownerSearch);
    let reconsideration: CiFrictionOwnershipReconsideration | undefined;
    if (held) {
      line.state = "escalated";
      const previous = hold?.ownership_evidence as CiFrictionOwnershipEvidence | undefined;
      const consumed = input.holds?.some(row => row.step === "ci-friction.scorecard" &&
        Array.isArray(row.ownership_reconsiderations) && row.ownership_reconsiderations.some(item =>
          item?.origin === origin && item?.evidence?.fingerprint === evidence?.fingerprint));
      if (!owner || !evidence || consumed || previous?.fingerprint === evidence.fingerprint || typeof hold?.why !== "string") continue;
      reconsideration = { origin, oldRefusal: hold.why, evidence, owner, decision: "draft" };
      line.state = "draft";
    }
    next = owner
      ? { price, origin, rung: s.rung, decision: { kind: "draft", owner, prior: s.prior, ...(reconsideration ? { reconsideration } : {}),
        // W1-T13525: the filing maps a workflow owner to its script, or holds the cause on this witness when the job runs none.
        ...(evidence && isWorkflowOwned(owner) ? { evidence } : {}) } }
      : { price, origin, rung: s.rung, decision: { kind: "escalate", why: reviewStatusWithoutMechanism(key, details)
        ? "The remudero-review status identifies a verdict producer, but these rounds supply no failure mechanism for a workflow repair; diagnosis remains UNKNOWN"
        : coverageRefusalWithoutMechanism(key, details)
          ? "The source coverage refusal identifies uncovered changes, not a workflow failure mechanism; diagnosis remains UNKNOWN"
        : scannerWarningWithoutMechanism(key, details)
          ? "The scanner warning reports a branch finding, not a harness failure mechanism; diagnosis remains UNKNOWN"
        : censusRefusalWithoutMechanism(key, details)
          ? "The census refusal reports branch findings, not a census reporter failure mechanism; diagnosis remains UNKNOWN"
        : legacyRefusal + (input.ownerSearch.workflowOwner ? "; no declared workflow job resolves it" : "")
        + (workflowGap(input.ownerSearch, key, details) ?? "") + testAlone, prior: s.prior, holdReason: "no-owner", evidence } };
    if (!owner) line.state = "escalate";
  }
  return { next, ladder, ...(setAside.length > 0 ? { setAside } : {}) };
}

/** The plan's records as one conflict cause reads them: a retired one opens again only at twice the cost it was filed at,
 *  and one that names no cost stays retired. A date never reopens it. */
function conflictTasks<T extends CiFrictionRemedyTask & RetirementDated & { filedMinutes?: number }>(tasks: readonly T[], minutes: number): T[] {
  return tasks.map((task) => {
    if (!task.retired) return task;
    const doubled = task.filedMinutes !== undefined && minutes >= 2 * task.filedMinutes;
    return { ...task, reopensAt: doubled ? "1970-01-01T00:00:00.000Z" : undefined };
  });
}

/** The scorecard lists this many files that merge conflicts cost time on; `conflict_files_total` counts them all. */
const CONFLICT_FILES_REPORTED = 25;

function draftCandidates(inv: CiFrictionInventory): CiFrictionGardenAction[] {
  const n = inv.next;
  if (!n) return [];
  const key = ciFrictionCauseKey(n.price.cause);
  return [
    {
      class: "draft",
      target: n.origin,
      origin: n.origin,
      price: n.price,
      rung: n.rung,
      decision: n.decision,
      priced: inv.priced,
      reason: n.decision.kind === "draft"
        ? `${key} cost ${n.price.minutes} PR minute(s) across ${n.price.rounds} round(s) on ${n.price.prs} pull request(s) — drafted at rung ${n.rung} against ${n.decision.owner.files.join(", ")}.`
        : `${key} cost ${n.price.minutes} PR minute(s) — ${n.decision.why}; a person decides.`,
    },
  ];
}

const ciFrictionEscalationTaskKey = (key: string): string => `ci-friction-${kebabSlug(key, 60)}`;

/** The escalation a cause gets when the ladder runs out or its owner cannot be found. */
export function ciFrictionEscalation(action: CiFrictionGardenAction): Escalation {
  const key = ciFrictionCauseKey(action.price.cause);
  const why = action.decision.kind === "escalate" ? action.decision.why : "";
  const prior = action.decision.prior;
  return {
    class: "BLOCKED",
    taskId: ciFrictionEscalationTaskKey(key),
    summary: `CI friction: ${key} keeps costing fix rounds and the gardener cannot remedy it alone`,
    detail: [
      `${key} cost ${action.price.minutes} PR minute(s) across ${action.price.rounds} round(s) on ${action.price.prs} pull request(s) (seven-day half-life).`,
      `Why this needs a person: ${why}.`,
      ...(prior ? [`The last rung was ${prior.task.id}${prior.effect ? `: ${prior.effect.reason}` : ""}.`] : []),
    ].join("\n\n"),
    options: [
      { label: "design-remedy", detail: "name the mechanism and file it as a task; the gardener measures it like any rung" },
      { label: "accept-cost", detail: `retire the cause: add a task with origin ${action.origin} and a retirement field` },
    ],
    recommendation: "design-remedy",
    headDedup: "independent",
  };
}

/** The repo's own CI friction as a gardener spec (gardener.ts, W1-T4110). */
export function ciFrictionGardenSpec(deps: GardenerDeps, sources: CiFrictionGardenSources): GardenSpec<CiFrictionGardenClass, CiFrictionInventory, CiFrictionGardenAction, GardenCheckout> {
  const clock: Clock = deps.clock ?? systemClock;
  // W1-T14624: this pass's release I/O. A garden child exits when its pass returns, so the awaited path waits for it.
  let releasing: Promise<unknown> = Promise.resolve();
  const freshToken = sources.freshToken ?? (() => ensureHeldTokenFresh());
  /** W1-T14677: the inventory in stages. It yields before each stage that reads GitHub, so the awaited path renews a
   *  token near expiry there, and it logs each stage's duration. The sync path runs it straight through and keeps
   *  W1-T14623's refusal of an expired token; only an `awaited` pass renews. */
  function* inventorySteps(awaited: boolean): Generator<"github_read", CiFrictionInventory, void> {
    const timed = <T>(name: CiFrictionStage, run: () => T): T => {
      const startedAt = clock.now();
      try {
        return run();
      } finally {
        deps.log(CI_FRICTION_STAGE_STEP, { name, started_at: fixedClock(startedAt).iso(), duration_ms: Math.max(0, clock.now() - startedAt) });
      }
    };
    const { records, plan, ownerSearch, collected } = timed("unit_collection", () => {
      const records = sources.ledgerRecords();
      // W1-T13430: deps.stateDir is the host's `<config.root>/state`, where the plan destination is named.
      const plan = withCiFrictionDestinationPlan(sources.planState(), deps.stateDir);
      const ownerSearch: CiFrictionOwnerSearch = sources.ownerSearch.pin?.() ?? sources.ownerSearch;
      return { records, plan, ownerSearch, collected: ciFrictionRoundsFromLedger(records) };
    });
    const ownRed = timed("unit_scoring", () => journaledOwnRedRounds(collected, ownerSearch, deps));
    const ledgerRounds = ownRed.kept;
    yield "github_read";
    const hand = timed("hand_fix_read", () => sources.handFixes?.());
    if (hand?.state === "unmeasured") deps.log("ci-friction.hand_fixes_unmeasured", { reason: hand.reason });
    const gateFireRates = sources.gateFireRates?.();
    const unnamedGates = ciFrictionGatePricedPrs(gateFireRates).unnamed;
    if (unnamedGates.length > 0 && (hand?.fixes.length ?? 0) > 0) deps.log("ci-friction.hand_fixes_unpriced", {
      reason: "the gate-fire-rate report prices red pull requests it does not name; manual changes carry no proxy minutes",
      gates: unnamedGates.slice(0, 8), gate_count: unnamedGates.length });
    const rounds = [...ledgerRounds, ...ciFrictionHandFixRounds(hand?.fixes ?? [], ledgerRounds,
      priceCiFrictionCauses(ledgerRounds, gateFireRates, clock.now()), ownerSearch, gateFireRates)];
    const pricingNow = clock.now();
    const priced = priceCiFrictionCauses(rounds, gateFireRates, pricingNow);
    const handFixObservations = [...new Set(hand?.fixes.flatMap(fix => fix.files) ?? [])].sort().map(file => ({
      file,
      prs: [...new Set(hand!.fixes.filter(fix => fix.files.includes(file)).map(fix => fix.pr))].sort((a, b) => a - b),
      minutes: priced.find(price => price.cause.kind === "hand_fix" && price.cause.name === file)?.minutes ?? 0,
    }));
    const coverageShards = ciCoverageShardBreakdown(priced, rounds, gateFireRates, pricingNow);
    const remedyCost = ciFrictionRemedyCostFloor(records, plan.tasks);
    const costFloor = remedyCost && { ...remedyCost, causes: ciFrictionPaybackMinutes(rounds, gateFireRates, pricingNow, records) };
    // W1-T13219: the release decision is read here; its issue I/O runs on the awaited transport. W1-T14624: inventoryAsync waits for it.
    const due = timed("release_decisions", () => releaseCiFrictionEscalations({ records, priced, nowMs: clock.now(), log: deps.log, ...(costFloor ? { costFloor } : {}) })
      .due.filter((d) => !releasesInFlight.has(d.cause)));
    if (due.length > 0) {
      for (const d of due) releasesInFlight.add(d.cause);
      releasing = closeCiFrictionReleases(due, sources.issues ?? ghCiFrictionEscalationIssues(), deps.log, awaited ? freshToken : undefined)
        .finally(() => { for (const d of due) releasesInFlight.delete(d.cause); });
    }
    if (plan.degraded) deps.log("ci-friction.origins_degraded", { reason: plan.degraded });
    if (plan.unreadable) deps.log("ci-friction.plan_shard_unreadable", { shards: plan.unreadable });
    if (plan.destination) deps.log("ci-friction.plan_destination", { ...plan.destination });
    const ladderRead = ciFrictionLadder({
      priced,
      rounds,
      tasks: plan.tasks,
      receipts: new Set(landedCiFrictionOrigins(records)),
      escalated: new Set(escalatedCiFrictionOrigins(records)),
      holds: records,
      ownerSearch,
      nowMs: clock.now(),
      ...(costFloor ? { costFloor } : {}),
      refusedAt: gardenRefusedAt(deps, "ci-friction"),
    });
    const { ladder, setAside } = ladderRead;
    // W1-T13430: an unread destination catalog may hold any cause's task, so the ladder prices and reports, and nothing is drafted.
    const next = plan.destination?.outcome === "unreadable" ? undefined : ladderRead.next;
    const workflowGaps = ownerSearch.workflowGaps?.() ?? [];
    if (workflowGaps.length > 0) deps.log("ci-friction.workflow_ownership_unresolved", { gaps: workflowGaps });
    const registrations = plan.tasks.flatMap((task) => task.preventionSource && !("state" in task.preventionSource) ? [task.preventionSource] : []).slice(0, 32);
    const preventionSources = { registrations, unavailable: plan.tasks.length - registrations.length };
    return { priced, rounds, ladder, setAside, handFixObservations, ...(costFloor ? { costFloor } : {}), preventionSources, ...(coverageShards.length > 0 ? { coverageShards } : {}), ...(workflowGaps.length > 0 ? { workflowGaps } : {}), ...(hand ? { handFixState: { state: hand.state, count: hand.fixes.length } } : {}), ...(next ? { next, untracked: next.price } : {}), ...(plan.degraded ? { degraded: plan.degraded } : {}) };
  }
  const spec: GardenSpec<CiFrictionGardenClass, CiFrictionInventory, CiFrictionGardenAction, GardenCheckout> = {
    name: "ci-friction",
    landingRefusal: machineShardLandingGuard(deps, sources.ownerSearch.fileExists),
    classes: CI_FRICTION_GARDEN_CLASSES,
    review: { draft: "filing a new task from priced friction is a judgement call — the machine-filing judge or a person decides the remedy." },
    measuredLater: ["draft"],
    cheapFingerprint: () => {
      const head = checkoutHeadStamp(deps.repoRoot, clock);
      const live = ledgerLivePath(deps.stateDir);
      const report = gateFireRatesPath(deps.stateDir);
      const fileStamp = (path: string): string => {
        if (!existsSync(path)) return "absent";
        const stat = statSync(path);
        return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`;
      };
      // A live append is expected every second; inode and mode change only when the source is
      // replaced or its access posture changes. The hourly bucket bounds ordinary full reads.
      const liveAccessStamp = (): string => {
        if (!existsSync(live)) return "absent";
        const stat = statSync(live);
        return `${stat.ino}:${stat.mode}`;
      };
      // Rotations can change independently of the live ledger. Include their metadata so a
      // changed or unreadable archive cannot be skipped by the garden's cheap-pass cache.
      const archives = ledgerRotationEntries(readdirSync(deps.stateDir), deps.stateDir)
        .map((entry) => {
          const stat = statSync(entry.path);
          return `${basename(entry.path)}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}`;
        }).join("|");
      return `${head}:${gardenLedgerBucket(clock)}:${liveAccessStamp()}:${fileStamp(report)}:${archives}`;
    },
    inventory: () => {
      const steps = inventorySteps(false);
      let step = steps.next();
      while (!step.done) step = steps.next();
      return step.value;
    },
    // The ladder decides whether work remains — never a recorded fingerprint alone, which a pass that
    // drew no action or failed to land could have left behind.
    unfinished: (inv) => inv.next !== undefined,
    fingerprint: (inv) => {
      const prices = inv.priced.map((p) => `${ciFrictionCauseKey(p.cause)}:${p.minutes}`).join(",");
      // A change inside a priced family can leave its total unchanged and still warrant a fresh scorecard.
      const shards = inv.coverageShards?.map(({ cause, legs }) => ({ cause, legs }));
      const shardStamp = shards ? `|${createHash("sha256").update(JSON.stringify(shards)).digest("hex")}` : "";
      return `${prices}|${inv.next?.origin ?? ""}${shardStamp}|${JSON.stringify(inv.handFixObservations ?? [])}`;
    },
    candidates: (inv) => draftCandidates(inv),
    setAside: (inv) => inv.setAside ?? [],
    scorecard: (inv, plan) => {
      const startedAt = clock.now();
      appendCiFrictionTrendRow(ciFrictionGardenLogPath(deps.stateDir), clock.iso(), inv.priced);
      deps.log(CI_FRICTION_STAGE_STEP, { name: "scorecard" satisfies CiFrictionStage, started_at: fixedClock(startedAt).iso(),
        duration_ms: Math.max(0, clock.now() - startedAt) });
      const conflicts = inv.priced.filter((p) => p.cause.kind === "conflict");
      return {
        ownership_reconsiderations: plan.actions.flatMap(action => action.decision.kind === "draft" && action.decision.reconsideration ? [action.decision.reconsideration] : []),
        prevention_sources: inv.preventionSources?.registrations ?? [],
        prevention_source_unavailable: inv.preventionSources?.unavailable ?? null,
        prevention_source_scope: "owning-file-build-not-runtime-or-efficacy",
        ...ciFrictionScorecardPrices(inv.priced),
        // The receipt key: the cause and, above rung 1, its rung — `landedCiFrictionOrigins` reads it back.
        untracked: inv.next ? inv.next.origin.slice("ci-friction:".length) : null,
        next: inv.next ? { origin: inv.next.origin, rung: inv.next.rung, decision: inv.next.decision.kind } : null,
        ladder: inv.ladder,
        // A source file is listed with its cost, though no fix is ever filed for it: `fileable` says which is which.
        conflict_files: conflicts.slice(0, CONFLICT_FILES_REPORTED).map((p) => ({ file: p.cause.name, minutes: p.minutes, rounds: p.rounds, prs: p.prs, fileable: conflictRemedyFile(p.cause.name) })),
        conflict_files_total: conflicts.length,
        hand_fixes: inv.handFixState ?? { state: "unmeasured", count: null },
        hand_fix_observations: inv.handFixObservations ?? [],
        ...(inv.costFloor ? { cost_floor: inv.costFloor } : {}),
        ...(inv.coverageShards ? { coverage_shards: inv.coverageShards } : {}),
        ...(inv.workflowGaps ? { workflow_ownership_unresolved: inv.workflowGaps } : {}),
        ...(inv.degraded ? { degraded: inv.degraded } : {}),
      };
    },
    prepare: (ws, plan, async) => prepareGardenTaskIds(ws, plan.actions[0] && plan.actions[0].decision.kind !== "escalate" ? 1 : 0, sources.mintTaskId, async),
    apply: (ws, plan, _scorecard, heldIds) => {
      let action = plan.actions[0];
      if (!action) return undefined;
      // W1-T13525: a workflow is never the code a remedy changes. The filing names the script the declaring job runs; a job
      // that runs none is held as having no owner, on the witness the ladder computed, so the hold is not re-raised.
      let owner = action.decision.kind === "draft" ? action.decision.owner : undefined;
      if (action.decision.kind === "draft" && isWorkflowOwned(action.decision.owner)) {
        const scripted = ciFrictionWorkflowScriptOwner(action.decision.owner, sources.ownerSearch);
        if ("refusal" in scripted) action = { ...action, decision: { kind: "escalate", why: scripted.refusal, prior: action.decision.prior,
          holdReason: "no-owner", ...(action.decision.evidence ? { evidence: action.decision.evidence } : {}) } };
        else owner = scripted;
      }
      if (action.decision.kind === "escalate") {
        // No PR: the receipt row holds the cause at this rung so the next pass moves on to the next one.
        const issue = deps.escalate ? deps.escalate(ciFrictionEscalation(action)) : undefined;
        deps.log("ci-friction.remedy_escalated", { origin: action.origin, rung: action.rung, why: action.decision.why,
          hold_reason: action.decision.holdReason, ownership_evidence: action.decision.evidence, issue_url: issue ?? null });
        return undefined;
      }
      if (!ws.branch) throw new Error("ci-friction gardener: filing workspace has no branch for task-id reservation");
      const taskId = (heldIds ?? prepareGardenTaskIds(ws, 1, sources.mintTaskId) as string[])[0]!;
      const records = sources.ledgerRecords();
      const ledgerRounds = withoutOwnRedRounds(ciFrictionRoundsFromLedger(records), { ...sources.ownerSearch,
        addedByPr: journaledAddedByPr(sources.ownerSearch, deps.stateDir, "ci-friction", deps.log).addedByPr }).kept;
      const proofSuite = action.price.cause.kind === "conflict" ? undefined : remedyProofSuite(owner!, sources.ownerSearch);
      const contents = (sources.draftShard ?? ciFrictionShardYaml)(
        { price: action.price, rung: action.rung, owner: owner!, proofSuite, rounds: remedyRoundsOf([
          ...ledgerRounds, ...ciFrictionHandFixRounds(sources.handFixes?.().fixes ?? [], ledgerRounds,
            action.priced ?? [], sources.ownerSearch, sources.gateFireRates?.()),
        ]), prior: action.decision.prior },
        taskId,
        action.priced,
      );
      const stem = ciFrictionShardStem(ciFrictionCauseKey(action.price.cause));
      const shardDir = join(resolveRepoLayout(ws.root).planDir, "tasks.d");
      const shardPath = join(shardDir, `${taskId}${stem ? `-${stem}` : ""}.yaml`);
      const relPath = relative(ws.root, shardPath);
      const verdict = ciFrictionRecordVerdict(contents, relPath);
      if (!verdict.ok) throw new Error(`ci-friction gardener: drafted record failed lint (${verdict.reason})`);
      // lint-plan's verdict before the draft reaches disk (#10446); the spec's `landingRefusal` re-reads the landing.
      const refused = machineShardFilingRefusal(contents, relPath, {
        pathExists: (path) => existsSync(join(ws.root, path)), pathExistsAtBase: sources.ownerSearch.fileExists,
      });
      if (refused !== undefined) throw new Error(`ci-friction gardener: drafted record failed machine-filing admission (${refused})`);
      mkdirSync(shardDir, { recursive: true });
      writeFileSync(shardPath, contents);

      const body = [
        "The ci-friction gardener (W1-T4435) prices CI-round causes in PR minutes, ranked by minutes lost — never fire count.",
        "",
        `- **draft** \`${action.target}\` (rung ${action.rung}): ${action.reason}`,
        "",
        `The record names the code that owns the cause and a regression test; its build is measured by the cause's share of fix rounds before and after, and reopens one rung up if the share does not fall.`,
        "",
        "## Acceptance",
        `- claim: the costliest open cause is filed as a parked task`,
        `  proof: grep: ${action.origin} in ${relPath}`,
      ].join("\n");
      // PLAN-ONLY: the shard alone, so Standing rule 15's filing exemption applies.
      return { paths: [relPath], title: `chore(plan): the ci-friction gardener drafts a fix for ${action.target}`, body };
    },
    // W1-T14624: a pass run to completion (the garden child) ends only after every due release wrote its row.
    ...(sources.awaitReleases ? { inventoryAsync: async (): Promise<CiFrictionInventory> => {
      const steps = inventorySteps(true);
      let step = steps.next();
      while (!step.done) {
        await freshToken();
        step = steps.next();
      }
      await releasing;
      return step.value;
    } } : {}),
  };
  return spec;
}

// ── Replay: the ladder over a past window ──────────────────────────────────────────────────

/** Each ci-friction task with when its shard reached `refName` and, if retired, when. */
export function readCiFrictionPlanTimeline(git: CiFrictionGit, shardsDir: string, refName = "origin/main"): Array<CiFrictionRemedyTask & { filedAt: string; retiredAt?: string }> {
  const tasks = readCiFrictionPlanTasks(git, shardsDir, refName);
  const added = pathTimesFromLog(git(["log", refName, CI_FRICTION_HISTORY_SINCE, "--diff-filter=A", "--format=%x01%cI", "--name-only", "--", shardsDir]), "oldest");
  const retired = tasks.some((t) => t.retired)
    ? pathTimesFromLog(git(["log", refName, CI_FRICTION_HISTORY_SINCE, "-S", "retirement:", "--format=%x01%cI", "--name-only", "--", shardsDir]), "newest")
    : new Map<string, string>();
  return tasks.map((task) => {
    // A shard older than the walk existed throughout the window.
    const filedAt = (task.path && added.get(task.path)) || "1970-01-01T00:00:00.000Z";
    const retiredAt = task.retired && task.path ? retired.get(task.path) : undefined;
    return { ...task, filedAt, ...(retiredAt ? { retiredAt } : {}) };
  });
}

/** One replayed instant, flattened for a report line. */
export interface CiFrictionReplayLine extends ReplayStep {
  /** Where the next draft would point, located against today's tree (an approximation for the past). */
  owner?: string[];
}

/** Replay the ladder at `stepMs` intervals over `[fromMs, toMs]` from the whole ledger union. */
export function replayCiFriction(input: {
  records: readonly LedgerRecord[];
  tasks: ReadonlyArray<CiFrictionRemedyTask & { filedAt: string; retiredAt?: string }>;
  fromMs: number;
  toMs: number;
  stepMs: number;
  ownerSearch?: OwnerSearch;
}): CiFrictionReplayLine[] {
  const rounds = ciFrictionRoundsFromLedger(input.records);
  const remedyRounds = remedyRoundsOf(rounds);
  const steps = replayCiFrictionLadder({
    fromMs: input.fromMs,
    toMs: input.toMs,
    stepMs: input.stepMs,
    rounds: remedyRounds,
    // The live ladder files for a conflict under rules of its own, which this replay does not model.
    price: (_visible, nowMs) => priceCiFrictionCauses(rounds.filter((r) => r.at !== undefined && Date.parse(r.at) <= nowMs), undefined, nowMs)
      .filter((p) => p.cause.kind !== "conflict")
      .map((p) => ({ key: ciFrictionCauseKey(p.cause), minutes: p.minutes })),
    tasks: input.tasks,
  });
  return steps.map((step) => {
    if (!step.next || step.next.state !== "draft" || !input.ownerSearch) return step;
    const key = step.next.key;
    const details = remedyRounds.filter((r) => r.causeKey === key && r.detail && r.at !== undefined && r.at <= step.at).map((r) => r.detail!);
    const owner = locateCiFrictionOwner(key, details, input.ownerSearch);
    return { ...step, owner: owner?.files ?? [] };
  });
}

/** Render a replay as the plain-text report `rmd garden replay ci-friction` prints. */
export function renderCiFrictionReplay(lines: readonly CiFrictionReplayLine[]): string {
  const out: string[] = [];
  const drafted = new Map<string, string>();
  for (const line of lines) {
    const next = line.next
      ? `${line.next.state} ${line.next.key} (rung ${line.next.rung})${line.owner ? ` → ${line.owner.length > 0 ? line.owner.join(", ") : "no owner: a person"}` : ""}`
      : "nothing to draft";
    out.push(`${line.at.slice(0, 16)}Z  ${next}`);
    for (const c of line.causes.slice(0, 5)) out.push(`    ${String(c.minutes).padStart(8)}m  ${c.state.padEnd(11)} ${c.key}${c.rung ? ` r${c.rung}` : ""}${c.verdict ? ` [${c.verdict}]` : ""}`);
    if (line.next && !drafted.has(`${line.next.key}#${line.next.rung}`)) drafted.set(`${line.next.key}#${line.next.rung}`, line.at);
  }
  out.push("", `Distinct actions the ladder would have taken: ${drafted.size}`);
  for (const [k, at] of drafted) out.push(`  ${at.slice(0, 16)}Z  ${k}`);
  return out.join("\n");
}
