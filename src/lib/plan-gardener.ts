import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import { systemClock } from "./clock.js";
import { landingIdentity, landTaskFilesAsync, type LandingIdentity, type LandTaskFilesOpts,
  type TaskFileInput, type TaskFileRefusal, type TaskFilesLandingResult } from "./feedback-landing.js";
import type { GardenAction, GardenCheckout, GardenerDeps, GardenSpec } from "./gardener.js";
import { bestNearDuplicate } from "./knowledge-dedup.js";
import { listedLedgerFiles, openLedgerUnion, realLedgerFs } from "./ledger-union.js";
import { readOpsCatalogSnapshotAsync, type OpsCatalogApi } from "./ops-catalog-source.js";
import { OwnerRepoUnresolvableError, resolveOwnerRepoAt } from "./owner-repo.js";
import { loadPlan, loadPlanAtRefAsync, readBlobsAtRefAsync, type MergedResolver, type Plan, type RetirementReason, type Task } from "./plan.js";
import { heldRebuildOf } from "./parked-pr-remedy.js";
import { planDestinationRepository, type PlanDestinationRepository } from "./plan-destination.js";
import { planPrPreflightAtCommitAsync, type PlanPrPreflightInput } from "./plan-pr-emitter.js";
import { preflightOnUnmovedRecords } from "./plan-reconcile-batch.js";
import { planStateAgreement, type PlanStateAgreement } from "./plan-state-agreement.js";
import { planTextTaskIds } from "./plan-text-scan.js";
import { movedFunctions, type MovedFunction } from "./pinning-tests.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { isInFlightCatalogMove, loadCreditStore } from "./status.js";
import { lintTask } from "./task-linter.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * lib/plan-gardener.ts (W1-T4111) — the plan queue tends itself.
 *
 * The queue only grew: filing-time dedup stops a NEW duplicate, but duplicates already filed stay
 * queued forever, and a task whose work already shipped or whose dependency was retired waits
 * for a person to notice. Each pass proposes ONE class of change as ONE pull request:
 *   - MERGE: a queued task whose title matches an older queued task exactly (numbers and case
 *     aside) and that declares the same files is withdrawn in favour of the older one.
 *   - RETIRE: reconcile shipped work as done with its landing commit (W1-T4861), or retire work
 *     that depends on an abandoned task.
 *   - REPOINT (W1-T20473): add the file that now holds a function the design names, when the declared file only forwards it.
 * All are judgement calls and `review` classes (gardener.ts): each is judged
 * by whether its PR merges. The PR opens ready for review — never a draft — and flows through the
 * fleet's review and auto-merge like every other PR; closing it is how a person declines it.
 *
 * REPRIORITIZE belongs to the backlog gardener (W1-T4941), which places unprioritized work in
 * coarse bands. W1-T5112 orders within those bands by per-class measured value when available.
 */

export type PlanGardenClass = "merge" | "retire" | "repoint";
export const PLAN_GARDEN_CLASSES: readonly PlanGardenClass[] = ["merge", "retire", "repoint"];

export interface PlanGardenAction extends GardenAction<PlanGardenClass> {
  /** For a merge: the older task it is folded into. */
  into?: string;
  /** What a merge or a retirement writes; a repoint has none. */
  retirement?: RetirementReason;
  /** W1-T20473: the paths a repoint adds to `files:`. */
  addFiles?: string[];
  landingCommit?: string;
  /** W1-T16794: for a withdrawal whose work merged as its held rebuild: that rebuild, named in the marker. */
  rebuiltAs?: string;
  /** W1-T16794: written as `superseded_by:`; set only when the target and the task named share a catalog (W1-T14864). */
  supersededBy?: string;
}

/** W1-T14642: the ops catalog as one read left it, at one pinned commit. */
export interface PlanOpsCatalog {
  /** The ops main commit every record's bytes below were read at: the landing's unmoved-records guard is judged against it. */
  pin: string;
  tasks: Task[];
  /** Task id → the record's path in the ops repository, for tasks that sit alone in their own shard. */
  shards: Map<string, string>;
  /** Record path → the bytes read at the pin, which an ops edit is made on. */
  sources: Map<string, string>;
  /** Record path → the catalog binding’s blob at the same pin as the source bytes. */
  blobs?: ReadonlyMap<string, string>;
  /** W1-T16794: the ops repository's name, as an ops-repo task's `repo:` names it. */
  repo?: string;
  /** W1-T16794: task id → the newest commit reachable from the pin that carries its Remudero-Task trailer and changes a
   *  path outside plan/; absent when the history was not read. */
  landed?: ReadonlyMap<string, string>;
  /** W1-T20260: ids whose move from the public catalog is under way. `tasks` leaves them out, so each is read once, as its public copy. */
  moving?: ReadonlySet<string>;
}

/** W1-T14642: what reading the ops catalog answered. `off`: none is configured, so the public plan is the whole
 *  plan. `unavailable`: one is configured and could not be read now, so what it holds is unknown, never absent. */
export type PlanOpsRead = { outcome: "off" } | { outcome: "unavailable"; reason: string } | ({ outcome: "ok" } & PlanOpsCatalog);

/** W1-T14642: the plan gardener's two ops seams: the catalog read, and the ops plan landing an ops edit goes through. */
export interface PlanGardenOps {
  read: () => PlanOpsRead | Promise<PlanOpsRead>;
  /** Starts a landing of edited records, read at `pin`, in the ops repository; the production landing is awaited by its owner. */
  land: (inputs: readonly TaskFileInput[], pin: string) => void;
  /** Every id `refs/rmd-id/` holds, so a reserved, unfiled id is not called unknown; undefined when it cannot be read. */
  reservedIds?: () => Promise<ReadonlySet<string> | undefined>;
  /** W1-T20473: every id that a live dispatch claim or a build branch on origin holds. Throws when origin cannot be read. */
  claimedIds?: () => Promise<ReadonlySet<string>>;
  /** W1-T15406: the branch `land` files from, so a new record's id is reserved against it; undefined with no destination. */
  landingBranch?: () => string | undefined;
}

export interface PlanInventory {
  /** Queued, unretired, uncredited tasks, in plan order: the public catalog's, then the ops catalog's. */
  open: Task[];
  all: Task[];
  /** Task id → repo-relative shard path, for tasks that live in their own shard. */
  shards: Map<string, string>;
  /** W1-T14642: the ops catalog, when one was read. Its tasks are in `open` and `all` too. */
  ops?: PlanOpsCatalog;
  /** W1-T14642: every id a catalog holds or `refs/rmd-id/` reserves; absent when a configured ops catalog was unreadable, so no id can be called unknown. */
  known?: ReadonlySet<string>;
  /** W1-T20473: the moved code that waiting designs name, and the ids a live claim or a build branch holds. Absent when it
   *  was not read; `unreadable` says why a read failed. Nothing is repointed then. */
  moved?: { functions: MovedFunction[]; claimed: ReadonlySet<string> } | { unreadable: string };
}

/** W1-T14642: the orphaned holds: blocked tasks, in either catalog, with no `retirement:` and no `needs_input:` question
 *  to wait on. Nothing releases or retires them, so they are flagged on the scorecard and never edited. */
export function orphanedHolds(inv: Pick<PlanInventory, "all">): string[] {
  return inv.all.filter((t) => t.status === "blocked" && !t.retirement && t.needs_input === undefined).map((t) => t.id);
}

/** W1-T16305: classification only; quiet age never supplies retirement evidence. */
export function quietOpenState(
  task: Task,
  facts: {
    ageDays: number;
    /** Credited merge from the credit projection, never the task's decorative status. */
    merged: boolean;
    /** Files or acceptance amended since filing. */
    rescoped: boolean;
    /** A recorded recon finding. */
    findingRecorded: boolean;
  },
  quietAgeDays: number,
): "quiet-open" | "merged" | "rescoped" | "finding-recorded" | "retired" | "active" {
  if (facts.merged) return "merged";
  if (facts.rescoped) return "rescoped";
  if (facts.findingRecorded) return "finding-recorded";
  if (task.retirement) return "retired";
  const testOnly = task.type === "implement" && (task.files?.length ?? 0) > 0
    && task.files!.every((path) => path.startsWith("test/"));
  const investigation = task.type === "recon" || task.type === "diagnose";
  return task.status === "queued" && facts.ageDays > quietAgeDays && (testOnly || investigation)
    ? "quiet-open" : "active";
}

/** Title similarity at which two queued tasks are one task. Exact, because templated titles for
 *  different subjects (one ci-learning lesson per gate) score 0.8 against each other. */
export const DUPLICATE_TITLE_SIMILARITY = 1;

const TRAILER_RE = /^Remudero-Task:[ \t]+([A-Za-z0-9][A-Za-z0-9-]*)[ \t]*$/gm;
const TRAILER_LOG_MAX_BUFFER = 32 * 1024 * 1024;
const TRAILER_LOG_ARGS = ["log", "--format=%B", "--grep=^Remudero-Task:"];

function trailerTaskIds(log: string): Set<string> {
  return new Set([...log.matchAll(TRAILER_RE)].map((match) => match[1]!));
}

/** A merge may reach main before the daemon refreshes merge-credit.json. A trailer in reachable
 * main history is a reason to HOLD a retirement proposal, not to grant build credit: the durable
 * credit resolver also checks PR scope and the independent head-branch path. */
export function mainTrailerTaskIds(repoRoot: string): Set<string> {
  const result = spawnSync("git", ["-C", repoRoot, ...TRAILER_LOG_ARGS, "HEAD"], {
    encoding: "utf8", maxBuffer: TRAILER_LOG_MAX_BUFFER,
  });
  if (result.status !== 0 || result.error) {
    throw new Error(`plan gardener: cannot read task trailers from main history: ${result.error?.message ?? String(result.stderr ?? "").trim()}`);
  }
  return trailerTaskIds(result.stdout);
}

/** W1-T16794: the trailer commits `git log` prints in {@link OPS_TRAILER_LOG_ARGS}' shape, newest first, as task id → the
 *  newest commit carrying its trailer. A plan filing carries a trailer too, so a commit changing only plan/ is skipped. */
function codeTrailerCommits(log: string): Map<string, string> {
  const landed = new Map<string, string>();
  for (const entry of log.split("\x1e").slice(1)) {
    const [head = "", names = ""] = entry.split("\x1d");
    const commit = head.slice(0, head.indexOf("\n"));
    // A path git quotes keeps its leading characters after the quote.
    if (!names.split("\n").some((p) => p.trim() !== "" && !p.trim().replace(/^"/, "").startsWith("plan/"))) continue;
    for (const m of head.matchAll(TRAILER_RE)) if (!landed.has(m[1]!)) landed.set(m[1]!, commit);
  }
  return landed;
}

const OPS_TRAILER_LOG_ARGS = ["log", "--grep=^Remudero-Task:", "--format=%x1e%H%n%B%x1d", "--name-only"];

interface UpstreamPlanInventory {
  pin?: string;
  taskIds?: readonly string[];
  trailerIds: ReadonlySet<string>;
}

/** Keep the commit for moved-function detection even if a concurrent fetch advances origin/main. */
async function upstreamPlanInventory(repoRoot: string): Promise<UpstreamPlanInventory> {
  const runGit = (args: string[], input?: string, opts?: { maxBuffer?: number }) =>
    hostWorktreeGitAsync(repoRoot, args, { input, maxBuffer: opts?.maxBuffer ?? TRAILER_LOG_MAX_BUFFER });
  const ref = "refs/remotes/origin/main";
  let pin: string | undefined;
  let trailerIds = new Set<string>();
  try {
    const refs = await runGit(["for-each-ref", "--format=%(refname) %(objectname)", ref]);
    const row = refs.split("\n").find(line => line.startsWith(`${ref} `));
    if (!row) return { taskIds: [], trailerIds };
    pin = row.slice(ref.length + 1);
    trailerIds = trailerTaskIds(await runGit([...TRAILER_LOG_ARGS, pin]));
    const monolith = relative(repoRoot, resolveRepoLayout(repoRoot).planMonolith);
    const shardDir = join(dirname(monolith), "tasks.d");
    const listing = await runGit(["ls-tree", "-r", "--name-only", "-z", pin, "--", shardDir]);
    const paths = [monolith, ...listing.split("\0").filter(file => /\.ya?ml$/.test(file))];
    const texts = await readBlobsAtRefAsync(runGit, pin, paths);
    const taskIds = texts.flatMap((blob, index) => planTextTaskIds(blob, `${pin}:${paths[index]}`));
    return { pin, taskIds, trailerIds };
  } catch {
    // A present but unreadable upstream plan cannot prove that a dependency is unknown.
    return { pin, trailerIds };
  }
}

/** `reserved`: the ids `refs/rmd-id/` holds (a reserved id is not unknown), or `"unreadable"` when they cannot be read.
 * The asynchronous gardener supplies upstream evidence; synchronous inventory callers still read their checkout. */
export function planInventory(
  repoRoot: string,
  stateDir: string,
  opsRead: PlanOpsRead = { outcome: "off" },
  reserved: ReadonlySet<string> | "unreadable" = new Set(),
  upstream?: UpstreamPlanInventory,
): PlanInventory {
  const layout = resolveRepoLayout(repoRoot);
  const plan = loadPlan(layout.planMonolith);
  const credited = loadCreditStore(join(stateDir, "merge-credit.json"));
  const inMain = mainTrailerTaskIds(repoRoot);
  for (const id of upstream?.trailerIds ?? []) inMain.add(id);
  const upstreamIds = upstream === undefined ? [] : upstream.taskIds;
  const ops = opsRead.outcome === "ok" ? opsRead : undefined;
  const all = [...plan.tasks, ...(ops?.tasks ?? [])];
  // W1-T20260: neither copy of a moving record is offered for an edit until its public one is gone.
  const moving = ops?.moving ?? new Set<string>();
  const open = all.filter((t) => t.status === "queued" && !t.retirement && !credited[t.id] && !inMain.has(t.id) && !moving.has(t.id));
  const shards = planShards(repoRoot);
  for (const id of moving) shards.delete(id);
  return {
    open, all, shards,
    ...(ops ? { ops: { pin: ops.pin, tasks: ops.tasks, shards: ops.shards, sources: ops.sources,
      ...(ops.blobs === undefined ? {} : { blobs: ops.blobs }),
      ...(ops.repo === undefined ? {} : { repo: ops.repo }), ...(ops.landed === undefined ? {} : { landed: ops.landed }) } } : {}),
    ...(opsRead.outcome === "unavailable" || reserved === "unreadable" || upstreamIds === undefined
      ? {} : { known: new Set([...all.map((t) => t.id), ...upstreamIds, ...reserved]) }),
  };
}

/** The ids a shard text holds, when exactly one: the only shape a one-line edit can change without touching a neighbour. */
export function soleTaskId(text: string): string | undefined {
  const ids = [...text.matchAll(/^- id: (\S+)[ \t]*$/gm)].map((m) => m[1]!);
  return ids.length === 1 ? ids[0] : undefined;
}

/** Task id → repo-relative path, for every shard that holds exactly one task — the only shape a
 *  one-line edit can change without touching a neighbour. */
export function planShards(repoRoot: string): Map<string, string> {
  const dir = join(dirname(resolveRepoLayout(repoRoot).planMonolith), "tasks.d");
  const shards = new Map<string, string>();
  if (!existsSync(dir)) return shards;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (!ent.isFile() || !ent.name.endsWith(".yaml")) continue;
    const id = soleTaskId(readFileSync(join(dir, ent.name), "utf8"));
    if (id !== undefined) shards.set(id, relative(repoRoot, join(dir, ent.name)));
  }
  return shards;
}

const filesKey = (t: Task): string => [...(t.files ?? [])].sort().join("\n");

/** Filing order: by id prefix, then task NUMBER, so a three-digit id sorts before a four-digit one. */
function byFilingOrder(a: Task, b: Task): number {
  const parse = (id: string) => /^(.*-T)(\d+)(.*)$/.exec(id) ?? [id, id, "0", ""];
  const [, pa, na, sa] = parse(a.id);
  const [, pb, nb, sb] = parse(b.id);
  return pa!.localeCompare(pb!) || Number(na) - Number(nb) || sa!.localeCompare(sb!);
}

/** [newer, older] pairs of open tasks that are the same task. Each task is folded at most once and
 *  never into a task that is itself folded. */
export function duplicateTasks(queued: Task[]): Array<[Task, Task]> {
  const open = [...queued].sort(byFilingOrder);
  const pairs: Array<[Task, Task]> = [];
  const folded = new Set<string>();
  for (let j = 1; j < open.length; j++) {
    const newer = open[j]!;
    const older = open.slice(0, j).filter((t) => !folded.has(t.id) && filesKey(t) === filesKey(newer));
    const match = bestNearDuplicate({ id: newer.id, text: newer.title }, older.map((t) => ({ id: t.id, text: t.title })));
    if (match && match.score >= DUPLICATE_TITLE_SIMILARITY) {
      pairs.push([newer, older.find((t) => t.id === match.id)!]);
      folded.add(newer.id);
    }
  }
  return pairs;
}

/** Whether a `grep: <pattern> in <path>` proof matches at `repoRoot`, read the way the review
 *  executor reads it. Anything else is not a proof this gardener can check. */
export function grepProofHolds(repoRoot: string, proof: string): boolean {
  const body = /^grep: (.+) in (\S+)$/.exec(proof.trim());
  if (!body) return false;
  try {
    execFileSync("grep", ["-arn", "--", body[1]!, body[2]!], { cwd: repoRoot, stdio: "pipe" });
    return true;
  } catch {
    // deliberate: grep exits non-zero for no match and for a missing path alike; either way the
    // proof does not hold, and a task is only proposed when EVERY proof holds.
    return false;
  }
}

/**
 * The retirements that mean a task was ABANDONED — its work will never exist. `closed` is the other
 * kind: the work was done by other means or a recorded ruling (W1-T3762, "shipped in #5999"; W1-T1260,
 * "its deliverable is this entry"), so a task depending on it is satisfied, not stranded. #6885
 * proposed retiring W1-T3958 because its dependency was `closed`, and was wrong.
 */
export const ABANDONED_RETIREMENTS: ReadonlySet<RetirementReason> = new Set<RetirementReason>(["retired", "withdrawn"]);

/** W1-T16794: the abandoned tasks. A retirement whose `superseded_by` names a task that is not itself abandoned is not
 *  one: the work continues there. A chain that loops back hands the work to nobody. W1-T16853: nor is a task whose held
 *  rebuild merged (`rebuilt`): its work merged as that rebuild, even across catalogs, where no superseded_by can say so. */
function abandonedTaskIds(all: readonly Task[], rebuilt: ReadonlyMap<string, Task>): Set<string> {
  const byId = new Map(all.map((t) => [t.id, t]));
  const abandoned = (id: string, seen: ReadonlySet<string>): boolean => {
    const t = byId.get(id);
    if (t === undefined || t.retirement === undefined || !ABANDONED_RETIREMENTS.has(t.retirement) || rebuilt.has(id)) return false;
    const next = t.superseded_by;
    return next === undefined || seen.has(next) || abandoned(next, new Set([...seen, id]));
  };
  return new Set(all.filter((t) => abandoned(t.id, new Set())).map((t) => t.id));
}

/** Whether a `grep: <pattern> in <path>` proof matched in the tree at `ref`, read with the executor's
 *  basic-regex, binary-as-text grep. `undefined` when it cannot be read there (not a grep proof, or git
 *  failed on the ref) — never a guess either way. A path absent at `ref` did not match. */
export function grepProofHeldAt(repoRoot: string, ref: string, proof: string): boolean | undefined {
  const body = /^grep: (.+) in (\S+)$/.exec(proof.trim());
  if (!body) return undefined;
  const r = spawnSync("git", ["-C", repoRoot, "grep", "-q", "-G", "--text", "-e", body[1]!, ref, "--", body[2]!], { stdio: "ignore" });
  return r.status === 0 ? true : r.status === 1 ? false : undefined;
}

/** The commit that filed the shard at `shardRel` — the newest commit that ADDED it — or undefined
 *  when git cannot say (no history, not a repository). */
export function filingRef(repoRoot: string, shardRel: string): string | undefined {
  const r = spawnSync("git", ["-C", repoRoot, "log", "--diff-filter=A", "--format=%H", "--", shardRel], { encoding: "utf8" });
  const sha = r.status === 0 ? r.stdout.split("\n")[0]!.trim() : "";
  return sha === "" ? undefined : sha;
}

/** Walk backwards to the start of the current passing run on main, including a merge's own tree.
 *  When a task is given, require that first commit to name it. */
export function proofLandingCommit(repoRoot: string, filed: string, proofs: string[], taskId?: string): string | undefined {
  if (proofs.length === 0) return undefined;
  const r = spawnSync("git", ["-C", repoRoot, "log", "--first-parent", "--no-notes", "--no-show-signature", "-z",
    "--format=%H%x00%s%x00%b", `${filed}..HEAD`], { encoding: "utf8", maxBuffer: TRAILER_LOG_MAX_BUFFER });
  if (r.status !== 0) return undefined;
  const fields = r.stdout.split("\0");
  let landing: number | undefined;
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const ref = fields[i]!;
    const held = proofs.map((p) => grepProofHeldAt(repoRoot, ref, p));
    if (held.includes(undefined)) return undefined;
    if (!held.every(Boolean)) break;
    landing = i;
  }
  if (landing === undefined) return undefined;
  const [commit, subject, body] = fields.slice(landing, landing + 3);
  if (taskId === undefined || subject!.split(/[^A-Za-z0-9_-]+/).includes(taskId)
    || [...body!.matchAll(TRAILER_RE)].some((match) => match[1] === taskId)) return commit;
  return undefined;
}

/** W1-T16657: the task id a held rebuild rebuilds, or undefined when `t` is no held rebuild or rebuilds a plan filing. */
function rebuiltTaskId(t: Task): string | undefined {
  if (heldRebuildOf(t) === undefined) return undefined;
  return /^REBUILD of (?!the plan filing )([^,\s]+),/.exec(t.rationale ?? "")?.[1];
}

/** The routed follow-up's subject, preserved by ratification in its rationale or origin. */
export function followupSubject(task: Task): string | undefined {
  const subject = /— from (\S+) \(run [^()]*\)\s*$/.exec(task.rationale ?? "")?.[1]
    ?? /^followup:(.+)-\d{13}$/.exec(task.origin ?? "")?.[1];
  return subject === task.id ? undefined : subject;
}

function onlyAmendsSubjectRecord(task: Task, subject: string): boolean {
  const token = new RegExp(`\\b${subject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i");
  return (task.files?.length ?? 0) > 0 && task.files!.every((entry) => {
    const path = entry.split("#", 1)[0]!;
    return path === "plan/tasks.yaml" || (path.startsWith("plan/") && token.test(path));
  });
}

export function retirementCandidates(inv: PlanInventory, repoRoot: string): PlanGardenAction[] {
  // W1-T16794: original id → its held rebuild that merged, in either catalog.
  const rebuilt = new Map<string, Task>();
  for (const r of inv.all) {
    const of = r.status === "merged" || r.status === "done" ? rebuiltTaskId(r) : undefined;
    if (of !== undefined && !rebuilt.has(of)) rebuilt.set(of, r);
  }
  const abandoned = abandonedTaskIds(inv.all, rebuilt);
  const out: PlanGardenAction[] = [];
  const opsIds = new Set((inv.ops?.tasks ?? []).map((t) => t.id));
  for (const t of inv.open) {
    if (t.status !== "queued" || t.retirement) continue;
    const gone = t.depends_on.filter((d) => abandoned.has(d));
    // W1-T14642: an id neither catalog holds names a task that was never filed or is gone; it can never be built.
    const unknown = t.depends_on.filter((d) => inv.known !== undefined && !inv.known.has(d));
    // An abandoned subject may still need a research finding; dependency state alone cannot retire recon.
    if (gone.length + unknown.length > 0 && t.type !== "recon") {
      const why = [...(gone.length > 0 ? [`It depends on ${gone.join(", ")}, which will never be built.`] : []),
        ...(unknown.length > 0 ? [`It depends on ${unknown.join(", ")}, which no catalog holds and no reservation covers.`] : [])];
      out.push({ class: "retire", target: t.id, retirement: "retired", reason: why.join(" ") });
      continue;
    }
    // W1-T16657: a held rebuild of a task that has since merged asks a moot question; it is withdrawn. Only a REBUILD of a
    // task id retires: a rebuild of a plan filing names no task, and a held follow-up is not a rebuild at all.
    const original = rebuiltTaskId(t);
    // W1-T16836: an original that was retired or withdrawn will never be built, so the rebuild of it is as moot.
    const built = original === undefined ? undefined : inv.all.find((o) => o.id === original
      && (o.status === "merged" || o.status === "done" || (o.retirement !== undefined && ABANDONED_RETIREMENTS.has(o.retirement))));
    if (built !== undefined) {
      const state = built.status === "merged" || built.status === "done" ? built.status : built.retirement;
      out.push({ class: "retire", target: t.id, retirement: "withdrawn",
        reason: `It is a held rebuild of ${built.id}, which is ${state}, so the question it holds is moot.` });
      continue;
    }
    const subject = followupSubject(t);
    if (subject !== undefined && t.type !== "recon" && t.type !== "diagnose" && onlyAmendsSubjectRecord(t, subject)) {
      const record = inv.all.find((o) => o.id === subject);
      const state = abandoned.has(subject) ? `retired (${record!.retirement})`
        : record?.status === "merged" || record?.status === "done" ? record.status : rebuilt.get(subject)?.status;
      if (state !== undefined) {
        out.push({ class: "retire", target: t.id, retirement: "withdrawn",
          reason: `It only amends the record of ${subject}, which is ${state}, so the amendment is moot.` });
        continue;
      }
    }
    // W1-T16794: an ops-repo task is built in the ops repository, so its trailer on an ops code commit is its landing.
    const landed = opsIds.has(t.id) && t.repo === inv.ops?.repo ? inv.ops?.landed?.get(t.id) : undefined;
    if (landed !== undefined) {
      out.push({ class: "retire", target: t.id, retirement: "closed", landingCommit: landed,
        reason: `Its Remudero-Task trailer is on ${landed}, a commit on the ops main that changes code.` });
      continue;
    }
    // W1-T16794: the mirror of W1-T16657. Once a held rebuild merged, its original is the stale copy, and left queued it
    // would be built again. superseded_by resolves inside one catalog only (W1-T14864).
    const rebuild = rebuilt.get(t.id);
    if (rebuild !== undefined) {
      out.push({ class: "retire", target: t.id, retirement: "withdrawn", rebuiltAs: rebuild.id,
        ...(opsIds.has(t.id) === opsIds.has(rebuild.id) ? { supersededBy: rebuild.id } : {}),
        reason: `Its held rebuild ${rebuild.id} is ${rebuild.status}, so building it again would duplicate that work.` });
      continue;
    }
    // The acceptance proofs below are read against the public checkout, never an ops record's.
    if (opsIds.has(t.id)) continue;
    // A proof that greps the task's OWN shard holds from the moment it is filed, so it is no evidence the
    // work happened; only proofs about other files count, and there must be at least one.
    const own = inv.shards.get(t.id);
    const allProofs = (t.acceptance ?? []).map((c) => c.proof);
    const proofs = allProofs.filter((p) => !own || !p.trim().endsWith(` in ${own}`));
    if (proofs.length === 0 || !allProofs.every((p) => grepProofHolds(repoRoot, p))) continue;
    // Nor is a proof that already held when the task was FILED: #6885 proposed closing W1-T3980 on
    // greps of symbols that predated it. Some proof must have failed at the filing commit, read there;
    // an unreadable filing commit or proof never closes a task.
    const filed = own ? filingRef(repoRoot, own) : undefined;
    const atFiling = filed ? proofs.map((p) => grepProofHeldAt(repoRoot, filed, p)) : [undefined];
    if (atFiling.includes(undefined) || atFiling.every((held) => held)) continue;
    const landingCommit = proofLandingCommit(repoRoot, filed!, allProofs, t.id);
    if (!landingCommit) continue;
    out.push({ class: "retire", target: t.id, retirement: "closed", landingCommit, reason: "Every acceptance proof now holds on main, and did not when it was filed." });
  }
  return out;
}

export function planCandidates(inv: PlanInventory, repoRoot: string): PlanGardenAction[] {
  const inShard = (id: string) => inv.shards.has(id);
  const inAnyShard = (id: string) => inShard(id) || (inv.ops?.shards.has(id) ?? false);
  // W1-T16758: a duplicate in either catalog is folded; only the newer task's record is edited, so only it needs a shard.
  const merges: PlanGardenAction[] = duplicateTasks(inv.open)
    .filter(([newer]) => inAnyShard(newer.id))
    .map(([newer, older]) => ({ class: "merge", target: newer.id, into: older.id, retirement: "withdrawn", reason: "Its title and files repeat an older queued task." }));
  const merging = new Set(merges.map((m) => m.target));
  const settling = [...merges, ...retirementCandidates(inv, repoRoot).filter((a) => inAnyShard(a.target) && !merging.has(a.target))];
  const settled = new Set(settling.map((a) => a.target));
  return [...settling, ...repointCandidates(inv).filter((a) => inAnyShard(a.target) && !settled.has(a.target))];
}

/**
 * W1-T20473: each waiting task whose design names a function that its declared file now only forwards, with the one file
 * that holds it. A task that a person holds, that carries a risk ruling on its files, or that a build has claimed is left
 * alone; so is one whose record the added path would make the linter refuse.
 */
function repointCandidates(inv: PlanInventory): PlanGardenAction[] {
  if (inv.moved === undefined || "unreadable" in inv.moved) return [];
  const { functions, claimed } = inv.moved;
  return inv.open.filter((t) => t.verify === "auto" && !t.risk_ruling && !claimed.has(t.id)).flatMap((task) => {
    const moves = functions.filter((m) => m.taskId === task.id && m.to.length === 1);
    const addFiles = [...new Set(moves.map((m) => m.to[0]!))];
    if (addFiles.length === 0) return [];
    const blocks = (t: Task) => lintTask(t).violations.filter((v) => v.severity === "block").length;
    if (blocks({ ...task, files: [...task.files!, ...addFiles] }) > blocks(task)) return [];
    return [{ class: "repoint" as const, target: task.id, addFiles,
      reason: `${moves.map((m) => `${m.symbol} moved from ${m.from} to ${m.to[0]}`).join("; ")}.` }];
  });
}

/** The comment an action leaves in the shard it changed. */
export function planGardenMarker(a: PlanGardenAction): string {
  return `plan gardener: ${a.class} ${a.target}${a.into ? ` into ${a.into}` : ""}${a.rebuiltAs ? ` rebuilt as ${a.rebuiltAs}` : ""}`;
}

/** W1-T16758: the proof an action states, a grep on the line {@link planGardenEdit} writes that is not a comment: the done
 *  status of a completion, else the retirement. Review grades a proof matching only comments executed_stale (W1-T11376). */
export function planGardenProof(a: PlanGardenAction, rel: string): string {
  if (a.addFiles) return `grep: ^ .*[ [-]${a.addFiles.at(-1)}[]]*$ in ${rel}`;
  return `grep: ^  ${a.landingCommit ? "status: done" : `retirement: ${a.retirement}`}$ in ${rel}`;
}

/** W1-T14640: the shard without its `needs_input:` block (the line and every deeper-indented line under it). The
 *  question is moot once a merge or retirement settles the task, and lint-plan refuses it off `status: queued`. */
function withoutNeedsInput(text: string): string {
  const lines = text.split("\n");
  const kept: string[] = [];
  const child = (line: string): boolean => /^ {3,}\S/.test(line);
  for (let i = 0; i < lines.length; i++) {
    if (!/^ {2}needs_input:/.test(lines[i]!)) {
      kept.push(lines[i]!);
      continue;
    }
    // A blank line inside the block (a block-scalar question) is the block's while a deeper line follows it.
    let end = i + 1;
    for (let next = end; next < lines.length && (child(lines[next]!) || lines[next]!.trim() === ""); next++) if (child(lines[next]!)) end = next + 1;
    i = end - 1;
  }
  return kept.join("\n");
}

/** W1-T20473: the record with `paths` added at the end of its `files:`, a one-line list or one item a line. Every other line
 *  stays as it is. Undefined for a list written in another way. */
function withFiles(text: string, paths: readonly string[]): string | undefined {
  const edited = text.replace(/^( {2}files: \[[^\]\n]*[^\]\n,\s])(\][ \t]*)$/m, (_, list: string, end: string) => `${list}, ${paths.join(", ")}${end}`);
  if (edited !== text) return edited;
  const block = /^ {2}files:[ \t]*\n(?:[ \t]*#.*\n)*(?:( *)- .*\n(?:[ \t]*#.*\n)*)+/m.exec(text);
  if (!block) return undefined;
  const end = block.index + block[0].length;
  return text.slice(0, end) + paths.map((path) => `${block[1]}- ${path}\n`).join("") + text.slice(end);
}

/** The shard text with `a` applied, or undefined when it is no longer a queued, unretired record. A landed task was
 *  BUILT: `done` alone. `retirement:` means it never will be, and is read only on a blocked task
 *  (test/retirement-reaches-its-reader.test.ts); the marker keeps the reason. */
export function planGardenEdit(text: string, a: PlanGardenAction): string | undefined {
  if (/^ {2}retirement:/m.test(text) || !/^ {2}status: queued[ \t]*$/m.test(text)) return undefined;
  if (a.addFiles) return withFiles(text, a.addFiles);
  const status = a.landingCommit ? "  status: done"
    : `  status: blocked\n  retirement: ${a.retirement}${a.supersededBy ? `\n  superseded_by: ${a.supersededBy}` : ""}`;
  return withoutNeedsInput(text.replace(/^ {2}status: queued[ \t]*$/m, `${status}\n  # ${planGardenMarker(a)}${a.landingCommit ? ` commit ${a.landingCommit}` : ""} — ${a.reason}`));
}

/** Reconcile each queued target in its own shard; record a completion's landing commit in its marker. */
export function applyPlanActions(repoRoot: string, shards: Map<string, string>, actions: PlanGardenAction[]): string[] {
  const changed: string[] = [];
  for (const a of actions) {
    const rel = shards.get(a.target);
    if (!rel) continue;
    const path = join(repoRoot, rel);
    const edited = planGardenEdit(readFileSync(path, "utf8"), a);
    if (edited === undefined) continue;
    writeFileSync(path, edited);
    changed.push(rel);
  }
  return changed.sort();
}

/**
 * W1-T14642: the ops landing's inputs for the ops-catalog `actions`: each record's pinned bytes with the action applied,
 * and the criterion the landing PR states for it. A record that no longer reads as queued is left out. The landing
 * itself is guarded twice: its preflight ({@link opsPlanLandingPreflight}) refuses a candidate when any commit since the
 * pin touched a carried record, and the staged copy refuses a record whose blob on the ops main moved after staging.
 */
export function opsLandingInputs(ops: PlanOpsCatalog, actions: readonly PlanGardenAction[]): { inputs: TaskFileInput[]; landed: PlanGardenAction[] } {
  const inputs: TaskFileInput[] = [];
  const landed: PlanGardenAction[] = [];
  for (const a of actions) {
    const rel = ops.shards.get(a.target);
    const source = rel === undefined ? undefined : ops.sources.get(rel);
    const content = source === undefined ? undefined : planGardenEdit(source, a);
    if (rel === undefined || content === undefined) continue;
    inputs.push({
      relPath: rel, content,
      ...(ops.blobs?.has(rel) ? { baseBlob: ops.blobs.get(rel)! } : {}),
      claim: `the gardener's ${a.class} of ${a.target} is written in its record${a.addFiles ? `: ${a.reason}` : ""}`,
      proof: planGardenProof(a, rel),
    });
    landed.push(a);
  }
  return { inputs, landed };
}

function prBody(actions: PlanGardenAction[], shards: Map<string, string>): string {
  const lines = [
    "The plan gardener (W1-T4111) proposes reconciling queued tasks. This PR is reviewed and auto-merges like every fleet PR; close it to decline a proposal — the gardener learns from whether it merges.",
    "",
    ...actions.map((a) => `- **${a.class}** \`${a.target}\`${a.into ? ` into \`${a.into}\`` : ""} (${a.landingCommit ? `\`status: done\`, commit \`${a.landingCommit}\``
      : a.addFiles ? `\`files:\` gets \`${a.addFiles.join("`, `")}\`` : `\`retirement: ${a.retirement}\``}): ${a.reason}`),
    "",
    "## Acceptance",
    ...actions.flatMap((a) => {
      const proof = planGardenProof(a, shards.get(a.target)!);
      return [
        // The landing commit is named in the action line above; only the comment marker holds it, which no proof may grep.
        `- claim: the gardener's ${a.class} of ${a.target} is written in its shard`,
        `  proof: ${proof}`,
        ...(a.landingCommit ? [`- claim: ${a.target} is done`, `  proof: ${proof}`] : []),
      ];
    }),
  ];
  return lines.join("\n");
}

/** Modification times of the plan and the credit store, so an unchanged queue costs a few stats. */
export function planCheapFingerprint(repoRoot: string, stateDir: string): string {
  const layout = resolveRepoLayout(repoRoot);
  const mtime = (p: string) => (existsSync(p) ? statSync(p).mtimeMs : 0);
  return [mtime(layout.planMonolith), mtime(join(dirname(layout.planMonolith), "tasks.d")), mtime(join(stateDir, "merge-credit.json"))].join(",");
}

export const PLAN_STATE_AGREEMENT_STEP = "plan.state_agreement";

/** The daily census has its own cadence, including days the editing pass has no work. */
export function planStateAgreementGarden(
  deps: Pick<GardenerDeps, "repoRoot" | "stateDir" | "clock">,
  readOps: PlanGardenOps["read"],
  readiness: (plan: Plan) => { isMerged: MergedResolver; depsUnobservable: (taskId: string) => string | undefined },
  record: (fields: Record<string, unknown>) => void,
): { due: () => Promise<boolean>; run: () => Promise<void> } {
  const clock = deps.clock ?? systemClock;
  let recordedDay: string | undefined;
  let running = false;
  /** Due while today's row is absent from a wholly readable corpus; an unreadable source holds the census. */
  const due = async (day: string): Promise<boolean> => {
    if (recordedDay === day) return false;
    let unreadable = false;
    const hold = () => { unreadable = true; };
    const corpus = listedLedgerFiles(deps.stateDir, realLedgerFs, hold);
    if (corpus.unclassified.length > 0) return false;
    for await (const row of openLedgerUnion(deps.stateDir, {
      since: `${day}T00:00:00.000Z`, step: PLAN_STATE_AGREEMENT_STEP, dedupe: false, corpusSnapshot: corpus,
      onUnreadArchive: hold, onUnreadLive: hold, onUnreadDirectory: hold, onColdExcluded: hold,
    })) {
      if (row.day !== day) continue;
      recordedDay = day;
      return false;
    }
    return !unreadable;
  };
  const today = () => clock.iso().slice(0, 10);
  return {
    due: async () => !running && await due(today()),
    run: async () => {
      const day = today();
      if (running) return;
      running = true;
      try {
        if (!(await due(day))) return;
        let planSha: string | null = null;
        let ops: PlanOpsRead | undefined;
        let measurement: PlanStateAgreement | { status: "UNKNOWN"; reason: string };
        try {
          const { repoRoot } = deps;
          planSha = (await hostWorktreeGitAsync(repoRoot, ["rev-parse", "HEAD"])).trim();
          const planPath = relative(repoRoot, resolveRepoLayout(repoRoot).planMonolith);
          const publicPlan = await loadPlanAtRefAsync(repoRoot, planPath, planSha,
            (args, input, opts) => hostWorktreeGitAsync(repoRoot, args, { input, maxBuffer: opts?.maxBuffer }));
          ops = await readOps();
          const tasks = [...publicPlan.tasks, ...(ops.outcome === "ok" ? ops.tasks : [])];
          const plan = { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
          const { isMerged, depsUnobservable } = readiness(plan);
          measurement = planStateAgreement(plan, isMerged, depsUnobservable);
        } catch (error) {
          measurement = { status: "UNKNOWN", reason: error instanceof Error ? error.message : String(error) };
        }
        if (!(await due(day))) return;
        record({
          day, mode: "shadow", plan_sha: planSha, ops_catalog: ops?.outcome ?? "unavailable",
          ...(ops?.outcome === "ok" ? { ops_plan_sha: ops.pin } : {}),
          ...measurement,
        });
        recordedDay = day;
      } finally {
        running = false;
      }
    },
  };
}

/** Read code at the upstream plan pin. The scorecard names failed reads. */
async function codeThatMoved(inv: PlanInventory, repoRoot: string, pin: string | undefined, claimedIds: NonNullable<PlanGardenOps["claimedIds"]>): Promise<PlanInventory["moved"]> {
  if (pin === undefined) return { unreadable: "origin/main commit is unavailable" };
  try {
    const waiting = inv.open.filter((t) => t.type === "implement");
    const [functions, claimed] = await Promise.all([movedFunctions(waiting, repoRoot, pin), claimedIds()]);
    return { functions, claimed };
  } catch (error) {
    return { unreadable: String((error as Error)?.message ?? error) };
  }
}

/** The plan queue as a gardener spec. */
export function planGardenSpec(deps: GardenerDeps, opsSeam?: PlanGardenOps): GardenSpec<PlanGardenClass, PlanInventory, PlanGardenAction, GardenCheckout> {
  // The ops catalog the pass's own inventory read: an ops edit is made on those bytes, so apply reads them from here.
  let readOps: PlanOpsCatalog | undefined;
  const inventoryOf = (opsRead: PlanOpsRead, reserved?: ReadonlySet<string> | "unreadable", upstream?: UpstreamPlanInventory): PlanInventory => {
    const inv = planInventory(deps.repoRoot, deps.stateDir, opsRead, reserved, upstream);
    readOps = inv.ops;
    return inv;
  };
  return {
    name: "plan",
    classes: PLAN_GARDEN_CLASSES,
    review: {
      merge: "folding a duplicate writes `retirement:`, a judgement call.",
      retire: "reconciling completed or abandoned work is a judgement call.",
      repoint: "widening a task's files is a judgement call.",
    },
    cheapFingerprint: () => planCheapFingerprint(deps.repoRoot, deps.stateDir),
    // A sync caller cannot await the catalog read, so with an ops seam it sees the ops catalog as unreadable.
    inventory: () => inventoryOf(opsSeam ? { outcome: "unavailable", reason: "sync-read" } : { outcome: "off" }),
    ...(opsSeam ? { inventoryAsync: async () => {
      const [opsRead, upstream] = await Promise.all([opsSeam.read(), upstreamPlanInventory(deps.repoRoot)]);
      const reserved = opsSeam.reservedIds ? (await opsSeam.reservedIds()) ?? "unreadable" : undefined;
      const inv = inventoryOf(opsRead, reserved, upstream);
      if (opsSeam.claimedIds) inv.moved = await codeThatMoved(inv, deps.repoRoot, upstream.pin, opsSeam.claimedIds);
      return inv;
    } } : {}),
    fingerprint: (inv) => `${inv.all.length}:${inv.open.map((t) => t.id).join(",")}${repointCandidates(inv).map((a) => `:${a.target}+${a.addFiles!.join("+")}`).join("")}`,
    candidates: (inv) => planCandidates(inv, deps.repoRoot),
    scorecard: (inv, plan) => {
      const orphaned = orphanedHolds(inv);
      return {
        open: inv.open.length, tasks: inv.all.length, proposed: plan.actions.length, opsTasks: inv.ops?.tasks.length ?? null,
        orphanedHolds: orphaned.length, orphanedHoldIds: orphaned.slice(0, 20),
        ...(inv.moved === undefined ? {} : "unreadable" in inv.moved ? { movedCodeUnreadable: inv.moved.unreadable } : {
          movedWithoutOneHome: inv.moved.functions.filter((m) => m.to.length !== 1).slice(0, 20).map((m) => `${m.taskId}: ${m.symbol} (${m.to.join(", ") || "no file"})`),
        }),
      };
    },
    apply: (ws, plan) => {
      const shards = planShards(ws.root);
      const paths = applyPlanActions(ws.root, shards, plan.actions.filter((a) => shards.has(a.target)));
      // An ops record is not in this checkout: it lands through the ops plan landing, beside the public PR.
      if (opsSeam && readOps) {
        const { inputs } = opsLandingInputs(readOps, plan.actions.filter((a) => !shards.has(a.target)));
        if (inputs.length > 0) opsSeam.land(inputs, readOps.pin);
      }
      if (paths.length === 0) return undefined;
      const landed = plan.actions.filter((a) => paths.includes(shards.get(a.target) ?? ""));
      return {
        paths,
        title: `chore(plan): the plan gardener proposes to ${plan.acting[0]} ${landed.length} queued task(s)`,
        body: prBody(landed, shards),
      };
    },
  };
}

/**
 * W1-T14642 — the plan gardener's production ops seams (the ops catalog read, the ops plan landing, the reservation read).
 *
 * READ: the ops task catalog at one pinned commit (ops-catalog-source.ts), each record's bytes read from the ops
 * checkout at that pin. A catalog that cannot be read is `unavailable`, never an empty catalog: what it holds is
 * unknown, so the gardener calls no dependency unknown while it is.
 * LAND: an ops edit goes through the sealed task-files landing into the plan destination, never into the public tree,
 * so one landing never mixes public and ops paths.
 */
/**
 * The part of the ops status landing every ops plan landing shares (buildCatalogPlanReconcileInput in run-task.ts calls
 * it too): the ops checkout must hold `pin`, the commit the catalog was read at. A checkout that lags the API-pinned main
 * is fetched, without switching its branch, and is only used when the fetched main is that same commit; otherwise this
 * throws `ops-status-source-moved`, and a git failure throws as it is.
 */
export async function assertOpsCheckoutAtPin(checkoutDir: string, pin: string): Promise<void> {
  if ((await hostWorktreeGitAsync(checkoutDir, ["rev-parse", "HEAD"])).trim() === pin) return;
  await hostWorktreeGitAsync(checkoutDir, ["fetch", "--quiet", "--no-tags", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
  if ((await hostWorktreeGitAsync(checkoutDir, ["rev-parse", "origin/main"])).trim() !== pin) throw new Error("ops-status-source-moved");
}

/**
 * The bytes at `pin` of the ops records `paths` name, keyed by path, in one batch read however many there are. Reading
 * them one `git show` at a time cost two git processes a record: 296 s for the catalog's 4,256 records against 0.4 s
 * (measured 2026-12-26). A record the pin does not hold throws, so a caller never sees part of a catalog.
 */
export async function readOpsRecordsAtPin(checkoutDir: string, pin: string, paths: Iterable<string>): Promise<Map<string, string>> {
  const wanted = [...new Set(paths)];
  const texts = await readBlobsAtRefAsync((args, input, opts) => hostWorktreeGitAsync(checkoutDir, args, { input, maxBuffer: opts?.maxBuffer }), pin, wanted);
  return new Map(wanted.map((path, i) => [path, texts[i]!]));
}

export interface OpsPlanLandingPreflightOptions {
  /** The ops repository's checkout the landing builds its candidate in. */
  checkoutDir: string;
  pin: string;
  /** The record paths the landing carries pin-derived bytes for; read when the preflight runs, so it may fill after this is built. */
  carriedPaths: Iterable<string>;
  /** The public code root the plan lint and the task-id check run from. */
  codeRoot: string;
  log?: (step: string, extra?: Record<string, unknown>) => void;
  /** The plan PR preflight run after the unmoved-records guard; a test's stand-in. */
  inner?: typeof planPrPreflightAtCommitAsync;
}

/**
 * The plan PR preflight of an ops plan landing, shared by the ops status reconcile and the plan gardener: a candidate based
 * on a newer ops main must never overwrite it with bytes read at the older pin (W1-T14574), so the plan preflight (plan-body
 * proofs read against the candidate's plan folder) runs only when no commit since the pin touched a carried record.
 */
export function opsPlanLandingPreflight(o: OpsPlanLandingPreflightOptions): (sha: string, pr: Omit<PlanPrPreflightInput, "cwd">) => Promise<Awaited<ReturnType<typeof planPrPreflightAtCommitAsync>>> {
  const inner = o.inner ?? planPrPreflightAtCommitAsync;
  return preflightOnUnmovedRecords(
    (args) => hostWorktreeGitAsync(o.checkoutDir, args), o.pin, o.carriedPaths,
    (sha, pr: Omit<PlanPrPreflightInput, "cwd">) => inner(o.checkoutDir, sha, { ...pr, codeRoot: o.codeRoot, bodyProofRoot: "plan" }, { log: o.log }),
  );
}

export interface ProductionPlanGardenOpsOptions {
  repoRoot: string;
  stateDir: string;
  /** Daemon state root: the sealed landing's queue waits under it. */
  stateRoot: string;
  log: (step: string, extra?: Record<string, unknown>) => void;
  api?: OpsCatalogApi;
  /** The sealed landing, replaceable so a test lands nothing. */
  landTaskFiles?: typeof landTaskFilesAsync;
  /** The plan PR preflight the landing runs once its unmoved-records guard passes; the real one when absent. */
  planPrPreflight?: typeof planPrPreflightAtCommitAsync;
}

/**
 * W1-T15743: each path's outcome in one ops landing. A refused or set-aside path keeps its reason, its record's own
 * rules and, for a refusal answered from memory, when it was first refused, so the row alone says why nothing landed.
 */
function opsLandingOutcomes(result: TaskFilesLandingResult): Array<Record<string, unknown>> {
  const withCause = (outcome: "refused" | "set_aside") => (r: TaskFileRefusal) => ({
    path: r.path, outcome, reason: r.reason, ...(r.rules ? { rules: r.rules } : {}), ...(r.remembered_at ? { remembered_at: r.remembered_at } : {}),
  });
  return [
    ...result.landed.map((path) => ({ path, outcome: "landed" })),
    ...result.waiting.map((path) => ({ path, outcome: "waiting" })),
    ...result.refused.map(withCause("refused")),
    ...result.setAside.map(withCause("set_aside")),
  ];
}

export async function landOpsPlanTaskFiles(
  o: Omit<ProductionPlanGardenOpsOptions, "api" | "stateDir"> & Pick<LandTaskFilesOpts, "identity">,
  destination: PlanDestinationRepository, inputs: readonly TaskFileInput[], pin: string,
): Promise<TaskFilesLandingResult> {
  return (o.landTaskFiles ?? landTaskFilesAsync)(destination.checkoutDir, inputs, {
    stateRoot: o.stateRoot, targetRepository: { owner: destination.owner, repo: destination.repo }, identity: o.identity, log: o.log, lane: "plan",
    planPrPreflight: opsPlanLandingPreflight({
      checkoutDir: destination.checkoutDir, pin, carriedPaths: inputs.map((i) => i.relPath), codeRoot: o.repoRoot, log: o.log,
      ...(o.planPrPreflight ? { inner: o.planPrPreflight } : {}),
    }),
  });
}

export function productionPlanGardenOps(o: ProductionPlanGardenOpsOptions): PlanGardenOps & { settled: () => Promise<void> } {
  const landings: Promise<void>[] = [];
  const identities = new Map<string, LandingIdentity>();
  const identityFor = ({ owner, repo }: PlanDestinationRepository): LandingIdentity => {
    const key = `${owner}/${repo}`;
    const existing = identities.get(key);
    if (existing !== undefined) return existing;
    let sourceRepository;
    try {
      sourceRepository = resolveOwnerRepoAt(o.repoRoot);
    } catch (error) {
      // An unreadable source checkout cannot establish a same-repository landing.
      if (!(error instanceof OwnerRepoUnresolvableError)) throw error;
    }
    const identity = landingIdentity({ family: "task-files", targetRepository: { owner, repo }, sourceRepository });
    identities.set(key, identity);
    return identity;
  };
  // One `ls-remote` of the reservation namespace; a read that fails is unknown, never "no reservations".
  const reservedIds = async (): Promise<ReadonlySet<string> | undefined> => {
    try {
      const out = await hostWorktreeGitAsync(o.repoRoot, ["ls-remote", "origin", "refs/rmd-id/*"]);
      return new Set([...out.matchAll(/refs\/rmd-id\/([A-Za-z0-9][A-Za-z0-9-]*)[ \t]*$/gm)].map((m) => m[1]!));
    } catch (error) {
      o.log("plan.reservations_unreadable", { error: String((error as Error)?.message ?? error) });
      return undefined;
    }
  };
  const claimedIds = async (): Promise<ReadonlySet<string>> => {
    const out = await hostWorktreeGitAsync(o.repoRoot, ["ls-remote", "origin", "refs/rmd-dispatch/*", "refs/heads/run-*"]);
    return new Set([...out.matchAll(/refs\/(?:rmd-dispatch\/(\S+)|heads\/run-(\S+)-\d+)$/gm)].map((m) => (m[1] ?? m[2])!));
  };
  const read = async (): Promise<PlanOpsRead> => {
    const destination = planDestinationRepository(o.stateDir);
    if (destination.outcome === "off") return { outcome: "off" };
    if (destination.outcome !== "named") return { outcome: "unavailable", reason: `plan-destination-${destination.outcome}` };
    const snapshot = await readOpsCatalogSnapshotAsync({ repository: `${destination.owner}/${destination.repo}` }, o.api);
    if (snapshot.outcome !== "ok" || !snapshot.plan || !snapshot.binding) return { outcome: "unavailable", reason: `ops-${snapshot.outcome}` };
    const publicPlan = loadPlan(resolveRepoLayout(o.repoRoot).planMonolith);
    // One id held by both catalogs is ambiguous: neither copy can be edited by id. A record the mover is still moving
    // (W1-T14827) is not: only its own edits wait.
    const shared = snapshot.plan.tasks.filter((t) => publicPlan.byId.has(t.id));
    if (shared.some((t) => !isInFlightCatalogMove(publicPlan.byId.get(t.id)!, t))) return { outcome: "unavailable", reason: "ops-duplicate_task_id" };
    const moving = new Set(shared.map((t) => t.id));
    const tasks = snapshot.plan.tasks.filter((t) => !moving.has(t.id));
    const pin = snapshot.binding.commit;
    const shards = new Map<string, string>();
    let sources: Map<string, string>;
    try {
      // The records' bytes are read at the pin, so the checkout must hold it, exactly as the ops status reconcile requires.
      await assertOpsCheckoutAtPin(destination.checkoutDir, pin);
      const records = tasks.flatMap((task) =>
        task.sourcePath && /^tasks\.d\/[^/]+\.ya?ml$/.test(task.sourcePath) ? [{ id: task.id, path: `plan/${task.sourcePath}` }] : []);
      sources = await readOpsRecordsAtPin(destination.checkoutDir, pin, records.map((r) => r.path));
      for (const { id, path } of records) {
        // Only a record that sits alone in its file can be edited without touching a neighbour.
        if (soleTaskId(sources.get(path)!) === id) shards.set(id, path);
      }
    } catch (error) {
      // A checkout that lags or lacks the pin leaves the ops catalog unknown, never failing the public pass.
      o.log("plan.ops_checkout_unreadable", { error: String((error as Error)?.message ?? error) });
      return { outcome: "unavailable", reason: "ops-checkout-unreadable" };
    }
    // W1-T16794: the trailer commits at the pin, for ops-repo completions; an unreadable history completes none.
    let landed: Map<string, string> | undefined;
    try {
      landed = codeTrailerCommits(await hostWorktreeGitAsync(destination.checkoutDir, [...OPS_TRAILER_LOG_ARGS, pin], { maxBuffer: TRAILER_LOG_MAX_BUFFER }));
    } catch (error) {
      o.log("plan.ops_trailers_unreadable", { error: String((error as Error)?.message ?? error) });
    }
    const shardDir = relative(destination.checkoutDir, join(resolveRepoLayout(destination.checkoutDir).planDir, "tasks.d"));
    const blobs = new Map(Object.entries(snapshot.binding.shardBlobs).map(([name, blob]) => [join(shardDir, name), blob]));
    return { outcome: "ok", pin, tasks, shards, sources, blobs, repo: destination.repo, ...(landed ? { landed } : {}), ...(moving.size > 0 ? { moving } : {}) };
  };
  const land = (inputs: readonly TaskFileInput[], pin: string): void => {
    const destination = planDestinationRepository(o.stateDir);
    if (destination.outcome !== "named") {
      o.log("plan.ops_landing_skipped", { reason: `plan-destination-${destination.outcome}`, records: inputs.length });
      return;
    }
    const identity = identityFor(destination);
    landings.push(landOpsPlanTaskFiles({ ...o, identity }, destination, inputs, pin).then((result) => {
      o.log("plan.ops_landing", { records: inputs.length, pr_url: result.prUrl ?? null, landed: result.landed.length, waiting: result.waiting.length, refused: result.refused.length, ...(result.error ? { error: result.error } : {}), outcomes: opsLandingOutcomes(result) });
    }, (error: unknown) => {
      o.log("plan.ops_landing_failed", { records: inputs.length, error: String((error as Error)?.message ?? error) });
    }));
  };
  // A landing's failure is logged where it happens, so waiting on the landings never throws.
  const landingBranch = (): string | undefined => {
    const destination = planDestinationRepository(o.stateDir);
    return destination.outcome === "named" ? identityFor(destination).branch : undefined;
  };
  const settled = async (): Promise<void> => {
    const pending = landings.splice(0);
    identities.clear();
    await Promise.all(pending);
  };
  return { read, land, reservedIds, claimedIds, landingBranch, settled };
}
