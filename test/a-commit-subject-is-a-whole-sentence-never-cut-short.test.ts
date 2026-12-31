// W1-T12040: a commit subject is 72 characters or fewer and is never cut short.
// The writing standard (docs/plain-language.md) asks for a whole sentence of 72 characters or
// fewer. The implement contract asks for that, and shapeCommitMessage shortens an over-long
// subject to a whole clause before it falls back to an ellipsis.
import { test } from "node:test";
import assert from "node:assert/strict";
import { outputContractLines } from "#src/lib/compaction.js";
import { checkCommitMessage, shapeCommitMessage } from "#src/lib/commit-message.js";

const SHORT = { headerMaxLength: 72, bodyMaxLineLength: 100 };

test("W1-T12040 criterion 1: the implement output contract asks for a whole sentence of 72 characters or fewer and names the writing standard", () => {
  // The contract that asks the worker to name its subject on a COMMIT_MESSAGE line.
  for (const recordDelivery of ["inline", "pointer"] as const) {
    const text = outputContractLines("W1-T1", true, recordDelivery).join("\n");
    const ask = text.slice(text.indexOf("COMMIT_MESSAGE: <type>(<scope>): <subject>"));
    assert.match(ask, /^COMMIT_MESSAGE[^]*72 characters or fewer, as one whole sentence saying what is now\s+true/);
    assert.match(ask, /Never cut it short with `…`/);
    assert.match(ask, /the writing standard, docs\/plain-language\.md/);
    // commitlint's 100-character rule stays the hard limit.
    assert.match(ask, /at most 100 CHARACTERS total/);
  }
});

test("W1-T12040 criterion 2: an over-long subject keeps its longest whole clause, and is cut with an ellipsis only when none fits", () => {
  // A comma clause fits: the trailing clause moves to the body, and no ellipsis is added.
  const comma = shapeCommitMessage(
    "feat(serve)",
    "the board finds a task by fuzzy search, filters it by facet, and keeps the view across reloads",
    "",
    SHORT,
  );
  assert.equal(comma.header, "feat(serve): the board finds a task by fuzzy search, filters it by facet");
  assert.equal(comma.trimmed, true);
  assert.ok(!comma.header.includes("…"), comma.header);
  assert.ok(comma.message.includes("and keeps the view across reloads"), "the dropped clause survives in the body");

  // A spaced dash and "because" are clause breaks too; a hyphen inside a word is not.
  const dash = shapeCommitMessage("fix(sweep)", "the sweep skips a re-run head — its checks already ran on the same tree", "", SHORT);
  assert.equal(dash.header, "fix(sweep): the sweep skips a re-run head");
  const because = shapeCommitMessage("fix(sweep)", "the sweep skips a re-run head because its checks already ran on this tree", "", SHORT);
  assert.equal(because.header, "fix(sweep): the sweep skips a re-run head");
  assert.match(because.message, /\n\nbecause its checks already ran on this tree\n$/);

  // No clause fits: the cut falls at a word boundary and carries the ellipsis.
  const long = shapeCommitMessage(
    "feat(serve)",
    "the board finds a task by fuzzy search and filters it by facet and keeps the view across reloads",
    "",
    SHORT,
  );
  assert.ok(long.header.endsWith("…"), long.header);
  assert.ok(long.header.length <= 72, long.header);
  assert.match(long.header, /^feat\(serve\): the board finds a task by fuzzy search and filters it by\S*…$/);

  for (const shaped of [comma, dash, because, long]) {
    assert.ok(shaped.header.length <= 72, shaped.header);
    assert.deepEqual(checkCommitMessage(shaped.message), [], shaped.message);
  }
});

test("W1-T12040 criterion 3: a shortened subject keeps its bracketed task id and its type and scope exactly", () => {
  const cases = [
    // A whole clause fits before the id.
    ["feat(serve)", "the board finds a task by fuzzy search, filters it by facet, and keeps the view (W1-T157)"],
    // No clause fits, so the ellipsis falls before the id, never on it.
    ["fix(sweep)", "the sweep skips every re-run head whose checks already ran on the very same tree (W1-T12040)"],
    // Square brackets are kept the same way.
    ["chore(plan)", "the plan lint warns about each task title longer than thirty words, and names the rule [W1-T12039]"],
  ] as const;
  for (const [prefix, subject] of cases) {
    const shaped = shapeCommitMessage(prefix, subject, "", SHORT);
    const id = /\s+[([][^)\]]+[)\]]$/.exec(subject)![0];
    assert.equal(shaped.trimmed, true, subject);
    assert.ok(shaped.header.startsWith(`${prefix}: `), shaped.header);
    assert.ok(shaped.header.endsWith(id), `${shaped.header} must end with ${id}`);
    assert.ok(shaped.header.length <= 72, shaped.header);
    assert.deepEqual(checkCommitMessage(shaped.message), [], shaped.message);
  }
  assert.equal(
    shapeCommitMessage(cases[0][0], cases[0][1], "", SHORT).header,
    "feat(serve): the board finds a task by fuzzy search (W1-T157)",
  );
  assert.equal(
    shapeCommitMessage(cases[1][0], cases[1][1], "", SHORT).header,
    "fix(sweep): the sweep skips every re-run head whose checks… (W1-T12040)",
  );
});
