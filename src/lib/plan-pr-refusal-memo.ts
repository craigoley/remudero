import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { systemClock, type Clock } from "./clock.js";
import type { PlanPrPreflightInput, PlanPrPreflightResult } from "./plan-pr-emitter.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/**
 * W1-T16884: a plan-PR preflight refused on inputs that have not changed is not run again. Observed 2026-12-04..14 on the
 * console instance: one task-files landing re-ran the same lint-plan refusal about once a minute (19,627 rows), each
 * pass spawning the lint and the check-proof children, because the in-process refused-tree cache starts empty on
 * every boot and the main-red probe is never cached.
 *
 * Only a refusal of the offline checks (lint-plan, shard-census) with nothing unreadable or timed out is remembered:
 * those read only the candidate tree, its parents, the checkout's origin/main, the code root and the running code.
 * The key is all of them. A remembered verdict is always a refusal, so this never lets a push through.
 */
export const PLAN_PR_REFUSAL_MEMO_FILE = "plan-pr-refused-preflights.json";
const OFFLINE_CHECKS: ReadonlySet<string> = new Set(["lint-plan", "shard-census"]);

export type CommitPreflight = (checkout: string, sha: string, pr: Omit<PlanPrPreflightInput, "cwd">) =>
  PlanPrPreflightResult | Promise<PlanPrPreflightResult>;
export type MemoGit = (cwd: string, args: readonly string[]) => Promise<string>;

/** A remembered refusal carries when it was first refused, so a reader can tell it from a fresh run. */
export type RememberedPreflightResult = PlanPrPreflightResult & { remembered_at?: string };

/** `checkout`, `main` and `runtime` let a write drop the checkout's entries that can never be asked again. */
interface MemoEntry { key: string; verdict: PlanPrPreflightResult; first_refused_at: string; checkout?: string; main?: string; runtime?: string }

export interface PlanPrRefusalMemoDeps {
  /** The instance state directory the memo file lives in. */
  stateDir: string;
  /** The checkout of the running code: its HEAD is part of every key. */
  runtimeRoot: string;
  git?: MemoGit;
  clock?: Clock;
  log?: (step: string, extra?: Record<string, unknown>) => void;
}

/** Whether a verdict is a refusal of offline checks only, so the same inputs give the same verdict. */
export function isRememberableRefusal(verdict: PlanPrPreflightResult): boolean {
  return !verdict.ok && verdict.failures.length > 0 && verdict.unreadable.length === 0 && verdict.timedOut === undefined &&
    verdict.failures.every((f) => OFFLINE_CHECKS.has(f.check));
}

const digest = (parts: readonly string[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function readMemo(path: string): Record<string, MemoEntry> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, MemoEntry> : {};
  } catch {
    // deliberate: no memo yet, or an unreadable one, is "nothing remembered", so the preflight runs as before.
    return {};
  }
}

function writeMemo(path: string, memo: Record<string, MemoEntry>): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(memo)}\n`, "utf8");
  renameSync(tmp, path);
}

/**
 * `inner` with remembered refusals. W1-T16907: each candidate keeps its own entry, so two landings on one checkout
 * (the sweep's queue and a parked-PR rebuild) never evict each other's refusal. A write drops the checkout's entries
 * recorded at another origin/main or another running code: those keys can never be asked again. Any read the key
 * needs that fails runs `inner` unchanged.
 */
export function withPlanPrRefusalMemo(inner: CommitPreflight, deps: PlanPrRefusalMemoDeps): CommitPreflight {
  const git = deps.git ?? ((cwd, args) => hostWorktreeGitAsync(cwd, args));
  const path = join(deps.stateDir, PLAN_PR_REFUSAL_MEMO_FILE);
  return async (checkout, sha, pr) => {
    let key: string, main: string, runtime: string;
    try {
      const tree = (await git(checkout, ["rev-parse", "--verify", `${sha}^{tree}`])).trim();
      main = (await git(checkout, ["rev-parse", "--verify", "refs/remotes/origin/main"])).trim();
      const parents = (await git(checkout, ["log", "-1", "--format=%P", sha])).trim();
      runtime = (await git(deps.runtimeRoot, ["rev-parse", "HEAD"])).trim();
      const code = pr.codeRoot === undefined ? "" : (await git(pr.codeRoot, ["rev-parse", "HEAD"])).trim();
      key = digest([tree, parents, main, runtime, pr.codeRoot ?? "", code, pr.bodyProofRoot ?? ""]);
    } catch {
      // deliberate: an input that cannot be read cannot be compared, so the preflight runs.
      return await inner(checkout, sha, pr);
    }
    const slot = digest([checkout, pr.title, pr.headRef ?? "", pr.body, key]);
    const known = readMemo(path)[slot];
    if (known?.key === key && isRememberableRefusal(known.verdict)) {
      deps.log?.("plan_pr.preflight_refusal_reused", { checkout, head_ref: pr.headRef, first_refused_at: known.first_refused_at });
      return { ...known.verdict, remembered_at: known.first_refused_at } satisfies RememberedPreflightResult;
    }
    const verdict = await inner(checkout, sha, pr);
    if (isRememberableRefusal(verdict)) {
      const memo = readMemo(path);
      for (const [at, entry] of Object.entries(memo)) {
        if (entry.checkout === undefined || (entry.checkout === checkout && (entry.main !== main || entry.runtime !== runtime))) delete memo[at];
      }
      memo[slot] = { key, verdict, first_refused_at: (deps.clock ?? systemClock).iso(), checkout, main, runtime };
      writeMemo(path, memo);
    }
    return verdict;
  };
}
