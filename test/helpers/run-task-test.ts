import { runFixRung as runFixRungProduction } from "../../src/run-task.js";
import type { MergedTypecheckPorts } from "../../src/lib/merge-probe.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";

export * from "../../src/run-task.js";
export { runDiagnoseThenRetry } from "../../src/lib/classify.js";

type FixRungArgs = Parameters<typeof runFixRungProduction>;

/** The typecheck a helper-driven round answers when its caller injected none: a clean run, so no round spawns the harness tsc. */
export const cleanTypecheckPort: NonNullable<MergedTypecheckPorts["typecheck"]> = async () =>
  ({ status: 0, output: "", timedOut: false });

/**
 * The caller's options with a clean typecheck port filled in when they gave none; every other option and port stays as given.
 * The SAME object is returned: a legacy rung test rebinds fields such as `worktreePath` on it while the rung runs, and a copy
 * would never see them.
 */
export function withDefaultTypecheckPort(options: FixRungArgs[0]): FixRungArgs[0] {
  if (options.partialRepairTypecheck?.typecheck !== undefined) return options;
  options.partialRepairTypecheck = { ...options.partialRepairTypecheck, typecheck: cleanTypecheckPort };
  return options;
}

/** The helper rung over a given production rung, so a test can stand in for the rung and read the options it was handed. */
export function rungWithDefaultTypecheck(rung: typeof runFixRungProduction) {
  return async (...args: FixRungArgs) => {
    const options = withDefaultTypecheckPort(args[0]);
    // Older shell-less rung fixtures have no Git metadata. Give the new round gate its
    // fixture head and an empty round diff, while preserving real Git in repository-backed
    // tests and all explicitly injected scope-amendment readers.
    if (options.deps.scopeAmendmentGit === undefined && !existsSync(join(options.worktreePath, ".git"))) {
      options.deps.scopeAmendmentGit = async (worktree, gitArgs, gitOptions) => {
        if (gitArgs.length === 2 && gitArgs[0] === "rev-parse" && gitArgs[1] === "HEAD") {
          return options.initialReview?.headSha ?? "fixture-round-start";
        }
        if (gitArgs[0] === "diff" && gitArgs[1] === "--no-renames" && gitArgs[2] === "--text" &&
          gitArgs[3] === "--unified=1000000") return "";
        return hostWorktreeGitAsync(worktree, gitArgs, gitOptions);
      };
    }
    return rung(options);
  };
}

/**
 * Legacy rung tests pin the pre-W1-T7096 stopping behaviour. They wire NO progress judge, so the rung
 * uses its announced former-bound stand-in, which rules "escalate" at exactly the sites the fixed rung
 * stopped (a reached bound, an unchanged tree, a ci-log or review false-block). Tests for the judge-led
 * path inject their own `fixProgressJudge`.
 */
export const runFixRung = rungWithDefaultTypecheck(runFixRungProduction);

/**
 * W1-T7096 judge-led fixtures: an explicit TEST judge that stops at the fixture's former ceiling, so a test
 * pins that the JUDGE (not a snapshot or a counter) chose the stop. Import as `runFixRungJudged`.
 */
export const fixtureCeilingJudge: import("../../src/lib/fix-progress-judge.js").FixProgressJudge = async (input) => {
  if (input.formerCeiling !== undefined && input.rounds.length >= input.formerCeiling) {
    return {
      verdict: "escalate",
      loop: `fixture-selected former ceiling ${input.formerCeiling}`,
      reason: "the fixture's judge chose an explicit human handoff at its former bound",
    };
  }
  return { verdict: "continue", reason: "the fixture's judge permits the next test round" };
};

export async function runFixRungJudged(...args: Parameters<typeof runFixRungProduction>) {
  const options = withDefaultTypecheckPort(args[0]);
  return runFixRungProduction({
    ...options,
    deps: { ...options.deps, fixProgressJudge: options.deps.fixProgressJudge ?? fixtureCeilingJudge },
  });
}
