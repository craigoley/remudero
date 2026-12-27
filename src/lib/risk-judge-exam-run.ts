/** lib/risk-judge-exam-run.ts — W1-T19189, W1-T19191: the risk judge's exam and its learned judge over the host's own mounts, private store and ledger. */
import { dirname, join } from "node:path";

import { systemClock, type Clock } from "./clock.js";
import type { Config } from "./config.js";
import type { UsageSnapshot } from "./headroom.js";
import { readRiskCases, riskCasePrompt, riskExamStore, type SettledCorpusLocation } from "./judge-replay-settled-corpus.js";
import { appendLedger } from "./ledger.js";
import { readLedgerUnionRawLinesAsync } from "./ledger-union.js";
import { ledgerPathFor } from "./ledger-path.js";
import { loadMounts, mountsPath, type Mount } from "./mounts.js";
import { policyPath } from "./policy.js";
import { askFaultsAgain, EXAM_MAX_OUTPUT_TOKENS, examQuestions, examRefusal, runRiskExam, type Answerer, type ExamPorts, type ExamState } from "./risk-judge-exam.js";
import { afterGoodTrial, judgeBasis, learnedJudgeInForce, PROOF_EVERY_MS, reviewLearnedJudge, ruleWithLearnedJudge, sameBasis, withoutLearnedJudge } from "./risk-judge-trial.js";
import {
  answeringModel, parseRiskJudgeResponse, readRiskPolicy, resolveRiskJudgeRoleMount, RISK_JUDGE_TOOLS, type RiskJudgeOrchestratorDeps,
  type RiskJudgeSpendCollector, type RiskPolicy,
} from "./risk-judge.js";
import { WorkerNotStartedError, type spawnWorker } from "./worker.js";

export interface RiskExamHost {
  spawn: typeof spawnWorker;
  usage: () => Promise<UsageSnapshot | undefined>;
}

/** One question to the model of `mount`, with no tools. A start that the host withheld is an error, never an empty answer. */
export const askOnMount = (spawn: typeof spawnWorker, mount: Mount, at: { cwd: string; settingsFile: string; signal?: AbortSignal; maxBudgetUsd?: number; env?: Record<string, string> }) =>
  async (prompt: string): Promise<{ text: string; numTurns: number; costUsd?: number; model?: string }> => {
    const result = await spawn({ ...at, permissionMode: "bypassPermissions", prompt, model: mount.model, effort: mount.effort, maxTurns: mount.maxTurns,
      tools: RISK_JUDGE_TOOLS, ...(mount.provider === undefined ? {} : { mountProvider: mount.provider }) });
    if (result.notStarted !== undefined) throw new WorkerNotStartedError(result.notStarted);
    const model = answeringModel(result);
    return { text: result.text, numTurns: result.numTurns, ...(model === undefined ? {} : { model }), ...(result.costUsd === undefined ? {} : { costUsd: result.costUsd }) };
  };

/** W1-T19189, W1-T19191: judge the learned judge, then one pass of the exam, on the live judge's own mount. A lesson is written on
 *  the stronger mount that files tasks. A failure is a ledger row, never the measurement's: it names the kind of error only,
 *  since a message can hold a private path. */
export async function examineRiskJudge(config: Config, repoRoot: string, clock: Clock, host: RiskExamHost): Promise<void> {
  const ledgerPath = ledgerPathFor(config);
  const log = (step: string, fields: Record<string, unknown>) =>
    appendLedger(ledgerPath, { run_id: `RISK-JUDGE-EXAM-${clock.now()}`, task_id: "measurement-cadence", lane: "measurement-cadence", step, ...fields });
  const location = { stateDir: dirname(ledgerPath), repoRoot };
  try {
    const policy = readRiskPolicy(policyPath(repoRoot));
    if (policy.learnedJudge === false) return;
    const mounts = loadMounts(mountsPath(repoRoot));
    const judge: Mount = resolveRiskJudgeRoleMount(mounts);
    // One provider and one request for each answer, so that its cost has a known ceiling.
    const askOn = (mount: Mount): Answerer => ({ model: mount.model, answer: (prompt, stopAfterUsd) => askOnMount(host.spawn, { ...mount, provider: "claude", maxTurns: 1 },
      { cwd: config.root, settingsFile: join(repoRoot, "settings", "worker.json"), maxBudgetUsd: stopAfterUsd, env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(EXAM_MAX_OUTPUT_TOKENS) } })(prompt) });
    const ports: ExamPorts = {
      ...riskExamStore(location), ...examQuestions(askOn(judge), askOn(mounts.machine_filing_judge ?? judge)),
      clock, log, cases: () => readRiskCases(location), prompt: (digest) => riskCasePrompt(location, digest),
      refusal: async () => examRefusal(await host.usage()), basis: judgeBasis(judge.model, policy),
    };
    await checkLearnedJudge(ports, async (sinceTs) => {
      const read = await readLedgerUnionRawLinesAsync(location.stateDir, { refuseIncomplete: true, sinceTs, step: ["risk_judge.decision", "risk_judge.recorded", "risk_judge.stop_checked"] });
      if (!read.ok) throw new Error("ledger-unavailable");
      return read.rawLines.map((line) => JSON.parse(line) as Record<string, unknown>);
    });
    await runRiskExam(ports);
  } catch (error) {
    log("risk_judge.exam_failed", { error: (error as Error)?.name ?? "unknown" });
  }
}

/** W1-T19191: end a trial, bring the judge before it back, or ask the known faults again when a week has gone by. */
export async function checkLearnedJudge(ports: ExamPorts, rowsSince: (sinceTs: string) => Promise<Record<string, unknown>[]>): Promise<void> {
  const state = ports.readState();
  const { learned } = state;
  if (learned === undefined) return;
  const change = (to: string, reason: string, next: ExamState, fields: Record<string, unknown> = {}): void => {
    ports.writeState(next);
    ports.log("risk_judge.learned_changed", { learned: learned.name, learned_round: learned.round, from: learned.phase, to, reason, now_rules: next.learned?.name ?? "policy", ...fields });
  };
  if (!sameBasis(learned.basis, ports.basis)) {
    const { learned: _dropped, barredLimit: _limit, ...rest } = state;
    return change("off", "the prompt version, the model or the policy limit is not the one it was tried with", rest);
  }
  const review = reviewLearnedJudge(learned, await rowsSince(learned.since), ports.clock.now());
  if (review.result === "goes-back") return change("back", review.reason, withoutLearnedJudge(state, review.bar, ports.clock.iso()), review.counts);
  if (review.result === "ends-well") return change("live", review.reason, afterGoodTrial(state, learned), review.counts);
  if (ports.clock.now() - Date.parse(learned.provenAt) < PROOF_EVERY_MS) return;
  const proof = await askFaultsAgain(ports, learned.setup);
  if (proof.kind === "lost") return change("back", proof.reason, withoutLearnedJudge(state, true, ports.clock.iso()), { ...proof.counts, cost_usd: proof.costUsd });
  if (proof.kind === "held") ports.writeState({ ...state, learned: { ...learned, provenAt: ports.clock.iso() } });
  ports.log("risk_judge.learned_checked", { learned: learned.name, learned_round: learned.round, phase: learned.phase, result: proof.kind, reason: proof.reason, ...review.counts,
    ...(proof.kind === "held" ? { ...proof.counts, cost_usd: proof.costUsd } : {}) });
}

/** W1-T19191: the learned judge's word on one head of a live gate. It is looked up for each ruling, so a way back needs no restart. */
export function learnedJudgeForHead(opts: {
  location: SettledCorpusLocation; policy: () => RiskPolicy; mount: () => Mount; headSha: string; prompt: () => string | undefined;
  spawn: typeof spawnWorker; at: () => { cwd: string; settingsFile: string; signal?: AbortSignal }; spend: RiskJudgeSpendCollector; clock?: Clock;
}): NonNullable<RiskJudgeOrchestratorDeps["learned"]> {
  return async (old, readDiff) => {
    const policy = opts.policy();
    const mount = opts.mount();
    const learned = learnedJudgeInForce(opts.location, judgeBasis(mount.model, policy), policy, (opts.clock ?? systemClock).now());
    if (learned === undefined) return { ...old, fields: {} };
    return ruleWithLearnedJudge(learned, old, { headSha: opts.headSha, prompt: opts.prompt(), ...(readDiff === undefined ? {} : { readDiff }) }, async (prompt) => {
      const reply = await askOnMount(opts.spawn, mount, opts.at())(prompt);
      opts.spend.record({ costUsd: reply.costUsd ?? 0, numTurns: reply.numTurns, model: mount.model, effort: mount.effort, attempts: 1 });
      const outcome = parseRiskJudgeResponse(reply.text);
      if (outcome.kind !== "parsed") throw new Error("its reply held no ruling");
      // Without the model that answered, no second company can be asked about a stop of this judge, and it would stand for good.
      return { ...outcome.verdict, ...(reply.model === undefined ? {} : { servedModel: reply.model }) };
    });
  };
}
