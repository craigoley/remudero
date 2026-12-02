import assert from "node:assert/strict";
import { test } from "node:test";
import { loadWorkflowDocuments } from "#src/lib/ci-control-plane.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { PROOF_DISCRIMINATION_JOB, PROOF_DISCRIMINATION_WORKFLOW } from "#scripts/proof-discrimination-gate.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: .github/workflows/proof-discrimination-gate.yml — the shipped filename and job name.
test("W1-T14670 criterion 1: the proof record reader names the shipped workflow and job", () => {
  const workflow = loadWorkflowDocuments(REPO_ROOT)
    .find(({ relPath }) => relPath === "proof-discrimination-gate.yml");
  assert.ok(workflow, "proof-discrimination-gate.yml must exist in .github/workflows");
  assert.equal(PROOF_DISCRIMINATION_WORKFLOW, `.github/workflows/${workflow.relPath}`);

  const jobNames = Object.values(workflow.doc.jobs ?? {}).map((job) => job.name);
  assert.ok(jobNames.includes(PROOF_DISCRIMINATION_JOB),
    `${workflow.relPath} must define a job named ${PROOF_DISCRIMINATION_JOB}`);
});
