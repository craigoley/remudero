/**
 * W1-T15496: a fix round never deletes or rewrites a source line that states an `INVARIANT` origin/main holds.
 *
 * OBSERVED 2026-11-30 on #21339: chasing a reviewer finding, a fix round deleted "INVARIANT scope-evidence-unchanged"
 * from src/lib/test-slot.ts and loosened the guard it named. Loosening a guard needs the operator's yes, and a fix
 * round cannot give one. This leaf reads the round's own diff and names every main-held invariant line it drops.
 *
 * INVARIANT invariant-drop-refused: a round whose tree drops a line that carries `INVARIANT` and that both its start
 * and origin/main hold never commits or pushes; the refusal names the file and the line.
 * INVARIANT kept-invariants-land: a round that keeps every main-held invariant line, edits only lines the PR itself
 * added, or merges main where main dropped the line, lands exactly as before.
 */
import { readFile as readTextFile } from "node:fs/promises";
import { join } from "node:path";
import { hostWorktreeGitAsync, WorktreePointerRefusedError } from "./worktree-git.js";

export const INVARIANT_DROP = "fix-round-invariant-drop:";

/** The trimmed lines of `text` that state an invariant: the word INVARIANT, whole and in capitals. */
export function invariantLines(text: string): Set<string> {
  return new Set(text.split("\n").filter((line) => /(^|[^A-Za-z0-9_])INVARIANT([^A-Za-z0-9_]|$)/.test(line))
    .map((line) => line.trim()));
}

/** One changed file's three versions; `undefined` is a file that version does not hold. */
export interface InvariantDropFile { path: string; start?: string; main?: string; after?: string }

/** Every invariant line the round's start and main both hold that the round's tree no longer holds. */
export function droppedInvariants(files: readonly InvariantDropFile[]): string[] {
  const dropped: string[] = [];
  for (const { path, start, main, after } of files) {
    if (start === undefined || main === undefined) continue;
    const held = invariantLines(main);
    const kept = invariantLines(after ?? "");
    for (const line of invariantLines(start)) if (held.has(line) && !kept.has(line)) dropped.push(`${path}: "${line}"`);
  }
  return dropped;
}

export function invariantDropRefusal(dropped: readonly string[]): string | undefined {
  return dropped.length === 0 ? undefined : `${INVARIANT_DROP} the round drops a main-held invariant at ${dropped.join("; ")}`;
}

const MAIN = "refs/remotes/origin/main";

/**
 * The refusal for the round from `base` to `head` (the committed HEAD) or to the worktree, or undefined. The check
 * reads src/ and scripts/ only, where code states its invariants. A worktree without origin/main has no main-held line
 * to keep, so nothing is refused there.
 */
export async function readInvariantDropRefusal(worktree: string, base: string, head?: "HEAD"): Promise<string | undefined> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(base)) return undefined;
  const git = (args: string[]) => hostWorktreeGitAsync(worktree, args, { maxBuffer: 1 << 26 });
  const show = (ref: string, path: string): Promise<string | undefined> =>
    git(["show", `${ref}:${path}`]).then((text) => text, () => undefined /* deliberate: that version does not hold the file */);
  try {
    const hasMain = await git(["rev-parse", "--verify", "--quiet", MAIN]).then(() => true, (error: unknown) => {
      if (error instanceof WorktreePointerRefusedError) throw error;
      return false; // deliberate: git exits 1 when origin/main is absent
    });
    if (!hasMain) return undefined;
    const revision = head === undefined ? [base] : [base, head];
    const changed = (await git(["diff", "--name-only", "--no-renames", "-z", ...revision, "--", "src/", "scripts/"]))
      .split("\0").filter(Boolean);
    const files: InvariantDropFile[] = [];
    for (const path of changed) {
      const after = head ? await show(head, path)
        : await readTextFile(join(worktree, path), "utf8").then((text) => text, () => undefined /* deliberate: the round deleted it */);
      files.push({ path, start: await show(base, path), main: await show(MAIN, path), after });
    }
    return invariantDropRefusal(droppedInvariants(files));
  } catch (error) {
    // A worktree that became unreadable during a worker run is handled by the existing scope and push guards.
    if (error instanceof WorktreePointerRefusedError) return undefined;
    throw error;
  }
}
