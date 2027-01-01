import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { visibleCriteria } from "./plan.js";
import {
  baseBlobErrorIsAbsence,
  execWhitelistedProof,
  execWhitelistedProofAsync,
  grepProofTargetKindAt,
  grepProofCanOnlyCertifyComments,
  parseWhitelistedProof,
  preexistingProofHits,
  type GrepProofTargetReader,
  type ProofExecutor,
  type WhitelistedProof,
} from "./review.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * W1-T4921 — A `grep:` PROOF THE REVIEWER WILL GRADE STALE, ASKED IN MILLISECONDS AND IN-PROCESS.
 *
 * `proof-discrimination` wants a proof to FAIL at the merge base and PASS at the head. `rmd check-proof --base` answers
 * that with one process tree per proof (7-11 s measured); the reviewer's own classifier, {@link preexistingProofHits},
 * answers it for a `grep:` proof from ONE base blob and no worktree. ONE PREDICATE: the pre-push precheck and
 * `rmd preflight --proofs` both call this, so the hook and the verb cannot disagree about which proofs are stale.
 * `unit test:` proofs are left to the gate, because running a test at the base is not cheap.
 */
export interface StaleProofRow {
  claim: string;
  proof: string;
  why: string;
  /** W1-T15763: set on a `unit test:` row; a `grep:` row carries none, as before. */
  dialect?: "unit test";
}

export type ProofCriterion = { claim?: string; proof?: string; satisfied_by?: string; holdout?: boolean; kind?: string };

export function grepGrowsAtHead(head: string, base: string): boolean {
  return /^\d+$/.test(head) && /^\d+$/.test(base) && Number(head) > Number(base);
}

export interface StaleProofReaders extends BaseGrepTreeReaders {
  makeDir?: () => string;
  exec?: ProofExecutor;
}

/** The dialect `grep:` shape the reviewer's executor reads at both commits; a legacy fenced grep is not one. */
export function isDialectGrepProof(proof: string, readTargetKind?: GrepProofTargetReader): boolean {
  const w = parseBaseGrepProof(proof.trim(), readTargetKind);
  return w !== null && isDialectGrep(w);
}

function parseBaseGrepProof(proof: string, readTargetKind?: GrepProofTargetReader): WhitelistedProof | null {
  // Head facts admit extensionless files without changing any already-parseable proof.
  return parseWhitelistedProof(proof) ?? parseWhitelistedProof(proof, undefined, readTargetKind);
}

function isDialectGrep(w: WhitelistedProof): boolean {
  return w.kind === "grep" && !w.fileState && w.authorSelectedArgv !== true && w.args.length === 4 && w.args[0] === "-arn" && w.args[1] === "--";
}

// ── The base side of a `grep:` proof, without a checkout ─────────────────────────────────────────
//
// OBSERVED 2026-10-10 on the fleet host at load 30: `rmd check-proof --base origin/main` for ONE
// `grep: ^  status: merged$ in <a task shard>` spent 66 minutes inside the `git reset --hard`
// of `git worktree add --detach`, a checkout of all ~8,100 files and a fresh index, to answer a grep
// over one blob. The dialect executor runs `grep -arn -- <pattern> <path>` and reads nothing but
// `<path>`, so a tree holding exactly the bytes a checkout would write at `<path>` (and nothing
// else) gives that grep the same input, and so the same exit, stdout and binary handling.

/** One `git ls-tree` row: what a checkout writes at `path`. */
export interface BaseTreeEntry {
  mode: string;
  type: string;
  path: string;
}

/** How {@link materialiseBaseGrepTree} reads the base. Real callers inject none. */
export interface BaseGrepTreeReaders {
  /** `git ls-tree` of `paths` at `rev`: with `recursive`, every entry at or beneath each (`-r -t`). */
  listTree?: (cwd: string, rev: string, paths: readonly string[], recursive: boolean) => BaseTreeEntry[];
  /** One blob's bytes exactly as a checkout writes them: its eol and smudge filters applied. */
  readBlob?: (cwd: string, rev: string, repoRelPath: string) => Buffer;
  /** A file-only seam (`git show <rev>:<path>`) for fixtures that supply a literal base text with no
   *  real rev behind it. When set it replaces both readers above. */
  showBlob?: (cwd: string, rev: string, repoRelPath: string) => string;
}

/** What {@link materialiseBaseGrepTree} could not put in the tree, keyed by the proof's own target text. */
export interface BaseGrepTree {
  /** The base read broke, so nothing is known about the base for this target (W1-T460). Never absence. */
  unreadable: string[];
  /** A symlink or submodule sits at, beneath or above the target. A tree of plain files cannot reproduce
   *  what grep resolves through it, so only a real checkout answers for this target. */
  needsCheckout: string[];
}

/** The target path of every executable proof when each is a house-dialect `grep:`; `undefined` when any
 *  proof needs a real tree: a `unit test:` re-runs code, and a legacy fenced grep's argv is the author's own. */
export function grepOnlyBaseTargets(criteria: ReadonlyArray<{ proof?: string }>, readTargetKind?: GrepProofTargetReader): string[] | undefined {
  const targets: string[] = [];
  for (const c of criteria) {
    const w = typeof c.proof === "string" ? parseBaseGrepProof(c.proof, readTargetKind) : null;
    if (w === null) continue;
    if (!isDialectGrep(w)) return undefined;
    targets.push(w.args[3]!);
  }
  return targets;
}

/** The repo-relative spelling git reads for a grep target: `./a//b/` and `a/b` name one path. */
function repoRelTarget(target: string): string {
  const normalised = posix.normalize(target).replace(/\/+$/, "");
  return normalised === "" ? "." : normalised;
}

const BASE_GIT_ENV = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
/** GIT_LITERAL_PATHSPECS: a target is a path, never a pattern; `?` and `[` are legal in one. */
export const LS_TREE_OPTIONS = { env: { ...BASE_GIT_ENV, GIT_LITERAL_PATHSPECS: "1" }, maxBuffer: 1 << 26 };

export function lsTreeArgv(rev: string, paths: readonly string[], recursive: boolean): string[] {
  return ["ls-tree", ...(recursive ? ["-r", "-t"] : []), "-z", "--full-tree", rev, "--", ...paths];
}

export function lsTreeRows(out: string): BaseTreeEntry[] {
  return out
    .split("\0")
    .filter(Boolean)
    .map((row) => {
      const tab = row.indexOf("\t");
      const [mode = "", type = ""] = row.slice(0, tab).split(" ");
      return { mode, type, path: row.slice(tab + 1) };
    });
}

function defaultListTree(cwd: string, rev: string, paths: readonly string[], recursive: boolean): BaseTreeEntry[] {
  return lsTreeRows(hostWorktreeGit(cwd, lsTreeArgv(rev, paths, recursive), LS_TREE_OPTIONS));
}

/** W1-T11341: the blob read {@link defaultReadBlob} runs, exported so the awaited builder reads the same bytes. */
export function blobReadArgv(rev: string, repoRelPath: string): string[] {
  return ["cat-file", "--filters", `${rev}:${repoRelPath}`];
}
export const BLOB_READ_OPTIONS = { env: BASE_GIT_ENV, maxBuffer: 1 << 26, encoding: "latin1" as const };

function defaultReadBlob(cwd: string, rev: string, repoRelPath: string): Buffer {
  return Buffer.from(hostWorktreeGit(cwd, blobReadArgv(rev, repoRelPath), BLOB_READ_OPTIONS), "latin1");
}

/** Every proper ancestor of `rel`: `a/b/c.ts` → `a`, `a/b`. */
function ancestorsOf(rel: string): string[] {
  const parts = rel.split("/");
  return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join("/"));
}

/**
 * Write into `dir` exactly what a checkout of `rev` holds at each target, and nothing else: a file's
 * bytes as a checkout writes them, a directory with everything beneath it, and NOTHING for a target
 * absent at `rev`, so grep exits 2 there exactly as it does in a checkout that lacks the path. A
 * target this cannot reproduce faithfully is named in `needsCheckout`; a broken read in `unreadable`.
 */
export function materialiseBaseGrepTree(
  cwd: string,
  rev: string,
  targets: readonly string[],
  dir: string,
  readers: BaseGrepTreeReaders = {},
): BaseGrepTree {
  const listTree = readers.listTree ?? defaultListTree;
  const readBlob = readers.readBlob ?? defaultReadBlob;
  const unreadable: string[] = [];
  const needsCheckout: string[] = [];
  const write = (rel: string, bytes: string | Buffer): void => {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), bytes);
  };
  for (const target of new Set(targets)) {
    const rel = repoRelTarget(target);
    if (readers.showBlob) {
      try {
        write(rel, readers.showBlob(cwd, rev, rel));
      } catch (e) {
        // Absent at the base is the healthy forward reference: nothing is written, as before.
        if (!baseBlobErrorIsAbsence(e)) unreadable.push(target);
      }
      continue;
    }
    try {
      const rows = listTree(cwd, rev, [rel], true).filter((r) => rel === "." || r.path === rel || r.path.startsWith(`${rel}/`));
      if (rows.length === 0) {
        // Absent, unless a SYMLINKED ancestor hides it from ls-tree while a checkout resolves through it.
        const ancestors = ancestorsOf(rel);
        if (ancestors.length > 0 && listTree(cwd, rev, ancestors, false).some((r) => r.mode === "120000" && ancestors.includes(r.path))) {
          needsCheckout.push(target);
        }
        continue;
      }
      if (rows.some((r) => r.mode === "120000" || r.type === "commit")) {
        needsCheckout.push(target);
        continue;
      }
      for (const r of rows) {
        if (r.type === "tree") mkdirSync(join(dir, r.path), { recursive: true });
        else write(r.path, readBlob(cwd, rev, r.path));
      }
    } catch {
      unreadable.push(target); // the base read broke: never absence, never a manufactured match
    }
  }
  return { unreadable, needsCheckout };
}

const makeBaseDir = (): string => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}proof-base-stale-`));

interface JudgedGrep {
  c: ProofCriterion;
  w: WhitelistedProof;
}

/** The criteria both stale checks judge: visible, not credited, not a guard, with a dialect `grep:` proof. */
function judgedGreps(criteria: readonly ProofCriterion[], readTargetKind?: GrepProofTargetReader): JudgedGrep[] {
  return visibleCriteria([...criteria]).flatMap((c) => {
    const proof = (c.proof ?? "").trim();
    if (c.satisfied_by || c.kind === "guard" || !isDialectGrepProof(proof, readTargetKind)) return [];
    return [{ c, w: parseBaseGrepProof(proof, readTargetKind) as WhitelistedProof }];
  });
}

/** The base half both stale checks share. A target whose read broke, or that only a checkout could answer for, is
 *  `unknown`: no certain finding either way. */
function judgeAtBase(judged: readonly JudgedGrep[], tree: BaseGrepTree, dir: string, exec: ProofExecutor): { stale: JudgedGrep[]; unknown: JudgedGrep[] } {
  const unreadablePaths = new Set([...tree.unreadable, ...tree.needsCheckout]);
  return {
    stale: judged.filter(({ w }) => preexistingProofHits(w, exec, dir, unreadablePaths, false)),
    unknown: judged.filter(({ w }) => unreadablePaths.has(w.args[3]!)),
  };
}

export function certainStaleProofs(
  criteria: readonly ProofCriterion[],
  cwd: string,
  baseRev: string,
  deps: StaleProofReaders = {},
  readTargetKind: GrepProofTargetReader = (path) => grepProofTargetKindAt(cwd, path),
): StaleProofRow[] {
  const listTree = deps.listTree ?? ((tree: string, rev: string, paths: readonly string[], recursive: boolean) =>
    lsTreeRows(hostWorktreeGit(tree, lsTreeArgv(rev, paths, recursive), LS_TREE_OPTIONS)));
  return staleAndUnknownProofs(criteria, cwd, baseRev, { ...deps, listTree }, readTargetKind).stale;
}

/** The shared grep verdict including targets whose base cannot be judged without a checkout. */
export function staleAndUnknownProofs(
  criteria: readonly ProofCriterion[],
  cwd: string,
  baseRev: string,
  deps: StaleProofReaders = {},
  readTargetKind: GrepProofTargetReader = (path) => grepProofTargetKindAt(cwd, path),
): { stale: StaleProofRow[]; unknown: Array<StaleProofRow & { unknown: true }> } {
  const makeDir = deps.makeDir ?? makeBaseDir;
  const exec = deps.exec ?? execWhitelistedProof;

  const atHead: JudgedGrep[] = [];
  const commentOnly = new Map<JudgedGrep, StaleProofRow>();
  for (const { c, w } of judgedGreps(criteria, readTargetKind)) {
    try {
      if (exec(w, cwd) !== "pass") continue;
      const judged = { c, w };
      atHead.push(judged);
      const path = w.args[3]!;
      if (readTargetKind(path) === "file" && grepProofCanOnlyCertifyComments(w.args[2]!, path, readFileSync(join(cwd, path), "utf8"))) {
        commentOnly.set(judged, {
          claim: c.claim ?? "",
          proof: (c.proof ?? "").trim(),
          why: "every matching line is a comment, so review grades it executed_stale. Use a `unit test:` proof or a grep on a code line the build adds.",
        });
      }
    } catch {
      continue; // deliberate: an exec error is an environment gap, never a finding
    }
  }
  if (atHead.length === 0) return { stale: [], unknown: [] };

  const dir = makeDir();
  try {
    // W1-T6136: the harness pre-push gate passes the worker worktree being pushed, so every read goes through the leaf.
    const listTree = deps.listTree ?? ((tree: string, rev: string, paths: readonly string[], recursive: boolean) =>
      lsTreeRows(hostWorktreeGit(tree, lsTreeArgv(rev, paths, recursive), LS_TREE_OPTIONS)));
    const tree = materialiseBaseGrepTree(cwd, baseRev, atHead.map(({ w }) => w.args[3]!), dir, { ...deps, listTree });
    const verdict = judgeAtBase(atHead, tree, dir, exec);
    const unknown = new Set(verdict.unknown);
    const comments = [...commentOnly].filter(([judged]) => !unknown.has(judged));
    return {
      stale: [...comments.map(([, row]) => row), ...verdict.stale.filter((judged) => !commentOnly.has(judged)).map(({ c }) => ({
        claim: c.claim ?? "",
        proof: (c.proof ?? "").trim(),
        why: `the same grep also matches at the merge base ${baseRev.slice(0, 9)}, so proof-discrimination grades it executed_stale`,
      }))],
      unknown: verdict.unknown.map(({ c }) => ({
        claim: c.claim ?? "",
        proof: (c.proof ?? "").trim(),
        why: `the base target could not be read faithfully at ${baseRev.slice(0, 9)}`,
        unknown: true,
      })),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The row a dispatch writes when a filed proof already passes on main, or when main could not be read to tell. */
export const PROOF_STALE_AT_DISPATCH_STEP = "dispatch.proof_stale_at_base";

/** {@link materialiseBaseGrepTree}'s readers over answers fetched first with awaited git, so no read holds the loop. A read
 *  that failed, or was never needed for a file target, throws: the tree then names that target unreadable. */
async function awaitedBaseReaders(cwd: string, rev: string, targets: readonly string[]): Promise<BaseGrepTreeReaders> {
  const trees = new Map<string, BaseTreeEntry[]>();
  const blobs = new Map<string, Buffer>();
  const failures = new Map<string, unknown>();
  const keyOf = (paths: readonly string[], recursive: boolean): string => JSON.stringify([recursive, ...paths]);
  const list = async (paths: readonly string[], recursive: boolean): Promise<BaseTreeEntry[]> => {
    const rows = lsTreeRows(await hostWorktreeGitAsync(cwd, lsTreeArgv(rev, paths, recursive), LS_TREE_OPTIONS));
    trees.set(keyOf(paths, recursive), rows);
    return rows;
  };
  for (const rel of new Set(targets.map(repoRelTarget))) {
    try {
      const row = (await list([rel], true)).find((r) => r.path === rel);
      const ancestors = ancestorsOf(rel);
      if (row === undefined && ancestors.length > 0) await list(ancestors, false);
      if (row?.type === "blob" && row.mode !== "120000") {
        blobs.set(rel, Buffer.from(await hostWorktreeGitAsync(cwd, blobReadArgv(rev, rel), BLOB_READ_OPTIONS), "latin1"));
      }
    } catch (error) {
      failures.set(rel, error); // kept: the reader below throws for it, so the target reads as unknown, never as absent
    }
  }
  const answered = <T>(value: T | undefined, path: string): T => {
    if (value === undefined) throw failures.get(path) ?? new Error(`${path} was not read at ${rev}`);
    return value;
  };
  return {
    listTree: (_cwd, _rev, paths, recursive) => answered(trees.get(keyOf(paths, recursive)), paths.join(" ")),
    readBlob: (_cwd, _rev, rel) => answered(blobs.get(rel), rel),
  };
}

/**
 * W1-T8759: the `grep:` proofs that already pass at `baseRev`, asked before a build starts. Such a build can only end in a
 * pull request refused as stale. The criteria and the base verdict are {@link certainStaleProofs}'s own; there is no head
 * to run. A proof that could not be judged is named in `unknown`, never in `stale`.
 */
export async function staleAtDispatchBase(
  criteria: readonly ProofCriterion[],
  repoDir: string,
  baseRev: string,
  deps: StaleProofReaders = {},
): Promise<{ stale: StaleProofRow[]; unknown: string[] }> {
  const run = deps.exec ?? ((w: WhitelistedProof, cwd: string) => execWhitelistedProofAsync(w, cwd));
  const judged = judgedGreps(criteria);
  if (judged.length === 0) return { stale: [], unknown: [] };
  const targets = judged.map(({ w }) => w.args[3]!);
  const readers = await awaitedBaseReaders(repoDir, baseRev, targets);
  const dir = (deps.makeDir ?? makeBaseDir)();
  try {
    const tree = materialiseBaseGrepTree(repoDir, baseRev, targets, dir, { ...readers, ...deps });
    const outcomes = new Map<WhitelistedProof, ReturnType<ProofExecutor>>();
    const broken = new Map<WhitelistedProof, unknown>();
    for (const { w } of judged) {
      try {
        outcomes.set(w, await run(w, dir));
      } catch (error) {
        broken.set(w, error); // kept: rethrown to the shared verdict, and named unknown below when main holds the file
      }
    }
    const verdict = judgeAtBase(judged, tree, dir, (w) => {
      const outcome = outcomes.get(w);
      if (outcome === undefined) throw broken.get(w);
      return outcome;
    });
    // grep also throws on a file the base does not hold, the usual new file. Over a file it does hold, nothing was learned.
    const unrun = judged.filter(({ w }) => broken.has(w) && existsSync(join(dir, w.args[3]!)));
    const text = ({ c }: JudgedGrep): string => (c.proof ?? "").trim();
    return {
      stale: verdict.stale.map((j) => ({ claim: j.c.claim ?? "", proof: text(j), why: `it already passes over ${j.w.args[3]!} on main` })),
      unknown: [...new Set([...verdict.unknown, ...unrun].map(text))],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * W1-T15763 — A `unit test:` PROOF THE GATE WILL GRADE STALE, ASKED BEFORE THE PUSH.
 *
 * OBSERVED 2026-12-02 (Actions API, 11-25..12-02): proof-discrimination failed 54 times across 39 core branches, and 36
 * of them named a stale `unit test:` proof, each found a full CI round late. A test cannot be answered from a base blob,
 * so each proof goes to the gate's own child, `rmd check-proof <proof> --base <rev>`, at 7-11 s each. The runner is the
 * caller's (the pre-push precheck spawns it): check-proof imports this module. Returns the proof's exit, or null on a
 * signal; a throw is a broken spawn.
 */
export type BaseProofRunner = (proof: string, cwd: string, baseRev: string) => number | null;

/** check-proof's executed_stale exit (CHECK_PROOF_EXIT.executedStale); check-proof imports this module, so it is named here. */
export const CHECK_PROOF_STALE_EXIT = 5;

/**
 * Each visible `unit test:` criterion (not credited, not a guard) whose check-proof run at `baseRev` exits
 * executed_stale. ONLY exit 5 is a finding: a pass, fail, no-match or execution error says nothing about
 * discrimination, and a broken spawn is an environment gap, never a finding.
 */
export function certainStaleUnitTestProofs(
  criteria: readonly ProofCriterion[],
  cwd: string,
  baseRev: string,
  run: BaseProofRunner,
): StaleProofRow[] {
  const rows: StaleProofRow[] = [];
  for (const c of visibleCriteria([...criteria])) {
    const proof = (c.proof ?? "").trim();
    if (c.satisfied_by || c.kind === "guard" || parseWhitelistedProof(proof)?.kind !== "test") continue;
    let exit: number | null;
    try {
      exit = run(proof, cwd, baseRev);
    } catch {
      continue; // deliberate: a spawn that broke is an environment gap, never a finding
    }
    if (exit !== CHECK_PROOF_STALE_EXIT) continue;
    rows.push({
      claim: c.claim ?? "",
      proof,
      why: `the test passes at the merge base ${baseRev.slice(0, 9)} too, so proof-discrimination grades it executed_stale`,
      dialect: "unit test",
    });
  }
  return rows;
}
