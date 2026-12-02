// @source-text-subject: the shipped workflow's path and declared job display name are the reader's lookup keys.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse as parseYaml } from "yaml";
// @ts-expect-error The executable .mjs module has no declaration file.
import { PROOF_DISCRIMINATION_JOB, PROOF_DISCRIMINATION_WORKFLOW } from "#scripts/proof-discrimination-gate.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T14670 criterion 1: the proof record reader names the shipped workflow and its job", () => {
  const workflowPath = ".github/workflows/proof-discrimination-gate.yml";
  assert.equal(PROOF_DISCRIMINATION_WORKFLOW, workflowPath);

  const workflow = parseYaml(readFileSync(join(REPO_ROOT, workflowPath), "utf8")) as {
    jobs?: Record<string, { name?: string }>;
  };
  const jobNames = Object.values(workflow.jobs ?? {}).map(job => job.name);
  assert.ok(jobNames.includes(PROOF_DISCRIMINATION_JOB),
    `${workflowPath} must declare a job named ${PROOF_DISCRIMINATION_JOB}`);
});
