import assert from "node:assert/strict";
import { test } from "node:test";
import { isDependencyDeclarationPath, offendingFiles } from "#src/lib/dep-review.js";
// @ts-expect-error The executable gate is outside tsconfig.
import { evaluateHeadIdentityGate, isDependencyBumpHead } from "#scripts/head-identity-gate.mjs";

const PIN = "deploy/cloudflared/Dockerfile";
const HEAD = {
  headRef: "dependabot/docker/deploy/cloudflared/cloudflare/cloudflared-2026.10.5",
  subject: "chore(deps): bump cloudflare/cloudflared from 2026.10.4 to 2026.10.5 in /deploy/cloudflared",
};
const PIN_DIFF = `diff --git a/${PIN} b/${PIN}
--- a/${PIN}
+++ b/${PIN}
@@ -1 +1 @@
-FROM cloudflare/cloudflared:2026.10.4@sha256:${"a".repeat(64)}
+FROM cloudflare/cloudflared:2026.10.5@sha256:${"b".repeat(64)}
`;

test("test/review/a-cloudflared-pin-bump-is-a-dependency-only-pr.test.ts: a cloudflared-only bump is admitted", () => {
  assert.equal(isDependencyDeclarationPath(PIN), true);
  assert.deepEqual(offendingFiles(PIN_DIFF), []);
  assert.equal(isDependencyBumpHead({ ...HEAD, changedPaths: [PIN] }), true);
  const result = evaluateHeadIdentityGate({
    headRef: HEAD.headRef,
    headCommitMessage: HEAD.subject,
    changedPaths: [PIN],
  });
  assert.equal(result.ok, true);
  assert.match(result.message, /dependency-bump head/);
});

test("test/review/a-cloudflared-pin-bump-is-a-dependency-only-pr.test.ts: a bump touching edge-heal is refused", () => {
  const code = "deploy/edge-heal.sh";
  assert.equal(isDependencyDeclarationPath(code), false);
  assert.deepEqual(offendingFiles(`${PIN_DIFF}diff --git a/${code} b/${code}
--- a/${code}
+++ b/${code}
@@ -1 +1 @@
-echo old
+echo changed
`), [code]);
  assert.equal(isDependencyBumpHead({ ...HEAD, changedPaths: [PIN, code] }), false);
  const result = evaluateHeadIdentityGate({
    headRef: HEAD.headRef,
    headCommitMessage: HEAD.subject,
    changedPaths: [PIN, code],
  });
  assert.equal(result.ok, false);
});
