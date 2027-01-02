/**
 * W1-T20718: a secret the finished files no longer hold does not stay in the commits below them.
 *
 * The harness commits each repair on top of the build. A repair that took a secret out left it in the commit underneath, so
 * the scan rightly refused the push, and every later run resumed the same commits. Nothing here changes what the scan reads:
 * only commits origin does not have are joined, only when the scan refuses them, and only when it accepts the joined commit.
 */
import { scanUnpublishedCommits } from "./git-push.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export type JoinedHistory =
  | { outcome: "joined"; commits: number; dropped_head: string; head: string; found: string[] }
  | { outcome: "still-there"; commits: number; found: string[] }
  | { outcome: "unread"; reason: string };

/** Join this worktree's unpublished commits into one when only the older ones hold a secret. `undefined`: nothing to do. */
export async function joinCommitsThatHeldASecret(worktreePath: string, branch: string): Promise<JoinedHistory | undefined> {
  const git = async (args: string[]) => (await hostWorktreeGitAsync(worktreePath, args)).trim();
  const holds = (args: string[]) => git(args).then(() => true, () => false);
  try {
    const head = await git(["rev-parse", "HEAD"]);
    const own = (await git(["rev-list", "--no-merges", head, "--not", "--remotes=origin"])).split("\n").filter(Boolean);
    // An open merge has two parents to keep; the commit that ends it comes back through here.
    if (own.length < 2 || await holds(["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])) return undefined;
    const found = await scanUnpublishedCommits(worktreePath, head);
    if (found.length === 0) return undefined;
    const main = await git(["merge-base", "origin/main", head]);
    const pushed = `refs/remotes/origin/${branch}`;
    const onPushed = await holds(["merge-base", "--is-ancestor", pushed, head]);
    const parents = !onPushed ? [main] : await holds(["merge-base", "--is-ancestor", main, pushed]) ? [pushed] : [pushed, main];
    const joined = await git(["commit-tree", `${head}^{tree}`, ...parents.flatMap((parent) => ["-p", parent]),
      "-m", await git(["show", "--no-patch", "--format=%B", own[0]!])]);
    if ((await scanUnpublishedCommits(worktreePath, joined)).length > 0) return { outcome: "still-there", commits: own.length, found };
    await git(["update-ref", "HEAD", joined, head]);
    return { outcome: "joined", commits: own.length, dropped_head: head, head: joined, found };
  } catch (error) {
    // The push still runs its own scan, so an unread history is published by nobody.
    return { outcome: "unread", reason: String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160) };
  }
}
