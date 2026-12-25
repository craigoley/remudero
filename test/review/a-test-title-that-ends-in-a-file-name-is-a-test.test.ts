/**
 * W1-T18773 — a test title that ends in its file's name was read as the file's own result line, so a passing test counted
 * as "no such test". OBSERVED 2026-12-24: the finished build of W1-T15287 was refused at open for its three such titles.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { execWhitelistedProof, nameFilteredOutcome, parseWhitelistedProof } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FILE = "test/stamps.test.ts";
const TITLE = `a named stamp is measured in ${FILE}`;

/** Runs the title proof with node's real test runner against a checkout that holds one test file. */
function runTitleProof(t: TestContext, body: string, title = TITLE): string {
  const { dir } = ownedFixtureDir(t, "file-name-title");
  const file = join(dir, FILE);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(file, `import { test } from "node:test";\n${body}\n`);
  const proof = parseWhitelistedProof(`unit test: ${title}`);
  assert.ok(proof?.nameFiltered, "the fixture names a title, not a file");
  // The checkout has no install; the runner's own loader flags are not what is tested here.
  proof.args = proof.args.filter((arg, i, args) => arg !== "--import" && args[i - 1] !== "--import");
  return execWhitelistedProof(proof, dir, 60_000);
}

test("W1-T18773 criterion 1: a passing test whose title ends in a test file name is found", (t) => {
  assert.equal(runTitleProof(t, `test(${JSON.stringify(TITLE)}, () => {});`), "pass");
});

test("W1-T18773 criterion 2: a failing test whose title ends in a test file name is a failure", (t) => {
  assert.equal(runTitleProof(t, `test(${JSON.stringify(TITLE)}, () => { throw new Error("broken"); });`), "fail");
});

test("W1-T18773 criterion 3: invariant: a file's own result line is never read as a test", (t) => {
  assert.equal(runTitleProof(t, 'test("another behaviour", () => {});'), "no-match");
  const summary = "1..1\n# tests 1\n# duration_ms 5\n";
  for (const name of [FILE, "/srv/checkout/test/stamps.test.ts", "test/stamps.spec.mjs", "stamps.test.tsx"]) {
    assert.equal(nameFilteredOutcome(`TAP version 13\nok 1 - ${name}\n${summary}`), "no-match", name);
    assert.equal(nameFilteredOutcome(`TAP version 13\nnot ok 1 - ${name}\n${summary}`), "cannot-load", name);
  }
});
