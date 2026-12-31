#!/usr/bin/env node
// scripts/acceptance-author-gate.mjs
//
// AUTHOR-TIME ACCEPTANCE GATE, run as a STANDALONE CI job off the `pull_request` EVENT PAYLOAD
// (W1-T1060). W1-T952 shipped `acceptanceAuthorTimeCheck` (src/lib/review.ts) — the SAME
// no-header/no-trailer/unparseable/empty-proofs predicate `remudero-review` already judges a body
// against — but every call site that reaches it runs AFTER a full CI cycle, and a posted review
// verdict binds to its head sha (the post-review rung fires only at `reviewState === "none"`), so
// repairing a defective body today buys nothing: the remedy is a NEW HEAD plus a fresh CI cycle.
// This script closes that gap for the two PR-authoring paths `PR_AUTHORING_PATHS` (review.ts)
// records as `reachable: false` for an IN-REPO check — a human or agent running `gh pr create`/the
// REST endpoint, or an MCP client, directly — by running the SAME predicate at the ONE place both
// paths must still pass through: CI.
//
// NO API CALL. `on: pull_request` already carries the PR body + author login in the event
// payload (readable at `GITHUB_EVENT_PATH`, no REST/GraphQL round trip), which is what keeps this
// gate working in exactly the window a busy fleet exhausts the GitHub API.
//
// REUSES `acceptanceAuthorTimeCheck`, never a second predicate — this file adds a CALLER, not a
// second implementation of the parsing/diagnosis logic that lives in src/lib/review.ts.
//
// THE ONE EXEMPTION THIS SCRIPT ADDS on top of `acceptanceAuthorTimeCheck` itself: a
// `dependabot[bot]`-authored PR. Measured against the recently merged population, the only
// bodies that would otherwise fail this gate were two dependency bumps opened by dependabot and
// one hand-opened plan renumber — and the dep-review lane (src/run-task.ts's `armAutoMerge`)
// already owns arming those PRs on its own rules, so a gate that refuses every dependency bump is
// one the fleet learns to ignore within a day. The author login rides in the same event payload
// this script already reads, so the exemption costs no extra call.
//
// FAILS LOUD ON AN UNREADABLE PAYLOAD. A missing event file, invalid JSON, a payload with no
// `pull_request` object (not a pull_request event, or a corrupt payload), or a `pull_request.body`
// that is neither a string nor `null` REFUSES rather than passing — treating an unreadable input
// as clean is the vacuous-pass family this repo has already paid for repeatedly.
//
// Usage (CI): node --import tsx scripts/acceptance-author-gate.mjs
//   (reads $GITHUB_EVENT_PATH, set automatically by GitHub Actions on every `pull_request` run)
// Usage (local/test): node --import tsx scripts/acceptance-author-gate.mjs --event-path <path>
//
// Exit 0 ⇒ the body (or the trailer, or the bot exemption) is judgeable. Exit 1 ⇒ refused, with
// the defect and message (from `acceptanceAuthorTimeCheck`/`acceptanceBlockDiagnostics`, verbatim
// — design item (ii), W1-T1060) printed to stderr.

import { appendFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { isMainModule } from "./lib/argv.mjs";
import {
  acceptanceAuthorTimeCheck,
  MOVER_BRANCH_PREFIX,
  SCOPE_EXEMPT_GENERATED_ARTIFACTS,
  acceptanceBlockDiagnostics,
  BODY_GUARD_UNBACKED,
  extractTaskTrailerId,
  explainGrepProofRefusal,
  explainUnitTestProofRefusal,
  filingSelfCreditCheck,
  markUnbackedBodyGuards,
  parseAcceptanceBlock,
  bodyProofSetDivergence,
  parseWhitelistedProof,
  resolvePlanCriteriaAtHead,
  resolveProofTestPath,
  resolveTestPath,
  UNFILED_RUN_SENTINEL,
  verifyMoverRemovalPublic,
  wrappedGrepPattern,
} from "../src/lib/review.ts";
import { rule15SplitViolation } from "../src/lib/ci-parity.ts";
import { loadPlan, loadPlanAtRef } from "../src/lib/plan.ts";
import { isInPlanScope } from "../src/lib/plan-scope.ts";
import { lintTask } from "../src/lib/task-linter.ts";
import { taskIdFromRunBranch } from "../src/lib/status.ts";
import { execFileSync } from "node:child_process";
import { REPO_ROOT } from "./lib/repo-root.mjs";

/**
 * Bot authors exempt from this gate — see the module comment's "THE ONE EXEMPTION" section.
 * Narrow and explicit (not every `*[bot]` login): the measured population names only
 * `dependabot[bot]`, and the dep-review lane's own skip check (src/run-task.ts's `armAutoMerge`)
 * is scoped just as narrowly, by head ref rather than login — widening this set is a deliberate,
 * separately-measured change, not a default.
 */
export const EXEMPT_BOT_LOGINS = new Set(["dependabot[bot]"]);

/**
 * Read a `pull_request` event payload from disk and pull out exactly what this gate needs: the PR
 * body and the author's login. Never throws — an unreadable/malformed/wrong-shaped payload comes
 * back as `{ readable: false, reason }` so the caller can REFUSE rather than treat "I don't know"
 * as clean.
 * @param {string} eventPath
 */
export function readEventPayload(eventPath) {
  let raw;
  try {
    raw = readFileSync(eventPath, "utf8");
  } catch (err) {
    return { readable: false, reason: `cannot read event payload at ${eventPath}: ${err.message}` };
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return { readable: false, reason: `event payload at ${eventPath} is not valid JSON: ${err.message}` };
  }
  const pr = json && typeof json === "object" ? json.pull_request : undefined;
  if (pr === undefined || pr === null || typeof pr !== "object") {
    return {
      readable: false,
      reason: `event payload at ${eventPath} has no "pull_request" object — not a pull_request event, or a corrupt payload`,
    };
  }
  if (typeof pr.body !== "string" && pr.body !== null && pr.body !== undefined) {
    return {
      readable: false,
      reason: `event payload's pull_request.body at ${eventPath} is neither a string nor null (got ${typeof pr.body})`,
    };
  }
  const authorLogin = typeof pr.user?.login === "string" ? pr.user.login : undefined;
  // W1-T3231: the two shas the self-credit check needs. OPTIONAL by design — a payload without
  // them (an older event shape, a hand-built fixture) leaves that check unable to see the diff,
  // which it treats as "nothing to refuse". Their absence never makes the payload unreadable,
  // because the checks this gate already runs do not need them.
  const baseSha = typeof pr.base?.sha === "string" ? pr.base.sha : undefined;
  const headSha = typeof pr.head?.sha === "string" ? pr.head.sha : undefined;
  const headRefName = typeof pr.head?.ref === "string" ? pr.head.ref : undefined;
  return { readable: true, body: typeof pr.body === "string" ? pr.body : "", authorLogin, baseSha, headSha, headRefName };
}

/** Use the checked-out PR merge commit only when its second parent is this event's head. */
export function resolveEffectiveBaseSha({ baseSha, headSha, root = REPO_ROOT, git } = {}) {
  if (!baseSha || !headSha) return baseSha;
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }));
  try {
    const parents = String(run(["rev-parse", "HEAD^1", "HEAD^2"])).trim().split(/\s+/);
    if (parents.length === 2 && /^[0-9a-f]{40}$/i.test(parents[0]) && parents[1] === headSha) {
      return parents[0];
    }
  } catch {
    // A head checkout, shallow history, or unavailable git keeps the payload base.
  }
  return baseSha;
}

/**
 * W1-T3231 — the task ids whose PLAN RECORD this diff INTRODUCES.
 *
 * A shard file ADDED under `plan/tasks.d/` between the two shas, read for the `- id:` lines it
 * declares. Same line-scan surface as {@link declaredPlanTaskIds}, and for the same reason: this
 * must answer on a tree it may not be able to parse.
 *
 * NO API CALL, which is the property W1-T1060 built this gate for — `base.sha` and `head.sha` ride
 * in the event payload the gate already reads, and the rest is local git. The job's checkout needs
 * `fetch-depth: 0` for those shas to be present; without it the `git diff` fails and this returns
 * `[]`.
 *
 * FAILS OPEN, ALWAYS. Missing shas, a shallow clone, a git that errors, a shard that reads back
 * empty — every one returns `[]`, which the caller reads as "this diff introduces no task record".
 * A gate that refuses when it cannot see is the vacuous-refusal mirror of the vacuous pass, and
 * this one runs on every PR.
 *
 * KNOWN LIMITATION: a task filed by appending to the `plan/tasks.yaml` MONOLITH is a MODIFICATION,
 * not an addition, and is not seen here. Every filing in the measured session used a shard, and
 * `rule15-filing` pushes filings toward shards; widening to an id-set delta over the monolith is a
 * separate, larger change.
 *
 * @param {{ baseSha?: string, headSha?: string, root?: string, git?: (args: string[]) => string }} opts
 * @returns {string[]}
 */
export function introducedShardTaskIds({ baseSha, headSha, root = REPO_ROOT, git } = {}) {
  if (!baseSha || !headSha) return [];
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  let nameStatus;
  try {
    nameStatus = run(["diff", "--name-status", "--diff-filter=A", `${baseSha}...${headSha}`, "--", "plan/tasks.d"]);
  } catch {
    return []; // shallow clone, unknown sha, no git — fail OPEN
  }
  const ids = [];
  for (const line of String(nameStatus).split("\n")) {
    const path = line.trim().split(/\s+/).slice(1).join(" ");
    if (!path.endsWith(".yaml")) continue;
    let text;
    try {
      text = run(["show", `${headSha}:${path}`]);
    } catch {
      continue; // one unreadable shard costs that shard, never the whole read
    }
    for (const m of String(text).matchAll(/^\s*- id:\s*([A-Za-z0-9-]+)\s*$/gm)) ids.push(m[1]);
  }
  return ids;
}

/**
 * Changed paths (only deletions when requested) in the pull request's merge-base range, or `undefined` when local git cannot
 * supply that evidence. An empty set is also non-evidence: it must not manufacture a refusal.
 * @param {{ baseSha?: string, headSha?: string, root?: string, git?: (args: string[]) => string, deletionsOnly?: boolean }} opts
 * @returns {string[] | undefined}
 */
export function changedPathsAtRange({ baseSha, headSha, root = REPO_ROOT, git, deletionsOnly = false } = {}) {
  if (!baseSha || !headSha) return undefined;
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  const args = ["diff", "--name-only", "-z", "--no-renames"];
  if (deletionsOnly) args.push("--diff-filter=D");
  try {
    const output = run([...args, `${baseSha}...${headSha}`]);
    return [...new Set(String(output).split("\0").filter(Boolean))];
  } catch {
    return undefined;
  }
}

/**
 * W1-T14195 — the PUBLIC inputs of a mover removal, read from local git: the commit messages beyond the merge base, the
 * merge-base-to-head name-status entries, and the blob the merge base holds at a path. Any unreadable read leaves its
 * field `undefined`/empty so the verifier refuses by name rather than passing on absent evidence. NO API CALL.
 * @param {{ baseSha?: string, headSha?: string, root?: string, git?: (args: string[]) => string }} opts
 * @returns {{ message: string, entries: { status: string, path: string }[] | undefined, baseBlobAt: (path: string) => string | undefined } | undefined}
 */
export function moverPublicAtRange({ baseSha, headSha, root = REPO_ROOT, git } = {}) {
  if (!baseSha || !headSha) return undefined;
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }));
  const attempt = (args) => {
    try {
      return String(run(args));
    } catch {
      return undefined;
    }
  };
  const log = attempt(["log", "-z", "--format=%B", `${baseSha}..${headSha}`]);
  const status = attempt(["diff", "--name-status", "-z", "--no-renames", `${baseSha}...${headSha}`]);
  const mergeBase = attempt(["merge-base", baseSha, headSha])?.trim();
  const fields = status === undefined ? undefined : status.split("\0").filter(Boolean);
  /** @type {{ status: string, path: string }[] | undefined} */
  let entries;
  if (fields !== undefined && fields.length % 2 === 0) {
    entries = [];
    for (let index = 0; index < fields.length; index += 2) entries.push({ status: fields[index], path: fields[index + 1] });
  }
  return {
    message: log === undefined ? "" : log.split("\0").join("\n"),
    entries,
    baseBlobAt: (path) => (mergeBase ? attempt(["rev-parse", "--verify", `${mergeBase}:${path}`])?.trim() : undefined),
  };
}

/**
 * Standing rule 15's shared author-time verdict for the pull request's merge-base diff.
 *
 * The pre-push hook and `rmd preflight` already call `rule15SplitViolation`; this required,
 * event-driven check must use that same predicate so a worker cannot reach semantic review with a
 * known mixed criterion-and-implementation diff merely because its local hook was unavailable.
 *
 * Missing SHAs or an unreadable local range preserve the gate's prior behaviour (`undefined`),
 * rather than manufacturing a refusal from absent evidence. The workflow checks out full history,
 * so a normal pull_request event supplies both SHAs and the diff without a GitHub API call.
 *
 * @param {{ baseSha?: string, headSha?: string, root?: string, git?: (args: string[]) => string }} opts
 * @returns {import("../src/lib/ci-parity.ts").Rule15SplitVerdict | undefined}
 */
export function rule15SplitAtRange({ baseSha, headSha, root = REPO_ROOT, git } = {}) {
  if (!baseSha || !headSha) return undefined;
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  try {
    return rule15SplitViolation(String(run(["diff", "--no-ext-diff", `${baseSha}...${headSha}`])));
  } catch {
    return undefined;
  }
}

/** A task trailer found in one commit reachable from a pull request head. */
export function commitTaskTrailersAtRange({ baseSha, headSha, root = REPO_ROOT, git } = {}) {
  if (!baseSha || !headSha) return undefined;
  const run =
    git ??
    ((args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
  let output;
  try {
    // Commit messages cannot contain NUL, so this is a structural record format rather than a
    // line-oriented parse of third-party text. `-z` supplies the record separator; without it,
    // git inserts a newline between formatted commits and shifts the next record's sha into the
    // preceding body field. `%B` deliberately sees trailers on FOLLOW-UP commits, not only the
    // pull request body or its tip commit (W1-T3414).
    // Two dots deliberately select only commits reachable from the PR head and not its base.
    // Triple-dot would also scan base-only commits after a branch fell behind main, turning an
    // unrelated main trailer into a refusal on this PR.
    output = run(["log", "-z", "--format=%H%x00%s%x00%B", `${baseSha}..${headSha}`]);
  } catch {
    return undefined;
  }
  const fields = String(output).split("\0");
  const trailers = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const [sha, subject, body] = fields.slice(index, index + 3);
    if (!sha) continue;
    const seen = new Set();
    for (const match of body.matchAll(/^Remudero-Task:[ \t]*([A-Za-z0-9-]+)[ \t]*$/gm)) {
      const taskId = match[1];
      if (seen.has(taskId)) continue;
      seen.add(taskId);
      trailers.push({ sha, subject, taskId });
    }
  }
  return trailers;
}

export { REPO_ROOT };

/**
 * Every task id the plan DECLARES, across `plan/tasks.yaml` and every `plan/tasks.d/*.yaml` shard.
 *
 * FAILS OPEN, AND THAT IS THE WHOLE CONTRACT. `undefined` means "this gate could not read the
 * plan", which is different from an empty set: an empty set resolves NOTHING and would make the
 * gate start refusing every trailer-bearing body it accepts today. Any read failure — a missing
 * directory, an unreadable file, a torn shard — returns `undefined` and the caller passes NO
 * resolver, which is `acceptanceAuthorTimeCheck`'s documented today-behaviour-byte-for-byte path.
 *
 * A LINE SCAN, NOT `loadPlan`. This gate must answer "does the plan declare this id" on a tree it
 * may not be able to parse; `loadPlan` refuses a plan with a duplicate id outright, and a gate
 * that inherits that refusal would go red on a defect that has nothing to do with the body it is
 * judging. The `- id:` line is the same surface `rmd next-task-id` scans for the same reason.
 *
 * @param {string} root
 * @returns {Set<string> | undefined}
 */
export function declaredPlanTaskIds(root = REPO_ROOT) {
  const ids = new Set();
  try {
    const shardDir = join(root, "plan", "tasks.d");
    const files = [join(root, "plan", "tasks.yaml"), ...readdirSync(shardDir).filter((f) => f.endsWith(".yaml")).map((f) => join(shardDir, f))];
    for (const file of files) {
      for (const m of readFileSync(file, "utf8").matchAll(/^\s*- id:\s*([A-Za-z0-9-]+)\s*$/gm)) ids.add(m[1]);
    }
  } catch {
    return undefined; // unreadable plan — fail OPEN, never a set that resolves nothing
  }
  return ids.size > 0 ? ids : undefined; // a plan that declares nothing is unreadable in every sense that matters here
}

/**
 * The `trailerResolves` predicate `acceptanceAuthorTimeCheck` takes, or `undefined` when the plan
 * could not be read — omission is the signal, never a resolver that answers false for everything.
 * @param {string} root
 * @returns {((taskId: string) => boolean) | undefined}
 */
export function planTrailerResolver(root = REPO_ROOT) {
  const ids = declaredPlanTaskIds(root);
  return ids === undefined ? undefined : (taskId) => ids.has(taskId);
}

/** Only non-empty criteria from the PR's own head can replace body-authored proofs. */
export function criteriaResolveAtHead({ body, headSha, root = REPO_ROOT }) {
  if (!headSha || extractTaskTrailerId(body ?? "") === undefined) return false;
  return resolvePlanCriteriaAtHead(body, root, "plan/tasks.yaml", headSha).criteria.length > 0;
}

/**
 * Read declared task files from the checked-out plan. Unlike the trailer resolver's deliberately
 * permissive line scan, this needs the plan schema's authoritative `files:` array; a bad plan
 * supplies no structural evidence and therefore no additional refusal.
 * @param {string} root
 * @returns {((taskId: string) => readonly string[] | undefined) | undefined}
 */
export function planTaskFilesResolver(root = REPO_ROOT) {
  try {
    const plan = loadPlan(join(root, "plan", "tasks.yaml"));
    return (taskId) => plan.byId.get(taskId)?.files;
  } catch {
    return undefined;
  }
}

/** @typedef {{outcome: "found", files: readonly string[] | undefined} | {outcome: "absent" | "unreadable" | "ops-unreadable"}} CanonicalTaskScope */
/** @typedef {(taskId: string, mergeBase: string, root: string) => CanonicalTaskScope} OpsScopeReader */

const COMMIT_SHA = /^[a-f0-9]{40}$/i;

/** @param {string} root */
function scopeGit(root) {
  /** @type {import("../src/lib/plan.ts").GitBlobRunner} */
  const git = (args, input) => execFileSync("git", args, {
    cwd: root, encoding: "utf8", maxBuffer: 1 << 26, input, stdio: ["pipe", "pipe", "pipe"],
  });
  return git;
}

/**
 * The ops catalog has its own history. Use its main as of the public merge base's committer time,
 * from the checkout maintained at the configured plan destination.
 * @param {string} taskId
 * @param {string} mergeBase
 * @param {string} root
 * @param {string | undefined} [stateDir]
 * @param {import("../src/lib/ops-catalog-source.ts").OpsCatalogApi | undefined} [api]
 * @param {OpsScopeReaderModules | undefined} [modules] the catalog modules, from a caller that links them statically
 * @returns {Promise<CanonicalTaskScope>}
 */
export async function readOpsScopeAtMergeBase(taskId, mergeBase, root, stateDir, api, modules) {
  return readOpsScopeFromSharedCatalog(taskId, mergeBase, root, stateDir, api, modules ?? await loadOpsScopeReaderModules());
}

/**
 * @typedef {{
 *   instanceStateDir: typeof import("../src/lib/feedback.ts").instanceStateDir,
 *   planDestinationRepository: typeof import("../src/lib/plan-destination.ts").planDestinationRepository,
 *   findTaskInCatalogs: typeof import("../src/lib/task-lookup.ts").findTaskInCatalogs,
 *   defaultOpsCatalogApi: typeof import("../src/lib/ops-catalog-source.ts").defaultOpsCatalogApi,
 * }} OpsScopeReaderModules
 */

/**
 * The gate's own CLI runs under `node --import tsx`, whose ESM loader resolves these .ts paths at runtime. A bundled
 * caller cannot (no tsx loader), so `rmd review` passes the modules it links statically (W1-T14974:
 * src/cli/commands/review.ts's readOpsScopeForReview). Loaded on use, not at the top, so the gate's own module graph
 * is unchanged. W1-T16377: through `import()`, never a createRequire()-made `require` — a require compiles the src
 * graph a second time as CommonJS, and under coverage that plants `SF:src/lib/<define:import.meta>` (W1-T421).
 * @returns {Promise<OpsScopeReaderModules>}
 */
async function loadOpsScopeReaderModules() {
  /** @param {string} name */
  const load = (name) => import(pathToFileURL(join(REPO_ROOT, "src", "lib", `${name}.ts`)).href);
  return {
    instanceStateDir: (await load("feedback")).instanceStateDir,
    planDestinationRepository: (await load("plan-destination")).planDestinationRepository,
    findTaskInCatalogs: (await load("task-lookup")).findTaskInCatalogs,
    defaultOpsCatalogApi: (await load("ops-catalog-source")).defaultOpsCatalogApi,
  };
}

/**
 * Read scope from the same merge base as the path range. The checked-out plan
 * can recognize an identity, but its files cannot authorize the PR.
 * @param {{baseSha?: string, headSha?: string, root: string, readOpsScope: OpsScopeReader}} range
 * @returns {(taskId: string, knownAtHead: boolean) => CanonicalTaskScope}
 */
function canonicalTaskScopeResolver({ baseSha, headSha, root, readOpsScope }) {
  return (taskId, knownAtHead) => {
    if (!baseSha || !headSha || !COMMIT_SHA.test(baseSha) || !COMMIT_SHA.test(headSha)) return { outcome: "unreadable" };
    let complete = true;
    const run = scopeGit(root);
    /** @param {string[]} args @param {string} [input] */
    const git = (args, input) => {
      try {
        return run(args, input);
      } catch (error) {
        // loadPlanAtRef tolerates a failed shard listing for its other callers.
        // For scope enforcement a failed listing is missing evidence.
        complete = false;
        throw error;
      }
    };
    // With no merge base (a shallow checkout, a base sha the clone lacks) there is no scope to judge. A task the head
    // plan names keeps its unreadable refusal; any other task's record is out of reach here, so it is named as an
    // unenforced scope and passes, never silently (W1-T14974).
    const noMergeBase = () => (knownAtHead ? { outcome: "unreadable" } : { outcome: "ops-unreadable" });
    let ancestor;
    try {
      ancestor = git(["merge-base", "--all", baseSha, headSha]).trim();
    } catch {
      return noMergeBase();
    }
    if (!COMMIT_SHA.test(ancestor)) return noMergeBase();
    try {
      const task = loadPlanAtRef(root, "plan/tasks.yaml", ancestor, git).byId.get(taskId);
      if (!complete) return { outcome: "unreadable" };
      if (task !== undefined) return { outcome: "found", files: task.files };
    } catch {
      // Object lookup and plan parse failures never authorize changed paths.
      return { outcome: "unreadable" };
    }
    if (knownAtHead) return { outcome: "absent" };
    // `main` reads the ops record before the verdict and hands the settled scope here: a failed read is already
    // `unreadable` (its git and parser errors, which can carry private catalog details, never reach this point).
    const opsScope = readOpsScope(taskId, ancestor, root);
    return opsScope.outcome === "unreadable" ? { outcome: "ops-unreadable" } : opsScope;
  };
}

/**
 * @param {string} taskId
 * @param {CanonicalTaskScope} scope
 * @param {readonly string[] | undefined} changedPaths
 * @param {boolean} knownAtHead
 */
export function canonicalScopeRefusal(taskId, scope, changedPaths, knownAtHead) {
  if (scope.outcome !== "found" && !knownAtHead) return undefined;
  if (scope.outcome !== "found" || scope.files === undefined || scope.files.length === 0) {
    return {
      ok: false,
      defect: "canonical-task-scope-unreadable",
      message: `Cannot verify ${taskId}'s declared files at the merge base. Resolve the committed task scope before retrying.`,
    };
  }
  if (changedPaths === undefined || changedPaths.length === 0) {
    return {
      ok: false,
      defect: "canonical-task-diff-unreadable",
      message: `Cannot verify the complete changed-path range for ${taskId}.`,
    };
  }
  const allowed = new Set(scope.files);
  // W1-T14446: the reviewer and the push guard admit the regenerated artifacts; the one exported set is read here.
  const undeclared = changedPaths.filter(path => !allowed.has(path) && !SCOPE_EXEMPT_GENERATED_ARTIFACTS.has(path));
  if (undeclared.length === 0) return undefined;
  return {
    ok: false,
    defect: "canonical-task-scope-exceeded",
    message: `${taskId} changes paths outside its merge-base scope: ${undeclared.map(path => JSON.stringify(path)).join(", ")}. Merge a separate scope amendment before changing those paths.`,
  };
}

/**
 * W1-T3149's additional author-time refusal. It applies only when the local range proves this is
 * a plan-only diff and the trailered task itself declares implementation paths.
 * @param {{ body: string, changedPaths?: readonly string[], taskFilesForId?: (taskId: string) => readonly string[] | undefined }} input
 */
export function planOnlyImplementationTrailerRefusal({ body, changedPaths, taskFilesForId }) {
  if (changedPaths === undefined || changedPaths.length === 0 || taskFilesForId === undefined) return undefined;
  const taskId = extractTaskTrailerId(body);
  if (taskId === undefined || !changedPaths.every(isInPlanScope)) return undefined;
  let declaredFiles;
  try {
    declaredFiles = taskFilesForId(taskId);
  } catch {
    return undefined;
  }
  const nonPlanFiles = Array.isArray(declaredFiles) ? declaredFiles.filter((path) => !isInPlanScope(path)) : [];
  if (nonPlanFiles.length === 0) return undefined;
  return {
    ok: false,
    defect: "plan-only-implementation-trailer",
    message:
      `Remudero-Task: ${taskId} resolves to non-plan file(s): ${nonPlanFiles.join(", ")}. ` +
      `This pull request changes only plan-scope path(s), so it cannot implement ${taskId}. ` +
      "Remove the trailer and author this PR's own ## Acceptance block, or include the implementation changes.",
  };
}

/**
 * Read declared ACCEPTANCE CRITERIA from the checked-out plan — the proof-comparison sibling of
 * {@link planTaskFilesResolver}. Same authoritative/fail-closed contract: a bad plan (or a task
 * with no `acceptance:` of its own) supplies no structural evidence and therefore no additional
 * refusal, never a resolver that answers "nothing" for everything.
 * @param {string} root
 * @returns {((taskId: string) => readonly { claim: string, proof: string }[] | undefined) | undefined}
 */
export function planTaskAcceptanceResolver(root = REPO_ROOT) {
  try {
    const plan = loadPlan(join(root, "plan", "tasks.yaml"));
    return (taskId) => plan.byId.get(taskId)?.acceptance;
  } catch {
    return undefined;
  }
}

/**
 * W1-T3658 — DOES THIS PULL REQUEST'S OWN `## Acceptance` BLOCK NAME DIFFERENT PROOFS THAN THE
 * TASK IT CREDITS?
 *
 * CONSOLE-T12 shipped and merged carrying BOTH a `Remudero-Task:` trailer (the shape review
 * resolves criteria from) AND its own body-level `## Acceptance` block naming four proofs — unit
 * tests that did not exist. Review judged the trailer's shard; a human reading the PR read the
 * body's block; nothing compared the two, so the mismatch shipped.
 *
 * NOT A BAN ON EITHER SHAPE (the task's rationale). A body-only PR (no trailer) and a
 * trailer-only PR (no body block) are BOTH unaffected — this returns `undefined` for either, the
 * same "nothing to compare" contract every structural predicate in this file keeps.
 *
 * COMPARES THE PROOF TEXT ITSELF, NEVER A COUNT (the task's own falsifier: two proof sets of
 * equal size naming entirely different tests must still refuse). Proofs are compared as sets of
 * trimmed strings so reordering the bullets — the plan and the body need not list them in the
 * same sequence — is never mistaken for a divergence.
 *
 * FAILS OPEN on everything it cannot read: no `taskAcceptanceForId` resolver, no trailer, an id
 * the plan does not declare, or a task with no `acceptance:` of its own all return `undefined`.
 * @param {{ body: string, taskAcceptanceForId?: (taskId: string) => readonly { claim: string, proof: string }[] | undefined }} input
 */
export function trailerBodyProofDivergenceRefusal({ body, taskAcceptanceForId }) {
  if (taskAcceptanceForId === undefined) return undefined;
  const trailerId = extractTaskTrailerId(body ?? "");
  if (trailerId === undefined) return undefined;
  let declared;
  try {
    declared = taskAcceptanceForId(trailerId);
  } catch {
    return undefined;
  }
  if (!Array.isArray(declared) || declared.length === 0) return undefined;

  const bodyCriteria = parseAcceptanceBlock(body ?? "");
  if (bodyCriteria.length === 0) return undefined; // trailer-only shape — unaffected, task acceptance criterion 2

  // W1-T14913: a legacy-rendered quoted proof compares as written exactly where review and run-task read it so.
  const { onlyInBody, onlyInRecord: onlyInTask } = bodyProofSetDivergence(bodyCriteria, declared.map((c) => c.proof ?? ""));
  if (onlyInBody.length === 0 && onlyInTask.length === 0) return undefined; // identical proof sets — no divergence

  return {
    ok: false,
    defect: "trailer-body-proof-divergence",
    message:
      `Remudero-Task: ${trailerId} trailer present AND this pull request carries its own ` +
      "`## Acceptance` block, but the two name DIFFERENT proofs — review resolves criteria from " +
      `${trailerId}'s plan record, so a proof only in this PR's body is never executed, and a proof ` +
      `only in ${trailerId}'s declared acceptance is never seen by a human reading this PR's body ` +
      "(the CONSOLE-T12 shape). " +
      `Proof(s) only in this PR's own block: ${onlyInBody.length ? onlyInBody.map((p) => JSON.stringify(p)).join(", ") : "(none)"}. ` +
      `Proof(s) only in ${trailerId}'s declared acceptance: ${onlyInTask.length ? onlyInTask.map((p) => JSON.stringify(p)).join(", ") : "(none)"}. ` +
      `Remove this PR's own \`## Acceptance\` block (criteria already resolve from ${trailerId}), or make ` +
      "the two proof sets agree.",
  };
}


/**
 * W1-T16910 — THE REVIEW'S `body-guard-unbacked` REFUSAL, AT AUTHOR TIME. A body's `kind: guard` exempts its proof from
 * proof-discrimination, so review refuses one that no task record declares (W1-T14627, `markUnbackedBodyGuards`). This
 * runs that same predicate, not a copy, so the author hears the refusal before a review round is spent on it.
 *
 * `recordCriteria` absent: no task record backs this body (it is the criteria source), so no body guard is backed, as
 * review reads it with `criteriaFromBody`. Present: a body guard is backed only by a record criterion that declares
 * `kind: guard` on the same proof. Returns `undefined` when every body guard is backed or the body marks none.
 * @param {{ body: string, recordCriteria?: readonly { claim: string, proof: string, kind?: string }[] }} input
 * @returns {{ ok: false, defect: string, message: string } | undefined}
 */
export function bodyGuardUnbackedRefusal({ body, recordCriteria }) {
  const bodyCriteria = parseAcceptanceBlock(body ?? "");
  const { unbacked } = recordCriteria === undefined
    ? markUnbackedBodyGuards(bodyCriteria, bodyCriteria, true)
    : markUnbackedBodyGuards(recordCriteria, bodyCriteria, false);
  if (unbacked.length === 0) return undefined;
  const taskId = extractTaskTrailerId(body ?? "");
  const backer = recordCriteria === undefined
    ? "no task record backs this body (it names no task), so the review backs none of its guards"
    : `${taskId === undefined ? "the task record" : `${taskId}'s record`} does not declare ${unbacked.length === 1 ? "it" : "them"} a guard`;
  return {
    ok: false,
    defect: BODY_GUARD_UNBACKED,
    message:
      `the PR body marks ${unbacked.map((p) => JSON.stringify(p)).join(", ")} \`kind: guard\`, which exempts ` +
      `${unbacked.length === 1 ? "that proof" : "those proofs"} from proof-discrimination, but ${backer}; review refuses ` +
      `this as ${BODY_GUARD_UNBACKED}. Remedy: remove the body's kind line or declare the guard in the record.`,
  };
}

/**
 * W1-T3739 — RENDER a pull request's `## Acceptance` block FROM the task's own criteria, so the
 * two cannot disagree.
 *
 * `trailerBodyProofDivergenceRefusal` above refuses a body whose proofs differ from the shard's —
 * the CONSOLE-T12 shape, and it refused FIVE pull requests in one session on 2026-09-17. Every one
 * of those bodies was authored by hand beside a shard that already held the answer.
 *
 * Rendering makes the divergence UNREACHABLE rather than refused: only one of the two documents is
 * authored. The output is deliberately in the dialect {@link parseAcceptanceBlock} reads, and the
 * test for this round-trips through THAT parser rather than comparing strings — a renderer checked
 * against a hand-written expectation would drift from the parser exactly the way the bodies did.
 */
export function renderAcceptanceBlock(criteria) {
  const rows = (criteria ?? []).filter((c) => typeof c?.claim === "string" && c.claim.trim().length > 0);
  if (rows.length === 0) return "";
  return [
    "## Acceptance",
    "",
    ...rows.map((c) =>
      c.satisfied_by && !c.proof
        ? // A criterion the plan credits to an earlier merge carries no proof text at all
          // (plan.ts: "satisfied_by stands IN PLACE OF a proof"), so rendering a `proof:` line for
          // it would invent one — and `proof-discrimination` would then try to execute it.
          `- claim: ${c.claim.trim()}\n  satisfied_by: ${String(c.satisfied_by).trim()}`
        : `- claim: ${c.claim.trim()}\n  proof: ${String(c.proof ?? "").trim()}`,
    ),
    "",
  ].join("\n");
}

/**
 * W1-T3414 — a branch commit can add a trailer after the PR author deliberately opened a
 * plan-only filing without one. Squash merge preserves commit bodies, so inspect every reachable
 * branch commit before accepting the PR. This is deliberately an extension of the existing
 * author-time gate, not a second workflow or a post-merge best-effort report.
 * @param {{ trailerCommits?: readonly { sha: string, subject: string, taskId: string }[], changedPaths?: readonly string[], taskFilesForId?: (taskId: string) => readonly string[] | undefined, opsScopeForId?: (taskId: string) => CanonicalTaskScope }} input
 */
export function followupCommitImplementationTrailerRefusal({ trailerCommits, changedPaths, taskFilesForId, opsScopeForId }) {
  if (trailerCommits === undefined || changedPaths === undefined || changedPaths.length === 0 || (taskFilesForId === undefined && opsScopeForId === undefined)) return undefined;
  if (!changedPaths.every(isInPlanScope)) return undefined;
  for (const trailer of trailerCommits) {
    let declaredFiles;
    try {
      declaredFiles = taskFilesForId?.(trailer.taskId);
      if (declaredFiles === undefined && opsScopeForId !== undefined) {
        const scope = opsScopeForId(trailer.taskId);
        if (scope.outcome === "found") declaredFiles = scope.files;
      }
    } catch {
      continue;
    }
    const nonPlanFiles = Array.isArray(declaredFiles) ? declaredFiles.filter((path) => !isInPlanScope(path)) : [];
    if (nonPlanFiles.length === 0) continue;
    return {
      ok: false,
      defect: "follow-up-implementation-trailer",
      message:
        `Commit ${trailer.sha} (${trailer.subject}) carries Remudero-Task: ${trailer.taskId}, but this pull request ` +
        `changes only plan-scope path(s) and does not ship its non-plan file(s): ${nonPlanFiles.join(", ")}. ` +
        "Remove the trailer from that commit or include the implementation changes.",
    };
  }
  return undefined;
}

/** CI owns commit trailers; the standalone `edited` caller owns PR-body facts. */
export function evaluateCommitTrailerGate({ trailerCommits, changedPaths, taskFilesForId, opsScopeForId }) {
  const notes = new Set();
  const refusal = followupCommitImplementationTrailerRefusal({ trailerCommits, changedPaths, taskFilesForId,
    opsScopeForId: opsScopeForId === undefined ? undefined : (taskId) => {
      let scope;
      try { scope = opsScopeForId(taskId); }
      catch { scope = { outcome: "unreadable" }; }
      if (scope.outcome === "unreadable" || scope.outcome === "ops-unreadable") {
        notes.add(`${taskId} scope unenforced: ops record unreadable`);
      }
      return scope;
    },
  });
  if (refusal !== undefined) return refusal;
  return { ok: true, message: ["no follow-up commit trailer credits an implementation absent from this pull request", ...notes].join(". ") };
}

/**
 * W1-T16438 — THE ONE OPS RESOLVER for `evaluateCommitTrailerGate`'s `opsScopeForId`, shared by CI's
 * `--commit-trailer-only` run and the author preflight (INVARIANT one-trailer-gate). For each task id a
 * branch's trailers name that the public plan does not declare, read the CanonicalTaskScope at the public
 * merge base; the reads are asynchronous, so they finish BEFORE the synchronous gate runs, and the map's
 * lookup is what the gate consumes. An id whose read cannot be made (no merge base, a rejected read) maps to
 * `unreadable`, which the gate names as an unenforced scope — never a silent pass.
 * @param {{ trailerCommits?: Iterable<{ taskId: string }>, taskFilesForId?: (taskId: string) => readonly string[] | undefined, baseSha?: string, headSha?: string, root?: string, readOpsScope?: OpsScopeReader }} input
 * @returns {Promise<Map<string, CanonicalTaskScope>>}
 */
export async function readCommitTrailerOpsScopes({ trailerCommits, taskFilesForId, baseSha, headSha, root = REPO_ROOT, readOpsScope = readOpsScopeAtMergeBase }) {
  const scopes = new Map();
  const pending = [];
  for (const taskId of new Set([...(trailerCommits ?? [])].map(trailer => trailer.taskId))) {
    if (taskFilesForId?.(taskId) !== undefined) continue;
    scopes.set(taskId, { outcome: "unreadable" });
    try {
      const ancestor = scopeGit(root)(["merge-base", baseSha, headSha]).trim();
      if (COMMIT_SHA.test(ancestor)) {
        pending.push(Promise.resolve().then(() => readOpsScope(taskId, ancestor, root))
          .catch(() => ({ outcome: "unreadable" }))
          .then(scope => { scopes.set(taskId, scope); }));
      }
    } catch {
      // Missing range evidence leaves this commit's ops scope explicitly unenforced.
    }
  }
  await Promise.all(pending);
  return scopes;
}

/**
 * W1-T4206 — THE TASK IDENTITY SURFACES, IN THE REVIEWER'S ORDER. `resolveReviewTaskId` (run-task.ts)
 * reads the body's `Remudero-Task:` trailer first and, absent one, the task id a fleet `run-<taskId>-<epochMs>`
 * head ref carries; `reviewCommand` then synthesizes a trailer from that recovered id. This gate and
 * proof-discrimination-gate read the body alone, so a trailerless run-branch PR was judged one way by the
 * reviewer and refused another here, costing a CI round. Both gates now resolve identity through THIS function.
 * `surface` is `"trailer"`, `"head-ref"` or `undefined`; `read` names every surface consulted, for a refusal.
 * @param {{ body?: string, headRefName?: string, planOnly?: boolean }} input
 * @returns {{ taskId: string | undefined, surface: "trailer" | "head-ref" | undefined, read: string }}
 */
export function resolveTaskIdentity({ body, headRefName, planOnly = false }) {
  const trailerId = extractTaskTrailerId(body ?? "");
  if (trailerId !== undefined) return { taskId: trailerId, surface: "trailer", read: `the PR body's Remudero-Task trailer (${trailerId})` };
  const fromRef = planOnly ? undefined : taskIdFromRunBranch(headRefName);
  if (fromRef !== undefined) {
    return { taskId: fromRef, surface: "head-ref", read: `the run-shaped head ref "${headRefName}" (${fromRef}); the PR body carried no trailer` };
  }
  const refNote = planOnly
    ? "a plan-only diff recovers no identity from the head ref"
    : headRefName === undefined || headRefName === "" ? "no head ref was supplied" : `the head ref "${headRefName}" is not a run-<taskId>-<epochMs> branch`;
  return { taskId: undefined, surface: undefined, read: `the PR body (no Remudero-Task trailer) and the head ref (${refNote}); the trailer must be in the PR body` };
}

/** True only when the range's changed paths are known, non-empty and all in plan scope. */
export function isPlanOnlyDiff(changedPaths) {
  return changedPaths !== undefined && changedPaths.length > 0 && changedPaths.every(isInPlanScope);
}

/** The body the shared predicates should judge: a head-ref-recovered identity is carried as a trailer line, as the reviewer does. */
export function bodyWithRecoveredIdentity(body, identity) {
  return identity.surface === "head-ref" ? `${body ?? ""}\n\nRemudero-Task: ${identity.taskId}\n` : (body ?? "");
}

/**
 * The gate's own verdict: the bot exemption first, then Rule 15 and the three structural refusals
 * (plan-only-implementation, follow-up-commit-implementation, and W1-T3658's trailer/body proof
 * divergence), then `acceptanceAuthorTimeCheck` (no `expectedTaskId` — this job has no PR-to-task
 * binding of its own, the same general-case call shape `rmd check-acceptance` itself uses), then
 * proof shape.
 *
 * W1-T2297's OTHER HALF. The predicate has taken an optional `trailerResolves` since #2934; this
 * caller is what supplies it, so a `Remudero-Task:` trailer naming an id the plan does not declare
 * stops buying an exemption. `trailerResolves` OMITTED — which is what a caller with an unreadable
 * plan passes — leaves the verdict byte for byte what it was before this wiring.
 * `root` (W1-T3675): the checkout {@link bodyProofTargetMissing} stats a `grep:` target against —
 * real callers omit it and get {@link REPO_ROOT}; a test seeds a tmp dir instead.
 * @param {{ body: string, authorLogin?: string, headRefName?: string, moverPublic?: Omit<import("../src/lib/review.ts").MoverRemovalPublicInput, "headRefName">, trailerResolves?: (taskId: string) => boolean, criteriaFromHeadPlan?: boolean, introducedTaskIds?: string[], trailerCommits?: readonly { sha: string, subject: string, taskId: string }[], changedPaths?: readonly string[], creditedDeletedFiles?: readonly string[], taskFilesForId?: (taskId: string) => readonly string[] | undefined, taskAcceptanceForId?: (taskId: string) => readonly { claim: string, proof: string }[] | undefined, canonicalScopeForId?: (taskId: string, knownAtHead: boolean) => CanonicalTaskScope, rule15Verdict?: import("../src/lib/ci-parity.ts").Rule15SplitVerdict, root?: string }} input
 */
export function evaluateGate({ body, authorLogin, headRefName, moverPublic, trailerResolves, criteriaFromHeadPlan = false, introducedTaskIds = [], trailerCommits, changedPaths, creditedDeletedFiles, taskFilesForId, taskAcceptanceForId, canonicalScopeForId, rule15Verdict, root = REPO_ROOT }) {
  if (authorLogin !== undefined && EXEMPT_BOT_LOGINS.has(authorLogin)) {
    return {
      ok: true,
      message: `author "${authorLogin}" is exempt — the dep-review lane owns arming for these (W1-T1060 rationale (5))`,
    };
  }
  if (rule15Verdict?.refused) {
    return {
      ok: false,
      defect: "rule-15-split",
      message: rule15Verdict.reason ?? "Standing rule 15 refuses this mixed plan-and-implementation diff",
    };
  }
  // W1-T3231 runs BEFORE the acceptance check, not after: a filing PR carrying its own trailer
  // PASSES `acceptanceAuthorTimeCheck` today (the trailer arm accepts any resolvable id at face
  // value), so ordering it second would leave it unreachable on exactly the bodies it is for.
  const selfCredit = filingSelfCreditCheck(body, introducedTaskIds);
  if (!selfCredit.ok) return { ok: false, defect: "files-and-credits-the-same-task", message: selfCredit.message };
  const structuralRefusal = planOnlyImplementationTrailerRefusal({ body, changedPaths, taskFilesForId });
  if (structuralRefusal !== undefined) return structuralRefusal;
  const followupRefusal = followupCommitImplementationTrailerRefusal({ trailerCommits, changedPaths, taskFilesForId });
  if (followupRefusal !== undefined) return followupRefusal;
  const proofDivergence = trailerBodyProofDivergenceRefusal({ body, taskAcceptanceForId });
  if (proofDivergence !== undefined) return proofDivergence;
  const guardRefusal = gateBodyGuardRefusal({ body, headRefName, taskAcceptanceForId });
  if (guardRefusal !== undefined) return guardRefusal;
  // W1-T3747: reconcile only a credited implementation; filings/body-only PRs stay silent.
  const planOnly = isPlanOnlyDiff(changedPaths);
  const identity = resolveTaskIdentity({ body, headRefName, planOnly });
  const creditedTaskId = planOnly ? undefined : identity.taskId;
  if (creditedTaskId !== undefined && taskFilesForId !== undefined) {
    let declaredFiles;
    let declaredAcceptance;
    try {
      declaredFiles = taskFilesForId(creditedTaskId);
      declaredAcceptance = taskAcceptanceForId?.(creditedTaskId);
    } catch {
      declaredFiles = undefined;
      declaredAcceptance = undefined;
    }
    if (Array.isArray(declaredFiles)) {
      const violations = lintTask(
        { id: creditedTaskId, files: declaredFiles, acceptance: Array.isArray(declaredAcceptance) ? declaredAcceptance : [] },
        {
          creditedBuild: true,
          creditedDeletedFiles,
          // W1-T9860: a moved test can resolve by its unique basename.
          moduleExists: (path) => existsSync(join(root, path)) || "path" in resolveTestPath(path, { root }),
        },
      ).violations.filter((violation) => violation.check === "credited-test-path");
      if (violations.length > 0) return { ok: false, defect: "credited-test-path", message: violations.map((v) => v.message).join(" ") };
    }
  }
  // W1-T14195: the mover's REMOVE pull request carries no trailer and no Acceptance block on purpose (W1-T13680). Its
  // PUBLIC half is checked here, off the pull request alone; the OPS half needs a credential Actions does not hold, so
  // `remudero-review` runs it and this message says so. Reached only by a body with no trailer and no header, so every
  // other shape takes the path below unchanged, and a refused public half falls through to the same `no-header` refusal.
  if (moverPublic !== undefined && identity.taskId === undefined && !acceptanceBlockDiagnostics(body ?? "").headerFound) {
    const mover = verifyMoverRemovalPublic({ ...moverPublic, headRefName });
    if (mover.ok) {
      return {
        ok: true,
        message:
          `mover removal of ${mover.receipts.map((receipt) => receipt.id).join(", ")} (receipts name ${mover.receipts[0].repository}@${mover.receipts[0].commit.slice(0, 7)}): ` +
          "the public half verified here; the ops check is deferred to remudero-review",
      };
    }
  }
  const judged = bodyWithRecoveredIdentity(body, identity);
  const result = acceptanceAuthorTimeCheck(judged, trailerResolves === undefined ? {} : { trailerResolves });
  // The shared predicate still uses the lightweight ID resolver. Only the reviewer's non-empty
  // criteria at this PR head can justify skipping the body's proof-shape check.
  if (!result.ok) return { ...result, message: `${result.message} Task identity was read from ${identity.read}.` };
  const proofShape = authorTimeProofShapeRefusal(judged, result, criteriaFromHeadPlan, root);
  if (!proofShape.ok || creditedTaskId === undefined || canonicalScopeForId === undefined) return proofShape;
  const knownAtHead = trailerResolves?.(creditedTaskId) === true;
  const scope = canonicalScopeForId(creditedTaskId, knownAtHead);
  if (scope.outcome === "ops-unreadable") {
    return { ...proofShape, message: `${proofShape.message}. ${creditedTaskId} scope unenforced: ops record unreadable` };
  }
  return canonicalScopeRefusal(creditedTaskId, scope, changedPaths, knownAtHead) ?? proofShape;
}

/**
 * W1-T16910 — which record, if any, the gate judges a body's guards against. Review reads the task the trailer or a
 * run-shaped head ref names (`resolveReviewTaskId`), so: no identity, or the `unfiled` sentinel a `run-unfiled-*` head
 * carries, means the body is the criteria source; an identity whose record the head plan holds is judged against that
 * record. Any other identity (an ops trailer in Actions, which cannot read the ops catalog) is not judged here: review
 * reads that record (W1-T14627), and a guess here could refuse a guard the record declares. A resolver that throws reads
 * as one that cannot see the record. Head-ref identity is read even on a plan-only diff, so the body-only arm runs only
 * where review has no task to read either.
 * @param {{ body: string, headRefName?: string, taskAcceptanceForId?: (taskId: string) => readonly { claim: string, proof: string }[] | undefined }} input
 */
function gateBodyGuardRefusal({ body, headRefName, taskAcceptanceForId }) {
  const { taskId } = resolveTaskIdentity({ body, headRefName });
  if (taskId === undefined || taskId === UNFILED_RUN_SENTINEL) return bodyGuardUnbackedRefusal({ body });
  let recordCriteria;
  try {
    recordCriteria = taskAcceptanceForId?.(taskId);
  } catch {
    return undefined;
  }
  if (!Array.isArray(recordCriteria) || recordCriteria.length === 0) return undefined;
  return bodyGuardUnbackedRefusal({ body, recordCriteria });
}

/**
 * W1-T3675 — a `grep:` proof in the body's own `## Acceptance` block whose target is a repository
 * path that does not exist at this head (a rename, e.g. #5742/#5718) passes every check this gate
 * runs today — nothing STATS the path until `remudero-review` executes the proof a full CI round
 * later, reading as a FAILED CRITERION rather than a STALE PATH.
 *
 * Reads `whitelisted.args`'s last element — the field {@link execWhitelistedProof} itself reads —
 * off an ALREADY-PARSED `parseWhitelistedProof` result, never re-parsing proof text. A legacy
 * fenced `` `grep ...` `` proof's author-selected argv is declined: its argv need not even be a
 * path, and a target outside the repository is not this gate's business. A `unit test:` proof
 * carries no path at all (`kind !== "grep"`) and passes through untouched.
 *
 * REFUSE, DO NOT REPAIR: never guesses a renamed file's new name, only says the old one is gone.
 *
 * W1-T15278: a test is the one exception, as for every other reader (W1-T9860). An absent test/**.test.ts target
 * whose basename names exactly one test outside test/fixtures/ at the root's HEAD is the file that shipped, where
 * `rmd test-place` put it (#21209). review's own `resolveProofTestPath` (over `resolveTestPath`) decides it and fails
 * closed: no match, two matches, a non-test path or a fixture is refused as before.
 * @param {readonly { claim: string, proof: string }[]} criteria
 * @param {string} root
 */
export function bodyProofTargetMissing(criteria, root = REPO_ROOT) {
  return bodyProofTargets(criteria, root).refusal;
}

/**
 * {@link bodyProofTargetMissing}'s walk, also returning one note per target found by its basename so the gate's ok
 * message names the move.
 * @param {readonly { claim: string, proof: string }[]} criteria
 * @param {string} root
 */
function bodyProofTargets(criteria, root) {
  const notes = [];
  const defects = [];
  for (let index = 0; index < criteria.length; index++) {
    const proof = (criteria[index]?.proof ?? "").trim();
    const whitelisted = parseWhitelistedProof(proof);
    if (whitelisted === null || whitelisted.kind !== "grep" || whitelisted.authorSelectedArgv === true) continue;
    const target = whitelisted.args[whitelisted.args.length - 1];
    if (typeof target !== "string" || target.length === 0) continue;
    if (existsSync(join(root, target))) continue;
    // The reviewer's own reader (W1-T9860): its note is set only when the basename fallback found one test.
    const { note, resolution } = resolveProofTestPath(proof, root);
    if (note !== undefined) {
      notes.push(note);
      continue;
    }
    const ambiguous =
      resolution !== undefined && "unresolved" in resolution && resolution.unresolved === "ambiguous"
        ? ` Its basename names ${resolution.candidates.length} tests (${resolution.candidates.join(", ")}), so it cannot be resolved by basename.`
        : "";
    defects.push({
      criterion: index + 1,
      proof,
      defect: "grep-proof-target-missing",
      why:
          `criterion ${index + 1}'s grep proof names \`${target}\`, which does not exist at this head. ` +
          "The path is absent, not the criterion failed — it is likely stale (renamed or removed since " +
          `this body was written).${ambiguous} Point the proof at the file's current path.`,
    });
  }
  return {
    notes,
    defects,
    refusal: defects.length === 0 ? undefined : {
      ok: false,
      defect: defects[0].defect,
      defects,
      message: defects.map(({ why }) => why).join(" "),
    },
  };
}

/**
 * Refuse a body whose Acceptance bullets carry proofs review cannot execute.
 *
 * SKIPPED ENTIRELY when non-empty criteria resolve at the PR head (`criteriaFromHeadPlan`). On that arm the
 * body's block is NOT the source of truth and review never reads it, so parsing it here judged prose
 * the author wrote as explanation. MEASURED on #5687: a body carrying a valid
 * `Remudero-Task: W1-T3612` trailer — whose shard declares two proofs that both parse — was refused
 * "criterion 1 cannot execute: empty proof", because a prose section headed `## Acceptance criteria`
 * parsed to one claim with no `proof:` line. The shard was fine; the gate was reading the wrong file.
 * #5680 had already been refused the same way. The SAME reasoning skips
 * {@link bodyProofTargetMissing} below: a prose `grep:`-shaped line review never executes must
 * not be refused for a path it was never claiming to prove.
 * @param {string} body
 * @param {{ ok: true, message: string }} result
 * @param {boolean} [criteriaFromHeadPlan]
 * @param {string} [root]
 */
function authorTimeProofShapeRefusal(body, result, criteriaFromHeadPlan = false, root = REPO_ROOT) {
  if (criteriaFromHeadPlan) return result;
  const criteria = parseAcceptanceBlock(body);
  const targets = bodyProofTargets(criteria, root);
  if (targets.notes.length > 0) result = { ...result, message: `${result.message} (${targets.notes.join("; ")})` };
  const defects = [...targets.defects];
  criteria.forEach((criterion, index) => {
    const proof = criterion.proof ?? "";
    const criterionNumber = index + 1;
    const wrapped = wrappedGrepPattern(proof);
    if (wrapped !== undefined) {
      defects.push({
        criterion: criterionNumber, proof, defect: "proof-shape",
        why: `criterion ${criterionNumber} wraps its grep pattern in ${wrapped.delimiter}; ` +
          `use: grep: ${wrapped.bare} in <path>`,
      });
    }
    if (parseWhitelistedProof(proof) === null) {
      defects.push({
        criterion: criterionNumber, proof, defect: "proof-shape",
        why: `criterion ${criterionNumber} cannot execute: ${proofShapeReason(proof)}`,
      });
    }
  });
  if (defects.length === 0) return result;
  return {
    ok: false,
    defect: defects[0].defect,
    defects,
    message: targets.defects.length === defects.length
      ? defects.map(({ why }) => why).join(" ")
      : `${result.message}. ${defects.map(({ why }) => why).join("; ")}.`,
  };
}

function proofShapeReason(proof) {
  const trimmed = proof.trim();
  return (
    explainGrepProofRefusal(trimmed) ??
    explainUnitTestProofRefusal(trimmed) ??
    (trimmed.length === 0
      ? "empty proof"
      : `no runnable dialect prefix (\`grep:\` or \`unit test:\`) in proof \`${trimmed}\``)
  );
}

/**
 * Resolve the event-payload path from the flag, falling back to the environment.
 *
 * EXTRACTED AND PURE so its refusal arm is reachable from a test. Inline in `main` it ran only when
 * the script was invoked as a process, so `diff-coverage` blocked the PR naming exactly those
 * lines — the same extraction-and-injection remedy used elsewhere in this repo rather than an
 * exemption comment, which the script's own guidance says "blocks the PR harder, not softer".
 */
export function resolveEventPath(flagValue, env = process.env) {
  const eventPath = flagValue ?? env.GITHUB_EVENT_PATH;
  return eventPath
    ? { ok: true, eventPath }
    : {
        ok: false,
        message:
          "acceptance-author-gate: REFUSED — no event payload path (pass --event-path or set GITHUB_EVENT_PATH)",
      };
}

function reportRefusal(defect, message, defects) {
  if (!process.env.GITHUB_ACTIONS) return;
  const escapeCommand = (value) => String(value).replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
  const annotation = defects === undefined ? message : defects.map(({ criterion, proof, defect: name, why }) =>
    `criterion ${criterion}: ${proof} (${name}) — ${why}`).join("\n");
  process.stdout.write(`::error title=acceptance-author-gate (${escapeCommand(defect)})::${escapeCommand(annotation)}\n`);
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const cell = (value) => String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll("|", "&#124;").replaceAll("`", "&#96;").replace(/\r\n|\r|\n/g, "<br>");
  const rows = (defects ?? [{ criterion: "—", proof: "—", why: message }])
    .map(({ criterion, proof, why }) => `| ${cell(criterion)} | ${cell(proof)} | ${cell(why)} |`);
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `\n## acceptance-author-gate (${cell(defect)})\n\n| Criterion | Proof | Why |\n| --- | --- | --- |\n${rows.join("\n")}\n\n${cell(message)}\n`);
  } catch (error) {
    console.error(`acceptance-author-gate: could not write step summary: ${error.message}`);
  }
}

/** @param {string[]} argv @param {{ root?: string, readOpsScope?: OpsScopeReader }} [options] */
export function main(argv, { root = REPO_ROOT, readOpsScope = readOpsScopeAtMergeBase } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: { "event-path": { type: "string" }, "commit-trailer-only": { type: "boolean" } },
  });
  const resolved = resolveEventPath(values["event-path"]);
  if (!resolved.ok) {
    console.error(resolved.message);
    process.exitCode = 1;
    reportRefusal("event-path-missing", resolved.message);
    return;
  }
  const eventPath = resolved.eventPath;

  const payload = readEventPayload(eventPath);
  if (!payload.readable) {
    const message = `acceptance-author-gate: REFUSED — unreadable event payload: ${payload.reason}`;
    console.error(message);
    process.exitCode = 1;
    reportRefusal("event-payload-unreadable", message);
    return;
  }

  const effectiveBaseSha = resolveEffectiveBaseSha({ baseSha: payload.baseSha, headSha: payload.headSha, root });
  const trailerCommits = commitTaskTrailersAtRange({ baseSha: effectiveBaseSha, headSha: payload.headSha, root });
  const changedPaths = changedPathsAtRange({ baseSha: effectiveBaseSha, headSha: payload.headSha, root });
  const planOnly = isPlanOnlyDiff(changedPaths);
  const identity = resolveTaskIdentity({ body: payload.body, headRefName: payload.headRefName, planOnly });
  const trailerResolves = planTrailerResolver(root);
  const taskFilesForId = planTaskFilesResolver(root);
  const commitOpsScopes = new Map();
  let mergeBaseOpsScope;
  let pendingOpsScope;
  if (!values["commit-trailer-only"] && identity.taskId !== undefined && trailerResolves?.(identity.taskId) !== true) {
    try {
      const ancestor = scopeGit(root)(["merge-base", effectiveBaseSha, payload.headSha]).trim();
      if (COMMIT_SHA.test(ancestor) && !loadPlanAtRef(root, "plan/tasks.yaml", ancestor, scopeGit(root)).byId.has(identity.taskId)) {
        pendingOpsScope = Promise.resolve().then(() => readOpsScope(identity.taskId, ancestor, root))
          .catch(() => ({ outcome: "unreadable" }));
      }
    } catch {
      mergeBaseOpsScope = { outcome: "unreadable" };
    }
  }
  // Stay synchronous (as before) when every trailer names a public-plan task: no ops read is then needed.
  if (values["commit-trailer-only"] && planOnly && (trailerCommits ?? []).some(trailer => taskFilesForId?.(trailer.taskId) === undefined)) {
    pendingOpsScope = readCommitTrailerOpsScopes({ trailerCommits, taskFilesForId, baseSha: effectiveBaseSha, headSha: payload.headSha, root, readOpsScope })
      .then(scopes => { for (const [taskId, scope] of scopes) commitOpsScopes.set(taskId, scope); });
  }
  const runGate = () => {
    const result = values["commit-trailer-only"]
      ? evaluateCommitTrailerGate({ trailerCommits, changedPaths, taskFilesForId,
        opsScopeForId: taskId => commitOpsScopes.get(taskId) ?? { outcome: "unreadable" } })
      : evaluateGate({
        body: payload.body,
        authorLogin: payload.authorLogin,
        headRefName: payload.headRefName,
        // Read only for a mover-shaped head ref, so no other pull request pays for (or is changed by) the extra git reads.
        moverPublic: String(payload.headRefName ?? "").startsWith(MOVER_BRANCH_PREFIX)
          ? moverPublicAtRange({ baseSha: effectiveBaseSha, headSha: payload.headSha, root }) : undefined,
        trailerResolves,
        criteriaFromHeadPlan: criteriaResolveAtHead({
          body: bodyWithRecoveredIdentity(payload.body, resolveTaskIdentity({ body: payload.body, headRefName: payload.headRefName, planOnly: isPlanOnlyDiff(changedPaths) })),
          headSha: payload.headSha,
          root,
        }),
        introducedTaskIds: introducedShardTaskIds({ baseSha: effectiveBaseSha, headSha: payload.headSha, root }),
        trailerCommits,
        changedPaths,
        creditedDeletedFiles: changedPathsAtRange({ baseSha: effectiveBaseSha, headSha: payload.headSha, root, deletionsOnly: true }),
        taskFilesForId,
        taskAcceptanceForId: planTaskAcceptanceResolver(root),
        canonicalScopeForId: canonicalTaskScopeResolver({ baseSha: effectiveBaseSha, headSha: payload.headSha, root,
          readOpsScope: () => mergeBaseOpsScope ?? { outcome: "unreadable" } }),
        rule15Verdict: rule15SplitAtRange({ baseSha: effectiveBaseSha, headSha: payload.headSha, root }),
        root,
      });
    if (!result.ok) {
      console.error(`acceptance-author-gate: REFUSED (${result.defect}) — ${result.message}`);
      process.exitCode = 1;
      reportRefusal(result.defect, result.message, result.defects);
      return;
    }

    console.log(`acceptance-author-gate: OK — ${result.message}`);
    process.exitCode = 0;
  };
  if (pendingOpsScope) {
    // Preserve the historical synchronous result for callers that do not await `main`. The CLI
    // entry point does await it, so an ops record found by the shared reader can still refuse.
    process.exitCode = 0;
    return pendingOpsScope.then(scope => {
      mergeBaseOpsScope = scope;
      runGate();
    });
  }
  runGate();
}

// Only run when executed directly (`node scripts/acceptance-author-gate.mjs ...`), never on import.
// No top-level await: CommonJS importers (src/run-task.ts through tsx's require) cannot load an
// async module. The pending ops lookup keeps the process alive until its verdict sets exitCode.
if (isMainModule(import.meta.url)) {
  // A rejected lookup or verdict is an unhandled rejection: the process exits 1, as a thrown synchronous gate did.
  main(process.argv.slice(2));
}

/** @param {string} taskId @param {string} mergeBase @param {string} root @param {string | undefined} stateDir
 * @param {import("../src/lib/ops-catalog-source.ts").OpsCatalogApi | undefined} api
 * @param {OpsScopeReaderModules} modules */
async function readOpsScopeFromSharedCatalog(taskId, mergeBase, root, stateDir, api, modules) {
  const { instanceStateDir, planDestinationRepository, findTaskInCatalogs, defaultOpsCatalogApi } = modules;
  if (!COMMIT_SHA.test(mergeBase)) return { outcome: "unreadable" };
  const mergeBaseTime = scopeGit(root)(["show", "-s", "--format=%cI", mergeBase]).trim();
  if (!/^\d{4}-\d\d-\d\dT/.test(mergeBaseTime)) return { outcome: "unreadable" };
  const resolvedStateDir = stateDir ?? instanceStateDir();
  const destination = planDestinationRepository(resolvedStateDir);
  // Without a configured destination there is no verified ops snapshot from which to establish
  // absence. The caller must name the unenforced scope rather than silently treating it as absent.
  if (destination.outcome === "off") return { outcome: "unreadable" };
  if (destination.outcome !== "named") return { outcome: "unreadable" };
  const rawApi = api ?? defaultOpsCatalogApi();
  let defaultBranch;
  let historicalCommit;
  const historicalApi = async (path) => {
    if (path === `repos/${destination.owner}/${destination.repo}`) {
      const repository = await rawApi(path);
      defaultBranch = repository?.default_branch;
      return repository;
    }
    const refPrefix = `repos/${destination.owner}/${destination.repo}/git/ref/heads/`;
    if (typeof defaultBranch === "string" && path.startsWith(refPrefix)) {
      if (historicalCommit === undefined) {
        const params = new URLSearchParams({ sha: defaultBranch, until: mergeBaseTime, per_page: "1" });
        const commits = await rawApi(`repos/${destination.owner}/${destination.repo}/commits?${params}`);
        historicalCommit = Array.isArray(commits) && COMMIT_SHA.test(commits[0]?.sha) ? commits[0].sha : null;
      }
      if (historicalCommit === null) throw new Error("ops history unavailable at public merge base");
      return { object: { type: "commit", sha: historicalCommit } };
    }
    return rawApi(path);
  };
  // W1-T16868: keep the read's verified blobs in the instance's ops blob store, as the default read does, so a review
  // fetches only the blobs that store lacks. Blobs only: this read's historical commit never prunes that store, never
  // becomes its last good record, and a refused read is never answered from current main's last good snapshot.
  const lookup = await findTaskInCatalogs(taskId, {
    byId: new Map(), stateDir: resolvedStateDir, api: historicalApi,
    opsRead: { stateDir: resolvedStateDir, blobsOnly: true },
  });
  if (lookup.outcome === "absent") return { outcome: "absent" };
  if (lookup.outcome !== "found" || lookup.catalog !== "ops") return { outcome: "unreadable" };
  return { outcome: "found", files: lookup.task.files };
}
