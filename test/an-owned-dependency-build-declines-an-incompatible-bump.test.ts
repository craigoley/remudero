/**
 * W1-T9817 — AN OWNED DEPENDENCY BUILD IS TOLD IT MAY DECLINE.
 *
 * #12191 (mcp 1.29.0 -> 1.30.0) was unsatisfiable: Semgrep pins mcp==1.29.0. The owned build's proposal said
 * only "land the SAME version moves". It now tells the build to decline through the REFUSED channel.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { renderDepReviewOwnRedFeedback } from "#src/lib/dep-review.js";

const BASES = ["main-passes", "survived-refresh", "outside-allowlist"] as const;

function render(basis: (typeof BASES)[number], body: string): string {
  return renderDepReviewOwnRedFeedback({
    prUrl: "https://github.com/craigoley/remudero/pull/12191",
    prNumber: 12191,
    title: "build(deps): bump mcp from 1.29.0 to 1.30.0 in /.github/semgrep",
    body,
    headSha: "a".repeat(40),
    basis,
    bumps: [{ dependency: "mcp", fromVersion: "1.29.0", toVersion: "1.30.0" }],
    redChecks: ["Scan"],
    siblings: [],
    offendingFiles: [".github/semgrep/requirements.txt"],
  });
}

test("W1-T9817: an owned dependency build is told to decline an incompatible bump", () => {
  for (const basis of BASES) {
    const text = render(basis, "Bumps mcp from 1.29.0 to 1.30.0.");
    assert.match(text, /DECLINE: make no version move/, basis);
    assert.match(text, /REFUSED:/, basis);
    assert.match(text, /premise-rotted/, basis);
    assert.match(text, /naming the consumer, its pin and where it was read/, basis);
    assert.ok(text.indexOf("DECLINE") < text.indexOf("SAME version moves"), `${basis}: decline precedes the must-land sentence`);
  }
});

test("W1-T9817: the owned-build proposal names its advisory", () => {
  const named = render("outside-allowlist", "Fixes GHSA-cfgh-2345-wxvr and again GHSA-cfgh-2345-wxvr.");
  assert.match(named, /Advisory the bump was for: GHSA-cfgh-2345-wxvr\./);
  assert.equal(named.split("GHSA-cfgh-2345-wxvr").length - 1, 3, "deduplicated in the advisory line");
  const none = render("outside-allowlist", "Bumps mcp from 1.29.0 to 1.30.0.");
  assert.doesNotMatch(none, /Advisory the bump was for/);
});
