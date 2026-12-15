import { AUTOFIXABLE_DRAFT_CHECKS, repairDraftedFragment, type DraftRepairFacts } from "./draft-repair.js";
import type { PlanLintOutcome } from "./review.js";

/**
 * W1-T17000 — A FLEET PLAN FILING WHOSE ONLY RED IS ITS REVIEW'S LINT FAIL GETS A PLAN REPAIR ROUND.
 *
 * OBSERVED 2026-12-15 (host ledgers): wreckterra #74 (WRECK-T23) and remudero-site #383 (PORTAL-T96), both opened by the
 * expand planner on `run-PLAN-*` heads, got a remudero-review FAIL naming one `grep-proof-bare-identifier` violation. A
 * product repository runs no lint-plan CI job, so the verdict exists only in the review; the plan-scoped round (W1-T5543)
 * starts only on a red required CI check. The sweep read each FAIL as "criteria unrecoverable", opened a needs-human
 * issue, and #74 sat 6.5 days (~8,000 acted=false dispositions) before a one-line word-bound fix passed in a minute.
 *
 * This is that one-line fix, made by the same deterministic draft repair the planner's own relint applies
 * ({@link repairDraftedFragment}): re-run the review's own lint at the head, repair the filing's changed shards only when
 * every violation it names is a check that repair owns, and push only a commit that same lint then passes.
 * INVARIANT unrepairable-lint-still-escalates: every other outcome is `declined`, and the caller keeps its escalation.
 */

/** The ledger step a repair attempt writes, once per pull request head. */
export const PLAN_LINT_REPAIR_STEP = "sweep.plan_lint_repair";

/** True when a repair already ran for this pull request head, or this head IS a repair's push: one repair per filing
 *  lineage, so a repaired head whose review fails again escalates instead of being repaired a second time. */
export function planLintRepairTriedAtHead(rows: ReadonlyArray<Record<string, unknown>>, prNumber: number, headSha: string): boolean {
  return rows.some((row) => row.step === PLAN_LINT_REPAIR_STEP && row.pr_number === prNumber &&
    (row.head_sha === headSha || row.pushed_head_sha === headSha));
}

/** The expand planner's own filing heads (`run-PLAN-expand-<ms>`, `run-PLAN-<mode>-<ms>`). */
export function isPlanFilingHead(ref: string | undefined): boolean {
  return ref !== undefined && /^run-PLAN-[A-Za-z0-9-]+$/.test(ref);
}

/** The review summary a plan-only FAIL carries when lint-plan ran and refused (review.ts plan-only verdict). */
export function reviewFailNamesPlanLint(summary: string | undefined): boolean {
  return summary !== undefined && /\bFAIL\b[^\n]*?\blint-plan: /.test(summary);
}

/** The `[check]` each review-lint violation names (`<task> [<check>] <text>`); `undefined` for one that names none. */
export function lintChecksFromViolations(violations: readonly string[]): Array<string | undefined> {
  return violations.map((violation) => /^\S+ \[([a-z0-9-]+)\] /.exec(violation)?.[1]);
}

export interface PlanFilingLintRepairIo {
  headSha: string;
  /** The filing's own plan shard paths (repo-relative), changed against its merge base. */
  changedShards: () => Promise<string[]>;
  read: (path: string) => Promise<string>;
  write: (path: string, text: string) => Promise<void>;
  facts: Pick<DraftRepairFacts, "pathExists" | "pathIsDirectory">;
  /** The review's plan lint (lintPlanForReview) over the checkout's current HEAD. */
  lint: () => Promise<PlanLintOutcome>;
  /** Commits every written shard and answers the new head sha. */
  commit: (message: string, paths: string[]) => Promise<string>;
  push: (sha: string) => Promise<void>;
}

export type PlanFilingLintRepairOutcome =
  | { outcome: "pushed"; headSha: string; checks: string[]; repaired: string[] }
  | { outcome: "declined"; reason: string; checks: string[] };

export async function repairPlanFilingLint(io: PlanFilingLintRepairIo): Promise<PlanFilingLintRepairOutcome> {
  const before = await io.lint();
  const named = before.ran ? lintChecksFromViolations(before.violations) : [];
  const checks = [...new Set(named.filter((check): check is string => check !== undefined))];
  const declined = (reason: string): PlanFilingLintRepairOutcome => ({ outcome: "declined", reason, checks });
  if (!before.ran) return declined(`the head's plan lint could not run: ${before.reason}`);
  if (before.violations.length === 0) return declined("lint-plan names no violation at this head");
  if (named.includes(undefined)) return declined("lint-plan names a violation with no check");
  const unowned = checks.filter((check) => !AUTOFIXABLE_DRAFT_CHECKS.has(check));
  if (unowned.length > 0) return declined(`draft repair owns no remedy for ${unowned.join(", ")}`);
  const repaired: string[] = [];
  const written: string[] = [];
  const violations = checks.map((check) => ({ check }));
  for (const path of await io.changedShards()) {
    const text = await io.read(path);
    const fixed = repairDraftedFragment(text, violations, {
      ...io.facts,
      // A filing's shards are reviewed records, not drafts: no draft-test-unplaced finding reaches this repair.
      expectedTestPath: () => "",
    });
    if (fixed.fragmentYaml === text) continue;
    await io.write(path, fixed.fragmentYaml);
    written.push(path);
    repaired.push(...fixed.repaired);
  }
  if (written.length === 0) return declined("draft repair changed no shard");
  const sha = await io.commit(`fix(plan): repair ${checks.join(", ")} in the filing's shards`, written);
  const after = await io.lint();
  if (!after.ran) return declined(`the repaired commit's plan lint could not run: ${after.reason}`);
  if (after.violations.length > 0) return declined(`the repaired commit still fails lint-plan: ${after.violations[0]}`);
  await io.push(sha);
  return { outcome: "pushed", headSha: sha, checks, repaired };
}
