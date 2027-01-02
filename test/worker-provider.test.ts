import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import {
  CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES,
  CodexToolchainBlockedError,
  isCodexWorkerOutputLimitError,
  ProviderCapacityBlockedError,
  providerEligibility,
  providerRefusalCondition,
  abandonProviderWindowMeasurement,
  beginProviderWindowMeasurement,
  buildWorkerCapabilityContract,
  claudeCapacityFromUsage,
  clearCodexCapacityCache,
  clearProviderWindowMeasurements,
  codexCapacityFromRateLimits,
  codexPreToolUseProfile,
  parseCodexJsonl,
  readCodexCapacity,
  providerWindowConsumption,
  finishProviderWindowMeasurement,
  selectCodexModel,
  routingDrawValue,
  selectWorkerProvider,
  spawnCodexWorker,
  spawnOpenWeightWorker,
  FOUNDRY_CLAUDE_API_KEY_ENV,
  FOUNDRY_CLAUDE_ENDPOINT_ENV,
  type ProviderCapacity,
  type RoutingDrawSeed,
} from "#src/lib/worker-provider.js";
import {
  selectWorkerProviderForPolicy,
  type EffectiveProviderRoutingPolicy,
} from "#src/lib/provider-routing-policy.js";
import {
  readProviderRoutingStatus,
  writeProviderRoutingStatus,
} from "#src/lib/provider-routing-status.js";
import {
  clearClaudeCapacityCache,
  createClaudeExecutableCache,
  readClaudeProviderCapacity,
  spawnWorker,
  workerLedgerFields,
} from "#src/lib/worker.js";
import { withLiveSpawnAllowed } from "#src/lib/spawn-guard.js";
import type { CapabilityLadder } from "#src/lib/mounts.js";
import { DatabaseSync } from "node:sqlite";
import { fixedClock } from "#src/lib/clock.js";
import { buildDefaultHeadroomPolicy } from "#src/lib/headroom.js";
import { CASH_WEB_SEARCH_KEY_ENV } from "#src/lib/cash-web-bridge.js";
import { issueCanaryPilotBudgetCapability, withCanaryPilotBudget } from "#src/lib/model-canary-pilot-budget.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function capacity(provider: "claude" | "codex", ...usedPercent: number[]): ProviderCapacity {
  return {
    provider,
    readable: true,
    windows: usedPercent.map((value, index) => ({ name: `window-${index}`, usedPercent: value })),
  };
}

test("provider selector uses the subscription with the most tight-window headroom", () => {
  assert.equal(selectWorkerProvider([capacity("claude", 30, 70), capacity("codex", 25, 40)]).provider, "codex");
});

// W1-T4617: a fixed list of seeded draws stands in for the dispatches the golden-ratio counter used to index.
function dispatchSeed(index: number): RoutingDrawSeed {
  return { unit: "spawn", taskId: `W1-T${index}`, attempt: "run-1", point: "spawn:00000000" };
}

function providerSequence(claudeUsed: number, codexUsed: number, dispatches = 200): Record<"claude" | "codex", number> {
  const counts = { claude: 0, codex: 0 };
  for (let index = 0; index < dispatches; index += 1) {
    const selected = selectWorkerProvider([capacity("claude", claudeUsed), capacity("codex", codexUsed)], 5, dispatchSeed(index)).provider;
    if (selected === "claude" || selected === "codex") counts[selected] += 1;
  }
  return counts;
}

test("automatic provider routing strongly favors a reset subscription without starving its healthy peer", () => {
  const counts = providerSequence(0, 70);
  assert.ok(counts.claude >= 180, `expected at least 90% Claude dispatches, got ${counts.claude}/200`);
  assert.ok(counts.codex > 0, "a healthy lower-headroom Codex subscription remains sampled");

  const selected = selectWorkerProvider([capacity("claude", 0), capacity("codex", 70)], 5, 0);
  assert.equal(selected.allocationWeight, 95 ** 2);
  assert.ok((selected.allocationSharePercent ?? 0) > 93 && (selected.allocationSharePercent ?? 0) < 94);
});

test("automatic provider routing weights provider pressure separately from model eligibility", () => {
  const claude = capacity("claude", 55);
  const codex: ProviderCapacity = {
    ...capacity("codex", 12),
    allocationWindows: [
      { name: "codex standard primary", usedPercent: 76 },
      { name: "GPT-5.3-Codex-Spark primary", usedPercent: 12 },
    ],
  };
  const counts = { claude: 0, codex: 0 };
  for (let index = 0; index < 200; index += 1) {
    const selected = selectWorkerProvider([claude, codex], 5, dispatchSeed(index)).provider;
    if (selected === "claude" || selected === "codex") counts[selected] += 1;
  }
  assert.ok(counts.claude >= 150, `provider pressure should favor Claude, got ${JSON.stringify(counts)}`);
  assert.ok(counts.codex > 0, "independently eligible Spark remains a bounded comparison sample");

  const selected = selectWorkerProvider([claude, codex], 5, 0);
  assert.equal(selected.provider, "claude");
  assert.equal(selected.allocationWeight, 40 ** 2);
  assert.ok((selected.allocationSharePercent ?? 0) > 81 && (selected.allocationSharePercent ?? 0) < 82);
});

test("provider pressure never hard-vetoes an independently eligible model", () => {
  const constrainedCodex: ProviderCapacity = {
    ...capacity("codex", 12),
    allocationWindows: [{ name: "codex standard primary", usedPercent: 99 }],
  };
  const selection = selectWorkerProvider(
    [{ provider: "claude", readable: false, windows: [], detail: "offline" }, constrainedCodex],
    5,
    0,
  );
  assert.equal(selection.provider, "codex");
  assert.equal(selection.allocationWeight, 1, "exhausted provider pressure gets a comparison floor, not an inverted boost");
});

test("weighted routing stays balanced for a small lead and reverses with the headroom lead", () => {
  const claudeLead = providerSequence(40, 45);
  assert.ok(claudeLead.claude >= 105 && claudeLead.claude <= 115, JSON.stringify(claudeLead));

  const codexLead = providerSequence(45, 40);
  assert.ok(codexLead.codex >= 105 && codexLead.codex <= 115, JSON.stringify(codexLead));
  assert.equal(claudeLead.claude, codexLead.codex, "reversing capacities over the same seeds reverses the share");
});

test("provider selector excludes an exhausted provider even when another window is empty", () => {
  assert.equal(selectWorkerProvider([capacity("claude", 0, 95), capacity("codex", 80, 81)]).provider, "codex");
});

test("provider selector fails closed when every capacity source is unreadable or at reserve", () => {
  assert.throws(
    () => selectWorkerProvider([
      { provider: "claude", readable: false, windows: [], detail: "offline" },
      capacity("codex", 95),
    ]),
    ProviderCapacityBlockedError,
  );
});

test("toolchain failures keep the blocked classification", () => {
  const error = new CodexToolchainBlockedError("missing");
  assert.equal(error.name, "CodexToolchainBlockedError");
  assert.equal(error.reasonClass, "blocked_toolchain");
});

test("provider selector rejects an out-of-range percentage instead of treating it as headroom", () => {
  assert.throws(() => selectWorkerProvider([capacity("codex", -1)]), ProviderCapacityBlockedError);
});

test("coverage cases: a timed provider refusal expires while unavailable credits are classified separately", () => {
  const reset = Date.parse("2026-12-20T12:00:00Z");
  const claude = { ...capacity("claude", 12), refusedUntilMs: reset };
  const codex: ProviderCapacity = {
    ...capacity("codex", 100),
    exhausted: true,
    credits: { hasCredits: true, unlimited: false, balance: 20, blocked: "spend control reached" },
  };
  const policy = buildDefaultHeadroomPolicy();
  assert.deepEqual(providerEligibility(claude, 5, { nowMs: reset - 1, policy }), {
    eligible: false, reason: "refused-until-reset", headroomPercent: null,
  });
  assert.throws(() => selectWorkerProvider([claude, codex], 5, 0, undefined, { nowMs: reset - 1, policy }), ProviderCapacityBlockedError);
  assert.equal(providerRefusalCondition(codex), "full");
  assert.equal(providerRefusalCondition({ ...capacity("codex"), readable: false }), "cannot-be-asked");

  const recovered = selectWorkerProvider([claude, codex], 5, 0, undefined, { nowMs: reset, policy });
  assert.equal(recovered.provider, "claude");
  assert.equal(recovered.tightestRemainingPercent, 88);
  assert.deepEqual(recovered.draw?.probabilities, [{ provider: "claude", probability: 1 }]);
  const prepaid = { ...codex, credits: { hasCredits: true, unlimited: false, balance: 20 } };
  assert.equal(selectWorkerProvider([claude, prepaid], 5, 0, undefined, { nowMs: reset - 1, policy }).lane, "codex-credits");
});

test("provider selector splits exact ties by its seeded draw at equal probability", () => {
  const values = [capacity("claude", 10), capacity("codex", 10)];
  const sequence = Array.from({ length: 20 }, (_, index) => selectWorkerProvider(values, 5, dispatchSeed(index)));
  // Equal weights: a draw below one half takes the first-listed tie, the rest the second.
  assert.deepEqual(
    sequence.map((selection) => selection.provider),
    Array.from({ length: 20 }, (_, index) => routingDrawValue(dispatchSeed(index)).value < 0.5 ? "claude" : "codex"),
  );
  assert.ok(new Set(sequence.map((selection) => selection.provider)).size === 2, "both tied subscriptions are drawn");
  assert.ok(sequence.every((selection) => selection.allocationSharePercent === 50));
  assert.ok(sequence.every((selection) => selection.draw?.probabilities.every((entry) => entry.probability === 0.5)));
});

function routingPolicy(preference: "automatic" | "claude" | "codex"): EffectiveProviderRoutingPolicy {
  return {
    provenance: "default",
    committed: {
      enabledProviders: ["claude", "codex"],
      preference: "automatic",
      reservePercent: 5,
      parks: [],
      codexModelPreference: null,
    },
    enabledProviders: ["claude", "codex"],
    routableProviders: ["claude", "codex"],
    preference,
    reservePercent: 5,
    parks: [],
  };
}

test("an explicit provider preference remains authoritative and falls back only when ineligible", () => {
  const capacities = [capacity("claude", 0), capacity("codex", 70)];
  assert.equal(selectWorkerProviderForPolicy(capacities, routingPolicy("codex"), 0).selection.provider, "codex");

  const reserveFallback = selectWorkerProviderForPolicy(
    [capacity("claude", 0), capacity("codex", 95)],
    routingPolicy("codex"),
    0,
  );
  assert.equal(reserveFallback.selection.provider, "claude");
  assert.deepEqual(reserveFallback.preferenceBypass, { provider: "codex", reason: "below-reserve" });

  const unreadableFallback = selectWorkerProviderForPolicy(
    [capacity("claude", 0), { provider: "codex", readable: false, windows: [], detail: "offline" }],
    routingPolicy("codex"),
    0,
  );
  assert.equal(unreadableFallback.selection.provider, "claude");
  assert.deepEqual(unreadableFallback.preferenceBypass, { provider: "codex", reason: "unreadable" });
});

test("window consumption uses the largest reset-stable provider-window delta", () => {
  const before: ProviderCapacity = {
    provider: "codex",
    readable: true,
    windows: [
      { name: "5h", usedPercent: 10, resetsAt: 100 },
      { name: "7d", usedPercent: 20, resetsAt: 200 },
    ],
  };
  const after: ProviderCapacity = {
    provider: "codex",
    readable: true,
    windows: [
      { name: "5h", usedPercent: 12.5, resetsAt: 100 },
      { name: "7d", usedPercent: 21, resetsAt: 200 },
    ],
  };
  assert.deepEqual(providerWindowConsumption(before, after), {
    provider: "codex",
    percentConsumed: 2.5,
    windowName: "5h",
    resetsAt: 100,
  });
});

test("window consumption attributes only the selected model bucket, not provider allocation pressure", () => {
  const before: ProviderCapacity = {
    provider: "codex",
    readable: true,
    windows: [{ name: "Spark primary", usedPercent: 10, resetsAt: 100 }],
    allocationWindows: [
      { name: "Codex standard primary", usedPercent: 76, resetsAt: 200 },
      { name: "Spark primary", usedPercent: 10, resetsAt: 100 },
    ],
  };
  const after: ProviderCapacity = {
    provider: "codex",
    readable: true,
    windows: [{ name: "Spark primary", usedPercent: 11, resetsAt: 100 }],
    allocationWindows: [
      { name: "Codex standard primary", usedPercent: 90, resetsAt: 200 },
      { name: "Spark primary", usedPercent: 11, resetsAt: 100 },
    ],
  };
  assert.deepEqual(providerWindowConsumption(before, after), {
    provider: "codex",
    percentConsumed: 1,
    windowName: "Spark primary",
    resetsAt: 100,
  });
});

test("window consumption refuses a reset, unreadable source, provider mismatch, or counter regression", () => {
  const before: ProviderCapacity = {
    provider: "claude",
    readable: true,
    windows: [{ name: "5h", usedPercent: 80, resetsAt: "09:00" }],
  };
  assert.equal(
    providerWindowConsumption(before, {
      provider: "claude",
      readable: true,
      windows: [{ name: "5h", usedPercent: 2, resetsAt: "14:00" }],
    }).reason,
    "no-reset-stable-window",
  );
  assert.equal(
    providerWindowConsumption(before, { provider: "claude", readable: false, windows: [], detail: "offline" }).reason,
    "capacity-unreadable",
  );
  assert.equal(providerWindowConsumption(before, capacity("codex", 82)).reason, "provider-mismatch");
  assert.equal(
    providerWindowConsumption(before, {
      provider: "claude",
      readable: true,
      windows: [{ name: "5h", usedPercent: 79, resetsAt: "09:00" }],
    }).reason,
    "counter-regressed",
  );
  assert.equal(
    providerWindowConsumption(
      { ...before, windows: [{ name: "5h", usedPercent: 101, resetsAt: "09:00" }] },
      { ...before, windows: [{ name: "5h", usedPercent: 100, resetsAt: "09:00" }] },
    ).reason,
    "no-reset-stable-window",
    "invalid percentages must not become attribution candidates",
  );
});

test("window attribution refuses overlapping work on the same provider but not another provider", () => {
  clearProviderWindowMeasurements();
  const claudeBefore: ProviderCapacity = {
    provider: "claude",
    readable: true,
    windows: [{ name: "5h", usedPercent: 10, resetsAt: "09:00" }],
  };
  const codexBefore: ProviderCapacity = {
    provider: "codex",
    readable: true,
    windows: [{ name: "5h", usedPercent: 20, resetsAt: 123 }],
  };
  const first = beginProviderWindowMeasurement(claudeBefore);
  const codex = beginProviderWindowMeasurement(codexBefore);
  assert.equal(
    finishProviderWindowMeasurement(codex, {
      provider: "codex",
      readable: true,
      windows: [{ name: "5h", usedPercent: 21, resetsAt: 123 }],
    }).percentConsumed,
    1,
  );
  const second = beginProviderWindowMeasurement(claudeBefore);
  assert.equal(
    finishProviderWindowMeasurement(first, {
      provider: "claude",
      readable: true,
      windows: [{ name: "5h", usedPercent: 12, resetsAt: "09:00" }],
    }).reason,
    "overlapping-provider-work",
  );
  assert.equal(
    finishProviderWindowMeasurement(second, {
      provider: "claude",
      readable: true,
      windows: [{ name: "5h", usedPercent: 12, resetsAt: "09:00" }],
    }).reason,
    "overlapping-provider-work",
  );
});

test("abandoning a window measurement removes it from future overlap accounting", () => {
  clearProviderWindowMeasurements();
  const before: ProviderCapacity = {
    provider: "claude",
    readable: true,
    windows: [{ name: "5h", usedPercent: 10, resetsAt: "09:00" }],
  };
  const abandoned = beginProviderWindowMeasurement(before);
  abandonProviderWindowMeasurement(abandoned);
  const next = beginProviderWindowMeasurement(before);
  assert.equal(
    finishProviderWindowMeasurement(next, {
      provider: "claude",
      readable: true,
      windows: [{ name: "5h", usedPercent: 11, resetsAt: "09:00" }],
    }).percentConsumed,
    1,
  );
});

test("Claude usage maps every reported subscription window", () => {
  const mapped = claudeCapacityFromUsage({
    billingMode: "subscription",
    session: { percentUsed: 12, resetsAt: "soon" },
    weekly: [{ label: "all models", percentUsed: 34 }],
  });
  assert.deepEqual(mapped.windows.map((window) => window.usedPercent), [12, 34]);
});

// W1-T2949 — short-window pressure masking Claude's weekly headroom.
test("Claude allocation weighting uses comparable weekly projections, not the five-hour session window", () => {
  const claude = claudeCapacityFromUsage({
    billingMode: "subscription",
    session: { percentUsed: 54, resetsAt: "soon" },
    weekly: [
      { label: "all models", percentUsed: 7, resetsAt: "next week" },
      { label: "Opus", percentUsed: 5, resetsAt: "next week" },
    ],
  });
  const codex: ProviderCapacity = { provider: "codex", readable: true, windows: [{ name: "codex weekly", usedPercent: 29 }] };

  // The fleet-observed shape: Claude 54% session / 7% weekly vs Codex 29% weekly used to hand
  // Codex a 72.155% share by comparing Claude's five-hour remainder against Codex's weekly
  // remainder. Comparable weekly projections must flip that to a Claude majority instead.
  const selected = selectWorkerProvider([claude, codex], 5, 0);
  assert.equal(selected.provider, "claude");
  // Codex's observed share, on the OLD five-hour-vs-weekly comparison, was 72.155% — i.e. Claude
  // held only ~27.845%. The comparable weekly projection must invert that into a Claude majority.
  assert.ok(
    (selected.allocationSharePercent ?? 0) > 50,
    `expected a Claude majority (was Codex 72.155%), got ${JSON.stringify(selected)}`,
  );
});

test("Claude's five-hour session window remains a hard eligibility and reserve gate", () => {
  const exhaustedSession = claudeCapacityFromUsage({
    billingMode: "subscription",
    session: { percentUsed: 96, resetsAt: "soon" },
    weekly: [{ label: "all models", percentUsed: 7, resetsAt: "next week" }],
  });
  const codex = capacity("codex", 50);
  // A reserve-bound five-hour session excludes Claude before any allocation weight is computed,
  // even though its weekly projection alone shows plenty of headroom.
  assert.equal(selectWorkerProvider([exhaustedSession, codex], 5, 0).provider, "codex");

  const unreadable: ProviderCapacity = { provider: "claude", readable: false, windows: [], detail: "offline" };
  assert.equal(selectWorkerProvider([unreadable, codex], 5, 0).provider, "codex");

  const invalidSession: ProviderCapacity = {
    ...claudeCapacityFromUsage({
      billingMode: "subscription",
      session: { percentUsed: 12, resetsAt: "soon" },
      weekly: [{ label: "all models", percentUsed: 7, resetsAt: "next week" }],
    }),
    windows: [{ name: "session (5h)", usedPercent: Number.NaN }, { name: "weekly (all models)", usedPercent: 7 }],
  };
  assert.equal(selectWorkerProvider([invalidSession, codex], 5, 0).provider, "codex");
});

test("Claude allocation falls back to the session window when no weekly window is reported", () => {
  const noWeekly = claudeCapacityFromUsage({
    billingMode: "subscription",
    session: { percentUsed: 40, resetsAt: "soon" },
    weekly: [],
  });
  assert.equal(noWeekly.allocationWindows, undefined);
  assert.equal(noWeekly.readable, true, "an absent weekly window must not make a readable provider unreadable");

  const codex = capacity("codex", 40);
  const selected = selectWorkerProvider([noWeekly, codex], 5, 0);
  // Neither provider dominates once Claude falls back to its own 60%-remaining session window,
  // and that fallback is neither invented zero headroom (which would exclude Claude) nor invented
  // full headroom (which would always win Claude the tie).
  assert.equal(selected.tightestRemainingPercent, 60);
});

test("the Claude allocation projection is bounded to already-read names, percentages, and reset timestamps", () => {
  const mapped = claudeCapacityFromUsage({
    billingMode: "subscription",
    session: { percentUsed: 54, resetsAt: "soon" },
    weekly: [{ label: "all models", percentUsed: 7, resetsAt: "next week" }],
  });
  assert.deepEqual(mapped.allocationWindows, [{ name: "weekly (all models)", usedPercent: 7, resetsAt: "next week" }]);
  for (const window of mapped.allocationWindows ?? []) {
    assert.deepEqual(Object.keys(window).sort(), ["name", "resetsAt", "usedPercent"]);
  }
});

test("Claude's allocation-window projection leaves deterministic weighting and provider preference untouched", () => {
  // Squared weighting and provider-preference behavior are covered directly by the existing
  // "automatic provider routing" and "explicit provider preference" tests above, which pass
  // unmodified against this change — this test only pins that a Claude capacity WITHOUT a weekly
  // allocation projection still drives `selectWorkerProvider` through the unchanged fallback path
  // (`providerAllocationWindows`) rather than a new code path added elsewhere in the selector.
  const legacyClaude = capacity("claude", 55);
  assert.equal(legacyClaude.allocationWindows, undefined);
  const codex = capacity("codex", 12);
  const selected = selectWorkerProvider([legacyClaude, codex], 5, 0);
  assert.equal(selected.provider, "codex");
  assert.equal(selected.allocationWeight, (88 - 5) ** 2);
});

test("Claude capacity reads, caches, and tears down a control-only SDK session", async () => {
  clearClaudeCapacityCache();
  let opens = 0;
  let returns = 0;
  const config = { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["claude", "codex"] as Array<"claude" | "codex"> } };
  const first = await readClaudeProviderCapacity(config, {
    now: () => 100,
    openSession: () => {
      opens += 1;
      return {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 20 },
            seven_day: { utilization: 30 },
          },
        }),
        return: async () => {
          returns += 1;
          throw new Error("teardown is best effort");
        },
      };
    },
  });
  const cached = await readClaudeProviderCapacity(config, {
    now: () => 101,
    openSession: () => {
      throw new Error("cache miss");
    },
  });
  assert.equal(first.readable, true);
  assert.deepEqual(first.windows.map((window) => window.usedPercent), [20, 30]);
  assert.deepEqual(cached, first);
  assert.equal(opens, 1);
  assert.equal(returns, 1);

  const refreshed = await readClaudeProviderCapacity(config, {
    now: () => 102,
    forceRefresh: true,
    openSession: () => {
      opens += 1;
      return {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
          subscription_type: "max",
          rate_limits_available: true,
          rate_limits: {
            five_hour: { utilization: 21 },
            seven_day: { utilization: 31 },
          },
        }),
        return: async () => {
          returns += 1;
        },
      };
    },
  });
  assert.deepEqual(refreshed.windows.map((window) => window.usedPercent), [21, 31]);
  assert.equal(opens, 2, "an attribution boundary must bypass the routing cache");
  assert.equal(returns, 2);
});

test("Claude capacity distinguishes an absent SDK method from a thrown reading", async () => {
  const config = { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["claude", "codex"] as Array<"claude" | "codex"> } };
  clearClaudeCapacityCache();
  const absent = await readClaudeProviderCapacity(config, {
    openSession: () => ({ return: async () => undefined }),
  });
  assert.equal(absent.readable, false);
  assert.match(absent.detail ?? "", /unreadable/);

  clearClaudeCapacityCache();
  const failed = await readClaudeProviderCapacity(config, {
    openSession: () => ({
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => {
        throw new Error("usage refused");
      },
      return: async () => undefined,
    }),
  });
  assert.equal(failed.readable, false);
  assert.match(failed.detail ?? "", /usage refused/);
});

test("Codex app-server rate limits map primary and secondary windows", () => {
  const mapped = codexCapacityFromRateLimits({
    rateLimitsByLimitId: {
      codex: {
        limitId: "codex",
        primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 123 },
        secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 456 },
        rateLimitReachedType: null,
        spendControlReached: false,
      },
    },
    accountId: "account-1",
  });
  assert.equal(mapped.readable, true);
  assert.deepEqual(mapped.windows.map((window) => window.usedPercent), [28, 4]);
  assert.equal(mapped.accountLabel, "account-1");
});

test("Codex capacity never turns an absent percentage into zero", () => {
  assert.equal(codexCapacityFromRateLimits(undefined).readable, false);
  assert.deepEqual(codexCapacityFromRateLimits({ rateLimits: { primary: {}, secondary: null } }), {
    provider: "codex",
    readable: false,
    windows: [],
    detail: "no usable rate-limit windows",
  });
});

const visibleCodexModels = [
  { id: "fixture-frontier", displayName: "Fixture Frontier", isDefault: true, defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
  { id: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }] },
  { id: "gpt-6-luna", displayName: "GPT-6-Luna", defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "medium" }] },
  { id: "fixture-spark", displayName: "Fixture Spark", defaultReasoningEffort: "high", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }] },
];

const splitCodexLimits = {
  rateLimits: { limitId: "codex", primary: { usedPercent: 80 } },
  rateLimitsByLimitId: {
    codex: { limitId: "codex", primary: { usedPercent: 80 } },
    codex_bengalfox: { limitId: "codex_bengalfox", limitName: "Fixture Spark", primary: { usedPercent: 10 } },
  },
};

// Distinct leads exercise capability lookup. The effort-dependent test varies the balanced row.
const CAPABILITY_FIXTURE: CapabilityLadder = {
  ladder: { economy: 1, balanced: 2, frontier: 3 },
  claude: { haiku: "economy", sonnet: "balanced", opus: "frontier", "claude-opus-5": "frontier" },
  codex: {
    economy: {
      low: ["gpt-6-luna", "fixture-spark", "fixture-economy-backup"],
      medium: ["gpt-6-luna", "fixture-spark", "fixture-economy-backup"],
      high: ["gpt-6-luna", "fixture-spark", "fixture-economy-backup"],
    },
    balanced: {
      low: ["gpt-6.2-sol", "fixture-balanced-backup", "gpt-5.4"],
      medium: ["gpt-6.2-sol", "fixture-balanced-backup", "gpt-5.4"],
      high: ["gpt-6.2-sol", "fixture-balanced-backup", "gpt-5.4"],
    },
    frontier: {
      low: ["fixture-frontier", "fixture-balanced-backup"],
      medium: ["fixture-frontier", "fixture-balanced-backup"],
      high: ["fixture-frontier", "fixture-balanced-backup"],
    },
  },
};

type RpcRequest = { id?: number; method?: string };

function fakeAppServer(
  onRequest: (
    request: RpcRequest,
    io: { stdout: PassThrough; stderr: PassThrough; proc: EventEmitter },
  ) => void,
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => true });
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").trim().split("\n")) {
      if (line) onRequest(JSON.parse(line) as RpcRequest, { stdout, stderr, proc });
    }
  });
  return proc;
}

test("Codex model selector uses independent model headroom for economy mounts", () => {
  const selected = selectCodexModel(
    visibleCodexModels,
    splitCodexLimits,
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] } },
    "haiku",
    "low",
    CAPABILITY_FIXTURE,
  );
  assert.equal(selected.model, "fixture-spark");
  assert.equal(selected.effort, "low");
  assert.deepEqual(selected.windows.map((window) => window.usedPercent), [10]);
  assert.deepEqual(selected.allocationWindows?.map((window) => window.usedPercent), [80, 10]);
});

test("Codex model selector falls back to model-local allocation headroom when the standard bucket is absent", () => {
  const selected = selectCodexModel(
    visibleCodexModels,
    {
      rateLimitsByLimitId: {
        codex_bengalfox: {
          limitId: "codex_bengalfox",
          limitName: "Fixture Spark",
          primary: { usedPercent: 10 },
        },
      },
    },
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] } },
    "haiku",
    "low",
    CAPABILITY_FIXTURE,
  );
  assert.deepEqual(selected.windows.map((window) => window.usedPercent), [10]);
  assert.deepEqual(selected.allocationWindows?.map((window) => window.usedPercent), [10]);
});

test("Codex model selector preserves balanced and frontier quality tiers", () => {
  const config = { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] as Array<"codex"> } };
  assert.equal(selectCodexModel(visibleCodexModels, splitCodexLimits, config, "sonnet", "high", CAPABILITY_FIXTURE).model, "gpt-6.2-sol");
  assert.equal(selectCodexModel(visibleCodexModels, splitCodexLimits, config, "claude-opus-5", "high", CAPABILITY_FIXTURE).model, "fixture-frontier");
});

test("Codex model selector resolves a model whose name carries neither 'haiku' nor 'opus' by its DECLARED capability, not a substring guess (W1-T2573)", () => {
  const config = { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] as Array<"codex"> } };
  // "sonnet" contains neither "haiku" nor "opus" — the retired substring function silently fell
  // through to "balanced" for it by ACCIDENT (the same fallback every unmatched name got). Here
  // it resolves through the SAME declared capability row, on purpose, via the table.
  assert.equal(selectCodexModel(visibleCodexModels, splitCodexLimits, config, "sonnet", "medium", CAPABILITY_FIXTURE).model, "gpt-6.2-sol");
});

test("Codex model selector: effort changes the resolved candidates when the table declares different rows (W1-T2573)", () => {
  const config = { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] as Array<"codex"> } };
  const effortAwareFixture: CapabilityLadder = {
    ...CAPABILITY_FIXTURE,
    codex: {
      ...CAPABILITY_FIXTURE.codex,
      balanced: { low: ["gpt-6.2-sol"], medium: ["gpt-6.2-sol"], high: ["fixture-frontier"] },
    },
  };
  const mediumSelection = selectCodexModel(visibleCodexModels, splitCodexLimits, config, "sonnet", "medium", effortAwareFixture);
  const highSelection = selectCodexModel(visibleCodexModels, splitCodexLimits, config, "sonnet", "high", effortAwareFixture);
  assert.equal(mediumSelection.model, "gpt-6.2-sol");
  assert.equal(highSelection.model, "fixture-frontier");
  assert.notEqual(mediumSelection.model, highSelection.model, "a sonnet/high mount must not resolve the same Codex request as sonnet/medium");
});

test("Codex model override fails closed when the account does not expose it", () => {
  const selected = selectCodexModel(
    visibleCodexModels,
    splitCodexLimits,
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexModel: "not-on-account" } },
  );
  assert.equal(selected.readable, false);
  assert.match(selected.detail ?? "", /not available/);
});

test("Codex capacity RPC discovers models and selects the matching independent bucket", async (t) => {
  clearCodexCapacityCache();
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-capacity-owned-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const requests: string[] = [];
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: () => true });
  stdin.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").trim().split("\n")) {
      const request = JSON.parse(line) as { id?: number; method?: string };
      if (request.method) requests.push(request.method);
      if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
      if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
      if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: visibleCodexModels, nextCursor: null } })}\n`);
    }
  });
  const selected = await readCodexCapacity(
    { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh" } },
    { requestedModel: "haiku", requestedEffort: "low", spawn: () => proc as never, capabilities: CAPABILITY_FIXTURE },
  );
  assert.equal(selected.model, "fixture-spark");
  assert.deepEqual(requests, ["initialize", "initialized", "account/rateLimits/read", "model/list"]);

  const cached = await readCodexCapacity(
    { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh" } },
    { requestedModel: "haiku", requestedEffort: "low", spawn: () => { throw new Error("cache miss"); }, capabilities: CAPABILITY_FIXTURE },
  );
  assert.equal(cached.model, selected.model);

  const refreshedProc = fakeAppServer((request, { stdout }) => {
    if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
    if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: visibleCodexModels, nextCursor: null } })}\n`);
  });
  const refreshed = await readCodexCapacity(
    { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh" } },
    {
      requestedModel: "haiku",
      requestedEffort: "low",
      forceRefresh: true,
      selectedModel: "gpt-6.2-sol",
      spawn: () => refreshedProc as never,
      capabilities: CAPABILITY_FIXTURE,
    },
  );
  assert.equal(refreshed.model, "gpt-6.2-sol", "an attribution boundary must pin the model selected before the worker ran");

  const disappearedProc = fakeAppServer((request, { stdout }) => {
    if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
    if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: visibleCodexModels, nextCursor: null } })}\n`);
  });
  const disappeared = await readCodexCapacity(
    { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh" } },
    {
      forceRefresh: true,
      selectedModel: "gpt-no-longer-visible",
      spawn: () => disappearedProc as never,
      capabilities: CAPABILITY_FIXTURE,
    },
  );
  assert.deepEqual(disappeared, {
    provider: "codex",
    readable: false,
    windows: [],
    detail: "selected Codex model is no longer visible to this account: gpt-no-longer-visible",
    model: "gpt-no-longer-visible",
  });
});

test("Codex capacity makes toolchain and synchronous spawn failures unreadable", async () => {
  clearCodexCapacityCache();
  const unresolved = await readCodexCapacity(
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"] } },
    { resolveEnv: { PATH: "" } },
  );
  assert.equal(unresolved.readable, false);
  assert.match(unresolved.detail ?? "", /no codex executable/);

  const absent = await readCodexCapacity(
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/not/a/codex" } },
  );
  assert.equal(absent.readable, false);
  assert.match(absent.detail ?? "", /not executable/);

  const spawnFailed = await readCodexCapacity(
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome: "/tmp/codex-spawn-fail" } },
    { spawn: () => { throw new Error("spawn refused"); } },
  );
  assert.equal(spawnFailed.readable, false);
  assert.match(spawnFailed.detail ?? "", /spawn refused/);
});

test("Codex capacity fails closed on malformed, exited, errored, and paginated RPC sessions", async () => {
  const config = (home: string) => ({
    claudeBin: "/unused",
    root: "/tmp",
    workerProviders: { enabled: ["codex"] as Array<"codex">, codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome: home },
  });
  const run = async (
    home: string,
    handler: Parameters<typeof fakeAppServer>[0],
    timeoutMs = 50,
  ) => {
    clearCodexCapacityCache();
    const proc = fakeAppServer(handler);
    return readCodexCapacity(config(home), { timeoutMs, spawn: () => proc as never });
  };
  const initialize = (request: RpcRequest, stdout: PassThrough) => {
    if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
  };

  const rateError = await run("/tmp/codex-rate-error", (request, { stdout }) => {
    initialize(request, stdout);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, error: { message: "rate RPC refused" } })}\n`);
  });
  assert.match(rateError.detail ?? "", /rate RPC refused/);

  const modelError = await run("/tmp/codex-model-error", (request, { stdout }) => {
    initialize(request, stdout);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
    if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, error: { message: "model RPC refused" } })}\n`);
  });
  assert.match(modelError.detail ?? "", /model RPC refused/);

  const paginated = await run("/tmp/codex-paginated", (request, { stdout }) => {
    initialize(request, stdout);
    if (request.id === 2) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
    if (request.id === 3) stdout.write(`${JSON.stringify({ id: 3, result: { data: [], nextCursor: "more" } })}\n`);
  });
  assert.match(paginated.detail ?? "", /100-model page/);

  const malformed = await run("/tmp/codex-malformed", (request, { stdout }) => {
    if (request.id === 1) stdout.write("not-json\n");
  }, 5);
  assert.match(malformed.detail ?? "", /timed out/);

  const exited = await run("/tmp/codex-exited", (request, { stderr, proc }) => {
    if (request.id === 1) {
      stderr.write("diagnostic tail");
      proc.emit("exit", 7);
    }
  });
  assert.match(exited.detail ?? "", /exited 7: diagnostic tail/);
});

test("Codex capacity accepts model-list-first response ordering", async () => {
  clearCodexCapacityCache();
  let heldRateRequest = false;
  const proc = fakeAppServer((request, { stdout }) => {
    if (request.id === 1) stdout.write(`${JSON.stringify({ id: 1, result: {} })}\n`);
    if (request.id === 2) heldRateRequest = true;
    if (request.id === 3) {
      stdout.write(`${JSON.stringify({ id: 3, result: { data: visibleCodexModels, nextCursor: null } })}\n`);
      if (heldRateRequest) stdout.write(`${JSON.stringify({ id: 2, result: splitCodexLimits })}\n`);
    }
  });
  const selected = await readCodexCapacity(
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexHome: "/tmp/codex-model-first" } },
    { spawn: () => proc as never },
  );
  assert.equal(selected.readable, true);
});

test("Codex JSONL maps thread, final message, and token usage to the worker envelope", () => {
  const parsed = parseCodexJsonl([
    JSON.stringify({ type: "thread.started", thread_id: "thread-1" }),
    JSON.stringify({ type: "turn.started" }),
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } }),
    JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 25, output_tokens: 10 } }),
  ].join("\n"));
  assert.equal(parsed.sessionId, "thread-1");
  assert.equal(parsed.text, "done");
  assert.deepEqual(parsed.tokens, { input: 100, output: 10, cacheRead: 25, cacheCreation: 0 });
  assert.equal(parsed.isError, false);
});

test("harness contract keeps unsupported Codex identity and compaction distinct from unknown", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-harness-codex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  let commandArgs: string[] = [];
  const result = await spawnCodexWorker({
    cwd: dir, workerHome: dir, settingsFile: join(REPO_ROOT, "settings", "worker.json"),
    prompt: "fixture", tools: ["Read"], resumeSessionId: "private-session",
    containment: { spawn: ({ args }) => {
      commandArgs = args;
      setImmediate(() => {
        for (const event of [
          { type: "thread.started", thread_id: "private-session" },
          { type: "turn.started" },
          { type: "item.completed", item: { type: "agent_message", text: "tool was denied" } },
          { type: "turn.completed", usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
        ]) proc.stdout.write(`${JSON.stringify(event)}\n`);
        proc.stdout.end();
        proc.emit("exit", 0);
      });
      return { process: proc as never, pid: 1 };
    }, teardown: () => {} },
  }, { root: dir, claudeBin: "/unused", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } });
  assert.deepEqual(commandArgs.slice(0, 2), ["exec", "resume"]);
  assert.equal(result.isError, false);
  assert.equal(result.servedModel, null);
  assert.equal(result.compactionConfigured, false);
  assert.ok(result.capabilityContract, "a codex run carries its capability record");
  assert.equal(result.capabilityContract.capabilities.configuredCompaction.declared, "unsupported");
  assert.equal(result.capabilityContract.capabilities.servedModelIdentity.tested, "unknown");
  assert.equal(result.capabilityContract.capabilities.resume.tested, "supported");
  assert.equal(result.capabilityContract.preToolInterception, "NOT_RUN");
  assert.equal(result.capabilityContract.capabilities.preToolInterception.installed, "NOT_RUN");
  const unknown = buildWorkerCapabilityContract("unrecognized", { resume: true, compactionConfigured: true });
  assert.equal(unknown.adapter, "unknown");
  assert.ok(Object.values(unknown.capabilities).every(row => row.declared === "unknown" && row.installed === "NOT_RUN"));
});

test("harness contract cannot promote declared fixture skipped or stale evidence to observed enforcement", () => {
  const binding = { adapter: "claude", adapterRevision: "a".repeat(40), executableSha256: "b".repeat(64),
    policySha256: "c".repeat(64), environment: "linux-container" } as const;
  const evidence = { class: "observed-installed-runtime", outcome: "supported", binding } as const;
  const read = (record: unknown, current: unknown = binding) => buildWorkerCapabilityContract("claude", {}, {
    binding: current, capabilities: { resume: record },
  }).capabilities.resume.installed;
  assert.equal(read(evidence), "supported");
  assert.equal(read(undefined), "NOT_RUN");
  for (const outcome of ["SKIPPED", "NOT_RUN"] as const) assert.equal(read({ ...evidence, outcome }), outcome);
  for (const evidenceClass of ["declared", "deterministic-adapter-test"]) {
    assert.equal(read({ ...evidence, class: evidenceClass }), "unknown");
  }
  for (const stale of [
    { adapter: "codex" }, { adapterRevision: "d".repeat(40) }, { executableSha256: "d".repeat(64) },
    { policySha256: "d".repeat(64) }, { environment: "linux-host" },
  ]) assert.equal(read({ ...evidence, binding: { ...binding, ...stale } }), "unknown");
  assert.equal(read(evidence, { ...binding, executableSha256: null }), "unknown");
  assert.equal(read({ ...evidence, outcome: "pass" }), "unknown");
  const interception = (source?: string) => buildWorkerCapabilityContract("claude", {}, {
    binding, capabilities: { preToolInterception: { ...evidence, source } },
  }).capabilities.preToolInterception.installed;
  assert.equal(interception(), "unknown");
  assert.equal(interception("pre-tool-hook-denial"), "supported");
});

test("W1-T3490 criterion 2: fragmented Codex JSONL remains a complete neutral worker result", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const workerHome = mkdtempSync(join(tmpdir(), "rmd-codex-home-"));
  // A tool-less spawn is a writer, whose async Git probe runs BEFORE the containment spawn: the child may
  // only exit once it exists, or its `exit` has no listener and the worker waits forever.
  let spawned!: () => void;
  const hasSpawned = new Promise<void>((resolve) => { spawned = resolve; });
  try {
    const resultPromise = spawnCodexWorker(
      {
        workerHome,
        cwd: process.cwd(),
        prompt: "collect fragmented JSONL",
        settingsFile: join(process.cwd(), "settings", "worker.json"),
        containment: {
          spawn: () => { spawned(); return { process: proc as never, pid: 34_901 }; },
          teardown: () => {},
        },
      },
      { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
    );
    stdout.write('{"type":"thread.');
    stdout.write('started","thread_id":"fragmented-thread"}\n{"type":"turn.started"}\n');
    stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"done"}}\n');
    stdout.write('{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":25,"output_tokens":10}}\n');
    stdout.end();
    await hasSpawned;
    await new Promise((resolve) => setImmediate(resolve));
    proc.emit("exit", 0);

    const result = await resultPromise;
    assert.equal(result.sessionId, "fragmented-thread");
    assert.equal(result.text, "done");
    assert.deepEqual(result.blocks, ["done"]);
    assert.deepEqual(result.tokens, { input: 100, output: 10, cacheRead: 25, cacheCreation: 0 });
    assert.equal(result.isError, false);
  } finally {
    rmSync(workerHome, { recursive: true, force: true });
  }
});

test("W1-T3490 criterion 1: an over-budget Codex stream tears down its contained process exactly once", { timeout: 5000 }, async () => {
  for (const [stream, limitBytes] of [
    ["stdout", CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES],
  ] as const) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    const workerHome = mkdtempSync(join(tmpdir(), "rmd-codex-home-"));
    let teardownCalls = 0;
    let exited = false;
    try {
      const resultPromise = spawnCodexWorker(
        {
          workerHome,
          cwd: process.cwd(),
          prompt: `bound ${stream}`,
          settingsFile: join(process.cwd(), "settings", "worker.json"),
          containment: {
            spawn: (_options, onStderr) => {
              stderr.on("data", (chunk: Buffer) => onStderr?.(chunk.toString("utf8")));
              return { process: proc as never, pid: 34_902 };
            },
            teardown: (pid) => {
              assert.equal(pid, 34_902);
              teardownCalls += 1;
              if (!exited) {
                exited = true;
                proc.emit("exit", null);
              }
            },
          },
        },
        { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
      );
      (stream === "stdout" ? stdout : stderr).write(Buffer.alloc(limitBytes + 1, "x"));
      await assert.rejects(resultPromise, (error: unknown) => {
        assert.ok(isCodexWorkerOutputLimitError(error));
        assert.equal(error.stream, stream);
        assert.equal(error.limitBytes, limitBytes);
        assert.equal(error.observedBytes, limitBytes + 1);
        return true;
      });
      assert.equal(teardownCalls, 1, `${stream} overflow tears down the contained group once`);
    } finally {
      rmSync(workerHome, { recursive: true, force: true });
    }
  }
});

test("W1-T3787 event bytes distinguish retained JSONL kinds in test/worker-provider.test.ts", { timeout: 5000 }, async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const workerHome = mkdtempSync(join(tmpdir(), "rmd-codex-home-"));
  let exited = false;
  try {
    const resultPromise = spawnCodexWorker(
      {
        workerHome,
        cwd: process.cwd(),
        prompt: "bounded event evidence",
        settingsFile: join(process.cwd(), "settings", "worker.json"),
        containment: {
          spawn: () => ({ process: proc as never, pid: 34_903 }),
          teardown: () => {
            if (!exited) {
              exited = true;
              proc.emit("exit", null);
            }
          },
        },
      },
      { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
    );
    stdout.write('{"type":"thread.started","thread_id":"bounded"}\n');
    stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"kept"}}\n');
    stdout.write('{"type":"turn.started"');
    stdout.write(Buffer.alloc(CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES + 1, "x"));
    await assert.rejects(resultPromise, (error: unknown) => {
      assert.ok(isCodexWorkerOutputLimitError(error));
      assert.equal(error.limitBytes, CODEX_WORKER_STDOUT_STREAM_BACKSTOP_BYTES);
      assert.ok(error.eventBytesByKind["thread.started"] > 0);
      assert.deepEqual(error.event_bytes_by_kind, error.eventBytesByKind);
      assert.ok(error.eventBytesByKind["item.completed:agent_message"] > 0);
      assert.notEqual(error.eventBytesByKind["thread.started"], error.eventBytesByKind["item.completed:agent_message"]);
      assert.ok(error.pendingLineBytes > 0, "the unfinished line is reported separately from complete events");
      assert.ok(Object.keys(error.eventBytesByKind).length <= 12, "event keys stay on the fixed allowlist");
      return true;
    });
  } finally {
    rmSync(workerHome, { recursive: true, force: true });
  }
});

test("Codex JSONL preserves turn failure as an error verdict", () => {
  const parsed = parseCodexJsonl([
    "not-json",
    JSON.stringify({ type: "turn.failed", error: { message: "rate limit reached" } }),
  ].join("\n"));
  assert.equal(parsed.isError, true);
  assert.match(parsed.errors.join(" "), /unparseable Codex event/);
  assert.match(parsed.errors.join(" "), /rate limit/);
});

test("Codex JSONL normalizes a pinned subscription refusal only from terminal error evidence", () => {
  const message =
    "You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.";
  const parsed = parseCodexJsonl([
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } }),
    JSON.stringify({ type: "error", error: { message } }),
    JSON.stringify({ type: "turn.failed", error: { message } }),
  ].join("\n"), Date.parse("2026-09-01T16:00:00.000Z"));
  assert.equal(parsed.isError, true);
  assert.equal(parsed.subtype, "error_codex");
  assert.equal(parsed.usageRefusal?.matched, "You've hit your usage limit");

  const proseOnly = parseCodexJsonl(
    JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: message } }),
  );
  assert.equal(proseOnly.usageRefusal, undefined, "agent prose must never classify the account as refused");
});

test("Codex hook profile fails closed when the validated worker policy has no command floor", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-hook-profile-"));
  const settingsFile = join(root, "worker.json");
  try {
    writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
    assert.throws(() => codexPreToolUseProfile(settingsFile), /must define at least one PreToolUse hook/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Base sandbox stanza shared by the malformed-hook fixtures below — the shape
 *  {@link validateWorkerSettingsFile} requires before {@link codexPreToolUseProfile} ever
 *  inspects `hooks`. */
const CODEX_HOOK_PROFILE_BASE_SANDBOX = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false };

function writeCodexHookProfileFixture(root: string, preToolUse: unknown): string {
  const settingsFile = join(root, "worker.json");
  writeFileSync(
    settingsFile,
    JSON.stringify({ sandbox: CODEX_HOOK_PROFILE_BASE_SANDBOX, hooks: { PreToolUse: preToolUse } }),
  );
  return settingsFile;
}

test("a Codex worker's safety hook refuses the tool call when the hook itself fails", () => {
  const profile = codexPreToolUseProfile(join(REPO_ROOT, "settings", "worker.json")).find((arg) => arg.startsWith("hooks.PreToolUse="))!;
  const count = (text: string) => profile.split(text).length - 1;
  assert.ok(count('{type="command",') > 0);
  assert.equal(count(',timeout=30,onFailure="block"}'), count('{type="command",'), "every handler carries the policy");
});

test("a Codex run given the committed worker policy gets a hook that exists", () => {
  // Several judges pass the template itself. Its hook path is a placeholder that no shell can run, so the hook always failed.
  const profile = codexPreToolUseProfile(join(REPO_ROOT, "settings", "worker.json")).find((arg) => arg.startsWith("hooks.PreToolUse="))!;
  assert.ok(profile.includes(`bash ${join(REPO_ROOT, "hooks", "deny-floor.sh")} `));
  assert.ok(!profile.includes("HOOKS_DIR"));
  assert.ok(existsSync(join(REPO_ROOT, "hooks", "deny-floor.sh")));
});

test("Codex hook profile fails closed on a PreToolUse entry with an unreadable matcher", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-hook-profile-"));
  try {
    const settingsFile = writeCodexHookProfileFixture(root, [{ matcher: 123, hooks: [] }]);
    assert.throws(
      () => codexPreToolUseProfile(settingsFile),
      /PreToolUse\[0\] has an unreadable matcher or empty hooks list/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex hook profile fails closed on a PreToolUse hook that is not a command hook", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-hook-profile-"));
  try {
    const settingsFile = writeCodexHookProfileFixture(root, [
      { matcher: "Bash", hooks: [{ type: "prompt", command: "", onFailure: "block" }] },
    ]);
    assert.throws(
      () => codexPreToolUseProfile(settingsFile),
      /PreToolUse\[0\]\.hooks\[0\] is not a command hook/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex hook profile fails closed on a PreToolUse hook with an invalid timeout", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-hook-profile-"));
  try {
    const settingsFile = writeCodexHookProfileFixture(root, [
      { matcher: "Bash", hooks: [{ type: "command", command: "./deny-floor.sh", timeout: -5, onFailure: "block" }] },
    ]);
    assert.throws(
      () => codexPreToolUseProfile(settingsFile),
      /PreToolUse\[0\]\.hooks\[0\] has an invalid timeout/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex spawn carries a subscription refusal through the shared ledger seam", async (t) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const startedAt = Date.UTC(2026, 0, 1, 4, 59, 0, 0);
  const refusalAt = Date.UTC(2026, 0, 1, 5, 1, 0, 0);
  let clockCalls = 0;
  t.mock.method(Date, "now", () => (clockCalls++ === 0 ? startedAt : refusalAt));
  const message =
    "You've hit your usage limit. Your window resets 5:00 (UTC). Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again later.";
  stdin.on("finish", () => {
    stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "codex-refused" })}\n`);
    stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);
    stdout.write(`${JSON.stringify({ type: "error", error: { message } })}\n`);
    stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message } })}\n`);
    stdout.end();
    queueMicrotask(() => proc.emit("exit", 1));
  });
  const result = await spawnCodexWorker(
    {
      // W1-T2800: the Codex spawn now requires an explicit redirected worker home.
      workerHome: mkdtempSync(join(tmpdir(), "rmd-codex-home-")),
      cwd: process.cwd(),
      prompt: "do the task",
      settingsFile: join(process.cwd(), "settings", "worker.json"),
      containment: {
        spawn: () => ({ process: proc as never, pid: 42_425 }),
        teardown: () => {},
      },
    },
    { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
  );
  assert.equal(result.isError, true, "Codex 0.152.0's turn.failed remains an error");
  assert.equal(result.subtype, "error_codex");
  assert.equal(result.usageRefusal?.matched, "You've hit your usage limit");
  assert.equal(result.usageRefusal?.resetsAtMs, Date.UTC(2026, 0, 2, 5, 0, 0), "the terminal event time decides reset rollover");
  assert.equal(workerLedgerFields(result).verdict, "usage_refused");
});

test("spawnWorker routes an opted-in call to Codex, preserves containment, and publishes its intended allocation", async (t) => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  let prompt = "";
  let tornDown = 0;
  let spawnedArgs: string[] = [];
  let spawnedEnv: Record<string, string | undefined> = {};
  const codexCapacityRequests: Array<{ forceRefresh?: boolean; selectedModel?: string }> = [];
  const assignments: Array<{
    id: string;
    phase: string;
    selected: { provider: string; model: string; effort: string; accountLabel?: string };
  }> = [];
  const diagnostics: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => diagnostics.push(parts.map(String).join(" ")));
  stdin.on("data", (chunk: Buffer) => {
    prompt += chunk.toString("utf8");
  });
  stdin.on("finish", () => {
    stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "codex-thread" })}\n`);
    stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);
    stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "REPORT\nPR_URL: https://github.com/acme/repo/pull/1" } })}\n`);
    stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } })}\n`);
    stdout.end();
    queueMicrotask(() => proc.emit("exit", 0));
  });
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-route-"));
  // W1-T14200: an injected clock (the real instant, so freshness reads are unchanged) the routing timing names.
  const routeNowMs = Date.now();
  const result = await withLiveSpawnAllowed(() =>
    spawnWorker({
      cwd: process.cwd(),
      permissionMode: "bypassPermissions",
      settingsFile: join(process.cwd(), "settings", "worker.json"),
      prompt: "do the task",
      env: { SAFE_VALUE: "kept", OPENAI_API_KEY: "removed", ANTHROPIC_API_KEY: "removed" },
      config: {
        claudeBin: "/unused/claude",
        root,
        workerProviders: { enabled: ["claude", "codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" },
      },
      providerRouting: {
        readClaude: async () => capacity("claude", 80),
        readCodex: async (_config, request) => {
          codexCapacityRequests.push(request);
          const usedPercent = codexCapacityRequests.length === 3 ? 12 : 10;
          return {
            provider: "codex",
            readable: true,
            windows: [{ name: "codex 7d", usedPercent, resetsAt: 123 }],
            allocationWindows: [
              { name: "codex standard 7d", usedPercent: 76, resetsAt: 456 },
              { name: "codex 7d", usedPercent, resetsAt: 123 },
            ],
            accountLabel: "codex-account",
            model: "gpt-6.2-sol",
            effort: "high",
          };
        },
        draw: 0,
        writeStatus: (_root, input) => writeProviderRoutingStatus(root, input),
        now: () => routeNowMs,
      },
      onSelectionAssignment: (assignment) => assignments.push(assignment),
      containment: {
        spawn: (options) => {
          assert.equal(assignments.length, 1, "the durable assignment is emitted before the Codex process is created");
          spawnedArgs = options.args;
          spawnedEnv = options.env;
          return { process: proc as never, pid: 42_424 };
        },
        teardown: (pid) => {
          assert.equal(pid, 42_424);
          tornDown += 1;
        },
      },
    }),
  );
  assert.equal(result.provider, "codex");
  assert.equal(result.accountLabel, "codex-account");
  assert.equal(result.sessionId, "codex-thread");
  assert.equal(result.model, "gpt-6.2-sol");
  assert.deepEqual(spawnedArgs.slice(spawnedArgs.indexOf("--model"), spawnedArgs.indexOf("--model") + 2), ["--model", "gpt-6.2-sol"]);
  assert.ok(spawnedArgs.includes('model_reasoning_effort="high"'));
  assert.ok(spawnedArgs.includes("--dangerously-bypass-hook-trust"));
  assert.ok(spawnedArgs.some((arg) => arg.startsWith("hooks.PreToolUse=") && arg.includes("deny-floor.sh")));
  assert.equal(spawnedEnv.SAFE_VALUE, "kept");
  assert.equal(spawnedEnv.OPENAI_API_KEY, undefined);
  assert.equal(spawnedEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(tornDown, 1);
  assert.match(prompt, /read and follow.*CLAUDE\.md/s);
  assert.equal(workerLedgerFields(result).provider, "codex");
  assert.equal(assignments[0]?.phase, "pre-execution");
  assert.deepEqual(assignments[0]?.selected, {
    provider: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    accountLabel: "codex-account",
  });
  assert.equal(workerLedgerFields(result).selection_assignment_id, assignments[0]?.id);
  assert.equal(workerLedgerFields(result).served_model, null, "assignment remains distinct from an unreported provider receipt");
  assert.deepEqual(codexCapacityRequests, [
    { requestedModel: undefined, requestedEffort: undefined, reservePercent: 5,
      headroomTiming: { nowMs: routeNowMs, policy: buildDefaultHeadroomPolicy() } },
    { requestedModel: undefined, requestedEffort: undefined, forceRefresh: true, selectedModel: "gpt-6.2-sol" },
    { requestedModel: undefined, requestedEffort: undefined, forceRefresh: true, selectedModel: "gpt-6.2-sol" },
  ]);
  assert.deepEqual(workerLedgerFields(result).window_consumption, {
    provider: "codex",
    percent_consumed: 2,
    window: "codex 7d",
    resets_at: 123,
  });
  const routingEvent = diagnostics
    .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } })
    .find((event) => event?.event === "worker.provider.selected");
  assert.equal(routingEvent?.allocation_weight, 19 ** 2);
  assert.ok(Number(routingEvent?.allocation_share_percent) > 61);
  assert.ok(Number(routingEvent?.allocation_share_percent) < 62);
  assert.deepEqual(
    (routingEvent?.capacities as Array<Record<string, unknown>>)[1]?.allocation_windows,
    [
      { name: "codex standard 7d", used_percent: 76 },
      { name: "codex 7d", used_percent: 10 },
    ],
  );
  const status = readProviderRoutingStatus(root);
  assert.equal(status.selected?.allocationWeight, 19 ** 2);
  assert.ok((status.selected?.allocationSharePercent ?? 0) > 61);
  assert.ok((status.selected?.allocationSharePercent ?? 0) < 62);
  assert.deepEqual(status.providers?.find((provider) => provider.provider === "codex")?.allocationWindows?.map((window) => window.usedPercent), [76, 10]);
});

test("the unchanged Claude spawn path labels its successful provider", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-claude-provider-"));
  const result = await spawnWorker({
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    settingsFile: join(process.cwd(), "settings", "worker.json"),
    prompt: "legacy Claude path",
    config: { claudeBin: "/unused", root },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: {
        env: { RMD_CLAUDE_BIN: "/fake/claude" },
        home: root,
        exists: () => true,
        which: () => "/fake/claude",
        canExecute: () => true,
        locations: [],
      },
    },
    keychain: {
      platform: "linux",
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }),
    },
    queryFn: (() => (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "claude-session",
        total_cost_usd: 0,
        num_turns: 1,
      };
    })()) as never,
  });
  assert.equal(result.provider, "claude");
  assert.equal(result.text, "done");
  assert.equal(result.windowConsumption, undefined, "Claude-only installs must perform no attribution reads");
});

test("a sink that throws on the pre-execution assignment is visible on stderr, never a routing decision, and the terminal row carries no assignment id", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-claude-assignment-write-failed-"));
  const diagnostics: string[] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => diagnostics.push(parts.map(String).join(" ")));
  const result = await spawnWorker({
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    settingsFile: join(process.cwd(), "settings", "worker.json"),
    prompt: "a sink that refuses to accept the assignment",
    config: { claudeBin: "/unused", root },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: {
        env: { RMD_CLAUDE_BIN: "/fake/claude" },
        home: root,
        exists: () => true,
        which: () => "/fake/claude",
        canExecute: () => true,
        locations: [],
      },
    },
    keychain: {
      platform: "linux",
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }),
    },
    queryFn: (() => (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done despite the sink's own failure",
        session_id: "claude-session-write-failed",
        total_cost_usd: 0,
        num_turns: 1,
      };
    })()) as never,
    onSelectionAssignment: () => {
      throw new Error("durable sink unavailable");
    },
  });
  assert.equal(result.provider, "claude", "a sink failure never changes the routing decision");
  assert.equal(result.text, "done despite the sink's own failure", "the spawn itself still completes normally");
  assert.equal(result.selectionAssignmentId, undefined, "no id to join a terminal row to when the write itself failed");
  const failure = diagnostics
    .map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } })
    .find((event) => event?.event === "worker.selection_assignment_write_failed");
  assert.ok(failure, "the write failure is visible on stderr, never silently swallowed");
  assert.equal(failure?.reason, "write-failed");
});

async function spawnMeasuredClaude(
  readClaude: (request?: { forceRefresh?: boolean }) => Promise<ProviderCapacity>,
) {
  const root = mkdtempSync(join(tmpdir(), "rmd-claude-window-consumption-"));
  return spawnWorker({
    cwd: process.cwd(),
    permissionMode: "bypassPermissions",
    settingsFile: join(process.cwd(), "settings", "worker.json"),
    prompt: "measure Claude",
    config: {
      claudeBin: "/unused",
      root,
      workerProviders: { enabled: ["claude", "codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" },
    },
    providerRouting: {
      readClaude,
      readCodex: async () => capacity("codex", 80),
    },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: {
        env: { RMD_CLAUDE_BIN: "/fake/claude" },
        home: root,
        exists: () => true,
        which: () => "/fake/claude",
        canExecute: () => true,
        locations: [],
      },
    },
    keychain: {
      platform: "linux",
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }),
    },
    queryFn: (() => (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "claude-session",
        total_cost_usd: 0,
        num_turns: 1,
      };
    })()) as never,
  });
}

test("a multi-provider Claude call ledgers reset-stable exclusive window consumption", async () => {
  const claudeRequests: Array<{ forceRefresh?: boolean } | undefined> = [];
  const result = await spawnMeasuredClaude(async (request) => {
    claudeRequests.push(request);
    const usedPercent = claudeRequests.length === 3 ? 11.5 : 10;
    return {
      provider: "claude",
      readable: true,
      windows: [{ name: "session (5h)", usedPercent, resetsAt: "09:00" }],
    };
  });
  assert.deepEqual(claudeRequests, [undefined, { forceRefresh: true }, { forceRefresh: true }]);
  assert.deepEqual(workerLedgerFields(result).window_consumption, {
    provider: "claude",
    percent_consumed: 1.5,
    window: "session (5h)",
    resets_at: "09:00",
  });
});

test("an unreadable opening boundary does not prevent a selected worker from running", async () => {
  clearProviderWindowMeasurements();
  let reads = 0;
  const result = await spawnMeasuredClaude(async () => {
    reads += 1;
    if (reads === 2) throw new Error("opening boundary offline");
    return {
      provider: "claude",
      readable: true,
      windows: [{ name: "session (5h)", usedPercent: 10, resetsAt: "09:00" }],
    };
  });
  assert.equal(reads, 2, "no closing read is possible without an opening measurement");
  assert.equal(result.text, "done");
  assert.equal(result.windowConsumption, undefined);
});

test("an unreadable closing boundary is explicit and releases the provider measurement", async () => {
  clearProviderWindowMeasurements();
  let reads = 0;
  const result = await spawnMeasuredClaude(async () => {
    reads += 1;
    if (reads === 3) throw new Error("closing boundary offline");
    return {
      provider: "claude",
      readable: true,
      windows: [{ name: "session (5h)", usedPercent: 10, resetsAt: "09:00" }],
    };
  });
  assert.equal(reads, 3);
  assert.deepEqual(workerLedgerFields(result).window_consumption, {
    provider: "claude",
    percent_consumed: null,
    reason: "capacity-unreadable",
  });

  const next = beginProviderWindowMeasurement({
    provider: "claude",
    readable: true,
    windows: [{ name: "session (5h)", usedPercent: 10, resetsAt: "09:00" }],
  });
  assert.equal(
    finishProviderWindowMeasurement(next, {
      provider: "claude",
      readable: true,
      windows: [{ name: "session (5h)", usedPercent: 11, resetsAt: "09:00" }],
    }).percentConsumed,
    1,
    "failed closing telemetry must not poison later attribution",
  );
});

test("W1-T3490 criterion 3: Codex worker clock bound tears down the contained process and fails the run", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  let teardownCalls = 0;
  let exited = false;
  await assert.rejects(
    spawnCodexWorker(
      {
        // W1-T2800: the Codex spawn now requires an explicit redirected worker home.
        workerHome: mkdtempSync(join(tmpdir(), "rmd-codex-home-")),
        cwd: process.cwd(),
        prompt: "wait forever",
        settingsFile: join(process.cwd(), "settings", "worker.json"),
        clockBound: { boundMs: 1 },
        containment: {
          spawn: () => ({ process: proc as never, pid: 9_001 }),
          teardown: (pid) => {
            assert.equal(pid, 9_001);
            teardownCalls += 1;
            if (!exited) {
              exited = true;
              proc.emit("exit", null);
            }
          },
        },
      },
      { claudeBin: "/unused", root: "/tmp", workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
    ),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(!isCodexWorkerOutputLimitError(error));
      assert.match(error.message, /exceeded the 1ms clock bound/);
      return true;
    },
  );
  assert.equal(teardownCalls, 1, "the independent clock bound still owns one contained teardown");
});

test("Foundry Claude OpenAI chat and brokered search reserve through the pilot-aware helper", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-pilot-provider-adapters-")));
  const allowance = join(root, "fleet-allowance.json");
  const config = { root, dailyCapUsd: 10, claudeBin: "/unused", workerProviders: {
    enabled: ["cash"], fleetCashAllowancePath: allowance, cashEndpoint: "https://chat.example.test/",
    cashWebSearch: true,
  } } as Config;
  const capability = issueCanaryPilotBudgetCapability({ phase: "smoke", sharedAllowancePath: allowance });
  const at = Date.parse("2026-10-07T12:00:00Z");
  const baseEnv = { RMD_OPENWEIGHT_API_KEY: "fixture-worker-key", [CASH_WEB_SEARCH_KEY_ENV]: "fixture-search-key",
    [FOUNDRY_CLAUDE_API_KEY_ENV]: "fixture-foundry-key", [FOUNDRY_CLAUDE_ENDPOINT_ENV]: "https://foundry.example.test/anthropic" };
  const dbPath = `${allowance}.model-canary-pilot.sqlite`;
  try {
    writeFileSync(allowance, JSON.stringify({ utcDay: "2026-10-07", fleetCapUsd: 10, reservations: {} }), { mode: 0o600 });
    await withCanaryPilotBudget(capability, async () => {
      const foundry = await spawnOpenWeightWorker({ cwd: root, workerHome: join(root, "foundry-home"), prompt: "one answer",
        env: baseEnv, clock: fixedClock(at), fetchImpl: async () => new Response(JSON.stringify({ id: "foundry-1",
          model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 100, output_tokens: 20 } }), { status: 200 }),
      }, config, { model: "claude-haiku-5-5", effort: "low" });
      assert.equal(foundry.isError, false, JSON.stringify(foundry));

      let chatTurn = 0;
      const openweight = await spawnOpenWeightWorker({ cwd: root, workerHome: join(root, "openweight-home"),
        prompt: "search and summarize", tools: ["Read", "WebSearch"], maxTurns: 4,
        env: baseEnv, clock: fixedClock(at), fetchImpl: async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).includes("/openai/responses")) return new Response(JSON.stringify({
            output: [{ type: "web_search_call" }, { type: "message", content: [{ type: "output_text", text: "grounded",
              annotations: [{ type: "url_citation", url: "https://nodejs.org/" }] }] }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }), { status: 200, headers: { "content-type": "application/json" } });
          chatTurn += 1;
          if (chatTurn === 1) return new Response(JSON.stringify({ id: "chat-1", usage: { prompt_tokens: 100, completion_tokens: 10 },
            choices: [{ message: { content: null, tool_calls: [{ id: "search-1", function: { name: "web_search",
              arguments: JSON.stringify({ query: "Node.js" }) } }] } }] }), { status: 200 });
          const request = JSON.parse(String(init?.body ?? "{}")) as { messages?: Array<{ role?: string }> };
          assert.ok(request.messages?.some((message) => message.role === "tool"), "the second model turn receives the brokered search result");
          return new Response(JSON.stringify({ id: "chat-2", usage: { prompt_tokens: 120, completion_tokens: 12 },
            choices: [{ message: { content: "grounded summary", tool_calls: [] } }] }), { status: 200 });
        },
      }, config, { model: "gpt-oss-120b", effort: "low" });
      assert.equal(openweight.isError, false, openweight.text);
      assert.equal(openweight.webSearchAccepted, 1);
      assert.equal(chatTurn, 2);
    });

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare("SELECT phase,state,committed_micros,reserved_micros FROM canary_pilot_reservations_v1 ORDER BY rowid").all() as Array<{
        phase: string; state: string; committed_micros: number; reserved_micros: number;
      }>;
      assert.equal(rows.length, 4, "Foundry, two OpenAI chat turns, and brokered search all use the same pilot guard");
      assert.ok(rows.every((row) => row.phase === "smoke" && row.state === "settled"));
      assert.ok(rows.every((row) => row.committed_micros <= row.reserved_micros));
    } finally { db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("pilot reservation and shared fleet reservation both commit before the fake transport starts", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-pilot-before-transport-")));
  const allowance = join(root, "fleet-allowance.json");
  const config = { root, dailyCapUsd: 10, claudeBin: "/unused", workerProviders: {
    enabled: ["cash"], fleetCashAllowancePath: allowance, cashEndpoint: "https://chat.example.test/",
  } } as Config;
  const capability = issueCanaryPilotBudgetCapability({ phase: "smoke", sharedAllowancePath: allowance });
  let calls = 0;
  try {
    writeFileSync(allowance, JSON.stringify({ utcDay: "2026-10-07", fleetCapUsd: 10, reservations: {} }), { mode: 0o600 });
    const result = await withCanaryPilotBudget(capability, async () => spawnOpenWeightWorker({
      cwd: root, workerHome: join(root, "worker-home"), prompt: "one bounded answer",
      env: { RMD_OPENWEIGHT_API_KEY: "fixture-only" }, clock: fixedClock(Date.parse("2026-10-07T12:00:00Z")),
      fetchImpl: async () => {
        calls += 1;
        const global = JSON.parse(readFileSync(allowance, "utf8")) as {
          reservations: Record<string, { reservedUsd: number; settledUsd: number | null }>;
        };
        assert.equal(Object.keys(global.reservations).length, 1, "shared daily reservation exists before transport");
        const globalReservation = Object.values(global.reservations)[0]!;
        assert.equal(globalReservation.settledUsd, null, "the original global reservation remains held at transport entry");
        const db = new DatabaseSync(`${allowance}.model-canary-pilot.sqlite`, { readOnly: true });
        try {
          const row = db.prepare("SELECT state,committed_micros,reserved_micros FROM canary_pilot_reservations_v1").get() as {
            state: string; committed_micros: number; reserved_micros: number;
          };
          assert.equal(row.state, "held", "pilot conservative reservation exists before transport");
          assert.equal(row.committed_micros, row.reserved_micros);
          assert.equal(row.reserved_micros, Math.ceil(globalReservation.reservedUsd * 1_000_000),
            "the additional sublimit preserves the unchanged global reservation amount");
        } finally { db.close(); }
        return new Response(JSON.stringify({ id: "precommit-chat", usage: { prompt_tokens: 100, completion_tokens: 10 },
          choices: [{ message: { content: "ok", tool_calls: [] } }] }), { status: 200 });
      },
    }, config, { model: "gpt-oss-120b", effort: "low" }));
    assert.equal(calls, 1);
    assert.equal(result.isError, false, result.text);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
