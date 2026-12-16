import assert from "node:assert/strict";
import { test } from "node:test";

import { checkCommitMessage } from "#src/lib/commit-message.js";
import {
  DIGEST_BUMP_RE, fitDependabotTitle, overallSemverLevel, overHeaderLimit, parseDependabotBumpFacts, SINGLE_BUMP_RE,
} from "#src/lib/dep-review.js";

// The docker lane's titles as Dependabot wrote them: #22505 and #21938 (tags) and #21535 (digests). Each was refused as
// "not Dependabot's bump grammar", so commitlint stayed red on the capital until a person renamed the pull request.
const TAG = {
  title: "chore(deps): Bump node from 24.23.0-bookworm-slim to 24.24.0-bookworm-slim in /deploy",
  body: "Bumps node from 24.23.0-bookworm-slim to 24.24.0-bookworm-slim.\n",
};
const DIGEST = {
  title: "chore(deps): Bump node from `dc26ae9` to `873f586` in /deploy",
  body: "Bumps node from `dc26ae9` to `873f586`.\n",
};
const lowered = (title: string) => title.replace("Bump", "bump");
const capitalRefused = (title: string) => checkCommitMessage(title).some(({ rule }) => rule === "subject-case");

test("W1-T17104 criterion 1: a tag bump with a several-part suffix gets a lower-case verb and nothing else", () => {
  const titles = [TAG, {
    title: "build(deps): Bump node from 24.22.3-bookworm-slim to 24.23.0-bookworm-slim in /deploy",
    body: "Bumps node from 24.22.3-bookworm-slim to 24.23.0-bookworm-slim.\n",
  }];
  for (const { title, body } of titles) {
    assert.equal(capitalRefused(title), true, "commitlint refuses the title as Dependabot wrote it");
    assert.deepEqual(fitDependabotTitle(title, body), { kind: "fitted", title: lowered(title) });
    assert.deepEqual(checkCommitMessage(lowered(title)), [], "and accepts the fitted one");
    assert.deepEqual(fitDependabotTitle(lowered(title), body), { kind: "fits" }, "the next pass has nothing to do");
    assert.deepEqual(parseDependabotBumpFacts(lowered(title), body), parseDependabotBumpFacts(title, body));
    assert.equal(overallSemverLevel(lowered(title), body), "minor");
  }
});

test("W1-T17104 criterion 2: a digest bump is lower-cased and its level stays unknown", () => {
  assert.equal(capitalRefused(DIGEST.title), true);
  assert.deepEqual(fitDependabotTitle(DIGEST.title, DIGEST.body), { kind: "fitted", title: lowered(DIGEST.title) });
  assert.deepEqual(checkCommitMessage(lowered(DIGEST.title)), []);
  assert.equal(overallSemverLevel(DIGEST.title, DIGEST.body), "unknown");
  assert.equal(overallSemverLevel(lowered(DIGEST.title), DIGEST.body), "unknown");
  assert.deepEqual(parseDependabotBumpFacts(lowered(DIGEST.title), DIGEST.body), []);
  assert.equal(DIGEST_BUMP_RE.test("Bump node from `dc26ae9` to `873f586`"), true);
  for (const other of ["Bump node from dc26ae9 to 873f586", "Bump node from `dc26ae` to `873f58`", "Bump node from `latest` to `current`",
    "Bump node from 24.23.0 to `873f586`", "Bump node to `873f586`"]) assert.equal(DIGEST_BUMP_RE.test(other), false, other);
});

test("W1-T17104 criterion 3: an over-long tag bump is shortened and keeps both whole tags", () => {
  const bump = "from 24.23.0-bookworm-slim to 24.24.0-bookworm-slim";
  const title = `chore(deps): Bump node ${bump} in the ${"base-image-".repeat(4)}minor group in /deploy`;
  assert.equal(overHeaderLimit(title), true);
  assert.deepEqual(fitDependabotTitle(title, TAG.body), { kind: "fitted", title: `chore(deps): bump node ${bump} in /deploy` });
  const digest = `chore(deps): Bump node from \`dc26ae9\` to \`873f586\` in the ${"base-image-".repeat(5)}minor group in /deploy`;
  assert.equal(overHeaderLimit(digest), true);
  assert.deepEqual(fitDependabotTitle(digest, DIGEST.body), { kind: "fitted", title: lowered(DIGEST.title) });
});

test("W1-T17104 criterion 4: anything that is not a whole Dependabot bump keeps its refusal", () => {
  const grammar = { kind: "unfittable", reason: "the sentence-case subject is not Dependabot's bump grammar" };
  for (const subject of [
    "Bump the version of node we ship",
    "Bump node to a newer image",
    "Bump node from bookworm-slim to trixie-slim",
    // The level rule cannot read either of these whole, so neither is a version here.
    "Bump node from 24.23.0--bookworm-slim to 24.24.0--bookworm-slim",
    "Bump node from 24.23.0-bookworm/slim to 24.24.0-bookworm/slim",
    "Bump node from `24.23.0` to `873f586`",
  ]) {
    assert.deepEqual(fitDependabotTitle(`chore(deps): ${subject}`, ""), grammar, subject);
    assert.equal(SINGLE_BUMP_RE.test(subject), false, subject);
  }
  const words = ` in /deploy ${"and tidy the build script ".repeat(3)}`.trimEnd();
  const plain = `chore(deps): Bump node from 24.23.0 to 24.24.0${words}`;
  assert.equal(overHeaderLimit(plain), true);
  assert.deepEqual(fitDependabotTitle(plain, ""), { kind: "unfittable", reason: "the title is not Dependabot's bump grammar" });
  for (const { title, body } of [TAG, DIGEST]) assert.equal(fitDependabotTitle(title.replace(" in /deploy", words), body).kind, "unfittable");
});

test("W1-T17104 criterion 4: a title the fitter already read is fitted to the same text", () => {
  for (const [from, to] of [["1.2.3", "1.2.4"], ["v4.1", "v4.2.0"], ["24.23.0-bookworm", "24.24.0-bookworm"], ["4.0.0-beta.1", "4.0.0-beta.2"],
    ["1.2.3+build.5", "1.2.4+build.6"], ["1.2.3-_x", "1.2.4-_x"], ["1.2.3-", "1.2.4-"]] as const) {
    const title = `chore(deps): Bump @scope/KeepCase from ${from} to ${to} in /deploy`;
    assert.deepEqual(fitDependabotTitle(title, ""), { kind: "fitted", title: lowered(title) }, title);
  }
});
