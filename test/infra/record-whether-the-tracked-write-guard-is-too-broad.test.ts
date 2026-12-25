/**
 * W1-T15711: the verdict document for "is the tracked write guard too broad?" must say what it measured. Each test
 * reads docs/forensics/tracked-source-write-scope.md and asserts one claim the verdict makes; nothing is written.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const verdict = readFileSync(join(REPO_ROOT, "docs/forensics/tracked-source-write-scope.md"), "utf8");

/** The document is hundreds of KB, so a miss names the pattern instead of dumping the text. */
const has = (pattern: RegExp): void => assert.ok(pattern.test(verdict), `the verdict document does not match ${pattern}`);

test("verdict names the source refusal and its matcher", () => {
  has(/Source refusal/);
  has(/fix-round-expectation-rewrite:/);
  has(/src\/lib\/ci-remedy-execution\.ts/);
  has(/NOT `scripts\/tracked-source-write-check\.mjs`/);
});

test("verdict names buildSymbolTable as the reader measured", () => {
  has(/buildSymbolTable/);
  has(/file-wide, bare-name table/);
  has(/last\s+declaration wins/);
  has(/False refusal/);
  has(/False pass/);
});

test("verdict lists the same-name redeclarations", () => {
  has(/Same-name redeclarations/);
  has(/Same-name redeclarations[^\n]*\*\*5581\*\* files/);
  has(/resolves through a redeclared name \(1649\)/);
  has(/^- `test\/tracked-source-write-guard\.test\.ts`/m);
  has(/^- `scripts\/census-precheck\.mjs` via /m);
});

test("verdict records the real-repo violation count and the zero-violation test", () => {
  has(/Real-repo violations/);
  has(/Real-repo violations: \*\*0\*\*/);
  has(/test\/tracked-source-write-guard\.test\.ts/);
  has(/reports zero tracked-src writes today/);
});

test("verdict is decided too-broad or not-too-broad with a named trigger", () => {
  has(/\*\*Verdict: (?:not-too-broad|too-broad)\.\*\*/);
  has(/\*\*Trigger that would make it too-broad:\*\*/);
});

test("verdict records the git ls-files command that reproduces the count", () => {
  has(/git ls-files -z -- test scripts/);
  has(/"redeclared":5581/);
});
