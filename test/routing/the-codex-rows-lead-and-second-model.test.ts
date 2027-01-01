import assert from "node:assert/strict";
import { test } from "node:test";
import { loadMounts, mountsPath } from "#src/lib/mounts.js";
import { codexCandidatesForCapability } from "#src/lib/worker-provider.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("Codex rows preserve their first surviving model and existing Sol backups", () => {
  const capabilities = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  for (const tier of ["economy", "balanced", "frontier"] as const) {
    const expected = tier === "economy" ? ["gpt-6-luna", "gpt-5.6-luna"] : ["gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-sol"];
    for (const effort of ["low", "medium", "high"] as const) {
      const row = capabilities.codex[tier][effort];
      assert.equal(row[0], expected[0], `${tier}.${effort} keeps its first surviving model`);
      assert.deepEqual(row, expected, `${tier}.${effort} preserves the surviving order`);
      if (tier !== "economy") assert.equal(row[1], "gpt-6.1-sol", `${tier}.${effort} keeps a backup`);
    }
    assert.deepEqual(codexCandidatesForCapability(undefined, tier, undefined), expected, `fallback.${tier}`);
  }
});
