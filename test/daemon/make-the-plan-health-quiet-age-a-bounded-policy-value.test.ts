import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";

import { installPolicyPath } from "#src/lib/policy.js";
import { planHealthSweep } from "#src/lib/retro.js";
import { planHealthSweepSectionFor } from "#test/helpers/run-task-test.js";
import type { Task } from "#src/lib/plan.js";
import { makeTempDir } from "#src/lib/tmp.js";

test("W1-T19854 criterion 1: the plan-health quiet age comes from policy", (t) => {
  const dir = makeTempDir("plan-health-policy");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const policyFile = join(dir, "policy.yaml");
  const policy = parse(readFileSync(installPolicyPath(), "utf8"));
  policy.retro.planHealthQuietAgeDays = {
    value: 10,
    origin: "lifted:src/lib/policy.ts:9 (DEFAULT_PLAN_HEALTH_QUIET_AGE_DAYS)",
    min: 1,
    max: 365,
  };
  writeFileSync(policyFile, stringify(policy));

  const draft: Task = {
    id: "W1-T1", title: "Draft", repo: "remudero", depends_on: [], type: "implement",
    verify: "auto", risk: "low", status: "queued", attempts: 0, files: ["test/draft.test.ts"],
  };
  const report = planHealthSweep([draft], () => ({}), () => false, (candidates) => {
    assert.deepEqual(candidates, [draft]);
    return {
      kind: "read",
      facts: new Map([[draft.id, { ageDays: 20, rescoped: false, findingRecorded: false }]]),
    };
  }, policyFile);
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 1, oldestAgeDays: 20, undated: 0 });
});

test("W1-T19854 criterion 2: a missing policy file keeps the default quiet age", (t) => {
  const dir = makeTempDir("plan-health-no-policy");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const planDir = join(dir, "plan");
  const tasksFile = join(planDir, "tasks.yaml");
  const draft = {
    id: "W1-T30", title: "Draft", repo: "remudero", depends_on: [], type: "implement",
    verify: "auto", risk: "low", status: "queued", attempts: 0, files: ["test/draft.test.ts"],
  };
  mkdirSync(planDir, { recursive: true });
  writeFileSync(tasksFile, stringify([draft]));

  // The production caller supplies this repo root's policy path. Missing policy falls back
  // to the default 30-day boundary, so a 31-day-old queued test-only draft counts.
  const report = planHealthSweep([draft as Task], () => ({}), () => false, () => ({
    kind: "read",
    facts: new Map([[draft.id, { ageDays: 31, rescoped: false, findingRecorded: false }]]),
  }), join(planDir, "policy.yaml"));
  assert.deepEqual(report.quietOpen, { kind: "counted", count: 1, oldestAgeDays: 31, undated: 0 });
  assert.match(planHealthSweepSectionFor(dir), /## Plan-health sweep/);
});
