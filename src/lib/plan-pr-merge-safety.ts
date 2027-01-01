/**
 * W1-T5748 — WHETHER A BEHIND PLAN PR CAN MERGE AS-IS. W1-T5472 refreshed every behind plan PR,
 * because #8871 merged two commits behind and git joined two `priority:` lines into one shard. A
 * refreshed plan PR needs ~15 min of checks and review and main moves faster, so batch 9 (#9138)
 * and batch 10 (#9155) were re-headed again and again on 2026-10-04 and never merged.
 *
 * The hazard is a merged plan that does not load. Only one case rules it out: the MERGED TREE LOADS
 * — `git merge-tree` of the PR head into main's tip is clean and the plan read from that tree's
 * blobs quarantines nothing. W1-T5780: path DISJOINTNESS is not that (two shards may declare one
 * new id, or a depends_on may name a task main removed), so it is evidence, never a basis.
 * Anything else, or an unreadable input: refresh, up to
 * {@link PLAN_PR_REFRESH_BOUND} times, then escalate to the operator.
 */
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { WRITE_ONLY_LEDGER_BASELINE } from "./baseline-self-serve.js";
import { isOwnFileRefreshRow } from "./ledger-carry.js";
import { step, type Steps } from "./git-push.js";
import { singlePrRestArgs } from "./open-prs-rest.js";
import { mergePlanBlobsQuarantiningDuplicates, parseBlobBatch, PlanBlobCache } from "./plan.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { runRouted } from "./spawn-helper.js";
import { makeTempDir } from "./tmp.js";

/** BACKSTOP: plan_pr_behind refreshes one PR may take before it is escalated instead. The safe
 *  merge above is the primary control; this fires only when the merged plan stays unprovable. */
export const PLAN_PR_REFRESH_BOUND = 3;

/** GitHub's compare lists at most 300 files; a list that long may hide a plan path past it. */
const COMPARE_FILES_SHOWN = 300;
/** BACKSTOP on one git call (a fetch can hang on the network). */
const GIT_CALL_MS = 60_000;

/** The plan's paths inside a repo, relative to its root: the monolith and the shard directory. */
export interface PlanRelPaths {
  monolith: string;
  planDir: string;
}

/** {@link PlanRelPaths} from the repo's own layout ({@link resolveRepoLayout}). */
export function planRelPaths(root: string, readOverride?: (path: string) => string | undefined): PlanRelPaths {
  const layout = resolveRepoLayout(root, readOverride); // undefined reads the root's own override file
  return { monolith: relative(root, layout.planMonolith), planDir: relative(root, layout.planDir) };
}

export type MergedTreePlan =
  | { state: "loads" }
  | { state: "conflict" }
  | { state: "quarantined"; ids: string[] }
  | { state: "refused"; detail: string }
  | { state: "unreadable"; error: string; gitStderr?: string };

/** What {@link decidePlanPrMergeSafety} rules on. An absent path list was unreadable. */
export interface PlanMergeSafetyReadings {
  prPlanPaths?: string[];
  mainPlanPaths?: string[];
  /** Read for EVERY behind plan PR (W1-T5780): disjoint paths are evidence, never a merge basis. */
  mergedTree?: MergedTreePlan;
  /** W1-T9536 — the same two compares' full file lists, for the own-files overlap check. */
  ownFiles?: OwnFilesReadings;
  error?: string;
}

/** W1-T5780: the only basis is a merged tree that loads; path disjointness is evidence beside it. */
export type PlanMergeSafeBasis = "merged_tree";

export interface PlanPrRefreshes {
  count: number;
  heads: string[];
}

export type PlanPrMergeSafetyDecision =
  | { action: "merge"; basis: PlanMergeSafeBasis; disjoint: boolean }
  | { action: "refresh"; why: string }
  | { action: "escalate"; why: string; refreshes: number; heads: string[] };

export function decidePlanPrMergeSafety(input: {
  readings: PlanMergeSafetyReadings | undefined;
  refreshes: PlanPrRefreshes;
  bound?: number;
}): PlanPrMergeSafetyDecision {
  const r = input.readings;
  // Disjoint PATHS do not make a disjoint PLAN: two shards can declare one new id, or a depends_on can
  // name a task main removed, with no path in common. Only the merged plan loading is a basis.
  if (r?.mergedTree?.state === "loads") {
    const disjoint = !!r.prPlanPaths && !!r.mainPlanPaths && plansDisjoint(r.prPlanPaths, r.mainPlanPaths);
    return { action: "merge", basis: "merged_tree", disjoint };
  }
  const why = unsafeReason(r);
  if (input.refreshes.count >= (input.bound ?? PLAN_PR_REFRESH_BOUND)) {
    return { action: "escalate", why, refreshes: input.refreshes.count, heads: input.refreshes.heads };
  }
  return { action: "refresh", why };
}

function unsafeReason(r: PlanMergeSafetyReadings | undefined): string {
  if (r === undefined) return "no plan merge-safety reader is wired";
  if (r.error !== undefined) return r.error;
  const tree = r.mergedTree;
  if (tree?.state === "conflict") return "the merged tree conflicts";
  if (tree?.state === "quarantined") return `the merged plan quarantines ${tree.ids.join(", ")}`;
  if (tree?.state === "refused") return `the merged plan does not load: ${tree.detail}`;
  if (tree?.state === "unreadable") return `the merged tree was unreadable: ${tree.error}`;
  if (!r.prPlanPaths) return "the PR's plan paths were unreadable";
  if (!r.mainPlanPaths) return "main's plan changes since the merge base were unreadable";
  return "the merged tree was not read";
}

/** W1-T9670: git's stderr tail behind an unreadable merged tree, for the ledger row's `git_stderr`. */
export function mergedTreeGitStderr(r: PlanMergeSafetyReadings | undefined): string | undefined {
  return r?.mergedTree?.state === "unreadable" ? r.mergedTree.gitStderr : undefined;
}

/** A merged tree git failed to READ (25 of 25 plan_pr_behind refreshes, 10-12..15), not one found unsafe. */
export function mergedTreeUnread(r: PlanMergeSafetyReadings | undefined): boolean {
  return r?.error === undefined && r?.mergedTree?.state === "unreadable";
}

export function plansDisjoint(prPaths: readonly string[], mainPaths: readonly string[]): boolean {
  const main = new Set(mainPaths);
  return !prPaths.some((p) => main.has(p));
}

/** W1-T5696 — the files `main` changed since a PR head, from the same compare call that measures the
 *  distance. `truncated` when GitHub capped the list (300), so absence of a path proves nothing. */
export interface BaseChangedFiles {
  files: readonly string[];
  truncated: boolean;
}

/** W1-T5696 — main-side paths that move a PR's verdict without touching any of the PR's own files:
 *  recorded baselines, the two CI workflows, and the dependency/compiler manifests. `*` matches within
 *  one path segment. */
export const REFRESH_RELEVANT_BASE_PATHS: readonly string[] = [
  "scripts/*-baseline.json",
  ".github/workflows/ci.yml",
  ".github/workflows/ci-gate.yml",
  "package.json",
  "package-lock.json",
  "tsconfig*.json",
];

/** `*` is the only glob character; every other character in a path glob is literal. */
function refreshPathMatches(glob: string, path: string): boolean {
  const parts = glob.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`^${parts.join("[^/]*")}$`).test(path);
}

/**
 * A regenerated index is not a file two PRs share. Every docs PR rewrites docs/docs-index.json, so with
 * it counted, any docs PR landing refreshed every other passed docs PR: from 2026-12-13 19:09Z to
 * 2026-12-15 00:07Z #22193, #22214 and #22203 were refreshed 23 times and none merged; 12 of those
 * refreshes had docs/docs-index.json as their only cause. Each entry is one doc's own line set, so git
 * merges two PRs' entries cleanly or reports a conflict (not mergeable, which takes its own path), and
 * every later PR's docs-index-check runs on its merge with main, so a stale index would fail there.
 */
export const OWN_FILE_OVERLAP_EXEMPT: ReadonlySet<string> = new Set(["docs/docs-index.json"]);

/** W1-T5696 — does `main` carry a change this PR must re-run against, and which files say so? A
 *  missing map entry, unknown PR file list or truncated base list is `distance-unknown`: today's
 *  refresh is kept. */
export function distanceRefreshCause(
  behindBy: number,
  prFiles: readonly string[] | undefined,
  base: BaseChangedFiles | undefined,
  ceiling: number,
  opts: { pastOwnFilesBound?: boolean } = {},
): { reason: "distance-overlap" | "distance-baseline" | "distance-ceiling" | "distance-unknown" | undefined; files: string[] } {
  if (base === undefined || prFiles === undefined || base.truncated) return { reason: "distance-unknown", files: [] };
  const own = new Set(opts.pastOwnFilesBound === true ? [] : prFiles);
  const overlap = base.files.filter((f) => own.has(f) && !OWN_FILE_OVERLAP_EXEMPT.has(f));
  if (overlap.length > 0) return { reason: "distance-overlap", files: overlap };
  const relevant = base.files.filter((f) => REFRESH_RELEVANT_BASE_PATHS.some((glob) => refreshPathMatches(glob, f)));
  if (relevant.length > 0) return { reason: "distance-baseline", files: relevant };
  if (behindBy > ceiling) return { reason: "distance-ceiling", files: [] };
  return { reason: undefined, files: [] };
}

/** The gate that reads {@link WRITE_ONLY_LEDGER_BASELINE}. */
export const WRITE_ONLY_LEDGER_GATE_SCRIPT = "scripts/write-only-ledger-step-ratchet.mjs";
/** W1-T18529 — that gate's script and every file it imports. On the merged tree they are main's own as long as the PR edits none. */
export const WRITE_ONLY_LEDGER_GATE_FILES: readonly string[] = [WRITE_ONLY_LEDGER_GATE_SCRIPT, "scripts/lib/argv.mjs", "scripts/lib/git.mjs"];

/** W1-T15505 — is the write-only ledger step baseline the ONLY main change that refreshes this PR? Judged over every
 *  cause at once, because {@link distanceRefreshCause} names overlaps alone when there are some. An unread or cut list,
 *  or an edit to the gate's own script on either side, answers no. */
export function onlyWriteOnlyBaselineRefreshes(prFiles: readonly string[] | undefined, base: BaseChangedFiles | undefined): boolean {
  if (prFiles === undefined || base === undefined || base.truncated) return false;
  if (prFiles.includes(WRITE_ONLY_LEDGER_GATE_SCRIPT) || base.files.includes(WRITE_ONLY_LEDGER_GATE_SCRIPT)) return false;
  const own = new Set(prFiles);
  const causes = base.files.filter((f) => (own.has(f) && !OWN_FILE_OVERLAP_EXEMPT.has(f)) ||
    REFRESH_RELEVANT_BASE_PATHS.some((glob) => refreshPathMatches(glob, f)));
  return causes.length > 0 && causes.every((f) => f === WRITE_ONLY_LEDGER_BASELINE);
}

/** W1-T18476 — main's own CI runs these for every commit, so a passed PR that main changed them under is checked on the
 *  merged tree and not sent through CI again (the operator's decision, 2026-12-23). A PR that edits one itself is not. */
const CI_WORKFLOWS: ReadonlySet<string> = new Set([".github/workflows/ci.yml", ".github/workflows/ci-gate.yml"]);

/** The package manifests. A PR that edits neither lands on main's, and the merged-tree check compiles against their install. */
const PACKAGE_FILES: readonly string[] = ["package.json", "package-lock.json"];

/** W1-T19116 — the suites that enforce each limits file. The merged-tree check runs them when main changed the file, so a
 *  passed PR is not sent through CI again for it (the operator's decision, 2026-12-26). A limits file not named here still
 *  refreshes the branch. */
export const MERGED_TREE_SUITES: ReadonlyMap<string, readonly string[]> = new Map([
  ["scripts/carried-step-ends-baseline.json", ["test/ledger/every-step-the-live-log-keeps-says-when-its-rows-end.test.ts"]],
  ["scripts/bound-kind-baseline.json", ["test/bound-kind-declared.test.ts"]],
  ["scripts/census-precheck-parity-baseline.json", ["test/every-ci-census-is-asked-before-the-push.test.ts", "test/every-ci-script-ratchet-has-a-pre-push-verdict.test.ts"]],
  ["scripts/clock-signature-baseline.json", ["test/ci/gates/make-the-clock-signature-check-judge-growth-not-serialized-text.test.ts"]],
  ["scripts/console-parity-baseline.json", ["test/console-parity-ratchet.test.ts"]],
  ["scripts/fixture-copy-baseline.json", ["test/fixture-copy-census.test.ts"]],
  ["scripts/knowledge-budget-baseline.json", ["test/knowledge-budget-derivation.test.ts", "test/claude-md-rules-reach-their-scope.test.ts"]],
  ["scripts/plan-reader-catalog-baseline.json", ["test/rules/every-plan-reader-names-the-catalog-it-reads.test.ts"]],
]);

/** PRIMARY CONTROL: inventories limits files that keep the branch refresh and why no suite was selected; imposes no numerical bound. */
export const LIMITS_FILES_THAT_REFRESH: ReadonlyMap<string, string> = new Map([
  ["scripts/affected-reach-baseline.json", "Main changed this file, but no suite has been proved for it yet."],
  ["scripts/assertion-discrimination-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/claude-md-budget-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/clock-sweep-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/cold-tsx-spawn-timeout-baseline.json", "New file, no merged-tree suite was chosen for it yet."],
  ["scripts/comment-load-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/coverage-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/credential-reach-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/cycle-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/deps-interface-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/error-subclass-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/gh-transport-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/learnings-budget-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/mutation-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/openapi-route-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/promotion-ceilings-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/promotion-floors-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/proof-discrimination-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/rule-checks-wall-time-baseline.json", "No suite enforces this file yet."],
  ["scripts/self-path-proof-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/source-size-baseline.json", "Main changed this file, but no suite has been proved for it yet."],
  ["scripts/source-text-assertion-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/state-citation-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/task-id-existence-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/workflow-guard-mutation-baseline.json", "Main has not changed this file since 2026-12-05, so no suite was chosen."],
  ["scripts/write-only-ledger-step-baseline.json", "This file has its own gate on the merged tree under W1-T15505."],
]);

/** The suites the merged-tree check owes main's changes to the limits files. */
export function limitsSuitesFor(mainFiles: readonly string[]): string[] {
  return mainFiles.flatMap((f) => MERGED_TREE_SUITES.get(f) ?? []);
}

/** W1-T17930 — is everything that refreshes this PR a main change the merged-tree check judges: to the PR's own files, to the
 *  CI workflows (W1-T18476), or to the package files or a {@link MERGED_TREE_SUITES} file (W1-T19116), which the PR must not
 *  edit itself? The write-only ledger step baseline may stand beside either, because that check runs its
 *  gate too (W1-T18270), and with main's own edit to the gate's script it is a change of its own: the check runs that script
 *  (W1-T18529). Any other refresh-relevant path, a PR that edits that script or a file it imports, a PR that edits a CI
 *  workflow main changed, an unread or cut list, or no such change at all answers no. */
export function onlyOwnFilesRefresh(prFiles: readonly string[] | undefined, base: BaseChangedFiles | undefined): boolean {
  if (prFiles === undefined || base === undefined) return false;
  const gated = base.files.includes(WRITE_ONLY_LEDGER_BASELINE);
  if (prFiles.some((f) => WRITE_ONLY_LEDGER_GATE_FILES.includes(f))) return false;
  const workflow = base.files.some((f) => CI_WORKFLOWS.has(f));
  if (workflow && prFiles.some((f) => CI_WORKFLOWS.has(f))) return false;
  const packages = base.files.some((f) => PACKAGE_FILES.includes(f));
  if (packages && prFiles.some((f) => PACKAGE_FILES.includes(f))) return false;
  const limits = base.files.filter((f) => MERGED_TREE_SUITES.has(f));
  if ([...limits, ...limitsSuitesFor(limits)].some((f) => prFiles.includes(f))) return false;
  const judged = new Set([WRITE_ONLY_LEDGER_BASELINE, ...CI_WORKFLOWS, ...PACKAGE_FILES, ...limits]);
  const rest = { ...base, files: base.files.filter((f) => !judged.has(f)) };
  const { reason } = distanceRefreshCause(0, prFiles, rest, Infinity);
  if (reason === undefined) return workflow || packages || limits.length > 0 || (gated && base.files.includes(WRITE_ONLY_LEDGER_GATE_SCRIPT));
  return reason === "distance-overlap" && distanceRefreshCause(0, prFiles, rest, Infinity, { pastOwnFilesBound: true }).reason === undefined;
}

/** W1-T9536 — the PR's own non-plan files (`undefined` when unread or cut short) and main's files
 *  since the merge base. Plan paths are left to the merged-plan load (W1-T5748). */
export interface OwnFilesReadings {
  prFiles?: string[];
  mainFiles?: BaseChangedFiles;
  error?: string;
}

/** W1-T9536 — W1-T5696's overlap and baseline arms, with no distance arm: main changed this PR's own
 *  files, a refresh-relevant path, or a list went unread. Any cause refreshes a behind PR. */
export function mainChangedOwnFiles(
  own: OwnFilesReadings | undefined,
  opts: { pastOwnFilesBound?: boolean } = {},
): { cause: "overlap" | "baseline" | "unread"; files: string[] } | undefined {
  // A plan-only PR (#11901, 10-15) has no own file main can change: the merged-plan load judges it.
  if (own?.error === undefined && own?.prFiles?.length === 0) return undefined;
  const cause = distanceRefreshCause(0, own?.prFiles, own?.error === undefined ? own?.mainFiles : undefined, Infinity, opts);
  if (cause.reason === "distance-overlap") return { cause: "overlap", files: cause.files };
  if (cause.reason === "distance-baseline") return { cause: "baseline", files: cause.files };
  return cause.reason === undefined ? undefined : { cause: "unread", files: [] };
}

/**
 * PRIMARY CONTROL: own-file refreshes a passed PR takes before main's later changes to its own files stop refreshing it.
 * Each refresh re-runs ci-gate (~45 min) and the review, and a busy file changes on main faster than
 * that: #22226 (src/lib/sweep.ts) took 6 main-merges, twice with main changing sweep.ts 7 min after
 * green, and every other PR on that file queued behind it. Past the bound the PR merges on the checks
 * of its last refresh, so it skips only what main changed since then. A conflict, a baseline or
 * workflow change, an unread file list, a plan PR and a ratchet collision are judged as before.
 */
export const OWN_FILES_REFRESH_BOUND = 3;

/** Own-file refreshes per PR url, one per head replaced: the merge and arm preflights' `overlap`
 *  updates and the sweep's refreshes GitHub accepted that carry `own_files_overlap` (or the
 *  distance-overlap reason). A baseline-only or unread refresh is not counted. One pass over the ledger. */
export function ownFilesRefreshCounts(lines: Iterable<Record<string, unknown>>): Map<string, number> {
  const heads = new Map<string, Set<string>>();
  for (const l of lines) {
    if (!isOwnFileRefreshRow(l) || typeof l.pr_url !== "string") continue;
    const preflight = l.step === "automerge.direct_merge_updated";
    const head = preflight ? l.prior_head_sha : l.head_sha;
    const set = heads.get(l.pr_url) ?? new Set<string>();
    set.add(typeof head === "string" ? head : `unkeyed-${set.size}`);
    heads.set(l.pr_url, set);
  }
  return new Map([...heads].map(([url, set]) => [url, set.size]));
}

/** This PR's earlier `plan_pr_behind` refreshes, with the head each one replaced. */
export function planPrRefreshesFromLedger(lines: ReadonlyArray<Record<string, unknown>>, prUrl: string): PlanPrRefreshes {
  const rows = lines.filter((l) => l.step === "automerge.direct_merge_updated" && l.reason === "plan_pr_behind" && l.pr_url === prUrl);
  return { count: rows.length, heads: rows.flatMap((l) => (typeof l.prior_head_sha === "string" ? [l.prior_head_sha] : [])) };
}

/** A compare's plan paths (a rename counts its old path), or `undefined` when the list cannot be
 *  trusted: absent, empty, or as long as GitHub ever shows. */
function comparePlanPaths(compare: unknown, planDir: string): string[] | undefined {
  const files = (compare as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files) || files.length === 0 || files.length >= COMPARE_FILES_SHOWN) return undefined;
  return files
    .flatMap((f) => [(f as { filename?: unknown })?.filename, (f as { previous_filename?: unknown })?.previous_filename])
    .filter((p): p is string => typeof p === "string" && p.startsWith(`${planDir}/`));
}

export interface PlanSafetyGitResult {
  status: number | null;
  stdout: string;
  /** W1-T9670: the signal that ended the child (its timeout's kill); absent or null when it exited. */
  signal?: string | null;
  /** W1-T9670: the tail of what git wrote to stderr ({@link STDERR_TAIL_CHARS}). */
  stderr?: string;
  /** What git printed, undecoded, for a call that asked for `"bytes"`; `stdout` is then empty. A runner may ignore the
   *  ask and answer with `stdout`. The memory is shared, so a worker thread is handed it without a copy. */
  bytes?: Uint8Array<SharedArrayBuffer>;
}

/** W1-T9670: how much of git's stderr a reading keeps — its last lines name the failure. */
const STDERR_TAIL_CHARS = 800;

function stderrTail(text: string | undefined): string {
  const t = (text ?? "").trim();
  return t.length > STDERR_TAIL_CHARS ? `...${t.slice(-STDERR_TAIL_CHARS)}` : t;
}
/** One git call in the repo clone; never throws for a non-zero exit. */
export type PlanSafetyGit = (args: readonly string[], stdin?: string, as?: "bytes") => PlanSafetyGitResult | Promise<PlanSafetyGitResult>;

/** The most stdout one call keeps, as execFile's `maxBuffer` held it on the pipe. A caller passes its own only in a test. */
const STDOUT_CAP_BYTES = 1 << 26;

export function planSafetyGitSync(cwd: string, capBytes = STDOUT_CAP_BYTES): PlanSafetyGit {
  return (args, stdin) => {
    const res = spawnSync("git", [...args], { cwd, encoding: "utf8", input: stdin, timeout: GIT_CALL_MS, maxBuffer: capBytes });
    // git can exit 0 before node's kill reaches it, so an answer past the cap is a failure even at status 0.
    const said = res.error === undefined ? res.stderr : `${res.stderr ?? ""}\n${res.error.message}`;
    return { status: res.error === undefined ? res.status : null, stdout: res.stdout ?? "", signal: res.signal, stderr: stderrTail(said) };
  };
}

/** The whole of `path`, or a throw when it holds more than `cap` bytes. One descriptor, so the size is the read file's own. */
function readWithin(path: string, cap: number, as?: "bytes"): Pick<PlanSafetyGitResult, "stdout" | "bytes"> {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    // Node's reason, kept beside git's own words, as execFile's maxBuffer reported it.
    if (size > cap) throw new Error("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
    if (as === undefined) return { stdout: readFileSync(fd, "utf8") };
    const bytes = new Uint8Array(new SharedArrayBuffer(size));
    let end = 0;
    for (let got = -1; end < size && got !== 0; end += got) got = readSync(fd, bytes, end, size - end, end);
    return { stdout: "", bytes: bytes.subarray(0, end) };
  } finally {
    closeSync(fd);
  }
}

/**
 * GIT'S STDIN AND STDOUT ARE FILES, NOT PIPES THE DAEMON LOOP MUST SERVICE. On 2026-11-05 the merged
 * plan's batch read (4,915 shards, ~29 MB of stdout) takes 0.3 s on the host, yet #16943 and #16945 refused as
 * "git cat-file --batch exited null, killed by SIGTERM (its bound)" while core's loop was held for 60-90 s at a
 * time. Through a pipe, git blocks once ~64 KB sits unread, so a held loop stalled git itself, and since W1-T11368
 * a held loop no longer re-arms the bound forever. With files, git finishes on its own time: the bound now measures
 * git's work, not the loop's. What git wrote is read in ONE turn, where an awaited read takes a turn per 512 KB. The spawn
 * helper starts git, so the fork copies the helper's memory map and not the daemon's.
 */
export function planSafetyGitAsync(cwd: string, capBytes = STDOUT_CAP_BYTES): PlanSafetyGit {
  return async (args, stdin, as) => {
    let dir: string | undefined;
    let said = "";
    try {
      dir = makeTempDir("plan-safety-git");
      const out = join(dir, "out");
      const input = stdin === undefined ? undefined : join(dir, "in");
      if (input !== undefined) writeFileSync(input, stdin!);
      const ended = await runRouted({ file: "git", args, cwd, files: { in: input, out }, timeoutMs: GIT_CALL_MS });
      said = ended.stderr;
      if (ended.error !== undefined) throw new Error(`spawn git ${ended.error}`);
      const printed = readWithin(out, capBytes, as);
      // a child killed at its bound is a kill, even when it trapped the signal and exited 0.
      if (ended.timedOut) return { status: null, ...printed, signal: ended.signal ?? "SIGTERM", stderr: stderrTail(said) };
      return { status: ended.exitCode, ...printed, signal: ended.signal, stderr: stderrTail(said) };
    } catch (e) {
      return { status: null, stdout: "", signal: null, stderr: stderrTail(`${said}\n${String((e as Error)?.message ?? e)}`) };
    } finally {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    }
  };
}

/** Both lists a compare names (a rename counts its old path); `undefined` without a files array. */
function compareFiles(compare: unknown): BaseChangedFiles | undefined {
  const files = (compare as { files?: unknown } | undefined)?.files;
  if (!Array.isArray(files)) return undefined;
  const names = files
    .flatMap((f) => [(f as { filename?: unknown })?.filename, (f as { previous_filename?: unknown })?.previous_filename])
    .filter((p): p is string => typeof p === "string");
  return { files: names, truncated: files.length >= COMPARE_FILES_SHOWN };
}

function ownFilesFrom(prCompare: unknown, mainCompare: unknown, planDir: string): OwnFilesReadings {
  const pr = compareFiles(prCompare);
  const mainFiles = compareFiles(mainCompare);
  const prFiles = pr && !pr.truncated ? pr.files.filter((p) => !p.startsWith(`${planDir}/`)) : undefined;
  return { ...(prFiles ? { prFiles } : {}), ...(mainFiles ? { mainFiles } : {}) };
}

type CompareReads =
  | { base: string; head: string; prCompare: unknown; mainCompare: unknown; mainTip: string }
  | { error: string; prCompare?: unknown };

/** The PR's row (base ref, head), `compare/<base>...<head>` (its files, merge base and main's tip),
 *  then `compare/<merge base>...<main tip>` (main's files since). A read that throws propagates. */
function* compareReadsSteps(target: { owner: string; repo: string; prNumber: number }, rest: (args: string[]) => unknown): Steps<CompareReads> {
  const api = `repos/${target.owner}/${target.repo}`;
  const pr = (yield* step(() => rest(singlePrRestArgs(target.owner, target.repo, target.prNumber)))) as
    | { base?: { ref?: unknown }; head?: { sha?: unknown } }
    | undefined;
  const base = pr?.base?.ref;
  const head = pr?.head?.sha;
  if (typeof base !== "string" || typeof head !== "string") return { error: "the pull read named no base ref or head sha" };
  const prCompare = (yield* step(() => rest(["api", `${api}/compare/${encodeURIComponent(base)}...${head}`]))) as
    | { base_commit?: { sha?: unknown }; merge_base_commit?: { sha?: unknown } }
    | undefined;
  const mergeBase = prCompare?.merge_base_commit?.sha;
  const mainTip = prCompare?.base_commit?.sha;
  if (typeof mergeBase !== "string" || typeof mainTip !== "string") return { prCompare, error: "the compare named no merge base or main tip" };
  const mainCompare = yield* step(() => rest(["api", `${api}/compare/${mergeBase}...${mainTip}`]));
  return { base, head, prCompare, mainCompare, mainTip };
}

/** W1-T9536 — {@link OwnFilesReadings} for a behind PR that touches no plan path. */
export function* readOwnFilesSteps(
  target: { owner: string; repo: string; prNumber: number },
  rest: (args: string[]) => unknown,
  plan: PlanRelPaths = planRelPaths("/", () => undefined),
): Steps<OwnFilesReadings> {
  try {
    const reads = yield* compareReadsSteps(target, rest);
    if ("error" in reads) return { error: reads.error };
    return ownFilesFrom(reads.prCompare, reads.mainCompare, plan.planDir);
  } catch (e) {
    // an unread list is the reading: mainChangedOwnFiles refreshes on it.
    return { error: String((e as Error)?.message ?? e) };
  }
}

/**
 * The readings for one PR, from {@link compareReadsSteps}'s reads. Git then merges the two for EVERY
 * PR: the path lists are evidence only (W1-T5780). `capBytes` is the stdout cap of the calls `git` makes.
 */
export function* readPlanMergeSafetySteps(
  target: { owner: string; repo: string; prNumber: number },
  rest: (args: string[]) => unknown,
  git: PlanSafetyGit,
  plan: PlanRelPaths = planRelPaths("/", () => undefined),
  capBytes = STDOUT_CAP_BYTES,
): Steps<PlanMergeSafetyReadings> {
  try {
    const reads = yield* compareReadsSteps(target, rest);
    if ("error" in reads) {
      return "prCompare" in reads ? { prPlanPaths: comparePlanPaths(reads.prCompare, plan.planDir), error: reads.error } : { error: reads.error };
    }
    const prPlanPaths = comparePlanPaths(reads.prCompare, plan.planDir);
    const mainPlanPaths = comparePlanPaths(reads.mainCompare, plan.planDir);
    const readings = { ...(prPlanPaths ? { prPlanPaths } : {}), ...(mainPlanPaths ? { mainPlanPaths } : {}) };
    const ownFiles = ownFilesFrom(reads.prCompare, reads.mainCompare, plan.planDir);
    const mergedTree = yield* mergedTreePlanSteps(git, plan, { sha: reads.mainTip, ref: reads.base }, { sha: reads.head, ref: `refs/pull/${target.prNumber}/head` }, capBytes);
    return { ...readings, ownFiles, mergedTree };
  } catch (e) {
    // the read failure is the reading: decidePlanPrMergeSafety refreshes on it, naming it.
    return { error: String((e as Error)?.message ?? e) };
  }
}

function* mergedTreePlanSteps(
  git: PlanSafetyGit,
  plan: PlanRelPaths,
  main: { sha: string; ref: string },
  head: { sha: string; ref: string },
  capBytes: number,
): Steps<MergedTreePlan> {
  try {
    for (const c of [main, head]) {
      if ((yield* gitStep(git, ["cat-file", "-e", `${c.sha}^{commit}`])).status === 0) continue;
      const fetched = yield* gitStep(git, ["fetch", "--no-tags", "--quiet", "origin", c.ref]);
      if ((yield* gitStep(git, ["cat-file", "-e", `${c.sha}^{commit}`])).status !== 0) {
        return fetched.status === 0 ? { state: "unreadable", error: `${c.sha} is not in the clone after fetching ${c.ref}` }
          : gitStepUnreadable(`git fetch ${c.ref}`, fetched);
      }
    }
    const merged = yield* gitStep(git, ["merge-tree", "--write-tree", "--no-messages", main.sha, head.sha]);
    const tree = merged.stdout.split("\n")[0]?.trim() ?? "";
    if (merged.status === 1) return { state: "conflict" };
    if (merged.status !== 0) return gitStepUnreadable("git merge-tree", merged);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { state: "unreadable", error: `git merge-tree exited ${merged.status} without a tree` };
    // One listing that carries each blob id, and the batch reads by id. A `<tree>:<path>` request
    // re-resolves the path through tasks.d's tree once per shard: 4,577 shards took ~10 s that way
    // against 0.2 s by id, and the host's 60 s bound killed the read 74 times in 48 h (2026-10-28).
    const shardDir = `${join(plan.planDir, "tasks.d")}/`;
    let listed = yield* listPlanBlobsSteps(git, tree, plan.monolith, shardDir);
    if (!(listed instanceof Map)) return listed;
    const shards = [...listed.keys()].filter((p) => p.startsWith(shardDir) && p.endsWith(".yaml")).sort();
    const paths = [plan.monolith, ...shards];
    const texts = new Map<string, string>();
    let pending = paths;
    for (let attempt = 0; ; attempt++) {
      const batches = planBlobBatches(pending, listed, tree, capBytes);
      if ("oversize" in batches) return { state: "unreadable", error: batches.oversize };
      const missing = new Set<string>();
      const again: string[] = [];
      let failed: { error: string; batch: PlanSafetyGitResult } | undefined;
      for (const asked of batches) {
        const batch = yield* gitStep(git, ["cat-file", "--batch"], asked.map((b) => `${b.request}\n`).join(""));
        if (batch.status !== 0) return gitStepUnreadable("git cat-file --batch", batch);
        try {
          parsePlanBatch(batch.stdout, tree, asked).forEach((text, i) => texts.set(asked[i]!.path, text));
        } catch (e) {
          const message = String((e as Error)?.message ?? e);
          const shape = /ended before|unusable size/.test(message) ? "truncated" : "unusable";
          const error = `the batch read was ${shape}: ${message}`;
          const absent = missingBatchBlobIds(batch.stdout).filter((id) => asked.some((b) => b.id === id));
          if (absent.length === 0) return withStderr({ state: "unreadable", error }, batch);
          for (const id of absent) missing.add(id);
          again.push(...asked.map((b) => b.path));
          failed ??= { error, batch };
        }
      }
      if (failed === undefined) break;
      const { error, batch } = failed;
      if (attempt > 0) {
        const clone = yield* gitStep(git, ["rev-parse", "--show-toplevel"]);
        const detail = `the clone ${clone.stdout.trim()} lacks object ${[...missing].join(", ")} after fetching from origin`;
        return clone.status === 0 ? withStderr({ state: "unreadable", error: detail }, batch)
          : gitStepUnreadable(`${detail}; git rev-parse --show-toplevel`, clone);
      }
      const fetched = yield* gitStep(git, ["fetch", "--no-tags", "--quiet", "origin", ...missing]);
      if (fetched.status !== 0) {
        // A corrupt loose object also prints `missing`; retain that diagnosis beside the fetch failure.
        const verb = `${error}${batch.stderr ? `: ${batch.stderr}` : ""}; git fetch plan blobs`;
        return gitStepUnreadable(verb, { ...fetched, stderr: stderrTail([batch.stderr, fetched.stderr].filter(Boolean).join("\n")) });
      }
      // The first listing had no size for a blob the clone lacked, so the second read is cut from a new one.
      listed = yield* listPlanBlobsSteps(git, tree, plan.monolith, shardDir);
      if (!(listed instanceof Map)) return listed;
      pending = again;
    }
    return mergedPlanState(paths.map((p) => ({ label: `merged:${p}`, text: texts.get(p)! })));
  } catch (e) {
    // a git spawn or blob read that fails is unreadable, which refreshes — never "loads".
    return { state: "unreadable", error: String((e as Error)?.message ?? e) };
  }
}

/** A listed blob. `size` is absent when git could not size it: `ls-tree -l` prints `BAD` for a blob the clone lacks. */
interface ListedPlanBlob {
  id: string;
  size?: number;
}

/** The plan's entries in `tree` by path, or the reading that says why the listing was unusable. */
function* listPlanBlobsSteps(git: PlanSafetyGit, tree: string, monolith: string, shardDir: string): Steps<Map<string, ListedPlanBlob> | MergedTreePlan> {
  const listing = yield* gitStep(git, ["ls-tree", "-l", tree, "--", monolith, shardDir]);
  if (listing.status !== 0) return gitStepUnreadable("git ls-tree", listing);
  const listed = new Map<string, ListedPlanBlob>();
  for (const line of listing.stdout.split("\n").filter(Boolean)) {
    const entry = /^\d{6} [a-z]+ ([0-9a-f]{40,64})(?: +(?:(\d+)|-|BAD))?\t(.+)$/.exec(line);
    if (!entry) return withStderr({ state: "unreadable", error: `git ls-tree gave an unusable line: ${line}` }, listing);
    listed.set(entry[3]!, { id: entry[1]!, ...(entry[2] === undefined ? {} : { size: Number(entry[2]) }) });
  }
  return listed;
}

/** One line of a batch request, and what the listing says its answer must be. */
interface PlanBlobAsk extends Partial<ListedPlanBlob> {
  path: string;
  request: string;
}

/**
 * W1-T11504: `paths` in order, cut into batches whose whole answer, headers included, fits one call's stdout cap. A
 * blob that cannot fit alone is named instead. A blob with no size counts as the `missing` line git answers for it; if
 * git answers with its contents after all, the call's own cap still refuses an answer that is too long.
 */
function planBlobBatches(paths: readonly string[], listed: ReadonlyMap<string, ListedPlanBlob>, tree: string, capBytes: number): PlanBlobAsk[][] | { oversize: string } {
  const batches: PlanBlobAsk[][] = [];
  let bytes = 0;
  for (const path of paths) {
    const blob = listed.get(path);
    // a monolith the listing lacks is still requested by path, so git itself says it is missing.
    const ask: PlanBlobAsk = { path, request: blob?.id ?? `${tree}:${path}`, ...blob };
    const answer = ask.size === undefined ? Buffer.byteLength(`${ask.request} missing\n`)
      : Buffer.byteLength(`${ask.request} blob ${ask.size}\n`) + ask.size + 1;
    if (answer > capBytes) return { oversize: `${path} takes ${answer} bytes to read, past the ${capBytes}-byte cap of one git call` };
    if (batches.length === 0 || bytes + answer > capBytes) {
      batches.push([]);
      bytes = 0;
    }
    batches.at(-1)!.push(ask);
    bytes += answer;
  }
  return batches;
}

/** The texts of one batch, or a throw unless the answer is exactly the asked blobs: their ids and listed sizes, in order, and nothing after. */
function parsePlanBatch(raw: string, tree: string, asked: readonly PlanBlobAsk[]): string[] {
  const texts = parseBlobBatch(raw, tree, asked.map((b) => b.path));
  let off = 0;
  for (const [i, { path, id, size }] of asked.entries()) {
    const text = texts[i]!;
    const header = raw.slice(off, raw.indexOf("\n", off));
    const expected = `${id ?? header.split(" ")[0]} blob ${size ?? Buffer.byteLength(text)}`;
    if (header !== expected) throw new Error(`git cat-file --batch answered (${header}) for ${tree}:${path}, listed as (${expected})`);
    off += header.length + 1;
    if (!raw.startsWith(`${text}\n`, off)) throw new Error(`git cat-file --batch did not end ${tree}:${path} where its header says`);
    off += text.length + 1;
  }
  if (off !== raw.length) throw new Error(`git cat-file --batch wrote more than the ${asked.length} blobs asked for`);
  return texts;
}

/** Only batch headers name missing objects; skip blob contents by their UTF-8 byte count. */
function missingBatchBlobIds(raw: string): string[] {
  const buf = Buffer.from(raw, "utf8");
  const missing = new Set<string>();
  let off = 0;
  while (off < buf.length) {
    const nl = buf.indexOf(0x0a, off);
    if (nl < 0) break;
    const header = buf.toString("utf8", off, nl);
    off = nl + 1;
    const absent = /^([0-9a-f]{40,64}) missing$/.exec(header);
    if (absent) {
      missing.add(absent[1]!);
      continue;
    }
    const blob = /^[0-9a-f]{40,64} blob ([0-9]+)$/.exec(header);
    if (!blob) break;
    const size = Number(blob[1]);
    if (!Number.isSafeInteger(size) || off + size >= buf.length) break;
    off += size + 1;
  }
  return [...missing];
}

/** W1-T9670: one failed git step, named with its verb: killed by its bound, or git failed in its own words. */
function gitStepUnreadable(verb: string, res: PlanSafetyGitResult): MergedTreePlan {
  const how = res.signal ? `exited null, killed by ${res.signal} (its bound)`
    : res.status === null ? "exited null (killed or failed mid-read)" : `exited ${res.status}, git failed`;
  return withStderr({ state: "unreadable", error: `${verb} ${how}` }, res);
}

function withStderr(reading: { state: "unreadable"; error: string }, res: PlanSafetyGitResult): MergedTreePlan {
  return res.stderr ? { ...reading, error: `${reading.error}: ${res.stderr}`, gitStderr: res.stderr } : reading;
}

function* gitStep(git: PlanSafetyGit, args: readonly string[], stdin?: string): Steps<PlanSafetyGitResult> {
  return yield* step(() => git(args, stdin));
}

/** W1-T13609: one cache for this process's merge-safety reads, as thread-plan.ts keeps per pin. Two plan PRs
 *  share almost all of tasks.d, so a read parses only the shards whose path or content changed since the last. */
export const MERGED_PLAN_BLOB_CACHE = new PlanBlobCache();

function mergedPlanState(blobs: Array<{ label: string; text: string }>): MergedTreePlan {
  try {
    const { quarantined } = mergePlanBlobsQuarantiningDuplicates(blobs, MERGED_PLAN_BLOB_CACHE);
    return quarantined.length === 0 ? { state: "loads" } : { state: "quarantined", ids: quarantined.map((q) => q.id) };
  } catch (e) {
    // the monolith, or a dependency the merge left unresolved, refuses the whole plan.
    return { state: "refused", detail: String((e as Error)?.message ?? e).split("\n")[0] };
  }
}
