/**
 * lib/ci-friction-remedy.ts — what happens AFTER the ci-friction gardener (W1-T4435) finds a cause.
 *
 * MEASURED 2026-10-02, before this module: eight filings, six built, and every build PR only appended
 * a paragraph to docs/ci-friction-remedies.md — the shard declared that file alone and its proof
 * grepped it, and nothing in the repo reads it. A landed filing then marked its cause decided for
 * good, and the overseer's effect reading compared half-life-decayed minutes, which fall with time
 * and fleet volume whatever was built: causes that never got a remedy fell as far as those that did.
 * The gardener found the right causes and nothing happened with them.
 *
 * THREE DECISIONS LIVE HERE, each from evidence the fleet already writes:
 *
 * 1. WHAT A REMEDY IS. A drafted task names the code that OWNS its cause ({@link locateCiFrictionOwner}:
 *    the source that raises a refusal's reason, the script behind a CI check, the file a main merge
 *    conflicts on), a regression proof, and an evidence pack of real rounds. A docs-only record is
 *    rung 0 and never counts as a remedy.
 * 2. WHETHER IT WORKED ({@link ciFrictionRemedyEffect}). The cause's SHARE of all priced fix rounds,
 *    in equal windows before and after the remedy's BUILD merged (its `Remudero-Task:` trailer, never
 *    the filing PR's merge). A share is volume-invariant, so a quiet fleet is not a fixed cause. Credit
 *    needs a one-sided significant fall; debit needs the after-window to hold at least the evidence the
 *    before-window held with no such fall, and enough rounds that a perfect remedy would have been credited
 *    (or a week each side); a significant rise is a debit at once. Neither is a tuned constant: the bar scales with the cause.
 * 3. WHAT HAPPENS NEXT ({@link ciFrictionCauseState}). A remedy that did not move the share reopens its
 *    cause one rung up (`ci-friction:<cause>#r<N>`), carrying what the last rung tried and measured; the
 *    third failed rung goes to a person instead of a fourth task.
 */
import { basename, extname } from "node:path";
import { fixedClock } from "./clock.js";
import { testSourcePaths } from "./flake-incident-gardener.js";

/** The fields of one priced round this module reads. */
export interface RemedyRound {
  pr: number;
  causeKey: string;
  at?: string;
  detail?: string;
}

/** The legacy remedies file: a record declaring only it (or no files) is rung 0 — not a remedy. */
export const CI_FRICTION_REMEDY_SOURCE = "src/lib/ci-friction-remedy.ts";
export const CI_FRICTION_REMEDIES_DOC ="docs/ci-friction-remedies.md";

/** The rung at which a cause stops being re-drafted and goes to a person. */
export const CI_FRICTION_ESCALATE_RUNG = 3;

/** One plan task whose `origin:` names a ci-friction cause. */
export interface CiFrictionRemedyTask {
  /** Exact changed owning-file blob from a credited source build, never a status flip. */
  preventionSource?: import("./prevention-source-evidence.js").PreventionSourceRegistration | { state: "unavailable"; reason: string };
  id: string;
  origin: string;
  status: string;
  /** A `retirement:` field is present (retired, withdrawn, superseded). */
  retired: boolean;
  files: string[];
  /** When the task's BUILD merged to main (its `Remudero-Task:` trailer), when it has. */
  mergedAt?: string;
  /** The shard file it was read from. */
  path?: string;
}

/** `ci-friction:<key>` is rung 1; `ci-friction:<key>#r<N>` is rung N. */
export function parseCiFrictionOrigin(origin: string): { key: string; rung: number } | undefined {
  // W1-T19903: a record of the retired hot-file gardener is the first rung of its file's conflict cause.
  if (origin.startsWith("hot-file:")) return { key: `conflict:${origin.slice("hot-file:".length)}`, rung: 1 };
  const m = /^ci-friction:(.+?)(?:#r(\d+))?$/.exec(origin);
  return m ? { key: m[1]!, rung: m[2] === undefined ? 1 : Number(m[2]) } : undefined;
}

/** Whether a cause is a check that failed before the pull request opened, priced by the model round that repaired it. */
export const isPreopenCause = (key: string): boolean => key.startsWith("preopen:");

/** Whether a fix may be filed for the conflicts on `path`: a data file only. A large source file conflicts because many
 *  tasks edit it, which no layout change ends, and a plan record is its own task's file. Both are reported with their cost. */
export function conflictRemedyFile(path: string): boolean {
  return path.includes("/") && !path.startsWith("plan/") && !/\.(?:[cm]?[jt]sx?|sh)$/.test(path);
}

/** The scripts that open a data file, likeliest first: a code line sets a constant to its name or passes it to a call that
 *  opens or joins a path. A comment, or a list of file names, does not open it. */
function conflictFileReaders(path: string, search: OwnerSearch): string[] {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const words = (file: string): string[] => file.slice(file.lastIndexOf("/") + 1).replace(/\.\w+$/, "").split("-");
  const own = words(name);
  const shared = (file: string): number => {
    const theirs = words(file);
    const differ = own.findIndex((word, i) => theirs[i] !== word);
    return differ < 0 ? own.length : differ;
  };
  const opens = (line: string): boolean => line.includes(name) && !/^\s*(?:\/\/|\/?\*)/.test(line) &&
    /\bconst \w+(?::[^=]+)? = ["'`]|\b(?:read|write)File|\b(?:join|resolve|URL|load\w*)\(/.test(line);
  return search.filesContaining(name).map(({ file }) => file)
    .filter((file) => (search.readSource?.(file) ?? "").split("\n").some(opens))
    .sort((a, b) => shared(b) - shared(a) || Number(b.startsWith("scripts/")) - Number(a.startsWith("scripts/")) || a.localeCompare(b))
    .slice(0, OWNER_LIMIT);
}

/** The origin a draft at `rung` carries — rung 1 keeps the original, unsuffixed spelling. */
export function ciFrictionRungOrigin(key: string, rung: number): string {
  return rung <= 1 ? `ci-friction:${key}` : `ci-friction:${key}#r${rung}`;
}

/** A record that can only ever change prose: it declares nothing, or only the remedies doc. */
export function isDocOnlyRemedy(task: Pick<CiFrictionRemedyTask, "files">): boolean {
  return task.files.length === 0 || task.files.every((f) => f === CI_FRICTION_REMEDIES_DOC);
}

/** The rung a task holds: a docs-only record is rung 0 whatever its origin says. */
export function remedyRung(task: CiFrictionRemedyTask): number {
  return isDocOnlyRemedy(task) ? 0 : parseCiFrictionOrigin(task.origin)?.rung ?? 1;
}

// ── Effect ─────────────────────────────────────────────────────────────────────────────────

export interface ShareWindow {
  /** Rounds of the cause in the window. */
  k: number;
  /** Every priced round in the window. */
  n: number;
}

export type RemedyVerdict = "credit" | "debit" | "pending" | "unmeasurable";

export interface RemedyEffect {
  verdict: RemedyVerdict;
  before: ShareWindow;
  after: ShareWindow;
  /** The window each side spans, in days. */
  windowDays: number;
  /** The one-sided z score of the fall (negative = the share fell). */
  z: number;
  /** Conditional, one-sided pointwise comparison for count metrics; not a causal or sequential guarantee. */
  pValue?: number;
  /** Why, in one line, for a ledger row and a task's evidence pack. */
  reason: string;
}

/** A significant one-sided fall: the 5% tail of a normal z. A statistics convention, not a tuned bar. */
const ONE_SIDED_Z = -1.6449;

/** The longest window either side spans, so an old remedy is judged on recent behaviour. PRIMARY CONTROL:
 *  it sets the measurement, it never fires on a failure. */
export const CI_FRICTION_EFFECT_MAX_WINDOW_MS = 14 * 24 * 3_600_000;

const share = (w: ShareWindow): number => (w.n > 0 ? w.k / w.n : 0);

function combinations(n: number, k: number): bigint {
  let value = 1n;
  for (let i = 1, end = Math.min(k, n - k); i <= end; i++) value = value * BigInt(n - i + 1) / BigInt(i);
  return value;
}

/** Fisher's conditional tail, enumerating the rarer column so near-saturated counts stay small. */
function countFallProbability(before: ShareWindow, after: ShareWindow): { pValue: number; significant: boolean } {
  const total = before.n + after.n, hits = before.k + after.k;
  const failures = total - hits;
  const complement = hits > failures;
  const k = complement ? failures : hits;
  const observed = complement ? after.n - after.k : after.k;
  const denominator = combinations(total, k);
  let mass = combinations(after.n, observed) * combinations(before.n, k - observed), numerator = mass;
  if (complement) {
    for (let x = observed, end = Math.min(after.n, k); x < end; x++) {
      mass = mass * BigInt(after.n - x) * BigInt(k - x) / (BigInt(x + 1) * BigInt(before.n - k + x + 1));
      numerator += mass;
    }
  } else {
    for (let x = observed, end = Math.max(0, k - before.n); x > end; x--) {
      mass = mass * BigInt(x) * BigInt(before.n - k + x) / (BigInt(after.n - x + 1) * BigInt(k - x + 1));
      numerator += mass;
    }
  }
  const shift = (value: bigint) => BigInt(Math.max(0, value.toString(2).length - 53));
  const a = shift(numerator), b = shift(denominator);
  const pValue = Number(numerator >> a) / Number(denominator >> b) * 2 ** Number(a - b);
  return { pValue: Math.min(1, pValue), significant: 20n * numerator <= denominator };
}

/** How long each side runs before an equal share is called a failure however sparse its counts are. Half the longest window, so
 *  that a reader holding only that much of the ledger (the overseer) still sees both sides. PRIMARY CONTROL: it settles a verdict. */
export const CI_FRICTION_EFFECT_SETTLE_WINDOW_MS = CI_FRICTION_EFFECT_MAX_WINDOW_MS / 2;

/**
 * May counts with an equal or worse share be called a failure yet? Both windows grow together from the merge, so equal evidence
 * alone settled a remedy on one round each side (W1-T19389: 1/1 before, 1/1 after, 0.1 days), when even a perfect one could not
 * have been credited. They may once no hits at all in the after window would have been a credit, or once
 * {@link CI_FRICTION_EFFECT_SETTLE_WINDOW_MS} has run.
 */
function countsCanSettle(before: ShareWindow, after: ShareWindow, windowDays: number): boolean {
  return windowDays * 86_400_000 >= CI_FRICTION_EFFECT_SETTLE_WINDOW_MS || countFallProbability(before, { k: 0, n: after.n }).significant;
}

/**
 * Did the cause's share of fix rounds fall after the remedy merged? Windows are equal: `after` runs from
 * the latest post-merge span ending now, `before` spans the same length ending at the merge (each capped at
 * {@link CI_FRICTION_EFFECT_MAX_WINDOW_MS}).
 */
export function ciFrictionRemedyEffect(rounds: readonly RemedyRound[], causeKey: string, mergedAtMs: number, nowMs: number): RemedyEffect {
  const span = Math.min(Math.max(0, nowMs - mergedAtMs), CI_FRICTION_EFFECT_MAX_WINDOW_MS);
  const before: ShareWindow = { k: 0, n: 0 };
  const after: ShareWindow = { k: 0, n: 0 };
  for (const r of rounds) {
    const t = r.at === undefined ? NaN : Date.parse(r.at);
    if (!Number.isFinite(t)) continue;
    // Pre-open rounds and fix rounds are two populations: a busy day of one must not move a cause's share of the other.
    if (isPreopenCause(r.causeKey) !== isPreopenCause(causeKey)) continue;
    const side = t >= nowMs - span && t <= nowMs ? after : t < mergedAtMs && t >= mergedAtMs - span ? before : undefined;
    if (!side) continue;
    side.n += 1;
    if (r.causeKey === causeKey) side.k += 1;
  }
  const windowDays = Math.round((span / 86_400_000) * 10) / 10;
  return judgeShareWindows(before, after, windowDays, causeKey, { noun: "round", share: `share of ${isPreopenCause(causeKey) ? "pre-open" : "fix"} rounds`, sampleUnit: "count" });
}

/**
 * The one judgement every remedy effect shares (W1-T9060): a cause's share in a before window against the same share
 * after the merge. No cause in the before window is `unmeasurable`, never a verdict; a significant one-sided fall is a
 * credit. An inconclusive decrease keeps measuring for counts and for PR-hours within the settle window.
 * Counts use an exact pointwise tail and also need {@link countsCanSettle} to debit an equal/worse share on equal exposure.
 * A significant rise in a count is a debit at once.
 */
export function judgeShareWindows(before: ShareWindow, after: ShareWindow, windowDays: number, causeKey: string,
  label: { noun: string; share: string; sampleUnit?: "count" }): RemedyEffect {
  if (label.sampleUnit === "count" && (![before, after].every(w => Number.isSafeInteger(w.k) && Number.isSafeInteger(w.n) && w.k >= 0 && w.n >= w.k)
    || !Number.isSafeInteger(before.n + after.n))) {
    return { verdict: "unmeasurable", before, after, windowDays, z: 0, reason: "invalid count evidence: nonnegative integer counts within each population are required" };
  }
  if (before.k === 0 || before.n === 0) {
    return { verdict: "unmeasurable", before, after, windowDays, z: 0, reason: `no ${causeKey} ${label.noun} in the ${windowDays}-day window before the merge, so no fall can be measured` };
  }
  const pooled = (before.k + after.k) / (before.n + after.n);
  const se = after.n > 0 ? Math.sqrt(pooled * (1 - pooled) * (1 / before.n + 1 / after.n)) : 0;
  const z = se > 0 ? (share(after) - share(before)) / se : 0;
  const fell = after.n > 0 && share(after) < share(before);
  const exact = label.sampleUnit === "count" && fell ? countFallProbability(before, after) : undefined;
  const pValue = exact?.pValue;
  const measured = pValue === undefined ? {} : { pValue };
  const pct = (w: ShareWindow) => `${(share(w) * 100).toFixed(1)}% (${w.k}/${w.n})`;
  const line = `${label.share} ${pct(before)} before, ${pct(after)} after, over ${windowDays} day(s) each side${pValue === undefined ? "" : `; pointwise exact p=${pValue.toPrecision(6)}`}`;
  const significant = label.sampleUnit === "count" ? exact?.significant === true : z <= ONE_SIDED_Z;
  if (after.n > 0 && significant) return { verdict: "credit", before, after, windowDays, z, ...measured, reason: `fell: ${line}` };
  if (label.sampleUnit === "count" && fell) return { verdict: "pending", before, after, windowDays, z, ...measured, reason: `measuring: ${line}` };
  if (fell && windowDays * 86_400_000 < CI_FRICTION_EFFECT_SETTLE_WINDOW_MS) {
    return { verdict: "pending", before, after, windowDays, z, reason: `measuring: ${line}` };
  }
  // Equal evidence: the after window has seen as many rounds as the before window needed to show
  // the cause `before.k` times. A remedy is never debited on less evidence than it was filed on.
  const expectedAfter = share(before) * after.n;
  const isCount = label.sampleUnit === "count";
  // A significant rise is a failure on any exposure: the same exact test that credits a fall.
  const rose = isCount && share(after) > share(before) && countFallProbability(after, before).significant;
  if (rose || (expectedAfter >= before.k && (!isCount || countsCanSettle(before, after, windowDays)))) return { verdict: "debit", before, after, windowDays, z, reason: `did not fall: ${line}` };
  return { verdict: "pending", before, after, windowDays, z, reason: `measuring: ${line}` };
}

// ── The reopen ladder ──────────────────────────────────────────────────────────────────────

export type CiFrictionCauseState =
  /** No task carries this cause at an open rung: draft it at `rung`. `prior` is what the last rung tried. */
  | { state: "draft"; key: string; rung: number; prior?: { task: CiFrictionRemedyTask; effect?: RemedyEffect } }
  /** A task is queued, blocked by the judge, or building. */
  | { state: "in_progress"; key: string; task: CiFrictionRemedyTask }
  /** The remedy merged and its effect is still being measured. */
  | { state: "measuring"; key: string; task: CiFrictionRemedyTask; effect: RemedyEffect }
  /** The remedy merged and the cause's share fell. */
  | { state: "resolved"; key: string; task: CiFrictionRemedyTask; effect: RemedyEffect }
  /** A person or the judge retired the last record; a retirement is a decision, never re-drafted. */
  | { state: "retired"; key: string; task: CiFrictionRemedyTask }
  /** The ladder ran out: a person decides. */
  | { state: "escalate"; key: string; rung: number; prior: { task: CiFrictionRemedyTask; effect?: RemedyEffect } };

const isOpen = (t: CiFrictionRemedyTask): boolean => !t.retired && t.status !== "merged" && t.mergedAt === undefined;

/**
 * Where one cause stands, from every plan task naming it and the rounds the gardener priced. Only the
 * HIGHEST rung decides: a lower rung's outcome is history the higher rung already carries.
 */
export function ciFrictionCauseState(
  key: string,
  tasks: readonly CiFrictionRemedyTask[],
  rounds: readonly RemedyRound[],
  nowMs: number,
  receipts: ReadonlySet<string> = new Set(),
): CiFrictionCauseState {
  const mine = tasks.filter((t) => parseCiFrictionOrigin(t.origin)?.key === key);
  if (mine.length === 0) {
    // A filing PR that landed (a receipt) but whose shard is not on main yet still holds rung 1.
    return receipts.has(ciFrictionRungOrigin(key, 1))
      ? { state: "in_progress", key, task: { id: "(filing PR open)", origin: ciFrictionRungOrigin(key, 1), status: "filing", retired: false, files: [] } }
      : { state: "draft", key, rung: 1 };
  }
  const open = mine.find(isOpen);
  if (open) return { state: "in_progress", key, task: open };
  const top = [...mine].sort((a, b) => remedyRung(b) - remedyRung(a) || (Date.parse(b.mergedAt ?? "") || 0) - (Date.parse(a.mergedAt ?? "") || 0))[0]!;
  const rung = remedyRung(top);
  // Every rung that already has a record is spoken for; a reopened draft takes the next free one.
  const nextFree = (from: number): number => {
    let r = Math.max(1, from);
    // A receipt holds a rung only until its record reaches main; from then the record decides, and a
    // docs-only record holds no rung (2026-10-02: every reopened cause skipped to rung 2 on its receipt).
    const held = (origin: string) => receipts.has(origin) && !mine.some((t) => t.origin === origin);
    while (held(ciFrictionRungOrigin(key, r)) || mine.some((t) => parseCiFrictionOrigin(t.origin)?.rung === r && !isDocOnlyRemedy(t))) r += 1;
    return r;
  };
  if (top.retired && top.mergedAt === undefined) {
    // A docs-only record that a person retired was retiring the doc, not the cause.
    return rung === 0 ? { state: "draft", key, rung: nextFree(1), prior: { task: top } } : { state: "retired", key, task: top };
  }
  if (rung === 0) return { state: "draft", key, rung: nextFree(1), prior: { task: top } };
  const mergedAtMs = Date.parse(top.mergedAt ?? "");
  if (!Number.isFinite(mergedAtMs)) {
    // Status says merged but no trailer names the build: measure nothing, wait for the trailer.
    return { state: "in_progress", key, task: top };
  }
  const effect = ciFrictionRemedyEffect(rounds, key, mergedAtMs, nowMs);
  if (effect.verdict === "credit") return { state: "resolved", key, task: top, effect };
  if (effect.verdict === "debit") {
    const next = nextFree(rung + 1);
    return next >= CI_FRICTION_ESCALATE_RUNG
      ? { state: "escalate", key, rung: next, prior: { task: top, effect } }
      : { state: "draft", key, rung: next, prior: { task: top, effect } };
  }
  return { state: "measuring", key, task: top, effect };
}

// ── Locating the owner of a cause ──────────────────────────────────────────────────────────

export interface OwnerSearch {
  /** Files under `src/` or `scripts/` (never tests, docs or plan) containing `term` literally as a whole token, each
   *  with its hit count. */
  filesContaining: (term: string) => Array<{ file: string; hits: number }>;
  fileExists: (file: string) => boolean;
  readSource?: (file: string) => string | undefined;
  /** Tracked test suites containing a literal candidate import name, from the same tree as `readSource`. */
  testFilesContaining?: (term: string) => string[];
  pin?: () => OwnerSearch;
  workflowOwner?: (family: string) => CiFrictionOwner | undefined;
  /** The checks `workflowOwner` resolved to no owner because a workflow could not be read or told apart, and why. */
  workflowGaps?: () => Array<{ family: string; reason: string }>;
  evidence?: (key: string, details: readonly string[], owner?: CiFrictionOwner) => CiFrictionOwnershipEvidence;
  /** The pull request whose merge added `file`, from that commit's `(#N)` subject; undefined when history does not say. */
  addedByPr?: (file: string) => number | undefined;
}

export interface CiFrictionOwnershipEvidence {
  fingerprint: string;
  revision: string;
}

export interface CiFrictionOwner {
  /** The code a remedy must change, most-implicated first (at most two). */
  files: string[];
  /** One line per file: the literal that tied it to the cause. */
  why: string[];
  /** A failing test the cause's rounds name, when they name one — evidence, not a file to edit. */
  failingTest?: string;
}

/** Prefer the failing suite when it exercises the effective owner, then search the pinned suites. */
export function remedyProofSuite(owner: CiFrictionOwner, search: OwnerSearch): string | undefined {
  const file = owner.files[0]!;
  const importsOwner = (suite: string): boolean => /^test\/(?!fixtures\/)[\w./-]+\.test\.ts$/.test(suite) &&
    testSourcePaths(suite, search.readSource?.(suite), { runtimeOnly: true }).includes(file);
  const failing = owner.failingTest;
  if (failing && search.fileExists(failing) && importsOwner(failing)) return failing;
  return search.testFilesContaining?.(basename(file, extname(file))).find(importsOwner);
}

const OWNER_LIMIT = 2;
const PREOPEN_GATE_SOURCE = "src/lib/preopen-gate.ts";
/** Counts a build worker's saved edits before it finishes (`SAVED_EDITS_COUNTS_COMMAND` in compaction.ts). */
const WORKER_COUNT_SOURCE = "scripts/census-precheck.mjs";

function ciLogSignatures(check: string, detail: string): string[] {
  const own: string[] = [];
  for (const part of detail.split(/ — |; /)) {
    const signature = /^(.+?): (.+)$/.exec(part);
    if (!signature) continue;
    const namedFamily = signature[1]!.replace(/\s*\(\d+\/\d+\)$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    if (namedFamily === check) own.push(signature[2]!);
  }
  return own;
}

/** The search terms a cause's own rounds supply: the stable head of a refusal's reason, a check's name. */
export function ownerSearchTerms(key: string, details: readonly string[]): string[] {
  const [kind, ...rest] = key.split(":");
  const name = rest.join(":");
  const terms: string[] = [];
  if (kind === "fix_refusal") {
    for (const d of details) {
      if (censusRefusalWithoutMechanism(key, [d])) continue;
      const diagnostic = key === "fix_refusal:census-precheck" ? d.replace(/^census-precheck:\s*/, "") : d;
      const head = diagnostic.split(/ — |: /)[0]!.replace(/\b[0-9a-f]{7,40}\b/g, "").trim();
      if (head.length >= 12) terms.push(head);
    }
  } else if (kind === "check") {
    const [first, family] = name.split(":");
    const check = first === "ci-log" && family ? family : first!;
    if (first === "ci-log") for (const detail of details) terms.push(...ciLogSignatures(check, detail));
    terms.push(check);
  } else if (kind === "main_merge") {
    terms.push(name);
  }
  return [...new Set(terms)];
}

/** A bare required review verdict locates a producer, not the mechanism a repair must change. */
export function reviewStatusWithoutMechanism(key: string, details: readonly string[]): boolean {
  return key === "check:ci-log:remudero-review" && ownerSearchTerms(key, details).length === 1;
}

/** Missing source coverage is a predicate refusal, not evidence that its verdict producer is defective. */
export function coverageRefusalWithoutMechanism(key: string, details: readonly string[]): boolean {
  return key.startsWith("check:ci-log:") && details.some(detail => /\bdiff-coverage:\s*BLOCKED\b/i.test(detail));
}

/** A branch finding's warning identifies the scanner reporter, not a defect in that reporter. */
export function scannerWarningWithoutMechanism(key: string, details: readonly string[]): boolean {
  const family = /^check:ci-log:(codeql-alert-\d+-[^:]+)(?::|$)/.exec(key)?.[1];
  return family !== undefined && details.some(detail =>
    ciLogSignatures(family, detail).some(signature => /^UNTRUSTED SCANNER EVIDENCE:/.test(signature)));
}

/** A census growth finding identifies a refused branch, not a defect in the aggregate reporter. */
export function censusRefusalWithoutMechanism(key: string, details: readonly string[]): boolean {
  return key === "fix_refusal:census-precheck" && details.length > 0 && details.every(detail =>
    /\bcensus-precheck: this branch grows \d+ census count\(s\) CI will refuse:/.test(detail));
}

/**
 * The code that owns a cause. A refusal is owned by whatever raises its reason; a CI check by the
 * scripts and source that name it; a main-merge cause by the file it conflicts on. `undefined` when
 * nothing can be located — the cause then goes to a person, never to a docs-only record.
 */
export function locateCiFrictionOwner(key: string, details: readonly string[], search: OwnerSearch): CiFrictionOwner | undefined {
  if (scannerWarningWithoutMechanism(key, details)) return undefined;
  if (key === "fix_refusal:census-precheck") {
    details = details.filter(detail => !censusRefusalWithoutMechanism(key, [detail]));
    if (details.length === 0) return undefined;
  }
  if (key.startsWith("hand_fix:")) {
    const file = key.slice("hand_fix:".length);
    // The remedy generator cannot remedy itself: its hand fixes are judgment edits, so a task filed
    // against this file would only be repaired by hand again. No owner sends the cause to a person.
    if (file === CI_FRICTION_REMEDY_SOURCE) return undefined;
    return /^(src|scripts)\/[\w./-]+$/.test(file) && !file.split("/").includes("..") && search.fileExists(file)
      ? { files: [file], why: [`${file}: repaired by hand in multiple distinct merged PRs`] } : undefined;
  }
  if (key.startsWith("conflict:")) {
    const file = key.slice("conflict:".length);
    if (!conflictRemedyFile(file) || !search.fileExists(file)) return undefined;
    const readers = conflictFileReaders(file, search);
    return readers.length === 0 ? undefined
      : { files: [file, ...readers], why: [`${file}: merge conflicts on it cost these rounds`, ...readers.map((reader) => `${reader}: opens ${file}`)] };
  }
  // The step's own checker is not at fault. A build worker counts its saved edits before it finishes (#24736), so a census
  // that still fails here is one the count missed, and the count comes first. That includes a failure of the count itself
  // (`census-precheck`, `census-precheck:counts`). Any other step is owned by the code that hands it back.
  if (isPreopenCause(key)) {
    const candidates = [
      ...(/[:-]census(?:-|$)/.test(key) ? [[WORKER_COUNT_SOURCE, "the count a build worker runs on its saved edits; a census it misses fails only after the build is finished"]] : []),
      [PREOPEN_GATE_SOURCE, "runs the check before the pull request opens and hands a failure back to the worker"],
    ].filter(([file]) => search.fileExists(file!));
    return candidates.length > 0 ? { files: candidates.map(([file]) => file!), why: candidates.map(([file, why]) => `${file}: ${why}`) } : undefined;
  }
  const logFamily = key.startsWith("check:ci-log:") ? key.split(":")[2] : undefined;
  const testPath = key.startsWith("check:")
    ? [key, ...(logFamily ? details.flatMap((d) => ciLogSignatures(logFamily, d)) : details)].map((d) => /(test\/[\w./-]+\.test\.[mc]?[jt]s)/.exec(d)?.[1]).find((p): p is string => p !== undefined && !p.split("/").includes(".."))
    : undefined;
  if (key.startsWith("main_merge:")) {
    const file = key.slice("main_merge:".length);
    return search.fileExists(file) ? { files: [file], why: [`${file}: main merged into the PR over a change to it`] } : undefined;
  }
  if (!testPath && coverageRefusalWithoutMechanism(key, details)) return undefined;
  const terms = ownerSearchTerms(key, details);
  const family = key.startsWith("check:") ? terms.at(-1) : undefined;
  const distinctive = family && key.startsWith("check:ci-log:") ? terms.slice(0, -1) : [];
  const infrastructure = distinctive.some(term =>
    !/^test\/[\w./-]+\.test\.[mc]?[jt]s$/.test(term) &&
    /^(?:timed out\b|pool (?:defect|failure)\b|red with no failing test\b|COVERAGE-REPORT-FAILED\b)|\bartifacts?\b/i.test(term));
  if (family && infrastructure) {
    const workflow = search.workflowOwner?.(family);
    return workflow ? { ...workflow, ...(testPath ? { failingTest: testPath } : {}) } : undefined;
  }
  if (testPath && search.fileExists(testPath)) {
    const source = testSourcePaths(testPath, search.readSource?.(testPath), { runtimeOnly: true })
      .find(file => /^(src|scripts)\//.test(file) && !file.split("/").includes("..") && search.fileExists(file));
    return {
      files: source ? [source, testPath] : [testPath],
      why: [...(source ? [`${source}: ${testPath} imports it`] : []), `${testPath}: named by the failing check`],
      failingTest: testPath,
    };
  }
  if (reviewStatusWithoutMechanism(key, details)) return undefined;
  const generic = (term: string) => /^(ci|test|tests|coverage|build|check|checks)$/i.test(term.replace(/\s*\(\d+\/\d+\)\s*$/, "").trim());
  const signatures = distinctive.filter(term => !generic(term)).map(term => ({ term, files: search.filesContaining(term) })).filter(m => m.files.length > 0);
  const workflow = signatures.length === 0 && family ? search.workflowOwner?.(family) : undefined;
  if (workflow) return { ...workflow, ...(testPath ? { failingTest: testPath } : {}) };
  let matches = signatures.length > 0 ? signatures : terms.filter(term => !generic(term)).map((term) => ({ term, files: search.filesContaining(term) })).filter((m) => m.files.length > 0);
  if (matches.length === 0 && key.startsWith("fix_refusal:")) {
    const prefixes = [...new Set(terms.flatMap((term) => {
      const diagnostic = term.indexOf(" (");
      return diagnostic >= 12 ? [term.slice(0, diagnostic)] : [];
    }))];
    matches = prefixes.map((term) => ({ term, files: search.filesContaining(term) })).filter((match) => match.files.length > 0);
  }
  // Specificity is relative to this cause's own search, measured in distinct files, not hit volume.
  const breadth = (m: typeof matches[number]) => new Set(m.files.map((f) => f.file)).size;
  const narrowest = Math.min(...matches.map(breadth));
  let specific = matches.filter((m) => breadth(m) === narrowest);
  // A located signature wins a tie with the check family; an unmatched signature adds no evidence.
  if (key.startsWith("check:ci-log:") && specific.some((m) => m.term !== terms.at(-1))) {
    specific = specific.filter((m) => m.term !== terms.at(-1));
  }
  const scores = new Map<string, { hits: number; term: string }>();
  for (const { term, files } of specific) {
    for (const { file, hits } of files) {
      const prior = scores.get(file);
      if (!prior || hits > prior.hits) scores.set(file, { hits, term });
    }
  }
  const ranked = [...scores.entries()].sort((a, b) => b[1].hits - a[1].hits || a[0].localeCompare(b[0])).slice(0, OWNER_LIMIT);
  if (ranked.length === 0) return undefined;
  return {
    files: ranked.map(([file]) => file),
    why: ranked.map(([file, s]) => `${file}: names "${s.term}" (${s.hits} line(s))`),
    ...(testPath ? { failingTest: testPath } : {}),
  };
}

// ── The evidence pack ──────────────────────────────────────────────────────────────────────

export interface EvidenceRound {
  pr: number;
  at: string;
  detail: string;
}

/** The latest `limit` rounds of one cause, newest first, one per pull request. */
export function ciFrictionEvidence(rounds: readonly RemedyRound[], causeKey: string, limit = 5): EvidenceRound[] {
  const seen = new Set<number>();
  return rounds
    .filter((r) => r.causeKey === causeKey && r.at !== undefined)
    .sort((a, b) => b.at!.localeCompare(a.at!))
    .filter((r) => (seen.has(r.pr) ? false : (seen.add(r.pr), true)))
    .slice(0, limit)
    .map((r) => ({ pr: r.pr, at: r.at!, detail: (r.detail ?? "").slice(0, 200) }));
}

/** The rationale a drafted remedy carries: the cause, its evidence, its owner and its history. */
export function ciFrictionRemedyRationale(input: {
  key: string;
  minutes: number;
  rounds: number;
  prs: number;
  owner: CiFrictionOwner;
  evidence: readonly EvidenceRound[];
  prior?: { task: CiFrictionRemedyTask; effect?: RemedyEffect };
}): string[] {
  const { key, owner, prior } = input;
  return [
    `MEASURED by the ci-friction gardener: ${key} cost ${input.minutes} PR minute(s) (seven-day half-life) across ${input.rounds} ${isPreopenCause(key) ? "pre-open" : "fix"} round(s) on ${input.prs} pull request(s).`,
    "",
    "WHERE IT COMES FROM:",
    ...owner.why.map((w) => `- ${w}`),
    ...(owner.failingTest ? [`- the rounds name a failing test: ${owner.failingTest}`] : []),
    "",
    "RECENT ROUNDS (newest first):",
    ...(input.evidence.length > 0 ? input.evidence.map((e) => `- PR #${e.pr} at ${e.at}: ${e.detail || "(no detail recorded)"}`) : ["- (none recorded)"]),
    ...(prior
      ? [
          "",
          `WHAT THE LAST RUNG TRIED: ${prior.task.id} (${isDocOnlyRemedy(prior.task) ? `a docs-only record, which changed no code path; its advice is under ${prior.task.origin} in ${CI_FRICTION_REMEDIES_DOC}` : `files ${prior.task.files.join(", ")}`})` +
            (prior.effect ? ` — ${prior.effect.reason}.` : "."),
          "Do something structurally different from it.",
        ]
      : []),
    "",
    "WHAT COUNTS AS A REMEDY: a change to the code path above so that this round is never dispatched, or is self-healed",
    `without spending ${isPreopenCause(key) ? "another model round before the pull request opens" : "a fix round"}. A paragraph in docs is not a remedy. After merge the gardener measures this cause's`,
    `share of all ${isPreopenCause(key) ? "pre-open" : "fix"} rounds in equal windows before and after; if it does not fall, the cause reopens one rung up.`,
  ];
}

// ── Replay ─────────────────────────────────────────────────────────────────────────────────

export interface ReplayStep {
  at: string;
  /** The costliest causes and where each stood at this instant. */
  causes: Array<{ key: string; minutes: number; state: CiFrictionCauseState["state"]; rung?: number; verdict?: RemedyVerdict }>;
  /** What the gardener would do: the costliest cause in `draft` or `escalate`. */
  next?: { key: string; state: "draft" | "escalate"; rung: number };
}

/**
 * Replay the ladder over a past window: at each step only the rounds and the plan as they stood then
 * are visible (a task exists from `filedAt`, a build counts from its `mergedAt`).
 */
export function replayCiFrictionLadder(input: {
  fromMs: number;
  toMs: number;
  stepMs: number;
  /** Rounds priced from the whole ledger, each with its time. */
  rounds: readonly RemedyRound[];
  /** Ranks causes from the rounds visible at a step (the gardener's own pricing, injected). */
  price: (visible: readonly RemedyRound[], nowMs: number) => Array<{ key: string; minutes: number }>;
  /** Every ci-friction task with the time its shard reached main. */
  tasks: ReadonlyArray<CiFrictionRemedyTask & { filedAt: string; retiredAt?: string }>;
  top?: number;
  /** Count each step's own action as filed (a queued record holding its cause), so the next step moves
   *  on to the next cause the way a live gardener would. Default true. */
  simulateFilings?: boolean;
}): ReplayStep[] {
  const steps: ReplayStep[] = [];
  const own: Array<CiFrictionRemedyTask & { filedAt: string; retiredAt?: string }> = [];
  for (let t = input.fromMs; t <= input.toMs; t += input.stepMs) {
    const visible = input.rounds.filter((r) => r.at !== undefined && Date.parse(r.at) <= t);
    const asOf = [...input.tasks, ...own]
      .filter((task) => Date.parse(task.filedAt) <= t)
      .map((task) => {
        const merged = task.mergedAt !== undefined && Date.parse(task.mergedAt) <= t;
        const retired = task.retired && (task.retiredAt === undefined || Date.parse(task.retiredAt) <= t);
        return { ...task, status: merged ? "merged" : "queued", retired, ...(merged ? {} : { mergedAt: undefined }) };
      });
    const priced = input.price(visible, t).slice(0, input.top ?? 8);
    const causes = priced.map(({ key, minutes }) => {
      const s = ciFrictionCauseState(key, asOf, visible, t);
      return {
        key,
        minutes,
        state: s.state,
        ...(s.state === "draft" || s.state === "escalate" ? { rung: s.rung } : {}),
        ...("effect" in s && s.effect ? { verdict: s.effect.verdict } : s.state === "draft" && s.prior?.effect ? { verdict: s.prior.effect.verdict } : {}),
      };
    });
    const pick = priced
      .map(({ key }) => ciFrictionCauseState(key, asOf, visible, t))
      .find((s): s is Extract<CiFrictionCauseState, { state: "draft" | "escalate" }> => s.state === "draft" || s.state === "escalate");
    steps.push({ at: fixedClock(t).iso(), causes, ...(pick ? { next: { key: pick.key, state: pick.state, rung: pick.rung } } : {}) });
    if (pick && input.simulateFilings !== false) {
      own.push({ id: `replay-${own.length + 1}`, origin: ciFrictionRungOrigin(pick.key, pick.rung), status: "queued", retired: false, files: ["(replayed filing)"], filedAt: fixedClock(t).iso() });
    }
  }
  return steps;
}
