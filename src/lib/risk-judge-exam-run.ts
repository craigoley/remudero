/** lib/risk-judge-exam-run.ts — W1-T19189: the risk judge's exam over the host's own mounts, private store and ledger. */
import { dirname, join } from "node:path";

import type { Clock } from "./clock.js";
import type { Config } from "./config.js";
import type { UsageSnapshot } from "./headroom.js";
import { readRiskCases, riskCasePrompt, riskExamStore } from "./judge-replay-settled-corpus.js";
import { appendLedger } from "./ledger.js";
import { ledgerPathFor } from "./ledger-path.js";
import { loadMounts, mountsPath, type Mount } from "./mounts.js";
import { policyPath } from "./policy.js";
import { EXAM_MAX_OUTPUT_TOKENS, examQuestions, examRefusal, runRiskExam, type Answerer } from "./risk-judge-exam.js";
import { readRiskPolicy, resolveRiskJudgeRoleMount, RISK_JUDGE_INPUT_VERSION, RISK_JUDGE_TOOLS } from "./risk-judge.js";
import { WorkerNotStartedError, type spawnWorker } from "./worker.js";

export interface RiskExamHost {
  spawn: typeof spawnWorker;
  usage: () => Promise<UsageSnapshot | undefined>;
}

/** W1-T19189: one pass of the risk judge's exam, on the live judge's own mount. A lesson is written on the stronger mount that files tasks.
 *  A failure is a ledger row and never the measurement's: the row names the kind of error only, since a message can hold a private path. */
export async function examineRiskJudge(config: Config, repoRoot: string, clock: Clock, host: RiskExamHost): Promise<void> {
  const ledgerPath = ledgerPathFor(config);
  const log = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: `RISK-JUDGE-EXAM-${clock.now()}`, task_id: "measurement-cadence", lane: "measurement-cadence", step, ...fields });
  const location = { stateDir: dirname(ledgerPath), repoRoot };
  try {
    const mounts = loadMounts(mountsPath(repoRoot));
    const judge: Mount = resolveRiskJudgeRoleMount(mounts);
    // One provider and one request for each answer, so that its cost has a known ceiling.
    const askOn = (mount: Mount): Answerer => ({ model: mount.model, answer: async (prompt, stopAfterUsd) => {
      const result = await host.spawn({ cwd: config.root, permissionMode: "bypassPermissions", settingsFile: join(repoRoot, "settings", "worker.json"), prompt,
        model: mount.model, effort: mount.effort, maxTurns: 1, maxBudgetUsd: stopAfterUsd, tools: RISK_JUDGE_TOOLS, mountProvider: "claude",
        env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(EXAM_MAX_OUTPUT_TOKENS) } });
      if (result.notStarted !== undefined) throw new WorkerNotStartedError(result.notStarted);
      return { text: result.text, ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) };
    } });
    await runRiskExam({
      ...riskExamStore(location), ...examQuestions(askOn(judge), askOn(mounts.machine_filing_judge ?? judge)),
      clock, log, cases: () => readRiskCases(location), prompt: (digest) => riskCasePrompt(location, digest),
      refusal: async () => examRefusal(await host.usage()),
      basis: { inputVersion: RISK_JUDGE_INPUT_VERSION, model: judge.model, policyLimit: readRiskPolicy(policyPath(repoRoot)).confidenceThreshold },
    });
  } catch (error) {
    log("risk_judge.exam_failed", { error: (error as Error)?.name ?? "unknown" });
  }
}
