import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_MIN_SAMPLE_N } from "#src/lib/mount-recommender.js";
import { loadMounts, mountsPath, resolveClaudeModelAlias } from "#src/lib/mounts.js";
import {
  effortExperimentArmForTask, experimentDrawSeed, OPUS_EFFORT_SEATS, opusEffortExperiment, routingAbCommand,
} from "#src/lib/routing-experiments.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OPUS = resolveClaudeModelAlias("opus", loadMounts(mountsPath(REPO_ROOT)).capabilities);
const ID = `opus-effort-medium-vs-high:${OPUS}`;

function draw(taskId: string, over: Partial<Parameters<typeof effortExperimentArmForTask>[1]> = {}) {
  return effortExperimentArmForTask(opusEffortExperiment(OPUS), {
    taskId, provider: "claude", model: OPUS, capability: "frontier", effort: "high", work: "design-implement", ...over,
  });
}

test("W1-T5450: an experiment arm compares opus medium to opus high for the Opus seats", () => {
  const experiment = opusEffortExperiment(OPUS)!;
  assert.equal(experiment.id, ID);
  assert.deepEqual(experiment.arms, { medium: "medium", high: "high" });
  assert.equal(experiment.minTasksPerArm, DEFAULT_MIN_SAMPLE_N);
  assert.deepEqual(experimentDrawSeed(experiment, "W1-T1").order, ["claude"]);
  for (const seat of OPUS_EFFORT_SEATS) {
    const efforts = new Set<string>();
    for (let n = 1; n <= 24; n += 1) {
      const arm = draw(`W1-T${n}`, { work: seat })!;
      assert.equal(arm.model, OPUS, "both arms run one model");
      assert.equal(arm.assignedEffort, arm.assignedArm);
      assert.equal(arm.mountEffort, "high");
      assert.equal(arm.seat, seat);
      efforts.add(arm.assignedEffort);
    }
    assert.deepEqual(efforts, new Set(["medium", "high"]), seat);
  }
  for (const outside of [{ provider: "codex" as const }, { model: "claude-sonnet-5-5" }, { effort: "medium" },
    { capability: "balanced" }, { work: "build" }, { taskId: "implement" }]) {
    assert.equal(draw("W1-T1", outside), undefined, JSON.stringify(outside));
  }
  assert.equal(opusEffortExperiment(undefined), undefined);
  assert.equal(opusEffortExperiment("claude-sonnet-5-5"), undefined);
});

test("W1-T5450: routing-ab reports the effort arm with its sample size", async (t) => {
  const run = async (count: number) => {
    const counts = { medium: 0, high: 0 };
    const rows = Array.from({ length: count }, (_, index) => {
      const arm = draw(`W1-T${index + 1}`)!;
      counts[arm.assignedArm] += 1;
      return { ts: "2027-01-02T00:00:00.000Z", task_id: `W1-T${index + 1}`, step: "worker.assignment",
        worker_assignment: { routing: { effort_experiment: arm } } };
    });
    const lines: string[] = [];
    for (const args of [[], ["--json"]]) {
      assert.equal(await routingAbCommand(args, { classifyAttempt: () => ({ outcome: "worker", signal: "none" }),
        stateDir: ownedFixtureDir(t, "rmd-opus-effort-ab-").dir, readRows: async () => rows, today: "2027-01-02",
        print: (line) => lines.push(line) }), 0);
    }
    const report = (JSON.parse(lines.at(-1)!) as { effortReports: Array<Record<string, unknown>> }).effortReports[0]!;
    return { counts, lines, report };
  };
  const thin = await run(8);
  assert.ok(thin.lines.includes(`  medium effort: ${thin.counts.medium} tasks, 0 merged`), thin.lines.join("\n"));
  assert.ok(thin.lines.includes(`  high effort: ${thin.counts.high} tasks, 0 merged`), thin.lines.join("\n"));
  assert.ok(thin.lines.includes(`  insufficient sample: ${DEFAULT_MIN_SAMPLE_N} tasks needed per arm`), thin.lines.join("\n"));
  assert.equal(thin.report.sufficient, false);
  assert.equal(thin.report.minTasksPerArm, DEFAULT_MIN_SAMPLE_N);
  const full = await run(100);
  assert.ok(full.counts.medium >= DEFAULT_MIN_SAMPLE_N && full.counts.high >= DEFAULT_MIN_SAMPLE_N);
  assert.equal(full.report.sufficient, true);
  assert.ok(full.lines.includes(`  measured: ${DEFAULT_MIN_SAMPLE_N} tasks needed per arm`), full.lines.join("\n"));
});
