import assert from "node:assert/strict";
import { test } from "node:test";
import { SCOPE_EXEMPT_GENERATED_ARTIFACTS } from "#src/lib/review.js";

/** The JavaScript gate has no declaration file. Keep its real import visible to test placement. */
// @ts-expect-error The script is outside the repository's TypeScript project.
const { canonicalScopeRefusal } = await import("#scripts/acceptance-author-gate.mjs") as {
  canonicalScopeRefusal: (
    taskId: string,
    scope: { outcome: string; files?: readonly string[] },
    changedPaths: readonly string[] | undefined,
    knownAtHead: boolean,
  ) => { ok: false; defect: string; message: string } | undefined;
};

const scope = { outcome: "found", files: ["src/declared.ts"] };

test("W1-T14446 criterion 1: a change to docs/docs-index.json and every exempt generated artifact passes the scope check", () => {
  assert.ok(SCOPE_EXEMPT_GENERATED_ARTIFACTS.has("docs/docs-index.json"));
  assert.equal(canonicalScopeRefusal("W1-T1", scope, ["src/declared.ts", "docs/docs-index.json"], true), undefined);
  for (const path of SCOPE_EXEMPT_GENERATED_ARTIFACTS) {
    assert.equal(canonicalScopeRefusal("W1-T1", scope, ["src/declared.ts", path], true), undefined, path);
  }
});

test("W1-T14446 criterion 2: a path in neither files: nor the exempt set is still refused, naming only that path", () => {
  const refusal = canonicalScopeRefusal(
    "W1-T1",
    scope,
    ["src/declared.ts", "docs/docs-index.json", "src/undeclared.ts"],
    true,
  );
  assert.equal(refusal?.defect, "canonical-task-scope-exceeded");
  assert.match(refusal?.message ?? "", /"src\/undeclared\.ts"/);
  assert.doesNotMatch(refusal?.message ?? "", /docs-index\.json/);
  assert.doesNotMatch(refusal?.message ?? "", /src\/declared\.ts/);
});
