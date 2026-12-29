/**
 * A build may ask to add an older test that its own change broke to its task's files.
 *
 * OBSERVED 2026-12-24 to 2026-12-26: before a pull request opens, the build's worker is told which older tests it broke. In 18
 * of 246 fleet builds it edited such a test and the edit was dropped, because the task's files do not name the test. 15 of
 * those pull requests then needed a repair, 34 of the 114 repair rounds.
 *
 * Operator-approved 2026-12-26 as part of the trial of W1-T19002, which ends for builds at {@link BUILD_TEST_SCOPE_TRIAL_END_MS}:
 * INVARIANT build-test-only-when-broken: each file is a test main holds, that the pre-open gate saw pass on main and fail with this change.
 * INVARIANT build-test-keeps-its-assertions: an edit that removes or changes an assertion or an expected value of main's is
 * never asked for. One such edit ends the ask for all of them, since the pull request would open red anyway.
 * The build saves its work and stops as it does for a file it imports. The record's amendment, CI and the review are unchanged.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { readExpectationRewriteRefusal } from "./ci-remedy-execution.js";
import { ASSERTION_TEST_FILE, readAssertionDropRefusal, type ReplacedPin } from "./fix-round-assertion-drop.js";
import { porcelainChangedPaths } from "./porcelain-status.js";
import { BROKEN_SUITE_STEP } from "./preopen-gate-health.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/** Three weeks from the operator's approval of W1-T19002, 2026-12-25 21:05Z: one week, extended by two on 2026-12-28.
 *  After it a build asks for no test. */
export const BUILD_TEST_SCOPE_TRIAL_END_MS = Date.parse("2027-01-15T21:05:00Z");

/** The older tests among the steps a pre-open gate failed: each passed on main and failed with the build's change. */
export const brokenOlderTests = (failedSteps: readonly string[]): string[] =>
  failedSteps.filter((step) => step.startsWith(BROKEN_SUITE_STEP)).map((step) => step.slice(BROKEN_SUITE_STEP.length));

/** Whether this build may ask at all. A machine-filed record goes back to the filing judge when its files grow, which would hold
 *  the finished build, so its pull request opens as before. A build asks once: one that already went on from saved work does not. */
export function buildMayAskForTests(build: { files?: readonly string[]; author_class?: string; harnessOwnsGit: boolean; askedBefore: boolean }, nowMs: number): boolean {
  return nowMs < BUILD_TEST_SCOPE_TRIAL_END_MS && build.harnessOwnsGit && !build.askedBefore &&
    build.author_class !== "machine" && (build.files ?? []).length > 0;
}

export type BuildTestAsk = { paths: string[]; refused?: undefined } | { paths: string[]; refused: string };

/** The broken older tests this build edited and could not commit, and why it may not ask for them, if it may not. Undefined
 *  when it left no such edit. Whatever cannot be read refuses the ask. */
export async function buildTestsToAskFor(input: {
  worktreePath: string; headSha: string; broken: readonly string[]; undeclared: (paths: string[]) => string[]; replaced?: readonly ReplacedPin[];
}): Promise<BuildTestAsk | undefined> {
  const { worktreePath, headSha, broken } = input;
  const git = (args: string[]) => hostWorktreeGitAsync(worktreePath, args, { maxBuffer: 1 << 26 });
  if (broken.length === 0) return undefined;
  try {
    const changed = porcelainChangedPaths(await git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all"]));
    const paths = input.undeclared(broken.filter((path) => changed.includes(path) && ASSERTION_TEST_FILE.test(path))).sort();
    if (paths.length === 0) return undefined;
    const onMain = (await git(["--literal-pathspecs", "ls-tree", "-rz", "--name-only", "refs/remotes/origin/main", "--", ...paths])).split("\0");
    const gone = paths.filter((path) => !onMain.includes(path) || lstatSync(join(worktreePath, path), { throwIfNoEntry: false })?.isFile() !== true);
    if (gone.length > 0) return { paths, refused: `not a test that both main and the build hold: ${gone.join(", ")}` };
    const unread: string[] = [];
    const refused = await readAssertionDropRefusal(worktreePath, headSha, undefined, [], input.replaced) ??
      await readExpectationRewriteRefusal(git, worktreePath, headSha, undefined, undefined, (error) => { unread.push(error); }, input.replaced);
    return refused === undefined && unread.length === 0 ? { paths } : { paths, refused: refused ?? `the edits could not be read: ${unread.join("; ")}` };
  } catch (error) {
    return { paths: [...broken], refused: `the edits could not be read: ${String(error)}` }; // the pull request opens as before
  }
}
