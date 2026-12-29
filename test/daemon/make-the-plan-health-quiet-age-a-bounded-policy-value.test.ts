import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";

import { installPolicyPath } from "#src/lib/policy.js";
import { planHealthSweep } from "#src/lib/retro.js";
import type { Task } from "#src/lib/plan.js";

test("W1-T19854 criterion 1: the plan-health quiet age comes from policy", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "plan-health-policy-"));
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
