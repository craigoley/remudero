import type { MergeProbeGit } from "./merge-probe.js";
import type { BaseChangedFiles } from "./plan-pr-merge-safety.js";

/**
 * W1-T15390 — main's changed files since a PR's merge base, read from the daemon's local checkout when GitHub's
 * compare list is cut short. GitHub's compare lists at most 300 files, so a cut list proves nothing about a path past
 * it, and the sweep reads it as `distance-unknown` / `ready-unknown`: a refresh that re-runs full CI and review for a
 * PR main may never have touched. `git diff --name-only --no-renames <merge base> <main>` has no such cut, and with
 * renames off it names both sides of a rename, which the compare readers never did.
 *
 * Only a cut list is replaced. A read that fails at any step leaves the cut list in place, so the sweep keeps
 * today's refresh: this reader can turn an unknown into a measured answer, never into a skipped check.
 */
export const LOCAL_BASE_DELTA_STEP = "sweep.base_delta_local";

const SHA = /^[0-9a-f]{40,64}$/;

export interface LocalBaseDeltaTarget {
  prNumber: number;
  headSha: string;
}

export type LocalBaseDeltaRead =
  | { outcome: "read"; mainSha: string; mergeBase: string; files: string[] }
  | { outcome: "unread"; mainSha?: string; reason: string };

async function out(git: MergeProbeGit, args: readonly string[]): Promise<string | undefined> {
  const result = await git(args);
  return result.status === 0 ? result.stdout : undefined;
}

async function hasCommit(git: MergeProbeGit, sha: string): Promise<boolean> {
  return (await git(["cat-file", "-e", `${sha}^{commit}`])).status === 0;
}

/** Main's tip in the local checkout: `knownMain` when given (fetched only when the checkout lacks it), else a fresh
 *  fetch of origin's main into `refs/remotes/origin/main`. */
async function localMain(git: MergeProbeGit, knownMain: string | undefined): Promise<string | { reason: string }> {
  if (knownMain !== undefined && SHA.test(knownMain) && await hasCommit(git, knownMain)) return knownMain;
  if ((await git(["fetch", "--no-tags", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"])).status !== 0) {
    return { reason: "fetching main failed" };
  }
  if (knownMain !== undefined && SHA.test(knownMain)) {
    return await hasCommit(git, knownMain) ? knownMain : { reason: `main ${knownMain} is not in the checkout after a fetch` };
  }
  const tip = (await out(git, ["rev-parse", "refs/remotes/origin/main"]))?.trim();
  return tip !== undefined && SHA.test(tip) ? tip : { reason: "main's tip did not resolve" };
}

/** One PR's base delta from local git. Every failed step is `unread`, naming the step. */
export async function readLocalBaseDelta(git: MergeProbeGit, target: LocalBaseDeltaTarget, mainSha: string): Promise<LocalBaseDeltaRead> {
  if (!SHA.test(target.headSha)) return { outcome: "unread", mainSha, reason: "the head is not a commit sha" };
  if (!await hasCommit(git, target.headSha)) {
    await git(["fetch", "--no-tags", "--quiet", "origin", `refs/pull/${target.prNumber}/head`]);
    if (!await hasCommit(git, target.headSha)) return { outcome: "unread", mainSha, reason: "the head is not in the checkout after a fetch" };
  }
  const mergeBase = (await out(git, ["merge-base", target.headSha, mainSha]))?.trim();
  if (mergeBase === undefined || !SHA.test(mergeBase)) return { outcome: "unread", mainSha, reason: "the merge base did not resolve" };
  const listed = await out(git, ["diff", "--name-only", "-z", "--no-renames", mergeBase, mainSha, "--"]);
  if (listed === undefined) return { outcome: "unread", mainSha, reason: "the diff did not list" };
  return { outcome: "read", mainSha, mergeBase, files: listed.split("\0").filter(Boolean) };
}

/**
 * Replace every cut entry of `baseFiles` (a compare list GitHub capped) with the local read, in place. An entry that
 * is absent or already whole is left alone, and so is a cut entry whose local read fails. One ledger row per read.
 * Returns how many entries it replaced.
 */
export async function completeCutBaseFiles(
  prs: readonly LocalBaseDeltaTarget[],
  baseFiles: Map<number, BaseChangedFiles>,
  git: MergeProbeGit,
  log: (step: string, extra?: Record<string, unknown>) => void,
  knownMain?: string,
): Promise<number> {
  const cut = prs.filter((pr) => baseFiles.get(pr.prNumber)?.truncated === true);
  if (cut.length === 0) return 0;
  const main = await localMain(git, knownMain).catch((error: unknown) => ({ reason: `git threw: ${String(error)}` }));
  let replaced = 0;
  for (const pr of cut) {
    const read: LocalBaseDeltaRead = typeof main === "string"
      ? await readLocalBaseDelta(git, pr, main).catch((error: unknown) =>
        ({ outcome: "unread" as const, mainSha: main, reason: `git threw: ${String(error)}` }))
      : { outcome: "unread", reason: main.reason };
    if (read.outcome === "read") {
      baseFiles.set(pr.prNumber, { files: read.files, truncated: false });
      replaced += 1;
    }
    log(LOCAL_BASE_DELTA_STEP, {
      pr_number: pr.prNumber,
      head_sha: pr.headSha,
      main_sha: read.mainSha ?? null,
      outcome: read.outcome,
      ...(read.outcome === "read" ? { merge_base: read.mergeBase, files: read.files.length } : { reason: read.reason }),
    });
  }
  return replaced;
}
