import { configureGithubInstallationBudget, githubInstallationBudget } from "#src/lib/github-transport.js";

/**
 * This process leaves 1.5 s between two GitHub reads. A test whose reads all end at a stub `gh` has no rate limit to
 * protect, so it only waits. This takes the gap away and returns the call that puts it back; run that in `finally`
 * or `t.after`, because test files can share one process. The gap itself is tested in
 * test/github/the-read-gap-follows-the-installation-budget.test.ts.
 */
export function removeGithubReadGap(): () => void {
  const previous = githubInstallationBudget();
  configureGithubInstallationBudget({ ...previous, consumers: 1, readGapMs: () => 0 });
  return () => configureGithubInstallationBudget(previous);
}
