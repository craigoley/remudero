/**
 * W1-T17090: the guard that refuses a fix round for changing a main-held assertion read each assertion by counting
 * parentheses per line, blind to regex literals. `/you've hit/` opened a quote that never closed, so the read ran on
 * through the following tests. On 2026-12-05 #21736's round was refused for "changing" such a run of 2,400 characters.
 * The same fault hid every assertion the read ran over, so a round could change those and pass.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assertionStatements, droppedAssertions, proofHeldAssertions } from "#src/lib/fix-round-assertion-drop.js";

const PATH = "test/a-refused-pr-open-names-its-branch.test.ts";
/** The lines the refusal of #21736 quoted, as origin/main held them. */
const MAIN = [
  `test("W1-T15815: a tool quota in a papercut does not shut the worker usage window", async () => {`,
  `  assert.doesNotMatch(JSON.stringify(ordinary.rows), /you've hit your usage limit|03:17/);`,
  `  const provider = await blockedImplement({ ...capped, stderr: "You've hit your session limit. Resets 17:25 (UTC)." });`,
  `  assert.equal(provider.attempts, 1);`,
  `  const shutdown = provider.rows.find(row => row.step === "retry.usage_limit");`,
  `  assert.equal(shutdown?.matched, "You've hit your session limit");`,
  `  assert.doesNotMatch(JSON.stringify(provider.rows), /you've hit your usage limit|03:17/);`,
  `});`,
  ``,
].join("\n");
const charged = (after: string, main = MAIN): string[] => droppedAssertions([{ path: PATH, start: main, main, after }]);

test("W1-T17090 criterion 1: a round that edits or adds code after an assertion whose regex holds a quote or a parenthesis is not charged with changing it", () => {
  assert.deepEqual(charged(MAIN.replace("const shutdown = provider.rows.find(row => ", "const shutdown = provider.rows.findLast((row) => ")), [], "#21736's shape: a line between assertions changed");
  for (const regex of ["/appendThreadMessage\\(/", "/a \"quoted/", "/[(']/", "/it`s/"]) {
    const main = `test("x", () => {\n  assert.match(body, ${regex});\n});\n`;
    assert.deepEqual(charged(`${main}test("new", () => {\n  run();\n});\n`, main), [], regex);
  }
});

test("W1-T17090 criterion 2: an assertion that follows one whose regex holds a quote is guarded, so a round that rewrites it is refused", () => {
  assert.deepEqual(charged(MAIN.replace("provider.attempts, 1", "provider.attempts, 2")), [`${PATH}: "assert.equal(provider.attempts, 1);"`]);
  assert.equal(assertionStatements(MAIN).size, 4, "each of the four assertions is its own statement");
  const held = proofHeldAssertions(PATH, MAIN, { titles: ["W1-T15815: a tool quota"], greps: [] });
  assert.deepEqual([...held], [...assertionStatements(MAIN)], "a proof that names the test still holds all of them");
});

test("W1-T17090 criterion 3: an assertion is still read whole across lines, text inside a template is still read, and a text that cannot be tokenized is read as before", () => {
  const spread = `assert.deepEqual(\n  rows,\n  [")", /\\(/], // a paren ( in a comment\n);\nnext();`;
  assert.deepEqual([...assertionStatements(spread)], [`assert.deepEqual( rows, [")", /\\(/], // a paren ( in a comment );`]);
  const fixture = "const text = `\n  assert.equal(\n    a,\n    b);\n  assert.match(it's, (\n`;\nassert.ok(after);\n";
  assert.deepEqual([...assertionStatements(fixture)], ["assert.equal( a, b);", "assert.match(it's, ( `;", "assert.ok(after);"]);
  assert.deepEqual([...assertionStatements("enum E { A }\nassert.equal(\n  a,\n  b);\n} unclosed (")], ["assert.equal( a, b);"]);
});
