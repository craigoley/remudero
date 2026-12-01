import assert from "node:assert/strict";
import { test } from "node:test";

import { stackPrerequisiteFromRest } from "#src/lib/arm-auto-merge.js";

// Core's task records live in a separate plan repository, so an implementation PR names the plan
// PR that files its task as `Stacked on owner/repo#N`. Before W1-T15385 that line read as a
// malformed declaration (refused forever), and a parent would have been read from the child's repo.

const CHILD = "https://github.com/craigoley/remudero/pull/7001";

function recordingFetch(rows: Record<string, unknown>): { fetch: (args: string[]) => unknown; paths: string[] } {
  const paths: string[] = [];
  return {
    paths,
    fetch: (args) => {
      const path = args[1] ?? "";
      paths.push(path);
      if (!(path in rows)) throw new Error(`unexpected read ${path}`);
      return rows[path];
    },
  };
}

test("W1-T15385 criterion 1: a cross-repo stack parent that is open withholds the arm", () => {
  const rest = recordingFetch({ "repos/craigoley/remudero-ops/pulls/812": { state: "open", merged_at: null } });
  const check = stackPrerequisiteFromRest(CHILD, rest.fetch, "Stacked on craigoley/remudero-ops#812\n\nRemudero-Task: W1-T7001");
  assert.equal(check.state, "blocked");
  assert.deepEqual(check.parentNumbers, [812]);
  assert.deepEqual(check.pendingParentNumbers, [812]);
  assert.deepEqual(check.openParentNumbers, [812]);
  assert.match(check.detail ?? "", /craigoley\/remudero-ops#812/);
  assert.deepEqual(rest.paths, ["repos/craigoley/remudero-ops/pulls/812"], "the parent is read from its own repository");
});

test("W1-T15385 criterion 2: a merged cross-repo stack parent lets the arm proceed", () => {
  const merged = { state: "closed", merged_at: "2026-11-30T00:00:00Z" };
  const rest = recordingFetch({ "repos/craigoley/remudero-ops/pulls/812": merged });
  const check = stackPrerequisiteFromRest(CHILD, rest.fetch, "Stacked on craigoley/remudero-ops#812");
  assert.deepEqual(check, { state: "ready", parentNumbers: [812] });
  assert.deepEqual(rest.paths, ["repos/craigoley/remudero-ops/pulls/812"]);

  // A mixed chain reads each parent from its own repository; a full PR URL names the same parent.
  const mixed = recordingFetch({
    "repos/craigoley/remudero-ops/pulls/812": merged,
    "repos/craigoley/remudero/pulls/6999": merged,
  });
  assert.deepEqual(
    stackPrerequisiteFromRest(CHILD, mixed.fetch, "Stacked on https://github.com/craigoley/remudero-ops/pull/812 → #6999"),
    { state: "ready", parentNumbers: [812, 6999] },
  );
  assert.deepEqual(mixed.paths, ["repos/craigoley/remudero-ops/pulls/812", "repos/craigoley/remudero/pulls/6999"]);

  // The same number in another repository is not a self-reference.
  const sameNumber = recordingFetch({ "repos/craigoley/remudero-ops/pulls/7001": merged });
  assert.equal(stackPrerequisiteFromRest(CHILD, sameNumber.fetch, "Stacked on craigoley/remudero-ops#7001").state, "ready");
  // Naming the child itself by owner/repo is still a self-reference.
  const self = stackPrerequisiteFromRest(CHILD, recordingFetch({}).fetch, "Stacked on craigoley/remudero#7001");
  assert.equal(self.state, "unreadable");

  for (const malformed of [
    "Stacked on craigoley/#812",
    "Stacked on /remudero-ops#812",
    "Stacked on craigoley/remudero-ops/extra#812",
    "Stacked on craigoley remudero-ops#812",
    "Stacked on craigoley/remudero-ops#",
  ]) {
    const unread = recordingFetch({});
    const result = stackPrerequisiteFromRest(CHILD, unread.fetch, malformed);
    assert.equal(result.state, "unreadable", malformed);
    assert.deepEqual(unread.paths, [], `${malformed} reads no parent`);
  }
});

test("W1-T15385 criterion 3: a bare same-repo Stacked on chain keeps its current outcomes", () => {
  const open = recordingFetch({
    "repos/craigoley/remudero/pulls/6998": { state: "closed", merged_at: "2026-11-30T00:00:00Z" },
    "repos/craigoley/remudero/pulls/6999": { state: "open", merged_at: null },
  });
  assert.deepEqual(stackPrerequisiteFromRest(CHILD, open.fetch, "Stacked on #6998 → #6999"), {
    state: "blocked",
    parentNumbers: [6998, 6999],
    pendingParentNumbers: [6999],
    openParentNumbers: [6999],
    detail: "declared parent(s) #6999 are not merged",
  });
  assert.deepEqual(open.paths, ["repos/craigoley/remudero/pulls/6998", "repos/craigoley/remudero/pulls/6999"]);

  const ready = recordingFetch({ "repos/craigoley/remudero/pulls/6999": { state: "closed", merged_at: "2026-11-30T00:00:00Z" } });
  assert.deepEqual(stackPrerequisiteFromRest(CHILD, ready.fetch, "**Stacked on #6999**"), { state: "ready", parentNumbers: [6999] });

  assert.deepEqual(stackPrerequisiteFromRest(CHILD, recordingFetch({}).fetch, "Stacked on nothing"), {
    state: "unreadable",
    parentNumbers: [],
    detail: "the Stacked on declaration has no valid parent chain",
  });
  assert.deepEqual(stackPrerequisiteFromRest(CHILD, recordingFetch({}).fetch, "Stacked on #6999 →"), {
    state: "unreadable",
    parentNumbers: [],
    detail: "the Stacked on parent chain is malformed",
  });
  assert.deepEqual(stackPrerequisiteFromRest(CHILD, recordingFetch({}).fetch, "Stacked on #7001"), {
    state: "unreadable",
    parentNumbers: [7001],
    detail: "the PR declares itself as a stack parent",
  });
});
