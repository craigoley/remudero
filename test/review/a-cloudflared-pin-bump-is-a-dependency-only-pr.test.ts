import assert from "node:assert/strict";
import { test } from "node:test";

import { decideDepReview, isDependencyDeclarationPath, offendingFiles } from "#src/lib/dep-review.js";
// @ts-expect-error The executable gate is an .mjs module outside tsconfig.
import { evaluateHeadIdentityGate, isDependencyDeclarationPath as isHeadDependencyDeclarationPath } from "#scripts/head-identity-gate.mjs";

test("W1-T20592 criterion 1: dep-review and the head gate export the same predicate reference", () => {
  assert.strictEqual(isDependencyDeclarationPath, isHeadDependencyDeclarationPath);
});

test("dependency review and the head gate agree on the existing declaration boundary", () => {
  for (const path of ["deploy/package.json", "deploy/package-lock.json", "deploy/Dockerfile", ".nvmrc", "package.json", "packages/api-client/package.json"]) {
    assert.equal(isDependencyDeclarationPath(path), true, path);
    assert.equal(isHeadDependencyDeclarationPath(path), true, path);
  }
  for (const path of ["deploy/edge-heal.sh", "deploy/entrypoint.sh", "deploy/other/Dockerfile", "test/fixtures/onboard/repo/package.json"]) {
    assert.equal(isDependencyDeclarationPath(path), false, path);
    assert.equal(isHeadDependencyDeclarationPath(path), false, path);
  }
  const script = "deploy/edge-heal.sh";
  const review = decideDepReview({
    author: { login: "dependabot[bot]" },
    title: "chore(deps): bump a dependency from 1.0.0 to 1.0.1",
    body: "",
    diff: `diff --git a/${script} b/${script}\nold mode 100644\nnew mode 100755\n`,
    checks: [],
  });
  assert.equal(review.decision, "refuse");
  assert.deepEqual(review.offendingFiles, [script]);
  assert.match(review.reason, /dependency review and the head gate agree on the existing declaration boundary/);
});

test("W1-T10845 criterion 2: test/review/a-cloudflared-pin-bump-is-a-dependency-only-pr.test.ts admits only the cloudflared pin bump", () => {
  const pin = "deploy/cloudflared/Dockerfile";
  const script = "deploy/edge-heal.sh";
  const head = {
    headRef: "dependabot/docker/deploy/cloudflared/cloudflare/cloudflared-2026.10.5",
    headCommitMessage: "chore(deps): bump cloudflare/cloudflared from 2026.10.4 to 2026.10.5 in /deploy/cloudflared\n",
  };
  const pinDiff = `diff --git a/${pin} b/${pin}
--- a/${pin}
+++ b/${pin}
@@ -9 +9 @@
-FROM cloudflare/cloudflared:2026.10.4@sha256:${"a".repeat(64)}
+FROM cloudflare/cloudflared:2026.10.5@sha256:${"b".repeat(64)}
`;

  assert.equal(isDependencyDeclarationPath(pin), true);
  const admitted = evaluateHeadIdentityGate({ ...head, changedPaths: [pin] });
  assert.equal(admitted.ok, true);
  assert.match(admitted.message, /dependency-bump head/);
  assert.deepEqual(offendingFiles(pinDiff), []);

  assert.equal(isDependencyDeclarationPath(script), false);
  const refused = evaluateHeadIdentityGate({ ...head, changedPaths: [pin, script] });
  assert.equal(refused.ok, false);
  assert.equal(refused.defect, "unidentified-head");
  assert.deepEqual(offendingFiles(`${pinDiff}diff --git a/${script} b/${script}
--- a/${script}
+++ b/${script}
@@ -35 +35 @@
-PIN_FLOOR="2026.10.2"
+PIN_FLOOR="2026.10.1"
`), [script]);
});
