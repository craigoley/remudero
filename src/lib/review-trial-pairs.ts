/**
 * lib/review-trial-pairs.ts — both models of a registered trial review the heads the live reviewer has just judged.
 *
 * It starts from the trial's own registration (`"reviews": true`) and ends with the trial. After a live review posts, each
 * model reviews that head once in shadow mode (W1-T10269: no status, comment, label or merge effect), in an order drawn per
 * head. {@link TRIAL_HEAD_SHARES} are taken: small, because each extra review takes a place in the queue live reviews wait in,
 * and the same at every hour, so that quiet hours count no more than busy ones. The live verdict stands whatever the
 * shadows say; model-trial-reviews.ts scores them later.
 *
 * ADMISSION is W1-T15448's: measured Claude subscription headroom, which runs out for a comparison before live work. One head is reviewed at a time in a
 * process, so the trial never takes more than one worker's memory from live work.
 *
 * W1-T18806: each of the two reviews waits while another green pull request waits for its own ({@link comparisonReviewHold}). It waits
 * and is not skipped, so how busy an hour is does not decide which heads the trial sees. Only core's daemon starts these reviews:
 * a daemon scores its own ledger, and no product task enters a trial.
 */
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fixedClock } from "./clock.js";
import { ledgerStepBlocks } from "./ledger-step-blocks.js";
import { readLedgerUnionRecords } from "./ledger-union.js";
import { MODEL_TRIAL_REVIEW_STEP } from "./model-trial-reviews.js";
import { modelTrialActive, readModelTrialResult, readModelTrials, type ModelTrial, type ModelTrialArm } from "./model-trial.js";
import { comparisonReviewHold } from "./review-precedence.js";
import { liveShadowPairPorts, postedLiveReviewOf, shadowAttemptIdFor, shadowPairHook, type PostedLiveReview, type ShadowPairPorts, type ShadowReviewOutcome } from "./review-shadow-pairs.js";
import { comparisonEligibility } from "./worker-provider.js";

/** The share of heads both models review again, by the live verdict: a failed head may prove a defect, the rarer case. */
export const TRIAL_HEAD_SHARES: Readonly<Record<PostedLiveReview["verdict"], number>> = { FAIL: 1 / 4, PASS: 1 / 16 };

const draw = (...parts: string[]): number => createHash("sha256").update(parts.join("\0")).digest().readUInt32BE(0) / 0x1_0000_0000;

/** Whether the trial reviews this head: a fixed draw, whatever the queue. */
export const trialReviewsHead = (trialId: string, live: Pick<PostedLiveReview, "verdict" | "prUrl" | "headSha">): boolean =>
  draw("review-sample/v1", trialId, live.prUrl, live.headSha) < TRIAL_HEAD_SHARES[live.verdict];

/** The order the two models review a head in, so that neither always meets the busier host. */
export const trialReviewOrder = (trialId: string, headSha: string): readonly [ModelTrialArm, ModelTrialArm] =>
  (draw("review-order/v1", trialId, headSha) < 0.5 ? ["baseline", "candidate"] : ["candidate", "baseline"]);

export interface ReviewTrialPorts extends Omit<ShadowPairPorts, "attemptId" | "readRows" | "prState"> {
  /** The live reviews posted lately, the one being paired among them. */
  postedReviews: () => Promise<Record<string, unknown>[]>;
  trials: () => readonly ModelTrial[];
  /** W1-T18806: the time between two looks at whether a green pull request still waits. Default a minute. */
  pause?: () => Promise<unknown>;
}

/** The sweep builds its effects afresh every poll, so what this process has begun and is waiting to run is kept here. */
const begun = new Set<string>();
let queue: Promise<unknown> = Promise.resolve();

/** The registered trials that this repo's daemon reviews for today and that are not decided. */
export function reviewingTrials(repo: string, stateDir: string, today: string, trials: readonly ModelTrial[] = readModelTrials()): ModelTrial[] {
  if (repo !== "remudero") return [];
  return trials.filter((trial) => trial.reviews === true && modelTrialActive(trial, readModelTrialResult(stateDir, trial.id), today));
}

/** The live reviews of the last day, off the event loop: the one being paired has just posted, so no older file is opened. */
export async function postedReviewsOfLastDay(stateDir: string, nowMs: number): Promise<Record<string, unknown>[]> {
  const unread: string[] = [];
  const miss = (path: string): void => { unread.push(path); };
  const step = ["review.posted"];
  const rows = await readLedgerUnionRecords(stateDir, { step, since: fixedClock(nowMs - 86_400_000).iso(), rotationLines: ledgerStepBlocks(stateDir, step),
    onUnreadArchive: miss, onUnreadLive: miss, onUnreadDirectory: miss });
  if (unread.length > 0) throw new Error(`the posted reviews could not be read: ${unread.join(", ")}`);
  return rows;
}

/** Both models' reviews of one head, as one row per trial, and one before it if the pair had to wait. Returns how many trials took the head. */
export async function pairTrialReviews(pr: { prUrl: string; headSha: string }, ports: ReviewTrialPorts): Promise<number> {
  const key = `${pr.prUrl}\0${pr.headSha}`;
  const trials = ports.trials();
  const prNumber = Number(/\/pull\/([1-9][0-9]*)$/.exec(pr.prUrl)?.[1]);
  if (trials.length === 0 || begun.has(key) || Number.isNaN(prNumber)) return 0;
  begun.add(key);
  const live = (await ports.postedReviews()).flatMap((row) => postedLiveReviewOf(row) ?? [])
    .filter((review) => review.prUrl === pr.prUrl && review.headSha === pr.headSha).sort((a, b) => a.ts.localeCompare(b.ts)).at(-1);
  if (live === undefined) return 0;
  let taken = 0;
  for (const trial of trials.filter(({ id }) => trialReviewsHead(id, live))) {
    const startedAt = ports.clock.iso();
    const row = { step: MODEL_TRIAL_REVIEW_STEP, trial_id: trial.id, started_at: startedAt, pr_url: live.prUrl, head_sha: live.headSha,
      share: TRIAL_HEAD_SHARES[live.verdict], live: { provider: live.provider, model: live.model, verdict: live.verdict, criteria: live.criteria } };
    let waitedMs = 0;
    let waited = false;
    const noReviewWaits = async (): Promise<void> => {
      const sinceMs = ports.clock.now();
      // W1-T19296: a container restart that waits holds a comparison as a waiting review does.
      const hold = (nowMs: number): string | undefined => comparisonReviewHold(prNumber, nowMs) ?? ports.restartWaiting?.();
      for (let held = hold(sinceMs); held !== undefined; held = hold(ports.clock.now())) {
        // One row a pair, at its first wait: a restart that loses the pair leaves this row without a paired one.
        if (!waited) ports.log({ ...row, outcome: "waiting", at: ports.clock.iso(), reason: held });
        waited = true;
        await (ports.pause?.() ?? sleep(60_000, undefined, { ref: false }));
      }
      waitedMs += ports.clock.now() - sinceMs;
    };
    await noReviewWaits();
    const capacity = await ports.capacity("claude");
    const room = capacity === undefined ? undefined : comparisonEligibility(capacity, ports.reservePercent);
    if (room === undefined || !room.eligible || room.lane !== undefined) {
      ports.log({ ...row, outcome: "skipped", at: ports.clock.iso(), waited_ms: waitedMs, reason: room === undefined ? "Claude capacity could not be read" : "no Claude subscription headroom for a comparison beside ordinary work",
        headroom_percent: room?.headroomPercent ?? null });
      continue;
    }
    const order = trialReviewOrder(trial.id, live.headSha);
    const arms: Partial<Record<ModelTrialArm, Record<string, unknown>>> = {};
    let gaveWay: string | undefined;
    for (const arm of order) {
      await noReviewWaits();
      const model = trial.arms[arm].modelId;
      const attemptId = shadowAttemptIdFor(prNumber);
      const outcome: ShadowReviewOutcome = await ports.runShadow(live, { provider: "claude", model }, attemptId).catch((error: unknown) => ({
        verdict: null, criteria: null, costUsd: null, reason: `the review could not run: ${String((error as Error)?.message ?? error)}` }));
      arms[arm] = { model, verdict: outcome.verdict, criteria: outcome.criteria, cost_usd: outcome.costUsd, review_attempt_id: attemptId,
        ...(outcome.reason === undefined ? {} : { reason: outcome.reason }), ...(outcome.headMoved ? { head_moved: true } : {}) };
      gaveWay = outcome.verdict === null ? ports.restartWaiting?.() : undefined;
      if (gaveWay !== undefined) break;
    }
    if (gaveWay !== undefined) {
      ports.log({ ...row, outcome: "skipped", kind: "restart", at: ports.clock.iso(), waited_ms: waitedMs, reason: gaveWay, order, arms });
      continue;
    }
    ports.log({ ...row, outcome: "paired", at: ports.clock.iso(), waited_ms: waitedMs, order, arms });
    taken += 1;
  }
  return taken;
}

/** The review lane's hook: queue the head behind the one being reviewed, and never reject into the lane. */
export function reviewTrialHook(ports: ReviewTrialPorts): (pr: { prUrl: string; headSha: string }) => void {
  return (pr) => {
    queue = queue.then(() => pairTrialReviews(pr, ports)).catch((error: unknown) => ports.log({ step: MODEL_TRIAL_REVIEW_STEP, outcome: "unread",
      at: ports.clock.iso(), pr_url: pr.prUrl, head_sha: pr.headSha, reason: String((error as Error)?.message ?? error) }));
  };
}

/** Everything that follows a settled live review: its shadow on the other provider (W1-T15448), and the registered trials' reviews. */
export function liveReviewPairHook(wiring: Parameters<typeof liveShadowPairPorts>[0], registered?: readonly ModelTrial[]): (pr: { prUrl: string; headSha: string }) => void {
  const ports = liveShadowPairPorts(wiring);
  const shadow = shadowPairHook(ports);
  const stateDir = dirname(wiring.ledgerPath);
  const trial = reviewTrialHook({ ...ports, postedReviews: () => postedReviewsOfLastDay(stateDir, ports.clock.now()),
    trials: () => reviewingTrials(wiring.repo, stateDir, ports.clock.iso().slice(0, 10), registered) });
  return (pr) => {
    shadow(pr);
    trial(pr);
  };
}
