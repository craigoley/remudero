import assert from "node:assert/strict";
import { test } from "node:test";

import { isDependencyDeclarationPath, offendingFiles } from "#src/lib/dep-review.js";
// @ts-expect-error The executable gate is an .mjs module outside tsconfig.
import { evaluateHeadIdentityGate } from "#scripts/head-identity-gate.mjs";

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
