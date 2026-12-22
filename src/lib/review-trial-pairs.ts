import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { WORKER_PROVIDER_IDS } from "./config-schema.js";
import { appendLedgerWhole } from "./ledger.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { readModelTrialResult, readModelTrials, type ModelTrial, type ModelTrialArm } from "./model-trial.js";
import { MODEL_TRIAL_REVIEW_STEP } from "./model-trial-reviews.js";
import { readCalibrationAttemptRows, type CalibrationModel } from "./reviewer-calibration.js";
import { reviewerShadowStep } from "./reviewer-health.js";
import { liveShadowPairPorts, postedLiveReviewOf, shadowAttemptIdFor, shadowReviewArgs, shadowReviewOutcome,
  type PairVerdict, type PostedLiveReview, type ShadowPairPorts, type ShadowReviewOutcome } from "./review-shadow-pairs.js";
import { providerEligibility, workerSpawnRetiredBy } from "./worker-provider.js";

type Row = Record<string, unknown>;
type Head = { prUrl: string; headSha: string };

/** A stable draw per trial and head. A separate byte determines the order of the two shadows. */
export function modelTrialReviewDraw(trialId: string, head: Head, verdict: PairVerdict):
  { share: number; order: readonly [ModelTrialArm, ModelTrialArm] } | undefined {
  const share = verdict === "FAIL" ? 1 / 4 : 1 / 16;
  const digest = createHash("sha256").update(["model-trial-review/v1", trialId, head.prUrl, head.headSha].join("\0")).digest();
  if (digest.readUInt32BE(0) / 0x1_0000_0000 >= share) return undefined;
  return { share, order: digest[4]! < 128 ? ["baseline", "candidate"] : ["candidate", "baseline"] };
}

export interface ReviewTrialPorts extends Pick<ShadowPairPorts, "readRows" | "capacity" | "reservePercent" | "runShadow" | "clock"> {
  trials: () => readonly ModelTrial[];
  alreadyStarted: (head: Head, trial: ModelTrial) => Promise<boolean>;
  log: (row: Row) => boolean;
}

let reviewingHead = false;

/** Give a full live review's exact head to both arms of each trial that drew it. Every arm independently needs
 * subscription headroom when it starts. A durable start row prevents either arm being run twice after a restart. */
export async function reviewTrialHead(head: Head, ports: ReviewTrialPorts): Promise<void> {
  const prNumber = Number(/\/pull\/([1-9][0-9]*)$/.exec(head.prUrl)?.[1]);
  if (!Number.isSafeInteger(prNumber)) return;
  const today = ports.clock.iso().slice(0, 10);
  const trials = ports.trials().filter((trial) => trial.reviews === true && trial.closed !== true &&
    trial.startedOn <= today && today <= trial.decision.stopOn && modelTrialReviewDraw(trial.id, head, "FAIL") !== undefined);
  if (trials.length === 0) return;
  const live = (await ports.readRows()).filter((row) => row.pr_url === head.prUrl && row.head_sha === head.headSha)
    .map(postedLiveReviewOf).filter((row): row is PostedLiveReview => row !== undefined)
    .sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  if (live === undefined || reviewingHead) return;
  reviewingHead = true;
  try {
    for (const trial of trials) {
      const day = live.ts.slice(0, 10);
      if (day < trial.startedOn || day > trial.decision.stopOn) continue;
      const draw = modelTrialReviewDraw(trial.id, head, live.verdict);
      if (draw === undefined || await ports.alreadyStarted(head, trial)) continue;
      await reviewTrialPair(prNumber, live, trial, draw, ports);
    }
  } finally {
    reviewingHead = false;
  }
}

async function reviewTrialPair(prNumber: number, live: PostedLiveReview, trial: ModelTrial,
  draw: NonNullable<ReturnType<typeof modelTrialReviewDraw>>, ports: ReviewTrialPorts): Promise<void> {
  const fields = {
    step: MODEL_TRIAL_REVIEW_STEP, task_id: trial.id, trial_id: trial.id, pr_url: live.prUrl, head_sha: live.headSha,
    sample_share: draw.share, order: draw.order, live: { verdict: live.verdict, criteria: live.criteria }, live_reviewed_at: live.ts,
  };
  const arms: Partial<Record<ModelTrialArm, ShadowReviewOutcome & { model: string; review_attempt_id: string }>> = {};
  for (const arm of draw.order) {
    let capacity;
    try {
      capacity = await ports.capacity("claude");
    } catch (error) {
      ports.log({ ...fields, ...arms, outcome: "skipped", arm, headroom_percent: null, reason: `Claude capacity unreadable: ${String(error)}` });
      return;
    }
    const headroom = capacity && providerEligibility(capacity, ports.reservePercent);
    const retired = workerSpawnRetiredBy();
    if (retired !== undefined || !headroom?.eligible || headroom.lane !== undefined) {
      ports.log({ ...fields, ...arms, outcome: "skipped", arm, headroom_percent: headroom?.headroomPercent ?? null,
        reason: retired ?? headroom?.reason ?? "no measured Claude subscription headroom" });
      return;
    }
    if (arm === draw.order[0] && !ports.log({ ...fields, outcome: "started", headroom_percent: headroom.headroomPercent })) return;
    const model = trial.arms[arm].modelId;
    const attempt = shadowAttemptIdFor(prNumber);
    let outcome: ShadowReviewOutcome;
    try {
      outcome = await ports.runShadow(live, { provider: "claude", model }, attempt);
    } catch (error) {
      outcome = { verdict: null, criteria: null, costUsd: null, reason: String(error) };
    }
    arms[arm] = { ...outcome, model, review_attempt_id: attempt };
  }
  ports.log({ ...fields, ...arms, outcome: arms.baseline?.verdict && arms.candidate?.verdict ? "paired" : "unmeasured" });
}

/** Wire the same capacity reader and reserve as W1-T15448 to the pinned shadow command. The command itself
 * checks the current head, and accepts an already-merged PR only at its pinned merge head. */
export function liveReviewTrialPorts(w: Parameters<typeof liveShadowPairPorts>[0] & { registrationRoot: string }): ReviewTrialPorts {
  const stateDir = dirname(w.ledgerPath);
  const shared = liveShadowPairPorts(w);
  return {
    ...shared,
    trials: () => readModelTrials(w.registrationRoot).filter((trial) => trial.reviews === true &&
      (readModelTrialResult(stateDir, trial.id)?.status ?? "running") === "running"),
    alreadyStarted: async (head, trial) => {
      const unread: string[] = [];
      const rows = await readLedgerUnionRecords(stateDir, {
        step: MODEL_TRIAL_REVIEW_STEP, since: `${trial.startedOn}T00:00:00.000Z`,
        where: (row) => row.outcome === "started" && row.trial_id === trial.id && row.pr_url === head.prUrl && row.head_sha === head.headSha,
        onUnreadArchive: (path) => unread.push(path), onUnreadLive: (path) => unread.push(path), onUnreadDirectory: (path) => unread.push(path),
      });
      if (unread.length !== 0) throw new Error(`model trial review history unreadable: ${unread.join(", ")}`);
      return rows.length !== 0;
    },
    runShadow: async (live, model, attempt) => runTrialShadow(w, live, model, attempt),
    log: (row) => appendLedgerWhole(w.ledgerPath, { run_id: w.runId, task_id: "REVIEWER-CALIBRATION", lane: "review", ...row, step: MODEL_TRIAL_REVIEW_STEP }),
  };
}

async function runTrialShadow(w: Parameters<typeof liveShadowPairPorts>[0], live: PostedLiveReview, model: CalibrationModel,
  attempt: string): Promise<ShadowReviewOutcome> {
  const since = new Date().toISOString();
  const code = await w.reviewCommand(live.prUrl.split("/").at(-1)!, shadowReviewArgs(`${w.owner}/${w.repo}`, model, live.headSha), {
    executionMode: "semantic", reviewAttemptId: attempt, excludeProviders: WORKER_PROVIDER_IDS.filter((provider) => provider !== model.provider),
  });
  const rows = await readCalibrationAttemptRows(dirname(w.ledgerPath), attempt, since);
  const failure = rows.findLast((row) => row.step === reviewerShadowStep("review.reviewer.error", true))?.error;
  const outcome = shadowReviewOutcome(live, model, rows, { code, ...(typeof failure === "string" ? { failure } : {}) });
  // The worker's health or fallback lane can route away from the pin. Such a verdict measures neither trial model.
  const other = rows.filter((row) => row.step === reviewerShadowStep("review.reviewer", true) && row.subtype === "success")
    .find((row) => row.provider !== model.provider || (row.served_model ?? row.routed_model ?? row.model) !== model.model);
  return other === undefined ? outcome : { verdict: null, criteria: null, costUsd: outcome.costUsd, reason: "the shadow ran on another model or provider" };
}

export function reviewTrialHook(ports: ReviewTrialPorts): (head: Head) => void {
  return (head) => {
    void reviewTrialHead(head, ports).catch((error: unknown) => {
      try {
        ports.log({ step: MODEL_TRIAL_REVIEW_STEP, pr_url: head.prUrl, head_sha: head.headSha, outcome: "unread", reason: String(error) });
      } catch (ledgerError) {
        console.error(`model trial review: ${String(error)}; could not write the ledger: ${String(ledgerError)}`);
      }
    });
  };
}
