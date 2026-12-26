/**
 * W1-T15506 — A PR WHOSE BRANCH CARRIES ANOTHER OPEN PR'S UNPASSED COMMITS IS REFUSED AT MERGE AND ARM.
 *
 * OBSERVED: #21398 (W1-T15471) was stacked on #21397 (W1-T15462). #21398's review judged only its own task's
 * criteria and passed; its squash merge at 13:16Z on 2026-12-01 carried #21397's earlier commits into main,
 * although #21397's review had FAILED. A stacked PR's merge ships its parent's diff, reviewed or not.
 *
 * Before the arm or direct merge, the PR's head is compared with every other open PR's head in git: a commit
 * reachable from both heads and not from main belongs to that other PR too. When that PR has no passing
 * `remudero-review` at its head, the arm is refused, one ledger row names both PRs and the shared commits, and the
 * refusal's detail names the parent so the sweep's disposed row carries it as the blocker's cause.
 *
 * W1-T18706 — THE BASE OF A STACK IS NOT REFUSED FOR ITS OWN CHILD. Shared commits say nothing about whose they are:
 * a base PR that passed its review waited for the PR stacked on it, because that one also holds the base's commits.
 * {@link stackedOnThisHeadSteps} reads the owner from git; whatever git leaves open is still refused.
 *
 * COST. No GitHub read is added when the caller already holds the open-PR list (the sweep's own list carries each
 * head and its review state); an open PR whose review passed at its head is never compared at all. The comparison is
 * one `git rev-list <head> --not <main>` for the PR and one for each remaining open head, after one fetch.
 */
import { step, type Steps } from "./git-push.js";
import type { PlanSafetyGit } from "./plan-pr-merge-safety.js";
import { combinedStatusRestArgs, openPrsRestArgs, ownHeadRows } from "./open-prs-rest.js";
import { REVIEW_CONTEXT } from "./review.js";

/** The ledger row a refusal writes: both PRs, the shared commits, and why. */
export const SHARED_COMMITS_REFUSED_STEP = "automerge.shared_commits_refused";
/** Every refusal detail starts with this, so a caller can tell this refusal from a declared-stack one. */
export const SHARED_COMMITS_DETAIL_PREFIX = "shared commits:";
/** The main ref the comparison reads after its fetch. */
export const SHARED_COMMITS_MAIN_REF = "refs/remotes/origin/main";

/** One other open PR's head. `reviewPassed` is known when the caller's open-PR list carries the review state. */
export interface OpenHead {
  prNumber: number;
  headSha: string;
  reviewPassed?: boolean;
}

/** An open PR whose unmerged commits this PR's head also carries, with no passing review at its own head. */
export interface SharedCommitsParent {
  prNumber: number;
  headSha: string;
  sharedCommits: string[];
}

/** `clear`: nothing shared with an unpassed open PR. `blocked`: refused, `parents` names them. `unreadable`: a git
 *  or GitHub read failed with an unpassed open PR in view, so nothing proves the head is clean and the arm holds. */
export interface SharedCommitsCheck {
  state: "clear" | "blocked" | "unreadable";
  parents: SharedCommitsParent[];
  detail?: string;
}

type RestReader = (args: string[]) => unknown;
type ReviewPassed = (head: OpenHead) => boolean | Promise<boolean>;

const short = (sha: string): string => sha.slice(0, 7);

function revList(lines: string): string[] {
  return lines.split("\n").map((line) => line.trim()).filter((line) => /^[0-9a-f]{7,64}$/.test(line));
}

function failure(res: { status: number | null; stderr?: string }): string {
  return `exit ${String(res.status)}${res.stderr ? `: ${res.stderr.trim()}` : ""}`;
}

/** The refusal sentence: each parent, its head, and the commits this PR carries from it. */
export function sharedCommitsDetail(parents: readonly SharedCommitsParent[]): string {
  return `${SHARED_COMMITS_DETAIL_PREFIX} this head carries commits of open ${parents.map((parent) =>
    `#${parent.prNumber} (head ${short(parent.headSha)}: ${parent.sharedCommits.map(short).join(", ")})`).join("; ")} ` +
    `that are not on main, and ${parents.length === 1 ? "that PR has" : "those PRs have"} no passing ${REVIEW_CONTEXT} ` +
    "at its head — merging this one would ship them unreviewed; it arms once they merge or their commits are on main";
}

/** `stacked`: git proves the other PR was built on this one. `unproven`: it does not, so the other may be the parent. */
type Stacking = { state: "stacked" | "unproven" } | { state: "unreadable"; detail: string };

/**
 * Whether open PR `other` is stacked on this one, so that the shared commits are this PR's own and its own review
 * judged them. Asked only for an `other` opened after this PR, and proven in one of two ways:
 *  - every commit of this head that is off main is on the other head too, and the heads differ: this PR carries
 *    nothing that the other adds;
 *  - the other merged this branch in: each shared commit is on this head's first-parent line, and none is on the other's.
 */
function* stackedOnThisHeadSteps(
  child: { prNumber: number; headSha: string },
  other: OpenHead,
  ownCommits: readonly string[],
  shared: readonly string[],
  git: PlanSafetyGit,
  mainRef: string,
): Steps<Stacking> {
  if (other.prNumber < child.prNumber || other.headSha === child.headSha) return { state: "unproven" };
  if (shared.length === ownCommits.length) return { state: "stacked" };
  const lines: Set<string>[] = [];
  for (const head of [child, other]) {
    const res = yield* step(() => git(["rev-list", "--first-parent", head.headSha, "--not", mainRef]));
    if (res.status !== 0) {
      return { state: "unreadable",
        detail: `could not list the first-parent commits of #${head.prNumber} (head ${short(head.headSha)}) not on main (${failure(res)})` };
    }
    lines.push(new Set(revList(res.stdout)));
  }
  const [ownLine, otherLine] = lines as [Set<string>, Set<string>];
  return { state: shared.every((sha) => ownLine.has(sha) && !otherLine.has(sha)) ? "stacked" : "unproven" };
}

/**
 * The pure comparison. `heads` are the other open PRs (the child's own row is skipped). Each head is compared in git
 * only while its review is not known to have passed; `reviewPassed` is asked only for a head that shares commits.
 */
export function* sharedUnpassedCommitsSteps(
  child: { prNumber: number; headSha: string },
  heads: readonly OpenHead[],
  git: PlanSafetyGit,
  mainRef: string,
  reviewPassed: ReviewPassed,
): Steps<SharedCommitsCheck> {
  const others = heads.filter((head) => head.prNumber !== child.prNumber && head.headSha !== "" && head.reviewPassed !== true);
  if (others.length === 0) return { state: "clear", parents: [] };
  const own = yield* step(() => git(["rev-list", child.headSha, "--not", mainRef]));
  if (own.status !== 0) {
    return { state: "unreadable", parents: [], detail: `${SHARED_COMMITS_DETAIL_PREFIX} could not list this head's commits not on main (${failure(own)})` };
  }
  const ownCommits = revList(own.stdout);
  if (ownCommits.length === 0) return { state: "clear", parents: [] };
  const parents: SharedCommitsParent[] = [];
  for (const other of others) {
    let theirs: Set<string>;
    if (other.headSha === child.headSha) {
      theirs = new Set(ownCommits);
    } else {
      const res = yield* step(() => git(["rev-list", other.headSha, "--not", mainRef]));
      if (res.status !== 0) {
        return { state: "unreadable", parents,
          detail: `${SHARED_COMMITS_DETAIL_PREFIX} could not list open #${other.prNumber}'s commits (head ${short(other.headSha)}) not on main (${failure(res)})` };
      }
      theirs = new Set(revList(res.stdout));
    }
    const shared = ownCommits.filter((sha) => theirs.has(sha));
    if (shared.length === 0) continue;
    const stacking = yield* stackedOnThisHeadSteps(child, other, ownCommits, shared, git, mainRef);
    if (stacking.state === "stacked") continue;
    if (stacking.state === "unreadable") {
      return { state: "unreadable", parents: [...parents, { prNumber: other.prNumber, headSha: other.headSha, sharedCommits: shared }],
        detail: `${SHARED_COMMITS_DETAIL_PREFIX} ${stacking.detail}` };
    }
    let passed: boolean;
    try {
      passed = (yield* step(() => reviewPassed(other))) === true;
    } catch (error) {
      // Reason: an unread review is no passing review; the parent is named with the read's failure.
      return { state: "unreadable", parents: [...parents, { prNumber: other.prNumber, headSha: other.headSha, sharedCommits: shared }],
        detail: `${SHARED_COMMITS_DETAIL_PREFIX} this head carries commits of open #${other.prNumber}, whose review at head ` +
          `${short(other.headSha)} could not be read (${String((error as Error)?.message ?? error)})` };
    }
    if (!passed) parents.push({ prNumber: other.prNumber, headSha: other.headSha, sharedCommits: shared });
  }
  return parents.length > 0 ? { state: "blocked", parents, detail: sharedCommitsDetail(parents) } : { state: "clear", parents: [] };
}

/** The ledger row of a refusal, naming the PR, each parent and the union of the shared commits. */
export function sharedCommitsRefusalRow(
  child: { prNumber: number; headSha: string },
  check: SharedCommitsCheck,
): Record<string, unknown> & { task_id: string; step: string } {
  return {
    task_id: "SWEEP",
    step: SHARED_COMMITS_REFUSED_STEP,
    pr_number: child.prNumber,
    head_sha: child.headSha,
    outcome: check.state,
    parent_pr_numbers: check.parents.map((parent) => parent.prNumber),
    parents: check.parents.map((parent) => ({ pr_number: parent.prNumber, head_sha: parent.headSha, shared_commits: parent.sharedCommits })),
    shared_commits: [...new Set(check.parents.flatMap((parent) => parent.sharedCommits))],
    reason: check.detail ?? "",
  };
}

function prTarget(prUrl: string): { owner: string; repo: string; prNumber: number } | undefined {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(prUrl.trim());
  return m ? { owner: m[1]!, repo: m[2]!, prNumber: Number(m[3]) } : undefined;
}

export interface SharedCommitsReadOptions {
  /** The caller's open-PR list this pass, when it holds one: no GitHub read is then made for heads or reviews. */
  openHeads?: readonly OpenHead[];
  /** The GitHub REST reader, for a caller that holds no open-PR list (one list read, plus one status read per
   *  open PR that shares commits and whose review is not already known). */
  rest: RestReader;
  /** git in the repository's clone. */
  git: PlanSafetyGit;
  /** Writes the refusal row; a throw is reported and never turns the refusal into an arm. */
  record: (row: Record<string, unknown> & { task_id: string; step: string }) => void;
}

/**
 * The guard as an arm reads it: find the PR's head and the other open heads, fetch them with main, compare, and
 * record a refusal. Every read that fails while an unpassed open PR is in view reads `unreadable`, which refuses.
 */
export function* sharedCommitsGuardSteps(prUrl: string, opts: SharedCommitsReadOptions): Steps<SharedCommitsCheck> {
  const target = prTarget(prUrl);
  if (!target) return { state: "unreadable", parents: [], detail: `${SHARED_COMMITS_DETAIL_PREFIX} cannot resolve ${prUrl}` };
  let heads: readonly OpenHead[];
  if (opts.openHeads !== undefined) {
    heads = opts.openHeads;
  } else {
    try {
      const rows = yield* step(() => opts.rest(openPrsRestArgs(target.owner, target.repo)));
      if (!Array.isArray(rows)) throw new Error("the open-PR list was not an array");
      heads = ownHeadRows(rows, target.owner, target.repo).flatMap((row) =>
        typeof row?.number === "number" && typeof row.head?.sha === "string" ? [{ prNumber: row.number, headSha: row.head.sha }] : []);
    } catch (error) {
      // Reason: with no open-PR list nothing shows the head is free of another PR's commits; the arm holds.
      return { state: "unreadable", parents: [], detail: `${SHARED_COMMITS_DETAIL_PREFIX} open-PR list unread (${String((error as Error)?.message ?? error)})` };
    }
  }
  const childHead = heads.find((head) => head.prNumber === target.prNumber)?.headSha;
  const candidates = heads.filter((head) => head.prNumber !== target.prNumber && head.reviewPassed !== true);
  if (candidates.length === 0) return { state: "clear", parents: [] };
  if (childHead === undefined) {
    return { state: "unreadable", parents: [], detail: `${SHARED_COMMITS_DETAIL_PREFIX} #${target.prNumber} is not in the open-PR list read` };
  }
  // One fetch brings main and each compared head into the clone; a failed fetch is named only if a comparison fails.
  const fetched = yield* step(() => opts.git(["fetch", "--no-tags", "--quiet", "origin", `+refs/heads/main:${SHARED_COMMITS_MAIN_REF}`,
    ...[target.prNumber, ...candidates.map((head) => head.prNumber)].map((n) => `refs/pull/${n}/head`)]));
  const reviewPassed: ReviewPassed = async (head) => {
    if (head.reviewPassed !== undefined) return head.reviewPassed;
    const status = (await opts.rest(combinedStatusRestArgs(target.owner, target.repo, head.headSha))) as {
      statuses?: Array<{ context?: unknown; state?: unknown }>;
    };
    if (!status || !Array.isArray(status.statuses)) throw new Error(`no combined status for ${short(head.headSha)}`);
    return status.statuses.find((entry) => entry.context === REVIEW_CONTEXT)?.state === "success";
  };
  let check = yield* sharedUnpassedCommitsSteps({ prNumber: target.prNumber, headSha: childHead }, candidates, opts.git,
    SHARED_COMMITS_MAIN_REF, reviewPassed);
  if (check.state === "unreadable" && fetched.status !== 0) check = { ...check, detail: `${check.detail}; the fetch failed (${failure(fetched)})` };
  if (check.state === "clear") return check;
  try {
    opts.record(sharedCommitsRefusalRow({ prNumber: target.prNumber, headSha: childHead }, check));
  } catch (error) {
    // Reason: the refusal stands without its row; the lost write is said aloud with its cause.
    console.warn(`shared-commits-guard: the ${SHARED_COMMITS_REFUSED_STEP} row could not be written: ${String((error as Error)?.message ?? error)}`);
  }
  return check;
}
