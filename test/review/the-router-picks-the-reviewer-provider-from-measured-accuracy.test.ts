/**
 * W1-T15449: the reviewer provider a risk level's measured accuracy names, and how the router takes it.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  LEARNED_REVIEWER_STEP,
  learnedReviewersFromRows,
  policyForCapability,
  selectWorkerProviderForPolicy,
  type EffectiveProviderRoutingPolicy,
  type LearnedReviewers,
} from "#src/lib/provider-routing-policy.js";
import {
  learnedReviewerChangeRows,
  learnedReviewerPreference,
  refreshLearnedReviewers,
  reviewerScoresByRisk,
} from "#src/lib/reviewer-accuracy-preference.js";
import { stickyReviewerExclusion } from "#src/lib/review-sticky-provider.js";
import { selectWorkerProviderWithExclusions } from "#src/lib/worker.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Verdict = "PASS" | "FAIL";

const AT = Date.parse("2026-12-20T00:00:00.000Z");
const at = (minute: number): string => new Date(AT + minute * 60_000).toISOString();
const url = (n: number): string => `https://github.com/o/r/pull/${n}`;

/** The rows that give a head its risk level. */
function riskRows(n: number, risk: string): Row[] {
  return [
    { ts: at(n), step: "review.semantic_mode", run_id: `run-${n}`, task_risk: risk },
    { ts: at(n), step: "review.posted", run_id: `run-${n}`, head_sha: `head-${n}`, pr_url: url(n), state: "success" },
  ];
}

/** `count` scored live (claude) and shadow (codex) pairs at `risk`, whose right verdict is `right`. */
function scoredPairs(from: number, count: number, risk: string, right: Verdict, claude: Verdict, codex: Verdict): Row[] {
  return Array.from({ length: count }, (_, i) => from + i).flatMap((n) => {
    const side = (provider: string, verdict: Verdict): Row => ({ provider, model: `${provider}-m`, verdict, right: verdict === right });
    return [...riskRows(n, risk), {
      ts: at(n), step: "review.shadow_pair.scored", at: at(n), pr_url: url(n), head_sha: `head-${n}`, right, basis: "merged-clean",
      live: side("claude", claude), shadow: side("codex", codex),
    }];
  });
}

/** `count` calibration cases at `risk`, each reviewed once by both providers. */
function calibrationCases(from: number, count: number, risk: string, kind: "control" | "escaped-defect", claude: Verdict, codex: Verdict): Row[] {
  return Array.from({ length: count }, (_, i) => from + i).flatMap((n) => [
    ...riskRows(n, risk),
    ...([["claude", claude], ["codex", codex]] as const).map(([provider, verdict]) => ({
      ts: at(n), step: "review.calibration.case", epoch: 1, case_id: `head-${n}`, kind, provider, model: `${provider}-m`, verdict, at: at(n),
    })),
  ]);
}

/** At high risk codex false-fails no control claude passes, and both catch every defect. */
const codexWinsHigh = (): Row[] => [
  ...scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
  ...scoredPairs(200, 4, "high", "FAIL", "FAIL", "FAIL"),
];

const declared = (): Record<string, "claude" | "codex" | undefined> => {
  const value = loadMounts(mountsPath(REPO_ROOT)).capabilities?.rolePreference;
  assert.equal(value?.reviewer, "claude", "the committed table declares Claude first");
  return value!;
};

const policy = (): EffectiveProviderRoutingPolicy => ({
  provenance: "default",
  committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [], codexModelPreference: null },
  enabledProviders: ["claude", "codex"],
  routableProviders: ["claude", "codex"],
  preference: "automatic",
  reservePercent: 5,
  parks: [],
});

const reviewerPolicy = (learned: LearnedReviewers, risk: "low" | "medium" | "high", base = policy()) =>
  policyForCapability(base, "balanced", { balanced: "codex" }, { role: "reviewer", preferences: declared(), learned, risk });

const learnedOf = (rows: Row[]) => learnedReviewerPreference(reviewerScoresByRisk(rows));

const providersOf = (rows: Row[]): LearnedReviewers =>
  learnedReviewersFromRows(learnedReviewerChangeRows(learnedOf(rows), [], at(9000)));

test("W1-T15449 a decided accuracy comparison names the reviewer provider at its risk level", () => {
  // Scored live/shadow pairs decide high; calibration cases decide medium the other way.
  const rows = [
    ...codexWinsHigh(),
    ...calibrationCases(300, 16, "medium", "escaped-defect", "FAIL", "PASS"),
    ...calibrationCases(400, 4, "medium", "control", "PASS", "PASS"),
  ];
  const comparisons = learnedOf(rows);
  assert.equal(comparisons.high.provider, "codex");
  assert.ok(comparisons.high.pValue <= 0.05);
  assert.equal(comparisons.medium.provider, "claude");
  assert.equal(comparisons.low.provider, null);

  const learned = providersOf(rows);
  assert.deepEqual(learned, { high: "codex", medium: "claude" });
  assert.equal(reviewerPolicy(learned, "high").policy.preference, "codex");
  assert.deepEqual(reviewerPolicy(learned, "high").rolePreference, { role: "reviewer", provider: "codex" });
  assert.equal(reviewerPolicy(learned, "medium").policy.preference, "claude");
  // An operator's preference still wins, and a provider the policy cannot route is not named.
  assert.equal(reviewerPolicy(learned, "high", { ...policy(), preference: "claude" }).policy.preference, "claude");
  assert.equal(reviewerPolicy(learned, "high", { ...policy(), routableProviders: ["claude"] }).policy.preference, "claude");
});

test("W1-T15449 an undecided or empty comparison keeps the declared reviewer preference", () => {
  const undecided: Record<string, Row[]> = {
    empty: [],
    "too few cases": [...scoredPairs(100, 3, "high", "PASS", "FAIL", "PASS"), ...scoredPairs(200, 3, "high", "FAIL", "FAIL", "FAIL")],
    "one metric unmeasured": scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
    "better on controls, worse on defects": [
      ...scoredPairs(100, 16, "high", "PASS", "FAIL", "PASS"),
      ...scoredPairs(200, 4, "high", "FAIL", "FAIL", "PASS"),
    ],
    // A later-head-fixed row over a disagreement counts for neither model (W1-T15448), so it decides nothing here.
    "disagreements a later head cannot settle": codexWinsHigh().flatMap((row): Row[] => row.step !== "review.shadow_pair.scored" ? [row] : [
      { ...row, basis: "later-head-fixed", claim: "c" },
      { step: "review.shadow_pair", outcome: "paired", at: row.at, pr_url: row.pr_url, head_sha: row.head_sha,
        live: { ...(row.live as Row), criteria: [{ claim: "c", met: false }] },
        shadow: { ...(row.shadow as Row), criteria: [{ claim: "c", met: true }] } },
    ]),
  };
  for (const [name, rows] of Object.entries(undecided)) {
    assert.equal(learnedOf(rows).high.provider, null, name);
    const chosen = reviewerPolicy(providersOf(rows), "high");
    assert.equal(chosen.policy.preference, "claude", name);
    assert.deepEqual(chosen.rolePreference, { role: "reviewer", provider: "claude" }, name);
  }
  // Another role never takes the reviewer's learned provider.
  const fix = policyForCapability(policy(), "balanced", { balanced: "codex" },
    { role: undefined, preferences: declared(), learned: { high: "claude" }, risk: "high" });
  assert.equal(fix.policy.preference, "codex");
});

test("W1-T15449 the learned choice applies to a first review and later heads stay sticky", () => {
  const capacity = (provider: "claude" | "codex"): ProviderCapacity => ({
    provider,
    readable: true,
    windows: [{ name: "primary", usedPercent: 10, resetsAt: provider === "claude" ? at(10_000) : Date.parse(at(10_000)) / 1000 }],
    ...(provider === "codex" ? { model: "gpt-6-luna", effort: "low", accountLabel: "assigned-subscription" } : {}),
  });
  const capacities = [capacity("claude"), capacity("codex")];
  const chosen = reviewerPolicy(providersOf(codexWinsHigh()), "high").policy;
  assert.equal(selectWorkerProviderForPolicy(capacities, chosen, 0.5).selection.provider, "codex");

  // The same pull request's next head: Claude judged the first one, and the sticky exclusion outranks the learned choice.
  const pr = { prUrl: url(1), headSha: "head-b" };
  assert.equal(stickyReviewerExclusion(pr, []).excludeProviders, undefined);
  const sticky = stickyReviewerExclusion(pr, [{
    ts: at(1), step: "review.posted", run_id: "r", pr_url: url(1), head_sha: "head-a", state: "failure",
    evaluator_provenance: { provider: "claude" },
  }]);
  const later = selectWorkerProviderWithExclusions(capacities, chosen, 0.5, sticky.excludeProviders);
  assert.equal(later.selection.provider, "claude");
  assert.deepEqual(later.preferenceBypass, { provider: "codex", reason: "excluded" });
});

test("W1-T15449 a change of learned reviewer is logged with its evidence", async (t) => {
  const ledger = writeLedger(codexWinsHigh(), { scope: t });
  const changes = (): Row[] => readFileSync(ledger.path, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Row).filter((row) => row.step === LEARNED_REVIEWER_STEP);

  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-a", fixedClock(AT)), { high: "codex" });
  assert.equal(changes().length, 1);
  const [first] = changes();
  assert.equal(first!.run_id, "run-a");
  assert.equal(first!.risk, "high");
  assert.equal(first!.from, null);
  assert.equal(first!.to, "codex");
  assert.ok((first!.p_value as number) <= 0.05);
  const falseFail = first!.control_false_fail as { claude: unknown; codex: unknown };
  assert.deepEqual(falseFail.claude, { cases: 16, hits: 16, rate: 1 });
  assert.deepEqual(falseFail.codex, { cases: 16, hits: 0, rate: 0 });
  assert.deepEqual((first!.escaped_detection as { codex: unknown }).codex, { cases: 4, hits: 4, rate: 1 });

  // Unchanged evidence writes nothing more.
  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-b", fixedClock(AT)), { high: "codex" });
  assert.equal(changes().length, 1);

  // Codex now misses defects Claude catches: it is no longer "no worse" on detection, so the level is withdrawn.
  ledger.append(scoredPairs(500, 8, "high", "FAIL", "FAIL", "PASS"));
  assert.deepEqual(await refreshLearnedReviewers(ledger.path, "run-c", fixedClock(AT)), {});
  assert.equal(changes().length, 2);
  assert.deepEqual([changes()[1]!.from, changes()[1]!.to], ["codex", null]);
  assert.deepEqual(learnedReviewersFromRows(changes()), {});

  // A rotation that cannot be read is no history: nothing is withdrawn or logged over a short union.
  writeFileSync(join(ledger.dir, "ledger.2026-12-01T00-00-00-000Z.ndjson.gz"), "not gzip");
  await assert.rejects(refreshLearnedReviewers(ledger.path, "run-d", fixedClock(AT)), /incomplete/);
  assert.equal(changes().length, 2);
});
