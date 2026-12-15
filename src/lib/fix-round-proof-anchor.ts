/**
 * W1-T16295: a fix round never stops matching a `grep:` proof the task's own acceptance holds at the round's start.
 *
 * A round that moves the line a grep proof matches (a test title, say) into a file the proof does not name leaves the
 * reviewer's executor reading zero matches, so the push, the CI run and the review are spent before the judge says
 * so. This leaf evaluates each of the task's `grep: <pattern> in <path>` proofs with the executor's own form (basic
 * regex, binary as text) at the round's start and at the candidate, and refuses the round that loses one.
 *
 * INVARIANT held-proofs-keep-todays-gates: a round that loses no matching grep proof meets exactly the hook it met before.
 * EXEMPT: a proof the round's report amends with a `grep:` pattern and path that match at the candidate.
 */
import { parseProofAmendmentProposal } from "./proof-amendment.js";
import { parseWhitelistedProof } from "./review.js";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

export const PROOF_ANCHOR_LOST = "fix-round-proof-anchor-lost:";

function grepProofTarget(proof: string): { pattern: string; path: string } | undefined {
  const parsed = parseWhitelistedProof(proof);
  // The anchor checks presence. Absence, a match count, and author-selected argv need different semantics.
  if (parsed?.kind !== "grep" || parsed.command !== "grep" || parsed.absent ||
      parsed.minMatches !== undefined || parsed.authorSelectedArgv) return undefined;
  return { pattern: parsed.args.at(-2)!, path: parsed.args.at(-1)! };
}

/** Whether the target matches at `ref` (the worktree, untracked files included, when `ref` is undefined).
 *  Undefined means git could not answer. */
async function grepProofMatches(
  worktree: string, ref: string | undefined, { pattern, path }: { pattern: string; path: string },
): Promise<boolean | undefined> {
  const args = ref === undefined
    ? ["grep", "-q", "-G", "--text", "--untracked", "-e", pattern, "--", path]
    : ["grep", "-q", "-G", "--text", "-e", pattern, ref, "--", path];
  try {
    await hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
    return true;
  } catch (error) {
    if (error instanceof WorktreePointerRefusedError) throw error;
    // git grep exits 1 for "no match"; any other failure is an unanswered read, never a refusal.
    return (error as { code?: unknown } | null)?.code === 1 ? false : undefined;
  }
}

/**
 * The refusal for the round from `base` to `head` (the committed HEAD) or to the worktree, or undefined. `report` is
 * the round's report text, read for the PROOF_AMENDMENT block {@link parseProofAmendmentProposal} parses.
 */
export async function readProofAnchorRefusal(
  worktree: string, base: string, head: "HEAD" | undefined, proofs: readonly string[], report: string = "",
): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const amendments = parseProofAmendmentProposal(report);
  try {
    for (const proof of new Set(proofs.map((text) => text.trim()))) {
      const target = grepProofTarget(proof);
      if (!target || await grepProofMatches(worktree, base, target) !== true) continue;
      if (await grepProofMatches(worktree, head, target) !== false) continue;
      const amended = amendments.filter((entry) => entry.oldProof.trim() === proof);
      let answered = false;
      for (const entry of amended) {
        const replacement = grepProofTarget(entry.newProof);
        if (replacement && await grepProofMatches(worktree, head, replacement) === true) {
          answered = true;
          break;
        }
      }
      if (answered) continue;
      return `${PROOF_ANCHOR_LOST} the round stops matching the acceptance proof "${proof}" at ${target.path}, which matched at the round's start`;
    }
    return undefined;
  } catch {
    // grepProofMatches answers every git failure itself and rethrows only WorktreePointerRefusedError, so only that
    // reaches here: a worktree that became unreadable during a worker run is handled by the existing scope and push guards.
    return undefined;
  }
}
