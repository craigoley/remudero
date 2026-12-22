import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EffectiveProviderRoutingPolicy } from "#src/lib/provider-routing-policy.js";
import { readProviderRoutingStatus, writeProviderRoutingStatus } from "#src/lib/provider-routing-status.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { selectWorkerProviderWithExclusions } from "#src/lib/worker.js";

const NOW = Date.parse("2026-12-22T01:09:16Z");
const POLICY: EffectiveProviderRoutingPolicy = {
  provenance: "default",
  committed: {
    enabledProviders: ["claude", "codex"], preference: "automatic", reservePercent: 10,
    parks: [], codexModelPreference: null,
  },
  enabledProviders: ["claude", "codex"], routableProviders: ["claude", "codex"],
  preference: "claude", reservePercent: 10, parks: [],
};
const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity =>
  ({ provider, readable: true, windows: [{ name: "weekly", usedPercent }] });
const unread = (provider: "claude" | "codex"): ProviderCapacity => ({ provider, readable: false, windows: [] });

test("W1-T17796: a preferred provider left out on purpose is logged as excluded, and the status read keeps it", () => {
  const capacities = [capacity("claude", 10), capacity("codex", 20)];
  const routed = selectWorkerProviderWithExclusions(capacities, POLICY, 0, ["claude"], undefined, true);
  assert.equal(routed.selection.provider, "codex");
  assert.deepEqual(routed.preferenceBypass, { provider: "claude", reason: "excluded" });

  const root = mkdtempSync(join(tmpdir(), "rmd-excluded-bypass-"));
  try {
    writeProviderRoutingStatus(root, {
      state: "selected", enabledProviders: ["claude", "codex"], reservePercent: 10, observedAtMs: NOW, cacheValidMs: 60_000,
      capacities, selection: routed.selection, policy: POLICY, preferenceBypass: routed.preferenceBypass,
    });
    const status = readProviderRoutingStatus(root, { now: () => NOW + 1 });
    assert.equal(status.state, "selected");
    assert.deepEqual(status.preferenceBypass, { provider: "claude", reason: "excluded" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17796: a provider nobody left out still reads unreadable or below-reserve, and exclusion picks the same provider", () => {
  const bypass = (claude: ProviderCapacity, exclude: ("claude" | "codex")[] = []) =>
    selectWorkerProviderWithExclusions([claude, capacity("codex", 20)], POLICY, 0, exclude, undefined, true).preferenceBypass;
  assert.deepEqual(bypass(unread("claude")), { provider: "claude", reason: "unreadable" });
  assert.deepEqual(bypass(capacity("claude", 95)), { provider: "claude", reason: "below-reserve" });
  assert.equal(bypass(capacity("claude", 10), ["codex"]), undefined, "leaving the other provider out bypasses nothing");
  // Codex cannot serve, so the exclusion is not honoured and Claude is judged and served.
  const kept = selectWorkerProviderWithExclusions([capacity("claude", 10), unread("codex")], POLICY, 0, ["claude"], undefined, true);
  assert.equal(kept.selection.provider, "claude");
  assert.equal(kept.preferenceBypass, undefined);
});
