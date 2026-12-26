import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parse } from "yaml";
import {
  providerRoutingStatusPath,
  readProviderRoutingStatus,
  writeProviderRoutingStatus,
} from "#src/lib/provider-routing-status.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-09-02T12:00:00.000Z");
const WINDOW = { name: "Codex primary 300m", usedPercent: 25, resetsAt: NOW / 1000 + 3600 };

function codex(): ProviderCapacity {
  return {
    provider: "codex",
    readable: true,
    windows: [WINDOW],
    accountLabel: "chatgpt-team",
    model: "gpt-5.6-terra",
    effort: "high",
    modelDecision: {
      requestedCapability: "balanced",
      requestedEffort: "high",
      mappedCandidates: ["gpt-5.6-terra"],
      options: [{
        id: "gpt-5.6-terra",
        supportedEfforts: ["high"],
        accountDefault: true,
        mapped: true,
        eligible: true,
        selected: true,
        windows: [WINDOW],
      }],
      selectedModel: "gpt-5.6-terra",
      selectedEffort: "high",
    },
  } as ProviderCapacity;
}

/** Write a Codex snapshot whose single option carries `reason` and whose decision carries `bypass`, then read it back. */
function roundTrip(t: TestContext, reason: string | undefined, bypass: string | undefined) {
  const root = ownedFixtureDir(t, "routing-reason").dir;
  const capacity = codex();
  const decision = capacity.modelDecision as unknown as Record<string, unknown> & { options: Array<Record<string, unknown>> };
  if (reason !== undefined) decision.options[0].reason = reason;
  if (bypass !== undefined) decision.preferenceBypass = bypass;
  // The writer projects the producer's reasons through unchanged, so a new reason is carried to disk
  // and the reader's guard is the only thing that can admit or refuse it.
  writeProviderRoutingStatus(root, {
    state: "blocked",
    enabledProviders: ["codex"],
    reservePercent: 5,
    observedAtMs: NOW,
    cacheValidMs: 60_000,
    capacities: [capacity],
  });
  return { root, status: readProviderRoutingStatus(root, { now: () => NOW + 1000 }) };
}

function codexDecision(status: ReturnType<typeof readProviderRoutingStatus>) {
  const row = status.providers?.find((p) => p.provider === "codex");
  return row?.modelDecision;
}

test("W1-T16384 criterion a: the status parser admits divergence-incident as an option reason", (t) => {
  const { status } = roundTrip(t, "divergence-incident", undefined);
  assert.equal(codexDecision(status)?.options[0]?.reason, "divergence-incident");
});

test("W1-T16384 criterion b: the status parser admits divergence-incident as a preference bypass", (t) => {
  const { status } = roundTrip(t, undefined, "divergence-incident");
  assert.equal(codexDecision(status)?.preferenceBypass, "divergence-incident");
});

test("W1-T16384 criterion c: the openapi reason enums list divergence-incident beside the existing reasons", () => {
  const doc = parse(readFileSync(join(REPO_ROOT, "openapi", "daemon.yaml"), "utf8")) as {
    components: { schemas: Record<string, { properties: Record<string, { enum?: string[] }> }> };
  };
  const schemas = doc.components.schemas;
  const optionEnum = schemas.CodexModelDecisionOptionStatus.properties.reason.enum;
  const bypassEnum = schemas.CodexModelDecisionStatus.properties.preferenceBypass.enum;
  assert.deepEqual(optionEnum, ["unmapped", "unsupported-effort", "quota-unreadable", "below-reserve", "divergence-incident"]);
  assert.deepEqual(bypassEnum, ["unmapped", "unsupported-effort", "quota-unreadable", "below-reserve", "not-visible", "divergence-incident"]);
});

test("W1-T16384 criterion e: the status parser still admits every reason it admitted before", (t) => {
  for (const reason of ["unmapped", "unsupported-effort", "quota-unreadable", "below-reserve"]) {
    assert.equal(codexDecision(roundTrip(t, reason, undefined).status)?.options[0]?.reason, reason, reason);
  }
  for (const bypass of ["unmapped", "unsupported-effort", "quota-unreadable", "below-reserve", "not-visible"]) {
    assert.equal(codexDecision(roundTrip(t, undefined, bypass).status)?.preferenceBypass, bypass, bypass);
  }
});

test("W1-T16384 criterion f: the status parser still refuses a reason outside the admitted set", (t) => {
  const refused = { state: "unknown", reason: "malformed" };
  const asOption = roundTrip(t, "below-reserve", undefined);
  const path = providerRoutingStatusPath(asOption.root);
  const good = readFileSync(path, "utf8");
  assert.ok(good.includes('"reason":"below-reserve"'), "fixture carries the option reason");
  assert.equal(asOption.status.state, "blocked", "the unedited fixture parses");
  writeFileSync(path, good.replace('"reason":"below-reserve"', '"reason":"not-a-reason"'));
  const optionRead = readProviderRoutingStatus(asOption.root, { now: () => NOW + 1000 });
  assert.deepEqual({ state: optionRead.state, reason: optionRead.reason }, refused, "option reason");
  const asBypass = roundTrip(t, undefined, "not-visible");
  const bypassPath = providerRoutingStatusPath(asBypass.root);
  const bypassGood = readFileSync(bypassPath, "utf8");
  assert.ok(bypassGood.includes('"preferenceBypass":"not-visible"'), "fixture carries the preference bypass");
  writeFileSync(bypassPath, bypassGood.replace('"preferenceBypass":"not-visible"', '"preferenceBypass":"not-a-reason"'));
  const bypassRead = readProviderRoutingStatus(asBypass.root, { now: () => NOW + 1000 });
  assert.deepEqual({ state: bypassRead.state, reason: bypassRead.reason }, refused, "preference bypass");
});
