/** W1-T16503: the weakening map names live owners under its Owners, Gap and Ruling headings. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { readExpectationRewriteRefusal } from "#src/lib/ci-remedy-execution.js";
import { readAssertionDropRefusal } from "#src/lib/fix-round-assertion-drop.js";
import { readInvariantDropRefusal } from "#src/lib/fix-round-invariant-drop.js";
import { weakenedTestBoundFindings } from "#src/lib/review.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const OWNERS = [weakenedTestBoundFindings, readAssertionDropRefusal, readInvariantDropRefusal, readExpectationRewriteRefusal]
  .map((owner) => owner.name);

/** The map's `## ` headings in order, each with the text under it. */
function sections(): Map<string, string> {
  const map = readFileSync(join(REPO_ROOT, "docs/research/fix-round-weakening-map.md"), "utf8");
  return new Map(map.split(/^## /m).slice(1).map((part) => {
    const end = part.indexOf("\n");
    return [part.slice(0, end).trim(), part.slice(end + 1)];
  }));
}

test("the weakening map Owners section names the review-time owner weakenedTestBoundFindings", () => {
  const owners = sections().get("Owners") ?? "";
  assert.ok(owners.includes(weakenedTestBoundFindings.name));
  assert.ok(owners.includes("src/lib/review.ts"));
});

test("the weakening map names the commit-time refusal readAssertionDropRefusal", () => {
  const owners = sections().get("Owners") ?? "";
  assert.ok(owners.includes(readAssertionDropRefusal.name));
  assert.ok(owners.includes("src/cli/commands/fix.ts"));
});

test("the weakening map names the review-time owner weakenedTestBoundFindings", () => {
  const row = (sections().get("Owners") ?? "").split("\n")
    .find((line) => line.startsWith(`| \`${weakenedTestBoundFindings.name}\``));
  assert.match(row ?? "", /src\/lib\/review\.ts:\d+/);
});

test("the weakening map has a Gap section stating what each owner cannot see", () => {
  const map = sections();
  assert.deepEqual([...map.keys()], ["Owners", "Gap", "Ruling"]);
  const gaps = (map.get("Gap") ?? "").split(/^### /m).slice(1);
  for (const owner of OWNERS) {
    const gap = gaps.find((part) => part.startsWith(`\`${owner}\``)) ?? "";
    assert.match(gap, /cannot see\n\n- \S/, `${owner} has no stated gap`);
  }
});

test("the weakening map has a Ruling section that rules on extend-versus-duplicate", () => {
  const ruling = sections().get("Ruling") ?? "";
  assert.match(ruling, /Extend, do not duplicate/);
  assert.ok(ruling.includes(`extends \`${weakenedTestBoundFindings.name}\``));
  assert.match(ruling, /No concrete finding is named/);
});
