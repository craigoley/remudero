import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { preopenGateLedgerFields, readGateSummary, renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T19402: a failure the remedy does not heal still goes back to the worker", async (t) => {
  const { dir } = ownedFixtureDir(t, "w19402-unhealed");
  const file = join(dir, "summary.json");
  // Synthetic refusal inputs, not a claim to replay one of the task's recorded rounds.
  const steps = [
    { name: "catch-erasure-census", ok: false, detail: "src/lib/example.ts: 1 bare catch(es) > baseline 0" },
    { name: "typecheck", ok: false, detail: "src/lib/example.ts(1,1): error TS2322: Type 'number' is not assignable to type 'string'." },
  ];
  for (const failed of [steps.slice(0, 1), steps.slice(1), steps]) {
    writeFileSync(file, JSON.stringify({ finishedAt: new Date().toISOString(), steps: failed }));
    let runs = 0;
    const result = await runPreopenGate(dir, {
      runGate: async () => {
        runs++;
        return { exitCode: 1, containment: "sandboxed", summary: readGateSummary(file, 0) };
      },
      runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
      scanProcfsWrites: () => [],
    });
    assert.equal(runs, 1);
    assert.equal(result.kind, "fail");
    assert.ok(result.kind === "fail");
    assert.deepEqual(result.failedSteps, failed.map(({ name }) => name));
    const detail = Object.fromEntries(failed.map(({ name, detail }) => [name, detail]));
    assert.deepEqual(result.failedDetail, detail);
    assert.deepEqual(preopenGateLedgerFields(result).failed_detail, detail);
    // These are the fields the production continuation passes to its worker prompt.
    for (const harnessOwnsGit of [true, false]) {
      const prompt = renderPreopenGatePrompt(result.failedSteps, harnessOwnsGit, result.failedDetail);
      for (const step of failed) {
        assert.ok(prompt.includes(`  - ${step.name}`), prompt);
        assert.ok(prompt.includes(step.detail), prompt);
      }
    }
  }
});
