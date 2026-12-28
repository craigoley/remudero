import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
// @ts-expect-error shared plain .mjs lookup has no declaration file.
import { manifestEntryFor, mergeDurations, reportManifestFallbacks } from "../../scripts/test-tier-manifest.mjs";

import { fixedClock, systemClock, type Clock } from "./clock.js";
import { readFileIfExists, writeAtomic } from "./fs-race-safe.js";
import { gardenLedgerBucket, runGardenAsync, type GardenAction, type GardenCheckout, type GardenerDeps, type GardenLandOpts, type GardenSpec } from "./gardener.js";
import { baseReproductionFiles, RULE_CHECKS_CHECK } from "./base-reproduction.js";
import { ghJsonAsync, ghLinesAsync, ghTextAsync } from "./github-transport.js";
import { retryTransientGhRead } from "./garden-registry.js";
import { ledgerRotationDigests, readLedgerUnionRecordsSync, type LedgerGrepFsDeps, type LedgerRotationHook } from "./ledger-union.js";
import { FLAKE_INCIDENT_POLICY, flakeIncidentOriginFile } from "./flake-incident-gardener.js";

/**
 * lib/test-gardener.ts (W1-T4112) — the test suite tends itself.
 *
 * scripts/test-tier-manifest.json holds hundreds of never-measured `0` placeholders, CI's own
 * `--propose` output lives seven days as an artifact nobody adopts, and `test-with-retry.mjs`'s
 * FLAKE-RETRY evidence used to live on stdout only (fixed alongside this file — see that script's
 * own W1-T4112 note). Each pass proposes ONE class of change as ONE pull request, every value read
 * from scripts/test-tier-manifest.mjs's OWN functions or the fleet's OWN ledger, never a guess:
 *
 *   - ADOPT-DURATIONS: rows a rolling median of CI runs settles outside the measured noise band
 *     ({@link settleDurationRows}), landed when they move a shard or give a first value, and at
 *     most about once a day — judged by SHARD SKEW.
 *   - RETIER-FLAKER: a file the ledger's `test.flake_retry` rows show retried at least
 *     {@link RETIER_THRESHOLD} times, forced to the slow tier — judged by RETRY COUNT.
 *   - SHRINK-BASELINE: the same settled rows, read only when NOT material, for a row measured
 *     lower than committed — a one-way baseline shrunk downward — judged by BASELINE SIZE.
 *   - LIST-RECENT-REDS (W1-T17921): the suites that failed in pull requests' ci.yml runs in the last
 *     week, kept in {@link RECENT_RED_SUITES_PATH} for the author preflight's order — judged by its PR.
 *
 * All four are `review` classes (gardener.ts): judged by whether their PR merges, never a
 * synthetic pass/fail this module invents.
 */

export type TestGardenClass = "adopt-durations" | "retier-flaker" | "shrink-baseline" | "list-recent-reds";
export const TEST_GARDEN_CLASSES: readonly TestGardenClass[] = ["adopt-durations", "retier-flaker", "shrink-baseline", "list-recent-reds"];

/** PRIMARY CONTROL — the count RETIER-FLAKER itself acts on, not a guard against some other
 *  mechanism's failure. A repeat flaker: recorded at least this many `test.flake_retry` rows for
 *  the same file. One is a fluke a healthy retry already absorbed; three is a pattern worth moving
 *  off the fast lane's shard balance, chosen well below the handful of retries a genuinely unstable
 *  file accrues over even a single day of PRs and well above the one-off a passing retry already
 *  resolves. */
export const RETIER_THRESHOLD = 3;

export type ManifestEdit = { kind: "row"; key: string; to: number };

export interface TestGardenAction extends GardenAction<TestGardenClass> {
  /** The duration ledger, or the list of recently red suites, this action edits. */
  file: string;
  edit: ManifestEdit;
}

export interface TestGardenInventory {
  candidates: TestGardenAction[];
}

interface TestManifest {
  thresholdMs: number;
  files: Record<string, number>;
}

/** The ratchet's own measurement and evaluation functions. It is an ES module under scripts/, so
 *  it loads once, asynchronously, before the (synchronous) gardener runs — same convention as
 *  {@link import("./gate-gardener.js").loadGateProbes}. */
export interface TestManifestProbe {
  DEFAULT_MANIFEST_RELATIVE_PATH: string;
  DEFAULT_CI_SHARD_COUNT: number;
  loadManifest: (path: string) => TestManifest;
  writeManifest: (path: string, manifest: TestManifest) => void;
  listTestFiles: (root: string) => string[];
  proposalIsMaterial: (committed: TestManifest, proposed: TestManifest, shardCount?: number) => boolean;
  balanceFilesByDuration: (files: string[], manifest: TestManifest, shardCount: number) => string[][];
  tierFiles: (files: string[], manifest: TestManifest) => { fast: string[]; slow: string[] };
  summarizeShardBalance: (
    files: string[],
    manifest: TestManifest,
    shardCount: number,
    balanced: string[][],
  ) => { shardSpreadMs: number; selectedMeanDurationMs: number; slowestShardDurationMs: number };
}

export async function loadTestManifestProbe(root: string): Promise<TestManifestProbe> {
  return (await import(pathToFileURL(join(root, "scripts/test-tier-manifest.mjs")).href)) as TestManifestProbe;
}

/** Where CI's `--propose` output would need to land for this gardener to see it as an adoption
 *  candidate — the artifact-download half of the gap this task's title names ("CI's `--propose`
 *  output lives 7 days as an artifact and is never adopted") is left for a follow-up (see this
 *  task's PR body); this is the ONE path both halves agree on. */
export function testManifestProposalPath(stateDir: string, prefix = TEST_MANIFEST_PROPOSAL_ARTIFACT): string {
  return join(stateDir, `${prefix}.json`);
}

interface DurationLedger {
  manifestPath: string;
  artifact: string;
  proposalFile: string;
  statePrefix: string;
}

function durationLedgers(fastManifestPath = "scripts/test-tier-manifest.json"): DurationLedger[] {
  return [
    { manifestPath: fastManifestPath, artifact: TEST_MANIFEST_PROPOSAL_ARTIFACT,
      proposalFile: "test-tier-manifest.next.json", statePrefix: TEST_MANIFEST_PROPOSAL_ARTIFACT },
    { manifestPath: "scripts/test-tier-coverage-manifest.json", artifact: "test-tier-coverage-manifest-proposal",
      proposalFile: "test-tier-coverage-manifest.next.json", statePrefix: "test-tier-coverage-manifest-proposal" },
  ];
}

const rowTarget = (probe: TestManifestProbe, file: string): string => `${probe.DEFAULT_MANIFEST_RELATIVE_PATH}#${file}`;

/** How many CI proposals the rolling median reads. Odd, so the median is a real observation; about
 *  half a day of main pushes (15 on 2026-09-29); and the chance a correct committed row sits outside
 *  all seven observations by run-to-run noise alone is 2 x 0.5^7, under 2%. */
export const DURATION_WINDOW_RUNS = 7;

/** Roughly one duration adoption a day: a manifest commit younger than this holds the next one back
 *  unless it is urgent. On 2026-09-29 five adopt-durations PRs merged in three hours, each
 *  rewriting about 2,100 rows of run-to-run noise on a known conflict hotspot. */
export const DURATION_ADOPTION_CADENCE_MS = 24 * 3_600_000;

/** PRIMARY CONTROL — an urgent manifest PR must save at least one minute of fast-lane wall time. */
export const MIN_URGENT_DURATION_SAVING_MS = 60_000;

export type SettledRowKind = "first" | "tier" | "drift";
export interface SettledRow { file: string; from: number | undefined; to: number; kind: SettledRowKind }

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

/** Two significant figures: a stored duration claims no more precision than its noise allows. */
export function roundDurationMs(ms: number): number {
  if (!(ms > 0)) return 0;
  const step = 10 ** Math.max(0, Math.floor(Math.log10(ms)) - 1);
  return Math.round(ms / step) * step;
}

/**
 * The rows a window of CI proposals says really moved, and the fleet-wide noise band they were
 * judged against. The band is the median, over every file observed at least three times, of that
 * file's robust spread (1.4826 x MAD of log duration), so it is measured, never chosen. A row moves:
 *   - FIRST: a placeholder (absent or 0) takes the median of its observations;
 *   - otherwise only once the window is full, EVERY observation lies on one side of the committed
 *     value (its own envelope) and the median sits outside the band — hysteresis, so a row adopted
 *     at its median stays put until the evidence moves as a whole;
 *   - a TIER move additionally needs the whole envelope past the slow threshold, so a file near
 *     the boundary never flips back and forth. A row pinned at the threshold is held
 *     until a quiet flake window makes it eligible for measurement again.
 */
export function settleDurationRows(
  committed: TestManifest,
  observations: Array<Record<string, number>>,
  knownFiles: ReadonlySet<string>,
  quietPinnedFiles: ReadonlySet<string> = new Set(),
): { rows: SettledRow[]; bandLog: number; full: boolean } {
  const full = observations.length >= DURATION_WINDOW_RUNS;
  const current = { files: Object.fromEntries([...knownFiles].map(file => [file, file])) };
  const byFile = new Map<string, number[]>();
  for (const run of observations) {
    const perRun = new Map<string, number>();
    for (const [recordedFile, ms] of Object.entries(run)) {
      const file = manifestEntryFor(current, recordedFile) as string | undefined;
      if (file === undefined || !(ms > 0)) continue;
      perRun.set(file, Math.max(perRun.get(file) ?? 0, ms));
    }
    for (const [file, ms] of perRun) byFile.set(file, [...(byFile.get(file) ?? []), ms]);
  }
  const spreads: number[] = [];
  for (const obs of byFile.values()) {
    if (obs.length < 3) continue;
    const logs = obs.map(Math.log);
    const m = median(logs);
    spreads.push(1.4826 * median(logs.map((l) => Math.abs(l - m))));
  }
  const bandLog = spreads.length > 0 ? median(spreads) : 0;
  const threshold = committed.thresholdMs;
  const rows: SettledRow[] = [];
  for (const [file, obs] of byFile) {
    const from = manifestEntryFor(committed, file) as number | undefined;
    const to = roundDurationMs(median(obs));
    if (!(typeof from === "number" && from > 0)) {
      rows.push({ file, from, to, kind: "first" });
      continue;
    }
    if (!full || (from === threshold && !quietPinnedFiles.has(file))) continue;
    const lo = Math.min(...obs);
    const hi = Math.max(...obs);
    if (from >= lo && from <= hi) continue;
    if (Math.abs(Math.log(to / from)) <= bandLog) continue;
    const slowBefore = from >= threshold;
    const slowAfter = to >= threshold;
    if (slowBefore !== slowAfter && (slowAfter ? lo < threshold : hi >= threshold)) continue;
    rows.push({ file, from, to, kind: slowBefore !== slowAfter ? "tier" : "drift" });
  }
  return { rows: rows.sort((a, b) => a.file.localeCompare(b.file)), bandLog, full };
}

/** The fast lane's slowest shard — the wall time a pull request waits on — when `assign` picks the
 *  tiers and shards and `weigh` says what each file really costs. */
function fastLaneSlowestMs(probe: TestManifestProbe, assign: TestManifest, weigh: TestManifest, testFiles: string[]): number {
  const { fast } = probe.tierFiles(testFiles, assign);
  const shards = Math.max(1, Math.min(probe.DEFAULT_CI_SHARD_COUNT, fast.length || 1));
  return probe.summarizeShardBalance(fast, weigh, shards, probe.balanceFilesByDuration(fast, assign, shards)).slowestShardDurationMs;
}

/**
 * ADOPT-DURATIONS and SHRINK-BASELINE, both from {@link settleDurationRows}, never from one run's
 * numbers. The settled rows are ADOPTED when they change a shard assignment or give a file its first
 * real value (`proposalIsMaterial`); otherwise their downward half SHRINKS the baseline. Either is
 * held while `recent` (a manifest commit inside {@link DURATION_ADOPTION_CADENCE_MS}) unless it is
 * URGENT: judged by the settled durations, landing it shortens the fast lane's slowest shard by more
 * than the measured noise band.
 */
export function durationCandidates(
  probe: TestManifestProbe,
  committed: TestManifest,
  observations: Array<Record<string, number>>,
  testFiles: string[],
  shardCount: number,
  recent: boolean,
  quietPinnedFiles: ReadonlySet<string> = new Set(),
): TestGardenAction[] {
  const settledRows = settleDurationRows(committed, observations, new Set(testFiles), quietPinnedFiles);
  const { bandLog, full } = settledRows;
  const rows = recent ? settledRows.rows.filter(row => row.kind !== "drift") : settledRows.rows;
  if (rows.length === 0) return [];
  const settled: TestManifest = mergeDurations(committed, Object.fromEntries(rows.map(r => [r.file, r.to])));
  if (recent) {
    const before = fastLaneSlowestMs(probe, committed, settled, testFiles);
    const after = fastLaneSlowestMs(probe, settled, settled, testFiles);
    const noiseMs = before * (1 - Math.exp(-bandLog));
    if (!(full && before - after >= Math.max(MIN_URGENT_DURATION_SAVING_MS, noiseMs))) return [];
  }
  const runs = `the median of ${observations.length} CI run(s)`;
  if (probe.proposalIsMaterial(committed, settled, shardCount)) {
    const before = probe.summarizeShardBalance(testFiles, committed, shardCount, probe.balanceFilesByDuration(testFiles, committed, shardCount));
    const after = probe.summarizeShardBalance(testFiles, settled, shardCount, probe.balanceFilesByDuration(testFiles, settled, shardCount));
    return rows.map(({ file, from, to, kind }) => ({
      class: "adopt-durations",
      target: rowTarget(probe, file),
      file: probe.DEFAULT_MANIFEST_RELATIVE_PATH,
      edit: { kind: "row", key: file, to },
      reason: `Adopting narrows the slowest shard's skew from ${before.shardSpreadMs}ms to ${after.shardSpreadMs}ms (${kind}: was ${from ?? 0}ms, ${runs} ${to}ms).`,
    }));
  }
  const totalBefore = Object.values(committed.files ?? {}).reduce((sum, ms) => sum + ms, 0);
  return rows
    .filter(({ from, to }) => typeof from === "number" && to < from)
    .map(({ file, from, to }) => ({
      class: "shrink-baseline",
      target: rowTarget(probe, file),
      file: probe.DEFAULT_MANIFEST_RELATIVE_PATH,
      edit: { kind: "row", key: file, to },
      reason: `Recorded ${from}ms; ${runs} measured ${to}ms — shrinking the manifest's total baseline size from ${totalBefore}ms.`,
    }));
}

interface FlakeEvidence {
  runs: Map<string, Set<number>>;
  lastRetry: Map<string, number>;
  incidents: Map<string, string>;
  complete: boolean;
}

/** The two steps the flake evidence reads. */
export const TEST_GARDEN_FLAKE_STEPS: readonly string[] = ["test.flake_retry", "flake_incident.filed"];
/** Bump whenever {@link testGardenRotationDigests}' reduce changes. */
export const TEST_GARDEN_DIGEST_VERSION = "1";
export const TEST_GARDEN_FLAKE_DIGEST_HOLDER = "test-garden.flake";

/**
 * W1-T15515: the flake read's archived rotations, answered from durable digests ({@link ledgerRotationDigests}), reduced
 * to {@link TEST_GARDEN_FLAKE_STEPS}. A test garden pass is a fresh garden child process every time, and before this
 * every pass gunzipped and parsed every archived rotation to keep two steps' rows. OBSERVED 2026-12-01 on the fleet
 * host: 24 test garden passes (124 wall-minutes) in 24 h over 324 rotations (1,335 MiB gzipped), while the host ran
 * 10.26 cores of demand on 8. A rotation is written once, so a later pass decompresses only rotations cut since the
 * last one; the rows are the full read's. Only a line naming a wanted step (or a torn one) is parsed.
 */
export function testGardenRotationDigests(stateDir: string, fsDeps?: LedgerGrepFsDeps): LedgerRotationHook {
  const wanted = new Set(TEST_GARDEN_FLAKE_STEPS);
  const rawPattern = new RegExp([...TEST_GARDEN_FLAKE_STEPS.map((name) => JSON.stringify(name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "^[^{]", "[^}]$"].join("|"));
  return ledgerRotationDigests(stateDir, (rows) => rows.filter((row) => wanted.has(row.step as string)),
    { holder: TEST_GARDEN_FLAKE_DIGEST_HOLDER, reducerVersion: TEST_GARDEN_DIGEST_VERSION, rawPattern }, fsDeps).rotationRecords;
}

/** The flake evidence's union read. Archived rotations come from {@link testGardenRotationDigests} (W1-T15515);
 *  an injected hook replaces them, and `null` reads every archive. */
export function readTestGardenFlakeRows(
  stateDir: string,
  rotationRecords: LedgerRotationHook | null = testGardenRotationDigests(stateDir),
): ReturnType<typeof readLedgerUnionRecordsSync> {
  return readLedgerUnionRecordsSync(stateDir, { step: [...TEST_GARDEN_FLAKE_STEPS], refuseIncomplete: true,
    ...(rotationRecords === null ? {} : { rotationRecords }) });
}

function flakeEvidence(stateDir: string, now: number, testFiles: string[]): FlakeEvidence {
  const read = readTestGardenFlakeRows(stateDir);
  const current = { files: Object.fromEntries(testFiles.map(file => [file, file])) };
  const runs = new Map<string, Set<number>>(), lastRetry = new Map<string, number>(), incidents = new Map<string, string>();
  for (const row of read.rows) {
    const recordedFile = typeof row.file === "string" ? row.file : typeof row.origin === "string" ? flakeIncidentOriginFile(row.origin) : undefined;
    const file = recordedFile === undefined ? undefined : manifestEntryFor(current, recordedFile) as string | undefined;
    if (file === undefined) continue;
    if (row.step === "flake_incident.filed") {
      if (typeof row.task_id === "string") incidents.set(file, row.task_id);
      continue;
    }
    const at = typeof row.ts === "string" ? Date.parse(row.ts) : NaN;
    if (!Number.isFinite(at) || at > now) continue;
    lastRetry.set(file, Math.max(lastRetry.get(file) ?? -Infinity, at));
    if (row.retry_outcome !== "recovered" || at < now - FLAKE_INCIDENT_POLICY.windowMs ||
        typeof row.ci_run_id !== "number" || !Number.isSafeInteger(row.ci_run_id) || row.ci_run_id < 0) continue;
    const ids = runs.get(file) ?? new Set<number>();
    ids.add(row.ci_run_id); runs.set(file, ids);
  }
  return { runs, lastRetry, incidents, complete: read.ok && read.torn === 0 };
}

/** A daily retier counts distinct recovered CI runs in the flake-incident window; the threshold is its existing lever. */
export function retierFlakerCandidates(stateDir: string, probe: TestManifestProbe, committed: TestManifest, testFiles: string[],
  recent = false, now = systemClock.now(), evidence = flakeEvidence(stateDir, now, testFiles)): TestGardenAction[] {
  if (recent) return [];
  const known = new Set(testFiles), out: TestGardenAction[] = [];
  for (const [file, runs] of evidence.runs) {
    if (!known.has(file) || runs.size < RETIER_THRESHOLD || (manifestEntryFor(committed, file) ?? 0) >= committed.thresholdMs) continue;
    const incident = evidence.incidents.get(file);
    out.push({
      class: "retier-flaker",
      target: rowTarget(probe, file),
      file: probe.DEFAULT_MANIFEST_RELATIVE_PATH,
      edit: { kind: "row", key: file, to: committed.thresholdMs },
      reason: `Recovered on ${runs.size} distinct CI run(s) in the flake window — moving it to the slow tier; ${incident ? `flake-incident receipt ${incident}` : "eligible for flake-incident filing"}.`,
    });
  }
  return out.sort((a, b) => a.target.localeCompare(b.target));
}

/** The CI proposals the gardener has collected, oldest first, capped at {@link DURATION_WINDOW_RUNS};
 *  `absent` names the runs known to have published none, so neither is downloaded twice. */
export interface TestProposalHistory {
  /** `raw` (W1-T7810) is the proposal's per-file RAW observation history, when the fold carried one. */
  runs: Array<{ runId: number; files: Record<string, number>; raw?: Record<string, number[]> }>;
  absent: number[];
}

export function testManifestProposalHistoryPath(stateDir: string, prefix = TEST_MANIFEST_PROPOSAL_ARTIFACT): string {
  return join(stateDir, `${prefix}.history.json`);
}

export function readTestProposalHistory(stateDir: string, prefix = TEST_MANIFEST_PROPOSAL_ARTIFACT): TestProposalHistory {
  const text = readFileIfExists(testManifestProposalHistoryPath(stateDir, prefix));
  if (text === undefined) return { runs: [], absent: [] };
  const parsed = JSON.parse(text) as Partial<TestProposalHistory>;
  return { runs: parsed.runs ?? [], absent: parsed.absent ?? [] };
}

/**
 * W1-T7810 — the observations the adopter settles on. Each CI proposal's `files` is already an EWMA
 * fold onto the committed value, so a median of those is a median of folded values: one bad run is
 * halved, never rejected, and a wrong committed row decays by half per adoption. The newest
 * proposal also carries the RAW per-file observation history (refused outliers included); when that
 * window is at least as deep as the folded one it is read instead, transposed into one record per
 * run, so `settleDurationRows` judges the committed value against raw observations. A feed that
 * carries no raw history (older proposals, a broken snapshot chain) keeps the folded window.
 */
export function rawObservationWindow(runs: TestProposalHistory["runs"]): Array<Record<string, number>> {
  const folded = runs.map((r) => r.files);
  const raw = [...runs].reverse().find((r) => r.raw !== undefined)?.raw;
  if (!raw) return folded;
  const depth = Math.max(0, ...Object.values(raw).map((values) => values.length));
  if (depth === 0 || depth < folded.length) return folded;
  const window: Array<Record<string, number>> = Array.from({ length: Math.min(depth, DURATION_WINDOW_RUNS) }, () => ({}));
  for (const [file, values] of Object.entries(raw)) {
    values.slice(-DURATION_WINDOW_RUNS).forEach((ms, i) => { window[i]![file] = ms; });
  }
  return window;
}

/** A manifest's latest commit at the selected ref; the gardener selects main, while existing callers may select HEAD. */
export function manifestLastCommitMs(repoRoot: string, relPath: string, ref: "HEAD" | "origin/main" = "HEAD"): number | undefined {
  const out = execFileSync("git", ["-C", repoRoot, "log", "-1", "--format=%ct", ...(ref === "origin/main" ? ["--glob=refs/remotes/origin/mai[n]"] : []), "--", relPath], { encoding: "utf8" }).trim();
  return out === "" ? undefined : Number(out) * 1000;
}

export function testGardenInventory(
  repoRoot: string,
  stateDir: string,
  probe: TestManifestProbe,
  opts: { clock?: Clock; manifestChangedAtMs?: (path: string) => number | undefined } = {},
): TestGardenInventory {
  const testFiles = probe.listTestFiles(repoRoot);
  // Clamped exactly like `proposalIsMaterial`'s own internal `effectiveShardCount` (test-tier-
  // manifest.mjs): a fixture or an early-life suite with fewer test files than the real CI
  // matrix must not hand `balanceFilesByDuration`/`summarizeShardBalance` more shards than there
  // are files to fill them, which those two functions do not clamp for themselves.
  const shardCount = Math.max(1, Math.min(probe.DEFAULT_CI_SHARD_COUNT, testFiles.length || 1));
  const candidates: TestGardenAction[] = [];
  const now = (opts.clock ?? systemClock).now(), evidence = flakeEvidence(stateDir, now, testFiles);
  const quietPinnedFiles = new Set([...evidence.lastRetry].filter(([, at]) =>
    evidence.complete && at < now - FLAKE_INCIDENT_POLICY.windowMs).map(([file]) => file));
  for (const ledger of durationLedgers(probe.DEFAULT_MANIFEST_RELATIVE_PATH)) {
    const committed = probe.loadManifest(join(repoRoot, ledger.manifestPath));
    reportManifestFallbacks(testFiles, committed);
    const proposalPath = testManifestProposalPath(stateDir, ledger.statePrefix);
    const history = rawObservationWindow(readTestProposalHistory(stateDir, ledger.statePrefix).runs);
    const observations = history.length > 0 ? history : existsSync(proposalPath) ? [probe.loadManifest(proposalPath).files] : [];
    const changedAt = opts.manifestChangedAtMs ? opts.manifestChangedAtMs(ledger.manifestPath) : manifestLastCommitMs(repoRoot, ledger.manifestPath, "origin/main");
    const recent = changedAt !== undefined && now - changedAt < DURATION_ADOPTION_CADENCE_MS;
    const ledgerProbe = { ...probe, DEFAULT_MANIFEST_RELATIVE_PATH: ledger.manifestPath };
    candidates.push(...durationCandidates(ledgerProbe, committed, observations, testFiles, shardCount, recent, quietPinnedFiles));
    if (ledger.artifact === TEST_MANIFEST_PROPOSAL_ARTIFACT) {
      candidates.push(...retierFlakerCandidates(stateDir, probe, committed, testFiles, recent, now, evidence));
    }
  }
  candidates.push(...recentRedCandidates(repoRoot, stateDir, testFiles, now, opts.manifestChangedAtMs));
  return { candidates };
}

/** Modification times of the manifest and proposal, and the ledger's hour bucket, so an unchanged pass costs a
 *  few stats — mirrors {@link import("./plan-gardener.js").planCheapFingerprint}. */
export function testGardenCheapFingerprint(repoRoot: string, stateDir: string, probe: TestManifestProbe, clock: Clock = systemClock): string {
  const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);
  return [
    ...durationLedgers(probe.DEFAULT_MANIFEST_RELATIVE_PATH).flatMap((ledger) => [
      mtime(join(repoRoot, ledger.manifestPath)),
      mtime(testManifestProposalPath(stateDir, ledger.statePrefix)),
    ]),
    mtime(join(repoRoot, RECENT_RED_SUITES_PATH)),
    mtime(recentRedRunsPath(stateDir)),
    gardenLedgerBucket(clock),
  ].join(",");
}

/** Every action's row, folded into one write per manifest — the manifest is the record; no separate
 *  log file duplicates it. */
export function applyTestGardenActions(root: string, probe: TestManifestProbe, actions: TestGardenAction[]): string[] {
  if (actions.length === 0) return [];
  const paths = [...new Set(actions.map((a) => a.file))];
  for (const path of paths) {
    const manifestPath = join(root, path);
    const manifest = probe.loadManifest(manifestPath);
    const measured = Object.fromEntries(actions.filter(a => a.file === path).map(a => [a.edit.key, a.edit.to]));
    probe.writeManifest(manifestPath, mergeDurations(manifest, measured));
  }
  return paths;
}

/**
 * W1-T13987: the actions whose row the committed manifest does not already hold. A row whose committed value equals the
 * edit changes nothing, and its `"<file>": <ms>` proof would pass at base, so it is neither filed nor proved.
 */
export function changedTestGardenActions(root: string, probe: Pick<TestManifestProbe, "loadManifest">, actions: readonly TestGardenAction[]): TestGardenAction[] {
  const committed = new Map<string, TestManifest>();
  const manifestOf = (file: string): TestManifest => {
    let m = committed.get(file);
    if (m === undefined) committed.set(file, m = probe.loadManifest(join(root, file)));
    return m;
  };
  return actions.filter((a) => manifestOf(a.file).files?.[a.edit.key] !== a.edit.to);
}

/** W1-T13987: a row's proof misses at base unless the committed value's digits begin with the edit's. */
const provableAtBase = (committed: number | undefined, to: number): boolean => committed === undefined || !String(committed).startsWith(String(to));

function prBody(actions: TestGardenAction[], committedOf: (a: TestGardenAction) => number | undefined = () => undefined): string {
  // A first adoption moves every measured row at once (2,094 on 2026-09-29): one bullet and one
  // proof per row would overrun GitHub's 65,536-character body limit, so the body names the
  // largest rows and the manifest diff stays the complete record.
  const largest = [...actions].sort((a, b) => b.edit.to - a.edit.to || a.target.localeCompare(b.target));
  const listed = largest.slice(0, TEST_GARDEN_BODY_ROWS);
  const proofs = largest.filter((a) => provableAtBase(committedOf(a), a.edit.to)).slice(0, TEST_GARDEN_PROOF_ROWS)
    .flatMap((a) => [`- claim: ${a.target} records ${a.edit.to}`, `  proof: grep: "${a.edit.key}": ${a.edit.to} in ${a.file}`]);
  return [
    `The test-suite gardener (W1-T4112) tends ${[...new Set(actions.map((a) => a.file))].join(", ")} from its own measurements and the fleet's flake ledger.`,
    "",
    ...listed.map((a) => `- **${a.class}** \`${a.target}\`: ${a.reason}`),
    ...(actions.length > listed.length ? [`- …and ${actions.length - listed.length} more row(s); the manifest diff is the complete record.`] : []),
    "",
    "## Acceptance",
    ...proofs,
  ].join("\n");
}

/** How many rows a garden PR body lists, and how many it proves, largest recorded duration first. */
export const TEST_GARDEN_BODY_ROWS = 25;
export const TEST_GARDEN_PROOF_ROWS = 5;

/** Where the last adopted CI proposal came from, so an unchanged main run is never downloaded twice. */
export function testManifestProposalSourcePath(stateDir: string, prefix = TEST_MANIFEST_PROPOSAL_ARTIFACT): string {
  return join(stateDir, `${prefix}.source.json`);
}

type LedgerProposalFeed =
  | { status: "fresh" | "unchanged"; runId: number }
  | { status: "absent"; reason: string; runId?: number };

export type TestProposalFeed = LedgerProposalFeed & { coverage?: LedgerProposalFeed; reds?: RecentRedFeed };

/**
 * The adoption half W1-T4112 left for a follow-up: CI's flake-retry-aggregate job builds
 * `test-tier-manifest-proposal` on every main push and keeps it seven days, and nothing ever
 * fetched it, so ADOPT-DURATIONS and SHRINK-BASELINE had no input and the gardener never acted.
 * This copies the newest successful main run's proposal into {@link testManifestProposalPath}, and
 * keeps every successful run inside the rolling window in {@link testManifestProposalHistoryPath}.
 * `gh run download` unpacks the artifact itself, so no zip is parsed here.
 */
export async function refreshTestManifestProposalAsync(
  owner: string,
  repo: string,
  stateDir: string,
  io: { readJson?: (args: string[]) => Promise<unknown>; download?: (args: string[]) => Promise<string> } & RecentRedIo = {},
): Promise<TestProposalFeed & { coverage: LedgerProposalFeed }> {
  // The daemon's hourly evidence read is this one call, so the recently red suites are read beside the
  // proposals. Neither read stops the other; a failure of either is still the caller's to log.
  const [proposals, reds] = await Promise.allSettled([
    refreshProposalsAsync(owner, repo, stateDir, io), refreshRecentRedRunsAsync(owner, repo, stateDir, io)]);
  if (proposals.status === "rejected") throw proposals.reason;
  if (reds.status === "rejected") throw reds.reason;
  return reds.value.read === 0 ? proposals.value : { ...proposals.value, reds: reds.value };
}

async function refreshProposalsAsync(
  owner: string,
  repo: string,
  stateDir: string,
  io: { readJson?: (args: string[]) => Promise<unknown>; download?: (args: string[]) => Promise<string> },
): Promise<LedgerProposalFeed & { coverage: LedgerProposalFeed }> {
  const readJson = (args: string[]) => retryTransientGhRead(() => (io.readJson ?? ghJsonAsync)(args));
  const download = io.download ?? ((args: string[]) => ghTextAsync(args));
  const runs = await readJson(["api", `repos/${owner}/${repo}/actions/workflows/ci.yml/runs?event=push&branch=main&per_page=10`,
    "--jq", "[.workflow_runs[] | {id, status, conclusion}]"]);
  if (!Array.isArray(runs)) throw new Error("test gardener: GitHub returned no main-run list");
  const successful = (runs as Array<{ id?: unknown; status?: unknown; conclusion?: unknown }>)
    .filter((r) => r.status === "completed" && r.conclusion === "success" && typeof r.id === "number")
    .map((r) => r.id as number);
  const [fast, coverage] = durationLedgers();
  const feed = await refreshLedgerProposalAsync(owner, repo, stateDir, successful, fast!, download);
  return { ...feed, coverage: await refreshLedgerProposalAsync(owner, repo, stateDir, successful, coverage!, download) };
}

async function refreshLedgerProposalAsync(
  owner: string,
  repo: string,
  stateDir: string,
  successful: number[],
  ledger: DurationLedger,
  download: (args: string[]) => Promise<string>,
): Promise<LedgerProposalFeed> {
  if (successful.length === 0) return { status: "absent", reason: "no successful main run among the newest ten" };
  const history = readTestProposalHistory(stateDir, ledger.statePrefix);
  const remember = (runId: number, proposal: { files: Record<string, number>; history?: Record<string, number[]> } | undefined) => {
    if (!proposal) history.absent = [...history.absent.filter((id) => successful.includes(id)), runId];
    else history.runs = [...history.runs, { runId, files: proposal.files, ...(proposal.history ? { raw: proposal.history } : {}) }].sort((a, b) => a.runId - b.runId).slice(-DURATION_WINDOW_RUNS);
    writeAtomic(testManifestProposalHistoryPath(stateDir, ledger.statePrefix), JSON.stringify(history) + "\n");
  };
  const runId = successful[0]!;
  const sourcePath = testManifestProposalSourcePath(stateDir, ledger.statePrefix);
  const source = readFileIfExists(sourcePath);
  let feed: LedgerProposalFeed;
  if (source !== undefined && (JSON.parse(source) as { runId?: number }).runId === runId) {
    feed = existsSync(testManifestProposalPath(stateDir, ledger.statePrefix)) ? { status: "unchanged", runId } : { status: "absent", reason: `run ${runId} published no proposal`, runId };
  } else {
    const fetched = await fetchRunProposalAsync(owner, repo, stateDir, runId, download, ledger);
    remember(runId, fetched?.proposal);
    if (!fetched) {
      writeAtomic(sourcePath, JSON.stringify({ runId, artifact: "absent" }) + "\n");
      feed = { status: "absent", reason: `run ${runId} published no proposal`, runId };
    } else {
      writeAtomic(testManifestProposalPath(stateDir, ledger.statePrefix), fetched.text);
      writeAtomic(sourcePath, JSON.stringify({ runId }) + "\n");
      feed = { status: "fresh", runId };
    }
  }
  // The rolling median needs a window, not the newest run: backfill every successful run inside it.
  for (const older of successful) {
    if (history.runs.some((r) => r.runId === older) || history.absent.includes(older)) continue;
    if (history.runs.length >= DURATION_WINDOW_RUNS && older < history.runs[0]!.runId) break;
    remember(older, (await fetchRunProposalAsync(owner, repo, stateDir, older, download, ledger))?.proposal);
  }
  return feed;
}

/** One run's proposal, or undefined when that run uploaded none (ci.yml `if-no-files-found: ignore`).
 *  The download step unpacks the artifact itself, so no zip is parsed here. */
async function fetchRunProposalAsync(
  owner: string,
  repo: string,
  stateDir: string,
  runId: number,
  download: (args: string[]) => Promise<string>,
  ledger: DurationLedger,
): Promise<{ text: string; proposal: { thresholdMs: number; files: Record<string, number>; history?: Record<string, number[]> } } | undefined> {
  const dir = join(stateDir, `${ledger.statePrefix}.download`);
  rmSync(dir, { recursive: true, force: true });
  try {
    await download(["run", "download", String(runId), "--repo", `${owner}/${repo}`, "--name", ledger.artifact, "--dir", dir]);
  } catch (error) {
    const detail = `${String((error as Error).message)} ${String((error as { stderr?: string }).stderr ?? "")}`;
    // A run with no duration evidence uploads no proposal; the caller records it so it is not asked
    // again. Every other failure is the caller's to log.
    if (!/no valid artifacts found|no artifact matches/i.test(detail)) throw error;
    return undefined;
  }
  const text = readFileSync(join(dir, ledger.proposalFile), "utf8");
  const proposal = JSON.parse(text) as { thresholdMs?: unknown; files?: unknown; history?: unknown };
  if (typeof proposal.thresholdMs !== "number" || !proposal.files || typeof proposal.files !== "object" ||
      Object.values(proposal.files).some((ms) => typeof ms !== "number")) {
    throw new Error(`test gardener: run ${runId}'s manifest proposal is not a {thresholdMs, files} manifest`);
  }
  rmSync(dir, { recursive: true, force: true });
  const history = proposal.history;
  const wellFormed = !!history && typeof history === "object" && !Array.isArray(history) &&
    Object.values(history).every((v) => Array.isArray(v) && v.every((n) => typeof n === "number" && Number.isFinite(n)));
  if (!wellFormed) delete proposal.history;
  return { text, proposal: proposal as { thresholdMs: number; files: Record<string, number>; history?: Record<string, number[]> } };
}

export const TEST_MANIFEST_PROPOSAL_ARTIFACT = "test-tier-manifest-proposal";

/** W1-T17921: the suites that recently failed in pull request CI, each with the number of distinct
 *  branches it failed on. scripts/preflight-author.mjs reads it to order an over-budget selection. */
export const RECENT_RED_SUITES_PATH = "scripts/recent-red-suites.json";
/** A failure older than this no longer says a suite is likely to fail. */
export const RECENT_RED_WINDOW_MS = 7 * 24 * 3_600_000;
/** PRIMARY CONTROL: the GitHub reads after which one hourly refresh starts no further run. A passed run costs
 *  one read; a run once read is remembered, so the backlog is worked off over later hours. */
export const RECENT_RED_READS_PER_REFRESH = 60;
/** PRIMARY CONTROL: the 100-run pages one refresh may list. */
export const RECENT_RED_RUN_PAGES = 3;

/** PRIMARY CONTROL: a run in which more suites than this failed is left out of the counts. Its change stopped the
 *  tests from loading at all, which says nothing about any one suite. OBSERVED 2026-12-28: one branch put about 2,500
 *  suites on the list, where every run of the week before had named 164 together. The preflight ranks a suite by its
 *  failures per second of cost, so quick suites from that one branch took the turns of those that fail again and again. */
export const RECENT_RED_RUN_MOST_SUITES = 250;

/** One finished pull request run of ci.yml and the suites that failed in it. */
export interface RecentRedRun { runId: number; branch: string; at: string; suites: string[] }
export interface RecentRedFeed { read: number; runs: number }
interface RecentRedIo {
  readJson?: (args: string[]) => Promise<unknown>;
  readLines?: (args: string[], onLine: (line: string) => void) => Promise<void>;
  clock?: Clock;
}
interface ListedPullRequestRun { id: number; status: string; conclusion: string | null; head_branch: string; head_sha: string; created_at: string }

// expiring-fixture: exempt -- `at` is copied from GitHub's created_at; tests derive it from the clock they inject.
const inRedWindow = (run: RecentRedRun, now: number): boolean => Date.parse(run.at) >= now - RECENT_RED_WINDOW_MS;

export function recentRedRunsPath(stateDir: string): string {
  return join(stateDir, "recent-red-suites.runs.json");
}

/** When the gardener last drafted the list: a draft that was refused, or whose PR was closed, also uses up its day. */
const recentRedDraftedPath = (stateDir: string): string => join(stateDir, "recent-red-suites.drafted");

export function readRecentRedRuns(stateDir: string): RecentRedRun[] {
  const text = readFileIfExists(recentRedRunsPath(stateDir));
  return text === undefined ? [] : (JSON.parse(text) as { runs: RecentRedRun[] }).runs;
}

/** The jobs that run test suites on a pull request, and report a failed suite in their own log. */
const TEST_SHARD_JOB = /^(?:ci-shard|coverage-shard|test-slow-shard) \(\d+\/\d+\)$/;
const CI_LOG_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z /;

/** Keeps only the lines that name a failed suite, so a shard log of any size is never held whole: a shard's
 *  column-0 `not ok` blocks and one-file test-judge verdict, or the rule-checks launcher's own lines. The gate
 *  gardener's `failedSuitesInLog` reads the same lines; importing it here would close an import cycle. */
function failedSuiteEvidence(kind: "shard" | "rule-checks"): { push: (line: string) => void; suites: () => string[] } {
  const kept: string[] = [];
  let open = false;
  return {
    push: (raw) => {
      const line = raw.replace(CI_LOG_TIMESTAMP, "").trimEnd();
      if (kind === "rule-checks") {
        if (/^rule-checks: (?:failed suites: |\S+: failed \()/.test(line)) kept.push(line);
        return;
      }
      if (/^not ok \d+ - /.test(line)) open = true;
      if (open || /^test-judge: NODE --TEST RUN FAILED .* 1\/1 file\(s\) reported/.test(line)) kept.push(line);
      if (line === "  ...") open = false;
    },
    suites: () => baseReproductionFiles([{ name: kind === "rule-checks" ? RULE_CHECKS_CHECK : kind, logTail: kept.join("\n") }]).sort(),
  };
}

/**
 * Reads pull request runs of ci.yml that finished in the last week and are not yet remembered, newest
 * first, into {@link recentRedRunsPath}. A run whose tree-wide suites failed still CONCLUDES `success`:
 * light-gates runs them in a `continue-on-error` step and posts the red as its own `rule-checks` check.
 * So every finished run's `rule-checks` verdict is read, and a failed run's failed shards besides. A cancelled
 * run's `rule-checks` failure was posted before the cancel and counts; its shards may only have been cut off.
 */
export async function refreshRecentRedRunsAsync(owner: string, repo: string, stateDir: string, io: RecentRedIo = {}): Promise<RecentRedFeed> {
  const readJson = (args: string[]) => retryTransientGhRead(() => (io.readJson ?? ghJsonAsync)(args));
  const readLines = io.readLines ?? ghLinesAsync;
  const api = `repos/${owner}/${repo}`;
  const now = (io.clock ?? systemClock).now(), since = now - RECENT_RED_WINDOW_MS;
  const runs = readRecentRedRuns(stateDir).filter((run) => inRedWindow(run, now));
  const known = new Set(runs.map((run) => run.runId));
  let reads = 0, read = 0;
  const rows = async <T>(path: string, jq: string): Promise<T[]> => {
    reads++;
    const body = await readJson(["api", `${api}/${path}`, "--jq", jq]);
    if (!Array.isArray(body)) throw new Error(`test gardener: GitHub returned no list for ${path}`);
    return body as T[];
  };
  const suitesInJob = async (jobId: string, kind: "shard" | "rule-checks"): Promise<string[]> => {
    reads++;
    const evidence = failedSuiteEvidence(kind);
    try {
      await readLines(["api", `${api}/actions/jobs/${jobId}/logs`], evidence.push);
    } catch (error) {
      // GitHub deletes old logs. A log that is gone names no suite, and asking again would block every later run.
      if (!/HTTP (?:404|410)\b/.test(`${String((error as Error)?.message ?? error)} ${String((error as { stderr?: string })?.stderr ?? "")}`)) throw error;
    }
    return evidence.suites();
  };
  const failedSuites = async (run: ListedPullRequestRun): Promise<string[]> => {
    const failed: string[] = [];
    const checks = await rows<{ conclusion: string | null; external_id: string | null }>(
      `commits/${run.head_sha}/check-runs?check_name=rule-checks&filter=all&per_page=100`, "[.check_runs[] | {conclusion, external_id}]");
    for (const check of checks) {
      // ci.yml posts the job in both fields, but GitHub replaces a posted details_url with the check's own page.
      const job = check.conclusion === "failure" ? new RegExp(`^run:${run.id}:\\d+:job:(\\d+)$`).exec(check.external_id ?? "")?.[1] : undefined;
      if (job !== undefined) failed.push(...await suitesInJob(job, "rule-checks"));
    }
    if (run.conclusion === "failure") {
      const jobs = await rows<{ id: number; name: string; conclusion: string | null }>(
        `actions/runs/${run.id}/jobs?per_page=100`, "[.jobs[] | {id, name, conclusion}]");
      for (const job of jobs) {
        if (job.conclusion === "failure" && TEST_SHARD_JOB.test(job.name)) failed.push(...await suitesInJob(String(job.id), "shard"));
      }
    }
    return [...new Set(failed)].sort();
  };
  try {
    for (let page = 1; page <= RECENT_RED_RUN_PAGES && reads < RECENT_RED_READS_PER_REFRESH; page++) {
      const listed = await rows<ListedPullRequestRun>(
        `actions/workflows/ci.yml/runs?event=pull_request&per_page=100&page=${page}&created=${encodeURIComponent(`>=${fixedClock(since).iso()}`)}`,
        "[.workflow_runs[] | {id, status, conclusion, head_branch, head_sha, created_at}]");
      for (const run of listed) {
        if (reads >= RECENT_RED_READS_PER_REFRESH) break;
        if (run.status !== "completed" || !["failure", "success", "cancelled"].includes(run.conclusion ?? "") || known.has(run.id) ||
            !run.head_branch || !run.head_sha || !(Date.parse(run.created_at) >= since)) continue;
        runs.push({ runId: run.id, branch: run.head_branch, at: run.created_at, suites: await failedSuites(run) });
        known.add(run.id);
        read++;
      }
      if (listed.length < 100) break;
    }
  } finally {
    // What was read before a failed read is kept, so the next hour resumes instead of starting over.
    if (read > 0) writeAtomic(recentRedRunsPath(stateDir), JSON.stringify({ runs }) + "\n");
  }
  return { read, runs: runs.length };
}

/** Each suite of `testFiles` that failed inside the window, with the number of distinct branches it failed on. A run that
 *  failed more than {@link RECENT_RED_RUN_MOST_SUITES} counts for none of them. */
export function recentRedSuites(runs: readonly RecentRedRun[], testFiles: readonly string[], now: number): Record<string, number> {
  const current = { files: Object.fromEntries(testFiles.map((file) => [file, file])) };
  const branches = new Map<string, Set<string>>();
  for (const run of runs) {
    if (!inRedWindow(run, now) || run.suites.length > RECENT_RED_RUN_MOST_SUITES) continue;
    for (const recorded of run.suites) {
      const suite = manifestEntryFor(current, recorded) as string | undefined;
      if (suite !== undefined) branches.set(suite, (branches.get(suite) ?? new Set()).add(run.branch));
    }
  }
  return Object.fromEntries([...branches].sort(([a], [b]) => a.localeCompare(b)).map(([suite, on]) => [suite, on.size]));
}

/** The list a tree holds; a tree without one lists nothing. */
function listedRedSuites(root: string): Record<string, number> {
  const text = readFileIfExists(join(root, RECENT_RED_SUITES_PATH));
  return text === undefined ? {} : (JSON.parse(text) as { suites?: Record<string, number> }).suites ?? {};
}

const sameSuites = (a: Record<string, number>, b: Record<string, number>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((suite) => Object.hasOwn(b, suite));

/** One row per suite the new list holds, and one of 0 per suite it drops; none while the set of suites is the
 *  one main holds (a changed count alone is not worth a PR), or within a day of the list's last change or draft. */
function recentRedCandidates(repoRoot: string, stateDir: string, testFiles: readonly string[], now: number,
  changedAtMs: (path: string) => number | undefined = (path) => manifestLastCommitMs(repoRoot, path, "origin/main")): TestGardenAction[] {
  const runs = readRecentRedRuns(stateDir).filter((run) => inRedWindow(run, now));
  if (runs.length === 0) return []; // nothing was read this week, which is not "nothing failed"
  const listed = listedRedSuites(repoRoot), red = recentRedSuites(runs, testFiles, now);
  if (sameSuites(listed, red)) return [];
  const last = Math.max(changedAtMs(RECENT_RED_SUITES_PATH) ?? 0, Number(readFileIfExists(recentRedDraftedPath(stateDir)) ?? 0));
  if (now - last < DURATION_ADOPTION_CADENCE_MS) return [];
  const row = (suite: string, to: number, reason: string): TestGardenAction => ({
    class: "list-recent-reds", target: `${RECENT_RED_SUITES_PATH}#${suite}`, file: RECENT_RED_SUITES_PATH, edit: { kind: "row", key: suite, to }, reason });
  return [
    ...Object.entries(red).map(([suite, count]) => row(suite, count, `Failed in the CI of ${count} pull request branch(es) in the last 7 days.`)),
    ...Object.keys(listed).filter((suite) => !Object.hasOwn(red, suite)).map((suite) => row(suite, 0, "No pull request run read in the last 7 days failed it; it leaves the list.")),
  ];
}

/** Writes the rows onto the list `root` holds and drafts the PR; undefined when they leave its set of suites as it is. */
function applyRecentReds(root: string, stateDir: string, actions: readonly TestGardenAction[], now: number): GardenLandOpts | undefined {
  const before = listedRedSuites(root);
  const merged = { ...before, ...Object.fromEntries(actions.map((a) => [a.edit.key, a.edit.to])) };
  const suites = Object.fromEntries(Object.entries(merged).filter(([, count]) => count > 0).sort(([a], [b]) => a.localeCompare(b)));
  if (sameSuites(before, suites)) return undefined;
  // The day, not the minute: a refused draft is recognised by its bytes. The cadence keeps two landings off one day.
  const asOf = fixedClock(now).iso().slice(0, 10);
  writeAtomic(recentRedDraftedPath(stateDir), String(now));
  writeAtomic(join(root, RECENT_RED_SUITES_PATH), JSON.stringify({ as_of: asOf, suites }, null, 2) + "\n");
  const rows = [...actions].sort((a, b) => b.edit.to - a.edit.to || a.target.localeCompare(b.target));
  const added = rows.filter((a) => a.edit.to > 0 && !Object.hasOwn(before, a.edit.key)).slice(0, TEST_GARDEN_PROOF_ROWS);
  return {
    paths: [RECENT_RED_SUITES_PATH],
    title: `chore(test): the test gardener lists ${Object.keys(suites).length} recently red suite(s)`,
    body: [
      `The test-suite gardener (W1-T17921) refreshes ${RECENT_RED_SUITES_PATH} from pull request CI runs. The author preflight runs these suites early when a selection is over its budget.`,
      "",
      ...rows.slice(0, TEST_GARDEN_BODY_ROWS).map((a) => `- \`${a.edit.key}\`: ${a.reason}`),
      ...(rows.length > TEST_GARDEN_BODY_ROWS ? [`- …and ${rows.length - TEST_GARDEN_BODY_ROWS} more; the file's diff is the complete record.`] : []),
      "",
      "## Acceptance",
      `- claim: ${RECENT_RED_SUITES_PATH} is as of ${asOf}`,
      `  proof: grep: "as_of": "${asOf}" in ${RECENT_RED_SUITES_PATH}`,
      ...added.flatMap((a) => [`- claim: ${a.target} records ${a.edit.to}`, `  proof: grep: "${a.edit.key}": ${a.edit.to} in ${RECENT_RED_SUITES_PATH}`]),
    ].join("\n"),
  };
}

/**
 * Run the test garden on the daemon interval, one pass at a time. Once an hour (the ledger bucket
 * its cheap fingerprint already uses) it first refreshes the CI proposal, then writes one
 * `test.pass` row whatever the pass did, so a gardener with nothing to act on says why instead of
 * going silent (it wrote one scorecard on 2026-09-25 and nothing after).
 */
export function startTestGarden(
  spec: GardenSpec<TestGardenClass, TestGardenInventory, TestGardenAction, GardenCheckout>,
  deps: GardenerDeps,
  refresh: () => Promise<TestProposalFeed>,
  intervalMs: number,
): { stop: () => void } {
  const clock = deps.clock ?? systemClock;
  let running = false;
  let reportedBucket: number | undefined;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const bucket = gardenLedgerBucket(clock);
      const hourly = bucket !== reportedBucket;
      let feed: TestProposalFeed | { status: "failed"; error: string } | undefined;
      if (hourly) {
        try {
          feed = await refresh();
        } catch (e) {
          feed = { status: "failed", error: String((e as Error)?.message ?? e) };
          deps.log("test.evidence_failed", { error: feed.error });
        }
      }
      const pass = await runGardenAsync(spec, deps);
      if (hourly) {
        reportedBucket = bucket;
        deps.log("test.pass", {
          ran: pass.ran, feed, pr_url: pass.prUrl ?? null,
          proposal_present: existsSync(testManifestProposalPath(deps.stateDir)),
        });
      }
    } catch (e) {
      deps.log("test.gardener_failed", { error: String((e as Error)?.message ?? e) });
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}

/** The test suite as a gardener spec, over a probe loaded by {@link loadTestManifestProbe}. */
export function testGardenSpec(deps: GardenerDeps, probe: TestManifestProbe): GardenSpec<TestGardenClass, TestGardenInventory, TestGardenAction, GardenCheckout> {
  return {
    name: "test",
    classes: TEST_GARDEN_CLASSES,
    review: {
      "adopt-durations": "adopting a fresh measurement over the committed one is judged by shard skew — a judgement call on which run's evidence to trust.",
      "retier-flaker": "moving a file to the slow tier is judged by retry count — a judgement call on whether it is truly flaky.",
      "shrink-baseline": "shrinking a committed duration downward is judged by the manifest's total baseline size — a judgement call on trusting a rolling median.",
      "list-recent-reds": "the list only orders the author preflight's suites; whether last week's failures predict the next one is a judgement call.",
    },
    cheapFingerprint: () => testGardenCheapFingerprint(deps.repoRoot, deps.stateDir, probe, deps.clock),
    inventory: () => testGardenInventory(deps.repoRoot, deps.stateDir, probe, { clock: deps.clock }),
    fingerprint: (inv) => inv.candidates.map((a) => a.target).join(","),
    candidates: (inv) => inv.candidates,
    // The list goes stale in days, and its once-a-day hold already bounds it, so it does not wait on the class draw.
    preempt: (a) => a.class === "list-recent-reds",
    scorecard: (inv, plan) => ({ candidates: inv.candidates.length, proposed: plan.actions.length }),
    apply: (ws, plan) => {
      if (plan.acting[0] === "list-recent-reds") return applyRecentReds(ws.root, deps.stateDir, plan.actions, (deps.clock ?? systemClock).now());
      // W1-T13987: a row main already holds is no change, so a pass whose every row is held drafts nothing.
      const changed = changedTestGardenActions(ws.root, probe, plan.actions);
      const committed = new Map(changed.map((a) => [a, probe.loadManifest(join(ws.root, a.file)).files?.[a.edit.key]]));
      const paths = applyTestGardenActions(ws.root, probe, changed);
      if (paths.length === 0) return undefined;
      return {
        paths,
        title: `chore(test): the test gardener proposes to ${plan.acting[0]} ${changed.length} manifest row(s)`,
        body: prBody(changed, (a) => committed.get(a)),
      };
    },
  };
}
