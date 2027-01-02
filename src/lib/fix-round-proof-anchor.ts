/**
 * W1-T16295: a fix round never stops matching a `grep:` proof the task's own acceptance holds at the round's start.
 *
 * A round that loses the line a grep proof matches leaves the reviewer's executor reading zero matches, so the push,
 * the CI run and the review are spent before the judge says so. Test paths retain the reviewer's unique-basename
 * identity across placement moves. This leaf evaluates each `grep: <pattern> in <path>` proof with the executor's form (basic
 * regex, binary as text) at the round's start and at the candidate, and refuses the round that loses one.
 *
 * INVARIANT held-proofs-keep-todays-gates: a round that loses no matching grep proof meets exactly the hook it met before.
 * EXEMPT: a proof the round's report amends with a `grep:` pattern and path that match at the candidate.
 *
 * W1-T20656 adds the same protection for a `unit test:` proof, as its own guard: {@link readProofTestLossRefusal}.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseProofAmendmentProposal } from "./proof-amendment.js";
import { parseWhitelistedProof, workerProofTitles } from "./review.js";
import { isBasenameEligibleTestPath, resolveTestPath } from "./test-path-resolver.js";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

export const PROOF_ANCHOR_LOST = "fix-round-proof-anchor-lost:";
export const PROOF_TEST_LOST = "fix-round-proof-test-lost:";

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
  worktree: string, ref: string | undefined, { pattern, path }: { pattern: string; path: string }, form: "-G" | "-F" = "-G",
): Promise<boolean | undefined> {
  try {
    // Test placement preserves a unique basename, just as the reviewer's proof resolver does.
    // Read the candidate afresh: before commit it includes untracked additions and excludes deletions.
    if (isBasenameEligibleTestPath(path)) {
      const listed = await hostWorktreeGitAsync(worktree, ref === undefined
        ? ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "test/"]
        : ["ls-tree", "-r", "--name-only", "-z", ref, "--", "test/"], { maxBuffer: 1 << 26 });
      const paths = listed.split("\0").filter((entry) => entry && (ref !== undefined || existsSync(join(worktree, entry))));
      const resolution = resolveTestPath(path, {
        root: worktree, tree: ref, cache: new Map(),
        git: { treeSha: () => ref ?? "worktree", listTestTree: () => paths },
      });
      if ("path" in resolution) path = resolution.path;
    }
    const args = ref === undefined
      ? ["grep", "-q", form, "--text", "--untracked", "-e", pattern, "--", path]
      : ["grep", "-q", form, "--text", "-e", pattern, ref, "--", path];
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

/**
 * W1-T20656: the refusal for a round that removes the test one of the task's `unit test:` proofs names, or undefined. A round
 * that answers a red check by deleting that test turns the check green and leaves the reviewer with no test to run.
 *
 * The title is searched as literal text in every file under test/, as the executor reads it. A proof that names a test file's
 * path is the test-deletion guard's, and prose names no test. A PROOF_AMENDMENT whose new proof matches at the candidate answers it.
 *
 * INVARIANT a-moved-proof-test-is-kept: a round that moves the named test to another file under test/ loses nothing.
 */
export async function readProofTestLossRefusal(
  worktree: string, base: string, head: "HEAD" | undefined, proofs: readonly string[], report: string = "",
): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const holds = (ref: string | undefined, proof: string): Promise<boolean | undefined> => {
    const grep = grepProofTarget(proof);
    if (grep) return grepProofMatches(worktree, ref, grep);
    const title = workerProofTitles([{ claim: "", proof }])[0];
    return title === undefined ? Promise.resolve(undefined) : grepProofMatches(worktree, ref, { pattern: title, path: "test" }, "-F");
  };
  const amendments = parseProofAmendmentProposal(report);
  try {
    for (const proof of new Set(proofs.map((text) => text.trim()))) {
      if (grepProofTarget(proof) || await holds(base, proof) !== true || await holds(head, proof) !== false) continue;
      const answers = await Promise.all(amendments.filter((entry) => entry.oldProof.trim() === proof).map((entry) => holds(head, entry.newProof)));
      if (answers.includes(true)) continue;
      return `${PROOF_TEST_LOST} the round removes the test the acceptance proof "${proof}" names, which a file under test/ held at the round's start`;
    }
    return undefined;
  } catch {
    // As above: only an unreadable worktree reaches here, and the scope and push guards own it.
    return undefined;
  }
}
