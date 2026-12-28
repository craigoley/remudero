import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { type GardenerDeps } from "#src/lib/gardener.js";
import {
  loadTestManifestProbe, refreshTestManifestProposalAsync, startTestGarden, testGardenSpec,
} from "#src/lib/test-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T19559: the symptom is still recorded when its failure occurs", { timeout: 10_000 }, async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), "rmd-test-evidence-w1-t19559-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => { complete = resolve; });
  const deps: GardenerDeps = {
    repoRoot: REPO_ROOT,
    stateDir,
    openWorkspace: () => { throw new Error("an empty garden must not open a workspace"); },
    log: (step, extra) => {
      events.push({ step, extra });
      if (step === "test.pass") complete();
    },
  };
  const probe = await loadTestManifestProbe(REPO_ROOT);
  const spec = {
    ...testGardenSpec(deps, probe),
    cheapFingerprint: () => "empty",
    inventory: () => ({ candidates: [] }),
  };
  const failure = new Error("GitHub returned HTTP 502 while reading CI runs");
  const garden = startTestGarden(spec, deps, () => refreshTestManifestProposalAsync(
    "acme", "remudero", stateDir, { readJson: async () => { throw failure; } },
  ), 60_000);
  t.after(() => garden.stop());
  await completed;

  assert.deepEqual(events.filter(({ step }) => step === "test.evidence_failed"), [
    { step: "test.evidence_failed", extra: { error: failure.message } },
  ]);
  const pass = events.find(({ step }) => step === "test.pass");
  assert.deepEqual(pass?.extra?.feed, { status: "failed", error: failure.message });
  assert.ok(events.findIndex(({ step }) => step === "test.evidence_failed") <
    events.findIndex(({ step }) => step === "test.pass"));
});
