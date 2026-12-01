import assert from "node:assert/strict";
import test from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import {
  policyForCapability,
  providerHeadroomTiming,
  selectWorkerProviderForPolicy,
  type EffectiveProviderRoutingPolicy,
} from "#src/lib/provider-routing-policy.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-11-27T18:00:00.000Z");
const TIMING = providerHeadroomTiming(NOW, REPO_ROOT);

function preferences(): Record<string, "claude" | "codex"> {
  const value = loadMounts(mountsPath(REPO_ROOT)).capabilities?.providerPreference;
  assert.ok(value, "the committed table declares capability preferences");
  return value;
}

function policy(): EffectiveProviderRoutingPolicy {
  return {
    provenance: "default",
    committed: { enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 5, parks: [], codexModelPreference: null },
    enabledProviders: ["claude", "codex"],
    routableProviders: ["claude", "codex"],
    preference: "automatic",
    reservePercent: 5,
    parks: [],
  };
}

/** One window `hours` from its reset (30 h is outside every final rung), as each provider reports it. */
function capacity(provider: "claude" | "codex", usedPercent: number, hours = 30): ProviderCapacity {
  const seconds = NOW / 1000 + hours * 3600;
  return {
    provider,
    readable: true,
    windows: [{ name: `${provider} primary`, usedPercent, resetsAt: provider === "claude" ? new Date(seconds * 1000).toISOString() : seconds }],
    ...(provider === "codex" ? { model: "gpt-6-luna", effort: "low", accountLabel: "assigned-subscription" } : {}),
  };
}

test("W1-T15297 criterion 1: economy judges draw from both providers in the headroom auction", () => {
  const prefs = preferences();
  assert.equal(Object.hasOwn(prefs, "economy"), false);
  const capacities = [capacity("claude", 70), capacity("codex", 5)];
  const economy = policyForCapability(policy(), "economy", prefs, undefined, { capacities, timing: TIMING });
  assert.equal(economy.policy.preference, "automatic");
  assert.equal(economy.capabilityPreference, undefined);

  // Sample evenly across the auction's [0, 1) draw range.
  const draws = Array.from({ length: 20 }, (_, index) =>
    selectWorkerProviderForPolicy(capacities, economy.policy, (index + 0.5) / 20, TIMING).selection.provider);
  assert.ok(draws.filter((provider) => provider === "codex").length > draws.length / 2);
  assert.ok(draws.includes("claude"), "Claude's available headroom still earns some draws");
});

test("W1-T15297 criterion 2: balanced and frontier keep their preferences and stand aside for expiring budget", () => {
  const prefs = preferences();
  assert.deepEqual(prefs, { frontier: "claude", balanced: "codex" });
  for (const [capability, provider, other] of [
    ["balanced", "codex", "claude"],
    ["frontier", "claude", "codex"],
  ] as const) {
    const preferred = capacity(provider, 60);
    const outsideFinalRung = policyForCapability(policy(), capability, prefs, undefined,
      { capacities: [preferred, capacity(other, 30)], timing: TIMING });
    assert.equal(outsideFinalRung.policy.preference, provider, capability);
    assert.deepEqual(outsideFinalRung.capabilityPreference, { capability, provider });

    const insideFinalRung = policyForCapability(policy(), capability, prefs, undefined,
      { capacities: [preferred, capacity(other, 30, 6)], timing: TIMING });
    assert.equal(insideFinalRung.policy.preference, "automatic", capability);
    assert.deepEqual(insideFinalRung.capabilityPreference, { capability, provider, stoodAside: "expiring-budget" });
  }
});
