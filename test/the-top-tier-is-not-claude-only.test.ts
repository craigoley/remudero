import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { validateMounts } from "#src/lib/mounts.js";

// The rankable Azure successors retain the old capability bands for the Tier Invariant.

const live = () => parse(readFileSync(".remudero/mounts.yaml", "utf8")) as Record<string, any>;

test("the live table still validates — ranking a model does not move any seat", () => {
  const mounts = validateMounts(live(), {});
  assert.equal(mounts.tiers["gpt-6.1-terra"], mounts.tiers.opus);
  assert.equal(mounts.tiers["gpt-6-luna"], mounts.tiers.sonnet);
  assert.equal(mounts.capabilities?.claude["gpt-6.1-terra"], "frontier");
  assert.equal(mounts.capabilities?.claude["gpt-6-luna"], "balanced");
});

test("Terra 6.1 has sufficient rank for the Architect and Judge seats", () => {
  for (const seat of ["architect", "judge"]) {
    const m = live();
    m[seat] = { ...m[seat], model: "gpt-6.1-terra" };
    assert.doesNotThrow(
      () => validateMounts(m, {}),
      `${seat} must accept the frontier Terra rank`,
    );
  }
});

test("GPT-6 Luna ranks too low for the Architect seat", () => {
  // Luna and Sonnet rank equally, so the Architect would fail strict dominance over workers.
  const m = live();
  m.architect = { ...m.architect, model: "gpt-6-luna" };
  assert.throws(() => validateMounts(m, {}), /Tier Invariant \(G-17\) violated/);
});

test("sol is deliberately unranked, so it cannot be selected by accident", () => {
  const m = live();
  assert.equal(m.tiers["gpt-6.2-sol"], undefined);
  assert.equal(m.tiers["gpt-5.6-sol"], undefined);
  m.architect = { ...m.architect, model: "gpt-5.6-sol" };
  assert.throws(() => validateMounts(m, {}), /must be one of/);
});

test("every ranked model resolves a capability, which the loader requires", () => {
  const m = live();
  for (const model of Object.keys(m.tiers)) {
    assert.ok(
      m.capabilities.claude[model] !== undefined,
      `${model} is ranked in tiers but has no capability — the loader refuses this, and the invariant could not compare it`,
    );
  }
});
