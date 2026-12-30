import assert from "node:assert/strict";
import { test } from "node:test";
import { buildProjectInit, type Profile } from "#src/lib/project-init.js";

function consumerConfig(profile: Profile) {
  const payload = buildProjectInit({
    owner: "example", repo: "consumer", profile,
    baselines: { coveragePct: 80, branchesPct: 80, mutationScorePct: 80, dupPct: 2 },
  });
  return JSON.parse(payload.configs["tsconfig.json"]!);
}

test("W1-T10264: a noEmit-gated consumer tsconfig turns declaration off", () => {
  for (const profile of ["ts-node", "ts-web"] as const) {
    const config = consumerConfig(profile);
    assert.equal(config.compilerOptions.declaration, false, profile);
    assert.equal(config.compilerOptions.strict, true, profile);
    assert.deepEqual(config.compilerOptions.lib,
      profile === "ts-web" ? ["ES2022", "DOM", "DOM.Iterable"] : ["ES2022"]);
  }
});

test("W1-T10264: the consumer tsconfig names when declaration must stay on", () => {
  for (const profile of ["ts-node", "ts-web"] as const) {
    const note = consumerConfig(profile)["//"];
    assert.equal(typeof note, "string", profile);
    assert.match(note, /--noEmit/);
    assert.match(note, /declaration-only diagnostics/);
    assert.match(note, /declaration: true/);
    assert.match(note, /publish.*\.d\.ts/);
  }
});
