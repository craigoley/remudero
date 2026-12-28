import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { type GardenerDeps } from "#src/lib/gardener.js";
import {
  loadTestManifestProbe, refreshTestManifestProposalAsync, startTestGarden, testGardenSpec,
} from "#src/lib/test-gardener.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

async function runPass(t: TestContext, readJson: (args: string[]) => Promise<unknown>) {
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
  const garden = startTestGarden(spec, deps, () => refreshTestManifestProposalAsync(
    "acme", "remudero", stateDir, { readJson },
  ), 60_000);
  t.after(() => garden.stop());
  await completed;
  garden.stop();
  return events;
}

test("W1-T19559: test.evidence_failed no longer recurs", { timeout: 10_000 }, async (t) => {
  const attempts = new Map<string, number>();
  const events = await runPass(t, async (args) => {
    const path = args[1]!;
    const attempt = (attempts.get(path) ?? 0) + 1;
    attempts.set(path, attempt);
    if (attempt <= 2) throw Object.assign(new Error("gh api failed"), { stderr: "gh: Bad Gateway (HTTP 502)" });
    return [];
  });
  assert.equal(attempts.size, 2, "both main proposals and pull request evidence are read");
  assert.deepEqual([...attempts.values()], [3, 3]);
  assert.deepEqual(events.filter(({ step }) => step === "test.evidence_failed"), []);
  assert.deepEqual(events.find(({ step }) => step === "test.pass")?.extra?.feed, {
    status: "absent", reason: "no successful main run among the newest ten",
    coverage: { status: "absent", reason: "no successful main run among the newest ten" },
  });
});

test("W1-T19559: the symptom is still recorded when its failure occurs", { timeout: 10_000 }, async (t) => {
  const failure = new Error("GitHub returned HTTP 502 while reading CI runs");
  const attempts = new Map<string, number>();
  const events = await runPass(t, async (args) => {
    const path = args[1]!;
    attempts.set(path, (attempts.get(path) ?? 0) + 1);
    throw failure;
  });
  assert.deepEqual([...attempts.values()], [3, 3], "persistent outages exhaust the bounded retries");

  assert.deepEqual(events.filter(({ step }) => step === "test.evidence_failed"), [
    { step: "test.evidence_failed", extra: { error: failure.message } },
  ]);
  const pass = events.find(({ step }) => step === "test.pass");
  assert.deepEqual(pass?.extra?.feed, { status: "failed", error: failure.message });
  assert.ok(events.findIndex(({ step }) => step === "test.evidence_failed") <
    events.findIndex(({ step }) => step === "test.pass"));
});

test("non-transient CI-run failures are recorded without retry", { timeout: 10_000 }, async (t) => {
  let attempts = 0;
  const events = await runPass(t, async () => {
    attempts++;
    throw new Error("gh: Forbidden (HTTP 403)");
  });
  assert.equal(attempts, 2, "each evidence branch reads once");
  assert.deepEqual(events.filter(({ step }) => step === "test.evidence_failed"), [
    { step: "test.evidence_failed", extra: { error: "gh: Forbidden (HTTP 403)" } },
  ]);
});
