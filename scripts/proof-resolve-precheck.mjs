#!/usr/bin/env node
/**
 * WILL THE REVIEWER REFUSE ONE OF THIS BRANCH'S PROOFS OUTRIGHT? Ask before pushing, not after CI.
 *
 * MEASURED 2026-09-15..29 on the core ledger: 40 reviewer-unmet fix rounds, and 14 of them (131 fix-worker minutes) were
 * a build head whose `unit test:` proof title matched no test — named differently, never written, or present only in a
 * comment — plus 4 whose `grep:` proof matched nothing. The reviewer found each one only after a full CI cycle; each
 * was knowable offline in about a second.
 *
 * The public plan is read at the commit as in review. A public miss uses the claim verb's catalog lookup.
 * Both sources go through the reviewer's own proof resolver and executor in `certainHeadRefusals`.
 *
 * TWO SEVERITIES, ON PURPOSE. A test-title miss BLOCKS, and so does a `grep: test("<title>"` miss against a test file that
 * exists (W1-T5026, #8156): naming a test with the proof's exact title is always within a worker's reach. Any other grep
 * miss is REPORTED and does not block: a plan's grep can be wrong in a way the worker may not
 * edit (Standing rule 15), and refusing the push there would strand the task with no pull request at all, which is
 * worse than the review refusal it predicts.
 *
 * A THIRD, REPORT-ONLY ARM (W1-T4921): a `grep:` proof that ALSO passes at the merge base, which the reviewer grades
 * `executed_stale`. A worker may not edit a criterion, so it is reported and never blocks; the builder names the defect
 * and stops rather than pushing a pull request that can never go green. A `plan-only` diff on a `run-<taskId>` branch
 * is a BUILD, not a filing, so it is asked too.
 *
 * Exit 0 clean or reported-only, 1 a blocking refusal, 2 could not read (the hook never blocks on 2).
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { configPath, loadConfig } from "../src/lib/config.js";
import { declaredTestTitles } from "../src/lib/fix-reproduction-check.js";
import { loadPlanAtRef } from "../src/lib/plan.js";
import { certainHeadRefusals, extractTaskTrailerId, parseWhitelistedProof, planOnlyDiff } from "../src/lib/review.js";
import { CHECK_PROOF_EXIT, checkProofChildArgv } from "../src/lib/check-proof.js";
import { certainStaleProofs, certainStaleUnitTestProofs, grepGrowsAtHead, lsTreeArgv, lsTreeRows, LS_TREE_OPTIONS } from "../src/lib/proof-base-stale.js";
import { taskIdFromRunBranch } from "../src/lib/status.js";
import { findTaskInCatalogs } from "../src/lib/task-lookup.js";
import { linkWorktreeNodeModules, worktreeRemove } from "../src/lib/worker.js";
import { hostWorktreeGit } from "../src/lib/worktree-git.js";
import { isMainModule } from "./lib/argv.mjs";
import { withClosestTitle } from "./lib/closest-test-title.mjs";
import { git, gitOrThrow } from "./lib/git.mjs";

const PLAN = "plan/tasks.yaml";

/** Ask the gate's own check-proof child, pinned to this head and base; a broken spawn throws. */
function runCheckProofChild(proof, cwd, baseRev, spawn) {
  const run = spawn(process.execPath, checkProofChildArgv(proof, baseRev), {
    cwd,
    env: { ...process.env, RMD_SELF_SYNC_DONE: "1" },
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  return run;
}

/** W1-T15763: the unit-test arm reads the child's exit (null on a signal). */
export function runCheckProofAtBase(proof, cwd, baseRev, spawn = spawnSync) {
  return runCheckProofChild(proof, cwd, baseRev, spawn).status;
}

/** Count the gate's own head/base grep hits; an incomplete run cannot clear a stale row. */
export function runCheckProofCountsAtBase(proof, cwd, baseRev, spawn = spawnSync) {
  const run = runCheckProofChild(proof, cwd, baseRev, spawn);
  const stdout = run.status === null ? "" : (run.stdout ?? "");
  return {
    head: /^hits:\s*(\d+)\s*$/m.exec(stdout)?.[1] ?? "not reported",
    base: /^base hits:\s*(\d+)\s*$/m.exec(stdout)?.[1] ?? "not reported",
  };
}
export const CHECK_PROOF_STALE = CHECK_PROOF_EXIT.executedStale;

/** Both stale arms the hook reports: `grep:` proofs from base blobs (W1-T4921), then `unit test:` proofs by check-proof. */
export function staleProofsAt(criteria, repoRoot, mergeBase, {
  grep = certainStaleProofs,
  unit = (c, root, rev) => certainStaleUnitTestProofs(c, root, rev, runCheckProofAtBase),
  count,
} = {}) {
  const greps = grep(criteria, repoRoot, mergeBase).filter((row) => {
    if (!count) return true;
    try {
      const { head, base } = count(row.proof, repoRoot, mergeBase);
      return !grepGrowsAtHead(head, base);
    } catch (error) {
      console.error(`proof-resolve-precheck: could not read counts for ${row.proof} (${error.message}); keeping stale finding`);
      return true;
    }
  });
  return [...greps, ...unit(criteria, repoRoot, mergeBase)];
}

/**
 * The pure verdict. `resolveCriteria(taskId)` and `refusalsFor(criteria)` are injected so a test drives every arm
 * without a checkout; `main` below wires the reviewer's real functions.
 */
export function proofResolveVerdict(input) {
  return checkTaskProofs(input, (taskId) => proofVerdict(taskId, input.resolveCriteria(taskId), input));
}

function wholeTestPath(proof) {
  return proof?.kind === "test" && !proof.nameFiltered ? proof.label : undefined;
}

const isTestPath = (path) => wholeTestPath(parseWhitelistedProof(`unit test: ${path}`)) === path;

/** Compare the base plan with removed paths (mapped to their old test sources) and added file contents. */
export function mergedProofOrphans({ plan, removedPaths, addedFiles }) {
  const orphans = [];
  const addedTestTitles = new Map();
  for (const task of plan.tasks) {
    if (task.status !== "merged") continue;
    for (const criterion of task.acceptance ?? []) {
      const proof = parseWhitelistedProof(criterion.proof ?? "", undefined,
        (path) => !path.endsWith("/") && removedPaths.has(posix.normalize(path)) ? "file" : undefined);
      const testPath = wholeTestPath(proof);
      const grep = proof?.kind === "grep" && proof.args[0] === "-arn" && proof.args[1] === "--" && !proof.authorSelectedArgv;
      const path = testPath ?? (grep ? proof.args[3] : undefined);
      if (path === undefined) continue;
      const removedPath = posix.normalize(path);
      if (!removedPaths.has(removedPath)) continue;

      const candidates = [];
      const oldTitles = testPath === undefined ? [] : declaredTestTitles(removedPaths.get(removedPath).toString());
      for (const [file, contents] of addedFiles) {
        if (grep && !proof.absent) {
          // The executor's BRE over the file bytes. Stdin keeps the read pinned to the pushed commit.
          if (spawnSync("grep", ["-an", "--", proof.args[2], "-"], {
            input: contents, stdio: ["pipe", "ignore", "ignore"],
          }).status === 0) candidates.push(file);
        } else if (oldTitles.length > 0 && isTestPath(file)) {
          if (!addedTestTitles.has(file)) addedTestTitles.set(file, declaredTestTitles(contents.toString()));
          if (addedTestTitles.get(file).some((title) => oldTitles.some((old) => title.includes(old)))) candidates.push(file);
        }
      }
      orphans.push({ taskId: task.id, claim: criterion.claim, removedPath, candidates });
    }
  }
  return orphans;
}

function readOrphanProofFiles(repoRoot, rev, paths) {
  if (paths.length === 0) return new Map();
  const tree = gitOrThrow(lsTreeArgv(rev, paths, false), { ...LS_TREE_OPTIONS, cwd: repoRoot });
  const files = new Map();
  for (const { mode, path } of lsTreeRows(tree)) {
    if (!mode.startsWith("100")) continue;
    const blob = git(["cat-file", "blob", `${rev}:${path}`], { cwd: repoRoot, encoding: "buffer" });
    if (blob.error || blob.status !== 0) throw new Error(`cannot read proof file ${rev}:${path}`, { cause: blob.error });
    files.set(path, blob.stdout);
  }
  return files;
}

function reportMergedProofOrphans(repoRoot, base, headSha) {
  const baseSha = gitOrThrow(["rev-parse", "--verify", `${base}^{commit}`], { cwd: repoRoot });
  const changes = gitOrThrow(["diff", "--no-relative", "--name-status", "-z", "-M", "--diff-filter=ADR",
    `${baseSha}...${headSha}`], { cwd: repoRoot }).split("\0");
  const removed = [];
  const added = [];
  for (let i = 0; i < changes.length - 1;) {
    const status = changes[i++];
    const path = changes[i++];
    if (status === "A") added.push(path);
    else {
      removed.push(path);
      if (status.startsWith("R")) added.push(changes[i++]);
    }
  }
  if (removed.length === 0) return;

  // Use the base branch's current records even when the pushed branch predates one of them.
  const plan = loadPlanAtRef(repoRoot, PLAN, baseSha);
  const fork = gitOrThrow(["merge-base", baseSha, headSha], { cwd: repoRoot });
  const oldTests = readOrphanProofFiles(repoRoot, fork, removed.filter(isTestPath));
  const removedPaths = new Map(removed.map(path => [path, oldTests.get(path) ?? ""]));
  const addedFiles = readOrphanProofFiles(repoRoot, headSha, added);
  for (const { taskId, claim, removedPath, candidates } of mergedProofOrphans({ plan, removedPaths, addedFiles })) {
    const hint = candidates.length === 0 ? "" : `; ${candidates.length === 1 ? "candidate" : "candidates"}: ${candidates.join(", ")}`;
    console.error(`proof-resolve-precheck: ${taskId}: ${claim}; removed proof file: ${removedPath}${hint}; ` +
      "a builder may not edit a merged criterion (Standing rule 15): name this in your PR body so the operator files the amendment");
  }
}

function checkTaskProofs({ diff, headRef, headMessage }, check) {
  const branchTask = taskIdFromRunBranch(headRef);
  if (planOnlyDiff(diff) && !branchTask) {
    return { exit: 0, lines: ["proof-resolve-precheck: SKIP -- a plan-only filing (no run-<taskId> branch); its proofs are the build PR's"] };
  }
  const taskId = branchTask ?? extractTaskTrailerId(headMessage);
  if (!taskId) return { exit: 0, lines: ["proof-resolve-precheck: SKIP -- no task resolved from the branch or a Remudero-Task: trailer"] };
  return check(taskId);
}

function proofVerdict(taskId, criteria, { refusalsFor, staleFor = () => [] }) {
  if (criteria.length === 0) return { exit: 0, lines: [`proof-resolve-precheck: SKIP -- ${taskId} resolves no acceptance criteria at HEAD`] };
  const refusals = refusalsFor(criteria);
  const stale = staleFor(criteria);
  if (refusals.length === 0 && stale.length === 0) {
    return { exit: 0, lines: [`proof-resolve-precheck: OK -- ${criteria.length} ${taskId} criteria, none the reviewer is certain to refuse`] };
  }
  const blocking = refusals.filter((r) => r.blocking === true || !/^grep:/.test(r.proof));
  const lines = [];
  if (refusals.length > 0) {
    lines.push(
      `proof-resolve-precheck: remudero-review WILL REFUSE ${refusals.length} of ${taskId}'s proofs on this head:`,
      ...refusals.map((r) => `  - ${r.proof}\n      why: ${r.why}\n      claim: ${r.claim}`),
    );
  }
  const staleGrep = stale.filter((r) => r.dialect === undefined);
  const staleTests = stale.filter((r) => r.dialect === "unit test");
  if (staleGrep.length > 0) {
    lines.push(
      `proof-resolve-precheck: ${staleGrep.length} of ${taskId}'s grep proofs ALSO PASS at the merge base (reported, never blocking):`,
      ...staleGrep.map((r) => `  - ${r.proof}\n      why: ${r.why}\n      claim: ${r.claim}`),
      "  A builder may not edit a criterion (Standing rule 15): name this defect in your report and stop, so the operator",
      "  can re-anchor the pattern on text the build adds, or declare `kind: guard` when preserving the text is the point.",
    );
  }
  // W1-T15763: a stale `unit test:` proof names a test the builder owns, so its remedy is the test, not the criterion.
  if (staleTests.length > 0) {
    lines.push(
      `proof-resolve-precheck: ${staleTests.length} of ${taskId}'s unit-test proofs ALSO PASS at the merge base (reported, never blocking):`,
      ...staleTests.map((r) => `  - ${r.proof}\n      why: ${r.why}\n      claim: ${r.claim}`),
      "  The test is yours to change: make the test assert what this change adds, so it fails against the merge base's",
      "  source. When keeping today's behaviour IS the claim, name that in your report so the operator declares `kind: guard`.",
    );
  }
  if (refusals.length === 0) return { exit: 0, lines };
  if (blocking.length > 0) {
    lines.push(
      "  TO FIX: a `unit test:` proof is matched as a LITERAL substring of a test NAME (test(\"...\") / it(\"...\")),",
      "  never of a comment or a file name. Rename or add the test so its title contains the proof text exactly.",
      "  A `grep: test(\"<title>\"` proof ends at the closing quote: the test's title must end exactly there, or the",
      "  operator must re-anchor the proof (a builder may not edit a criterion). Report the pattern defect, do not push.",
      "  Doing it now costs one edit; after the push it costs a CI cycle, a review and a fix round.",
    );
  } else {
    lines.push("  (grep misses are reported, not blocking: make the text appear on ONE line, or name it in your PR body.)");
  }
  return { exit: blocking.length > 0 ? 1 : 0, lines };
}

/**
 * Does the plan at `headSha` hold a record with this id? Loading the plan to ask parses about 5,600 records and takes
 * about 4.7 s, and most pushes build a task that is filed in ops or not at all, so git looks for the id line first.
 * Only a clean "no match" says no: a match may be text inside another record, and the plan's own loader settles that.
 */
export function planMayHoldTask(taskId, repoRoot, headSha, runGit = git) {
  const id = taskId.replace(/[^A-Za-z0-9_-]/g, "[$&]");
  const pattern = `id["\']?[[:space:]]*:[[:space:]]*["\']?${id}([^A-Za-z0-9_-]|$)`;
  if (runGit(["cat-file", "-e", `${headSha}:${PLAN}`], { cwd: repoRoot }).status !== 0) return true;
  return runGit(["grep", "-qE", pattern, headSha, "--", PLAN, "plan/tasks.d"], { cwd: repoRoot }).status !== 1;
}

async function criteriaAtHead(taskId, repoRoot, headSha) {
  const byId = planMayHoldTask(taskId, repoRoot, headSha) ? loadPlanAtRef(repoRoot, PLAN, headSha).byId : new Map();
  const publicTask = byId.get(taskId);
  if (publicTask !== undefined) return publicTask.acceptance ?? [];

  let stateDir;
  try {
    if (statSync(configPath(), { throwIfNoEntry: false })) stateDir = join(loadConfig().root, "state");
  } catch (error) {
    throw new Error("task catalog unreadable (instance configuration)", { cause: error });
  }
  const found = await findTaskInCatalogs(taskId, { byId, stateDir });
  if (found.outcome === "unreadable") throw new Error(`task catalog unreadable (${found.reason})`);
  return found.task?.acceptance ?? [];
}

/**
 * A sandboxed worker's `.git/worktrees` can be read-only, so `git worktree add` fails there and the push would go
 * unjudged (exit 2 is non-blocking). The fallback is a throwaway SHARED clone: it borrows the repository's objects
 * through `objects/info/alternates` and writes nothing into the shared `.git`, yet stays a real git repo at `headSha`,
 * so the stale-proof readers can still run in it. A hook's GIT_* variables are cleared so nothing is redirected.
 */
function cloneHeadTree(repoRoot, headSha, tree) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  const git = (cwd, args) => {
    const run = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(run.stderr ?? "").trim()}`);
    return (run.stdout ?? "").trim();
  };
  const common = git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  rmSync(tree, { recursive: true, force: true });
  git(tmpdir(), ["clone", "--quiet", "--shared", "--no-checkout", common, tree]);
  git(tree, ["-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", headSha]);
}

async function withHeadTree(repoRoot, headSha, judge) {
  const tree = mkdtempSync(join(tmpdir(), "rmd-proof-pushed-head-"));
  let added = false;
  try {
    try {
      hostWorktreeGit(repoRoot, ["worktree", "add", "--detach", tree, headSha]);
      added = true;
    } catch (worktreeError) {
      // .git/worktrees is not writable here: read the commit detached instead, and name both causes if that fails too.
      try {
        cloneHeadTree(repoRoot, headSha, tree);
      } catch (cloneError) {
        throw new Error(`${worktreeError.message}; shared-clone fallback: ${cloneError.message}`, { cause: cloneError });
      }
    }
    if (statSync(join(repoRoot, "node_modules"), { throwIfNoEntry: false })) linkWorktreeNodeModules(repoRoot, tree);
    return await judge(tree);
  } finally {
    if (added) worktreeRemove(repoRoot, tree);
    else rmSync(tree, { recursive: true, force: true });
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const base = flag("--base") ?? "origin/main";
  let verdict;
  try {
    const repoRoot = gitOrThrow(["rev-parse", "--show-toplevel"]);
    const pushedHead = flag("--head-sha");
    const headSha = pushedHead
      ? gitOrThrow(["rev-parse", "--verify", `${pushedHead}^{commit}`])
      : gitOrThrow(["rev-parse", "HEAD"]);
    const headRev = pushedHead ? headSha : "HEAD";
    const diff = gitOrThrow(["diff", `${base}...${headRev}`]);
    reportMergedProofOrphans(repoRoot, base, headSha);
    verdict = await checkTaskProofs({
      diff,
      headRef: flag("--head-ref") || (pushedHead ? headSha : gitOrThrow(["rev-parse", "--abbrev-ref", "HEAD"])),
      headMessage: gitOrThrow(["log", "-1", "--format=%B", ...(pushedHead ? [headSha] : [])]),
    }, async (taskId) => {
      const criteria = await criteriaAtHead(taskId, repoRoot, headSha);
      const judge = (tree) => proofVerdict(taskId, criteria, {
        refusalsFor: (c) => withClosestTitle(certainHeadRefusals(c, tree), tree),
        staleFor: (c) => staleProofsAt(c, tree, gitOrThrow(["merge-base", base, headRev]), { count: runCheckProofCountsAtBase }),
      });
      return pushedHead ? withHeadTree(repoRoot, headSha, judge) : judge(repoRoot);
    });
  } catch (e) {
    console.error(`proof-resolve-precheck: could not read this head (${e.message}) -- NOT reporting clean`);
    return 2;
  }
  for (const line of verdict.lines) (verdict.exit === 0 && verdict.lines.length === 1 ? console.log : console.error)(line);
  return verdict.exit;
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
