#!/usr/bin/env node
import { CHECK_PROOF_CHILD_ENTRY, CHECK_PROOF_EXIT, checkProofChildArgv } from "../src/lib/check-proof.ts";
// A proof that passes before and after a PR does not establish the PR's claim.  This gate runs
// the reviewer's own parser/executor at the PR head and its actual merge base before ci-gate can
// report a green aggregate.  `rmd check-proof --base` owns the execution and its `executed_stale`
// verdict; this file owns only pull-request event wiring and the failure presentation.

import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";
import { bodyWithRecoveredIdentity, readEventPayload, resolveTaskIdentity } from "./acceptance-author-gate.mjs";
import { PROOF_SANDBOX_REQUIRED_ENV, grepProofTargetKindAt, parseAcceptanceBlock, parseWhitelistedProof, probeProofSandbox, resolvePlanCriteriaAtHead } from "../src/lib/review.ts";
import { buildAffectedSuitesGraph } from "../src/lib/affected-suites.ts";
import { certainStaleProofs, staleAndUnknownProofs, grepGrowsAtHead, isDialectGrepProof } from "../src/lib/proof-base-stale.ts";

function defaultGit(args, root) {
  return spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
}

/** Resolve the PR's actual fork point.  The event's base SHA can be newer than that fork point,
 * so passing it straight to `check-proof --base` would falsely reject a proof added by another PR. */
export function resolveMergeBase(baseSha, headSha, { root = REPO_ROOT, git = defaultGit } = {}) {
  if (!baseSha || !headSha) return { ok: false, message: "event payload is missing pull_request.base.sha or pull_request.head.sha" };
  const result = git(["merge-base", baseSha, headSha], root);
  const mergeBase = String(result.stdout ?? "").trim();
  if (result.error || result.status !== 0 || !mergeBase) {
    const detail = String(result.stderr ?? result.error?.message ?? "no merge base returned").trim();
    return { ok: false, message: `could not resolve the PR merge base: ${detail || "git merge-base failed"}` };
  }
  return { ok: true, mergeBase };
}

/** Match the reviewer's trailer-at-head resolver, falling back to the body only when that resolver
 * supplied no criteria.  The event checkout is pinned to `headSha` by the workflow. */
export function criteriaForReview(body, headSha, { root = REPO_ROOT, resolveAtHead = resolvePlanCriteriaAtHead } = {}) {
  const resolved = resolveAtHead(body, root, "plan/tasks.yaml", headSha);
  if (resolved.criteria.length > 0) return { criteria: resolved.criteria, source: resolved.source ?? "task acceptance" };
  return { criteria: parseAcceptanceBlock(body), source: BODY_CRITERIA_SOURCE };
}

/** The source {@link criteriaForReview} names when it fell back to the PR body. */
export const BODY_CRITERIA_SOURCE = "PR body Acceptance block";

/**
 * W1-T14627: a body `kind: guard` is exempt only on a PR that names its task. An ops-catalog task's record is out of
 * this job's reach (Actions holds no ops credential), so the body carries the record's guard here and remudero-review,
 * which reads the record, refuses a body guard the record does not declare. A PR naming no task has no record to
 * back a guard, so its body guards are executed like any other criterion. Criteria from the core plan pass unchanged.
 */
export function honouredGuards(criteria, source, taskId) {
  if (source !== BODY_CRITERIA_SOURCE || taskId !== undefined) return criteria;
  return criteria.map((criterion) => {
    if (criterion.kind !== "guard") return criterion;
    const { kind: _guard, ...executed } = criterion;
    return executed;
  });
}

/** Run the public diagnostic command instead of duplicating any proof parsing or execution. */
const CHECK_PROOF_MAX_BUFFER = 16 * 1024 * 1024;
const checkProofSpawnOptions = (root, env = {}) => ({
  cwd: root,
  // check-proof is a read-only diagnostic against the caller's pinned head/base. Re-syncing a
  // detached PR head against a moving origin/main would replace that question with a refusal.
  env: { ...process.env, RMD_SELF_SYNC_DONE: "1", ...env },
});

export function runCheckProof(proof, mergeBase, { root = REPO_ROOT, spawn = spawnSync } = {}) {
  const result = spawn(process.execPath, checkProofChildArgv(proof, mergeBase), {
    ...checkProofSpawnOptions(root),
    encoding: "utf8",
    maxBuffer: CHECK_PROOF_MAX_BUFFER,
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error?.message,
    stdout: String(result.stdout ?? ""),
    stderr: String(result.stderr ?? ""),
  };
}

/** W1-T15183: {@link runCheckProof} without blocking, so the gate can run several proofs at once.
 *  Same child, options and result shape; output past the same per-stream buffer ends the child with an error. */
export function runCheckProofAsync(proof, mergeBase, { root = REPO_ROOT, env, spawnChild = spawn } = {}) {
  return new Promise((resolve) => {
    const out = { stdout: "", stderr: "" };
    let error;
    let settled = false;
    const settle = (status, signal) => {
      if (settled) return;
      settled = true;
      resolve({ status, signal, error, stdout: out.stdout, stderr: out.stderr });
    };
    const child = spawnChild(process.execPath, checkProofChildArgv(proof, mergeBase), checkProofSpawnOptions(root, env));
    for (const name of ["stdout", "stderr"]) {
      child[name]?.setEncoding("utf8");
      child[name]?.on("data", (chunk) => {
        if (Buffer.byteLength(out[name]) + Buffer.byteLength(chunk) > CHECK_PROOF_MAX_BUFFER) {
          error ??= `${name} maxBuffer length exceeded`;
          child.kill();
          return;
        }
        out[name] += chunk;
      });
    }
    child.on("error", (spawnError) => {
      error ??= spawnError.message;
      if (child.pid === undefined) settle(null, null);
    });
    child.on("close", (status, signal) => settle(error === undefined ? status : null, signal));
  });
}

function proofCounts(stdout) {
  const head = /^hits:\s*(\d+)\s*$/m.exec(stdout)?.[1];
  const base = /^base hits:\s*(\d+)\s*$/m.exec(stdout)?.[1];
  return { head: head ?? "not reported", base: base ?? "not reported" };
}

/**
 * W1-T15936: the shared stale-proof rule, bound to one checkout. `certainStaleProofs` is the rule the pre-push precheck and
 * `rmd preflight --proofs` already apply to a dialect `grep:` proof (one base blob, no worktree), including unknown
 * targets so the gate can retain check-proof's verdict for them. `root` must hold the PR head.
 */
export function sharedStaleGreps(root, deps = {}) {
  return (criteria, mergeBase) => {
    const { stale, unknown } = staleAndUnknownProofs(criteria, root, mergeBase, deps);
    return [...stale, ...unknown.map((row) => ({ ...row, unknown: true }))];
  };
}

/** The stale-only shared classifier for callers that still need the legacy return shape. */
export function sharedCertainStaleGreps(root, deps = {}) {
  return (criteria, mergeBase) => certainStaleProofs(criteria, root, mergeBase, deps);
}

/** The criteria this gate runs, in criterion order, and the ones it counts without running.
 *  With `classifyGreps` (the shared rule), each visible dialect `grep:` proof's staleness is that rule's verdict. */
function planProofDiscrimination(criteria, mergeBase, classifyGreps, readTargetKind) {
  const plan = { proofs: [], credited: 0, guarded: 0, sharedStale: undefined, sharedUnavailable: undefined };
  const greps = [];
  for (const criterion of criteria) {
    // W1-T3729 — A CRITERION THE PLAN CREDITS TO AN EARLIER MERGE IS STALE BY CONSTRUCTION.
    //
    // `satisfied_by` is Architect-only (§12 rule 16) and stands IN PLACE OF a proof: it says the
    // criterion was met by the PR it cites. Such a criterion passes at THIS PR's merge base by
    // definition, so running it can only ever return `executed_stale` — arithmetic, not a finding.
    // MEASURED on #5852: all four of W1-T3693's criteria carry it, and the gate refused 4-over-0
    // while naming two remedies that both fail here (the proofs are correctly pointed, and the
    // baseline it offers says of itself that its allowance never rises).
    //
    // THE FILTER IS THE REVIEWER'S OWN, NOT A SECOND NOTION OF IT: review.ts:3718 already names
    // this set — `executableCriteria = criteria.filter((c) => !c.satisfied_by)` — and review.ts
    // grades these MET without executing anything (2359) and counts them as no hole (2752). This
    // file's header says it runs the reviewer's parser and executor; walking a criterion the
    // reviewer never walks is the divergence, not the fix.
    //
    // COUNTED SEPARATELY, NEVER AS `executed`: `executed` is this gate's evidence that it did
    // work, and a task of entirely-credited criteria must not report a green it did not earn.
    if (criterion.satisfied_by) {
      plan.credited += 1;
      continue;
    }
    // W1-T4419 — A GUARD CRITERION PASSES AT THE MERGE BASE BY DESIGN, SO IT CANNOT DISCRIMINATE.
    //
    // `kind: guard` (plan.ts) marks a criterion whose proof is a REGRESSION guard — it protects an
    // existing behaviour rather than proving a new one, so passing at both head and the merge base
    // is exactly what a correct guard does, not evidence of a non-discriminating proof. Skipping it
    // here is not the same as skipping it in review: review (review.ts) still executes a guard's
    // proof like any other criterion and it must still pass at head — only THIS head-vs-base
    // comparison is exempted.
    //
    // COUNTED SEPARATELY, NEVER AS `executed`, for the same reason `credited` is: a task made
    // entirely of guards is refused at parse time (plan.ts's validateAcceptanceShape), so a mixed
    // task reaching this gate with SOME guards must not be reported as if this gate did no work.
    if (criterion.kind === "guard") {
      plan.guarded += 1;
      continue;
    }
    const proof = criterion.proof?.trim() ?? "";
    if (!proof || (parseWhitelistedProof(proof) ?? parseWhitelistedProof(proof, undefined, readTargetKind)) === null) continue;
    plan.proofs.push(proof);
    // A holdout criterion is hidden from the shared rule (it judges visible criteria), so it keeps check-proof's exit.
    if (classifyGreps && !criterion.holdout && isDialectGrepProof(proof, readTargetKind)) greps.push(criterion);
  }
  if (greps.length > 0) {
    try {
      const rows = classifyGreps(greps, mergeBase);
      const unknown = new Set(rows.filter((row) => row.unknown === true).map((row) => row.proof));
      plan.sharedStale = new Set(rows.filter((row) => row.unknown !== true).map((row) => row.proof));
      plan.sharedGreps = new Set(greps.map((criterion) => criterion.proof.trim()).filter((proof) => !unknown.has(proof)));
    } catch (error) {
      // The shared rule could not run (no temp dir, no head checkout): the grep proofs keep check-proof's own verdict, and the log says so.
      plan.sharedUnavailable = String(error?.message ?? error).slice(0, 200);
    }
  }
  return plan;
}

/** Judge each planned proof's outcome, in criterion order: the one verdict both evaluators return. */
function judgeProofDiscrimination(plan, results) {
  const stale = [];
  const unreadable = [];
  let executed = 0;
  const countDiscriminated = [];
  // W1-T11157: every proof this gate ran, with its raw outcome, for the published result record.
  const judged = [];
  for (const [index, proof] of plan.proofs.entries()) {
    const result = results[index];
    judged.push({ proof, status: result.status, error: result.error ?? result.signal, stdout: String(result.stdout ?? "") });
    if (result.status === null || result.status === undefined || result.error) {
      unreadable.push({ proof, detail: result.error ?? result.signal ?? "check-proof did not return an exit status" });
      continue;
    }
    executed += 1;
    // A dialect grep proof is stale when the shared rule says so; every other proof, when check-proof exits executed_stale.
    const shared = plan.sharedGreps?.has(proof.trim()) === true;
    if (shared ? plan.sharedStale.has(proof.trim()) : result.status === CHECK_PROOF_EXIT.executedStale) {
      // W1-T5418 — PREVENTED, NOT RETRIED: a `grep:` proof that matches MORE lines at head than at the
      // merge base was made true in more places by this PR, so it discriminates by count. Refusing it
      // only spent a fix round to rewrite a proof that already names what the diff added.
      if (proof.startsWith("grep:")) {
        const { head, base } = proofCounts(result.stdout);
        if (grepGrowsAtHead(head, base)) {
          countDiscriminated.push({ proof, head, base });
          continue;
        }
      }
      stale.push({ proof, ...proofCounts(result.stdout), output: result.stdout.trim() });
    }
  }
  return { stale, unreadable, executed, credited: plan.credited, guarded: plan.guarded, countDiscriminated, judged,
    sharedUnavailable: plan.sharedUnavailable };
}

/** Evaluate every executable criterion.  Exit 5 is `check-proof`'s stable, reviewer-owned name
 * for head/base parity.  Other reviewer outcomes are deliberately outside this task's scope. */
export function evaluateProofDiscrimination(criteria, mergeBase, runProof, { classifyGreps, readTargetKind } = {}) {
  const plan = planProofDiscrimination(criteria, mergeBase, classifyGreps, readTargetKind);
  return judgeProofDiscrimination(plan, plan.proofs.map((proof) => runProof(proof, mergeBase)));
}

/** W1-T15183: the pool size, the runner's available parallelism capped at the proof count; one when it cannot be read. */
export function proofPoolSize(proofCount, readParallelism = availableParallelism) {
  let cores;
  try {
    cores = readParallelism();
  } catch {
    // An unreadable core count is not a gate failure: the gate runs one proof at a time, as it did before.
    cores = 1;
  }
  const usable = Number.isInteger(cores) && cores > 0 ? cores : 1;
  return Math.max(1, Math.min(usable, proofCount));
}

/** W1-T15183: {@link evaluateProofDiscrimination} with the proofs run through a pool of `poolSize` at once.
 *  Each proof still runs at head and at the merge base; results are kept by index, so the verdict is the same. */
export async function evaluateProofDiscriminationConcurrently(criteria, mergeBase, runProof, {
  poolSize = proofPoolSize,
  classifyGreps,
  readTargetKind,
} = {}) {
  const plan = planProofDiscrimination(criteria, mergeBase, classifyGreps, readTargetKind);
  const results = new Array(plan.proofs.length);
  let next = 0;
  const worker = async () => {
    while (next < plan.proofs.length) {
      const index = next;
      next += 1;
      results[index] = await runProof(plan.proofs[index], mergeBase);
    }
  };
  await Promise.all(Array.from({ length: poolSize(plan.proofs.length) }, worker));

  // A unit-test proof needs a merge-base worktree. Git can fail to add one while another child is
  // creating its own (for example, while a sibling's `commondir` is still being written). In that
  // case check-proof reports `base: UNKNOWN` but keeps the head's exit code, which would make a
  // passing head look discriminating. Retry those proofs only after the pool has drained, in
  // criterion order, so each base checkout is created alone. Keep the retry's result unchanged:
  // rewriting a persistent UNKNOWN as unreadable would make the concurrent gate disagree with
  // the sequential evaluator, which judges the check-proof child's returned status as-is.
  const unknownBase = /^base:\s+UNKNOWN\s+— a merge-base worktree at .* could not be created/m;
  for (const index of results.keys()) {
    if (!unknownBase.test(String(results[index]?.stdout ?? ""))) continue;
    results[index] = await runProof(plan.proofs[index], mergeBase);
  }
  return judgeProofDiscrimination(plan, results);
}

/**
 * The grandfathered stale-proof allowance for one task, from `scripts/proof-discrimination-baseline.json`.
 *
 * WHY THIS GATE NEEDS ONE AT ALL, measured on origin/main 2026-09-13: a whole-file `unit test: <path>`
 * proof is stale BY CONSTRUCTION — `check-proof --base` returns exit 5 for it every time, verified by
 * sampling `test/plan.test.ts`, `test/daemon.test.ts` and `test/mounts.test.ts` against a real base
 * (hits 100/820/256, verdict pass, exit 5 in all three). And that shape is the repo's DOMINANT idiom:
 * 5,368 such proofs across 1,214 tasks, roughly 69% of all 7,767 proofs in the plan.
 *
 * So without an allowance this REQUIRED gate refuses the majority of the plan on arrival. That is not
 * the gate being wrong — a proof that passes at the base really cannot establish a PR's work — but a
 * gate that refuses two thirds of its corpus stops being a signal and becomes a wall, and the repo
 * already answers that with a ratchet: `clock-signature-baseline.json`, `comment-load-baseline.json`
 * and `self-path-proof-baseline.json` all grandfather a measured backlog and refuse only GROWTH.
 *
 * The allowance is per TASK, keyed by the id the PR's `Remudero-Task:` trailer names, because that is
 * the unit a shard's criteria belong to. A PR with no resolvable task id gets ZERO allowance: an
 * unfiled PR writes its own body criteria and has no backlog to inherit.
 */
/** Read the grandfather table. A missing or unparseable file means NO allowance — the gate stays strict
 *  rather than silently opening up, which is the fail-closed direction for a required check. */
export function readStaleBaseline(root = REPO_ROOT) {
  try {
    const raw = JSON.parse(readFileSync(join(root, "scripts", "proof-discrimination-baseline.json"), "utf8"));
    const out = {};
    for (const [k, v] of Object.entries(raw)) if (!k.startsWith("_")) out[k] = v;
    return out;
  } catch {
    // Fail closed: an unreadable table grandfathers nothing, so a fault cannot admit a stale proof.
    return {};
  }
}

export function staleAllowanceFor(taskId, baseline) {
  if (!taskId) return 0;
  const recorded = baseline?.[taskId];
  return typeof recorded === "number" && Number.isInteger(recorded) && recorded > 0 ? recorded : 0;
}

/**
 * Pure. Does this PR's stale count sit inside its task's grandfathered allowance?
 *
 * A RATCHET, SO THE COUNT CAN ONLY FALL. Exceeding the allowance is refused, which is what stops a new
 * non-discriminating proof from being added; sitting at or under it passes, which is what stops the
 * measured backlog from blocking every PR that touches those shards. Lower a row in the same change
 * that repoints its proofs; never raise one.
 *
 * NOTE the allowance is counted against ANY stale proof, not only the whole-file shape it was seeded
 * from. A task that also carries a stale `grep:` can therefore still exceed its row — deliberately,
 * since a grep is the cheap one to repoint at the line a diff adds.
 */
export function judgeStaleAgainstAllowance(staleCount, allowed) {
  return { ok: staleCount <= allowed, staleCount, allowed, excess: Math.max(0, staleCount - allowed) };
}

// ── W1-T11157: THE RESULT RECORD A REVIEW MAY READ IN SHADOW ─────────────────────────────────────────────────────────
// The review re-runs every proof this job just ran. This job now publishes what it judged as ONE line of its own log,
// so `rmd review` can compare each hosted outcome with its host run (src/cli/commands/review.ts, review.proof_reuse_shadow).
// Operator trust decision 2026-11-03: the record counts only as this workflow's successful job at that exact head, read
// through the App; the executor is everything this job runs; a reused outcome counts toward no verdict (shadow first).
// The job log, not check-run output, carries it: an Actions job cannot write its own check run's summary without a
// `checks: write` token, and that token would sit beside the PR head's test code this job executes.

/** The workflow whose successful job at a head is the only producer the review accepts. */
export const PROOF_DISCRIMINATION_WORKFLOW = ".github/workflows/proof-discrimination-gate.yml";
/** That workflow's job, as the Actions jobs API names it. */
export const PROOF_DISCRIMINATION_JOB = "proof-discrimination";
/** The log line prefix that carries the record; exactly one such line per job. */
export const RESULT_MARKER = "RMD-PROOF-DISCRIMINATION-RESULT ";
export const RESULT_FORMAT = "rmd-proof-discrimination-result-v1";
/** The record's byte cap (the Checks API's 64 KiB summary cap); a larger record publishes only that it was too large. */
export const RESULT_MAX_BYTES = 64 * 1024;
/** check-proof's stable exit codes by name, as the record reports each proof's verdict. */
export const CHECK_PROOF_VERDICT_NAMES = Object.fromEntries(Object.entries(CHECK_PROOF_EXIT).map(([name, code]) =>
  [code, { pass: "pass", fail: "fail", refused: "refused", noMatch: "no-match", execError: "exec_error", executedStale: "executed_stale" }[name] ?? name]));

const EXECUTOR_ENTRIES = ["scripts/proof-discrimination-gate.mjs", CHECK_PROOF_CHILD_ENTRY];
const EXECUTOR_FILES = ["package.json", "package-lock.json", ".nvmrc", PROOF_DISCRIMINATION_WORKFLOW];
const EXECUTOR_TREES = ["test/setup/"];
/** The affected-suite selector's graph input: tracked code files under these trees (affected-suites.ts TRACKED_CODE_ARGS). */
const GRAPH_TREES = ["src/", "scripts/", "bin/", "test/"];
const GRAPH_CODE_FILE = /\.(?:ts|mts|mjs|js|cjs)$/;
/** Files that decide how the check's own files are installed and found: package manifests, npm's and TypeScript's
 *  settings, and a committed node_modules, where the check's code or its packages live. */
const RESOLUTION_FILE = /^(?:package\.json|npm-shrinkwrap\.json|\.npmrc|tsconfig(?:\..+)?\.json)$/;
const RESOLUTION_TREES = ["src/", "scripts/", "packages/"];
const steersResolution = (path) => (!path.includes("/") || RESOLUTION_TREES.some((tree) => path.startsWith(tree)) || path.startsWith("node_modules/")) &&
  (RESOLUTION_FILE.test(basename(path)) || path.split("/").includes("node_modules"));

/** W1-T18429: a file that decides which packages, settings or workflow the proofs run with, whichever copy judges them. */
export const decidesProofSetup = (path) => EXECUTOR_FILES.includes(path) || EXECUTOR_TREES.some((tree) => path.startsWith(tree)) || steersResolution(path);

/**
 * THE EXECUTOR SET, called by this gate and by the review alike: the import closure of this script and of the
 * check-proof child it spawns, walked over the affected-suite selector's own graph ({@link buildAffectedSuitesGraph}),
 * plus package.json, package-lock.json, .nvmrc, test/setup/**, this workflow, the files that decide how those are
 * installed and found (W1-T18428), and any code file that differs from a reached one only in its ending. The walk builds the graph one layer at
 * a time with every tracked code path as a target, so each reached file's edges equal the whole-tree graph's while
 * only the reached files are read. `trackedPaths` is `git ls-files`; `readText(path)` reads one tracked file.
 */
export function proofDiscriminationExecutorSet(trackedPaths, readText) {
  const tracked = new Set(trackedPaths);
  const code = trackedPaths.filter((path) => GRAPH_TREES.some((tree) => path.startsWith(tree)) && GRAPH_CODE_FILE.test(path));
  const aliases = tracked.has("package.json") ? JSON.parse(readText("package.json")).imports ?? {} : {};
  const set = new Set();
  let frontier = EXECUTOR_ENTRIES.filter((path) => tracked.has(path));
  while (frontier.length > 0) {
    for (const path of frontier) set.add(path);
    const graph = buildAffectedSuitesGraph(new Map(frontier.map((path) => [path, readText(path)])), code, aliases);
    frontier = [...new Set(frontier.flatMap((path) => [...(graph.dependencies.get(path) ?? [])]))].filter((path) => !set.has(path));
  }
  const stems = new Set([...set].map((path) => path.replace(GRAPH_CODE_FILE, "")));
  for (const path of code) if (stems.has(path.replace(GRAPH_CODE_FILE, ""))) set.add(path);
  for (const path of trackedPaths) {
    if (decidesProofSetup(path)) set.add(path);
  }
  return [...set].sort();
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The PR body's digest, as both sides compute it. */
export function bodyDigest(body) {
  return sha256(String(body ?? ""));
}

/** The executor set's digest (each path with its content's sha256, in path order) and the workflow file's own. */
export function proofDiscriminationDigests(trackedPaths, readBytes) {
  const files = proofDiscriminationExecutorSet(trackedPaths, (path) => readBytes(path).toString("utf8"));
  const executor = files.map((path) => `${path}\0${sha256(readBytes(path))}\n`).join("");
  return {
    files,
    executor_digest: sha256(executor),
    workflow_digest: trackedPaths.includes(PROOF_DISCRIMINATION_WORKFLOW) ? sha256(readBytes(PROOF_DISCRIMINATION_WORKFLOW)) : null,
  };
}

/** The tracked paths at `root`, as `git ls-files -z` lists them. */
export function trackedPathsAt(root, git = defaultGit) {
  const result = git(["ls-files", "-z"], root);
  if (result.error || result.status !== 0) throw new Error(`git ls-files failed: ${String(result.stderr ?? result.error?.message ?? "").trim()}`);
  return String(result.stdout ?? "").split("\0").filter(Boolean);
}

/** The executor digests of the checkout at `root`. */
export function executorDigestsAt(root) {
  return proofDiscriminationDigests(trackedPathsAt(root), (path) => readFileSync(join(root, path)));
}

/** The proofs this gate executes for `criteria`, in order: the same filter {@link evaluateProofDiscrimination} applies. */
export function discriminationProofs(criteria, readTargetKind) {
  return criteria.filter((criterion) => !criterion.satisfied_by && criterion.kind !== "guard")
    .map((criterion) => criterion.proof?.trim() ?? "")
    .filter((proof) => proof !== "" && (parseWhitelistedProof(proof) ?? parseWhitelistedProof(proof, undefined, readTargetKind)) !== null);
}

/** One judged proof as the record names it: check-proof's head and base outcome lines and its exit verdict. */
export function recordedProofOutcome({ proof, status, error, stdout }) {
  const verdict = typeof status === "number" ? CHECK_PROOF_VERDICT_NAMES[status] ?? `exit ${status}` : "unreadable";
  return {
    proof,
    head: /^verdict:\s+(\S+)/m.exec(stdout)?.[1] ?? "not reported",
    // W1-T18404: "COULD NOT LINK" is a measured miss (the base lacks an import the diff adds); any other "COULD" is a gap.
    base: /^base:\s+(COULD NOT LINK\b|\S+)/m.exec(stdout)?.[1] ?? "not reported",
    verdict,
    ...(verdict === "unreadable" ? { detail: String(error ?? "check-proof did not return an exit status") } : {}),
  };
}

/** The record for one evaluated head. `executor` is {@link executorDigestsAt}'s result, or `{ error }`. */
export function proofDiscriminationRecord({ headSha, baseSha, body, criteriaSource, executor, judged, sandbox, checkSha }) {
  return {
    format: RESULT_FORMAT,
    head_sha: headSha,
    base_sha: baseSha,
    body_digest: bodyDigest(body),
    criteria_source: criteriaSource,
    executor_digest: executor.executor_digest ?? null,
    workflow_digest: executor.workflow_digest ?? null,
    ...(sandbox === undefined ? {} : { proof_sandbox: sandbox }),
    ...(checkSha === undefined ? {} : { check_sha: checkSha }),
    ...(executor.error === undefined ? { executor_files: executor.files.length } : { executor_error: executor.error }),
    proofs: judged.map(recordedProofOutcome),
  };
}

/** The one log line that publishes `record`, or names it too large when it would pass {@link RESULT_MAX_BYTES}. */
export function resultLine(record) {
  const json = JSON.stringify(record);
  const bytes = Buffer.byteLength(json);
  if (bytes <= RESULT_MAX_BYTES) return `${RESULT_MARKER}${json}`;
  return `${RESULT_MARKER}${JSON.stringify({ format: RESULT_FORMAT, head_sha: record.head_sha, too_large: true, bytes })}`;
}

/** W1-T15183: the event, merge base and criteria both entry points judge, or `{ exit }` when the gate refuses first. */
function prepareProofDiscrimination(argv, {
  root = REPO_ROOT,
  readPayload = readEventPayload,
  mergeBase = resolveMergeBase,
  resolveCriteria = criteriaForReview,
  runProof = (proof, base) => runCheckProof(proof, base, { root }),
  baseline = readStaleBaseline,
  log = console,
  executorDigests = executorDigestsAt,
  writeResult = (path, text) => writeFileSync(path, text),
  env = process.env,
  classifyGreps,
} = {}) {
  const { values } = parseArgs({ args: argv, options: { "event-path": { type: "string" }, "result-path": { type: "string" } } });
  const eventPath = values["event-path"] ?? process.env.GITHUB_EVENT_PATH;
  if (!eventPath) {
    log.error("proof-discrimination: REFUSED — no event payload path (pass --event-path or set GITHUB_EVENT_PATH)");
    return { exit: 1 };
  }
  const payload = readPayload(eventPath);
  if (!payload.readable) {
    log.error(`proof-discrimination: REFUSED — unreadable event payload: ${payload.reason}`);
    return { exit: 1 };
  }
  const base = mergeBase(payload.baseSha, payload.headSha, { root });
  if (!base.ok) {
    log.error(`proof-discrimination: REFUSED — ${base.message}`);
    return { exit: 1 };
  }
  // W1-T4206: the reviewer's identity surfaces, in its order — the body trailer, then a run-shaped head ref.
  const identity = resolveTaskIdentity({ body: payload.body, headRefName: payload.headRefName });
  const { criteria, source } = resolveCriteria(bodyWithRecoveredIdentity(payload.body, identity), payload.headSha, { root });
  const taskId = identity.taskId;
  return { criteria: honouredGuards(criteria, source, taskId), mergeBase: base.mergeBase, runProof, payload, source,
    taskId, identity, root, baseline, log, executorDigests, writeResult, resultPath: values["result-path"], separateTrees: env[SEPARATE_TREES_ENV] === "1",
    mainCopy: env[CHECK_COPY_ENV] === "main", classifyGreps };
}

/** W1-T15183: the verdict and its log for one evaluated head, the same for both entry points. */
function reportProofDiscrimination({ mergeBase, payload, source, taskId, identity, root, baseline, log,
  executorDigests, writeResult, resultPath, sandbox, checkSha }, result) {
  const allowed = staleAllowanceFor(taskId, baseline(root));
  const verdict = judgeStaleAgainstAllowance(result.stale.length, allowed);
  publishResult({ payload, mergeBase, source, judged: result.judged, root, executorDigests, log,
    resultPath, writeResult, sandbox, checkSha });
  // W1-T3729 design (ii): SKIPPED IS REPORTED, NEVER SILENT — on every verdict path below, so a
  // reader of a pass and a reader of a refusal both learn the same thing.
  if (result.sharedUnavailable) {
    log.log(`proof-discrimination: the shared stale-proof rule could not run (${result.sharedUnavailable}); grep proofs keep check-proof's verdict.`);
  }
  if (result.credited > 0) {
    log.log(
      `proof-discrimination: ${result.credited} criterion(s) credited to a prior merge by \`satisfied_by\` and not executed ` +
        "— review grades these MET without running them (review.ts:2359), so they cannot discriminate this PR's work.",
    );
  }
  if (result.guarded > 0) {
    log.log(
      `proof-discrimination: ${result.guarded} criterion(s) declared \`kind: guard\` and skipped for this head-vs-base ` +
        "comparison — a regression guard passes at the merge base by design; review still executes it and it must pass at head.",
    );
  }
  if (result.unreadable.length > 0) {
    for (const row of result.unreadable) log.error(`proof-discrimination: REFUSED — could not run ${JSON.stringify(row.proof)}: ${row.detail}`);
    return 1;
  }
  if (result.stale.length > 0 && verdict.ok) {
    // INSIDE the grandfathered allowance: reported, never refused. Silence here would hide a backlog
    // that only shrinks if someone can see it.
    log.log(
      `proof-discrimination: OK (grandfathered) — ${verdict.staleCount} stale proof(s) for ${taskId}, ` +
        `within its recorded allowance of ${verdict.allowed}. Repoint them at what this PR changes and ` +
        `lower the row in scripts/proof-discrimination-baseline.json; the allowance never rises.`,
    );
    for (const row of result.stale) log.log(`  stale (allowed): ${row.proof}`);
    return 0;
  }
  if (result.stale.length > 0) {
    log.error(`proof-discrimination: FAIL — ${result.stale.length} proof(s) pass at both PR head and merge base (${mergeBase}); they cannot establish this PR's work:`);
    for (const row of result.stale) {
      log.error(`  proof: ${row.proof}`);
      log.error(`  head hits: ${row.head}; base hits: ${row.base}`);
      if (row.output) log.error(row.output);
    }
    log.error(
      taskId
        ? `Allowance for ${taskId}: ${verdict.allowed} (scripts/proof-discrimination-baseline.json); this PR carries ${verdict.staleCount}, ${verdict.excess} over. Task identity was read from ${identity.read}.`
        : `No resolvable Remudero-Task trailer (task identity read from ${identity.read}), so no grandfathered allowance applies: a PR authoring its own body criteria has no backlog to inherit.`,
    );
    log.error("Remedy: replace each stale proof with one that names behavior this PR changes, then rerun this check.");
    // #10234: the sweep reads only a failed step's last lines (CI_STEP_ERROR_CONTEXT_LINES), and each proof's output
    // above can run long, so the verdict and its proofs close the log for the stale-proof route to find.
    log.error(`proof-discrimination: FAIL — ${result.stale.length} proof(s) pass at both PR head and merge base (${mergeBase}):`);
    for (const row of result.stale) log.error(`  proof: ${row.proof}`);
    return 1;
  }
  log.log(`proof-discrimination: OK — ${result.executed} executable proof(s) from ${source} did not pass at both head and merge base.`);
  return 0;
}


export function main(argv, deps = {}) {
  const run = prepareProofDiscrimination(argv, deps);
  if (run.exit !== undefined) return run.exit;
  return reportProofDiscrimination(run, evaluateProofDiscrimination(run.criteria, run.mergeBase, run.runProof,
    { classifyGreps: run.classifyGreps }));
}

/** `1` in the workflow: each proof then runs apart from the check ({@link separateProofTrees}). A run by hand leaves it unset. */
export const SEPARATE_TREES_ENV = "RMD_PROOF_SEPARATE_TREES";

/** `main` in the workflow's first run: this checkout is main's copy of the check, and the head is another commit. */
export const CHECK_COPY_ENV = "RMD_PROOF_CHECK_COPY";
/** Main's copy leaves the verdict to the head's own copy. */
export const OWN_COPY_EXIT = 75;

/** W1-T18429: the commit this copy of the check is at, the setup files in which the head differs from it, and whether the
 *  pull request changes the check's own code. */
function mainCopyOf(root, headSha, mergeBase, git = defaultGit) {
  const read = (...args) => {
    const result = git(args, root);
    if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${String(result.stderr || result.error?.message || "").trim()}`);
    return String(result.stdout ?? "");
  };
  const changed = (from) => read("diff", "--name-only", "--no-renames", "-z", from, headSha).split("\0").filter(Boolean);
  return {
    sha: read("rev-parse", "HEAD").trim(),
    setup: changed("HEAD").filter(decidesProofSetup),
    changesCheck: () => {
      const own = new Set(executorDigestsAt(root).files);
      return changed(mergeBase).some((path) => own.has(path));
    },
  };
}

/** What the record says when every proof ran in the proof sandbox; the only value a review reuses. */
export const RECORD_SANDBOXED = "bwrap";

/**
 * W1-T18428: each proof gets its own checkout of the head, beside the checkout this check runs from, and the review's own
 * proof sandbox. The check, its packages and its repository are then outside what a proof can write, and nothing a proof
 * starts outlives it. The checkouts are cut before the first proof starts: git can't add two worktrees at once.
 * Without a working sandbox the proofs still run and can still fail the check, and the record says so.
 */
export function separateProofTrees(root, headSha, criteria, { git = defaultGit, probeSandbox = probeProofSandbox, runInTree = runCheckProofAsync } = {}) {
  const status = probeSandbox();
  const sandboxed = status.mode === "bwrap";
  const parent = mkdtempSync(join(tmpdir(), "rmd-proof-trees-"));
  const remove = () => {
    rmSync(parent, { recursive: true, force: true });
    git(["worktree", "prune"], root);
  };
  let made = 0;
  const cut = () => {
    const tree = join(parent, `head-${made += 1}`);
    const added = git(["worktree", "add", "--quiet", "--detach", tree, headSha], root);
    if (added.error || added.status !== 0) throw new Error(`no separate checkout for a proof: ${String(added.stderr || added.error?.message || "git worktree add failed").trim()}`);
    const modules = join(root, "node_modules");
    if (existsSync(modules)) symlinkSync(realpathSync(modules), join(tree, "node_modules"), "dir");
    return tree;
  };
  let ready;
  let headRoot;
  const readTargetKind = (path) => grepProofTargetKindAt(headRoot ??= cut(), path);
  try {
    ready = Array.from({ length: discriminationProofs(criteria, readTargetKind).length }, cut);
  } catch (error) {
    remove();
    throw error;
  }
  return {
    readTargetKind,
    // The shared stale rule greps the head, so it reads a checkout of the head too, never the check's own (main's) copy.
    classifyGreps: (criteria, base) => sharedStaleGreps(headRoot ??= cut())(criteria, base),
    sandbox: sandboxed ? RECORD_SANDBOXED : `none: ${status.reason}`,
    runProof: (proof, base) => runInTree(proof, base, { root: ready.shift() ?? cut(), env: sandboxed ? { [PROOF_SANDBOX_REQUIRED_ENV]: "1" } : {} }),
    remove,
  };
}

/** W1-T15183: the command-line entry. {@link main} with the proofs run concurrently, up to the runner's cores;
 *  the verdict, the published record and the exit codes are {@link main}'s. */
export async function mainConcurrent(argv, deps = {}) {
  const root = deps.root ?? REPO_ROOT;
  const run = prepareProofDiscrimination(argv, { runProof: (proof, base) => runCheckProofAsync(proof, base, { root }), ...deps });
  if (run.exit !== undefined) return run.exit;
  // W1-T15936: `sharedStaleRule` is the command-line entry's switch for the shared rule; a caller may instead inject `classifyGreps`.
  const sharedRule = deps.sharedStaleRule === true;
  if (!run.separateTrees) {
    return reportProofDiscrimination(run, await evaluateProofDiscriminationConcurrently(run.criteria, run.mergeBase, run.runProof,
      { poolSize: deps.poolSize, classifyGreps: run.classifyGreps ?? (sharedRule ? sharedStaleGreps(root) : undefined),
        readTargetKind: (path) => grepProofTargetKindAt(root, path) }));
  }
  const copy = run.mainCopy ? mainCopyOf(root, run.payload.headSha, run.mergeBase, deps.git) : undefined;
  if (copy?.setup.length > 0) {
    run.log.log(`proof-discrimination: the head's own copy judges — its setup differs from main's: ${copy.setup.slice(0, 5).join(", ")}`);
    return OWN_COPY_EXIT;
  }
  const separate = separateProofTrees(root, run.payload.headSha, run.criteria, deps);
  try {
    const result = await evaluateProofDiscriminationConcurrently(run.criteria, run.mergeBase, separate.runProof,
      { poolSize: deps.poolSize, classifyGreps: run.classifyGreps ?? (sharedRule ? separate.classifyGreps : undefined),
        readTargetKind: separate.readTargetKind });
    const code = reportProofDiscrimination({ ...run, sandbox: separate.sandbox, checkSha: copy?.sha }, result);
    if (code === 0 || copy === undefined || !copy.changesCheck()) return code;
    run.log.log("proof-discrimination: main's copy refuses a head that changes the check itself; the head's own copy judges.");
    return OWN_COPY_EXIT;
  } finally {
    separate.remove();
  }
}

/** Publish the record as one log line before any verdict line, so a failing job's log still ends in its verdict
 *  (#10234: the sweep reads only the tail). Never changes the exit code: an unreadable executor is named in the record. */
function publishResult({ payload, mergeBase, source, judged, root, executorDigests, log, resultPath, writeResult, sandbox, checkSha }) {
  let executor;
  try {
    executor = executorDigests(root);
  } catch (error) {
    executor = { error: String(error?.message ?? error).slice(0, 500) };
  }
  const record = proofDiscriminationRecord({ headSha: payload.headSha, baseSha: mergeBase, body: payload.body,
    criteriaSource: source, executor, judged, sandbox, checkSha });
  log.log(resultLine(record));
  if (resultPath) writeResult(resultPath, `${JSON.stringify(record, null, 2)}\n`);
}

if (isMainModule(import.meta.url)) {
  mainConcurrent(process.argv.slice(2), { sharedStaleRule: true }).then((code) => {
    process.exitCode = code;
  });
}
