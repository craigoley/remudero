import { runFixRung as runFixRungProduction } from "../../src/run-task.js";
import type { MergedTypecheckPorts } from "../../src/lib/merge-probe.js";

export * from "../../src/run-task.js";
export { runDiagnoseThenRetry } from "../../src/lib/classify.js";

/**
 * Legacy rung tests pin the pre-W1-T7096 stopping behaviour. They wire NO progress judge, so the rung
 * uses its announced former-bound stand-in, which rules "escalate" at exactly the sites the fixed rung
 * stopped (a reached bound, an unchanged tree, a ci-log or review false-block). Tests for the judge-led
 * path inject their own `fixProgressJudge`.
 */
type FixRungArgs = Parameters<typeof runFixRungProduction>;

/** The typecheck a helper-driven round answers when its caller injected none: a clean run, so no round spawns the harness tsc. */
export const cleanTypecheckPort: NonNullable<MergedTypecheckPorts["typecheck"]> = async () =>
  ({ status: 0, output: "", timedOut: false });

/** The options with a clean typecheck port filled in when the caller gave none; every other option and port stays as given. */
export function withDefaultTypecheckPort(options: FixRungArgs[0]): FixRungArgs[0] {
  if (options.partialRepairTypecheck?.typecheck !== undefined) return options;
  return { ...options, partialRepairTypecheck: { ...options.partialRepairTypecheck, typecheck: cleanTypecheckPort } };
}

/** The helper rung over a given production rung, so a test can stand in for the rung and read the options it was handed. */
export function rungWithDefaultTypecheck(rung: typeof runFixRungProduction) {
  return async (...args: FixRungArgs) => rung(withDefaultTypecheckPort(args[0]));
}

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
