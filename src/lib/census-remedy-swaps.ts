/**
 * The call swaps a census prescribes as its own remedy. The rename-dodge gate refuses a fix round that renames a name
 * an unchanged test or script still spells, because a census regex that stops seeing a site looks just like a fix.
 * A swap listed here is not that: the census names `to` as the remedy for `from`, and `from` keeps its definition, so
 * every unchanged reader of `from` still reads it. The gate drops the refusal only when the round's tree still exports
 * both functions in `definedIn`. This module imports nothing, so a census owner declares a pair without touching
 * the gate. A test pins each entry to its `censuses`: each file must exist and name both functions.
 */
export interface CensusRemedySwap {
  /** The function a census refuses on its reach. */
  from: string;
  /** The function the census prescribes in place of `from`. */
  to: string;
  /** The repo path of the module that exports both. */
  definedIn: string;
  /** The repo paths of the census suites that prescribe the swap. */
  censuses: readonly string[];
}

export const CENSUS_REMEDY_SWAPS: readonly CensusRemedySwap[] = [
  {
    from: "hostWorktreeGit",
    to: "hostWorktreeGitAsync",
    definedIn: "src/lib/worktree-git.ts",
    censuses: [
      "test/no-daemon-loop-path-calls-the-synchronous-worktree-git-leaf.test.ts",
      "test/no-daemon-loop-path-reaches-a-synchronous-spawn.test.ts",
    ],
  },
];

/** The entry that declares exactly `from` → `to`, or undefined when none does. */
export function declaredRemedySwap(from: string, to: string): CensusRemedySwap | undefined {
  return CENSUS_REMEDY_SWAPS.find((swap) => swap.from === from && swap.to === to);
}
