import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  operatorReviewArgs, reviewCommand, reviewOptionFlags, reviewOptionsFromFlags,
  type ReviewCommandHost,
} from "#src/cli/commands/review.js";
import type { EffectiveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import type { ShadowReviewResult } from "#src/lib/review-record.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { selectWorkerProviderWithExclusions, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "c".repeat(40);
const CODE = "d".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/7";
const EXCLUDE_CLAUDE = ["--exclude-provider", "claude"];
const CROSS_LAB_FLAG = "--cross-lab-exclusion";

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }

const HOST: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: () => undefined,
  attributeWorkerStreamEvent: unexpected,
  ledgeredNonDispatchSpawn: unexpected,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: unexpected,
  readMainPlanTreeSha: unexpected,
  realDeps: unexpected,
  reviewWorktreeAsync: { fetch: unexpected, addWorktree: unexpected, revParseHead: unexpected },
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: unexpected,
  reviewSubjectGit: unexpected,
};

const ROUTING_POLICY: EffectiveProviderRoutingPolicy = {
  provenance: "default",
  committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5,
    parks: [], codexModelPreference: null },
  enabledProviders: ["claude", "codex"], routableProviders: ["claude", "codex"],
  preference: "automatic", reservePercent: 5, parks: [],
};

function routeReviewer(args: Pick<SpawnWorkerArgs, "excludeProviders" | "crossLabExclusion">) {
  const reset = Date.parse("2026-12-16T17:00:00Z") / 1000;
  const capacities: ProviderCapacity[] = [
    { provider: "claude", readable: true, windows: [{ name: "claude weekly", usedPercent: 40, resetsAt: reset }],
      model: "claude-sonnet-5-5", effort: "high" },
    { provider: "codex", readable: true, windows: [{ name: "codex weekly", usedPercent: 96, resetsAt: reset }],
      credits: { hasCredits: true, unlimited: false, balance: 120 }, model: "gpt-6.2-sol", effort: "high" },
  ];
  return selectWorkerProviderWithExclusions(
    capacities, ROUTING_POLICY, 0.5, args.excludeProviders, undefined, args.crossLabExclusion,
  );
}

async function judge(t: TestContext, flags: string[]) {
  const { dir } = ownedFixtureDir(t, "t19673-review");
  const judges: Array<Pick<SpawnWorkerArgs, "excludeProviders" | "crossLabExclusion">> = [];
  const result: ShadowReviewResult = {
    state: "success", summary: "fixture review complete", criteria: [], headSha: HEAD, reviewerOutcome: "success",
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  };
  const code = await reviewCommand(HOST, "7", ["--repo", "craigoley/remudero", "--record-only", join(dir, "review.json"), ...flags], {
    resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }),
    fetchView: () => ({ number: 7, state: "open", html_url: PR,
      body: "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n",
      head: { sha: HEAD, ref: "feature-branch" }, base: { sha: "f".repeat(40), ref: "main" } }),
    loadConfig: () => ({ root: dir, installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
    fetchHead: () => {},
    readCoAuthors: async () => [],
    loadedCodeSha: () => CODE,
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    rereadHeadSha: () => HEAD,
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    runReview: async (args) => { judges.push(args); return result; },
  });
  assert.equal(code, 0);
  assert.equal(judges.length, 1);
  return judges[0]!;
}

test("W1-T19673 criterion 1: a caller-marked cross-lab exclusion reaches the reviewer and can use Codex credits", async (t) => {
  const flags = operatorReviewArgs([...EXCLUDE_CLAUDE, CROSS_LAB_FLAG]);
  const forwarded = reviewOptionFlags(HOST, reviewOptionsFromFlags(HOST, flags));
  for (const argv of [flags, forwarded]) {
    const args = await judge(t, argv);
    assert.deepEqual(args.excludeProviders, ["claude"]);
    assert.equal(args.crossLabExclusion, true);
    const { selection, exclusion_unhonoured } = routeReviewer(args);
    assert.equal(selection.provider, "codex");
    assert.equal(selection.lane, "codex-credits");
    assert.equal(exclusion_unhonoured, undefined);
  }
});

test("W1-T19673 criterion 2: an unmarked caller exclusion keeps subscription priority", async (t) => {
  const options = reviewOptionsFromFlags(HOST, operatorReviewArgs(EXCLUDE_CLAUDE));
  const args = await judge(t, reviewOptionFlags(HOST, options));
  assert.deepEqual(args.excludeProviders, ["claude"]);
  assert.equal(args.crossLabExclusion, undefined);
  const { selection, exclusion_unhonoured } = routeReviewer(args);
  assert.equal(selection.provider, "claude");
  assert.equal(selection.lane, undefined);
  assert.equal(exclusion_unhonoured?.reason, "no-eligible-alternative");

  const marked = await judge(t, operatorReviewArgs([...EXCLUDE_CLAUDE, CROSS_LAB_FLAG]));
  assert.equal(routeReviewer(marked).selection.lane, "codex-credits");
});
