import { existsSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { readCiGateRequiredChecks, type CiGateWorkflowReader } from "./ci-gate-required.js";
import { fixedClock } from "./clock.js";
import { checkCommitMessage, CONVENTIONAL_LIMITS } from "./commit-message.js";
import { escalate, escalationTaskId, operatorNotifyLogins, type AsyncIssueGateway, type Escalation, type EscalateDeps } from "./escalate.js";
import { writeAtomic } from "./fs-race-safe.js";
import { NEEDS_HUMAN_LABEL } from "./poll-interval.js";
import { openLedgerUnion, rotationBeforeTime, type LedgerUnionStreamIO } from "./ledger-union.js";
import { REVIEW_CONTEXT } from "./review.js";
import { checkRunsRestArgs, combinedStatusRestArgs, jobsForRunRestArgs, rollupFromRest, runsForHeadRestArgs, singlePrRestArgs, type GhApiFetcher, type RestRollupEntry } from "./open-prs-rest.js";
// @ts-expect-error a plain .mjs script with no declaration file, as src/lib/plan-index.ts imports its sibling.
import { planNodePin } from "../../scripts/node-pin-follows-the-image.mjs";
// @ts-expect-error — pure ESM companion shared with the dependency-free producer; tsconfig includes TS only.
import { SECURITY_MERGE_CONTEXT as SECURITY_MERGE_CONTEXT_MJS } from "./code-scanning-merge-adapter.mjs";

/**
 * The dependency-PR review lane (W1-T54, MASTER-PLAN §5D item 1). Nothing ever posted `remudero-review` on a
 * Dependabot PR, so each sat UNMERGEABLE — fail-closed but FROZEN. This is a SECOND deterministic judge (beside
 * lib/review.ts's), scoped to Dependabot PRs: no LLM, ever; its only writes are the `remudero-review` status and
 * durable migration feedback for majors, both posted by the run-task.ts CLI wiring — it decides, never shells out.
 *
 * THE FIVE-WAY VERDICT is a PURE function ({@link decideDepReview}), fixture-proven over RECORDED PRs (#80/#81):
 *   - REFUSE   — not Dependabot-authored, or the diff touches a file outside the manifest/lockfile allowlist.
 *     No status is posted: today's silence, now a DELIBERATE outcome.
 *   - ARM      — a confined minor/patch bump, or a diff-proven Actions SHA-only pin refresh with unchanged
 *     release annotations, with every required gate green: post remudero-review=success, arm auto-merge.
 *   - MIGRATE  — a parseable MAJOR. Capture durable migration feedback, tell Dependabot to ignore this major
 *     and close the PR (branch kept). No status, no auto-merge.
 *   - ESCALATE — an unparseable bump that is not a proven pin refresh, or a major whose dependency identity
 *     cannot be extracted. Fail closed via the MANUAL escalation path.
 *   - HOLD     — an otherwise-good minor/patch or pin-only PR whose required checks are not yet green:
 *     nothing posted, retry later — pending is never treated as pass.
 */

// ── Author ───────────────────────────────────────────────────────────────

export interface DepReviewAuthor {
  login: string;
}

/**
 * Dependabot's login string differs by API surface: the REST API reports
 * `dependabot[bot]`, while `gh pr view --json author` (GraphQL) reports
 * `app/dependabot` (recon: live PRs #80/#81 on craigoley/remudero, both). Neither
 * spelling is "the" spelling — normalise by stripping a leading `app/` and a
 * trailing `[bot]`, then compare case-insensitively, so either API shape matches.
 */
export function isDependabotAuthor(author: DepReviewAuthor): boolean {
  const normalized = author.login
    .toLowerCase()
    .replace(/^app\//, "")
    .replace(/\[bot\]$/, "");
  return normalized === "dependabot";
}

// ── Semver level, parsed from the PR title/body ─────────────────────────

export type SemverLevel = "major" | "minor" | "patch" | "unknown";

/** Bumped when this lane's decision contract changes, independently of task-review semantics.
 *  v4 (W1-T12369): a test file that only moves a pin the bump changes is accepted. */
export const DEP_REVIEW_ENGINE_REVISION = "dep-review-test-pin-companion-v4";
/** The revision a sweep row written before rows carried one was decided under. */
export const DEP_REVIEW_LEGACY_ENGINE_REVISION = "dep-review-selected-attempts-v2";

/** The engine revision a `sweep.disposed` dep-review row was decided under; a row older than the
 *  field reads as {@link DEP_REVIEW_LEGACY_ENGINE_REVISION}. */
export function depReviewRowEngineRevision(row: { dep_review_engine_revision?: unknown }): string {
  return typeof row.dep_review_engine_revision === "string" ? row.dep_review_engine_revision : DEP_REVIEW_LEGACY_ENGINE_REVISION;
}

function parseVersion(v: string): [number, number, number] | null {
  const m = v.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3] ?? "0")];
}

/** A version suffix's variant, compared exactly and case-sensitively, as a registry compares tags: any change to it fails
 *  closed (`bookworm-slim` → `trixie-slim`, `ubuntu.22.04` → `ubuntu.24.04`, `debian-11` → `debian-12`, `ltsc2022` →
 *  `ltsc2025`, `bookworm-slim` → `Bookworm-slim`). Only a pre-release counter
 *  on a known pre-release label is not variant (`4.0.0-beta.1` → `4.0.0-beta.2` reads `beta` both times): a closed
 *  list, because every heuristic that guessed which digits were counters misread some base image's version. */
function versionVariant(v: string): string | undefined {
  const suffix = /^v?\d+(?:\.\d+){1,3}[-+](.*)$/.exec(v.trim())?.[1];
  if (suffix === undefined) return undefined;
  return PRE_RELEASE_COUNTER.exec(suffix)?.[1] ?? suffix;
}

const PRE_RELEASE_COUNTER = /^(alpha|beta|rc|pre|preview|next|canary|dev)[.-]?\d+$/i;

/** A whole version token, as a registry tag is one string: numbers, then at most one suffix of tag characters. A token the
 *  parse cannot read whole (`bookworm-slim--trixie` once lost its tail and read as a patch) is unknown, never a guess. */
const WHOLE_VERSION_TOKEN = /^v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z][0-9A-Za-z._+-]*)?$/;

function bumpLevel(from: string, to: string): SemverLevel {
  if (!WHOLE_VERSION_TOKEN.test(from.trim()) || !WHOLE_VERSION_TOKEN.test(to.trim())) return "unknown";
  const a = parseVersion(from);
  const b = parseVersion(to);
  if (!a || !b) return "unknown";
  // A variant change (bookworm → trixie, beta → rc) can hide behind equal numbers: fail closed, like a major.
  const variants = [versionVariant(from), versionVariant(to)];
  if (variants[0] !== undefined && variants[1] !== undefined && variants[0] !== variants[1]) return "major";
  if (b[0] !== a[0]) return "major";
  if (b[1] !== a[1]) return "minor";
  return "patch";
}

// A version is the WHOLE whitespace-delimited token, so a Docker tag's suffix segments (`24.22.0-bookworm-slim`, #15176)
// are never cut short; it never takes a sentence's closing punctuation. bumpLevel then refuses a token it cannot read whole.
const VERSION_TOKEN = String.raw`v?(\d\S*?)(?=[.,;:)]*(?:\s|$))`;
const FROM_TO_RE = new RegExp(String.raw`\bfrom\s+${VERSION_TOKEN}\s+to\s+${VERSION_TOKEN}`, "gi");

/**
 * Parse every `from X to Y` version pair out of one text block. Dependabot emits
 * one such pair per constituent bump — even a GROUPED PR's body lists each
 * dependency's own "Updates `pkg` from X to Y" line (recon: live PR #80's body).
 * Returns `[]` when nothing parses.
 */
export function parseVersionBumps(text: string): SemverLevel[] {
  return [...text.matchAll(FROM_TO_RE)].map((m) => bumpLevel(m[1], m[2]));
}

/**
 * Dependabot's OWN per-constituent summary lines — `Updates \`pkg\` from X to Y`
 * (grouped PRs, one per dependency) and `Bumps [pkg](url) from X to Y` (single-
 * dependency PRs, the body's first line; also the PR title's own `bump pkg from
 * X to Y`). Anchored to line START because everything else in a Dependabot body
 * is EMBEDDED THIRD-PARTY RELEASE NOTES, which routinely quote other projects'
 * dependency bumps.
 */
const DEPENDABOT_SUMMARY_LINE_RE = /^\s*(?:Updates|Bumps)\b/i;
/** EXPORTED FOR ITS OWN FIXTURE. negative-reachability-ratchet requires a regex surface to be
 *  driven directly with BOTH arms asserted — a match and a non-match — rather than only through a
 *  caller, because a caller that happens to work proves nothing about where the pattern stops.
 *  Not "structurally total": it legitimately does not match an unprefixed line, and that no-op is
 *  the arm the fixture exists to pin. */
export const CONVENTIONAL_TITLE_PREFIX_RE = /^\s*[a-z][\w-]*(?:\([\w./-]+\))?!?:\s*/i;
const DEPENDENCY_VERSION = VERSION_TOKEN;

export interface DepReviewBumpFact {
  dependency: string;
  fromVersion: string;
  toVersion: string;
  level: SemverLevel;
  targetMajor: number | null;
}

function dependencyBumpFact(dependency: string, fromVersion: string, toVersion: string): DepReviewBumpFact {
  const parsedTarget = parseVersion(toVersion);
  return {
    dependency: dependency.trim(),
    fromVersion,
    toVersion,
    level: bumpLevel(fromVersion, toVersion),
    targetMajor: parsedTarget ? parsedTarget[0] : null,
  };
}

function parseDependabotBumpFactLine(line: string): DepReviewBumpFact[] {
  const text = line.replace(CONVENTIONAL_TITLE_PREFIX_RE, "").trim();
  const patterns = [
    new RegExp(String.raw`^Updates\s+\`([^\`]+)\`\s+from\s+${DEPENDENCY_VERSION}\s+to\s+${DEPENDENCY_VERSION}`, "i"),
    new RegExp(String.raw`^Bumps\s+\[([^\]]+)\]\([^)]+\)\s+from\s+${DEPENDENCY_VERSION}\s+to\s+${DEPENDENCY_VERSION}`, "i"),
    new RegExp(String.raw`^Bumps?\s+\`([^\`]+)\`\s+from\s+${DEPENDENCY_VERSION}\s+to\s+${DEPENDENCY_VERSION}`, "i"),
    new RegExp(String.raw`^Bumps?\s+([^\s,]+)\s+from\s+${DEPENDENCY_VERSION}\s+to\s+${DEPENDENCY_VERSION}`, "i"),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return [dependencyBumpFact(m[1], m[2], m[3])];
  }
  return [];
}

/**
 * Dependency/version facts parsed only from Dependabot's own summary surfaces: the PR title and
 * anchored body summary lines. These facts are stricter than {@link overallSemverLevel}: a
 * parseable version pair without a dependency identity is not enough to dedupe migration work.
 */
export function parseDependabotBumpFacts(title: string, body: string): DepReviewBumpFact[] {
  const seen = new Set<string>();
  const facts: DepReviewBumpFact[] = [];
  for (const line of [title, ...body.split("\n").filter((l) => DEPENDABOT_SUMMARY_LINE_RE.test(l))]) {
    for (const fact of parseDependabotBumpFactLine(line)) {
      const key = `${fact.dependency}\0${fact.fromVersion}\0${fact.toVersion}`;
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push(fact);
    }
  }
  return facts.filter((f) => !facts.some((g) => g !== f && g.fromVersion === f.fromVersion && g.toVersion === f.toVersion &&
    !g.dependency.includes(ELIDED_SEGMENT) && elidedDependencyMatches(f.dependency, g.dependency)));
}

const ELIDED_SEGMENT = "/…/";

function elidedDependencyMatches(elided: string, full: string): boolean {
  const at = elided.indexOf(ELIDED_SEGMENT);
  if (at < 0) return false;
  const head = elided.slice(0, at + 1), tail = elided.slice(at + ELIDED_SEGMENT.length - 1);
  return full.length > head.length + tail.length && full.startsWith(head) && full.endsWith(tail);
}

export type DependabotTitleFit =
  | { kind: "fits" }
  | { kind: "fitted"; title: string }
  | { kind: "unfittable"; reason: string };

// W1-T17104: a Docker tag's suffix has several segments (`24.24.0-bookworm-slim`); the first branch is WHOLE_VERSION_TOKEN's.
const VERSION_TEXT = String.raw`v?\d+(?:\.\d+){1,3}(?:[-+](?:[0-9A-Za-z][0-9A-Za-z._+-]*|[\w.]*))?`;
export const SINGLE_BUMP_RE = new RegExp(String.raw`^(bump)\s+([^\s,]+)\s+from\s+(${VERSION_TEXT})\s+to\s+(${VERSION_TEXT})`, "i");
/** W1-T17104: the docker lane's digest-only refresh, "Bump node from `dc26ae9` to `873f586`", with SINGLE_BUMP_RE's groups. */
export const DIGEST_BUMP_RE = /^(bump)\s+([^\s,]+)\s+from\s+(`[0-9a-f]{7,64}`)\s+to\s+(`[0-9a-f]{7,64}`)/i;
export const GROUP_BUMP_RE = /^(bump)\s+the\s+([\w./-]+)\s+group/i;
export const TITLE_CLAUSE_RE = /\s+(in the [\w./-]+ group|across \d+ director(?:y|ies)|in \/\S*|with \d+ updates?)/y;

export function overHeaderLimit(title: string): boolean {
  return checkCommitMessage(title).some((v) => v.rule === "header-max-length");
}

function titleClauses(tail: string): string[] | undefined {
  const clauses: string[] = [];
  TITLE_CLAUSE_RE.lastIndex = 0;
  while (TITLE_CLAUSE_RE.lastIndex < tail.length) {
    const m = TITLE_CLAUSE_RE.exec(tail);
    if (!m) return undefined;
    clauses.push(m[1]);
  }
  return clauses;
}

export function fitDependabotTitle(title: string, body: string): DependabotTitleFit {
  const violations = checkCommitMessage(title);
  const needsShortening = violations.some((violation) => violation.rule === "header-max-length");
  const needsLowerCase = violations.some((violation) => violation.rule === "subject-case");
  if (!needsShortening && !needsLowerCase) return { kind: "fits" };

  const prefix = CONVENTIONAL_TITLE_PREFIX_RE.exec(title)?.[0] ?? "";
  const facts = (t: string) => JSON.stringify(parseDependabotBumpFacts(t, body));
  const keepsFacts = (t: string) => facts(t) === facts(title) && overallSemverLevel(t, body) === overallSemverLevel(title, body);
  const acceptFittedTitle = (candidate: string): DependabotTitleFit => {
    if (checkCommitMessage(candidate).some((violation) => violation.rule === "subject-case")) {
      return { kind: "unfittable", reason: "the fitted title still violates subject-case" };
    }
    return { kind: "fitted", title: candidate };
  };
  let normalizedTitle = title;
  if (needsLowerCase) {
    // Every bump grammar this fitter accepts below — a single bump, a digest bump, a group bump, or an
    // action SHA-pin bump — is lower-case-fittable; anything else keeps its own unfittable reason.
    const subject = title.slice(prefix.length).trimStart();
    if (!SINGLE_BUMP_RE.test(subject) && !DIGEST_BUMP_RE.test(subject) && !GROUP_BUMP_RE.test(subject) && !actionShaPinSummary(subject)) {
      return { kind: "unfittable", reason: "the sentence-case subject is not Dependabot's bump grammar" };
    }
    const verbAt = title.length - subject.length;
    const verb = /^[A-Za-z]+/.exec(subject)![0];
    normalizedTitle = title.slice(0, verbAt) + verb.toLowerCase() + title.slice(verbAt + verb.length);
    if (!needsShortening) {
      if (!keepsFacts(normalizedTitle)) {
        return { kind: "unfittable", reason: "a fitted title would change the bump facts the lane reads" };
      }
      return acceptFittedTitle(normalizedTitle);
    }
  }
  const pin = actionShaPinSummary(normalizedTitle);
  if (pin) {
    // The body retains both full pins. A display abbreviation must never replace the
    // only exact identity evidence consumed by isActionShaPinOnlyProposal.
    const retained = body.split("\n").filter((line) => DEPENDABOT_SUMMARY_LINE_RE.test(line))
      .some((line) => {
        const summary = actionShaPinSummary(line);
        return summary?.action === pin.action && summary.fromSha === pin.fromSha && summary.toSha === pin.toSha;
      });
    if (!retained) return { kind: "unfittable", reason: "the body does not retain the action and both full SHA pins" };
    const fitted = `${prefix}bump ${pin.action} to ${pin.toSha.slice(0, 12)}`;
    if (overHeaderLimit(fitted)) return { kind: "unfittable", reason: "the action identity alone exceeds the title limit" };
    return acceptFittedTitle(fitted);
  }
  const rest = normalizedTitle.slice(prefix.length).replace(/\s+/g, " ").trim();
  const single = SINGLE_BUMP_RE.exec(rest) ?? DIGEST_BUMP_RE.exec(rest), group = single ? null : GROUP_BUMP_RE.exec(rest);
  const clauses = single ?? group ? titleClauses(rest.slice((single ?? group)![0].length)) : undefined;
  if (clauses === undefined) return { kind: "unfittable", reason: "the title is not Dependabot's bump grammar" };
  let dependency = single?.[2] ?? "";
  const build = () => prefix + (single ? `${single[1]} ${dependency} from ${single[3]} to ${single[4]}` : `${group![1]} the ${group![2]} group`) +
    clauses.map((c) => ` ${c}`).join("");
  const drop = (re: RegExp) => () => { const i = clauses.findIndex((c) => re.test(c)); if (i >= 0) clauses.splice(i, 1); };
  const elide = () => {
    const segments = dependency.split("/");
    if (segments.length > 3) dependency = [segments[0], segments[1], "…", segments[segments.length - 1]].join("/");
  };
  let fitted = build();
  for (const step of [drop(/^across /), drop(/ group$/), elide, drop(/^in \//)]) {
    if (!overHeaderLimit(fitted)) break;
    step();
    fitted = build();
  }
  if (overHeaderLimit(fitted)) {
    return { kind: "unfittable", reason: `the dependency and versions alone exceed ${CONVENTIONAL_LIMITS.headerMaxLength} characters` };
  }
  if (!keepsFacts(fitted)) {
    return { kind: "unfittable", reason: "a fitted title would change the bump facts the lane reads" };
  }
  return acceptFittedTitle(fitted);
}

export type DependabotRetitleOutcome = "fits" | "retitled" | "failed" | "refused";

export function retitleHoldsForRerun(workflowTexts: readonly string[]): boolean {
  return workflowTexts.some((text) => {
    const workflow = parse(text);
    return ["pull_request", "pull_request_target"].some((event) => {
      const types = workflow?.on?.[event]?.types;
      return Array.isArray(types) && types.includes("edited");
    });
  });
}

export async function reconcileDependabotTitleForReview(
  args: Parameters<typeof reconcileDependabotTitle>[0], workflowRoot: string,
): Promise<{ outcome: DependabotRetitleOutcome; hold: boolean; title: string }> {
  let title = args.title;
  const outcome = await reconcileDependabotTitle({ ...args, retitle: async (fitted) => {
    await args.retitle(fitted);
    title = fitted;
  } });
  let hold = outcome === "failed";
  if (outcome === "retitled") {
    const directory = join(workflowRoot, ".github", "workflows");
    try {
      const texts = readdirSync(directory).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
        .map((name) => readFileSync(join(directory, name), "utf8"));
      hold = retitleHoldsForRerun(texts);
    } catch (error) {
      hold = true;
      args.log("dep-review.retitle_failed", { pr_number: args.prNumber, head_sha: args.headSha,
        phase: "workflow-read", path: directory, reason: String(error) });
    }
  }
  return { outcome, hold, title };
}

/** The light pass pays for a dependency head's first decision only; later decisions stay on the full sweep. */
export function lightPassActionable(
  disposition: string,
  pr: { prNumber: number; headSha: string; isDependabot?: boolean; autoMergeArmed?: boolean; reviewState: string },
  rows: readonly Readonly<Record<string, unknown>>[],
): boolean {
  return disposition === "dep-review" && pr.isDependabot === true && pr.autoMergeArmed === true &&
    pr.reviewState === "none" && !rows.some((row) => row.step === "dep-review.decided" &&
      row.task_id === `dep-review-PR${pr.prNumber}` && row.head_sha === pr.headSha);
}

export async function reconcileDependabotTitle(args: {
  statePath: string;
  prNumber: number;
  headSha: string;
  title: string;
  body: string;
  retitle: (title: string) => Promise<void>;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<DependabotRetitleOutcome> {
  const fit = fitDependabotTitle(args.title, args.body);
  if (fit.kind === "fits") return "fits";
  const at = { pr_number: args.prNumber, head_sha: args.headSha, old_title: args.title };
  if (fit.kind === "unfittable") {
    const state = readRefreshState(args.statePath, args.headSha) as DepReviewHoldState & { retitleRefused?: { headSha?: unknown; title?: unknown } };
    if (state.retitleRefused?.headSha === args.headSha && state.retitleRefused.title === args.title) return "refused";
    state.retitleRefused = { headSha: args.headSha, title: args.title };
    writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
    args.log("dep-review.retitle_refused", { ...at, reason: fit.reason });
    return "refused";
  }
  try {
    await args.retitle(fit.title);
  } catch (error) {
    args.log("dep-review.retitle_failed", { ...at, candidate: fit.title, error: String((error as Error)?.message ?? error) });
    return "failed";
  }
  args.log("dep-review.retitled", { ...at, new_title: fit.title });
  return "retitled";
}

export function majorMigrationBumps(title: string, body: string): DepReviewBumpFact[] {
  return parseDependabotBumpFacts(title, body).filter((b) => b.level === "major" && b.targetMajor !== null);
}

export function depReviewMigrationSubmissionKey(owner: string, repo: string, bumps: DepReviewBumpFact[]): string {
  const targets = bumps
    .map((b) => `${b.dependency.trim().toLowerCase()}@${b.targetMajor}`)
    .sort()
    .join(",");
  return `dep-review:migration:${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}:${targets}`;
}

export const DEPENDABOT_IGNORE_MAJOR_COMMAND = "@dependabot ignore this major version";

export function renderDepReviewMigrationFeedback(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  bumps: DepReviewBumpFact[];
  redChecks: string[];
}): string {
  return [
    `Migrate dependency major proposed by Dependabot PR #${args.prNumber}: ${args.title}`,
    "",
    "Dependabot proposed a parseable semver-major dependency update. rmd must migrate the",
    "runtime, manifests, source, and tests together on an owned task branch instead of holding",
    "the bot PR open or editing Dependabot's branch.",
    "",
    `PR: ${args.prUrl}`,
    `Major target(s): ${args.bumps.map((b) => `${b.dependency} ${b.fromVersion} -> ${b.toVersion}`).join(", ")}`,
    `Red checks observed on the proposal: ${args.redChecks.length > 0 ? args.redChecks.join(", ") : "none"}`,
    "",
    "Dependabot proposal body:",
    "",
    args.body.trim().length > 0 ? args.body.trim() : "(empty body)",
  ].join("\n");
}

/**
/**
 * Parse version bumps ONLY from Dependabot's own summary lines, never from embedded release-notes prose
 * (the 2026-07-22 #533 false-major: checkout 7.0.0→7.0.1 classified MAJOR because its own changelog quotes
 * "docker/login-action from 3.3.0 to 4.2.0"; #534 and PR #81 had the same signature). A mid-prose `from X to Y`
 * is somebody ELSE'S bump.
 */
export function parseAnchoredVersionBumps(text: string): SemverLevel[] {
  return text
    .split("\n")
    .filter((line) => DEPENDABOT_SUMMARY_LINE_RE.test(line))
    .flatMap((line) => parseVersionBumps(line));
}

/**
 * The PR's overall semver level across its title + body: the WORST (highest-risk)
 * constituent bump wins — major beats unknown beats minor beats patch. A grouped
 * PR with even ONE major constituent classifies the WHOLE PR as major (fail
 * closed; Standing rules 2/4 — never split the difference on a mixed-risk
 * group). No parseable bump anywhere is `unknown`, which still reaches manual
 * escalation in {@link decideDepReview}.
 *
 * The TITLE is parsed whole (a one-line Dependabot-authored string); the BODY is
 * parsed via {@link parseAnchoredVersionBumps} only — its non-summary lines are
 * quoted third-party changelogs and must never classify THIS PR's risk.
 */
export function overallSemverLevel(title: string, body: string): SemverLevel {
  const bumps = [...parseVersionBumps(title), ...parseAnchoredVersionBumps(body)];
  if (bumps.length === 0) return "unknown";
  if (bumps.includes("major")) return "major";
  if (bumps.includes("unknown")) return "unknown";
  if (bumps.includes("minor")) return "minor";
  return "patch";
}

// ── Diff confinement: manifest/lockfile allowlist ───────────────────────

/**
 * Files a genuine dependency bump may touch: this repo's configured ecosystems
 * (npm root manifest/lockfile; github-actions workflow files, which carry the
 * pinned SHA + version comment the actions-ecosystem bump edits in place — design
 * note "the grouped-actions workflow files per the fleet grouping") plus common
 * lockfiles for ecosystems this lane may later cover. A diff touching anything
 * else is not a dependency bump — it is source change riding along with one.
 */
const MANIFEST_PATTERNS: RegExp[] = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^npm-shrinkwrap\.json$/,
  /^yarn\.lock$/,
  /^pnpm-lock\.yaml$/,
  /^Gemfile$/,
  /^Gemfile\.lock$/,
  /^go\.mod$/,
  /^go\.sum$/,
  /^Cargo\.toml$/,
  /^Cargo\.lock$/,
  /^requirements(-[\w.]+)?\.txt$/,
  /^\.github\/workflows\/[^/]+\.ya?ml$/,
];

/**
 * The repository's own declaration of which NESTED manifests are real: the root `package.json`'s
 * `workspaces` globs. Reading it is why this predicate needs no hand-maintained directory list and
 * cannot go stale when a workspace is added or removed — the build notices first.
 *
 * `undefined` when the root manifest cannot be read or declares none. Both mean the same thing to
 * {@link isManifestPath}: ROOT PATHS ONLY, which is this lane's behaviour before W1-T3707 and the
 * safe direction when the declaration is unavailable.
 */
export function declaredWorkspaceGlobs(readRootManifest: () => string): string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRootManifest());
  } catch (error) {
    // W1-T3707: bind and record the failure instead of erasing it into the same `undefined` an
    // honest "no workspaces declared" root manifest also returns — both degrade to the safe
    // ROOT-ONLY direction (see the doc comment above), but only this one is a defect worth a
    // diagnosing reader's attention, so it is not silenced.
    console.error(
      `dep-review: root manifest unreadable or not valid JSON (${String((error as Error)?.message ?? error)}) — degrading to root-only manifest matching`,
    );
    return undefined;
  }
  const ws = (parsed as { workspaces?: unknown } | null)?.workspaces;
  const globs = Array.isArray(ws) ? ws : Array.isArray((ws as { packages?: unknown })?.packages) ? (ws as { packages: unknown[] }).packages : undefined;
  if (globs === undefined) return undefined;
  const out = globs.filter((g): g is string => typeof g === "string" && g.length > 0);
  return out.length > 0 ? out : undefined;
}

/** Does `dir` sit inside one of the declared workspace globs? Only the `<prefix>/*` and plain
 *  `<dir>` forms npm actually supports are honoured — a glob this does not understand matches
 *  nothing rather than everything, because the failure that matters here is admitting too much. */
function dirIsDeclaredWorkspace(dir: string, globs: readonly string[]): boolean {
  return globs.some((g) => {
    if (g.endsWith("/*")) return dir.startsWith(g.slice(0, -1)) && !dir.slice(g.length - 1).includes("/");
    return dir === g;
  });
}

/**
 * Is `path` a dependency manifest? ONE predicate, shared by this lane and
 * `scripts/head-identity-gate.mjs` — W1-T3707: they used to keep separate lists that disagreed,
 * dep-review refusing `apps/dashboard/package.json` (root-anchored) while the gate admitted
 * `test/fixtures/onboard/repo/package.json` (basename). Each was wrong in the opposite direction.
 *
 * A ROOT path matches the patterns directly. A NESTED npm manifest matches only when its directory
 * is a DECLARED workspace, which is what separates a real workspace from a fixture. Everything
 * else — including a nested manifest with no workspaces declared — is refused.
 */
export function isManifestPath(path: string, readRootManifest?: () => string): boolean {
  if (MANIFEST_PATTERNS.some((re) => re.test(path))) return true;
  const slash = path.lastIndexOf("/");
  if (slash < 0) return false;
  const base = path.slice(slash + 1);
  if (base !== "package.json" && base !== "package-lock.json") return false;
  if (readRootManifest === undefined) return false;
  const globs = declaredWorkspaceGlobs(readRootManifest);
  if (globs === undefined) return false;
  return dirIsDeclaredWorkspace(path.slice(0, slash), globs);
}

/** Dependency declarations outside the npm-workspace manifest predicate. The deploy image is a
 * separately packaged surface: Dependabot edits its package manifests directly, and a Node image
 * bump edits the Dockerfile's `FROM` declaration, which W1-T6064 syncs into `.nvmrc`. Keep these
 * paths explicit rather than widening workspace matching (which would admit fixtures). */
const DEPLOY_DEPENDENCY_DECLARATIONS = new Set([
  "deploy/package.json",
  "deploy/package-lock.json",
  "deploy/Dockerfile",
  ".nvmrc",
]);

/** Is `path` safe for a dependency-only PR, using the repository's real root workspace declaration? */
export function isDependencyDeclarationPath(
  path: string,
  readRootManifest: () => string = () => readFileSync("package.json", "utf8"),
): boolean {
  return DEPLOY_DEPENDENCY_DECLARATIONS.has(path) || isManifestPath(path, readRootManifest);
}

/**
 * Changed file paths out of a unified diff, deduped. A plain modification shows
 * up as a `+++ b/<path>` header; a DELETION shows `+++ /dev/null` with the real
 * path only on `--- a/<path>`; a pure RENAME (no content change) carries neither
 * `+++`/`---` line at all, only `rename from <path>` / `rename to <path>` — all
 * three forms are captured so a rename/delete of a source file cannot slip past
 * {@link offendingFiles} unnoticed.
 */
export function changedFilesInDiff(diff: string): string[] {
  const files = new Set<string>();
  for (const m of diff.matchAll(/^\+\+\+ b\/(\S+)/gm)) files.add(m[1]);
  for (const m of diff.matchAll(/^--- a\/(\S+)/gm)) files.add(m[1]);
  for (const m of diff.matchAll(/^rename (?:from|to) (\S+)/gm)) files.add(m[1]);
  // W1-T12369: a binary or mode-only change carries only its `diff --git` header.
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) files.add(m[1]).add(m[2]);
  return [...files];
}

/** W1-T6258 — the I/O a node-pin sync needs; the pass decides, the caller reads and pushes. */
export interface NodePinSyncIo {
  /** `git show <sha>:<path>` on the PR head, or undefined when the file cannot be read. */
  readAtHead(headSha: string, path: string): string | undefined;
  /** Commit `.nvmrc` = `nvmrc` on the PR head ref and push it; returns the pushed sha. */
  commitAndPush(input: { headRef: string; headSha: string; nvmrc: string; subject: string }): string;
}

export type NodePinSyncOutcome =
  | { kind: "skipped" }
  | { kind: "in-sync"; pinned: string }
  | { kind: "synced"; from: string; to: string; pushedSha: string }
  | { kind: "refused"; reason: "major" | "unreadable" | "push-failed"; detail: string };

/**
 * W1-T6258 — a Dependabot `deploy/Dockerfile` bump edits `FROM` only, so `.nvmrc` drifts and the
 * exact-pin image tests go red. When the diff touches the Dockerfile, plan the pin on the PR head's
 * own Dockerfile and `.nvmrc`; a within-major drift is committed once on the head ref. A synced head
 * plans `in-sync`, so a second pass pushes nothing. A major or unreadable pin is reported, never synced.
 */
export function syncNodePinForImageBump(
  diff: string,
  head: { sha: string; ref: string | undefined },
  io: NodePinSyncIo,
): NodePinSyncOutcome {
  if (!changedFilesInDiff(diff).includes("deploy/Dockerfile")) return { kind: "skipped" };
  const dockerfile = io.readAtHead(head.sha, "deploy/Dockerfile");
  const nvmrc = io.readAtHead(head.sha, ".nvmrc");
  if (dockerfile === undefined || nvmrc === undefined || head.ref === undefined) {
    return { kind: "refused", reason: "unreadable", detail: "deploy/Dockerfile, .nvmrc or the head ref could not be read" };
  }
  const plan = planNodePin(dockerfile, nvmrc) as { action: string; image?: string; pinned: string };
  if (plan.action === "in-sync") return { kind: "in-sync", pinned: plan.pinned };
  if (plan.action === "major") {
    return { kind: "refused", reason: "major", detail: `the image moves Node ${plan.pinned} -> ${plan.image}, a major` };
  }
  if (plan.action !== "rewrite" || plan.image === undefined) {
    return { kind: "refused", reason: "unreadable", detail: "deploy/Dockerfile must carry exactly one `FROM node:<x.y.z>-` line" };
  }
  try {
    const pushedSha = io.commitAndPush({
      headRef: head.ref,
      headSha: head.sha,
      nvmrc: `${plan.image}\n`,
      subject: `chore(deps): .nvmrc follows the image's Node ${plan.image}`,
    });
    return { kind: "synced", from: plan.pinned, to: plan.image, pushedSha };
  } catch (error) {
    return { kind: "refused", reason: "push-failed", detail: String((error as Error)?.message ?? error) };
  }
}

export const ACTION_SHA_PIN_CHANGE_RE = /^([+-])\s*uses:\s*([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)@([a-f0-9]{40})\s+#\s*(v\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?)\s*$/i;
const ACTION_SHA_SUMMARY = String.raw`([a-f0-9]{40})\s+to\s+([a-f0-9]{40})`;

interface ActionShaPinTransition {
  action: string;
  fromSha: string;
  toSha: string;
  release: string;
}

function actionShaPinTransitions(diff: string): ActionShaPinTransition[] | undefined {
  const files = changedFilesInDiff(diff);
  if (files.length === 0 || files.some((file) => !/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(file))) return undefined;

  let changedRun: string[] = [];
  let valid = true;
  const transitions: ActionShaPinTransition[] = [];
  const flush = () => {
    if (changedRun.length === 0) return;
    const removed = changedRun.filter((line) => line.startsWith("-"));
    const added = changedRun.filter((line) => line.startsWith("+"));
    if (removed.length === 0 || removed.length !== added.length) {
      valid = false;
      changedRun = [];
      return;
    }
    for (let i = 0; i < removed.length; i++) {
      const before = ACTION_SHA_PIN_CHANGE_RE.exec(removed[i]);
      const after = ACTION_SHA_PIN_CHANGE_RE.exec(added[i]);
      if (
        !before || !after || before[2] !== after[2] || before[4] !== after[4] ||
        before[3].toLowerCase() === after[3].toLowerCase()
      ) {
        valid = false;
        continue;
      }
      transitions.push({ action: before[2], fromSha: before[3], toSha: after[3], release: before[4] });
    }
    changedRun = [];
  };

  for (const line of diff.split("\n")) {
    if (
      line.startsWith("diff --git ") || line.startsWith("index ") || line.startsWith("@@") ||
      line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode ") ||
      line.startsWith("deleted file mode ") || line.startsWith("rename from ") || line.startsWith("rename to ")
    ) {
      flush();
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("+") || line.startsWith("-")) changedRun.push(line);
    else flush();
  }
  flush();
  return valid && transitions.length > 0 ? transitions : undefined;
}

function actionShaPinSummary(line: string): Omit<ActionShaPinTransition, "release"> | undefined {
  const text = line.replace(CONVENTIONAL_TITLE_PREFIX_RE, "").trim();
  const patterns = [
    new RegExp(String.raw`^Bumps?\s+\[([^\]]+)\]\([^)]+\)\s+from\s+${ACTION_SHA_SUMMARY}\b`, "i"),
    new RegExp(String.raw`^Updates\s+\x60([^\x60]+)\x60\s+from\s+${ACTION_SHA_SUMMARY}\b`, "i"),
    new RegExp(String.raw`^Bumps?\s+\x60([^\x60]+)\x60\s+from\s+${ACTION_SHA_SUMMARY}\b`, "i"),
    new RegExp(String.raw`^Bumps?\s+([^\s,]+)\s+from\s+${ACTION_SHA_SUMMARY}\b`, "i"),
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return { action: match[1].trim(), fromSha: match[2], toSha: match[3] };
  }
  return undefined;
}

/**
 * True only when a unified diff changes one or more GitHub Actions refs from one full SHA to
 * another while keeping the exact action identity and trailing release-version annotation fixed.
 * Every changed content line must be one side of such a replacement; the Dependabot summary must
 * also name the exact action and old/new SHAs. A claim alone cannot turn an unknown update into a pass.
 */
export function isActionShaPinOnlyDiff(diff: string): boolean {
  return actionShaPinTransitions(diff) !== undefined;
}

/** The Dependabot summary must name and hash-match every action transition in the diff. */
export function isActionShaPinOnlyProposal(title: string, body: string, diff: string): boolean {
  const changes = actionShaPinTransitions(diff);
  if (!changes) return false;
  const changeKeys = new Set(changes.map((change) => `${change.action.toLowerCase()}\0${change.fromSha.toLowerCase()}\0${change.toSha.toLowerCase()}`));
  const summaries = [title, ...body.split("\n").filter((line) => DEPENDABOT_SUMMARY_LINE_RE.test(line))]
    .flatMap((line) => actionShaPinSummary(line) ?? [])
    .map((summary) => `${summary.action.toLowerCase()}\0${summary.fromSha.toLowerCase()}\0${summary.toSha.toLowerCase()}`);
  const summaryKeys = new Set(summaries);
  return changeKeys.size === summaryKeys.size && [...changeKeys].every((key) => summaryKeys.has(key));
}

/** Changed files that fall OUTSIDE the manifest/lockfile allowlist. `[]` ⇒ confined. */
export function offendingFiles(
  diff: string,
  readRootManifest: () => string = () => readFileSync("package.json", "utf8"),
): string[] {
  return changedFilesInDiff(diff).filter((f) => !isDependencyDeclarationPath(f, readRootManifest));
}

/** W1-T12369 — a version or SHA the bump itself moves, old value to new value. */
export interface DepReviewPinPair { dependency: string; from: string; to: string }
/** W1-T12369 — a test file whose every changed line moves only {@link DepReviewPinPair}s. */
export interface DepReviewAcceptedPinFile { file: string; pins: DepReviewPinPair[] }

const isFullSha = (text: string) => /^[a-f0-9]{40}$/i.test(text);
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function diffSections(diff: string): string[] {
  return diff.split(/^(?=diff --git )/m).filter((section) => section.startsWith("diff --git "));
}

function changedRuns(section: string): { runs: string[][]; plain: boolean } {
  const runs: string[][] = [];
  let run: string[] = [], plain = true, inHunk = false;
  const flush = () => { if (run.length > 0) runs.push(run); run = []; };
  for (const line of section.split("\n")) {
    if (line.startsWith("@@")) { flush(); inHunk = true; continue; }
    if (!inHunk) {
      if (!(line === "" || /^(diff --git |index |--- a\/|\+\+\+ b\/)/.test(line))) plain = false;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("+") || line.startsWith("-")) run.push(line);
    else flush();
  }
  flush();
  return { runs, plain };
}

// W1-T18386: Docker republishes a tag with system fixes, and Dependabot then moves only the digest. No version is in it.
// The tag must hold a full version: a moving tag (`node:24-slim`, `latest`) can hide a version change.
export const FROM_DIGEST_RE = /^[+-](FROM\s+(?:--platform=\S+\s+)?)([^\s:@]+(?::\d+\/[^\s:@]+)?):(v?\d+\.\d+\.\d+(?:[.-][\w.-]+)?)@sha256:([0-9a-f]{64})((?:\s+AS\s+\S+)?)\s*$/i;
export const DIGEST_SUMMARY_RE = /^(?:Bumps?|Updates)\s+(?:\[([^\]]+)\]\([^)]+\)|`([^`]+)`|([^\s,`[]+))\s+from\s+`([0-9a-f]{7,64})`\s+to\s+`([0-9a-f]{7,64})`/i;

/**
 * True only when every changed line of the diff is a Dockerfile `FROM` line that keeps its image and full-version tag and moves only
 * the sha256 digest, and Dependabot's own summary names exactly those images with the start of both digests.
 */
export function isImageDigestOnlyProposal(title: string, body: string, diff: string): boolean {
  const moves: Array<{ image: string; from: string; to: string }> = [];
  const sections = diffSections(diff);
  for (const section of sections) {
    const files = changedFilesInDiff(section);
    if (files.length !== 1 || !/(?:^|\/)Dockerfile(?:\.[\w-]+)?$/.test(files[0])) return false;
    const { runs, plain } = changedRuns(section);
    if (!plain || runs.length === 0) return false;
    for (const run of runs) {
      const removed = run.filter((line) => line.startsWith("-")), added = run.filter((line) => line.startsWith("+"));
      if (removed.length !== added.length) return false;
      for (const [i, line] of removed.entries()) {
        const before = FROM_DIGEST_RE.exec(line), after = FROM_DIGEST_RE.exec(added[i]);
        if (!before || !after || [1, 2, 3, 5].some((part) => before[part] !== after[part])) return false;
        moves.push({ image: before[2], from: before[4].toLowerCase(), to: after[4].toLowerCase() });
      }
    }
  }
  const named = [title, ...body.split("\n").filter((line) => DEPENDABOT_SUMMARY_LINE_RE.test(line))].flatMap((line) => {
    const m = DIGEST_SUMMARY_RE.exec(line.replace(CONVENTIONAL_TITLE_PREFIX_RE, "").trim());
    return m ? [{ image: m[1] ?? m[2] ?? m[3], from: m[4].toLowerCase(), to: m[5].toLowerCase() }] : [];
  });
  const matches = (move: (typeof moves)[number], name: (typeof named)[number]) =>
    move.image === name.image && move.from !== move.to && move.from.startsWith(name.from) && move.to.startsWith(name.to);
  return moves.length > 0 && moves.every((move) => named.some((name) => matches(move, name))) &&
    named.every((name) => moves.some((move) => matches(move, name)));
}

function bumpPinPairs(title: string, body: string, diff: string): DepReviewPinPair[] {
  const pairs = new Map<string, DepReviewPinPair>();
  const add = (dependency: string, from: string, to: string) => {
    if (from && to && from !== to) pairs.set(`${dependency}\0${from}\0${to}`, { dependency, from, to });
  };
  for (const section of diffSections(diff)) {
    const files = changedFilesInDiff(section);
    if (files.length !== 1 || !/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(files[0])) continue;
    for (const run of changedRuns(section).runs) {
      const removed = run.filter((line) => line.startsWith("-")), added = run.filter((line) => line.startsWith("+"));
      if (removed.length !== added.length) continue;
      removed.forEach((line, i) => {
        const before = ACTION_SHA_PIN_CHANGE_RE.exec(line), after = ACTION_SHA_PIN_CHANGE_RE.exec(added[i]);
        if (!before || !after || before[2] !== after[2]) return;
        add(before[2], before[3], after[3]);
        add(before[2], before[4].replace(/^v/i, ""), after[4].replace(/^v/i, ""));
      });
    }
  }
  for (const fact of parseDependabotBumpFacts(title, body)) {
    add(fact.dependency, fact.fromVersion.replace(/^v/i, ""), fact.toVersion.replace(/^v/i, ""));
  }
  return [...pairs.values()];
}

/** The pins that turn `removed` into exactly `added`; undefined when any other text changes. */
function pinOnlyLineChange(removed: string, added: string, pins: readonly DepReviewPinPair[]): DepReviewPinPair[] | undefined {
  const text = removed.slice(1);
  const usable = pins.filter((pin) => isFullSha(pin.from) || text.includes(pin.dependency));
  if (usable.length === 0) return undefined;
  const pattern = new RegExp([...new Set(usable.map((pin) => pin.from))].sort((a, b) => b.length - a.length)
    .map((from) => isFullSha(from)
      ? String.raw`(?<![0-9a-fA-F])${escapeRegExp(from)}(?![0-9a-fA-F])`
      : String.raw`(?<![0-9A-Za-z.+_-])v?${escapeRegExp(from)}(?![0-9A-Za-z.+_-])`)
    .join("|"), "g");
  const used = new Map<string, DepReviewPinPair>();
  let ambiguous = false;
  const moved = text.replace(pattern, (match) => {
    const from = isFullSha(match) ? match : match.replace(/^v/i, "");
    const candidates = usable.filter((pin) => pin.from === from);
    if (new Set(candidates.map((pin) => pin.to)).size !== 1) { ambiguous = true; return match; }
    const named = candidates.filter((pin) => text.includes(pin.dependency));
    for (const pin of named.length > 0 ? named : candidates.slice(0, 1)) used.set(`${pin.dependency}\0${pin.from}\0${pin.to}`, pin);
    return `${match.slice(0, match.length - from.length)}${candidates[0].to}`;
  });
  return !ambiguous && used.size > 0 && moved === added.slice(1) ? [...used.values()] : undefined;
}

/**
 * W1-T12369 — test files among `offending` whose only change is a pin the bump itself moves.
 * #17928: test/semgrep-native-install.test.ts asserts the upload-sarif SHA, so every bump of
 * that action needs the same one-line test edit, which the allowlist alone refuses.
 */
export function acceptedTestPinFiles(title: string, body: string, diff: string, offending: readonly string[]): DepReviewAcceptedPinFile[] {
  const pins = bumpPinPairs(title, body, diff);
  if (pins.length === 0) return [];
  const sections = diffSections(diff).map((section) => ({ section, files: changedFilesInDiff(section) }));
  const out: DepReviewAcceptedPinFile[] = [];
  for (const file of offending) {
    const own = sections.filter((s) => s.files.includes(file));
    if (!file.startsWith("test/") || own.length !== 1 || own[0].files.length !== 1) continue;
    const { runs, plain } = changedRuns(own[0].section);
    if (!plain || runs.length === 0) continue;
    const matched = new Map<string, DepReviewPinPair>();
    const allPins = runs.every((run) => {
      const removed = run.filter((line) => line.startsWith("-")), added = run.filter((line) => line.startsWith("+"));
      return removed.length > 0 && removed.length === added.length && removed.every((line, i) => {
        const used = pinOnlyLineChange(line, added[i], pins);
        for (const pin of used ?? []) matched.set(`${pin.dependency}\0${pin.from}\0${pin.to}`, pin);
        return used !== undefined;
      });
    });
    if (allPins) out.push({ file, pins: [...matched.values()] });
  }
  return out;
}

// ── Required-check gate ──────────────────────────────────────────────────

export interface DepReviewCheck {
  name?: string;
  context?: string;
  status?: string;
  /** A CheckRun's terminal result (Actions-based checks: ci-gate, CodeQL, OSV, …). */
  conclusion?: string;
  /** A legacy commit-STATUS's terminal result — this is the shape `remudero-review`
   * itself is posted in (lib/review.ts's postReviewStatus → the Statuses API), so a
   * re-run of this lane against a PR that already carries one must read this field,
   * not just `conclusion`. */
  state?: string;
  /** A commit STATUS's one-line verdict, which the PR view's StatusContext carries (for example
   *  security-merge-policy's `blocked: <reason>`). A CheckRun has none. */
  description?: string;
  /** W1-T16242: the advisory ids a red dependency scan's failure annotations name, read for the selected head only. */
  introducedAdvisories?: readonly string[];
}

/** W1-T16242: a check run whose name carries the `osv` token, such as `Dependency scan / osv-scan`. */
export const DEPENDENCY_SCAN_CHECK = /(^|[^a-z])osv([^a-z]|$)/i;

const ADVISORY_ID_PATTERNS: readonly RegExp[] = [
  /osv\.dev\/(?:vulnerability\/)?([A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+)/gi,
  /\b(GHSA(?:-[a-z0-9]{4}){3})\b/gi,
  /\b(CVE-\d{4}-\d{4,})\b/gi,
];

function normalizeAdvisoryId(id: string): string {
  const cut = id.indexOf("-");
  const prefix = id.slice(0, cut).toUpperCase(), rest = id.slice(cut + 1);
  return `${prefix}-${prefix === "GHSA" ? rest.toLowerCase() : rest.toUpperCase()}`;
}

/** W1-T16242: the advisory ids named by failure-level annotations (message and title), as osv.dev links and bare
 *  GHSA-/CVE- tokens, deduped and sorted. Warning and notice annotations name no new advisory. */
export function introducedAdvisoryIds(annotations: readonly unknown[]): string[] {
  const ids = new Set<string>();
  for (const annotation of annotations) {
    if (annotation === null || typeof annotation !== "object") continue;
    const row = annotation as Record<string, unknown>;
    if (String(row.annotation_level ?? "").toLowerCase() !== "failure") continue;
    for (const text of [row.message, row.title]) {
      if (typeof text !== "string") continue;
      for (const pattern of ADVISORY_ID_PATTERNS) {
        for (const match of text.matchAll(pattern)) ids.add(normalizeAdvisoryId(match[1]));
      }
    }
  }
  return [...ids].sort();
}

export interface DepReviewSelectedHead {
  number: number;
  url: string;
  headSha: string;
  body: string;
}

export type DepReviewChecksObservation =
  | { kind: "observed"; checks: Array<RestRollupEntry & { introducedAdvisories?: readonly string[] }> }
  | { kind: "unknown"; reason: string };

export async function readSelectedDepReviewChecks(
  owner: string, repo: string, selected: DepReviewSelectedHead, read: GhApiFetcher,
): Promise<DepReviewChecksObservation> {
  const target = { ...selected }, slug = `${owner}/${repo}`.toLowerCase();
  const unknown = (reason: string): DepReviewChecksObservation => ({ kind: "unknown", reason });
  const id = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const timestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
  const rows = async (args: string[], key: string, bound?: (body: Record<string, unknown>) => boolean): Promise<Record<string, unknown>[] | undefined> => {
    // GitHub caps a requested REST page at 100 rows. The first declared total bounds
    // this walk; any changing, short or overlapping population remains unknown.
    const pageSize = 100, endpoint = new URL(args[1], "https://api.github.com/");
    endpoint.searchParams.set("per_page", String(pageSize));
    let total: number | undefined;
    const all: Record<string, unknown>[] = [], seen = new Set<unknown>();
    for (let page = 1; total === undefined || all.length < total; page++) {
      endpoint.searchParams.set("page", String(page));
      const body = record(await read([args[0], endpoint.pathname.slice(1) + endpoint.search, ...args.slice(2)]));
      if (!body || !Number.isSafeInteger(body.total_count) || (body.total_count as number) < 0 || (bound && !bound(body))) return undefined;
      total ??= body.total_count as number;
      const list = body[key];
      if (body.total_count !== total || !Array.isArray(list) || list.length !== Math.min(pageSize, total - all.length) ||
          !list.every(row => record(row) !== undefined)) return undefined;
      for (const row of list as Record<string, unknown>[]) {
        if (seen.has(row.id)) return undefined;
        seen.add(row.id);
        all.push(row);
      }
    }
    return all;
  };
  const pull = (value: unknown) => {
    const p = record(value), head = record(p?.head), repository = record(record(p?.base)?.repo);
    if (p === undefined || head === undefined || repository === undefined) return undefined;
    if (!id(p.id) || p.number !== target.number || p.html_url !== target.url || p.state !== "open" || p.merged !== false ||
        head.sha !== target.headSha || (p.body ?? "") !== target.body || !id(repository.id) ||
        typeof repository.full_name !== "string" || repository.full_name.toLowerCase() !== slug) return undefined;
    return { prId: p.id, repoId: repository.id };
  };
  if (!id(target.number) || !/^[a-f0-9]{40}$/.test(target.headSha) ||
      target.url.toLowerCase() !== `https://github.com/${slug}/pull/${target.number}`) return unknown("selected_target_invalid");
  let stage = "selected_pr";
  try {
    const first = pull(await read(singlePrRestArgs(owner, repo, target.number)));
    if (!first) return unknown("selected_target_unavailable_or_changed");
    stage = "check_runs";
    const args = checkRunsRestArgs(owner, repo, target.headSha);
    args[1] += "&filter=all";
    const checks = await rows(args, "check_runs");
    if (!checks || new Set(checks.map(c => c.id)).size !== checks.length || checks.some(c => !id(c.id) || c.head_sha !== target.headSha ||
      typeof c.name !== "string" || !c.name || typeof c.status !== "string" || !timestamp(c.started_at) ||
      (c.conclusion != null && typeof c.conclusion !== "string") || (c.completed_at != null && !timestamp(c.completed_at)))) return unknown("check_runs_incomplete_or_unbound");
    stage = "commit_statuses";
    const statuses = await rows(combinedStatusRestArgs(owner, repo, target.headSha), "statuses", body => body.sha === target.headSha);
    if (!statuses || statuses.some(s => !id(s.id) || typeof s.context !== "string" || !s.context ||
      typeof s.state !== "string" || !timestamp(s.created_at) || (s.updated_at != null && !timestamp(s.updated_at)))) return unknown("commit_statuses_incomplete_or_unbound");
    stage = "workflow_runs";
    const workflows = await rows(runsForHeadRestArgs(owner, repo, target.headSha), "workflow_runs");
    if (!workflows || new Set(workflows.map(r => r.id)).size !== workflows.length || workflows.some(r => !id(r.id) || !id(r.workflow_id) ||
      !id(r.check_suite_id) || !id(r.run_attempt) || r.head_sha !== target.headSha)) return unknown("workflow_runs_incomplete_or_unbound");
    const rollup = rollupFromRest(checks as Parameters<typeof rollupFromRest>[0], statuses as Parameters<typeof rollupFromRest>[1], workflows as NonNullable<Parameters<typeof rollupFromRest>[2]>);
    for (let index = 0; index < checks.length; index++) {
      const check = checks[index], entry = rollup[index], suite = record(check.check_suite)?.id;
      const posted = typeof check.external_id === "string" && /^run:\d+:\d+:job:\d+$/.test(check.external_id);
      const matching = posted ? [] : workflows.filter(r => r.check_suite_id === suite);
      const direct = workflows.find(r => r.id === entry.workflowRunId), run = direct ?? matching[0];
      if (matching.length > 1 || (direct && matching[0] && direct.id !== matching[0].id) ||
          ((entry.workflowRunId !== undefined || record(check.app)?.slug === "github-actions") && run === undefined)) return unknown("workflow_identity_unresolved");
      if (run !== undefined) {
        entry.workflowRunId = run.id as number;
        entry.workflowId = run.workflow_id as number;
      }
    }
    stage = "dependency_scan_annotations";
    for (let index = 0; index < checks.length; index++) {
      const check = checks[index], entry = rollup[index] as RestRollupEntry & { introducedAdvisories?: readonly string[] };
      if (!RED_CONCLUSIONS.has(String(entry.conclusion ?? "").toUpperCase()) || !DEPENDENCY_SCAN_CHECK.test(String(check.name))) continue;
      const annotations: unknown[] = [];
      try {
        const pageSize = 100, maxPages = 50;
        for (let page = 1; ; page++) {
          const rows = await read(["api", `repos/${owner}/${repo}/check-runs/${check.id}/annotations?per_page=${pageSize}&page=${page}`]);
          if (!Array.isArray(rows) || page > maxPages) return unknown("dependency_scan_annotations_unreadable");
          annotations.push(...rows);
          if (rows.length < pageSize) break;
        }
      } catch (error) {
        void error; // an unreadable annotation list is unknown evidence, never an empty advisory list
        return unknown("dependency_scan_annotations_unreadable");
      }
      entry.introducedAdvisories = introducedAdvisoryIds(annotations);
    }
    stage = "selected_pr_recheck";
    const final = pull(await read(singlePrRestArgs(owner, repo, target.number)));
    if (!final || final.prId !== first.prId || final.repoId !== first.repoId) return unknown("selected_target_changed_during_read");
    return { kind: "observed", checks: rollup as Array<RestRollupEntry & { introducedAdvisories?: readonly string[] }> };
  } catch (error) {
    void error; // JSON/transport/shape failures remain explicit unknown; never an empty success or external effect.
    return unknown(`selected_evidence_read_failed:${stage}`);
  }
}

/** Check-run/status conclusions that mean a gate is RED — mirrors run-task.ts's RED_CONCLUSIONS. */
const RED_CONCLUSIONS = new Set(["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);

/**
 * Names of any check that has actually FAILED. SKIPPED/SUCCESS/pending are all
 * fine here — a SKIPPED conclusion is how OSV-Scanner (PR) reports on Dependabot's
 * own PRs (recon: live PR #81 — it deliberately skips for `github.actor ==
 * 'dependabot[bot]'`, deferring to the scheduled full-tree scan instead), and
 * pending is the caller's concern (poll again — mirrors waitForCiGreen/pollToGate:
 * pending is never treated as pass, but it is also never treated as a failure).
 * `conclusion ?? state` (never `status`, which is a CheckRun's RUN state like
 * "COMPLETED", not its result) mirrors run-task.ts's own rollup reads exactly.
 */
/**
/**
 * W1-T3244 — THE ONE STATUS THIS LANE PUBLISHES CANNOT ALSO BE ONE IT WAITS FOR.
 * `remudero-review` is this module's own write path (`arm` posts it). Counting it as a red required check made
 * the lane hold on the status it alone publishes, a closed loop escapable only by `@dependabot recreate` or an
 * admin merge. Absent is not red, so it stayed hidden until a RED posting (#4812, 2026-09-09: the shared
 * task-acceptance verb failed closed on a bot body with no `## Acceptance` block); the sweep's `post-review`
 * rung and a transient write failure reach it too.
 */
export const LANE_OWNED_STATUS_CONTEXT = REVIEW_CONTEXT;

export function redChecks(checks: DepReviewCheck[], required?: DepReviewRequired): string[] {
  return splitRedChecks(checks, required).holding;
}

export type DepReviewRequired = { kind: "required"; names: readonly string[] } | { kind: "all-checks"; fallback: string }; // W1-T9929

export function splitRedChecks(checks: DepReviewCheck[], required?: DepReviewRequired): { holding: string[]; advisory: string[] } { // W1-T9929
  const red = checks
    .filter((c) => RED_CONCLUSIONS.has(String(c.conclusion ?? c.state ?? "").toUpperCase()))
    .map((c) => c.name ?? c.context ?? "unknown")
    // EXACTLY ONE NAME, never a relaxation. Every OTHER red check must keep holding — that is the
    // entire value of the hold, and a fix that widened into "ignore red checks" would arm
    // auto-merge over a genuinely broken bump, which is worse than the deadlock.
    .filter((name) => name !== LANE_OWNED_STATUS_CONTEXT);
  if (required?.kind !== "required") return { holding: red, advisory: [] };
  const names = new Set(required.names);
  return { holding: red.filter((name) => names.has(name)), advisory: [...new Set(red.filter((name) => !names.has(name)))].sort() };
}

/** W1-T16242: the advisory reds that are red dependency scans (an `osv`-token name) naming at least one introduced
 *  advisory id, keyed by check. Any other red, and a scan with no ids, is not here and decides as it always did. */
export function introducedAdvisoriesByCheck(checks: readonly DepReviewCheck[], advisory: readonly string[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const c of checks) {
    const name = c.name ?? c.context ?? "unknown";
    const ids = c.introducedAdvisories ?? [];
    if (!advisory.includes(name) || !DEPENDENCY_SCAN_CHECK.test(name) || ids.length === 0 ||
        !RED_CONCLUSIONS.has(String(c.conclusion ?? c.state ?? "").toUpperCase())) continue;
    out[name] = [...new Set([...(out[name] ?? []), ...ids])].sort();
  }
  return out;
}

/** One red check or status on a head, as an owned-build proposal or an operator ask must name it. */
export interface DepReviewRedEvidence {
  name: string;
  state: string;
  /** In the required set the lane judges against ({@link splitRedChecks}' `holding`). */
  holding: boolean;
  description?: string;
}

/** Every red check and status on the head, holding AND advisory, with each status's own verdict
 *  text. The advisory half is not optional evidence: security-merge-policy is outside the required
 *  set (#14094 listed only head-identity-gate, ci and ci-gate), yet arm-auto-merge.ts enforces the
 *  same decision through securityMergeHead. */
export function redCheckEvidence(checks: readonly DepReviewCheck[], result: Pick<DepReviewResult, "redChecks">): DepReviewRedEvidence[] {
  const out = new Map<string, DepReviewRedEvidence>();
  for (const c of checks) {
    const state = String(c.conclusion ?? c.state ?? "").toUpperCase();
    const name = c.name ?? c.context ?? "unknown";
    if (!RED_CONCLUSIONS.has(state) || name === LANE_OWNED_STATUS_CONTEXT || out.has(name)) continue;
    const description = typeof c.description === "string" && c.description.trim() ? c.description.trim() : undefined;
    out.set(name, { name, state, holding: result.redChecks.includes(name), ...(description ? { description } : {}) });
  }
  return [...out.values()];
}

/** The status the security merge policy publishes; its FAILURE state is `blocked:`, never `unknown:`. */
export const SECURITY_MERGE_POLICY_CONTEXT: string = SECURITY_MERGE_CONTEXT_MJS;

/** Red verdicts that refuse the VERSION MOVE itself rather than the branch it rides: the security
 *  merge policy's `blocked` state (FAILURE). Its `unknown` state (ERROR) is missing evidence, not a
 *  refusal, so it never counts here. An owned build cannot clear one without loosening that gate. */
export function versionRefusingVerdicts(evidence: readonly DepReviewRedEvidence[]): DepReviewRedEvidence[] {
  return evidence.filter((e) => e.name === SECURITY_MERGE_POLICY_CONTEXT && e.state === "FAILURE");
}

function redEvidenceLine(e: DepReviewRedEvidence): string {
  return `- ${e.name} (${e.holding ? "required" : "advisory"}): ${e.state}${e.description ? ` — ${e.description}` : ""}`;
}

export function depReviewRequiredSet( // W1-T9929: protection's contexts ∪ ci-gate's REQUIRED; unreadable ⇒ every check
  protection: { kind: "contexts"; contexts: readonly string[] } | { kind: "none" } | { kind: "unreadable"; reason: string },
  ciGateRequired: readonly string[],
): DepReviewRequired {
  if (protection.kind === "unreadable") return { kind: "all-checks", fallback: `protection-unreadable:${protection.reason}` };
  if (protection.kind === "none") return { kind: "all-checks", fallback: "protection-none" };
  if (protection.contexts.includes("ci-gate") && ciGateRequired.length === 0) return { kind: "all-checks", fallback: "ci-gate-required-empty" };
  return { kind: "required", names: [...new Set([...protection.contexts, ...ciGateRequired])].sort() };
}

/** W1-T12940: where one pull request's ci-gate REQUIRED list is read. `self` is the repository the daemon's own
 *  checkout serves; any other repository reads its managed checkout under the config root. */
export interface DepReviewRequiredChecksSource { root: string; self: boolean }

export function depReviewRequiredChecksSource(args: {
  repo: string; selfRepo: string; selfRoot: string; configRoot: string;
}): DepReviewRequiredChecksSource {
  return args.repo.toLowerCase() === args.selfRepo.toLowerCase()
    ? { root: args.selfRoot, self: true }
    : { root: join(args.configRoot, "repos", args.repo), self: false };
}

export type DepReviewCiGateRequired = { kind: "names"; names: string[] } | { kind: "unreadable"; path: string };

/** W1-T12940: the daemon's own checkout keeps its inert read (an unreadable workflow is an empty list). A managed
 *  checkout whose workflow cannot be read is reported as such, so the caller judges every check instead of fewer. */
export function readDepReviewCiGateRequired(
  source: DepReviewRequiredChecksSource,
  read: CiGateWorkflowReader = (path) => readFileSync(path, "utf8"),
): DepReviewCiGateRequired {
  if (source.self) return { kind: "names", names: readCiGateRequiredChecks(source.root, read) };
  const path = join(source.root, ".github", "workflows", "ci-gate.yml");
  let text: string;
  try {
    text = read(path);
  } catch (_error) {
    // The path is the diagnosis; the caller names it in the fallback instead of borrowing another repository's list.
    return { kind: "unreadable", path };
  }
  return { kind: "names", names: readCiGateRequiredChecks(source.root, () => text) };
}

/** W1-T12940: {@link depReviewRequiredSet} over a per-repository read. Protection's own fallbacks come first. */
export function depReviewRequiredSetFrom(
  protection: Parameters<typeof depReviewRequiredSet>[0],
  ciGate: DepReviewCiGateRequired,
): DepReviewRequired {
  if (ciGate.kind === "names") return depReviewRequiredSet(protection, ciGate.names);
  const fromProtection = depReviewRequiredSet(protection, []);
  return protection.kind === "contexts" ? { kind: "all-checks", fallback: `ci-gate-required-unreadable:${ciGate.path}` } : fromProtection;
}

/** W1-T12940: the one reader the dependency lane uses for a pull request's required set. The caller passes plain
 *  facts (which repository, where the daemon's own checkout and the config root are); the source is chosen here. */
export function depReviewRequiredReader(args: {
  repo: string; selfRepo: string; selfRoot: string; configRoot: string;
  readProtection: (branch: string) => Promise<Parameters<typeof depReviewRequiredSet>[0]>;
  readWorkflow?: CiGateWorkflowReader;
}): { source: DepReviewRequiredChecksSource; read: (branch: string) => Promise<DepReviewRequired> } {
  const source = depReviewRequiredChecksSource(args);
  return {
    source,
    read: async (branch) => depReviewRequiredSetFrom(await args.readProtection(branch), readDepReviewCiGateRequired(source, args.readWorkflow)),
  };
}

// ── The five-way verdict ─────────────────────────────────────────────────

export type DepReviewDecision = "arm" | "escalate" | "refuse" | "hold" | "migrate";

export interface DepReviewInput {
  author: DepReviewAuthor;
  title: string;
  body: string;
  diff: string;
  checks: DepReviewCheck[];
  required?: DepReviewRequired;
}

export interface DepReviewResult {
  decision: DepReviewDecision;
  semverLevel: SemverLevel;
  /** The semver is unknown, but the Dependabot summary and diff prove an unchanged-version action SHA refresh. */
  pinOnly: boolean;
  offendingFiles: string[];
  redChecks: string[];
  migrationBumps: DepReviewBumpFact[];
  reason: string;
  advisoryRed?: string[]; // W1-T9929: reds outside the required set, on every verdict decideDepReview returns
  judgedAgainst?: "required" | "all-checks";
  requiredFallback?: string;
  acceptedPinFiles?: DepReviewAcceptedPinFile[]; // W1-T12369: present only when not empty
  /** W1-T16242: each red dependency scan outside the required set that names new advisories, with its ids; present only when not empty. */
  introducedAdvisories?: Record<string, string[]>;
}

/**
 * The pure verdict function. Order matters and is FAIL-CLOSED throughout: author
 * and diff-confinement are checked before anything else (a REFUSE never even asks
 * whether the gates are green — nothing is posted for a PR this lane should never
 * have opinions on), then parseable major migrations before gate health. See the
 * module doc for what each decision means.
 */
export function decideDepReview(input: DepReviewInput): DepReviewResult {
  const semverLevel = overallSemverLevel(input.title, input.body);
  const dependabot = isDependabotAuthor(input.author);
  const outside = offendingFiles(input.diff);
  const acceptedPinFiles = dependabot && (semverLevel === "minor" || semverLevel === "patch")
    ? acceptedTestPinFiles(input.title, input.body, input.diff, outside) : [];
  const offending = outside.filter((file) => !acceptedPinFiles.some((accepted) => accepted.file === file));
  const { holding: red, advisory: advisoryRed } = splitRedChecks(input.checks, input.required);
  const introduced = introducedAdvisoriesByCheck(input.checks, advisoryRed);
  const introducedNames = Object.keys(introduced).sort();
  const judged: Pick<DepReviewResult, "advisoryRed" | "judgedAgainst" | "requiredFallback" | "acceptedPinFiles"> = {
    ...(input.required?.kind === "required"
      ? { advisoryRed, judgedAgainst: "required" as const }
      : { advisoryRed, judgedAgainst: "all-checks" as const, ...(input.required ? { requiredFallback: input.required.fallback } : {}) }),
    ...(acceptedPinFiles.length > 0 ? { acceptedPinFiles } : {}),
  };
  const migrationBumps = majorMigrationBumps(input.title, input.body);
  const imageDigestOnly = isImageDigestOnlyProposal(input.title, input.body, input.diff);
  const pinOnly = dependabot && offending.length === 0 && semverLevel === "unknown" &&
    (isActionShaPinOnlyProposal(input.title, input.body, input.diff) || imageDigestOnly);

  if (!dependabot) {
    return {
      decision: "refuse",
      semverLevel,
      pinOnly,
      offendingFiles: offending,
      redChecks: red,
      migrationBumps,
      ...judged,
      reason: `author '${input.author.login}' is not dependabot[bot] — this lane reviews Dependabot PRs only`,
    };
  }
  if (offending.length > 0) {
    return {
      decision: "refuse",
      semverLevel,
      pinOnly,
      offendingFiles: offending,
      redChecks: red,
      migrationBumps,
      ...judged,
      reason: `diff touches file(s) outside the manifest/lockfile allowlist: ${offending.join(", ")}`,
    };
  }
  if (semverLevel === "major" && migrationBumps.length > 0) {
    return {
      decision: "migrate",
      semverLevel,
      pinOnly,
      offendingFiles: offending,
      redChecks: red,
      migrationBumps,
      ...judged,
      reason: `MAJOR dependency proposal requires rmd-owned migration: ${migrationBumps
        .map((b) => `${b.dependency} ${b.fromVersion}->${b.toVersion}`)
        .join(", ")}`,
    };
  }
  if (semverLevel === "major" || (semverLevel === "unknown" && !pinOnly)) {
    return {
      decision: "escalate",
      semverLevel,
      pinOnly,
      offendingFiles: offending,
      redChecks: red,
      migrationBumps,
      ...judged,
      reason:
        semverLevel === "major"
          ? "MAJOR version bump parsed without a stable dependency identity — fail closed, treated like unparseable"
          : "semver level could not be determined from the PR title/body — fail closed, treated like a major",
    };
  }
  if (red.length > 0 || introducedNames.length > 0) {
    return {
      decision: "hold",
      semverLevel,
      pinOnly,
      offendingFiles: offending,
      redChecks: [...red, ...introducedNames],
      migrationBumps,
      ...judged,
      ...(introducedNames.length > 0
        ? { advisoryRed: advisoryRed.filter((name) => introduced[name] === undefined), introducedAdvisories: introduced }
        : {}),
      reason: [
        ...(red.length > 0 ? [`required check(s) not green: ${red.join(", ")}`] : []),
        ...introducedNames.map((name) => `dependency scan reports a vulnerability this bump introduces: ${name} (${introduced[name].join(", ")})`),
      ].join("; "),
    };
  }
  return {
    decision: "arm",
    semverLevel,
    pinOnly,
    offendingFiles: offending,
    redChecks: red,
    migrationBumps,
    ...judged,
    reason: (pinOnly && imageDigestOnly
      ? "image digest refresh, image and tag unchanged, gates green — safe to auto-merge"
      : pinOnly
      ? "pin-only GitHub Actions SHA refresh, release annotations unchanged, gates green — safe to auto-merge"
      : `${semverLevel} bump, confined to manifests, gates green — safe to auto-merge`) +
      (acceptedPinFiles.length > 0 ? `; test pin edit accepted: ${acceptedPinFiles.map((a) => a.file).join(", ")}` : "") +
      (advisoryRed.length > 0 ? `; advisory red, not holding: ${advisoryRed.join(", ")}` : ""),
  };
}

// ── The MANUAL escalation for a major bump ──────────────────────────────

/**
 * Build the {@link Escalation} for a major (or unparseable) bump, carrying the
 * Dependabot PR body (release notes + changelog live there) so the issue is
 * actionable without a human having to go dig the PR up first. Posted via the
 * SHIPPED escalate() path (lib/escalate.ts) — class MANUAL, per MASTER-PLAN's own
 * usage ("verify: human ⇒ ... MANUAL escalation, never auto-merge"), matching this
 * lane's "no auto-merge" contract for majors exactly.
 */
/**
/**
 * impl-FR — the DETECTOR for the one failure this lane has no remedy for. A Dependabot PR has NO
 * independent arm path: `sweep.ts`'s first-match-wins `DISPOSITION_RULES` put the `dep-review` row above both
 * arming rows, and the review lane refuses `dependabot/` heads by name. If this lane decides `arm` and the arm
 * does not take, nothing else ever arms that PR. The remedy is a SIGNAL, never a second arming path (a second
 * copy of the semver policy is worse than the gap). BOUNDED by `escalate()`'s (taskId, PR, headSha, cause)
 * dedup (W1-T195): one issue per PR per push, held in GitHub's open issues, not the ledger, so rotation cannot
 * reset it. Its `taskId` is distinct from {@link buildDepReviewEscalation}'s so the two never dedup together.
 */
export function buildDepReviewArmUnreachableEscalation(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  headSha: string;
  outcome: string;
}): Escalation {
  return {
    class: "MANUAL",
    taskId: `dep-review-arm-PR${args.prNumber}`,
    headSha: args.headSha,
    summary: `Dependabot PR passed review but auto-merge did not arm (${args.outcome}): ${args.title}`,
    detail: [
      `${args.prUrl} was judged safe by deterministic dependency review with green gates, and remudero-review was posted`,
      `as success — but arming auto-merge returned "${args.outcome}", so the PR is NOT armed.`,
      ``,
      `This needs a human because NOTHING ELSE WILL ARM IT. The sweep routes Dependabot PRs to the`,
      `dep-review lane above its own arming rules, and the shared review lane refuses`,
      `\`dependabot/\` heads by name. There is no fallback path: left alone, this PR stays green,`,
      `unobjected-to, and unmerged indefinitely.`,
      ``,
      `Head: ${args.headSha}`,
    ].join("\n"),
    options: [
      {
        label: "merge",
        detail: `merge ${args.prUrl} by hand — review already passed, only the arming step failed`,
      },
      {
        label: "investigate",
        detail: `arming returned "${args.outcome}" — check whether armAutoMerge's ledger gate found this run's own review.posted record for this head sha`,
      },
    ],
    recommendation: "merge",
  };
}

function refreshEscalationLines(refresh: DependabotRefreshRecord): string[] {
  const at = fixedClock(refresh.requestedAtMs).iso();
  if (refresh.updateFailed) {
    return [
      `Refresh attempted: the guarded update-branch of this head was refused or does not apply at ${at} (${refresh.cause}): ${refresh.updateError ?? "no reason given"}.`,
      ...(refresh.reply === undefined ? [] : [`Dependabot refused the earlier \`${refresh.command}\`: "${refresh.reply}".`]),
    ];
  }
  if (refresh.via === "update-branch") {
    return [`Refresh requested: the guarded update-branch was applied to this head at ${at} (${refresh.cause}).`];
  }
  if (refresh.answer === "refused") {
    return [`Refresh refused: Dependabot answered \`${refresh.command}\` (posted ${at}, ${refresh.cause}) with "${refresh.reply ?? ""}".`];
  }
  return [`Refresh requested: \`${refresh.command}\` was posted for this head at ${at} (${refresh.cause}), and Dependabot has not produced a new head.`];
}

export function buildDepReviewEscalation(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  semverLevel: SemverLevel;
  hold?: { headSha: string; redChecks: string[]; advisoryRed?: string[]; refresh?: DependabotRefreshRecord; progress?: string;
    /** W1-T16242: the red dependency scans that name advisories this bump introduces, and who to mention. */
    introducedAdvisories?: Record<string, string[]>; operatorLogins?: readonly string[] };
}): Escalation {
  if (args.hold) {
    const refresh = args.hold.refresh;
    const introduced = Object.entries(args.hold.introducedAdvisories ?? {});
    if (introduced.length > 0) {
      const mentions = operatorNotifyLogins(args.hold.operatorLogins).map((login) => `@${login}`);
      const required = args.hold.redChecks.filter((name) => !introduced.some(([check]) => check === name));
      return {
        class: "BLOCKED",
        taskId: `dep-review-hold-PR${args.prNumber}`,
        headSha: args.hold.headSha,
        cause: "ci",
        summary: `Dependency scan reports a vulnerability this bump introduces: ${args.title}`,
        detail: [
          ...(mentions.length > 0 ? [`${mentions.join(" ")} — operator decision needed.`] : []),
          `Dependabot PR ${args.prUrl} is held on head ${args.hold.headSha}.`,
          `Bump: ${args.title}.`,
          ...introduced.flatMap(([check, ids]) => [
            `Check: ${check}. The scan compared this head with its base, and these advisories are new:`,
            ...ids.map((id) => `- ${id} https://osv.dev/${id}`),
          ]),
          ...(required.length > 0 ? [`Also red: ${required.join(", ")}.`] : []),
          ...(args.hold.advisoryRed?.length ? [`Advisory red, not holding (still visible on the PR): ${args.hold.advisoryRed.join(", ")}.`] : []),
          ...(refresh === undefined ? [] : refreshEscalationLines(refresh)),
          ...(args.hold.progress === undefined ? [] : [args.hold.progress]),
          `Choose one: wait for a patched release, ignore this version through Dependabot,`,
          `or accept the advisory and merge the PR by hand. Never loosen, ignore or skip the scan.`,
        ].join("\n"),
        options: [{
          label: "decide the bump",
          detail: "repository operator: wait for a patched release, ignore this version through Dependabot, or accept the advisory and merge by hand",
          kind: { type: "operator-only" },
        }],
        recommendation: "decide the bump",
        consequence: "The dependency PR remains held while its dependency scan names a new advisory.",
      };
    }
    return {
      class: "BLOCKED",
      taskId: `dep-review-hold-PR${args.prNumber}`,
      headSha: args.hold.headSha,
      cause: "ci",
      summary: `Stalled dependency review hold: ${args.title}`,
      detail: [
        `Dependabot PR ${args.prUrl} is held on head ${args.hold.headSha}.`,
        `Blocker: required check(s) not green: ${args.hold.redChecks.join(", ")}.`,
        ...(args.hold.advisoryRed?.length ? [`Advisory red, not holding (still visible on the PR): ${args.hold.advisoryRed.join(", ")}.`] : []),
        ...(refresh === undefined ? [] : refreshEscalationLines(refresh)),
        ...(args.hold.progress === undefined ? [] : [args.hold.progress]),
        `Owner: repository operator. Inspect the failed check logs, rerun transient failures,`,
        `or repair the dependency/CI failure and ask Dependabot to rebase or recreate the PR.`,
        `Do not override failing checks. Green checks resume deterministic review and auto-merge;`,
        `this issue does not require routine human approval of the dependency bump.`,
      ].join("\n"),
      options: [{
        label: "repair checks",
        detail: "repository operator: investigate and rerun transient failed checks, or repair the failure and request a Dependabot rebase/recreate",
        kind: { type: "operator-only" },
      }],
      recommendation: "repair checks",
      consequence: "The dependency PR remains held while its checks are red.",
    };
  }
  return {
    class: "MANUAL",
    taskId: `dep-review-PR${args.prNumber}`,
    summary: `${args.semverLevel === "major" ? "major" : "unparseable"} dependency bump needs human review: ${args.title}`,
    detail: [
      `Dependabot opened ${args.prUrl} (semver level: ${args.semverLevel}).`,
      `remudero-review was posted as failure — auto-merge is NOT armed.`,
      ``,
      `PR body (release notes / changelog, as posted by Dependabot):`,
      ``,
      args.body.trim().length > 0 ? args.body : "(empty body)",
    ].join("\n"),
    options: [
      {
        label: "merge",
        detail: `review the release notes above, then merge ${args.prUrl} by hand (an admin override — remudero-review is failure, so it will never auto-merge)`,
      },
      {
        label: "close",
        detail: `close ${args.prUrl} — this bump is not wanted right now (Dependabot reopens on its next scheduled run unless the dependency is told to ignore this version)`,
      },
    ],
    recommendation: "merge",
  };
}

type HoldRemedyKind = "refresh" | "proposal";
interface HoldRemedyProgress {
  active: boolean;
  evidence: string;
  lastChangedMs: number;
  longestGapMs: number;
}
interface HoldProgress {
  fingerprint: string;
  lastChangedMs: number;
  remedies: Partial<Record<HoldRemedyKind, HoldRemedyProgress>>;
}
export interface DepReviewProposalProgress { evidence: unknown; terminal: boolean }

/**
 * The ledger rows of a proposal's tasks, streamed. A held bump's `proposalProgress` once read the
 * whole union into memory to filter it by task id: ~4 GB retained on the 2026-11-05 live heap profile,
 * aborting the daemon every ~25 min while #16733/#16734 were held. A proposal's tasks are minted from
 * its feedback, so none of their rows predates the feedback's capture `sinceTs`: rotations cut before
 * it are never opened, and only the named tasks' rows are kept. An unknown `sinceTs` still streams the
 * whole union, filtered. Any unread rotation or live file answers `ok: false` with no rows, as the
 * strict whole-union read did.
 */
export async function proposalTaskLedgerRows(
  stateDir: string,
  taskIds: ReadonlySet<string>,
  sinceTs: string | undefined,
  io?: LedgerUnionStreamIO,
): Promise<{ ok: boolean; rows: Array<Record<string, unknown>> }> {
  if (taskIds.size === 0) return { ok: true, rows: [] };
  const bounded = sinceTs !== undefined && Number.isFinite(Date.parse(sinceTs));
  const names = bounded && existsSync(stateDir) ? readdirSync(stateDir) : [];
  let unread = 0;
  const rows: Array<Record<string, unknown>> = [];
  // The union's own replay dedupe would remember every line it streams; dedupe only the rows kept.
  const kept = new Set<string>();
  for await (const row of openLedgerUnion(stateDir, {
    dedupe: false,
    onUnreadArchive: () => { unread += 1; },
    onUnreadLive: () => { unread += 1; },
    onUnreadDirectory: () => { unread += 1; },
    ...(bounded ? { afterRotation: rotationBeforeTime(names, sinceTs!) } : {}),
  }, io)) {
    if (typeof row.task_id !== "string" || !taskIds.has(row.task_id)) continue;
    const key = JSON.stringify(row);
    if (kept.has(key)) continue;
    kept.add(key);
    rows.push(row);
  }
  return unread > 0 ? { ok: false, rows: [] } : { ok: true, rows };
}

function validGaps(gaps: Partial<Record<HoldRemedyKind, number>>): boolean {
  return !!gaps && typeof gaps === "object" && !Array.isArray(gaps) &&
    Object.entries(gaps).every(([kind, gap]) => ["refresh", "proposal"].includes(kind) &&
      typeof gap === "number" && Number.isFinite(gap) && gap >= 0);
}

function validHoldProgress(progress: HoldProgress): boolean {
  return !!progress && typeof progress.fingerprint === "string" && Number.isFinite(progress.lastChangedMs) &&
    !!progress.remedies && typeof progress.remedies === "object" && !Array.isArray(progress.remedies) &&
    Object.entries(progress.remedies).every(([kind, remedy]) => ["refresh", "proposal"].includes(kind) &&
      !!remedy && typeof remedy.active === "boolean" && typeof remedy.evidence === "string" &&
      Number.isFinite(remedy.lastChangedMs) && Number.isFinite(remedy.longestGapMs) && remedy.longestGapMs >= 0);
}

function holdRecoveryGaps(state: DepReviewHoldState, headSha: string, recovered: boolean, nowMs: number): void {
  if (recovered || state.headSha !== headSha) {
    for (const [kind, remedy] of Object.entries(state.progress?.remedies ?? {})) {
      const key = kind as HoldRemedyKind;
      state.pendingRecoveryGaps ??= {};
      state.pendingRecoveryGaps[key] = Math.max(state.pendingRecoveryGaps[key] ?? 0, remedy.longestGapMs,
        remedy.active ? nowMs - remedy.lastChangedMs : 0);
    }
  }
  if (!recovered) return;
  for (const [kind, gap] of Object.entries(state.pendingRecoveryGaps ?? {})) {
    const key = kind as HoldRemedyKind;
    state.recoveredGaps ??= {};
    state.recoveredGaps[key] = Math.max(state.recoveredGaps[key] ?? 0, gap);
  }
  delete state.pendingRecoveryGaps;
}

function recoveredHoldGaps(statePath: string, state: DepReviewHoldState): Partial<Record<HoldRemedyKind, number>> {
  const gaps = { ...state.recoveredGaps };
  for (const name of readdirSync(dirname(statePath))) {
    if (!/^PR[0-9]+\.json$/.test(name) || join(dirname(statePath), name) === statePath) continue;
    const sibling = JSON.parse(readFileSync(join(dirname(statePath), name), "utf8")) as DepReviewHoldState;
    if (sibling?.recoveredGaps === undefined) continue;
    if (!validGaps(sibling.recoveredGaps)) throw new Error("invalid dependency hold recovery history");
    for (const [kind, gap] of Object.entries(sibling.recoveredGaps)) {
      const key = kind as HoldRemedyKind;
      gaps[key] = Math.max(gaps[key] ?? 0, gap);
    }
  }
  return gaps;
}

interface DepReviewHoldState {
  headSha: string;
  heldSinceMs: number | null;
  progress?: HoldProgress;
  recoveredGaps?: Partial<Record<HoldRemedyKind, number>>;
  pendingRecoveryGaps?: Partial<Record<HoldRemedyKind, number>>;
  deliveredRemedyAsks?: Record<string, string>;
  asks: Array<{ headSha: string; issueUrl: string; retired: boolean }>;
  /** W1-T9584 — every head a Dependabot refresh was asked for. Never pruned, so neither a restart
   *  nor a ledger rotation can ask twice for one head. */
  refreshes?: DependabotRefreshRecord[];
  supersededReruns?: SupersededRerunRecord[];
}

/** Validate the durable hold before any remedy can mutate it or act on its behalf. */
export function readDepReviewHoldState(statePath: string, headSha: string): DepReviewHoldState {
  const state: DepReviewHoldState = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : { headSha, heldSinceMs: null, asks: [] };
  if (!state || typeof state !== "object" || typeof state.headSha !== "string" ||
      !(state.heldSinceMs === null || (typeof state.heldSinceMs === "number" && Number.isFinite(state.heldSinceMs))) ||
      (state.progress !== undefined && !validHoldProgress(state.progress)) ||
      (state.recoveredGaps !== undefined && !validGaps(state.recoveredGaps)) ||
      (state.pendingRecoveryGaps !== undefined && !validGaps(state.pendingRecoveryGaps)) ||
      (state.deliveredRemedyAsks !== undefined && (!state.deliveredRemedyAsks || typeof state.deliveredRemedyAsks !== "object" ||
        Array.isArray(state.deliveredRemedyAsks) || Object.values(state.deliveredRemedyAsks).some(url => typeof url !== "string"))) ||
      !Array.isArray(state.asks) || state.asks.some((ask) =>
        !ask || typeof ask.headSha !== "string" || typeof ask.issueUrl !== "string" || typeof ask.retired !== "boolean")) {
    throw new Error("invalid dependency hold state; refusing to forget delivered heads");
  }
  return state;
}

/** Durable per-PR state survives ledger rotation; delivered heads stay recorded after retirement. */
export async function reconcileDepReviewHold(args: {
  statePath: string;
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  headSha: string;
  result: DepReviewResult;
  nowMs: number;
  remedyAskUrl?: string;
  checks?: readonly (DepReviewCheck & { checkRunId?: number; workflowRunId?: number; externalId?: string;
    startedAt?: string; completedAt?: string; detailsUrl?: string })[];
  proposalProgress?: (feedbackId: string) => DepReviewProposalProgress | Promise<DepReviewProposalProgress>;
  /** W1-T16242: `config.operatorGithubLogins`, mentioned on the ask a new advisory opens. */
  operatorLogins?: readonly string[];
  escalationDeps: () => EscalateDeps;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<void> {
  if (args.result.decision !== "hold" && !existsSync(args.statePath)) return;
  const state = readDepReviewHoldState(args.statePath, args.headSha);
  const save = () => writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
  for (const ask of state.asks) {
    if (ask.retired || (ask.headSha === args.headSha && args.result.decision === "hold")) continue;
    const issues = args.escalationDeps().issues;
    if (!issues.closeWithComment) throw new Error("dependency hold issue gateway cannot retire issues");
    const reason = ask.headSha !== args.headSha
      ? `Dependency hold head changed from ${ask.headSha} to ${args.headSha}.`
      : args.result.redChecks.length === 0
        ? "Dependency hold checks recovered."
        : `Dependency review no longer holds this head (${args.result.decision}).`;
    issues.closeWithComment(ask.issueUrl, `${reason} Retiring the old operator ask for ${args.prUrl}.`);
    ask.retired = true;
    save();
    args.log("dep-review.hold_retired", { issue_url: ask.issueUrl, head_sha: ask.headSha, reason });
  }
  holdRecoveryGaps(state, args.headSha, args.result.decision === "arm" && args.result.redChecks.length === 0, args.nowMs);
  if (state.headSha !== args.headSha || args.result.decision !== "hold") {
    state.heldSinceMs = null;
    delete state.progress;
  }
  state.headSha = args.headSha;
  if (args.result.decision !== "hold") { delete state.pendingRecoveryGaps; save(); return; }
  state.heldSinceMs ??= args.nowMs;
  if (args.remedyAskUrl) (state.deliveredRemedyAsks ??= {})[args.headSha] = args.remedyAskUrl;
  const attempts = (args.checks ?? []).filter(c => args.result.redChecks.includes(c.name ?? c.context ?? ""))
    .map(c => [c.name ?? c.context, c.checkRunId, c.workflowRunId, c.externalId, c.startedAt, c.completedAt, c.detailsUrl])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const refresh = refreshFor(state, args.headSha).refresh;
  const bumps = parseDependabotBumpFacts(args.title, args.body)
    .map(b => ownRedBumpKey({ dependency: b.dependency, fromVersion: b.fromVersion, toVersion: b.toVersion }));
  const ownRed = (state as DepReviewHoldState & { ownRed?: unknown }).ownRed;
  const feedbackId = isOwnRedRecord(ownRed) && ownRed.headSha === args.headSha ? ownRed.feedbackId : undefined;
  const proposals = await Promise.all(readOwnRedProposals(join(dirname(args.statePath), OWN_RED_PROPOSALS_FILE))
    .filter(p => (p.prNumbers.includes(args.prNumber) || p.feedbackId === feedbackId) &&
      bumps.length > 0 && bumps.every(b => p.bumps.includes(b)))
    .sort((a, b) => a.feedbackId.localeCompare(b.feedbackId))
    .map(async p => ({ ...p, progress: await args.proposalProgress?.(p.feedbackId) ?? { evidence: "captured", terminal: false } })));
  const evidence: Partial<Record<HoldRemedyKind, { active: boolean; value: unknown }>> = {};
  if (refresh) evidence.refresh = { active: !refresh.updateFailed && (refresh.answer !== "refused" || refresh.via === "update-branch"), value: refresh };
  if (proposals.length) evidence.proposal = { active: proposals.some(p => !p.progress.terminal), value: proposals };
  const fingerprint = JSON.stringify([args.headSha, [...args.result.redChecks].sort(), attempts, refresh, proposals]);
  const prior = state.progress;
  const remedies: HoldProgress["remedies"] = { ...prior?.remedies };
  for (const [kind, current] of Object.entries(evidence)) {
    const key = kind as HoldRemedyKind;
    const value = JSON.stringify([current.value, attempts]);
    const previous = remedies[key];
    const changed = previous?.evidence !== value;
    remedies[key] = { active: current.active, evidence: value,
      lastChangedMs: changed ? args.nowMs : previous.lastChangedMs,
      longestGapMs: Math.max(previous?.longestGapMs ?? 0, changed && previous?.active ? args.nowMs - previous.lastChangedMs : 0) };
  }
  for (const kind of Object.keys(remedies) as HoldRemedyKind[]) {
    if (!evidence[kind]) remedies[kind] = { ...remedies[kind]!, active: false };
  }
  state.progress = { fingerprint, lastChangedMs: prior?.fingerprint === fingerprint ? prior.lastChangedMs : args.nowMs, remedies };
  save();
  const introduced = args.result.introducedAdvisories;
  if (introduced !== undefined && Object.keys(introduced).length > 0 && !state.asks.some(ask => ask.headSha === args.headSha)) {
    // W1-T16242: a new advisory is the operator's decision, not a CI repair, so the ask opens at once, not after the stall.
    const issueUrl = escalate(buildDepReviewEscalation({
      ...args,
      semverLevel: args.result.semverLevel,
      hold: { headSha: args.headSha, redChecks: args.result.redChecks, advisoryRed: args.result.advisoryRed, ...refreshFor(state, args.headSha),
        introducedAdvisories: introduced, operatorLogins: args.operatorLogins },
    }), args.escalationDeps());
    if (!issueUrl) throw new Error("dependency hold escalation not delivered; retry after the issue read recovers");
    state.asks.push({ headSha: args.headSha, issueUrl, retired: false });
    save();
    args.log("dep-review.hold_escalated", { issue_url: issueUrl, head_sha: args.headSha, red_checks: args.result.redChecks, introduced_advisories: introduced });
    return;
  }
  if (prior?.fingerprint !== fingerprint || state.asks.some(ask => ask.headSha === args.headSha) ||
      refresh?.issueUrl || state.deliveredRemedyAsks?.[args.headSha]) return;
  const gaps = recoveredHoldGaps(args.statePath, state);
  const active = (Object.entries(remedies) as Array<[HoldRemedyKind, HoldRemedyProgress]>).filter(([, r]) => r.active);
  if (active.some(([kind, r]) => gaps[kind] === undefined || args.nowMs - r.lastChangedMs <= gaps[kind]!)) return;
  const remedyState = Object.entries(remedies).map(([kind, remedy]) => remedy.active
    ? `${kind} stalled (recovered maximum gap ${gaps[kind as HoldRemedyKind]} ms)` : `${kind} terminal`).join(", ") || "none";
  const issueUrl = escalate(buildDepReviewEscalation({
    ...args,
    semverLevel: args.result.semverLevel,
    hold: { headSha: args.headSha, redChecks: args.result.redChecks, advisoryRed: args.result.advisoryRed, ...refreshFor(state, args.headSha),
      progress: `Fingerprint unchanged since ${fixedClock(state.progress.lastChangedMs).iso()}; remedy state: ${remedyState}.` },
  }), args.escalationDeps());
  if (!issueUrl) throw new Error("dependency hold escalation not delivered; retry after the issue read recovers");
  state.asks.push({ headSha: args.headSha, issueUrl, retired: false });
  save();
  args.log("dep-review.hold_escalated", { issue_url: issueUrl, head_sha: args.headSha, red_checks: args.result.redChecks });
}

// ── W1-T9584 — a held Dependabot head whose red is MAIN's is refreshed by asking Dependabot, once per head.
// The dep-review row outranks every base-red row, and a fleet merge onto a Dependabot branch ends Dependabot's
// management of it (#11791, #11793 on 2026-10-14). The evidence is decideBaseRed's, never a new rule.

export const DEPENDABOT_REBASE_COMMAND = "@dependabot rebase";
export const DEPENDABOT_RECREATE_COMMAND = "@dependabot recreate";

/** decideBaseRed would refresh the head, or every failing test file passes at main's tip (W1-T6405). */
export type DependabotRefreshCause = "base-red-recovered" | "fixed-on-main" | "test-changed-on-main";
export const DEPENDABOT_REFRESH_CAUSES: readonly DependabotRefreshCause[] = ["base-red-recovered", "fixed-on-main", "test-changed-on-main"];

export interface DependabotRefreshRecord {
  headSha: string;
  command: string;
  cause: DependabotRefreshCause | typeof DEPENDABOT_STALE_EVENT_CAUSE;
  requestedAtMs: number;
  /** False only between the write-ahead record and a comment that has not yet returned. */
  delivered: boolean;
  /** W1-T9994 — Dependabot's reply refused the command: `delivered` means POSTED, never ANSWERED. */
  answer?: "refused";
  answeredAtMs?: number;
  /** The refusal reply's first line, quoted by the escalation. */
  reply?: string;
  /** W1-T9994 — the base refresh went through the guarded REST update-branch, not a command. */
  via?: "update-branch";
  /** The update-branch was refused or does not apply; the record then escalates once. */
  updateFailed?: boolean;
  updateError?: string;
  issueUrl?: string;
}

// ── W1-T9994 — Dependabot refuses the fleet's commands ("Sorry, only users with push access can use that
// command", #11968 at 20:45:17Z), yet a posted command read `delivered: true` for hours. The answer is read.

/** The wording Dependabot answers a command from a commenter without push access, seeded with #11968's reply. */
export const DEPENDABOT_REFUSAL_WORDING = "only users with push access can use that command";
export const DEPENDABOT_UPDATE_BRANCH_COMMAND = "update-branch";

/** The fields of one REST issue comment a command answer reads. */
export interface DependabotIssueComment {
  user?: { login?: string } | null;
  created_at?: string;
  body?: string;
}

export type DependabotCommandAnswer = { kind: "refused"; reply: string } | { kind: "none" };

/** Pure: Dependabot's refusal among the issue comments created at or after `sinceMs`, else `none`. */
export function dependabotCommandAnswer(comments: readonly DependabotIssueComment[], sinceMs: number): DependabotCommandAnswer {
  const sinceSecond = Math.floor(sinceMs / 1000) * 1000; // GitHub stamps whole seconds; the request is stamped in ms
  for (const comment of comments) {
    const created = Date.parse(comment.created_at ?? "");
    if (!Number.isFinite(created) || created < sinceSecond) continue;
    const login = comment.user?.login;
    if (login === undefined || !isDependabotAuthor({ login })) continue;
    const body = comment.body ?? "";
    if (body.toLowerCase().includes(DEPENDABOT_REFUSAL_WORDING)) return { kind: "refused", reply: body.split("\n")[0].trim() };
  }
  return { kind: "none" };
}

/** `wait`: main also fails this check, so a refresh would only inherit it. `request`: main's red has
 *  cleared, or main's tip passes what this head fails. `own`: the red is this head's, or nothing says otherwise. */
export type DependabotRefreshVerdict =
  | { kind: "wait"; check: string }
  | { kind: "request"; cause: DependabotRefreshCause; check: string }
  | { kind: "own" };

/** Folds `decideBaseRed` and `fixedOnMainTestFiles` into a verdict; structural inputs, so no sweep import. */
export function dependabotRefreshVerdict(
  baseRed: { kind: "own" } | { kind: "wait" | "refresh"; check: string },
  fixedOnMainFiles: readonly string[] | undefined,
  testChangedOnMainFiles?: readonly string[],
): DependabotRefreshVerdict {
  if (baseRed.kind === "wait") return { kind: "wait", check: baseRed.check };
  if (baseRed.kind === "refresh") return { kind: "request", cause: "base-red-recovered", check: baseRed.check };
  if (fixedOnMainFiles !== undefined && fixedOnMainFiles.length > 0) {
    return { kind: "request", cause: "fixed-on-main", check: fixedOnMainFiles.join(", ") };
  }
  // W1-T16237 — main changed every failing test file since this head: the red may be the old spec's.
  if (testChangedOnMainFiles !== undefined && testChangedOnMainFiles.length > 0) {
    return { kind: "request", cause: "test-changed-on-main", check: testChangedOnMainFiles.join(", ") };
  }
  return { kind: "own" };
}

/** One commit of the PR view's `commits` field. GraphQL leaves a bot author's `login` empty, so the
 *  name and noreply email are read as well. */
export interface DependabotHeadCommit {
  oid?: string;
  authors?: Array<{ login?: string; name?: string; email?: string }>;
}

export const DEPENDABOT_NOREPLY_EMAIL_RE = /^(?:\d+\+)?dependabot\[bot\]@users\.noreply\.github\.com$/i;

function isDependabotCommitAuthor(author: { login?: string; name?: string; email?: string }): boolean {
  return [author.login, author.name].some((who) => typeof who === "string" && who !== "" && isDependabotAuthor({ login: who })) ||
    DEPENDABOT_NOREPLY_EMAIL_RE.test(author.email ?? "");
}

/** True when any commit on the head has an author other than Dependabot. Unread commits count as
 *  edited: `recreate` works on any Dependabot branch, while `rebase` is refused on an edited one. */
export function headCarriesForeignCommit(commits: readonly DependabotHeadCommit[] | undefined): boolean {
  if (commits === undefined || commits.length === 0) return true;
  return commits.some((c) => (c.authors ?? []).length === 0 || (c.authors ?? []).some((a) => !isDependabotCommitAuthor(a)));
}

export function dependabotRefreshCommand(commits: readonly DependabotHeadCommit[] | undefined): string {
  return headCarriesForeignCommit(commits) ? DEPENDABOT_RECREATE_COMMAND : DEPENDABOT_REBASE_COMMAND;
}

function refreshFor(state: DepReviewHoldState, headSha: string): { refresh?: DependabotRefreshRecord } {
  const refresh = state.refreshes?.find((r) => r.headSha === headSha);
  return refresh === undefined ? {} : { refresh };
}

function readRefreshState(statePath: string, headSha: string): DepReviewHoldState {
  const state: DepReviewHoldState = existsSync(statePath)
    ? JSON.parse(readFileSync(statePath, "utf8"))
    : { headSha, heldSinceMs: null, asks: [] };
  const refreshes = state?.refreshes;
  if (refreshes !== undefined && (!Array.isArray(refreshes) || refreshes.some((r) =>
    !r || typeof r.headSha !== "string" || typeof r.command !== "string" || typeof r.requestedAtMs !== "number"))) {
    throw new Error("invalid dependency refresh state; refusing to forget requested heads");
  }
  const reruns = state?.supersededReruns;
  if (reruns !== undefined && (!Array.isArray(reruns) || reruns.some((r) =>
    !r || typeof r.headSha !== "string" || typeof r.runId !== "number" || typeof r.attempt !== "number"))) {
    throw new Error("invalid superseded re-run state; refusing to re-run a run twice");
  }
  return state;
}

export type DependabotRefreshOutcome = "requested" | "unanswered" | "refused" | "escalated" | "failed" | "none";

/** Runs before {@link reconcileDepReviewHold} on the same pass and state file. Acts only on a
 *  `hold` with red checks: a hold on pending checks has nothing to refresh.
 *
 *  W1-T9994: a base refresh goes through the guarded REST update-branch (`expected_head_sha`), never a
 *  command Dependabot refuses from this identity. An earlier command record is answered by reading
 *  Dependabot's reply once per pass; a refusal is ledgered and stops pinning the head. Only a refused
 *  update-branch escalates, once, quoting the reply. */
export async function reconcileDependabotRefresh(args: {
  statePath: string;
  prNumber: number;
  headSha: string;
  result: DepReviewResult;
  cause: DependabotRefreshCause | undefined;
  nowMs: number;
  updateBranch: (expectedHeadSha: string) => Promise<{ ok: boolean; error?: string }>;
  readComments: (sinceIso: string) => Promise<readonly DependabotIssueComment[]>;
  escalate: (refresh: DependabotRefreshRecord) => string | null | undefined;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<DependabotRefreshOutcome> {
  if (args.result.decision !== "hold" || args.result.redChecks.length === 0) return "none";
  const state = readRefreshState(args.statePath, args.headSha);
  const save = () => writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
  const at = { pr_number: args.prNumber, head_sha: args.headSha };

  const escalateOnce = (record: DependabotRefreshRecord): DependabotRefreshOutcome => {
    if (record.issueUrl !== undefined) return "escalated";
    let issueUrl: string | null | undefined;
    try {
      issueUrl = args.escalate(record);
    } catch (error) {
      args.log("dep-review.refresh_failed", { ...at, action: "escalate", error: String((error as Error)?.message ?? error) });
      return "failed";
    }
    if (!issueUrl) return "failed";
    record.issueUrl = issueUrl;
    save();
    args.log("dep-review.refresh_escalated", { ...at, cause: record.cause, issue_url: issueUrl,
      ...(record.reply === undefined ? {} : { reply: record.reply }), ...(record.updateError === undefined ? {} : { error: record.updateError }) });
    return "escalated";
  };

  const refreshByUpdateBranch = async (record: DependabotRefreshRecord): Promise<DependabotRefreshOutcome> => {
    const outcome = await (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        return await args.updateBranch(args.headSha);
      } catch (error) {
        return { ok: false, error: String((error as Error)?.message ?? error) };
      }
    })();
    if (outcome.ok) {
      record.via = "update-branch";
      record.delivered = true;
      save();
      args.log("dep-review.refresh_requested", { ...at, command: record.command, via: "update-branch", cause: record.cause,
        edited_head: false, red_checks: args.result.redChecks });
      return "requested";
    }
    record.updateFailed = true;
    record.updateError = outcome.error ?? "update-branch did not apply";
    save();
    args.log("dep-review.refresh_failed", { ...at, command: record.command, via: "update-branch", cause: record.cause, error: record.updateError });
    return escalateOnce(record);
  };

  const prior = state.refreshes?.find((r) => r.headSha === args.headSha);
  if (prior !== undefined) {
    if (prior.updateFailed) return escalateOnce(prior);
    if (prior.command === DEPENDABOT_UPDATE_BRANCH_COMMAND && prior.via === undefined) return await refreshByUpdateBranch(prior);
    const read = prior.answer === undefined && prior.via === undefined && prior.delivered
      ? await (async (): Promise<{ answer?: DependabotCommandAnswer; error?: string }> => {
        try {
          return { answer: dependabotCommandAnswer(await args.readComments(fixedClock(prior.requestedAtMs).iso()), prior.requestedAtMs) };
        } catch (error) {
          return { error: String((error as Error)?.message ?? error) };
        }
      })()
      : {};
    const readError = read.error;
    if (read.answer?.kind === "refused") {
      prior.answer = "refused";
      prior.answeredAtMs = args.nowMs;
      prior.reply = read.answer.reply;
      save();
      args.log("dep-review.refresh_refused", { ...at, command: prior.command, cause: prior.cause, reply: read.answer.reply,
        requested_at: fixedClock(prior.requestedAtMs).iso(), age_ms: args.nowMs - prior.requestedAtMs });
    }
    if (prior.answer === "refused") return prior.via === undefined ? await refreshByUpdateBranch(prior) : "refused";
    args.log("dep-review.refresh_unanswered", {
      ...at, command: prior.command, cause: prior.cause, delivered: prior.delivered,
      requested_at: fixedClock(prior.requestedAtMs).iso(), age_ms: args.nowMs - prior.requestedAtMs,
      red_checks: args.result.redChecks, ...(readError === undefined ? {} : { answer_read_error: readError }),
    });
    return "unanswered";
  }
  if (args.cause === undefined) return "none";
  const record: DependabotRefreshRecord = {
    headSha: args.headSha, command: DEPENDABOT_UPDATE_BRANCH_COMMAND, cause: args.cause,
    requestedAtMs: args.nowMs, delivered: false,
  };
  state.refreshes = [...(state.refreshes ?? []), record];
  save();
  return await refreshByUpdateBranch(record);
}


export const DEPENDABOT_STALE_EVENT_CAUSE = "stale-event";

export type DependabotStaleEventVerdict = { kind: "stale-event"; checks: string[] } | { kind: "none" };

export function dependabotStaleEventVerdict(input: {
  mergeStateStatus: string | undefined;
  autoMergeArmed: boolean;
  reviewPosted: boolean;
  supersededReds: readonly string[];
}): DependabotStaleEventVerdict {
  if ((input.mergeStateStatus ?? "").toUpperCase() !== "BLOCKED" || !input.autoMergeArmed || !input.reviewPosted ||
      input.supersededReds.length === 0) return { kind: "none" };
  return { kind: "stale-event", checks: [...new Set(input.supersededReds)].sort() };
}


export const LIVE_READING_RERUN_CHECKS: ReadonlyArray<{ check: string; workflow: string }> = [
  { check: "commitlint", workflow: ".github/workflows/pr-title-lint.yml" },
  { check: "ci-gate", workflow: ".github/workflows/ci.yml" },
  { check: "ci-gate", workflow: ".github/workflows/ci-gate.yml" },
];

export function isLiveReadingCheck(check: string): boolean {
  return LIVE_READING_RERUN_CHECKS.some((c) => c.check === check);
}

export interface DependabotHeadRunJob {
  id: number;
  name: string;
  status?: string;
  conclusion?: string | null;
}

export interface DependabotHeadRun {
  id: number;
  path?: string;
  status?: string;
  conclusion?: string | null;
  run_attempt?: number;
  jobs?: DependabotHeadRunJob[];
}

export interface SupersededRedRerun {
  runId: number;
  attempt: number;
  checks: string[];
  jobIds: number[];
  kind: "rerun-failed-jobs" | "job";
  endpoint: string;
}

const isRed = (conclusion: string | null | undefined): boolean => RED_CONCLUSIONS.has(String(conclusion ?? "").toUpperCase());

export function supersededRedReruns(runs: readonly DependabotHeadRun[], superseded: readonly string[]): SupersededRedRerun[] {
  const order = (s: SupersededRedRerun) => LIVE_READING_RERUN_CHECKS.findIndex((c) => c.check === s.checks[0]);
  return runs.flatMap((run): SupersededRedRerun[] => {
    const live = LIVE_READING_RERUN_CHECKS.filter((c) => c.workflow === run.path && superseded.includes(c.check)).map((c) => c.check);
    if (run.status !== "completed" || !isRed(run.conclusion)) return [];
    const failed = (run.jobs ?? []).filter((j) => isRed(j.conclusion));
    const rerun = failed.filter((j) => live.includes(j.name));
    const at = { runId: run.id, attempt: run.run_attempt ?? 1 };
    if (rerun.length === 0) return [];
    if (rerun.length === failed.length) {
      return [{ ...at, checks: rerun.map((j) => j.name), jobIds: rerun.map((j) => j.id), kind: "rerun-failed-jobs",
        endpoint: `actions/runs/${run.id}/rerun-failed-jobs` }];
    }
    return rerun.map((j) => ({ ...at, checks: [j.name], jobIds: [j.id], kind: "job" as const, endpoint: `actions/jobs/${j.id}/rerun` }));
  }).sort((a, b) => order(a) - order(b));
}

export interface SupersededRerunRecord {
  headSha: string;
  runId: number;
  attempt: number;
  checks: string[];
  endpoint: string;
  requestedAtMs: number;
  result?: "success" | "red";
}

export interface DependabotActionsPort {
  runs(headSha: string): Promise<DependabotHeadRun[]>;
  jobs(runId: number): Promise<DependabotHeadRunJob[]>;
  rerun(endpoint: string): Promise<void>;
}

export function dependabotActionsPort(owner: string, repo: string, read: (args: string[]) => Promise<unknown>,
  post: (path: string) => Promise<unknown>): DependabotActionsPort {
  const list = async <T>(args: string[], key: string): Promise<T[]> => {
    const rows = ((await read(args)) as Record<string, unknown> | null | undefined)?.[key];
    if (!Array.isArray(rows)) throw new Error(`${args[1]}: no ${key} array in the response`);
    return rows as T[];
  };
  return {
    runs: (headSha) => list(runsForHeadRestArgs(owner, repo, headSha), "workflow_runs"),
    jobs: (runId) => list(jobsForRunRestArgs(owner, repo, runId), "jobs"),
    rerun: async (endpoint) => { await post(`repos/${owner}/${repo}/${endpoint}`); },
  };
}

export type SupersededRerunOutcome = {
  kind: "none" | "unavailable" | "requested" | "pending" | "verified" | "red" | "failed" | "unselected";
  checks: string[];
  redNow?: true;
};

function rerunOutcome(records: readonly SupersededRerunRecord[], live: readonly string[], pass: { failed?: boolean; requested?: boolean; redNow?: boolean }): SupersededRerunOutcome {
  const checks = [...new Set([...live, ...records.flatMap((r) => r.checks)])].sort();
  const kind = records.some((r) => r.result === "red") ? "red" : pass.failed ? "failed" : pass.requested ? "requested"
    : records.some((r) => r.result === undefined) ? "pending" : records.length > 0 ? "verified" : live.length > 0 ? "unselected" : "none";
  return { kind, checks, ...(pass.redNow ? { redNow: true as const } : {}) };
}

export async function reconcileSupersededRedReruns(args: {
  statePath: string;
  prNumber: number;
  headSha: string;
  superseded: readonly string[];
  actions: DependabotActionsPort | undefined;
  nowMs: number;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<SupersededRerunOutcome> {
  const live = args.superseded.filter(isLiveReadingCheck).sort();
  const state = readRefreshState(args.statePath, args.headSha);
  const save = () => writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
  const mine = () => (state.supersededReruns ?? []).filter((r) => r.headSha === args.headSha);
  const at = { pr_number: args.prNumber, head_sha: args.headSha };
  const open = mine().filter((r) => r.result === undefined);
  if (live.length === 0 && open.length === 0) return rerunOutcome(mine(), live, {});
  if (args.actions === undefined) return { kind: "unavailable", checks: live };
  let failed = false, redNow = false;
  const failRow = (action: string, extra: Record<string, unknown>, error: unknown) =>
    ({ ...at, action, ...extra, error: String((error as Error)?.message ?? error) });
  const FAILED = "dep-review.superseded_red.rerun_failed";
  let runs: DependabotHeadRun[];
  try {
    runs = await args.actions.runs(args.headSha);
  } catch (error) {
    args.log(FAILED, failRow("read-runs", {}, error));
    return { kind: "failed", checks: live };
  }
  for (const record of open) {
    const run = runs.find((r) => r.id === record.runId);
    if (run?.status !== "completed" || (run.run_attempt ?? 0) <= record.attempt) continue;
    record.result = String(run.conclusion ?? "").toUpperCase() === "SUCCESS" ? "success" : "red";
    redNow ||= record.result === "red";
    save();
    args.log(record.result === "success" ? "dep-review.superseded_red.rerun_verified" : "dep-review.superseded_red.rerun_red",
      { ...at, checks: record.checks, run_id: record.runId, attempt: run.run_attempt, conclusion: run.conclusion ?? null });
  }
  const done = new Set(mine().map((r) => r.runId));
  const workflows = new Set(LIVE_READING_RERUN_CHECKS.filter((c) => live.includes(c.check)).map((c) => c.workflow));
  const read: DependabotHeadRun[] = [];
  for (const run of runs.filter((r) => !done.has(r.id) && r.status === "completed" && isRed(r.conclusion) && workflows.has(r.path ?? ""))) {
    try {
      read.push({ ...run, jobs: await args.actions.jobs(run.id) });
    } catch (error) {
      failed = true;
      args.log(FAILED, failRow("read-jobs", { run_id: run.id }, error));
    }
  }
  let requested = false;
  for (const selected of supersededRedReruns(read, live)) {
    const extra = { checks: selected.checks, run_id: selected.runId, job_ids: selected.jobIds, endpoint: selected.endpoint, attempt: selected.attempt };
    try {
      await args.actions.rerun(selected.endpoint);
    } catch (error) {
      failed = true;
      args.log(FAILED, failRow("rerun", extra, error));
      continue;
    }
    state.supersededReruns = [...(state.supersededReruns ?? []), { headSha: args.headSha, runId: selected.runId,
      attempt: selected.attempt, checks: selected.checks, endpoint: selected.endpoint, requestedAtMs: args.nowMs }];
    save();
    requested = true;
    args.log("dep-review.superseded_red.rerun_requested", { ...at, ...extra });
  }
  return rerunOutcome(mine(), live, { failed, requested, redNow });
}

export function buildDepReviewStaleEventEscalation(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  headSha: string;
  checks: readonly string[];
  rerun?: SupersededRerunOutcome["kind"];
}): Escalation {
  return {
    class: "MANUAL",
    taskId: `dep-review-stale-event-PR${args.prNumber}`,
    headSha: args.headSha,
    summary: `Dependabot PR is armed but GitHub still blocks it on a superseded red a re-run did not clear: ${args.title}`,
    detail: [
      `${args.prUrl} passed dependency review and auto-merge is armed, but GitHub reports it BLOCKED while`,
      `${args.checks.join(", ")} failed only in a run an older event started; the newest run of each passed.`,
      `rmd re-runs the old run of a check that reads live state (re-run: ${args.rerun ?? "none"}); a check that reads`,
      `the frozen event payload is never re-run, and Dependabot refuses \`@dependabot recreate\` from rmd.`,
      ``,
      `Head: ${args.headSha}`,
    ].join("\n"),
    options: [
      { label: "investigate", detail: `read the old run of ${args.checks.join(", ")} at ${args.headSha.slice(0, 7)} and why its re-run did not clear the block` },
      { label: "recreate", detail: "comment `@dependabot recreate` as a maintainer, so the head's checks start from a fresh event" },
    ],
    recommendation: "investigate",
  };
}

export type DependabotStaleEventOutcome = "observed" | "rerun" | "awaiting-rerun" | "escalated" | "failed";

export function reconcileDependabotStaleEvent(args: {
  statePath: string;
  prNumber: number;
  headSha: string;
  checks: readonly string[];
  rerun: SupersededRerunOutcome;
  nowMs: number;
  escalate: () => string | null | undefined;
  log: (step: string, extra: Record<string, unknown>) => void;
}): DependabotStaleEventOutcome {
  const state = readRefreshState(args.statePath, args.headSha) as DepReviewHoldState & {
    staleEvent?: { headSha?: unknown; firstSeenMs?: unknown; issueUrl?: unknown };
  };
  const save = () => writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
  const at = { pr_number: args.prNumber, head_sha: args.headSha, stale_checks: args.checks, rerun: args.rerun.kind };
  if (state.staleEvent?.headSha !== args.headSha) {
    state.staleEvent = { headSha: args.headSha, firstSeenMs: args.nowMs };
    save();
    args.log("dep-review.stale_event.observed", at);
    return "observed";
  }
  const payload = args.checks.filter((c) => !isLiveReadingCheck(c));
  if (payload.length === 0) {
    if (args.rerun.kind === "requested") {
      args.log("dep-review.stale_event.rerun_requested", { ...at, rerun_checks: args.rerun.checks });
      return "rerun";
    }
    if (args.rerun.kind === "pending") return "awaiting-rerun";
    if (args.rerun.kind === "failed" || args.rerun.kind === "unavailable") return "failed";
  }
  if (typeof state.staleEvent.issueUrl === "string") return "escalated";
  let issueUrl: string | null | undefined;
  try {
    issueUrl = args.escalate();
  } catch (error) {
    issueUrl = undefined;
    args.log("dep-review.stale_event.failed", { ...at, action: "escalate", error: String((error as Error)?.message ?? error) });
  }
  if (!issueUrl) return "failed";
  state.staleEvent.issueUrl = issueUrl;
  save();
  args.log("dep-review.stale_event.escalated", { ...at, payload_checks: payload, issue_url: issueUrl });
  return "escalated";
}

// ── W1-T9586 — an own red on a minor/patch Dependabot head becomes a migration proposal (W1-T2705's capture path).

/** `main-passes`: main's newest genuine run passes a check this head fails; `unclassified`: nothing says whose red it is. */
export type DependabotOwnRedSignal = "main-passes" | "unclassified";
export const DEPENDABOT_OWN_RED_SIGNALS: readonly DependabotOwnRedSignal[] = ["main-passes", "unclassified"];

export function dependabotOwnRedSignal(
  verdict: DependabotRefreshVerdict | undefined,
  main: { state: string; failingChecks: readonly string[]; observedChecks?: readonly string[] } | undefined,
  failing: readonly string[],
): DependabotOwnRedSignal | undefined {
  if (verdict?.kind !== "own" || failing.length === 0) return undefined;
  const observed = main?.state === "green" || main?.state === "red" ? main.observedChecks : undefined;
  return observed !== undefined && failing.some((name) => observed.includes(name) && !main!.failingChecks.includes(name))
    ? "main-passes" : "unclassified";
}

export function dependabotReviewArgs(refresh: DependabotRefreshVerdict | undefined, ownRed: DependabotOwnRedSignal | undefined): string[] {
  if (refresh?.kind === "request") return ["--dependabot-refresh", refresh.cause];
  return ownRed === undefined ? [] : ["--dependabot-own-red", ownRed];
}

interface DependabotOwnRedBump { dependency: string; fromVersion: string; toVersion: string }

interface DependabotOwnRedRecord {
  headSha: string;
  bumps: DependabotOwnRedBump[];
  redChecks: string[];
  firstSeenMs: number;
  lastSeenMs: number;
  feedbackId?: string;
  /** W1-T16490: the paths the Dependabot head changes, so a sibling folded into a proposal names its files too. */
  changedFiles?: string[];
}

interface DependabotOwnRedProposal { feedbackId: string; submissionKey: string; bumps: string[]; prNumbers: number[]; filedAtMs: number }

const OWN_RED_PROPOSALS_FILE = "own-red-proposals.json";

export interface DepReviewRepairSnapshot {
  owner: string;
  repo: string;
  asOfMs: number;
  prs: readonly {
    prNumber: number;
    headSha?: string;
    headRefName?: string;
    createdAt?: string;
    checksState: "green" | "red" | "pending" | "none";
  }[];
}

/** PRIMARY CONTROL: the operator's stuck-PR horizon; it changes ordering, never admission or spend. */
export const DEPENDABOT_STUCK_PR_AGE_MS = 60 * 60 * 1000;

/** BACKSTOP: the oldest open-PR snapshot the repair ordering reads. The tick read's five minutes refused a HEALTHY
 * pass: the daemon reaches its triage step a median 11.4 min (p90 16.2, max 35.2) after the read, so over
 * 2026-10-23..30 the ordering applied 2 times in 98 and #15180's repair waited 30 h in FIFO. It reorders only,
 * and only a PR the snapshot shows red past {@link DEPENDABOT_STUCK_PR_AGE_MS} whose registry record is bound
 * to that same head, so a snapshot as old as the stuck horizon itself misorders at most one triage pass. */
export const DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS = DEPENDABOT_STUCK_PR_AGE_MS;

/** Reorder existing eligible feedback only. Registry, per-head repair state and a fresh OPEN
 * PR snapshot must agree; prose never grants priority. Unknown evidence preserves FIFO. */
export async function prioritizeDepReviewRepairs(
  candidates: readonly string[], stateRoot: string, snapshot: DepReviewRepairSnapshot | undefined, nowMs: number,
  log: (step: string, extra: Record<string, unknown>) => void = () => {},
): Promise<string[]> {
  const ordinary = [...candidates];
  const recordEvent = (step: string, extra: Record<string, unknown>) => {
    try { log(step, extra); } catch { /* Priority telemetry cannot change the eligible queue or admit a run. */ }
  };
  if (!snapshot) {
    recordEvent("auto_triage.repair_priority_unavailable", { reasonCode: "snapshot-missing", candidate_count: candidates.length });
    return ordinary;
  }
  if (!Number.isFinite(nowMs) || !Number.isFinite(snapshot.asOfMs) ||
      nowMs < snapshot.asOfMs || nowMs - snapshot.asOfMs > DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS ||
      !/^[\w.-]+$/.test(snapshot.owner) || !/^[\w.-]+$/.test(snapshot.repo)) {
    const reasonCode = !Number.isFinite(nowMs) || !Number.isFinite(snapshot.asOfMs) ? "clock-unreadable"
      : nowMs < snapshot.asOfMs ? "snapshot-future"
      : nowMs - snapshot.asOfMs > DEPENDABOT_REPAIR_SNAPSHOT_MAX_AGE_MS ? "snapshot-stale" : "repository-unreadable";
    recordEvent("auto_triage.repair_priority_unavailable", { reasonCode, candidate_count: candidates.length,
      snapshot_as_of_ms: snapshot.asOfMs, decision_at_ms: nowMs });
    return ordinary;
  }
  const oldReds = snapshot.prs.filter(pr => Number.isSafeInteger(pr.prNumber) && pr.prNumber > 0 &&
    pr.headRefName?.startsWith("dependabot/") && pr.checksState === "red" &&
    Number.isFinite(Date.parse(pr.createdAt ?? "")) && nowMs - Date.parse(pr.createdAt!) >= DEPENDABOT_STUCK_PR_AGE_MS);
  if (oldReds.length === 0) {
    recordEvent("auto_triage.repair_priority_unavailable", { reasonCode: "no-aged-red-dependency", candidate_count: candidates.length,
      snapshot_as_of_ms: snapshot.asOfMs, open_pr_count: snapshot.prs.length });
    return ordinary;
  }
  const dir = join(stateRoot, "dep-review-holds", snapshot.owner, snapshot.repo);
  try {
    const registry: unknown = JSON.parse(await readFile(join(dir, OWN_RED_PROPOSALS_FILE), "utf8"));
    const proposals = (registry as { proposals?: unknown } | null)?.proposals;
    if (!Array.isArray(proposals)) throw new Error("invalid dependency repair registry");
    const priority = new Map<string, number>();
    for (const pr of oldReds) {
      if (!proposals.some(p => p && candidates.includes(p.feedbackId) &&
          Array.isArray(p.prNumbers) && p.prNumbers.includes(pr.prNumber))) continue;
      const state: unknown = JSON.parse(await readFile(join(dir, `PR${pr.prNumber}.json`), "utf8"));
      const records = state as { ownRed?: unknown; refusedPathRepair?: unknown } | null;
      const record = [records?.ownRed, records?.refusedPathRepair].find(candidate =>
        isOwnRedRecord(candidate) && candidate.headSha === pr.headSha && candidate.feedbackId !== undefined);
      if (!isOwnRedRecord(record) || record.headSha !== pr.headSha || !record.feedbackId ||
          !candidates.includes(record.feedbackId)) continue;
      const bumps = record.bumps.map(ownRedBumpKey);
      const linked = proposals.some(p => p && p.feedbackId === record.feedbackId &&
        Array.isArray(p.prNumbers) && p.prNumbers.includes(pr.prNumber) && Array.isArray(p.bumps) &&
        bumps.length > 0 && bumps.every(b => p.bumps.includes(b)));
      if (!linked) continue;
      const created = Date.parse(pr.createdAt!);
      priority.set(record.feedbackId, Math.min(priority.get(record.feedbackId) ?? created, created));
    }
    const ranked = ordinary.filter(id => priority.has(id)).sort((a, b) => priority.get(a)! - priority.get(b)!);
    if (ranked.length > 0) recordEvent("auto_triage.repair_priority", { feedback_ids: ranked, snapshot_as_of_ms: snapshot.asOfMs });
    else recordEvent("auto_triage.repair_priority_unavailable", { reasonCode: "no-matching-repair-binding", candidate_count: candidates.length,
      snapshot_as_of_ms: snapshot.asOfMs, aged_red_pr_numbers: oldReds.map(pr => pr.prNumber) });
    return [...ranked, ...ordinary.filter(id => !priority.has(id))];
  } catch (error) {
    recordEvent("auto_triage.repair_priority_unavailable", { reason: String(error), reasonCode: "binding-unreadable", candidate_count: candidates.length });
    return ordinary;
  }
}

function ownRedBumpKey(b: DependabotOwnRedBump): string {
  return `${b.dependency.trim().toLowerCase()}@${b.toVersion}`;
}

function ownRedBumpText(b: DependabotOwnRedBump): string {
  return `${b.dependency} ${b.fromVersion} -> ${b.toVersion}`;
}

export function depReviewOwnRedSubmissionKey(owner: string, repo: string, bumps: readonly DependabotOwnRedBump[]): string {
  const targets = [...new Set(bumps.map(ownRedBumpKey))].sort().join(",");
  return `dep-review:own-red:${owner.trim().toLowerCase()}/${repo.trim().toLowerCase()}:${targets}`;
}

export function renderDepReviewOwnRedFeedback(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  headSha: string;
  basis: "main-passes" | "survived-refresh" | "outside-allowlist";
  bumps: readonly DependabotOwnRedBump[];
  redChecks: readonly string[];
  siblings: ReadonlyArray<{ prNumber: number; bumps: readonly DependabotOwnRedBump[]; changedFiles?: readonly string[] }>;
  offendingFiles?: readonly string[];
  /** W1-T16490: the paths this head changes; each folded sibling carries its own. */
  changedFiles?: readonly string[];
  /** Every red check and status on the head ({@link redCheckEvidence}); absent renders none. */
  evidence?: readonly DepReviewRedEvidence[];
  /** The operator ask a version-refusing verdict opened ({@link buildDepReviewRefusedPathEscalation}). */
  escalationUrl?: string;
}): string {
  const refusing = versionRefusingVerdicts(args.evidence ?? []);
  const changed = [...new Set([...(args.changedFiles ?? []), ...args.siblings.flatMap((s) => s.changedFiles ?? [])])].sort();
  return [
    `Land the dependency bump(s) of Dependabot PR #${args.prNumber}, whose red is its own: ${args.title}`,
    "",
    args.basis === "main-passes"
      ? "Dependabot proposed a minor/patch update whose head fails a required check that main's newest run passes."
      : args.basis === "outside-allowlist"
        ? `Dependabot edited dependency file(s) outside the lane's allowlist: ${(args.offendingFiles ?? []).join(", ")}.`
        : "Dependabot proposed a minor/patch update whose red survived a requested Dependabot refresh.",
    ...(args.basis === "outside-allowlist" ? [
      "The lane excludes these paths on purpose: its manifest predicate is shared with head-identity-gate",
      "(W1-T3707) and is not widened for a bump (W1-T9797), so this head cannot merge as Dependabot opened it.",
    ] : []),
    ...(refusing.length > 0 ? [
      "This PR's own checks refuse the version move itself, so do NOT land the same version moves:",
      ...refusing.map(redEvidenceLine),
      "Never loosen, skip or edit that gate, its scanner or its runtime audit to clear it. An owned build may",
      "land only a move that passes the same verdict on its own head; if none can, make no version move and",
      "report REFUSED: with class premise-rotted, naming the verdict. The decision is the operator's:",
      `${args.escalationUrl ?? "(operator escalation not recorded)"}.`,
    ] : [
      "A companion edit cannot ride the Dependabot branch (dep-review refuses any file outside the manifest",
      "allowlist), so rmd must land the SAME version moves plus the companion edits on an owned task branch:",
      "tests that pin the old version or action SHA literal, derived pins (the image CLI must equal the locked",
      "SDK's claudeCodeVersion), and the bumps of every sibling Dependabot PR named below that the fix needs.",
    ]),
    "Do not edit or close the Dependabot PRs: the superseded-by row closes them once the owned PR carries",
    "their hunks, or Dependabot does once main carries the versions.",
    "",
    `PR: ${args.prUrl}`,
    `Head: ${args.headSha}`,
    `Bumps: ${args.bumps.map(ownRedBumpText).join(", ")}`,
    `Red checks: ${args.redChecks.join(", ")}`,
    ...(args.evidence?.length ? ["Red checks and statuses on this head, required and advisory:", ...args.evidence.map(redEvidenceLine)] : []),
    `Sibling Dependabot PRs folded in: ${args.siblings.length === 0 ? "none"
      : args.siblings.map((s) => `#${s.prNumber} (${s.bumps.map(ownRedBumpText).join(", ")})`).join("; ")}`,
    ...(changed.length > 0 ? [
      "",
      // W1-T16490: triage has no diff of its own, so it guessed files: for W1-T16465 (#21941) and W1-T16464 (#21942).
      "Files the Dependabot head(s) change. The owned task's files: must declare every one of these, plus each",
      "test file the red names, and no path that does not exist unless the task creates it:",
      ...changed.map((path) => `- ${path}`),
    ] : []),
    "",
    "Dependabot proposal body:",
    "",
    args.body.trim().length > 0 ? args.body.trim() : "(empty body)",
  ].join("\n");
}

function isOwnRedRecord(r: unknown): r is DependabotOwnRedRecord {
  const o = r as DependabotOwnRedRecord | null;
  return !!o && typeof o.headSha === "string" && Array.isArray(o.bumps) && Array.isArray(o.redChecks) &&
    typeof o.firstSeenMs === "number" && typeof o.lastSeenMs === "number" &&
    (o.feedbackId === undefined || typeof o.feedbackId === "string") &&
    (o.changedFiles === undefined || (Array.isArray(o.changedFiles) && o.changedFiles.every((f) => typeof f === "string")));
}

function readOwnRedProposals(path: string): DependabotOwnRedProposal[] {
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, "utf8")) as { proposals?: unknown } | null;
  const proposals = parsed === null || typeof parsed !== "object" ? undefined : parsed.proposals;
  if (!Array.isArray(proposals) || proposals.some((p: DependabotOwnRedProposal) =>
    !p || typeof p.feedbackId !== "string" || !Array.isArray(p.bumps) || !Array.isArray(p.prNumbers))) {
    throw new Error("invalid dependency own-red proposals; refusing to file a duplicate");
  }
  return proposals;
}

/** Siblings held own-red on their current head since this head was first seen; an unreadable one is not named. */
function ownRedSiblings(dir: string, prNumber: number, sinceMs: number): Array<{ prNumber: number; bumps: DependabotOwnRedBump[]; changedFiles?: string[] }> {
  const siblings: Array<{ prNumber: number; bumps: DependabotOwnRedBump[]; changedFiles?: string[] }> = [];
  for (const name of readdirSync(dir).sort()) {
    const m = /^PR(\d+)\.json$/.exec(name);
    if (!m || Number(m[1]) === prNumber) continue;
    let state: DepReviewHoldState & { ownRed?: unknown };
    try {
      state = JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch (error) {
      void error; // its own dep-review pass fails on the same file
      continue;
    }
    const own = state?.ownRed;
    if (isOwnRedRecord(own) && own.headSha === state.headSha && state.heldSinceMs !== null &&
        own.feedbackId === undefined && own.lastSeenMs >= sinceMs) {
      siblings.push({ prNumber: Number(m[1]), bumps: own.bumps, ...(own.changedFiles ? { changedFiles: own.changedFiles } : {}) });
    }
  }
  return siblings;
}

export type DependabotOwnRedOutcome = "none" | "observed" | "captured" | "folded" | "proposed" | "unkeyed" | "failed";

/** Pass one records the head so held siblings register; pass two files ONE proposal; named bumps fold into it. */
export function reconcileDependabotOwnRed(args: {
  statePath: string;
  owner: string;
  repo: string;
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  headSha: string;
  result: DepReviewResult;
  signal: DependabotOwnRedSignal | undefined;
  nowMs: number;
  /** W1-T16490: the paths the head changes ({@link changedFilesInDiff}); absent renders no file list. */
  changedFiles?: readonly string[];
  capture: (args: { raw: string; submissionKey: string }) => { id: string };
  log: (step: string, extra: Record<string, unknown>) => void;
}): DependabotOwnRedOutcome {
  if (args.result.decision !== "hold" || args.result.redChecks.length === 0 || args.signal === undefined) return "none";
  // W1-T16242: no owned build can clear an introduced vulnerability without not making the move or loosening the scan.
  const introducedScans = args.result.introducedAdvisories ?? {};
  if (args.result.redChecks.every((name) => introducedScans[name] !== undefined)) return "none";
  const state = readRefreshState(args.statePath, args.headSha) as DepReviewHoldState & { ownRed?: unknown };
  if (state.ownRed !== undefined && !isOwnRedRecord(state.ownRed)) throw new Error("invalid dependency own-red state; refusing to file a duplicate");
  const survived = (state.refreshes ?? []).some((r) => r.delivered && r.headSha !== args.headSha && r.cause !== DEPENDABOT_STALE_EVENT_CAUSE);
  const basis = args.signal === "main-passes" ? "main-passes" : survived ? "survived-refresh" : undefined;
  if (basis === undefined) return "none";
  const bumps = parseDependabotBumpFacts(args.title, args.body)
    .map((b) => ({ dependency: b.dependency, fromVersion: b.fromVersion, toVersion: b.toVersion }));
  if (bumps.length === 0) {
    args.log("dep-review.own_red.unkeyed", { pr_number: args.prNumber, head_sha: args.headSha, red_checks: args.result.redChecks });
    return "unkeyed";
  }
  const save = () => writeAtomic(args.statePath, `${JSON.stringify(state)}\n`);
  const prior = isOwnRedRecord(state.ownRed) && state.ownRed.headSha === args.headSha ? state.ownRed : undefined;
  const record: DependabotOwnRedRecord = prior ?? { headSha: args.headSha, bumps, redChecks: args.result.redChecks, firstSeenMs: args.nowMs, lastSeenMs: args.nowMs };
  record.lastSeenMs = args.nowMs;
  record.redChecks = args.result.redChecks;
  if (args.changedFiles !== undefined) record.changedFiles = [...args.changedFiles];
  state.ownRed = record;
  save();
  if (prior === undefined) {
    args.log("dep-review.own_red.observed", { pr_number: args.prNumber, head_sha: args.headSha, basis, red_checks: args.result.redChecks });
    return "observed";
  }
  const registryPath = join(dirname(args.statePath), OWN_RED_PROPOSALS_FILE);
  const proposals = readOwnRedProposals(registryPath);
  const mine = record.bumps.map(ownRedBumpKey);
  const carrier = proposals.find((p) => (record.feedbackId === undefined || p.feedbackId === record.feedbackId) &&
    mine.length > 0 && mine.every((k) => p.bumps.includes(k)));
  // Triage requires registry membership as well as the exact-head binding. Repair older folds
  // on their next review, using only the proposal the head already names.
  if (carrier !== undefined && !carrier.prNumbers.includes(args.prNumber)) {
    carrier.prNumbers.push(args.prNumber);
    writeAtomic(registryPath, `${JSON.stringify({ proposals })}\n`);
  }
  if (record.feedbackId !== undefined) return "proposed";
  if (carrier !== undefined) {
    record.feedbackId = carrier.feedbackId;
    save();
    args.log("dep-review.own_red.folded", { pr_number: args.prNumber, head_sha: args.headSha, feedback_id: carrier.feedbackId });
    return "folded";
  }
  const siblings = ownRedSiblings(dirname(args.statePath), args.prNumber, record.firstSeenMs)
    .filter((s) => !proposals.some((p) => s.bumps.every((b) => p.bumps.includes(ownRedBumpKey(b)))));
  const all = [...bumps, ...siblings.flatMap((s) => s.bumps)];
  const submissionKey = depReviewOwnRedSubmissionKey(args.owner, args.repo, all);
  const raw = renderDepReviewOwnRedFeedback({ ...args, basis, bumps, redChecks: args.result.redChecks, siblings });
  let entry: { id: string };
  try {
    entry = args.capture({ raw, submissionKey });
  } catch (error) {
    args.log("dep-review.own_red.capture_failed", {
      pr_number: args.prNumber, head_sha: args.headSha, submission_key: submissionKey, error: String((error as Error)?.message ?? error),
    });
    return "failed";
  }
  writeAtomic(registryPath, `${JSON.stringify({ proposals: [...proposals, {
    feedbackId: entry.id, submissionKey, bumps: [...new Set(all.map(ownRedBumpKey))].sort(),
    prNumbers: [args.prNumber, ...siblings.map((s) => s.prNumber)], filedAtMs: args.nowMs,
  }] })}\n`);
  record.feedbackId = entry.id;
  save();
  args.log("dep-review.own_red.feedback_captured", {
    pr_number: args.prNumber, head_sha: args.headSha, feedback_id: entry.id, submission_key: submissionKey, basis,
    red_checks: args.result.redChecks, folded_prs: siblings.map((s) => s.prNumber),
  });
  return "captured";
}


export type DependabotRefusedPathOutcome = "not-proposed" | "captured" | "folded" | "failed";

/**
 * The operator ask for a refused Dependabot path whose OWN checks refuse the version move (#14094:
 * security-merge-policy `blocked: semgrep-runtime-incompatible-or-install-failed`). The owned-build
 * proposal alone left such a PR to a FIFO triage queue days deep, and no build can clear the verdict
 * without loosening the gate, so the decision is named here, as an aged hold's already is.
 * One issue per head: escalate()'s (taskId, PR, headSha, cause) dedup.
 */
export function buildDepReviewRefusedPathEscalation(args: {
  prUrl: string;
  prNumber: number;
  title: string;
  headSha: string;
  offendingFiles: readonly string[];
  verdicts: readonly DepReviewRedEvidence[];
  evidence: readonly DepReviewRedEvidence[];
}): Escalation {
  return {
    class: "BLOCKED",
    taskId: depReviewRefusedTaskId(args.prNumber),
    headSha: args.headSha,
    cause: "ci",
    summary: `Dependabot PR #${args.prNumber} is refused by its own security verdict: ${args.title}`,
    detail: [
      `Dependabot PR ${args.prUrl} is refused on head ${args.headSha}.`,
      `It edits dependency file(s) dep-review keeps outside its allowlist on purpose: ${args.offendingFiles.join(", ")}.`,
      `Blocker, the PR's own verdict on the version move: ${args.verdicts.map((v) => `${v.name}: ${v.description ?? v.state}`).join("; ")}.`,
      "Red checks and statuses on this head:",
      ...args.evidence.map(redEvidenceLine),
      "Owner: repository operator. No fleet build can land this move without loosening that gate.",
      "Decide whether to wait for an upstream release the verdict accepts, ignore this version through",
      "Dependabot, or land a compatible subset through the owned-build proposal. Do not override the verdict.",
    ].join("\n"),
    options: [{
      label: "decide the bump",
      detail: "repository operator: wait for a compatible upstream release, ignore this version through Dependabot, or land a compatible subset; never loosen the verdict",
      kind: { type: "operator-only" },
    }],
    recommendation: "decide the bump",
    consequence: "The Dependabot PR stays refused and unmerged while its own security verdict blocks the version move.",
  };
}

export function depReviewRefusedTaskId(prNumber: number): string {
  return `dep-review-refused-PR${prNumber}`;
}

export const DEP_REVIEW_REFUSED_ASK_RETIRED_STEP = "dep-review.refused_ask.retired";

/** W1-T12955: a routed PR's delivered full review answers the refused-path ask, so its open issue is closed. */
export async function retireDepReviewRefusedAsk(args: {
  issues: Pick<AsyncIssueGateway, "listOpen" | "closeWithComment">;
  prUrl: string;
  prNumber: number;
  headSha: string;
  reviewState: string;
  log: (step: string, extra: Record<string, unknown>) => void;
}): Promise<string[]> {
  if (!args.issues.listOpen || !args.issues.closeWithComment) throw new Error("refused-path ask gateway cannot list or close issues");
  const taskId = depReviewRefusedTaskId(args.prNumber);
  const mine = (await args.issues.listOpen(NEEDS_HUMAN_LABEL)).filter((i) => escalationTaskId(i.body) === taskId);
  const closed: string[] = [];
  for (const issue of mine) {
    await args.issues.closeWithComment(issue.url, `Dependabot PR ${args.prUrl} got a full review at head ${args.headSha}: ` +
      `remudero-review ${args.reviewState}. The review lane owns this PR now, so this ask no longer waits on the operator.`);
    closed.push(issue.url);
  }
  args.log(DEP_REVIEW_REFUSED_ASK_RETIRED_STEP, { pr_number: args.prNumber, head_sha: args.headSha,
    review_state: args.reviewState, issue_urls: closed });
  return closed;
}

export function reconcileDependabotRefusedPath(args: {
  registryDir: string;
  owner: string;
  repo: string;
  prUrl: string;
  prNumber: number;
  title: string;
  body: string;
  headSha: string;
  author: DepReviewAuthor;
  commits: readonly DependabotHeadCommit[] | undefined;
  result: DepReviewResult;
  capture: (args: { raw: string; submissionKey: string }) => { id: string };
  nowMs: number;
  log: (step: string, extra: Record<string, unknown>) => void;
  /** The head's checks and statuses as the decision read them; absent means none to name. */
  checks?: readonly DepReviewCheck[];
  /** Opens the operator ask; returns its URL, or "" when it was not delivered. */
  escalate?: (escalation: Escalation) => string;
  /** W1-T12955: the full review failed this head, so a foreign commit no longer stops the proposal. */
  reviewFailed?: boolean;
}): DependabotRefusedPathOutcome {
  const facts = { pr_number: args.prNumber, head_sha: args.headSha, offending_files: args.result.offendingFiles };
  const evidence = redCheckEvidence(args.checks ?? [], args.result);
  const verdicts = versionRefusingVerdicts(evidence);
  const bumps = parseDependabotBumpFacts(args.title, args.body)
    .map((b) => ({ dependency: b.dependency, fromVersion: b.fromVersion, toVersion: b.toVersion }));
  const reason = !isDependabotAuthor(args.author) ? "non-dependabot-author"
    : headCarriesForeignCommit(args.commits) && args.reviewFailed !== true ? "foreign-commit"
      : bumps.length === 0 ? "unkeyed" : undefined;
  if (reason !== undefined) {
    args.log("dep-review.refused_path.not_proposed", { ...facts, reason });
    return "not-proposed";
  }
  const registryPath = join(args.registryDir, OWN_RED_PROPOSALS_FILE);
  const submissionKey = depReviewOwnRedSubmissionKey(args.owner, args.repo, bumps);
  try {
    const proposals = readOwnRedProposals(registryPath);
    const statePath = join(args.registryDir, `PR${args.prNumber}.json`);
    const readRepairState = () => {
      const state = readRefreshState(statePath, args.headSha) as DepReviewHoldState & { refusedPathRepair?: unknown; refusedPathAsk?: unknown };
      if (!state || typeof state.headSha !== "string" || !Array.isArray(state.asks)) {
        throw new Error("invalid refused-path repair state; refusing to overwrite it");
      }
      return state;
    };
    // A verdict refusing the version move itself is the operator's decision, asked once per head and
    // BEFORE the proposal is filed, so the proposal can name the ask instead of prescribing the move.
    let escalationUrl: string | undefined;
    if (verdicts.length > 0) {
      const state = readRepairState();
      const prior = state.refusedPathAsk as { headSha?: unknown; issueUrl?: unknown } | undefined;
      if (prior?.headSha === args.headSha && typeof prior.issueUrl === "string" && prior.issueUrl) {
        escalationUrl = prior.issueUrl;
      } else {
        if (args.escalate === undefined) throw new Error("refused-path operator ask has no issue gateway");
        const url = args.escalate(buildDepReviewRefusedPathEscalation({ prUrl: args.prUrl, prNumber: args.prNumber, title: args.title,
          headSha: args.headSha, offendingFiles: args.result.offendingFiles, verdicts, evidence }));
        if (!url) throw new Error("refused-path operator ask not delivered; retry after the issue read recovers");
        state.refusedPathAsk = { headSha: args.headSha, issueUrl: url };
        writeAtomic(statePath, `${JSON.stringify(state)}\n`);
        args.log("dep-review.refused_path.escalated", { ...facts, issue_url: url,
          verdicts: verdicts.map((v) => `${v.name}: ${v.description ?? v.state}`) });
        escalationUrl = url;
      }
    }
    const bindRepair = (feedbackId: string) => {
      const state = readRepairState();
      const prior = state.refusedPathRepair;
      if (prior !== undefined && !isOwnRedRecord(prior)) throw new Error("invalid refused-path repair binding");
      if (isOwnRedRecord(prior) && prior.headSha === args.headSha && prior.feedbackId !== undefined && prior.feedbackId !== feedbackId) {
        throw new Error("refused-path repair already binds this head to different feedback");
      }
      state.refusedPathRepair = { headSha: args.headSha, bumps, redChecks: args.result.redChecks,
        firstSeenMs: isOwnRedRecord(prior) && prior.headSha === args.headSha ? prior.firstSeenMs : args.nowMs,
        lastSeenMs: args.nowMs, feedbackId } satisfies DependabotOwnRedRecord;
      writeAtomic(statePath, `${JSON.stringify(state)}\n`);
      args.log("dep-review.refused_path.repair_bound", { ...facts, feedback_id: feedbackId });
    };
    const mine = bumps.map(ownRedBumpKey);
    const carrier = proposals.find((p) => mine.every((k) => p.bumps.includes(k)));
    if (carrier !== undefined) {
      if (!carrier.prNumbers.includes(args.prNumber)) {
        carrier.prNumbers.push(args.prNumber);
        writeAtomic(registryPath, `${JSON.stringify({ proposals })}\n`);
      }
      bindRepair(carrier.feedbackId);
      args.log("dep-review.refused_path.folded", { ...facts, feedback_id: carrier.feedbackId });
      return "folded";
    }
    const raw = renderDepReviewOwnRedFeedback({ ...args, basis: "outside-allowlist", bumps, redChecks: args.result.redChecks,
      siblings: [], offendingFiles: args.result.offendingFiles, evidence, escalationUrl });
    const entry = args.capture({ raw, submissionKey });
    writeAtomic(registryPath, `${JSON.stringify({ proposals: [...proposals, {
      feedbackId: entry.id, submissionKey, bumps: [...new Set(mine)].sort(), prNumbers: [args.prNumber], filedAtMs: args.nowMs,
    }] })}\n`);
    bindRepair(entry.id);
    args.log("dep-review.refused_path.feedback_captured", { ...facts, feedback_id: entry.id, submission_key: submissionKey });
    return "captured";
  } catch (error) {
    args.log("dep-review.refused_path.capture_failed", { ...facts, submission_key: submissionKey, error: String((error as Error)?.message ?? error) });
    return "failed";
  }
}
