import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { benchmarkAaReadinessCommand, runBenchmarkAaReadiness } from "#src/lib/benchmark-aa-readiness.js";
import { prospectiveAaDir } from "#src/lib/benchmark-aa-prospective.js";
import { fixedClock } from "#src/lib/clock.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const trialId = "readiness-gap";
const revision = "a".repeat(40);
const artifact = { source: "resolved-artifact", revision } as const;
const stack = { provider: "codex", model: "gpt-6.1-sol", effort: "low", harnessRevision: revision,
  promptRevision: revision, toolRevision: revision, scorerRevision: revision, environmentRevision: revision };
const tasks = ["GAP-1", "GAP-2"].map(taskId => ({ taskId, taskClass: "implement", risk: "low" }));
const manifest = { version: "benchmark-aa-trial-v1", trialId, cohort: { kind: "public-fixture" },
  stack, strataRevision: "v1", tasks };

function fixture(t: TestContext) {
  const { dir: stateDir } = ownedFixtureDir(t, "benchmark-readiness-gap");
  const run = (request: Parameters<Parameters<typeof benchmarkAaReadinessCommand>[1]>[0]) =>
    runBenchmarkAaReadiness({ ...request, config: { overflow: "none" }, env: {},
      clock: fixedClock(Date.parse("2026-10-02T09:00:00Z")),
      runtimePins: () => ({ harnessRevision: { source: "executing-module-git", revision },
        revisions: { promptRevision: artifact, toolRevision: artifact, scorerRevision: artifact, environmentRevision: artifact } }),
      loadPlanTasks: () => tasks.map(({ taskId }) => ({ id: taskId, acceptance: [{ claim: "the marker ships", proof: "grep: OK in result.txt" }] })),
      dispatcherFor: () => async () => ({ headDir: "/fixture/head", headSha: revision, servedModel: stack.model, billingMode: "subscription", costUsd: 0.1 }),
      grade: async () => ({ verdict: "pass", passed: 1, failed: 0, unmeasurable: 0, holdouts: 0, reasons: [] }) });
  return { stateDir, run };
}

test("W1-T19800 criterion 1: a withheld benchmark check writes no follow-up file", async (t) => {
  const { stateDir, run } = fixture(t);
  const refused = await run({ stateDir, trialId });
  assert.equal(refused.state, "refused");
  assert.deepEqual(readdirSync(stateDir), []);

  const withheld = await run({ stateDir, trialId, manifest, maxPairs: 0 });
  assert.equal(withheld.state, "withheld");
  assert.deepEqual(readdirSync(stateDir), ["benchmark-aa-prospective"]);
});

test("W1-T19800 criterion 2: the next gap is still printed and saved with the result", async (t) => {
  const { stateDir, run } = fixture(t);
  const registered = await run({ stateDir, trialId, manifest, maxPairs: 0 });
  assert.equal(registered.state, "withheld");
  const lines: string[] = [];
  const exit = await benchmarkAaReadinessCommand(["--trial-id", trialId, "--max-pairs", "1"], run, {
    resolveStateDir: () => stateDir, print: (line) => lines.push(line),
  });
  assert.equal(exit, 1);
  const detail = "untriggered-eligible-tasks:1";
  assert.deepEqual(lines.filter((line) => line.startsWith("  next gap:")), [`  next gap: ${detail}`]);
  const saved = JSON.parse(readFileSync(join(prospectiveAaDir(stateDir, trialId), "readiness.json"), "utf8"));
  assert.equal(saved.state, "withheld");
  assert.deepEqual(saved.nextGap, { kind: "untriggered-eligible-tasks", machineRepairable: true, detail });
  assert.equal(Object.hasOwn(saved, "followUp"), false);
});
