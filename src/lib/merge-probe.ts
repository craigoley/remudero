import { execFile, spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { execFileRouted } from "./spawn-helper.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { proofChildEnv } from "./review.js";
import { readLedgerLines } from "./status.js";
import {
  canonicalBuildInfo, globalPackageFiles, hasUsableTypecheckBuildInfo, lowMemoryTypecheckArgs, partBuildInfo, publishBuildInfo, recordTypecheckPeak, seedBuildInfo,
  startFromShared, typecheckEnv, watchTypecheckReuse, watchTypecheckRss, type TypecheckObservation, type TypecheckPeakRow,
} from "./typecheck-buildinfo.js";
import { combinedObservation, newDiagnostics, planTypecheckPartsAsync } from "./typecheck-parts.js";
import { typecheckAdmissionPeak, typecheckPeakWriter } from "./typecheck-run.js";
import { acquireTestSlotAsync, admitStaticWorkAsync, readMemoryHeadroom, writeTestSlotLedgerRow, StaticPlace, type StaticAdmission, type TestSlotOptions } from "./test-slot.js";
import { rankChildForOutOfMemory } from "./run-child.js";
import { pinWorktreeGit } from "./worktree-git.js";
import { systemClock, type Clock } from "./clock.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { hasCapturedMergeConflictEvidence, lastKnownMergeStateFromLedger, mergeInheritanceRefused, type HeadMergeProbe, type OpenPrView } from "./sweep.js";
import type { MergeConflictEvidence } from "./merge-state.js";

export const MERGE_PROBE_STEP = "sweep.merge_probe";
/** PRIMARY CONTROL on the git work one pass may spend; unprobed pairs carry over to the next pass. */
export const MERGE_PROBE_LIMIT = 3;
/** BACKSTOP on one ledger row's size; a conflict touching more paths is truncated. */
export const MERGE_PROBE_MAX_PATHS = 20;
const GIT_TIMEOUT_MS = 60_000;

export interface MergeProbeGitResult {
  status: number | null;
  stdout: string;
}
export type MergeProbeGit = (args: readonly string[]) => MergeProbeGitResult | Promise<MergeProbeGitResult>;

export type MergeProbeResult =
  | { verdict: "clean"; tree: string }
  | { verdict: "conflict"; paths: string[]; truncated?: true }
  | { verdict: "unreadable"; reason: string };

export function defaultMergeProbeGit(cwd: string): MergeProbeGit {
  // GitHub and merge-tree can take the full timeout. Keep that wait off the daemon's event loop so
  // its review clock can still admit and post reviews while this observation is in flight.
  return (args) => new Promise((resolve) => {
    try {
      // W1-T9754: an awaited child routes through the spawn helper when one is installed and healthy.
      execFileRouted("git", [...args], { cwd, encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }).then(
        ({ stdout }) => resolve({ status: 0, stdout: stdout ?? "" }),
        (error: { code?: unknown; stdout?: unknown }) =>
          resolve({ status: typeof error.code === "number" ? error.code : null, stdout: typeof error.stdout === "string" ? error.stdout : "" }),
      );
    } catch {
      resolve({ status: null, stdout: "" });
    }
  });
}

/** Read-only test merge: exit 0 is clean, exit 1 a conflict, anything else unreadable. */
export async function probeMerge(input: { headSha: string; mainSha: string; git: MergeProbeGit }): Promise<MergeProbeResult> {
  try {
    const res = await input.git(["merge-tree", "--write-tree", "--name-only", "--no-messages", input.headSha, input.mainSha]);
    const lines = res.stdout.split("\n").filter((line) => line !== "");
    const tree = lines[0] ?? "";
    if (!/^[0-9a-f]{40,64}$/.test(tree) || (res.status !== 0 && res.status !== 1)) {
      return { verdict: "unreadable", reason: `git merge-tree exited ${res.status} without a tree` };
    }
    if (res.status === 0) return { verdict: "clean", tree };
    const paths = [...new Set(lines.slice(1))];
    return { verdict: "conflict", paths: paths.slice(0, MERGE_PROBE_MAX_PATHS),
      ...(paths.length > MERGE_PROBE_MAX_PATHS ? { truncated: true as const } : {}) };
  } catch (e) {
    return { verdict: "unreadable", reason: String((e as Error)?.message ?? e) };
  }
}

/** W1-T15713: fetch origin/main and the PR's head, then test-merge them. A failed fetch reads as unreadable, never as clean. */
export async function probeHeadAgainstMain(pr: { prNumber: number; headSha: string }, git: MergeProbeGit): Promise<HeadMergeProbe> {
  const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", "main"]);
  const main = fetched.status === 0 ? await git(["rev-parse", "FETCH_HEAD"]) : fetched;
  const mainSha = main.status === 0 ? main.stdout.trim() : "";
  if (mainSha === "") return { verdict: "unreadable", reason: `origin/main could not be fetched (git exited ${main.status})` };
  const head = await git(["fetch", "--no-tags", "--quiet", "origin", `refs/pull/${pr.prNumber}/head`]);
  if (head.status !== 0) return { verdict: "unreadable", reason: `pull head could not be fetched (git exited ${head.status})`, mainSha };
  return { ...(await probeMerge({ headSha: pr.headSha, mainSha, git })), mainSha };
}

const unreadMergeability = (pr: OpenPrView): boolean => pr.mergeState === undefined && pr.mergeableState === undefined;
const needsConflictEvidence = (pr: OpenPrView): boolean =>
  pr.mergeState === "dirty" || pr.mergeableState === "dirty" || pr.mergeableState === "unknown" || unreadMergeability(pr);
const dirtyFirst = (pr: OpenPrView, lines: ReadonlyArray<Record<string, unknown>>, mainSha: string): number =>
  (pr.mergeState === "dirty" || pr.mergeableState === "dirty" || pr.mergeableState === "unknown" ||
    (unreadMergeability(pr) && mergeInheritanceRefused(lastKnownMergeStateFromLedger(lines, pr.prNumber, pr.headSha), mainSha)) ? 0 : 1);

export function stackedOnNumbers(body: string | undefined): number[] {
  const line = (body ?? "").split(/\r?\n/).find((candidate) => /^\s*(?:[-*]\s+)?(?:\*\*)?Stacked on\b/i.test(candidate));
  return line ? [...new Set([...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1])))] : [];
}

export interface MergeProbeSummary {
  probed: number;
  mainSha?: string;
  conflictsByPr: Map<number, { headSha: string; evidence: MergeConflictEvidence }>;
}

/** Captured compare evidence wins; a matching probe supplies missing or empty evidence (W1-T11174) for a waiting head. */
export function applyMergeProbeEvidence(prs: OpenPrView[], summary: MergeProbeSummary): void {
  for (const pr of prs) {
    const conflict = summary.conflictsByPr.get(pr.prNumber);
    if (hasCapturedMergeConflictEvidence(pr.mergeConflict) || !needsConflictEvidence(pr) || conflict?.headSha !== pr.headSha) continue;
    pr.mergeConflict = conflict.evidence;
    pr.mergeConflictSource = "merge-probe";
    pr.mergeState = "dirty";
  }
}

async function probeConflictEvidence(
  paths: readonly string[], headSha: string, mainSha: string, git: MergeProbeGit,
): Promise<MergeConflictEvidence> {
  const read = async (args: string[]): Promise<string> => {
    const result = await git(args);
    if (result.status !== 0) throw new Error(`conflict evidence ${args[0]} exited ${result.status}`);
    return result.stdout;
  };
  const base = (await read(["merge-base", headSha, mainSha])).trim();
  if (!/^[0-9a-f]{40,64}$/.test(base)) throw new Error("conflict evidence has no merge base");
  const deletions = async (tip: string): Promise<Map<string, number>> => {
    const stats = await read(["diff", "--numstat", "-z", "--no-renames", base, tip, "--"]);
    const out = new Map<string, number>();
    for (const entry of stats.split("\0").filter(Boolean)) {
      const match = /^([^\t]+)\t([^\t]+)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error("conflict evidence has malformed numstat");
      const removed = /^\d+$/.test(match[2]!) ? Number(match[2]) : NaN;
      out.set(match[3]!, removed);
    }
    return out;
  };
  const ours = await deletions(headSha);
  const theirs = await deletions(mainSha);
  if (paths.some(path => !ours.has(path) && !theirs.has(path))) {
    throw new Error("conflict evidence numstat did not include a conflicting path");
  }
  const evidence = {
    files: paths.map(path => ({ path, oursDeleted: ours.get(path) ?? 0, theirsDeleted: theirs.get(path) ?? 0 })),
    oursLog: (await read(["log", "--reverse", "--format=%h %s", `${base}..${headSha}`, "--"])).trim(),
    theirsLog: (await read(["log", "--reverse", "--format=%h %s", `${base}..${mainSha}`, "--"])).trim(),
  };
  if (paths.some(path => path.startsWith('"')) || !hasCapturedMergeConflictEvidence(evidence)) {
    throw new Error("conflict evidence has unreadable paths or deletion counts");
  }
  return evidence;
}

/** Reuse each open, non-draft PR's (head, main) probe unless conflict evidence is missing.
 * Read-only git supplies fallback evidence; a failed read never supplies a repair input. */
export async function probeOpenPrMerges(
  prs: readonly OpenPrView[],
  ledgerPath: string,
  log: (step: string, extra?: Record<string, unknown>) => void,
  cwd: string,
  opts: {
    dryRun?: boolean;
    behindMainByPr?: ReadonlyMap<number, number>;
    pinnedMainSha?: string;
    git?: MergeProbeGit;
    limit?: number;
  } = {},
): Promise<MergeProbeSummary> {
  const conflictsByPr: MergeProbeSummary["conflictsByPr"] = new Map();
  const eligible = prs.filter((pr) => pr.isDraft !== true);
  if (eligible.length === 0 || opts.dryRun === true) return { probed: 0, conflictsByPr };
  try {
    const git = opts.git ?? defaultMergeProbeGit(cwd);
    const fetched = await git(["fetch", "--no-tags", "--quiet", "origin", "main"]);
    const main = fetched.status === 0 ? await git(["rev-parse", "FETCH_HEAD"]) : fetched;
    const fetchedMainSha = main.status === 0 ? main.stdout.trim() : "";
    if (fetchedMainSha === "") {
      log(`${MERGE_PROBE_STEP}.main_unreadable`, { git_status: main.status });
      return { probed: 0, conflictsByPr };
    }
    let mainSha = fetchedMainSha;
    if (opts.pinnedMainSha !== undefined) {
      const pinned = await git(["cat-file", "-e", `${opts.pinnedMainSha}^{commit}`]);
      if (pinned.status === 0) mainSha = opts.pinnedMainSha;
      log(`${MERGE_PROBE_STEP}.${pinned.status === 0 ? "main_pinned" : "main_pin_absent"}`, {
        pinned_main_sha: opts.pinnedMainSha, fetched_main_sha: fetchedMainSha,
      });
    }
    // ledger-read-intent: live
    const lines = readLedgerLines(ledgerPath);
    const seen = new Set(
      lines.filter((line) => line.step === MERGE_PROBE_STEP).map((line) => `${line.head_sha}:${line.main_sha}`),
    );
    for (const pr of eligible) {
      const row = lines.findLast(line => line.step === MERGE_PROBE_STEP && line.pr_number === pr.prNumber &&
        line.head_sha === pr.headSha && line.main_sha === mainSha);
      if (row?.verdict !== "conflict") continue;
      const evidence = row?.conflict_evidence as MergeConflictEvidence | undefined;
      if (evidence && Array.isArray(evidence.files) &&
          typeof evidence.oursLog === "string" && typeof evidence.theirsLog === "string" &&
          hasCapturedMergeConflictEvidence(evidence)) {
        conflictsByPr.set(pr.prNumber, { headSha: pr.headSha, evidence });
      } else {
        seen.delete(`${pr.headSha}:${mainSha}`);
      }
    }
    const targets = eligible
      .filter((pr) => !seen.has(`${pr.headSha}:${mainSha}`))
      // Dirty, unknown and moved-main clean heads (W1-T11166) take slots before PRs that merely changed since the last main.
      .sort((a, b) => dirtyFirst(a, lines, mainSha) - dirtyFirst(b, lines, mainSha) || a.lastActivityAt.localeCompare(b.lastActivityAt) || a.prNumber - b.prNumber)
      .slice(0, opts.limit ?? MERGE_PROBE_LIMIT);
    for (const pr of eligible) {
      const waitingOnFiles = (pr.mergeState === "dirty" || pr.mergeableState === "dirty") && !hasCapturedMergeConflictEvidence(pr.mergeConflict);
      if (waitingOnFiles && !seen.has(`${pr.headSha}:${mainSha}`) && !targets.includes(pr)) targets.push(pr);
    }
    for (const pr of targets) {
      await git(["fetch", "--no-tags", "--quiet", "origin", `refs/pull/${pr.prNumber}/head`]);
      const result = await probeMerge({ headSha: pr.headSha, mainSha, git });
      let evidence: MergeConflictEvidence | undefined;
      let evidenceFailure: { error: string } | undefined;
      if (result.verdict === "conflict") {
        try {
          if (result.truncated) throw new Error("conflict paths exceeded the probe cap");
          evidence = await probeConflictEvidence(result.paths, pr.headSha, mainSha, git);
          conflictsByPr.set(pr.prNumber, { headSha: pr.headSha, evidence });
        } catch (error) {
          evidenceFailure = { error: String((error as Error)?.message ?? error) };
        }
      }
      const behind = opts.behindMainByPr?.get(pr.prNumber);
      log(MERGE_PROBE_STEP, {
        pr_number: pr.prNumber,
        head_sha: pr.headSha,
        main_sha: mainSha,
        verdict: result.verdict,
        conflict_paths: result.verdict === "conflict" ? result.paths : [],
        ...(evidence ? { conflict_evidence: evidence } : {}),
        ...(evidenceFailure ? { conflict_evidence_error: evidenceFailure.error } : {}),
        github_mergeable_state: pr.mergeableState ?? "absent",
        stacked_on: stackedOnNumbers(pr.body),
        ...(result.verdict === "unreadable" ? { reason: result.reason } : {}),
        ...(behind === undefined ? {} : { behind_by: behind }),
      });
    }
    return { probed: targets.length, mainSha, conflictsByPr };
  } catch (e) {
    log(`${MERGE_PROBE_STEP}.error`, { error: String((e as Error)?.message ?? e) });
    return { probed: 0, conflictsByPr };
  }
}

/** W1-T5658: BACKSTOP on one `tsc --noEmit`; past it the precheck is unavailable and the push proceeds. */
const MERGED_TYPECHECK_TIMEOUT_MS = 10 * 60_000;
const MERGED_TYPECHECK_TEXT_CAP = 4000;

/** What one `tsc --noEmit` came back with. */
export type TypecheckRun = { status: number | null; output: string; timedOut: boolean };

/** W1-T13421: who made a head that fails on its own. The round did only when the head it began from passes. */
export type HeadFailureOrigin = { round: true; startSha: string } | { round: false; why: string };

/**
 * The precheck's answer, as distinct values — never collapsed. `skipped` (a textual conflict, unreadable git, no
 * tsconfig/node_modules, a timeout) never refuses a push, because a precheck that cannot look must never block.
 * `head_fails` means HEAD itself does not compile; {@link fixPushTypecheckVerdict} says which answers refuse.
 */
export type MergedTypecheckResult =
  /** Early passes report `mainAgeMs` from read issue, an upper bound; `mainReadLatencyMs` bounds its overstatement. */
  | { outcome: "passes"; mainSha: string; mainAgeMs?: number; mainReadLatencyMs?: number }
  | { outcome: "merged_fails"; mainSha: string; text: string }
  | { outcome: "head_fails"; mainSha: string; text: string; origin?: HeadFailureOrigin }
  /** `errors` is set when a fix round's head did fail and nothing could say whose failure it is. */
  | { outcome: "skipped"; reason: string; errors?: string };

export const FIX_PUSH_TYPECHECK_STEP = "fix.push_typecheck";

/** W1-T13421: what a fix round's push does with the answer: refuse it under a named check, or push and leave a row. */
export function fixPushTypecheckVerdict(result: MergedTypecheckResult): { refuse: { check: string; text: string } } | { row: Record<string, unknown> } | undefined {
  if (result.outcome === "passes") return result.mainAgeMs === undefined ? undefined : { row: { outcome: "passes", main_age_ms: result.mainAgeMs, main_read_ms: result.mainReadLatencyMs } };
  if (result.outcome === "skipped") return result.errors === undefined ? undefined : { row: result };
  if (result.outcome === "merged_fails") {
    const check = "merged-tree-typecheck";
    return { refuse: { check, text: `${check}: this head compiles alone but NOT merged with origin/main (${result.mainSha.slice(0, 9)}), ` +
      `which is the tree CI builds — merge origin/main into the branch and fix the errors:\n${result.text}` } };
  }
  if (result.origin?.round) {
    const check = "head-typecheck";
    return { refuse: { check, text: `${check}: this head does not compile on its own, and the head this round began from ` +
      `(${result.origin.startSha.slice(0, 9)}) does, so the round's own commit broke it — fix the errors:\n${result.text}` } };
  }
  return { row: { outcome: "head_fails", reason: `the failure was there before the round: ${result.origin?.why ?? "nothing says the round made it"}`, errors: result.text } };
}

/** The one spawn the default typecheck makes; a port so a test can observe its argv and env. */
export type TypecheckSpawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type MergedTypecheckPorts = {
  git?: MergeProbeGit;
  /** Runs the typecheck in `dir`; the default spawns the HARNESS's own `tsc` asynchronously. */
  typecheck?: (dir: string, nodeModules: string) => Promise<TypecheckRun>;
  spawn?: TypecheckSpawn;
  /** The ref the head is merged with. */
  mainRef?: string;
  /** W1-T13421: set by a fix round's push alone. A head that contains main is then compiled too, and a head that fails
   *  on its own is compared with the commit the round began from: `startSha`, or what `branch` holds on the remote now. The
   *  second is the usual round, whose worker commits its own work and is pushed with no lease. */
  fixRound?: { startSha?: string; branch?: string };
  testSlot?: Omit<TestSlotOptions, "sleep">;
  /** The memory place this check shares with the merge checks in line behind it. */
  place?: StaticPlace;
  clock?: Clock;
};

/** W1-T20609: a memory place two checks of one repair share, one after the other. It waits in line as any other work does:
 *  only a merge check goes ahead of reviews and repairs. */
export class RepairPlace extends StaticPlace {}

/** W1-T6155: the harness's OWN typescript, found from this module's location — never from a worktree, whose
 *  `node_modules` entry the worker owns. TS 7's `bin/tsc` is a launcher that execs the native compiler resolved from
 *  its own install, so the program that runs is wholly the harness's. */
function harnessTypescript(): { tsc: string; version: string; modules: string } {
  const pkgPath = createRequire(import.meta.url).resolve("typescript/package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string; bin: { tsc: string } };
  const pkgDir = realpathSync(dirname(pkgPath));
  return { tsc: join(pkgDir, pkg.bin.tsc), version: pkg.version, modules: dirname(pkgDir) };
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root + sep);
const realOrUndefined = (path: string): string | undefined => (existsSync(path) ? realpathSync(path) : undefined);

/** Options a tree's tsconfig could use to make the compiler WRITE outside the scratch dir (tsBuildInfoFile, a trace
 *  directory, a cpu profile) are reset by a harness-owned wrapper config that `extends` the tree's — the harness then
 *  names its own scratch buildinfo on the command line, which wins over any config; the rest of the
 *  tree's config is read as data. `references` is not inherited through `extends`, which `--noEmit -p` never builds.
 *  The wrapper sits at the materialised tree's root so default `typeRoots` resolve from there, as they would in CI. */
const WRAPPER_CONFIG = "tsconfig.rmd-merged-typecheck.json";
const WRAPPER_COMPILER_OPTIONS = {
  noEmit: true, incremental: false, composite: false, tsBuildInfoFile: null, generateTrace: null, generateCpuProfile: null,
};

/** Where one probe's checks keep their incremental state: the canonical checkout's buildinfo (lib/typecheck-buildinfo.ts)
 *  seeds the first, each check seeds the next, and the first completed check is published back as the canonical seed,
 *  unless `publish` is false. */
export type ProbeBuildInfo = { canonical?: { root: string; buildInfo: string }; tsVersion: string; publish?: boolean };

/** The argv of one probe check. The buildinfo is the scratch dir's, so the compiler still writes nothing outside it. */
export function mergedTypecheckArgv(tsc: string, buildInfo: string, config: string): string[] {
  return [tsc, "--noEmit", "--incremental", "--tsBuildInfoFile", buildInfo, "-p", config];
}

export function harnessTypecheck(
  tsc: string, scratch: string, spawnChild: TypecheckSpawn, state: ProbeBuildInfo,
  writePeak: (row: TypecheckPeakRow) => void, peakOf: (warm: boolean) => number, testSlot?: Omit<TestSlotOptions, "sleep">,
  partBytes?: number, place?: StaticPlace,
): (dir: string, nodeModules: string) => Promise<TypecheckRun> {
  let n = 0;
  let previous = state.canonical;
  let published = false;
  return async (dir) => {
    n += 1;
    const home = join(scratch, `home-${n}`);
    mkdirSync(home);
    const config = join(dir, WRAPPER_CONFIG);
    writeFileSync(config, JSON.stringify({ extends: "./tsconfig.json", compilerOptions: WRAPPER_COMPILER_OPTIONS }));
    // W1-T5658's check runs warm: tsc reuses only the results whose file hashes still match.
    const self = { root: dir, buildInfo: join(scratch, `typecheck-${n}.tsbuildinfo`) };
    // The proof env is an allowlist that drops an inherited GOMEMLIMIT, so the daemon's own limit is passed on.
    const env = typecheckEnv(proofChildEnv(home), process.env.GOMEMLIMIT);
    // W1-T17963: a large tree is checked in parts, one after another, inside this one admission and time limit.
    const parts = await planTypecheckPartsAsync(dir, { file: process.execPath, args: [tsc] }, config, home, env, partBytes,
      globalPackageFiles(previous?.buildInfo, state.tsVersion, dir)) ?? [undefined];
    const at = (tree: { root: string; buildInfo: string }, part: (typeof parts)[number]) =>
      ({ root: tree.root, buildInfo: partBuildInfo(tree.buildInfo, part) });
    const donor = previous;
    if (donor !== undefined) for (const part of parts) seedBuildInfo(at(donor, part), at(self, part), state.tsVersion);
    const warm = parts.every((part) => hasUsableTypecheckBuildInfo(at(self, part).buildInfo, state.tsVersion));
    const peak = peakOf(warm);
    // W1-T14145: a cold check takes a slot; a warm one waits on memory headroom alone, at the learned warm peak.
    // W1-T18591: a merge check takes the memory place the one before it in line left; a cold one gives it back first.
    if (!warm) place?.release();
    const merge = place !== undefined && !(place instanceof RepairPlace) ? { holdsMerge: true as const } : {};
    const room: StaticAdmission | undefined = warm
      ? place?.take(peak) ?? await admitStaticWorkAsync("typecheck:merge-probe", { memoryBytes: peak, ...merge, ...testSlot }) : undefined;
    const slot = room ?? await acquireTestSlotAsync("typecheck:merge-probe", { memoryBytes: peak, ...merge, ...testSlot });
    try {
      if (slot.executionAllowed === false) return { status: null, output: `typecheck NOT_RUN (${slot.note})`, timedOut: false };
      const tight = lowMemoryTypecheckArgs((testSlot?.memoryHeadroom ?? readMemoryHeadroom)(), peak);
      const runPart = (part: (typeof parts)[number], timeLimitMs: number): Promise<TypecheckRun & { peak?: number }> => new Promise((resolveRun) => {
        let output = "";
        let timedOut = false;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let stopWatching: (() => number | undefined) | undefined;
        const finish = (status: number | null, extra = "") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolveRun({ status, output: output + extra, timedOut, peak: stopWatching?.() });
        };
        try {
          const argv = mergedTypecheckArgv(tsc, at(self, part).buildInfo, part?.config ?? config);
          const child = spawnChild(process.execPath, [...argv, ...tight], { cwd: dir, stdio: ["ignore", "pipe", "pipe"], env });
          rankChildForOutOfMemory(child.pid, "typecheck", (step, fields) =>
            (testSlot?.ledger ?? writeTestSlotLedgerRow)({ step, ...fields }));
          stopWatching = watchTypecheckRss(child.pid);
          timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeLimitMs);
          const take = (chunk: Buffer) => { if (output.length < 1_000_000) output += chunk.toString("utf8"); };
          child.stdout?.on("data", take);
          child.stderr?.on("data", take);
          child.on("error", (e) => finish(null, `\nspawn failed: ${e.message}`));
          child.on("close", (code) => finish(code));
        } catch (error) {
          finish(null, `\nspawn failed: ${String(error)}`);
        }
      });
      const deadline = performance.now() + MERGED_TYPECHECK_TIMEOUT_MS, seen = new Set<string>();
      const run: TypecheckRun = { status: 0, output: "", timedOut: false };
      const observations = parts.map((): TypecheckObservation | undefined => undefined);
      for (const [i, part] of parts.entries()) {
        const reuse = watchTypecheckReuse(at(self, part).buildInfo);
        if (i > 0 && parts[0]?.shared) startFromShared(dir, at(self, parts[0]).buildInfo, at(self, part).buildInfo, state.tsVersion);
        const res = await runPart(part, Math.max(1, deadline - performance.now()));
        observations[i] = { peak: res.peak, reuse: reuse() };
        run.output += parts.length > 1 ? newDiagnostics(seen, res.output) : res.output;
        run.timedOut = res.timedOut;
        // A part with no verdict leaves the check with none, whatever the parts before it said.
        run.status = res.status === null ? null : Math.max(run.status ?? 0, res.status);
        if (res.status === null || res.timedOut) break;
      }
      recordTypecheckPeak(writePeak, "merge-probe", warm, combinedObservation(observations),
        parts.length > 1 ? "" : run.output, slot.waitedMs, parts.length, slot.waitedOn);
      if (run.status !== null && !run.timedOut) {
        previous = self;
        if (!published && state.canonical !== undefined && state.publish !== false) {
          published = true;
          for (const part of parts) publishBuildInfo(at(self, part), at(state.canonical, part), state.tsVersion);
        }
      }
      return run;
    } finally {
      if (room !== undefined && place !== undefined) place.keep(room, peak);
      else slot.release();
    }
  };
}

/** Where a worktree's `node_modules` may resolve and still be read as type DATA: inside the worktree, the harness's own
 *  install, or the managed checkout's `node_modules` — found from the gitdir {@link pinWorktreeGit} vouches for, never
 *  from the worktree's own `.git` text. A plain repository has no separate managed checkout. */
function declarationRoots(wt: string, harnessModules: string): string[] {
  const roots = [realpathSync(wt), harnessModules];
  const pin = pinWorktreeGit(wt);
  if (pin.source === "git-directory") return roots;
  const common = resolve(pin.gitDir, readFileSync(join(pin.gitDir, "commondir"), "utf8").trim());
  const managed = realOrUndefined(join(dirname(common), "node_modules"));
  return managed === undefined ? roots : [...roots, managed];
}

function typecheckInputs(wt: string): { reason: string } | { realModules: string; harness: ReturnType<typeof harnessTypescript> } {
  const nodeModules = join(wt, "node_modules");
  if (!existsSync(nodeModules) || !existsSync(join(wt, "tsconfig.json"))) return { reason: "no tsconfig or node_modules to typecheck with" };
  const harness = harnessTypescript();
  const realModules = realpathSync(nodeModules);
  if (!declarationRoots(wt, harness.modules).some((root) => within(realModules, root))) {
    return { reason: `node_modules resolves outside the worktree, the managed checkout and the harness install: ${realModules}` };
  }
  const treeTs = join(realModules, "typescript", "package.json");
  const treeVersion = existsSync(treeTs) ? (JSON.parse(readFileSync(treeTs, "utf8")) as { version?: unknown }).version : undefined;
  if (treeVersion !== undefined && treeVersion !== harness.version) {
    return { reason: `typescript version skew: harness ${harness.version}, tree ${String(treeVersion)}` };
  }
  return { realModules, harness };
}

function materializedTypecheck(
  wt: string, inputs: { realModules: string; harness: ReturnType<typeof harnessTypescript> },
  git: MergeProbeGit, root: string, ports: MergedTypecheckPorts, publish: boolean,
) {
  const { realModules, harness } = inputs;
  const typecheck = ports.typecheck ?? harnessTypecheck(harness.tsc, root, ports.spawn ?? spawn, {
    canonical: canonicalBuildInfo(wt), tsVersion: harness.version, publish,
  }, typecheckPeakWriter(wt), (warm) => typecheckAdmissionPeak(wt, warm), ports.testSlot, undefined, ports.place);
  const materialise = async (treeish: string, name: string): Promise<string | undefined> => {
    const tar = join(root, `${name}.tar`);
    const dir = join(root, name);
    mkdirSync(dir);
    if ((await git(["archive", "--format=tar", `--output=${tar}`, treeish])).status !== 0) return undefined;
    await new Promise<void>((done, fail) => execFile("tar", ["-xf", tar, "-C", dir], (error) => (error ? fail(error) : done())));
    symlinkSync(realModules, join(dir, "node_modules"));
    return dir;
  };
  return { materialise, typecheck };
}

/** W1-T13421: the trees {@link typecheckPartialRepair} passed, by worktree, so the push that follows does not compile the
 *  same tree again. A commit or tree id names its content, so an entry never goes stale. */
const passedTrees = new Set<string>();
const PASSED_TREES_MAX = 256;
const passedTreeKey = (wt: string, treeish: string): string => `${wt}#${treeish}`;
function rememberPassedTree(wt: string, treeish: string): void {
  passedTrees.add(passedTreeKey(wt, treeish));
  if (passedTrees.size > PASSED_TREES_MAX) passedTrees.delete(passedTrees.values().next().value as string);
}

/** The commit `branch` holds on the remote, which a push from this worktree would replace. Undefined when it holds none or cannot be read. */
async function publishedHead(git: MergeProbeGit, branch: string | undefined): Promise<string | undefined> {
  if (branch === undefined) return undefined;
  const read = await git(["ls-remote", "origin", `refs/heads/${branch}`]);
  return read.status === 0 ? /^[0-9a-f]{40,64}(?=\s)/.exec(read.stdout)?.[0] : undefined;
}

export type PartialRepairTypecheck =
  | { outcome: "passes" }
  | { outcome: "fails"; text: string }
  | { outcome: "skipped"; reason: string };

/** Typecheck the exact stripped tree before it becomes a publishable commit. A failure is reported when either
 *  the harness candidate or the candidate plus refused scope edits passes; otherwise the row says skipped. */
export async function typecheckPartialRepair(
  wt: string, tree: string, ports: MergedTypecheckPorts = {}, candidateTree?: string,
  scopedWorkerTree?: string,
): Promise<PartialRepairTypecheck> {
  let scratch: string | undefined;
  try {
    const inputs = typecheckInputs(wt);
    if ("reason" in inputs) return { outcome: "skipped", reason: inputs.reason };
    scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}partial-typecheck-`));
    const git = ports.git ?? defaultMergeProbeGit(wt);
    // Seeded from the canonical checkout's result, so the check runs warm and waits for memory, not for a test slot. The
    // tree is one repair's candidate, not main merged with it, so its own result is not kept for later checks.
    const { materialise, typecheck } = materializedTypecheck(wt, inputs, git, scratch, ports, false);
    const dir = await materialise(tree, "partial");
    if (dir === undefined) return { outcome: "skipped", reason: "git archive of the partial tree failed" };
    if (!existsSync(join(dir, "tsconfig.json"))) return { outcome: "skipped", reason: "the partial tree has no tsconfig" };
    const result = await typecheck(dir, join(dir, "node_modules"));
    if (result.timedOut) return { outcome: "skipped", reason: "typecheck timed out" };
    if (result.status === null) return { outcome: "skipped", reason: `typecheck could not run: ${result.output.slice(-200)}` };
    if (result.status === 0) {
      rememberPassedTree(wt, tree);
      return { outcome: "passes" };
    }
    const comparisonTrees = [...new Set([candidateTree, scopedWorkerTree].filter((value): value is string => value !== undefined))];
    const comparisonReasons: string[] = [];
    for (const [index, comparisonTree] of comparisonTrees.entries()) {
      if (comparisonTree === tree) {
        comparisonReasons.push("the candidate fails to typecheck too");
        continue;
      }
      const comparisonDir = await materialise(comparisonTree, `candidate-${index}`);
      if (comparisonDir === undefined) {
        comparisonReasons.push("git archive of the candidate tree failed");
        continue;
      }
      const candidate = await typecheck(comparisonDir, join(comparisonDir, "node_modules"));
      if (candidate.timedOut) {
        comparisonReasons.push("candidate typecheck timed out");
        continue;
      }
      if (candidate.status === null) {
        comparisonReasons.push(`candidate typecheck could not run: ${candidate.output.slice(-200)}`);
        continue;
      }
      if (candidate.status === 0) {
        return { outcome: "fails", text: result.output.split("\n").slice(0, 20).join("\n").slice(0, MERGED_TYPECHECK_TEXT_CAP) };
      }
    }
    if (comparisonReasons.length > 0) return { outcome: "skipped", reason: comparisonReasons.find(reason => reason !== "the candidate fails to typecheck too") ?? comparisonReasons[0] };
    if (comparisonTrees.length > 0) return { outcome: "skipped", reason: "the candidate fails to typecheck too" };
    return { outcome: "fails", text: result.output.split("\n").slice(0, 20).join("\n").slice(0, MERGED_TYPECHECK_TEXT_CAP) };
  } catch (error) {
    // An unreadable tree or compiler input does not prove a TypeScript failure.
    return { outcome: "skipped", reason: `partial precheck failed: ${String(error)}` };
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}

/** BACKSTOP (W1-T20609): age is an upper bound counted from read issue when an early check lets a push go. */
export const EARLY_MERGED_TYPECHECK_MAX_AGE_MS = 45 * 60_000;

/** Early checks by worktree and commit, with age counted from read issue so it is an upper bound. */
const earlyMergedTypechecks = new Map<string, { issuedMs: number; passed: Promise<{ mainSha: string; readMs: number } | undefined> }>();

/**
 * W1-T20609: compile `headSha` merged with main now, in the memory place the head's own typecheck just left, while the round
 * runs its suites. The push then finds the answer instead of waiting for memory again. Only a pass is kept: whatever else
 * happened, {@link mergedHeadTypechecks} runs its whole check at the push. The place is given back in every case.
 */
export function startEarlyMergedTypecheck(wt: string, headSha: string, ports: MergedTypecheckPorts & { place: StaticPlace }): void {
  const key = passedTreeKey(wt, headSha);
  const issuedMs = (ports.clock ?? systemClock).now();
  const passed = mergedTreePasses(wt, headSha, ports).catch((error: unknown) => {
    // Collapses every failure into "no pass": the push then runs the full check, which names the reason itself.
    console.error(`early merged typecheck of ${headSha.slice(0, 9)} gave no answer: ${String((error as Error)?.message ?? error).slice(0, 300)}`);
    return undefined;
  }).finally(() => ports.place.release());
  earlyMergedTypechecks.set(key, { issuedMs, passed });
  if (earlyMergedTypechecks.size > PASSED_TREES_MAX) earlyMergedTypechecks.delete(earlyMergedTypechecks.keys().next().value as string);
}

/** The main sha `headSha` typechecks merged with; undefined when it does not, or when nothing could say so. */
async function mergedTreePasses(wt: string, headSha: string, ports: MergedTypecheckPorts): Promise<{ mainSha: string; readMs: number } | undefined> {
  const git = ports.git ?? defaultMergeProbeGit(wt);
  const main = await git(["rev-parse", ports.mainRef ?? "origin/main"]);
  const mainSha = main.stdout.trim();
  if (main.status !== 0 || mainSha === "") return undefined;
  const readMs = (ports.clock ?? systemClock).now();
  // A head that holds main needs no merge, and the push already accepts the pass its own typecheck left.
  if ((await git(["merge-base", "--is-ancestor", mainSha, headSha])).status === 0) return undefined;
  const probe = await probeMerge({ headSha, mainSha, git });
  const inputs = probe.verdict === "clean" ? typecheckInputs(wt) : undefined;
  if (probe.verdict !== "clean" || inputs === undefined || "reason" in inputs) return undefined;
  const root = mkdtempSync(join(tmpdir(), "rmd-merged-typecheck-"));
  try {
    const { materialise, typecheck } = materializedTypecheck(wt, inputs, git, root, ports, true);
    const dir = await materialise(probe.tree, "tree");
    const run = dir === undefined ? undefined : await typecheck(dir, join(dir, "node_modules"));
    return run?.status === 0 && !run.timedOut ? { mainSha, readMs } : undefined;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The early pass for this exact commit, once, while its reading of main is fresh enough. */
async function earlyMergedPass(wt: string, headSha: string, clock: Clock): Promise<{ mainSha: string; mainAgeMs: number; mainReadLatencyMs: number } | undefined> {
  const key = passedTreeKey(wt, headSha);
  const early = earlyMergedTypechecks.get(key);
  earlyMergedTypechecks.delete(key);
  const passed = await early?.passed;
  if (early === undefined || passed === undefined) return undefined;
  const mainAgeMs = clock.now() - early.issuedMs;
  return mainAgeMs <= EARLY_MERGED_TYPECHECK_MAX_AGE_MS
    ? { mainSha: passed.mainSha, mainAgeMs, mainReadLatencyMs: passed.readMs - early.issuedMs } : undefined;
}

/**
 * W1-T5658: would CI's `refs/pull/N/merge` — this head merged with main — still typecheck? Two sides can add
 * the same import at different lines (#9085: TS2300), which git merges with no textual conflict, so a head that
 * compiles alone says nothing about the tree CI builds. Run `git merge-tree --write-tree`, materialise a clean
 * merge in a scratch directory with the worktree's node_modules linked, and run `tsc --noEmit` there — async,
 * off the daemon's loop. Only when that fails AND the head alone passes is the push refused.
 * W1-T6155: the compiler is the harness's, its env the proof allowlist with a throwaway HOME (W1-T6124); the trees
 * and their declarations are data. A tree whose installed typescript is not the harness's version is skipped by
 * name rather than judged by a compiler CI would not run.
 * W1-T13421: when main is already in the head, the merge IS the head. Only a fix round's push compiles it then: the
 * sweep's merged-head check reads this skip as "no answer" and updates the branch, as before.
 */
export async function mergedHeadTypechecks(wt: string, ports: MergedTypecheckPorts = {}): Promise<MergedTypecheckResult> {
  const git = ports.git ?? defaultMergeProbeGit(wt);
  const mainRef = ports.mainRef ?? "origin/main";
  let scratch: string | undefined;
  try {
    const head = await git(["rev-parse", "HEAD"]);
    const main = await git(["rev-parse", mainRef]);
    const headSha = head.stdout.trim();
    const mainSha = main.stdout.trim();
    if (head.status !== 0 || main.status !== 0 || headSha === "" || mainSha === "") return { outcome: "skipped", reason: `${mainRef} unreadable` };
    if (headSha === mainSha) return { outcome: "skipped", reason: "head is main" };
    const { fixRound } = ports;
    const early = fixRound === undefined ? undefined : await earlyMergedPass(wt, headSha, ports.clock ?? systemClock);
    if (early !== undefined) return { outcome: "passes", ...early };
    const containsMain = (await git(["merge-base", "--is-ancestor", mainSha, headSha])).status === 0;
    if (containsMain && fixRound === undefined) return { outcome: "skipped", reason: "head contains main" };
    const probe = containsMain ? undefined : await probeMerge({ headSha, mainSha, git });
    if (probe !== undefined && probe.verdict !== "clean") return { outcome: "skipped", reason: `merge ${probe.verdict}` };
    // The round's own preflight compiles most candidates: this check is for the head it could not judge or never saw.
    if (containsMain && (passedTrees.has(passedTreeKey(wt, headSha)) ||
      passedTrees.has(passedTreeKey(wt, (await git(["rev-parse", `${headSha}^{tree}`])).stdout.trim())))) return { outcome: "passes", mainSha };
    const inputs = typecheckInputs(wt);
    if ("reason" in inputs) return { outcome: "skipped", reason: inputs.reason };
    const root = mkdtempSync(join(tmpdir(), "rmd-merged-typecheck-"));
    scratch = root;
    const { materialise, typecheck } = materializedTypecheck(wt, inputs, git, root, ports, true);
    const compile = async (treeish: string, name: string, what: string): Promise<{ status: number; output: string } | { reason: string }> => {
      const dir = await materialise(treeish, name);
      if (dir === undefined) return { reason: `git archive of ${what} failed` };
      const run = await typecheck(dir, join(dir, "node_modules"));
      const which = name === "tree" ? "" : `${name} `;
      if (run.timedOut) return { reason: `${which}typecheck timed out` };
      if (run.status === null) return { reason: `${which}typecheck could not run:${run.output.slice(-200)}` };
      return { status: run.status, output: run.output };
    };
    const merged = probe === undefined ? undefined : await compile(probe.tree, "tree", "the merged tree");
    if (merged !== undefined && "reason" in merged) return { outcome: "skipped", reason: merged.reason };
    if (merged?.status === 0) return { outcome: "passes", mainSha };
    const alone = await compile(headSha, "head", "the head");
    if ("reason" in alone) return { outcome: "skipped", reason: alone.reason };
    if (alone.status !== 0) {
      const failed = { outcome: "head_fails" as const, mainSha, text: alone.output.slice(0, MERGED_TYPECHECK_TEXT_CAP) };
      if (fixRound === undefined) return failed;
      const undecided = (reason: string) => ({ outcome: "skipped" as const, reason, errors: failed.text });
      // A compiler that crashed or ran out of memory exits non-zero too, and that says nothing about the code.
      if (!/\berror TS\d/.test(alone.output)) return undecided(`head typecheck exited ${alone.status} and named no compiler error`);
      const startSha = fixRound.startSha ?? await publishedHead(git, fixRound.branch);
      if (startSha === undefined) return { ...failed, origin: { round: false, why: "the head this round began from is not known" } };
      const start = await compile(startSha, "start", "the round's starting head");
      if ("reason" in start) return undecided(start.reason);
      if (start.status !== 0) return { ...failed, origin: { round: false, why: `the head this round began from (${startSha.slice(0, 9)}) fails too` } };
      // A round that merged main in may have brought main's own failure with it.
      const base = containsMain ? mainSha : (await git(["merge-base", mainSha, headSha])).stdout.trim();
      const held = await git(["merge-base", "--is-ancestor", base, startSha]);
      if (held.status !== 0 && held.status !== 1) return undecided("the round's own history is unreadable");
      if (held.status === 1) {
        const main = await compile(base, "main", "the main this round merged");
        if ("reason" in main) return undecided(main.reason);
        if (main.status !== 0) return { ...failed, origin: { round: false, why: `the main this round merged (${base.slice(0, 9)}) fails too` } };
      }
      return { ...failed, origin: { round: true, startSha } };
    }
    if (merged === undefined) return { outcome: "passes", mainSha };
    return { outcome: "merged_fails", mainSha, text: merged.output.slice(0, MERGED_TYPECHECK_TEXT_CAP) };
  } catch (e) {
    return { outcome: "skipped", reason: `precheck failed: ${String((e as Error)?.message ?? e)}` };
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  }
}
