/**
 * lib/review-shadow-budget.ts — W1-T20384: one budget, shared by every instance of the fleet, for the optional shadow
 * reviews that run on Codex after a live review (`review.shadow_pair`, review-shadow-pairs.ts).
 *
 * The declaration is a committed file, so every instance on one build applies the same one and a revert undoes it. Two
 * limits, in this order. A SAMPLE: each head is drawn by a hash of its pull request and commit against the share of its
 * stratum, which is the task's risk and the live reviewer's model. The draw reads neither the verdict nor the hour, so
 * the pairs that remain describe the same heads as all of them did (reviewer-accuracy-preference.ts learns from them).
 * A LIMIT on admitted heads in any 24 hours, counted in one SQLite file beside the shared cash allowance: a backstop
 * against a busy day, meant to be reached rarely, because a limit that fills early leaves out the heads that come late.
 *
 * `observe` records what the budget would decide and holds nothing. `enforce` skips. A shadow is optional work, so a count
 * that cannot be read admits none under `enforce`. The trial reviews (review-trial-pairs.ts) and known-answer cases
 * (reviewer-calibration.ts) have limits of their own and are not counted here.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import { TASK_RISKS, type TaskRisk } from "./plan.js";
import { PROMOTION_BARS_ROOT } from "./promotion-bars.js";
import { resolveRepoLayout } from "./repo-layout.js";
import { sharedCashAllowancePath } from "./worker-provider.js";

const require = createRequire(import.meta.url);

export const REVIEW_SHADOW_BUDGET_FILE = "review-shadow-budget.json";
const BUDGET_VERSION = "review-shadow-budget-v1";
const BUDGET_STATE_FILE = "review-shadow-budget.sqlite";
export const BUDGET_WINDOW_MS = 24 * 60 * 60_000;
/** A place takes well under a millisecond, and the wait for one holds the daemon's loop. */
const LOCK_WAIT_MS = 1_000;
/** How long an admitted head is remembered, so that a second process does not review it again. */
const DUPLICATE_WINDOW_MS = 7 * BUDGET_WINDOW_MS;
/** The live reviewer models a risk level's share covers when no entry names the model. */
const ANY_MODEL = "*";

/** The risk half of a stratum: `unknown` is a head whose review names no task risk. */
export type BudgetRisk = TaskRisk | "unknown";
const BUDGET_RISKS: readonly BudgetRisk[] = [...TASK_RISKS, "unknown"];

export interface ReviewShadowBudget {
  mode: "off" | "observe" | "enforce";
  /** The most heads admitted fleet-wide in any 24 hours. */
  maxPer24h: number;
  /** The share of heads sampled, by task risk and then by live reviewer model; `*` covers every other model. */
  shares: Readonly<Record<BudgetRisk, Readonly<Record<string, number>>>>;
}

/** The declaration, checked field by field: a budget that cannot be read as written is refused, never guessed. */
export function parseReviewShadowBudget(source: string): ReviewShadowBudget {
  const refuse = (what: string): never => { throw new Error(`${REVIEW_SHADOW_BUDGET_FILE}: ${what}`); };
  const raw = JSON.parse(source) as Record<string, unknown> | null;
  if (raw === null || typeof raw !== "object" || raw.version !== BUDGET_VERSION) return refuse(`version is not ${BUDGET_VERSION}`);
  const { mode, maxPer24h } = raw;
  if (mode !== "off" && mode !== "observe" && mode !== "enforce") return refuse("mode is not off, observe or enforce");
  if (typeof maxPer24h !== "number" || !Number.isInteger(maxPer24h) || maxPer24h < 0) return refuse("maxPer24h is not a whole number of heads");
  const declared = (raw.shares ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const shares = {} as Record<BudgetRisk, Record<string, number>>;
  for (const risk of BUDGET_RISKS) {
    const row = declared[risk] ?? {};
    if (!Object.hasOwn(row, ANY_MODEL)) refuse(`shares.${risk} has no "${ANY_MODEL}" share`);
    for (const [model, share] of Object.entries(row)) {
      if (typeof share !== "number" || !(share >= 0 && share <= 1)) refuse(`shares.${risk}.${model} is not between 0 and 1`);
    }
    shares[risk] = row as Record<string, number>;
  }
  return { mode, maxPer24h, shares };
}

/** The running build's budget, or undefined when it declares none. */
export function readReviewShadowBudget(root: string = PROMOTION_BARS_ROOT): ReviewShadowBudget | undefined {
  const path = join(resolveRepoLayout(root).stateDir, REVIEW_SHADOW_BUDGET_FILE);
  return existsSync(path) ? parseReviewShadowBudget(readFileSync(path, "utf8")) : undefined;
}

/** A live review as the sample sees it. It carries no verdict, so the draw cannot depend on one. */
export interface BudgetedHead {
  prUrl: string;
  headSha: string;
  model: string;
  taskRisk?: string;
}

export interface BudgetSample {
  risk: BudgetRisk;
  live_model: string;
  share: number;
  draw: number;
  sampled: boolean;
}

/** Whether the sample takes this head: the same answer on every instance, at every hour and on every retry. */
export function sampleShadowHead(budget: Pick<ReviewShadowBudget, "shares">, head: BudgetedHead): BudgetSample {
  const risk = TASK_RISKS.find((level) => level === head.taskRisk) ?? "unknown";
  const shares = budget.shares[risk];
  const share = Object.hasOwn(shares, head.model) ? shares[head.model] : shares[ANY_MODEL];
  const digest = createHash("sha256").update(["review-shadow-budget/v1", head.prUrl, head.headSha].join("\0")).digest();
  const draw = digest.readUInt32BE(0) / 0x1_0000_0000;
  return { risk, live_model: head.model, share, draw: Number(draw.toFixed(6)), sampled: draw < share };
}

/** One head's place in the shared count. `used` is the heads admitted in the last 24 hours, this one included. */
export type BudgetPlace = { decision: "admitted" | "spent" | "duplicate"; used: number };

/** Where every instance counts: beside the shared cash allowance, the one directory they all mount. */
export function fleetShadowBudgetPath(config: Config): string | undefined {
  const shared = sharedCashAllowancePath(config);
  return shared === undefined ? undefined : join(dirname(shared), BUDGET_STATE_FILE);
}

/**
 * Take one place for a head, in one write transaction: two instances that ask at once are served one after the other,
 * so the last place goes to one of them. The place is taken before the review starts and is never given back: a review
 * that a crash or a restart ended has used Codex all the same. Throws when the file cannot be opened, locked or read.
 */
export function takeShadowBudgetPlace(path: string, head: Pick<BudgetedHead, "prUrl" | "headSha">, nowMs: number, maxPer24h: number): BudgetPlace {
  const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
  const db: DatabaseSync = new DatabaseSync(path, { timeout: LOCK_WAIT_MS });
  try {
    // An error below leaves the transaction open; closing the database rolls it back.
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TABLE IF NOT EXISTS places (pr_url TEXT NOT NULL, head_sha TEXT NOT NULL, at_ms INTEGER NOT NULL, PRIMARY KEY (pr_url, head_sha))");
    db.prepare("DELETE FROM places WHERE at_ms <= ?").run(nowMs - DUPLICATE_WINDOW_MS);
    const used = Number((db.prepare("SELECT count(*) AS n FROM places WHERE at_ms > ?").get(nowMs - BUDGET_WINDOW_MS) as { n: number }).n);
    const held = db.prepare("SELECT 1 FROM places WHERE pr_url = ? AND head_sha = ?").get(head.prUrl, head.headSha) !== undefined;
    const decision = held ? "duplicate" : used >= maxPer24h ? "spent" : "admitted";
    if (decision === "admitted") db.prepare("INSERT INTO places (pr_url, head_sha, at_ms) VALUES (?, ?, ?)").run(head.prUrl, head.headSha, nowMs);
    db.exec("COMMIT");
    return { decision, used: decision === "admitted" ? used + 1 : used };
  } finally {
    db.close();
  }
}

/** The budget as a pairing uses it: the declaration, and the shared count when this instance has one. */
export interface ShadowBudgetPort {
  policy: ReviewShadowBudget;
  take: (head: Pick<BudgetedHead, "prUrl" | "headSha">, nowMs: number) => BudgetPlace;
}

/** The live budget of an instance, or undefined when the build declares none or has it off. */
export function liveShadowBudget(config: Config, root?: string): ShadowBudgetPort | undefined {
  const policy = readReviewShadowBudget(root);
  if (policy === undefined || policy.mode === "off") return undefined;
  return {
    policy,
    take: (head, nowMs) => {
      const path = fleetShadowBudgetPath(config);
      if (path === undefined) throw new Error("this instance has no shared allowance directory, so it cannot see the fleet's count");
      return takeShadowBudgetPlace(path, head, nowMs, policy.maxPer24h);
    },
  };
}
