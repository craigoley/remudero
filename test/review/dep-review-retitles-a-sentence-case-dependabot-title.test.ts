import assert from "node:assert/strict";
import { test } from "node:test";

import {
  fitDependabotTitle,
  overallSemverLevel,
  overHeaderLimit,
  parseDependabotBumpFacts,
} from "#src/lib/dep-review.js";

test("W1-T14814 a sentence-case group bump title is fitted lower-case", () => {
  const original = "chore(deps): Bump the npm-minor-and-patch group with 3 updates";
  assert.deepEqual(fitDependabotTitle(original, ""), {
    kind: "fitted",
    title: "chore(deps): bump the npm-minor-and-patch group with 3 updates",
  });
});

test("W1-T14814 a sentence-case single bump title keeps its bump facts", () => {
  const subject = "chore(deps): Bump @scope/KeepCase from 1.2.3 to 1.2.4";
  const fit = fitDependabotTitle(subject, "");
  assert.equal(fit.kind, "fitted");
  assert.equal(fit.title, "chore(deps): bump @scope/KeepCase from 1.2.3 to 1.2.4");
  assert.deepEqual(parseDependabotBumpFacts(fit.title, ""), parseDependabotBumpFacts(subject, ""));
  assert.equal(overallSemverLevel(fit.title, ""), overallSemverLevel(subject, ""));
});

test("W1-T14814 a sentence-case over-long title is lower-cased and fitted", () => {
  const group = "group".repeat(24);
  const subject = "ci(deps): Bump actions/checkout from 4.1.1 to 4.2.0 in the " + group + " group in /deploy";
  assert.equal(overHeaderLimit(subject), true);
  assert.deepEqual(fitDependabotTitle(subject, ""), {
    kind: "fitted",
    title: "ci(deps): bump actions/checkout from 4.1.1 to 4.2.0 in /deploy",
  });
});

test("W1-T14814 a sentence-case bump only lower-cases the verb", () => {
  const original = "build(deps): Bump Package from 3.1.1 to 3.1.2";
  assert.deepEqual(fitDependabotTitle(original, ""), {
    kind: "fitted",
    title: "build(deps): bump Package from 3.1.1 to 3.1.2",
  });
});

test("W1-T14814 an unrelated sentence-case title cannot be fitted", () => {
  assert.deepEqual(fitDependabotTitle("chore(deps): Update the lockfile", ""), {
    kind: "unfittable",
    reason: "the sentence-case subject is not Dependabot's bump grammar",
  });
});
